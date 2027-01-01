import { describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { launch } from '../../apps/launcher/src/launch.js';
import { calledTools } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { CookieJar, createHttpTools, HttpRefused, parseBodyPacing, MAX_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS, MAX_BODY_PACING_INTERVAL_MS, MIN_BODY_PACING_CHUNK_BYTES, MIN_BODY_PACING_INTERVAL_MS } from '../../apps/launcher/src/http-tools.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';
import { listenHttp, listenOn } from '../helpers/net.js';
import { batchFixture } from '../helpers/run.js';
import { deferred, sleep } from '../helpers/async-utils.js';


// Two pass-through fault seams, each inert until one case sets it and reset after every case (V17 §4 mock scope):
// http-lifecycle replaces only the filesystem wait of `writeFile`; V12-1 scripts `http.request` for backpressure cases.
const fileBoundary = vi.hoisted(() => ({ wait: undefined as undefined | ((path: string) => Promise<void> | undefined) }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    if (fileBoundary.wait) await fileBoundary.wait(String(args[0]));
    return actual.writeFile(...args);
  } };
});
/** When set, `http.request` inside http-tools returns this scripted request instead of opening a socket. */
const scripted = vi.hoisted(() => ({ open: undefined as undefined | ((onResponse: (res: unknown) => void) => unknown) }));
vi.mock('node:http', async importOriginal => {
  const real = await importOriginal<typeof import('node:http')>();
  return { ...real, request: (...args: unknown[]) => scripted.open
    ? scripted.open(args.at(-1) as (res: unknown) => void)
    : (real.request as (...a: unknown[]) => unknown)(...args) };
});

// HTTP batch, body pacing and the trusted request lifecycle (V17-P3): the G-V4 lifecycle boundary (cancellation, deadlines, DNS
// pinning, stop isolation and the 8-slot host substitute), r26 http.batch fan-out, the MVP-1 §2.2.1 batch timeout and 8-slot
// accounting, and V12-1 body pacing and batch admission. Synthetic data and loopback listeners only; no model, no container.

