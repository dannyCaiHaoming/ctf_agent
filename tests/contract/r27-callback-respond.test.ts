import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { CallbackManager, CONNECTION_TIMEOUT_MS, LocalPassiveCallbackBackend, MAX_EVENT_BYTES } from '../../apps/launcher/src/callback-tools.js';

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const f of clean.splice(0).reverse()) await f(); });

function readOnce(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for reply')), 3000);
    socket.once('data', chunk => { clearTimeout(timer); resolve(Buffer.from(chunk)); });
  });
}

it('sends one configured static reply per received TCP chunk', async () => {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  clean.push(() => backend.closeAll());
  const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('ONE'), Buffer.from('TWO')] });
  const socket = connect({ host: '127.0.0.1', port: channel.port });
  clean.push(() => new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.destroy(); }));
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.write('a');
  expect((await readOnce(socket)).toString()).toBe('ONE');
  socket.write('b');
  expect((await readOnce(socket)).toString()).toBe('TWO');
});

it('rejects responses on HTTP channels and oversized reply tables', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r27-cb-'));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  clean.push(() => backend.closeAll());
  const manager = new CallbackManager({ config: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }, backend });
  clean.push(() => manager.closeAll());
  const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: dir };
  await expect(manager.create(binding, { protocol: 'http', responses: ['T0FU'] })).rejects.toThrow('argument');
  await expect(manager.create(binding, { protocol: 'tcp', responses: ['A'.repeat(12001)] })).rejects.toThrow('argument');
});

async function openTcp(port: number): Promise<Socket> {
  const socket = connect({ host: '127.0.0.1', port });
  clean.push(() => new Promise<void>(resolve => {
    if (socket.destroyed) { resolve(); return; }
    socket.once('close', () => resolve());
    socket.destroy();
  }));
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  return socket;
}

async function waitEvents(backend: LocalPassiveCallbackBackend, token: string, count: number) {
  const deadline = Date.now() + 8000;
  for (;;) {
    const polled = await backend.pollChannel({ token, cursor: 0, limit: 50, waitMs: 500, signal: new AbortController().signal });
    if (polled.events.length >= count) return polled.events;
    if (Date.now() > deadline) throw new Error(`expected ${count} events, saw ${polled.events.length}`);
  }
}

function localBackend() {
  const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
  clean.push(() => backend.closeAll());
  return backend;
}

it('records peer_end with the number of reply segments queued (two static replies)', async () => {
  const backend = localBackend();
  const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('ONE'), Buffer.from('TWO')] });
  const socket = await openTcp(channel.port);
  socket.write('a');
  expect((await readOnce(socket)).toString()).toBe('ONE');
  socket.write('b');
  expect((await readOnce(socket)).toString()).toBe('TWO');
  socket.end();
  const [event] = await waitEvents(backend, channel.token, 1);
  expect(event).toMatchObject({ protocol: 'tcp', closeReason: 'peer_end', responsesQueued: 2, bodyTruncated: false });
  expect(event!.body.toString()).toBe('ab');
});

it('records responsesQueued 0 for a receive-only channel and never more than the table holds', async () => {
  const backend = localBackend();
  const receiveOnly = await backend.createChannel({ protocol: 'tcp' });
  const a = await openTcp(receiveOnly.port);
  a.end('hello');
  const [plain] = await waitEvents(backend, receiveOnly.token, 1);
  expect(plain).toMatchObject({ closeReason: 'peer_end', responsesQueued: 0 });

  const oneReply = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('ONLY')] });
  const b = await openTcp(oneReply.port);
  b.write('x');
  expect((await readOnce(b)).toString()).toBe('ONLY');
  b.write('y');
  await new Promise(r => setTimeout(r, 50));
  b.end('z');
  const [capped] = await waitEvents(backend, oneReply.token, 1);
  expect(capped).toMatchObject({ closeReason: 'peer_end', responsesQueued: 1 });
});

it('records size_limit when a connection exceeds MAX_EVENT_BYTES', async () => {
  const backend = localBackend();
  const channel = await backend.createChannel({ protocol: 'tcp' });
  const socket = await openTcp(channel.port);
  socket.write(Buffer.alloc(MAX_EVENT_BYTES + 1024, 0x41));
  const [event] = await waitEvents(backend, channel.token, 1);
  expect(event).toMatchObject({ closeReason: 'size_limit', responsesQueued: 0, bodyTruncated: true });
  expect(event!.body.length).toBe(MAX_EVENT_BYTES);
});

it('records timeout when the peer stays idle past the connection timeout', async () => {
  const backend = localBackend();
  const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('R1')] });
  const socket = await openTcp(channel.port);
  socket.write('ping');
  expect((await readOnce(socket)).toString()).toBe('R1');
  const [event] = await waitEvents(backend, channel.token, 1);
  expect(event).toMatchObject({ closeReason: 'timeout', responsesQueued: 1, bodyTruncated: true });
}, CONNECTION_TIMEOUT_MS + 6000);

it('exposes responsesQueued and closeReason in the poll view for TCP only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r30-cb-'));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const backend = localBackend();
  const manager = new CallbackManager({ config: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }, backend });
  clean.push(() => manager.closeAll());
  const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: dir };
  const tcp = await manager.create(binding, { protocol: 'tcp', responses: [Buffer.from('OK').toString('base64')] });
  const socket = await openTcp(tcp.port);
  socket.write('q');
  expect((await readOnce(socket)).toString()).toBe('OK');
  socket.end();
  const tcpPoll = await manager.poll(binding, { channel: tcp.channel, wait_ms: 3000 }, new AbortController().signal);
  expect(tcpPoll.events[0]).toMatchObject({ protocol: 'tcp', responsesQueued: 1, closeReason: 'peer_end' });

  const http = await manager.create(binding, { protocol: 'http' });
  const res = await fetch(http.url!, { method: 'POST', body: 'z' });
  expect(res.status).toBe(200);
  const httpPoll = await manager.poll(binding, { channel: http.channel, wait_ms: 3000 }, new AbortController().signal);
  expect(httpPoll.events[0]!.protocol).toBe('http');
  expect(httpPoll.events[0]).not.toHaveProperty('responsesQueued');
  expect(httpPoll.events[0]).not.toHaveProperty('closeReason');
});
