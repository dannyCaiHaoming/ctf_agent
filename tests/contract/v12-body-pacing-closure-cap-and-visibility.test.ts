import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** When set, `http.request` inside http-tools returns this scripted request instead of opening a socket. */
const scripted = vi.hoisted(() => ({ open: undefined as undefined | ((onResponse: (res: unknown) => void) => unknown) }));
vi.mock('node:http', async importOriginal => {
  const real = await importOriginal<typeof import('node:http')>();
  return { ...real, request: (...args: unknown[]) => scripted.open
    ? scripted.open(args.at(-1) as (res: unknown) => void)
    : (real.request as (...a: unknown[]) => unknown)(...args) };
});
const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));

import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { LocalPassiveCallbackBackend } from '../../apps/launcher/src/callback-tools.js';
import { ControlService, MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE, MAX_ACTIVE_PACED_HTTP_PER_RUN, MANAGED_TOOLS, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import {
  CookieJar, createHttpTools, HttpRefused, parseBodyPacing, DEFAULT_TIMEOUT_MS, MAX_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS,
  MAX_BODY_PACING_INTERVAL_MS, MAX_BODY_PATH_BYTES, MAX_REQUEST_BODY, MAX_TIMEOUT_MS, MIN_BODY_PACING_CHUNK_BYTES, MIN_BODY_PACING_INTERVAL_MS
} from '../../apps/launcher/src/http-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { ProgressLedger, progressDigest, summarizeToolArgs, validateProgressNote } from '../../apps/launcher/src/progress-ledger.js';
import { acceptsArgs, createPluginHarness, decodeArgs, nestedShape } from './helpers/v2-plugin-test-harness.js';
import { CLOSURE_CAP_EXPECTED, EVAL_PRIMARY_EXPECTED_BUDGET } from './eval-profile-expectations.js';

// V12 contract tests: synthetic data, loopback listeners and role-document reads only; no model, no container, no external network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = 'synthetic-v12-secret-0123456789';
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  scripted.open = undefined;
  for (const f of cleanups.splice(0).reverse()) await f();
  vi.restoreAllMocks();
  fakeBridge.start.mockReset();
});
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v12-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const messageOf = (p: Promise<unknown>) => p.then(() => 'allowed', (e: Error) => e.message);

/** Raw TCP endpoint: records when request bytes arrive and leaves every reply to the test. */
async function rawTarget(onData: (socket: Socket, received: Buffer) => void = () => {}) {
  const sockets = new Set<Socket>(), arrivals: Array<{ at: number; bytes: number }> = [];
  let received = Buffer.alloc(0), connections = 0;
  const server = createTcpServer(socket => {
    connections++; sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', chunk => { received = Buffer.concat([received, chunk]); arrivals.push({ at: Date.now(), bytes: chunk.length }); onData(socket, received); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }));
  const body = () => { const at = received.indexOf('\r\n\r\n'); return at < 0 ? Buffer.alloc(0) : received.subarray(at + 4); };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, arrivals, body, head: () => received.toString('latin1').split('\r\n\r\n')[0]!, connections: () => connections };
}
async function httpTarget(handler: RequestListener = (req, res) => { req.resume(); req.on('end', () => res.end('ok')); }) {
  let requests = 0;
  const server = createServer((req, res) => { requests++; handler(req, res); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests: () => requests };
}
const reply = (socket: Socket, status = '200 OK', body = 'ok') => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);

function httpClient(target: string) {
  const tools = createHttpTools({ target, jar: new CookieJar(), workDir: tempDir() });
  let n = 0;
  return (args: Record<string, unknown>, options: { signal?: AbortSignal; deadline?: number } = {}) => tools.request({ url: `${target}/in`, method: 'POST', ...args },
    { run: 'r', sessionID: 's', callID: String(++n), signal: options.signal ?? new AbortController().signal, deadline: options.deadline ?? Date.now() + 60_000 });
}
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, e => e as HttpRefused);

/** Every timer created with exactly `ms`, and how many of them were not cleared (a fired pacing timer is cleared too). */
function trackTimers(ms: number) {
  const open = new Set<unknown>(); let created = 0;
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    const handle = realSet(fn, delay, ...rest);
    if (delay === ms) { created++; open.add(handle); }
    return handle;
  }) as never);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle: never) => { open.delete(handle); realClear(handle); }) as never);
  return { created: () => created, open: () => open.size };
}

describe('V12-1 parseBodyPacing: closed shape and bounds', () => {
  const body = Buffer.alloc(100, 0x61);
  const parse = (raw: unknown, b: Buffer | undefined = body, follow = false, timeout = 60_000) => {
    try { return parseBodyPacing(raw, b, follow, timeout); } catch (e) { return (e as HttpRefused).code; }
  };

  it('is absent without the argument and accepts the inclusive bounds', () => {
    expect([MIN_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNK_BYTES, MIN_BODY_PACING_INTERVAL_MS, MAX_BODY_PACING_INTERVAL_MS, MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS])
      .toEqual([1, 65_536, 100, 30_000, 60, 45_000]);
    expect(parse(undefined, undefined, true)).toBeUndefined();
    expect(parse({ chunk_bytes: 50, interval_ms: 100 })).toEqual({ chunkBytes: 50, intervalMs: 100, chunks: 2 });
    expect(parse({ chunk_bytes: 1, interval_ms: 100 }, Buffer.alloc(60))).toMatchObject({ chunks: 60 });
    expect(parse({ chunk_bytes: 65_536, interval_ms: 30_000 }, Buffer.alloc(65_537))).toMatchObject({ chunks: 2 });
    expect(parse({ chunk_bytes: 25, interval_ms: 15_000 })).toMatchObject({ chunks: 4 }); // exactly 45,000 ms
    expect(parse(Object.assign(Object.create(null), { chunk_bytes: 50, interval_ms: 100 }))).toMatchObject({ chunks: 2 });
  });

  it.each<[string, unknown, Buffer | undefined, boolean, number]>([
    ['null', null, body, false, 60_000], ['array', [50, 100], body, false, 60_000], ['string', '50/100', body, false, 60_000], ['true', true, body, false, 60_000],
    ['missing key', { chunk_bytes: 50 }, body, false, 60_000], ['extra key', { chunk_bytes: 50, interval_ms: 100, jitter: 1 }, body, false, 60_000],
    ['own __proto__ key', JSON.parse('{"chunk_bytes":50,"interval_ms":100,"__proto__":{}}'), body, false, 60_000],
    ['own constructor key', { chunk_bytes: 50, interval_ms: 100, constructor: 1 }, body, false, 60_000],
    ['own prototype key', { chunk_bytes: 50, interval_ms: 100, prototype: 1 }, body, false, 60_000],
    ['symbol key', { chunk_bytes: 50, interval_ms: 100, [Symbol('x')]: 1 }, body, false, 60_000],
    ['foreign prototype', Object.assign(Object.create({ a: 1 }), { chunk_bytes: 50, interval_ms: 100 }), body, false, 60_000],
    ['inherited values', Object.create({ chunk_bytes: 50, interval_ms: 100 }), body, false, 60_000],
    ['chunk 0', { chunk_bytes: 0, interval_ms: 100 }, body, false, 60_000], ['chunk fraction', { chunk_bytes: 1.5, interval_ms: 100 }, body, false, 60_000],
    ['chunk too large', { chunk_bytes: 65_537, interval_ms: 100 }, Buffer.alloc(200_000), false, 60_000], ['chunk string', { chunk_bytes: '50', interval_ms: 100 }, body, false, 60_000],
    ['interval below', { chunk_bytes: 50, interval_ms: 99 }, body, false, 60_000], ['interval above', { chunk_bytes: 50, interval_ms: 30_001 }, body, false, 60_000],
    ['interval NaN', { chunk_bytes: 50, interval_ms: Number.NaN }, body, false, 60_000],
    ['no body', { chunk_bytes: 50, interval_ms: 100 }, undefined, false, 60_000], ['empty body', { chunk_bytes: 50, interval_ms: 100 }, Buffer.alloc(0), false, 60_000],
    ['redirects on', { chunk_bytes: 50, interval_ms: 100 }, body, true, 60_000],
    ['one chunk', { chunk_bytes: 100, interval_ms: 100 }, body, false, 60_000], ['61 chunks', { chunk_bytes: 1, interval_ms: 100 }, Buffer.alloc(61), false, 60_000],
    ['span above 45 s', { chunk_bytes: 25, interval_ms: 15_001 }, body, false, 60_000], ['span equal to the timeout', { chunk_bytes: 50, interval_ms: 5_000 }, body, false, 5_000]
  ])('refuses %s', (_name, raw, b, follow, timeout) => {
    let code: unknown;
    try { parseBodyPacing(raw, b, follow, timeout); } catch (e) { code = (e as HttpRefused).code; }
    expect(code).toBe('body_pacing');
  });

  it('refuses before DNS and before any connection', async () => {
    const target = await rawTarget(), resolver = vi.fn(async () => ['127.0.0.1']);
    const url = target.url.replace('127.0.0.1', 'localhost');
    const tools = createHttpTools({ target: url, jar: new CookieJar(), workDir: tempDir(), resolve: resolver });
    for (const args of [{ body_pacing: { chunk_bytes: 2, interval_ms: 1 } }, { body_pacing: { chunk_bytes: 2, interval_ms: 100 }, follow_redirects: true }, { body: undefined, body_pacing: { chunk_bytes: 2, interval_ms: 100 } }])
      expect((await refusal(tools.request({ url: `${url}/`, method: 'POST', body: 'abcdef', ...args }, { run: 'r', sessionID: 's', callID: 'c', signal: new AbortController().signal, deadline: Date.now() + 5000 }))).code).toBe('body_pacing');
    expect(resolver).not.toHaveBeenCalled();
    expect(target.connections()).toBe(0);
  });
});

