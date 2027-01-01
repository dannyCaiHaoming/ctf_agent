// 相依預抓的掛載常數、上限、拒絕錯誤與共用型別。
// 放在最底層：同目錄各模組都依賴它，它不依賴任何同目錄模組。

import type { PrefetchRunLimits } from '../allocation.js';
import type { Mount } from '../crate-prefetch.js';
import type { HostEnvironment } from '../host-env.js';
import { DEPS_MOUNT } from '../job-tools.js';

export const MAVEN_REPO_MOUNT = `${DEPS_MOUNT}/maven`;
export const MAVEN_SETTINGS_MOUNT = '/etc/maven/settings.xml';
export const RUNTIME_MOUNT_PREFIX = `${DEPS_MOUNT}/runtime`;
export const MAVEN_CENTRAL_HOST = 'repo1.maven.org';
export const DEFAULT_RUNTIME_ALLOWLIST = ['gds.oracle.com'] as const;
export const DEFAULT_RUNTIME_REDIRECT_ALLOWLIST: Readonly<Record<string, ReadonlyArray<RegExp>>> = {
  'gds.oracle.com': [/^objectstorage\.[a-z0-9-]+\.oraclecloud\.com$/]
};

export const DEP_CAPS = {
  pomFiles: 16,
  pomBytes: 1 << 20,
  mavenArtifacts: 200,
  mavenMaxDepth: 8,
  mavenArtifactBytes: 64 << 20,
  mavenTotalBytes: 512 << 20,
  runtimeUrls: 4,
  runtimeFileBytes: 1 << 30,
  runtimeTotalBytes: 1536 << 20,
  unpackFiles: 50_000,
  unpackBytes: 2 * 1024 * 1024 * 1024,
  maxRedirects: 5,
  timeoutMs: 300_000,
  idleTimeoutMs: 60_000,
  runtimeTimeoutMs: 3_600_000,
  runtimeMaxRetries: 4,
  runtimeMaxTotalAttempts: 20
} as const;

export class DepPrefetchFailed extends Error {
  constructor(readonly reason: string) { super(reason); }
}

/** 本題分到零份額的類別一律以這個原因略過。 */
export const ALLOCATION_ZERO = 'batch_allocation_zero';

/**
 * 本題一類預取接受的累積內容位元組。接受即計入：之後校驗、解壓失敗或重新下載都不退還。
 * 超出剩餘額度的那一段不接受。
 */
export class ByteMeter {
  #used = 0;
  constructor(readonly limit: number) {}
  get remaining(): number { return Math.max(0, this.limit - this.#used); }
  take(bytes: number): boolean {
    if (bytes > this.remaining) return false;
    this.#used += bytes;
    return true;
  }
}

export type DepLimits = Pick<PrefetchRunLimits, 'pomFiles' | 'textFiles' | 'textTotalBytes' | 'mavenArtifacts' | 'mavenTotalBytes' | 'runtimeUrls' | 'runtimeTotalBytes'>;

/** `bytes` 是材料內的原始大小；省略時以 `content` 的 UTF-8 長度計。 */
export interface FoundMaterialFile { challenge: string; path: string; content: string; bytes?: number }

export interface PomDependency {
  groupId: string;
  artifactId: string;
  version?: string;
  type?: string;
  scope?: string;
  optional?: boolean;
  classifier?: string;
  exclusions?: Array<{ groupId: string; artifactId: string }>;
}

export interface ParsedPom {
  groupId?: string;
  artifactId?: string;
  version?: string;
  packaging: string;
  parent?: { groupId: string; artifactId: string; version: string };
  properties: Record<string, string>;
  dependencyManagement: PomDependency[];
  dependencies: PomDependency[];
}

export type DnsRecord = { address: string; family: 4 | 6 };
export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>;

export interface TransportResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  chunks: Buffer[];
}

export type SafeTransportFn = (request: {
  url: URL;
  pinned: DnsRecord;
  timeoutMs: number;
  maxBytes: number;
  accept?: (bytes: number) => void;
  signal?: AbortSignal;
}) => Promise<TransportResponse>;

export interface SafeFetchOptions {
  allowlist: ReadonlySet<string>;
  maxBytes: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  maxRedirects?: number;
  allowFakeIpProxy?: boolean;
  proxyUrl?: string;
  redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>;
  dnsLookup?: DnsLookupFn;
  transport?: SafeTransportFn;
  /** 逐段回報接受的內容位元組；超過本題剩餘額度時拋出，傳輸隨即中止。 */
  accept?: (bytes: number) => void;
  signal?: AbortSignal;
}

export interface SafeStreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  stream: AsyncIterable<Uint8Array>;
  destroy?: () => void;
  isComplete?: () => boolean;
}

