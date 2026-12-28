// V3 Phase 1 (design v3 §2.1): per-request model reliability bookkeeping. Pure logic, no I/O.
// The Pi host extension forwards sanitized engine events (`model.event`), the control service records admissions and tool starts,
// and the launcher loop asks `check()` for the reliability stop reason. Only whitelisted facts are kept: no message text,
// reasoning text, deltas, raw error messages or credentials ever enter a record.

import { MODEL_TIMER_MAX_MS, modelReliabilityBudgetError, type HardeningRole } from '../../cli/src/composition/releaseProfile.js';
import { classifyProviderError, isExplicitTimeoutHint, safeStatusCode, type ProviderErrorClass } from './reliability/errors.js';
import { messageTokens, safeAttempt, safeErrorName, safeFinish, safeId, safeTime, type ModelEvent } from './reliability/events.js';
import type {
  ModelCallOutcome, ModelCallRecord, ModelRequestKind, ObservedUsage, PromptUsage, RequestMaxTokensFacts, TimeoutSource
} from './reliability/types.js';
import {
  extractPromptUsage, isValidReportedUsage, mergePromptUsage, resolveRequestKind, resolveRequestMaxTokens, UNAVAILABLE_PROMPT, validTokens,
  type RequestMaxTokensInput, type UsageInfo
} from './reliability/usage.js';

export {
  CONTEXT_PRESSURE_TRIGGERS, evaluateContextPressure, type ContextPressureDecisionFact, type ContextPressureEvaluation, type ContextPressureThresholds,
  type ContextPressureTrigger
} from './reliability/context-pressure.js';
export { classifyProviderError, PROVIDER_ERROR_CLASSES, safeStatusCode, type ProviderErrorClass } from './reliability/errors.js';
export { parseModelEvent, type ModelEvent } from './reliability/events.js';
export type {
  ModelCallOutcome, ModelCallRecord, ModelRequestKind, ObservedUsage, PromptUsage, RequestMaxTokensAvailability, RequestMaxTokensFacts, TimeoutSource
} from './reliability/types.js';
export {
  continuationSaturated, extractPromptUsage, isValidReportedUsage, requestSaturated, resolveRequestKind, validTokens, type CacheTokens,
  type RequestMaxTokensInput, type UsageInfo
} from './reliability/usage.js';

/** Node.js setTimeout upper bound; larger values degrade to 1 ms. */
export const MAX_TIMER_MS = MODEL_TIMER_MAX_MS;
/** Shared validation of the optional budget fields (release profile and RunBudget); returns the offending field. */
export { modelReliabilityBudgetError };
/** V4 §2.5: default of budget.maxChildReliabilityStops when any reliability limit is configured. */
export const DEFAULT_CHILD_RELIABILITY_STOPS = 2;
/** Slack between the engine's own stream-idle timer and the host-observed last activity (extension RPC latency, throttling). */
export const STALL_TOLERANCE_MS = 250;
/**
 * V10-1B: the engine's stream-idle limit (the request gate's `streamIdleMs`, from the same profile value) equals the host stream-idle limit.
 * While a retry is still allowed, the host waits this much longer so the engine reports its own timeout first. Idle limits below the minimum
 * keep exact enforcement.
 */
export const ENGINE_RETRY_GRACE_MS = 5_000;
export const ENGINE_RETRY_GRACE_MIN_IDLE_MS = 10_000;

export const RELIABILITY_STOP_REASONS = ['model_request_timeout', 'model_stream_stalled', 'provider_error'] as const;
export type ReliabilityStopReason = typeof RELIABILITY_STOP_REASONS[number];
export type FinalFailureCategory = 'none' | 'overall_deadline' | 'budget_exceeded' | 'user_cancelled' | 'request_timeout' | 'stream_stalled' |
  'provider_error' | 'local_error' | 'unknown';

