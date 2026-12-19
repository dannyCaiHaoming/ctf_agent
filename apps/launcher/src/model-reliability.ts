// V3 Phase 1 (design v3 §2.1): per-request model reliability bookkeeping. Pure logic, no I/O.
// The plugin forwards sanitized OpenCode events (`model.event`), the control service records admissions and tool starts,
// and the launcher loop asks `check()` for the reliability stop reason. Only whitelisted facts are kept: no message text,
// reasoning text, deltas, raw error messages or credentials ever enter a record.

import { MODEL_TIMER_MAX_MS, modelReliabilityBudgetError } from '../../cli/src/composition/releaseProfile.js';

/** Node.js setTimeout upper bound; larger values degrade to 1 ms. */
export const MAX_TIMER_MS = MODEL_TIMER_MAX_MS;
/** Shared validation of the four optional budget fields (release profile and RunBudget); returns the offending field. */
export { modelReliabilityBudgetError };
export const MAX_PROVIDER_RETRIES_LIMIT = 10;
/** V4 §2.5: upper bound of budget.maxChildReliabilityStops and its default when any reliability limit is configured. */
export const MAX_CHILD_RELIABILITY_STOPS_LIMIT = 10;
export const DEFAULT_CHILD_RELIABILITY_STOPS = 2;
/** Slack between the engine's own chunk timer and the host-observed last activity (plugin RPC latency, throttling). */
export const STALL_TOLERANCE_MS = 250;
/**
 * V10-1B: the engine's `chunkTimeout` equals the host stream-idle limit. While a retry is still allowed, the host waits this much longer
 * so the engine times out first and retries in-session. Idle limits below the minimum keep exact enforcement.
 */
export const ENGINE_RETRY_GRACE_MS = 5_000;
export const ENGINE_RETRY_GRACE_MIN_IDLE_MS = 10_000;

export const PROVIDER_ERROR_CLASSES = ['auth', 'rate_limit', 'server_error', 'client_error', 'context_overflow', 'content_filter',
  'output_length', 'network_or_timeout', 'aborted', 'unknown'] as const;
export type ProviderErrorClass = typeof PROVIDER_ERROR_CLASSES[number];
export const RELIABILITY_STOP_REASONS = ['model_request_timeout', 'model_stream_stalled', 'provider_error'] as const;
export type ReliabilityStopReason = typeof RELIABILITY_STOP_REASONS[number];
export type ModelCallOutcome = 'completed' | 'request_timeout' | 'stream_stalled' | 'provider_error' | 'cancelled' | 'deadline_exceeded' |
  'budget_exceeded' | 'local_error' | 'incomplete';
export type TimeoutSource = 'none' | 'overall_deadline' | 'request_timeout' | 'stream_idle_timeout' | 'provider_retry_limit';
export type FinalFailureCategory = 'none' | 'overall_deadline' | 'budget_exceeded' | 'user_cancelled' | 'request_timeout' | 'stream_stalled' |
  'provider_error' | 'local_error' | 'unknown';

export interface ModelReliabilityBudget {
  modelRequestTimeoutMs?: number;
  modelHeaderTimeoutMs?: number;
  modelStreamIdleTimeoutMs?: number;
  maxProviderRetries?: number;
  maxChildReliabilityStops?: number;
}
export interface ModelReliabilityConfig {
  modelRequestTimeoutMs: number | null;
  modelHeaderTimeoutMs: number | null;
  modelStreamIdleTimeoutMs: number | null;
  /** null: no retry interception (all four budget fields absent). */
  maxProviderRetries: number | null;
  /** V4 §2.5: child-session reliability stops isolated before the run stops; 0 disables isolation, null when no reliability limit is configured. */
  maxChildReliabilityStops: number | null;
}

/**
 * Effective values: a configured timeout without maxProviderRetries means 0 retries; nothing configured means no interception (null).
 * V4 §2.5: with any timeout or maxProviderRetries configured, an absent maxChildReliabilityStops means 2 (explicit 0 disables isolation);
 * without them the field stays unused (its explicit value, otherwise null).
 */
export function effectiveModelReliability(budget: ModelReliabilityBudget | undefined): ModelReliabilityConfig {
  const b = budget ?? {};
  const anyTimeout = b.modelRequestTimeoutMs !== undefined || b.modelHeaderTimeoutMs !== undefined || b.modelStreamIdleTimeoutMs !== undefined;
  const enabled = anyTimeout || b.maxProviderRetries !== undefined;
  return {
    modelRequestTimeoutMs: b.modelRequestTimeoutMs ?? null,
    modelHeaderTimeoutMs: b.modelHeaderTimeoutMs ?? null,
    modelStreamIdleTimeoutMs: b.modelStreamIdleTimeoutMs ?? null,
    maxProviderRetries: b.maxProviderRetries ?? (anyTimeout ? 0 : null),
    maxChildReliabilityStops: b.maxChildReliabilityStops ?? (enabled ? DEFAULT_CHILD_RELIABILITY_STOPS : null)
  };
}

