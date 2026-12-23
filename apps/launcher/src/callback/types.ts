// callback 的限額常數、拒絕錯誤與共用型別。
// 放在最底層：backend、解析器與 CallbackManager 都依賴它，它不依賴任何同目錄模組。

import type { CallbackAdvertiseScope, CallbackDeploymentConfig } from '../../../cli/src/composition/releaseProfile.js';

/** Active (open, or not yet confirmed closed by the backend) channels; a channel frees its slot only after the backend confirms close. */
export const MAX_CALLBACKS_PER_SESSION = 4;
export const MAX_CALLBACKS_PER_CHALLENGE = 8;
export const MAX_CALLBACKS_PER_RUN = 16;
/** Cumulative creations, independent of close: caps open/close cycling. */
export const MAX_CALLBACKS_CREATED_PER_SESSION = 32;
export const MAX_CALLBACKS_CREATED_PER_CHALLENGE = 64;
export const MAX_CALLBACKS_CREATED_PER_RUN = 128;
export const MAX_EVENTS_PER_CHANNEL = 50;
export const MAX_EVENT_BYTES = 64 * 1024;
export const MAX_CHANNEL_TOTAL_BYTES = 512 * 1024;
export const MAX_CONCURRENT_CONNECTIONS = 16;
export const CONNECTION_TIMEOUT_MS = 5000;
export const MAX_POLL_WAIT_MS = 10000;
export const MAX_POLL_LIMIT = 50;
/** G §5.5 (2026-12-07, opt-in): static HTTP responses served per channel; later requests get an empty 404. */
export const MAX_STATIC_HTTP_SERVES_PER_CHANNEL = 50;
/** Decoded byte limit of one `http_response.body_base64` (the encoded string is capped at 87384 characters). */
export const MAX_STATIC_HTTP_BODY_BYTES = 64 * 1024;
/** V8 §2.1.3: routes of one `http_routes` table; their decoded bodies share MAX_STATIC_HTTP_BODY_BYTES in total. */
export const MAX_STATIC_HTTP_ROUTES = 8;
/** V8 §2.1.2: decoded `tcp_framing.delimiter_base64` length and the `frame_bytes` upper bound. */
export const MAX_TCP_DELIMITER_BYTES = 16;
export const MAX_TCP_FRAME_BYTES = 8192;

export const MAX_PATH_BYTES = 2048;
export const MAX_HEADERS_BYTES = 4096;
export const CLOSE_GRACE_MS = 4000;

/** Thrown for any callback refusal; `code` is a fixed short reason, never secret or payload content. */
export class CallbackRefused extends Error {
  /** Optional host-side counters for quota refusals (audit only); never secret or payload content. */
  constructor(readonly code: string, readonly detail?: CallbackQuotaDetail) { super(code); }
}

export type CallbackQuotaScope = 'session' | 'challenge' | 'run';
export type CallbackQuotaKind = 'active' | 'total';
export interface CallbackQuotaDetail { scope: CallbackQuotaScope; kind: CallbackQuotaKind; count: number; limit: number }
/** Fixed refusal code per quota scope and kind, e.g. `callback session active limit`. */
export const callbackLimitCode = (scope: CallbackQuotaScope, kind: CallbackQuotaKind) => `callback ${scope} ${kind} limit`;

export interface CallbackAvailability {
  status: 'unconfigured' | 'prohibited' | 'available';
  returnPath: 'verified' | 'unknown' | 'not_applicable';
  backend: 'local-listener' | 'remote-http-oast' | null;
  /** Host classification of the configured advertise host; present only for an available local listener. */
  advertiseScope?: CallbackAdvertiseScope;
  /** Static TCP `responses` usable in this run (`CallbackManager.respondEnabled()`); present only when available. */
  allowRespond?: boolean;
  /** Static HTTP `http_response`/`http_routes` usable in this run (`CallbackManager.httpStaticEnabled()`); present only when available. */
  httpStatic?: boolean;
}

export type CallbackTcpMode = 'receive_only' | 'static_prefilled_sequence';
export type CallbackTcpFramingMode = 'chunk' | 'delimiter' | 'byte_count';
export type CallbackHttpMode =
  | 'default_empty_200'
  | 'static_single_response'
  | 'static_exact_routes'
  | 'remote_passive';

/**
 * V19 Batch 4b (A4): protocol-separated callback capability snapshot for an available backend.
 * Semantics: the set of modes ControlService will admit for channel creation (not the bare CallbackManager.create
 * surface, which does not check respondEnabled/httpStaticEnabled itself), never a single pre-chosen channel mode
 * and never dynamic protocol interaction. Remote-http-oast TCP is admitted and forwarded by the host; whether the
 * remote endpoint supports it is decided remotely and remote failures only surface as `callback backend` (local-only
 * static options are refused before leaving the host).
 */
export interface CallbackProtocolCapabilities {
  backend: 'local-listener' | 'remote-http-oast';
  tcp: {
    availableModes: readonly CallbackTcpMode[];
    dynamicProtocol: false;
    /** Listed only when `static_prefilled_sequence` is available (local-listener with respondEnabled()). */
    framingModes?: readonly CallbackTcpFramingMode[];
    /**
     * `local_socket_write_only` on local-listener: `responsesQueued` counts segments handed to local `socket.write()`,
     * never proof the peer received or parsed them. `not_applicable` on remote-http-oast.
     */
    responsesQueuedSemantics: 'local_socket_write_only' | 'not_applicable';
  };
  http: {
    availableModes: readonly CallbackHttpMode[];
    dynamicHandler: false;
    /** MAX_STATIC_HTTP_SERVES_PER_CHANNEL (50) when httpStaticEnabled(), else 0. */
    maxStaticServesPerChannel: number;
    /** MAX_STATIC_HTTP_ROUTES (8) when httpStaticEnabled(), else 0. */
    maxStaticRoutes: number;
    /** Local-listener only: closed channels, unmatched `http_routes` subpaths, or serves beyond cap return empty 404. */
    overflowOrMissStatus?: 404;
  };
}

