// runtime 壓縮檔的可續傳下載與檔頭驗證。
// 建在 network 的安全連線之上，只負責落盤、續傳狀態與重試。

import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileExists, sha256File } from './files.js';
import { defaultDnsLookup, defaultHttpsStreamTransport, resolvePinnedHop, validateAllowedHttpsUrl, validateRedirectHttpsUrl } from './network.js';
import { DEP_CAPS, DepPrefetchFailed, type SafeDownloadOptions, type SafeStreamResponse, type SafeStreamTransportFn } from './types.js';

interface PartMeta {
  url: string;
  etag?: string;
  totalBytes?: number;
}

function headerFirst(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const val = headers[name];
  return Array.isArray(val) ? val[0] : val;
}

function parseContentRange(raw: string | undefined): { start?: number; end?: number; total: number } | undefined {
  if (!raw) return undefined;
  const full = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(raw.trim());
  if (full) {
    const start = Number(full[1]), end = Number(full[2]), total = Number(full[3]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number.isSafeInteger(total) && start <= end && end < total) {
      return { start, end, total };
    }
    return undefined;
  }
  const star = /^bytes \*\/(\d+)$/.exec(raw.trim());
  if (star) {
    const total = Number(star[1]);
    if (Number.isSafeInteger(total)) return { total };
  }
  return undefined;
}

async function readPartState(partPath: string, metaPath: string, expectedUrl: string, maxBytes: number): Promise<{ offset: number; meta?: PartMeta }> {
  let meta: PartMeta | undefined;
  if (await fileExists(metaPath)) {
    try {
      const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as PartMeta;
      if (parsed && typeof parsed.url === 'string') meta = parsed;
    } catch { meta = undefined; }
  }
  if (!(await fileExists(partPath)) || meta?.url !== expectedUrl) {
    await rm(partPath, { force: true });
    await rm(metaPath, { force: true });
    return { offset: 0 };
  }
  const st = await stat(partPath);
  if (!st.isFile() || st.size > maxBytes || (meta.totalBytes !== undefined && st.size > meta.totalBytes)) {
    await rm(partPath, { force: true });
    await rm(metaPath, { force: true });
    return { offset: 0 };
  }
  return { offset: st.size, meta };
}

async function writeStreamToFile(
  stream: AsyncIterable<Uint8Array>,
  destPath: string,
  flags: 'w' | 'a',
  initialOffset: number,
  maxAllowedTotal: number,
  isComplete?: () => boolean,
  onChunk?: (currentBytes: number) => void,
  accept?: (bytes: number) => void
): Promise<number> {
  const ws = createWriteStream(destPath, { flags });
  let err: unknown;
  ws.on('error', e => { err = e; });
  let written = 0;
  let lastProgressAt = Date.now();
  try {
    for await (const raw of stream) {
      if (err) throw err;
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      written += chunk.length;
      if (initialOffset + written > maxAllowedTotal) {
        throw new DepPrefetchFailed('size_limit');
      }
      accept?.(chunk.length);
      if (!ws.write(chunk)) await once(ws, 'drain');
      if (onChunk && Date.now() - lastProgressAt >= 10_000) {
        lastProgressAt = Date.now();
        onChunk(initialOffset + written);
      }
    }
    ws.end();
    await once(ws, 'finish');
    if (err) throw err;
  } catch (e) {
    ws.destroy();
    if (e instanceof DepPrefetchFailed) throw e;
    throw new DepPrefetchFailed(`network:${e instanceof Error ? e.message : String(e)}`);
  }
  if (isComplete && !isComplete()) throw new DepPrefetchFailed('network:truncated');
  return written;
}

