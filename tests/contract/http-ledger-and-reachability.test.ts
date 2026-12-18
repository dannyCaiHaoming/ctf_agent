// Run-level HTTP accounting and target reachability (V17-P3): G design §5.6 / §4.6 accounting of what http.request actually sent to
// each challenge target, and the G §4.7 target-unreachable judgement (injected clock and probe) through the judge itself and the
// control service. Synthetic data and loopback listeners only; no model, no container.
//
// Mock scope: the three file-level mocks below (HTTP request, DNS lookup, fs mkdir) delegate to the real modules unless a stub is
// set. Stubs are set only inside "HTTP accounting without sockets" (its beforeEach and cases) and cleared by that block's
// afterEach, so the ledger socket cases and every reachability case run against the real modules, as they did in their own files.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, validateHeaderName, validateHeaderValue, type IncomingHttpHeaders, type RequestOptions, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { HttpLedger, HTTP_LEDGER_MAX_TIMES, type HttpLedgerChallenge } from '../../apps/launcher/src/http-ledger.js';
import { CookieJar, createHttpTools, MAX_REDIRECTS } from '../../apps/launcher/src/http-tools.js';
import { ControlService, DEFAULT_HTTP_LIMITS, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { TargetReachability, type ReachabilityProbe, type ReachabilityProbeResult, type TargetReachabilityChange } from '../../apps/launcher/src/target-reachability.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createControlFixture, listenOn, shutdown } from './helpers/http-and-callback-harness.js';

const stubs = vi.hoisted(() => ({
  request: undefined as ((url: URL, options: RequestOptions, respond: (response: EventEmitter) => void) => EventEmitter) | undefined,
  dns: undefined as (() => Promise<{ address: string; family: number }[]>) | undefined,
  beforeMkdir: undefined as ((path: string) => Promise<void> | undefined) | undefined
}));
vi.mock('node:http', async original => {
  const http = await original<typeof import('node:http')>();
  return { ...http, request: (url: URL, options: RequestOptions, respond: (response: EventEmitter) => void) =>
    stubs.request ? stubs.request(url, options, respond) : http.request(url, options, respond) };
});
vi.mock('node:dns/promises', async original => {
  const dns = await original<typeof import('node:dns/promises')>();
  return { ...dns, lookup: (host: string, options: { all: true; verbatim: boolean }) =>
    stubs.dns ? stubs.dns() : dns.lookup(host, options) };
});
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
    const held = stubs.beforeMkdir?.(String(args[0]));
    if (held) await held;
    return fs.mkdir(...args);
  } };
});

const temp = useTempCleanup();

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function serve(handler: (path: string, res: ServerResponse) => void): Promise<{ origin: string; requests: () => number }> {
  let requests = 0;
  const port = await listenOn(temp, createServer((req, res) => { requests++; handler(req.url ?? '/', res); }));
  return { origin: `http://127.0.0.1:${port}`, requests: () => requests };
}

describe('HttpLedger', () => {
  it('counts calls, hops, unresolved hops and peaks per challenge', () => {
    let now = 1_000_000;
    const ledger = new HttpLedger(() => now, null, () => now);
    ledger.registered('A', 'http://127.0.0.1:8080/x');
    ledger.registered('A');
    ledger.denied('A', 'http limit');
    for (let i = 0; i < 5; i++) { ledger.hopStarted('A'); now += 100; }   // 5 hops inside 500 ms
    now += 2000;
    ledger.hopStarted('A');                                                // 6th, alone in its second
    for (let i = 0; i < 5; i++) ledger.hopResponded('A');
    ledger.settled('A', 'completed');
    const snap = ledger.snapshot();
    expect(snap.limits).toBeNull();
    const a = snap.challenges[0]!;
    expect(a.origin).toBe('http://127.0.0.1:8080');
    expect(a.calls).toEqual({ registered: 2, deniedBeforeRegistration: { 'http limit': 1 }, results: { completed: 1 }, unsettled: 1 });
    expect(a.hops).toEqual({ started: 6, responded: 5, unresolved: 1, rejected: {} });
    expect(a.peaks).toEqual({ perSecond: 5, perMinute: 6, basis: 'all_hops' });
    expect(snap.totals).toEqual({ registered: 2, hopsStarted: 6, hopsResponded: 5, hopsUnresolved: 1, hopsRejected: 0 });
  });

  it('uses monotonic windows and retains the first and last hop wall timestamps across clock changes', () => {
    let monotonic = 0;
    let wall = 1_000_000;
    const ledger = new HttpLedger(() => wall, null, () => monotonic);
    ledger.hopStarted('A');
    monotonic = 999; wall = 2_000_000; ledger.hopStarted('A');
    monotonic = 1000; wall = 3_000_000; ledger.hopStarted('A');
    monotonic = 60_000; wall = 500_000; ledger.hopStarted('A');
    const a = ledger.snapshot().challenges[0]!;
    expect(a.peaks).toEqual({ perSecond: 2, perMinute: 3, basis: 'all_hops' });
    expect(a.firstHopAt).toBe(new Date(1_000_000).toISOString());
    expect(a.lastHopAt).toBe(new Date(500_000).toISOString());
  });

  it('keeps counting past the time cap and says the peaks cover only the first hops', () => {
    let now = 0;
    const ledger = new HttpLedger(() => now, null, () => Math.min(now, HTTP_LEDGER_MAX_TIMES) * 60_000);
    for (; now < HTTP_LEDGER_MAX_TIMES + 3; now++) ledger.hopStarted('B');
    const b = ledger.snapshot().challenges[0]!;
    expect(b.hops.started).toBe(HTTP_LEDGER_MAX_TIMES + 3);
    expect(b.peaks).toEqual({ perSecond: 1, perMinute: 1, basis: 'first_hops_only' });
    expect(b.lastHopAt).toBe(new Date(HTTP_LEDGER_MAX_TIMES + 2).toISOString());
  });
});

