// 官方 runtime 壓縮檔的 URL 萃取、快取、解壓與掛載。
// 組合下載與容器解壓，是 runtime 路徑的最上層。
// 本題接受的內容（快取、預熱來源、下載，含之後失敗的）都計入累積額度；共用可寫快取的同內容發布另持內容鎖。

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mount } from '../crate-prefetch.js';
import type { HostEnvironment } from '../host-env.js';
import { safeUnpackInContainer } from './archive.js';
import { safeOfficialDownloadToFile, verifyArchiveMagic } from './download.js';
import { fileExists, meteredFetch, openSeedFile, readCacheFile, readSeed, sha256File, sha256Hex, withCacheLock } from './files.js';
import {
  ByteMeter, DEFAULT_RUNTIME_ALLOWLIST, DEP_CAPS, DepPrefetchFailed, RUNTIME_MOUNT_PREFIX, type DepLimits, type DepPrefetchOptions, type DnsLookupFn,
  type DownloadProgressEvent, type FoundMaterialFile, type RuntimePrefetchSummary
} from './types.js';

const ALLOWED_ARCHIVE_EXTS = ['.tar.gz', '.tgz', '.tar.xz', '.zip'] as const;
const INDEX_BYTES = 64 << 10;
const OVER_TOTAL = 'runtime_total_limit';

function runtimeArchiveExt(pathname: string): string | undefined {
  const lower = pathname.toLowerCase();
  return ALLOWED_ARCHIVE_EXTS.find(ext => lower.endsWith(ext));
}

function sanitizeSlug(pathname: string, ext: string): string {
  const base = pathname.slice(pathname.lastIndexOf('/') + 1);
  const stem = base.slice(0, base.length - ext.length).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (stem || 'runtime').slice(0, 48);
}

function matchesArch(urlStr: string, targetArch: string): boolean {
  const lower = urlStr.toLowerCase();
  if (/(?:windows|win32|win64|macos|darwin|osx|\.(?:exe|dmg|pkg|msi)(?:$|\?))/.test(lower)) return false;
  const hasAarch64 = /(?:aarch64|arm64)/.test(lower);
  const hasX64 = /(?:x86_64|x64|amd64)/.test(lower);
  const has32 = /(?:i386|i686|x86(?!_64))/.test(lower);
  if (has32 && !hasAarch64 && !hasX64) return false;
  if (!hasAarch64 && !hasX64) return true;
  if (targetArch === 'arm64' || targetArch === 'aarch64') return hasAarch64;
  if (targetArch === 'amd64' || targetArch === 'x86_64' || targetArch === 'x64') return hasX64;
  return true;
}

function accept(meter: ByteMeter, bytes: number): void {
  if (!meter.take(bytes)) throw new DepPrefetchFailed(OVER_TOTAL);
}

/** 接受前先核對已知大小：超過單件或本題剩餘總額就拒絕這一項，不改走下載。 */
function requireRoom(bytes: number, meter: ByteMeter): void {
  if (bytes > DEP_CAPS.runtimeFileBytes) throw new DepPrefetchFailed('size_limit');
  if (bytes > meter.remaining) throw new DepPrefetchFailed(OVER_TOTAL);
}

