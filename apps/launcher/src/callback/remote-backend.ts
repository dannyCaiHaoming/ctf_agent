// 自架遠端 HTTP OAST backend。
// 持有 bearer token 的唯一對外呼叫點，與本機 listener 分開。

import { isBlockedPublicOastHost } from '../profile.js';
import { capHeaders } from '../preview.js';
import { capUtf8 } from './redact.js';
import {
  CallbackCreateFailure, CallbackRefused, CLOSE_GRACE_MS, MAX_EVENT_BYTES, MAX_HEADERS_BYTES, MAX_PATH_BYTES, MAX_POLL_WAIT_MS, type CallbackBackend,
  type CallbackCloseResult, type HttpStaticResponse, type HttpStaticRoute, type RawCallbackEvent, type TcpFraming
} from './types.js';

const REMOTE_TIMEOUT_MS = 5000;

/**
 * Self-hosted remote HTTP OAST backend (never permits third-party public OAST hosts).
 * Token is kept host-side in the Authorization header and never exposed in tool outputs or errors.
 */
export class RemoteHttpOastBackend implements CallbackBackend {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly openTokens = new Set<string>();

  constructor(options: { endpointUrl: string; token?: string }) {
    const parsed = new URL(options.endpointUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || !parsed.hostname) {
      throw new CallbackRefused('callback backend');
    }
    if (isBlockedPublicOastHost(parsed.hostname)) {
      throw new CallbackRefused('callback prohibited');
    }
    this.baseUrl = options.endpointUrl.replace(/\/+$/, '');
    this.token = options.token;
  }