export interface UsageInfo {
  tokens?: { input?: unknown; output?: unknown; reasoning?: unknown } | null;
  time?: { completed?: unknown } | null;
  error?: unknown;
}
const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
export function validTokens(tokens: UsageInfo['tokens']): tokens is { input: number; output: number; reasoning: number } {
  return !!tokens && validCount(tokens.input) && validCount(tokens.output) && validCount(tokens.reasoning);
}
/**
 * The single usage criterion (design v3 §2.1.3): finite non-negative tokens, and for an unfinished or errored/aborted message
 * a positive sum, so the engine's `{0,0,0}` placeholder never counts as reported usage. A cleanly completed message may report zero.
 */
export function isValidReportedUsage(info: UsageInfo): boolean {
  if (!validTokens(info.tokens)) return false;
  if (info.time?.completed === undefined || info.time?.completed === null || Boolean(info.error)) {
    return info.tokens.input + info.tokens.output + info.tokens.reasoning > 0;
  }
  return true;
}

const HINT_PATTERNS: Array<[RegExp, ProviderErrorClass]> = [
  [/context[ _-]?(?:overflow|length|window)|maximum context|too many tokens|prompt is too long/i, 'context_overflow'],
  [/content[ _-]?filter|safety system|moderation/i, 'content_filter'],
  [/rate[ _-]?limit|too many requests|quota/i, 'rate_limit'],
  [/^auth$|unauthori[sz]ed|forbidden|invalid api key|authentication/i, 'auth'],
  [/time[ _-]?d? ?out|timeout|etimedout|econnreset|econnrefused|socket|network|fetch failed|terminated|sse read/i, 'network_or_timeout'],
  [/server[ _-]?error|overloaded|unavailable|bad gateway|internal/i, 'server_error'],
  [/client[ _-]?error/i, 'client_error'],
  [/output[ _-]?length/i, 'output_length'],
  [/abort/i, 'aborted']
];

/** Explicit timeout evidence (distinct from non-timeout network resets like ECONNRESET or `SSE read failed: ECONNRESET`); never matches the enum string `network_or_timeout`. */
const EXPLICIT_TIMEOUT_HINT = /time[ _-]?d?\s*out|etimedout|\btimeout\b/i;
const isExplicitTimeoutHint = (v: unknown): boolean => typeof v === 'string' && v !== 'network_or_timeout' && EXPLICIT_TIMEOUT_HINT.test(v.slice(0, 2000));
/** Caps the clock-skew tolerance on short limits so e.g. a 250 ms idle limit never treats a 1 ms reset as a stall. */
const timingTolerance = (limit: number): number => Math.min(STALL_TOLERANCE_MS, Math.floor(limit / 4));

/** Whitelisted classification; the hint is only matched, never stored or echoed. */
export function classifyProviderError(errorName: unknown, statusCode: unknown, messageHint?: unknown): ProviderErrorClass {
  switch (errorName) {
    case 'ProviderAuthError': return 'auth';
    case 'ContextOverflowError': return 'context_overflow';
    case 'ContentFilterError': return 'content_filter';
    case 'MessageOutputLengthError': return 'output_length';
    case 'MessageAbortedError': return 'aborted';
  }
  const code = safeStatusCode(statusCode);
  if (code !== null) {
    if (code === 401 || code === 403) return 'auth';
    if (code === 429) return 'rate_limit';
    if (code === 408 || code === 504) return 'network_or_timeout';
    if (code === 413) return 'context_overflow';
    if (code >= 500) return 'server_error';
    if (code >= 400) return 'client_error';
  }
  if (typeof messageHint === 'string' && messageHint) {
    const hint = messageHint.slice(0, 2000);
    for (const [pattern, cls] of HINT_PATTERNS) if (pattern.test(hint)) return cls;
  }
  return 'unknown';
}

export function safeStatusCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;
}
const safeId = (value: unknown): string | null => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) ? value : null;
const safeTime = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const safeAttempt = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
const safeFinish = (value: unknown): string | null => typeof value === 'string' && /^[a-z][a-z_-]{0,31}$/.test(value) ? value : null;
const safeErrorName = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z][A-Za-z]{0,63}$/.test(value) ? value : null;

export interface ObservedUsage { availability: 'reported' | 'unavailable'; input: number | null; output: number | null; reasoning: number | null }

export interface ModelCallRecord {
  admitNo: number;
  sessionID: string;
  role: string;
  provider: string | null;
  model: string | null;
  userMessageID: string | null;
  assistantMessageID: string | null;
  startedAt: number;
  /** First OpenCode stream part/delta event seen by the host; not the HTTP response-header time. */
  firstActivityAt: number | null;
  lastActivityAt: number;
  endedAt: number | null;
  durationMs: number | null;
  outcome: ModelCallOutcome | null;
  timeoutSource: TimeoutSource;
  providerErrorClass: ProviderErrorClass | null;
  httpStatusCode: number | null;
  retryAttempts: number;
  cancelled: boolean;
  finish: string | null;
  observedUsage: ObservedUsage;
}

