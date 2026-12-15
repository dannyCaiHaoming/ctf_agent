import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, connect, type AddressInfo, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** When set, `http.request` inside http-tools returns this scripted request instead of opening a socket. */
const scripted = vi.hoisted(() => ({ open: undefined as undefined | ((onResponse: (res: unknown) => void) => unknown) }));
vi.mock('node:http', async importOriginal => {
  const real = await importOriginal<typeof import('node:http')>();
  return { ...real, request: (...args: unknown[]) => scripted.open
    ? scripted.open(args.at(-1) as (res: unknown) => void)
    : (real.request as (...a: unknown[]) => unknown)(...args) };
});

import {
  CallbackManager, CallbackRefused, LocalPassiveCallbackBackend, MAX_EVENT_BYTES, MAX_STATIC_HTTP_BODY_BYTES, MAX_STATIC_HTTP_ROUTES,
  MAX_STATIC_HTTP_SERVES_PER_CHANNEL, RemoteHttpOastBackend, type CallbackBackend, type RawCallbackEvent, type TcpFraming
} from '../../apps/launcher/src/callback-tools.js';
import { ControlDenied, ControlService } from '../../apps/launcher/src/control-service.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { CookieJar, createHttpTools, HttpRefused } from '../../apps/launcher/src/http-tools.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';

// V8 dispatch 1 (§2.1, §2.2). Synthetic data and loopback listeners only; no model, no container, no external network.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  scripted.open = undefined;
  for (const f of cleanups.splice(0).reverse()) await f();
  vi.restoreAllMocks();
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');
async function tempDir(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'v8-p1-')));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
const MARKER = 'SYNTHETIC-V8-BODY-MARKER';

class CountingBackend implements CallbackBackend {
  creates = 0;
  constructor(readonly inner: CallbackBackend) {}
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { this.creates++; return this.inner.createChannel(input); }
  pollChannel(input: Parameters<CallbackBackend['pollChannel']>[0]) { return this.inner.pollChannel(input); }
  closeChannel(token: string) { return this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}
function localBackend() {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  cleanups.push(() => backend.closeAll());
  return backend;
}
async function managerFixture(options: ConstructorParameters<typeof CallbackManager>[0] = {}) {
  const local = localBackend();
  const backend = new CountingBackend(local);
  const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, allowRespond: true, backend, ...options });
  cleanups.push(() => manager.closeAll());
  const dir = await tempDir();
  const bind = (sessionID = 's') => ({ run: 'r', challengeId: 'c', sessionID, callbacksDir: join(dir, sessionID) });
  const create = (args: Record<string, unknown>, sessionID = 's') => manager.create(bind(sessionID), args) as Promise<{ channel: string; url: string; port: number }>;
  const poll = (channel: string, sessionID = 's') => manager.poll(bind(sessionID), { channel, limit: 50 }, new AbortController().signal) as Promise<any>;
  return { manager, backend, local, create, poll };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as CallbackRefused);

// ---- TCP client collecting everything the channel writes ----
async function client(port: number, allowHalfOpen = false) {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen });
  cleanups.push(() => { socket.destroy(); });
  socket.on('error', () => {});
  let text = '', ended = false;
  socket.on('data', c => { text += c.toString('latin1'); });
  socket.on('end', () => { ended = true; });
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return { socket, text: () => text, ended: () => ended, seen: (expected: string) => vi.waitFor(() => expect(text).toBe(expected), { timeout: 3000, interval: 5 }) };
}
async function firstEvent(backend: CallbackBackend, token: string): Promise<RawCallbackEvent> {
  const polled = await backend.pollChannel({ token, cursor: 0, limit: 1, waitMs: 8000, signal: new AbortController().signal });
  expect(polled.events).toHaveLength(1);
  return polled.events[0]!;
}
async function tcpChannel(responses: string[], framing: Record<string, unknown> | undefined) {
  const { create, local, manager } = await managerFixture();
  const created = await create({ protocol: 'tcp', responses: responses.map(b64), ...(framing ? { tcp_framing: framing } : {}) });
  const token = (manager as unknown as { channels: Map<string, { token: string }> }).channels.get(created.channel)!.token;
  return { port: created.port, event: () => firstEvent(local, token) };
}

