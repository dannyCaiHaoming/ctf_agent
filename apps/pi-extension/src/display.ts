// 宿主結果事實行的排版放在這裡：同步、背景與合成通知三條路徑必須輸出同一格式。

export type DecisionFacts = { remainingMs: number; turnMs: number; dispatches: Record<string, number>; packaged: boolean; remainingJobs?: number; criticNotesWritten?: number; closuresSinceReview?: number; unreviewedRefutations?: number; criticReviewRecommended?: boolean; childLengthTruncations?: number; emptyChildResult?: boolean; checkpointReason?: string; heavyReasoningSteps?: number; experimentsSinceHypothesis?: number; hypothesisWritten?: boolean; firstTurnHalfElapsedNoCandidate?: boolean;
  contextPressure?: { promptTokens: number | null; contextLimit: number | null; ratio: number | null; effectiveMaxTokens: number | null; recommendFreshSession: true } };
export type CompletionDisplay = { ref: string; role: string; completeness: string; reason: string; finish: string | null; textChars: number | null; source: string; decisionFacts?: DecisionFacts };
const duration = (ms: number) => { const t = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), sec = t % 60; return h ? `${h}h${String(m).padStart(2, '0')}m${String(sec).padStart(2, '0')}s` : `${m}m${String(sec).padStart(2, '0')}s`; };
/** V19 Batch 4a: fixed key/value token from legal numbers only; never echoes free text; empty when absent or not advisory. */
const contextPressureToken = (cp?: DecisionFacts['contextPressure']): string => {
  if (!cp || cp.recommendFreshSession !== true) return '';
  const parts: string[] = [];
  if (typeof cp.promptTokens === 'number' && Number.isSafeInteger(cp.promptTokens) && cp.promptTokens >= 0) parts.push(`prompt=${cp.promptTokens}`);
  if (typeof cp.contextLimit === 'number' && Number.isSafeInteger(cp.contextLimit) && cp.contextLimit >= 1) parts.push(`limit=${cp.contextLimit}`);
  if (typeof cp.ratio === 'number' && Number.isFinite(cp.ratio) && cp.ratio >= 0) parts.push(`ratio=${cp.ratio.toFixed(2)}`);
  if (typeof cp.effectiveMaxTokens === 'number' && Number.isSafeInteger(cp.effectiveMaxTokens) && cp.effectiveMaxTokens >= 1) parts.push(`max_tokens=${cp.effectiveMaxTokens}`);
  parts.push('recommend_fresh_session=true');
  return `, context_pressure=true(${parts.join(',')})`;
};
/** V22 §3.2: closed reasons of the soft hand-off checkpoint; anything else is not rendered. */
const CHECKPOINT_REASONS = new Set(['turn_wall_clock', 'turn_model_calls', 'post_compaction', 'heavy_reasoning_streak', 'heavy_reasoning_total_ms']);
const checkpointToken = (f: DecisionFacts): string => `${typeof f.checkpointReason === 'string' && CHECKPOINT_REASONS.has(f.checkpointReason) ? `, checkpoint=${f.checkpointReason}` : ''}${
  typeof f.heavyReasoningSteps === 'number' && Number.isSafeInteger(f.heavyReasoningSteps) && f.heavyReasoningSteps > 0 ? `, heavy_reasoning_steps=${f.heavyReasoningSteps}` : ''}`;
/** V26 §2.3：兩欄成對才有意義（0 要靠 hypothesis_written 分辨沒寫過或剛寫過），任一缺漏或不合法就整組省略。 */
const directionCadenceToken = ({ experimentsSinceHypothesis: n, hypothesisWritten: written }: DecisionFacts): string =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && typeof written === 'boolean' ? `, experiments_since_hypothesis=${n}, hypothesis_written=${written}` : '';
/** V26.2 §2.4：只認嚴格的 true；其他值整組省略，不回顯輸入。 */
const firstTurnHalfElapsedToken = (f: DecisionFacts): string => f.firstTurnHalfElapsedNoCandidate === true ? ', first_turn_half_elapsed_no_candidate=true' : '';
/** Numbers only; the host supplies the facts and no suggested action is rendered. */
const decisionLine = (f?: DecisionFacts) => f ? `\ndecision facts: remaining=${duration(f.remainingMs)}, turn=${duration(f.turnMs)}, dispatches=${Object.entries(f.dispatches).map(([role, n]) => `${role}×${n}`).join(', ') || 'none'}, packaged=${f.packaged ? 'yes' : 'no'}${typeof f.remainingJobs === 'number' ? `, jobs_left=${f.remainingJobs}` : ''}${f.criticNotesWritten === 0 ? ', critic_notes_written=0' : ''}${typeof f.closuresSinceReview === 'number' && f.closuresSinceReview > 0 ? `, closures_since_review=${f.closuresSinceReview}` : ''}${typeof f.unreviewedRefutations === 'number' && f.unreviewedRefutations > 0 ? `, unreviewed_refutations=${f.unreviewedRefutations}` : ''}${f.criticReviewRecommended === true ? ', critic_review_recommended=true' : ''}${typeof f.childLengthTruncations === 'number' && f.childLengthTruncations > 0 ? `, length_truncations=${f.childLengthTruncations}` : ''}${f.emptyChildResult === true ? ', empty_result=true' : ''}${checkpointToken(f)}${directionCadenceToken(f)}${firstTurnHalfElapsedToken(f)}${contextPressureToken(f.contextPressure)}` : '';
const withoutDecisionFacts = <T extends { decisionFacts?: unknown }>(d: T) => { const { decisionFacts: _omit, ...rest } = d; return rest; };
const RESULT_CAVEAT = '\nExecution ended does not imply a complete report; complete does not imply correct or solved.';
export const completionText = (fact: CompletionDisplay) => '[CTF host result facts] ' + JSON.stringify(withoutDecisionFacts(fact)) + RESULT_CAVEAT + decisionLine(fact.decisionFacts);
export const syncText = (display: { decisionFacts?: DecisionFacts }) => '[CTF host synchronous result facts] ' + JSON.stringify(withoutDecisionFacts(display)) + RESULT_CAVEAT + decisionLine(display.decisionFacts);