describe('http adapter hop events', () => {
  async function hops(target: string, args: Record<string, unknown>) {
    const events: string[] = [];
    const adapter = createHttpTools({ target, jar: new CookieJar(), workDir: temp.tempDir('http-ledger-') });
    const outcome = await adapter.request(args, { run: 'r', sessionID: 's', callID: 'c', signal: new AbortController().signal,
      deadline: Date.now() + 10000, onHop: e => events.push(e) }).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
    return { outcome, started: events.filter(e => e === 'started').length, responded: events.filter(e => e === 'responded').length };
  }

  it('reports each followed in-scope hop, and never an out-of-scope redirect', async () => {
    const other = await serve((_p, res) => res.end('outside'));
    const target = await serve((path, res) => {
      if (path === '/hop') { res.writeHead(302, { location: '/end' }); res.end(); return; }
      if (path === '/out') { res.writeHead(302, { location: `${other.origin}/x` }); res.end(); return; }
      res.end('ok');
    });
    expect(await hops(target.origin, { url: `${target.origin}/plain` })).toEqual({ outcome: 'ok', started: 1, responded: 1 });
    expect(await hops(target.origin, { url: `${target.origin}/hop`, follow_redirects: true })).toEqual({ outcome: 'ok', started: 2, responded: 2 });
    expect(await hops(target.origin, { url: `${target.origin}/out`, follow_redirects: true })).toEqual({ outcome: 'ok', started: 1, responded: 1 });
    expect(other.requests()).toBe(0);
  });

  it('leaves a hop unresolved when the response never completes', async () => {
    const target = await serve((_p, res) => { res.writeHead(200); res.write('partial'); /* never ends */ });
    expect(await hops(target.origin, { url: `${target.origin}/slow`, timeout_ms: 300 })).toEqual({ outcome: 'timeout', started: 1, responded: 0 });
  });
});

type HttpBudget = Pick<RunBudget, 'httpRatePerSecond' | 'httpBurst' | 'maxHttpHops'>;

async function fixture(target: string | string[], limits: HttpBudget = {}, httpMonotonicNow?: () => number) {
  const { service, dispatch, execute: exec } = createControlFixture(temp, {
    runId: 'http-ledger', store: false, expiresInMs: 60000, httpMonotonicNow,
    budget: { maxModelCalls: 100, maxObservableTokens: 100000, ...limits },
    challenges: (typeof target === 'string' ? [target] : target).map((url, index) => ({ id: ['X', 'Y', 'Z'][index]!, target: url }))
  });
  const bind = (sid: string, challenge: string) => dispatch(sid, 'domain-solver', challenge);
  await bind('solver', 'X');
  return { service, exec, bind };
}

describe('control service writes the ledger', () => {

  it('counts completed calls, the concurrency refusal and every hop', async () => {
    const held: ServerResponse[] = [];
    const target = await serve((path, res) => { if (path === '/hold') held.push(res); else res.end('ok'); });
    const { service, exec } = await fixture(target.origin);
    await exec('solver', 'http.request', { url: `${target.origin}/a` });
    const pending = Array.from({ length: 8 }, () => exec('solver', 'http.request', { url: `${target.origin}/hold` }));
    while (held.length < 8) await new Promise(r => setTimeout(r, 10));
    await expect(exec('solver', 'http.request', { url: `${target.origin}/b` })).rejects.toThrow('http limit');
    for (const res of held) res.end('released');
    await Promise.all(pending);
    const x = service.httpLedgerSnapshot().challenges.find(c => c.challengeId === 'X')!;
    expect(x.origin).toBe(target.origin);
    expect(x.calls).toEqual({ registered: 9, deniedBeforeRegistration: { 'http limit': 1 }, results: { completed: 9 }, unsettled: 0 });
    expect(x.hops).toEqual({ started: 9, responded: 9, unresolved: 0, rejected: {} });
    expect(target.requests()).toBe(9);
    expect(service.httpLedgerSnapshot().limits).toEqual(DEFAULT_HTTP_LIMITS);
  });
});

