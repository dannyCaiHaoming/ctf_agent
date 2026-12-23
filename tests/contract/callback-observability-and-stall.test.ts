import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import {
  CONNECTION_TIMEOUT_MS,
  CallbackManager,
  CallbackRefused,
  MAX_EVENTS_PER_CHANNEL,
  MAX_EVENT_BYTES,
  MAX_STATIC_HTTP_SERVES_PER_CHANNEL,
  MAX_TCP_EXCHANGES,
  STATIC_TCP_STALL_NOTICE,
  type CallbackArgCode,
  type CallbackBackend,
  type CallbackChannelObservation,
  type CallbackPollResult,
  type LocalPassiveCallbackBackend,
  type StaticStallFact,
  type TcpExchangeRecord
} from '../../apps/launcher/src/callback-tools.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { compactChannels } from '../../apps/launcher/src/control/execution-facts.js';
import { CALLBACK_ARG_HINTS, callbackArgHint } from '../../apps/launcher/src/control/policy.js';
import type { AuditRecord } from '../../apps/launcher/src/control/types.js';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { summarizeToolArgs } from '../../apps/launcher/src/progress/redaction.js';
import { CALLBACK_ARG_HINTS as PLUGIN_ARG_HINTS, classifyCallbackCreateArgError } from '../../apps/opencode-plugin/src/facts.js';
import { createPluginHarness, schemaKeys } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  CountingCallbackBackend, RecordingCallbackBackend, b64, callbackBinder, channelToken, createControlFixture, fetchBytes, localCallbackBackend, openTcp, trackedCallbackManager
} from './helpers/http-and-callback-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';