describe('V8-1A tcp_framing: framing behaviour', () => {
  it.each([['omitted', undefined], ['empty object (default chunk)', {}], ['explicit chunk', { mode: 'chunk' }]])('%s keeps one reply per received chunk', async (_name, framing) => {
    const { port, event } = await tcpChannel(['ONE', 'TWO'], framing);
    const c = await client(port);
    await sleep(30);
    expect(c.text()).toBe('');
    c.socket.write('a\nb\nc'); await c.seen('ONE');
    c.socket.write('b'); await c.seen('ONETWO');
    c.socket.write('c'); await sleep(30);
    c.socket.end();
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2, bodyTruncated: false });
    expect(c.text()).toBe('ONETWO');
  });

  it('delimiter: a delimiter split over chunks answers once, merged frames answer once each', async () => {
    const { port, event } = await tcpChannel(['1', '2', '3'], { mode: 'delimiter', delimiter_base64: b64('\r\n') });
    const c = await client(port);
    c.socket.setNoDelay(true);
    c.socket.write('A\r'); await sleep(60);
    expect(c.text()).toBe('');
    c.socket.write('\nB\r\nC'); await c.seen('12');
    c.socket.write('tail\r\n'); await c.seen('123');
    c.socket.end('more\r\nmore\r\n');
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: 3, bodyTruncated: false });
    expect(got.body.toString()).toBe('A\r\nB\r\nCtail\r\nmore\r\nmore\r\n');
  });

  it('delimiter: consumed bytes are never matched again, and one chunk cannot write past the reply table', async () => {
    const overlap = await tcpChannel(['1', '2', '3'], { mode: 'delimiter', delimiter_base64: b64('aa') });
    const c = await client(overlap.port);
    c.socket.setNoDelay(true);
    c.socket.write('aaa'); await c.seen('1');
    c.socket.write('a'); await c.seen('12');
    c.socket.write('a'); await sleep(40);
    c.socket.end();
    expect(await overlap.event()).toMatchObject({ responsesQueued: 2 });

    const merged = await tcpChannel(['1', '2'], { mode: 'delimiter', delimiter_base64: b64('\n') });
    const d = await client(merged.port);
    d.socket.end('\n'.repeat(5000));
    expect(await merged.event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2 });
  });

  it('delimiter never seen: settles at 64 KiB with size_limit, keeps the first 64 KiB and answers nothing', async () => {
    const { port, event } = await tcpChannel(['1'], { mode: 'delimiter', delimiter_base64: b64('\0') });
    const c = await client(port);
    c.socket.write(Buffer.alloc(MAX_EVENT_BYTES + 4096, 0x41));
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'size_limit', responsesQueued: 0, bodyTruncated: true });
    expect(got.body.length).toBe(MAX_EVENT_BYTES);
    expect(c.text()).toBe('');
  });

  it('byte_count: answers per consumed frame_bytes across split and merged chunks', async () => {
    const { port, event } = await tcpChannel(['1', '2', '3'], { mode: 'byte_count', frame_bytes: 4 });
    const c = await client(port);
    c.socket.setNoDelay(true);
    c.socket.write('abc'); await sleep(40);
    expect(c.text()).toBe('');
    c.socket.write('def'); await c.seen('1');
    c.socket.write('ghij'); await c.seen('12');
    c.socket.end('kl' + 'x'.repeat(100));
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 3 });
  });

  it('send_first_on_connect writes responses[0] before any data; later frames take the rest', async () => {
    const { port, event } = await tcpChannel(['HELLO', 'NEXT'], { mode: 'delimiter', delimiter_base64: b64('\n'), send_first_on_connect: true });
    const c = await client(port);
    await c.seen('HELLO');
    c.socket.write('x\n'); await c.seen('HELLONEXT');
    c.socket.end();
    expect(await event()).toMatchObject({ closeReason: 'peer_end', responsesQueued: 2 });

    const silent = await tcpChannel(['HELLO', 'NEXT'], { send_first_on_connect: true });
    const d = await client(silent.port);
    await d.seen('HELLO');
    d.socket.end();
    const got = await silent.event();
    expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: 1 });
    expect(got.body.length).toBe(0);
  });

  it('close_after_last half-closes only after the last reply and still captures what the peer sends', async () => {
    for (const [responses, framing, greeting] of [
      [['1', '2'], { close_after_last: true }, ''],
      [['1'], { send_first_on_connect: true, close_after_last: true }, '1']
    ] as const) {
      const { port, event } = await tcpChannel([...responses], framing);
      const c = await client(port, true);
      await c.seen(greeting);
      let sent = '';
      if (!greeting) {
        c.socket.write('a'); await c.seen('1');
        await sleep(40);
        expect(c.ended()).toBe(false);
        c.socket.write('b'); await c.seen('12');
        sent = 'ab';
      }
      await vi.waitFor(() => expect(c.ended()).toBe(true), { timeout: 3000 });
      c.socket.write('late'); await sleep(40);
      c.socket.end('-tail');
      const got = await event();
      expect(got).toMatchObject({ closeReason: 'peer_end', responsesQueued: responses.length, bodyTruncated: false });
      expect(got.body.toString()).toBe(`${sent}late-tail`);
    }
    // Without the flag the write side stays open after the last reply.
    const open = await tcpChannel(['1'], {});
    const d = await client(open.port, true);
    d.socket.write('a'); await d.seen('1');
    await sleep(60);
    expect(d.ended()).toBe(false);
    d.socket.end();
    await open.event();
  });

  it('a half-closed but silent connection still settles by the idle timeout', async () => {
    const { port, event } = await tcpChannel(['1'], { close_after_last: true });
    const c = await client(port, true);
    c.socket.write('a'); await c.seen('1');
    const got = await event();
    expect(got).toMatchObject({ closeReason: 'timeout', responsesQueued: 1 });
    expect(got.body.toString()).toBe('a');
  }, 12_000);
});