/** `url-<urlKey>.json` 索引；不完整或不是這個 URL 的就當沒有。 */
function urlIndex(raw: Buffer | 'too_large' | undefined, url: string, ext: string): { sha256: string; bytes: number } | undefined {
  if (!Buffer.isBuffer(raw)) return undefined;
  try {
    const meta = JSON.parse(raw.toString('utf8')) as { url?: unknown; ext?: unknown; sha256?: unknown; bytes?: unknown };
    const { sha256, bytes } = meta;
    if (meta.url !== url || meta.ext !== ext || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
    return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 ? { sha256, bytes } : undefined;
  } catch { return undefined; }
}

/** 把預熱來源的壓縮檔複製成自己的暫存檔，同一次讀取算雜湊；內容超過 `maxBytes` 回 undefined。 */
async function copyArchive(source: FileHandle, target: string, maxBytes: number): Promise<{ sha256: string; bytes: number } | undefined> {
  const hash = createHash('sha256'), buffer = Buffer.alloc(1 << 20);
  const out = await open(target, 'wx');
  try {
    for (let bytes = 0; ;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return { sha256: hash.digest('hex'), bytes };
      bytes += bytesRead;
      if (bytes > maxBytes) return undefined;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      await out.writeFile(chunk);
    }
  } finally { await out.close(); }
}

/**
 * 從唯讀預熱來源取本 URL 的壓縮檔：索引、完整 SHA-256、位元組數與檔頭都通過，才回傳已複製到 `temp` 的結果。
 * 超過上限直接拒絕；缺檔或不符視為未命中，由呼叫端照原路徑下載。不信任來源裡的解壓目錄、標記、鎖或續傳檔。
 */
async function fromSeed(seed: string, url: string, urlKey: string, ext: string, temp: string, meter: ByteMeter): Promise<{ sha256: string; bytes: number } | undefined> {
  const index = urlIndex(await readSeed(seed, join('runtime', `url-${urlKey}.json`), INDEX_BYTES), url, ext);
  if (!index) return undefined;
  requireRoom(index.bytes, meter);
  const source = await openSeedFile(seed, join('runtime', `${index.sha256}${ext}`));
  if (!source) return undefined;
  const maxBytes = Math.min(DEP_CAPS.runtimeFileBytes, meter.remaining);
  let copied: { sha256: string; bytes: number } | undefined;
  try {
    requireRoom(source.size, meter);
    copied = await copyArchive(source.handle, temp, maxBytes);
  } finally { await source.handle.close(); }
  if (!copied) throw new DepPrefetchFailed(maxBytes === DEP_CAPS.runtimeFileBytes ? 'size_limit' : OVER_TOTAL);
  return copied.sha256 === index.sha256 && copied.bytes === index.bytes && await verifyArchiveMagic(temp, ext) ? copied : undefined;
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

/** Extracts unique allowlisted HTTPS runtime archive URLs matching the container OS and architecture. */
export function extractRuntimeUrls(
  texts: FoundMaterialFile[],
  targetArch: string,
  allowlist: ReadonlySet<string> = new Set(DEFAULT_RUNTIME_ALLOWLIST),
  limit: number = DEP_CAPS.runtimeUrls
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of texts) {
    for (const m of file.content.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
      let cleaned = m[0]!.replace(/[.,;:]+$/, '');
      let parsed: URL;
      try { parsed = new URL(cleaned); } catch { continue; }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
      if (parsed.port && parsed.port !== '443') continue;
      if (!allowlist.has(parsed.hostname.toLowerCase())) continue;
      if (!runtimeArchiveExt(parsed.pathname)) continue;
      if (!matchesArch(cleaned, targetArch)) continue;
      cleaned = parsed.toString();
      if (!seen.has(cleaned)) {
        if (out.length >= limit) return out;
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

export async function prefetchRuntimes(params: {
  urls: string[];
  cacheDir: string;
  /** 已解析的唯讀預熱根目錄。 */
  seed?: string;
  stateDir: string;
  /** 本題累積上限；省略即全部上限。 */
  limits?: Pick<DepLimits, 'runtimeTotalBytes'>;
  signal?: AbortSignal;
  image: string;
  docker: string;
  hostEnv?: HostEnvironment;
  allowlist: ReadonlySet<string>;
  allowFakeIpProxy?: boolean;
  proxyUrl?: string;
  runtimeTimeoutMs?: number;
  onProgress?: (event: DownloadProgressEvent) => void;
  dnsLookup?: DnsLookupFn;
  redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>;
  fetchOverride?: DepPrefetchOptions['fetch'];
  unpackOverride?: DepPrefetchOptions['unpack'];
}): Promise<{ summary: RuntimePrefetchSummary; mounts: Mount[] }> {
  const summary: RuntimePrefetchSummary = {
    result: 'skipped',
    candidates: params.urls.length,
    items: [],
    bytes: 0
  };
  if (!params.urls.length) return { summary, mounts: [] };

  const runtimeCacheDir = join(params.cacheDir, 'runtime');
  const unpackedCacheRoot = join(runtimeCacheDir, 'unpacked');
  const runtimeStageRoot = join(params.stateDir, 'deps', 'runtime');
  await mkdir(runtimeCacheDir, { recursive: true });
  await rm(runtimeStageRoot, { recursive: true, force: true });

  const mounts: Mount[] = [];
  const usedSlugs = new Set<string>();
  const { signal } = params;
  const meter = new ByteMeter((params.limits ?? DEP_CAPS).runtimeTotalBytes);
  let totalBytes = 0;

  for (const url of params.urls) {
    const parsed = new URL(url);
    const ext = runtimeArchiveExt(parsed.pathname) ?? '.tar.gz';
    const baseSlug = sanitizeSlug(parsed.pathname, ext);
    let slug = baseSlug;
    for (let n = 2; usedSlugs.has(slug); n++) slug = `${baseSlug.slice(0, 42)}-${n}`;
    usedSlugs.add(slug);

    const urlKey = sha256Hex(Buffer.from(url, 'utf8'));
    const urlMetaPath = join(runtimeCacheDir, `url-${urlKey}.json`);
    const lockPath = join(runtimeCacheDir, `lock-${urlKey}.lock`);
    const contentLock = (sha: string) => join(runtimeCacheDir, `lock-sha-${sha}.lock`);
    const targetMount = `${RUNTIME_MOUNT_PREFIX}/${slug}`;
    const destDir = join(runtimeStageRoot, slug);

    try {
      const staged = await withCacheLock(lockPath, async () => {
        let found: { sha256: string; bytes: number } | undefined;
        let cacheHit = false;
        /** 本次把壓縮檔放進快取（下載或預熱來源）；索引只在這時寫。 */
        let published = false;
        let created = false;
        let resumedBytes: number | undefined;
        const archiveOf = (sha: string) => join(runtimeCacheDir, `${sha}${ext}`);
        // 不同 URL 可能指向同一內容：發布與解壓都持內容鎖，只靠 URL 鎖不能判定唯一寫入者。
        const publish = (temp: string, sha: string) => withCacheLock(contentLock(sha), async () => {
          const existed = await fileExists(archiveOf(sha));
          await rename(temp, archiveOf(sha));
          published = true;
          created = !existed;
        }, signal);

        const index = urlIndex(await readCacheFile(urlMetaPath, INDEX_BYTES), url, ext);
        if (index) {
          const size = await stat(archiveOf(index.sha256)).then(s => s.isFile() ? s.size : undefined, () => undefined);
          if (size !== undefined) {
            requireRoom(size, meter);
            const digest = await sha256File(archiveOf(index.sha256)).catch(() => undefined);
            if (digest?.sha256 === index.sha256) {
              accept(meter, digest.bytes);
              found = digest;
              cacheHit = true;
            }
          }
        }

        const temp = join(runtimeCacheDir, `tmp-${randomUUID()}`);
        try {
          if (!found && params.seed) {
            const seeded = await fromSeed(params.seed, url, urlKey, ext, temp, meter);
            if (seeded) {
              accept(meter, seeded.bytes);
              await publish(temp, seeded.sha256);
              found = seeded;
              cacheHit = true;
            } else {
              await rm(temp, { force: true });
            }
          }

          if (!found) {
            const maxBytes = Math.min(DEP_CAPS.runtimeFileBytes, meter.remaining);
            if (maxBytes <= 0) throw new DepPrefetchFailed(OVER_TOTAL);
            if (params.fetchOverride) {
              const data = await meteredFetch(params.fetchOverride, url, {
                allowlist: params.allowlist,
                maxBytes,
                ...(params.redirectHostPatterns ? { redirectHostPatterns: params.redirectHostPatterns } : {}),
                ...(signal ? { signal } : {})
              }, meter, OVER_TOTAL);
              if (!data.length) throw new DepPrefetchFailed('empty_runtime');
              if (data.length > DEP_CAPS.runtimeFileBytes) throw new DepPrefetchFailed('size_limit');
              found = { sha256: sha256Hex(data), bytes: data.length };
              await writeFile(temp, data, { flag: 'wx' });
              await publish(temp, found.sha256);
            } else {
              const partPath = join(runtimeCacheDir, `tmp-${urlKey}.part`);
              const dl = await safeOfficialDownloadToFile(url, partPath, {
                allowlist: params.allowlist,
                maxBytes,
                timeoutMs: params.runtimeTimeoutMs ?? DEP_CAPS.runtimeTimeoutMs,
                idleTimeoutMs: DEP_CAPS.idleTimeoutMs,
                maxRetries: DEP_CAPS.runtimeMaxRetries,
                allowFakeIpProxy: params.allowFakeIpProxy,
                proxyUrl: params.proxyUrl,
                redirectHostPatterns: params.redirectHostPatterns,
                dnsLookup: params.dnsLookup,
                onProgress: params.onProgress,
                accept: bytes => accept(meter, bytes),
                ...(signal ? { signal } : {})
              });
              if (!(await verifyArchiveMagic(partPath, ext))) {
                await rm(partPath, { force: true });
                await rm(`${partPath}.json`, { force: true });
                throw new DepPrefetchFailed('corrupt_archive');
              }
              found = { sha256: dl.sha256, bytes: dl.bytes };
              resumedBytes = dl.resumedBytes;
              await publish(partPath, dl.sha256);
            }
          }
        } finally {
          await rm(temp, { force: true });
        }

        const archiveSha = found.sha256, archiveBytes = found.bytes, archivePath = archiveOf(archiveSha);
        let mountSource: string;
        if (params.unpackOverride) {
          await params.unpackOverride({ archivePath, destDir, image: params.image, docker: params.docker });
          await stat(destDir);
          mountSource = destDir;
        } else {
          mountSource = await withCacheLock(contentLock(archiveSha), async () => {
            const cachedUnpacked = join(unpackedCacheRoot, archiveSha);
            const readyMarker = join(cachedUnpacked, '.ctf-ready');
            if (await fileExists(readyMarker)) return cachedUnpacked;
            await mkdir(unpackedCacheRoot, { recursive: true });
            const tmpUnpack = join(unpackedCacheRoot, `${archiveSha}.tmp-${randomUUID()}`);
            try {
              await safeUnpackInContainer({ archivePath, destDir: tmpUnpack, image: params.image, docker: params.docker, ...(params.hostEnv ? { hostEnv: params.hostEnv } : {}), ...(signal ? { signal } : {}) });
              await writeFile(join(tmpUnpack, '.ctf-ready'), JSON.stringify({ sha256: archiveSha, slug, url }, null, 2));
              // 沒有 ready 標記的目錄從未被掛載，可以換掉；有標記的一律沿用、不刪。
              await rm(cachedUnpacked, { recursive: true, force: true });
              await rename(tmpUnpack, cachedUnpacked);
            } catch (unpackErr) {
              if (created && !cacheHit && !params.fetchOverride) await rm(archivePath, { force: true });
              throw unpackErr;
            } finally {
              await rm(tmpUnpack, { recursive: true, force: true });
            }
            return cachedUnpacked;
          }, signal);
        }

        if (published) {
          const meta = JSON.stringify({ url, sha256: archiveSha, ext, slug, bytes: archiveBytes }, null, 2);
          await writeAtomic(join(runtimeCacheDir, `${archiveSha}.meta.json`), meta);
          await writeAtomic(urlMetaPath, meta);
        }

        return { archiveSha, archiveBytes, cacheHit, resumedBytes, mountSource };
      }, signal);

      totalBytes += staged.archiveBytes;
      mounts.push({ source: staged.mountSource, target: targetMount });
      summary.items.push({
        url,
        slug,
        targetMount,
        sha256: staged.archiveSha,
        bytes: staged.archiveBytes,
        cacheHit: staged.cacheHit,
        ...(staged.resumedBytes !== undefined ? { resumedBytes: staged.resumedBytes } : {}),
        status: 'ready'
      });
    } catch (err) {
      await rm(destDir, { recursive: true, force: true });
      const reason = signal?.aborted ? 'cancelled' : err instanceof DepPrefetchFailed ? err.reason : 'runtime_error';
      summary.items.push({ url, slug, targetMount, sha256: '', bytes: 0, cacheHit: false, status: 'failed', reason });
    }
  }

  summary.bytes = totalBytes;
  if (mounts.length === summary.items.length) summary.result = 'ready';
  else if (mounts.length > 0) summary.result = 'ready';
  else {
    summary.result = 'failed';
    summary.reason = summary.items[0]?.reason ?? 'runtime_failed';
  }
  return { summary, mounts };
}