// V22 §4（WP-3A）：回呼觀測模型與路線 A 停滯提示。只用 loopback listener 與合成資料；不啟動模型或容器。
// 除一個真實逾時案例外，閒置逾時都由宿主端 socket 發出 `timeout` 事件觸發，走的是同一個 listener，不必每案等 5 秒。

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const localAllowed = { policy: 'allowed' as const, backend: 'local-listener' as const, bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
const signal = () => new AbortController().signal;

interface ChannelInternals { tcpSockets?: Set<Socket>; httpInFlight: Set<{ socket: Socket }>; staticServes: number }
interface BackendInternals { allChannels: Map<string, ChannelInternals>; httpServer?: Server }
const internals = (backend: LocalPassiveCallbackBackend) => backend as unknown as BackendInternals;

function setup(options: ConstructorParameters<typeof CallbackManager>[0] = {}) {
  const backend = localCallbackBackend(temp);
  const manager = trackedCallbackManager(temp, { config: localAllowed, deploymentMode: 'local-docker', allowHttpStatic: true, allowRespond: true, backend, ...options });
  const bind = callbackBinder(temp, 'v22-cb-');
  const create = (args: Record<string, unknown>, sessionID = 's', challengeId = 'c') =>
    manager.create(bind(sessionID, challengeId), args) as Promise<{ channel: string; url: string; port: number; observedReturnPath: string }>;
  const poll = (channel: string, args: Record<string, unknown> = {}, sessionID = 's', challengeId = 'c') =>
    manager.poll(bind(sessionID, challengeId), { channel, ...args }, signal());
  const close = (channel: string, sessionID = 's', challengeId = 'c') => manager.close(bind(sessionID, challengeId), { channel });
  const token = (channel: string) => channelToken(manager, channel);
  const stat = (channel: string) => manager.snapshot().channels.find(c => c.channel === channel)!;
  const raw = (channel: string, cursor = 0) => backend.pollChannel({ token: token(channel), cursor, limit: 50, waitMs: 0, signal: signal() });
  const active = (channel: string, count: number) => vi.waitFor(async () => expect((await raw(channel)).activeConnections).toBe(count), { timeout: 3000, interval: 5 });
  const settled = (channel: string, count: number) => vi.waitFor(async () => expect((await raw(channel)).totalEvents).toBe(count), { timeout: 3000, interval: 5 });
  /** 連上 TCP 通道並取得宿主端 socket。 */
  const connectTcp = async (created: { channel: string; port: number }) => {
    const sockets = () => internals(backend).allChannels.get(token(created.channel))!.tcpSockets!;
    const before = new Set(sockets());
    const client = await openTcp(temp, created.port);
    const host = await vi.waitFor(() => {
      const added = [...sockets()].find(s => !before.has(s));
      if (!added) throw new Error('connection not accepted yet');
      return added;
    }, { timeout: 3000, interval: 5 });
    return { client, host };
  };
  return { backend, manager, bind, create, poll, close, token, stat, raw, active, settled, connectTcp };
}
type Setup = ReturnType<typeof setup>;

/** 送出宣告 10 位元組、只給 5 位元組的 POST，並等到宿主匹配到通道。 */
async function partialPost(s: Setup, created: { channel: string; url: string }, subPath = '') {
  const url = new URL(created.url);
  let captured: { req: IncomingMessage; res: ServerResponse } | undefined;
  const server = internals(s.backend).httpServer!;
  const capture = (req: IncomingMessage, res: ServerResponse) => { captured = { req, res }; };
  server.prependOnceListener('request', capture);
  const before = (await s.raw(created.channel)).activeConnections!;
  const client = await openTcp(temp, Number(url.port));
  let text = '';
  client.on('data', chunk => { text += chunk.toString('latin1'); });
  client.write(`POST ${url.pathname}${subPath} HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n12345`);
  await s.active(created.channel, before + 1);
  // 等到已送的 5 位元組被讀入，totalBytesReceived 才固定。
  await new Promise(r => setTimeout(r, 20));
  return { client, ...captured!, reply: () => text };
}

const staticHttp = (status: 200 | 404 = 200) => ({ protocol: 'http', http_response: { status, body_base64: b64('S') } });
const staticTcp = (responses = ['R1'], framing?: Record<string, unknown>) => ({ protocol: 'tcp', responses: responses.map(b64), ...(framing ? { tcp_framing: framing } : {}) });

describe('TCP 在途連線', () => {
  it('進行中回報 connection_in_progress，首次取得完成事件時 active 已釋放；分頁、重播與超前 cursor 不誤報', async () => {
    const s = setup();
    const ch = await s.create({ protocol: 'tcp' });
    expect(await s.poll(ch.channel)).toMatchObject({ observationState: 'return_path_unknown', activeConnections: 0, unreadEvents: 0, observedReturnPath: 'unobserved' });

    const first = await s.connectTcp(ch);
    expect(await s.poll(ch.channel)).toMatchObject({ observationState: 'connection_in_progress', activeConnections: 1, events: [], observedReturnPath: 'observed', returnPath: 'unknown' });

    // 兩個並行長輪詢都由同一個結算事件喚醒。
    const waiting = [s.poll(ch.channel, { wait_ms: 5000 }), s.poll(ch.channel, { wait_ms: 5000 })];
    first.client.end('one');
    for (const polled of await Promise.all(waiting)) {
      expect(polled).toMatchObject({ observationState: 'event_observed', activeConnections: 0, unreadEvents: 0, nextCursor: '1' });
      expect(polled.events).toHaveLength(1);
    }

    const second = await s.connectTcp(ch);
    second.client.end('two');
    await s.settled(ch.channel, 2);
    const page = await s.poll(ch.channel, { limit: 1 });
    expect(page).toMatchObject({ observationState: 'event_observed', unreadEvents: 1, nextCursor: '1' });
    expect((await s.poll(ch.channel, { limit: 1 })).events).toEqual(page.events);
    for (const cursor of ['2', '999']) {
      expect(await s.poll(ch.channel, { cursor })).toMatchObject({ observationState: 'no_events_yet', events: [], totalEvents: 2, unreadEvents: 0, nextCursor: cursor });
    }

    // 歷史事件與新連線並存：有事件的頁面優先，已讀完則回報在途。
    await s.connectTcp(ch);
    expect(await s.poll(ch.channel)).toMatchObject({ observationState: 'event_observed', activeConnections: 1 });
    expect(await s.poll(ch.channel, { cursor: '2' })).toMatchObject({ observationState: 'connection_in_progress', activeConnections: 1 });
  });

  it('每種結算原因只釋放一次，不影響另一條在途連線，且 bodyTruncated 只描述完整性', async () => {
    const s = setup();
    const ch = await s.create({ protocol: 'tcp' });
    await s.connectTcp(ch);
    const cases: Array<[string, (c: Awaited<ReturnType<Setup['connectTcp']>>) => void, boolean]> = [
      ['peer_end', c => { c.client.end(); }, false],
      ['timeout', c => { c.host.emit('timeout'); }, false],
      ['error', c => { c.host.emit('error', new Error('synthetic')); }, true],
      ['size_limit', c => { c.host.emit('data', Buffer.alloc(MAX_EVENT_BYTES + 1)); }, true],
      ['unknown', c => { c.host.destroy(); }, false]
    ];
    for (const [index, [closeReason, settle, bodyTruncated]] of cases.entries()) {
      const connection = await s.connectTcp(ch);
      expect((await s.raw(ch.channel)).activeConnections, closeReason).toBe(2);
      settle(connection);
      await s.settled(ch.channel, index + 1);
      // 遲到的終止事件不得再次結算。
      for (const late of ['end', 'close', 'timeout']) connection.host.emit(late);
      const polled = await s.raw(ch.channel, index);
      expect(polled, closeReason).toMatchObject({ activeConnections: 1, totalEvents: index + 1 });
      expect(polled.events[0], closeReason).toMatchObject({ closeReason, bodyTruncated, totalBytesReceived: closeReason === 'size_limit' ? MAX_EVENT_BYTES + 1 : 0 });
    }
  });

  it('close、closeSession 與 closeAll 釋放在途連線且不再產生事件，未 poll 的通道也合併', async () => {
    const s = setup();
    const byClose = await s.create({ protocol: 'tcp' }, 'a');
    const bySession = await s.create({ protocol: 'tcp' }, 'b', 'other');
    const byAll = await s.create({ protocol: 'tcp' }, 'd', 'third');
    for (const ch of [byClose, bySession, byAll]) await s.connectTcp(ch);
    await s.close(byClose.channel, 'a');
    await s.manager.closeSession('b');
    await s.manager.closeAll();
    for (const ch of [byClose, bySession, byAll]) {
      expect(await s.raw(ch.channel)).toMatchObject({ activeConnections: 0, totalEvents: 0, closed: true });
      expect(s.stat(ch.channel)).toMatchObject({ open: false, hadConnection: true, totalEvents: 0 });
    }
    expect(s.manager.snapshot().observedReturnByChallenge).toEqual({
      c: { status: 'observed', protocols: ['tcp'] }, other: { status: 'observed', protocols: ['tcp'] }, third: { status: 'observed', protocols: ['tcp'] }
    });
  });
});

describe('HTTP 在途 request 與結果統計', () => {
  it('每種終止順序只結算一次；只有完整 end 才算 body 完整', async () => {
    const s = setup();
    const ch = await s.create({ protocol: 'http' });
    type Partial = Awaited<ReturnType<typeof partialPost>>;
    const cases: Array<[string, (p: Partial) => void, Record<string, unknown>]> = [
      ['peer_end', p => { p.client.write('67890'); }, { bodyTruncated: false, totalBytesReceived: 10, responseStatus: 200, serveOutcome: 'default_empty_200' }],
      ['aborted', p => { p.client.destroy(); }, { bodyTruncated: true, totalBytesReceived: 5, serveOutcome: 'peer_aborted' }],
      ['error', p => { p.req.emit('error', new Error('synthetic')); }, { bodyTruncated: true, totalBytesReceived: 5, serveOutcome: 'peer_aborted' }],
      ['timeout', p => { p.req.socket.emit('timeout'); }, { bodyTruncated: true, totalBytesReceived: 5, serveOutcome: 'peer_aborted' }],
      ['unknown', p => { p.res.emit('close'); }, { bodyTruncated: true, totalBytesReceived: 5, serveOutcome: 'peer_aborted' }],
      ['size_limit', p => { p.req.emit('data', Buffer.alloc(MAX_EVENT_BYTES)); }, { bodyTruncated: true, totalBytesReceived: MAX_EVENT_BYTES + 5, responseStatus: 200, serveOutcome: 'default_empty_200' }]
    ];
    for (const [index, [closeReason, settle, expected]] of cases.entries()) {
      const request = await partialPost(s, ch);
      expect(await s.poll(ch.channel, { cursor: String(index) }), closeReason).toMatchObject({ observationState: 'connection_in_progress', activeConnections: 1 });
      settle(request);
      await s.settled(ch.channel, index + 1);
      for (const late of ['end', 'aborted', 'close']) request.req.emit(late);
      request.res.emit('close');
      const polled = await s.poll(ch.channel, { cursor: String(index) });
      expect(polled, closeReason).toMatchObject({ activeConnections: 0, totalEvents: index + 1 });
      expect(polled.events[0], closeReason).toMatchObject({ closeReason, ...expected });
      if (!('responseStatus' in expected)) expect(polled.events[0], closeReason).not.toHaveProperty('responseStatus');
      request.client.destroy();
    }
    expect(s.stat(ch.channel).httpServeOutcomes).toEqual({ default_empty_200: 2, peer_aborted: 4 });
  });

  it('closeChannel 立即回傳含 channel_closed 的 stats；之後送完、中止或逾時都不重複計數，也不產生事件', async () => {
    const s = setup();
    for (const after of ['complete', 'abort', 'timeout'] as const) {
      const ch = await s.create(staticHttp(), after);
      const request = await partialPost(s, ch);
      const token = s.token(ch.channel);
      expect(await s.backend.closeChannel(token), after).toMatchObject({ httpServeOutcomes: { channel_closed: 1 }, staticServes: 0, totalEvents: 0, hadConnection: true });
      expect((await s.raw(ch.channel)).activeConnections).toBe(0);
      if (after === 'complete') {
        request.client.write('67890');
        await vi.waitFor(() => expect(request.reply()).toMatch(/^HTTP\/1\.1 404 [\s\S]*content-length: 0\r\n[\s\S]*\r\n\r\n$/i), { timeout: 3000 });
      } else if (after === 'abort') request.client.destroy();
      else request.req.socket.emit('timeout');
      await vi.waitFor(() => expect(request.req.socket.destroyed).toBe(true), { timeout: 3000 });
      expect((await s.raw(ch.channel)), after).toMatchObject({ httpServeOutcomes: { channel_closed: 1 }, staticServes: 0, totalEvents: 0, events: [] });
    }
  });

  it('closeAll 的最終 stats 含被切斷的在途請求，且不等待它自然完成', async () => {
    const direct = setup();
    const a = await direct.create({ protocol: 'http' });
    await partialPost(direct, a);
    const token = direct.token(a.channel);
    const started = performance.now();
    const closed = await direct.backend.closeAll();
    expect(closed.cleanupUnknown).toBe(false);
    expect(closed.channelStats[token]).toMatchObject({ httpServeOutcomes: { channel_closed: 1 }, hadConnection: true, totalEvents: 0 });

    const managed = setup();
    const b = await managed.create({ protocol: 'http' });
    await partialPost(managed, b);
    await managed.manager.closeAll();
    expect(managed.stat(b.channel)).toMatchObject({ open: false, httpServeOutcomes: { channel_closed: 1 } });
    expect(managed.manager.snapshot()).toMatchObject({ cleanupUnknown: false, observedReturnByChallenge: { c: { status: 'observed', protocols: ['http'] } } });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('真實 socket 閒置逾時以 timeout 結算，不選靜態回應也不消耗 staticServes', async () => {
    const s = setup();
    const ch = await s.create(staticHttp());
    const request = await partialPost(s, ch);
    const polled = await s.poll(ch.channel, { wait_ms: CONNECTION_TIMEOUT_MS + 3000 });
    expect(polled).toMatchObject({ activeConnections: 0, httpServeOutcomes: { peer_aborted: 1 } });
    expect(polled.events[0]).toMatchObject({ closeReason: 'timeout', serveOutcome: 'peer_aborted', bodyTruncated: true, totalBytesReceived: 5 });
    expect(polled.events[0]).not.toHaveProperty('responseStatus');
    expect(request.reply()).toBe('');
    expect(s.stat(ch.channel).staticServes).toBe(0);
    expect((await fetchBytes(ch.url)).body.toString()).toBe('S');
  }, CONNECTION_TIMEOUT_MS + 6000);

  it('writeHead 失敗記 peer_aborted 且不消耗配額', async () => {
    const s = setup();
    const ch = await s.create(staticHttp());
    const request = await partialPost(s, ch);
    request.res.writeHead = () => { throw new Error('synthetic'); };
    request.client.write('67890');
    await s.settled(ch.channel, 1);
    const polled = await s.poll(ch.channel);
    expect(polled.events[0]).toMatchObject({ closeReason: 'peer_end', bodyTruncated: false, serveOutcome: 'peer_aborted' });
    expect(polled.events[0]).not.toHaveProperty('responseStatus');
    expect(s.stat(ch.channel)).toMatchObject({ staticServes: 0, httpServeOutcomes: { peer_aborted: 1 } });
  });

  it('固定結果表：空回應、靜態 404、路由命中 404 與路由未命中；未知 token 不歸屬任何通道', async () => {
    const s = setup();
    const plain = await s.create({ protocol: 'http' });
    const fixed = await s.create(staticHttp(404));
    const routed = await s.create({ protocol: 'http', http_routes: [{ path: '/gone', status: 404, body_base64: b64('G') }] });
    const cases = [
      [plain, '', 200, 'default_empty_200', 0], [fixed, '', 404, 'static_response', 1],
      [routed, '/gone', 404, 'static_route_hit', 1], [routed, '/miss', 404, 'static_route_miss', 1]
    ] as const;
    for (const [ch, path, status, serveOutcome, staticServes] of cases) {
      expect((await fetchBytes(`${ch.url}${path}`)).status).toBe(status);
      const polled = await s.poll(ch.channel);
      expect(polled.events.at(-1), serveOutcome).toMatchObject({ responseStatus: status, serveOutcome, closeReason: 'peer_end' });
      expect(s.stat(ch.channel).staticServes, serveOutcome).toBe(staticServes);
    }
    expect((await fetchBytes(`${new URL(plain.url).origin}/unknown-token-1234`)).status).toBe(404);
    await s.manager.closeSession('s');
    expect(s.stat(plain.channel).httpServeOutcomes).toEqual({ default_empty_200: 1 });
    expect(s.stat(fixed.channel).httpServeOutcomes).toEqual({ static_response: 1 });
    expect(s.stat(routed.channel).httpServeOutcomes).toEqual({ static_route_hit: 1, static_route_miss: 1 });
  });

  it('第 51 次服務計入 static_serves_exhausted，即使事件配額已滿；讀完後回報 events_dropped', async () => {
    const s = setup();
    const ch = await s.create(staticHttp());
    for (let i = 0; i < MAX_STATIC_HTTP_SERVES_PER_CHANNEL; i++) expect((await fetchBytes(ch.url)).status).toBe(200);
    expect(await fetchBytes(ch.url)).toMatchObject({ status: 404, body: Buffer.alloc(0) });
    const all = await s.poll(ch.channel, { limit: 50 });
    expect(all).toMatchObject({ observationState: 'event_observed', droppedEvents: 1, httpServeOutcomes: { static_response: MAX_STATIC_HTTP_SERVES_PER_CHANNEL, static_serves_exhausted: 1 } });
    expect(all.events).toHaveLength(MAX_EVENTS_PER_CHANNEL);
    expect(await s.poll(ch.channel, { cursor: all.nextCursor })).toMatchObject({ observationState: 'events_dropped', events: [], droppedEvents: 1, unreadEvents: 0 });
    // 仍有在途 request 時，在途優先於歷史丟棄。
    await partialPost(s, ch);
    expect(await s.poll(ch.channel, { cursor: all.nextCursor })).toMatchObject({ observationState: 'connection_in_progress' });
  });
});

/** 遠端型後端：可逐次指定 poll 結果，沒有 `channelObservations`，也不回報本地欄位；不開監聽埠。 */
class RemoteLikeBackend implements CallbackBackend {
  private readonly inner = new RecordingCallbackBackend();
  polls: Array<Partial<CallbackPollResult>> = [];
  createChannel(input: Parameters<CallbackBackend['createChannel']>[0]) { return this.inner.createChannel(input); }
  async pollChannel(input: { token: string; cursor: number }): Promise<CallbackPollResult> {
    return { events: [], nextCursor: input.cursor, totalEvents: 0, droppedEvents: 0, closed: false, ...this.polls.shift() };
  }
  closeChannel(token: string) { return this.inner.closeChannel(token); }
  closeAll() { return this.inner.closeAll(); }
}
/** 本地型後端：快照由測試指定，用來重現 revision 亂序。 */
class ScriptedBackend extends RemoteLikeBackend {
  observations: Record<string, CallbackChannelObservation> = {};
  channelObservations() { return this.observations; }
}

describe('observationState 與 observedReturnPath', () => {
  it('遠端缺少 activeConnections／unreadEvents 時省略欄位、不猜測，並以 poll 計數達到最終一致', async () => {
    const backend = new RemoteLikeBackend();
    const s = setup({ backend });
    const ch = await s.create({ protocol: 'http' });
    const quiet = await s.poll(ch.channel);
    expect(quiet).toMatchObject({ observationState: 'return_path_unknown', observedReturnPath: 'unobserved' });
    for (const key of ['activeConnections', 'unreadEvents', 'httpServeOutcomes', 'staticProtocolStallSignal']) expect(quiet).not.toHaveProperty(key);
    for (const key of ['hadConnection', 'httpServeOutcomes', 'staticTcpStallObserved']) expect(s.stat(ch.channel)).not.toHaveProperty(key);
    backend.polls = [{ totalEvents: 3 }, { totalEvents: 3, droppedEvents: 1 }];
    expect(await s.poll(ch.channel, { cursor: '3' })).toMatchObject({ observationState: 'no_events_yet', observedReturnPath: 'observed' });
    expect(await s.poll(ch.channel, { cursor: '3' })).toMatchObject({ observationState: 'events_dropped' });
  });

  it('後端沒有 channelObservations 時，close 回報的事件數讓該通道的協定轉為 observed', async () => {
    const backend = new RecordingCallbackBackend();
    const s = setup({ backend });
    const quiet = await s.create({ protocol: 'tcp' }), http = await s.create({ protocol: 'http' }), tcp = await s.create({ protocol: 'tcp' });
    await s.close(quiet.channel);
    expect(s.manager.snapshot().observedReturnByChallenge).toEqual({});
    for (const ch of [http, tcp]) {
      backend.stats[s.token(ch.channel)] = { totalEvents: 1, droppedEvents: 0 };
      await s.close(ch.channel);
    }
    expect(s.manager.snapshot().observedReturnByChallenge).toEqual({ c: { status: 'observed', protocols: ['http', 'tcp'] } });
  });

  it('靜態 returnPath verified 時，未觀測也只回報 no_events_yet', async () => {
    const s = setup({ config: { ...localAllowed, returnPath: 'verified' } });
    const ch = await s.create({ protocol: 'http' });
    expect(await s.poll(ch.channel)).toMatchObject({ returnPath: 'verified', observedReturnPath: 'unobserved', observationState: 'no_events_yet' });
  });

  it('同題未 poll 的通道 A 一有連線，立即建立的通道 B 就是 observed；其他題仍 unobserved', async () => {
    const s = setup();
    const a = await s.create({ protocol: 'tcp' });
    expect(a.observedReturnPath).toBe('unobserved');
    await s.connectTcp(a);
    expect((await s.create({ protocol: 'http' }, 's2')).observedReturnPath).toBe('observed');
    const other = await s.create({ protocol: 'http' }, 's3', 'other');
    expect(other.observedReturnPath).toBe('unobserved');
    expect(await s.poll(other.channel, {}, 's3', 'other')).toMatchObject({ observedReturnPath: 'unobserved', observationState: 'return_path_unknown' });
    expect(s.manager.snapshot().observedReturnByChallenge).toEqual({ c: { status: 'observed', protocols: ['tcp'] } });
    await fetchBytes(other.url);
    await s.create({ protocol: 'http' }, 's4', 'other');
    expect(s.manager.snapshot().observedReturnByChallenge.other).toEqual({ status: 'observed', protocols: ['http'] });
    // 既有 availability 鍵集合不因動態觀測改變。
    expect(Object.keys(s.manager.availability()).sort()).toEqual(['advertiseScope', 'allowRespond', 'backend', 'httpStatic', 'returnPath', 'status']);
    expect(s.manager.capabilitySnapshot()).toMatchObject({ tcp: { dynamicProtocol: false }, http: { dynamicHandler: false } });
  });

  it('後端不提供快照時，closeSession 與 closeAll 仍從 stats 合併未 poll 的通道', async () => {
    const s = setup();
    const manager = trackedCallbackManager(temp, { config: localAllowed, backend: new CountingCallbackBackend(s.backend) });
    const one = await manager.create(s.bind('one', 'c1'), { protocol: 'http' });
    const two = await manager.create(s.bind('two', 'c2'), { protocol: 'http' });
    for (const ch of [one, two]) await fetchBytes(ch.url!);
    expect(manager.snapshot().observedReturnByChallenge).toEqual({});
    await manager.closeSession('one');
    expect(Object.keys(manager.snapshot().observedReturnByChallenge)).toEqual(['c1']);
    await manager.closeAll();
    expect(Object.keys(manager.snapshot().observedReturnByChallenge)).toEqual(['c1', 'c2']);
    for (const c of manager.snapshot().channels) expect(c).toMatchObject({ hadConnection: true, httpServeOutcomes: { default_empty_200: 1 } });
  });

  it('較舊的 revision 整筆忽略；計數只增不減', async () => {
    const backend = new ScriptedBackend();
    const s = setup({ backend });
    const ch = await s.create(staticTcp());
    const observe = (revision: number, staticTcpStallObserved: boolean, totalEvents: number, count: number) => {
      backend.observations = { 'tok-1': { revision, hadConnection: true, totalEvents, staticTcpStallObserved, httpServeOutcomes: { peer_aborted: count } } };
    };
    observe(5, false, 4, 4);
    await s.poll(ch.channel);
    observe(3, true, 9, 9);
    // 晚到的 poll 結果同樣帶著舊旗標，不得蓋掉較新的清除。
    backend.polls = [{ staticTcpStallObserved: true }];
    await s.poll(ch.channel);
    expect(s.stat(ch.channel)).toMatchObject({ staticTcpStallObserved: false, totalEvents: 4, httpServeOutcomes: { peer_aborted: 4 } });
    observe(6, true, 2, 2);
    await s.poll(ch.channel);
    expect(s.stat(ch.channel)).toMatchObject({ staticTcpStallObserved: true, totalEvents: 4, httpServeOutcomes: { peer_aborted: 4 } });
  });
});

describe('TCP exchanges', () => {
  const firstEvent = async (s: Setup, channel: string) => {
    await s.settled(channel, 1);
    return (await s.raw(channel)).events[0]!;
  };
  const read = (socket: Socket) => new Promise<string>(resolve => socket.once('data', chunk => resolve(chunk.toString())));

  it('記錄收發順序、原始偏移與段號；遮蔽改變落盤長度時偏移不變，且不含任何內容', async () => {
    const secret = 'synthetic-secret-value';
    const s = setup({ redactions: [secret] });
    const ch = await s.create(staticTcp(['HELLO', 'REPLY-TWO'], { send_first_on_connect: true }));
    const client = await openTcp(temp, ch.port);
    expect(await read(client)).toBe('HELLO');
    const reply = read(client);
    client.write(secret);
    expect(await reply).toBe('REPLY-TWO');
    client.end('tail');
    await s.settled(ch.channel, 1);
    const event = (await s.poll(ch.channel)).events[0]!;
    const exchanges = event.exchanges!;
    expect(exchanges.map(({ offsetMs: _offset, ...rest }) => rest)).toEqual([
      { dir: 'out', segmentIndex: 0, bytes: 5, writeState: 'flushed' },
      { dir: 'in', bytes: secret.length, receivedOffset: 0 },
      { dir: 'out', segmentIndex: 1, bytes: 9, writeState: 'flushed' },
      { dir: 'in', bytes: 4, receivedOffset: secret.length }
    ]);
    const offsets = exchanges.map(e => e.offsetMs);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(offsets.every(ms => ms >= 0 && ms < CONNECTION_TIMEOUT_MS)).toBe(true);
    expect(event).toMatchObject({ responsesQueued: 2, totalBytesReceived: secret.length + 4, bodyTruncated: false });
    expect(event).not.toHaveProperty('exchangesTruncated');
    expect(event.bodyBytes).not.toBe(event.totalBytesReceived);
    expect(await readFile(join(s.bind('s').callbacksDir, ch.channel, '1.bin'), 'utf8')).toBe('<redacted>tail');
    for (const text of [secret, 'HELLO', 'REPLY-TWO', b64('HELLO')]) expect(JSON.stringify(event)).not.toContain(text);
  });

  it('晚於結算的 write callback 不改已保存事件；先失敗者記 failed', async () => {
    const s = setup();
    const ch = await s.create(staticTcp(['A', 'B']));
    const { client, host } = await s.connectTcp(ch);
    const callbacks: Array<(error?: Error) => void> = [];
    host.write = ((_segment: Buffer, done: (error?: Error) => void) => { callbacks.push(done); return true; }) as never;
    host.emit('data', Buffer.from('1'));
    callbacks[0]!(new Error('synthetic'));
    host.emit('data', Buffer.from('2'));
    client.end();
    const event = await firstEvent(s, ch.channel);
    const states = (exchanges: readonly TcpExchangeRecord[]) => exchanges.flatMap(e => e.dir === 'out' ? [e.writeState] : []);
    expect(states(event.exchanges!)).toEqual(['failed', 'queued']);
    expect(event.responsesQueued).toBe(2);
    callbacks[1]!();
    expect(states((await s.raw(ch.channel)).events[0]!.exchanges!)).toEqual(['failed', 'queued']);
    expect([event, event.exchanges, ...event.exchanges!].every(Object.isFrozen)).toBe(true);
  });

  it('同步拋錯或 socket 已 destroy 時記 failed，且不計 responsesQueued', async () => {
    const s = setup();
    for (const [index, mode] of (['throw', 'destroyed'] as const).entries()) {
      const ch = await s.create(staticTcp(['A']), `s${index}`);
      const { host } = await s.connectTcp(ch);
      if (mode === 'throw') host.write = () => { throw new Error('synthetic'); };
      else host.destroy();
      host.emit('data', Buffer.from('x'));
      if (mode === 'throw') host.emit('timeout');
      const event = await firstEvent(s, ch.channel);
      expect(event, mode).toMatchObject({ responsesQueued: 0, totalBytesReceived: 1 });
      expect(event.exchanges, mode).toMatchObject([{ dir: 'in' }, { dir: 'out', segmentIndex: 0, writeState: 'failed' }]);
      // 沒有送出任何回覆，不構成停滯。
      expect(await s.raw(ch.channel), mode).toMatchObject({ staticTcpStallObserved: false });
    }
  });

  it('入站與出站合計 16 筆，第 17 筆只標記 truncated；回覆與 body 不受影響', async () => {
    const s = setup();
    for (const inbound of [MAX_TCP_EXCHANGES - 2, MAX_TCP_EXCHANGES - 1]) {
      const ch = await s.create(staticTcp(['A', 'B'], { send_first_on_connect: true }), `s${inbound}`);
      const { host } = await s.connectTcp(ch);
      for (let i = 0; i < inbound; i++) host.emit('data', Buffer.from('x'));
      host.emit('timeout');
      const event = await firstEvent(s, ch.channel);
      expect(event.exchanges).toHaveLength(MAX_TCP_EXCHANGES);
      expect(event.exchangesTruncated).toBe(inbound + 2 > MAX_TCP_EXCHANGES ? true : undefined);
      expect(event).toMatchObject({ responsesQueued: 2, totalBytesReceived: inbound });
      expect(event.body.length).toBe(inbound);
    }
  });

  it('超量連線維持既有順序：chunk 先回覆再結算，framing 模式直接結算', async () => {
    const s = setup();
    for (const [framing, responsesQueued] of [[{ mode: 'chunk' }, 1], [{ mode: 'byte_count', frame_bytes: 1 }, 0]] as const) {
      const ch = await s.create(staticTcp(['A'], framing), framing.mode);
      const { host } = await s.connectTcp(ch);
      host.emit('data', Buffer.alloc(MAX_EVENT_BYTES + 1));
      const event = await firstEvent(s, ch.channel);
      expect(event, framing.mode).toMatchObject({ closeReason: 'size_limit', responsesQueued, bodyTruncated: true, totalBytesReceived: MAX_EVENT_BYTES + 1 });
      expect(event.exchanges, framing.mode).toHaveLength(1 + responsesQueued);
    }
  });
});

describe('callback.create 參數短碼', () => {
  const SECRET = 'SYNTHETIC-RAW-ARGUMENT';
  const refusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => e as CallbackRefused);

  it('13 個短碼各有固定對應，保留 argument 前綴，不回顯輸入也不消耗額度', async () => {
    const backend = new RecordingCallbackBackend();
    const s = setup({ backend, maxActivePerSession: 1 });
    class Exotic { protocol = 'http'; }
    const http = (extra: object) => ({ protocol: 'http', ...extra });
    const cases: Array<[CallbackArgCode, unknown]> = [
      ['invalid_shape', null], ['invalid_shape', []], ['invalid_shape', SECRET], ['invalid_shape', new Exotic()],
      ['unknown_key', { [SECRET]: 1 }],
      ['invalid_protocol', { protocol: SECRET }], ['invalid_protocol', { protocol: null }],
      ['invalid_label', { label: SECRET.repeat(10) }], ['invalid_label', { label: `${SECRET}\0` }], ['invalid_label', { label: 5 }],
      ['responses_require_tcp', http({ responses: [b64(SECRET)] })],
      ['responses_bounds', { protocol: 'tcp', responses: [] }], ['responses_bounds', { protocol: 'tcp', responses: SECRET }],
      ['responses_bounds', { protocol: 'tcp', responses: Array(9).fill(b64('A')) }], ['responses_bounds', { protocol: 'tcp', responses: ['A'.repeat(12001)] }],
      ['responses_bounds', { protocol: 'tcp', responses: [b64('A'.repeat(8193))] }], ['responses_bounds', { protocol: 'tcp', responses: Array(5).fill(b64('A'.repeat(8192))) }],
      ['responses_base64', { protocol: 'tcp', responses: ['!!!'] }], ['responses_base64', { protocol: 'tcp', responses: [''] }],
      ['tcp_framing_requires_responses', { protocol: 'tcp', tcp_framing: {} }], ['tcp_framing_requires_responses', http({ tcp_framing: {} })],
      ['tcp_framing_mode_fields', staticTcp(['A'], { mode: SECRET })], ['tcp_framing_mode_fields', staticTcp(['A'], { [SECRET]: 1 })],
      ['tcp_framing_mode_fields', staticTcp(['A'], { mode: 'delimiter' })], ['tcp_framing_mode_fields', staticTcp(['A'], { mode: 'byte_count', frame_bytes: 0 })],
      ['http_static_requires_http', { protocol: 'tcp', http_response: { body_base64: '' } }],
      ['http_static_mutually_exclusive', http({ http_response: { body_base64: '' }, http_routes: [{ path: '/', body_base64: '' }] })],
      ['http_response_fields', http({ http_response: null })], ['http_response_fields', http({ http_response: { body_base64: SECRET } })],
      ['http_response_fields', http({ http_response: { body_base64: '', [SECRET]: 1 } })],
      ['http_routes_fields', http({ http_routes: [] })], ['http_routes_fields', http({ http_routes: [{ path: SECRET, body_base64: '' }] })],
      ['http_routes_fields', http({ http_routes: [{ path: '/a', status: 302, body_base64: '' }] })]
    ];
    for (const [argCode, args] of cases) {
      const error = await refusal(s.manager.create(s.bind('s'), args));
      expect(error, argCode).toBeInstanceOf(CallbackRefused);
      expect({ code: error.code, message: error.message, detail: error.detail, argCode: error.argCode }).toEqual({ code: 'argument', message: 'argument', detail: undefined, argCode });
      expect(JSON.stringify({ ...error }), argCode).not.toContain(SECRET);
    }
    expect(new Set(cases.map(([argCode]) => argCode)).size).toBe(13);
    expect(backend.creates).toEqual([]);
    // 唯一的額度仍在；省略或 undefined 的 args 等同 `{}`，預設 http。
    await expect(s.manager.create(s.bind('s'), undefined)).resolves.toMatchObject({ protocol: 'http' });
    await expect(s.manager.create(s.bind('t'))).resolves.toMatchObject({ protocol: 'http' });
  });

  it('TCP responses 維持寬鬆 base64；政策與靜態 HTTP 開關仍先於各自的語義校驗', async () => {
    const s = setup();
    for (const [index, lenient] of ['QUI', 'QU JD', '-_-_'].entries()) await expect(s.create({ protocol: 'tcp', responses: [lenient] }, `s${index}`)).resolves.toHaveProperty('channel');
    const bind = s.bind('s');
    for (const [policy, code] of [['disabled', 'callback unconfigured'], ['prohibited', 'callback prohibited']] as const) {
      const error = await refusal(new CallbackManager({ config: { policy } }).create(bind, null));
      expect(error).toMatchObject({ code });
      expect(error.argCode).toBeUndefined();
    }
    const staticOff = new CallbackManager({ config: localAllowed, backend: new RecordingCallbackBackend() });
    expect(await refusal(staticOff.create(bind, { protocol: 'tcp', http_routes: null }))).toMatchObject({ code: 'callback http static disabled' });
    expect(await refusal(staticOff.create(bind, { protocol: SECRET, http_routes: null }))).toMatchObject({ argCode: 'invalid_protocol' });
  });
});

describe('路線 A：靜態 TCP 逾時停滯提示', () => {
  const stallSetup = () => {
    const facts: StaticStallFact[] = [];
    return { ...setup({ onStaticStallSignal: fact => { facts.push(fact); } }), facts };
  };
  /** 對通道開一條連線、送出每段回覆所需的資料，再以指定原因結算。 */
  const run = async (s: Setup, ch: { channel: string; port: number }, end: 'timeout' | 'peer_end', chunks = 1) => {
    const total = (await s.raw(ch.channel)).totalEvents;
    const { client, host } = await s.connectTcp(ch);
    for (let i = 0; i < chunks; i++) host.emit('data', Buffer.from('x'));
    if (end === 'timeout') host.emit('timeout'); else client.end();
    await s.settled(ch.channel, total + 1);
  };

  it('兩個不同通道停滯才提示；同通道重複只計 1；不擋建立，重播不改計數，每個計數值只通知一次', async () => {
    const s = stallSetup();
    const a = await s.create(staticTcp());
    const b = await s.create(staticTcp());
    await run(s, a, 'timeout');
    await run(s, a, 'timeout');
    expect(await s.poll(a.channel)).not.toHaveProperty('staticProtocolStallSignal');
    expect(s.facts).toEqual([]);

    await run(s, b, 'timeout');
    const expected = { code: 'static_tcp_sequence_stalled', stalledChannels: 2, notice: STATIC_TCP_STALL_NOTICE };
    // 從未 poll 過 b，提示仍由快照得出；重播舊頁面不改變它。
    for (let i = 0; i < 3; i++) expect((await s.poll(a.channel)).staticProtocolStallSignal).toEqual(expected);
    expect(s.facts).toEqual([{ challengeId: 'c', sessionID: 's', channel: b.channel, stalledChannels: 2 }]);

    const c = await s.create(staticTcp());
    await run(s, c, 'timeout');
    await s.close(c.channel);
    expect(s.facts.map(f => f.stalledChannels)).toEqual([2, 3]);
    expect((await s.poll(a.channel)).staticProtocolStallSignal).toMatchObject({ stalledChannels: 3 });
    expect(s.manager.snapshot().channels.map(x => x.staticTcpStallObserved)).toEqual([true, true, true]);

    // 其他題不受影響。
    const other = await s.create(staticTcp(), 'o', 'other');
    expect(await s.poll(other.channel, {}, 'o', 'other')).not.toHaveProperty('staticProtocolStallSignal');
  });

  it('peer_end 且曾回覆會清除旗標；同通道可再次停滯，但不重複通知同一計數', async () => {
    const s = stallSetup();
    const a = await s.create(staticTcp());
    const b = await s.create(staticTcp());
    for (const ch of [a, b]) await run(s, ch, 'timeout');
    expect(await s.poll(a.channel)).toHaveProperty('staticProtocolStallSignal');
    // 沒有送出任何回覆的 peer_end 不足以清除。
    await run(s, b, 'peer_end', 0);
    expect(await s.poll(a.channel)).toHaveProperty('staticProtocolStallSignal');
    await run(s, b, 'peer_end');
    expect(await s.poll(a.channel)).not.toHaveProperty('staticProtocolStallSignal');
    expect(s.stat(b.channel).staticTcpStallObserved).toBe(false);
    await run(s, b, 'timeout');
    expect(await s.poll(a.channel)).toHaveProperty('staticProtocolStallSignal');
    expect(s.facts).toHaveLength(1);
  });

  it('純接收、未送完回覆、以及只有 sendFirstOnConnect 而無入站資料的逾時都不計', async () => {
    const s = stallSetup();
    const cases: Array<[Record<string, unknown>, number, boolean | undefined]> = [
      [{ protocol: 'tcp' }, 1, undefined],
      [staticTcp(['A', 'B']), 1, false],
      [staticTcp(['A'], { send_first_on_connect: true }), 0, false],
      // 對照：同樣的 sendFirst 通道一旦收到資料就計入。
      [staticTcp(['A'], { send_first_on_connect: true }), 1, true]
    ];
    for (const [args, chunks, stalled] of cases) {
      const ch = await s.create(args);
      await run(s, ch, 'timeout', chunks);
      const polled = await s.poll(ch.channel);
      expect(polled.events[0]).toMatchObject({ closeReason: 'timeout' });
      expect(s.stat(ch.channel).staticTcpStallObserved).toBe(stalled);
      expect(polled).not.toHaveProperty('staticProtocolStallSignal');
    }
    expect(s.facts).toEqual([]);
  });

  it('後端不提供快照時由 closeSession 的 stats 合併未 poll 通道；通知拋錯不影響關閉', async () => {
    const s = setup();
    let notified = 0;
    const backend: CallbackBackend = new CountingCallbackBackend(s.backend);
    const manager = trackedCallbackManager(temp, { config: localAllowed, backend, onStaticStallSignal: () => { notified++; throw new Error('synthetic'); } });
    for (let i = 0; i < 2; i++) {
      const ch = await manager.create(s.bind('s'), staticTcp());
      await openTcp(temp, ch.port);
      const state = internals(s.backend).allChannels.get(channelToken(manager, ch.channel))!;
      const host = await vi.waitFor(() => { const [socket] = state.tcpSockets!; if (!socket) throw new Error('not accepted'); return socket; }, { timeout: 3000, interval: 5 });
      host.emit('data', Buffer.from('x'));
      host.emit('timeout');
    }
    await manager.closeSession('s');
    expect(notified).toBe(1);
    expect(manager.staticTcpStallCount('c')).toBe(2);
    expect(manager.snapshot()).toMatchObject({ cleanupUnknown: false });
    expect(manager.snapshot().channels.every(c => !c.open)).toBe(true);
  });
});

// ---------------------------------------------------------------- WP-3B：控制層接線、外掛預檢與投影

const RAW = 'SYNTHETIC-RAW-ARGUMENT';
const messageOfRefusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, e => (e as Error).message);
const argMessage = (code: CallbackArgCode) => `denied: argument. ${callbackArgHint(code)}`;

async function controlled(options: { budget?: Record<string, unknown>; callback?: unknown; backend?: CallbackBackend; challenges?: string[] } = {}) {
  const f = createControlFixture(temp, {
    runId: 'v22-3b', store: {}, challenges: (options.challenges ?? ['web']).map(id => ({ id })), maxConcurrentSolversPerChallenge: 0,
    budget: { maxModelCalls: 100, maxObservableTokens: 1_000_000, allowCallbackRespond: true, allowCallbackHttpStatic: true, ...options.budget } as never,
    deployment: { mode: 'local-docker', callback: options.callback ?? localAllowed }, callbackBackend: options.backend ?? new RecordingCallbackBackend()
  });
  for (const id of options.challenges ?? ['web']) await f.dispatch(`ds-${id}`, 'domain-solver', id);
  let n = 0;
  /** 直接送 tool.execute，不經外掛；body 決定是否帶 args 鍵。 */
  const direct = (body: { args?: unknown }) => f.service.handle('ds-web', 'tool.execute', { tool: 'callback.create', callID: `d${++n}`, ...body });
  const progress = () => projectAudit(f.service.audit, 'v22-3b');
  const registered = () => f.service.audit.filter(r => r.op === 'tool.registered').map(r => (r.detail as { safeArgs: Record<string, unknown> }).safeArgs);
  return { ...f, direct, progress, registered };
}

const tcp = (extra: object) => ({ protocol: 'tcp', ...extra });
const oneR = { responses: [b64('A')] };
/** 每個短碼的宿主輸入；`shape` 表示 schema 就會拒絕，外掛須給出相同訊息。 */
const ARG_CASES: Array<{ code: CallbackArgCode; args: unknown; shape: boolean }> = [
  { code: 'invalid_shape', args: null, shape: true }, { code: 'invalid_shape', args: [RAW], shape: true }, { code: 'invalid_shape', args: RAW, shape: true },
  { code: 'unknown_key', args: { [RAW]: RAW }, shape: true }, { code: 'unknown_key', args: { protocol: RAW, [RAW]: 1 }, shape: true },
  { code: 'invalid_protocol', args: { protocol: RAW }, shape: true }, { code: 'invalid_protocol', args: { protocol: null }, shape: true }, { code: 'invalid_protocol', args: { protocol: { a: RAW } }, shape: true },
  { code: 'invalid_label', args: { label: RAW.repeat(10) }, shape: true }, { code: 'invalid_label', args: { label: 5 }, shape: true }, { code: 'invalid_label', args: { label: `${RAW}\0` }, shape: false },
  { code: 'responses_bounds', args: tcp({ responses: RAW }), shape: true }, { code: 'responses_bounds', args: tcp({ responses: Array(9).fill(b64('A')) }), shape: true },
  { code: 'responses_bounds', args: tcp({ responses: [5] }), shape: true }, { code: 'responses_bounds', args: tcp({ responses: [] }), shape: false },
  { code: 'responses_base64', args: tcp({ responses: ['!!!'] }), shape: false },
  { code: 'responses_require_tcp', args: { responses: [b64(RAW)] }, shape: false },
  { code: 'tcp_framing_requires_responses', args: tcp({ tcp_framing: {} }), shape: false },
  { code: 'tcp_framing_mode_fields', args: tcp({ ...oneR, tcp_framing: { mode: RAW } }), shape: true }, { code: 'tcp_framing_mode_fields', args: tcp({ ...oneR, tcp_framing: { [RAW]: 1 } }), shape: true },
  { code: 'tcp_framing_mode_fields', args: tcp({ ...oneR, tcp_framing: null }), shape: true }, { code: 'tcp_framing_mode_fields', args: tcp({ ...oneR, tcp_framing: { mode: 'byte_count', frame_bytes: 8193 } }), shape: true },
  { code: 'tcp_framing_mode_fields', args: tcp({ ...oneR, tcp_framing: { mode: 'delimiter' } }), shape: false },
  { code: 'http_static_requires_http', args: tcp({ http_response: { body_base64: '' } }), shape: false },
  { code: 'http_static_mutually_exclusive', args: { http_response: { body_base64: '' }, http_routes: [{ path: '/', body_base64: '' }] }, shape: false },
  { code: 'http_response_fields', args: { http_response: null }, shape: true }, { code: 'http_response_fields', args: { http_response: { status: 302, body_base64: '' } }, shape: true },
  { code: 'http_response_fields', args: { http_response: { body_base64: '', [RAW]: 1 } }, shape: true }, { code: 'http_response_fields', args: { http_response: { body_base64: RAW } }, shape: false },
  { code: 'http_routes_fields', args: { http_routes: [] }, shape: true }, { code: 'http_routes_fields', args: { http_routes: Array(9).fill({ path: '/a', body_base64: '' }) }, shape: true },
  { code: 'http_routes_fields', args: { http_routes: [{ path: '/a', body_base64: '', [RAW]: 1 }] }, shape: true }, { code: 'http_routes_fields', args: { http_routes: [{ path: '/../a', body_base64: '' }] }, shape: false }
];

describe('WP-3B 宿主參數短碼', () => {
  it('13 個短碼各有固定訊息；審計與 progress 不含原始輸入，也不消耗額度', async () => {
    const backend = new RecordingCallbackBackend();
    const f = await controlled({ backend, budget: { callbackMaxActivePerSession: 1 } });
    for (const { code, args } of ARG_CASES) {
      const message = await messageOfRefusal(f.direct({ args }));
      expect(message, code).toBe(argMessage(code));
      expect(f.service.audit.at(-1), code).toMatchObject({ op: 'tool.execute', allow: false, reason: 'denied: argument', detail: { error: `callback_arg=${code}`, denialCategory: 'validation' } });
    }
    expect(new Set(ARG_CASES.map(c => c.code))).toEqual(new Set(Object.keys(CALLBACK_ARG_HINTS)));
    // 外掛只轉送 400 字元以內的宿主錯誤，超過就會變成無說明的 control reply。
    for (const code of Object.keys(CALLBACK_ARG_HINTS) as CallbackArgCode[]) expect(argMessage(code).length, code).toBeLessThanOrEqual(400);
    for (const raw of [RAW, b64(RAW)]) {
      expect(JSON.stringify(f.service.audit)).not.toContain(raw);
      expect(JSON.stringify(f.progress())).not.toContain(raw);
    }
    expect(backend.creates).toEqual([]);
    await expect(f.direct({ args: undefined })).resolves.toMatchObject({ protocol: 'http' });
  });

  it('省略 args 等同 {}；非法 protocol 在 tool.registered、審計與 progress 只顯示 unknown', async () => {
    const f = await controlled();
    await expect(f.direct({})).resolves.toMatchObject({ protocol: 'http' });
    await expect(f.direct({ args: { protocol: 'tcp', label: 'x' } })).resolves.toMatchObject({ protocol: 'tcp' });
    for (const protocol of [RAW, 'HTTP', '', null, 5, [RAW]]) await expect(f.direct({ args: { protocol } })).rejects.toThrow(argMessage('invalid_protocol'));
    await expect(f.direct({ args: null })).rejects.toThrow(argMessage('invalid_shape'));
    expect(f.registered()).toEqual([
      { protocol: 'http', labelPresent: false }, { protocol: 'tcp', labelPresent: true }, ...Array(7).fill({ protocol: 'unknown', labelPresent: false })
    ]);
    expect(f.progress().filter(e => e.op === 'tool.registered').map(e => (e.facts!.safeArgs as { protocol: string }).protocol)).toEqual(['http', 'tcp', ...Array(7).fill('unknown')]);
    expect(JSON.stringify([f.service.audit, f.progress()])).not.toContain(RAW);
    expect(summarizeToolArgs('callback.create', undefined).summary).toEqual({ protocol: 'http', labelPresent: false });
  });

  it('政策與功能開關先於參數語義；額度拒絕仍保留計數', async () => {
    for (const [policy, code] of [['disabled', 'callback unconfigured'], ['prohibited', 'callback prohibited']] as const) {
      const f = await controlled({ callback: { policy } });
      for (const args of [null, { protocol: RAW }]) expect(await messageOfRefusal(f.direct({ args }))).toMatch(new RegExp(`^denied: ${code}`));
    }
    const off = await controlled({ budget: { allowCallbackRespond: false, allowCallbackHttpStatic: false, callbackMaxActivePerSession: 1 } });
    expect(await messageOfRefusal(off.direct({ args: { protocol: RAW, responses: RAW } }))).toBe('denied: callback respond disabled');
    expect(await messageOfRefusal(off.direct({ args: { [RAW]: 1, http_routes: null } }))).toBe('denied: callback http static disabled');
    await off.direct({});
    expect(await messageOfRefusal(off.direct({}))).toMatch(/^denied: callback session active limit\. this session already has 1 /);
    expect(off.service.audit.at(-1)!.detail).toMatchObject({ error: JSON.stringify({ scope: 'session', kind: 'active', count: 1, limit: 1 }), denialCategory: 'budget' });
    // 其他 callback 工具的 argument 拒絕沒有短碼，訊息維持原樣。
    expect(await messageOfRefusal(off.service.handle('ds-web', 'tool.execute', { tool: 'callback.close', callID: 'x1', args: { extra: 1 } }))).toBe('denied: argument');
  });
});

describe('WP-3B 外掛預檢', () => {
  it('固定句與宿主一致，欄位清單與 schema 一致', () => {
    for (const [code, sentence] of Object.entries(PLUGIN_ARG_HINTS)) expect(sentence, code).toBe(CALLBACK_ARG_HINTS[code as CallbackArgCode]);
    expect(new Set(ARG_CASES.filter(c => c.shape).map(c => c.code))).toEqual(new Set(Object.keys(PLUGIN_ARG_HINTS)));
    // 每個 schema 欄位的壞值都要對到自己的短碼，不能落到 unknown_key 或備援的 invalid_shape。
    const codes = schemaKeys('callback.create').map(key => classifyCallbackCreateArgError({ [key]: { [RAW]: 1 } }));
    expect(codes.sort()).toEqual(['http_response_fields', 'http_routes_fields', 'invalid_label', 'invalid_protocol', 'responses_bounds', 'tcp_framing_mode_fields']);
    for (const accepted of [undefined, {}, { protocol: 'tcp', label: 'x' }]) expect(classifyCallbackCreateArgError(accepted)).toBeUndefined();
    expect(classifyCallbackCreateArgError(JSON.parse('{"__proto__":1}'))).toBe('unknown_key');
  });

  it('形狀錯在本地以宿主同樣的訊息拒絕，不送 RPC；語義錯送達宿主再拒絕', async () => {
    const backend = new RecordingCallbackBackend();
    const { service } = await controlled({ backend });
    const seen: string[] = [];
    const rpc = await startControlRpc(async (sessionID, operation, input, signal) => { seen.push(operation); return service.handle(sessionID, operation, input, signal); });
    temp.register(() => rpc.close());
    const plugin = createPluginHarness({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['callback.create', 'callback.poll'] });
    let n = 0;
    const context = () => ({ sessionID: 'ds-web', messageID: 'm', callID: `p-${++n}`, signal: signal() });
    for (const { code, args, shape } of ARG_CASES) {
      const before = seen.length;
      const label = `${code} ${JSON.stringify(args)?.slice(0, 80)}`;
      expect(await messageOfRefusal(plugin.run('callback.create', structuredClone(args) as Record<string, unknown>, context())), label).toBe(argMessage(code));
      expect(seen.slice(before).includes('tool.execute'), label).toBe(!shape);
      if (shape) expect(seen.length, label).toBe(before);
    }
    expect(backend.creates).toEqual([]);
    // 其他工具維持原本的無說明拒絕。
    expect(await messageOfRefusal(plugin.run('callback.poll', { channel: RAW }, context()))).toBe('denied: argument');
  });
});

describe('WP-3B 觀測投影', () => {
  it('channels 反映未 poll 通道的觀測與停滯數；唯讀投影不寫審計，下一次 callback 操作才補記一次', async () => {
    const backend = localCallbackBackend(temp);
    const f = await controlled({ backend, challenges: ['web', 'other'] });
    const callback = (id = 'web') => f.service.channelCapabilities(undefined, id).challenge!.callback;
    const signals = () => f.service.audit.filter(r => r.op === 'callback.static_stall_signal');
    const availability = Object.keys((await f.exec('root', 'progress.read')).callback).sort();
    const compactKeys = Object.keys(compactChannels(f.service.channelCapabilities(undefined, 'web').challenge!)).sort();
    expect(callback()).toMatchObject({ status: 'available', observedReturnPath: 'unobserved' });

    const stall = async () => {
      const ch = await f.direct({ args: staticTcp() }) as { channel: string; port: number };
      const token = channelToken(internalsOf(f.service).callbacks, ch.channel);
      await openTcp(temp, ch.port);
      const host = await vi.waitFor(() => { const [socket] = internals(backend).allChannels.get(token)!.tcpSockets!; if (!socket) throw new Error('not accepted'); return socket; }, { timeout: 3000, interval: 5 });
      host.emit('data', Buffer.from('x'));
      host.emit('timeout');
      return ch.channel;
    };
    const a = await stall();
    expect(callback()).toMatchObject({ observedReturnPath: 'observed' });
    expect(callback()).not.toHaveProperty('staticTcpStallCount');
    const b = await stall();
    const read = await f.exec('root', 'progress.read');
    expect(read.channels.challenges.web.callback).toMatchObject({ observedReturnPath: 'observed', staticTcpStallCount: 2 });
    expect(read.channels.challenges.other.callback).toMatchObject({ observedReturnPath: 'unobserved' });
    expect(read.channels.challenges.other.callback).not.toHaveProperty('staticTcpStallCount');
    expect(Object.keys(read.callback).sort()).toEqual(availability);
    expect(Object.keys(compactChannels(f.service.channelCapabilities(undefined, 'web').challenge!)).sort()).toEqual(compactKeys);
    expect(signals()).toEqual([]);

    for (let i = 0; i < 2; i++) expect(await f.exec('ds-web', 'callback.poll', { channel: a })).toHaveProperty('staticProtocolStallSignal');
    expect(signals()).toHaveLength(1);
    expect(signals()[0]).toMatchObject({ allow: true, sessionID: 'ds-web', challengeId: 'web', detail: { challengeId: 'web', sessionID: 'ds-web', channel: b, stalledChannels: 2 } });
    expect(Object.keys(signals()[0]!.detail as object).sort()).toEqual(['challengeId', 'channel', 'sessionID', 'stalledChannels']);
    expect(f.progress().filter(e => e.op === 'callback.static_stall_signal')).toMatchObject([
      { kind: 'tool', status: 'observed', challenge: 'web', sessionId: 'ds-web', summary: 'static tcp callback channels stalled', facts: { challengeId: 'web', channel: b, stalledChannels: 2 } }
    ]);
  });

  it('未啟用 callback 時不輸出觀測欄位', async () => {
    const { service } = await controlled({ callback: { policy: 'disabled' } });
    expect(service.channelCapabilities(undefined, 'web').challenge!.callback).toEqual({ status: 'unconfigured' });
  });

  it('停滯事件投影只放行固定識別碼與整數，非法值整欄省略', () => {
    const project = (detail: unknown, allow = true) => projectAudit([{ seq: 1, t: 0, at: 0, sessionID: 's', op: 'callback.static_stall_signal', allow, ...(allow ? {} : { reason: RAW }), detail } as AuditRecord], 'r')[0]!;
    const bad = { challengeId: `bad ${RAW}`, channel: { a: RAW }, stalledChannels: RAW, notice: RAW, extra: [RAW] };
    for (const event of [project(bad), project(bad, false), project(RAW)]) {
      expect(event).toMatchObject({ kind: 'tool', summary: 'static tcp callback channels stalled' });
      expect(event).not.toHaveProperty('facts');
      expect(JSON.stringify(event)).not.toContain(RAW);
    }
    for (const stalledChannels of [1, 2.5, -2, Number.NaN]) expect(project({ challengeId: 'c', stalledChannels }).facts).toEqual({ challengeId: 'c' });
  });
});
