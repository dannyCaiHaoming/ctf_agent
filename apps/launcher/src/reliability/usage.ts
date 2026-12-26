// usage 驗證、三種 token 口徑與飽和判定。
// 純函式，事件解析與 tracker 共用。

import type { ModelCallRecord, ModelRequestKind, PromptUsage, RequestMaxTokensFacts } from './types.js';

export interface UsageInfo {
  /** `cache` is untrusted engine data (V19 A1); only `extractPromptUsage` reads it, never the observable budget. */
  tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: unknown } | null;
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

// -----------------------------------------------------------------------------------------------------------------
// V19 A1：三種 Token 口徑觀測（純觀測，不參與任何准入或預算判斷）。
// 口徑 1 observable budget（input+output+reasoning）維持 `validTokens`/`isValidReportedUsage`/`observedUsage` 原樣；
// 口徑 2 prompt usage = input + cache.read（provider 實際讀入的提示詞量，cache.write 另列，不計入）；
// 口徑 3 request max tokens = 引擎請求的 maxTokens 與 host 准入 cap 的觀測事實。
// 巨大的 cache.read 只會出現在口徑 2，絕不回流到 observed、usageSnapshot 或下一次 admission cap。
// -----------------------------------------------------------------------------------------------------------------

/** Sanitized cache counters; an absent key means the engine did not report a legal value for it (never a substituted 0). */
export interface CacheTokens { read?: number; write?: number }

export const safeNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const safePositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isObjectRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const UNAVAILABLE_PROMPT: PromptUsage = { availability: 'unavailable', cacheRead: null, cacheWrite: null, promptTokens: null };

/** Keeps only legal cache counters, each validated on its own; nothing legal gives undefined so the event keeps its old shape. */
export function sanitizeCacheTokens(raw: unknown): CacheTokens | undefined {
  if (!isObjectRecord(raw)) return undefined;
  // Read each untrusted property once so a getter cannot pass validation and return a different value on copy.
  const read = raw.read, write = raw.write;
  const cache: CacheTokens = { ...(safeNonNegInt(read) ? { read } : {}), ...(safeNonNegInt(write) ? { write } : {}) };
  return cache.read !== undefined || cache.write !== undefined ? cache : undefined;
}

/**
 * Pure prompt-usage extraction. The usage criterion is the observable one (`isValidReportedUsage`), so an unfinished or errored
 * `{0,0,0}` placeholder never becomes reported here either; legal zeros stay zeros. Any missing requirement gives `unavailable`.
 */
export function extractPromptUsage(info: UsageInfo): PromptUsage {
  const tokens = info.tokens;
  if (!tokens || !isValidReportedUsage(info)) return { ...UNAVAILABLE_PROMPT };
  const cache = isObjectRecord(tokens.cache) ? tokens.cache : undefined;
  const input = tokens.input, read = cache?.read, write = cache?.write;
  if (!safeNonNegInt(input) || !safeNonNegInt(read) || !Number.isSafeInteger(input + read)) return { ...UNAVAILABLE_PROMPT };
  return { availability: 'reported', cacheRead: read, cacheWrite: safeNonNegInt(write) ? write : null, promptTokens: input + read };
}

/** Closed request kind of an RPC value; anything else (absent, older sender, free text) is `unknown`. */
export function resolveRequestKind(raw: unknown): ModelRequestKind {
  return raw === 'primary' || raw === 'compaction' ? raw : 'unknown';
}

export interface RequestMaxTokensInput { hostCap?: unknown; requestMaxTokensObserved?: unknown; engineMaxTokens?: unknown; engineMaxTokensInvalid?: unknown }
/**
 * Truth table of the request max-tokens facts. Only a complete observation (`requestMaxTokensObserved === true`, an explicit
 * `engineMaxTokens` value or null, a boolean-or-absent invalid flag, a legal host cap) is trusted; an incomplete or malformed
 * observation is `unobserved`, never guessed. Within a complete observation an explicit invalid flag wins over any engine value
 * (and an illegal engine value is invalid on its own); `effectiveMaxTokens` mirrors the request-gate clamp.
 */
export function resolveRequestMaxTokens(input: RequestMaxTokensInput): RequestMaxTokensFacts {
  const hostCap = safePositiveInt(input.hostCap) ? input.hostCap : null;
  const unobserved: RequestMaxTokensFacts = { availability: 'unobserved', hostCap, engineMaxTokens: null, effectiveMaxTokens: null };
  const flag = input.engineMaxTokensInvalid, engine = input.engineMaxTokens;
  if (input.requestMaxTokensObserved !== true || hostCap === null || engine === undefined || (flag !== undefined && typeof flag !== 'boolean')) return unobserved;
  if (flag === true) return { availability: 'invalid_engine_value', hostCap, engineMaxTokens: null, effectiveMaxTokens: hostCap };
  if (engine === null) return { availability: 'host_cap_only', hostCap, engineMaxTokens: null, effectiveMaxTokens: hostCap };
  if (safePositiveInt(engine)) return { availability: 'reported', hostCap, engineMaxTokens: engine, effectiveMaxTokens: Math.min(engine, hostCap) };
  return { availability: 'invalid_engine_value', hostCap, engineMaxTokens: null, effectiveMaxTokens: hostCap };
}

/**
 * V20 §4.4: the engine's own `maxTokens` of one request is at or below `minOutputTokens`. Only a complete, reported engine value counts
 * (same truth table as `resolveRequestMaxTokens`); an absent, invalid or unobserved value is never read as saturated, and no token is estimated.
 */
export function requestSaturated(input: Pick<RequestMaxTokensInput, 'requestMaxTokensObserved' | 'engineMaxTokens' | 'engineMaxTokensInvalid'>, minOutputTokens: number): boolean {
  const flag = input.engineMaxTokensInvalid;
  if (input.requestMaxTokensObserved !== true || (flag !== undefined && typeof flag !== 'boolean') || flag === true) return false;
  return safePositiveInt(input.engineMaxTokens) && input.engineMaxTokens <= minOutputTokens;
}
/**
 * V20 §4.4: the session's last primary call was saturated and no compaction succeeded after it, so its history cannot shrink on its own.
 * Records are one session's, in admission order. A compaction call counts as successful only once settled `completed`.
 */
export function continuationSaturated(records: readonly ModelCallRecord[], minOutputTokens: number): boolean {
  let last: ModelCallRecord | undefined;
  for (const r of records) if (r.requestKind === 'primary' && (!last || r.admitNo > last.admitNo)) last = r;
  const limits = last?.requestMaxTokens;
  if (!last || limits?.availability !== 'reported' || !safePositiveInt(limits.engineMaxTokens) || limits.engineMaxTokens > minOutputTokens) return false;
  return !records.some(r => r.requestKind === 'compaction' && r.outcome === 'completed' && r.admitNo > last.admitNo);
}

/**
 * Monotonic merge of a later prompt-usage reading into a call record. A reading whose input differs from the bound observed input
 * is another stream state and is ignored; a reported value only ever gains a missing `cacheWrite`, and only from a reading with the
 * same input and cache.read, so counters of two different readings are never spliced together.
 */
export function mergePromptUsage(current: PromptUsage, next: PromptUsage, observedInput: number | null): PromptUsage {
  if (next.availability !== 'reported') return current;
  if (observedInput === null || next.promptTokens - next.cacheRead !== observedInput) return current;
  if (current.availability !== 'reported') return next;
  if (current.cacheWrite !== null || next.cacheWrite === null) return current;
  if (current.promptTokens !== next.promptTokens || current.cacheRead !== next.cacheRead) return current;
  return { ...current, cacheWrite: next.cacheWrite };
}
