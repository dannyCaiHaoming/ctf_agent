// 官方 runtime 壓縮檔的 URL 萃取、快取、解壓與掛載。
// 組合下載與容器解壓，是 runtime 路徑的最上層。

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mount } from '../crate-prefetch.js';
import { safeUnpackInContainer } from './archive.js';
import { safeOfficialDownloadToFile, verifyArchiveMagic } from './download.js';
import { fileExists, sha256File, sha256Hex, withCacheLock } from './files.js';
import {
  DEFAULT_RUNTIME_ALLOWLIST, DEP_CAPS, DepPrefetchFailed, RUNTIME_MOUNT_PREFIX, type DepPrefetchOptions, type DnsLookupFn, type DownloadProgressEvent,
  type FoundMaterialFile, type RuntimePrefetchSummary
} from './types.js';

const ALLOWED_ARCHIVE_EXTS = ['.tar.gz', '.tgz', '.tar.xz', '.zip'] as const;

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

/** Extracts unique allowlisted HTTPS runtime archive URLs matching the container OS and architecture. */
export function extractRuntimeUrls(
  texts: FoundMaterialFile[],
  targetArch: string,
  allowlist: ReadonlySet<string> = new Set(DEFAULT_RUNTIME_ALLOWLIST)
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
        seen.add(cleaned);
        out.push(cleaned);
        if (out.length >= DEP_CAPS.runtimeUrls) return out;
      }
    }
  }
  return out;
}

export async function prefetchRuntimes(params: {
  urls: string[];
  cacheDir: string;
  stateDir: string;
  image: string;
  docker: string;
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
    const targetMount = `${RUNTIME_MOUNT_PREFIX}/${slug}`;
    const destDir = join(runtimeStageRoot, slug);

    try {
      const staged = await withCacheLock(lockPath, async () => {
        let archivePath = '';
        let archiveSha = '';
        let archiveBytes = 0;
        let cacheHit = false;
        let resumedBytes: number | undefined;

        if (await fileExists(urlMetaPath)) {
          try {
            const meta = JSON.parse(await readFile(urlMetaPath, 'utf8')) as { sha256: string; ext: string; bytes: number };
            const candidatePath = join(runtimeCacheDir, `${meta.sha256}${meta.ext}`);
            if (/^[0-9a-f]{64}$/.test(meta.sha256) && await fileExists(candidatePath)) {
              const digest = await sha256File(candidatePath);
              if (digest.sha256 === meta.sha256) {
                archivePath = candidatePath;
                archiveSha = meta.sha256;
                archiveBytes = digest.bytes;
                cacheHit = true;
              }
            }
          } catch { /* re-download if cache index corrupt */ }
        }

        if (!cacheHit) {
          const remaining = DEP_CAPS.runtimeTotalBytes - totalBytes;
          const maxThis = Math.min(DEP_CAPS.runtimeFileBytes, remaining);
          if (maxThis <= 0) throw new DepPrefetchFailed('runtime_total_limit');
          if (params.fetchOverride) {
            const data = await params.fetchOverride(url, {
              allowlist: params.allowlist,
              maxBytes: maxThis,
              ...(params.redirectHostPatterns ? { redirectHostPatterns: params.redirectHostPatterns } : {})
            });
            if (!data.length) throw new DepPrefetchFailed('empty_runtime');
            archiveSha = sha256Hex(data);
            archiveBytes = data.length;
            archivePath = join(runtimeCacheDir, `${archiveSha}${ext}`);
            await writeFile(archivePath, data);
          } else {
            const partPath = join(runtimeCacheDir, `tmp-${urlKey}.part`);
            const dl = await safeOfficialDownloadToFile(url, partPath, {
              allowlist: params.allowlist,
              maxBytes: maxThis,
              timeoutMs: params.runtimeTimeoutMs ?? DEP_CAPS.runtimeTimeoutMs,
              idleTimeoutMs: DEP_CAPS.idleTimeoutMs,
              maxRetries: DEP_CAPS.runtimeMaxRetries,
              allowFakeIpProxy: params.allowFakeIpProxy,
              proxyUrl: params.proxyUrl,
              redirectHostPatterns: params.redirectHostPatterns,
              dnsLookup: params.dnsLookup,
              onProgress: params.onProgress
            });
            if (!(await verifyArchiveMagic(partPath, ext))) {
              await rm(partPath, { force: true });
              await rm(`${partPath}.json`, { force: true });
              throw new DepPrefetchFailed('corrupt_archive');
            }
            archiveSha = dl.sha256;
            archiveBytes = dl.bytes;
            resumedBytes = dl.resumedBytes;
            archivePath = join(runtimeCacheDir, `${archiveSha}${ext}`);
            await rename(partPath, archivePath);
          }
        }

        if (totalBytes + archiveBytes > DEP_CAPS.runtimeTotalBytes) throw new DepPrefetchFailed('runtime_total_limit');

        let mountSource: string;
        if (params.unpackOverride) {
          await params.unpackOverride({ archivePath, destDir, image: params.image, docker: params.docker });
          await stat(destDir);
          mountSource = destDir;
        } else {
          const cachedUnpacked = join(unpackedCacheRoot, archiveSha);
          const readyMarker = join(cachedUnpacked, '.ctf-ready');
          if (await fileExists(readyMarker)) {
            mountSource = cachedUnpacked;
          } else {
            await mkdir(unpackedCacheRoot, { recursive: true });
            const tmpUnpack = join(unpackedCacheRoot, `${archiveSha}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
            try {
              await safeUnpackInContainer({ archivePath, destDir: tmpUnpack, image: params.image, docker: params.docker });
              await writeFile(join(tmpUnpack, '.ctf-ready'), JSON.stringify({ sha256: archiveSha, slug, url }, null, 2));
              if (await fileExists(readyMarker)) {
                await rm(tmpUnpack, { recursive: true, force: true });
              } else {
                await rm(cachedUnpacked, { recursive: true, force: true });
                await rename(tmpUnpack, cachedUnpacked);
              }
            } catch (unpackErr) {
              await rm(tmpUnpack, { recursive: true, force: true });
              if (!cacheHit && !params.fetchOverride) await rm(archivePath, { force: true });
              throw unpackErr;
            }
            mountSource = cachedUnpacked;
          }
        }

        if (!cacheHit) {
          await writeFile(join(runtimeCacheDir, `${archiveSha}.meta.json`), JSON.stringify({ url, sha256: archiveSha, ext, slug, bytes: archiveBytes }, null, 2));
          await writeFile(urlMetaPath, JSON.stringify({ url, sha256: archiveSha, ext, slug, bytes: archiveBytes }, null, 2));
        }

        return { archiveSha, archiveBytes, cacheHit, resumedBytes, mountSource };
      });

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
      const reason = err instanceof DepPrefetchFailed ? err.reason : 'runtime_error';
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