describe('V12-1 paced writing (loopback sockets)', () => {
  const INTERVAL = 137;
  const pacing = { chunk_bytes: 4, interval_ms: INTERVAL };

  it('writes the exact body in order, one chunk per interval, with a host-set content-length', async () => {
    const target = await rawTarget((socket, received) => { if (received.toString('latin1').endsWith('ABCDefghIJ')) reply(socket); });
    const timers = trackTimers(INTERVAL), started = Date.now();
    const result = await httpClient(target.url)({ body: 'ABCDefghIJ', body_pacing: pacing });
    expect(result).toMatchObject({ status: 200, preview: 'ok' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2 * INTERVAL - 10);
    expect(target.head().toLowerCase()).toContain('content-length: 10');
    expect(target.head().toLowerCase()).not.toContain('transfer-encoding');
    expect(target.body().toString()).toBe('ABCDefghIJ');
    // The head may share a segment with the first chunk; the second and third chunks arrive alone, an interval apart.
    expect(target.arrivals.slice(-2).map(a => a.bytes)).toEqual([4, 2]);
    expect(target.arrivals.at(-1)!.at - target.arrivals.at(-2)!.at).toBeGreaterThanOrEqual(INTERVAL - 30);
    expect([timers.created(), timers.open()]).toEqual([2, 0]);
  });

  it('without body_pacing the body is written at once and no pacing timer exists', async () => {
    const target = await rawTarget((socket, received) => { if (received.toString('latin1').endsWith('ABCDefghIJ')) reply(socket); });
    const timers = trackTimers(INTERVAL);
    expect(await httpClient(target.url)({ body: 'ABCDefghIJ' })).toMatchObject({ status: 200 });
    expect(timers.created()).toBe(0);
  });

  it('the request deadline still applies while pacing: timeout, no later chunk, no timer left', async () => {
    const target = await rawTarget(), timers = trackTimers(INTERVAL);
    const error = await refusal(httpClient(target.url)({ body: 'ABCDefghIJ', body_pacing: pacing, timeout_ms: 2 * INTERVAL + 1 }, { deadline: Date.now() + INTERVAL + 40 }));
    expect(error).toMatchObject({ code: 'timeout', diagnostics: undefined });
    expect(timers.open()).toBe(0);
    const bytes = target.body().length;
    await sleep(2 * INTERVAL);
    expect(target.body().length).toBe(bytes);
    expect(bytes).toBeLessThan(10);
  });

  it('a host cancel stops the writer at once and leaves no timer', async () => {
    const target = await rawTarget(), timers = trackTimers(5_000), cancel = new AbortController();
    const running = refusal(httpClient(target.url)({ body: 'ABCDefghIJ', body_pacing: { chunk_bytes: 4, interval_ms: 5_000 }, timeout_ms: 30_000 }, { signal: cancel.signal }));
    await vi.waitFor(() => { expect(target.body().toString()).toBe('ABCD'); expect(timers.open()).toBe(1); });
    const at = Date.now();
    cancel.abort('cancelled');
    expect((await running).code).toBe('cancelled');
    expect(Date.now() - at).toBeLessThan(1_000);
    expect(timers.open()).toBe(0);
  });

  it('a reset before any response head reports phase write; after the head it reports response_body with the status', async () => {
    const timers = trackTimers(5_000);
    const slow = { body: 'ABCDefghIJ', body_pacing: { chunk_bytes: 4, interval_ms: 5_000 }, timeout_ms: 30_000 };
    const before = await rawTarget((socket, received) => { if (received.toString('latin1').endsWith('ABCD')) socket.resetAndDestroy(); });
    expect(await refusal(httpClient(before.url)(slow))).toMatchObject({ code: 'connection reset', diagnostics: { phase: 'write', bytesReceived: 0 } });
    const after = await rawTarget((socket, received) => {
      if (!received.toString('latin1').endsWith('ABCD')) return;
      socket.write('HTTP/1.1 413 Payload Too Large\r\nContent-Length: 50\r\n\r\npart');
      setTimeout(() => socket.resetAndDestroy(), 60);
    });
    expect(await refusal(httpClient(after.url)(slow))).toMatchObject({ code: 'connection reset', diagnostics: { phase: 'response_body', statusCode: 413, bytesReceived: 4 } });
    expect(timers.created()).toBeGreaterThan(0);
    expect(timers.open()).toBe(0);
  });

  it('an early full response ends pacing and is returned without waiting for the rest of the body', async () => {
    const target = await rawTarget((socket, received) => { if (received.toString('latin1').endsWith('ABCD')) reply(socket, '400 Bad Request', 'early'); });
    const timers = trackTimers(5_000), started = Date.now();
    expect(await httpClient(target.url)({ body: 'ABCDefghIJ', body_pacing: { chunk_bytes: 4, interval_ms: 5_000 }, timeout_ms: 30_000 })).toMatchObject({ status: 400, preview: 'early' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(target.body().toString()).toBe('ABCD');
    expect(timers.open()).toBe(0);
  });
});

describe('V12-1 paced writing (scripted request: backpressure)', () => {
  class FakeRequest extends EventEmitter {
    writes: string[] = []; ended = 0; flushed = 0; destroyed = false;
    constructor(readonly onResponse: (res: unknown) => void, readonly drainAfterTick: boolean) { super(); }
    write(chunk: Buffer) {
      this.writes.push(chunk.toString());
      // Emitted before any promise continuation runs: a listener attached later than this tick would miss it and stall the body.
      if (this.drainAfterTick) process.nextTick(() => this.emit('drain'));
      return false;
    }
    flushHeaders() { this.flushed++; }
    end() { this.ended++; const res = Object.assign(new EventEmitter(), { statusCode: 204, headers: {} }); this.onResponse(res); res.emit('end'); }
    destroy(error?: Error) { if (!this.destroyed) { this.destroyed = true; if (error) this.emit('error', error); queueMicrotask(() => this.emit('close')); } return this; }
  }
  const open = (drainAfterTick: boolean) => { const made: FakeRequest[] = []; scripted.open = onResponse => { const req = new FakeRequest(onResponse, drainAfterTick); made.push(req); return req; }; return made; };

  it('listens for drain in the tick of the refused write and continues in order', async () => {
    const made = open(true);
    expect(await httpClient('http://127.0.0.1:9')({ body: 'ABCDefghIJ', body_pacing: { chunk_bytes: 4, interval_ms: 100 } })).toMatchObject({ status: 204 });
    expect(made[0]).toMatchObject({ writes: ['ABCD', 'efgh', 'IJ'], ended: 1, flushed: 1 });
    expect(made[0]!.listenerCount('drain')).toBe(0);
  });

  it('a stop while waiting for drain removes the listener and never ends the request', async () => {
    const made = open(false), cancel = new AbortController();
    const running = refusal(httpClient('http://127.0.0.1:9')({ body: 'ABCDefghIJ', body_pacing: { chunk_bytes: 4, interval_ms: 100 } }, { signal: cancel.signal }));
    await vi.waitFor(() => expect(made[0]?.listenerCount('drain')).toBe(1));
    cancel.abort('cancelled');
    expect((await running).code).toBe('cancelled');
    expect(made[0]).toMatchObject({ writes: ['ABCD'], ended: 0 });
    expect(made[0]!.listenerCount('drain')).toBe(0);
  });
});

// ---------------------------------------------------------------- host control layer

interface FixtureOptions { budget?: Partial<RunBudget>; ids?: readonly string[]; target?: string | null; deployment?: Record<string, unknown> | null; toolMounts?: Array<{ source: string; target: string }>; expiresInMs?: number; workbook?: boolean; callbackBackend?: LocalPassiveCallbackBackend }
/** Sessions are bound directly; each solver has one running execution. */
function hostFixture({ budget = {}, ids = ['X', 'Y', 'Z'], target = null, deployment = { mode: 'local-docker' }, toolMounts, expiresInMs = 30 * 60_000, workbook = true, callbackBackend }: FixtureOptions = {}) {
  const root = tempDir();
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({ client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), redactions: [SECRET], context: { workbook },
    expiresAt: Date.now() + expiresInMs, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, allowHttpBatch: true, ...budget }, ...(deployment ? { deployment } : {}), ...(toolMounts ? { toolMounts } : {}), ...(callbackBackend ? { callbackBackend } : {}),
    challenges: ids.map(id => {
      const materialsDir = join(root, id, 'materials'); mkdirSync(materialsDir, { recursive: true });
      return { id, title: null, target: target ? { protocol: 'http', url: target, host: '127.0.0.1', port: Number(new URL(target).port) } : null, reachability: null, materials: [], materialsDir };
    }) } as never);
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  const bind = (sessionID: string, role: 'domain-solver' | 'recovery-critic', challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + expiresInMs, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', mode: 'sync', run: 'A', parent: 'root', ...(challengeId ? { challengeId } : {}), delivered: true, source: { status: 'conflict' } });
  };
  for (const id of ids) bind(`solver-${id}`, 'domain-solver', id);
  bind('critic', 'recovery-critic');
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const context = async (session: string) => {
    const { text } = await service.handle(session, 'context.prepare', { placement: 'compacting' }) as { text: string };
    return { text, value: JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, any> };
  };
  const resources = () => [...(service as any).resources.values()] as Array<{ tool: string; state: string; paced?: boolean; result?: string }>;
  return { service, store, call, context, resources };
}

describe('V12-1 admission: opt-in, deployment, concurrency, batch', () => {
  const PACED = { method: 'POST', body: 'ABCDefgh', body_pacing: { chunk_bytes: 4, interval_ms: 100 } };
  const allow = { allowHttpBodyPacing: true };

  it.each<[string, FixtureOptions]>([
    ['absent', {}], ['false', { budget: { allowHttpBodyPacing: false } }], ['mode omitted', { budget: allow, deployment: null }],
    ['remote-competition', { budget: allow, deployment: { mode: 'remote-competition', route: 'vpn' } }]
  ])('refuses body_pacing with the opt-in or deployment %s, and leaves plain requests alone', async (_name, options) => {
    const target = await httpTarget();
    const f = hostFixture({ ...options, target: target.url });
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED }))).toBe('denied: http body pacing disabled');
    expect(f.resources()).toHaveLength(0);
    expect(target.requests()).toBe(0);
    expect(await f.call('solver-X', 'http.request', { url: target.url, method: 'POST', body: 'plain' })).toMatchObject({ status: 200 });
  });

  it('admits a paced request, settles its slot and audits only the two integers', async () => {
    const target = await httpTarget();
    const f = hostFixture({ budget: allow, target: target.url });
    expect(await f.call('solver-X', 'http.request', { url: target.url, ...PACED, body: `${SECRET}-body` , body_pacing: { chunk_bytes: 20, interval_ms: 100 } })).toMatchObject({ status: 200 });
    expect(f.resources()).toMatchObject([{ tool: 'http.request', paced: true, state: 'settled' }]);
    const registered = f.service.audit.find(a => a.op === 'tool.registered')!.detail as { safeArgs: Record<string, unknown> };
    expect(registered.safeArgs.bodyPacing).toEqual({ chunkBytes: 20, intervalMs: 100 });
    expect(JSON.stringify(f.service.audit)).not.toContain(SECRET);
    // A settled slot is free again.
    expect(await f.call('solver-X', 'http.request', { url: target.url, ...PACED })).toMatchObject({ status: 200 });
  });

  it('a malformed body_pacing is refused by the host validator without sending anything', async () => {
    const target = await httpTarget();
    const f = hostFixture({ budget: allow, target: target.url });
    for (const bad of [null, 'x', { chunk_bytes: 4 }, { chunk_bytes: 4, interval_ms: 100, extra: 1 }])
      expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED, body_pacing: bad }))).toBe('denied: body_pacing');
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED, follow_redirects: true }))).toBe('denied: body_pacing');
    expect(target.requests()).toBe(0);
    expect(f.resources().every(r => r.state === 'settled')).toBe(true);
  });

  it('allows one unsettled paced request per challenge and two per run; plain requests are not limited by it', async () => {
    expect([MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE, MAX_ACTIVE_PACED_HTTP_PER_RUN]).toEqual([1, 2]);
    const release: Array<() => void> = [];
    const target = await httpTarget((req, res) => { req.resume(); req.on('end', () => { if (req.url === '/hold') release.push(() => res.end('ok')); else res.end('ok'); }); });
    const f = hostFixture({ budget: allow, target: target.url });
    const hold = (session: string) => f.call(session, 'http.request', { url: `${target.url}/hold`, ...PACED });
    // Concurrent calls may reach admission in any order, so each holder is registered before the next call is made.
    const registered = (count: number) => vi.waitFor(() => expect(f.resources().filter(r => r.paced && r.state === 'active')).toHaveLength(count));
    const x = hold('solver-X');
    await registered(1);
    expect(await messageOf(hold('solver-X'))).toBe('denied: http body pacing concurrency');
    const y = hold('solver-Y');
    await registered(2);
    expect(await messageOf(hold('solver-Z'))).toBe('denied: http body pacing concurrency');
    expect(await f.call('solver-X', 'http.request', { url: `${target.url}/plain` })).toMatchObject({ status: 200 });
    await vi.waitFor(() => expect(release).toHaveLength(2));
    for (const done of release) done();
    expect((await Promise.all([x, y])).map(r => r.status)).toEqual([200, 200]);
    const z = hold('solver-Z');
    await vi.waitFor(() => expect(release).toHaveLength(3));
    release[2]!();
    expect(await z).toMatchObject({ status: 200 });
  });

  it('a cleanup_unknown paced request keeps its slot reserved', async () => {
    const target = await httpTarget();
    const f = hostFixture({ budget: allow, target: target.url });
    const request = vi.fn(async () => { throw new HttpRefused('cleanup_unknown'); });
    (f.service as any).http.set('solver-X', { request });
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED }))).toBe('denied: cleanup_unknown');
    expect(f.resources()).toMatchObject([{ paced: true, state: 'unknown', result: 'cleanup_unknown' }]);
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED }))).toBe('denied: http body pacing concurrency');
    expect(request).toHaveBeenCalledTimes(1);
    // It also counts against the run limit: one more challenge fits, a third does not.
    (f.service as any).http.set('solver-Y', { request });
    expect(await messageOf(f.call('solver-Y', 'http.request', { url: target.url, ...PACED }))).toBe('denied: cleanup_unknown');
    expect(await messageOf(f.call('solver-Z', 'http.request', { url: target.url, ...PACED }))).toBe('denied: http body pacing concurrency');
  });

  it('http.batch refuses the whole batch before sending when any item carries body_pacing', async () => {
    const target = await httpTarget();
    const f = hostFixture({ budget: allow, target: target.url });
    const plain = { url: target.url, method: 'POST', body: 'plain' };
    for (const value of [PACED.body_pacing, null, 'x'])
      expect(await messageOf(f.call('solver-X', 'http.batch', { requests: [plain, plain, { ...plain, body_pacing: value }] }))).toBe('denied: http body pacing not allowed in batch');
    expect(target.requests()).toBe(0);
    expect(f.resources()).toHaveLength(0);
    expect((await f.call('solver-X', 'http.batch', { requests: [plain, plain] })).results).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it('http.batch size: plugin schema, host bound and description agree on 2 to 8 items', async () => {
    const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: MANAGED_TOOLS });
    const batch = { description: plugin.description('http.batch') };
    const items = (count: number) => Array.from({ length: count }, () => ({ url: 'http://127.0.0.1/' }));
    expect([1, 2, 8, 9].map(count => acceptsArgs('http.batch', { requests: items(count) }))).toEqual([false, true, true, false]);
    const { batchMax } = (await hostFixture().call('root', 'progress.read')).httpBounds;
    expect(batchMax).toBe(8);
    expect(batch.description).toContain(`Send 2-${batchMax} managed requests concurrently`);
    // The host judges the size on its own, whatever the plugin let through.
    const target = await httpTarget(), f = hostFixture({ target: target.url });
    const send = (count: number) => messageOf(f.call('solver-X', 'http.batch', { requests: items(count).map(() => ({ url: target.url })) }));
    expect(await send(1)).not.toBe('allowed');
    expect(await send(9)).not.toBe('allowed');
    expect(target.requests()).toBe(0);
    expect(await send(8)).toBe('allowed');
    expect(target.requests()).toBe(8);
  });

  it('http.batch seats are a separate layer: a valid batch is refused while its challenge lacks free seats', async () => {
    const release: Array<() => void> = [];
    const target = await httpTarget((req, res) => { req.resume(); req.on('end', () => { if (req.url === '/hold') release.push(() => res.end('ok')); else res.end('ok'); }); });
    const f = hostFixture({ target: target.url });
    const batch = (session: string, count: number) => messageOf(f.call(session, 'http.batch', { requests: Array.from({ length: count }, () => ({ url: target.url })) }));
    const held = f.call('solver-X', 'http.request', { url: `${target.url}/hold` });
    await vi.waitFor(() => expect(release).toHaveLength(1));
    expect(await batch('solver-X', 8)).toBe('denied: http limit');
    expect(await batch('solver-X', 7)).toBe('allowed');
    expect(await batch('solver-Y', 8)).toBe('allowed');
    release[0]!();
    await held;
    expect(await batch('solver-X', 8)).toBe('allowed');
  });

  it('the ledger summary keeps safe integers only', () => {
    const pacing = (body_pacing: unknown) => summarizeToolArgs('http.request', { url: 'http://127.0.0.1/', body: 'x', body_pacing }, [SECRET]).summary.bodyPacing;
    expect(pacing({ chunk_bytes: 4, interval_ms: 100 })).toEqual({ chunkBytes: 4, intervalMs: 100 });
    for (const bad of [SECRET, null, [1, 2], { chunk_bytes: SECRET, interval_ms: 1.5 }, { chunk_bytes: Number.POSITIVE_INFINITY }]) expect(pacing(bad)).toEqual({ chunkBytes: null, intervalMs: null });
    expect(summarizeToolArgs('http.request', { url: 'http://127.0.0.1/' }).summary).not.toHaveProperty('bodyPacing');
  });

  it('the plugin offers a strict body_pacing on http.request only, with the host bounds', () => {
    const plugin = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: MANAGED_TOOLS });
    const ok = (value: unknown) => acceptsArgs('http.request', { url: 'http://127.0.0.1/', ...(value === undefined ? {} : { body_pacing: value }) });
    expect(ok(undefined)).toBe(true);
    for (const c of [MIN_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNK_BYTES]) for (const i of [MIN_BODY_PACING_INTERVAL_MS, MAX_BODY_PACING_INTERVAL_MS]) expect(ok({ chunk_bytes: c, interval_ms: i })).toBe(true);
    for (const bad of [{ chunk_bytes: 0, interval_ms: 100 }, { chunk_bytes: MAX_BODY_PACING_CHUNK_BYTES + 1, interval_ms: 100 }, { chunk_bytes: 1, interval_ms: MIN_BODY_PACING_INTERVAL_MS - 1 },
      { chunk_bytes: 1, interval_ms: MAX_BODY_PACING_INTERVAL_MS + 1 }, { chunk_bytes: 1 }, { chunk_bytes: 1, interval_ms: 100, extra: 1 }]) expect(ok(bad)).toBe(false);
    expect(nestedShape('http.request', ['body_pacing'])).toMatchObject({ keys: ['chunk_bytes', 'interval_ms'], required: ['chunk_bytes', 'interval_ms'], keepsUnknown: true });
    expect(Buffer.byteLength(plugin.description('http.request'), 'utf8')).toBe(492);
    expect(nestedShape('http.batch', ['requests', '[]']).keys).not.toContain('body_pacing');
    expect(plugin.description('http.batch')).not.toContain('body_pacing');
  });
});

