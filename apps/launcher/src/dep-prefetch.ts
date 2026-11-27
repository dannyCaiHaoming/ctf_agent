import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { once } from 'node:events';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { promisify } from 'node:util';
import type { Mount } from './crate-prefetch.js';
import { DEPS_MOUNT } from './job-tools.js';

export { DEPS_MOUNT, type Mount };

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

const SCAN_TEXT_LIMIT = { files: 64, bytes: 256 << 10, totalBytes: 4 << 20 } as const;
const SAFE_COORD_RE = /^[A-Za-z0-9._+-]+$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]+$/;
const ALLOWED_ARCHIVE_EXTS = ['.tar.gz', '.tgz', '.tar.xz', '.zip'] as const;
const EXEC = promisify(execFile);

export class DepPrefetchFailed extends Error {
  constructor(readonly reason: string) { super(reason); }
}

export interface FoundMaterialFile { challenge: string; path: string; content: string }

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
  cacheDir: string;
  stateDir: string;
  docker?: string;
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

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function sha1Hex(data: Uint8Array): string {
  return createHash('sha1').update(data).digest('hex');
}

async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buf);
    bytes += buf.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

function isForbiddenIpv4Bytes(a: number, b: number, c: number, allowFakeIpProxy = false): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return !allowFakeIpProxy; // Benchmarking / Fake-IP TUN range
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function parseIpv6Hextets(ip: string): number[] | undefined {
  const lower = ip.toLowerCase();
  const dbl = lower.split('::');
  if (dbl.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return undefined;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (dbl.length === 1) {
    const h = parseSide(dbl[0]!);
    return h && h.length === 8 ? h : undefined;
  }
  const left = parseSide(dbl[0]!);
  const right = parseSide(dbl[1]!);
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** Rejects loopback, private, link-local, metadata, CGNAT, multicast, unspecified, and IPv4-mapped ranges. */
export function isForbiddenIp(ip: string, options?: { allowFakeIpProxy?: boolean }): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  if (!trimmed || trimmed.includes('%')) return true;
  const family = isIP(trimmed);
  if (family === 4) {
    const v4 = parseIpv4Octets(trimmed);
    return !v4 || isForbiddenIpv4Bytes(v4[0], v4[1], v4[2], Boolean(options?.allowFakeIpProxy));
  }
  if (family === 6) {
    const h = parseIpv6Hextets(trimmed);
    if (!h) return true;
    const allZeroExceptLast = h.slice(0, 7).every(x => x === 0);
    if (allZeroExceptLast && (h[7] === 0 || h[7] === 1)) return true; // :: and ::1
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if ((h[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard
    // IPv4-mapped ::ffff:0:0/96 & IPv4-compatible ::/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0)) {
      return isForbiddenIpv4Bytes(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8);
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isForbiddenIpv4Bytes(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8);
    }
    // 6to4 2002::/16 & NAT64 64:ff9b::/96
    if (h[0] === 0x2002) return isForbiddenIpv4Bytes(h[1]! >> 8, h[1]! & 0xff, h[2]! >> 8);
    if (h[0] === 0x0064 && h[1] === 0xff9b) return isForbiddenIpv4Bytes(h[6]! >> 8, h[6]! & 0xff, h[7]! >> 8);
    return false;
  }
  return true;
}

async function defaultDnsLookup(hostname: string): Promise<DnsRecord[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

export type StreamRequestFn = (options: RequestOptions, cb?: (res: IncomingMessage) => void) => ClientRequest;

async function openProxyTlsSocket(proxyUrl: string, targetHost: string, timeoutMs: number) {
  let parsed: URL;
  try { parsed = new URL(proxyUrl); } catch { throw new DepPrefetchFailed('network:bad_proxy_url'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new DepPrefetchFailed('network:bad_proxy_scheme');
  if (!parsed.hostname) throw new DepPrefetchFailed('network:bad_proxy_url');
  const proxyPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const connectHeaders: Record<string, string> = { Host: `${targetHost}:443` };
  if (parsed.username || parsed.password) {
    const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
    connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
  }
  const proxyReqFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<ReturnType<typeof tlsConnect>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proxyReq.destroy();
      reject(new DepPrefetchFailed('timeout'));
    }, timeoutMs);

    const fail = (err: Error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    };

    const proxyReq = proxyReqFn({
      host: parsed.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers: connectHeaders
    });

    proxyReq.once('connect', (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        fail(new DepPrefetchFailed(`network:proxy_${proxyRes.statusCode ?? 0}`));
        return;
      }
      const tlsSock = tlsConnect({ socket, servername: targetHost });
      tlsSock.once('secureConnect', () => {
        clearTimeout(timer);
        if (settled) { tlsSock.destroy(); return; }
        settled = true;
        resolve(tlsSock);
      });
      tlsSock.once('error', err => fail(new DepPrefetchFailed(`network:tls_${err.message}`)));
    });
    proxyReq.once('error', err => fail(new DepPrefetchFailed(`network:proxy_${err.message}`)));
    proxyReq.end();
  });
}

/**
 * Streams an HTTPS response without entering flowing mode before consumer iteration.
 * Keeps `res.pause()` until `for await` starts reading, resetting idle timeout per chunk consumed.
 */
export async function defaultHttpsStreamTransport(params: {
  url: URL;
  pinned?: DnsRecord;
  headers?: Record<string, string>;
  timeoutMs: number;
  idleTimeoutMs: number;
  proxyUrl?: string;
  requestImpl?: StreamRequestFn;
}): Promise<SafeStreamResponse> {
  const host = params.url.hostname;
  const tunnelSocket = params.proxyUrl ? await openProxyTlsSocket(params.proxyUrl, host, Math.min(params.idleTimeoutMs, params.timeoutMs)) : undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    let streamErr: Error | undefined;
    let totalTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    const clearTimers = () => {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = undefined; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
    };

    const fail = (err: Error) => {
      clearTimers();
      streamErr = err;
      if (activeRes && !activeRes.destroyed) activeRes.destroy(err);
      if (!settled) {
        settled = true;
        req.destroy();
        tunnelSocket?.destroy();
        reject(err);
      } else {
        req.destroy(err);
      }
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new DepPrefetchFailed('timeout')), params.idleTimeoutMs);
    };

    const reqOptions: RequestOptions = {
      hostname: host,
      port: params.url.port ? Number(params.url.port) : 443,
      path: params.url.pathname + params.url.search,
      method: 'GET',
      servername: host,
      headers: { 'user-agent': 'ctf-agent-launcher', ...params.headers },
      ...(tunnelSocket ? { agent: false, createConnection: () => tunnelSocket } : {}),
      ...(!tunnelSocket && params.pinned ? {
        lookup: ((_name, opts, cb) => {
          if (typeof opts === 'object' && opts && opts.all) {
            cb(null, [{ address: params.pinned!.address, family: params.pinned!.family }] as never);
          } else {
            (cb as (err: NodeJS.ErrnoException | null, addr: string, family: number) => void)(
              null, params.pinned!.address, params.pinned!.family
            );
          }
        }) as RequestOptions['lookup']
      } : {})
    };

    const reqFn = params.requestImpl ?? httpsRequest;
    const req = reqFn(reqOptions, (res: IncomingMessage) => {
      activeRes = res;
      res.pause();
      resetIdle();
      res.on('error', err => {
        streamErr = err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(`network:${err.message}`);
        clearTimers();
      });

      async function* bodyStream(): AsyncGenerator<Uint8Array> {
        try {
          if (streamErr) throw streamErr;
          for await (const raw of res) {
            resetIdle();
            yield Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          }
          if (streamErr) throw streamErr;
        } finally {
          clearTimers();
        }
      }

      settled = true;
      resolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        stream: bodyStream(),
        destroy: () => { clearTimers(); res.destroy(); },
        isComplete: () => res.complete
      });
    });

    totalTimer = setTimeout(() => fail(new DepPrefetchFailed('timeout')), params.timeoutMs);
    resetIdle();
    req.on('error', err => fail(err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(`network:${err.message}`)));
    req.end();
  });
}

