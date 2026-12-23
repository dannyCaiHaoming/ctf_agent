// context 壓力警告的評估。
// 僅為建議性判斷，不碰准入與預算，故與 tracker 分開。

import type { ModelCallRecord } from './types.js';
import { safeNonNegInt, safePositiveInt } from './usage.js';

// -----------------------------------------------------------------------------------------------------------------
// V19 Batch 4a: opt-in context-pressure warning evaluation over one execution's admitted calls (pure logic, no I/O).
// The result is advisory only: it never refuses an admission or a resumed execution and never changes any budget.
// -----------------------------------------------------------------------------------------------------------------

export const CONTEXT_PRESSURE_TRIGGERS = ['ratio', 'low_max_tokens_repeated_length', 'both'] as const;
export type ContextPressureTrigger = typeof CONTEXT_PRESSURE_TRIGGERS[number];
export interface ContextPressureThresholds {
  warnRatio?: number;
  minMaxTokens?: number;
}
export interface ContextPressureDecisionFact {
  promptTokens: number | null;
  contextLimit: number | null;
  ratio: number | null;
  effectiveMaxTokens: number | null;
  recommendFreshSession: true;
}
export interface ContextPressureEvaluation {
  admitNo: number;
  trigger: ContextPressureTrigger;
  promptTokens: number | null;
  contextLimit: number | null;
  ratio: number | null;
  effectiveMaxTokens: number | null;
  lengthCalls: number;
  decision: ContextPressureDecisionFact;
}

/**
 * Evaluates context pressure for one execution's records (already filtered to that execution by the caller).
 * Ratio uses the unrounded promptTokens/contextLimit against warnRatio (output ratio is rounded to 4 decimals);
 * the low-output-cap branch needs a reported engine value <= minMaxTokens and >= 2 length finishes in the same
 * execution, and requires the length finish itself to be engine-constrained so host caps are never mistaken for
 * context pressure. All single-call values in the result come from one anchor admission; fields are never spliced
 * across calls. Compaction calls are excluded, and so is everything up to the last succeeded compaction (V20). Returns undefined when unconfigured or nothing triggers.
 */
export function evaluateContextPressure(records: readonly ModelCallRecord[], modelContextLimits: ReadonlyMap<string, number>, thresholds: ContextPressureThresholds): ContextPressureEvaluation | undefined {
  const { warnRatio, minMaxTokens } = thresholds;
  if (warnRatio === undefined && minMaxTokens === undefined) return undefined;
  // V20 §4.3: a succeeded compaction shrank the history, so only the calls after the last one say anything about the current pressure.
  const lastCompacted = records.findLastIndex(r => r.requestKind === 'compaction' && r.outcome === 'completed');
  const turns = records.slice(lastCompacted + 1).filter(r => r.requestKind !== 'compaction');
  if (turns.length === 0) return undefined;
  const facts = turns.map(r => {
    const promptTokens = r.promptUsage?.availability === 'reported' && safeNonNegInt(r.promptUsage.promptTokens) ? r.promptUsage.promptTokens : null;
    let contextLimit: number | null = null;
    if (typeof r.provider === 'string' && r.provider && typeof r.model === 'string' && r.model) {
      const rawLimit = modelContextLimits.get(`${r.provider}/${r.model}`);
      if (safePositiveInt(rawLimit)) contextLimit = rawLimit;
    }
    const rawRatio = promptTokens !== null && contextLimit !== null ? promptTokens / contextLimit : null;
    const finiteRatio = rawRatio !== null && Number.isFinite(rawRatio) ? rawRatio : null;
    const ratio = finiteRatio !== null ? Math.round(finiteRatio * 10_000) / 10_000 : null;
    const limits = r.requestMaxTokens;
    const effectiveMaxTokens = limits && safePositiveInt(limits.effectiveMaxTokens) ? limits.effectiveMaxTokens : null;
    const engineConstrainedLowCap = minMaxTokens !== undefined
      && limits?.availability === 'reported'
      && safePositiveInt(limits.engineMaxTokens)
      && limits.engineMaxTokens <= minMaxTokens
      && effectiveMaxTokens !== null
      && effectiveMaxTokens <= minMaxTokens;
    return { r, promptTokens, contextLimit, rawRatio: finiteRatio, ratio, effectiveMaxTokens, engineConstrainedLowCap };
  });
  let bestRatio: (typeof facts)[number] | undefined;
  if (warnRatio !== undefined) {
    for (const f of facts) {
      if (f.rawRatio === null || f.rawRatio < warnRatio) continue;
      if (!bestRatio || f.rawRatio > bestRatio.rawRatio! || (f.rawRatio === bestRatio.rawRatio && f.r.admitNo > bestRatio.r.admitNo)) bestRatio = f;
    }
  }
  const lengthCalls = turns.filter(r => r.finish === 'length').length;
  let bestLowCap: (typeof facts)[number] | undefined;
  if (minMaxTokens !== undefined && lengthCalls >= 2) {
    for (const f of facts) {
      if (f.r.finish !== 'length' || !f.engineConstrainedLowCap || f.effectiveMaxTokens === null) continue;
      if (!bestLowCap || f.effectiveMaxTokens < bestLowCap.effectiveMaxTokens! || (f.effectiveMaxTokens === bestLowCap.effectiveMaxTokens && f.r.admitNo > bestLowCap.r.admitNo)) bestLowCap = f;
    }
  }
  const anchor = bestRatio ?? bestLowCap;
  if (!anchor) return undefined;
  const trigger: ContextPressureTrigger = bestRatio && bestLowCap ? 'both' : bestRatio ? 'ratio' : 'low_max_tokens_repeated_length';
  return {
    admitNo: anchor.r.admitNo, trigger, promptTokens: anchor.promptTokens, contextLimit: anchor.contextLimit,
    ratio: anchor.ratio, effectiveMaxTokens: anchor.effectiveMaxTokens, lengthCalls,
    decision: { promptTokens: anchor.promptTokens, contextLimit: anchor.contextLimit, ratio: anchor.ratio, effectiveMaxTokens: anchor.effectiveMaxTokens, recommendFreshSession: true }
  };
}