function parseRetryAfterMs(headers: Record<string, string | string[] | undefined>): number | undefined {
  const raw = headerFirst(headers, 'retry-after');
  if (!raw) return undefined;
  const secs = Number(raw.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(30_000, Math.round(secs * 1000));
  return undefined;
}

/** Validates archive magic header bytes before trusting downloaded `.part` file for unpacking. */
export async function verifyArchiveMagic(filePath: string, ext: string): Promise<boolean> {
  try {
    const fh = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(6);
      const { bytesRead } = await fh.read(buf, 0, 6, 0);
      const lower = ext.toLowerCase();
      if (lower === '.tar.gz' || lower === '.tgz') {
        return bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
      }
      if (lower === '.tar.xz') {
        return bytesRead >= 6 && buf[0] === 0xfd && buf[1] === 0x37 && buf[2] === 0x7a && buf[3] === 0x58 && buf[4] === 0x5a && buf[5] === 0x00;
      }
      if (lower === '.zip') {
        return bytesRead >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
      }
      return false;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/**
 * Downloads an official runtime archive directly to a `.part` file with bounded idle timeout,
 * HTTP Range resume across intra-run retries and cross-run restarts, progress-aware backoff retries,
 * optional explicit HTTP CONNECT proxy, and SSRF/redirect guards.
 */
export async function safeOfficialDownloadToFile(
  urlString: string,
  destPartPath: string,
  options: SafeDownloadOptions
): Promise<{ bytes: number; sha256: string; resumedBytes: number; attempts: number }> {
  const totalTimeoutMs = options.timeoutMs ?? DEP_CAPS.runtimeTimeoutMs;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEP_CAPS.idleTimeoutMs;
  const maxRedirects = options.maxRedirects ?? DEP_CAPS.maxRedirects;
  const maxRetries = options.maxRetries ?? DEP_CAPS.runtimeMaxRetries;
  const maxTotalAttempts = options.maxTotalAttempts ?? DEP_CAPS.runtimeMaxTotalAttempts;
  const lookup = options.dnsLookup ?? defaultDnsLookup;
  const transport = options.streamTransport ?? ((req: Parameters<SafeStreamTransportFn>[0]) => defaultHttpsStreamTransport(req));
  const { accept, signal } = options;
  const sleepFn = options.sleep ?? (ms => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  }));
  const stopIfCancelled = () => { if (signal?.aborted) throw new DepPrefetchFailed('cancelled'); };
  const metaPath = `${destPartPath}.json`;
  const startedAt = Date.now();
  const deadline = startedAt + totalTimeoutMs;

  await mkdir(dirname(destPartPath), { recursive: true });
  const initialState = await readPartState(destPartPath, metaPath, urlString, options.maxBytes);
  const initialOffset = initialState.offset;
  // 沿用既有續傳檔的內容也是本題接受的內容，只在這裡計一次。
  if (initialOffset) accept?.(initialOffset);
  let resumedBytes = initialOffset;
  let stalledFailures = 0;

  const emitProgress = (event: 'progress' | 'retry' | 'done', downloadedBytes: number, totalBytes: number | undefined, attempt: number, reason?: string) => {
    if (!options.onProgress) return;
    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const bytesPerSec = Math.round(Math.max(0, downloadedBytes - initialOffset) / elapsedSec);
    options.onProgress({ url: urlString, downloadedBytes, totalBytes, bytesPerSec, attempt, resumedBytes, event, ...(reason ? { reason } : {}) });
  };

  // 收尾順序固定：先算 sha256，再清 meta，最後才發 done 事件。try 內必須 return await，失敗才會進入重試與清理。
  const finishPart = async (resumedBytes: number, attempt: number) => {
    const digest = await sha256File(destPartPath);
    await rm(metaPath, { force: true });
    emitProgress('done', digest.bytes, digest.bytes, attempt);
    return { bytes: digest.bytes, sha256: digest.sha256, resumedBytes, attempts: attempt };
  };

  for (let attempt = 1; ; attempt++) {
    stopIfCancelled();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new DepPrefetchFailed('timeout');

    const { offset, meta } = await readPartState(destPartPath, metaPath, urlString, options.maxBytes);
    const beforeSize = offset;
    if (meta?.totalBytes !== undefined && offset === meta.totalBytes && offset > 0) {
      return finishPart(initialOffset, attempt);
    }

    let activeRes: SafeStreamResponse | undefined;
    let lastRetryAfterMs: number | undefined;
    let currentTotalBytes: number | undefined = meta?.totalBytes;
    // 傳輸完成後 finishPart 已清掉 meta，下次會整份重抓，檔案大小不代表進度。
    let finishing = false;
    try {
      const reqHeaders: Record<string, string> = { 'user-agent': 'ctf-agent-launcher' };
      if (offset > 0) {
        reqHeaders.range = `bytes=${offset}-`;
        if (meta?.etag) reqHeaders['if-range'] = meta.etag;
      }

      let current = validateAllowedHttpsUrl(urlString, options.allowlist);
      for (let hop = 0; ; hop++) {
        const host = current.hostname.toLowerCase();
        const pinned = await resolvePinnedHop(host, options, lookup);
        const hopBudget = Math.max(1, deadline - Date.now());
        activeRes = await transport({
          url: current,
          pinned,
          headers: reqHeaders,
          timeoutMs: hopBudget,
          idleTimeoutMs: Math.min(idleTimeoutMs, hopBudget),
          maxBytes: options.maxBytes,
          ...(options.proxyUrl ? { proxyUrl: options.proxyUrl } : {}),
          ...(signal ? { signal } : {})
        });
        if (
          activeRes.statusCode === 301 || activeRes.statusCode === 302 ||
          activeRes.statusCode === 303 || activeRes.statusCode === 307 || activeRes.statusCode === 308
        ) {
          activeRes.destroy?.();
          if (hop >= maxRedirects) throw new DepPrefetchFailed('too_many_redirects');
          const loc = headerFirst(activeRes.headers, 'location');
          if (!loc) throw new DepPrefetchFailed('bad_redirect');
          current = validateRedirectHttpsUrl(new URL(loc, current).toString(), host, options.allowlist, options.redirectHostPatterns);
          activeRes = undefined;
          continue;
        }
        break;
      }

      const res = activeRes!;
      const etag = headerFirst(res.headers, 'etag');
      let expectedTotal: number | undefined;

      if (res.statusCode === 416) {
        res.destroy?.();
        const parsedRange = parseContentRange(headerFirst(res.headers, 'content-range'));
        if (parsedRange && parsedRange.start === undefined && parsedRange.total === offset && offset > 0 && offset <= options.maxBytes) {
          finishing = true;
          return await finishPart(initialOffset, attempt);
        }
        await rm(destPartPath, { force: true });
        await rm(metaPath, { force: true });
        if (attempt >= maxTotalAttempts || stalledFailures >= maxRetries) throw new DepPrefetchFailed('http_416');
        stalledFailures++;
        continue;
      }

      if (res.statusCode === 206) {
        const range = parseContentRange(headerFirst(res.headers, 'content-range'));
        if (
          !range || range.start === undefined || range.end === undefined ||
          range.start !== offset || range.total > options.maxBytes ||
          (meta?.totalBytes !== undefined && range.total !== meta.totalBytes)
        ) {
          res.destroy?.();
          throw new DepPrefetchFailed('bad_content_range');
        }
        expectedTotal = range.total;
        currentTotalBytes = range.total;
        resumedBytes = offset;
        await writeFile(metaPath, JSON.stringify({ url: urlString, ...(etag ?? meta?.etag ? { etag: etag ?? meta?.etag } : {}), totalBytes: range.total }));
        await writeStreamToFile(
          res.stream, destPartPath, 'a', offset, Math.min(options.maxBytes, range.total),
          res.isComplete, bytes => emitProgress('progress', bytes, expectedTotal, attempt), accept
        );
      } else if (res.statusCode === 200) {
        const clRaw = headerFirst(res.headers, 'content-length');
        const clVal = clRaw !== undefined ? Number(clRaw) : Number.NaN;
        if (Number.isFinite(clVal) && clVal > options.maxBytes) {
          res.destroy?.();
          throw new DepPrefetchFailed('size_limit');
        }
        expectedTotal = Number.isFinite(clVal) && clVal >= 0 ? clVal : undefined;
        currentTotalBytes = expectedTotal;
        resumedBytes = 0;
        await writeFile(metaPath, JSON.stringify({ url: urlString, ...(etag ? { etag } : {}), ...(expectedTotal !== undefined ? { totalBytes: expectedTotal } : {}) }));
        await writeStreamToFile(
          res.stream, destPartPath, 'w', 0, expectedTotal ?? options.maxBytes,
          res.isComplete, bytes => emitProgress('progress', bytes, expectedTotal, attempt), accept
        );
      } else {
        if (res.statusCode === 429 || res.statusCode === 503) lastRetryAfterMs = parseRetryAfterMs(res.headers);
        res.destroy?.();
        throw new DepPrefetchFailed(`http_${res.statusCode}`);
      }

      const finalStat = await stat(destPartPath);
      if (expectedTotal !== undefined && finalStat.size < expectedTotal) {
        throw new DepPrefetchFailed('network:truncated');
      }
      if (finalStat.size === 0) throw new DepPrefetchFailed('empty_runtime');
      if (finalStat.size > options.maxBytes) throw new DepPrefetchFailed('size_limit');

      finishing = true;
      return await finishPart(resumedBytes, attempt);
    } catch (err) {
      activeRes?.destroy?.();
      // 取消時保留續傳檔，之後的預取可接著用。
      stopIfCancelled();
      const reason = err instanceof DepPrefetchFailed ? err.reason : `network:${err instanceof Error ? err.message : String(err)}`;
      const retryable = reason === 'timeout' || reason.startsWith('network:') ||
        reason === 'http_429' || reason === 'http_502' || reason === 'http_503' || reason === 'http_504';
      if (!retryable) {
        await rm(destPartPath, { force: true });
        await rm(metaPath, { force: true });
        throw err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(reason);
      }
      const afterSize = await stat(destPartPath).then(s => s.size, () => 0);
      if (!finishing && afterSize > beforeSize) stalledFailures = 0;
      else stalledFailures++;

      const timeLeft = deadline - Date.now();
      if (stalledFailures > maxRetries || attempt >= maxTotalAttempts || timeLeft <= 0) {
        throw err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(reason);
      }
      const backoffMs = lastRetryAfterMs ?? Math.min(15_000, 1000 * 2 ** Math.min(stalledFailures, 3));
      const sleepMs = Math.min(backoffMs, Math.max(0, timeLeft));
      emitProgress('retry', afterSize, currentTotalBytes, attempt, reason);
      if (sleepMs > 0) await sleepFn(sleepMs);
      stopIfCancelled();
    }
  }
}
