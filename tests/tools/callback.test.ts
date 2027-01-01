import { describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { calledTools } from '../../fixtures/scripted-model.js';
import { RemoteHttpOastBackend } from '../../apps/launcher/src/callback/remote-backend.js';
import { CallbackCreateFailure, CallbackRefused, MAX_CALLBACKS_CREATED_PER_SESSION, MAX_CALLBACKS_PER_SESSION, type CallbackBackend, type RawCallbackEvent } from '../../apps/launcher/src/callback/types.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';
import { listenHttp, localCallbackBackend, realTempDir } from '../helpers/net.js';
import { batchFixture } from '../helpers/run.js';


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
    // 這個分支沒有產生任何通道：host 可證明未建立。
    if (this.failCreate) throw new CallbackCreateFailure('callback backend', 'not_created');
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

describe('D: 子配額、結果未知的建立與未確認的關閉', () => {
  const bind = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: '/nonexistent/callbacks' };
  const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: CallbackRefused) => ({ code: e.code, detail: e.detail }));

  it('傳入子配額時 run 層級的 active 與累積上限用子配額，session 與 challenge 上限不放寬', async () => {
    const manager = new CallbackManager({ config: allowed, backend: new FakeBackend(), runLimits: { active: 2, created: 3, connections: 2 } });
    expect(manager.limits()).toEqual({ active: { session: 4, challenge: 8, run: 2 }, total: { session: 32, challenge: 64, run: 3 } });
    const first = await manager.create(bind, {});
    await manager.create(bind, {});
    expect((await refusal(manager.create(bind, {}))).detail).toEqual({ scope: 'run', kind: 'active', count: 2, limit: 2 });
    await manager.close(bind, { channel: first.channel });
    await manager.create(bind, {});
    await manager.close(bind, { channel: manager.snapshot().channels.find(c => c.open)!.channel });
    expect((await refusal(manager.create(bind, {}))).detail).toEqual({ scope: 'run', kind: 'total', count: 3, limit: 3 });
  });

  it.each(['disconnect', 'invalid reply', 'server error', 'unclassified error'] as const)('%s：無法確認是否建立時占住名額、計入累積、標記回收未知，不虛構通道', async failure => {
    let posts = 0;
    let backend: CallbackBackend;
    if (failure === 'unclassified error') {
      backend = new FakeBackend();
      vi.spyOn(backend, 'createChannel').mockImplementation(async () => { posts++; throw new Error('synthetic adapter bug'); });
    } else {
      const endpoint = await listenHttp(temp, (req, res) => {
        posts++;
        req.resume().on('end', () => {
          if (failure === 'disconnect') return void req.socket.destroy();
          res.statusCode = failure === 'server error' ? 500 : 200;
          res.end('{"id":""}');
        });
      });
      backend = new RemoteHttpOastBackend({ endpointUrl: endpoint.origin });
    }
    const manager = new CallbackManager({ config: allowed, backend, runLimits: { active: 2, created: 3, connections: 2 } });
    for (let i = 0; i < 2; i++) await expect(manager.create(bind, {})).rejects.toThrow();
    // 名額仍占著：第三次在呼叫後端前就拒絕。
    expect((await refusal(manager.create(bind, {}))).detail).toEqual({ scope: 'run', kind: 'active', count: 2, limit: 2 });
    expect(posts).toBe(2);
    await manager.closeAll();
    expect(manager.snapshot()).toMatchObject({ cleanupUnknown: true, unknownCreations: 2, channels: [] });
  });

  it('建立後立即取消並確認關閉：active 每次釋放、累積不退還，第 33 次在呼叫後端前拒絕', async () => {
    const backend = new FakeBackend();
    backend.createDelayMs = 1;
    const manager = new CallbackManager({ config: allowed, backend });
    for (let i = 0; i < MAX_CALLBACKS_CREATED_PER_SESSION; i++) {
      const cancel = new AbortController(), pending = manager.create(bind, {}, cancel.signal);
      cancel.abort();
      await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    }
    expect(backend.closed).toHaveLength(32);
    expect(manager.snapshot()).toMatchObject({ channels: [], cleanupUnknown: false });
    expect((await refusal(manager.create(bind, {}))).detail).toEqual({ scope: 'session', kind: 'total', count: 32, limit: 32 });
    expect(backend.created).toBe(32);
  });

  /** 自架端點替身：建立依序給 `remote-N`，`deletable` 之外的 DELETE 一律回 500。 */
  async function endpoint(deletable: string[] = []) {
    const deletes: string[] = [];
    let created = 0;
    const server = await listenHttp(temp, (req, res) => {
      if (req.method === 'POST') return void res.end(JSON.stringify({ id: `remote-${++created}`, host: '127.0.0.1', port: 9 }));
      deletes.push(req.url ?? '');
      res.statusCode = deletable.some(id => req.url === `/channels/${id}`) ? 200 : 500;
      res.end('{}');
    });
    return { origin: server.origin, deletes };
  }
  const remote = (endpointUrl: string) => ({ policy: 'allowed' as const, backend: 'remote-http-oast' as const, endpointUrl });

  it.each([['全部失敗', [], [true, true]], ['一條成功', ['remote-1'], [false, true]]] as const)('遠端 DELETE %s：只有確認關閉的通道標為關閉，其餘維持開啟且回收未知', async (_label, deletable, open) => {
    const { origin, deletes } = await endpoint([...deletable]);
    const manager = new CallbackManager({ config: remote(origin) });
    await manager.create(bind, {});
    await manager.create(bind, {});
    await manager.closeAll();
    const snapshot = manager.snapshot();
    expect(snapshot.cleanupUnknown).toBe(true);
    expect(snapshot.channels.map(c => c.open)).toEqual(open);
    expect(snapshot.channels.map(c => c.closedAt === null)).toEqual(open);
    // 失敗的那些在收尾時由後端再試一次。
    expect(deletes.filter(url => url === '/channels/remote-2')).toHaveLength(2);
  });

  it('遠端 DELETE 逾時：後端在寬限期後回報回收未知，token 仍受追蹤', async () => {
    const server = await listenHttp(temp, (req, res) => {
      if (req.method === 'POST') res.end(JSON.stringify({ id: 'remote-1', host: '127.0.0.1', port: 9 }));
    });
    const backend = new RemoteHttpOastBackend({ endpointUrl: server.origin });
    await backend.createChannel({ run: 'r', challengeId: 'c', sessionID: 's', protocol: 'http' });
    await expect(backend.closeAll()).resolves.toEqual({ cleanupUnknown: true, confirmedClosedTokens: [] });
  }, 15_000);

  it('遠端 DELETE 全部失敗時 run 記清理失敗、保存通道仍開啟的證據，不能完成', async () => {
    const { origin } = await endpoint();
    const fixture = await batchFixture(temp, {
      ids: ['a'], profile: { deployment: { mode: 'local-docker', callback: remote(origin) } },
      reply: request => calledTools(request).length ? { text: '停止' } : { toolCalls: [{ name: 'ctf_callback_create', arguments: { protocol: 'http' } }] }
    });
    const result = await launch({ ...fixture.options, experience: 'isolated', runId: 'remote' });
    expect(result).toMatchObject({ code: 1, status: 'failed' });
    const saved = JSON.parse(await readFile(join(result.runDir!, 'evidence/callbacks.json'), 'utf8')) as { cleanupUnknown: boolean; channels: Array<{ open: boolean; closedAt: string | null }> };
    expect(saved.cleanupUnknown).toBe(true);
    expect(saved.channels.map(c => [c.open, c.closedAt])).toEqual([[true, null]]);
    const state = JSON.parse(await readFile(join(result.runDir!, 'state/run.json'), 'utf8')) as { problems: string[] };
    expect(state.problems).toContain('callback cleanup: release not confirmed');
  });
});

