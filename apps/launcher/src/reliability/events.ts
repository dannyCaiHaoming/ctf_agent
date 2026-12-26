// 不受信任 extension 事件的正規化與解析。
// 只放行白名單事實，tracker 收到的一律是解析後的 ModelEvent。

import { classifyProviderError, isExplicitTimeoutHint, safeStatusCode } from './errors.js';
import { sanitizeCacheTokens, validTokens, type CacheTokens, type UsageInfo } from './usage.js';

export const safeId = (value: unknown): string | null => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) ? value : null;
export const safeTime = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export const safeAttempt = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
const safeAdmitNo = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
export const safeFinish = (value: unknown): string | null => typeof value === 'string' && /^[a-z][a-z_-]{0,31}$/.test(value) ? value : null;
export const safeErrorName = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z][A-Za-z]{0,63}$/.test(value) ? value : null;

export type ModelEvent =
  | { kind: 'status'; status: 'idle' | 'busy' | 'retry'; messageID?: string; attempt?: number; next?: number; hint?: string; timeoutHint?: boolean; statusCode?: number }
  | { kind: 'session_error'; errorName?: string; statusCode?: number; isRetryable?: boolean; hint?: string; timeoutHint?: boolean }
  | { kind: 'message'; messageID: string; parentID?: string; created?: number; completed?: number; finish?: string; errorName?: string; statusCode?: number;
      isRetryable?: boolean; hint?: string; timeoutHint?: boolean; tokens?: { input: number; output: number; reasoning: number; cache?: CacheTokens } }
  | { kind: 'retry_part'; messageID?: string; attempt?: number; errorName?: string; statusCode?: number; isRetryable?: boolean; hint?: string; timeoutHint?: boolean }
  /** `admitNo` and `attempt` come together, and only when the extension tied the raw event to that admission and attempt (V22 §3.3). */
  | { kind: 'stream_activity'; messageID?: string; partType?: string; admitNo?: number; attempt?: number }
  /** V22 §3.3: first reasoning or first output of one admission attempt; carries no text and is never throttled. */
  | { kind: 'stream_phase'; phase: 'reasoning' | 'output'; messageID?: string; admitNo: number; attempt: number }
  /** V20 §4.3: terminal fact of the engine's compaction (no summary text, no message id); it only ever concerns the session's latest compaction call. */
  | { kind: 'compaction'; status: 'ended' | 'failed'; errorName?: string; statusCode?: number; isRetryable?: boolean; hint?: string; timeoutHint?: boolean;
      tokens?: { input: number; output: number; reasoning: number; cache?: CacheTokens } };

/** Sanitizes an untrusted extension payload into a ModelEvent; anything unknown is dropped. */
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
      return { kind: 'status', status: b.status, ...(b.status === 'retry' && safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}), ...(safeAttempt(b.attempt) !== null ? { attempt: safeAttempt(b.attempt)! } : {}),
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
        ...(validTokens(t) ? { tokens: messageTokens(t) } : {}) };
    }
    case 'retry_part': return { kind: 'retry_part', ...(safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}),
      ...(safeAttempt(b.attempt) !== null ? { attempt: safeAttempt(b.attempt)! } : {}), ...common };
    case 'stream_activity': {
      const admitNo = safeAdmitNo(b.admitNo), attempt = safeAttempt(b.attempt);
      return { kind: 'stream_activity', ...(safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}),
        ...(typeof b.partType === 'string' && /^[a-z][a-z_-]{0,31}$/.test(b.partType) ? { partType: b.partType } : {}),
        ...(admitNo !== null && attempt !== null ? { admitNo, attempt } : {}) };
    }
    case 'stream_phase': {
      const admitNo = safeAdmitNo(b.admitNo), attempt = safeAttempt(b.attempt);
      if (b.phase !== 'reasoning' && b.phase !== 'output' || admitNo === null || attempt === null) return undefined;
      return { kind: 'stream_phase', phase: b.phase, ...(safeId(b.messageID) ? { messageID: safeId(b.messageID)! } : {}), admitNo, attempt };
    }
    case 'compaction': {
      if (b.status !== 'ended' && b.status !== 'failed') return undefined;
      const t = b.tokens && typeof b.tokens === 'object' ? b.tokens as UsageInfo['tokens'] : undefined;
      return { kind: 'compaction', status: b.status, ...common, ...(validTokens(t) ? { tokens: messageTokens(t) } : {}) };
    }
    default: return undefined;
  }
}

/** Whitelisted message tokens: the three observable counters plus sanitized cache counters (omitted when none is legal). */
export function messageTokens(t: { input: number; output: number; reasoning: number; cache?: unknown }): NonNullable<Extract<ModelEvent, { kind: 'message' }>['tokens']> {
  const cache = sanitizeCacheTokens(t.cache);
  return { input: t.input, output: t.output, reasoning: t.reasoning, ...(cache ? { cache } : {}) };
}