describe('V8-1A tcp_framing and http_routes: refusals before any reservation', () => {
  const tcp = (tcp_framing: unknown, extra: Record<string, unknown> = {}) => ({ protocol: 'tcp', responses: [b64('R')], tcp_framing, ...extra });
  const routes = (http_routes: unknown, extra: Record<string, unknown> = {}) => ({ protocol: 'http', http_routes, ...extra });
  const route = (path: unknown, extra: Record<string, unknown> = {}) => ({ path, body_base64: b64('A'), ...extra });
  class Exotic { mode = 'chunk'; }
  class ExoticRoute { path = '/a'; body_base64 = b64('A'); }
  const malformed: Array<[string, Record<string, unknown>]> = [
    ['tcp_framing on http', { protocol: 'http', tcp_framing: {} }],
    ['tcp_framing with the default protocol', { tcp_framing: {} }],
    ['tcp_framing without responses', { protocol: 'tcp', tcp_framing: {} }],
    ['framing null', tcp(null)],
    ['framing array', tcp([])],
    ['framing string', tcp('chunk')],
    ['framing with a foreign prototype', tcp(new Exotic())],
    ['framing unknown key', tcp({ mode: 'chunk', script: 'x' })],
    ['framing unknown mode', tcp({ mode: 'regex' })],
    ['framing null mode', tcp({ mode: null })],
    ['delimiter missing', tcp({ mode: 'delimiter' })],
    ['delimiter empty', tcp({ mode: 'delimiter', delimiter_base64: '' })],
    ['delimiter 17 bytes', tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(17)) })],
    ['delimiter over 24 characters', tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(30)) })],
    ['delimiter unpadded', tcp({ mode: 'delimiter', delimiter_base64: 'Cg' })],
    ['delimiter non-zero fill bits', tcp({ mode: 'delimiter', delimiter_base64: 'Ch==' })],
    ['delimiter url alphabet', tcp({ mode: 'delimiter', delimiter_base64: '-_-_' })],
    ['delimiter not a string', tcp({ mode: 'delimiter', delimiter_base64: 10 })],
    ['delimiter in default mode', tcp({ delimiter_base64: 'Cg==' })],
    ['delimiter in byte_count', tcp({ mode: 'byte_count', frame_bytes: 4, delimiter_base64: 'Cg==' })],
    ['frame_bytes missing', tcp({ mode: 'byte_count' })],
    ...[0, -1, 1.5, 8193, Number.NaN, '4'].map((n): [string, Record<string, unknown>] => [`frame_bytes ${String(n)}`, tcp({ mode: 'byte_count', frame_bytes: n })]),
    ['frame_bytes in chunk', tcp({ mode: 'chunk', frame_bytes: 4 })],
    ['frame_bytes in delimiter', tcp({ mode: 'delimiter', delimiter_base64: 'Cg==', frame_bytes: 4 })],
    ['send_first_on_connect not boolean', tcp({ send_first_on_connect: 1 })],
    ['close_after_last not boolean', tcp({ close_after_last: 'true' })],
    ['routes and http_response', routes([route('/a')], { http_response: { body_base64: b64('A') } })],
    ['routes on tcp', routes([route('/a')], { protocol: 'tcp' })],
    ['routes null', routes(null)],
    ['routes object', routes({ '/a': b64('A') })],
    ['routes empty', routes([])],
    ['nine routes', routes(Array.from({ length: MAX_STATIC_HTTP_ROUTES + 1 }, (_, i) => route(`/${i}`)))],
    ['route null', routes([null])],
    ['route array', routes([[]])],
    ['route with a foreign prototype', routes([new ExoticRoute()])],
    ['route unknown key headers', routes([route('/a', { headers: { location: '/' } })])],
    ['route unknown key body_path', routes([route('/a', { body_path: 'work/x' })])],
    ['route missing path', routes([{ body_base64: b64('A') }])],
    ['route missing body', routes([{ path: '/a' }])],
    ...['', 'a', 5, '//', '/a//b', '/.', '/..', '/a/../b', '/a/./b', '/a/..', '/a?b', '/a#b', '/a b', '/%61', '/a\\b', '/a\n', '/é', `/${'a'.repeat(128)}`]
      .map((p): [string, Record<string, unknown>] => [`route path ${JSON.stringify(p).slice(0, 24)}`, routes([route(p)])]),
    ['duplicate path', routes([route('/a'), route('/b'), route('/a')])],
    ['redirect status', routes([route('/a', { status: 302 })])],
    ['status string', routes([route('/a', { status: '200' })])],
    ['content type CRLF', routes([route('/a', { content_type: 'text/html\r\nx: y' })])],
    ['body not canonical', routes([{ path: '/a', body_base64: 'QR==' }])],
    ['single body over 64 KiB', routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES + 1)) }])],
    ['bodies over 64 KiB in total', routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/b', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2 + 1)) }])],
    ['unknown top-level key', { protocol: 'http', routes: [] }]
  ];

  it('CallbackManager refuses every malformed shape with `argument`, at zero quota cost', async () => {
    const { manager, backend, create } = await managerFixture({ maxActivePerSession: 1 });
    for (const [name, args] of malformed) {
      const error = await refusalOf(create(args));
      expect(error, name).toBeInstanceOf(CallbackRefused);
      expect(error.code, name).toBe('argument');
    }
    expect(backend.creates).toBe(0);
    expect(manager.snapshot().channels).toEqual([]);
    // The only session slot is still free; the accepted boundary values take it and free it again.
    for (const [session, args] of Object.entries({
      a: tcp({ mode: 'delimiter', delimiter_base64: b64('x'.repeat(16)) }), b: tcp({ mode: 'byte_count', frame_bytes: 8192 }), c: tcp({ mode: 'byte_count', frame_bytes: 1 }),
      d: routes([route(`/${'a'.repeat(127)}`)]), e: routes([route('/...'), route('/.a'), route('/a/'), route('/~_-')]),
      f: routes([{ path: '/a', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/b', body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES / 2)) }, { path: '/empty', body_base64: '' }])
    })) await expect(create(args, session), session).resolves.toHaveProperty('channel');
  });

  it('keeps the refusal order: service state, keys and protocol, static HTTP switch, arguments, label, then quota', async () => {
    const code = async (options: ConstructorParameters<typeof CallbackManager>[0], args: Record<string, unknown>) => (await refusalOf((await managerFixture(options)).create(args))).code;
    expect(await code({ config: { policy: 'disabled' } }, tcp(null))).toBe('callback unconfigured');
    expect(await code({ config: { policy: 'prohibited' } }, routes(null))).toBe('callback prohibited');
    expect(await code({ allowHttpStatic: false }, { ...routes([]), extra: 1 })).toBe('argument');
    expect(await code({ allowHttpStatic: false }, routes([], { protocol: 'udp' }))).toBe('argument');
    for (const options of [{ allowHttpStatic: false }, { deploymentMode: undefined }, { deploymentMode: 'remote-competition' as const },
      { config: { policy: 'allowed' as const, backend: 'remote-http-oast' as const, endpointUrl: 'http://127.0.0.1:9' } }]) {
      expect(await code(options, routes([route('/a')], { http_response: {}, protocol: 'tcp' }))).toBe('callback http static disabled');
    }
    const full = await managerFixture({ maxActivePerSession: 1 });
    await full.create({ protocol: 'http' });
    expect((await refusalOf(full.create(tcp({ mode: 'x' })))).code).toBe('argument');
    expect((await refusalOf(full.create(tcp({}, { label: 'x'.repeat(121) })))).code).toBe('argument');
    expect((await refusalOf(full.create(tcp({})))).code).toBe('callback session active limit');
    expect(full.backend.creates).toBe(1);
  });

  it('backends refuse framing or routes they cannot host; the remote endpoint is never contacted', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const remote = new RemoteHttpOastBackend({ endpointUrl: 'http://127.0.0.1:9' });
    const base = { run: 'r', challengeId: 'c', sessionID: 's' };
    const framing: TcpFraming = { mode: 'chunk', sendFirstOnConnect: false, closeAfterLast: false };
    const httpRoutes = [{ path: '/a', status: 200 as const, contentType: 'text/plain', body: Buffer.from('x') }];
    await expect(remote.createChannel({ ...base, protocol: 'tcp', responses: [Buffer.from('x')], tcpFraming: framing })).rejects.toMatchObject({ code: 'argument' });
    await expect(remote.createChannel({ ...base, protocol: 'http', httpRoutes })).rejects.toMatchObject({ code: 'callback backend' });
    expect(fetchSpy).not.toHaveBeenCalled();
    const local = localBackend();
    await expect(local.createChannel({ protocol: 'tcp', httpRoutes })).rejects.toMatchObject({ code: 'callback backend' });
    await expect(local.createChannel({ protocol: 'tcp', tcpFraming: framing })).rejects.toMatchObject({ code: 'callback backend' });
  });
});

