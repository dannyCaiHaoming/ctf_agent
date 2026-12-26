// 呼叫紀錄與它引用的跨檔型別。
// 放在低層：usage、context-pressure 與 tracker 都引用，避免型別層面的循環匯入。

import type { ProviderErrorClass } from './errors.js';

export type ModelCallOutcome = 'completed' | 'request_timeout' | 'stream_stalled' | 'provider_error' | 'cancelled' | 'deadline_exceeded' |
  'budget_exceeded' | 'local_error' | 'incomplete';
export type TimeoutSource = 'none' | 'overall_deadline' | 'request_timeout' | 'stream_idle_timeout' | 'reasoning_timeout' | 'provider_retry_limit';
/**
 * Prompt-side usage of one call. `reported` needs the observable-usage criterion plus legal `input` and `cache.read`, so
 * `promptTokens = input + cacheRead` is always a safe integer; `cacheWrite` is independent and may stay null.
 */
export type PromptUsage =
  | { availability: 'reported'; cacheRead: number; cacheWrite: number | null; promptTokens: number }
  | { availability: 'unavailable'; cacheRead: null; cacheWrite: null; promptTokens: null };
const REQUEST_MAX_TOKENS_AVAILABILITIES = ['reported', 'host_cap_only', 'invalid_engine_value', 'unobserved'] as const;
export type RequestMaxTokensAvailability = typeof REQUEST_MAX_TOKENS_AVAILABILITIES[number];
/**
 * V19 A1 request facts. `effectiveMaxTokens` is only the first-hook computed clamp (min(engine, hostCap), or hostCap when the
 * engine value is absent/invalid); it makes no claim about the provider wire body or the effective limit of a later retry.
 */
export interface RequestMaxTokensFacts { availability: RequestMaxTokensAvailability; hostCap: number | null; engineMaxTokens: number | null; effectiveMaxTokens: number | null }
const MODEL_REQUEST_KINDS = ['primary', 'compaction', 'unknown'] as const;
export type ModelRequestKind = typeof MODEL_REQUEST_KINDS[number];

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
  /** First engine stream part/delta event seen by the host; not the HTTP response-header time. */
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
  /** V19 A1 observation only; optional so records built before V19 (and their consumers) keep their shape. */
  promptUsage?: PromptUsage;
  requestMaxTokens?: RequestMaxTokensFacts;
  requestKind?: ModelRequestKind;
  /** V19 Batch 4a: host Execution.ref bound at model.call admission for child executions; omitted for root or unbound calls. */
  executionRef?: string;
  /**
   * V22 §3.3: first reasoning and first text/tool output of the current attempt, from events the extension tied to this admission and attempt.
   * Omitted while unobserved; a missing value never means "no reasoning happened" before the call settled.
   */
  reasoningFirstAt?: number;
  nonReasoningFirstAt?: number;
  /** V22 §3.3: set when the call settles after observed reasoning: first reasoning until the first output, or until the end without any. */
  reasoningDurationMs?: number;
}