describe('G §4.6 shared HTTP limits', () => {
  it('explains an unsent rate-limited hop after a redirect was already sent', async () => {
    const target = await serve((_p, res) => { res.writeHead(302, { location: '/next' }); res.end(); });
    const { service, exec } = await fixture(target.origin, { httpBurst: 1 }, () => 0);
    await expect(exec('solver', 'http.request', { url: target.origin, follow_redirects: true })).rejects.toHaveProperty('message',
      'denied: http rate. the per-target rate limit refused this HTTP hop before it was sent. Earlier hops may already have been sent.');
    expect(target.requests()).toBe(1);
    expect(service.httpLedgerSnapshot().challenges[0]?.hops).toEqual({ started: 1, responded: 1, unresolved: 0, rejected: { 'http rate': 1 } });
  });

  it('excludes unrequested out-of-scope and over-limit redirects from the ledger', async () => {
    const outside = await serve((_path, res) => res.end('outside'));
    const target = await serve((path, res) => {
      res.writeHead(302, { location: path === '/outside' ? outside.origin + '/' : '/loop' });
      res.end();
    });
    const { service, exec } = await fixture(target.origin);
    const request = (path: string) => exec('solver', 'http.request', { url: target.origin + path, follow_redirects: true });
    await expect(request('/outside')).resolves.toMatchObject({ redirectChain: expect.arrayContaining([{ origin: outside.origin, path: '/', status: null, stopped: 'out_of_scope' }]) });
    expect(service.httpLedgerSnapshot().challenges[0]?.hops).toEqual({ started: 1, responded: 1, unresolved: 0, rejected: {} });
    await expect(request('/loop')).resolves.toMatchObject({ redirectChain: expect.arrayContaining([{ origin: target.origin, path: '/loop', status: null, stopped: 'hop_limit' }]) });
    expect(service.httpLedgerSnapshot().challenges[0]?.hops).toEqual({ started: MAX_REDIRECTS + 2, responded: MAX_REDIRECTS + 2, unresolved: 0, rejected: {} });
    expect(target.requests()).toBe(MAX_REDIRECTS + 2);
    expect(outside.requests()).toBe(0);
  });

  it('counts every redirect hop toward the run total and stops mid-chain without sending', async () => {
    const target = await serve((path, res) => {
      const n = Number(path.slice(1)) || 0;
      if (n < 5) { res.writeHead(302, { location: `/${n + 1}` }); res.end(); } else res.end('end');
    });
    const { service, exec } = await fixture(target.origin, { maxHttpHops: 3 });
    await expect(exec('solver', 'http.request', { url: `${target.origin}/0`, follow_redirects: true })).rejects.toThrow('denied: http run total');
    expect(target.requests()).toBe(3);
    await expect(exec('solver', 'http.request', { url: `${target.origin}/5` })).rejects.toHaveProperty('message',
      'denied: http run total. this run has used up its total of HTTP hops to targets. No further hop can be sent.');
    expect(target.requests()).toBe(3);
    const snap = service.httpLedgerSnapshot();
    const x = snap.challenges[0]!;
    expect(x.calls).toEqual({ registered: 1, deniedBeforeRegistration: { 'http run total': 1 }, results: { 'http run total': 1 }, unsettled: 0 });
    expect(x.hops).toEqual({ started: 3, responded: 3, unresolved: 0, rejected: { 'http run total': 1 } });
    expect(snap.limits).toEqual({ ...DEFAULT_HTTP_LIMITS, maxHopsPerRun: 3 });
  });
});