interface Internal extends ModelCallRecord {
  settled: boolean;
  completedSignal: boolean;
  errorName: string | null;
  /** Classified hint only (enum); raw text is discarded at once. */
  hintClass: ProviderErrorClass | null;
  /** True only when the sanitized error hint carried explicit timeout evidence (not generic ECONNRESET/socket). */
  timeoutHint: boolean;
  /** A failure signal waiting for `check()`: a provider error or a retry beyond the limit, with when it was seen. */
  failure?: { kind: 'error' | 'retry_limit'; at: number };
  /**
   * V10-1A: true after a legacy `tool-call` (`pending` tool part) activity; OpenCode 1.19.3 emitted no further deltas during
   * tool-argument streaming, so the host idle check deferred to the engine's `chunkTimeout` + host request limit until another
   * activity or retry arrived. V15: OpenCode v2.5.1 streams `session.tool.input.*` live as `tool-call-delta`, which refreshes
   * `lastActivityAt` like any delta and never sets this flag, so the host idle check stays active during argument streaming.
   */
  streamingToolCall: boolean;
}

export type ModelEvent =
  | { kind: 'status'; status: 'idle' | 'busy' | 'retry'; attempt?: number; next?: number; hint?: string; timeoutHint?: boolean; statusCode?: number }
  | { kind: 'session_error'; errorName?: string; statusCode?: number; isRetryable?: boolean; hint?: string; timeoutHint?: boolean }
  | { kind: 'message'; messageID: string; parentID?: string; created?: number; completed?: number; finish?: string; errorName?: string; statusCode?: number;
      isRetryable?: boolean; hint?: string; timeoutHint?: boolean; tokens?: { input: number; output: number; reasoning: number } }
  | { kind: 'retry_part'; messageID?: string; attempt?: number; errorName?: string; statusCode?: number; isRetryable?: boolean; hint?: string; timeoutHint?: boolean }
  | { kind: 'stream_activity'; messageID?: string; partType?: string };

/** Sanitizes an untrusted plugin payload into a ModelEvent; anything unknown is dropped. */
export function parseModelEvent(raw: unknown): ModelEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  const hint = typeof b.hint === 'string' ? classifyProviderError(undefined, undefined, b.hint) : undefined;
  const timeoutHint = b.timeoutHint === true || isExplicitTimeoutHint(b.hint);
  const common = { ...(safeErrorName(b.errorName) ? { errorName: safeErrorName(b.errorName)! } : {}),
    ...(safeStatusCode(b.statusCode) !== null ? { statusCode: safeStatusCode(b.statusCode)! } : {}),
    ...(typeof b.isRetryable === 'boolean' ? { isRetryable: b.isRetryable } : {}), ...(hint && hint !== 'unknown' ? { hint } : {}),
    ...(timeoutHint ? { timeoutHint: true } : {}) };
  switch (b.kind) {
    case 'status': {
      if (b.status !== 'idle' && b.status !== 'busy' && b.status !== 'retry') return undefined;
      return { kind: 'status', status: b.status, ...(safeAttempt(b.attempt) !== null ? { attempt: safeAttempt(b.attempt)! } : {}),
        ...(safeTime(b.next) !== null ? { next: safeTime(b.next)! } : {}), ...(common.hint ? { hint: common.hint } : {}),
        ...(common.timeoutHint ? { timeoutHint: true } : {}),
        ...(common.statusCode !== undefined ? { statusCode: common.statusCode } : {}) };
    }
    case 'session_error': return { kind: 'session_error', ...common };
    case 'message': {
      const messageID = safeId(b.messageID);
      if (!messageID) return undefined;
      const t = b.tokens && typeof b.tokens === 'object' ? b.tokens as UsageInfo['tokens'] : undefined;
      return { kind: 'message', messageID, ...(safeId(b.parentID) ? { parentID: safeId(b.parentID)! } : {}),
        ...(safeTime(b.created) !== null ? { created: safeTime(b.created)! } : {}), ...(safeTime(b.completed) !== null ? { completed: safeTime(b.completed)! } : {}),
        ...(safeFinish(b.finish) ? { finish: safeFinish(b.finish)! } : {}), ...common,
        ...(validTokens(t) ? { tokens: { input: t.input, output: t.output, reasoning: t.reasoning } } : {}) };
    }
    case 'retry_part': return { kind: 'retry_part', ...(safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}),
      ...(safeAttempt(b.attempt) !== null ? { attempt: safeAttempt(b.attempt)! } : {}), ...common };
    case 'stream_activity': return { kind: 'stream_activity', ...(safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}),
      ...(typeof b.partType === 'string' && /^[a-z][a-z_-]{0,31}$/.test(b.partType) ? { partType: b.partType } : {}) };
    default: return undefined;
  }
}

export interface SessionStatusLike { type?: string; attempt?: unknown; message?: unknown; next?: unknown }

/** V4 §2.5: graded reliability decision. `stop_run` locks the run; `isolate_child` settled one child call without locking the run. */
export interface ReliabilityHit {
  action: 'stop_run' | 'isolate_child';
  reason: ReliabilityStopReason;
  sessionID: string;
  admitNo: number;
}

export interface ModelReliabilityHooks {
  onSettled?: (record: ModelCallRecord) => void;
  onRetry?: (fact: { admitNo: number; sessionID: string; attempt: number; providerErrorClass: ProviderErrorClass; httpStatusCode: number | null }) => void;
}

