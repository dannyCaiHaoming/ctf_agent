import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, stat, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** V8-1B: when set, `http.request` inside http-tools returns this scripted request instead of opening a socket; otherwise real. */
const scripted = vi.hoisted(() => ({ open: undefined as undefined | ((onResponse: (res: unknown) => void) => unknown) }));
vi.mock('node:http', async importOriginal => {
  const real = await importOriginal<typeof import('node:http')>();
  return { ...real, request: (...args: unknown[]) => scripted.open
    ? scripted.open(args.at(-1) as (res: unknown) => void)
    : (real.request as (...a: unknown[]) => unknown)(...args) };
});

import { ControlDenied } from '../../apps/launcher/src/control-service.js';
import { CookieJar, createHttpTools, HttpRefused, MAX_BODY_PATH_BYTES, MAX_REQUEST_BODY, MAX_SAVED_BODY, MAX_HEADER_VALUE, MAX_REDIRECTS } from '../../apps/launcher/src/http-tools.js';
import { readWorkspaceBytes, type WorkspaceRoots } from '../../apps/launcher/src/workspace-tools.js';

import type { HttpResponseFacts } from '../../apps/launcher/src/artifact-tools.js';
import { createPluginHarness } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createControlFixture, listenHttp, listenOn, localCallbackBackend, realTempDir } from './helpers/http-and-callback-harness.js';
import { deferred } from './helpers/async-utils.js';

// http.request adapter contracts (G-V4 and later), the MVP-1 §2.2.2 CookieJar / redirect hygiene and the V8-1B connection reset
// diagnostics (V17-P3). Synthetic data and loopback listeners only; no model, no container, no external network. The file-level
// `node:http` mock is a pass-through unless a V8-1B scripted-request case sets `scripted.open`, which afterEach clears.

const temp = useTempCleanup({ before: () => { scripted.open = undefined; }, after: () => { vi.restoreAllMocks(); } });

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

interface Counted { server: Server; port: number; connections: number; requests: number }

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

async function countedServer(handler: Handler, secure?: { key: string; cert: string }): Promise<Counted> {
  const server = secure ? createHttpsServer(secure, handler) : createServer(handler);
  const counted: Counted = { server, port: 0, connections: 0, requests: 0 };
  server.on('connection', () => { counted.connections += 1; });
  server.on('request', () => { counted.requests += 1; });
  counted.port = await listen(server);
  return counted;
}

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

let root: string;
let authorized: Counted;
let outside: Counted;
let authOrigin: string;
let outOrigin: string;
let secureAuthorized: Counted | undefined;
let secureOutside: Counted | undefined;
let tlsMaterial: { key: string; cert: string } | undefined;

/** Authorized origin's routes. `/redirect-out` points at `outOriginValue()` (a different origin). */
function authHandler(outOriginValue: () => string): Handler {
  return (req, res) => {
    const path = req.url ?? '/';
    if (path === '/redirect-out') {
      res.writeHead(302, { location: `${outOriginValue()}/landing` });
      res.end();
      return;
    }
    if (path === '/set-cookie') {
      res.writeHead(200, { 'set-cookie': ['sid=abc123; Path=/', 'other=1; Path=/private'] });
      res.end('set');
      return;
    }
    if (path === '/cookie') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(req.headers.cookie ?? '');
      return;
    }
    if (path === '/host') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(req.headers.host ?? '');
      return;
    }
    if (path === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(MAX_SAVED_BODY + 512 * 1024, 0x61));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('authorized');
  };
}

const outsideHandler: Handler = (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('outside');
};