describe('HTTP accounting without sockets', () => {
  const target = 'http://127.0.0.1:9';
  const opened = vi.fn();
  const lookupResult = [{ address: '127.0.0.1', family: 4 }];
  const challenge = (service: ControlService, id = 'X'): HttpLedgerChallenge =>
    service.httpLedgerSnapshot().challenges.find(c => c.challengeId === id)!;

  beforeEach(() => {
    opened.mockClear();
    stubs.dns = async () => lookupResult;
    stubs.request = (url, options, respond) => {
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        validateHeaderName(name);
        if (typeof value === 'string') validateHeaderValue(name, value);
      }
      opened(url.origin);
      let closed = false;
      const req = Object.assign(new EventEmitter(), {
        end: () => queueMicrotask(() => {
          if (closed) return;
          if (url.pathname === '/connection-error') {
            req.emit('error', new Error('synthetic connection failure'));
            return;
          }
          const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} as IncomingHttpHeaders });
          respond(res);
          res.emit('data', Buffer.from('ok'));
          res.emit('end');
        }),
        destroy: () => { if (!closed) { closed = true; req.emit('close'); } }
      });
      return req;
    };
  });
  afterEach(() => {
    stubs.request = undefined;
    stubs.dns = undefined;
    stubs.beforeMkdir = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects invalid header names before attempting to create a request or consuming either limit', async () => {
    const { service, exec } = await fixture(target, { httpBurst: 1, maxHttpHops: 1 }, () => 0);
    for (const name of ['bad name', '', 'bad:name', 'bad\n', 'x-K']) {
      await expect(exec('solver', 'http.request', { url: target, headers: { [name]: 'value' } })).rejects.toThrow('denied: header');
    }
    expect(opened).not.toHaveBeenCalled();
    expect(challenge(service).hops).toEqual({ started: 0, responded: 0, unresolved: 0, rejected: {} });
    await expect(exec('solver', 'http.request', { url: target, headers: { 'X-test_1!': 'value' } })).resolves.toMatchObject({ status: 200 });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('refunds both limits on synchronous construction failure before the request is created', async () => {
    const { service, exec } = await fixture(target, { httpBurst: 1, maxHttpHops: 1 }, () => 0);
    await expect(exec('solver', 'http.request', { url: target, headers: { 'x-fixture': '☃' } })).rejects.toThrow('denied: network');
    expect(challenge(service).hops).toEqual({ started: 0, responded: 0, unresolved: 0, rejected: {} });
    expect(challenge(service).calls.results).toEqual({ network: 1 });
    await expect(exec('solver', 'http.request', { url: target })).resolves.toMatchObject({ status: 200 });
    expect(challenge(service).hops).toEqual({ started: 1, responded: 1, unresolved: 0, rejected: {} });
  });

  it('keeps the hop charged when the created request fails to connect', async () => {
    const { service, exec } = await fixture(target, { maxHttpHops: 1 });
    await expect(exec('solver', 'http.request', { url: target + '/connection-error' })).rejects.toThrow('denied: network');
    expect(challenge(service).hops).toEqual({ started: 1, responded: 0, unresolved: 1, rejected: {} });
    await expect(exec('solver', 'http.request', { url: target })).rejects.toThrow('denied: http run total');
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('refills at one token, clamps at burst and ignores wall clock jumps', async () => {
    let monotonic = 0;
    const wallStart = Date.now();
    const wall = vi.spyOn(Date, 'now').mockReturnValue(wallStart);
    const { service, exec } = await fixture(target, { httpRatePerSecond: 2, httpBurst: 2 }, () => monotonic);
    const send = () => exec('solver', 'http.request', { url: target });
    await send();
    await send();
    wall.mockReturnValue(wallStart + 10_000);
    await expect(send()).rejects.toThrow('denied: http rate');
    monotonic = 499;
    wall.mockReturnValue(wallStart - 10_000);
    await expect(send()).rejects.toThrow('denied: http rate');
    monotonic = 500;
    await send();
    await expect(send()).rejects.toThrow('denied: http rate');
    monotonic = 100_000;
    await send();
    await send();
    await expect(send()).rejects.toThrow('denied: http rate');
    expect(opened).toHaveBeenCalledTimes(5);
    expect(challenge(service).hops).toEqual({ started: 5, responded: 5, unresolved: 0, rejected: { 'http rate': 4 } });
  });

  it('shares a normalized origin across challenges while leaving another origin its own burst', async () => {
    const first = 'http://shared.example.test';
    const second = 'HTTP://SHARED.example.test:80/fixture';
    const third = 'http://other.example.test';
    const { service, exec, bind } = await fixture([first, second, third], { httpBurst: 1 }, () => 0);
    await bind('shared', 'Y');
    await bind('other', 'Z');
    await exec('solver', 'http.request', { url: first });
    await expect(exec('shared', 'http.request', { url: second })).rejects.toThrow('denied: http rate');
    await exec('other', 'http.request', { url: third });
    expect(opened.mock.calls).toEqual([[first], [third]]);
    expect(challenge(service, 'Y')).toMatchObject({ origin: first, hops: { started: 0, rejected: { 'http rate': 1 } } });
  });

  it('charges one of two registered rivals the final hop and keeps unknown cleanup unsettled until confirmed', async () => {
    const host = 'http://shared.example.test';
    const { service, exec, bind } = await fixture([host, host], { maxHttpHops: 1 });
    await bind('unknown', 'Y');
    const preparing = gate();
    const resumePreparation = gate();
    const bothResolving = gate();
    const resumeDns = gate();
    let resolving = 0;
    stubs.beforeMkdir = path => {
      if (!path.endsWith('/work/unknown')) return;
      preparing.resolve();
      return resumePreparation.promise;
    };
    stubs.dns = async () => {
      if (++resolving === 2) bothResolving.resolve();
      await resumeDns.promise;
      return lookupResult;
    };
    const send = (session = 'solver') => exec(session, 'http.request', { url: host });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const unknown = send('unknown').catch(error => error);
    try {
      await preparing.promise;
      const revoked = service.revoke('unknown');
      await vi.advanceTimersByTimeAsync(4000);
      await revoked;
      expect(challenge(service, 'Y').calls).toEqual({ registered: 1, deniedBeforeRegistration: {}, results: {}, unsettled: 1 });
      expect(service.resourceSnapshot()).toMatchObject([{ state: 'unknown', result: 'cleanup_unknown' }]);

      const rivals = Promise.allSettled([send(), send()]);
      await bothResolving.promise;
      expect(challenge(service).calls).toMatchObject({ registered: 2, unsettled: 2 });
      resumeDns.resolve();
      expect((await rivals).map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(opened).toHaveBeenCalledTimes(1);
      const resources = service.resourceSnapshot();
      await expect(send()).rejects.toThrow('denied: http run total');
      expect(service.resourceSnapshot()).toEqual(resources);
      expect(challenge(service).calls).toEqual({ registered: 2, deniedBeforeRegistration: { 'http run total': 1 }, results: { completed: 1, 'http run total': 1 }, unsettled: 0 });
      expect(challenge(service).hops).toEqual({ started: 1, responded: 1, unresolved: 0, rejected: { 'http run total': 1 } });
      expect(challenge(service, 'Y').calls.unsettled).toBe(1);
    } finally {
      resumeDns.resolve();
      resumePreparation.resolve();
      expect(await unknown).toHaveProperty('message', 'denied: cancelled');
    }
    expect(service.resourceSnapshot().find(r => r.sessionID === 'unknown')).toMatchObject({ state: 'settled', result: 'cancelled' });
    expect(service.resourceSnapshot().every(r => r.state === 'settled')).toBe(true);
    expect(challenge(service, 'Y').calls).toEqual({ registered: 1, deniedBeforeRegistration: {}, results: { cancelled: 1 }, unsettled: 0 });
    expect(challenge(service, 'Y').hops).toEqual({ started: 0, responded: 0, unresolved: 0, rejected: {} });
  });

  it('cancels during DNS without creating a hop or continuing after resolution', async () => {
    const host = 'http://dns.example.test';
    const { service, exec } = await fixture(host);
    const resolving = gate();
    const addresses = gate<typeof lookupResult>();
    stubs.dns = () => { resolving.resolve(); return addresses.promise; };
    const work = exec('solver', 'http.request', { url: host }).catch(error => error);
    await resolving.promise;
    try {
      await service.revoke('solver');
      expect(await work).toHaveProperty('message', 'denied: cancelled');
    } finally { addresses.resolve(lookupResult); }
    await Promise.resolve();
    expect(opened).not.toHaveBeenCalled();
    expect(challenge(service).hops).toEqual({ started: 0, responded: 0, unresolved: 0, rejected: {} });
    expect(challenge(service).calls).toMatchObject({ results: { cancelled: 1 }, unsettled: 0 });
  });
});

describe('release profile HTTP limit fields', () => {
  it('requires finite positive rates, positive safe integer counts and known budget fields', async () => {
    const base = JSON.parse(await readFile('config/release-profile.m1-opencode.example.json', 'utf8'));
    const path = join(temp.tempDir('http-ledger-profile-'), 'profile.json');
    const load = async (budget: Record<string, unknown>) => {
      await writeFile(path, JSON.stringify({ ...base, budget: { ...base.budget, ...budget } }).replace('"overflow"', '1e999'));
      return loadReleaseProfile(path);
    };
    const valid = { httpRatePerSecond: 0.5, httpBurst: Number.MAX_SAFE_INTEGER, maxHttpHops: Number.MAX_SAFE_INTEGER };
    await expect(load(valid)).resolves.toMatchObject({ budget: valid });
    for (const [key, values] of Object.entries({
      httpRatePerSecond: [0, -0.5, '1', 'overflow', null],
      httpBurst: [0, 2.5, Number.MAX_SAFE_INTEGER + 1, null],
      maxHttpHops: [-1, 0.5, '10', Number.MAX_SAFE_INTEGER + 1]
    })) {
      for (const value of values) await expect(load({ [key]: value })).rejects.toThrow(`invalid budget.${key}`);
    }
    await expect(load({ maxHttpHop: 1 })).rejects.toThrow('unknown budget field maxHttpHop');
  });

  it('declares the same HTTP limits in the JSON schema', async () => {
    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    const count = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
    expect(schema.properties.budget).toMatchObject({ additionalProperties: false, properties: {
      httpRatePerSecond: { type: 'number', exclusiveMinimum: 0, maximum: Number.MAX_VALUE },
      httpBurst: count, maxHttpHops: count
    } });
  });

  it('validates the same HTTP bounds when constructing ControlService directly', async () => {
    const target = 'http://127.0.0.1:9';
    const valid = { httpRatePerSecond: 0.5, httpBurst: Number.MAX_SAFE_INTEGER, maxHttpHops: Number.MAX_SAFE_INTEGER };
    const { service } = await fixture(target, valid);
    expect(service.httpLedgerSnapshot().limits).toEqual({ perSecond: 0.5, burst: valid.httpBurst, maxHopsPerRun: valid.maxHttpHops });
    const cases: [keyof HttpBudget, string, unknown[]][] = [
      ['httpRatePerSecond', 'perSecond', [0, -1, NaN, Infinity, '0.5', null]],
      ['httpBurst', 'burst', [0, 1.5, Number.MAX_SAFE_INTEGER + 1, null]],
      ['maxHttpHops', 'maxHopsPerRun', [0, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, null]]
    ];
    for (const [key, limit, values] of cases) {
      for (const value of values) {
        const outcome = await fixture(target, { [key]: value }).then(() => 'accepted', (error: Error) => error.message);
        expect(outcome).toBe(`invalid http limit ${limit}`);
      }
    }
  });
});

// ---------------------------------------------------------------- G §4.7 target reachability judgement (no sockets)

const ORIGIN = 'http://target.test:8080';
const MINUTE = 60_000;

function setup(options: { refusals?: number; spanMs?: number } = {}) {
  let now = 1_000_000;
  const changes: TargetReachabilityChange[] = [];
  const probes: Array<{ host: string; port: number; timeoutMs: number; settle: (result: ReachabilityProbeResult) => void; fail: () => void }> = [];
  const judge = new TargetReachability({
    refusals: options.refusals ?? 10, spanMs: options.spanMs ?? 5 * MINUTE, now: () => now,
    probe: (host, port, timeoutMs) => new Promise((settle, fail) => { probes.push({ host, port, timeoutMs, settle, fail: () => fail(new Error('probe failed')) }); }),
    onChange: change => changes.push(change)
  });
  const refuse = (challenge = 'X', source = 'solver') => judge.refused(challenge, { origin: ORIGIN, address: '10.0.0.7', port: 8080, probeTimeoutMs: 3000, source });
  const advance = (ms: number) => { now += ms; };
  const settled = () => new Promise<void>(done => setImmediate(done));
  return { judge, changes, probes, refuse, advance, settled, now: () => now };
}

describe('G §4.7 target reachability judgement', () => {
  it('does not probe after 9 refusals however long they span', () => {
    const t = setup();
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    expect(t.judge.fact('X')).toBeUndefined();
  });

  it('does not probe at 10 refusals while the span is short, and probes once the span is long enough', () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(1000); }
    expect(t.probes).toHaveLength(0);
    t.advance(5 * MINUTE);
    t.refuse();
    expect(t.probes).toHaveLength(1);
    expect(t.probes[0]).toMatchObject({ host: '10.0.0.7', port: 8080, timeoutMs: 3000 });
  });

  it('establishes the fact when the probe cannot connect', async () => {
    const t = setup();
    const first = t.now();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false, error: 'ECONNREFUSED' });
    await t.settled();
    const fact = { kind: 'target.unreachable', origin: ORIGIN, firstSeenAt: first, count: 10, confirmedAt: t.now() };
    expect(t.judge.fact('X')).toEqual(fact);
    expect(t.changes).toEqual([{ state: 'established', challengeId: 'X', fact, source: 'solver' }]);
    expect(t.judge.snapshot()).toEqual({ X: { origin: ORIGIN, firstSeenAt: first, count: 10, confirmedAt: t.now(), clearedAt: null, active: true } });
  });

  it('resets the count and states no fact when the probe connects', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    t.probes[0]!.settle({ reachable: true });
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
    // the count starts again from zero: nine more refusals do not reach the threshold
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
  });

  it('lets any response reset the count and clear an established fact, once', async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) { t.refuse(); t.advance(MINUTE); }
    t.judge.responded('X', 'solver');
    for (let i = 0; i < 9; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    const established = t.judge.fact('X')!;
    expect(established).toBeDefined();
    t.advance(MINUTE);
    t.judge.responded('X', 'other-session');
    t.judge.responded('X', 'other-session');
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes.map(c => c.state)).toEqual(['established', 'cleared']);
    expect(t.changes[1]).toEqual({ state: 'cleared', challengeId: 'X', fact: established, clearedAt: t.now(), source: 'other-session' });
    expect(t.judge.snapshot().X).toMatchObject({ clearedAt: t.now(), active: false, count: established.count });
  });

  it('ignores a probe verdict that arrives after a response', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    t.judge.responded('X', 'solver');
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
  });

  it('runs one probe at a time and keeps the established fact stable under further refusals', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) { t.refuse(); t.advance(MINUTE); }
    for (let i = 0; i < 5; i++) t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    const fact = t.judge.fact('X');
    for (let i = 0; i < 20; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(1);
    expect(t.judge.fact('X')).toBe(fact);
    expect(t.changes).toHaveLength(1);
  });

  it('gives no verdict when the probe itself fails, and asks again on the next refusal', async () => {
    const t = setup({ refusals: 2, spanMs: MINUTE });
    t.refuse(); t.advance(MINUTE); t.refuse();
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.fail();
    await t.settled();
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.changes).toEqual([]);
    t.refuse();
    expect(t.probes).toHaveLength(2);
  });

  it('does nothing when the threshold is 0', () => {
    const t = setup({ refusals: 0 });
    for (let i = 0; i < 50; i++) { t.refuse(); t.advance(MINUTE); }
    expect(t.probes).toHaveLength(0);
    expect(t.judge.fact('X')).toBeUndefined();
    expect(t.judge.snapshot()).toEqual({});
  });

  it('keeps challenges apart', async () => {
    const t = setup({ refusals: 2, spanMs: MINUTE });
    t.refuse('X'); t.advance(MINUTE); t.refuse('X'); t.refuse('Y');
    expect(t.probes).toHaveLength(1);
    t.probes[0]!.settle({ reachable: false });
    await t.settled();
    expect(t.judge.fact('X')).toBeDefined();
    expect(t.judge.fact('Y')).toBeUndefined();
    t.judge.responded('Y', 'solver');
    expect(t.judge.fact('X')).toBeDefined();
  });
});

