// 相依預抓的入口：編排掃描、Maven 與 runtime，並維持既有匯出面。
// 實作依職責放在 dep-prefetch/。

import type { Mount } from './crate-prefetch.js';
import { DEPS_MOUNT } from './job-tools.js';
import { defaultInspectArch, findDepsMaterials } from './dep-prefetch/archive.js';
import { prefetchMaven } from './dep-prefetch/maven.js';
import { safeOfficialFetch } from './dep-prefetch/network.js';
import { extractRuntimeUrls, prefetchRuntimes } from './dep-prefetch/runtimes.js';
import {
  DEFAULT_RUNTIME_ALLOWLIST, DEFAULT_RUNTIME_REDIRECT_ALLOWLIST, DepPrefetchFailed, type DepPrefetchOptions, type DepPrefetchRecord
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

/**
 * Prefetches Maven Central dependencies and allowlisted official runtimes before the run clock starts.
 * Never throws for ordinary failures: affected mounts are omitted and recorded in the audit output.
 */
export async function prefetchDeps(options: DepPrefetchOptions): Promise<DepPrefetchRecord> {
  const started = Date.now();
  const docker = options.docker ?? 'docker';
  const runtimeAllowlist = new Set((options.runtimeAllowlist ?? DEFAULT_RUNTIME_ALLOWLIST).map(h => h.toLowerCase()));
  const redirectHostPatterns = options.redirectHostPatterns ?? DEFAULT_RUNTIME_REDIRECT_ALLOWLIST;
  const fetchFn = options.fetch ?? (async (url, opts) => safeOfficialFetch(url, {
    allowlist: opts.allowlist,
    maxBytes: opts.maxBytes,
    allowFakeIpProxy: options.allowFakeIpProxy,
    proxyUrl: options.proxyUrl,
    redirectHostPatterns: opts.redirectHostPatterns,
    dnsLookup: options.dnsLookup
  }));
  const errors: string[] = [];

  try {
    const scanFn = options.scan ?? ((img, mats) => findDepsMaterials(img, mats, docker));
    const scanned = await scanFn(options.image, options.materials);
    const { os, arch } = options.inspectArch
      ? await options.inspectArch(options.image)
      : await defaultInspectArch(options.image, docker);

    const mavenRes = await prefetchMaven({
      poms: scanned.poms,
      skippedScan: scanned.skipped,
      cacheDir: options.cacheDir,
      stateDir: options.stateDir,
      fetchFn
    });
    if (mavenRes.summary.result === 'failed' && mavenRes.summary.reason) errors.push(`maven:${mavenRes.summary.reason}`);

    const candidateUrls = os === 'linux' ? extractRuntimeUrls(scanned.texts, arch, runtimeAllowlist) : [];
    const runtimeRes = await prefetchRuntimes({
      urls: candidateUrls,
      cacheDir: options.cacheDir,
      stateDir: options.stateDir,
      image: options.image,
      docker,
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
    const reason = err instanceof DepPrefetchFailed ? err.reason : 'error';
    return {
      result: 'failed',
      reason,
      durationMs: Date.now() - started,
      maven: {
        result: 'failed', reason, pomFiles: [], pomSkipped: 0,
        artifacts: 0, downloaded: 0, cacheHits: 0, bytes: 0, skippedDependencies: 0
      },
      runtimes: { result: 'skipped', candidates: 0, items: [], bytes: 0 },
      mounts: [],
      errors: [reason]
    };
  }
}