describe('V8-1A http_routes: matching and serving', () => {
  const get = async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { redirect: 'manual', ...init });
    return { status: res.status, headers: res.headers, body: await res.text() };
  };

  it('serves exact sub-paths with the default content type, nosniff and no redirect; a miss is an uncounted empty 404 that is still captured', async () => {
    const { create, poll, manager } = await managerFixture();
    const ch = await create({ protocol: 'http', http_routes: [
      { path: '/', body_base64: b64('root') },
      { path: '/a', body_base64: b64('A') },
      { path: '/a/b.js', content_type: 'text/javascript; charset=utf-8', body_base64: b64('B') },
      { path: '/gone', status: 404, content_type: 'text/plain', body_base64: b64('gone') }
    ] });
    for (const [path, status, type, body] of [
      ['', 200, 'application/octet-stream', 'root'], ['/', 200, 'application/octet-stream', 'root'], ['/?q=/a', 200, 'application/octet-stream', 'root'],
      ['/a', 200, 'application/octet-stream', 'A'], ['/a?x=1', 200, 'application/octet-stream', 'A'],
      ['/a/b.js', 200, 'text/javascript; charset=utf-8', 'B'], ['/gone', 404, 'text/plain', 'gone']
    ] as const) {
      const got = await get(`${ch.url}${path}`);
      expect({ status: got.status, type: got.headers.get('content-type'), body: got.body }, path).toEqual({ status, type, body });
      expect(got.headers.get('x-content-type-options')).toBe('nosniff');
      expect(got.headers.get('connection')).toBe('close');
      expect(got.headers.get('content-length')).toBe(String(body.length));
      expect(got.headers.get('location')).toBeNull();
    }
    expect(manager.snapshot().channels[0]!.staticServes).toBe(0); // merged on poll/close only
    expect(await poll(ch.channel)).toMatchObject({ totalEvents: 7 });
    expect(manager.snapshot().channels[0]!.staticServes).toBe(7);
    for (const miss of ['/b', '/A', '/a/', '/%61', '/a/b.js/c']) {
      const got = await get(`${ch.url}${miss}`, { method: 'POST', body: 'posted' });
      expect({ status: got.status, body: got.body, type: got.headers.get('content-type') }, miss).toEqual({ status: 404, body: '', type: null });
    }
    const polled = await poll(ch.channel);
    expect(polled.totalEvents).toBe(12);
    expect(polled.events.at(-1)).toMatchObject({ method: 'POST', bodyBytes: 6 });
    expect(polled.events.at(-1).path.endsWith('/a/b.js/c')).toBe(true);
    expect(manager.snapshot().channels[0]!.staticServes).toBe(7);
  });

  it('shares one allowance of 50 serves over all routes; misses never spend it', async () => {
    const { create, manager } = await managerFixture();
    const ch = await create({ protocol: 'http', http_routes: [{ path: '/a', body_base64: b64('A') }, { path: '/b', body_base64: b64('B') }] });
    for (let i = 0; i < 3; i++) expect((await get(`${ch.url}/miss`)).status).toBe(404);
    for (let i = 0; i < MAX_STATIC_HTTP_SERVES_PER_CHANNEL; i++) expect(await get(`${ch.url}/${i % 2 ? 'a' : 'b'}`)).toMatchObject({ status: 200, body: i % 2 ? 'A' : 'B' });
    for (const path of ['/a', '/b']) expect(await get(`${ch.url}${path}`)).toMatchObject({ status: 404, body: '' });
    await manager.closeSession('s');
    expect(manager.snapshot().channels[0]).toMatchObject({ open: false, staticServes: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, totalEvents: 55 });
  });

  it('releases route bodies on close and answers 404 afterwards', async () => {
    const backend = localBackend();
    const ch = await backend.createChannel({ protocol: 'http', httpRoutes: [{ path: '/a', status: 200, contentType: 'text/plain', body: Buffer.from(MARKER) }] });
    const state = (backend as unknown as { allChannels: Map<string, { httpRoutes?: unknown }> }).allChannels.get(ch.token)!;
    expect(state.httpRoutes).toBeDefined();
    expect((await get(`${ch.url}/a`)).body).toBe(MARKER);
    await backend.closeChannel(ch.token);
    expect(state.httpRoutes).toBeUndefined();
    expect(await get(`${ch.url}/a`)).toMatchObject({ status: 404, body: '' });
  });
});