const STOP_ORDER: readonly ReliabilityStopReason[] = RELIABILITY_STOP_REASONS;
const EMPTY_USAGE: ObservedUsage = { availability: 'unavailable', input: null, output: null, reasoning: null };

export function finalFailureCategoryFor(stopReason: string | null | undefined): FinalFailureCategory {
  switch (stopReason) {
    case 'completed': return 'none';
    case 'deadline': return 'overall_deadline';
    case 'budget': return 'budget_exceeded';
    case 'user_cancelled': return 'user_cancelled';
    case 'model_request_timeout': return 'request_timeout';
    case 'model_stream_stalled': return 'stream_stalled';
    case 'provider_error': return 'provider_error';
    case 'error': return 'local_error';
    default: return stopReason == null ? 'none' : 'unknown';
  }
}

/** Local OpenCode bookkeeping parts that do not represent upstream streamed token progress (`step-start` fires before any token). */
export const NON_STREAM_PART_TYPES = new Set(['tool', 'step-start', 'step-finish', 'snapshot', 'patch', 'compaction']);
/** Legacy (OpenCode 1.19.3) tool part activity after which no deltas arrive until the call ends. */
const LEGACY_SILENT_TOOL_CALL = 'tool-call';
/** V15: v2.5.1 live tool-argument stream (`session.tool.input.started/delta/ended`); refreshes activity, never defers idle. */
export const TOOL_CALL_DELTA = 'tool-call-delta';

/**
 * V18 WP-P1: truncation counts over the final call records. `emptyOutputLength` needs reported usage with output 0; an unavailable usage is
 * never read as 0. `byRole` keys are the admitted role names.
 */
export interface TruncationStats { total: number; length: number; emptyOutputLength: number; byRole: Record<string, { total: number; length: number }> }
export function truncationStats(records: readonly ModelCallRecord[]): TruncationStats {
  const byRole: Record<string, { total: number; length: number }> = {};
  let length = 0, emptyOutputLength = 0;
  for (const r of records) {
    const row = byRole[r.role] ??= { total: 0, length: 0 };
    row.total++;
    if (r.finish !== 'length') continue;
    row.length++; length++;
    if (r.observedUsage.availability === 'reported' && r.observedUsage.output === 0) emptyOutputLength++;
  }
  return { total: records.length, length, emptyOutputLength, byRole };
}
/** V18: closed `finish` vocabulary of the `model.usage` audit fact; a missing finish is `unknown`, anything else `other`. */
export const MODEL_USAGE_FINISHES = ['stop', 'length', 'tool-calls', 'content-filter', 'error', 'other', 'unknown'] as const;
export function modelUsageFinish(finish: string | null): typeof MODEL_USAGE_FINISHES[number] {
  if (finish === null) return 'unknown';
  return (MODEL_USAGE_FINISHES as readonly string[]).includes(finish) ? finish as typeof MODEL_USAGE_FINISHES[number] : 'other';
}

export class ModelReliabilityTracker {
  readonly config: ModelReliabilityConfig;
  private readonly records: Internal[] = [];
  private readonly active = new Map<string, Internal>();
  private readonly byAssistant = new Map<string, Internal>();
  /** Per session: assistant and user message ids bound to earlier calls; their late activity never counts for a newer call. */
  private readonly seen = new Map<string, Set<string>>();
  private locked?: { reason: ReliabilityStopReason; admitNo: number; sessionID: string };
  private finalized = false;
  /** V4 §2.5: child-session reliability failures settled without stopping the run. */
  private childIsolatedStops = 0;

  constructor(config: ModelReliabilityConfig, private readonly hooks: ModelReliabilityHooks = {}) { this.config = config; }

  /** True when any reliability field is configured; without it the tracker observes but never stops the run. */
  get enabled(): boolean { return this.config.maxProviderRetries !== null; }

  start(input: { admitNo: number; sessionID: string; role: string; provider?: unknown; model?: unknown; userMessageID?: unknown }, now: number): void {
    this.superseded(input.sessionID, now);
    const userMessageID = safeId(input.userMessageID);
    const record: Internal = {
      admitNo: input.admitNo, sessionID: input.sessionID, role: input.role,
      provider: typeof input.provider === 'string' && input.provider ? input.provider.slice(0, 128) : null,
      model: typeof input.model === 'string' && input.model ? input.model.slice(0, 128) : null,
      userMessageID, assistantMessageID: null, startedAt: now, firstActivityAt: null, lastActivityAt: now, endedAt: null, durationMs: null,
      outcome: null, timeoutSource: 'none', providerErrorClass: null, httpStatusCode: null, retryAttempts: 0, cancelled: false, finish: null,
      observedUsage: { ...EMPTY_USAGE }, settled: false, completedSignal: false, errorName: null, hintClass: null, timeoutHint: false, streamingToolCall: false
    };
    this.records.push(record);
    if (this.finalized) { this.settle(record, 'incomplete', 'none', now); return; }
    this.active.set(input.sessionID, record);
  }

  /** The session asks for its next model call, so a still open earlier one has ended; also used when the host refuses that next call. */
  superseded(sessionID: string, now: number): void {
    const previous = this.active.get(sessionID);
    if (previous) this.settle(previous, previous.completedSignal ? 'completed' : 'incomplete', 'none', now);
  }

