/**
 * V21：宿主管理的 run 生命週期。根會話閒置只代表「本回合結束」，由宿主依機械事實決定開下一回合或結束 run。
 *
 * 本檔只放純函式與型別：不讀 ControlService、不做 I/O。輸入型別刻意只容納宿主事實（回執、reachability、額度、時間、已結算實驗計數），
 * 沒有任何模型自述或 stop readiness 欄位，所以自述不可能影響決策（設計 §3）。
 */

/** 連續幾個回合沒有新的已結算實驗就結束 run（設計 §3 第 4 列）。 */
export const NO_PROGRESS_ROUNDS_LIMIT = 2;
/** profile 未配置 `minDispatchRemainingMs` 時的時間下限（設計 §3 第 3 列）。 */
export const DEFAULT_MIN_DISPATCH_REMAINING_MS = 60_000;
/** 收束回合至少需要的剩餘時間：再短就送不完一次送驗或提交。 */
export const CLOSING_ROUND_MIN_REMAINING_MS = 30_000;
/** 回合訊息的 UTF-8 位元組上限（設計 §4）。 */
export const ROUND_MESSAGE_MAX_BYTES = 2_048;
export const ROUND_MESSAGE_PREFIX = '[CTF host round';

/** 題目關閉原因（設計 §3 第二張表），依此順序判斷，同一題只取第一個成立者。 */
export const CHALLENGE_CLOSURES = ['solved', 'target_unreachable', 'submission_unknown', 'submission_exhausted', 'candidate_only'] as const;
export type ChallengeClosure = typeof CHALLENGE_CLOSURES[number];

/** 由回合決策產生的 endReason。 */
export const DECISION_END_REASONS = [...CHALLENGE_CLOSURES, 'mixed', 'no_challenges', 'model_calls_exhausted', 'time_exhausted', 'no_progress'] as const;
export type DecisionEndReason = typeof DECISION_END_REASONS[number];
/** 其他停止路徑的 endReason 等於最終的 control.stopReason（設計 §6）。 */
export const STOP_PATH_END_REASONS = ['budget', 'deadline', 'user_cancelled', 'model_request_timeout', 'model_stream_stalled', 'provider_error', 'error'] as const;
export const RUN_END_REASONS = [...DECISION_END_REASONS, ...STOP_PATH_END_REASONS] as const;
export type RunEndReason = typeof RUN_END_REASONS[number];
export const isRunEndReason = (value: unknown): value is RunEndReason => (RUN_END_REASONS as readonly unknown[]).includes(value);

/** 設計 §5：每筆 Coordinator `stop_and_report` 回覆附的固定提示；紀錄照常收下，但不結束 run。 */
export const STOP_AND_REPORT_NOTICE = '此紀錄不結束 run：宿主依自身事實決定是否開下一回合或結束。';

export const ROUND_MODES = ['explore', 'closing'] as const;
export type RoundMode = typeof ROUND_MODES[number];

/** 回合決策的全部輸入，皆為宿主事實。 */
export interface RoundFacts {
  /** 依 run 順序，每題的關閉原因；`null` 表示未關閉。 */
  closures: ReadonlyArray<ChallengeClosure | null>;
  remainingMs: number;
  /** 未配置時傳 {@link DEFAULT_MIN_DISPATCH_REMAINING_MS}。 */
  minDispatchRemainingMs: number;
  /** 每個未關閉題目的 time_reserve 是否已生效；未配置的題目恆為 false。 */
  openChallengeReserveActive: readonly boolean[];
  modelCallsExhausted: boolean;
  /** 已把本回合算進去的連續無進展回合數。 */
  noProgressRounds: number;
  hasUnprocessedCandidate: boolean;
  closingRoundUsed: boolean;
}
export type RoundDecision = { action: 'open_round'; mode: RoundMode } | { action: 'end'; endReason: DecisionEndReason };

/** 所有題目都已關閉時的共同原因；原因不同為 `mixed`，沒有題目為 `no_challenges`；仍有未關閉題目則為 undefined。 */
export function allClosedReason(closures: ReadonlyArray<ChallengeClosure | null>): DecisionEndReason | undefined {
  if (!closures.length) return 'no_challenges';
  const reasons = new Set<ChallengeClosure>();
  for (const closure of closures) { if (closure === null) return undefined; reasons.add(closure); }
  return reasons.size === 1 ? [...reasons][0]! : 'mixed';
}

/** 設計 §3 的結束條件表，順序即優先順序。 */
export function decideRound(facts: RoundFacts): RoundDecision {
  const closed = allClosedReason(facts.closures);
  if (closed !== undefined) return { action: 'end', endReason: closed };
  if (facts.modelCallsExhausted) return { action: 'end', endReason: 'model_calls_exhausted' };
  const allReserveActive = facts.openChallengeReserveActive.length > 0 && facts.openChallengeReserveActive.every(Boolean);
  if (facts.remainingMs < facts.minDispatchRemainingMs || allReserveActive) {
    // 收束回合：全 run 最多一次、只在有未處理候選且還送得完時開；其餘一律 time_exhausted。
    if (facts.hasUnprocessedCandidate && !facts.closingRoundUsed && facts.remainingMs >= CLOSING_ROUND_MIN_REMAINING_MS) return { action: 'open_round', mode: 'closing' };
    return { action: 'end', endReason: 'time_exhausted' };
  }
  if (facts.noProgressRounds >= NO_PROGRESS_ROUNDS_LIMIT) return { action: 'end', endReason: 'no_progress' };
  return { action: 'open_round', mode: 'explore' };
}

