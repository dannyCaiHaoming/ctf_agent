import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Two pass-through fault seams, each inert until one case sets it and reset after every case (V17 §4 mock scope):
// http-lifecycle replaces only the filesystem wait of `writeFile`; V12-1 scripts `http.request` for backpressure cases.
const fileBoundary = vi.hoisted(() => ({ wait: undefined as undefined | (() => Promise<void>) }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    if (fileBoundary.wait) await fileBoundary.wait();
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

import { ControlService, MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE, MAX_ACTIVE_PACED_HTTP_PER_RUN } from '../../apps/launcher/src/control-service.js';
import {
  CookieJar, createHttpTools, HttpRefused, parseBodyPacing, MAX_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS,
  MAX_BODY_PACING_INTERVAL_MS, MIN_BODY_PACING_CHUNK_BYTES, MIN_BODY_PACING_INTERVAL_MS
} from '../../apps/launcher/src/http-tools.js';
import { summarizeToolArgs } from '../../apps/launcher/src/progress-ledger.js';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { acceptsArgs, nestedShape } from './helpers/pi-contract-harness.js';
import { descriptionViews } from './helpers/tool-description-views.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createBoundHostFixture, type BoundHostOptions } from './helpers/native-dispatch-fixture.js';
import { createControlFixture, listenHttp, listenOn, createMvp1Control } from './helpers/http-and-callback-harness.js';
import { deferred, sleep } from './helpers/async-utils.js';
import { messageOf } from './helpers/control-service-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';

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

// ---------------------------------------------------------------- r26 http.batch

const server = async (handler: RequestListener) => (await listenHttp(temp, handler)).origin;

async function batchFixture(target: string) {
  const { service: c, dispatchSync } = createControlFixture(temp, {
    runId: 'run-batch', store: false, dispatchTranscript: true, expiresInMs: 60000,
    budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, allowHttpBatch: true },
    challenges: [{ id: 'X', target }]
  });
  const bind = (id: string, role: 'domain-solver' | 'engineer') => dispatchSync(id, role, 'X');
  await bind('a', 'domain-solver');
  return { c, bind };
}

async function batch(c: ControlService, sessionID: string, requests: object[], callID = 'batch-1', timeoutMs = 5000) {
  const args = { requests, timeout_ms: timeoutMs };
  await c.handle(sessionID, 'tool.before', { tool: 'ctf_http_batch', callID, args });
  return c.handle(sessionID, 'tool.execute', { tool: 'http.batch', args, callID }) as Promise<{ durationMs: number; results: Array<{ ok: boolean; status?: number; error?: string }> }>;
}

describe('r26 http.batch fan-out', () => {
  it('creates all requests before awaiting any response so the target observes overlap', async () => {
    let started = 0;
    let release!: () => void;
    const bothArrived = new Promise<void>(resolve => { release = resolve; });
    const target = await server((_req, res) => {
      started += 1;
      if (started === 2) release();
      void bothArrived.then(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
    });
    const { c } = await batchFixture(target);
    const result = await batch(c, 'a', [{ url: `${target}/one` }, { url: `${target}/two` }]);
    expect(result.results.map(r => r.ok && r.status)).toEqual([200, 200]);
    expect(started).toBe(2);
    expect(c.httpLedgerSnapshot().challenges[0]).toMatchObject({ calls: { registered: 1, results: { completed: 1 } }, hops: { started: 2, responded: 2 } });
  });

  it('keeps other items running when one item is out of scope', async () => {
    const target = await server((_req, res) => { res.writeHead(200); res.end('ok'); });
    const other = await server((_req, res) => { res.writeHead(200); res.end('nope'); });
    const { c } = await batchFixture(target);
    const result = await batch(c, 'a', [{ url: `${target}/ok` }, { url: `${other}/outside` }]);
    expect(result.results[0]).toMatchObject({ ok: true, status: 200 });
    expect(result.results[1]).toMatchObject({ ok: false, error: 'scope' });
  });

  it('refuses a batch from a role without http permission and keeps the single-request path unchanged', async () => {
    const target = await server((_req, res) => { res.writeHead(200); res.end('ok'); });
    const { c, bind } = await batchFixture(target);
    await bind('eng1', 'engineer');
    await expect(batch(c, 'eng1', [{ url: `${target}/a` }, { url: `${target}/b` }])).rejects.toThrow('tool not permitted');
    const single = await c.handle('a', 'tool.execute', { tool: 'http.request', args: { url: `${target}/single` }, callID: 'single-1' });
    expect(single).toMatchObject({ status: 200 });
  });

  it('r27: refuses a case-duplicate or mixed-case forbidden header per item and keeps valid items with their header case', async () => {
    const seen: Array<{ url: string; raw: string[] }> = [];
    const target = await server((req, res) => { seen.push({ url: req.url ?? '/', raw: [...req.rawHeaders] }); res.writeHead(200); res.end('ok'); });
    const { c } = await batchFixture(target);
    const result = await batch(c, 'a', [
      { url: `${target}/dup`, headers: { Authorization: '1', authorization: '2' } },
      { url: `${target}/forbidden`, headers: { 'Transfer-Encoding': 'chunked' } },
      { url: `${target}/ok`, headers: { 'X-Custom-Mixed': 'v', Authorization: 'Bearer t' } }
    ]);
    expect(result.results[0]).toMatchObject({ ok: false, error: 'header' });
    expect(result.results[1]).toMatchObject({ ok: false, error: 'header' });
    expect(result.results[2]).toMatchObject({ ok: true, status: 200 });
    expect(seen.map(s => s.url)).toEqual(['/ok']);
    const names = seen[0]!.raw.filter((_v, i) => i % 2 === 0);
    expect(names).toEqual(expect.arrayContaining(['X-Custom-Mixed', 'Authorization']));
    expect(names).not.toContain('x-custom-mixed');
  });
});
// ---------------------------------------------------------------- http.batch settled failure counts

describe('http.batch settled failure counts', () => {
  /** A `/reset` path drops the connection before any response; every other path answers 200. */
  const resetting: RequestListener = (req, res) => {
    if (req.url?.startsWith('/reset')) { req.socket.resetAndDestroy(); return; }
    res.writeHead(200); res.end('ok');
  };
  const none = { connectionReset: 0, timeout: 0, cancelled: 0, other: 0 };

  it.each<[string, string[], Array<number | string>, Record<string, number>]>([
    ['every item reset', ['/reset-1', '/reset-2'], ['connection reset', 'connection reset'], { total: 2, ok: 0, failed: 2, ...none, connectionReset: 2 }],
    ['partial success', ['/a', '/reset', '/b'], [200, 'connection reset', 200], { total: 3, ok: 2, failed: 1, ...none, connectionReset: 1 }]
  ])('%s: the call still completes and the counts reach the audit and the projection', async (_name, paths, results, expected) => {
    const target = await server(resetting);
    const { c } = await batchFixture(target);
    const reply = await batch(c, 'a', paths.map(path => ({ url: `${target}${path}` })));
    expect(reply.results.map(r => r.status ?? r.error)).toEqual(results);
    const settled = c.audit.filter(a => a.op === 'tool.settled').at(-1)!;
    expect(settled.detail).toMatchObject({ tool: 'http.batch', result: 'completed', httpBatch: expected });
    const event = projectAudit(c.audit, 'run-batch').find(e => e.seq === settled.seq)!;
    expect(event.facts).toMatchObject({ tool: 'http.batch', result: 'completed', httpBatch: expected });
    expect(JSON.stringify(event)).not.toContain(target);
  });

  it('a failed single http.request reaches the projection as closed transport diagnostics', async () => {
    const target = await server(resetting);
    const { c } = await batchFixture(target);
    await expect(c.handle('a', 'tool.execute', { tool: 'http.request', args: { url: `${target}/reset` }, callID: 'one' })).rejects.toThrow('connection reset');
    const failure = c.audit.find(a => a.op === 'tool.execute' && !a.allow)!;
    const event = projectAudit(c.audit, 'run-batch').find(e => e.seq === failure.seq)!;
    expect(event.facts).toEqual({ tool: 'http.request', callID: 'one', denialCategory: 'transport',
      transport: { phase: expect.any(String), durationMs: expect.any(Number), bytesReceived: 0 } });
    expect(JSON.stringify(event)).not.toContain(target);
  });
});
// ---------------------------------------------------------------- V27 §3.3.5 http.batch settled experiments

describe('V27 §3.3.5: an http.batch timeout counts as an experiment only after an HTTP attempt started', () => {
  const HANG = () => new Promise<string[]>(() => {}), OK = async () => ['127.0.0.1'];
  /** Nothing listens on this loopback address, so a started connection is refused. */
  const REFUSED = async () => ['127.0.0.2'];
  /** `lookups` answers the DNS queries in order (item order, then redirect hops); the last one repeats. */
  async function setup(lookups: Array<() => Promise<string[]>>, handler: RequestListener, budget: object = {}) {
    const { port } = await listenHttp(temp, handler);
    const target = `http://fixture.test:${port}`;
    let n = 0;
    const { service: c, dispatchSync } = createControlFixture(temp, { runId: 'run-batch-exp', store: false, dispatchTranscript: true, expiresInMs: 60_000,
      budget: { maxModelCalls: 50, maxObservableTokens: 10_000, maxToolJobs: 20, allowHttpBatch: true, ...budget }, challenges: [{ id: 'X', target }],
      createHttpTools: options => createHttpTools({ ...options, resolve: () => lookups[Math.min(n++, lookups.length - 1)]!() }) });
    await dispatchSync('a', 'domain-solver', 'X');
    const send = async (paths: string[], timeoutMs = 150) => (await batch(c, 'a', paths.map(path => ({ url: `${target}${path}`, follow_redirects: true })), 'b1', timeoutMs)).results.map(r => r.status ?? r.error);
    const facts = () => ({ experiments: internalsOf(c).settledExperiments.length, hops: c.httpLedgerSnapshot().challenges[0]!.hops });
    return { c, target, send, facts };
  }
  const answer: RequestListener = (req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/redirect') { res.writeHead(302, { location: '/next' }); res.end(); return; }
    res.writeHead(200); res.end('ok');
  };

  it.each<[string, Array<() => Promise<string[]>>, string[], Array<number | string>, number, number]>([
    ['every item still in DNS: none', [HANG], ['/a', '/b'], ['timeout', 'timeout'], 0, 0],
    ['one started item without a response: one', [OK, HANG], ['/hang', '/b'], ['timeout', 'timeout'], 1, 1],
    ['one answer beside an unsent item: one', [OK, HANG], ['/a', '/b'], [200, 'timeout'], 1, 1],
    ['a refused connection beside an unsent item: none', [REFUSED, HANG], ['/a', '/b'], ['connection refused', 'timeout'], 1, 0],
    ['a redirect whose second hop is still in DNS keeps the started fact: one', [OK, HANG], ['/redirect', '/b'], ['timeout', 'timeout'], 1, 1]
  ])('%s', async (_label, lookups, paths, results, started, experiments) => {
    const f = await setup(lookups, answer);
    expect(await f.send(paths)).toEqual(results);
    // The original onHop side effect (the hop ledger) sees every started hop as before.
    expect(f.facts()).toMatchObject({ experiments, hops: { started } });
    expect(JSON.stringify([f.c.resourceSnapshot(), f.c.audit])).not.toContain('opStarted');
  });

  it('every hop refused at admission: none, and the refusals are still recorded', async () => {
    const f = await setup([OK], answer, { httpBurst: 1, httpRatePerSecond: 0.001 });
    await f.c.handle('a', 'tool.execute', { tool: 'http.request', args: { url: `${f.target}/a` }, callID: 'one' });
    expect(f.facts().experiments).toBe(1);
    expect(await f.send(['/a', '/b'])).toEqual(['http rate', 'http rate']);
    expect(f.facts()).toMatchObject({ experiments: 1, hops: { started: 1 } });
  });

  it('a started batch that is cancelled: none', async () => {
    const arrived = deferred();
    const f = await setup([OK], () => arrived.resolve());
    const rpc = new AbortController();
    const pending = f.c.handle('a', 'tool.execute', { tool: 'http.batch', args: { requests: [{ url: `${f.target}/a` }, { url: `${f.target}/b` }], timeout_ms: 5000 }, callID: 'b1' }, rpc.signal);
    await arrived.promise;
    rpc.abort();
    await pending.catch(() => undefined);
    await vi.waitFor(() => expect(f.c.audit.filter(a => a.op === 'tool.settled').map(a => (a.detail as { result: string }).result)).toEqual(['cancelled']));
    expect(f.facts().experiments).toBe(0);
  });
});
// ---------------------------------------------------------------- MVP-1 §2.2.1 http.batch timeout and 8-slot accounting

const mvp1Control = (target: string) => createMvp1Control(temp, target);

describe('MVP-1 §2.2.1: http.batch timeout pass-through & concurrency slots', () => {
  it('passes configured timeout_ms (>15s) to adapter.request and cancels timed-out items cleanly under shared batch budget', async () => {
    const server = await listenHttp(temp, (req, res) => {
      if (req.url === '/slow') {
        const timer = setTimeout(() => { if (!res.writableEnded) { res.writeHead(200); res.end('late'); } }, 400);
        req.once('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('fast');
    });
    const { service, dispatch, callTool } = await mvp1Control(server.origin);
    await dispatch('solver-1', 'domain-solver', 'X');

    // Warm up the lazy session HTTP adapter so we can inspect exact timeout pass-through without a 16s real wait.
    await callTool('solver-1', 'http.request', { url: `${server.origin}/fast` });
    const adapter = internalsOf(service).http.get('solver-1') as ReturnType<typeof createHttpTools>;
    const spy = vi.spyOn(adapter, 'request');

    const before = Date.now();
    const res25s = await callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/one` }, { url: `${server.origin}/two` }],
      timeout_ms: 25_000
    });
    expect(res25s.results).toHaveLength(2);
    expect(res25s.results.every((r: any) => r.ok === true && r.status === 200)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const [forwardedArgs, op] of spy.mock.calls) {
      expect(forwardedArgs.timeout_ms).toBe(25_000);
      expect(op.deadline).toBeGreaterThanOrEqual(before + 24_000);
    }

    spy.mockRestore();

    // Shared batch deadline still aborts slow items while fast items complete.
    const timed = await callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/fast` }, { url: `${server.origin}/slow` }],
      timeout_ms: 120
    });
    expect(timed.results[0]).toMatchObject({ ok: true, status: 200, preview: 'fast' });
    expect(timed.results[1]).toEqual({ ok: false, error: 'timeout' });
  });

  it('counts batchSize httpSlots against the per-challenge 8-slot limit and restores slots on completion', async () => {
    const releasers: Array<() => void> = [];
    let arrived = 0;
    let waitFor8!: () => void;
    const all8Arrived = new Promise<void>(r => { waitFor8 = r; });

    const server = await listenHttp(temp, (req, res) => {
      if (req.url?.startsWith('/hold')) {
        arrived++;
        if (arrived === 8) waitFor8();
        const done = () => {
          if (!res.writableEnded) { res.writeHead(200); res.end('ok'); }
        };
        releasers.push(done);
        req.once('close', done);
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const { dispatch, callTool } = await mvp1Control(server.origin);
    await dispatch('solver-1', 'domain-solver', 'X');

    const batch8 = callTool('solver-1', 'http.batch', {
      requests: Array.from({ length: 8 }, (_, i) => ({ url: `${server.origin}/hold/${i}` })),
      timeout_ms: 5000
    }, 'b8');
    await all8Arrived;

    await expect(callTool('solver-1', 'http.request', { url: `${server.origin}/extra` }, 'single-over'))
      .rejects.toThrow('denied: http limit');
    await expect(callTool('solver-1', 'http.batch', {
      requests: [{ url: `${server.origin}/e1` }, { url: `${server.origin}/e2` }]
    }, 'batch-over')).rejects.toThrow('denied: http limit');

    while (releasers.length) releasers.pop()!();
    const res8 = await batch8;
    expect(res8.results.every((r: any) => r.ok === true)).toBe(true);

    // Recovered after batch settled; now verify partial 6 + 2 = 8 slot accounting.
    await expect(callTool('solver-1', 'http.request', { url: `${server.origin}/ok` }, 'single-after'))
      .resolves.toMatchObject({ status: 200 });

    arrived = 0;
    let waitFor6b!: () => void;
    let waitFor8b!: () => void;
    const all6Arrived = new Promise<void>(r => { waitFor6b = r; });
    const all8Arrived2 = new Promise<void>(r => { waitFor8b = r; });
    const server2 = await listenHttp(temp, (req, res) => {
      arrived++;
      if (arrived === 6) waitFor6b();
      if (arrived === 8) waitFor8b();
      const done = () => { if (!res.writableEnded) { res.writeHead(200); res.end('held'); } };
      releasers.push(done);
      req.once('close', done);
    });
    const f2 = await mvp1Control(server2.origin);
    await f2.dispatch('solver-2', 'domain-solver', 'X');
    const batch6 = f2.callTool('solver-2', 'http.batch', {
      requests: Array.from({ length: 6 }, (_, i) => ({ url: `${server2.origin}/b/${i}` })),
      timeout_ms: 5000
    }, 'b6');
    await all6Arrived;

    const r1 = f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s1`, timeout_ms: 5000 }, 's1');
    const r2 = f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s2`, timeout_ms: 5000 }, 's2');
    await all8Arrived2;

    await expect(f2.callTool('solver-2', 'http.request', { url: `${server2.origin}/s3` }, 's3'))
      .rejects.toThrow('denied: http limit');
    await expect(f2.callTool('solver-2', 'http.batch', {
      requests: [{ url: `${server2.origin}/s4` }, { url: `${server2.origin}/s5` }]
    }, 'b2-over')).rejects.toThrow('denied: http limit');

    while (releasers.length) releasers.pop()!();
    const [b6Res, r1Res, r2Res] = await Promise.all([batch6, r1, r2]);
    expect(b6Res.results).toHaveLength(6);
    expect(r1Res).toMatchObject({ status: 200 });
    expect(r2Res).toMatchObject({ status: 200 });
  });
});
// ---------------------------------------------------------------- V12-1 body pacing and batch admission

const SECRET = 'synthetic-v12-secret-0123456789';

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
async function httpTarget(handler: RequestListener = (req, res) => { req.resume(); req.on('end', () => res.end('ok')); }) {
  let requests = 0;
  const port = await listenOn(temp, createServer((req, res) => { requests++; handler(req, res); }));
  return { url: `http://127.0.0.1:${port}`, requests: () => requests };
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

/** Sessions are bound directly; each solver has one running execution. */
const hostFixture = (options: BoundHostOptions = {}) => createBoundHostFixture(temp, SECRET, options);

describe('V12-1 admission: opt-in, deployment, concurrency, batch', () => {
  const PACED = { method: 'POST', body: 'ABCDefgh', body_pacing: { chunk_bytes: 4, interval_ms: 100 } };
  const allow = { allowHttpBodyPacing: true };

  it.each<[string, BoundHostOptions]>([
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
    internalsOf(f.service).http.set('solver-X', { request });
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED }))).toBe('denied: cleanup_unknown');
    expect(f.resources()).toMatchObject([{ paced: true, state: 'unknown', result: 'cleanup_unknown' }]);
    expect(await messageOf(f.call('solver-X', 'http.request', { url: target.url, ...PACED }))).toBe('denied: http body pacing concurrency');
    expect(request).toHaveBeenCalledTimes(1);
    // It also counts against the run limit: one more challenge fits, a third does not.
    internalsOf(f.service).http.set('solver-Y', { request });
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
    const { description } = descriptionViews();
    const batch = { description: description('http.batch') };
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

  it('checks HTTP slot capacity before timeout validation and registration', async () => {
    const f = hostFixture();
    const batch = (count: number) => f.call('solver-X', 'http.batch', { requests: Array.from({ length: count }, () => ({ url: 'http://127.0.0.1/' })), timeout_ms: 0 });
    expect(await messageOf(batch(9))).toBe('denied: http limit');
    expect(await messageOf(batch(8))).toBe('denied: tool timeout');
    expect(f.service.resourceSnapshot()).toEqual([]);
    expect(f.service.audit.filter(a => a.op === 'tool.registered')).toEqual([]);
    expect(f.service.httpLedgerSnapshot().challenges.find(c => c.challengeId === 'X')?.calls)
      .toEqual({ registered: 0, deniedBeforeRegistration: { 'http limit': 1 }, results: {}, unsettled: 0 });
  });

  it('the ledger summary keeps safe integers only', () => {
    const pacing = (body_pacing: unknown) => summarizeToolArgs('http.request', { url: 'http://127.0.0.1/', body: 'x', body_pacing }, [SECRET]).summary.bodyPacing;
    expect(pacing({ chunk_bytes: 4, interval_ms: 100 })).toEqual({ chunkBytes: 4, intervalMs: 100 });
    for (const bad of [SECRET, null, [1, 2], { chunk_bytes: SECRET, interval_ms: 1.5 }, { chunk_bytes: Number.POSITIVE_INFINITY }]) expect(pacing(bad)).toEqual({ chunkBytes: null, intervalMs: null });
    expect(summarizeToolArgs('http.request', { url: 'http://127.0.0.1/' }).summary).not.toHaveProperty('bodyPacing');
  });

  it('the plugin offers a strict body_pacing on http.request only, with the host bounds', () => {
    const { description } = descriptionViews();
    const ok = (value: unknown) => acceptsArgs('http.request', { url: 'http://127.0.0.1/', ...(value === undefined ? {} : { body_pacing: value }) });
    expect(ok(undefined)).toBe(true);
    for (const c of [MIN_BODY_PACING_CHUNK_BYTES, MAX_BODY_PACING_CHUNK_BYTES]) for (const i of [MIN_BODY_PACING_INTERVAL_MS, MAX_BODY_PACING_INTERVAL_MS]) expect(ok({ chunk_bytes: c, interval_ms: i })).toBe(true);
    for (const bad of [{ chunk_bytes: 0, interval_ms: 100 }, { chunk_bytes: MAX_BODY_PACING_CHUNK_BYTES + 1, interval_ms: 100 }, { chunk_bytes: 1, interval_ms: MIN_BODY_PACING_INTERVAL_MS - 1 },
      { chunk_bytes: 1, interval_ms: MAX_BODY_PACING_INTERVAL_MS + 1 }, { chunk_bytes: 1 }, { chunk_bytes: 1, interval_ms: 100, extra: 1 }]) expect(ok(bad)).toBe(false);
    expect(nestedShape('http.request', ['body_pacing'])).toMatchObject({ keys: ['chunk_bytes', 'interval_ms'], required: ['chunk_bytes', 'interval_ms'], keepsUnknown: false });
    expect(Buffer.byteLength(description('http.request'), 'utf8')).toBe(492);
    expect(nestedShape('http.batch', ['requests', '[]']).keys).not.toContain('body_pacing');
    expect(description('http.batch')).not.toContain('body_pacing');
  });
});