  /** A tool call started in this session: the model turn already produced output, so a slow tool never counts as a model timeout. */
  toolStarted(sessionID: string, now: number): void {
    const record = this.active.get(sessionID);
    if (record && !record.failure) this.settle(record, 'completed', 'none', now);
  }

  event(sessionID: string, event: ModelEvent, now: number): void {
    switch (event.kind) {
      case 'stream_activity': {
        if (event.partType && NON_STREAM_PART_TYPES.has(event.partType)) return;
        const record = this.active.get(sessionID);
        if (!record) return;
        const seen = this.seen.get(sessionID);
        const ok = record.assistantMessageID !== null ? record.assistantMessageID === event.messageID
          : (!event.messageID || !seen?.has(event.messageID));
        if (!ok) return;
        record.lastActivityAt = Math.max(record.lastActivityAt, now);
        record.firstActivityAt ??= now;
        record.timeoutHint = false;
        // `tool-call-delta` (v2 live argument streaming) is ordinary activity; only the legacy silent `tool-call` defers the idle check.
        record.streamingToolCall = event.partType === LEGACY_SILENT_TOOL_CALL;
        return;
      }
      case 'message': return this.onMessage(sessionID, event, now);
      case 'status': {
        const record = this.active.get(sessionID);
        if (!record) return;
        if (event.status === 'idle') {
          if (!record.failure && !record.errorName) this.settle(record, 'completed', 'none', now);
          return;
        }
        if (event.status === 'retry') this.onRetry(record, event.attempt, undefined, event.statusCode, event.hint, now, event.timeoutHint);
        return;
      }
      case 'retry_part': {
        const record = this.findForMessage(sessionID, event.messageID);
        if (!record || record.settled) return;
        this.onRetry(record, event.attempt, event.errorName, event.statusCode, event.hint, now, event.timeoutHint);
        return;
      }
      case 'session_error': {
        const record = this.active.get(sessionID);
        if (!record) return;
        this.onError(record, event.errorName, event.statusCode, event.hint, now, event.timeoutHint);
        return;
      }
    }
  }

  /** Final export of the session's messages: binds ids and backfills usage/finish, never changes a settled outcome. */
  observeMessages(sessionID: string, messages: ReadonlyArray<{ info: Record<string, unknown> }>, now: number): void {
    // A call settled before any message.updated reached the host is bound only on an unambiguous match: exactly one unbound call
    // with this user message and exactly one not-yet-bound assistant reply to it, created no earlier than the call (minus slack).
    const assistants = messages.map(m => m.info).filter(info => info.role === 'assistant' && (info.sessionID === undefined || info.sessionID === sessionID));
    for (const record of this.records) {
      if (record.sessionID !== sessionID || record.assistantMessageID !== null || record.userMessageID === null) continue;
      if (this.records.filter(r => r.sessionID === sessionID && r.userMessageID === record.userMessageID && r.assistantMessageID === null).length !== 1) continue;
      const replies = assistants.filter(info => info.parentID === record.userMessageID && safeId(info.id) && !this.byAssistant.has(info.id as string)
        && !(safeTime((info.time as Record<string, unknown> | undefined)?.created) !== null && (info.time as { created: number }).created < record.startedAt - 60_000));
      if (replies.length === 1) this.bind(record, replies[0]!.id as string);
    }
    for (const { info } of messages) {
      if (info.role !== 'assistant' || info.sessionID !== undefined && info.sessionID !== sessionID) continue;
      const id = safeId(info.id);
      if (!id) continue;
      const time = (info.time ?? {}) as Record<string, unknown>;
      const error = (info.error ?? undefined) as Record<string, unknown> | undefined;
      const data = (error?.data ?? {}) as Record<string, unknown>;
      const tokens = info.tokens as UsageInfo['tokens'];
      this.onMessage(sessionID, { kind: 'message', messageID: id, ...(safeId(info.parentID) ? { parentID: safeId(info.parentID)! } : {}),
        ...(safeTime(time.created) !== null ? { created: safeTime(time.created)! } : {}), ...(safeTime(time.completed) !== null ? { completed: safeTime(time.completed)! } : {}),
        ...(safeFinish(info.finish) ? { finish: safeFinish(info.finish)! } : {}),
        ...(error ? { errorName: safeErrorName(error.name) ?? 'UnknownError', ...(safeStatusCode(data.statusCode) !== null ? { statusCode: safeStatusCode(data.statusCode)! } : {}) } : {}),
        ...(validTokens(tokens) ? { tokens: { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning } } : {}) }, now);
    }
  }

  /**
   * The reliability stop reason to apply now, if any (already-locked first). Only meaningful when enabled; run-level reasons
   * (user_cancelled, deadline, budget) are checked by the caller before this.
   */
  check(statuses: Readonly<Record<string, SessionStatusLike | undefined>> | undefined, now: number): ReliabilityStopReason | undefined {
    return this.checkDetailed(statuses, now)?.reason;
  }