  private headers(jsonBody = false): Record<string, string> {
    return {
      ...(jsonBody ? { 'content-type': 'application/json' } : {}),
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {})
    };
  }

  async createChannel(input: { run: string; challengeId: string; sessionID: string; protocol: 'http' | 'tcp'; label?: string; responses?: Buffer[]; tcpFraming?: TcpFraming; httpResponse?: HttpStaticResponse; httpRoutes?: HttpStaticRoute[] }): Promise<{ token: string; url?: string; host: string; port: number }> {
    // Static responses are a local-listener capability only: refused before any request leaves the host.
    if (input.httpResponse !== undefined || input.httpRoutes !== undefined) throw new CallbackCreateFailure('callback backend', 'not_created');
    if (input.tcpFraming !== undefined) throw new CallbackCreateFailure('argument', 'not_created');
    if (input.responses) throw new CallbackCreateFailure('callback backend', 'not_created');
    // Once the POST is in flight, any failure may have happened after the endpoint created the channel.
    const unknown = () => new CallbackCreateFailure('callback backend', 'unknown');
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/channels`, {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({
          run: input.run,
          challengeId: input.challengeId,
          protocol: input.protocol,
          ...(input.label ? { label: input.label } : {})
        }),
        // Never follow redirects: a redirect could carry the Authorization header to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS)
      });
    } catch {
      throw unknown();
    }
    if (!response.ok) throw unknown();
    let payload: unknown;
    try { payload = await response.json(); } catch { throw unknown(); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw unknown();
    const data = payload as Record<string, unknown>;
    if (typeof data.id !== 'string' || !data.id || typeof data.host !== 'string' || !data.host ||
      typeof data.port !== 'number' || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) {
      throw unknown();
    }
    if (data.url !== undefined && typeof data.url !== 'string') throw unknown();
    this.openTokens.add(data.id);
    return { token: data.id, ...(data.url ? { url: data.url } : {}), host: data.host, port: data.port };
  }

  async pollChannel(input: { token: string; cursor: number; limit: number; waitMs: number; signal: AbortSignal }): Promise<{ events: RawCallbackEvent[]; nextCursor: number; totalEvents: number; droppedEvents: number; closed: boolean }> {
    if (input.signal.aborted) throw new CallbackRefused(input.signal.reason === 'deadline' ? 'timeout' : 'cancelled');
    const timeout = AbortSignal.timeout(Math.min(MAX_POLL_WAIT_MS, input.waitMs) + REMOTE_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/channels/${encodeURIComponent(input.token)}/events?after=${input.cursor}&limit=${input.limit}&wait_ms=${input.waitMs}`,
        { method: 'GET', headers: this.headers(false), redirect: 'error', signal: AbortSignal.any([input.signal, timeout]) }
      );
    } catch {
      if (input.signal.aborted) throw new CallbackRefused(input.signal.reason === 'deadline' ? 'timeout' : 'cancelled');
      throw new CallbackRefused('callback backend');
    }
    if (!response.ok) throw new CallbackRefused('callback backend');
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new CallbackRefused('callback backend'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new CallbackRefused('callback backend');
    const data = payload as Record<string, unknown>;
    const rawEvents = Array.isArray(data.events) ? data.events : null;
    if (!rawEvents) throw new CallbackRefused('callback backend');
    const events: RawCallbackEvent[] = [];
    for (const item of rawEvents.slice(0, input.limit)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const ev = item as Record<string, unknown>;
      if (typeof ev.id !== 'number' || !Number.isSafeInteger(ev.id) || ev.id <= input.cursor) continue;
      let rawBody = Buffer.alloc(0);
      if (typeof ev.bodyBase64 === 'string') rawBody = Buffer.from(ev.bodyBase64, 'base64');
      else if (typeof ev.body === 'string') rawBody = Buffer.from(ev.body, 'utf8');
      const truncated = rawBody.length > MAX_EVENT_BYTES || ev.bodyTruncated === true;
      const body = rawBody.length > MAX_EVENT_BYTES ? rawBody.subarray(0, MAX_EVENT_BYTES) : rawBody;
      const headerRec = ev.headers && typeof ev.headers === 'object' && !Array.isArray(ev.headers)
        ? capHeaders(ev.headers as Record<string, string | string[] | undefined>, MAX_HEADERS_BYTES)
        : undefined;
      events.push({
        id: ev.id,
        receivedAt: typeof ev.receivedAt === 'string' ? ev.receivedAt : new Date().toISOString(),
        protocol: ev.protocol === 'tcp' ? 'tcp' : 'http',
        remoteAddress: typeof ev.remoteAddress === 'string' ? ev.remoteAddress : null,
        ...(typeof ev.method === 'string' ? { method: ev.method } : {}),
        ...(typeof ev.path === 'string' ? { path: capUtf8(ev.path, MAX_PATH_BYTES) } : {}),
        ...(headerRec ? { headers: headerRec.headers, headersTruncated: headerRec.truncated || ev.headersTruncated === true } : {}),
        body,
        bodyTruncated: truncated
      });
    }
    const nextCursor = typeof data.nextCursor === 'number' && Number.isSafeInteger(data.nextCursor)
      ? data.nextCursor
      : (events.length > 0 ? events.at(-1)!.id : input.cursor);
    const totalEvents = typeof data.totalEvents === 'number' && Number.isSafeInteger(data.totalEvents) ? data.totalEvents : events.length;
    const droppedEvents = typeof data.droppedEvents === 'number' && Number.isSafeInteger(data.droppedEvents) ? data.droppedEvents : 0;
    const closed = data.closed === true;
    return { events, nextCursor, totalEvents, droppedEvents, closed };
  }

  async closeChannel(token: string): Promise<{ totalEvents: number; droppedEvents: number }> {
    // The token stays tracked until the endpoint confirms the close, so closeAll() retries a failed close.
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/channels/${encodeURIComponent(token)}`, {
        method: 'DELETE',
        headers: this.headers(false),
        redirect: 'error',
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS)
      });
    } catch {
      throw new CallbackRefused('callback backend');
    }
    if (!response.ok) throw new CallbackRefused('callback backend');
    this.openTokens.delete(token);
    let payload: Record<string, unknown> = {};
    try { payload = (await response.json()) as Record<string, unknown>; } catch { /* empty body allowed */ }
    return {
      totalEvents: typeof payload.totalEvents === 'number' && Number.isSafeInteger(payload.totalEvents) ? payload.totalEvents : 0,
      droppedEvents: typeof payload.droppedEvents === 'number' && Number.isSafeInteger(payload.droppedEvents) ? payload.droppedEvents : 0
    };
  }

  /** A token counts as closed only when its own DELETE was confirmed; anything still tracked leaves the cleanup unknown. */
  async closeAll(): Promise<CallbackCloseResult> {
    const tokens = [...this.openTokens];
    if (!tokens.length) return { cleanupUnknown: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(tokens.map(t => this.closeChannel(t))),
        new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_GRACE_MS); })
      ]);
      if (!this.openTokens.size) return { cleanupUnknown: false };
      return { cleanupUnknown: true, confirmedClosedTokens: tokens.filter(t => !this.openTokens.has(t)) };
    } finally {
      clearTimeout(timer);
    }
  }
}