const temp = useTempCleanup({ before: () => { vi.useRealTimers(); fileBoundary.wait = undefined; scripted.open = undefined; }, after: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- G-V4 trusted HTTP lifecycle boundary

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
/** Real listener; `host` and `port` stay explicit for the dual-stack (127.0.0.1 + ::1 on one port) regression. */
const listen = (server: Server | TcpServer, port = 0, host = '127.0.0.1') => listenOn(temp, server, { port, host });
async function root() { return temp.tempDir('g-v4-lifecycle-'); }

// C §7.2 boundary substitute ONLY: production C/RPC does not call this fixture.
// It registers before adapter startup; trusted identity never comes from args.
class HostBoundary {
  private stoppedRuns = new Set<string>();
  private stoppedSessions = new Set<string>();
  active = new Map<string, { run: string; sessionID: string; controller: AbortController }>();
  results: { callID: string; result: string }[] = [];
  private sequence = 0;
  async request(tools: ReturnType<typeof createHttpTools>, args: Record<string, unknown>,
    run = 'r1', sessionID = 's1', deadline = Date.now() + 5000) {
    if (this.stoppedRuns.has(run) || this.stoppedSessions.has(`${run}/${sessionID}`)) return 'stopped';
    if (this.active.size >= 8) return 'capacity';
    const callID = `call-${++this.sequence}`;
    const controller = new AbortController();
    this.active.set(callID, { run, sessionID, controller });
    const result = await outcome(tools.request(args, { run, sessionID, callID, signal: controller.signal, deadline }));
    this.results.push({ callID, result }); // preserve terminal outcome BEFORE releasing quota
    if (result !== 'cleanup_unknown') this.active.delete(callID); // unknown resources stay reserved for host reconciliation
    return result;
  }
  stopSession(run: string, sessionID: string) {
    this.stoppedSessions.add(`${run}/${sessionID}`);
    for (const op of this.active.values()) if (op.run === run && op.sessionID === sessionID) op.controller.abort();
  }
  stopRun(run: string) {
    this.stoppedRuns.add(run);
    for (const op of this.active.values()) if (op.run === run) op.controller.abort();
  }
}
async function tools(target: string, resolve?: (host: string) => Promise<string[]>) {
  return createHttpTools({ target, jar: new CookieJar(), workDir: await root(), resolve });
}

// Removing AbortSignal handling makes these requests connect after stop, or leaves active slots.
describe('G-V4 trusted HTTP lifecycle boundary', () => {
  it('DNS cancellation settles before release; both authorized and outside servers receive zero connections', async () => {
    let allowed = 0, outside = 0;
    const a = await listen(createServer((_q, r) => r.end('a')).on('connection', () => allowed++));
    await listen(createServer((_q, r) => r.end('b')).on('connection', () => outside++));
    const gate = deferred<string[]>();
    const host = new HostBoundary();
    const adapter = await tools(`http://fixture.test:${a}`, () => gate.promise);
    const pending = host.request(adapter, { url: `http://fixture.test:${a}` });
    host.stopSession('r1', 's1');
    let settled = false;
    pending.then(() => { settled = true; });
    await new Promise<void>(r => setImmediate(r));
    const beforeRelease = { settled, active: host.active.size };
    gate.resolve(['127.0.0.1']);
    const result = await pending;
    expect({ result, beforeRelease, allowed, outside, results: host.results.length })
      .toEqual({ result: 'cancelled', beforeRelease: { settled: true, active: 0 }, allowed: 0, outside: 0, results: 1 });
  });

  it('host deadline expires while DNS waits; released DNS cannot open a socket', async () => {
    let connections = 0;
    const port = await listen(createServer((_q, r) => r.end()).on('connection', () => connections++));
    const gate = deferred<string[]>();
    const host = new HostBoundary();
    const adapter = await tools(`http://fixture.test:${port}`, () => gate.promise);
    vi.useFakeTimers();
    const pending = host.request(adapter, { url: `http://fixture.test:${port}`, timeout_ms: 1000 }, 'r1', 's1', Date.now() + 10);
    await vi.advanceTimersByTimeAsync(10);
    const beforeRelease = host.active.size;
    gate.resolve(['127.0.0.1']);
    vi.useRealTimers();
    expect({ result: await pending, beforeRelease, connections }).toEqual({ result: 'timeout', beforeRelease: 0, connections: 0 });
  });

  it('cancels during TLS connection handshake and closes the real socket', async () => {
    const connected = deferred();
    const closed = deferred();
    const port = await listen(createTcpServer(socket => {
      connected.resolve(); socket.on('close', () => closed.resolve()); socket.resume();
    }));
    const host = new HostBoundary();
    const adapter = await tools(`https://127.0.0.1:${port}`);
    const pending = host.request(adapter, { url: `https://127.0.0.1:${port}` });
    await connected.promise;
    host.stopSession('r1', 's1');
    const result = await pending;
    await closed.promise;
    expect({ result, active: host.active.size }).toEqual({ result: 'cancelled', active: 0 });
  });

  it('cancels body reading, destroys the socket, records once and frees capacity', async () => {
    const reading = deferred(); const closed = deferred();
    const port = await listen(createServer((_q, res) => {
      res.writeHead(200); res.write('partial'); reading.resolve(); res.on('close', () => closed.resolve());
    }));
    const host = new HostBoundary(); const adapter = await tools(`http://127.0.0.1:${port}`);
    const pending = host.request(adapter, { url: `http://127.0.0.1:${port}` });
    await reading.promise; host.stopRun('r1');
    const result = await pending; await closed.promise;
    expect({ result, active: host.active.size, records: host.results.length }).toEqual({ result: 'cancelled', active: 0, records: 1 });
  });

  it('cancels while resolving a redirect and never starts the next hop', async () => {
    let requests = 0;
    const port = await listen(createServer((_q, res) => { requests++; res.writeHead(302, { location: '/next' }); res.end(); }));
    const second = deferred(); const gate = deferred<string[]>(); let count = 0;
    const adapter = await tools(`http://fixture.test:${port}`, async () => {
      if (++count === 1) return ['127.0.0.1']; second.resolve(); return gate.promise;
    });
    const host = new HostBoundary();
    const pending = host.request(adapter, { url: `http://fixture.test:${port}`, follow_redirects: true });
    await second.promise; host.stopSession('r1', 's1');
    // Await actual request/socket teardown before releasing DNS, rather than assuming one event-loop turn.
    const result = await pending;
    const activeBeforeRelease = host.active.size; gate.resolve(['127.0.0.1']);
    expect({ result, activeBeforeRelease, requests }).toEqual({ result: 'cancelled', activeBeforeRelease: 0, requests: 1 });
  });

  it('keeps one deadline across redirects instead of restarting timeout on each hop', async () => {
    const reached = deferred(); const allowRedirect = deferred(); const reading = deferred();
    const port = await listen(createServer((q, res) => {
      if (q.url === '/start') { reached.resolve(); void allowRedirect.promise.then(() => { res.writeHead(302, { location: '/body' }); res.end(); }); }
      else { res.writeHead(200); res.write('waiting'); reading.resolve(); }
    }));
    const host = new HostBoundary(); const adapter = await tools(`http://127.0.0.1:${port}`);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = host.request(adapter, { url: `http://127.0.0.1:${port}/start`, follow_redirects: true, timeout_ms: 100 });
    await reached.promise; await vi.advanceTimersByTimeAsync(70); allowRedirect.resolve();
    await reading.promise; await vi.advanceTimersByTimeAsync(30);
    expect({ result: await pending, active: host.active.size }).toEqual({ result: 'timeout', active: 0 });
  });

  it('pins a real socket to verified A and never connects to B after DNS changes', async () => {
    let a = 0, b = 0; const local: string[] = [];
    const port = await listen(createServer((q, r) => { local.push(q.socket.localAddress!); r.end('A'); }).on('connection', () => a++));
    await listen(createServer((_q, r) => r.end('B')).on('connection', () => b++), port, '::1');
    let answer = '127.0.0.1'; let calls = 0;
    const adapter = await tools(`http://fixture.test:${port}`, async () => { calls++; const verified = answer; answer = '::1'; return [verified]; });
    const host = new HostBoundary();
    expect({ result: await host.request(adapter, { url: `http://fixture.test:${port}` }), a, b, local, calls })
      .toEqual({ result: 'ok', a: 1, b: 0, local: ['127.0.0.1'], calls: 1 });
  });

  it('isolates session and run stop; refuses stopped sessions before DNS and releases 8 slots', async () => {
    let connections = 0;
    const port = await listen(createServer((_q, r) => r.end('ok')).on('connection', () => connections++));
    const gate = deferred<string[]>(); const adapter = await tools(`http://fixture.test:${port}`, () => gate.promise);
    const host = new HostBoundary();
    const first = host.request(adapter, { url: `http://fixture.test:${port}` }, 'r1', 's1');
    const second = host.request(adapter, { url: `http://fixture.test:${port}` }, 'r1', 's2');
    const third = host.request(adapter, { url: `http://fixture.test:${port}` }, 'r2', 's1');
    const rest = Array.from({ length: 5 }, () => host.request(adapter, { url: `http://fixture.test:${port}` }, 'r1', 's1'));
    expect(await host.request(adapter, { url: `http://fixture.test:${port}` })).toBe('capacity');
    host.stopSession('r1', 's1');
    await new Promise<void>(r => setImmediate(r));
    const afterSession = host.active.size;
    expect(await host.request(adapter, { url: `http://fixture.test:${port}` })).toBe('stopped');
    host.stopRun('r1');
    await new Promise<void>(r => setImmediate(r));
    const afterRun = host.active.size;
    gate.resolve(['127.0.0.1']);
    expect({ first: await first, second: await second, third: await third, rest: await Promise.all(rest), afterSession, afterRun, active: host.active.size, connections, records: host.results.length })
      .toEqual({ first: 'cancelled', second: 'cancelled', third: 'ok', rest: Array(5).fill('cancelled'), afterSession: 2, afterRun: 1, active: 0, connections: 1, records: 8 });
    // A different active run can register and complete again after quota release.
    expect(await host.request(adapter, { url: `http://fixture.test:${port}` }, 'r2', 's2')).toBe('ok');
  });

  it.each(['cancel', 'timeout'] as const)('bounds blocked persistence cleanup on %s and retains unknown reservation', async mode => {
    const writing = deferred(); const gate = deferred();
    fileBoundary.wait = () => { writing.resolve(); return gate.promise; };
    const port = await listen(createServer((_q, res) => res.end('complete body')));
    const dir = await root();
    const adapter = createHttpTools({ target: `http://127.0.0.1:${port}`, jar: new CookieJar(), workDir: dir });
    const host = new HostBoundary();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let settled = false;
    const pending = host.request(adapter, { url: `http://127.0.0.1:${port}`, timeout_ms: 100 })
      .then(result => { settled = true; return result; });
    await writing.promise;
    if (mode === 'cancel') host.stopRun('r1');
    else await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1000); // bounded cleanup grace, never extra network execution time
    const settledBeforeRelease = settled;
    gate.resolve();
    const result = await pending;
    await new Promise<void>(r => setImmediate(r));
    const files = await readdir(join(dir, 'http'));
    expect({ result, settledBeforeRelease, reserved: host.active.size, records: host.results.length, files })
      .toEqual({ result: 'cleanup_unknown', settledBeforeRelease: true, reserved: 1, records: 1, files: [] });
  });

});

// 宿主端的名額帳在 `tools.ts`：這裡經由真實 run 驗證，不靠上面的測試替身保留名額。
describe('真實工具接線的 cleanup_unknown', () => {
  it.each(['general', 'paced'] as const)('%s 請求回收未確認時名額留在本題，下一個同類請求被拒，run 記清理失敗', async kind => {
    let hits = 0;
    const server = await listenHttp(temp, (_q, res) => { hits++; res.end('ok'); });
    const stuck = deferred();
    temp.register(() => stuck.resolve());
    fileBoundary.wait = path => path.includes('/http/') ? stuck.promise : undefined;
    const held = kind === 'general' ? 8 : 1;
    const request = (i: number) => ({ name: 'ctf_http_request', id: `r${i}`, arguments: {
      url: `${server.origin}/in`, timeout_ms: 300,
      ...(kind === 'paced' ? { method: 'POST', body: 'x'.repeat(64), body_pacing: { chunk_bytes: 32, interval_ms: 100 } } : {})
    } });
    const fixture = await batchFixture(temp, {
      ids: ['a'], profile: { deployment: { mode: 'local-docker' } }, budget: { allowHttpBodyPacing: true },
      entry: () => ({ target: { protocol: 'http', url: `${server.origin}/` } }),
      reply: request_ => {
        const done = calledTools(request_).length;
        if (!done) return { toolCalls: Array.from({ length: held }, (_, i) => request(i)) };
        return done === held ? { toolCalls: [request(held)] } : { text: '停止' };
      }
    });
    const result = await launch({ ...fixture.options, experience: 'isolated', runId: 'held' });
    expect(result).toMatchObject({ code: 1, status: 'failed' });
    const view = RunView.open(result.runDir!);
    expect(String((view.tool(`r${held}`).delivered as { content: unknown }).content)).toContain(kind === 'general' ? 'denied: http limit' : 'denied: http body pacing concurrency');
    expect(view.stop().problems).toContain(`http cleanup: ${held} request(s) not confirmed closed`);
    expect(hits).toBe(held);
  }, 30_000);
});

// ---------------------------------------------------------------- r26 http.batch

/** Raw TCP endpoint: records when request bytes arrive and leaves every reply to the test. */
async function rawTarget(onData: (socket: Socket, received: Buffer) => void = () => {}) {
  const arrivals: Array<{ at: number; bytes: number }> = [];
  let received = Buffer.alloc(0), connections = 0;
  const server = createTcpServer(socket => {
    connections++;
    socket.on('error', () => {});
    socket.on('data', chunk => { received = Buffer.concat([received, chunk]); arrivals.push({ at: Date.now(), bytes: chunk.length }); onData(socket, received); });
  });
  const port = await listenOn(temp, server);
  const body = () => { const at = received.indexOf('\r\n\r\n'); return at < 0 ? Buffer.alloc(0) : received.subarray(at + 4); };
  return { url: `http://127.0.0.1:${port}`, arrivals, body, head: () => received.toString('latin1').split('\r\n\r\n')[0]!, connections: () => connections };
}
const reply = (socket: Socket, status = '200 OK', body = 'ok') => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);

function httpClient(target: string) {
  const tools = createHttpTools({ target, jar: new CookieJar(), workDir: temp.tempDir('v12-') });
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
    const tools = createHttpTools({ target: url, jar: new CookieJar(), workDir: temp.tempDir('v12-'), resolve: resolver });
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
