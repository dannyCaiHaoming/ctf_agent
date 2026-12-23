// 本機被動 HTTP/TCP listener backend。
// 只有這層開監聽埠；額度、擁有權與落盤由上層 CallbackManager 負責。

import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createNetServer, isIP, type AddressInfo, type Server as NetServer, type Socket } from 'node:net';
import { isWildcardBind } from '../../../cli/src/composition/releaseProfile.js';
import { capHeaders } from '../preview.js';
import { capUtf8 } from './redact.js';
import {
  CallbackRefused, CLOSE_GRACE_MS, CONNECTION_TIMEOUT_MS, MAX_CHANNEL_TOTAL_BYTES, MAX_CONCURRENT_CONNECTIONS, MAX_EVENT_BYTES, MAX_EVENTS_PER_CHANNEL,
  MAX_HEADERS_BYTES, MAX_PATH_BYTES, MAX_STATIC_HTTP_SERVES_PER_CHANNEL, MAX_TCP_EXCHANGES, type CallbackBackend, type CallbackChannelObservation,
  type CallbackChannelStat, type CallbackCloseReason, type CallbackEventServeOutcome, type CallbackPollResult, type CallbackServeOutcome,
  type CallbackServeOutcomeCounts, type HttpStaticResponse, type HttpStaticRoute, type RawCallbackEvent, type TcpExchangeRecord, type TcpFraming
} from './types.js';

const EMPTY: Buffer = Buffer.alloc(0);

