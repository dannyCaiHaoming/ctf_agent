/**
 * 所有跨 hook 的 session 狀態集中在這裡。session 結束時整個物件丟棄；仍在等待中的 RPC 手上持有舊物件，
 * 以 `closed`／`epoch` 判斷自己是否已過期，寫入舊物件也不會污染新的 session。
 */
import type { CompletionDisplay } from './display.js';
import type { FailureFacts, usageTokens } from './facts.js';
import type { GateTimeoutSource, PendingFailurePort, PendingFailureSource } from './types.js';

/** 已附加進對話、尚未隨准入回報給控制面的投影。 */
export type Delivery = { version: string; placement: 'chat.message' | 'tool.execute.after'; messageID?: string; callID?: string };
/** `tool_call` 核准後的單次信任標記；`execute()` 在第一個 await 之前消費它。 */
export interface TrustedCall { tool: string; argsDigest: string; timeoutMs: number; createdAt: number; path?: string }
/** `tool_call` 放行的呼叫：供 `tool_result`／`tool_execution_end` 判斷「已准入」，不因被消費而消失。 */
export interface ApprovedCall { approvalTool: string }

export type StreamPhase = 'reasoning' | 'output';
export interface Admission {
  admitNo: number; maxOutputTokens: number; providerID: string; modelID: string; messageID: string | undefined;
  /** 目前嘗試序號（0 起）；`(admitNo, attempt)` 對應一次 HTTP。 */
  attempt: number;
  /** 最近一次嘗試是否失敗：只有失敗過的准入可供 Pi 重試沿用。 */
  failed: boolean;
  phases: Set<StreamPhase>;
}
/** 失敗嘗試的事實，等確定 Pi 是否重試才回報（重試 -> `retry_part`；放棄 -> 失敗訊息）。 */
export interface FailedAttempt {
  /** 宿主沒有登記 assistant id 時缺席：訊息事實無法指名，只剩 `session_error`。 */
  messageID?: string; parentID?: string; created: number; completed: number;
  facts: FailureFacts; tokens?: ReturnType<typeof usageTokens>;
  overflow: boolean; retryable: boolean;
  /** 回報 `session_error` 前用來確認這之後沒有別的模型呼叫（溢出的恢復壓縮不算）。 */
  modelCall: number;
}
/** 每個（session, compaction id）：固定的重新錨定文字，只計算一次（single flight），之後逐字重用。 */
export interface AnchorState { inflight?: Promise<void>; text?: string }
export interface IncomingState { inflight?: Promise<void>; accepted: boolean; displays: CompletionDisplay[]; suffix?: readonly string[] }

export class SessionState {
  closed = false;
  /** 執行中斷或失敗時遞增，讓仍在審批中的呼叫作廢。 */
  epoch = 0;
  running = false;
  idleSent = false;
  visibleContext: string | undefined;
  pendingContext: Delivery[] = [];
  lastDispatch: { text: string; truncated: boolean; bytes: number } | undefined;
  readonly anchors = new Map<string, AnchorState>();
  /** 錨定失敗、下一則訊息受理時要先重試的 compaction id。 */
  owedAnchor: string | undefined;
  anchoredCompactions = 0;
  endedCompactions = 0;
  /** 已回報過摘要用量的 compaction id。 */
  readonly reportedCompactionUsage = new Set<string>();
  pendingFailure: PendingFailureSource | undefined;
  admission: Admission | undefined;
  compactionAdmission: number | undefined;
  /** 主請求已結束、但 `message_end` 尚未到達的結果。 */
  settledOutcome: { admitNo: number; httpStatusCode?: number; timeoutSource?: GateTimeoutSource } | undefined;
  failedAttempt: FailedAttempt | undefined;
  /** 本次執行收到過沒有准入的錯誤回應（gate 在准入前拒絕等）；下一次主請求准入或結算時清掉。 */
  unadmittedFailure = false;
  modelCalls = 0;
  readonly incoming = new Map<string, IncomingState>();
  readonly trusted = new Map<string, TrustedCall>();
  readonly approving = new Set<string>();
  readonly approved = new Map<string, ApprovedCall>();
  /** 尚未結束的 `tool_execution_start`：次數用來分辨重複呼叫的拒絕，`view` 供結束事件沿用同一工具名與輸入。 */
  readonly openCalls = new Map<string, { count: number; view: { tool: string; input: unknown } }>();
  readonly failedSubagents = new Set<string>();
}

/** 信任標記與准入集合的複合鍵：同一 session 內以（assistant 訊息 id, callID）區分。 */
export const callKey = (messageID: string, callID: string) => `${messageID}\0${callID}`;

export class SessionStore {
  readonly #sessions = new Map<string, SessionState>();

  get(sessionID: string): SessionState {
    let state = this.#sessions.get(sessionID);
    if (!state) { state = new SessionState(); this.#sessions.set(sessionID, state); }
    return state;
  }
  peek(sessionID: string): SessionState | undefined { return this.#sessions.get(sessionID); }
  values(): IterableIterator<SessionState> { return this.#sessions.values(); }

  drop(sessionID: string): void {
    const state = this.#sessions.get(sessionID);
    if (!state) return;
    state.closed = true;
    state.epoch += 1;
    state.trusted.clear();
    this.#sessions.delete(sessionID);
  }

  /** 前置步驟失敗的登記（gate、宿主壓縮與送訊入口共用）。保留最早的來源：下一則訊息要先重試最早失敗的那一步。 */
  readonly pendingFailures: PendingFailurePort = {
    hasPendingFailure: sessionID => this.peek(sessionID)?.pendingFailure !== undefined,
    setPendingFailure: (sessionID, source) => { this.get(sessionID).pendingFailure ??= source; },
    clearPendingFailure: sessionID => {
      const state = this.peek(sessionID);
      const source = state?.pendingFailure;
      if (state) state.pendingFailure = undefined;
      return source;
    }
  };
}