  /**
   * V4 §2.5 graded check. A failure of the root session (or of any session when `rootSessionId` is absent), or one beyond
   * `maxChildReliabilityStops` isolated child failures, locks the run (`stop_run`). A failure of a non-root child session within
   * the allowance settles only that call (outcome, timeout source, unavailable usage, `model.settled`) and returns `isolate_child`;
   * the settled call leaves the active set, so a later check never counts it twice.
   */
  checkDetailed(statuses: Readonly<Record<string, SessionStatusLike | undefined>> | undefined, now: number, options: { rootSessionId?: string } = {}): ReliabilityHit | undefined {
    if (this.locked) return { action: 'stop_run', ...this.locked };
    if (this.finalized) return undefined;
    if (statuses) for (const [sessionID, status] of Object.entries(statuses)) {
      const record = this.active.get(sessionID);
      if (record && status?.type === 'retry') this.onRetry(record, safeAttempt(status.attempt) ?? undefined, undefined, undefined,
        typeof status.message === 'string' ? classifyProviderError(undefined, undefined, status.message) : undefined, now);
    }
    if (!this.enabled) return undefined;
    let best: { reason: ReliabilityStopReason; record: Internal; source: TimeoutSource } | undefined;
    const consider = (reason: ReliabilityStopReason, record: Internal, source: TimeoutSource) => {
      if (!best || STOP_ORDER.indexOf(reason) < STOP_ORDER.indexOf(best.reason) || STOP_ORDER.indexOf(reason) === STOP_ORDER.indexOf(best.reason) && record.admitNo < best.record.admitNo) best = { reason, record, source };
    };
    const { modelRequestTimeoutMs: request, modelStreamIdleTimeoutMs: idle } = this.config;
    for (const record of this.active.values()) {
      // Within one call the earliest crossing wins; across calls the fixed priority order decides.
      const crossings: Array<{ reason: ReliabilityStopReason; source: TimeoutSource; at: number }> = [];
      if (request !== null && now - record.startedAt >= request) crossings.push({ reason: 'model_request_timeout', source: 'request_timeout', at: record.startedAt + request });
      const retryGrace = idle !== null && idle >= ENGINE_RETRY_GRACE_MIN_IDLE_MS && this.config.maxProviderRetries !== null
        && record.retryAttempts < this.config.maxProviderRetries ? ENGINE_RETRY_GRACE_MS : 0;
      if (idle !== null && !record.streamingToolCall && now - record.lastActivityAt >= idle + retryGrace) crossings.push({ reason: 'model_stream_stalled', source: 'stream_idle_timeout', at: record.lastActivityAt + idle + retryGrace });
      if (record.failure) {
        const timed = this.timingReason(record, record.failure.at);
        crossings.push(timed ? { ...timed, at: record.failure.at } : { reason: 'provider_error', source: record.failure.kind === 'retry_limit' ? 'provider_retry_limit' : 'none', at: record.failure.at });
      }
      crossings.sort((a, b) => a.at - b.at || STOP_ORDER.indexOf(a.reason) - STOP_ORDER.indexOf(b.reason));
      if (crossings[0]) consider(crossings[0].reason, record, crossings[0].source);
    }
    if (!best) return undefined;
    const chosen = best as { reason: ReliabilityStopReason; record: Internal; source: TimeoutSource };
    const record = chosen.record;
    if (chosen.reason === 'provider_error') record.providerErrorClass = this.errorClass(record);
    else if (record.errorName || record.failure) { const cls = this.errorClass(record); record.providerErrorClass = cls === 'unknown' ? null : cls; }
    this.settle(record, chosen.reason === 'model_request_timeout' ? 'request_timeout' : chosen.reason === 'model_stream_stalled' ? 'stream_stalled' : 'provider_error', chosen.source, now);
    const child = options.rootSessionId !== undefined && record.sessionID !== options.rootSessionId;
    if (child && this.childIsolatedStops < (this.config.maxChildReliabilityStops ?? 0)) {
      this.childIsolatedStops++;
      return { action: 'isolate_child', reason: chosen.reason, sessionID: record.sessionID, admitNo: record.admitNo };
    }
    this.locked = { reason: chosen.reason, admitNo: record.admitNo, sessionID: record.sessionID };
    return { action: 'stop_run', ...this.locked };
  }

  /** V4 §2.5: child-session reliability failures isolated so far. */
  get isolatedChildStops(): number { return this.childIsolatedStops; }

  /** Run stop: every unsettled call takes the outcome of the run-level reason; the call that caused a reliability stop keeps its own. */
  finalizeAll(stopReason: string, now: number): void {
    if (this.finalized) return;
    this.finalized = true;
    for (const record of [...this.active.values()]) {
      switch (stopReason) {
        case 'user_cancelled': record.cancelled = true; this.settle(record, 'cancelled', 'none', now); break;
        case 'deadline': this.settle(record, 'deadline_exceeded', 'overall_deadline', now); break;
        case 'budget': this.settle(record, 'budget_exceeded', 'none', now); break;
        case 'error': this.settle(record, 'local_error', 'none', now); break;
        case 'completed': this.settle(record, record.completedSignal ? 'completed' : 'incomplete', 'none', now); break;
        default: this.settle(record, 'incomplete', 'none', now);
      }
    }
  }

  snapshot(): ModelCallRecord[] { return this.records.map(r => this.copy(r)); }

