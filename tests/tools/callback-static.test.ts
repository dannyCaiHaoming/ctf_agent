import { describe, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { connect, createServer, Server, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import { LocalPassiveCallbackBackend, type CallbackListenGate } from '../../apps/launcher/src/callback/local-backend.js';
import { CallbackRefused, MAX_STATIC_HTTP_BODY_BYTES, MAX_STATIC_HTTP_ROUTES, MAX_STATIC_HTTP_SERVES_PER_CHANNEL, type CallbackBackend, type HttpStaticResponse, type RawCallbackEvent } from '../../apps/launcher/src/callback/types.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';
import { CountingCallbackBackend, RecordingCallbackBackend, b64, callbackBinder, channelToken, fetchBytes, localCallbackBackend, portRefused, realTempDir, trackedCallbackManager } from '../helpers/net.js';
import { sleep } from '../helpers/async-utils.js';


const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({
  ...await importOriginal<object>(),
  startManagedPi: fakeBridge.start
}));

// Static callback replies and TCP framing (V17-P3): r31 (G §5.5, 2026-12-07 opt-ins) P1 `budget.allowCallbackHttpStatic` and
// P3 `budget.callbackMaxActivePerSession`, and V8 dispatch 1 (§2.1) `tcp_framing` / `http_routes`. Synthetic data and loopback
// listeners only; no model, no container, no external network.

const temp = useTempCleanup({ before: () => { vi.useRealTimers(); fakeBridge.start.mockReset(); }, after: () => { vi.restoreAllMocks(); } });

const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
const localBackend = (listenGate?: CallbackListenGate) => localCallbackBackend(temp, listenGate);

// ---------------------------------------------------------------- r31 static HTTP replies and the session active cap

const STATIC_MARKER = 'SYNTHETIC-STATIC-BODY-MARKER-31';
/** Records every backend call; `hold` keeps createChannel pending until released. */
const FakeBackend = RecordingCallbackBackend;
/** Counts createChannel calls of a real backend. */
const Counting = CountingCallbackBackend;

type LocalInternals = { allChannels: Map<string, { httpResponse?: unknown; responses?: unknown; closed: boolean }>; httpChannels: Map<string, unknown> };
const internals = (backend: LocalPassiveCallbackBackend) => backend as unknown as LocalInternals;

function staticManager(options: { backend?: CallbackBackend; maxActivePerSession?: number; allowRespond?: boolean } = {}) {
  return trackedCallbackManager(temp, { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, ...options });
}
const binder = (prefix = 'r31-cb-') => callbackBinder(temp, prefix);
const staticArgs = { protocol: 'http', http_response: { status: 200, content_type: 'text/plain; charset=utf-8', body_base64: b64(STATIC_MARKER) } };

describe('1. default refusal and explicit deployment isolation', () => {
  it('CallbackManager refuses http_response before any reservation or backend call unless opt-in, explicit local-docker and local-listener all hold', async () => {
    const bind = binder();
    const cases: Array<[string, ConstructorParameters<typeof CallbackManager>[0], string]> = [
      ['opt-in omitted', { config: localAllowed, deploymentMode: 'local-docker' }, 'callback http static disabled'],
      ['opt-in false', { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: false }, 'callback http static disabled'],
      ['mode omitted', { config: localAllowed, allowHttpStatic: true }, 'callback http static disabled'],
      ['remote-competition', { config: localAllowed, deploymentMode: 'remote-competition', allowHttpStatic: true }, 'callback http static disabled'],
      ['remote-http-oast', { config: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback http static disabled'],
      ['disabled', { config: { policy: 'disabled' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback unconfigured'],
      ['prohibited', { config: { policy: 'prohibited' }, deploymentMode: 'local-docker', allowHttpStatic: true }, 'callback prohibited']
    ];
    for (const [name, options, code] of cases) {
      const backend = new FakeBackend();
      const manager = new CallbackManager({ ...options, backend, maxActivePerSession: 1 });
      for (let i = 0; i < 3; i++) {
        const error = await manager.create(bind('s'), staticArgs).then(() => undefined, e => e as CallbackRefused);
        expect(error, name).toBeInstanceOf(CallbackRefused);
        expect(error!.code, name).toBe(code);
        expect(error!.message).not.toContain(STATIC_MARKER);
      }
      expect(backend.creates, name).toEqual([]);
      expect(manager.snapshot().channels, name).toEqual([]);
      expect(manager.snapshot().httpStatic, name).toBe(false);
      // No reservation leaked: with a session cap of 1, a plain channel still fits where the policy allows one.
      if (options!.config!.policy === 'allowed') await expect(manager.create(bind('s'), { protocol: 'http' }), name).resolves.toMatchObject({ protocol: 'http' });
    }

    const enabled = new FakeBackend();
    const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, backend: enabled });
    expect(manager.snapshot().httpStatic).toBe(true);
    await manager.create(bind('s'), staticArgs);
    expect(enabled.creates[0]!.httpResponse).toEqual({ status: 200, contentType: 'text/plain; charset=utf-8', body: Buffer.from(STATIC_MARKER) });
  });
});

describe('2. closed http_response parameters (plugin entry and host entry)', () => {
  it('serves a 65536-byte body byte-exactly and refuses every malformed shape before reserving', async () => {
    const bind = binder();
    const counting = new Counting(localBackend());
    const manager = staticManager({ backend: counting, maxActivePerSession: 1 });
    const max = Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES);
    for (let i = 0; i < max.length; i++) max[i] = (i * 31 + 7) & 0xff;
    const http = (http_response: unknown) => ({ protocol: 'http', http_response });
    const rejected: Array<[string, Record<string, unknown>]> = [
      ['unknown top-level key', { ...staticArgs, headers: { a: 'b' } }],
      ['unknown top-level body_path', { ...staticArgs, body_path: 'work/x' }],
      ['nested body_path', http({ body_base64: b64('A'), body_path: 'work/x' })],
      ['nested headers', http({ body_base64: b64('A'), headers: { location: '/' } })],
      ['null', http(null)],
      ['array', http([b64('A')])],
      ['string', http(b64('A'))],
      ['tcp with http_response', { protocol: 'tcp', http_response: { body_base64: b64('A') } }],
      ['status 204', http({ status: 204, body_base64: '' })],
      ['status 302', http({ status: 302, body_base64: b64('A') })],
      ['status string', http({ status: '200', body_base64: b64('A') })],
      ['mime trailing CR', http({ content_type: 'text/html\r', body_base64: b64('A') })],
      ['mime trailing LF', http({ content_type: 'text/html\n', body_base64: b64('A') })],
      ['mime trailing TAB', http({ content_type: 'text/html\t', body_base64: b64('A') })],
      ['mime inner space', http({ content_type: 'text/ html', body_base64: b64('A') })],
      ['mime extra parameter', http({ content_type: 'text/html; boundary=x', body_base64: b64('A') })],
      ['mime non-ASCII', http({ content_type: 'text/htmlé', body_base64: b64('A') })],
      ['missing body', http({ status: 200 })],
      ['base64 with whitespace', http({ body_base64: 'QU JD' })],
      ['base64 with newline', http({ body_base64: 'QUJD\n' })],
      ['base64 missing padding', http({ body_base64: 'QQ' })],
      ['base64 wrong padding', http({ body_base64: 'QQ=' })],
      ['base64 url alphabet', http({ body_base64: '-_-_' })],
      ['base64 non-zero fill bits', http({ body_base64: 'QR==' })],
      ['decoded 65537 bytes', http({ body_base64: b64(Buffer.alloc(MAX_STATIC_HTTP_BODY_BYTES + 1, 0x41)) })]
    ];
    for (const [name, args] of rejected) {
      const error = await manager.create(bind('s'), args).then(() => undefined, e => e as CallbackRefused);
      expect(error, name).toBeInstanceOf(CallbackRefused);
      expect(error!.code, name).toBe('argument');
    }
    expect(counting.creates).toBe(0);
    expect(manager.snapshot().channels).toEqual([]);

    // The session cap of 1 still has its slot: nothing above reserved one.
    const created = await manager.create(bind('s'), http({ content_type: 'application/octet-stream', body_base64: b64(max) })) as { url: string };
    const got = await fetchBytes(`${created.url}/any/sub/path?q=1`);
    expect(got.status).toBe(200);
    expect(got.type).toBe('application/octet-stream');
    expect(got.body.equals(max)).toBe(true);
    const notFound = await manager.create(bind('t'), http({ status: 404, body_base64: b64('gone') })) as { url: string };
    expect(await fetchBytes(notFound.url)).toMatchObject({ status: 404, type: 'application/octet-stream', body: Buffer.from('gone') });
    const empty = await manager.create(bind('u'), http({ body_base64: '' })) as { url: string };
    expect(await fetchBytes(empty.url)).toMatchObject({ status: 200, body: Buffer.alloc(0) });
  });
});

describe('3. revocation, start-up races and counters', () => {
  it('answers an empty 404 when the channel closes after the request was admitted, and tolerates a destroyed socket', async () => {
    const backend = localBackend();
    const response: HttpStaticResponse = { status: 200, contentType: 'text/plain', body: Buffer.from(STATIC_MARKER) };
    const ch = await backend.createChannel({ protocol: 'http', httpResponse: response });
    const url = new URL(ch.url!);
    const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'content-length': '10' } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.write('12345');
      setTimeout(() => { void backend.closeChannel(ch.token).then(() => req.end('67890')); }, 80);
    });
    expect(reply).toEqual({ status: 404, body: '' });
    expect((await backend.pollChannel({ token: ch.token, cursor: 0, limit: 50, waitMs: 0, signal: new AbortController().signal })).staticServes).toBe(0);

    // Socket destroyed mid-body, before and after a close: nothing throws and the listener keeps serving.
    for (const closeFirst of [false, true]) {
      const other = await backend.createChannel({ protocol: 'http', httpResponse: response });
      const u = new URL(other.url!);
      const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-length': '10' } });
      req.on('error', () => {});
      req.write('12345');
      await sleep(50);
      if (closeFirst) await backend.closeChannel(other.token);
      req.destroy();
      await sleep(50);
      if (!closeFirst) await expect(backend.closeChannel(other.token)).resolves.toMatchObject({ staticServes: 0 });
    }
    const fresh = await backend.createChannel({ protocol: 'http', httpResponse: response });
    expect((await fetchBytes(fresh.url!)).body.toString()).toBe(STATIC_MARKER);
  });

  function gated() {
    const gates: Array<{ kind: 'http' | 'tcp'; server: { address(): unknown; listening: boolean }; proceed: () => void }> = [];
    let notify: (() => void) | undefined;
    const reached = () => new Promise<void>(resolve => { if (gates.length) resolve(); else notify = resolve; });
    const backend = localBackend((info, proceed) => { gates.push({ ...info, proceed }); notify?.(); });
    return { backend, gates, reached };
  }

  for (const protocol of ['http', 'tcp'] as const) {
    for (const order of ['closeAll before the listen callback, which never runs', 'listen callback arrives after closeAll'] as const) {
      it(`${protocol} start-up race: ${order}`, async () => {
        const bind = binder();
        const { backend, gates, reached } = gated();
        const counting = new Counting(backend);
        const manager = staticManager({ backend: counting, allowRespond: true });
        const args = protocol === 'http' ? staticArgs : { protocol: 'tcp', responses: [b64('R')] };
        const outcome = manager.create(bind('s'), args).then(() => 'resolved' as const, e => e as CallbackRefused);
        await reached();
        const gate = gates[0]!;
        expect(gate.kind).toBe(protocol);
        const port = (gate.server.address() as AddressInfo).port;
        await manager.closeAll();
        if (order === 'listen callback arrives after closeAll') gate.proceed();
        const settled = await outcome;
        expect(settled).toBeInstanceOf(CallbackRefused);
        expect((settled as CallbackRefused).code).toBe('callback backend');
        await sleep(20);
        expect(gate.server.listening).toBe(false);
        expect(await portRefused(port)).toBe(true);
        expect(internals(backend).allChannels.size).toBe(0);
        expect(internals(backend).httpChannels.size).toBe(0);
        expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });
        // Stopped: refused before reserve(), the backend is never asked again.
        await expect(manager.create(bind('s'), { protocol: 'http' })).rejects.toMatchObject({ code: 'cancelled' });
        await expect(backend.createChannel({ protocol })).rejects.toMatchObject({ code: 'callback backend' });
        expect(counting.creates).toBe(1);
        expect(gates).toHaveLength(1);
      });
    }
  }

  it('closes a create that finishes after closeAll without registering it, and records cleanupUnknown when it outlasts the grace period', async () => {
    const bind = binder();
    // Settles within the grace period: closed, never registered, cleanup known.
    {
      let release!: () => void;
      const backend = new FakeBackend();
      backend.hold = new Promise<void>(r => { release = r; });
      const manager = staticManager({ backend });
      const pending = manager.create(bind('s'), staticArgs).then(() => 'resolved' as const, e => e as CallbackRefused);
      await sleep(0);
      const closing = manager.closeAll();
      release();
      await closing;
      expect((await pending as CallbackRefused).code).toBe('cancelled');
      expect(backend.closed).toEqual(['tok-1']);
      expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });
    }
    // Outlasts the grace period: cleanupUnknown stays true, the late close is not reported as done.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const backend = new FakeBackend();
    backend.hold = new Promise<void>(r => { release = r; });
    const manager = new CallbackManager({ config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, backend });
    const pending = manager.create(bind('s'), staticArgs).then(() => 'resolved' as const, e => e as CallbackRefused);
    await Promise.resolve();
    const closing = manager.closeAll();
    await vi.advanceTimersByTimeAsync(4001);
    await closing;
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: true });
    vi.useRealTimers();
    release();
    expect((await pending as CallbackRefused).code).toBe('cancelled');
    expect(backend.closed).toEqual(['tok-1']);
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: true });
  });

  it('serves at most one more static response when concurrent requests complete after 49, and dropped events never restore the allowance', async () => {
    const bind = binder();
    const manager = staticManager();
    const created = await manager.create(bind('s'), staticArgs) as { channel: string; url: string };
    for (let i = 0; i < MAX_STATIC_HTTP_SERVES_PER_CHANNEL - 1; i++) {
      const got = await fetchBytes(`${created.url}/${i}`);
      expect(got.status).toBe(200);
      expect(got.body.toString()).toBe(STATIC_MARKER);
    }
    const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => fetchBytes(`${created.url}/burst/${i}`, { method: 'POST', body: 'z' })));
    expect(burst.filter(r => r.status === 200 && r.body.toString() === STATIC_MARKER)).toHaveLength(1);
    expect(burst.filter(r => r.status === 404 && r.body.length === 0)).toHaveLength(5);
    // 55 requests against a 50-event channel: 5 dropped, the static allowance stays spent.
    expect(await fetchBytes(`${created.url}/after`)).toMatchObject({ status: 404, body: Buffer.alloc(0) });
    const polled = await manager.poll(bind('s'), { channel: created.channel, limit: 50 }, new AbortController().signal);
    expect(polled).toMatchObject({ totalEvents: 56, droppedEvents: 6 });
    expect(manager.snapshot().channels[0]).toMatchObject({ staticServes: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, totalEvents: 56, droppedEvents: 6 });
  });
});

