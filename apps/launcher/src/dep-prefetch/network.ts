// 對外 HTTPS 的 IP 判定、proxy TLS、傳輸與 redirect 驗證。
// SSRF 與白名單防線集中在這層，下載與一般抓取都只能經由它連線。

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { DEP_CAPS, DepPrefetchFailed, type DnsLookupFn, type DnsRecord, type SafeFetchOptions, type SafeStreamResponse, type TransportResponse } from './types.js';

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

export async function defaultDnsLookup(hostname: string): Promise<DnsRecord[]> {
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
  signal?: AbortSignal;
}): Promise<SafeStreamResponse> {
  const host = params.url.hostname, { signal } = params;
  if (signal?.aborted) throw new DepPrefetchFailed('cancelled');
  const tunnelSocket = params.proxyUrl ? await openProxyTlsSocket(params.proxyUrl, host, Math.min(params.idleTimeoutMs, params.timeoutMs)) : undefined;
  if (signal?.aborted) {
    tunnelSocket?.destroy();
    throw new DepPrefetchFailed('cancelled');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    let streamErr: Error | undefined;
    let totalTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    const onAbort = () => fail(new DepPrefetchFailed('cancelled'));
    const clearTimers = () => {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = undefined; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      signal?.removeEventListener('abort', onAbort);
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
    signal?.addEventListener('abort', onAbort, { once: true });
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
  accept?: (bytes: number) => void;
  signal?: AbortSignal;
}): Promise<TransportResponse> {
  const res = await defaultHttpsStreamTransport({
    url: params.url,
    pinned: params.pinned,
    timeoutMs: params.timeoutMs,
    idleTimeoutMs: params.idleTimeoutMs ?? DEP_CAPS.idleTimeoutMs,
    proxyUrl: params.proxyUrl,
    signal: params.signal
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
      params.accept?.(chunk.length);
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

function parseHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new DepPrefetchFailed('invalid_url'); }
  if (parsed.protocol !== 'https:') throw new DepPrefetchFailed('scheme_denied');
  if (parsed.username || parsed.password) throw new DepPrefetchFailed('credentials_denied');
  if (parsed.port && parsed.port !== '443') throw new DepPrefetchFailed('port_denied');
  return parsed;
}

export function validateAllowedHttpsUrl(rawUrl: string, allowlist: ReadonlySet<string>): URL {
  const parsed = parseHttpsUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!host || !allowlist.has(host)) throw new DepPrefetchFailed('host_denied');
  return parsed;
}

export function validateRedirectHttpsUrl(
  rawUrl: string,
  prevHost: string,
  allowlist: ReadonlySet<string>,
  redirectHostPatterns?: Readonly<Record<string, ReadonlyArray<RegExp>>>
): URL {
  const parsed = parseHttpsUrl(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const allowedByPattern = redirectHostPatterns?.[prevHost]?.some(re => re.test(host)) ?? false;
  if (!host || (!allowlist.has(host) && !allowedByPattern)) throw new DepPrefetchFailed('host_denied');
  return parsed;
}

/** 每個 hop 都必須呼叫：proxy 模式拒絕 IP 字面量，否則 DNS 解析後檢查 SSRF 並回傳要 pin 的記錄。 */
export async function resolvePinnedHop(
  host: string,
  options: { proxyUrl?: string; allowFakeIpProxy?: boolean },
  lookup: DnsLookupFn
): Promise<DnsRecord | undefined> {
  if (options.proxyUrl) {
    if (isIP(host) !== 0) throw new DepPrefetchFailed('host_denied');
    return undefined;
  }
  const records = await lookup(host);
  if (!records.length || records.some(r => isForbiddenIp(r.address, { allowFakeIpProxy: options.allowFakeIpProxy }))) {
    throw new DepPrefetchFailed('ssrf_blocked');
  }
  return records[0]!;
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
    const pinned = await resolvePinnedHop(host, options, lookup);
    if (options.signal?.aborted) throw new DepPrefetchFailed('cancelled');
    const res = await transport({
      url: current,
      pinned: pinned ?? { address: host, family: 4 },
      timeoutMs,
      maxBytes: options.maxBytes,
      ...(options.accept ? { accept: options.accept } : {}),
      ...(options.signal ? { signal: options.signal } : {})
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