// ---------------------------------------------------------------- G §4.7 target unreachable through the control service

async function listen(port = 0) {
  const server = createServer((_q, res) => res.end('ok'));
  return { server, port: await listenOn(temp, server, { port }) };
}

async function unreachableFixture(target: string, budget: Record<string, number> = {}, probe?: ReachabilityProbe | 'real') {
  const clock = { now: Date.now() };
  const probes: Array<{ host: string; port: number; timeoutMs: number }> = [];
  const { service, dispatch, execute: exec } = createControlFixture(temp, {
    runId: 'unreachable', store: {}, expiresInMs: 3_600_000, context: { index: 'summary', workbook: true },
    budget: { maxModelCalls: 1000, maxObservableTokens: 1e9, ...budget },
    challenges: [{ id: 'X', target }],
    targetClock: () => clock.now,
    // a recheck takes some real time, so the refusal that triggers it is returned before the fact exists
    ...(probe === 'real' ? {} : { targetProbe: probe ?? (async (host, probePort, timeoutMs) => {
      probes.push({ host, port: probePort, timeoutMs }); await new Promise(r => setTimeout(r, 20)); return { reachable: false, error: 'ECONNREFUSED' }; }) })
  });
  await dispatch('solver', 'domain-solver', 'X');
  let message = 0;
  const coordinator = async (visibleVersion?: string) => {
    const reply = await service.handle('root', 'context.prepare', { messageID: `m${++message}`, placement: 'chat.message', ...(visibleVersion ? { visibleVersion } : {}) }) as { text?: string; version: string; unchanged?: true };
    return { ...reply, payload: reply.text ? JSON.parse(reply.text.slice(reply.text.indexOf('\n') + 1)) : undefined };
  };
  return { service, exec, clock, probes, coordinator };
}