function plainAddress(address: string | undefined): string | null {
  if (!address) return null;
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

function formatHostForUrl(host: string): string {
  const bare = host.replace(/^\[|\]$/g, '');
  return isIP(bare) === 6 ? `[${bare}]` : bare;
}

/** 一個已匹配到開啟通道、尚未結算的 HTTP request。 */
interface HttpInFlight {
  socket: Socket;
  /** 每個 request 只計一次結果：通道先關閉時記 `channel_closed`，之後的 finalize 不得重複計數。 */
  outcomeCounted: boolean;
  /** Socket 閒置逾時的結算；必須在 destroy 之前呼叫，否則會被記成 aborted。 */
  settleTimeout: () => void;
}

/** 選定的 HTTP 回覆；`reply` 只在實際使用靜態設定時存在，並據此計入 staticServes。 */
interface HttpSelection { status: 200 | 404; outcome: CallbackEventServeOutcome; reply?: HttpStaticResponse }

interface LocalChannelState {
  token: string;
  protocol: 'http' | 'tcp';
  /** Host-managed static TCP replies, one per received chunk or `tcpFraming` unit; opt-in by profile. */
  responses?: Buffer[];
  /** Declarative framing of `responses`; absent keeps one reply per received chunk. */
  tcpFraming?: TcpFraming;
  /** Host-managed static HTTP response (opt-in by profile); released on close. */
  httpResponse?: HttpStaticResponse;
  /** Host-managed static HTTP responses by exact sub-path; exclusive with `httpResponse`, released on close. */
  httpRoutes?: Map<string, HttpStaticResponse>;
  /** Static HTTP responses actually written; never reset by dropped events. */
  staticServes: number;
  closed: boolean;
  nextEventId: number;
  totalEventsSeen: number;
  droppedEvents: number;
  totalBodyBytes: number;
  events: RawCallbackEvent[];
  waiters: Set<() => void>;
  tcpServer?: NetServer;
  tcpSockets?: Set<Socket>;
  /** 尚未結算的觀測單元。用集合而非計數器，重複釋放同一單元自然是 no-op。 */
  activeTcp: Set<Socket>;
  httpInFlight: Set<HttpInFlight>;
  hadConnection: boolean;
  httpServeOutcomes: CallbackServeOutcomeCounts;
  /** 只有帶靜態 `responses` 的 TCP 通道才有（V22 §4.6）。 */
  staticTcpStallObserved?: boolean;
  /** `channelObservations()` 任一欄位變更時遞增。 */
  revision: number;
}

interface PendingStart<S> { server: S; abort: () => void }

/**
 * Test seam: called from a listener's `listen()` callback before it is accepted; `proceed` continues start-up.
 * Lets contract tests hold a start-up open across `closeAll()` (or never release it).
 */
export type CallbackListenGate = (info: { kind: 'http' | 'tcp'; server: HttpServer | NetServer }, proceed: () => void) => void;

/**
 * Host-local passive HTTP/TCP listener backend.
 * HTTP matches `/<token>` or `/<token>/...`, records bounded metadata+body, and returns an empty 200 (404 on unknown or
 * closed channels); a channel with an opted-in static `httpResponse` (or `httpRoutes`, matched by exact sub-path; a miss
 * answers an empty 404) returns it instead, at most MAX_STATIC_HTTP_SERVES_PER_CHANNEL times in total. TCP accepts
 * connections up to the cap, reads up to MAX_EVENT_BYTES, writes back only the channel's opted-in static `responses` (one
 * per received chunk, or per `tcpFraming` unit), and records `responsesQueued`, bounded `exchanges` timing metadata and the local `closeReason` on each event. After `closeAll()` the backend refuses new channels, and listeners still starting are closed.
 */
export class LocalPassiveCallbackBackend implements CallbackBackend {
  private readonly bindHost: string;
  private readonly configuredHttpPort: number;
  private readonly configuredTcpPort: number;
  private readonly advertiseHost: string;
  private readonly listenGate?: CallbackListenGate;
  private httpServer?: HttpServer;
  private httpBoundPort?: number;
  private httpStartPromise?: Promise<{ host: string; port: number }>;
  private readonly httpSockets = new Set<Socket>();
  private readonly httpChannels = new Map<string, LocalChannelState>();
  private readonly allChannels = new Map<string, LocalChannelState>();
  private closedAll = false;
  private pendingHttpStart?: PendingStart<HttpServer>;
  private readonly pendingTcpStarts = new Set<PendingStart<NetServer>>();

  constructor(options: { bindHost?: string; httpPort?: number; tcpPort?: number; advertiseHost?: string; listenGate?: CallbackListenGate } = {}) {
    this.bindHost = options.bindHost ?? '127.0.0.1';
    this.configuredHttpPort = options.httpPort ?? 0;
    this.configuredTcpPort = options.tcpPort ?? 0;
    const rawAdvertise = options.advertiseHost ?? this.bindHost;
    this.advertiseHost = isWildcardBind(rawAdvertise) ? '127.0.0.1' : rawAdvertise;
    this.listenGate = options.listenGate;
  }

  private wake(channel: LocalChannelState): void {
    for (const notify of [...channel.waiters]) notify();
  }

  private pushEvent(channel: LocalChannelState, event: Omit<RawCallbackEvent, 'id'>): void {
    if (channel.closed) return;
    channel.totalEventsSeen++;
    channel.revision++;
    if (channel.events.length >= MAX_EVENTS_PER_CHANNEL || channel.totalBodyBytes + event.body.length > MAX_CHANNEL_TOTAL_BYTES) {
      channel.droppedEvents++;
      this.wake(channel);
      return;
    }
    const id = ++channel.nextEventId;
    channel.totalBodyBytes += event.body.length;
    channel.events.push(Object.freeze({ id, ...event }));
    this.wake(channel);
  }

  private static stat(channel: LocalChannelState): CallbackChannelStat {
    return {
      totalEvents: channel.totalEventsSeen,
      droppedEvents: channel.droppedEvents,
      staticServes: channel.staticServes,
      hadConnection: channel.hadConnection,
      ...(channel.protocol === 'http' ? { httpServeOutcomes: { ...channel.httpServeOutcomes } } : {}),
      ...(channel.staticTcpStallObserved !== undefined ? { staticTcpStallObserved: channel.staticTcpStallObserved } : {})
    };
  }

  channelObservations(): Record<string, CallbackChannelObservation> {
    return Object.fromEntries([...this.allChannels.values()].map(channel => {
      const { droppedEvents: _dropped, staticServes: _serves, ...facts } = LocalPassiveCallbackBackend.stat(channel);
      return [channel.token, { ...facts, hadConnection: channel.hadConnection, revision: channel.revision }];
    }));
  }

  private static noteConnection(channel: LocalChannelState): void {
    channel.hadConnection = true;
    channel.revision++;
  }

  private static countHttpOutcome(channel: LocalChannelState, request: HttpInFlight, outcome: CallbackServeOutcome): void {
    if (request.outcomeCounted) return;
    request.outcomeCounted = true;
    channel.httpServeOutcomes[outcome] = (channel.httpServeOutcomes[outcome] ?? 0) + 1;
    channel.revision++;
  }

  private static setStall(channel: LocalChannelState, stalled: boolean): void {
    if (channel.staticTcpStallObserved === stalled) return;
    channel.staticTcpStallObserved = stalled;
    channel.revision++;
  }

  /**
   * Closes a channel locally and releases its reply buffers; returns the TCP server still to be closed, if any.
   * 在途單元在此一次結算：HTTP request 記 `channel_closed`，之後仍可讀完 body 並得到空 404，但不再影響統計或事件。
   */
  private markClosed(channel: LocalChannelState): NetServer | undefined {
    channel.closed = true;
    channel.httpResponse = undefined;
    channel.httpRoutes = undefined;
    channel.responses = undefined;
    this.httpChannels.delete(channel.token);
    for (const request of channel.httpInFlight) LocalPassiveCallbackBackend.countHttpOutcome(channel, request, 'channel_closed');
    channel.httpInFlight.clear();
    channel.activeTcp.clear();
    this.wake(channel);
    if (channel.tcpSockets) {
      for (const sock of channel.tcpSockets) sock.destroy();
    }
    const srv = channel.tcpServer;
    channel.tcpServer = undefined;
    return srv;
  }

  private ensureHttpServer(): Promise<{ host: string; port: number }> {
    if (this.closedAll) return Promise.reject(new CallbackRefused('callback backend'));
    if (this.httpBoundPort !== undefined && this.httpServer) {
      return Promise.resolve({ host: this.advertiseHost, port: this.httpBoundPort });
    }
    if (this.httpStartPromise) return this.httpStartPromise;
    const promise = new Promise<{ host: string; port: number }>((resolve, reject) => {
      const server = createHttpServer((req, res) => this.handleHttpRequest(req, res));
      let settled = false;
      const entry: PendingStart<HttpServer> = {
        server,
        abort: () => {
          server.closeAllConnections?.();
          server.close();
          settleReject(new CallbackRefused('callback backend'));
        }
      };
      const release = () => {
        if (this.pendingHttpStart === entry) this.pendingHttpStart = undefined;
      };
      const settleResolve = (value: { host: string; port: number }) => {
        if (settled) return;
        settled = true;
        release();
        resolve(value);
      };
      const settleReject = (error: CallbackRefused) => {
        if (settled) return;
        settled = true;
        release();
        if (this.httpStartPromise === promise) this.httpStartPromise = undefined;
        reject(error);
      };
      this.pendingHttpStart = entry;
      server.on('connection', socket => {
        if (this.closedAll || this.httpSockets.size >= MAX_CONCURRENT_CONNECTIONS) { socket.destroy(); return; }
        this.httpSockets.add(socket);
        socket.setTimeout(CONNECTION_TIMEOUT_MS);
        // Prepended: Node's own HTTP timeout listener destroys the socket, and the request must be settled as `timeout` first.
        socket.prependOnceListener('timeout', () => {
          this.settleHttpTimeout(socket);
          socket.destroy();
        });
        socket.once('close', () => this.httpSockets.delete(socket));
      });
      server.once('close', () => settleReject(new CallbackRefused('callback backend')));
      // Errors after a settled start-up are ignored (a listening server keeps serving); during start-up they fail it.
      server.on('error', () => {
        if (settled) return;
        server.close();
        settleReject(new CallbackRefused('callback backend'));
      });
      server.listen(this.configuredHttpPort, this.bindHost, () => {
        const accept = () => {
          if (this.closedAll || settled) {
            server.closeAllConnections?.();
            server.close();
            settleReject(new CallbackRefused('callback backend'));
            return;
          }
          const addr = server.address() as AddressInfo | null;
          if (!addr || typeof addr !== 'object') {
            server.close();
            settleReject(new CallbackRefused('callback backend'));
            return;
          }
          this.httpServer = server;
          this.httpBoundPort = addr.port;
          settleResolve({ host: this.advertiseHost, port: addr.port });
        };
        if (this.listenGate) this.listenGate({ kind: 'http', server }, accept);
        else accept();
      });
    });
    this.httpStartPromise = promise;
    return promise;
  }

  /** Settles every request still being read on an idle socket (pipelining allows more than one). */
  private settleHttpTimeout(socket: Socket): void {
    for (const channel of this.httpChannels.values()) {
      for (const request of [...channel.httpInFlight]) if (request.socket === socket) request.settleTimeout();
    }
  }

  /** Picks the answer of an open channel; `staticServes` is spent only once the head is written. */
  private static selectReply(channel: LocalChannelState, pathname: string): HttpSelection {
    if (!channel.httpResponse && !channel.httpRoutes) return { status: 200, outcome: 'default_empty_200' };
    // Exact match on the raw path below the token: the query is ignored and nothing is URL-decoded.
    const reply = channel.httpRoutes
      ? channel.httpRoutes.get(pathname.slice(1 + channel.token.length) || '/')
      : channel.httpResponse;
    if (!reply) return { status: 404, outcome: 'static_route_miss' };
    if (channel.staticServes >= MAX_STATIC_HTTP_SERVES_PER_CHANNEL) return { status: 404, outcome: 'static_serves_exhausted' };
    return { status: reply.status, outcome: channel.httpRoutes ? 'static_route_hit' : 'static_response', reply };
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url ?? '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const match = /^\/([A-Za-z0-9_-]{8,128})(?:\/.*)?$/.exec(pathname);
    const channel = match ? this.httpChannels.get(match[1]!) : undefined;
    if (!channel || channel.closed) {
      req.resume();
      res.writeHead(404, { 'content-length': '0', connection: 'close' });
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    let saved = 0;
    let total = 0;
    let finished = false;
    const { headers, truncated: headersTruncated } = capHeaders(req.headers, MAX_HEADERS_BYTES);
    const remoteAddress = plainAddress(req.socket.remoteAddress);
    const method = req.method ?? 'GET';
    const path = capUtf8(rawUrl, MAX_PATH_BYTES);

    /** Returns whether the head was committed; that alone never proves the peer received it. */
    const writeReply = (status: 200 | 404, reply: HttpStaticResponse | undefined, destroyAfter: boolean): boolean => {
      try {
        res.writeHead(status, {
          'content-length': String(reply?.body.length ?? 0),
          connection: 'close',
          ...(reply ? { 'content-type': reply.contentType, 'x-content-type-options': 'nosniff' } : {})
        });
      } catch {
        // The socket went away while the body was arriving; nothing left to answer.
        return false;
      }
      try {
        res.end(reply?.body, () => { if (destroyAfter) req.socket?.destroy(); });
      } catch {
        // The head is already committed, so the serve still counts.
      }
      return true;
    };

    const finalize = (closeReason: CallbackCloseReason, peerGone = false) => {
      if (finished) return;
      finished = true;
      channel.httpInFlight.delete(request);
      const bodyComplete = closeReason === 'peer_end';
      const bodyTruncated = total > MAX_EVENT_BYTES || !bodyComplete;
      // Re-checked synchronously right before writing: a channel closed while the body was arriving answers 404.
      const live = !channel.closed && this.httpChannels.has(channel.token);
      const selected = live ? LocalPassiveCallbackBackend.selectReply(channel, pathname) : undefined;
      const status = selected?.status ?? 404;
      // A peer that aborted gets no answer, so no static response is counted for it.
      const committed = !(peerGone || res.writableEnded || res.destroyed) && writeReply(status, selected?.reply, bodyTruncated);
      if (!selected) return;
      if (committed && selected.reply) channel.staticServes++;
      const serveOutcome = committed ? selected.outcome : 'peer_aborted';
      LocalPassiveCallbackBackend.countHttpOutcome(channel, request, serveOutcome);
      this.pushEvent(channel, {
        receivedAt: new Date().toISOString(),
        protocol: 'http',
        remoteAddress,
        method,
        path,
        headers,
        headersTruncated,
        body: Buffer.concat(chunks),
        bodyTruncated,
        totalBytesReceived: total,
        closeReason,
        ...(committed ? { responseStatus: status } : {}),
        serveOutcome
      });
    };
    const request: HttpInFlight = { socket: req.socket, outcomeCounted: false, settleTimeout: () => finalize('timeout', true) };
    channel.httpInFlight.add(request);
    LocalPassiveCallbackBackend.noteConnection(channel);

    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      total += chunk.length;
      const remaining = MAX_EVENT_BYTES - saved;
      if (remaining > 0) {
        const slice = chunk.subarray(0, remaining);
        chunks.push(slice);
        saved += slice.length;
      }
      if (total > MAX_EVENT_BYTES) finalize('size_limit');
    });
    req.once('end', () => finalize('peer_end'));
    req.once('aborted', () => finalize('aborted', true));
    req.once('error', () => finalize('error', true));
    // Last resort: the connection closed without any of the above, so the unit is still released exactly once.
    res.once('close', () => finalize('unknown', true));
  }

  private startTcpChannel(channel: LocalChannelState): Promise<number> {
    if (this.closedAll) return Promise.reject(new CallbackRefused('callback backend'));
    if (this.configuredTcpPort > 0) {
      for (const existing of this.allChannels.values()) {
        if (existing.protocol === 'tcp' && !existing.closed) return Promise.reject(new CallbackRefused('callback tcp port in use'));
      }
    }
    const sockets = new Set<Socket>();
    channel.tcpSockets = sockets;
    const server = createNetServer(socket => {
      if (channel.closed || sockets.size >= MAX_CONCURRENT_CONNECTIONS) { socket.destroy(); return; }
      sockets.add(socket);
      channel.activeTcp.add(socket);
      LocalPassiveCallbackBackend.noteConnection(channel);
      const acceptedAt = performance.now();
      const expectedResponseCount = channel.responses?.length ?? 0;
      const exchanges: TcpExchangeRecord[] = [];
      let exchangesTruncated = false;
      const noteExchange = (entry: TcpExchangeRecord) => {
        if (exchanges.length < MAX_TCP_EXCHANGES) exchanges.push(entry);
        else exchangesTruncated = true;
      };
      const elapsed = () => Math.round(performance.now() - acceptedAt);
      const chunks: Buffer[] = [];
      let saved = 0;
      let total = 0;
      let done = false;
      const remoteAddress = plainAddress(socket.remoteAddress);
      let replyIndex = 0;
      const framing = channel.tcpFraming;
      /** `delimiter` only: the unconsumed tail that could still start a delimiter (shorter than the delimiter). */
      let pending = EMPTY;
      /** `byte_count` only: received bytes not yet consumed by a frame. */
      let unframed = 0;
      /** Writes the next static segment, if any; every loop over it is bounded by the reply table (<= 8). */
      const queueReply = (): boolean => {
        const segment = channel.responses?.[replyIndex];
        if (!channel.responses || !segment) return false;
        const entry: TcpExchangeRecord = { dir: 'out', offsetMs: elapsed(), segmentIndex: replyIndex, bytes: segment.length, writeState: 'queued' };
        noteExchange(entry);
        if (socket.destroyed) { entry.writeState = 'failed'; return false; }
        try {
          // 只改連線內的暫存紀錄；結算時已逐筆複製，晚到的 callback 影響不到已保存的事件。
          socket.write(segment, error => { entry.writeState = error ? 'failed' : 'flushed'; });
        } catch {
          entry.writeState = 'failed';
          return false;
        }
        replyIndex++;
        // Half-close only: what the peer still sends is captured until it ends or goes idle.
        if (replyIndex >= channel.responses.length && framing?.closeAfterLast) socket.end();
        return true;
      };
      const feedFrames = (chunk: Buffer) => {
        if (!channel.responses || replyIndex >= channel.responses.length) return;
        if (framing?.mode === 'byte_count') {
          unframed += chunk.length;
          while (unframed >= framing.frameBytes && queueReply()) unframed -= framing.frameBytes;
        } else if (framing?.mode === 'delimiter') {
          const { delimiter } = framing;
          const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
          let offset = 0;
          for (let at = bytes.indexOf(delimiter); at !== -1 && queueReply(); at = bytes.indexOf(delimiter, offset)) offset = at + delimiter.length;
          // Copied, so a short tail never keeps the whole received chunk alive.
          pending = channel.responses && replyIndex < channel.responses.length
            ? Buffer.from(bytes.subarray(Math.max(offset, bytes.length - (delimiter.length - 1))))
            : EMPTY;
        } else {
          queueReply();
        }
      };
      const recordAndClose = (truncated: boolean, closeReason: CallbackCloseReason) => {
        if (done) return;
        done = true;
        pending = EMPTY;
        // Released before the event is visible, so the poll that returns the event no longer counts this connection.
        channel.activeTcp.delete(socket);
        if (!channel.closed && expectedResponseCount > 0) {
          if (closeReason === 'timeout' && replyIndex === expectedResponseCount && total > 0) LocalPassiveCallbackBackend.setStall(channel, true);
          else if (closeReason === 'peer_end' && replyIndex > 0) LocalPassiveCallbackBackend.setStall(channel, false);
        }
        this.pushEvent(channel, {
          receivedAt: new Date().toISOString(),
          protocol: 'tcp',
          remoteAddress,
          body: Buffer.concat(chunks),
          bodyTruncated: truncated || total > MAX_EVENT_BYTES,
          responsesQueued: replyIndex,
          closeReason,
          totalBytesReceived: total,
          exchanges: Object.freeze(exchanges.map(entry => Object.freeze({ ...entry }))),
          ...(exchangesTruncated ? { exchangesTruncated: true as const } : {})
        });
        socket.destroy();
      };
      socket.setTimeout(CONNECTION_TIMEOUT_MS, () => recordAndClose(false, 'timeout'));
      socket.on('data', (chunk: Buffer) => {
        if (done) return;
        noteExchange({ dir: 'in', offsetMs: elapsed(), bytes: chunk.length, receivedOffset: total });
        total += chunk.length;
        const remaining = MAX_EVENT_BYTES - saved;
        if (remaining > 0) {
          const slice = chunk.subarray(0, remaining);
          chunks.push(slice);
          saved += slice.length;
        }
        // An oversized connection is settled before any further framing; the plain per-chunk reply keeps its order.
        if (total <= MAX_EVENT_BYTES || !framing || framing.mode === 'chunk') feedFrames(chunk);
        if (total > MAX_EVENT_BYTES) recordAndClose(true, 'size_limit');
      });
      socket.once('end', () => recordAndClose(false, 'peer_end'));
      socket.once('error', () => recordAndClose(true, 'error'));
      socket.once('close', () => {
        sockets.delete(socket);
        if (!done) recordAndClose(false, 'unknown');
      });
      if (framing?.sendFirstOnConnect) queueReply();
    });
    channel.tcpServer = server;
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const entry: PendingStart<NetServer> = {
        server,
        abort: () => {
          channel.closed = true;
          for (const sock of sockets) sock.destroy();
          server.close();
          settleReject(new CallbackRefused('callback backend'));
        }
      };
      const settleResolve = (port: number) => {
        if (settled) return;
        settled = true;
        this.pendingTcpStarts.delete(entry);
        resolve(port);
      };
      const settleReject = (error: CallbackRefused) => {
        if (settled) return;
        settled = true;
        this.pendingTcpStarts.delete(entry);
        if (channel.tcpServer === server) channel.tcpServer = undefined;
        reject(error);
      };
      this.pendingTcpStarts.add(entry);
      server.once('close', () => settleReject(new CallbackRefused('callback backend')));
      server.on('error', () => {
        if (settled) return;
        server.close();
        settleReject(new CallbackRefused('callback backend'));
      });
      server.listen(this.configuredTcpPort, this.bindHost, () => {
        const accept = () => {
          const addr = server.address() as AddressInfo | null;
          if (this.closedAll || settled || !addr || typeof addr !== 'object') {
            server.close();
            settleReject(new CallbackRefused('callback backend'));
            return;
          }
          settleResolve(addr.port);
        };
        if (this.listenGate) this.listenGate({ kind: 'tcp', server }, accept);
        else accept();
      });
    });
  }

  async createChannel(input: { protocol: 'http' | 'tcp'; responses?: Buffer[]; tcpFraming?: TcpFraming; httpResponse?: HttpStaticResponse; httpRoutes?: HttpStaticRoute[] }): Promise<{ token: string; url?: string; host: string; port: number }> {
    if (this.closedAll) throw new CallbackRefused('callback backend');
    if ((input.httpResponse !== undefined || input.httpRoutes !== undefined) && input.protocol !== 'http') throw new CallbackRefused('callback backend');
    if (input.httpResponse !== undefined && input.httpRoutes !== undefined) throw new CallbackRefused('callback backend');
    if (input.tcpFraming !== undefined && (input.protocol !== 'tcp' || !input.responses)) throw new CallbackRefused('callback backend');
    const token = randomBytes(12).toString('hex');
    const channel: LocalChannelState = {
      token,
      protocol: input.protocol,
      ...(input.responses ? { responses: input.responses.map(r => Buffer.from(r)) } : {}),
      ...(input.tcpFraming ? { tcpFraming: { ...input.tcpFraming } } : {}),
      ...(input.httpResponse ? { httpResponse: { status: input.httpResponse.status, contentType: input.httpResponse.contentType, body: Buffer.from(input.httpResponse.body) } } : {}),
      ...(input.httpRoutes ? { httpRoutes: new Map(input.httpRoutes.map(r => [r.path, { status: r.status, contentType: r.contentType, body: Buffer.from(r.body) }])) } : {}),
      staticServes: 0,
      closed: false,
      nextEventId: 0,
      totalEventsSeen: 0,
      droppedEvents: 0,
      totalBodyBytes: 0,
      events: [],
      waiters: new Set(),
      activeTcp: new Set(),
      httpInFlight: new Set(),
      hadConnection: false,
      httpServeOutcomes: {},
      ...(input.responses ? { staticTcpStallObserved: false } : {}),
      revision: 0
    };
    if (input.protocol === 'http') {
      const { host, port } = await this.ensureHttpServer();
      if (this.closedAll) {
        this.markClosed(channel);
        throw new CallbackRefused('callback backend');
      }
      this.httpChannels.set(token, channel);
      this.allChannels.set(token, channel);
      return { token, url: `http://${formatHostForUrl(host)}:${port}/${token}`, host, port };
    }
    const port = await this.startTcpChannel(channel);
    if (this.closedAll) {
      // closeAll() ran while the listener was starting: close it here, it was never registered.
      this.markClosed(channel)?.close();
      throw new CallbackRefused('callback backend');
    }
    this.allChannels.set(token, channel);
    return { token, host: this.advertiseHost, port };
  }

  async pollChannel(input: { token: string; cursor: number; limit: number; waitMs: number; signal: AbortSignal }): Promise<CallbackPollResult> {
    const channel = this.allChannels.get(input.token);
    if (!channel) throw new CallbackRefused('callback handle');
    if (input.signal.aborted) throw new CallbackRefused(input.signal.reason === 'deadline' ? 'timeout' : 'cancelled');

    const unread = () => channel.events.filter(e => e.id > input.cursor);
    if (unread().length === 0 && input.waitMs > 0 && !channel.closed) {
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          clearTimeout(timer);
          channel.waiters.delete(onWake);
          input.signal.removeEventListener('abort', onAbort);
        };
        const onWake = () => { finish(); resolve(); };
        const onAbort = () => {
          finish();
          reject(new CallbackRefused(input.signal.reason === 'deadline' ? 'timeout' : 'cancelled'));
        };
        channel.waiters.add(onWake);
        input.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(onWake, input.waitMs);
      });
    }

    const slice = unread().slice(0, input.limit);
    const nextCursor = slice.length > 0 ? slice.at(-1)!.id : input.cursor;
    return {
      events: slice,
      nextCursor,
      ...LocalPassiveCallbackBackend.stat(channel),
      activeConnections: channel.activeTcp.size + channel.httpInFlight.size,
      unreadEvents: channel.events.filter(e => e.id > nextCursor).length,
      closed: channel.closed
    };
  }

  async closeChannel(token: string): Promise<CallbackChannelStat> {
    const channel = this.allChannels.get(token);
    if (!channel) throw new CallbackRefused('callback handle');
    const srv = this.markClosed(channel);
    if (srv) await new Promise<void>(resolve => { srv.close(() => resolve()); });
    return LocalPassiveCallbackBackend.stat(channel);
  }

  async closeAll(): Promise<{ cleanupUnknown: boolean; channelStats: Record<string, CallbackChannelStat> }> {
    this.closedAll = true;
    const pendingStart = this.httpStartPromise?.catch(() => undefined);
    // Listeners still starting are closed now and their start-up promises rejected; a late listen() callback closes again.
    this.pendingHttpStart?.abort();
    for (const pending of [...this.pendingTcpStarts]) pending.abort();
    const serverCloses: Promise<unknown>[] = [];
    for (const channel of this.allChannels.values()) {
      const srv = this.markClosed(channel);
      if (srv) serverCloses.push(new Promise<void>(resolve => srv.close(() => resolve())));
    }
    // Taken after every channel is marked closed, so requests cut off here are already counted as `channel_closed`.
    const channelStats: Record<string, CallbackChannelStat> = {};
    for (const channel of this.allChannels.values()) channelStats[channel.token] = LocalPassiveCallbackBackend.stat(channel);
    this.httpChannels.clear();
    for (const sock of this.httpSockets) sock.destroy();
    if (this.httpServer) {
      const srv = this.httpServer;
      srv.closeAllConnections?.();
      serverCloses.push(new Promise<void>(resolve => srv.close(() => resolve())));
      this.httpServer = undefined;
      this.httpBoundPort = undefined;
    }
    this.httpStartPromise = undefined;
    if (pendingStart) serverCloses.push(pendingStart);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = await Promise.race([
        Promise.allSettled(serverCloses).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), CLOSE_GRACE_MS); })
      ]);
      return { cleanupUnknown: !done, channelStats };
    } finally {
      clearTimeout(timer);
    }
  }
}
