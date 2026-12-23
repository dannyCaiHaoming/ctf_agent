import { describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CallbackManager,
  CallbackRefused,
  MAX_CALLBACKS_CREATED_PER_SESSION,
  MAX_CALLBACKS_PER_SESSION,
  RemoteHttpOastBackend,
  type CallbackBackend,
  type RawCallbackEvent
} from '../../apps/launcher/src/callback-tools.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createControlFixture, listenHttp, localCallbackBackend, realTempDir } from './helpers/http-and-callback-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Callback hardening and reclaim (V17-P3). Engineering hardening of the passive callback manager (synthetic data only, loopback
// servers only): host-owned body storage, redirect refusal on the self-hosted endpoint client, bind observability and split
// quotas; and r33: a fresh domain-solver dispatch closes the leftover open callbacks of ended, superseded domain-solver sessions
// of the same challenge, so they no longer hold the challenge active cap. No model, no container.

const temp = useTempCleanup({ before: () => { vi.useRealTimers(); } });
const tempDir = async (prefix: string) => realTempDir(temp, prefix);

/** Deterministic in-memory backend: scripted events, controllable create delay and close failures. */
class FakeBackend implements CallbackBackend {
  created = 0;
  closed: string[] = [];
  failClose = false;
  failCreate = false;
  createDelayMs = 0;
  events = new Map<string, RawCallbackEvent[]>();
  async createChannel() {
    if (this.createDelayMs) await new Promise(r => setTimeout(r, this.createDelayMs));
    if (this.failCreate) throw new CallbackRefused('callback backend');
    const token = `tok-${++this.created}`;
    this.events.set(token, []);
    return { token, url: `http://127.0.0.1:1/${token}`, host: '127.0.0.1', port: 1 };
  }
  async pollChannel(input: { token: string; cursor: number; limit: number }) {
    const events = (this.events.get(input.token) ?? []).filter(e => e.id > input.cursor).slice(0, input.limit);
    return { events, nextCursor: events.at(-1)?.id ?? input.cursor, totalEvents: events.length, droppedEvents: 0, closed: false };
  }
  async closeChannel(token: string) {
    if (this.failClose) throw new CallbackRefused('callback backend');
    this.closed.push(token);
    return { totalEvents: 0, droppedEvents: 0 };
  }
  async closeAll() { return { cleanupUnknown: false }; }
}

const allowed = { policy: 'allowed' as const, backend: 'local-listener' as const };
const signal = () => new AbortController().signal;
const event = (id: number, body: string): RawCallbackEvent =>
  ({ id, receivedAt: '2026-12-06T00:00:00.000Z', protocol: 'http', remoteAddress: '127.0.0.1', method: 'POST', path: '/x', headers: {}, body: Buffer.from(body), bodyTruncated: false });

describe('A1: callback bodies are written only to the host-owned callbacks directory', () => {
  it('ignores a symlink planted in work/ and stores bodies under callbacks/<channel>/<id>.bin', async () => {
    const base = await tempDir('cb-store-');
    const outside = join(base, 'outside');
    const work = join(base, 'work', 's');
    await mkdir(outside, { recursive: true });
    await mkdir(work, { recursive: true });
    // What a tool container could plant in its writable work/ mount.
    await symlink(outside, join(work, 'callbacks'));
    const backend = new FakeBackend();
    const manager = new CallbackManager({ config: allowed, backend });
    const callbacksDir = join(base, 'callbacks', 's');
    const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir };
    const created = await manager.create(binding, { protocol: 'http' });
    backend.events.set('tok-1', [event(1, 'synthetic-body')]);
    const polled = await manager.poll(binding, { channel: created.channel }, signal());
    expect(polled.events[0]!.bodyPath).toBe(`callbacks/${created.channel}/1.bin`);
    expect(await readFile(join(callbacksDir, created.channel, '1.bin'), 'utf8')).toBe('synthetic-body');
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses a symlinked callbacks root or channel directory, and replaces (never follows) a planted file link', async () => {
    const base = await tempDir('cb-link-');
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    const backend = new FakeBackend();
    const manager = new CallbackManager({ config: allowed, backend });

    // Root itself is a symlink.
    const linkedRoot = join(base, 'callbacks-link');
    await symlink(outside, linkedRoot);
    const b1 = { run: 'r', challengeId: 'c', sessionID: 's1', callbacksDir: linkedRoot };
    const c1 = await manager.create(b1, {});
    backend.events.set('tok-1', [event(1, 'one')]);
    await expect(manager.poll(b1, { channel: c1.channel }, signal())).rejects.toMatchObject({ code: 'callback storage' });

    // Channel directory is a symlink.
    const root2 = join(base, 'callbacks', 's2');
    const b2 = { run: 'r', challengeId: 'c', sessionID: 's2', callbacksDir: root2 };
    const c2 = await manager.create(b2, {});
    await mkdir(root2, { recursive: true });
    await symlink(outside, join(root2, c2.channel));
    backend.events.set('tok-2', [event(1, 'two')]);
    await expect(manager.poll(b2, { channel: c2.channel }, signal())).rejects.toMatchObject({ code: 'callback storage' });

    // A link at the final file name is replaced by the rename, the outside target stays untouched.
    const root3 = join(base, 'callbacks', 's3');
    const b3 = { run: 'r', challengeId: 'c', sessionID: 's3', callbacksDir: root3 };
    const c3 = await manager.create(b3, {});
    await mkdir(join(root3, c3.channel), { recursive: true });
    const victim = join(outside, 'victim.txt');
    await writeFile(victim, 'original');
    await symlink(victim, join(root3, c3.channel, '1.bin'));
    backend.events.set('tok-3', [event(1, 'three')]);
    const polled = await manager.poll(b3, { channel: c3.channel }, signal());
    expect(polled.events[0]!.bodyPath).toBe(`callbacks/${c3.channel}/1.bin`);
    expect(await readFile(victim, 'utf8')).toBe('original');
    expect(await readFile(join(root3, c3.channel, '1.bin'), 'utf8')).toBe('three');
    expect(await readdir(outside)).toEqual(['victim.txt']);
  });

  it('refuses create without a host callbacks directory', async () => {
    const manager = new CallbackManager({ config: allowed, backend: new FakeBackend() });
    await expect(manager.create({ run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: '' }, {})).rejects.toMatchObject({ code: 'callback unconfigured' });
  });
});