export type SafeStreamTransportFn = (request: {
  url: URL;
  pinned?: DnsRecord;
  headers: Record<string, string>;
  timeoutMs: number;
  idleTimeoutMs: number;
  maxBytes: number;
  proxyUrl?: string;
  signal?: AbortSignal;
}) => Promise<SafeStreamResponse>;

export interface DownloadProgressEvent {
  url: string;
  downloadedBytes: number;
  totalBytes?: number;
  bytesPerSec: number;
  attempt: number;
  resumedBytes: number;
  event: 'progress' | 'retry' | 'done';
  reason?: string;
}

export interface SafeDownloadOptions extends SafeFetchOptions {
  maxRetries?: number;
  maxTotalAttempts?: number;
  onProgress?: (event: DownloadProgressEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  streamTransport?: SafeStreamTransportFn;
}

export interface DepPrefetchOptions {
  image: string;
  materials: Array<{ challenge: string; dir: string }>;
  /** 本次預取可寫的快取。 */
  cacheDir: string;
  /** 唯讀預熱來源：只查不寫，接受的成品複製到 `cacheDir`。 */
  seedCacheDir?: string;
  stateDir: string;
  /** 本題累積上限；省略即全部上限。 */
  limits?: DepLimits;
  signal?: AbortSignal;
  docker?: string;
  /** 宿主環境 adapter；提供 docker 命令、平台參數與容器 user。 */
  hostEnv?: HostEnvironment;
  runtimeAllowlist?: ReadonlyArray<string>;
  allowFakeIpProxy?: boolean;
  proxyUrl?: string;
  runtimeTimeoutMs?: number;
  onProgress?: (event: DownloadProgressEvent) => void;
  redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>;
  fetch?: (url: string, options: {
    allowlist: ReadonlySet<string>;
    maxBytes: number;
    redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>;
    accept?: (bytes: number) => void;
    signal?: AbortSignal;
  }) => Promise<Uint8Array>;
  dnsLookup?: DnsLookupFn;
  scan?: (image: string, materials: DepPrefetchOptions['materials']) => Promise<{
    poms: FoundMaterialFile[];
    texts: FoundMaterialFile[];
    skipped: number;
  }>;
  inspectArch?: (image: string) => Promise<{ os: string; arch: string }>;
  unpack?: (params: { archivePath: string; destDir: string; image: string; docker: string }) => Promise<void>;
}

export interface MavenPrefetchSummary {
  result: 'ready' | 'skipped' | 'failed';
  reason?: string;
  pomFiles: Array<{ challenge: string; path: string; coords?: string }>;
  pomSkipped: number;
  artifacts: number;
  downloaded: number;
  cacheHits: number;
  bytes: number;
  skippedDependencies: number;
}

export interface RuntimePrefetchItem {
  url: string;
  slug: string;
  targetMount: string;
  sha256: string;
  bytes: number;
  cacheHit: boolean;
  resumedBytes?: number;
  status: 'ready' | 'failed';
  reason?: string;
}

export interface RuntimePrefetchSummary {
  result: 'ready' | 'skipped' | 'failed';
  reason?: string;
  candidates: number;
  items: RuntimePrefetchItem[];
  bytes: number;
}

export interface DepPrefetchRecord {
  result: 'ready' | 'skipped' | 'failed';
  reason?: string;
  durationMs: number;
  maven: MavenPrefetchSummary;
  runtimes: RuntimePrefetchSummary;
  mounts: Mount[];
  errors: string[];
}