const unreachableRecords = (service: ControlService) => service.audit.filter(r => r.op === 'target.unreachable');
const settle = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

describe('G §4.7 target unreachable through the control service', () => {
  it('establishes the fact after 10 refusals over 5 minutes plus a failed recheck, then clears it on a response', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock, probes, coordinator } = await unreachableFixture(origin);
    await exec('solver', 'http.request', { url: origin + '/' });
    const before = await coordinator();
    expect(before.payload.workbook.challenges[0]).not.toHaveProperty('target_unreachable');
    await shutdown(live.server);

    const refused = () => expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', 'denied: connection refused');
    const firstSeenAt = clock.now;
    for (let i = 0; i < 9; i++) { await refused(); clock.now += 40_000; }
    expect(probes).toEqual([]);
    expect(unreachableRecords(service)).toEqual([]);
    await refused(); // the 10th refusal, 360 s after the first
    await settle(() => unreachableRecords(service).length > 0);
    expect(probes).toEqual([{ host: '127.0.0.1', port: live.port, timeoutMs: 3000 }]);
    const [established] = unreachableRecords(service);
    expect(established).toMatchObject({ allow: true, sessionID: 'solver', challengeId: 'X',
      detail: { state: 'established', challenge: 'X', origin, count: 10, firstSeenAt, confirmedAt: clock.now } });
    expect(service.targetUnreachableSnapshot()).toEqual({ X: { origin, firstSeenAt, count: 10, confirmedAt: clock.now, clearedAt: null, active: true } });

    // the Coordinator header carries the fact once, as a header change
    const during = await coordinator(before.version);
    expect(during.payload).toMatchObject({ mode: 'delta', base_version: before.version, workbook: { challenges: [{ challenge: 'X',
      target_unreachable: { origin, first_seen_at: new Date(firstSeenAt).toISOString(), count: 10, confirmed_at: new Date(clock.now).toISOString() } }] } });
    expect(await coordinator(during.version)).toMatchObject({ unchanged: true, version: during.version });

    // later refusals carry the hand-back hint; the audit keeps the bare reason
    const hint = `denied: connection refused. the target port has refused connections since ${new Date(firstSeenAt).toISOString()}; hand back to the Coordinator.`;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', hint);
    expect(service.audit.filter(r => !r.allow && r.reason === 'denied: connection refused').length).toBeGreaterThan(10);
    expect(unreachableRecords(service)).toHaveLength(1);
    expect(probes).toHaveLength(1);

    // the port listens again: the first response clears the fact
    clock.now += 60_000;
    const again = await listen(live.port);
    expect(again.port).toBe(live.port);
    await expect(exec('solver', 'http.request', { url: origin + '/' })).resolves.toMatchObject({ status: 200 });
    const records = unreachableRecords(service);
    expect(records.map(r => (r.detail as { state: string }).state)).toEqual(['established', 'cleared']);
    expect(records[1]!.detail).toMatchObject({ state: 'cleared', origin, count: 10, firstSeenAt, clearedAt: clock.now });
    expect(service.targetUnreachableSnapshot()).toEqual({ X: { origin, firstSeenAt, count: 10, confirmedAt: expect.any(Number), clearedAt: clock.now, active: false } });
    const after = await coordinator(during.version);
    expect(after.payload.mode).toBe('delta');
    expect(after.payload.workbook.challenges).toHaveLength(1);
    expect(after.payload.workbook.challenges[0]).not.toHaveProperty('target_unreachable');
  });

  it('does not establish the fact when the recheck connects, and does not probe below the threshold or span', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const probes: number[] = [];
    const { service, exec, clock } = await unreachableFixture(origin, {}, async () => { probes.push(1); return { reachable: true }; });
    await shutdown(live.server);
    for (let i = 0; i < 12; i++) await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    expect(probes).toEqual([]); // 12 refusals but no time has passed
    clock.now += 301_000;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    await settle(() => probes.length > 0);
    expect(probes).toEqual([1]);
    expect(unreachableRecords(service)).toEqual([]);
    expect(service.targetUnreachableSnapshot()).toEqual({});
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toHaveProperty('message', 'denied: connection refused');
  });

  it('judges nothing when the threshold is 0, and leaves other transport results unclassified as unreachable', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock, probes } = await unreachableFixture(origin, { targetUnreachableRefusals: 0 });
    await shutdown(live.server);
    for (let i = 0; i < 15; i++) { await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused'); clock.now += 60_000; }
    expect(probes).toEqual([]);
    expect(unreachableRecords(service)).toEqual([]);
    expect(service.httpLedgerSnapshot().challenges[0]!.calls.results).toEqual({ 'connection refused': 15 });
  });

  it('rechecks with the real TCP connect by default', async () => {
    const live = await listen();
    const origin = `http://127.0.0.1:${live.port}`;
    const { service, exec, clock } = await unreachableFixture(origin, { targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1000 }, 'real');
    await shutdown(live.server);
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    clock.now += 2000;
    await expect(exec('solver', 'http.request', { url: origin + '/' })).rejects.toThrow('denied: connection refused');
    await settle(() => unreachableRecords(service).length > 0);
    expect(unreachableRecords(service)[0]!.detail).toMatchObject({ state: 'established', origin, count: 2 });
  });

  it('rejects invalid thresholds at construction', async () => {
    for (const [key, value] of [['targetUnreachableRefusals', -1], ['targetUnreachableRefusals', 1.5], ['targetUnreachableSpanMs', 0], ['targetUnreachableSpanMs', 2.5]] as const) {
      await expect(fixture('http://127.0.0.1:9', { [key]: value })).rejects.toThrow('invalid target unreachable');
    }
  });
});

