import { afterEach, describe, expect, it } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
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

// Engineering hardening of the passive callback manager (synthetic data only, loopback servers only):
// host-owned body storage, redirect refusal on the self-hosted endpoint client, bind observability and split quotas.
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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
  async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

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