describe('C: unpolledChannels peeks inbound events read-only, before any poll merged them', () => {
  const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
  const urlOf = (created: { url?: string }): string => {
    if (!created.url) throw new Error('expected an http channel url');
    return created.url;
  };
  /** One inbound request to a loopback channel; resolves after the listener answered, hence after it recorded the event. */
  const inbound = (url: string) => fetch(url, { method: 'POST', body: 'synthetic-inbound' });

  it('reports channels with inbound events before any poll and after an empty poll, and stops once events were read', async () => {
    const manager = new CallbackManager({ config: localAllowed, backend: localCallbackBackend(temp) });
    const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: await tempDir('cb-unpolled-') };
    const owner = { challengeId: 'c', sessionID: 's' };
    const a = await manager.create(binding, { protocol: 'http' });
    const b = await manager.create(binding, { protocol: 'http' });
    const pristine = manager.snapshot();
    expect(manager.unpolledChannels(owner)).toEqual([]);

    // poll 前：同步 peek 看得到入站事件，snapshot() 仍只在 poll／close 合併。
    await inbound(urlOf(a));
    expect(manager.unpolledChannels(owner)).toEqual([{ channel: a.channel, protocol: 'http', totalEvents: 1 }]);
    expect(manager.snapshot()).toEqual(pristine);

    // 空 poll 不算讀過：之後才入站的事件仍會提醒。
    expect(await manager.poll(binding, { channel: b.channel }, signal())).toMatchObject({ events: [], totalEvents: 0 });
    await inbound(urlOf(b));
    expect(manager.unpolledChannels(owner)).toEqual([
      { channel: a.channel, protocol: 'http', totalEvents: 1 },
      { channel: b.channel, protocol: 'http', totalEvents: 1 }
    ]);
    expect(manager.snapshot()).toEqual(pristine);

    // 讀到事件後不再重送，之後又有新事件也一樣。
    expect(await manager.poll(binding, { channel: a.channel }, signal())).toMatchObject({ totalEvents: 1, events: [{ id: 1 }] });
    await inbound(urlOf(a));
    expect(manager.unpolledChannels(owner)).toEqual([{ channel: b.channel, protocol: 'http', totalEvents: 1 }]);
    expect(manager.snapshot().channels.map(c => [c.channel, c.totalEvents])).toEqual([[a.channel, 1], [b.channel, 0]]);
  });

  it('never reports channels of another challenge or session', async () => {
    const dir = await tempDir('cb-unpolled-isolation-');
    const manager = new CallbackManager({ config: localAllowed, backend: localCallbackBackend(temp) });
    const bind = (challengeId: string, sessionID: string) => ({ run: 'r', challengeId, sessionID, callbacksDir: join(dir, sessionID) });
    const mine = await manager.create(bind('c', 's'), { protocol: 'http' });
    const otherSession = await manager.create(bind('c', 't'), { protocol: 'http' });
    const otherChallenge = await manager.create(bind('d', 's'), { protocol: 'http' });
    for (const channel of [mine, otherSession, otherChallenge]) await inbound(urlOf(channel));
    const only = (channel: { channel: string }) => [{ channel: channel.channel, protocol: 'http', totalEvents: 1 }];
    expect(manager.unpolledChannels({ challengeId: 'c', sessionID: 's' })).toEqual(only(mine));
    expect(manager.unpolledChannels({ challengeId: 'c', sessionID: 't' })).toEqual(only(otherSession));
    expect(manager.unpolledChannels({ challengeId: 'd', sessionID: 's' })).toEqual(only(otherChallenge));
    expect(manager.unpolledChannels({ challengeId: 'd', sessionID: 'u' })).toEqual([]);
    expect(manager.snapshot().channels.map(c => c.totalEvents)).toEqual([0, 0, 0]);
  });

  it('falls back to merged counters when the backend has no synchronous peek, without polling it', async () => {
    const stats: Record<string, { totalEvents: number; droppedEvents: number }> = {
      'tok-a': { totalEvents: 2, droppedEvents: 0 }, 'tok-b': { totalEvents: 1, droppedEvents: 0 }
    };
    const stat = (token: string) => stats[token] ?? { totalEvents: 0, droppedEvents: 0 };
    let polls = 0, created = 0;
    const backend: CallbackBackend = {
      async createChannel() { return { token: created++ === 0 ? 'tok-a' : 'tok-b', host: '127.0.0.1', port: 1 }; },
      async pollChannel(input) { polls++; return { events: [], nextCursor: input.cursor, ...stat(input.token), closed: false }; },
      async closeChannel(token) { return stat(token); },
      async closeAll() { return { cleanupUnknown: false }; }
    };
    const manager = new CallbackManager({ config: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'http://127.0.0.1:9' }, backend });
    const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: await tempDir('cb-unpolled-remote-') };
    const owner = { challengeId: 'c', sessionID: 's' };
    const a = await manager.create(binding, { protocol: 'http' });
    const b = await manager.create(binding, { protocol: 'http' });
    const remote: CallbackBackend = new RemoteHttpOastBackend({ endpointUrl: 'http://127.0.0.1:9' });
    expect(remote.peekChannelStat).toBeUndefined();

    // 遠端後端沒有 peek：沒合併過的計數就是 0，且不得為了查詢而輪詢。
    expect(manager.unpolledChannels(owner)).toEqual([]);
    expect(polls).toBe(0);

    // 已輪詢讀過的通道不再提醒；關閉時才合併到計數、且從未輪詢的通道仍可提醒補讀。
    expect(await manager.poll(binding, { channel: b.channel }, signal())).toMatchObject({ totalEvents: 1 });
    expect(await manager.close(binding, { channel: a.channel })).toMatchObject({ closed: true, totalEvents: 2 });
    expect(manager.unpolledChannels(owner)).toEqual([{ channel: a.channel, protocol: 'http', totalEvents: 2 }]);
    expect(polls).toBe(1);
    expect(manager.snapshot().channels.map(c => [c.channel, c.totalEvents, c.open])).toEqual([[a.channel, 2, false], [b.channel, 1, true]]);
  });
});