export interface ModelReliabilityBudget {
  modelRequestTimeoutMs?: number;
  modelHeaderTimeoutMs?: number;
  modelStreamIdleTimeoutMs?: number;
  modelReasoningTimeoutMs?: number;
  /** 按角色覆寫推理上限；省略或空物件等同未設定。 */
  roleReasoningTimeoutMs?: Partial<Record<HardeningRole, number>>;
  maxProviderRetries?: number;
  maxChildReliabilityStops?: number;
}
export interface ModelReliabilityConfig {
  modelRequestTimeoutMs: number | null;
  modelHeaderTimeoutMs: number | null;
  modelStreamIdleTimeoutMs: number | null;
  /** V22 §3.3: present only when configured, so an unconfigured effective config keeps its shape. */
  modelReasoningTimeoutMs?: number;
  /** 同上：有設定角色覆寫時才出現。 */
  roleReasoningTimeoutMs?: Partial<Record<HardeningRole, number>>;
  /** null: no retry interception (no timeout and no retry limit configured). */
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
  // 空物件不算設定，未設定時有效設定的鍵集合保持原樣。複製一份，呼叫端事後改寫不影響 tracker。
  const roleReasoning = Object.entries(b.roleReasoningTimeoutMs ?? {}).filter(([, value]) => value !== undefined);
  const anyTimeout = b.modelRequestTimeoutMs !== undefined || b.modelHeaderTimeoutMs !== undefined || b.modelStreamIdleTimeoutMs !== undefined
    || b.modelReasoningTimeoutMs !== undefined || roleReasoning.length > 0;
  const enabled = anyTimeout || b.maxProviderRetries !== undefined;
  return {
    modelRequestTimeoutMs: b.modelRequestTimeoutMs ?? null,
    modelHeaderTimeoutMs: b.modelHeaderTimeoutMs ?? null,
    modelStreamIdleTimeoutMs: b.modelStreamIdleTimeoutMs ?? null,
    ...(b.modelReasoningTimeoutMs !== undefined ? { modelReasoningTimeoutMs: b.modelReasoningTimeoutMs } : {}),
    ...(roleReasoning.length > 0 ? { roleReasoningTimeoutMs: Object.fromEntries(roleReasoning) } : {}),
    maxProviderRetries: b.maxProviderRetries ?? (anyTimeout ? 0 : null),
    maxChildReliabilityStops: b.maxChildReliabilityStops ?? (enabled ? DEFAULT_CHILD_RELIABILITY_STOPS : null)
  };
}
/** Caps the clock-skew tolerance on short limits so e.g. a 250 ms idle limit never treats a 1 ms reset as a stall. */
const timingTolerance = (limit: number): number => Math.min(STALL_TOLERANCE_MS, Math.floor(limit / 4));

interface Internal extends Omit<ModelCallRecord, 'executionRef'> {
  promptUsage: PromptUsage;
  requestMaxTokens: RequestMaxTokensFacts;
  requestKind: ModelRequestKind;
  executionRef: string | null;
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
   * V10-1A: true after a legacy `tool-call` (`pending` tool part) activity. The v1 engine emitted no further deltas during
   * tool-argument streaming, so the host idle check deferred to the engine's own stream timer + host request limit until another
   * activity or retry arrived. Since V15 (and with the Pi extension) streamed tool arguments arrive as `tool-call-delta`, which
   * refreshes `lastActivityAt` like any delta and never sets this flag, so the host idle check stays active during argument streaming.
   */
  streamingToolCall: boolean;
  /**
   * V22 §3.2: compaction calls only. True with explicit evidence of success: the same session's next primary admission, or the `ended` of its
   * only compaction. A `completed` outcome inferred from idle or a tool start is no such evidence.
   */
  compactionConfirmed: boolean;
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
  /**
   * V22 §3.3: called with a copy when a record settles, and when a settled record's usage first becomes reported. The tracker calls it from
   * wherever the event arrived, so the consumer must queue the copy instead of acting on it here.
   */
  onRecordUpdated?: (record: ModelCallRecord) => void;
}

