/** 時間保留的純計算（V23 §2 base 層）：不讀任何可變狀態，「有沒有候選或發布物」由呼叫端提供。 */
import type { ChallengeTimeReserve, RunBudget } from './types.js';

/**
 * r32: the one time-reserve fact shared by solver closure, the Coordinator/Critic header, progress.read and stop warnings. Instantaneous:
 * withdrawing the last proposed candidate (no package) returns to no_candidate and may turn active off again; a solver closure stays one-way.
 * Undefined when solverClosureReserveMs is not configured. `hasCandidateOrPackage` is only asked when a separate no-candidate reserve is configured.
 */
export function computeTimeReserve(budget: Pick<RunBudget, 'solverClosureReserveMs' | 'solverClosureNoCandidateReserveMs'>, now: number, expiresAt: number,
  hasCandidateOrPackage: () => boolean): ChallengeTimeReserve | undefined {
  const fullReserveMs = budget.solverClosureReserveMs;
  if (fullReserveMs === undefined) return undefined;
  const noCandidateReserveMs = budget.solverClosureNoCandidateReserveMs;
  const mode: 'full' | 'no_candidate' = noCandidateReserveMs === undefined || hasCandidateOrPackage() ? 'full' : 'no_candidate';
  const effectiveReserveMs = mode === 'full' ? fullReserveMs : noCandidateReserveMs!;
  const remainingMs = Math.max(0, expiresAt - now), remainingBeforeReserveMs = Math.max(0, remainingMs - effectiveReserveMs);
  return { active: remainingMs <= effectiveReserveMs, mode, effectiveReserveMs, fullReserveMs, ...(noCandidateReserveMs !== undefined ? { noCandidateReserveMs } : {}),
    remainingMs, remainingBeforeReserveMs, remainingBeforeReserveMin: Math.floor(remainingBeforeReserveMs / 60000) };
}