  private copy(r: Internal): ModelCallRecord {
    return {
      admitNo: r.admitNo, sessionID: r.sessionID, role: r.role, provider: r.provider, model: r.model, userMessageID: r.userMessageID,
      assistantMessageID: r.assistantMessageID, startedAt: r.startedAt, firstActivityAt: r.firstActivityAt, lastActivityAt: r.lastActivityAt,
      endedAt: r.endedAt, durationMs: r.durationMs, outcome: r.outcome, timeoutSource: r.timeoutSource, providerErrorClass: r.providerErrorClass,
      httpStatusCode: r.httpStatusCode, retryAttempts: r.retryAttempts, cancelled: r.cancelled, finish: r.finish, observedUsage: { ...r.observedUsage }
    };
  }

  summary(finalStatus: string, stopReason: string | null | undefined) {
    const records = this.snapshot();
    const count = <K extends string>(values: Array<K | null>) => {
      const out: Record<string, number> = {};
      for (const v of values) if (v !== null) out[v] = (out[v] ?? 0) + 1;
      return out;
    };
    const failed = new Set<ModelCallOutcome>(['request_timeout', 'stream_stalled', 'provider_error', 'local_error']);
    return {
      config: { ...this.config },
      totalAdmittedCalls: records.length,
      completedCalls: records.filter(r => r.outcome === 'completed').length,
      failedCalls: records.filter(r => r.outcome !== null && failed.has(r.outcome)).length,
      cancelledCalls: records.filter(r => r.cancelled).length,
      retryObservedCalls: records.filter(r => r.retryAttempts > 0).length,
      maxCallDurationMs: records.reduce<number | null>((max, r) => r.durationMs === null ? max : Math.max(max ?? 0, r.durationMs), null),
      outcomeCounts: count(records.map(r => r.outcome ?? 'incomplete')),
      timeoutSourceCounts: count(records.map(r => r.timeoutSource)),
      providerErrorCounts: count(records.map(r => r.providerErrorClass)),
      finalTaskState: finalStatus,
      finalFailureCategory: finalFailureCategoryFor(stopReason ?? null),
      cancelled: stopReason === 'user_cancelled',
      childIsolatedStops: this.childIsolatedStops,
      truncationStats: truncationStats(records)
    };
  }

  private findForMessage(sessionID: string, messageID: string | undefined): Internal | undefined {
    if (messageID) {
      const bound = this.byAssistant.get(messageID);
      if (bound) return bound.sessionID === sessionID ? bound : undefined;
      if (this.seen.get(sessionID)?.has(messageID)) return undefined;
    }
    const record = this.active.get(sessionID);
    if (!record) return undefined;
    if (messageID && record.assistantMessageID !== null && record.assistantMessageID !== messageID) return undefined;
    return record;
  }

  private bind(record: Internal, assistantMessageID: string): void {
    record.assistantMessageID = assistantMessageID;
    this.byAssistant.set(assistantMessageID, record);
    this.seenFor(record.sessionID).add(assistantMessageID);
  }
  private seenFor(sessionID: string): Set<string> {
    let set = this.seen.get(sessionID);
    if (!set) { set = new Set(); this.seen.set(sessionID, set); }
    return set;
  }

  private onMessage(sessionID: string, event: Extract<ModelEvent, { kind: 'message' }>, now: number): void {
    let record = this.byAssistant.get(event.messageID);
    if (record && record.sessionID !== sessionID) return;
    if (!record) {
      const active = this.active.get(sessionID);
      if (!active || active.assistantMessageID !== null || this.seenFor(sessionID).has(event.messageID)) return;
      if (active.userMessageID !== null && event.parentID !== undefined && active.userMessageID !== event.parentID) return;
      if (event.created !== undefined && event.created < active.startedAt - 60_000) return; // an old message, never this call's
      record = active;
      this.bind(record, event.messageID);
    }
    const errored = event.errorName !== undefined;
    // The host outcome counts as an error for the usage criterion: OpenCode 1.19.3 leaves a request aborted while waiting for a
    // retry as completed, without error and with {0,0,0}; that placeholder must never become reported usage.
    const hostUnfinished = record.settled && record.outcome !== 'completed';
    const usage = { tokens: event.tokens, time: { completed: event.completed }, error: errored ? event.errorName : hostUnfinished ? record.outcome : undefined };
    if (record.observedUsage.availability !== 'reported' && isValidReportedUsage(usage)) {
      record.observedUsage = { availability: 'reported', input: event.tokens!.input, output: event.tokens!.output, reasoning: event.tokens!.reasoning };
    }
    if (record.settled) {
      // A settled outcome never moves back; only a missing finish is filled.
      if (record.finish === null && event.finish) record.finish = event.finish;
      return;
    }
    if (event.finish) record.finish = event.finish;
    if (errored) { this.onError(record, event.errorName, event.statusCode, event.hint, now, event.timeoutHint); return; }
    if (event.completed !== undefined) {
      record.completedSignal = true;
      this.settle(record, 'completed', 'none', now);
    }
  }