const STOP_ORDER: readonly ReliabilityStopReason[] = RELIABILITY_STOP_REASONS;
/** V22 §3.3: order of the sources that crossed at the same instant within one call. */
const SOURCE_ORDER: readonly TimeoutSource[] = ['request_timeout', 'stream_idle_timeout', 'reasoning_timeout', 'provider_retry_limit', 'none'];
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

/** Engine bookkeeping part types that do not represent upstream streamed token progress (`step-start` fires before any token). */
export const NON_STREAM_PART_TYPES = new Set(['tool', 'step-start', 'step-finish', 'snapshot', 'patch', 'compaction']);
/** Legacy (v1 engine) tool part activity after which no deltas arrive until the call ends. */
const LEGACY_SILENT_TOOL_CALL = 'tool-call';
/** V15: live tool-argument stream (the Pi extension sends it for streamed tool-call arguments); refreshes activity, never defers idle. */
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

  /** V19 A1: the optional request facts come straight from the model.call RPC and are resolved here, never trusted as given. */
  start(input: { admitNo: number; sessionID: string; role: string; provider?: unknown; model?: unknown; userMessageID?: unknown; requestKind?: unknown; executionRef?: unknown } & RequestMaxTokensInput, now: number): void {
    const requestKind = resolveRequestKind(input.requestKind);
    this.superseded(input.sessionID, now, requestKind);
    const userMessageID = safeId(input.userMessageID);
    const record: Internal = {
      admitNo: input.admitNo, sessionID: input.sessionID, role: input.role,
      provider: typeof input.provider === 'string' && input.provider ? input.provider.slice(0, 128) : null,
      model: typeof input.model === 'string' && input.model ? input.model.slice(0, 128) : null,
      userMessageID, assistantMessageID: null, startedAt: now, firstActivityAt: null, lastActivityAt: now, endedAt: null, durationMs: null,
      outcome: null, timeoutSource: 'none', providerErrorClass: null, httpStatusCode: null, retryAttempts: 0, cancelled: false, finish: null,
      observedUsage: { ...EMPTY_USAGE }, promptUsage: { ...UNAVAILABLE_PROMPT }, requestMaxTokens: resolveRequestMaxTokens(input),
      requestKind, executionRef: safeId(input.executionRef), settled: false, completedSignal: false, errorName: null, hintClass: null, timeoutHint: false, streamingToolCall: false,
      compactionConfirmed: false
    };
    this.records.push(record);
    if (this.finalized) { this.settle(record, 'incomplete', 'none', now); return; }
    this.active.set(input.sessionID, record);
  }

  /**
   * The session asks for its next model call, so a still open earlier one has ended; also used when the host refuses that next call.
   * `by` is the kind of the admitted next call; only an admitted primary confirms an open compaction for governance.
   */
  superseded(sessionID: string, now: number, by?: ModelRequestKind): void {
    const previous = this.active.get(sessionID);
    if (previous && by === 'primary' && previous.requestKind === 'compaction' && !previous.failure && !previous.errorName) previous.compactionConfirmed = true;
    // V20: the engine only issues the next request after a compaction succeeded, so a compaction call still open here has completed (it has no assistant message to say so).
    if (previous) this.settle(previous, previous.completedSignal || previous.requestKind === 'compaction' && !previous.failure && !previous.errorName ? 'completed' : 'incomplete', 'none', now);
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
        // An event tied to another admission or an earlier attempt is not this attempt's progress.
        const identified = event.admitNo !== undefined && event.attempt !== undefined;
        if (identified && !this.matchesAttempt(record, event.admitNo, event.attempt)) return;
        const seen = this.seen.get(sessionID);
        const ok = record.assistantMessageID !== null ? record.assistantMessageID === event.messageID
          : (!event.messageID || !seen?.has(event.messageID));
        if (!ok) return;
        // The reasoning limit must never stop a call that already produced output, so throttled output activity counts as a second witness.
        if (identified && this.reasoningTimeoutFor(record.role) !== undefined && (event.partType === 'delta' || event.partType === TOOL_CALL_DELTA)) record.nonReasoningFirstAt ??= now;
        record.lastActivityAt = Math.max(record.lastActivityAt, now);
        record.firstActivityAt ??= now;
        record.timeoutHint = false;
        // `tool-call-delta` (v2 live argument streaming) is ordinary activity; only the legacy silent `tool-call` defers the idle check.
        record.streamingToolCall = event.partType === LEGACY_SILENT_TOOL_CALL;
        return;
      }
      case 'stream_phase': {
        const record = this.active.get(sessionID);
        if (!record || !this.matchesAttempt(record, event.admitNo, event.attempt) || !this.mayConcern(record, event.messageID)) return;
        // Only the reasoning clock: the idle watchdog keeps its own activity facts, so an unconfigured run behaves as before.
        if (event.phase === 'reasoning') record.reasoningFirstAt ??= now;
        else record.nonReasoningFirstAt ??= now;
        return;
      }
      case 'message': return this.onMessage(sessionID, event, now);
      case 'compaction': return this.onCompaction(sessionID, event, now);
      case 'status': {
        const record = this.active.get(sessionID);
        if (!record) return;
        if (event.status === 'idle') {
          if (!record.failure && !record.errorName) this.settle(record, 'completed', 'none', now);
          return;
        }
        if (event.status === 'retry' && this.mayConcern(record, event.messageID)) this.onRetry(record, event.attempt, undefined, event.statusCode, event.hint, now, event.timeoutHint);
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
  observeMessages(sessionID: string, messages: ReadonlyArray<{ info: object }>, now: number): void {
    // A call settled before any message.updated reached the host is bound only on an unambiguous match: exactly one unbound call
    // with this user message and exactly one not-yet-bound assistant reply to it, created no earlier than the call (minus slack).
    const assistants = messages.map(m => m.info as Record<string, unknown>).filter(info => info.role === 'assistant' && (info.sessionID === undefined || info.sessionID === sessionID));
    for (const record of this.records) {
      if (record.sessionID !== sessionID || record.assistantMessageID !== null || record.userMessageID === null) continue;
      if (this.records.filter(r => r.sessionID === sessionID && r.userMessageID === record.userMessageID && r.assistantMessageID === null).length !== 1) continue;
      const replies = assistants.filter(info => info.parentID === record.userMessageID && safeId(info.id) && !this.byAssistant.has(info.id as string)
        && !(safeTime((info.time as Record<string, unknown> | undefined)?.created) !== null && (info.time as { created: number }).created < record.startedAt - 60_000));
      if (replies.length === 1) this.bind(record, replies[0]!.id as string);
    }
    for (const { info } of messages as ReadonlyArray<{ info: Record<string, unknown> }>) {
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
        ...(validTokens(tokens) ? { tokens: messageTokens(tokens) } : {}) }, now);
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
      const reasoning = this.reasoningTimeoutFor(record.role);
      // Within one call the earliest crossing wins; across calls the fixed priority order decides.
      const crossings: Array<{ reason: ReliabilityStopReason; source: TimeoutSource; at: number }> = [];
      if (request !== null && now - record.startedAt >= request) crossings.push({ reason: 'model_request_timeout', source: 'request_timeout', at: record.startedAt + request });
      const retryGrace = idle !== null && idle >= ENGINE_RETRY_GRACE_MIN_IDLE_MS && this.config.maxProviderRetries !== null
        && record.retryAttempts < this.config.maxProviderRetries ? ENGINE_RETRY_GRACE_MS : 0;
      if (idle !== null && !record.streamingToolCall && now - record.lastActivityAt >= idle + retryGrace) crossings.push({ reason: 'model_stream_stalled', source: 'stream_idle_timeout', at: record.lastActivityAt + idle + retryGrace });
      if (reasoning !== undefined && record.reasoningFirstAt !== undefined && record.nonReasoningFirstAt === undefined && now - record.reasoningFirstAt >= reasoning) {
        crossings.push({ reason: 'model_stream_stalled', source: 'reasoning_timeout', at: record.reasoningFirstAt + reasoning });
      }
      if (record.failure) {
        const timed = this.timingReason(record, record.failure.at);
        crossings.push(timed ? { ...timed, at: record.failure.at } : { reason: 'provider_error', source: record.failure.kind === 'retry_limit' ? 'provider_retry_limit' : 'none', at: record.failure.at });
      }
      crossings.sort((a, b) => a.at - b.at || STOP_ORDER.indexOf(a.reason) - STOP_ORDER.indexOf(b.reason) || SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));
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

  /** 這個 session 有已回報、但下一次 `checkDetailed` 才會定案（隔離或停 run）的可靠性失敗。 */
  hasPendingFailure(sessionID: string): boolean {
    return this.enabled && !this.finalized && this.active.get(sessionID)?.failure !== undefined;
  }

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

  /** V19 Batch 4a: snapshots of admitted calls bound to one exact executionRef (and optional sessionID guard). */
  recordsForExecution(executionRef: string, sessionID?: string): ModelCallRecord[] {
    if (!safeId(executionRef)) return [];
    return this.records
      .filter(r => r.executionRef === executionRef && (sessionID === undefined || r.sessionID === sessionID))
      .map(r => this.copy(r));
  }

  /** V22 §3.2: admission numbers of the execution's compactions whose success is confirmed (see `compactionConfirmed`), ascending. */
  confirmedCompactions(executionRef: string): number[] {
    return this.records.filter(r => r.executionRef === executionRef && r.compactionConfirmed && r.outcome === 'completed').map(r => r.admitNo);
  }

  private copy(r: Internal): ModelCallRecord {
    return {
      admitNo: r.admitNo, sessionID: r.sessionID, role: r.role, provider: r.provider, model: r.model, userMessageID: r.userMessageID,
      assistantMessageID: r.assistantMessageID, startedAt: r.startedAt, firstActivityAt: r.firstActivityAt, lastActivityAt: r.lastActivityAt,
      endedAt: r.endedAt, durationMs: r.durationMs, outcome: r.outcome, timeoutSource: r.timeoutSource, providerErrorClass: r.providerErrorClass,
      httpStatusCode: r.httpStatusCode, retryAttempts: r.retryAttempts, cancelled: r.cancelled, finish: r.finish, observedUsage: { ...r.observedUsage },
      // 新三欄也必須複製：snapshot 與 onSettled 的消費端改動不可回寫 tracker 內部狀態。
      promptUsage: { ...r.promptUsage }, requestMaxTokens: { ...r.requestMaxTokens }, requestKind: r.requestKind,
      // V19 Batch 4a: omitted when unbound so existing root/no-execution record shapes stay byte-for-byte unchanged.
      ...(r.executionRef !== null ? { executionRef: r.executionRef } : {}),
      ...(r.reasoningFirstAt !== undefined ? { reasoningFirstAt: r.reasoningFirstAt } : {}),
      ...(r.nonReasoningFirstAt !== undefined ? { nonReasoningFirstAt: r.nonReasoningFirstAt } : {}),
      ...(r.reasoningDurationMs !== undefined ? { reasoningDurationMs: r.reasoningDurationMs } : {})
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
      config: { ...this.config, ...(this.config.roleReasoningTimeoutMs ? { roleReasoningTimeoutMs: { ...this.config.roleReasoningTimeoutMs } } : {}) },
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

  /** 推理 watchdog 的唯一查表：角色覆寫優先，其次全域值；undefined 表示這個角色不限。三個判定點必須走同一查表，否則歸因與結算會分歧。 */
  private reasoningTimeoutFor(role: string): number | undefined {
    const overrides = this.config.roleReasoningTimeoutMs;
    const override = overrides && Object.hasOwn(overrides, role) ? overrides[role as HardeningRole] : undefined;
    return override ?? this.config.modelReasoningTimeoutMs;
  }

  private matchesAttempt(record: Internal, admitNo: number | undefined, attempt: number | undefined): boolean {
    return record.admitNo === admitNo && record.retryAttempts === attempt;
  }
  /** False when the event names an assistant message that is not this call's: another bound id, or one already seen on an earlier call. */
  private mayConcern(record: Internal, messageID: string | undefined): boolean {
    if (messageID === undefined) return true;
    return record.assistantMessageID !== null ? record.assistantMessageID === messageID : !this.seen.get(record.sessionID)?.has(messageID);
  }

  /**
   * V22 §3.3: an unbound terminal or usage event may belong to an earlier call that settled before any message id reached the host. With such
   * a call in the session the active one is bound only on proof: the message was created after those calls ended, or answers a user message
   * only the active call has. Without proof the event is dropped and the usage stays unavailable rather than moving to the wrong call.
   */
  private provablyActive(active: Internal, event: Extract<ModelEvent, { kind: 'message' }>): boolean {
    const earlier = this.records.filter(r => r !== active && r.sessionID === active.sessionID && r.settled && r.assistantMessageID === null && r.requestKind !== 'compaction');
    if (!earlier.length) return true;
    if (event.created !== undefined && earlier.every(r => event.created! >= (r.endedAt ?? active.startedAt))) return true;
    return event.parentID !== undefined && event.parentID === active.userMessageID && earlier.every(r => r.userMessageID !== null && r.userMessageID !== event.parentID);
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
      if (!this.provablyActive(active, event)) return;
      record = active;
      this.bind(record, event.messageID);
    }
    const errored = event.errorName !== undefined;
    // The host outcome counts as an error for the usage criterion: an engine can report a request aborted while waiting for a
    // retry as completed, without error and with {0,0,0} (seen on the v1 engine); that placeholder must never become reported usage.
    const hostUnfinished = record.settled && record.outcome !== 'completed';
    const usage = { tokens: event.tokens, time: { completed: event.completed }, error: errored ? event.errorName : hostUnfinished ? record.outcome : undefined };
    const newlyReported = record.observedUsage.availability !== 'reported' && isValidReportedUsage(usage);
    if (newlyReported) {
      record.observedUsage = { availability: 'reported', input: event.tokens!.input, output: event.tokens!.output, reasoning: event.tokens!.reasoning };
    }
    // V19 A1: prompt usage follows the same usage criterion and is merged before the settled early return, so a late SDK export can
    // still fill it; it never touches the outcome, the observed usage or anything the budget reads.
    record.promptUsage = mergePromptUsage(record.promptUsage, extractPromptUsage(usage),
      record.observedUsage.availability === 'reported' ? record.observedUsage.input : null);
    if (record.settled) {
      // A settled outcome never moves back; only a missing finish is filled.
      if (record.finish === null && event.finish) record.finish = event.finish;
      // An unsettled call with reported usage settles below, and that settlement carries the usage.
      if (newlyReported) this.hooks.onRecordUpdated?.(this.copy(record));
      return;
    }
    if (event.finish) record.finish = event.finish;
    if (errored) { this.onError(record, event.errorName, event.statusCode, event.hint, now, event.timeoutHint); return; }
    if (event.completed !== undefined) {
      record.completedSignal = true;
      this.settle(record, 'completed', 'none', now);
    }
  }

  /**
   * V20 §4.3: terminal compaction event. It is bound by kind, never by message id: only the session's latest `requestKind=compaction` record
   * (settled or not) is touched, so a late `ended` after the next primary started still fills the compaction call's usage and can never
   * settle or alter a primary record. A settled outcome stays; an open call becomes `completed` or follows the normal error path.
   * V22 §3.2: the event names no compaction, so once the session has a second one it could belong to any of them and is ignored entirely.
   */
  private onCompaction(sessionID: string, event: Extract<ModelEvent, { kind: 'compaction' }>, now: number): void {
    const compactions = this.records.filter(r => r.sessionID === sessionID && r.requestKind === 'compaction');
    const record = compactions[0];
    if (!record || compactions.length > 1) return;
    const failed = event.status === 'failed';
    const usage = { tokens: event.tokens, time: { completed: now }, error: failed ? event.errorName ?? 'UnknownError' : undefined };
    const newlyReported = record.observedUsage.availability !== 'reported' && isValidReportedUsage(usage);
    if (newlyReported) {
      record.observedUsage = { availability: 'reported', input: event.tokens!.input, output: event.tokens!.output, reasoning: event.tokens!.reasoning };
    }
    record.promptUsage = mergePromptUsage(record.promptUsage, extractPromptUsage(usage),
      record.observedUsage.availability === 'reported' ? record.observedUsage.input : null);
    if (record.settled || !failed && record.failure) {
      // A recorded failure waiting for `check()` is not turned into a success by a late `ended`.
      if (!failed && record.settled && record.outcome === 'completed') record.compactionConfirmed = true;
      if (newlyReported) this.hooks.onRecordUpdated?.(this.copy(record));
      return;
    }
    if (failed) { this.onError(record, event.errorName, event.statusCode, event.hint, now, event.timeoutHint); return; }
    record.completedSignal = true;
    record.compactionConfirmed = true;
    this.settle(record, 'completed', 'none', now);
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
      delete record.reasoningFirstAt;
      delete record.nonReasoningFirstAt;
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
   * The engine's own request and stream-idle timers mirror the host limits, so a network/timeout failure after the first stream
   * activity and before the request limit is a mid-stream stall.
   */
  private timingReason(record: Internal, at: number): { reason: ReliabilityStopReason; source: TimeoutSource } | undefined {
    const cls = this.errorClass(record);
    // Only no-status errors or 200 OK mid-stream errors can be reclassified by timing; 1xx/3xx/4xx/5xx HTTP statuses are never timing stalls.
    if ((record.httpStatusCode !== null && record.httpStatusCode !== 200) || !['network_or_timeout', 'aborted', 'unknown'].includes(cls)) return undefined;
    const { modelRequestTimeoutMs: request, modelStreamIdleTimeoutMs: idle, modelHeaderTimeoutMs: header } = this.config;
    const reasoning = this.reasoningTimeoutFor(record.role);
    if (request !== null && at - record.startedAt >= request - timingTolerance(request)) return { reason: 'model_request_timeout', source: 'request_timeout' };
    if (idle !== null && at - record.lastActivityAt >= idle - timingTolerance(idle)) return { reason: 'model_stream_stalled', source: 'stream_idle_timeout' };
    if (idle !== null && record.timeoutHint && cls === 'network_or_timeout' && record.firstActivityAt !== null) {
      return { reason: 'model_stream_stalled', source: 'stream_idle_timeout' };
    }
    if (reasoning !== undefined && record.reasoningFirstAt !== undefined && record.nonReasoningFirstAt === undefined
      && at - record.reasoningFirstAt >= reasoning - timingTolerance(reasoning)) return { reason: 'model_stream_stalled', source: 'reasoning_timeout' };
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
    if (record.reasoningFirstAt !== undefined) record.reasoningDurationMs = Math.max(0, (record.nonReasoningFirstAt ?? now) - record.reasoningFirstAt);
    if (this.active.get(record.sessionID) === record) this.active.delete(record.sessionID);
    if (record.userMessageID) this.seenFor(record.sessionID).add(record.userMessageID);
    if (record.assistantMessageID) this.seenFor(record.sessionID).add(record.assistantMessageID);
    this.hooks.onSettled?.(this.copy(record));
    this.hooks.onRecordUpdated?.(this.copy(record));
  }
}