export type CallbackCloseReason = 'peer_end' | 'timeout' | 'error' | 'size_limit' | 'unknown';

export interface RawCallbackEvent {
  id: number;
  receivedAt: string;
  protocol: 'http' | 'tcp';
  remoteAddress: string | null;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  headersTruncated?: boolean;
  body: Buffer;
  bodyTruncated: boolean;
  /** TCP (local listener) only: static response segments the host handed to `socket.write()`; not proof the peer received them. */
  responsesQueued?: number;
  /** TCP (local listener) only: local reason the connection was finalized. */
  closeReason?: CallbackCloseReason;
}

export interface CallbackEventView {
  id: number;
  receivedAt: string;
  protocol: 'http' | 'tcp';
  remoteAddress: string | null;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  headersTruncated?: boolean;
  bodyPath?: string;
  bodyBytes: number;
  bodyTruncated: boolean;
  responsesQueued?: number;
  closeReason?: CallbackCloseReason;
  preview: string;
}

/** Host-validated static HTTP response of one channel (G §5.5 opt-in, local listener only). */
export interface HttpStaticResponse { status: 200 | 404; contentType: string; body: Buffer }
/** One host-validated `http_routes` entry: `path` is matched exactly against the request path below the channel token. */
export interface HttpStaticRoute extends HttpStaticResponse { path: string }

/** Host-validated declarative framing of the static TCP `responses` (V8 §2.1.2): what counts as one received unit. */
export type TcpFraming = { sendFirstOnConnect: boolean; closeAfterLast: boolean } & (
  | { mode: 'chunk' }
  | { mode: 'delimiter'; delimiter: Buffer }
  | { mode: 'byte_count'; frameBytes: number });

/** Per-channel counters a backend reports; `staticServes` only where static HTTP responses exist. */
export interface CallbackChannelStat { totalEvents: number; droppedEvents: number; staticServes?: number }

export interface CallbackBackend {
  createChannel(input: { run: string; challengeId: string; sessionID: string; protocol: 'http' | 'tcp'; label?: string; responses?: Buffer[]; tcpFraming?: TcpFraming; httpResponse?: HttpStaticResponse; httpRoutes?: HttpStaticRoute[] }): Promise<{ token: string; url?: string; host: string; port: number }>;
  pollChannel(input: { token: string; cursor: number; limit: number; waitMs: number; signal: AbortSignal }): Promise<{ events: RawCallbackEvent[]; nextCursor: number; totalEvents: number; droppedEvents: number; staticServes?: number; closed: boolean }>;
  closeChannel(token: string): Promise<CallbackChannelStat>;
  /** `channelStats` is keyed by backend token and taken before the channels are closed. */
  closeAll(): Promise<{ cleanupUnknown: boolean; channelStats?: Record<string, CallbackChannelStat> }>;
}

export interface CallbackSnapshot {
  policy: CallbackDeploymentConfig['policy'];
  status: CallbackAvailability['status'];
  returnPath: CallbackAvailability['returnPath'];
  backend: CallbackAvailability['backend'];
  /** Local listener bind address actually configured (default 127.0.0.1); null for other backends. */
  bindHost: string | null;
  /** True when the local listener binds every interface (0.0.0.0 / ::). */
  wildcardBind: boolean;
  /** Advertise host classification; present only for an available local listener. */
  advertiseScope?: CallbackAdvertiseScope;
  /** Fixed host warning codes (e.g. `callback_advertise_loopback`); `[]` when none. */
  warnings: string[];
  limits: { active: Record<CallbackQuotaScope, number>; total: Record<CallbackQuotaScope, number> };
  /** Static HTTP responses enabled for this run (profile opt-in, explicit local-docker, local listener). */
  httpStatic: boolean;
  /** Static TCP responses enabled for this run (profile opt-in, local listener). */
  allowRespond: boolean;
  /** V19 Batch 4b (A4): protocol capability snapshot; present only when `capabilitySnapshot()` is non-null. */
  capabilities?: CallbackProtocolCapabilities;
  cleanupUnknown: boolean;
  channels: Array<{
    channel: string;
    challengeId: string;
    sessionID: string;
    protocol: 'http' | 'tcp';
    label: string | null;
    open: boolean;
    createdAt: string;
    closedAt: string | null;
    totalEvents: number;
    droppedEvents: number;
    staticServes: number;
  }>;
}

/** Default active caps (frozen); a manager may lower or raise only the session cap, within 1..6 (`maxActivePerSession`). */
export const ACTIVE_LIMITS: Readonly<Record<CallbackQuotaScope, number>> = Object.freeze({ session: MAX_CALLBACKS_PER_SESSION, challenge: MAX_CALLBACKS_PER_CHALLENGE, run: MAX_CALLBACKS_PER_RUN });
/** Cumulative creation caps (frozen); never configurable. */
export const TOTAL_LIMITS: Readonly<Record<CallbackQuotaScope, number>> = Object.freeze({ session: MAX_CALLBACKS_CREATED_PER_SESSION, challenge: MAX_CALLBACKS_CREATED_PER_CHALLENGE, run: MAX_CALLBACKS_CREATED_PER_RUN });
export const MIN_ACTIVE_PER_SESSION = 1;
export const MAX_ACTIVE_PER_SESSION = 6;