async function defaultHttpsTransport(params: {
  url: URL;
  pinned?: DnsRecord;
  timeoutMs: number;
  idleTimeoutMs?: number;
  proxyUrl?: string;
  maxBytes: number;
}): Promise<TransportResponse> {
  const res = await defaultHttpsStreamTransport({
    url: params.url,
    pinned: params.pinned,
    timeoutMs: params.timeoutMs,
    idleTimeoutMs: params.idleTimeoutMs ?? DEP_CAPS.idleTimeoutMs,
    proxyUrl: params.proxyUrl
  });
  const clHeader = res.headers['content-length'];
  const clValue = typeof clHeader === 'string' ? Number(clHeader) : Number.NaN;
  const isRedirect = res.statusCode >= 300 && res.statusCode < 400 && Boolean(res.headers.location);
  if (!isRedirect && Number.isFinite(clValue) && clValue > params.maxBytes) {
    res.destroy?.();
    throw new DepPrefetchFailed('size_limit');
  }
  if (isRedirect) {
    res.destroy?.();
    return { statusCode: res.statusCode, headers: res.headers, chunks: [] };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const raw of res.stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > params.maxBytes) {
        res.destroy?.();
        throw new DepPrefetchFailed('size_limit');
      }
      chunks.push(chunk);
    }
  } catch (err) {
    res.destroy?.();
    if (err instanceof DepPrefetchFailed) throw err;
    throw new DepPrefetchFailed(`network:${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.isComplete && !res.isComplete()) throw new DepPrefetchFailed('network:truncated');
  return { statusCode: res.statusCode, headers: res.headers, chunks };
}

function validateAllowedHttpsUrl(rawUrl: string, allowlist: ReadonlySet<string>): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new DepPrefetchFailed('invalid_url'); }
  if (parsed.protocol !== 'https:') throw new DepPrefetchFailed('scheme_denied');
  if (parsed.username || parsed.password) throw new DepPrefetchFailed('credentials_denied');
  if (parsed.port && parsed.port !== '443') throw new DepPrefetchFailed('port_denied');
  const host = parsed.hostname.toLowerCase();
  if (!host || !allowlist.has(host)) throw new DepPrefetchFailed('host_denied');
  return parsed;
}

function validateRedirectHttpsUrl(
  rawUrl: string,
  prevHost: string,
  allowlist: ReadonlySet<string>,
  redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>
): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new DepPrefetchFailed('invalid_url'); }
  if (parsed.protocol !== 'https:') throw new DepPrefetchFailed('scheme_denied');
  if (parsed.username || parsed.password) throw new DepPrefetchFailed('credentials_denied');
  if (parsed.port && parsed.port !== '443') throw new DepPrefetchFailed('port_denied');
  const host = parsed.hostname.toLowerCase();
  const allowedByPattern = redirectHostPatterns?.[prevHost]?.some(re => re.test(host)) ?? false;
  if (!host || (!allowlist.has(host) && !allowedByPattern)) throw new DepPrefetchFailed('host_denied');
  return parsed;
}

/**
 * Fetches an official artifact over HTTPS only, checking host allowlists, DNS SSRF blocks,
 * manual redirect hops, byte caps, and socket IP pinning on every hop.
 */
export async function safeOfficialFetch(urlString: string, options: SafeFetchOptions): Promise<Uint8Array> {
  const timeoutMs = options.timeoutMs ?? DEP_CAPS.timeoutMs;
  const maxRedirects = options.maxRedirects ?? DEP_CAPS.maxRedirects;
  const lookup = options.dnsLookup ?? defaultDnsLookup;
  const transport = options.transport ?? defaultHttpsTransport;

  let current = validateAllowedHttpsUrl(urlString, options.allowlist);
  for (let hop = 0; ; hop++) {
    const host = current.hostname.toLowerCase();
    let pinned: DnsRecord | undefined;
    if (options.proxyUrl) {
      if (isIP(host) !== 0) throw new DepPrefetchFailed('host_denied');
    } else {
      const records = await lookup(host);
      if (!records.length || records.some(r => isForbiddenIp(r.address, { allowFakeIpProxy: options.allowFakeIpProxy }))) {
        throw new DepPrefetchFailed('ssrf_blocked');
      }
      pinned = records[0]!;
    }
    const res = await transport({
      url: current,
      pinned: pinned ?? { address: host, family: 4 },
      timeoutMs,
      maxBytes: options.maxBytes
    });

    if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303 || res.statusCode === 307 || res.statusCode === 308) {
      if (hop >= maxRedirects) throw new DepPrefetchFailed('too_many_redirects');
      const rawLoc = res.headers.location;
      const loc = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!loc) throw new DepPrefetchFailed('bad_redirect');
      current = validateRedirectHttpsUrl(new URL(loc, current).toString(), host, options.allowlist, options.redirectHostPatterns);
      continue;
    }

    if (res.statusCode !== 200) throw new DepPrefetchFailed(`http_${res.statusCode}`);
    const body = Buffer.concat(res.chunks);
    if (body.length > options.maxBytes) throw new DepPrefetchFailed('size_limit');
    return body;
  }
}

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
  onChunk?: (currentBytes: number) => void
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
  const sleepFn = options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const metaPath = `${destPartPath}.json`;
  const startedAt = Date.now();
  const deadline = startedAt + totalTimeoutMs;

  await mkdir(dirname(destPartPath), { recursive: true });
  const initialState = await readPartState(destPartPath, metaPath, urlString, options.maxBytes);
  const initialOffset = initialState.offset;
  let resumedBytes = initialOffset;
  let stalledFailures = 0;

  const emitProgress = (event: 'progress' | 'retry' | 'done', downloadedBytes: number, totalBytes: number | undefined, attempt: number, reason?: string) => {
    if (!options.onProgress) return;
    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const bytesPerSec = Math.round(Math.max(0, downloadedBytes - initialOffset) / elapsedSec);
    options.onProgress({ url: urlString, downloadedBytes, totalBytes, bytesPerSec, attempt, resumedBytes, event, ...(reason ? { reason } : {}) });
  };

  for (let attempt = 1; ; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new DepPrefetchFailed('timeout');

    const { offset, meta } = await readPartState(destPartPath, metaPath, urlString, options.maxBytes);
    const beforeSize = offset;
    if (meta?.totalBytes !== undefined && offset === meta.totalBytes && offset > 0) {
      const digest = await sha256File(destPartPath);
      await rm(metaPath, { force: true });
      emitProgress('done', digest.bytes, digest.bytes, attempt);
      return { bytes: digest.bytes, sha256: digest.sha256, resumedBytes: initialOffset, attempts: attempt };
    }

    let activeRes: SafeStreamResponse | undefined;
    let lastRetryAfterMs: number | undefined;
    let currentTotalBytes: number | undefined = meta?.totalBytes;
    try {
      const reqHeaders: Record<string, string> = { 'user-agent': 'ctf-agent-launcher' };
      if (offset > 0) {
        reqHeaders.range = `bytes=${offset}-`;
        if (meta?.etag) reqHeaders['if-range'] = meta.etag;
      }

      let current = validateAllowedHttpsUrl(urlString, options.allowlist);
      for (let hop = 0; ; hop++) {
        const host = current.hostname.toLowerCase();
        let pinned: DnsRecord | undefined;
        if (options.proxyUrl) {
          if (isIP(host) !== 0) throw new DepPrefetchFailed('host_denied');
        } else {
          const records = await lookup(host);
          if (!records.length || records.some(r => isForbiddenIp(r.address, { allowFakeIpProxy: options.allowFakeIpProxy }))) {
            throw new DepPrefetchFailed('ssrf_blocked');
          }
          pinned = records[0]!;
        }
        const hopBudget = Math.max(1, deadline - Date.now());
        activeRes = await transport({
          url: current,
          pinned,
          headers: reqHeaders,
          timeoutMs: hopBudget,
          idleTimeoutMs: Math.min(idleTimeoutMs, hopBudget),
          maxBytes: options.maxBytes,
          ...(options.proxyUrl ? { proxyUrl: options.proxyUrl } : {})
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
          const digest = await sha256File(destPartPath);
          await rm(metaPath, { force: true });
          emitProgress('done', digest.bytes, digest.bytes, attempt);
          return { bytes: digest.bytes, sha256: digest.sha256, resumedBytes: initialOffset, attempts: attempt };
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
          res.isComplete, bytes => emitProgress('progress', bytes, expectedTotal, attempt)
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
          res.isComplete, bytes => emitProgress('progress', bytes, expectedTotal, attempt)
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

      const digest = await sha256File(destPartPath);
      await rm(metaPath, { force: true });
      emitProgress('done', digest.bytes, digest.bytes, attempt);
      return { bytes: digest.bytes, sha256: digest.sha256, resumedBytes, attempts: attempt };
    } catch (err) {
      activeRes?.destroy?.();
      const reason = err instanceof DepPrefetchFailed ? err.reason : `network:${err instanceof Error ? err.message : String(err)}`;
      const retryable = reason === 'timeout' || reason.startsWith('network:') ||
        reason === 'http_429' || reason === 'http_502' || reason === 'http_503' || reason === 'http_504';
      if (!retryable) {
        await rm(destPartPath, { force: true });
        await rm(metaPath, { force: true });
        throw err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(reason);
      }
      const afterSize = await stat(destPartPath).then(s => s.size, () => 0);
      if (afterSize > beforeSize) stalledFailures = 0;
      else stalledFailures++;

      const timeLeft = deadline - Date.now();
      if (stalledFailures > maxRetries || attempt >= maxTotalAttempts || timeLeft <= 0) {
        throw err instanceof DepPrefetchFailed ? err : new DepPrefetchFailed(reason);
      }
      const backoffMs = lastRetryAfterMs ?? Math.min(15_000, 1000 * 2 ** Math.min(stalledFailures, 3));
      const sleepMs = Math.min(backoffMs, Math.max(0, timeLeft));
      emitProgress('retry', afterSize, currentTotalBytes, attempt, reason);
      if (sleepMs > 0) await sleepFn(sleepMs);
    }
  }
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractFirstBlock(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  return re.exec(xml)?.[1];
}

function extractAllBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  const out: string[] = [];
  for (const m of xml.matchAll(re)) out.push(m[1]!);
  return out;
}

function extractTagText(xml: string, tag: string): string | undefined {
  const raw = extractFirstBlock(xml, tag);
  if (raw === undefined) return undefined;
  const trimmed = decodeXmlEntities(raw).trim();
  return trimmed || undefined;
}

function stripNamedBlocks(xml: string, tags: ReadonlyArray<string>): string {
  let out = xml;
  for (const tag of tags) {
    out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  return out;
}

function parseDepEntry(block: string): PomDependency | undefined {
  const exclusionsBlock = extractFirstBlock(block, 'exclusions');
  const cleaned = stripNamedBlocks(block, ['exclusions']);
  const groupId = extractTagText(cleaned, 'groupId');
  const artifactId = extractTagText(cleaned, 'artifactId');
  if (!groupId || !artifactId) return undefined;
  const version = extractTagText(cleaned, 'version');
  const type = extractTagText(cleaned, 'type');
  const scope = extractTagText(cleaned, 'scope');
  const optionalRaw = extractTagText(cleaned, 'optional');
  const classifier = extractTagText(cleaned, 'classifier');
  const exclusions = exclusionsBlock
    ? extractAllBlocks(exclusionsBlock, 'exclusion')
        .map(ex => ({ groupId: extractTagText(ex, 'groupId') ?? '', artifactId: extractTagText(ex, 'artifactId') ?? '' }))
        .filter(ex => ex.groupId && ex.artifactId)
    : undefined;
  return {
    groupId,
    artifactId,
    ...(version ? { version } : {}),
    ...(type ? { type } : {}),
    ...(scope ? { scope } : {}),
    ...(optionalRaw ? { optional: optionalRaw.toLowerCase() === 'true' } : {}),
    ...(classifier ? { classifier } : {}),
    ...(exclusions?.length ? { exclusions } : {})
  };
}

/** Parses essential Maven coordinates, parent, properties, dependencyManagement, and dependencies from pom.xml. */
export function parsePomXml(xml: string): ParsedPom {
  const clean = stripXmlComments(xml);
  const projectBody = extractFirstBlock(clean, 'project') ?? clean;

  const parentBlock = extractFirstBlock(projectBody, 'parent');
  const parentG = parentBlock ? extractTagText(parentBlock, 'groupId') : undefined;
  const parentA = parentBlock ? extractTagText(parentBlock, 'artifactId') : undefined;
  const parentV = parentBlock ? extractTagText(parentBlock, 'version') : undefined;
  const parent = parentG && parentA && parentV ? { groupId: parentG, artifactId: parentA, version: parentV } : undefined;

  const properties: Record<string, string> = {};
  const propBlock = extractFirstBlock(projectBody, 'properties');
  if (propBlock) {
    for (const m of propBlock.matchAll(/<([A-Za-z0-9._-]+)>([^<]*)<\/\1>/g)) {
      properties[m[1]!] = decodeXmlEntities(m[2]!).trim();
    }
  }

  const depMgmtBlock = extractFirstBlock(projectBody, 'dependencyManagement');
  const depMgmtInner = depMgmtBlock ? extractFirstBlock(depMgmtBlock, 'dependencies') : undefined;
  const dependencyManagement = depMgmtInner
    ? extractAllBlocks(depMgmtInner, 'dependency').map(parseDepEntry).filter((d): d is PomDependency => Boolean(d))
    : [];

  const withoutContainers = stripNamedBlocks(projectBody, [
    'parent', 'properties', 'dependencyManagement', 'build', 'profiles', 'modules',
    'reporting', 'repositories', 'pluginRepositories', 'distributionManagement'
  ]);
  const depsBlock = extractFirstBlock(withoutContainers, 'dependencies');
  const dependencies = depsBlock
    ? extractAllBlocks(depsBlock, 'dependency').map(parseDepEntry).filter((d): d is PomDependency => Boolean(d))
    : [];

  const headerOnly = stripNamedBlocks(withoutContainers, ['dependencies']);
  return {
    groupId: extractTagText(headerOnly, 'groupId') ?? parent?.groupId,
    artifactId: extractTagText(headerOnly, 'artifactId'),
    version: extractTagText(headerOnly, 'version') ?? parent?.version,
    packaging: (extractTagText(headerOnly, 'packaging') ?? 'jar').toLowerCase(),
    parent,
    properties,
    dependencyManagement,
    dependencies
  };
}

export function mavenSettingsXml(localRepositoryMount = MAVEN_REPO_MOUNT): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.0.0 https://maven.apache.org/xsd/settings-1.0.0.xsd">
  <localRepository>${localRepositoryMount}</localRepository>
  <offline>true</offline>
</settings>
`;
}

// Scans read-only material mounts (direct files and zip/tar archives) for pom.xml and runtime-bearing text files.
const SCAN_SCRIPT = String.raw`
import base64, json, os, sys, tarfile, zipfile
MAX_POM, MAX_POM_B, MAX_TXT, MAX_TXT_B, MAX_TXT_TOTAL = map(int, sys.argv[1:6])
roots = sys.argv[6:]
poms, texts, skipped, txt_total = [], [], 0, 0
TXT_EXTS = ('.md', '.txt', '.sh', '.yml', '.yaml', '.properties', '.gradle')

def is_pom(name):
    return os.path.basename(name).lower() == 'pom.xml'

def is_text(name):
    base = os.path.basename(name).lower()
    if base == 'pom.xml':
        return False
    return base == 'dockerfile' or base.startswith('readme') or any(base.endswith(ext) for ext in TXT_EXTS)

def add_pom(root, path, data):
    global skipped
    if len(poms) >= MAX_POM or len(data) > MAX_POM_B:
        skipped += 1; return
    poms.append({'root': root, 'path': path, 'content': base64.b64encode(data).decode()})

def add_text(root, path, data):
    global skipped, txt_total
    if len(texts) >= MAX_TXT or len(data) > MAX_TXT_B or txt_total + len(data) > MAX_TXT_TOTAL:
        return
    txt_total += len(data)
    texts.append({'root': root, 'path': path, 'content': base64.b64encode(data).decode()})

def read_limited(fh, limit):
    chunk = fh.read(limit + 1)
    return None if len(chunk) > limit else chunk

for root in roots:
    for base, _, files in os.walk(root):
        for name in sorted(files):
            full = os.path.join(base, name)
            rel = os.path.relpath(full, root)
            low = name.lower()
            try:
                sz = os.path.getsize(full)
                if is_pom(name):
                    if sz <= MAX_POM_B:
                        with open(full, 'rb') as f: add_pom(root, rel, f.read())
                    else: skipped += 1
                elif is_text(name):
                    if sz <= MAX_TXT_B:
                        with open(full, 'rb') as f: add_text(root, rel, f.read())
                elif low.endswith('.zip'):
                    with zipfile.ZipFile(full) as z:
                        for info in z.infolist():
                            if info.is_dir(): continue
                            if is_pom(info.filename):
                                if info.file_size <= MAX_POM_B:
                                    with z.open(info) as f:
                                        data = read_limited(f, MAX_POM_B)
                                    if data is not None: add_pom(root, rel + '!' + info.filename, data)
                                    else: skipped += 1
                                else: skipped += 1
                            elif is_text(info.filename) and info.file_size <= MAX_TXT_B:
                                with z.open(info) as f:
                                    data = read_limited(f, MAX_TXT_B)
                                if data is not None: add_text(root, rel + '!' + info.filename, data)
                elif low.endswith(('.tar', '.tgz', '.tar.gz', '.tar.xz')):
                    with tarfile.open(full) as t:
                        for m in t.getmembers():
                            if not m.isreg(): continue
                            if is_pom(m.name):
                                if m.size <= MAX_POM_B:
                                    f = t.extractfile(m)
                                    data = read_limited(f, MAX_POM_B) if f else None
                                    if data is not None: add_pom(root, rel + '!' + m.name, data)
                                    else: skipped += 1
                                else: skipped += 1
                            elif is_text(m.name) and m.size <= MAX_TXT_B:
                                f = t.extractfile(m)
                                data = read_limited(f, MAX_TXT_B) if f else None
                                if data is not None: add_text(root, rel + '!' + m.name, data)
            except Exception:
                skipped += 1

print(json.dumps({'poms': poms, 'texts': texts, 'skipped': skipped}))
`;

// Validates and extracts runtime archive inside --network none container, allowing strictly intra-archive relative symlinks while rejecting hardlinks, traversal, and bombs.
const SAFE_UNPACK_SCRIPT = String.raw`
import os, posixpath, shutil, stat, sys, tarfile, zipfile
archive_path, out_dir, max_files, max_bytes = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
stage = os.path.join(out_dir, '.ctf_unpack_stage')
os.makedirs(stage, exist_ok=True)
stage_real = os.path.realpath(stage)

def norm_rel(raw):
    if '\x00' in raw or '\\' in raw or raw.startswith('/'):
        sys.exit('bad_path:' + raw)
    if len(raw) >= 2 and raw[1] == ':' and raw[0].isalpha():
        sys.exit('bad_drive:' + raw)
    parts = [p for p in raw.split('/') if p and p != '.']
    if any(p == '..' for p in parts):
        sys.exit('traversal:' + raw)
    return '/'.join(parts)

def validate_rel_symlink(member_rel, linkname):
    if not linkname or '\x00' in linkname or '\\' in linkname or linkname.startswith('/'):
        sys.exit('escape_symlink:' + member_rel)
    if len(linkname) >= 2 and linkname[1] == ':' and linkname[0].isalpha():
        sys.exit('escape_symlink:' + member_rel)
    joined = posixpath.normpath(posixpath.join(posixpath.dirname(member_rel), linkname))
    if joined == '..' or joined.startswith('../') or joined.startswith('/'):
        sys.exit('escape_symlink:' + member_rel)

def ensure_no_parent_symlink(base_dir, rel):
    cur = base_dir
    for part in rel.split('/')[:-1]:
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            sys.exit('parent_symlink:' + rel)

def copy_bounded(src, dst_path, mode, total_ref):
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    if os.path.islink(dst_path):
        sys.exit('symlink_overwrite:' + dst_path)
    with open(dst_path, 'wb') as out:
        while True:
            buf = src.read(65536)
            if not buf: break
            total_ref[0] += len(buf)
            if total_ref[0] > max_bytes:
                sys.exit('byte_limit')
            out.write(buf)
    os.chmod(dst_path, 0o755 if (mode & 0o111) else 0o644)

files = 0
total = [0]
pending_symlinks = []
low = archive_path.lower()
if low.endswith('.zip'):
    with zipfile.ZipFile(archive_path) as z:
        for info in z.infolist():
            mode_type = (info.external_attr >> 16) & 0o170000
            if mode_type not in (0, 0o100000, 0o040000, 0o120000):
                sys.exit('special_zip:' + info.filename)
            rel = norm_rel(info.filename)
            if not rel: continue
            files += 1
            if files > max_files: sys.exit('file_limit')
            if mode_type == 0o120000:
                with z.open(info) as src:
                    raw_link = src.read(4097)
                if len(raw_link) > 4096: sys.exit('escape_symlink:' + rel)
                try:
                    linkname = raw_link.decode('utf-8')
                except UnicodeDecodeError:
                    sys.exit('escape_symlink:' + rel)
                validate_rel_symlink(rel, linkname)
                pending_symlinks.append((rel, linkname))
                continue
            if info.file_size < 0 or total[0] + info.file_size > max_bytes: sys.exit('byte_limit')
            dst = os.path.join(stage, rel)
            ensure_no_parent_symlink(stage, rel)
            if info.is_dir():
                os.makedirs(dst, exist_ok=True)
            else:
                with z.open(info) as src:
                    copy_bounded(src, dst, (info.external_attr >> 16) & 0o777, total)
elif low.endswith(('.tar.gz', '.tgz', '.tar.xz')):
    mode = 'r|xz' if low.endswith('.tar.xz') else 'r|gz'
    with tarfile.open(archive_path, mode) as t:
        for m in t:
            if m.islnk():
                sys.exit('special_tar:' + m.name)
            if m.issym():
                rel = norm_rel(m.name)
                if not rel: sys.exit('escape_symlink:' + m.name)
                files += 1
                if files > max_files: sys.exit('file_limit')
                validate_rel_symlink(rel, m.linkname)
                pending_symlinks.append((rel, m.linkname))
                continue
            if not (m.isreg() or m.isdir()):
                sys.exit('special_tar:' + m.name)
            rel = norm_rel(m.name)
            if not rel: continue
            files += 1
            if files > max_files: sys.exit('file_limit')
            if m.size < 0 or total[0] + m.size > max_bytes: sys.exit('byte_limit')
            dst = os.path.join(stage, rel)
            ensure_no_parent_symlink(stage, rel)
            if m.isdir():
                os.makedirs(dst, exist_ok=True)
            else:
                f = t.extractfile(m)
                if f is None: sys.exit('unreadable:' + m.name)
                with f:
                    copy_bounded(f, dst, m.mode & 0o777, total)
else:
    sys.exit('unsupported_archive')

for rel, linkname in pending_symlinks:
    dst = os.path.join(stage, rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    ensure_no_parent_symlink(stage, rel)
    if os.path.lexists(dst):
        sys.exit('symlink_conflict:' + rel)
    os.symlink(linkname, dst)
    real_target = os.path.realpath(dst)
    if real_target != stage_real and not real_target.startswith(stage_real + os.sep):
        sys.exit('escape_symlink:' + rel)

top = os.listdir(stage)
src_root = stage
if len(top) == 1 and os.path.isdir(os.path.join(stage, top[0])) and not os.path.islink(os.path.join(stage, top[0])):
    src_root = os.path.join(stage, top[0])
for item in os.listdir(src_root):
    shutil.move(os.path.join(src_root, item), os.path.join(out_dir, item))
shutil.rmtree(stage, ignore_errors=True)

out_real = os.path.realpath(out_dir)
def check_symlink(path):
    raw_link = os.readlink(path)
    if os.path.isabs(raw_link):
        sys.exit('escape_symlink:' + path)
    real_target = os.path.realpath(path)
    if real_target != out_real and not real_target.startswith(out_real + os.sep):
        sys.exit('escape_symlink:' + path)

for root, dirs, fns in os.walk(out_dir, followlinks=False):
    for name in dirs + fns:
        full = os.path.join(root, name)
        if os.path.islink(full):
            check_symlink(full)
`;

export async function findDepsMaterials(
  image: string,
  materials: DepPrefetchOptions['materials'],
  docker = 'docker'
): Promise<{ poms: FoundMaterialFile[]; texts: FoundMaterialFile[]; skipped: number }> {
  if (!materials.length) return { poms: [], texts: [], skipped: 0 };
  const mounts = materials.flatMap((m, i) => ['-v', `${m.dir}:/m/${i}:ro`]);
  const { stdout } = await EXEC(docker, [
    'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...mounts, image, 'python3', '-I', '-c', SCAN_SCRIPT,
    String(DEP_CAPS.pomFiles), String(DEP_CAPS.pomBytes),
    String(SCAN_TEXT_LIMIT.files), String(SCAN_TEXT_LIMIT.bytes), String(SCAN_TEXT_LIMIT.totalBytes),
    ...materials.map((_, i) => `/m/${i}`)
  ], { maxBuffer: 32 << 20 });
  const parsed = JSON.parse(stdout) as {
    poms: Array<{ root: string; path: string; content: string }>;
    texts: Array<{ root: string; path: string; content: string }>;
    skipped: number;
  };
  const decode = (item: { root: string; path: string; content: string }): FoundMaterialFile => ({
    challenge: materials[Number(item.root.slice(3))]!.challenge,
    path: item.path,
    content: Buffer.from(item.content, 'base64').toString('utf8')
  });
  return { poms: parsed.poms.map(decode), texts: parsed.texts.map(decode), skipped: parsed.skipped };
}

async function defaultInspectArch(image: string, docker = 'docker'): Promise<{ os: string; arch: string }> {
  const { stdout } = await EXEC(docker, ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image], { encoding: 'utf8' });
  const [os = 'linux', arch = 'amd64'] = stdout.trim().toLowerCase().split('/');
  return { os, arch };
}

