// 相依預抓的入口：編排掃描、Maven 與 runtime，並維持既有匯出面。
// 實作依職責放在 dep-prefetch/。

import type { Mount } from './crate-prefetch.js';
import { DEPS_MOUNT } from './job-tools.js';
import { defaultInspectArch, findDepsMaterials, SCAN_TEXT_LIMIT } from './dep-prefetch/archive.js';
import { openSeed } from './dep-prefetch/files.js';
import { prefetchMaven } from './dep-prefetch/maven.js';
import { safeOfficialFetch } from './dep-prefetch/network.js';
import { extractRuntimeUrls, prefetchRuntimes } from './dep-prefetch/runtimes.js';
import {
  ALLOCATION_ZERO, DEFAULT_RUNTIME_ALLOWLIST, DEFAULT_RUNTIME_REDIRECT_ALLOWLIST, DEP_CAPS, DepPrefetchFailed, type DepLimits, type DepPrefetchOptions,
  type DepPrefetchRecord, type FoundMaterialFile, type MavenPrefetchSummary, type RuntimePrefetchSummary
} from './dep-prefetch/types.js';

export { DEPS_MOUNT, type Mount };
export { findDepsMaterials, safeUnpackInContainer } from './dep-prefetch/archive.js';
export { safeOfficialDownloadToFile, verifyArchiveMagic } from './dep-prefetch/download.js';
export { defaultHttpsStreamTransport, isForbiddenIp, safeOfficialFetch, type StreamRequestFn } from './dep-prefetch/network.js';
export { mavenSettingsXml, parsePomXml } from './dep-prefetch/pom.js';
export { extractRuntimeUrls } from './dep-prefetch/runtimes.js';
export {
  DEFAULT_RUNTIME_ALLOWLIST, DEFAULT_RUNTIME_REDIRECT_ALLOWLIST, DEP_CAPS, DepPrefetchFailed, MAVEN_CENTRAL_HOST, MAVEN_REPO_MOUNT, MAVEN_SETTINGS_MOUNT,
  RUNTIME_MOUNT_PREFIX, type DepPrefetchOptions, type DepPrefetchRecord, type DnsLookupFn, type DnsRecord, type DownloadProgressEvent, type FoundMaterialFile,
  type MavenPrefetchSummary, type ParsedPom, type PomDependency, type RuntimePrefetchItem, type RuntimePrefetchSummary, type SafeDownloadOptions,
  type SafeFetchOptions, type SafeStreamResponse, type SafeStreamTransportFn, type SafeTransportFn, type TransportResponse
} from './dep-prefetch/types.js';

const FULL_LIMITS: DepLimits = {
  pomFiles: DEP_CAPS.pomFiles, textFiles: SCAN_TEXT_LIMIT.files, textTotalBytes: SCAN_TEXT_LIMIT.totalBytes,
  mavenArtifacts: DEP_CAPS.mavenArtifacts, mavenTotalBytes: DEP_CAPS.mavenTotalBytes,
  runtimeUrls: DEP_CAPS.runtimeUrls, runtimeTotalBytes: DEP_CAPS.runtimeTotalBytes
};

const emptyMaven = (result: MavenPrefetchSummary['result'], reason: string): MavenPrefetchSummary =>
  ({ result, reason, pomFiles: [], pomSkipped: 0, artifacts: 0, downloaded: 0, cacheHits: 0, bytes: 0, skippedDependencies: 0 });
const emptyRuntimes = (reason?: string): RuntimePrefetchSummary => ({ result: 'skipped', ...(reason ? { reason } : {}), candidates: 0, items: [], bytes: 0 });

/** 掃描跑在容器內；host 端再核一次回傳的份數與大小，超出本題分配就整個預抓失敗。 */
function checkScan(poms: FoundMaterialFile[], texts: FoundMaterialFile[], limits: Pick<DepLimits, 'pomFiles' | 'textFiles' | 'textTotalBytes'>): void {
  const size = (file: FoundMaterialFile) => file.bytes ?? Buffer.byteLength(file.content);
  if (poms.length > limits.pomFiles || texts.length > limits.textFiles || poms.some(f => size(f) > DEP_CAPS.pomBytes) ||
      texts.some(f => size(f) > SCAN_TEXT_LIMIT.bytes) || texts.reduce((sum, f) => sum + size(f), 0) > limits.textTotalBytes) {
    throw new DepPrefetchFailed('scan_limit');
  }
}

/**
 * Prefetches Maven Central dependencies and allowlisted official runtimes before the run clock starts.
 * Never throws for ordinary failures: affected mounts are omitted and recorded in the audit output.
 */