describe('G §4.7 release profile fields', () => {
  it('accepts a non-negative integer threshold (0 turns it off) and a positive integer span, and rejects anything else', async () => {
    const base = JSON.parse(await readFile('config/release-profile.m1-opencode.example.json', 'utf8'));
    const path = join(temp.tempDir('target-unreachable-profile-'), 'profile.json');
    const load = async (budget: Record<string, unknown>) => {
      await writeFile(path, JSON.stringify({ ...base, budget: { ...base.budget, ...budget } }));
      return loadReleaseProfile(path);
    };
    await expect(load({})).resolves.toBeDefined();
    for (const valid of [{ targetUnreachableRefusals: 0 }, { targetUnreachableRefusals: 25, targetUnreachableSpanMs: 1 }, { targetUnreachableSpanMs: Number.MAX_SAFE_INTEGER }]) {
      await expect(load(valid)).resolves.toMatchObject({ budget: valid });
    }
    for (const [key, values] of Object.entries({
      targetUnreachableRefusals: [-1, 1.5, '10', null, Number.MAX_SAFE_INTEGER + 1],
      targetUnreachableSpanMs: [0, -1, 0.5, '300000', null]
    })) {
      for (const value of values) await expect(load({ [key]: value })).rejects.toThrow(`invalid budget.${key}`);
    }
  });

  it('declares the same fields in the JSON schema', async () => {
    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    expect(schema.properties.budget.properties).toMatchObject({
      targetUnreachableRefusals: { type: 'integer', minimum: 0 },
      targetUnreachableSpanMs: { type: 'integer', minimum: 1 }
    });
  });
});

