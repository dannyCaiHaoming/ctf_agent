import { describe, expect, it } from 'vitest';
import type { Socket } from 'node:net';
import { LocalPassiveCallbackBackend } from '../../apps/launcher/src/callback/local-backend.js';
import { CONNECTION_TIMEOUT_MS, MAX_EVENT_BYTES } from '../../apps/launcher/src/callback/types.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';
import { localCallbackBackend, openTcp as openTcpOn, realTempDir, trackedCallbackManager } from '../helpers/net.js';


// r27 static TCP callback replies (V17-P3): one configured reply per received chunk, reply-table bounds, and the TCP close
// reason / responsesQueued facts in the backend and the poll view. Loopback listeners and synthetic bytes only.

const temp = useTempCleanup();

const localAllowed = { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' } as const;
const localBackend = () => localCallbackBackend(temp);
const openTcp = (port: number) => openTcpOn(temp, port);

describe('r27 callback respond: static TCP replies and close facts', () => {
  function readOnce(socket: Socket): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for reply')), 3000);
      socket.once('data', chunk => { clearTimeout(timer); resolve(Buffer.from(chunk)); });
    });
  }

  it('sends one configured static reply per received TCP chunk', async () => {
    const backend = localBackend();
    const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('ONE'), Buffer.from('TWO')] });
    const socket = await openTcp(channel.port);
    socket.write('a');
    expect((await readOnce(socket)).toString()).toBe('ONE');
    socket.write('b');
    expect((await readOnce(socket)).toString()).toBe('TWO');
  });

  it('rejects responses on HTTP channels and oversized reply tables', async () => {
    const dir = realTempDir(temp, 'r27-cb-');
    const backend = localBackend();
    const manager = trackedCallbackManager(temp, { config: localAllowed, backend, allowRespond: true });
    const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: dir };
    await expect(manager.create(binding, { protocol: 'http', responses: ['T0FU'] })).rejects.toThrow('argument');
    await expect(manager.create(binding, { protocol: 'tcp', responses: ['A'.repeat(12001)] })).rejects.toThrow('argument');
  });

  it('refuses static replies before the backend when the profile did not opt in', async () => {
    const backend = localBackend(), manager = trackedCallbackManager(temp, { config: localAllowed, backend });
    const binding = { run: 'r', challengeId: 'c', sessionID: 's', callbacksDir: realTempDir(temp, 'r27-cb-') };
    await expect(manager.create(binding, { protocol: 'tcp', responses: ['T0FU'] })).rejects.toThrow('callback respond disabled');
    expect(manager.snapshot().channels).toEqual([]);
  });

  async function waitEvents(backend: LocalPassiveCallbackBackend, token: string, count: number) {
    const deadline = Date.now() + 8000;
    for (;;) {
      const polled = await backend.pollChannel({ token, cursor: 0, limit: 50, waitMs: 500, signal: new AbortController().signal });
      if (polled.events.length >= count) return polled.events;
      if (Date.now() > deadline) throw new Error(`expected ${count} events, saw ${polled.events.length}`);
    }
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
    expect(event!.totalBytesReceived).toBeGreaterThan(MAX_EVENT_BYTES);
    expect(event!.body.length).toBe(MAX_EVENT_BYTES);
  });

  it('records timeout when the peer stays idle past the connection timeout', async () => {
    const backend = localBackend();
    const channel = await backend.createChannel({ protocol: 'tcp', responses: [Buffer.from('R1')] });
    const socket = await openTcp(channel.port);
    socket.write('ping');
    expect((await readOnce(socket)).toString()).toBe('R1');
    const [event] = await waitEvents(backend, channel.token, 1);
    expect(event).toMatchObject({ closeReason: 'timeout', responsesQueued: 1, bodyTruncated: false, totalBytesReceived: 4 });
  }, CONNECTION_TIMEOUT_MS + 6000);

  it('exposes closeReason for both protocols and responsesQueued for TCP only in the poll view', async () => {
    const dir = realTempDir(temp, 'r30-cb-');
    const backend = localBackend();
    const manager = trackedCallbackManager(temp, { config: localAllowed, backend, allowRespond: true });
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
    expect(httpPoll.events[0]).not.toHaveProperty('exchanges');
    expect(httpPoll.events[0]).toMatchObject({ closeReason: 'peer_end', bodyTruncated: false, totalBytesReceived: 1, responseStatus: 200, serveOutcome: 'default_empty_200' });
    expect(tcpPoll.events[0]).not.toHaveProperty('responseStatus');
    expect(tcpPoll.events[0]).not.toHaveProperty('serveOutcome');
  });
});