describe('A3: the self-hosted OAST client never follows redirects', () => {
  const listen = (handler: Parameters<typeof listenHttp>[1]) => listenHttp(temp, handler);

  it('rejects 302 on create, poll and close without contacting the redirect target', async () => {
    const seen: Array<{ url?: string; authorization?: string }> = [];
    const other = await listen((req, res) => { seen.push({ url: req.url, authorization: req.headers.authorization }); res.end('{}'); });
    const endpoint = await listen((_req, res) => { res.writeHead(302, { location: `${other.origin}/elsewhere` }); res.end(); });
    const backend = new RemoteHttpOastBackend({ endpointUrl: endpoint.origin, token: 'synthetic-bearer-0123456789' });
    await expect(backend.createChannel({ run: 'r', challengeId: 'c', sessionID: 's', protocol: 'http' })).rejects.toMatchObject({ code: 'callback backend' });
    await expect(backend.pollChannel({ token: 't', cursor: 0, limit: 1, waitMs: 0, signal: signal() })).rejects.toMatchObject({ code: 'callback backend' });
    await expect(backend.closeChannel('t')).rejects.toMatchObject({ code: 'callback backend' });
    expect(seen).toEqual([]);
  });

  it('keeps a channel tracked for closeAll() when its close fails', async () => {
    let failDelete = true;
    const deletes: string[] = [];
    const endpoint = await listen((req, res) => {
      if (req.method === 'POST') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'remote-1', host: '127.0.0.1', port: 9 })); return; }
      if (req.method === 'DELETE') { deletes.push(req.url ?? ''); res.statusCode = failDelete ? 500 : 200; res.end('{}'); return; }
      res.statusCode = 404; res.end();
    });
    const backend = new RemoteHttpOastBackend({ endpointUrl: endpoint.origin });
    await backend.createChannel({ run: 'r', challengeId: 'c', sessionID: 's', protocol: 'http' });
    await expect(backend.closeChannel('remote-1')).rejects.toMatchObject({ code: 'callback backend' });
    failDelete = false;
    await expect(backend.closeAll()).resolves.toEqual({ cleanupUnknown: false });
    expect(deletes).toEqual(['/channels/remote-1', '/channels/remote-1']);
  });
});