export async function safeUnpackInContainer(params: {
  archivePath: string;
  destDir: string;
  image: string;
  docker: string;
}): Promise<void> {
  await mkdir(params.destDir, { recursive: true });
  const archiveDir = dirname(params.archivePath);
  const archiveName = params.archivePath.slice(archiveDir.length + 1);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const args = [
    'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(uid !== undefined && gid !== undefined ? ['--user', `${uid}:${gid}`] : []),
    '-v', `${archiveDir}:/archive:ro`,
    '-v', `${params.destDir}:/out`,
    params.image, 'python3', '-I', '-c', SAFE_UNPACK_SCRIPT,
    `/archive/${archiveName}`, '/out', String(DEP_CAPS.unpackFiles), String(DEP_CAPS.unpackBytes)
  ];
  await EXEC(params.docker, args, { maxBuffer: 4 << 20 });
}

function resolveProps(raw: string | undefined, props: Readonly<Record<string, string>>): string | undefined {
  if (!raw) return undefined;
  let current = raw;
  for (let i = 0; i < 8; i++) {
    let changed = false;
    const next = current.replace(/\$\{([^}]+)\}/g, (full, key: string) => {
      const value = props[key];
      if (value === undefined) return full;
      changed = true;
      return value;
    });
    current = next;
    if (!changed) break;
  }
  return current.includes('${') ? undefined : current;
}

