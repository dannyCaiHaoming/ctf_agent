/**
 * ControlService 建構參數的驗證與正規化。
 * 分成多個函式是因為驗證穿插在協作者建構之間：呼叫位置決定「同時有多個錯誤時先報哪一個」，不可合併或重排。
 */
import { concurrencyBudgetError, checkpointAndReasoningBudgetError, hardeningBudgetError, isCallbackMaxActivePerSession, solverClosureGraceBudgetError } from '../../../cli/src/composition/releaseProfile.js';
import type { HttpLimits } from '../http-ledger.js';
import { modelReliabilityBudgetError } from '../model-reliability.js';
import type { ControlOptions } from './types.js';

/** G §4.6 initial values, configurable per run: sustained hops/s and burst per target origin, and sent hops per run. */
export const DEFAULT_HTTP_LIMITS: HttpLimits = { perSecond: 20, burst: 50, maxHopsPerRun: 5000 };
/** G §4.7 initial values: refused connections per challenge before the TCP recheck (0 disables), and the minimum span between the first and the latest. */
export const DEFAULT_TARGET_UNREACHABLE = { refusals: 10, spanMs: 300000 };

export function isolationTimeouts(options: Pick<ControlOptions, 'isolationNoticeAckMs' | 'isolationWakeTimeoutMs'>): { noticeAckMs: number; wakeTimeoutMs: number } {
  for (const [name, value] of [['isolationNoticeAckMs', options.isolationNoticeAckMs], ['isolationWakeTimeoutMs', options.isolationWakeTimeoutMs]] as const)
    if (value !== undefined && !(Number.isSafeInteger(value) && value >= 1)) throw new Error(`invalid ${name}`);
  return { noticeAckMs: options.isolationNoticeAckMs ?? 5_000, wakeTimeoutMs: options.isolationWakeTimeoutMs ?? 30_000 };
}

export function httpLimitsOf(budget: ControlOptions['budget']): HttpLimits {
  const {
    httpRatePerSecond: perSecond = DEFAULT_HTTP_LIMITS.perSecond,
    httpBurst: burst = DEFAULT_HTTP_LIMITS.burst,
    maxHttpHops: maxHopsPerRun = DEFAULT_HTTP_LIMITS.maxHopsPerRun
  } = budget;
  if (!Number.isFinite(perSecond) || perSecond <= 0) throw new Error('invalid http limit perSecond');
  if (!Number.isSafeInteger(burst) || burst <= 0) throw new Error('invalid http limit burst');
  if (!Number.isSafeInteger(maxHopsPerRun) || maxHopsPerRun <= 0) throw new Error('invalid http limit maxHopsPerRun');
  return { perSecond, burst, maxHopsPerRun };
}

export function targetUnreachableThresholds(budget: ControlOptions['budget']): { refusals: number; spanMs: number } {
  const {
    targetUnreachableRefusals: refusals = DEFAULT_TARGET_UNREACHABLE.refusals,
    targetUnreachableSpanMs: spanMs = DEFAULT_TARGET_UNREACHABLE.spanMs
  } = budget;
  if (!Number.isSafeInteger(refusals) || refusals < 0) throw new Error('invalid target unreachable refusals');
  if (!Number.isSafeInteger(spanMs) || spanMs <= 0) throw new Error('invalid target unreachable span');
  return { refusals, spanMs };
}

/** closure 觸發條件與其他預算欄位的規則；依序檢查，回報第一個錯誤。 */
export function checkBudgetRules(budget: ControlOptions['budget']): void {
  const { solverStagnationThreshold: stagnation, solverClosureReserveMs: reserve, solverClosureAfterModelCalls: afterCalls } = budget;
  if (stagnation !== undefined && (!Number.isSafeInteger(stagnation) || stagnation < 2)) throw new Error('invalid solver stagnation threshold');
  if (reserve !== undefined && (!Number.isSafeInteger(reserve) || reserve <= 0)) throw new Error('invalid solver closure reserve');
  if (afterCalls !== undefined && (!Number.isSafeInteger(afterCalls) || afterCalls < 1)) throw new Error('invalid solver closure model calls');
  const afterTurnMs = budget.solverClosureAfterTurnMs;
  if (afterTurnMs !== undefined && (!Number.isSafeInteger(afterTurnMs) || afterTurnMs < 1)) throw new Error('invalid solver closure after turn ms');
  const noCandidateReserve = budget.solverClosureNoCandidateReserveMs;
  if (noCandidateReserve !== undefined && (!Number.isSafeInteger(noCandidateReserve) || noCandidateReserve <= 0 || reserve === undefined || noCandidateReserve > reserve)) {
    throw new Error('invalid solver closure no-candidate reserve');
  }
  if (budget.allowHttpBodyPacing !== undefined && typeof budget.allowHttpBodyPacing !== 'boolean') throw new Error('invalid budget.allowHttpBodyPacing');
  const graceError = solverClosureGraceBudgetError(budget);
  if (graceError) throw new Error(`invalid ${graceError}`);
  const concurrencyError = concurrencyBudgetError(budget);
  if (concurrencyError) throw new Error(`invalid ${concurrencyError}`);
  const reliabilityError = modelReliabilityBudgetError(budget);
  if (reliabilityError) throw new Error(`invalid ${reliabilityError}`);
  const hardeningError = hardeningBudgetError(budget);
  if (hardeningError) throw new Error(`invalid ${hardeningError}`);
  const checkpointError = checkpointAndReasoningBudgetError(budget);
  if (checkpointError) throw new Error(`invalid ${checkpointError}`);
}

export function callbackMaxActivePerSession(budget: ControlOptions['budget']): number | undefined {
  const value = budget.callbackMaxActivePerSession;
  if (value !== undefined && !isCallbackMaxActivePerSession(value)) throw new Error('invalid callback max active per session');
  return value;
}

/** V19 Batch 4a: accepts a Map or plain Record; keeps only non-empty non-prototype keys with positive safe-integer limits. */
export function normalizeModelContextLimits(raw: ControlOptions['modelContextLimits']): Map<string, number> {
  const out = new Map<string, number>();
  const reserved = new Set(['__proto__', 'constructor', 'prototype']);
  const add = (key: unknown, value: unknown) => {
    if (typeof key !== 'string' || !key || reserved.has(key)) return;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return;
    out.set(key, value);
  };
  if (raw instanceof Map) {
    for (const [key, value] of raw as ReadonlyMap<string, number>) add(key, value);
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Readonly<Record<string, unknown>>;
    for (const key of Object.keys(record)) if (Object.hasOwn(record, key)) add(key, record[key]);
  }
  return out;
}