describe('A4: callbacks.json records the local listener bind', () => {
  it('reports bindHost and wildcardBind', () => {
    expect(new CallbackManager({ config: allowed }).snapshot()).toMatchObject({ bindHost: '127.0.0.1', wildcardBind: false });
    expect(new CallbackManager({ config: { ...allowed, bindHost: '0.0.0.0', advertiseHost: '192.0.2.10' }, backend: new FakeBackend() }).snapshot())
      .toMatchObject({ bindHost: '0.0.0.0', wildcardBind: true });
    expect(new CallbackManager({ config: { ...allowed, bindHost: '::' , advertiseHost: '192.0.2.10' }, backend: new FakeBackend() }).snapshot()).toMatchObject({ wildcardBind: true });
    expect(new CallbackManager({ config: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' }, backend: new FakeBackend() }).snapshot())
      .toMatchObject({ bindHost: null, wildcardBind: false });
    expect(new CallbackManager().snapshot()).toMatchObject({ policy: 'disabled', bindHost: null, wildcardBind: false,
      limits: { active: { session: 4, challenge: 8, run: 16 }, total: { session: 32, challenge: 64, run: 128 } } });
  });
});

describe('B: split active/cumulative callback quotas with reservations', () => {
  const setup = async () => {
    const dir = await tempDir('cb-quota-');
    const backend = new FakeBackend();
    const manager = new CallbackManager({ config: allowed, backend });
    const bind = (sessionID: string, challengeId = 'c') => ({ run: 'r', challengeId, sessionID, callbacksDir: join(dir, sessionID) });
    return { backend, manager, bind };
  };
  const refusal = async (p: Promise<unknown>) => {
    const error = await p.then(() => undefined, e => e as CallbackRefused);
    expect(error).toBeInstanceOf(CallbackRefused);
    return { code: error!.code, detail: error!.detail };
  };

  it('refuses with scope/kind codes and counters, frees an active slot only after a confirmed close', async () => {
    const { backend, manager, bind } = await setup();
    const channels = [];
    for (let i = 0; i < MAX_CALLBACKS_PER_SESSION; i++) channels.push(await manager.create(bind('s'), {}));
    expect(await refusal(manager.create(bind('s'), {}))).toEqual({ code: 'callback session active limit', detail: { scope: 'session', kind: 'active', count: 4, limit: 4 } });

    // A failed backend close keeps the slot.
    backend.failClose = true;
    await expect(manager.close(bind('s'), { channel: channels[0]!.channel })).rejects.toMatchObject({ code: 'callback backend' });
    expect((await refusal(manager.create(bind('s'), {}))).code).toBe('callback session active limit');
    expect(manager.snapshot().channels.filter(c => c.open)).toHaveLength(4);

    // A confirmed close frees it.
    backend.failClose = false;
    await expect(manager.close(bind('s'), { channel: channels[0]!.channel })).resolves.toMatchObject({ closed: true });
    await expect(manager.create(bind('s'), {})).resolves.toMatchObject({ protocol: 'http' });
  });

  it('counts the session scope of a quota snapshot for that session only', async () => {
    const { manager, bind } = await setup();
    for (const sessionID of ['s', 's', 't']) await manager.create(bind(sessionID), {});
    const used = (sessionID: string) => {
      const { session, challenge } = manager.quotaSnapshot({ challengeId: 'c', sessionID });
      return [session?.active, session?.total, challenge?.active];
    };
    expect([used('s'), used('t')]).toEqual([[2, 2, 3], [1, 1, 3]]);
  });

  it('caps cumulative creations independently of close', async () => {
    const { manager, bind } = await setup();
    for (let i = 0; i < MAX_CALLBACKS_CREATED_PER_SESSION; i++) {
      const ch = await manager.create(bind('s'), {});
      await manager.close(bind('s'), { channel: ch.channel });
    }
    expect(await refusal(manager.create(bind('s'), {}))).toEqual({ code: 'callback session total limit', detail: { scope: 'session', kind: 'total', count: 32, limit: 32 } });
    // Other sessions keep their own allowance until the challenge total (64) is reached.
    for (let i = 0; i < 32; i++) {
      const ch = await manager.create(bind('t'), {});
      await manager.close(bind('t'), { channel: ch.channel });
    }
    expect((await refusal(manager.create(bind('u'), {}))).detail).toEqual({ scope: 'challenge', kind: 'total', count: 64, limit: 64 });
  });

  it('reports challenge and run active limits across sessions', async () => {
    const { manager, bind } = await setup();
    for (const s of ['a', 'b']) for (let i = 0; i < 4; i++) await manager.create(bind(s), {});
    expect((await refusal(manager.create(bind('c3'), {}))).detail).toEqual({ scope: 'challenge', kind: 'active', count: 8, limit: 8 });
    for (const s of ['d', 'e']) for (let i = 0; i < 4; i++) await manager.create(bind(s, 'other'), {});
    expect((await refusal(manager.create(bind('f', 'third'), {}))).detail).toEqual({ scope: 'run', kind: 'active', count: 16, limit: 16 });
  });

  it('reserves before the backend call so concurrent creates never exceed the cap', async () => {
    const { backend, manager, bind } = await setup();
    backend.createDelayMs = 20;
    const results = await Promise.allSettled(Array.from({ length: 7 }, () => manager.create(bind('s'), {})));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(MAX_CALLBACKS_PER_SESSION);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected.map(r => (r.reason as CallbackRefused).code)).toEqual(Array(3).fill('callback session active limit'));
    expect(backend.created).toBe(MAX_CALLBACKS_PER_SESSION);
  });

  it('returns the reservation when the backend fails or the call is aborted after a confirmed close', async () => {
    const { backend, manager, bind } = await setup();
    backend.failCreate = true;
    for (let i = 0; i < 10; i++) await expect(manager.create(bind('s'), {})).rejects.toMatchObject({ code: 'callback backend' });
    backend.failCreate = false;
    expect(manager.snapshot().channels).toEqual([]);

    // Aborted while the backend creates: the channel is closed and the slot returned.
    backend.createDelayMs = 10;
    const controller = new AbortController();
    const pending = manager.create(bind('s'), {}, controller.signal);
    controller.abort('deadline');
    await expect(pending).rejects.toMatchObject({ code: 'timeout' });
    expect(backend.closed).toEqual(['tok-1']);
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });

    // When that close fails, the channel stays recorded (slot held) and cleanup is marked unknown.
    backend.failClose = true;
    const controller2 = new AbortController();
    const pending2 = manager.create(bind('s'), {}, controller2.signal);
    controller2.abort();
    await expect(pending2).rejects.toMatchObject({ code: 'cancelled' });
    const snap = manager.snapshot();
    expect(snap.cleanupUnknown).toBe(true);
    expect(snap.channels).toHaveLength(1);
    expect(snap.channels[0]!.open).toBe(true);
  });
});