function isPinnedVersion(v: string | undefined): v is string {
  return Boolean(v && SAFE_VERSION_RE.test(v) && !v.includes('$'));
}

function isSafeCoord(s: string | undefined): s is string {
  return Boolean(s && SAFE_COORD_RE.test(s) && !s.includes('..'));
}

function artifactExtension(depType: string | undefined, pomPackaging: string): string {
  const t = (depType || pomPackaging || 'jar').toLowerCase();
  if (t === 'pom') return 'pom';
  if (t === 'jar' || t === 'bundle' || t === 'ejb' || t === 'maven-plugin' || t === 'test-jar') return 'jar';
  if (SAFE_COORD_RE.test(t)) return t;
  return 'jar';
}

function mavenArtifactUrl(groupId: string, artifactId: string, version: string, ext: string, classifier?: string): string {
  const gp = groupId.split('.').join('/');
  const suffix = classifier ? `-${classifier}` : '';
  return `https://${MAVEN_CENTRAL_HOST}/maven2/${gp}/${artifactId}/${version}/${artifactId}-${version}${suffix}.${ext}`;
}

function mavenRelDir(groupId: string, artifactId: string, version: string): string {
  return join(...groupId.split('.'), artifactId, version);
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path, fsConstants.R_OK); return true; } catch { return false; }
}