describe('V12 budget fields: schema, profile loader, launcher and ControlService agree', () => {
  const schema = () => JSON.parse(readFileSync(join(REPO, 'config', 'release-profile.schema.json'), 'utf8')).properties.budget.properties;
  let i = 0;
  const profile = (budget: Record<string, unknown>, deployment?: unknown) => {
    const dir = tempDir(), file = join(dir, `p${++i}.json`);
    process.env.SYNTH_PROVIDER_KEY = 'provider-secret-12345678901234567890';
    writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
    writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'web', statement: 'synthetic statement' }] }));
    writeFileSync(file, JSON.stringify({ profileId: 'synthetic-v12', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
      budget: { wallClockMs: 5000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10_000, ...budget }, os: { platform: 'linux' }, ...(deployment ? { deployment } : {}) }));
    return { file, dir };
  };

  it.each([['solverClosureGraceCalls', 1, 20], ['solverClosureGraceMs', 1_000, 600_000]] as const)('%s is an optional safe integer in %i..%i', async (key, min, max) => {
    expect(schema()[key]).toMatchObject({ type: 'integer', minimum: min, maximum: max });
    expect((await loadReleaseProfile(profile({}).file)).budget[key]).toBeUndefined();
    for (const ok of [min, max]) {
      expect((await loadReleaseProfile(profile({ [key]: ok }).file)).budget[key]).toBe(ok);
      expect(() => hostFixture({ budget: { [key]: ok } })).not.toThrow();
    }
    for (const bad of [min - 1, max + 1, min + 0.5, `${min}`, null, true]) {
      await expect(loadReleaseProfile(profile({ [key]: bad }).file)).rejects.toThrow(`invalid budget.${key}`);
      expect(() => hostFixture({ budget: { [key]: bad as never } })).toThrow(`invalid budget.${key}`);
    }
  });

  it('allowHttpBodyPacing is an optional boolean', async () => {
    expect(schema().allowHttpBodyPacing).toMatchObject({ type: 'boolean' });
    for (const ok of [true, false]) expect((await loadReleaseProfile(profile({ allowHttpBodyPacing: ok }).file)).budget.allowHttpBodyPacing).toBe(ok);
    for (const bad of ['true', 1, null]) {
      await expect(loadReleaseProfile(profile({ allowHttpBodyPacing: bad }).file)).rejects.toThrow('invalid budget.allowHttpBodyPacing');
      expect(() => hostFixture({ budget: { allowHttpBodyPacing: bad as never } })).toThrow('invalid budget.allowHttpBodyPacing');
    }
  });

  const start = (p: { file: string; dir: string }, deadline: { deadlineMs?: number } = { deadlineMs: 4000 }) => launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, ...deadline });
  it.each([['omitted', undefined], ['remote-competition', { mode: 'remote-competition', route: 'vpn' }]])('launch() refuses the pacing opt-in with deployment %s before starting the engine', async (_name, deployment) => {
    expect(await messageOf(start(profile({ allowHttpBodyPacing: true }, deployment)))).toMatch(/^blocked_configuration: budget\.allowHttpBodyPacing requires an explicit deployment\.mode local-docker/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
  });

  /** An engine whose root answers at once; returns the ControlService that launch() builds. */
  const answeringEngine = () => {
    const done = [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] }, { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 1, output: 1, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }];
    fakeBridge.start.mockResolvedValue({ version: 'fake-1', close: async () => {}, client: { track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
      session: { create: async () => ({ data: { id: 'root' } }), promptAsync: async () => ({}), get: async () => ({ data: { id: 'root' } }), children: async () => ({ data: [] }), messages: async () => ({ data: done }), status: async () => ({ data: { root: { type: 'idle' } } }), abort: async () => ({ data: true }) } } });
    let seen: ControlService | undefined;
    const original = ControlService.prototype.bindRoot;
    vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { seen = this; return original.call(this, id); });
    return () => seen!;
  };

  it('launch() forwards the three fields and the explicit mode to ControlService', async () => {
    const seen = answeringEngine();
    await start(profile({ allowHttpBodyPacing: true, solverClosureGraceCalls: 3, solverClosureGraceMs: 2_000 }, { mode: 'local-docker' }));
    expect((seen() as any).options.budget).toMatchObject({ allowHttpBodyPacing: true, solverClosureGraceCalls: 3, solverClosureGraceMs: 2_000 });
    expect((seen() as any).httpBodyPacingEnabled()).toBe(true);
  });

  it.each([['shorter than wallClockMs', { deadlineMs: 4_000 }, 4_000], ['longer than wallClockMs', { deadlineMs: 45_000 }, 45_000], ['omitted, so wallClockMs applies', {}, 20_000]] as const)(
    'launch() deadlineMs %s decides the run deadline', async (_name, deadline, expected) => {
      const seen = answeringEngine(), p = profile({ wallClockMs: 20_000 }), before = Date.now();
      await start(p, deadline);
      const after = Date.now(), expiresAt = (seen() as any).options.expiresAt as number;
      expect(expiresAt).toBeGreaterThanOrEqual(before + expected);
      expect(expiresAt).toBeLessThanOrEqual(after + expected);
      expect(JSON.parse(readFileSync(join(p.dir, 'runs', 'r1', 'state', 'run.json'), 'utf8')).deadlineMs).toBe(expected);
    });

  it('eval-primary sets the closure limits and keeps pacing off; eval-baseline carries none of the fields; the README documents them', async () => {
    const path = (name: string) => join(REPO, 'config', `release-profile.${name}.example.json`);
    expect((await loadReleaseProfile(path('eval-primary'))).budget).toMatchObject(CLOSURE_CAP_EXPECTED);
    expect(EVAL_PRIMARY_EXPECTED_BUDGET).toMatchObject(CLOSURE_CAP_EXPECTED);
    const baseline = JSON.parse(readFileSync(path('eval-baseline'), 'utf8')).budget, readme = readFileSync(join(REPO, 'config', 'README.md'), 'utf8');
    for (const key of ['solverClosureGraceCalls', 'solverClosureGraceMs', 'allowHttpBodyPacing']) { expect(baseline).not.toHaveProperty(key); expect(readme).toContain(`budget.${key}`); }
  });
});

