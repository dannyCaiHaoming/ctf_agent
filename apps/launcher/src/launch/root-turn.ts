// 根會話回合的固定訊息、續跑判定與停止原因對照：主迴圈使用的純規則。
import type { NormalizedMessage } from '@ctf/opencode-bridge';
import { classifyRootResult, trailingContinuableTurns, trailingLengthTurns, type RootResult } from '../root-result.js';

/** V15: exported v2 messages (`NormalizedMessage`) feed the root classifier unchanged; this fails to compile otherwise. */
export const ROOT_RESULT_ACCEPTS_V2_MESSAGES: NormalizedMessage[] extends Parameters<typeof classifyRootResult>[0] ? true : never = true;

export const ROOT_CONTINUATION_MESSAGE = '上一回合因單次輸出上限中斷，沒有產生可用正文。請依目前進度直接決定下一步：派單、提交，或給出最終報告；不要重複長篇分析。';
const MAX_ROOT_CONTINUATIONS = 2; // consecutive, reset once Root produces a non-length turn
/** V18: continuation of a completed root turn without text, only with an explicit `budget.maxRootContinuations`. */
export const ROOT_EMPTY_CONTINUATION_MESSAGE = '上一回合沒有產生可用正文。請依目前進度直接決定下一步：派單、提交，或給出最終報告；不要重複長篇分析。';
/**
 * V18 WP-P1: whether the root's latest turn takes a host continuation. Absent `maxRootContinuations` keeps the HEAD rule (length only, at most
 * MAX_ROOT_CONTINUATIONS in a row); a configured value counts `length` and empty `stop` turns together and 0 turns both off.
 */
export function rootContinuationTrigger(result: RootResult, messages: Parameters<typeof trailingLengthTurns>[0], maxRootContinuations: number | undefined): 'length' | 'missing_text' | undefined {
  if (!result.completed || !result.assistantMessageID || result.hasError) return undefined;
  if (maxRootContinuations === undefined) return result.finish === 'length' && trailingLengthTurns(messages) <= MAX_ROOT_CONTINUATIONS ? 'length' : undefined;
  const trigger = result.finish === 'length' ? 'length' : result.reason === 'missing_text' ? 'missing_text' : undefined;
  return trigger && maxRootContinuations > 0 && trailingContinuableTurns(messages) <= maxRootContinuations ? trigger : undefined;
}

export const START_MESSAGE = '開始運行。按產品運行約定，由 Coordinator 依據宿主提供的題目資訊組織各活躍角色推進求解。';

/** V3 §2.1.2 #4: the single stopReason -> run status mapping. */
export function statusForStopReason(reason: string): 'completed' | 'deadline_exceeded' | 'budget_exceeded' | 'cancelled' | 'failed' {
  switch (reason) {
    case 'completed': return 'completed';
    case 'deadline': return 'deadline_exceeded';
    case 'budget': return 'budget_exceeded';
    case 'user_cancelled': return 'cancelled';
    default: return 'failed'; // model_request_timeout, model_stream_stalled, provider_error, error and anything unknown
  }
}