// ---- ControlService fixture (real tool path) ----
async function controlFixture(options: { budget?: Record<string, unknown>; deployment?: unknown; target?: string } = {}) {
  const dir = await tempDir();
  const materialsDir = join(dir, 'workspace', 'web', 'materials');
  await mkdir(materialsDir, { recursive: true });
  const url = options.target;
  const backend = new CountingBackend(localBackend());
  const service = new ControlService({
    runId: 'run-v8', workdir: join(dir, 'opencode'), skillRoot: dir, expiresAt: Date.now() + 600_000,
    client: { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: sessionID === 'root' ? undefined : 'root', agent: 'domain-solver' } }),
      children: async () => ({ data: [] }), messages: async () => ({ data: [] }), abort: async () => ({ data: true })
    } } as never,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, allowHttpBatch: true, ...options.budget } as never,
    challenges: [{ id: 'web', title: 'web', reachability: null, materials: [], materialsDir,
      target: url ? { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) } : null }] as never,
    deployment: (options.deployment ?? { mode: 'local-docker', callback: localAllowed }) as never,
    callbackBackend: backend, maxConcurrentSolversPerChallenge: 0
  });
  cleanups.push(() => service.stopAll('test end'));
  service.bindRoot('root');
  await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'web' } });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'disp', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('root', 'tool.after', { tool: 'task', callID: 'disp', metadata: { sessionId: 'ds' }, output: 'running' });
  await service.handle('ds', 'chat.message', { agent: 'domain-solver' });
  let seq = 0;
  const exec = async (tool: string, args: Record<string, unknown>) => {
    const callID = `call-${++seq}`;
    await service.handle('ds', 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID, args });
    return service.handle('ds', 'tool.execute', { tool, callID, args }) as Promise<any>;
  };
  return { service, backend, exec };
}

