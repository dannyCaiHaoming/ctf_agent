// `http.request`, executed host-side for one bound challenge. Every URL is compared with the
// challenge's authorized origin before a socket is opened; each redirect hop is checked the same way. The address used
// for the check is the address the socket connects to (no second DNS lookup), and connections are never reused, so a
// later DNS answer cannot move a request. Nothing here injects credentials or reads the process proxy environment.
import { mkdir, writeFile } from 'node:fs/promises';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, validateHeaderName, type ClientRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import type { HttpResponseFacts } from './artifact-tools.js';
import { capHeaders, previewTextOrHex } from './preview.js';

export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
export const MAX_REDIRECTS = 5;
export const MAX_REQUEST_BODY = 64 * 1024;
/** `body_path` is read by the host and never crosses the RPC JSON limit; allow a larger single-request body. */
export const MAX_BODY_PATH_BYTES = 2 * 1024 * 1024;
export const MAX_HEADER_COUNT = 20;
export const MAX_HEADER_VALUE = 2 * 1024;
export const MAX_SAVED_BODY = 4 * 1024 * 1024;
export const MAX_HEADER_OUTPUT = 16 * 1024;
export const DEFAULT_TIMEOUT_MS = 15000;
export const MAX_TIMEOUT_MS = 60000;
/** bounds of the opt-in `body_pacing` of one `http.request`; the single source for validation and for every projection of them. */
export const MIN_BODY_PACING_CHUNK_BYTES = 1;
export const MAX_BODY_PACING_CHUNK_BYTES = 65_536;
export const MIN_BODY_PACING_INTERVAL_MS = 100;
export const MAX_BODY_PACING_INTERVAL_MS = 30_000;
export const MAX_BODY_PACING_CHUNKS = 60;
export const MAX_BODY_PACING_DURATION_MS = 45_000;
const CLEANUP_GRACE_MS = 1000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const REFUSED_REQUEST_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade']);
const REDIRECT_BODY_STRIP_HEADERS = new Set(['content-type']);
const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization']);

/** How far one hop got before its transport failed. */
export type HttpTransportPhase = 'connect' | 'write' | 'response_head' | 'response_body';
/** Closed enum and non-negative integers only: never a URL, path, header, body or credential. */
export interface HttpTransportDiagnostics {
  phase: HttpTransportPhase;
  durationMs: number;
  bytesReceived: number;
  statusCode?: number;
}

/** Thrown for any refusal; `code` is a fixed short reason, never request content. `diagnostics` accompanies only `connection reset`. */
export class HttpRefused extends Error { constructor(readonly code: string, readonly diagnostics?: HttpTransportDiagnostics) { super(code); } }

/** Node transport error codes mapped to the fixed refusal codes; anything unlisted stays `network`. */
const TRANSPORT_CODES: Record<string, string> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset', EPIPE: 'connection reset',
  ENOTFOUND: 'dns failure', EAI_AGAIN: 'dns failure',
  EHOSTUNREACH: 'host unreachable', ENETUNREACH: 'host unreachable',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'tls verification failed',
  SELF_SIGNED_CERT_IN_CHAIN: 'tls verification failed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls verification failed',
  CERT_HAS_EXPIRED: 'tls verification failed',
  CERT_NOT_YET_VALID: 'tls verification failed',
  ERR_TLS_CERT_ALTNAME_INVALID: 'tls verification failed',
  UNABLE_TO_GET_ISSUER_CERT: 'tls verification failed',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls verification failed'
};

function transportCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && Object.hasOwn(TRANSPORT_CODES, code)) return TRANSPORT_CODES[code]!;
  // Multi-address connection attempts wrap the per-address errors.
  const first = (error as { errors?: unknown[] } | null)?.errors?.[0];
  const nested = (first as { code?: unknown } | undefined)?.code;
  return typeof nested === 'string' && Object.hasOwn(TRANSPORT_CODES, nested) ? TRANSPORT_CODES[nested]! : 'network';
}