async function managerFixture(options: ConstructorParameters<typeof CallbackManager>[0] = {}) {
  const local = localBackend();
  const backend = new CountingCallbackBackend(local);
  const manager = trackedCallbackManager(temp, { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, allowRespond: true, backend, ...options });
  const dir = realTempDir(temp, 'v8-p1-');
  const bind = (sessionID = 's') => ({ run: 'r', challengeId: 'c', sessionID, callbacksDir: join(dir, sessionID) });
  const create = (args: Record<string, unknown>, sessionID = 's') => manager.create(bind(sessionID), args) as Promise<{ channel: string; url: string; port: number }>;
  const poll = (channel: string, sessionID = 's') => manager.poll(bind(sessionID), { channel, limit: 50 }, new AbortController().signal) as Promise<any>;
  return { manager, backend, local, create, poll };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as CallbackRefused);

// ---- TCP client collecting everything the channel writes ----
async function client(port: number, allowHalfOpen = false) {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen });
  temp.register(() => { socket.destroy(); });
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
  const token = channelToken(manager, created.channel);
  return { port: created.port, event: () => firstEvent(local, token) };
}

describe('V8-1A tcp_framing: framing behaviour', () => {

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
    await manager.closeAll();
    expect(manager.snapshot().channels[0]).toMatchObject({ open: false, staticServes: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, totalEvents: 55 });
  });
});

describe('固定埠交接', () => {
  it.each(['http', 'tcp'] as const)('%s 監聽器確實關閉前，固定埠一直記為持有', async protocol => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise(resolve => probe.close(resolve));
    const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1', ...(protocol === 'http' ? { httpPort: port } : { tcpPort: port }) });
    temp.register(async () => { await backend.closeAll(); });
    expect((await backend.createChannel({ protocol })).port).toBe(port);
    expect(backend.heldFixedPorts()).toEqual({ http: protocol === 'http', tcp: protocol === 'tcp' });
    const close = Server.prototype.close;
    vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, callback?: (error?: Error) => void) {
      if ((this.address() as AddressInfo | null)?.port !== port) return close.call(this, callback);
      setTimeout(() => close.call(this, callback), 300);
      return this;
    });
    const closing = backend.closeAll();
    await sleep(100);
    expect(backend.heldFixedPorts()[protocol]).toBe(true);
    expect((await closing).cleanupUnknown).toBe(false);
    expect(backend.heldFixedPorts()[protocol]).toBe(false);
    expect(await portRefused(port)).toBe(true);
  });
});