// ---------------------------------------------------------------- r33 reclaim of superseded domain-solver callbacks

const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };

/** Delegates to a real loopback backend; `closeChannel` hangs forever for tokens in `hang`. */
class Hanging implements CallbackBackend {
  readonly hang = new Set<string>();
  constructor(readonly inner: CallbackBackend) {}
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { return this.inner.createChannel(input); }
  pollChannel(input: Parameters<CallbackBackend['pollChannel']>[0]) { return this.inner.pollChannel(input); }
  closeChannel(token: string) { return this.hang.has(token) ? new Promise<never>(() => undefined) : this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}

async function fixture(options: { maxSolvers?: number; callbackBackend?: CallbackBackend } = {}) {
  const { service, dispatch } = await createControlFixture(temp, {
    runId: 'run-r33', statement: true, store: { redactions: [] }, redactions: [],
    challenges: [{ id: 'x' }, { id: 'y' }],
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, callbackMaxActivePerSession: 6 } as never,
    deployment: { mode: 'local-docker', callback: localAllowed },
    callbackBackend: options.callbackBackend,
    maxConcurrentSolversPerChallenge: options.maxSolvers ?? 1
  });
  let seq = 0;

  /** Declares the challenge and opens a fresh background dispatch; returns the `tool.before` result. */
  const dispatchNew = (sessionID: string, challenge: string, role = 'domain-solver') => dispatch(sessionID, role, challenge);
  /** Ordinary end of a background execution: the native synthetic completion notice reaches the Coordinator. */
  const complete = async (sessionID: string) => {
    const e = service.executionSnapshot().find(x => x.childID === sessionID && (x.state === 'starting' || x.state === 'running'))!;
    expect(e).toBeDefined();
    await service.handle('root', 'chat.message', { agent: 'coordinator', messageID: `notice-${++seq}`, parts: [{ type: 'text', synthetic: true,
      text: `<task id="${sessionID}" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>` }] });
    expect(service.executionSnapshot().find(x => x.ref === e.ref)!.state).toBe('completed');
  };
  const create = async (sessionID: string, args: Record<string, unknown> = { protocol: 'tcp' }) => {
    const callID = `call-${++seq}`;
    await service.handle(sessionID, 'tool.before', { tool: 'ctf_callback_create', callID, args });
    return service.handle(sessionID, 'tool.execute', { tool: 'callback.create', callID, args }) as Promise<{ channel: string }>;
  };
  const channelsOf = (sessionID: string) => service.callbackSnapshot().channels.filter(c => c.sessionID === sessionID);
  return { service, dispatchNew, complete, create, channelsOf };
}