export interface RedirectHop {
  origin: string;
  path: string;
  status: number | null;
  /** Set on the location that was not requested. */
  stopped?: 'out_of_scope' | 'hop_limit';
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith('/')) return '/';
  const lastSlash = pathname.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash);
}

/** Cookies per challenge, keyed by origin and `(name, path)`. The caller owns one jar per challenge and shares it between its sessions. */
export class CookieJar {
  private readonly byOrigin = new Map<string, Map<string, { name: string; value: string; path: string; expiresAt?: number }>>();

  constructor(private readonly now: () => number = Date.now) {}

  store(url: URL, setCookies: string[] | undefined, nowMs = this.now()): void {
    for (const line of setCookies ?? []) {
      const [pair, ...attributes] = line.split(';');
      const eq = pair!.indexOf('=');
      if (eq <= 0) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      let path = defaultCookiePath(url.pathname);
      let maxAgeSeconds: number | undefined;
      let expiresParsed: number | undefined;
      for (const rawAttr of attributes) {
        const attr = rawAttr.trim();
        const lower = attr.toLowerCase();
        if (lower.startsWith('path=')) {
          const val = attr.slice('path='.length).trim();
          if (val.startsWith('/')) path = val;
        } else if (lower.startsWith('max-age=')) {
          const val = attr.slice('max-age='.length).trim();
          if (/^-?\d+$/.test(val)) maxAgeSeconds = Number(val);
        } else if (lower.startsWith('expires=')) {
          const val = attr.slice('expires='.length).trim();
          const parsed = Date.parse(val);
          if (Number.isFinite(parsed)) expiresParsed = parsed;
        }
      }
      const expiresAt = maxAgeSeconds !== undefined
        ? (maxAgeSeconds <= 0 ? 0 : nowMs + maxAgeSeconds * 1000)
        : expiresParsed;
      const key = `${name}\0${path}`;
      const cookies = this.byOrigin.get(url.origin);
      if (expiresAt !== undefined && expiresAt <= nowMs) {
        cookies?.delete(key);
        continue;
      }
      const map = cookies ?? new Map<string, { name: string; value: string; path: string; expiresAt?: number }>();
      map.set(key, { name, value, path, expiresAt });
      this.byOrigin.set(url.origin, map);
    }
  }