beforeAll(async () => {
  if (hasOpenssl) {
    const tlsDir = await mkdtemp(join(tmpdir(), 'http-tools-tls-'));
    try {
      const key = join(tlsDir, 'key.pem');
      const cert = join(tlsDir, 'cert.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
      tlsMaterial = { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
    } finally {
      await rm(tlsDir, { recursive: true, force: true });
    }
  }
});

const closeCounted = (counted: Counted) => new Promise<void>(done => { counted.server.closeAllConnections?.(); counted.server.close(() => done()); });

beforeEach(async () => {
  root = temp.tempDir('http-tools-case-');
  outside = await countedServer(outsideHandler); temp.register(() => closeCounted(outside));
  authorized = await countedServer(authHandler(() => `http://127.0.0.1:${outside.port}`)); temp.register(() => closeCounted(authorized));
  authOrigin = `http://127.0.0.1:${authorized.port}`;
  outOrigin = `http://127.0.0.1:${outside.port}`;
  if (hasOpenssl && tlsMaterial) {
    secureOutside = await countedServer(outsideHandler, tlsMaterial); temp.register(() => closeCounted(secureOutside!));
    secureAuthorized = await countedServer(authHandler(() => `https://127.0.0.1:${secureOutside!.port}`), tlsMaterial); temp.register(() => closeCounted(secureAuthorized!));
  } else {
    secureOutside = undefined;
    secureAuthorized = undefined;
  }
});

function toolsFor(target: string, options: { jar?: CookieJar; resolve?: (hostname: string) => Promise<string[]> } = {}) {
  const adapter = createHttpTools({ target, jar: options.jar ?? new CookieJar(), workDir: root, resolve: options.resolve });
  let call = 0;
  return { request: (args: Record<string, unknown>) => adapter.request(args, {
    run: 'legacy-fixture', sessionID: 'session', callID: String(++call),
    signal: new AbortController().signal, deadline: Date.now() + 60000
  }) };
}

function outcome(promise: Promise<unknown>): Promise<string> {
  return promise.then(() => 'allowed', (error: { code?: string }) => error.code ?? 'error');
}

describe('http.request (G-V4)', () => {
  it('criterion 1: scheme, host, or port different from the target origin is refused without connecting', async () => {
    const tools = toolsFor(authOrigin);
    const results = await Promise.all([
      outcome(tools.request({ url: `${outOrigin}/` })),
      outcome(tools.request({ url: `https://127.0.0.1:${authorized.port}/` })),
      outcome(tools.request({ url: `http://localhost:${authorized.port}/` }))
    ]);
    expect({ results, outsideConnections: outside.connections }).toEqual({
      results: ['scope', 'scope', 'scope'],
      outsideConnections: 0
    });
  });

  it('criterion 2: an authorized redirect to another origin stops at that hop and records it', async () => {
    const tools = toolsFor(authOrigin);
    const result = await tools.request({ url: `${authOrigin}/redirect-out`, follow_redirects: true });
    expect({ chain: result.redirectChain, outsideConnections: outside.connections }).toEqual({
      chain: [
        { origin: authOrigin, path: '/redirect-out', status: 302 },
        { origin: outOrigin, path: '/landing', status: null, stopped: 'out_of_scope' }
      ],
      outsideConnections: 0
    });
  });

  it('criterion 3: the connection goes to the address checked, and a later DNS answer is never consulted', async () => {
    const resolve = vi.fn<(hostname: string) => Promise<string[]>>()
      .mockResolvedValueOnce(['127.0.0.1'])
      .mockResolvedValue(['127.0.0.2']);
    const tools = toolsFor(`http://authorized.test:${authorized.port}`, { resolve });
    const result = await tools.request({ url: `http://authorized.test:${authorized.port}/` });
    expect({ status: result.status, resolverCalls: resolve.mock.calls.length, served: authorized.requests }).toEqual({
      status: 200, resolverCalls: 1, served: 1
    });
  });

  it('criterion 4: an IP-literal host is used directly with no DNS query', async () => {
    const resolve = vi.fn<(hostname: string) => Promise<string[]>>().mockResolvedValue(['127.0.0.2']);
    const tools = toolsFor(authOrigin, { resolve });
    const result = await tools.request({ url: `${authOrigin}/` });
    expect({ status: result.status, resolverCalls: resolve.mock.calls.length }).toEqual({ status: 200, resolverCalls: 0 });
  });

  it('criterion 5: Set-Cookie is sent back to the same origin, not to another challenge or another origin', async () => {
    const jarA = new CookieJar();
    const toolsA = toolsFor(authOrigin, { jar: jarA });
    const toolsB = toolsFor(authOrigin, { jar: new CookieJar() });
    await toolsA.request({ url: `${authOrigin}/set-cookie` });
    const sameChallenge = (await toolsA.request({ url: `${authOrigin}/cookie` })).preview;
    const otherChallenge = (await toolsB.request({ url: `${authOrigin}/cookie` })).preview;
    const otherOrigin = jarA.header(new URL(`${outOrigin}/`));
    expect({ sameChallenge, otherChallenge, otherOrigin }).toEqual({
      sameChallenge: 'sid=abc123', otherChallenge: '', otherOrigin: ''
    });
  });

  it('criterion 6: forbidden request headers are refused, and Host is allowed', async () => {
    const tools = toolsFor(authOrigin);
    const refused = async (name: string, value: string) => outcome(tools.request({ url: `${authOrigin}/host`, headers: { [name]: value } }));
    const results = {
      connection: await refused('connection', 'close'),
      'content-length': await refused('content-length', '0'),
      'proxy-authorization': await refused('proxy-authorization', 'Basic eA=='),
      host: (await tools.request({ url: `${authOrigin}/host`, headers: { Host: 'example.test' } })).preview
    };
    expect(results).toEqual({
      connection: 'header', 'content-length': 'header', 'proxy-authorization': 'header', host: 'example.test'
    });
  });

  it('criterion 7: a response over the saved-body limit is marked truncated and saved within the limit', async () => {
    const tools = toolsFor(authOrigin);
    const result = await tools.request({ url: `${authOrigin}/big` });
    const saved = (await stat(join(root, ...result.bodyPath.split('/').slice(1)))).size;
    expect({
      truncated: result.bodyTruncated,
      withinLimit: result.bodyBytes <= MAX_SAVED_BODY && saved <= MAX_SAVED_BODY
    }).toEqual({ truncated: true, withinLimit: true });
  });

  it('criterion 8: proxy environment variables are ignored and the request goes direct', async () => {
    const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
    const previous = names.map(name => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = 'http://127.0.0.1:9';
    try {
      const result = await toolsFor(authOrigin).request({ url: `${authOrigin}/` });
      expect({ status: result.status, preview: result.preview }).toEqual({ status: 200, preview: 'authorized' });
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it.skipIf(!hasOpenssl)('criterion 9: a self-signed certificate is accepted on the authorized https origin only', async () => {
    const authorizedUrl = `https://127.0.0.1:${secureAuthorized!.port}`;
    const outsideUrl = `https://127.0.0.1:${secureOutside!.port}`;
    const tools = toolsFor(authorizedUrl);
    const direct = await tools.request({ url: `${authorizedUrl}/` });
    const redirected = await tools.request({ url: `${authorizedUrl}/redirect-out`, follow_redirects: true });
    const directOutside = await outcome(tools.request({ url: `${outsideUrl}/` }));
    expect({
      status: direct.status,
      preview: direct.preview,
      redirectStopped: redirected.redirectChain.at(-1)?.stopped,
      outsideConnections: secureOutside!.connections,
      directOutside
    }).toEqual({
      status: 200, preview: 'authorized', redirectStopped: 'out_of_scope', outsideConnections: 0, directOutside: 'scope'
    });
  });
});

// Regression: advancing the one request timer while DNS is blocked must prevent a later socket.
describe('G-V4 DNS lifecycle regression', () => {
  it('timeout during DNS settles promptly and never connects after resolution is released', async () => {
    let release!: (addresses: string[]) => void;
    const pending = new Promise<string[]>(resolve => { release = resolve; });
    const resolve = vi.fn(() => pending);
    const tools = toolsFor(`http://authorized.test:${authorized.port}`, { resolve });
    vi.useFakeTimers();
    try {
      let settled = false;
      const result = outcome(tools.request({ url: `http://authorized.test:${authorized.port}/`, timeout_ms: 20 }))
        .then(value => { settled = true; return value; });
      await vi.advanceTimersByTimeAsync(20);
      const settledBeforeDns = settled;
      release(['127.0.0.1']);
      vi.useRealTimers();
      const code = await result;
      expect({ code, settledBeforeDns, authorized: authorized.connections, outside: outside.connections })
        .toEqual({ code: 'timeout', settledBeforeDns: true, authorized: 0, outside: 0 });
    } finally { vi.useRealTimers(); }
  });
});

// Wrong final-method or selecting the unrequested Location would mislabel the captured body.
describe('HTTP body-bound evidence facts', () => {
  async function capture(target: string, args: Record<string, unknown>, redactions?: string[]) {
    const adapter = createHttpTools({ target, jar: new CookieJar(), workDir: root, redactions });
    let captured: {bytes: Buffer; complete: boolean; http: HttpResponseFacts} | undefined;
    const result = await adapter.request(args, {
      run: 'facts', sessionID: 'solver', callID: 'facts-call', signal: new AbortController().signal,
      deadline: Date.now() + 10000, capture: (bytes: Buffer, complete: boolean, http: HttpResponseFacts) => { captured = {bytes, complete, http}; }
    });
    expect(captured).toBeDefined();
    return {result, ...captured!};
  }

  it.each([[301, 'GET'], [302, 'GET'], [303, 'GET'], [307, 'POST'], [308, 'POST']])(
    'binds POST redirect %i body to actual method %s', async (status, method) => {
      const seen: string[] = [];
      const server = createServer((q, r) => {
        seen.push(q.method!);
        if (q.url === '/start') { r.writeHead(Number(status), {location: '/landing?private=QUERY_SECRET#FRAGMENT_SECRET'}); r.end('redirect'); }
        else { r.writeHead(201, {'content-type': 'text/plain; charset=utf-8', 'set-cookie': 'sid=COOKIE_SECRET'}); r.end('final-body'); }
      });
      const port = await listen(server), origin = `http://127.0.0.1:${port}`;
      try {
        const c = await capture(origin, {url: origin + '/start', method: 'POST', body: 'BODY_SECRET', headers: {Authorization: 'AUTH_SECRET'}, follow_redirects: true});
        expect(seen).toEqual(['POST', method]);
        expect(c.bytes.toString()).toBe('final-body'); expect(c.complete).toBe(true);
        expect(c.http).toEqual({method, status: 201,
          target: {scopeOrigin: origin, originStatus: 'scope_bound', path: null, pathStatus: 'omitted_unattested',
            omitted: {userinfo: false, query: true, fragment: true}},
          contentType: {value: 'text/plain; charset=utf-8', status: 'present'}});
        for (const secret of ['QUERY_SECRET','FRAGMENT_SECRET','COOKIE_SECRET','BODY_SECRET','AUTH_SECRET','/landing']) expect(JSON.stringify(c.http)).not.toContain(secret);
      } finally { await new Promise<void>(done => server.close(() => done())); }
    });

  it('binds stopped redirects to the last received response, never the unrequested target', async () => {
    let hops = 0;
    const server = createServer((q, r) => {
      hops++;
      if (q.url === '/scope') r.writeHead(302, {location: 'http://user:USERINFO_SECRET@outside.invalid/PATH_SECRET?QUERY_SECRET#FRAGMENT_SECRET'});
      else r.writeHead(303, {location: `/loop-${hops}`});
      r.end('last-' + hops);
    });
    const port = await listen(server), origin = `http://127.0.0.1:${port}`;
    try {
      const stopped = await capture(origin, {url: origin + '/scope', method: 'POST', follow_redirects: true});
      expect(hops).toBe(1); expect(stopped.http?.method).toBe('POST'); expect(stopped.http?.status).toBe(302);
      expect(stopped.http?.target.scopeOrigin).toBe(origin); expect(stopped.http?.contentType).toEqual({value: null, status: 'missing'});
      expect(stopped.bytes.toString()).toBe('last-1'); expect(JSON.stringify(stopped.http)).not.toContain('SECRET');
      hops = 0;
      const limited = await capture(origin, {url: origin + '/loop', method: 'POST', follow_redirects: true});
      expect(hops).toBe(MAX_REDIRECTS + 1); expect(limited.result.redirectChain.at(-1)?.stopped).toBe('hop_limit');
      expect(limited.http?.method).toBe('GET'); expect(limited.http?.status).toBe(303);
      expect(limited.bytes.toString()).toBe('last-6'); expect(limited.http?.target.path).toBeNull();
    } finally { await new Promise<void>(done => server.close(() => done())); }
  });

  it('omits unattested paths and overlong or known-secret selected fields; retains body truncation', async () => {
    const server = createServer((q, r) => {
      if (q.url?.startsWith('/long')) { r.setHeader('content-type', 'x'.repeat(MAX_HEADER_VALUE + 1)); r.end('x'.repeat(MAX_SAVED_BODY + 1)); }
      else { r.setHeader('content-type', 'text/plain; secret=KNOWN_SECRET'); r.end('small'); }
    });
    const port = await listen(server), origin = `http://127.0.0.1:${port}`;
    try {
      const long = await capture(origin, {url: origin + '/long/innocent-looking-but-secret?token=QUERY_SECRET#FRAGMENT_SECRET'});
      expect(long.complete).toBe(false); expect(long.bytes.length).toBe(MAX_SAVED_BODY);
      expect(long.http?.contentType).toEqual({value: null, status: 'omitted_over_limit'});
      expect(long.http?.target).toEqual({scopeOrigin: origin, originStatus: 'scope_bound', path: null, pathStatus: 'omitted_unattested', omitted: {userinfo: false, query: true, fragment: true}});
      const known = await capture(origin, {url: origin + '/plain'}, ['KNOWN_SECRET', origin]);
      expect(known.http?.contentType).toEqual({value: null, status: 'redacted'});
      expect(known.http?.target.scopeOrigin).toBeNull(); expect(known.http?.target.originStatus).toBe('redacted');
      expect(JSON.stringify(known.http)).not.toContain('KNOWN_SECRET');
    } finally { await new Promise<void>(done => server.close(() => done())); }
  });
});

describe('G §4.7 transport error classification', () => {
  const operation = (events: Array<{ event: string; detail?: unknown }> = []) => ({
    run: 'legacy-fixture', sessionID: 'session', callID: '1', signal: new AbortController().signal, deadline: Date.now() + 60000,
    onHop: (event: 'started' | 'responded' | 'refused', detail?: unknown) => { events.push({ event, detail }); }
  });
  const codeOf = (promise: Promise<unknown>) => promise.then(() => 'allowed', (error: { code?: string }) => error.code ?? 'error');
  const adapter = (target: string, resolve?: (hostname: string) => Promise<string[]>) =>
    createHttpTools({ target, jar: new CookieJar(), workDir: root, resolve });

  it('reports a closed port as connection refused with the address and port that hop connected to', async () => {
    const server = createServer((_q, r) => r.end('x'));
    const port = await listen(server);
    await new Promise<void>(done => server.close(() => done()));
    const events: Array<{ event: string; detail?: unknown }> = [];
    const origin = `http://127.0.0.1:${port}`;
    expect(await codeOf(adapter(origin).request({ url: origin + '/' }, operation(events)))).toBe('connection refused');
    expect(events).toEqual([{ event: 'started', detail: undefined }, { event: 'refused', detail: { address: '127.0.0.1', port } }]);
  });

  it('reports a destroyed connection as connection reset without a refused event', async () => {
    const server = createServer(q => { q.socket.destroy(); });
    const port = await listen(server);
    const events: Array<{ event: string; detail?: unknown }> = [];
    const origin = `http://127.0.0.1:${port}`;
    try {
      expect(await codeOf(adapter(origin).request({ url: origin + '/' }, operation(events)))).toBe('connection reset');
      expect(events.map(e => e.event)).toEqual(['started']);
    } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  });

  it('maps resolver errors to dns failure and keeps unlisted errors as network', async () => {
    const events: Array<{ event: string; detail?: unknown }> = [];
    const failing = (code?: string) => async () => { throw Object.assign(new Error('synthetic'), code ? { code } : {}); };
    for (const code of ['ENOTFOUND', 'EAI_AGAIN']) {
      expect(await codeOf(adapter('http://name.test:9', failing(code)).request({ url: 'http://name.test:9/' }, operation(events)))).toBe('dns failure');
    }
    expect(await codeOf(adapter('http://name.test:9', failing()).request({ url: 'http://name.test:9/' }, operation(events)))).toBe('network');
    expect(await codeOf(adapter('http://name.test:9', failing('EACCES')).request({ url: 'http://name.test:9/' }, operation(events)))).toBe('network');
    expect(events).toEqual([]);
  });

  it('leaves 5xx responses and timeouts as they were', async () => {
    const server = createServer((q, r) => {
      if (q.url === '/hang') { r.writeHead(200); r.write('partial'); return; }
      r.writeHead(503); r.end('down');
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    const events: Array<{ event: string; detail?: unknown }> = [];
    try {
      await expect(adapter(origin).request({ url: origin + '/' }, operation(events))).resolves.toMatchObject({ status: 503 });
      expect(events.map(e => e.event)).toEqual(['started', 'responded']);
      events.length = 0;
      expect(await codeOf(adapter(origin).request({ url: origin + '/hang', timeout_ms: 200 }, operation(events)))).toBe('timeout');
      expect(events.map(e => e.event)).toEqual(['started']);
    } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  });
});

describe('http.request durationMs', () => {

  it('returns non-negative integer durationMs on a normal single-hop request', async () => {
    const result = await toolsFor(authOrigin).request({ url: `${authOrigin}/` });
    expect(result.status).toBe(200);
    expect(Number.isInteger(result.durationMs)).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('measures delayed single-hop round-trip deterministically', async () => {
    const reached = deferred();
    const release = deferred();
    const server = createServer((_q, r) => {
      reached.resolve();
      void release.promise.then(() => { r.writeHead(200); r.end('delayed'); });
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const pending = toolsFor(origin).request({ url: `${origin}/` });
      await reached.promise;
      await vi.advanceTimersByTimeAsync(120);
      release.resolve();
      const result = await pending;
      expect(result.status).toBe(200);
      expect(Number.isInteger(result.durationMs)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(120);
      expect(result.durationMs).toBeLessThan(1000);
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it('accumulates round-trip durationMs across redirect hops', async () => {
    const hop1Reached = deferred();
    const hop1Release = deferred();
    const hop2Reached = deferred();
    const hop2Release = deferred();
    const server = createServer((q, r) => {
      if (q.url === '/hop1') {
        hop1Reached.resolve();
        void hop1Release.promise.then(() => { r.writeHead(302, { location: '/hop2' }); r.end(); });
      } else {
        hop2Reached.resolve();
        void hop2Release.promise.then(() => { r.writeHead(200); r.end('done'); });
      }
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const pending = toolsFor(origin).request({ url: `${origin}/hop1`, follow_redirects: true });
      await hop1Reached.promise;
      await vi.advanceTimersByTimeAsync(40);
      hop1Release.resolve();
      await hop2Reached.promise;
      await vi.advanceTimersByTimeAsync(60);
      hop2Release.resolve();
      const result = await pending;
      expect(result.status).toBe(200);
      expect(result.redirectChain).toHaveLength(2);
      expect(Number.isInteger(result.durationMs)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(100);
      expect(result.durationMs).toBeLessThan(1000);
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });
});

describe('http.request body_path', () => {
  it('sends binary bytes from work/, materials/, and published/ unchanged and enforces limits and bounds', async () => {
    const wsBase = await mkdtemp(join(tmpdir(), 'http-body-path-'));
    const outsideBase = await mkdtemp(join(tmpdir(), 'http-body-outside-'));
    const roots: WorkspaceRoots = {
      materialsDir: join(wsBase, 'materials'),
      workDir: join(wsBase, 'work'),
      publishedDir: join(wsBase, 'published')
    };
    await Promise.all([
      mkdir(roots.materialsDir, { recursive: true }),
      mkdir(roots.workDir, { recursive: true }),
      mkdir(roots.publishedDir, { recursive: true })
    ]);

    const workBin = Buffer.from([0xac, 0xed, 0x00, 0x05, 0x73, 0x72, 0xff, 0xfe, 0x00]);
    const matBin = Buffer.from([0x00, 0x01, 0x80, 0x99]);
    const pubBin = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00]);
    const exactMax = Buffer.alloc(MAX_BODY_PATH_BYTES, 0x42);
    const overMax = Buffer.alloc(MAX_BODY_PATH_BYTES + 1, 0x43);
    const pubRef = '11111111-2222-3333-4444-555555555555';

    await writeFile(join(roots.workDir, 'payload.bin'), workBin);
    await writeFile(join(roots.workDir, 'exact-max.bin'), exactMax);
    await writeFile(join(roots.workDir, 'over-max.bin'), overMax);
    await writeFile(join(roots.materialsDir, 'sample.bin'), matBin);
    await mkdir(join(roots.workDir, 'subdir'), { recursive: true });
    await writeFile(join(outsideBase, 'secret.bin'), Buffer.from('outside-secret'));
    await symlink(join(outsideBase, 'secret.bin'), join(roots.workDir, 'escape.bin'));

    const received: Array<{ url: string; contentLength: string | undefined; body: Buffer }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ url: req.url ?? '/', contentLength: req.headers['content-length'], body: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end('ok');
      });
    });
    const port = await listen(server);
    const origin = `http://127.0.0.1:${port}`;
    const readPublished = vi.fn(async (ref: string) => {
      if (ref === pubRef) return pubBin;
      throw new Error('not found');
    });
    const adapter = createHttpTools({
      target: origin,
      jar: new CookieJar(),
      workDir: roots.workDir,
      readBody: (path, maxBytes) => readWorkspaceBytes(roots, path, maxBytes, { sizeCode: 'body', readPublished })
    });
    const exec = (args: Record<string, unknown>) => adapter.request(args, {
      run: 'body-path', sessionID: 'solver', callID: 'bp', signal: new AbortController().signal, deadline: Date.now() + 10000
    });

    try {
      await expect(exec({ url: `${origin}/w`, method: 'POST', body_path: 'work/payload.bin' })).resolves.toMatchObject({ status: 200 });
      await expect(exec({ url: `${origin}/m`, method: 'POST', body_path: 'materials/sample.bin' })).resolves.toMatchObject({ status: 200 });
      await expect(exec({ url: `${origin}/p`, method: 'POST', body_path: `published/${pubRef}.bin` })).resolves.toMatchObject({ status: 200 });
      await expect(exec({ url: `${origin}/max`, method: 'POST', body_path: 'work/exact-max.bin' })).resolves.toMatchObject({ status: 200 });

      expect(received).toHaveLength(4);
      expect(received[0]).toEqual({ url: '/w', contentLength: String(workBin.length), body: workBin });
      expect(received[1]).toEqual({ url: '/m', contentLength: String(matBin.length), body: matBin });
      expect(received[2]).toEqual({ url: '/p', contentLength: String(pubBin.length), body: pubBin });
      expect(received[3]!.body.equals(exactMax)).toBe(true);
      expect(readPublished).toHaveBeenCalledWith(pubRef);

      const sentBeforeErrors = received.length;
      expect(await outcome(exec({ url: `${origin}/x`, method: 'POST', body: 'hi', body_path: 'work/payload.bin' }))).toBe('body');
      expect(await outcome(exec({ url: `${origin}/x`, method: 'POST', body_base64: 'aGk=', body_path: 'work/payload.bin' }))).toBe('body');
      expect(await outcome(exec({ url: `${origin}/x`, method: 'POST', body_path: 123 }))).toBe('body');
      expect(await outcome(exec({ url: `${origin}/x`, method: 'POST', body_path: 'work/over-max.bin' }))).toBe('body');
      expect(await outcome(exec({ url: `${origin}/x`, method: 'POST', body: 'x'.repeat(MAX_REQUEST_BODY + 1) }))).toBe('body');

      for (const badPath of ['../outside/secret.bin', '/etc/passwd', 'work', 'work/missing.bin', 'work/subdir', 'work/escape.bin', 'published/not-a-ref.txt', `published/other-${pubRef}.bin`]) {
        const err = await exec({ url: `${origin}/x`, method: 'POST', body_path: badPath }).then(
          () => { throw new Error(`expected refusal for ${badPath}`); },
          (e: unknown) => e as { code?: string; message?: string }
        );
        expect(err.code).toBe('body_path');
        expect(err.message).not.toContain(wsBase);
        expect(err.message).not.toContain(outsideBase);
      }

      const noReader = createHttpTools({ target: origin, jar: new CookieJar(), workDir: roots.workDir });
      expect(await outcome(noReader.request({ url: `${origin}/x`, method: 'POST', body_path: 'work/payload.bin' }, {
        run: 'body-path', sessionID: 'solver', callID: 'nr', signal: new AbortController().signal, deadline: Date.now() + 10000
      }))).toBe('body_path');

      expect(received).toHaveLength(sentBeforeErrors);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      await rm(wsBase, { recursive: true, force: true });
      await rm(outsideBase, { recursive: true, force: true });
    }
  });
});

describe('r27 request header name case and case-insensitive duplicates', () => {
  interface Seen { url: string; raw: string[] }
  let seen: Seen[];
  let wire: Counted;
  let wireOrigin: string;

  beforeEach(async () => {
    seen = [];
    wire = await countedServer((req, res) => {
      seen.push({ url: req.url ?? '/', raw: [...req.rawHeaders] });
      if (req.url === '/set-cookie') { res.writeHead(200, { 'set-cookie': 'sid=jar1; Path=/' }); res.end('set'); return; }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`host=${req.headers.host ?? ''}`);
    });
    temp.register(() => closeCounted(wire));
    wireOrigin = `http://127.0.0.1:${wire.port}`;
  });

  const pairs = (raw: string[]) => raw.flatMap((v, i) => i % 2 === 0 ? [[v, raw[i + 1]!] as const] : []);
  const named = (raw: string[], lower: string) => pairs(raw).filter(([name]) => name.toLowerCase() === lower);

  it('sends header names with the caller\'s exact case', async () => {
    const tools = toolsFor(wireOrigin);
    await tools.request({ url: `${wireOrigin}/case`, headers: { Authorization: 'Bearer t', 'X-Signature': 'sig', 'X-Custom-Mixed': 'm' } });
    const names = pairs(seen[0]!.raw).map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining(['Authorization', 'X-Signature', 'X-Custom-Mixed']));
    expect(names).not.toContain('authorization');
    expect(names).not.toContain('x-signature');
    expect(names).not.toContain('x-custom-mixed');
  });

  it('refuses mixed-case forbidden headers before connecting', async () => {
    const tools = toolsFor(wireOrigin);
    const forbidden: Record<string, string> = {
      Connection: 'close', 'Content-Length': '0', 'Proxy-Authorization': 'Basic eA==',
      'Transfer-Encoding': 'chunked', 'Keep-Alive': 'timeout=5', Upgrade: 'websocket', 'CONTENT-LENGTH': '0', 'PROXY-Connection': 'x'
    };
    const results: Record<string, string> = {};
    for (const [name, value] of Object.entries(forbidden)) results[name] = await outcome(tools.request({ url: `${wireOrigin}/`, headers: { [name]: value } }));
    expect(Object.values(results).every(code => code === 'header')).toBe(true);
    expect({ connections: wire.connections, requests: wire.requests }).toEqual({ connections: 0, requests: 0 });
  });

  it('refuses names that differ only in case before connecting', async () => {
    const tools = toolsFor(wireOrigin);
    const duplicates = [
      { Host: 'a', host: 'b' },
      { Authorization: '1', authorization: '2' },
      { Cookie: 'a=1', cookie: 'b=2' },
      { 'X-Token': '1', 'x-TOKEN': '2' }
    ];
    const results = [];
    for (const headers of duplicates) results.push(await outcome(tools.request({ url: `${wireOrigin}/`, headers })));
    expect(results).toEqual(['header', 'header', 'header', 'header']);
    expect({ connections: wire.connections, requests: wire.requests }).toEqual({ connections: 0, requests: 0 });
  });

  it('checks Host in any case against every authorized virtual host when host scope is enforced', async () => {
    const resolve = async () => ['127.0.0.1'];
    const adapter = createHttpTools({
      target: `http://app.example.test:${wire.port}`,
      authorizedTargets: [
        { url: `http://app.example.test:${wire.port}` },
        { url: `http://api.example.test:${wire.port}` }
      ],
      enforceHostHeaderScope: true,
      jar: new CookieJar(),
      workDir: root,
      resolve
    });
    const exec = (headers: Record<string, string>) => adapter.request({ url: `http://app.example.test:${wire.port}/`, headers }, {
      run: 'r27-host', sessionID: 's', callID: String(Math.random()), signal: new AbortController().signal, deadline: Date.now() + 10000
    });
    expect((await exec({ Host: 'api.example.test' })).preview).toBe('host=api.example.test');
    expect((await exec({ HOST: 'API.example.test' })).preview).toBe('host=API.example.test');
    expect((await exec({ host: `app.example.test:${wire.port}` })).preview).toBe(`host=app.example.test:${wire.port}`);
    const allowedRequests = wire.requests;
    expect(await outcome(exec({ Host: 'evil.example.test' }))).toBe('scope');
    expect(await outcome(exec({ HOST: 'evil.example.test' }))).toBe('scope');
    expect(await outcome(exec({ hOsT: 'api.example.test\r\nx' }))).not.toBe('allowed');
    expect(wire.requests).toBe(allowedRequests);
  });

  it('an explicit Cookie (including empty) replaces the jar cookie instead of adding a second header', async () => {
    const jar = new CookieJar();
    const tools = toolsFor(wireOrigin, { jar });
    await tools.request({ url: `${wireOrigin}/set-cookie` });
    await tools.request({ url: `${wireOrigin}/jar` });
    await tools.request({ url: `${wireOrigin}/manual`, headers: { Cookie: 'manual=1' } });
    await tools.request({ url: `${wireOrigin}/empty`, headers: { Cookie: '' } });
    const byUrl = Object.fromEntries(seen.map(s => [s.url, named(s.raw, 'cookie')]));
    expect(byUrl['/jar']).toEqual([['cookie', 'sid=jar1']]);
    expect(byUrl['/manual']).toEqual([['Cookie', 'manual=1']]);
    expect(byUrl['/empty']!.length).toBeLessThanOrEqual(1);
    expect(byUrl['/empty']!.every(([name, value]) => name === 'Cookie' && value === '')).toBe(true);
  });
});

// ---------------------------------------------------------------- MVP-1 §2.2.2 CookieJar and redirect hygiene

/** MVP-1 control fixture: challenge X with the target, Y without; foreground dispatches resolved from the root transcript. */
async function mvp1Control(target: string) {
  const { service, dispatchSync, exec } = await createControlFixture(temp, {
    runId: 'run-mvp1', store: { redactions: [] }, dispatchTranscript: true, expiresInMs: 120_000,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 10, allowHttpBatch: true },
    challenges: [{ id: 'X', target }, { id: 'Y' }]
  });
  let message = 0;
  const callTool = (sessionID: string, tool: string, args: Record<string, unknown>, callID?: string) =>
    exec(sessionID, tool, args, { ...(callID ? { callID } : {}), messageID: `m-${++message}` });
  return { service, dispatch: dispatchSync, callTool };
}

describe('MVP-1 §2.2.2: CookieJar expiration, paths, redirect hygiene & use_cookies', () => {
  it('handles Max-Age TTL/deletion, Expires precedence, RFC 6265 default paths, and longest-path-first ordering', () => {
    let now = 10_000;
    const jar = new CookieJar(() => now);
    const base = new URL('http://example.test/app/sub/login');

    jar.store(base, ['sid=v1; Max-Age=10', 'root=r1; Path=/', 'admin=a1; Path=/admin', 'dup=root; Path=/', 'dup=admin; Path=/admin']);
    expect(jar.header(new URL('http://example.test/app/sub/next'))).toBe('sid=v1; root=r1; dup=root');
    expect(jar.header(new URL('http://example.test/app/other'))).toBe('root=r1; dup=root');
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('admin=a1; dup=admin; root=r1; dup=root');

    // Before TTL expiry (t = 19_999) still present; at t = 20_000 expired & pruned.
    now = 19_999;
    expect(jar.header(new URL('http://example.test/app/sub/'))).toContain('sid=v1');
    now = 20_000;
    expect(jar.header(new URL('http://example.test/app/sub/'))).toBe('root=r1; dup=root');

    // Delete /admin dup with Max-Age=0 without clobbering / dup.
    jar.store(new URL('http://example.test/admin/panel'), ['dup=dead; Path=/admin; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT']);
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('admin=a1; root=r1; dup=root');

    // Positive Max-Age takes precedence over a past Expires.
    jar.store(base, ['resilient=ok; Max-Age=5; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
    expect(jar.header(new URL('http://example.test/app/sub'))).toBe('resilient=ok; root=r1; dup=root');

    // Past Expires deletes immediately when Max-Age is absent; negative Max-Age deletes too.
    jar.store(base, ['resilient=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'admin=gone; Path=/admin; Max-Age=-3']);
    expect(jar.header(new URL('http://example.test/admin/panel'))).toBe('root=r1; dup=root');
  });

  it('sanitizes POST/302/303 method/headers, strips cross-origin credentials, and respects use_cookies=false across redirects', async () => {
    const workDir = temp.tempDir('mvp1-http-');
    const seenA: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }> = [];
    const seenB: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }> = [];

    const readReq = async (req: import('node:http').IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    };

    let originB = '';
    const srvB = await listenHttp(temp, async (req, res) => {
      seenB.push({ url: req.url ?? '/', method: req.method ?? 'GET', headers: req.headers, body: await readReq(req) });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(String(req.headers.cookie ?? 'no-cookie'));
    });
    originB = srvB.origin;

    const srvA = await listenHttp(temp, async (req, res) => {
      const body = await readReq(req);
      seenA.push({ url: req.url ?? '/', method: req.method ?? 'GET', headers: req.headers, body });
      if (req.url === '/post-302') {
        res.writeHead(302, { location: '/landing' });
        res.end();
      } else if (req.url === '/head-303') {
        res.writeHead(303, { location: '/landing' });
        res.end();
      } else if (req.url === '/post-303') {
        res.writeHead(303, { location: '/landing' });
        res.end();
      } else if (req.url === '/cross-origin') {
        res.writeHead(302, { location: `${originB}/dest` });
        res.end();
      } else if (req.url === '/same-origin-auth') {
        res.writeHead(302, { location: '/landing' });
        res.end();
      } else if (req.url === '/seed') {
        res.writeHead(200, { 'set-cookie': ['shared=seed; Path=/', 'sub=ok; Path=/c'] });
        res.end('seeded');
      } else if (req.url === '/nocookie-redir') {
        res.writeHead(302, { location: '/nocookie-final', 'set-cookie': 'hop1=nope; Path=/' });
        res.end();
      } else if (req.url === '/nocookie-final') {
        res.writeHead(200, { 'set-cookie': 'hop2=nope; Path=/' });
        res.end(String(req.headers.cookie ?? 'none'));
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${req.method}:${body}`);
      }
    });

    const jar = new CookieJar();
    jar.store(new URL(originB), ['bjar=keep; Path=/']);
    const tools = createHttpTools({
      target: srvA.origin,
      authorizedTargets: [{ url: srvA.origin }, { url: originB }],
      jar,
      workDir
    });
    const op = (callID: string) => ({
      run: 'r1', sessionID: 's1', callID,
      signal: new AbortController().signal, deadline: Date.now() + 10_000
    });

    // POST -> 302 -> GET drops Content-Type and body while keeping other headers.
    await tools.request({
      url: `${srvA.origin}/post-302`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace': 'yes' },
      body: '{"secret":1}', follow_redirects: true
    }, op('o1'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'GET', body: '' });
    expect(seenA.at(-1)!.headers['content-type']).toBeUndefined();
    expect(seenA.at(-1)!.headers['x-trace']).toBe('yes');

    // HEAD -> 303 keeps HEAD.
    await tools.request({ url: `${srvA.origin}/head-303`, method: 'HEAD', follow_redirects: true }, op('o2'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'HEAD' });

    // POST -> 303 -> GET strips Content-Type and body.
    await tools.request({
      url: `${srvA.origin}/post-303`, method: 'POST',
      headers: { 'content-type': 'text/plain' }, body: 'payload', follow_redirects: true
    }, op('o3'));
    expect(seenA.at(-1)).toMatchObject({ url: '/landing', method: 'GET', body: '' });
    expect(seenA.at(-1)!.headers['content-type']).toBeUndefined();

    // Same-origin redirect keeps explicit Authorization.
    await tools.request({
      url: `${srvA.origin}/same-origin-auth`, headers: { Authorization: 'Bearer same-tok' }, follow_redirects: true
    }, op('o4'));
    expect(seenA.at(-1)!.headers.authorization).toBe('Bearer same-tok');

    // Authorized cross-origin redirect strips explicit Cookie, Authorization, Proxy-Authorization, but keeps originB's own jar cookie.
    const cross = await tools.request({
      url: `${srvA.origin}/cross-origin`,
      headers: { Cookie: 'manual=1', Authorization: 'Bearer origA', 'X-Safe': 'keep' },
      follow_redirects: true
    }, op('o5'));
    expect(cross.preview).toBe('bjar=keep');
    expect(seenB.at(-1)!.headers.authorization).toBeUndefined();
    expect(seenB.at(-1)!.headers['x-safe']).toBe('keep');

    // use_cookies: false neither reads nor writes shared jar across full redirect chain, while preserving explicit Cookie.
    await tools.request({ url: `${srvA.origin}/seed` }, op('o6'));
    const noCookieRes = await tools.request({
      url: `${srvA.origin}/nocookie-redir`,
      use_cookies: false,
      follow_redirects: true,
      headers: { Cookie: 'explicit=only' }
    }, op('o7'));
    expect(noCookieRes.preview).toBe('explicit=only');
    expect(seenA.at(-2)!.headers.cookie).toBe('explicit=only');
    expect(seenA.at(-1)!.headers.cookie).toBe('explicit=only');
    expect(jar.header(new URL(`${srvA.origin}/c/test`))).toBe('sub=ok; shared=seed');

    await expect(tools.request({ url: `${srvA.origin}/landing`, use_cookies: 'false' }, op('o8')))
      .rejects.toBeInstanceOf(HttpRefused);

    // http.batch forwards per-item use_cookies and plugin schema accepts use_cookies on both http.request and http.batch.
    const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['http.request', 'http.batch'] });
    const reqSchema = plugin.schemaOf('http.request');
    const batchSchema = plugin.schemaOf('http.batch');
    expect(reqSchema.safeParse({ url: `${srvA.origin}/1`, use_cookies: false }).success).toBe(true);
    expect(reqSchema.safeParse({ url: `${srvA.origin}/1`, use_cookies: 'false' }).success).toBe(false);
    expect(batchSchema.safeParse({ requests: [{ url: `${srvA.origin}/1`, use_cookies: false }, { url: `${srvA.origin}/2` }] }).success).toBe(true);

    const fBatch = await mvp1Control(srvA.origin);
    await fBatch.dispatch('solver-b', 'domain-solver', 'X');
    await fBatch.callTool('solver-b', 'http.request', { url: `${srvA.origin}/seed` }, 'seed-b');
    const batchCookies = await fBatch.callTool('solver-b', 'http.batch', {
      requests: [
        { url: `${srvA.origin}/nocookie-final`, use_cookies: false },
        { url: `${srvA.origin}/nocookie-redir`, follow_redirects: true }
      ]
    }, 'batch-cookies');
    expect(batchCookies.results[0]).toMatchObject({ ok: true, preview: 'none' });
    expect(batchCookies.results[1]).toMatchObject({ ok: true, preview: 'shared=seed; hop1=nope' });
  });
});

// ---------------------------------------------------------------- V8-1B transport diagnostics

/** Listener whose accepted sockets (and TLS client errors) never raise; closed with every socket on cleanup. */
async function listenTracked(server: Server | TcpServer): Promise<number> {
  server.on('tlsClientError', () => {});
  return listenOn(temp, server);
}
/** Raw server: `onRequest` runs once per connection when the first request bytes arrive. */
const rawServer = async (onRequest: (socket: Socket, head: string) => void) =>
  `http://127.0.0.1:${await listenTracked(createTcpServer(s => { s.on('error', () => {}); s.once('data', d => onRequest(s, d.toString('latin1'))); }))}`;
const PARTIAL = 'HTTP/1.1 206 Partial Content\r\ncontent-length: 100\r\n\r\nabcde';
/** Answers the head and 5 of 100 body bytes, then breaks the connection. */
const partialThenBreak = (s: Socket) => { s.write(PARTIAL); setTimeout(() => s.destroy(), 40); };

async function httpTools(target: string) {
  const adapter = createHttpTools({ target, jar: new CookieJar(), workDir: realTempDir(temp, 'v8-p1-') });
  return (args: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    adapter.request({ url: `${target}/`, ...args }, { run: 'r', sessionID: 's', callID: '1', signal, deadline: Date.now() + 60_000 });
}
const httpRefusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as HttpRefused);
const resetError = (code = 'ECONNRESET') => Object.assign(new Error('synthetic'), { code });

/** V8 control fixture: one domain-solver `ds` on challenge `web` with the given target, local callbacks and http.batch on. */
async function v8Control(target: string) {
  const { service, dispatch, exec: run } = await createControlFixture(temp, {
    runId: 'run-v8', store: false,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, allowHttpBatch: true } as never,
    challenges: [{ id: 'web', target }],
    deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' } },
    callbackBackend: localCallbackBackend(temp), maxConcurrentSolversPerChallenge: 0
  });
  await dispatch('ds', 'domain-solver', 'web');
  const exec = (tool: string, args: Record<string, unknown>) => run('ds', tool, args);
  return { service, exec };
}

describe('V8-1B connection reset phases (http-tools, real sockets)', () => {
  it('response_head: no status and zero bytes when the peer breaks after the request', async () => {
    const error = await httpRefusal((await httpTools(await rawServer(s => s.destroy())))());
    expect(error).toBeInstanceOf(HttpRefused);
    expect(error.code).toBe('connection reset');
    expect(error.diagnostics).toEqual({ phase: 'response_head', durationMs: expect.any(Number), bytesReceived: 0 });
    expect(Object.keys(error.diagnostics!)).not.toContain('statusCode');
  });

  it('response_body: carries the status and the body bytes received so far', async () => {
    const error = await httpRefusal((await httpTools(await rawServer(partialThenBreak)))());
    expect(error.diagnostics).toEqual({ phase: 'response_body', durationMs: expect.any(Number), bytesReceived: 5, statusCode: 206 });
    expect(Number.isSafeInteger(error.diagnostics!.durationMs) && error.diagnostics!.durationMs >= 0).toBe(true);
  });

  it('resets phase, status, bytes and clock on every redirect hop', async () => {
    const target = await rawServer((s, head) => {
      if (head.startsWith('GET /hop')) setTimeout(() => s.end('HTTP/1.1 302 Found\r\nlocation: /final\r\ncontent-length: 7\r\nconnection: close\r\n\r\nhopbody'), 600);
      else if (head.startsWith('GET /final')) s.destroy();
      else partialThenBreak(s);
    });
    const request = await httpTools(target);
    const error = await httpRefusal(request({ url: `${target}/hop`, follow_redirects: true }));
    expect(error.diagnostics).toEqual({ phase: 'response_head', durationMs: expect.any(Number), bytesReceived: 0 });
    expect(error.diagnostics!.durationMs).toBeLessThan(600);
  });

  it.skipIf(!hasOpenssl)('HTTPS: a reset during the handshake is still `connect`; afterwards the same phases apply', async () => {
    const plain = (await rawServer(s => s.destroy())).replace('http:', 'https:');
    expect((await httpRefusal((await httpTools(plain))())).diagnostics).toEqual({ phase: 'connect', durationMs: expect.any(Number), bytesReceived: 0 });
    const port = await listenTracked(createTlsServer(tlsMaterial!, s => {
      s.on('error', () => {});
      s.once('data', d => { if (d.toString('latin1').startsWith('GET /body')) partialThenBreak(s); else s.destroy(); });
    }));
    const target = `https://127.0.0.1:${port}`;
    const request = await httpTools(target);
    expect((await httpRefusal(request())).diagnostics).toEqual({ phase: 'response_head', durationMs: expect.any(Number), bytesReceived: 0 });
    expect((await httpRefusal(request({ url: `${target}/body` }))).diagnostics).toEqual({ phase: 'response_body', durationMs: expect.any(Number), bytesReceived: 5, statusCode: 206 });
  });

  it('cancellation and timeout win over the transport error and carry no diagnostics; other refusals carry none either', async () => {
    const request = await httpTools(await rawServer(s => { s.write(PARTIAL); }));
    const controller = new AbortController();
    const pending = httpRefusal(request({}, controller.signal));
    setTimeout(() => controller.abort('cancelled'), 80);
    expect(await pending).toMatchObject({ code: 'cancelled', diagnostics: undefined });
    expect(await httpRefusal(request({ timeout_ms: 80 }))).toMatchObject({ code: 'timeout', diagnostics: undefined });
    const closed = createTcpServer();
    const port = await new Promise<number>(r => closed.listen(0, '127.0.0.1', () => r((closed.address() as AddressInfo).port)));
    await new Promise<void>(r => closed.close(() => r()));
    expect(await httpRefusal((await httpTools(`http://127.0.0.1:${port}`))())).toMatchObject({ code: 'connection refused', diagnostics: undefined });
  });
});

describe('V8-1B connection reset phases (scripted request: order and races)', () => {
  class FakeSocket extends EventEmitter { connecting = true; remoteAddress = '127.0.0.1'; }
  class FakeRequest extends EventEmitter {
    constructor(readonly onResponse: (res: unknown) => void) { super(); }
    end() {}
    destroy(error?: Error) { if (error) this.emit('error', error); queueMicrotask(() => this.emit('close')); return this; }
  }
  /** Runs `script` against the request opened by http-tools and returns the refusal. */
  async function play(script: (req: FakeRequest, socket: FakeSocket, abort: () => void) => void) {
    const opened = new Promise<FakeRequest>(resolve => { scripted.open = onResponse => { const req = new FakeRequest(onResponse); resolve(req); return req; }; });
    const controller = new AbortController();
    const refusal = httpRefusal((await httpTools('http://127.0.0.1:9'))({}, controller.signal));
    const req = await opened;
    const socket = new FakeSocket();
    req.emit('socket', socket);
    script(req, socket, () => controller.abort('cancelled'));
    return refusal;
  }
  const response = (statusCode: number | undefined) => Object.assign(new EventEmitter(), { statusCode, headers: {} });

  it('connect until the socket connects, write until the request is flushed, then response_head; EPIPE maps the same', async () => {
    expect((await play(req => req.emit('error', resetError()))).diagnostics).toMatchObject({ phase: 'connect', bytesReceived: 0 });
    expect((await play((req, socket) => { socket.emit('connect'); req.emit('error', resetError('EPIPE')); }))).toMatchObject({ code: 'connection reset', diagnostics: { phase: 'write' } });
    expect((await play((req, socket) => { socket.emit('connect'); req.emit('finish'); req.emit('error', resetError()); })).diagnostics).toMatchObject({ phase: 'response_head' });
  });

  it('never moves backwards: late connect/finish events after an early response keep response_body', async () => {
    const error = await play((req, socket) => {
      const res = response(413);
      req.onResponse(res);
      res.emit('data', Buffer.from('abc'));
      socket.emit('connect'); req.emit('finish');
      res.emit('data', Buffer.from('de'));
      res.emit('error', resetError());
    });
    expect(error.diagnostics).toMatchObject({ phase: 'response_body', bytesReceived: 5, statusCode: 413 });
    expect((await play(req => { const res = response(undefined); req.onResponse(res); res.emit('error', resetError()); })).diagnostics).not.toHaveProperty('statusCode');
  });

  it('only the first terminal event counts between request and response errors', async () => {
    const error = await play(req => {
      const res = response(200);
      req.onResponse(res);
      res.emit('data', Buffer.from('abc'));
      req.emit('error', resetError());
      res.emit('data', Buffer.from('late'));
      res.emit('error', Object.assign(new Error('late'), { code: 'EACCES' }));
      res.emit('end');
    });
    expect(error).toMatchObject({ code: 'connection reset', diagnostics: { phase: 'response_body', bytesReceived: 3, statusCode: 200 } });
    expect(await play(req => { req.emit('error', resetError('EACCES')); req.emit('error', resetError()); })).toMatchObject({ code: 'network', diagnostics: undefined });
  });

  it('a cancellation in the same tick wins, whichever side comes first', async () => {
    expect(await play((req, _s, abort) => { abort(); req.emit('error', resetError()); })).toMatchObject({ code: 'cancelled', diagnostics: undefined });
    expect(await play((req, _s, abort) => { req.emit('error', resetError()); abort(); })).toMatchObject({ code: 'cancelled', diagnostics: undefined });
  });
});

describe('V8-1B host and plugin surfaces', () => {
  const SECRET = 'SYNTHETIC-V8-CREDENTIAL';
  const secretArgs = (target: string, path: string) => ({ url: `${target}${path}?token=${SECRET}`, method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: SECRET });

  it('http.request: fixed hint for the model, bare reason plus JSON diagnostics in the audit, no request content anywhere', async () => {
    const target = await rawServer((s, head) => head.startsWith('POST /body') ? partialThenBreak(s) : s.destroy());
    const { service, exec } = await v8Control(target);
    const denied = async (path: string) => exec('http.request', secretArgs(target, path)).then(() => { throw new Error('expected a refusal'); }, e => e as ControlDenied);
    const head = await denied('/head'), body = await denied('/body');
    expect(head.message).toMatch(/^denied: connection reset\. phase=response_head durationMs=\d+ bytesReceived=0$/);
    expect(body.message).toMatch(/^denied: connection reset\. phase=response_body durationMs=\d+ bytesReceived=5 status=206$/);
    const audits = service.audit.filter(a => !a.allow && (a.detail as { tool?: string } | undefined)?.tool === 'http.request');
    expect(audits).toHaveLength(2);
    for (const [i, error] of [head, body].entries()) {
      expect(error).toBeInstanceOf(ControlDenied);
      expect(error.message.length).toBeLessThanOrEqual(115);
      expect(error.auditMessage).toBe('denied: connection reset');
      expect(audits[i]!.reason).toBe('denied: connection reset');
      expect(JSON.parse((audits[i]!.detail as { error: string }).error)).toEqual({ phase: i ? 'response_body' : 'response_head', durationMs: expect.any(Number), bytesReceived: i ? 5 : 0, ...(i ? { statusCode: 206 } : {}) });
      for (const text of [error.message, error.detail!, JSON.stringify(audits[i])]) for (const leaked of [SECRET, target, '/head', '/body']) expect(text).not.toContain(leaked);
    }
    expect((service as any).knowledge.webHttpSignals.get('web')).toMatchObject({ connectionResets: 2 });
  });

  it('the longest possible hint stays within 115 characters', () => {
    const hint = `phase=response_head durationMs=${Number.MAX_SAFE_INTEGER} bytesReceived=${Number.MAX_SAFE_INTEGER} status=599`;
    expect(new ControlDenied('connection reset', undefined, hint).message.length).toBeLessThanOrEqual(115);
  });

  it('http.batch: a reset item carries `transport`, other items keep their shape', async () => {
    const target = await rawServer((s, head) => {
      if (head.startsWith('POST /body')) partialThenBreak(s);
      else s.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');
    });
    const { exec } = await v8Control(target);
    const { results } = await exec('http.batch', { requests: [secretArgs(target, '/body'), { url: `${target}/ok` }, { url: 'http://127.0.0.1:1/' }] });
    expect(results[0]).toEqual({ ok: false, error: 'connection reset', transport: { phase: 'response_body', durationMs: expect.any(Number), bytesReceived: 5, statusCode: 206 } });
    expect(results[1]).toMatchObject({ ok: true, status: 200 });
    expect(results[1]).not.toHaveProperty('transport');
    expect(results[2]).toEqual({ ok: false, error: 'scope' });
    expect(JSON.stringify(results[0])).not.toContain(SECRET);
  });

  it('a connection reset without diagnostics keeps the former shapes', async () => {
    const target = 'http://127.0.0.1:9';
    const { service, exec } = await v8Control(target);
    const real = (service as any).httpAdapter.bind(service);
    (service as any).httpAdapter = (...args: unknown[]) => ({ ...real(...args), adapter: { request: async () => { throw new HttpRefused('connection reset'); } } });
    const { results } = await exec('http.batch', { requests: [{ url: `${target}/a` }, { url: `${target}/b` }] });
    expect(results).toEqual([{ ok: false, error: 'connection reset' }, { ok: false, error: 'connection reset' }]);
    const error = await exec('http.request', { url: `${target}/a` }).then(() => undefined, e => e as ControlDenied);
    expect(error).toMatchObject({ message: 'denied: connection reset', auditMessage: 'denied: connection reset', detail: undefined });
  });

  it('a reset raised after the operation was stopped gets neither hint nor audit diagnostics', async () => {
    const target = 'http://127.0.0.1:9';
    const { service, exec } = await v8Control(target);
    const real = (service as any).httpAdapter.bind(service);
    (service as any).httpAdapter = (...args: unknown[]) => ({ ...real(...args), adapter: { request: async (_a: unknown, op: { controller: AbortController }) => {
      op.controller.abort('cancelled');
      throw new HttpRefused('connection reset', { phase: 'write', durationMs: 1, bytesReceived: 0 });
    } } });
    const error = await exec('http.request', { url: `${target}/a` }).then(() => undefined, e => e as ControlDenied);
    expect(error).toBeInstanceOf(ControlDenied);
    expect(error?.message).not.toContain('phase=');
    expect(error?.message).toBe('denied: connection reset');
    expect(error?.auditMessage).toBe('denied: connection reset');
    expect(error?.detail).toBeUndefined();
    expect(error?.category).toBe('transport');
    const registered = service.audit.filter(a => a.sessionID === 'ds' && a.op === 'tool.registered' &&
      (a.detail as { tool?: string } | undefined)?.tool === 'http.request');
    expect(registered).toHaveLength(1);
    const callID = (registered[0]!.detail as { callID: string }).callID;
    const related = service.audit.filter(a => a.sessionID === 'ds' && (a.detail as { callID?: string } | undefined)?.callID === callID);
    const forCall = {
      registered: related.filter(a => a.op === 'tool.registered'),
      settled: related.filter(a => a.op === 'tool.settled'),
      denied: related.filter(a => a.op === 'tool.execute' && !a.allow)
    };
    expect(forCall.registered).toHaveLength(1);
    expect(forCall.settled).toHaveLength(1);
    expect(forCall.denied).toHaveLength(1);
    expect(forCall.registered[0]!.seq).toBeLessThan(forCall.settled[0]!.seq);
    expect(forCall.settled[0]!.seq).toBeLessThan(forCall.denied[0]!.seq);
    expect(forCall.denied[0]!.reason).toBe('denied: connection reset');
    expect((forCall.denied[0]!.detail as { error?: unknown }).error).toBeUndefined();
    const resources = service.resourceSnapshot().filter(r => r.sessionID === 'ds' && r.callID === callID);
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({ state: 'settled', result: 'connection reset' });
    // 公開投影須累計兩次 reset 才會顯示，直接檢查計數以捕捉單次誤增。
    const signals = service['knowledge']['webHttpSignals'];
    expect(signals.get('web')?.connectionResets ?? 0).toBe(0);
  });

  it('the plugin relays a host refusal of up to 400 characters whole, and replaces a longer or non-string one whole', async () => {
    let reply: unknown;
    const server = createServer((req, res) => { req.resume(); res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reply })); });
    const controlUrl = `http://127.0.0.1:${await listenTracked(server)}/control`;
    const plugin = createPluginHarness({ controlUrl, controlToken: 'x'.repeat(40), tools: ['http.request'] });
    const relayed = async (error: unknown) => {
      reply = error;
      return plugin.toolBefore({ sessionID: 'ds', tool: 'ctf_http_request', callID: 'c', input: { url: 'http://127.0.0.1:9/' } }).then(() => 'allowed', e => (e as Error).message);
    };
    const text = (length: number) => `denied: ${'y'.repeat(length - 8)}`;
    for (const length of [200, 201, 400]) expect(await relayed(text(length)), String(length)).toBe(text(length));
    for (const bad of [text(401), 42, null, { message: 'x' }, ['x'], undefined]) expect(await relayed(bad)).toBe('denied: control reply');
    const reset = 'denied: connection reset. phase=response_body durationMs=40 bytesReceived=5 status=206';
    expect(await relayed(reset)).toBe(reset);
  });
});