describe('r33 reclaim of superseded domain-solver callbacks', () => {
  it('a fresh same-challenge solver dispatch closes the ended solver channels before tool.before returns and frees the challenge active cap', async () => {
    const { service, dispatchNew, complete, create, channelsOf } = await fixture();
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 6; i++) await create('s1', { protocol: i % 2 ? 'http' : 'tcp' });
    expect(channelsOf('s1').filter(c => c.open)).toHaveLength(6);
    await complete('s1');
    // Ending alone does not close them (no task.stop).
    expect(channelsOf('s1').every(c => c.open)).toBe(true);

    await dispatchNew('s2', 'x');
    const closed = channelsOf('s1');
    expect(closed).toHaveLength(6);
    for (const c of closed) { expect(c.open).toBe(false); expect(c.closedAt).toEqual(expect.any(String)); }

    for (let i = 0; i < 6; i++) await expect(create('s2')).resolves.toMatchObject({ protocol: 'tcp' });
    expect(channelsOf('s2').filter(c => c.open)).toHaveLength(6);
    // Cumulative records of S1 are kept, not reset; the challenge now counts 12 creations.
    expect(channelsOf('s1')).toHaveLength(6);
    expect(service.callbackSnapshot().channels.filter(c => c.challengeId === 'x')).toHaveLength(12);
    expect(service.callbackSnapshot().limits.active.challenge).toBe(8);
  });

  it('control: without a fresh dispatch the ended solver channels keep the challenge active cap occupied', async () => {
    const { dispatchNew, complete, create } = await fixture({ maxSolvers: 0 });
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 6; i++) await create('s1');
    await complete('s1');
    await dispatchNew('r1', 'x', 'recon');
    await create('r1'); await create('r1');
    await expect(create('r1')).rejects.toThrow('callback challenge active limit');
  });

  it('resuming the ended solver with task_id leaves its channels open', async () => {
    const { service, dispatchNew, complete, create, channelsOf } = await fixture();
    await dispatchNew('s1', 'x');
    for (let i = 0; i < 3; i++) await create('s1');
    await complete('s1');
    const before = await service.handle('root', 'tool.before', { tool: 'task', callID: 'resume-s1', args: { subagent_type: 'domain-solver', task_id: 's1', background: true } });
    expect(before).toMatchObject({ allowed: true });
    expect(channelsOf('s1')).toHaveLength(3);
    expect(channelsOf('s1').every(c => c.open && c.closedAt === null)).toBe(true);
  });

  it('other challenges and non-solver roles are untouched', async () => {
    const { dispatchNew, complete, create, channelsOf } = await fixture({ maxSolvers: 0 });
    await dispatchNew('sy', 'y');
    for (let i = 0; i < 2; i++) await create('sy');
    await complete('sy');
    await dispatchNew('rx', 'x', 'recon');
    for (let i = 0; i < 2; i++) await create('rx');
    await complete('rx');

    await dispatchNew('sx', 'x');
    expect(channelsOf('sy').every(c => c.open)).toBe(true);
    expect(channelsOf('rx').every(c => c.open)).toBe(true);
    expect(channelsOf('sy')).toHaveLength(2);
    expect(channelsOf('rx')).toHaveLength(2);
  });

  it('with two concurrent solvers allowed, only ended sessions are reclaimed, never a running same-challenge solver', async () => {
    const { dispatchNew, complete, create, channelsOf } = await fixture({ maxSolvers: 2 });
    await dispatchNew('old', 'x');
    for (let i = 0; i < 2; i++) await create('old');
    await complete('old');
    await dispatchNew('live', 'x');
    expect(channelsOf('old').every(c => !c.open && c.closedAt)).toBe(true);
    for (let i = 0; i < 3; i++) await create('live');

    await dispatchNew('next', 'x');
    expect(channelsOf('live')).toHaveLength(3);
    expect(channelsOf('live').every(c => c.open && c.closedAt === null)).toBe(true);
    await create('next');
    expect(channelsOf('next').filter(c => c.open)).toHaveLength(1);
  });

  it('a close that never settles does not hold the fresh dispatch beyond the bounded wait', async () => {
    const local = localCallbackBackend(temp);
    const hanging = new Hanging(local);
    const { service, dispatchNew, complete, create, channelsOf } = await fixture({ callbackBackend: hanging });
    await dispatchNew('s1', 'x');
    await create('s1'); await create('s1');
    const tokens = internalsOf(service).callbacks['channels'];
    for (const record of tokens.values()) hanging.hang.add(record.token);
    await complete('s1');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const pending = dispatchNew('s2', 'x').then(r => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(3900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await expect(pending).resolves.toMatchObject({ allowed: true, taskDescription: expect.stringMatching(/^\[ctf:/) });
    expect(settled).toBe(true);
    // The hung close is not reported as closed.
    expect(channelsOf('s1').every(c => c.open)).toBe(true);
    for (const record of tokens.values()) hanging.hang.delete(record.token);
  });
});