describe('V8-1A host switches and the plugin entry', () => {
  const framed = { protocol: 'tcp', responses: [b64(MARKER)], tcp_framing: { mode: 'delimiter', delimiter_base64: 'Cg==' } };
  const routed = { protocol: 'http', http_routes: [{ path: '/a', body_base64: b64(MARKER) }] };

  it('ControlService refuses framing without allowCallbackRespond and routes without every static HTTP condition, before the manager', async () => {
    const http = { allowCallbackHttpStatic: true }, remoteMode = { mode: 'remote-competition', route: 'vpn', callback: { ...localAllowed, advertiseHost: '192.0.2.10' } };
    const cases: Array<[string, Parameters<typeof controlFixture>[0], Record<string, unknown>[], string]> = [
      ['respond off', { budget: http }, [framed, { protocol: 'tcp', tcp_framing: {} }, { protocol: 'http', tcp_framing: null }, { protocol: 'tcp', responses: [b64('R')] }], 'callback respond disabled'],
      ['static off', { budget: { allowCallbackRespond: true } }, [routed, { ...routed, http_response: { body_base64: '' } }, { protocol: 'tcp', http_routes: null }], 'callback http static disabled'],
      ['mode omitted', { budget: http, deployment: { callback: localAllowed } }, [routed], 'callback http static disabled'],
      ['remote-competition', { budget: http, deployment: remoteMode }, [routed], 'callback http static disabled'],
      ['callback prohibited', { budget: http, deployment: { mode: 'local-docker', callback: { policy: 'prohibited' } } }, [routed], 'callback http static disabled'],
      ['remote endpoint', { budget: http, deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' } } }, [routed], 'callback http static disabled']
    ];
    for (const [name, options, calls, code] of cases) {
      const { service, backend, exec } = await controlFixture({ ...options, budget: { ...options!.budget, callbackMaxActivePerSession: 1 } });
      for (const args of calls) {
        const error = await exec('callback.create', args).then(() => undefined, e => e as Error);
        expect(error?.message, name).toBe(`denied: ${code}`);
      }
      expect(backend.creates, name).toBe(0);
      expect(service.callbackSnapshot().channels, name).toEqual([]);
      expect(JSON.stringify(service.audit), name).not.toContain(b64(MARKER));
      // Nothing reserved the only slot.
      if (name === 'respond off' || name === 'static off') await expect(exec('callback.create', { protocol: 'http' }), name).resolves.toMatchObject({ protocol: 'http' });
    }
  });

  it('the plugin passes both new arguments to the host and refuses unknown nested keys and out-of-range values without contacting it', async () => {
    const { service, backend } = await controlFixture({ budget: { allowCallbackRespond: true, allowCallbackHttpStatic: true } });
    const seen: string[] = [];
    const rpc = await startControlRpc(async (sessionID, operation, input, signal) => { seen.push(operation); return service.handle(sessionID, operation, input, signal); });
    cleanups.push(() => rpc.close());
    const hooks = createCtfAgentHooks({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['callback.create'] });
    expect(Object.keys(hooks.tool!.ctf_callback_create!.args).sort()).toEqual(['http_response', 'http_routes', 'label', 'protocol', 'responses', 'tcp_framing']);
    const context = { sessionID: 'ds', messageID: 'm', agent: 'domain-solver', directory: '/', worktree: '/', abort: new AbortController().signal, metadata() {}, ask: async () => {} };
    let seq = 0;
    const call = async (args: Record<string, unknown>) => {
      const output = { args: structuredClone(args) };
      await hooks['tool.execute.before']!({ sessionID: 'ds', tool: 'ctf_callback_create', callID: `p-${++seq}` } as never, output as never);
      return JSON.parse((await hooks.tool!.ctf_callback_create!.execute(output.args as never, context as never) as { output: string }).output) as { url: string; port: number };
    };
    const tcp = await call(framed);
    const c = await client(tcp.port);
    c.socket.write('x\n'); await c.seen(MARKER);
    expect(await (await fetch(`${(await call(routed)).url}/a`)).text()).toBe(MARKER);
    const before = seen.length;
    for (const args of [
      { ...framed, tcp_framing: { mode: 'chunk', script: 'x' } }, { ...framed, tcp_framing: null }, { ...framed, tcp_framing: { mode: 'regex' } },
      { ...framed, tcp_framing: { mode: 'byte_count', frame_bytes: 8193 } }, { ...framed, tcp_framing: { mode: 'delimiter', delimiter_base64: 'A'.repeat(28) } },
      { protocol: 'http', http_routes: [] }, { protocol: 'http', http_routes: Array(9).fill(routed.http_routes[0]) },
      { protocol: 'http', http_routes: [{ path: '/a', body_base64: '', headers: {} }] }, { protocol: 'http', http_routes: [{ path: '/a', status: 302, body_base64: '' }] }
    ]) await expect(call(args), JSON.stringify(args).slice(0, 80)).rejects.toThrow('denied: argument');
    expect(seen).toHaveLength(before);
    // Mode-specific and path rules stay with the host.
    await expect(call({ ...framed, tcp_framing: { mode: 'delimiter' } })).rejects.toThrow('denied: argument');
    await expect(call({ protocol: 'http', http_routes: [{ path: '/../a', body_base64: '' }] })).rejects.toThrow('denied: argument');
    expect(seen.length).toBeGreaterThan(before);
    expect(backend.creates).toBe(2);
  });
});

// ---- V8-1B transport diagnostics ----
const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
let tlsMaterial: { key: string; cert: string } | undefined;
let tlsDir: string | undefined;
beforeAll(async () => {
  if (!hasOpenssl) return;
  tlsDir = await mkdtemp(join(tmpdir(), 'v8-p1-tls-'));
  const key = join(tlsDir, 'key.pem'), cert = join(tlsDir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  tlsMaterial = { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
});
afterAll(async () => { if (tlsDir) await rm(tlsDir, { recursive: true, force: true }); });

async function listen(server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on('connection', (s: Socket) => { sockets.add(s); s.on('error', () => {}); });
  server.on('tlsClientError', () => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
/** Raw server: `onRequest` runs once per connection when the first request bytes arrive. */
const rawServer = async (onRequest: (socket: Socket, head: string) => void) =>
  `http://127.0.0.1:${await listen(createTcpServer(s => { s.on('error', () => {}); s.once('data', d => onRequest(s, d.toString('latin1'))); }))}`;
const PARTIAL = 'HTTP/1.1 206 Partial Content\r\ncontent-length: 100\r\n\r\nabcde';
/** Answers the head and 5 of 100 body bytes, then breaks the connection. */
const partialThenBreak = (s: Socket) => { s.write(PARTIAL); setTimeout(() => s.destroy(), 40); };

async function httpTools(target: string) {
  const adapter = createHttpTools({ target, jar: new CookieJar(), workDir: await tempDir() });
  return (args: Record<string, unknown> = {}, signal = new AbortController().signal) =>
    adapter.request({ url: `${target}/`, ...args }, { run: 'r', sessionID: 's', callID: '1', signal, deadline: Date.now() + 60_000 });
}
const httpRefusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as HttpRefused);
const resetError = (code = 'ECONNRESET') => Object.assign(new Error('synthetic'), { code });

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
    const port = await listen(createTlsServer(tlsMaterial!, s => {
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
    const { service, exec } = await controlFixture({ target });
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
    expect((service as any).webHttpSignals.get('web')).toMatchObject({ connectionResets: 2 });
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
    const { exec } = await controlFixture({ target });
    const { results } = await exec('http.batch', { requests: [secretArgs(target, '/body'), { url: `${target}/ok` }, { url: 'http://127.0.0.1:1/' }] });
    expect(results[0]).toEqual({ ok: false, error: 'connection reset', transport: { phase: 'response_body', durationMs: expect.any(Number), bytesReceived: 5, statusCode: 206 } });
    expect(results[1]).toMatchObject({ ok: true, status: 200 });
    expect(results[1]).not.toHaveProperty('transport');
    expect(results[2]).toEqual({ ok: false, error: 'scope' });
    expect(JSON.stringify(results[0])).not.toContain(SECRET);
  });

  it('a connection reset without diagnostics keeps the former shapes', async () => {
    const target = 'http://127.0.0.1:9';
    const { service, exec } = await controlFixture({ target });
    const real = (service as any).httpAdapter.bind(service);
    (service as any).httpAdapter = (...args: unknown[]) => ({ ...real(...args), adapter: { request: async () => { throw new HttpRefused('connection reset'); } } });
    const { results } = await exec('http.batch', { requests: [{ url: `${target}/a` }, { url: `${target}/b` }] });
    expect(results).toEqual([{ ok: false, error: 'connection reset' }, { ok: false, error: 'connection reset' }]);
    const error = await exec('http.request', { url: `${target}/a` }).then(() => undefined, e => e as ControlDenied);
    expect(error).toMatchObject({ message: 'denied: connection reset', auditMessage: 'denied: connection reset', detail: undefined });
  });

  it('a reset raised after the operation was stopped gets neither hint nor audit diagnostics', async () => {
    const target = 'http://127.0.0.1:9';
    const { service, exec } = await controlFixture({ target });
    const real = (service as any).httpAdapter.bind(service);
    (service as any).httpAdapter = (...args: unknown[]) => ({ ...real(...args), adapter: { request: async (_a: unknown, op: { controller: AbortController }) => {
      op.controller.abort('cancelled');
      throw new HttpRefused('connection reset', { phase: 'write', durationMs: 1, bytesReceived: 0 });
    } } });
    const error = await exec('http.request', { url: `${target}/a` }).then(() => undefined, e => e as ControlDenied);
    expect(error?.message).not.toContain('phase=');
    expect(error?.detail).toBeUndefined();
  });

  it('the plugin relays a host refusal of up to 400 characters whole, and replaces a longer or non-string one whole', async () => {
    let reply: unknown;
    const server = createHttpServer((req, res) => { req.resume(); res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: reply })); });
    const controlUrl = `http://127.0.0.1:${await listen(server)}/control`;
    const hooks = createCtfAgentHooks({ controlUrl, controlToken: 'x'.repeat(40), tools: ['http.request'] });
    const relayed = async (error: unknown) => {
      reply = error;
      return hooks['tool.execute.before']!({ sessionID: 'ds', tool: 'ctf_http_request', callID: 'c' } as never, { args: { url: 'http://127.0.0.1:9/' } } as never).then(() => 'allowed', e => (e as Error).message);
    };
    const text = (length: number) => `denied: ${'y'.repeat(length - 8)}`;
    for (const length of [200, 201, 400]) expect(await relayed(text(length)), String(length)).toBe(text(length));
    for (const bad of [text(401), 42, null, { message: 'x' }, ['x'], undefined]) expect(await relayed(bad)).toBe('denied: control reply');
    const reset = 'denied: connection reset. phase=response_body durationMs=40 bytesReceived=5 status=206';
    expect(await relayed(reset)).toBe(reset);
  });
});