async function fetchVerifiedMavenFile(params: {
  groupId: string;
  artifactId: string;
  version: string;
  ext: string;
  classifier?: string;
  cacheDir: string;
  stageDir: string;
  fetchFn: (url: string, opts: { allowlist: ReadonlySet<string>; maxBytes: number }) => Promise<Uint8Array>;
}): Promise<{ bytes: number; data: Uint8Array; cacheHit: boolean }> {
  const allowlist = new Set([MAVEN_CENTRAL_HOST]);
  const suffix = params.classifier ? `-${params.classifier}` : '';
  const filename = `${params.artifactId}-${params.version}${suffix}.${params.ext}`;
  const relDir = mavenRelDir(params.groupId, params.artifactId, params.version);
  const cacheSubdir = join(params.cacheDir, 'maven', relDir);
  const stageSubdir = join(params.stageDir, relDir);
  const cacheFile = join(cacheSubdir, filename);
  const cacheSha256 = `${cacheFile}.sha256`;
  const cacheSha1 = `${cacheFile}.sha1`;

  await mkdir(cacheSubdir, { recursive: true });
  await mkdir(stageSubdir, { recursive: true });

  // Cache hit: verify against stored sidecar digest before staging.
  if (await fileExists(cacheFile)) {
    const cached = await readFile(cacheFile);
    if (cached.length <= DEP_CAPS.mavenArtifactBytes) {
      if (await fileExists(cacheSha256)) {
        const expected = (await readFile(cacheSha256, 'utf8')).trim().split(/\s+/)[0]!.toLowerCase();
        if (/^[0-9a-f]{64}$/.test(expected) && sha256Hex(cached) === expected) {
          await writeFile(join(stageSubdir, filename), cached);
          await writeFile(join(stageSubdir, `${filename}.sha256`), `${expected}\n`);
          return { bytes: cached.length, data: cached, cacheHit: true };
        }
      } else if (await fileExists(cacheSha1)) {
        const expected = (await readFile(cacheSha1, 'utf8')).trim().split(/\s+/)[0]!.toLowerCase();
        if (/^[0-9a-f]{40}$/.test(expected) && sha1Hex(cached) === expected) {
          await writeFile(join(stageSubdir, filename), cached);
          await writeFile(join(stageSubdir, `${filename}.sha1`), `${expected}\n`);
          return { bytes: cached.length, data: cached, cacheHit: true };
        }
      }
    }
  }

  const baseUrl = mavenArtifactUrl(params.groupId, params.artifactId, params.version, params.ext, params.classifier);
  let algo: 'sha256' | 'sha1' = 'sha256';
  let expectedHex = '';
  try {
    const raw = Buffer.from(await params.fetchFn(`${baseUrl}.sha256`, { allowlist, maxBytes: 1024 })).toString('utf8').trim();
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(token)) throw new DepPrefetchFailed('bad_checksum');
    expectedHex = token;
  } catch {
    algo = 'sha1';
    let raw = '';
    try {
      raw = Buffer.from(await params.fetchFn(`${baseUrl}.sha1`, { allowlist, maxBytes: 1024 })).toString('utf8').trim();
    } catch {
      throw new DepPrefetchFailed('checksum_missing');
    }
    const token = raw.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(token)) throw new DepPrefetchFailed('checksum_missing');
    expectedHex = token;
  }

  const data = await params.fetchFn(baseUrl, { allowlist, maxBytes: DEP_CAPS.mavenArtifactBytes });
  const actualHex = algo === 'sha256' ? sha256Hex(data) : sha1Hex(data);
  if (actualHex !== expectedHex) throw new DepPrefetchFailed('checksum_mismatch');

  await writeFile(cacheFile, data);
  await writeFile(`${cacheFile}.${algo}`, `${expectedHex}\n`);
  await writeFile(join(stageSubdir, filename), data);
  await writeFile(join(stageSubdir, `${filename}.${algo}`), `${expectedHex}\n`);
  return { bytes: data.length, data, cacheHit: false };
}