describe('G §4.7 stop attribution', () => {
  const python = spawnSync('python3', ['--version']).status === 0;
  const ROOT = 'root';
  const base = [
    { seq: 1, at: 1000, sessionID: ROOT, role: 'coordinator', op: 'dispatch.register', allow: true, detail: { role: 'domain-solver' } },
    { seq: 2, at: 2000, sessionID: 'solver', role: 'domain-solver', challengeId: 'X', op: 'tool.settled', allow: true, detail: { result: 'connection refused' } }
  ];
  const fact = (seq: number, state: string, challenge = 'X') => ({ seq, at: seq * 1000, sessionID: 'solver', role: 'domain-solver', challengeId: challenge, op: 'target.unreachable', allow: true,
    detail: { state, challenge, origin: 'http://t', count: 10, firstSeenAt: 1, confirmedAt: 2 } });
  const stop = (seq: number) => ({ seq, at: seq * 1000, sessionID: ROOT, role: 'coordinator', op: 'progress.note', allow: true, detail: { route: 'stop_and_report' } });
  const attribution = (audit: unknown[]) => {
    const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('common', 'tests/manual/_candidate_common.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.stop_attribution(json.load(sys.stdin), 'root', None)))`;
    const run = spawnSync('python3', ['-I', '-c', code], { input: JSON.stringify(audit), encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  };

  it.skipIf(!python)('marks target_unreachable only when the fact still held at the final stop note', () => {
    expect(attribution([...base, fact(3, 'established'), stop(4)]).target_unreachable)
      .toEqual({ seq: 3, at: 3000, role: 'host', challenges: ['X'] });
    expect(attribution([...base, fact(3, 'established'), fact(4, 'cleared'), stop(5)]).target_unreachable).toBeNull();
    expect(attribution([...base, stop(3)]).target_unreachable).toBeNull();
    // a fact established after the note does not count, and no stop note means no attribution
    expect(attribution([...base, stop(3), fact(4, 'established')]).target_unreachable).toBeNull();
    expect(attribution([...base, fact(3, 'established')]).target_unreachable).toBeNull();
  });

  it.skipIf(!python)('keeps the host stop reasons unchanged and judges each challenge by its own last event', () => {
    const audit = [...base, fact(3, 'established', 'X'), fact(4, 'established', 'Y'), fact(5, 'cleared', 'X'), stop(6),
      { seq: 7, at: 7000, sessionID: ROOT, op: 'stop_marked', allow: true, detail: { reason: 'completed' } }];
    const result = attribution(audit);
    expect(result.target_unreachable).toEqual({ seq: 4, at: 4000, role: 'host', challenges: ['Y'] });
    expect(result.stop_marked).toEqual({ seq: 7, at: 7000, role: 'host', reason: 'completed' });
    expect(attribution([...base, stop(3), { seq: 4, at: 4000, sessionID: ROOT, op: 'stop_marked', allow: true, detail: { reason: 'target_unreachable' } }]).stop_marked)
      .toEqual({ seq: 4, at: 4000, role: 'host', reason: null });
  });
});
