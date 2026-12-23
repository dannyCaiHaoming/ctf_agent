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
/** V22 §4.3：單一 TCP 事件的 `exchanges` 上限，入站與出站（含 sendFirstOnConnect）合計。 */
export const MAX_TCP_EXCHANGES = 16;
/** V22 §4.6：同題多少個不同靜態 TCP 通道停滯後才輸出提示。 */
export const STATIC_TCP_STALL_SIGNAL_THRESHOLD = 2;

export const MAX_PATH_BYTES = 2048;
export const MAX_HEADERS_BYTES = 4096;
export const CLOSE_GRACE_MS = 4000;

/** V22 §4.5：`callback.create` 參數拒絕的封閉短碼；只指出哪條規則被違反，絕不含原始輸入。 */
export type CallbackArgCode =
  | 'unknown_key'
  | 'invalid_shape'
  | 'invalid_protocol'
  | 'invalid_label'
  | 'responses_require_tcp'
  | 'responses_bounds'
  | 'responses_base64'
  | 'tcp_framing_requires_responses'
  | 'tcp_framing_mode_fields'
  | 'http_static_requires_http'
  | 'http_static_mutually_exclusive'
  | 'http_response_fields'
  | 'http_routes_fields';

/** Thrown for any callback refusal; `code` is a fixed short reason, never secret or payload content. */
export class CallbackRefused extends Error {
  /**
   * `detail`: optional host-side counters for quota refusals (audit only); never secret or payload content.
   * `argCode`: the violated `callback.create` rule, only with code `argument`.
   */
  constructor(readonly code: string, readonly detail?: CallbackQuotaDetail, readonly argCode?: CallbackArgCode) { super(code); }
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

/** 本地結算原因（TCP 與 HTTP 共用）；body 是否完整只看 `bodyTruncated`。`aborted` 只出現在 HTTP。 */
export type CallbackCloseReason = 'peer_end' | 'timeout' | 'error' | 'size_limit' | 'aborted' | 'unknown';

/**
 * V22 §4.3：一筆 TCP 收發的時序中繼資料，不含任何位元組內容。`offsetMs` 自接受連線起以單調時鐘計。
 * 入站一筆對應一次 Node.js `data` 交付，不代表網路封包邊界；`receivedOffset` 是遮蔽前的原始入站偏移，不是落盤檔案的偏移。
 * 出站 `writeState` 是結算當下的本地寫出狀態：`queued` 表示 write callback 尚未回報，`unknown` 留給無法判定的後端；都不證明對端收到。
 */
export type TcpExchangeRecord =
  | { dir: 'in'; offsetMs: number; bytes: number; receivedOffset: number }
  | { dir: 'out'; offsetMs: number; segmentIndex: number; bytes: number; writeState: 'queued' | 'flushed' | 'failed' | 'unknown' };

/** V22 §4.2：channel 級 HTTP 結果統計的封閉集合。 */
export const CALLBACK_SERVE_OUTCOMES = [
  'default_empty_200', 'static_response', 'static_route_hit', 'static_route_miss', 'static_serves_exhausted', 'peer_aborted', 'channel_closed'
] as const;
export type CallbackServeOutcome = typeof CALLBACK_SERVE_OUTCOMES[number];
/** 事件上的結果：已關閉的通道不再產生事件，所以 `channel_closed` 只存在於 channel 統計。 */
export type CallbackEventServeOutcome = Exclude<CallbackServeOutcome, 'channel_closed'>;
export type CallbackServeOutcomeCounts = Partial<Record<CallbackServeOutcome, number>>;

export type CallbackObservationState = 'event_observed' | 'connection_in_progress' | 'events_dropped' | 'return_path_unknown' | 'no_events_yet';
export type CallbackObservedReturnPath = 'observed' | 'unobserved';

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
  /** Local listener only: local reason the connection or request was finalized. */
  closeReason?: CallbackCloseReason;
  /** 本地限定：結算前宿主實際收到的 body 位元組數，可大於保存的 MAX_EVENT_BYTES。 */
  totalBytesReceived?: number;
  /** TCP 本地限定：最多 MAX_TCP_EXCHANGES 筆，結算後不再變動。 */
  exchanges?: readonly TcpExchangeRecord[];
  exchangesTruncated?: true;
  /** HTTP 本地限定：宿主 `writeHead` 成功提交的狀態碼；不證明對端收到。 */
  responseStatus?: 200 | 404;
  serveOutcome?: CallbackEventServeOutcome;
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
  totalBytesReceived?: number;
  exchanges?: readonly TcpExchangeRecord[];
  exchangesTruncated?: true;
  responseStatus?: 200 | 404;
  serveOutcome?: CallbackEventServeOutcome;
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
export interface CallbackChannelStat {
  totalEvents: number;
  droppedEvents: number;
  staticServes?: number;
  /** 本地限定：曾接受 TCP 連線或匹配到 HTTP request。 */
  hadConnection?: boolean;
  /** 本地限定；事件被丟棄或通道關閉時仍累計。 */
  httpServeOutcomes?: CallbackServeOutcomeCounts;
  /** 本地限定，且只有帶靜態 `responses` 的 TCP 通道才有。 */
  staticTcpStallObserved?: boolean;
}

/** V22 §4.4：本地後端的 channel 級事實快照；`revision` 每次變更遞增，供上層拒絕較舊的快照。 */
export interface CallbackChannelObservation {
  hadConnection: boolean;
  totalEvents: number;
  staticTcpStallObserved?: boolean;
  httpServeOutcomes?: CallbackServeOutcomeCounts;
  revision: number;
}

/** `pollChannel` 的結果；選填欄位只有本地後端提供，遠端省略而不填 0。 */
export interface CallbackPollResult extends CallbackChannelStat {
  events: RawCallbackEvent[];
  nextCursor: number;
  closed: boolean;
  /** 尚未結算的 TCP 連線與 HTTP request 數。 */
  activeConnections?: number;
  /** `nextCursor` 之後仍可讀取的事件數。 */
  unreadEvents?: number;
}

export interface CallbackBackend {
  createChannel(input: { run: string; challengeId: string; sessionID: string; protocol: 'http' | 'tcp'; label?: string; responses?: Buffer[]; tcpFraming?: TcpFraming; httpResponse?: HttpStaticResponse; httpRoutes?: HttpStaticRoute[] }): Promise<{ token: string; url?: string; host: string; port: number }>;
  pollChannel(input: { token: string; cursor: number; limit: number; waitMs: number; signal: AbortSignal }): Promise<CallbackPollResult>;
  closeChannel(token: string): Promise<CallbackChannelStat>;
  /** `channelStats` is keyed by backend token and taken once every channel is marked closed, so requests cut off by the close are counted. */
  closeAll(): Promise<{ cleanupUnknown: boolean; channelStats?: Record<string, CallbackChannelStat> }>;
  /** 本地後端的同步快照，以 backend token 為鍵；遠端省略，由 poll／close 回報最終一致。 */
  channelObservations?(): Record<string, CallbackChannelObservation>;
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
  /** 只含已觀測到入站連線或事件的題目；與靜態設定的 `returnPath` 分開。 */
  observedReturnByChallenge: Record<string, { status: 'observed'; protocols: Array<'http' | 'tcp'> }>;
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
    hadConnection?: boolean;
    httpServeOutcomes?: CallbackServeOutcomeCounts;
    staticTcpStallObserved?: boolean;
  }>;
}

/** Default active caps (frozen); a manager may lower or raise only the session cap, within 1..6 (`maxActivePerSession`). */
export const ACTIVE_LIMITS: Readonly<Record<CallbackQuotaScope, number>> = Object.freeze({ session: MAX_CALLBACKS_PER_SESSION, challenge: MAX_CALLBACKS_PER_CHALLENGE, run: MAX_CALLBACKS_PER_RUN });
/** Cumulative creation caps (frozen); never configurable. */
export const TOTAL_LIMITS: Readonly<Record<CallbackQuotaScope, number>> = Object.freeze({ session: MAX_CALLBACKS_CREATED_PER_SESSION, challenge: MAX_CALLBACKS_CREATED_PER_CHALLENGE, run: MAX_CALLBACKS_CREATED_PER_RUN });
export const MIN_ACTIVE_PER_SESSION = 1;
export const MAX_ACTIVE_PER_SESSION = 6;