// ---------------------------------------------------------------- V12-2

describe('V12-2 post-closure admission cap', () => {
  const REASON = 'solver_closure_grace_exhausted', REFUSED = 'denied: solver closure: grace budget exhausted';
  type Prompt = (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic: boolean; text: string }> }) => Promise<unknown>;
  /** Native dispatch path: each registered dispatch `dispatch-<sid>` names its child session. */
  async function fixture(budget: Partial<RunBudget>, promptAsync: Prompt = async () => ({ data: undefined })) {
    const root = tempDir(), materialsDir = join(root, 'X', 'materials');
    mkdirSync(materialsDir, { recursive: true });
    const store = new ExperienceStore(join(root, 'experience.sqlite'));
    cleanups.push(() => store.close());
    const agents = new Map<string, string>(), prompt = vi.fn(promptAsync);
    let c!: ControlService;
    const client = { session: {
      get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register')
        .map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice('dispatch-'.length) } } }; }) }] }),
      children: async () => ({ data: [] }), abort: vi.fn(async () => ({ data: true })), promptAsync: prompt
    } };
    c = new ControlService({ client: client as never, runId: 'cap', experienceStore: store, budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, modelRequestTimeoutMs: 1000, maxChildReliabilityStops: 1, ...budget },
      expiresAt: Date.now() + 3_600_000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), isolationNoticeAckMs: 1000, challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] } as never);
    cleanups.push(() => c.stopAll('test'));
    c.bindRoot('root');
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    const model = (sid: string) => messageOf(c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u-${sid}` }));
    const bind = async (sid: string, background: boolean) => {
      agents.set(sid, 'domain-solver');
      await exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
      await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'domain-solver', background } });
      await c.handle(sid, 'chat.message', { agent: 'domain-solver', messageID: `u-${sid}` });
    };
    const publish = async (sid: string) => { await exec(sid, 'workspace.write', { path: 'work/out.txt', content: 'synthetic result' }); return exec(sid, 'artifact.publish', { source: 'file', path: 'work/out.txt' }); };
    const execution = (sid: string) => c.executionSnapshot().find(e => e.childID === sid)!;
    const ops = (op: string) => c.audit.filter(r => r.op === op);
    const settled = (sid: string) => vi.waitFor(() => expect(execution(sid).closureCapStop?.result).toBeDefined());
    const notice = (sid: string, messageID: string) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${sid}" state="error">\n<summary>Background task failed: [ctf:${execution(sid).ref}]</summary>` }] }) as Promise<any>;
    return { c, store, client, prompt, exec, model, bind, publish, execution, ops, settled, notice };
  }
  const CALLS = { solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 2 };

  it('background, call limit: the triggering call and the allowance are admitted, the next is refused, the parent is woken once', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    const artifact = await f.publish('bg');
    expect([await f.model('bg'), await f.model('bg'), await f.model('bg')]).toEqual(['allowed', 'allowed', 'allowed']);
    const admitted = f.c.admitted, publications = structuredClone(f.c.publicationSnapshot());
    expect(f.execution('bg').modelCalls).toBe(3);
    const stopAll = vi.spyOn(f.c, 'stopAll');
    expect(await f.model('bg')).toBe(REFUSED);
    // Terminal at once, before any SDK wait.
    expect(f.execution('bg')).toMatchObject({ mode: 'background', state: 'cancelled', delivered: true, delivery: 'stop_reply', modelCalls: 3, resultFacts: { completeness: 'unknown', reason: REASON }, closureCapStop: { reason: REASON, refs: [artifact.ref] } });
    expect(f.execution('bg').reliabilityStop).toBeUndefined();
    expect(f.c.bindings.get('bg')!.state).toBe('revoked');
    expect(f.c.admitted).toBe(admitted);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ allow: true, sessionID: 'bg', challengeId: 'X', detail: { challengeId: 'X', execution: f.execution('bg').ref, closureReason: 'turn_model_calls', closureCalls: 2, closureElapsedMs: expect.any(Number), graceCalls: 2, mode: 'background', refs: 1 } }]);
    expect(f.ops('solver.closure.cap')[0]!.detail).not.toHaveProperty('graceMs');
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toHaveLength(1));
    const ref = f.execution('bg').ref;
    expect(f.ops('solver.closure.cap.wake')[0]).toMatchObject({ allow: true, detail: { ref, role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent' } });
    expect(f.ops('task.stop.result')).toMatchObject([{ allow: true, detail: { state: 'stopped', executionRef: ref } }]);
    expect(f.prompt).toHaveBeenCalledTimes(1);
    const sent = f.prompt.mock.calls[0]![0];
    expect(sent).toMatchObject({ sessionID: 'root', agent: 'coordinator', parts: [{ type: 'text', synthetic: true }] });
    expect(sent.parts[0]!.text.startsWith(`<background-result kind="subagent" sessionID="bg" state="error" description="[ctf:${ref}]">\n`)).toBe(true);
    expect(sent.parts[0]!.text.endsWith('\n</background-result>')).toBe(true);
    expect(sent.parts[0]!.text).toContain(REASON);
    expect(sent.parts[0]!.text).not.toContain('Host isolated background child session');
    // The wake itself is received as a completion notice, with the stop facts, exactly once.
    expect(await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake-1', parts: sent.parts })).toMatchObject({ completionDisplays: [{ ref, completeness: 'unknown', reason: REASON, localStop: { reason: REASON, refs: [artifact.ref], result: { state: 'stopped' } } }] });
    await expect(f.notice('bg', 'native-late')).rejects.toThrow('duplicate completion');
    await f.c.handle('root', 'model.call', { agent: 'coordinator', messageID: 'wake-1', requestMessageIDs: ['wake-1'] });
    expect(f.execution('bg').delivery).toBe('consumed');
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(stopAll).not.toHaveBeenCalled();
    expect(f.c.stopReason).toBeUndefined();
    // A later admission of the stopped child meets the revoked binding and never a second cap.
    expect(await f.model('bg')).toBe('denied: session revoked');
    expect(f.ops('solver.closure.cap')).toHaveLength(1);
    // The challenge is free for a fresh solver.
    await f.bind('next', true);
    expect(await f.model('next')).toBe('allowed');
  });

  it('a pending wake keeps the run alive only until its acknowledgement window ends', async () => {
    let release!: () => void;
    const f = await fixture(CALLS, () => new Promise(r => { release = () => r({ data: undefined }); }));
    await f.bind('bg', true);
    for (let i = 0; i < 4; i++) await f.model('bg');
    expect(f.execution('bg').isolationNotice).toBe('pending');
    expect(f.c.hasOutstandingWork({}, Date.now() + 3_600_000)).toBe(true);
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    release();
    await vi.waitFor(() => expect(f.execution('bg').isolationNotice).toBe('sent'));
    const at = f.execution('bg').isolationNoticeSentAt!;
    expect([f.c.hasOutstandingWork({}, at + 999), f.c.hasOutstandingWork({}, at + 1000)]).toEqual([true, false]);
  });

  it('a native notice that arrives during the stop wins: one already_delivered record and no second wake', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    let abort!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { abort = () => r({ data: true }); }));
    for (let i = 0; i < 4; i++) await f.model('bg');
    await vi.waitFor(() => expect(abort).toBeTypeOf('function'));
    expect(await f.notice('bg', 'native-1')).toMatchObject({ completionDisplays: [{ reason: REASON }] });
    abort();
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toHaveLength(1));
    expect(f.ops('solver.closure.cap.wake')[0]!.detail).toMatchObject({ outcome: 'already_delivered' });
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a failing stopChild still leaves the child refused, the execution terminal and the parent woken', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    for (let i = 0; i < 3; i++) await f.model('bg');
    const stop = vi.spyOn(f.c as any, 'stopChild').mockRejectedValue(new Error('synthetic stop failure'));
    expect(await f.model('bg')).toBe(REFUSED);
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.wake')).toMatchObject([{ allow: true, detail: { outcome: 'sent' } }]));
    expect(f.execution('bg')).toMatchObject({ state: 'cancelled', delivery: 'stop_reply' });
    expect(await f.model('bg')).toBe('denied: session revoked');
    stop.mockRestore();
  });

  it('sync, time limit: admitted below the limit, refused at it; the wait closes and tool.after shows the stop facts once', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const f = await fixture({ solverClosureAfterTurnMs: 60_000, solverClosureGraceMs: 5_000 });
    await f.bind('sy', false);
    expect(await f.model('sy')).toBe('allowed');
    now += 90_000;
    // Crosses the turn wall clock itself: admitted, however late, and not counted.
    expect(await f.model('sy')).toBe('allowed');
    const closure = () => (f.c as any).solverClosures.get(f.execution('sy').ref);
    expect(closure()).toMatchObject({ state: 'closure', reason: 'turn_wall_clock', enteredAt: now, closureCalls: 0 });
    now += 4_999;
    expect(await f.model('sy')).toBe('allowed');
    expect(closure().closureCalls).toBe(1);
    now += 1;
    expect(await f.model('sy')).toBe(REFUSED);
    expect(f.ops('solver.closure.cap')).toMatchObject([{ detail: { closureReason: 'turn_wall_clock', closureCalls: 1, closureElapsedMs: 5_000, graceMs: 5_000, mode: 'sync', refs: 0 } }]);
    expect((f.c as any).syncCalls.get('root/dispatch-sy')).toMatchObject({ state: 'done', displayed: false, facts: { reason: REASON } });
    expect(f.execution('sy')).toMatchObject({ state: 'cancelled', closureCapStop: { reason: REASON } });
    expect(f.execution('sy').isolationNotice).toBeUndefined();
    await f.settled('sy');
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.ops('solver.closure.cap.wake')).toHaveLength(0);
    expect(f.prompt).not.toHaveBeenCalled();
    const after = () => f.c.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-sy', metadata: { sessionId: 'sy', parentSessionId: 'root' }, output: '<task id="sy" state="error">aborted</task>' });
    expect(await after()).toMatchObject({ ok: true, syncDisplay: { callID: 'dispatch-sy', completeness: 'unknown', reason: REASON, localStop: { reason: REASON, result: { state: 'stopped' } } } });
    expect(await after()).toEqual({ ok: true });
  });

  it('never counts as a model reliability failure, even when the refusal surfaces as a session error', async () => {
    const f = await fixture(CALLS);
    await f.bind('bg', true);
    for (let i = 0; i < 4; i++) await f.model('bg');
    await f.c.handle('bg', 'model.event', { kind: 'session_error', errorName: 'UnknownError' });
    await f.settled('bg');
    expect(f.c.checkModelReliabilityDetailed({}, Date.now() + 3_600_000, { rootSessionId: 'root' })).toBeUndefined();
    expect(f.c.modelReliability.isolatedChildStops).toBe(0);
    expect(f.c.modelCallSnapshot().map(r => r.outcome)).toEqual(['incomplete', 'incomplete', 'incomplete']);
    expect(f.ops('model.child_isolated')).toHaveLength(0);
    expect(f.ops('model.child_isolated.wake')).toHaveLength(0);
  });

  it('is off by default: closure alone never refuses a model call', async () => {
    const f = await fixture({ solverClosureAfterModelCalls: 1 });
    await f.bind('bg', true);
    for (let i = 0; i < 12; i++) expect(await f.model('bg')).toBe('allowed');
    expect(f.ops('solver.closure')).toHaveLength(1);
    expect(f.ops('solver.closure.cap')).toHaveLength(0);
  });

  it('does not apply before closure', async () => {
    const f = await fixture({ solverClosureAfterModelCalls: 6, solverClosureGraceCalls: 1 });
    await f.bind('bg', true);
    for (let i = 0; i < 7; i++) expect(await f.model('bg')).toBe('allowed');
    expect(await f.model('bg')).toBe(REFUSED);
  });

  it('the ledger files both records under budget through a whitelist', async () => {
    const dir = tempDir(), ledger = new ProgressLedger({ directory: dir, runId: 'cap', redactions: [SECRET] });
    await ledger.initialize();
    const base = { t: 1, at: Date.now(), sessionID: 'bg', role: 'domain-solver' as const, challengeId: 'X' };
    const audit = [
      { ...base, seq: 1, op: 'solver.closure.cap', allow: true, detail: { challengeId: 'X', execution: 'e1', closureReason: 'stagnation', closureCalls: 4, closureElapsedMs: 9, graceCalls: 4, graceMs: 1000, mode: 'sync', refs: 2, raw: SECRET } },
      { ...base, seq: 2, op: 'solver.closure.cap', allow: true, detail: { closureReason: `forged ${SECRET}`, closureCalls: SECRET, mode: 'other', closureElapsedMs: Number.NaN } },
      { ...base, seq: 3, op: 'solver.closure.cap.wake', allow: true, detail: { ref: 'e1', role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent', raw: SECRET } },
      { ...base, seq: 4, op: 'solver.closure.cap.wake', allow: false, reason: `wake ${SECRET}`, detail: { reason: SECRET, outcome: 'failed' } }
    ];
    for (const record of audit) ledger.append(record);
    await ledger.flush();
    const text = readFileSync(join(dir, 'progress.jsonl'), 'utf8'), events = text.trim().split('\n').map(line => JSON.parse(line));
    expect(events.map(e => e.kind)).toEqual(['budget', 'budget', 'budget', 'budget']);
    expect(events.map(e => e.facts ?? {})).toEqual([
      { challengeId: 'X', execution: 'e1', closureReason: 'stagnation', closureCalls: 4, closureElapsedMs: 9, graceCalls: 4, graceMs: 1000, refs: 2, mode: 'sync' }, {},
      { ref: 'e1', role: 'domain-solver', challenge: 'X', reason: REASON, outcome: 'sent' }, { outcome: 'failed' }]);
    expect(events[0].summary).toContain('4 post-closure model calls');
    expect(events.slice(2).map(e => e.summary)).toEqual(['closure cap wake: sent', 'closure cap wake: failed']);
    expect(text).not.toContain(SECRET);
    // Neither record counts as another exploration closure.
    expect((progressDigest(audit, { runId: 'cap' }) as any).stagnation.every((s: any) => s.closuresSinceReview === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------- V12-3

describe('V12-3 mechanical visibility', () => {
  const mounts = [{ source: `/srv/host-only-a/${SECRET}`, target: '/opt/pre/a' }, { source: '/srv/host-only-b', target: '/opt/pre/b' }, { source: '/srv/host-only-c', target: '/opt/pre/a' }, { source: '/srv/host-only-d', target: `/opt/pre/${SECRET}` }];
  const TARGETS = ['/opt/pre/a', '/opt/pre/b', '/opt/pre/<redacted>'];

  it('intake carries the pacing limits and container mount targets only when in force, for the Coordinator only', async () => {
    const off = hostFixture();
    const plain = (await off.context('root')).value.intake;
    expect(Object.keys(plain)).toEqual(['deployment', 'callback', 'challenges']);
    const on = hostFixture({ budget: { allowHttpBodyPacing: true }, toolMounts: mounts });
    const { text, value } = await on.context('root');
    expect(value.intake).toMatchObject({ http_body_pacing: { enabled: true, max_duration_ms: 45_000, max_chunks: 60, max_timeout_ms: 60_000 }, prefetched_mounts: TARGETS });
    expect(value.intake.callback).toEqual(plain.callback);
    expect(text).not.toContain('host-only'); expect(text).not.toContain(SECRET);
    const critic = await on.context('critic');
    expect(critic.value).not.toHaveProperty('intake');
    for (const key of ['http_body_pacing', 'prefetched_mounts']) expect(critic.text).not.toContain(key);
    // The opt-in without the explicit mode is not advertised.
    expect((await hostFixture({ budget: { allowHttpBodyPacing: true }, deployment: null }).context('root')).value.intake).not.toHaveProperty('http_body_pacing');
  });

  it('bounds the mount list to 16 entries of 160 characters', async () => {
    const many = Array.from({ length: 20 }, (_, k) => ({ source: `/srv/host-only-${k}`, target: `/opt/pre/${k}/${'d'.repeat(300)}` }));
    const listed = (await hostFixture({ toolMounts: many }).call('root', 'progress.read')).prefetchedMounts as string[];
    expect(listed).toHaveLength(16);
    expect(listed.every(t => t.length === 160)).toBe(true);
  });

  it('progress.read reports the limits in force to the Coordinator and the Critic; callback keeps its shape', async () => {
    const limits = { defaultTimeoutMs: DEFAULT_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS, maxBodyBytes: MAX_REQUEST_BODY, maxBodyPathBytes: MAX_BODY_PATH_BYTES, batchMax: 8 };
    const off = await hostFixture().call('root', 'progress.read');
    expect(off.httpBounds).toEqual({ ...limits, bodyPacingEnabled: false });
    expect(off).not.toHaveProperty('prefetchedMounts');
    expect(off.callbackUsage).toEqual({ registeredByChallenge: {}, totalRegistered: 0 });
    const f = hostFixture({ budget: { allowHttpBodyPacing: true }, toolMounts: mounts });
    for (const session of ['root', 'critic']) {
      const read = await f.call(session, 'progress.read');
      expect(read.httpBounds).toEqual({ ...limits, bodyPacingEnabled: true, bodyPacingMaxDurationMs: 45_000, bodyPacingMaxChunks: 60 });
      expect(read.prefetchedMounts).toEqual(TARGETS);
      expect(read.callback).toEqual(off.callback);
      expect(JSON.stringify(read)).not.toContain('host-only');
    }
  });

  it('callbackUsage counts successful creations per host-bound challenge, across two challenges in parallel', async () => {
    const callback = { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
    const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
    cleanups.push(() => backend.closeAll());
    const f = hostFixture({ deployment: { mode: 'local-docker', callback }, callbackBackend: backend });
    const [x] = await Promise.all([f.call('solver-X', 'callback.create', { protocol: 'http' }), f.call('solver-Y', 'callback.create', { protocol: 'http' }), f.call('solver-X', 'callback.create', { protocol: 'tcp' })]);
    // Refused creations, other callback tools, and records without a host-bound challenge never count.
    expect(await messageOf(f.call('solver-Y', 'callback.create', { protocol: 'tcp', responses: ['eA=='] }))).toBe('denied: callback respond disabled');
    await f.call('solver-X', 'callback.poll', { channel: x.channel });
    const record = (sessionID: string, op: string, detail: unknown) => (f.service as any).record(sessionID, op, true, undefined, detail);
    record('critic', 'tool.execute', { tool: 'callback.create', challengeId: 'X' });
    record('solver-Y', 'tool.before', { tool: 'callback.create' });
    expect((await f.call('critic', 'progress.read')).callbackUsage).toEqual({ registeredByChallenge: { X: 2, Y: 1 }, totalRegistered: 3 });
  });
});

describe('V12-3 stop warning states the time left for a Critic re-review', () => {
  const RESERVE = 120_000, HINT = /\(remaining_before_reserve_min=(\d+) — enough time for a 0-job recovery-critic re-review\)/;
  async function warnings(remainingMinutes: number, budget: Partial<RunBudget> = { solverClosureReserveMs: RESERVE }, extra: Record<string, unknown> = {}) {
    const f = hostFixture({ budget, ids: ['X'], expiresInMs: RESERVE + remainingMinutes * 60_000 + 30_000 });
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X' });
    await f.call('solver-X', 'recon.note', { slot: 'facts', text: 'synthetic fact after the review' });
    const reply = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...extra });
    return (reply.warnings ?? []) as string[];
  }

  it('is appended to the existing warning from three whole minutes on, and the note stays accepted', async () => {
    const [warning, ...rest] = await warnings(3);
    expect(rest).toEqual([]);
    expect(warning).toMatch(/^X: workbook entries after the latest Critic review \[\d+\] — dispatch recovery-critic to review them before stopping, or set skip_review_reason \(/);
    expect(HINT.exec(warning!)![1]).toBe('3');
  });

  it('is absent below three minutes or without a configured reserve; skip_review_reason still silences the warning', async () => {
    for (const list of [await warnings(2), await warnings(20, {})]) { expect(list).toHaveLength(1); expect(list[0]).not.toMatch(HINT); expect(list[0]!.endsWith('or set skip_review_reason')).toBe(true); }
    expect(await warnings(20, undefined, { skip_review_reason: 'synthetic reason' })).toEqual([]);
  });

  describe('at the exact millisecond', () => {
    const NOW = 1_800_000_000_000;
    /** One step of the synthetic history: the Critic review, or a solver workbook entry in the named slot. */
    type Step = 'review' | 'facts' | 'hypotheses' | 'questions';
    /** Frozen clock: exactly `beforeReserveMs` are left before the reserve in force starts. */
    async function frozen(beforeReserveMs: number, reserveMs: number, budget: Partial<RunBudget>, steps: readonly Step[], extra: Record<string, unknown> = {}) {
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const f = hostFixture({ budget, ids: ['X'], expiresInMs: reserveMs + beforeReserveMs });
      for (const step of steps) {
        if (step === 'review') await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X' });
        else await f.call('solver-X', 'recon.note', { slot: step, text: `synthetic ${step} entry`, ...(step === 'hypotheses' ? { status: 'open' } : {}) });
      }
      const time = (await f.call('root', 'progress.read')).timeReserve?.X;
      const reply = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...extra });
      return { warnings: (reply.warnings ?? []) as string[], time };
    }
    // The shorter reserve is the one in force while the challenge has no candidate.
    const MODES = [['full', 300_000, { solverClosureReserveMs: 300_000 }], ['no_candidate', 120_000, { solverClosureReserveMs: 300_000, solverClosureNoCandidateReserveMs: 120_000 }]] as const;

    it.each(MODES)('%s reserve: 180,000 ms before it state 3 minutes, 179,999 ms state nothing', async (mode, reserve, budget) => {
      const at = await frozen(180_000, reserve, budget, ['review', 'facts']);
      expect(at.time).toMatchObject({ mode, effectiveReserveMs: reserve });
      expect(at.warnings).toHaveLength(1);
      expect(HINT.exec(at.warnings[0]!)![1]).toBe('3');
      const below = await frozen(179_999, reserve, budget, ['review', 'facts']);
      expect(below.warnings).toHaveLength(1);
      expect(below.warnings[0]).toContain('workbook entries after the latest Critic review');
      expect(below.warnings[0]!.endsWith('or set skip_review_reason')).toBe(true);
    });

    it('open hypotheses and questions without new work after the review keep their own warnings and carry no time', async () => {
      const open = ['hypotheses', 'questions', 'review'] as const;
      const { warnings: list } = await frozen(600_000, RESERVE, { solverClosureReserveMs: RESERVE }, open);
      expect(list).toHaveLength(2);
      expect(list[0]).toMatch(/^X: open hypotheses \[\d+\] — .* or set skip_review_reason$/);
      expect(list[1]).toMatch(/^X: open questions \[\d+\] — .* or set skip_review_reason$/);
      expect(list.join()).not.toContain('remaining_before_reserve_min');
      expect((await frozen(600_000, RESERVE, { solverClosureReserveMs: RESERVE }, open, { skip_review_reason: 'synthetic reason' })).warnings).toEqual([]);
    });
  });
});

describe('required_checks bounds: plugin schema and host validator', () => {
  const note = { stage: 'recovery', route: 'redirect', summary: 'synthetic' };
  const schema = { safeParse: (required_checks: string[]) => { try { return { success: true, data: (decodeArgs('progress.note', { ...note, required_checks }) as { required_checks: string[] }).required_checks }; } catch { return { success: false, data: undefined }; } } };
  const host = (required_checks: unknown) => validateProgressNote({ stage: 'recovery', route: 'redirect', summary: 'synthetic', required_checks }).required_checks;
  const PAIR = '\u{1F9EA}';
  const ERROR = 'progress required_checks must be at most 3 non-empty checks of at most 160 characters';

  it.each<[string, string[], boolean, string[] | null]>([
    ['160 characters', ['a'.repeat(160)], true, ['a'.repeat(160)]],
    ['161 characters', ['a'.repeat(161)], false, null],
    ['three checks', ['a', 'b', 'c'], true, ['a', 'b', 'c']],
    ['four checks', ['a', 'b', 'c', 'd'], false, null],
    ['an empty check', [''], false, null],
    // The two layers differ on purpose: only the host trims.
    ['only spaces', ['   '], true, null],
    ['160 characters inside spaces', [` ${'a'.repeat(160)} `], false, ['a'.repeat(160)]],
    // Length counts UTF-16 code units, so one astral character counts twice.
    ['80 surrogate pairs', [PAIR.repeat(80)], true, [PAIR.repeat(80)]],
    ['81 surrogate pairs', [PAIR.repeat(81)], false, null]
  ])('%s', (_name, checks, pluginAccepts, hostKeeps) => {
    const parsed = schema.safeParse(checks);
    expect(parsed.success).toBe(pluginAccepts);
    // Accepted text arrives whole: neither layer shortens a check.
    if (pluginAccepts) expect(parsed.data).toEqual(checks);
    if (hostKeeps) expect(host(checks)).toEqual(hostKeeps); else expect(() => host(checks)).toThrow(ERROR);
  });
});

describe('V12-4 role documents: generic workflow rules', () => {
  const agentDoc = (role: string) => readFileSync(join(REPO, 'product', 'opencode', 'agents', `${role}.md`), 'utf8');
  /** The one line of a `## heading` section that contains `needle`; fails when the rule is missing, duplicated or in another section. */
  const rule = (role: string, heading: string, needle: string) => {
    const part = agentDoc(role).split(/^## /m).slice(1).find(p => p.slice(0, p.indexOf('\n')).trim() === heading) ?? '';
    const hits = part.split('\n').filter(line => line.includes(needle));
    expect(hits, `${role} / ${heading} / ${needle}`).toHaveLength(1);
    return hits[0]!;
  };
  const expectPhrases = (line: string, phrases: string[]) => { for (const phrase of phrases) expect(line).toContain(phrase); };
  const latinIdentifiers = (text: string) => [...new Set(text.match(/[A-Za-z][A-Za-z0-9_.]*/g) ?? [])].sort();

  const pacing = () => rule('domain-solver', '判別實驗優先', '`http_body_pacing`');
  const family = () => rule('domain-solver', '判別實驗優先', '欲關閉整個假說家族前');
  const grace = () => rule('domain-solver', '交回', '收束寬限上限');
  const gapCheck = () => rule('recovery-critic', '判斷方法', '`httpBounds`');
  const checks = () => rule('recovery-critic', '交付', '用 `required_checks` 寫最多 3 條');
  const rereview = () => rule('coordinator', '停止前', '複核後新條目');

  it('recovery-critic.md stays within its 7,680-byte ceiling', () => {
    expect(Buffer.byteLength(agentDoc('recovery-critic'), 'utf8')).toBeLessThanOrEqual(7_680);
  });

  it('domain-solver: body_pacing preconditions match the host bounds, and body_path carries exact bytes', () => {
    expectPhrases(pacing(), ['`http.request`', '`body_pacing: { chunk_bytes, interval_ms }`', '`follow_redirects=false`', '`timeout_ms` 嚴格大於 `(chunks-1)*interval_ms`',
      `\`<=${MAX_TIMEOUT_MS}\``, `段數 2–${MAX_BODY_PACING_CHUNKS}`, `總間隔 \`<=${MAX_BODY_PACING_DURATION_MS}\``, '精確位元組', '`body_path`', '隱含包裝']);
  });

  it('domain-solver: one local negative does not close a hypothesis family, and an unused callback channel is untested', () => {
    expectPhrases(family(), ['本地單一變體', '未測結構或非邊界變體', '依賴帶外觀測且 `callback` 可用', '是否已建立並使用 callback 通道', '記為未測']);
  });

  it('domain-solver: the post-closure grace cap sits on the closure rule, next to the 1–2 turn hand-back', () => {
    expect(grace().startsWith('- `closure.state`')).toBe(true);
    expectPhrases(grace(), ['`solver closure`', '1–2 回合內完成交回', '有限追加呼叫數／時間', '超限由宿主終止會話並喚醒 Coordinator']);
  });

  it('recovery-critic: each required check is bounded and names the hypotheses it separates', () => {
    expectPhrases(checks(), ['具體可驗證的必查動作', '每條 `<= 160` 字元', '區分哪些競爭假說與各自預期結果', '不以單一窄變體的失敗關閉同族假說', '前次 `required_checks` 未關閉時不建議停止']);
  });

  it('recovery-critic: host facts are checked before a stop or a gap is endorsed, with a micro-round near the reserve', () => {
    expectPhrases(gapCheck(), ['`stop_and_report`', '`environment`／`harness_contract` 缺口前', '`ctf_progress_read`', '`prefetchedMounts`', '`callbackUsage`', '`timeReserve`',
      '`active=false` 且 `remaining_before_reserve_min <= 5`', '1–2 請求的精簡微輪 `required_checks`']);
  });

  it('coordinator: no skip_review_reason while a re-review still fits, and a micro-round redirect gets a new Solver session', () => {
    expectPhrases(rereview(), ['未審否定', '`remaining_before_reserve_min >= 3`', '不以 `skip_review_reason` 跳過 `recovery-critic` 再審', '`capabilityGap` 或 `stop_and_report` 之前',
      '`time_reserve.active=false`', '精簡微輪 `redirect`', '新建 Solver 會話執行', '不提早停止']);
  });

  it('the new rules stay generic: their only Latin identifiers are host tools, fields, roles and routes', () => {
    expect(latinIdentifiers(pacing())).toEqual(['body_pacing', 'body_path', 'chunk_bytes', 'chunks', 'false', 'follow_redirects', 'http.request', 'http_body_pacing', 'interval_ms', 'timeout_ms']);
    expect(latinIdentifiers(family())).toEqual(['callback']);
    expect(latinIdentifiers(grace())).toEqual(['Coordinator', 'artifact.publish', 'closure', 'closure.reason', 'closure.state', 'run', 'solver']);
    expect(latinIdentifiers(checks())).toEqual(['redirect', 'required_checks']);
    expect(latinIdentifiers(gapCheck())).toEqual(['active', 'callbackUsage', 'ctf_progress_read', 'environment', 'false', 'harness_contract', 'httpBounds', 'prefetchedMounts',
      'remaining_before_reserve_min', 'required_checks', 'stop_and_report', 'timeReserve']);
    expect(latinIdentifiers(rereview())).toEqual(['Critic', 'Solver', 'capabilityGap', 'critic', 'false', 'recovery', 'redirect', 'remaining_before_reserve_min', 'skip_review_reason',
      'stop_and_report', 'time_reserve.active']);
  });
});
