/**
 * 模型呼叫准入（`GateHookPort`）與觀測事件。身份只用 `(admitNo, attempt)` 與宿主 `msg_` id：
 * 舊准入或舊嘗試的遲到事件一律不影響目前的呼叫。
 */
import { isContextOverflow, isRetryableAssistantError } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ControlClient } from './control-client.js';
import { failureFacts, finishOf, isPlainObject, nonEmpty, positiveInt, usageTokens, type JsonObject } from './facts.js';
import type { FailedAttempt, SessionState, SessionStore } from './session-state.js';
import type { GateHookPort, GateStreamPart, HostSessionHooks, PendingFailurePort } from './types.js';

const ACTIVITY_MS = 200;
/** `tool-call` 是舊版靜默工具呼叫的專用值（控制面會延後閒置判定），串流中的參數增量要用 `tool-call-delta`。 */
const PART_TYPE: Record<GateStreamPart, string> = { 'first-token': 'first-token', text: 'delta', reasoning: 'reasoning', 'tool-call': 'tool-call-delta' };

export function createModelFlow(control: ControlClient, sessions: SessionStore, hooks: HostSessionHooks) {
  const activityAt = new Map<string, number>(), activityPending = new Map<string, JsonObject>(), activityTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const report = (sessionID: string, payload: JsonObject) => control.report(sessionID, 'model.event', payload);

  /** 同一 session 的串流活動最多每 200ms 送一次；節流中只保留最後一筆（它帶著自己觀測時的嘗試序號）。 */
  const streamActivity = (sessionID: string, payload: JsonObject): void => {
    const now = Date.now(), last = activityAt.get(sessionID) ?? 0;
    if (now - last >= ACTIVITY_MS && !activityTimers.has(sessionID)) { activityAt.set(sessionID, now); void report(sessionID, payload); return; }
    activityPending.set(sessionID, payload);
    if (activityTimers.has(sessionID)) return;
    const timer = setTimeout(() => {
      activityTimers.delete(sessionID);
      const pending = activityPending.get(sessionID);
      activityPending.delete(sessionID);
      if (pending) { activityAt.set(sessionID, Date.now()); void report(sessionID, pending); }
    }, Math.max(1, ACTIVITY_MS - (now - last)));
    timer.unref();
    activityTimers.set(sessionID, timer);
  };
  const dropPendingActivity = (sessionID: string): void => {
    const timer = activityTimers.get(sessionID);
    if (timer) clearTimeout(timer);
    activityTimers.delete(sessionID);
    activityPending.delete(sessionID);
  };

  /**
   * Pi 放棄重試（或結束執行）時才回報：訊息事實指名自己的呼叫；`session_error` 不指名，之後已有別的呼叫就不送。
   * 回傳是否送出了 `session_error`。
   */
  const reportFailure = (sessionID: string, state: SessionState, failed: FailedAttempt): boolean => {
    const { messageID, parentID, created, completed, facts, tokens } = failed;
    if (messageID !== undefined) void report(sessionID, { kind: 'message', messageID, ...(parentID ? { parentID } : {}), created, completed, ...facts, ...(tokens ? { tokens } : {}) });
    if (failed.modelCall !== state.modelCalls) return false;
    void report(sessionID, { kind: 'session_error', ...facts });
    return true;
  };

  const beforeModelCall: GateHookPort['beforeModelCall'] = async (sessionID, facts) => {
    const state = sessions.get(sessionID);
    const agent = hooks.agentOf(sessionID);
    if (!nonEmpty(agent)) throw new Error('denied: unbound session');
    const primary = facts.requestKind === 'primary';
    const failed = state.failedAttempt;
    // 溢出失敗不在這裡定案：它要保留到恢復壓縮確認成功或這次准入通過，准入被拒就留到結算回報。
    if (primary && failed && !failed.overflow) {
      // 失敗嘗試沒被沿用：Pi 仍在重試（觸發訊息改變等）只記 retry_part；否則它就是定案，須在被新呼叫取代之前回報。
      state.failedAttempt = undefined;
      const { errorName, statusCode, hint } = failed.facts;
      if (failed.retryable) void report(sessionID, { kind: 'retry_part', errorName, ...(statusCode !== undefined ? { statusCode } : {}), ...(hint ? { hint } : {}) });
      else reportFailure(sessionID, state, failed);
    }
    // 上一次呼叫的事件（含 `idle`）要先到，否則會結算掉這次新的呼叫。
    await control.flush(sessionID);
    const deliveries = [...state.pendingContext];
    const limit = Math.min(facts.engineMaxTokens, facts.requestMaxTokensObserved);
    const admitted = await control.call(sessionID, 'model.call', {
      agent, provider: facts.providerID, model: facts.modelID, ...(primary && facts.messageID !== undefined ? { messageID: facts.messageID } : {}),
      requestMessageIDs: [...facts.requestMessageIDs], contextDeliveries: deliveries, requestKind: facts.requestKind,
      requestMaxTokensObserved: true, ...(positiveInt(limit) ? { engineMaxTokens: limit } : { engineMaxTokens: null, engineMaxTokensInvalid: true })
    });
    if (!isPlainObject(admitted) || !positiveInt(admitted.maxOutputTokens) || !positiveInt(admitted.admitNo)) throw new Error('denied: control reply');
    const { admitNo, maxOutputTokens } = admitted;
    // 被拒或取消的請求保留 pending；只清掉這次准入實際回報過的。
    state.pendingContext = state.pendingContext.filter(delivery => !deliveries.includes(delivery));
    state.modelCalls += 1;
    if (primary) {
      // 新的主請求准入：保留中的溢出失敗與先前沒有准入的錯誤回應都已被越過。
      state.failedAttempt = undefined;
      state.unadmittedFailure = false;
      state.settledOutcome = undefined;
      state.admission = { admitNo, maxOutputTokens, providerID: facts.providerID, modelID: facts.modelID, messageID: facts.messageID, attempt: 0, failed: false, phases: new Set() };
    } else {
      state.compactionAdmission = admitNo;
      // 恢復壓縮是同一次失敗的後續，准入不代表已恢復；壓縮失敗時原失敗的 `session_error` 仍要送得出去。
      if (state.failedAttempt?.overflow) state.failedAttempt.modelCall = state.modelCalls;
    }
    dropPendingActivity(sessionID);
    return { admitNo, maxOutputTokens };
  };

  const retryAdmission: GateHookPort['retryAdmission'] = (sessionID, facts) => {
    const state = sessions.peek(sessionID), admission = state?.admission;
    if (!state || !admission || !admission.failed || facts.requestKind !== 'primary' || admission.providerID !== facts.providerID ||
      admission.modelID !== facts.modelID || admission.messageID !== facts.messageID || facts.attempt <= admission.attempt) return undefined;
    const failed = state.failedAttempt;
    state.failedAttempt = undefined;
    const { errorName = 'UnknownError', statusCode, hint } = failed?.facts ?? {};
    const detail = { ...(statusCode !== undefined ? { statusCode } : {}), ...(hint ? { hint } : {}) };
    void report(sessionID, { kind: 'retry_part', attempt: facts.attempt, errorName, ...detail });
    void report(sessionID, { kind: 'status', status: 'retry', attempt: facts.attempt, ...detail });
    admission.attempt = facts.attempt;
    admission.failed = false;
    admission.phases.clear();
    dropPendingActivity(sessionID);
    return { admitNo: admission.admitNo, maxOutputTokens: admission.maxOutputTokens };
  };

  const endAdmission: GateHookPort['endAdmission'] = (sessionID, admitNo) => {
    const state = sessions.peek(sessionID);
    if (!state) return;
    if (state.admission?.admitNo === admitNo) { state.admission = undefined; dropPendingActivity(sessionID); }
    if (state.compactionAdmission === admitNo) state.compactionAdmission = undefined;
  };

  const onStreamEvent: GateHookPort['onStreamEvent'] = (sessionID, { admitNo, attempt, requestKind, part }) => {
    const state = sessions.peek(sessionID);
    if (!state) return;
    if (requestKind === 'compaction') {
      if (state.compactionAdmission === admitNo) streamActivity(sessionID, { kind: 'stream_activity', partType: part === 'first-token' ? 'compaction-started' : 'compaction-delta', admitNo, attempt });
      return;
    }
    const admission = state.admission;
    if (!admission || admission.admitNo !== admitNo || admission.attempt !== attempt) return;
    const phase = part === 'first-token' ? undefined : part === 'reasoning' ? 'reasoning' : 'output';
    // 每個嘗試第一次推理與第一次輸出立即回報；節流的活動事件在兩者相近時會把它們併掉。
    if (phase && !admission.phases.has(phase)) {
      admission.phases.add(phase);
      void report(sessionID, { kind: 'stream_phase', phase, admitNo, attempt });
    }
    streamActivity(sessionID, { kind: 'stream_activity', partType: PART_TYPE[part], admitNo, attempt });
  };

  const onRequestSettled: GateHookPort['onRequestSettled'] = (sessionID, outcome) => {
    // 壓縮呼叫的終態由 `reportCompaction` 回報。
    const state = sessions.peek(sessionID), admission = state?.admission;
    if (outcome.requestKind !== 'primary' || !state || !admission || admission.admitNo !== outcome.admitNo || admission.attempt !== outcome.attempt) return;
    admission.failed = outcome.status === 'failed';
    state.settledOutcome = { admitNo: outcome.admitNo, ...(outcome.httpStatusCode !== undefined ? { httpStatusCode: outcome.httpStatusCode } : {}),
      ...(outcome.timeoutSource ? { timeoutSource: outcome.timeoutSource } : {}) };
  };

  const onMessageStart = (sessionID: string, message: AgentMessage): void => {
    if (message.role !== 'assistant') return;
    sessions.get(sessionID).idleSent = false;
    void report(sessionID, { kind: 'status', status: 'busy' });
  };

  /**
   * 成功回應在這裡回報並等它送達：工具呼叫會讓控制面立即結算這次模型呼叫，晚到的訊息事實就帶不進用量。
   * 失敗回應先暫存，等 Pi 決定是否重試。
   */
  const onMessageEnd = async (sessionID: string, message: AgentMessage, contextWindow: number | undefined): Promise<void> => {
    if (message.role !== 'assistant') return;
    const state = sessions.peek(sessionID);
    if (!state) return;
    const outcome = state.settledOutcome;
    if (!outcome) {
      // 沒有經過准入的回應（准入前就被拒等）沒有可記帳的呼叫，但錯誤仍是本次執行的失敗：留到結算回報。
      if (message.stopReason === 'error') state.unadmittedFailure = true;
      return;
    }
    state.settledOutcome = undefined;
    const admission = state.admission;
    if (!admission || admission.admitNo !== outcome.admitNo) return;
    const messageID = hooks.activeAssistantMessageID(sessionID);
    const tokens = usageTokens(message.usage);
    const identity = { ...(nonEmpty(messageID) ? { messageID } : {}), ...(admission.messageID !== undefined ? { parentID: admission.messageID } : {}), created: message.timestamp, completed: Date.now() };
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      const overflow = isContextOverflow(message, contextWindow);
      state.failedAttempt = { ...identity, facts: failureFacts(message, outcome, contextWindow), ...(tokens ? { tokens } : {}), overflow,
        retryable: message.stopReason === 'error' && !overflow && isRetryableAssistantError(message), modelCall: state.modelCalls };
      return;
    }
    state.failedAttempt = undefined;
    // 訊息事實以宿主 id 指名呼叫，取不到就無法回報（失敗事實走上面的暫存，仍會留下）。
    if (!nonEmpty(messageID)) return;
    const finish = finishOf(message.stopReason);
    await report(sessionID, { kind: 'message', ...identity, ...(finish ? { finish } : {}), ...(tokens ? { tokens } : {}) });
  };

  const onAgentStart = (sessionID: string): void => {
    const state = sessions.get(sessionID);
    state.running = true;
    state.idleSent = false;
  };

  /** Pi 不會再重試、壓縮或續跑：定案最後的失敗、回報閒置；中斷或失敗時在途的工具審批全部作廢。 */
  const onSettled = (sessionID: string, aborted: boolean): void => {
    const state = sessions.peek(sessionID);
    if (!state) return;
    state.running = false;
    const failed = state.failedAttempt, unadmitted = state.unadmittedFailure;
    state.failedAttempt = undefined;
    state.unadmittedFailure = false;
    // 仍在恢復中（重試退避、溢出壓縮）就被中止：定案原因是中止，不把可恢復的供應商錯誤回報成最終失敗。
    const reported = failed && !(aborted && (failed.retryable || failed.overflow)) ? reportFailure(sessionID, state, failed) : false;
    // 失敗的執行只回報 idle 會被 tracker 記成完成：沒送過帶原因的 `session_error` 就補一筆。
    if (!reported && (aborted || unadmitted)) void report(sessionID, { kind: 'session_error', errorName: aborted ? 'MessageAbortedError' : 'UnknownError' });
    if (aborted || failed || unadmitted) { state.epoch += 1; state.trusted.clear(); }
    state.admission = undefined;
    state.compactionAdmission = undefined;
    state.settledOutcome = undefined;
    state.approved.clear();
    state.openCalls.clear();
    state.failedSubagents.clear();
    dropPendingActivity(sessionID);
    if (!state.idleSent) { state.idleSent = true; void report(sessionID, { kind: 'status', status: 'idle' }); }
  };

  const forget = (sessionID: string): void => {
    dropPendingActivity(sessionID);
    activityAt.delete(sessionID);
  };

  return {
    port: { beforeModelCall, retryAdmission, endAdmission, onStreamEvent, onRequestSettled } satisfies Omit<GateHookPort, keyof PendingFailurePort>,
    onMessageStart, onMessageEnd, onAgentStart, onSettled, forget
  };
}
export type ModelFlow = ReturnType<typeof createModelFlow>;