  /** `Cookie` header value for a request to `url`; unexpired, same origin, path-prefix matched, longest path first. */
  header(url: URL, nowMs = this.now()): string {
    const cookies = this.byOrigin.get(url.origin);
    if (!cookies) return '';
    const pathname = url.pathname;
    const matched: Array<{ name: string; value: string; path: string }> = [];
    for (const [key, c] of cookies) {
      if (c.expiresAt !== undefined && c.expiresAt <= nowMs) {
        cookies.delete(key);
        continue;
      }
      if (pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`)) {
        matched.push(c);
      }
    }
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map(c => `${c.name}=${c.value}`).join('; ');
  }
}

export interface AuthorizedHttpEntry {
  url: string;
  /** Explicit per-origin TLS override. Omitted defaults to `!defaultTlsStrict`. */
  allowInsecureTls?: boolean;
}

export interface HttpToolOptions {
  /** The bound challenge's authorized origin (`http` or `https` URL). */
  target: string;
  /** Additional authorized HTTP(S) origins (or explicit per-origin TLS overrides for `target` and extras). */
  authorizedTargets?: readonly AuthorizedHttpEntry[];
  /** When true (e.g. `remote-competition`), HTTPS defaults to strict certificate validation unless overridden per entry. */
  defaultTlsStrict?: boolean;
  /** When true (e.g. `remote-competition`), explicit `Host` headers must match an authorized entry's authority/hostname. */
  enforceHostHeaderScope?: boolean;
  jar: CookieJar;
  /** Host-known secrets only; model arguments cannot set this list. */
  redactions?: readonly string[];
  /** Real path of the bound session's `work/` directory; response bodies go to `<workDir>/http/`. */
  workDir: string;
  /** Optional bounded workspace reader for `body_path` (resolves work/, published/, materials/ safely). */
  readBody?: (path: string, maxBytes: number) => Promise<Buffer>;
  /** Injection point for the DNS check; defaults to the system resolver. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Methods this binding may send; omitted allows every `HTTP_METHODS` entry. Host-set only, never from model args. */
  allowedMethods?: readonly string[];
}

/** Issued only after host registration/identity/quota checks; never constructed from model args.
 * deadline is an absolute Unix millisecond timestamp capped by host run/session lifetime.
 * The host owns registration, stop flags, result retention and quota release after request settles.
 */
export interface HttpOperation {
  readonly run: string;
  readonly sessionID: string;
  readonly callID: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
  capture?: (bytes: Buffer, complete: boolean, http: HttpResponseFacts) => void;
  /** Host accounting: an in-scope hop's request was created, its full response was read, or the connection
   * was refused (`detail` is the address and port that hop actually connected to, `origin` is its target origin). */
  onHop?: (event: 'started' | 'responded' | 'refused', detail?: { address: string; port: number }, origin?: string) => void;
  /** Reserves a hop just before request creation. Returns a refusal code or a callback to undo an unused reservation. */
  admitHop?: (origin?: string) => string | (() => void);
  /**
   * Called exactly once before `request` settles: `true` when every created request has closed and every started write
   * has ended, `false` when that could not be confirmed. The host releases its in-flight slot only on `true`.
   */
  onCleanup?: (confirmed: boolean) => void;
}

interface AuthorizedOrigin {
  url: URL;
  origin: string;
  port: number;
  allowInsecureTls: boolean;
}

export function createHttpTools(options: HttpToolOptions) {
  const defaultAllowInsecure = !(options.defaultTlsStrict ?? false);
  const authorizedByOrigin = new Map<string, AuthorizedOrigin>();
  const registerEntry = (entry: AuthorizedHttpEntry) => {
    const parsed = parseTarget(entry.url);
    const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    authorizedByOrigin.set(parsed.origin, {
      url: parsed,
      origin: parsed.origin,
      port,
      allowInsecureTls: entry.allowInsecureTls ?? defaultAllowInsecure
    });
  };
  for (const entry of options.authorizedTargets ?? []) registerEntry(entry);
  const primary = parseTarget(options.target);
  if (!authorizedByOrigin.has(primary.origin)) registerEntry({ url: options.target });

  const allowedHostValues = new Set<string>();
  for (const entry of authorizedByOrigin.values()) {
    allowedHostValues.add(entry.url.host.toLowerCase());
    allowedHostValues.add(`${entry.url.hostname.toLowerCase()}:${entry.port}`);
    allowedHostValues.add(entry.url.hostname.toLowerCase());
  }

  const resolve = options.resolve ?? resolveAll;
  let sequence = 0;

  async function request(args: Record<string, unknown>, operation: HttpOperation) {
    // One deadline covers parsing, DNS, all hops, response reads and persistence.
    let timeoutMs: number;
    try {
      timeoutMs = parseTimeout(args.timeout_ms);
      if (!operation || !Number.isFinite(operation.deadline)) throw new HttpRefused('operation');
    } catch (error) {
      // Refused before anything was created: nothing is left to clean up.
      operation?.onCleanup?.(true);
      throw error;
    }
    const deadline = Math.min(Date.now() + timeoutMs, operation.deadline);
    let reason: HttpRefused | undefined;
    /** The hop whose request exists and has no response yet; only its transport error can be a refused connection. */
    let attempt: { address: string; port: number; origin: string } | undefined;
    let rejectStopped!: (error: HttpRefused) => void;
    const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });
    // A pre-aborted signal may reject before the first await; keep it handled in every path.
    void stopped.catch(() => {});
    const requests = new Map<ClientRequest, Promise<void>>();
    /** Paced body writers that have not ended yet; they write to a request after `send` returns. */
    const writers: Promise<void>[] = [];
    const lifetime = new AbortController();
    let persistence: ReturnType<typeof finish> | undefined;
    const stop = (code: 'cancelled' | 'timeout') => {
      if (reason) return;
      reason = new HttpRefused(code);
      rejectStopped(reason);
      lifetime.abort(reason);
      for (const req of requests.keys()) req.destroy(reason);
    };
    const onAbort = () => stop(operation.signal.reason === 'deadline' ? 'timeout' : 'cancelled');
    const check = () => {
      if (operation.signal.aborted) onAbort();
      if (Date.now() >= deadline) stop('timeout');
      if (reason) throw reason;
    };
    operation.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - Date.now()));
    try {
      check();
      const method = parseMethod(args.method, options.allowedMethods ?? HTTP_METHODS);
      const url = parseUrl(args.url, authorizedByOrigin);
      const headers = parseHeaders(args.headers);
      const hostHeader = findHeader(headers, 'host');
      if (options.enforceHostHeaderScope && hostHeader !== undefined) {
        if (/[\s\r\n\0]/.test(hostHeader) || !allowedHostValues.has(hostHeader.toLowerCase())) {
          throw new HttpRefused('scope');
        }
      }
      const body = await resolveBody(args.body, args.body_base64, args.body_path, options.readBody);
      check();
      const followRedirects = parseFlag(args.follow_redirects);
      const useCookies = args.use_cookies === undefined ? true : parseFlag(args.use_cookies);
      const bodyPacing = parseBodyPacing(args.body_pacing, body, followRedirects, timeoutMs);
      const chain: RedirectHop[] = [];
      let current = url;
      let currentMethod = method;
      let currentBody = body;
      let currentHeaders: OutgoingHttpHeaders = { ...headers };
      const startedAt = Date.now();
      for (;;) {
        attempt = undefined;
        check();
        const entry = authorizedByOrigin.get(current.origin);
        if (!entry) throw new HttpRefused('scope');
        // System DNS itself cannot be cancelled; the wait is cancellable and late results have no continuation.
        const address = await Promise.race([pin(current, resolve), stopped]);
        check();
        const admission = operation.admitHop?.(current.origin);
        if (typeof admission === 'string') throw new HttpRefused(admission);
        let started = false;
        let pending: Promise<Sent>;
        attempt = { address, port: Number(current.port) || (current.protocol === 'https:' ? 443 : 80), origin: current.origin };
        try {
          pending = send({
            url: current, method: currentMethod, headers: currentHeaders, body: currentBody, address, jar: options.jar,
            useCookies, allowInsecureTls: entry.allowInsecureTls, ...(bodyPacing ? { bodyPacing } : {}), signal: lifetime.signal,
            onWriter: writer => { writers.push(writer); },
            onRequest: req => {
              started = true;
              requests.set(req, new Promise<void>(done => req.once('close', done)));
              operation.onHop?.('started', undefined, current.origin);
            }
          });
        } finally {
          // send creates the request synchronously. Release an unused reservation before yielding to another hop.
          if (!started) admission?.();
        }
        const response = await Promise.race([pending, stopped]);
        const respondedAttempt = attempt;
        attempt = undefined;
        operation.onHop?.('responded', undefined, respondedAttempt.origin);
        check();
        if (useCookies) options.jar.store(current, response.headers['set-cookie']);
        chain.push({ origin: current.origin, path: current.pathname, status: response.statusCode });

        const location = response.headers.location;
        let next: URL | undefined;
        if (followRedirects && REDIRECT_STATUS.has(response.statusCode) && typeof location === 'string') {
          try { next = new URL(location, current); } catch { /* return this response */ }
        }
        if (next && !authorizedByOrigin.has(next.origin)) {
          chain.push({ origin: next.origin, path: next.pathname, status: null, stopped: 'out_of_scope' });
          next = undefined;
        } else if (next && chain.length > MAX_REDIRECTS) {
          chain.push({ origin: next.origin, path: next.pathname, status: null, stopped: 'hop_limit' });
          next = undefined;
        }
        if (!next) {
          const durationMs = Math.max(0, Date.now() - startedAt);
          persistence = finish(response, chain, durationMs, lifetime.signal);
          const result = await Promise.race([persistence, stopped]);
          check();
          operation.capture?.(Buffer.from(response.body), !response.bodyTruncated, responseFacts(response, current, currentMethod));
          return result;
        }
        if ((response.statusCode === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
          (currentMethod === 'POST' && (response.statusCode === 301 || response.statusCode === 302))) {
          currentMethod = 'GET';
          currentBody = undefined;
          currentHeaders = stripHeaders(currentHeaders, REDIRECT_BODY_STRIP_HEADERS);
        }
        if (next.origin !== current.origin) {
          currentHeaders = stripHeaders(currentHeaders, CROSS_ORIGIN_SENSITIVE_HEADERS);
        }
        current = next;
      }
    } catch (error) {
      if (reason) throw reason;
      if (error instanceof HttpRefused) throw error;
      const code = transportCode(error);
      if (code === 'connection refused' && attempt) operation.onHop?.('refused', { address: attempt.address, port: attempt.port }, attempt.origin);
      throw new HttpRefused(code);
    } finally {
      clearTimeout(timer);
      operation.signal.removeEventListener('abort', onAbort);
      // A stalled filesystem or close event must not turn cancellation into an unbounded wait.
      // Unknown cleanup is terminal but NOT proof of resource release; host keeps its reservation.
      for (const req of requests.keys()) req.destroy();
      const cleanup = [...requests.values(), ...writers];
      if (persistence) cleanup.push(persistence.then(() => {}, () => {}));
      let confirmed = false;
      try { await boundedCleanup(cleanup); confirmed = true; }
      finally { operation.onCleanup?.(confirmed); }
    }
  }

  // No existing scope attests a nonsecret path. Omit EVERY path, including ordinary-looking ones.
  // These selected values are bounded independently of the tool reply's full-header budget.
  function responseFacts(response: Sent, url: URL, method: string): HttpResponseFacts {
    const selected = (value: string | undefined): HttpResponseFacts['contentType'] => {
      if (value === undefined) return { value: null, status: 'missing' };
      if (options.redactions?.some(secret => secret && value.includes(secret))) return { value: null, status: 'redacted' };
      if (Buffer.byteLength(value) > MAX_HEADER_VALUE) return { value: null, status: 'omitted_over_limit' };
      return { value, status: 'present' };
    };
    const origin = selected(url.origin);
    return {
      method, status: response.statusCode,
      target: {
        scopeOrigin: origin.value,
        originStatus: origin.status === 'present' ? 'scope_bound' : origin.status === 'redacted' ? 'redacted' : 'omitted_over_limit',
        path: null, pathStatus: 'omitted_unattested',
        omitted: { userinfo: Boolean(url.username || url.password), query: Boolean(url.search), fragment: Boolean(url.hash) }
      },
      contentType: selected(response.headers['content-type'])
    };
  }

  async function finish(response: Sent, chain: RedirectHop[], durationMs: number, signal: AbortSignal) {
    sequence += 1;
    const name = `${sequence}.bin`;
    await mkdir(join(options.workDir, 'http'), { recursive: true });
    signal.throwIfAborted();
    await writeFile(join(options.workDir, 'http', name), response.body, { signal });
    const { headers, truncated } = capHeaders(response.headers, MAX_HEADER_OUTPUT);
    return {
      status: response.statusCode,
      durationMs,
      headers,
      headersTruncated: truncated,
      redirectChain: chain,
      bodyPath: `work/http/${name}`,
      bodyBytes: response.body.length,
      bodyTruncated: response.bodyTruncated,
      preview: preview(response.body)
    };
  }

  return { request };
}

/** Transport cleanup grace is separate from, and never extends, HTTP execution time. */
async function boundedCleanup(tasks: Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(tasks),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HttpRefused('cleanup_unknown')), CLEANUP_GRACE_MS);
      })
    ]);
  } finally { clearTimeout(timer); }
}

interface Sent { statusCode: number; headers: IncomingHttpHeaders; body: Buffer; bodyTruncated: boolean }

function parseTarget(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpRefused('target'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpRefused('target');
  return url;
}

function parseMethod(value: unknown, allowed: readonly string[]): string {
  const method = value === undefined ? 'GET' : typeof value === 'string' ? value.toUpperCase() : '';
  if (!HTTP_METHODS.includes(method) || !allowed.includes(method)) throw new HttpRefused('method');
  return method;
}

/** Scheme, host, and port must match one of the authorized origins; `URL` normalizes host case and default ports. */
function parseUrl(value: unknown, authorized: ReadonlyMap<string, AuthorizedOrigin>): URL {
  if (typeof value !== 'string') throw new HttpRefused('url');
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpRefused('url'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) throw new HttpRefused('url');
  if (!authorized.has(url.origin)) throw new HttpRefused('scope');
  return url;
}

function parseHeaders(value: unknown): OutgoingHttpHeaders {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpRefused('header');
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADER_COUNT) throw new HttpRefused('header');
  const headers: OutgoingHttpHeaders = {};
  const seen = new Set<string>();
  for (const [rawName, rawValue] of entries) {
    try { validateHeaderName(rawName); } catch { throw new HttpRefused('header'); }
    const lower = rawName.toLowerCase();
    if (typeof rawValue !== 'string' || Buffer.byteLength(rawValue) > MAX_HEADER_VALUE) throw new HttpRefused('header');
    if (REFUSED_REQUEST_HEADERS.has(lower) || lower.startsWith('proxy-')) throw new HttpRefused('header');
    // Names differing only in case are ambiguous on the wire; refuse instead of letting one win.
    if (seen.has(lower)) throw new HttpRefused('header');
    seen.add(lower);
    // The caller's spelling is sent as given; servers may compare names case-sensitively.
    headers[rawName] = rawValue;
  }
  return headers;
}

/** Case-insensitive lookup in headers produced by parseHeaders (names are unique ignoring case). */
function findHeader(headers: OutgoingHttpHeaders, lowerName: string): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === lowerName && typeof value === 'string') return value;
  }
  return undefined;
}

function stripHeaders(headers: OutgoingHttpHeaders, lowerNames: ReadonlySet<string>): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!lowerNames.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

function hasHeader(headers: OutgoingHttpHeaders, lowerName: string): boolean {
  return Object.keys(headers).some(name => name.toLowerCase() === lowerName);
}

function parseBody(text: unknown, base64: unknown): Buffer | undefined {
  if (text !== undefined && base64 !== undefined) throw new HttpRefused('body');
  let body: Buffer | undefined;
  if (typeof text === 'string') body = Buffer.from(text, 'utf8');
  else if (typeof base64 === 'string') body = Buffer.from(base64, 'base64');
  else if (text !== undefined || base64 !== undefined) throw new HttpRefused('body');
  if (body && body.length > MAX_REQUEST_BODY) throw new HttpRefused('body');
  return body;
}

async function resolveBody(
  text: unknown,
  base64: unknown,
  bodyPath: unknown,
  readBody?: (path: string, maxBytes: number) => Promise<Buffer>
): Promise<Buffer | undefined> {
  if ([text, base64, bodyPath].filter(v => v !== undefined).length > 1) throw new HttpRefused('body');
  if (bodyPath === undefined) return parseBody(text, base64);
  if (typeof bodyPath !== 'string') throw new HttpRefused('body');
  if (!readBody) throw new HttpRefused('body_path');
  let bytes: Buffer;
  try {
    bytes = await readBody(bodyPath, MAX_BODY_PATH_BYTES);
  } catch (error) {
    if (error instanceof HttpRefused) throw error;
    if ((error as { code?: unknown } | null)?.code === 'body') throw new HttpRefused('body');
    throw new HttpRefused('body_path');
  }
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BODY_PATH_BYTES) throw new HttpRefused('body');
  return bytes;
}

function parseTimeout(value: unknown): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new HttpRefused('timeout');
  return Math.min(value, MAX_TIMEOUT_MS);
}

function parseFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new HttpRefused('argument');
  return value;
}

export interface BodyPacing { chunkBytes: number; intervalMs: number; chunks: number }

/**
 * strict, closed-shape validation before DNS or any socket. The planned span only has to fit the request's own timeout;
 * it never extends a deadline. Pacing is single-hop: redirects must be off, and there must be a body of at least two chunks.
 */
export function parseBodyPacing(raw: unknown, body: Buffer | undefined, followRedirects: boolean, timeoutMs: number): BodyPacing | undefined {
  if (raw === undefined) return undefined;
  const refuse = (): never => { throw new HttpRefused('body_pacing'); };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return refuse();
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return refuse();
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 2 || !keys.includes('chunk_bytes') || !keys.includes('interval_ms')) return refuse();
  const { chunk_bytes: chunkBytes, interval_ms: intervalMs } = raw as Record<string, unknown>;
  const within = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
  if (!body || body.length === 0 || followRedirects !== false) return refuse();
  if (!within(chunkBytes, MIN_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNK_BYTES) || !within(intervalMs, MIN_BODY_PACING_INTERVAL_MS, MAX_BODY_PACING_INTERVAL_MS)) return refuse();
  const chunks = Math.ceil(body.length / chunkBytes), plannedMs = (chunks - 1) * intervalMs;
  if (chunks < 2 || chunks > MAX_BODY_PACING_CHUNKS || plannedMs > MAX_BODY_PACING_DURATION_MS || plannedMs >= timeoutMs) return refuse();
  return { chunkBytes, intervalMs, chunks };
}

async function resolveAll(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map(record => record.address);
}

/** IP literals are used as they are (no DNS query); names use the first address of one lookup. */
async function pin(url: URL, resolve: (hostname: string) => Promise<string[]>): Promise<string> {
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host)) return host;
  const [address] = await resolve(host);
  if (!address) throw new HttpRefused('address');
  return address;
}

function plainAddress(address: string | undefined): string | undefined {
  return address?.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

interface SendInput {
  url: URL;
  method: string;
  headers: OutgoingHttpHeaders;
  body: Buffer | undefined;
  address: string;
  jar: CookieJar;
  useCookies: boolean;
  allowInsecureTls: boolean;
  /** validated pacing of this hop's body; absent writes the body at once. */
  bodyPacing?: BodyPacing;
  /** Aborted when the host stops the whole request (cancel or deadline). */
  signal: AbortSignal;
  onRequest: (req: ClientRequest) => void;
  /** Receives the paced writer, if one was started; it settles when the writer has ended. */
  onWriter: (writer: Promise<void>) => void;
}

/** Resolves after `ms` or as soon as `signal` aborts; neither outcome leaves a timer or listener behind. */
function pacingDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Resolves on the next `drain` or as soon as `signal` aborts. Listens synchronously, so call it in the tick of the write that returned false. */
function pacingDrain(req: ClientRequest, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { req.removeListener('drain', done); signal.removeEventListener('abort', done); resolve(); };
    req.once('drain', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Writes the body in order, one chunk per interval, then ends the request; returns without ending it once `signal` aborts. */
async function writePacedBody(req: ClientRequest, body: Buffer, pacing: BodyPacing, signal: AbortSignal): Promise<void> {
  for (let i = 0; i < pacing.chunks; i++) {
    if (i > 0) await pacingDelay(pacing.intervalMs, signal);
    if (signal.aborted || req.destroyed) return;
    const flushed = req.write(body.subarray(i * pacing.chunkBytes, (i + 1) * pacing.chunkBytes));
    if (i === 0) req.flushHeaders();
    if (!flushed) await pacingDrain(req, signal);
  }
  if (!signal.aborted && !req.destroyed) req.end();
}

/** Answers the socket's lookup with the address already checked, so no second resolution happens. */
function pinnedLookup(address: string): LookupFunction {
  return (_host, options, callback) => {
    if (options.all) callback(null, [{ address, family: isIP(address) }]);
    else callback(null, address, isIP(address));
  };
}

function send(input: SendInput): Promise<Sent> {
  const { url, address } = input;
  const headers: OutgoingHttpHeaders = { ...input.headers };
  const cookie = input.useCookies ? input.jar.header(url) : '';
  if (cookie && !hasHeader(headers, 'cookie')) headers.cookie = cookie;
  if (input.body) headers['content-length'] = String(input.body.length);
  const secure = url.protocol === 'https:';
  return new Promise((resolvePromise, reject) => {
    // Per-hop state: a redirect's next hop starts over and never reports the previous hop's status or bytes.
    const hopStartedAt = Date.now();
    let phase: HttpTransportPhase = 'connect';
    let bytesReceived = 0;
    let statusCode: number | undefined;
    let settled = false;
    const connected = () => { if (phase === 'connect') phase = 'write'; };
    /** ends the paced writer on the first of host stop, failure, request close or an early response. */
    const pacingAbort = new AbortController();
    const stopPacing = () => pacingAbort.abort();
    /** Shared by request and response errors: the first terminal event wins, later ones are ignored. */
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      stopPacing();
      // A host stop destroys the request with its own HttpRefused, which is passed on without diagnostics.
      reject(!(error instanceof HttpRefused) && transportCode(error) === 'connection reset'
        ? new HttpRefused('connection reset', { phase, durationMs: Math.max(0, Date.now() - hopStartedAt), bytesReceived, ...(statusCode !== undefined ? { statusCode } : {}) })
        : error);
    };
    // `url` has already passed the origin check, and TLS verification respects the entry/deployment policy.
    const open = secure ? httpsRequest : httpRequest;
    const req = open(url, {
      method: input.method,
      headers,
      agent: false,
      lookup: pinnedLookup(address),
      ...(secure ? { rejectUnauthorized: !input.allowInsecureTls } : {})
    }, res => {
      stopPacing();
      const chunks: Buffer[] = [];
      let total = 0;
      let saved = 0;
      phase = 'response_body';
      statusCode = typeof res.statusCode === 'number' ? res.statusCode : undefined;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        bytesReceived = total;
        const part = chunk.subarray(0, MAX_SAVED_BODY - saved);
        if (part.length) chunks.push(part);
        saved += part.length;
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolvePromise({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          bodyTruncated: total > MAX_SAVED_BODY
        });
      });
      res.on('error', fail);
    });
    input.onRequest(req);
    req.once('socket', socket => {
      const check = () => {
        if (plainAddress(socket.remoteAddress) !== plainAddress(address)) req.destroy(new HttpRefused('address'));
        else if (!secure) connected();
      };
      if (secure) {
        // TCP alone is not a usable HTTPS connection: the handshake still belongs to `connect`.
        if ((socket as TLSSocket).authorized) connected();
        else socket.once('secureConnect', connected);
      }
      if (socket.connecting) socket.once('connect', check);
      else check();
    });
    req.once('finish', () => { if (phase === 'connect' || phase === 'write') phase = 'response_head'; });
    req.on('error', fail);
    if (!input.bodyPacing || !input.body) { req.end(input.body); return; }
    req.once('close', stopPacing);
    if (input.signal.aborted) stopPacing();
    else input.signal.addEventListener('abort', stopPacing, { once: true });
    input.onWriter(writePacedBody(req, input.body, input.bodyPacing, pacingAbort.signal).catch(fail)
      .finally(() => input.signal.removeEventListener('abort', stopPacing)));
  });
}

function preview(body: Buffer): string {
  return previewTextOrHex(body, { empty: '' });
}