export async function prefetchDeps(options: DepPrefetchOptions): Promise<DepPrefetchRecord> {
  const started = Date.now();
  const hostEnv = options.hostEnv;
  const docker = options.docker ?? hostEnv?.docker ?? 'docker';
  const runtimeAllowlist = new Set((options.runtimeAllowlist ?? DEFAULT_RUNTIME_ALLOWLIST).map(h => h.toLowerCase()));
  const redirectHostPatterns = options.redirectHostPatterns ?? DEFAULT_RUNTIME_REDIRECT_ALLOWLIST;
  const fetchFn = options.fetch ?? (async (url, opts) => safeOfficialFetch(url, {
    allowlist: opts.allowlist,
    maxBytes: opts.maxBytes,
    allowFakeIpProxy: options.allowFakeIpProxy,
    proxyUrl: options.proxyUrl,
    redirectHostPatterns: opts.redirectHostPatterns,
    dnsLookup: options.dnsLookup,
    ...(opts.accept ? { accept: opts.accept } : {}),
    ...(opts.signal ? { signal: opts.signal } : {})
  }));
  const errors: string[] = [];
  const { signal } = options;
  const limits = options.limits ?? FULL_LIMITS;
  // 某類分到零份額就整類略過：不掃描、不下載、不掛載，也不得套回預設值。
  const mavenZero = !limits.pomFiles || !limits.mavenArtifacts || !limits.mavenTotalBytes;
  const runtimeZero = !limits.textFiles || !limits.textTotalBytes || !limits.runtimeUrls || !limits.runtimeTotalBytes;
  if (mavenZero && runtimeZero) {
    return {
      result: 'skipped', reason: ALLOCATION_ZERO, durationMs: Date.now() - started,
      maven: emptyMaven('skipped', ALLOCATION_ZERO), runtimes: emptyRuntimes(ALLOCATION_ZERO), mounts: [], errors
    };
  }

  try {
    const seed = await openSeed(options.seedCacheDir, options.cacheDir);
    const scanLimits = {
      pomFiles: mavenZero ? 0 : limits.pomFiles, textFiles: runtimeZero ? 0 : limits.textFiles, textTotalBytes: runtimeZero ? 0 : limits.textTotalBytes
    };
    const scanFn = options.scan ?? ((img, mats) => findDepsMaterials(img, mats, docker, scanLimits, signal, hostEnv));
    const scanned = await scanFn(options.image, options.materials);
    const poms = mavenZero ? [] : scanned.poms, texts = runtimeZero ? [] : scanned.texts;
    checkScan(poms, texts, scanLimits);
    const { os, arch } = options.inspectArch
      ? await options.inspectArch(options.image)
      : await defaultInspectArch(options.image, docker, signal);

    const mavenRes = mavenZero ? { summary: emptyMaven('skipped', ALLOCATION_ZERO), mounts: [] } : await prefetchMaven({
      poms,
      skippedScan: scanned.skipped,
      cacheDir: options.cacheDir,
      ...(seed ? { seed } : {}),
      stateDir: options.stateDir,
      limits,
      ...(signal ? { signal } : {}),
      fetchFn
    });
    if (mavenRes.summary.result === 'failed' && mavenRes.summary.reason) errors.push(`maven:${mavenRes.summary.reason}`);

    const candidateUrls = !runtimeZero && os === 'linux' ? extractRuntimeUrls(texts, arch, runtimeAllowlist, limits.runtimeUrls) : [];
    const runtimeRes = runtimeZero ? { summary: emptyRuntimes(ALLOCATION_ZERO), mounts: [] } : await prefetchRuntimes({
      urls: candidateUrls,
      cacheDir: options.cacheDir,
      ...(seed ? { seed } : {}),
      stateDir: options.stateDir,
      limits,
      ...(signal ? { signal } : {}),
      image: options.image,
      docker,
      ...(hostEnv ? { hostEnv } : {}),
      allowlist: runtimeAllowlist,
      allowFakeIpProxy: options.allowFakeIpProxy,
      proxyUrl: options.proxyUrl,
      runtimeTimeoutMs: options.runtimeTimeoutMs,
      onProgress: options.onProgress,
      dnsLookup: options.dnsLookup,
      redirectHostPatterns,
      fetchOverride: options.fetch,
      unpackOverride: options.unpack
    });
    for (const item of runtimeRes.summary.items) {
      if (item.status === 'failed' && item.reason) errors.push(`runtime(${item.slug}):${item.reason}`);
    }

    const mounts = [...mavenRes.mounts, ...runtimeRes.mounts];
    const results = [mavenRes.summary.result, runtimeRes.summary.result];
    const overall: DepPrefetchRecord['result'] = mounts.length > 0
      ? 'ready'
      : results.includes('failed') ? 'failed' : 'skipped';

    return {
      result: overall,
      ...(overall === 'failed' ? { reason: errors[0] ?? 'failed' } : {}),
      durationMs: Date.now() - started,
      maven: mavenRes.summary,
      runtimes: runtimeRes.summary,
      mounts,
      errors
    };
  } catch (err) {
    const reason = signal?.aborted ? 'cancelled' : err instanceof DepPrefetchFailed ? err.reason : 'error';
    return {
      result: 'failed',
      reason,
      durationMs: Date.now() - started,
      maven: emptyMaven('failed', reason),
      runtimes: emptyRuntimes(),
      mounts: [],
      errors: [reason]
    };
  }
}