interface EffectivePom {
  parsed: ParsedPom;
  props: Record<string, string>;
  managed: Map<string, string>;
}

async function prefetchMaven(params: {
  poms: FoundMaterialFile[];
  skippedScan: number;
  cacheDir: string;
  stateDir: string;
  fetchFn: (url: string, opts: { allowlist: ReadonlySet<string>; maxBytes: number }) => Promise<Uint8Array>;
}): Promise<{ summary: MavenPrefetchSummary; mounts: Mount[] }> {
  const summary: MavenPrefetchSummary = {
    result: 'skipped',
    pomFiles: [],
    pomSkipped: params.skippedScan,
    artifacts: 0,
    downloaded: 0,
    cacheHits: 0,
    bytes: 0,
    skippedDependencies: 0
  };
  if (!params.poms.length) {
    if (params.skippedScan > 0) summary.reason = 'pom_scan_skipped';
    return { summary, mounts: [] };
  }

  const mavenRoot = join(params.stateDir, 'deps');
  const mavenRepoDir = join(mavenRoot, 'maven');
  const settingsPath = join(mavenRoot, 'settings.xml');
  await rm(mavenRepoDir, { recursive: true, force: true });
  await mkdir(mavenRepoDir, { recursive: true });

  // Index local challenge POMs so multi-module parents/siblings resolve without network requests.
  const localPoms = new Map<string, ParsedPom>();
  const seedQueue: Array<{ parsed: ParsedPom; depth: number; exclusions: Set<string> }> = [];
  for (const file of params.poms) {
    const parsed = parsePomXml(file.content);
    const coords = parsed.groupId && parsed.artifactId && parsed.version
      ? `${parsed.groupId}:${parsed.artifactId}:${parsed.version}` : undefined;
    summary.pomFiles.push({ challenge: file.challenge, path: file.path, ...(coords ? { coords } : {}) });
    if (coords) localPoms.set(coords, parsed);
    seedQueue.push({ parsed, depth: 0, exclusions: new Set() });
  }

  const remotePomCache = new Map<string, ParsedPom>();
  const resolvedEffCache = new Map<string, EffectivePom>();
  const seenArtifacts = new Set<string>();
  const stagedCoords = new Set<string>();

  const stageBinary = async (groupId: string, artifactId: string, version: string, ext: string, classifier?: string) => {
    const key = `${groupId}:${artifactId}:${version}:${ext}:${classifier ?? ''}`;
    if (stagedCoords.has(key)) return;
    if (summary.artifacts >= DEP_CAPS.mavenArtifacts) throw new DepPrefetchFailed('maven_artifact_limit');
    const fetched = await fetchVerifiedMavenFile({
      groupId, artifactId, version, ext, classifier, cacheDir: params.cacheDir, stageDir: mavenRepoDir, fetchFn: params.fetchFn
    });
    if (summary.bytes + fetched.bytes > DEP_CAPS.mavenTotalBytes) throw new DepPrefetchFailed('maven_byte_limit');
    stagedCoords.add(key);
    summary.artifacts++;
    summary.bytes += fetched.bytes;
    if (fetched.cacheHit) summary.cacheHits++; else summary.downloaded++;
    return fetched.data;
  };

  const loadPom = async (groupId: string, artifactId: string, version: string): Promise<ParsedPom> => {
    const key = `${groupId}:${artifactId}:${version}`;
    const local = localPoms.get(key);
    if (local) return local;
    const mem = remotePomCache.get(key);
    if (mem) return mem;
    const raw = await stageBinary(groupId, artifactId, version, 'pom');
    if (!raw) {
      // Already staged earlier
      const cachePom = join(params.cacheDir, 'maven', mavenRelDir(groupId, artifactId, version), `${artifactId}-${version}.pom`);
      const parsed = parsePomXml(await readFile(cachePom, 'utf8'));
      remotePomCache.set(key, parsed);
      return parsed;
    }
    const parsed = parsePomXml(Buffer.from(raw).toString('utf8'));
    remotePomCache.set(key, parsed);
    return parsed;
  };

  const resolveEffective = async (parsed: ParsedPom, trail: Set<string>, localOnly = false): Promise<EffectivePom> => {
    const cacheKey = parsed.groupId && parsed.artifactId && parsed.version
      ? `${parsed.groupId}:${parsed.artifactId}:${parsed.version}` : undefined;
    if (cacheKey && !localOnly && resolvedEffCache.has(cacheKey)) return resolvedEffCache.get(cacheKey)!;

    let props: Record<string, string> = {};
    const managed = new Map<string, string>();
    if (parsed.parent && isSafeCoord(parsed.parent.groupId) && isSafeCoord(parsed.parent.artifactId) && isPinnedVersion(parsed.parent.version)) {
      const pKey = `${parsed.parent.groupId}:${parsed.parent.artifactId}:${parsed.parent.version}`;
      if (!trail.has(pKey)) {
        trail.add(pKey);
        const parentPom = await loadPom(parsed.parent.groupId, parsed.parent.artifactId, parsed.parent.version);
        const effParent = await resolveEffective(parentPom, trail);
        props = { ...effParent.props };
        for (const [k, v] of effParent.managed) managed.set(k, v);
      }
    }

    const g = parsed.groupId ?? parsed.parent?.groupId ?? '';
    const v = parsed.version ?? parsed.parent?.version ?? '';
    if (g) { props['project.groupId'] = g; props['pom.groupId'] = g; }
    if (parsed.artifactId) { props['project.artifactId'] = parsed.artifactId; props['pom.artifactId'] = parsed.artifactId; }
    if (v) { props['project.version'] = v; props['pom.version'] = v; }
    if (parsed.parent) {
      props['project.parent.groupId'] = parsed.parent.groupId;
      props['project.parent.artifactId'] = parsed.parent.artifactId;
      props['project.parent.version'] = parsed.parent.version;
    }
    for (const [k, rawVal] of Object.entries(parsed.properties)) props[k] = rawVal;
    for (const [k, rawVal] of Object.entries(props)) {
      const resolved = resolveProps(rawVal, props);
      if (resolved !== undefined) props[k] = resolved;
    }

    // Resolve BOM imports (<scope>import</scope><type>pom</type>) first so explicit dependencyManagement overrides them.
    for (const dm of parsed.dependencyManagement) {
      if (dm.scope?.toLowerCase() === 'import' && (dm.type?.toLowerCase() ?? 'jar') === 'pom') {
        const dg = resolveProps(dm.groupId, props);
        const da = resolveProps(dm.artifactId, props);
        const dv = resolveProps(dm.version, props);
        if (isSafeCoord(dg) && isSafeCoord(da) && isPinnedVersion(dv)) {
          const bKey = `${dg}:${da}:${dv}`;
          if (!trail.has(bKey)) {
            trail.add(bKey);
            const bomPom = await loadPom(dg, da, dv);
            const effBom = await resolveEffective(bomPom, trail);
            for (const [k, ver] of effBom.managed) {
              if (!managed.has(k)) managed.set(k, ver);
            }
          }
        }
      }
    }

    for (const dm of parsed.dependencyManagement) {
      if (dm.scope?.toLowerCase() === 'import') continue;
      const dg = resolveProps(dm.groupId, props);
      const da = resolveProps(dm.artifactId, props);
      const dv = resolveProps(dm.version, props);
      if (isSafeCoord(dg) && isSafeCoord(da) && isPinnedVersion(dv)) {
        managed.set(`${dg}:${da}`, dv);
      }
    }

    const res: EffectivePom = { parsed, props, managed };
    if (cacheKey && !localOnly) resolvedEffCache.set(cacheKey, res);
    return res;
  };

  try {
    const queue = [...seedQueue];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const eff = await resolveEffective(current.parsed, new Set(), current.depth === 0);
      if (current.depth >= DEP_CAPS.mavenMaxDepth) continue;

      for (const dep of current.parsed.dependencies) {
        if (dep.optional) { summary.skippedDependencies++; continue; }
        const scope = (resolveProps(dep.scope, eff.props) ?? dep.scope ?? 'compile').toLowerCase();
        if (scope === 'test' || scope === 'system') { summary.skippedDependencies++; continue; }

        const dg = resolveProps(dep.groupId, eff.props);
        const da = resolveProps(dep.artifactId, eff.props);
        if (!isSafeCoord(dg) || !isSafeCoord(da)) { summary.skippedDependencies++; continue; }
        if (current.exclusions.has(`${dg}:${da}`) || current.exclusions.has(`${dg}:*`) || current.exclusions.has(`*:${da}`)) {
          summary.skippedDependencies++; continue;
        }

        const rawVersion = dep.version ? resolveProps(dep.version, eff.props) : eff.managed.get(`${dg}:${da}`);
        if (!isPinnedVersion(rawVersion)) { summary.skippedDependencies++; continue; }

        const classifier = dep.classifier ? resolveProps(dep.classifier, eff.props) : undefined;
        const depKey = `${dg}:${da}:${dep.type ?? 'jar'}:${classifier ?? ''}`;
        if (seenArtifacts.has(depKey)) continue;
        seenArtifacts.add(depKey);

        // Local multi-module sibling: walk its dependencies without fetching from Central.
        const localTarget = localPoms.get(`${dg}:${da}:${rawVersion}`);
        if (localTarget) {
          queue.push({ parsed: localTarget, depth: current.depth + 1, exclusions: current.exclusions });
          continue;
        }

        const depPom = await loadPom(dg, da, rawVersion);
        const ext = artifactExtension(dep.type, depPom.packaging);
        if (ext !== 'pom') await stageBinary(dg, da, rawVersion, ext, classifier);

        const nextExclusions = new Set(current.exclusions);
        for (const ex of dep.exclusions ?? []) nextExclusions.add(`${ex.groupId}:${ex.artifactId}`);
        queue.push({ parsed: depPom, depth: current.depth + 1, exclusions: nextExclusions });
      }
    }

    if (summary.artifacts === 0) {
      await rm(mavenRepoDir, { recursive: true, force: true });
      summary.result = 'skipped';
      summary.reason = 'no_maven_artifacts';
      return { summary, mounts: [] };
    }

    await writeFile(settingsPath, mavenSettingsXml(MAVEN_REPO_MOUNT));
    summary.result = 'ready';
    return {
      summary,
      mounts: [
        { source: mavenRepoDir, target: MAVEN_REPO_MOUNT },
        { source: settingsPath, target: MAVEN_SETTINGS_MOUNT }
      ]
    };
  } catch (err) {
    await rm(mavenRepoDir, { recursive: true, force: true });
    await rm(settingsPath, { force: true });
    summary.result = 'failed';
    summary.reason = err instanceof DepPrefetchFailed ? err.reason : 'maven_error';
    return { summary, mounts: [] };
  }
}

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

async function withCacheLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 2 * 3600 * 1000;
  for (;;) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: 'wx' });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const info = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: number; startedAt?: number };
        if (typeof info.startedAt !== 'number' || Date.now() - info.startedAt > 2 * 3600 * 1000) stale = true;
        else if (typeof info.pid === 'number' && info.pid > 0) {
          try { process.kill(info.pid, 0); } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') stale = true;
          }
        }
      } catch { stale = true; }
      if (stale) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new DepPrefetchFailed('cache_lock_timeout');
      await new Promise<void>(r => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}

async function prefetchRuntimes(params: {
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