  private onRetry(record: Internal, attempt: number | undefined, errorName: string | undefined, statusCode: number | undefined, hint: string | undefined, now: number, timeoutHint?: boolean): void {
    if (record.settled) return;
    if (errorName) record.errorName = errorName;
    if (statusCode !== undefined) record.httpStatusCode = statusCode;
    if (hint) record.hintClass = classifyProviderError(undefined, undefined, hint);
    if (timeoutHint !== undefined || hint !== undefined || errorName !== undefined) record.timeoutHint = timeoutHint === true || isExplicitTimeoutHint(hint);
    const n = attempt ?? record.retryAttempts + 1;
    const advanced = n > record.retryAttempts;
    if (advanced) {
      record.retryAttempts = n;
      this.hooks.onRetry?.({ admitNo: record.admitNo, sessionID: record.sessionID, attempt: n, providerErrorClass: this.errorClass(record), httpStatusCode: record.httpStatusCode });
    }
    if (this.config.maxProviderRetries !== null && record.retryAttempts > this.config.maxProviderRetries && !record.failure) record.failure = { kind: 'retry_limit', at: now };
    // V10-1B: a new allowed retry starts a fresh attempt with a full stream-idle window (re-enabling host idle watch); repeated polls of the same attempt do not keep extending it.
    if (advanced && !record.failure) {
      record.lastActivityAt = Math.max(record.lastActivityAt, now);
      record.streamingToolCall = false;
      record.timeoutHint = false;
    }
  }

  private onError(record: Internal, errorName: string | undefined, statusCode: number | undefined, hint: string | undefined, now: number, timeoutHint?: boolean): void {
    if (record.settled) return;
    record.errorName = errorName ?? record.errorName ?? 'UnknownError';
    if (statusCode !== undefined) record.httpStatusCode = statusCode;
    if (hint) record.hintClass = classifyProviderError(undefined, undefined, hint);
    record.timeoutHint = timeoutHint === true || isExplicitTimeoutHint(hint);
    const cls = this.errorClass(record);
    if (cls === 'aborted') {
      // Our own stop, a task.stop of a child or an engine-side timer abort: only timing can make it a reliability failure.
      const timed = this.enabled ? this.timingReason(record, now) : undefined;
      if (timed) { record.failure ??= { kind: 'error', at: now }; return; }
      record.cancelled = true;
      this.settle(record, 'cancelled', 'none', now);
      return;
    }
    if (cls === 'output_length') { record.providerErrorClass = cls; this.settle(record, 'provider_error', 'none', now); return; }
    record.providerErrorClass = cls;
    if (this.enabled) record.failure ??= { kind: 'error', at: now };
    else this.settle(record, 'provider_error', 'none', now);
  }

  /**
   * A timeout-like failure is attributed to the host limit it actually crossed; HTTP status errors are never re-labelled.
   * The engine's own `timeout`/`chunkTimeout` mirror the host limits, so a network/timeout failure after the first stream activity
   * and before the request limit is a mid-stream stall (OpenCode 1.19.3 reports it as a retry with an SSE read timeout).
   */
  private timingReason(record: Internal, at: number): { reason: ReliabilityStopReason; source: TimeoutSource } | undefined {
    const cls = this.errorClass(record);
    // Only no-status errors or 200 OK mid-stream errors can be reclassified by timing; 1xx/3xx/4xx/5xx HTTP statuses are never timing stalls.
    if ((record.httpStatusCode !== null && record.httpStatusCode !== 200) || !['network_or_timeout', 'aborted', 'unknown'].includes(cls)) return undefined;
    const { modelRequestTimeoutMs: request, modelStreamIdleTimeoutMs: idle, modelHeaderTimeoutMs: header } = this.config;
    if (request !== null && at - record.startedAt >= request - timingTolerance(request)) return { reason: 'model_request_timeout', source: 'request_timeout' };
    if (idle !== null && at - record.lastActivityAt >= idle - timingTolerance(idle)) return { reason: 'model_stream_stalled', source: 'stream_idle_timeout' };
    if (idle !== null && record.timeoutHint && cls === 'network_or_timeout' && record.firstActivityAt !== null) {
      return { reason: 'model_stream_stalled', source: 'stream_idle_timeout' };
    }
    if (header !== null && record.firstActivityAt === null && at - record.startedAt >= header - timingTolerance(header)) return { reason: 'model_stream_stalled', source: 'stream_idle_timeout' };
    return undefined;
  }

  private errorClass(record: Internal): ProviderErrorClass {
    const cls = classifyProviderError(record.errorName, record.httpStatusCode);
    return cls !== 'unknown' ? cls : record.hintClass ?? 'unknown';
  }

  private settle(record: Internal, outcome: ModelCallOutcome, source: TimeoutSource, now: number): void {
    if (record.settled) return;
    record.settled = true;
    record.outcome = outcome;
    record.timeoutSource = source;
    record.endedAt = now;
    record.durationMs = Math.max(0, now - record.startedAt);
    if (this.active.get(record.sessionID) === record) this.active.delete(record.sessionID);
    if (record.userMessageID) this.seenFor(record.sessionID).add(record.userMessageID);
    if (record.assistantMessageID) this.seenFor(record.sessionID).add(record.assistantMessageID);
    this.hooks.onSettled?.(this.copy(record));
  }
}
