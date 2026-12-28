// 重複工具呼叫與結果停滯的機械訊號（非語義判定）。
import { object } from './redaction.js';
import { closureReviewCounts, type ClosureReviewEvent } from './review.js';
import type { ProgressEvent } from './types.js';

export function repeated(events: readonly ProgressEvent[]): Array<{ tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }> {
  const groups = new Map<string, { tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }>();
  for (const event of events) {
    if (event.op !== 'tool.registered') continue;
    const fingerprint = typeof event.facts?.argFingerprint === 'string' ? event.facts.argFingerprint : undefined;
    const tool = typeof event.facts?.tool === 'string' ? event.facts.tool : undefined;
    if (!fingerprint || !tool) continue;
    const key = `${tool}/${fingerprint}`;
    const found = groups.get(key);
    const call = typeof event.facts?.callID === 'string' ? event.facts.callID : '';
    if (found) { found.count++; found.calls.push(call); }
    else groups.set(key, { tool, fingerprint, summary: object(event.facts?.safeArgs), count: 1, calls: call ? [call] : [] });
  }
  return [...groups.values()].filter(group => group.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}

/**
 * Role-review design §3.1 (C4): per-challenge outcome stagnation from host-hashed results only (never text or arguments).
 * Counts settled http.request/job.run results carrying outcomeFingerprint, plus mechanical exploration-closure count
 * (`closuresSinceReview`: `solver.closure` with `trigger !== 'time_reserve'` since the latest applicable Critic note or
 * proposed candidate registration). A workbook entry or a publication with a not-yet-seen sha256 for the challenge breaks
 * the consecutive outcome run and restarts toolsSinceWorkbookChange. Mechanical facts, not a semantic dead-loop verdict.
 */
const STAGNATION_TOOLS = new Set(['http.request', 'job.run']);
const STAGNATION_REPEATED_MAX = 5;
/** V25 §3.3：直接比對 `facts.result`；事件 status 把多種失敗都映射成 `failed`，分不出逾時與連線失敗。 */
const HTTP_CALL_TOOLS = new Set(['http.request', 'http.batch']);
const HTTP_CALL_RESULTS = new Set(['completed', 'timeout']);
const JOB_ENDED_RESULTS = new Set(['exited', 'timed_out']);
export interface StagnationSignal {
  challenge: string;
  consecutiveSameOutcome: number;
  lastRepeatedTool: string | null;
  toolsSinceWorkbookChange: number;
  closuresSinceReview: number;
  repeatedOutcomes: Array<{ tool: string; outcomeFingerprint: string; count: number }>;
  /**
   * V25 §3.3：距上次 HTTP 呼叫完成或逾時以來，結束或逾時的 job.run 數；尚無這種 HTTP 呼叫時省略。只是呼叫層級統計，不代表有效實驗：
   * 本欄不讀事件的 http.batch 子項計數（`httpBatch`），子項全部失敗的批次仍會歸零。
   */
  jobsSinceLastHttpCall?: number;
  /**
   * V32：本題自上次非 Critic 的 hypotheses 工作簿寫入以來，完成或逾時的 HTTP／job 呼叫數，跨 execution 累計；從未寫入時同樣累加，
   * 由 `hypothesisWritten` 區分。與上一欄同為呼叫層級統計，不代表有效實驗，也不是停損或死循環判定。
   */
  callsSinceLastHypothesis: number;
  hypothesisWritten: boolean;
}
export function stagnationEntries(events: readonly ProgressEvent[]): Array<{ signal: StagnationSignal; hasOutcomes: boolean }> {
  const byChallenge = new Map<string, { consecutive: number; lastKey?: string; lastTool?: string; since: number; counts: Map<string, { tool: string; outcomeFingerprint: string; count: number }>; seen: Set<string> }>();
  const reviewEvents: ClosureReviewEvent[] = [];
  const state = (challenge: string) => {
    let found = byChallenge.get(challenge);
    if (!found) { found = { consecutive: 0, since: 0, counts: new Map(), seen: new Set() }; byChallenge.set(challenge, found); }
    return found;
  };
  // 獨立於 byChallenge：在這裡登記題目不得改變既有列的順序或出現條件。有鍵即代表已有合格 HTTP 呼叫。
  const jobsSinceHttp = new Map<string, number>();
  // 同樣獨立於 byChallenge：批次或無指紋的呼叫會累加，但不讓該題單獨成列。
  const directionCalls = new Map<string, { calls: number; hypothesisWritten: boolean }>();
  for (const event of events) {
    if (event.status === 'denied' || event.status === 'unknown') continue;
    const facts = object(event.facts);
    if (event.op === 'progress.note' && event.role === 'recovery-critic') {
      reviewEvents.push({ kind: 'critic', challenge: facts.challenge });
      continue;
    }
    if (event.op === 'solver.closure') {
      const ch = event.challenge ?? (typeof facts.challengeId === 'string' && facts.challengeId.trim() ? facts.challengeId.trim() : null);
      if (!ch) continue;
      // 列順序就是登記順序：不計數的 time_reserve 也不登記題目。
      if (facts.trigger !== 'time_reserve') state(ch);
      reviewEvents.push({ kind: 'closure', challenge: ch, trigger: facts.trigger });
      continue;
    }
    if (!event.challenge) continue;
    if (event.op === 'tool.settled') {
      const tool = typeof facts.tool === 'string' ? facts.tool : '', outcomeFingerprint = typeof facts.outcomeFingerprint === 'string' ? facts.outcomeFingerprint : '';
      const result = typeof facts.result === 'string' ? facts.result : '', jobs = jobsSinceHttp.get(event.challenge);
      const isHttpCall = HTTP_CALL_TOOLS.has(tool) && HTTP_CALL_RESULTS.has(result), isJobEnded = tool === 'job.run' && JOB_ENDED_RESULTS.has(result);
      if (isHttpCall) jobsSinceHttp.set(event.challenge, 0);
      else if (isJobEnded && jobs !== undefined) jobsSinceHttp.set(event.challenge, jobs + 1);
      if (isHttpCall || isJobEnded) {
        const direction = directionCalls.get(event.challenge);
        directionCalls.set(event.challenge, { calls: (direction?.calls ?? 0) + 1, hypothesisWritten: direction?.hypothesisWritten ?? false });
      }
      if (!STAGNATION_TOOLS.has(tool) || !outcomeFingerprint) continue;
      const s = state(event.challenge), key = `${tool}/${outcomeFingerprint}`;
      s.consecutive = s.lastKey === key ? s.consecutive + 1 : 1;
      s.lastKey = key; s.lastTool = tool; s.since++;
      const group = s.counts.get(key);
      if (group) group.count++; else s.counts.set(key, { tool, outcomeFingerprint, count: 1 });
      continue;
    }
    const isNewArtifact = event.op === 'artifact.published' && typeof facts.sha256 === 'string' && !state(event.challenge).seen.has(facts.sha256);
    if (event.op !== 'workbook.entry' && !isNewArtifact) continue;
    // Critic 不能寫工作簿；其條目只在這個新計數排除，下方既有的清零規則不變。
    if (event.op === 'workbook.entry' && event.role !== 'recovery-critic' && facts.slot === 'hypotheses') directionCalls.set(event.challenge, { calls: 0, hypothesisWritten: true });
    const s = state(event.challenge);
    if (isNewArtifact) s.seen.add(facts.sha256 as string);
    if (event.op === 'workbook.entry' && facts.slot === 'candidate') reviewEvents.push({ kind: 'candidate', challenge: event.challenge, status: facts.status });
    s.consecutive = 0; s.lastKey = undefined; s.since = 0;
  }
  const closures = closureReviewCounts(reviewEvents);
  return [...byChallenge.entries()].filter(([challenge, s]) => s.counts.size > 0 || closures.has(challenge)).map(([challenge, s]) => ({
    hasOutcomes: s.counts.size > 0,
    signal: {
      challenge, consecutiveSameOutcome: s.consecutive, lastRepeatedTool: s.consecutive >= 2 ? s.lastTool ?? null : null, toolsSinceWorkbookChange: s.since,
      closuresSinceReview: closures.get(challenge) ?? 0,
      repeatedOutcomes: [...s.counts.values()].filter(g => g.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.outcomeFingerprint.localeCompare(b.outcomeFingerprint))
        .slice(0, STAGNATION_REPEATED_MAX).map(g => ({ ...g })),
      ...(jobsSinceHttp.has(challenge) ? { jobsSinceLastHttpCall: jobsSinceHttp.get(challenge) } : {}),
      callsSinceLastHypothesis: directionCalls.get(challenge)?.calls ?? 0, hypothesisWritten: directionCalls.get(challenge)?.hypothesisWritten ?? false
    }
  }));
}
export function stagnation(events: readonly ProgressEvent[]): StagnationSignal[] {
  return stagnationEntries(events).map(entry => entry.signal);
}