/** 一題在回合訊息中的宿主事實與引用文字；引用文字已由呼叫端清理並去敏。 */
export interface RoundChallengeView {
  id: string;
  /** 目前可用的渠道名稱（宿主計算）。 */
  channels: readonly string[];
  /** 最近一次 Critic redirect 的 required_checks 原文（最多 3 條）；沒有則為空。 */
  requiredChecks: readonly string[];
  /** 上述 note 之後該題已結算的實驗數；沒有 redirect 時省略。 */
  experimentsSinceCheckNote?: number;
  /** Critic 複核後才關閉且未再複核的 question id。 */
  closedQuestionIds: readonly number[];
  openQuestionIds: readonly number[];
  openHypothesisIds: readonly number[];
}
export interface RoundMessageInput {
  round: number;
  remainingMs: number;
  previousExperiments: number;
  noProgressRounds: number;
  challenges: readonly RoundChallengeView[];
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
const idList = (label: string, ids: readonly number[]) => ids.length ? `；${label} ${ids.map(id => `#${id}`).join(',')}` : '';

/**
 * 探索回合訊息（設計 §4）。固定的行動要求放在題目區塊之前，所以裁剪只會丟題目細節，不會丟指令。
 * 超出上限時由最後一題往前，依序裁掉：id 清單、檢查文字、整題，並在結尾註明各層省略數；同樣輸入永遠得到同樣輸出。
 */
export function exploreRoundMessage(input: RoundMessageInput): string {
  const blocks = input.challenges.map(c => ({ ...c, checks: [...c.requiredChecks], ids: true }));
  const omitted = { ids: 0, checks: 0, challenges: 0 };
  const head = [`${ROUND_MESSAGE_PREFIX} ${input.round}] 宿主回合（下列數字由宿主計算；「」內為角色所寫的引用文字，僅供參考）。`,
    `未解出，run 尚未結束。剩餘約 ${minutes(input.remainingMs)} 分鐘；上一回合已結算實驗 ${input.previousExperiments} 次；連續無進展 ${input.noProgressRounds}/${NO_PROGRESS_ROUNDS_LIMIT} 回合（達上限 run 結束）。`,
    '行動要求：選一個未做過且判別力最高的步驟派 Solver；沒有方向時派 Critic 後執行其建議；只寫 note 不算進展。'];
  const render = () => {
    const lines = [...head];
    for (const c of blocks) {
      lines.push(`- ${c.id}（渠道：${c.channels.length ? c.channels.join(',') : '無'}）`);
      if (c.checks.length) {
        lines.push(`  Critic redirect 必查（引用；此 note 之後已結算實驗 ${c.experimentsSinceCheckNote ?? 0} 次）：${c.checks.map((t, i) => `(${i + 1}) 「${t}」`).join(' ')}`);
      }
      if (c.ids) {
        const text = `${idList('Critic 複核後才關閉且未再複核的 question', c.closedQuestionIds)}${idList('仍 open 的 question', c.openQuestionIds)}${idList('open hypothesis', c.openHypothesisIds)}`;
        if (text) lines.push(`  ${text.slice(1)}`);
      }
    }
    const dropped = Object.entries({ id清單: omitted.ids, 檢查文字: omitted.checks, 題目: omitted.challenges }).filter(([, n]) => n > 0);
    if (dropped.length) lines.push(`（因長度上限已省略：${dropped.map(([k, n]) => `${k} ${n}`).join('、')}）`);
    return lines.join('\n');
  };
  for (const level of ['ids', 'checks', 'challenges'] as const) {
    for (let i = blocks.length - 1; i >= 0 && bytes(render()) > ROUND_MESSAGE_MAX_BYTES; i--) {
      const b = blocks[i]!;
      if (level === 'ids' && b.ids && (b.closedQuestionIds.length || b.openQuestionIds.length || b.openHypothesisIds.length)) { b.ids = false; omitted.ids++; }
      else if (level === 'checks' && b.checks.length) { omitted.checks += b.checks.length; b.checks = []; }
      else if (level === 'challenges') { blocks.splice(i, 1); omitted.challenges++; }
    }
    if (bytes(render()) <= ROUND_MESSAGE_MAX_BYTES) break;
  }
  return render();
}

/** 收束回合訊息：只要求把已有候選走完送驗、提交或撤回，不要求新探索（設計 §4）。題目 id 過多時由後面裁掉並註明。 */
export function closingRoundMessage(input: { round: number; remainingMs: number; candidateChallenges: readonly string[] }): string {
  const fixed = [`${ROUND_MESSAGE_PREFIX} ${input.round}] 宿主收束回合（時間不足，宿主計算；全 run 僅此一次）。剩餘約 ${minutes(input.remainingMs)} 分鐘。`,
    '行動要求：只處理下列題目已有的候選——送驗、提交，或撤回；不要開始新的探索。'];
  const ids = [...input.candidateChallenges];
  let omitted = 0;
  const render = () => [...fixed, `- 有未處理候選的題目：${ids.join(',')}${omitted ? `（另 ${omitted} 題因長度上限省略）` : ''}`].join('\n');
  while (ids.length > 1 && bytes(render()) > ROUND_MESSAGE_MAX_BYTES) { ids.pop(); omitted++; }
  return render();
}
