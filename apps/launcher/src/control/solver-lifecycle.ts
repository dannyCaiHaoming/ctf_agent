/**
 * 解題生命週期狀態機（V23 §2、§3）：closure、檢查點、停滯、回合計數、context pressure 與停止時只寫一次的旗標，皆以此為唯一擁有者。
 * 全部同步、沒有佇列：每個方法在呼叫端目前所在的位置（佇列內或外）執行；停止子會話、SDK／資源等待與准入順序留在呼叫端。
 * 只往下認識派單狀態機；時間保留、模型呼叫紀錄等上層事實經建構時注入的同步函式，一律當下取值。
 */
import type { WorkbookSlot } from '../experience-store.js';
import type { ModelCallRecord, ModelReliabilityTracker } from '../model-reliability.js';
import { evaluateContextPressure, requestSaturated, resolveRequestKind, type ContextPressureDecisionFact } from '../model-reliability.js';
import type { StopReasonCode } from '../progress-ledger.js';
import type { RoundMode } from '../run-lifecycle.js';
import type { AuditLog } from './audit-log.js';
import type { ControlSettings } from './control-settings.js';
import type { DispatchState } from './dispatch-state.js';
import { familyFingerprint, localStopFor } from './execution-facts.js';
import { ControlDenied, SOLVER_CLOSURE_DENIAL, SOLVER_CLOSURE_DENIED } from './policy.js';
import type { Binding, ChallengeTimeReserve, ContextSnapshot, ControlOptions, Execution, ReasoningStepFact, Resource, SettledOutcome, SolverCadence, SolverCadenceView,
  SolverCheckpoint, SolverCheckpointReason, SolverCheckpointView, SolverClosure } from './types.js';

/** 停滯順序登記與判斷只需要的呼叫欄位；`outcomeOrder`、`outcomeRecorded`、`familyFingerprint` 寫回呼叫端的物件（既有快照形狀）。 */
export type StagnationCall = Pick<Resource, 'sessionID' | 'tool' | 'execution' | 'outcomeOrder' | 'outcomeRecorded' | 'familyFingerprint'>;
/** 判斷一次結算是否算實驗只需要的呼叫欄位。 */
export type ExperimentCall = Pick<Resource, 'tool' | 'execution' | 'challengeId' | 'outcome'>;
export interface SettledExperiment { challengeId: string; seq: number; outcomeFingerprint: string }
/** 超過 closure 後准入上限時，呼叫端停止子會話與寫 audit 所需的事實。 */
export interface ClosureCapExceeded { now: number; reason: string | undefined; closureCalls: number; closureElapsedMs: number | undefined; graceCalls: number | undefined; graceMs: number | undefined }

export interface SolverLifecycleDeps {
  /** 一律當下取值；建構 SolverLifecycle 時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  settings(): ControlSettings;
  audit: Pick<AuditLog, 'record'>;
  dispatch(): Pick<DispatchState, 'executionView' | 'turnExecution' | 'runningExecutionOf'>;
  /** 模型呼叫紀錄的唯讀查詢。 */
  models(): Pick<ModelReliabilityTracker, 'recordsForExecution' | 'confirmedCompactions'>;
  /** 本 run 是否已有停止原因。 */
  stopped(): boolean;
  rootSessionId(): string | undefined;
  /** 題目當下的時間保留事實；每次在原本的時機求值，不快取。 */
  timeReserve(challenge: string | undefined, now: number, expiresAt: number, run: string): ChallengeTimeReserve | undefined;
  /** V26.2 §2.3：首輪過半且無候選的唯讀判斷；未注入視為無法確認，投影省略該鍵。 */
  firstTurnHalfElapsedNoCandidate?(execution: Execution, now: number, expiresAt: number): boolean;
}

export class SolverLifecycle {
  constructor(private readonly deps: SolverLifecycleDeps) {}

  /** Keyed by execution ref (not session), so every new domain-solver dispatch starts in exploration. */
  private readonly solverClosures = new Map<string, SolverClosure>();
  /** V22 §3.2: keyed by execution ref like the closures, so a resumed session starts over; only used while a checkpoint trigger is configured. */
  private readonly solverCheckpoints = new Map<string, SolverCheckpoint>();
  /** V25 §3.1：以 execution ref 為鍵（續接即新 ref，從零起算）；與檢查點設定無關，因為節奏事實沒有停損語義。 */
  private readonly solverCadences = new Map<string, SolverCadence>();
  /** V22 §3.3: execution ref -> admitNo -> reasoning facts of its primary calls; empty unless a heavy step threshold is configured. */
  private readonly reasoningSteps = new Map<string, Map<number, ReasoningStepFact>>();
  /** V22 §3.3: record copies pushed by the tracker hook, which may run outside the state queue; drained only inside it. */
  private readonly recordUpdates: ModelCallRecord[] = [];
  /** V19 Batch 4a: declared model context limits keyed `${provider}/${model}`; empty when unconfigured. */
  private modelContextLimits = new Map<string, number>();
  /**
   * V19 Batch 4a: by execution ref, the evaluated decision fact or null (evaluated, not triggered).
   * Entries and contextPressureAudited are intentionally kept for the run (bounded by execution count) so replays
   * never re-evaluate or write a second `context.pressure` audit event.
   */
  private readonly executionContextPressure = new Map<string, ContextPressureDecisionFact | null>();
  private readonly contextPressureAudited = new Set<string>();
  /** V18 WP-P1: stop readiness state (analysis only since V21: it never decides whether the run ends). */
  private stopReadinessRecorded = false;
  private skipReviewWithActiveChannels = false;
  /** V21: settled experiments (設計 §3), appended once each by settleResource(); the round counters below only read them. */
  private readonly settledExperiments: Array<{ challengeId: string; seq: number; outcomeFingerprint: string }> = [];
  private readonly lifecycle: { hostRounds: number; noProgressRounds: number; roundBaseline: number; closingRoundUsed: boolean; lastStopReasonCode?: StopReasonCode; endReason?: string } =
    { hostRounds: 0, noProgressRounds: 0, roundBaseline: 0, closingRoundUsed: false };

  /** 建構參數驗證完成後由 facade 設定一次。 */
  setModelContextLimits(limits: Map<string, number>): void { this.modelContextLimits = limits; }
  // ---- closure ----

  /** The running domain-solver execution of this session, when it can enter closure at all. */
  private solverExecution(sessionID: string): Execution | undefined {
    if (!this.deps.settings().solverClosureConfigured()) return;
    return [...this.deps.dispatch().executionView.values()].find(e => e.childID === sessionID && e.role === 'domain-solver' && e.state === 'running');
  }
  private solverClosure(execution: Execution): SolverClosure {
    let closure = this.solverClosures.get(execution.ref);
    if (!closure) { closure = { state: 'exploration', closureCalls: 0, streak: 0, seenArtifactHashes: new Set(), nextOutcomeOrder: 0, evaluatedUpTo: 0, resetFloor: 0, settledOutcomes: new Map() }; this.solverClosures.set(execution.ref, closure); }
    return closure;
  }
  private enterSolverClosure(sessionID: string, execution: Execution, closure: SolverClosure, reason: string, detail: Record<string, unknown>, now: number = Date.now()): void {
    if (closure.state === 'closure') return;
    closure.state = 'closure'; closure.reason = reason; closure.enteredAt = now; closure.closureCalls = 0;
    this.deps.audit.record(sessionID, 'solver.closure', true, undefined, { challengeId: execution.challengeId, execution: execution.ref, ...detail });
  }
  /**
   * Time-reserve, turn wall-clock, then checkpoint wall-clock grace triggers against one `now`; shared by admit() and refreshSolverClosure() (V7 §4.2, V27 §3.3.1).
   * 檢查點牆鐘寬限從「已呈現」起算。`post_compaction` 的牆鐘只在 model.call 准入路徑判定（`allowPostCompactionGrace`）；工具入口與投影（refreshSolverClosure）一律不判定：
   * Pi 平行執行同批工具、先送完所有 `tool.before` 才執行，工具入口一收束，同批的 `recon.note` 就解除不了檢查點。延到下一次 model.call 時整批工具已結束，代價是最多多放行一批工具。
   */
  private evaluateTimedClosure(sessionID: string, execution: Execution, closure: SolverClosure, expiresAt: number, now: number, allowPostCompactionGrace = false): void {
    if (closure.state === 'exploration') {
      const tr = this.deps.timeReserve(execution.challengeId, now, expiresAt, execution.run);
      if (tr?.active) this.enterSolverClosure(sessionID, execution, closure, 'time_reserve', { trigger: 'time_reserve', remainingMs: tr.remainingMs, reserveMs: tr.effectiveReserveMs }, now);
    }
    const afterTurnMs = this.deps.options().budget.solverClosureAfterTurnMs;
    if (closure.state === 'exploration' && afterTurnMs !== undefined && typeof execution.dispatchedAt === 'number') {
      const turnElapsedMs = Math.max(0, now - execution.dispatchedAt);
      if (turnElapsedMs >= afterTurnMs)
        this.enterSolverClosure(sessionID, execution, closure, 'turn_wall_clock', { trigger: 'turn_wall_clock', turnElapsedMs, closureAfterTurnMs: afterTurnMs }, now);
    }
    const graceMs = this.deps.options().budget.solverCheckpointGraceMs, checkpoint = this.solverCheckpoints.get(execution.ref);
    if (closure.state !== 'exploration' || graceMs === undefined || !checkpoint?.due || !checkpoint.presented) return;
    if (checkpoint.due.reason === 'post_compaction' && !allowPostCompactionGrace) return;
    const graceElapsedMs = Math.max(0, now - checkpoint.presented.at);
    if (graceElapsedMs >= graceMs)
      this.enterSolverClosure(sessionID, execution, closure, 'checkpoint_grace_exhausted', { trigger: 'checkpoint_grace_exhausted', checkpointReason: checkpoint.due.reason,
        primaryCalls: this.deps.models().recordsForExecution(execution.ref).filter(r => r.requestKind === 'primary').length, graceMs, graceElapsedMs }, now);
  }
  /**
   * Time-reserve trigger (M5), turn wall-clock trigger (V6 §2.1.2), then checkpoint wall-clock grace, all against one `now`; returns the execution's current
   * phase (one-way closure). The wall-clock trigger needs a numeric dispatchedAt, so a hand-built execution without it never enters turn_wall_clock.
   * 呼叫端是工具入口與投影，所以刻意沿用 `allowPostCompactionGrace` 的預設 false（原因見 evaluateTimedClosure）；其他檢查點原因與另兩個時間觸發在這裡即時收束。
   */
  private refreshSolverClosure(binding: Binding, now: number = Date.now()): SolverClosure | undefined {
    if (binding.role !== 'domain-solver') return;
    const execution = this.solverExecution(binding.sessionID);
    if (!execution) return;
    const closure = this.solverClosure(execution);
    this.evaluateTimedClosure(binding.sessionID, execution, closure, binding.expiresAt, now);
    return closure;
  }
  /** tool 入口：刷新時間觸發與檢查點，closure 中的新探索工具一律拒絕。 */
  checkSolverClosure(binding: Binding, name: string): void {
    const now = Date.now(), closure = this.refreshSolverClosure(binding, now);
    this.evaluateSolverCheckpoint(binding, now);
    if (closure?.state === 'closure' && SOLVER_CLOSURE_DENIED.includes(name)) throw new ControlDenied(SOLVER_CLOSURE_DENIAL);
  }
  /**
   * V12-2: the post-closure admission of one model call, judged on the phase that already held before it. Within the limits the call is counted
   * and undefined is returned; beyond them nothing changes and the caller stops the child.
   * V27 §3.3.2：壓縮呼叫不是交還步驟，不消耗也不觸發次數上限；`solverClosureGraceMs` 仍適用，否則收束期可被壓縮無限延長。
   */
  countClosureCall(ref: string, compaction = false): ClosureCapExceeded | undefined {
    const closure = this.solverClosures.get(ref);
    if (closure?.state !== 'closure') return;
    const { solverClosureGraceCalls: graceCalls, solverClosureGraceMs: graceMs } = this.deps.options().budget;
    const now = Date.now(), closureElapsedMs = closure.enteredAt === undefined ? undefined : Math.max(0, now - closure.enteredAt);
    const callsExceeded = !compaction && graceCalls !== undefined && closure.closureCalls >= graceCalls;
    const msExceeded = graceMs !== undefined && closureElapsedMs !== undefined && closureElapsedMs >= graceMs;
    if (!callsExceeded && !msExceeded) { if (!compaction) closure.closureCalls += 1; return; }
    return { now, reason: closure.reason, closureCalls: closure.closureCalls, closureElapsedMs, graceCalls, graceMs };
  }
  /** model.call 准入中由模型呼叫本身觸發的 closure；呼叫端已確認是 domain-solver 的本回合並計入本次呼叫（壓縮除外）。 */
  evaluateAdmissionTriggers(binding: Binding, turn: Execution, body: Record<string, unknown>): void {
    const { solverClosureReserveMs, solverClosureAfterTurnMs, solverClosureAfterModelCalls: afterCalls, solverCheckpointGraceMs } = this.deps.options().budget;
    // V27 §3.3.1：任一觸發鍵存在才建立 closure 狀態。以同一 `now` 依序判定 time_reserve、turn_wall_clock、檢查點牆鐘寬限（含 post_compaction）、turn_model_calls，再判定 context_pressure；
    // 先成立者保留自己的原因。都不拒絕這次已准入的呼叫，也不扣寬限；時間判定與 refreshSolverClosure 共用。
    if (solverClosureReserveMs !== undefined || solverClosureAfterTurnMs !== undefined || afterCalls !== undefined || solverCheckpointGraceMs !== undefined) {
      const now = Date.now(), closure = this.solverClosure(turn);
      this.evaluateTimedClosure(binding.sessionID, turn, closure, binding.expiresAt, now, true);
      // V27 §3.3.2：壓縮呼叫沒有計入本回合次數，也就不能觸發次數 closure；時間觸發照常判定。
      if (closure.state === 'exploration' && afterCalls !== undefined && resolveRequestKind(body.requestKind) !== 'compaction' && (turn.modelCalls ?? 0) >= afterCalls)
        this.enterSolverClosure(binding.sessionID, turn, closure, 'turn_model_calls', { trigger: 'turn_model_calls', modelCalls: turn.modelCalls, closureAfterModelCalls: afterCalls }, now);
    }
    // V20 §4.4: a primary request whose engine `maxTokens` is already at or below the floor can only produce truncated output. The call itself is
    // admitted as before (an in-flight call is never interrupted); the domain-solver enters the existing one-way closure, so its next steps are
    // the closure hand-back. Judged last, so an earlier trigger keeps its own reason. Compaction requests carry their own limit and never count.
    const minOutput = this.deps.options().budget.contextClosureMinOutputTokens;
    if (minOutput !== undefined && resolveRequestKind(body.requestKind) === 'primary' && requestSaturated(body, minOutput))
      this.enterSolverClosure(binding.sessionID, turn, this.solverClosure(turn), 'context_pressure', { trigger: 'context_pressure', engineMaxTokens: body.engineMaxTokens, contextClosureMinOutputTokens: minOutput });
  }
  // ---- 停滯 ----

  /** V14: gives a domain-solver http.request/job.run its place in the stagnation order, at registration and inside the state queue. */
  registerOutcomeOrder(resource: StagnationCall, args: Record<string, unknown> = {}): void {
    if (this.deps.options().budget.solverStagnationThreshold === undefined || (resource.tool !== 'http.request' && resource.tool !== 'job.run') || !resource.execution) return;
    const execution = this.deps.dispatch().executionView.get(resource.execution);
    if (execution?.role !== 'domain-solver') return;
    resource.outcomeOrder = ++this.solverClosure(execution).nextOutcomeOrder;
    resource.outcomeRecorded = false;
    // V18: the family is fixed at registration by the host, so a call's later outcome never changes which family it belongs to.
    if (this.deps.options().budget.stagnationMode === 'family_and_outcome') resource.familyFingerprint = familyFingerprint(resource.tool, args);
  }
  /**
   * Stagnation trigger (M5): consecutive identical (tool, outcomeFingerprint) results of http.request/job.run in one execution, judged in
   * registration order (V14). Idempotent per call for this bookkeeping only: settleResource() itself still accepts a late cleanup confirmation.
   */
  recordStagnationOutcome(resource: StagnationCall, outcome: SettledOutcome): void {
    if (resource.outcomeOrder === undefined || resource.outcomeRecorded) return;
    resource.outcomeRecorded = true;
    const execution = this.deps.dispatch().executionView.get(resource.execution!);
    if (execution?.state !== 'running') return; // An ended execution has no streak left to judge.
    const closure = this.solverClosure(execution);
    if (closure.state !== 'exploration' || resource.outcomeOrder <= closure.resetFloor) return;
    closure.settledOutcomes.set(resource.outcomeOrder, outcome);
    this.advanceStagnation(resource.sessionID, execution, closure);
  }
  /** Consumes the gap-free run of settled outcomes after `evaluatedUpTo`; an earlier call still in flight holds back the later ones. */
  private advanceStagnation(sessionID: string, execution: Execution, closure: SolverClosure): void {
    const threshold = this.deps.options().budget.solverStagnationThreshold!;
    for (let next; (next = closure.settledOutcomes.get(closure.evaluatedUpTo + 1)) !== undefined;) {
      closure.settledOutcomes.delete(++closure.evaluatedUpTo);
      if (next.kind === 'break') { closure.streak = 0; closure.lastOutcomeKey = undefined; continue; }
      // V18: with family_and_outcome the streak key also carries the host call-family hash; otherwise the existing tool:outcome key.
      const key = next.family !== undefined ? `${next.tool}:${next.family}:${next.fingerprint}` : `${next.tool}:${next.fingerprint}`;
      closure.streak = closure.lastOutcomeKey === key ? closure.streak + 1 : 1;
      closure.lastOutcomeKey = key;
      if (closure.streak < threshold) continue;
      this.enterSolverClosure(sessionID, execution, closure, 'stagnation',
        { trigger: 'stagnation', streak: closure.streak, threshold, tool: next.tool, outcomeFingerprint: next.fingerprint,
          ...(next.family !== undefined ? { stagnationMode: 'family_and_outcome', familyFingerprint: next.family } : {}) });
      closure.settledOutcomes.clear();
      return;
    }
  }
  /** A workbook entry or a newly hashed publication breaks the streak while still exploring; closure lasts until this execution hands back. */
  resetSolverStreak(sessionID: string, artifactSha256?: string): void {
    const execution = this.solverExecution(sessionID);
    if (!execution) return;
    const closure = this.solverClosure(execution);
    if (artifactSha256 !== undefined) {
      if (closure.seenArtifactHashes.has(artifactSha256)) return;
      closure.seenArtifactHashes.add(artifactSha256);
    }
    if (closure.state !== 'exploration') return;
    closure.streak = 0; closure.lastOutcomeKey = undefined;
    // V14: calls registered before this progress, in flight or already settled, belong to the streak it broke.
    closure.resetFloor = closure.nextOutcomeOrder;
    closure.evaluatedUpTo = Math.max(closure.evaluatedUpTo, closure.resetFloor);
    for (const order of closure.settledOutcomes.keys()) if (order <= closure.resetFloor) closure.settledOutcomes.delete(order);
  }
  /** 已取消或結束的 execution 不再判斷停滯：丟掉尚未評估的結果。 */
  discardOutcomes(execution: Execution): void { this.solverClosures.get(execution.ref)?.settledOutcomes.clear(); }
  // ---- 檢查點與推理步驟 ----

  /** 首次使用時建立；非 domain-solver 或未知的 ref 沒有節奏計數。 */
  private cadenceFor(ref: string): SolverCadence | undefined {
    if (this.deps.dispatch().executionView.get(ref)?.role !== 'domain-solver') return undefined;
    let cadence = this.solverCadences.get(ref);
    if (!cadence) { cadence = { hasWorkbookWrite: false, experimentsSinceWorkbook: 0, hasHypothesisWrite: false, experimentsSinceHypothesis: 0 }; this.solverCadences.set(ref, cadence); }
    return cadence;
  }

  /** Checkpoint state of a domain-solver execution, created on first use; undefined for other roles or without a configured trigger. */
  private checkpointFor(ref: string): SolverCheckpoint | undefined {
    if (!this.deps.settings().solverCheckpointConfigured() || this.deps.dispatch().executionView.get(ref)?.role !== 'domain-solver') return undefined;
    let checkpoint = this.solverCheckpoints.get(ref);
    if (!checkpoint) { checkpoint = { graceCallsUsed: 0, lastEvaluatedCompactions: 0 }; this.solverCheckpoints.set(ref, checkpoint); }
    return checkpoint;
  }
  private confirmedHeavySteps(ref: string): ReasoningStepFact[] { return [...this.reasoningSteps.get(ref)?.values() ?? []].filter(s => s.eventRecorded); }
  /** tracker hook 可能在佇列外執行，只能排入；套用一律在 drainRecordUpdates。 */
  queueRecordUpdate(record: ModelCallRecord): void { this.recordUpdates.push(record); }
  /**
   * V22 §3.3: applies the queued record copies. Runs at the start of every state-queue task and before reads inside one, never from the tracker hook.
   * All copies are applied before any event is written, so usage and settlement that arrived together give one event with the right trigger.
   */
  drainRecordUpdates(): void {
    if (!this.recordUpdates.length) return;
    const latest = new Map<number, ModelCallRecord>();
    for (const r of this.recordUpdates.splice(0)) latest.set(r.admitNo, r); // Each copy is a full snapshot, so the last one per call wins.
    for (const r of latest.values()) this.noteReasoningStep(r);
  }
  private noteReasoningStep(r: ModelCallRecord): void {
    const ref = r.executionRef!, { heavyReasoningStepMs: thresholdMs, heavyReasoningStepTokens: thresholdTokens } = this.deps.options().budget;
    const steps = this.reasoningSteps.get(ref) ?? new Map<number, ReasoningStepFact>();
    this.reasoningSteps.set(ref, steps);
    const settled = r.outcome !== null, durationMs = r.durationMs ?? undefined;
    const reasoningTokens = r.observedUsage.availability === 'reported' ? r.observedUsage.reasoning ?? undefined : undefined;
    // A settled call without any reasoning activity reasoned for 0 ms, unless its usage shows reasoning the host never saw streaming: then the time is unknown.
    const reasoningDurationMs = r.reasoningDurationMs ?? (settled && r.reasoningFirstAt === undefined && !(reasoningTokens !== undefined && reasoningTokens > 0) ? 0 : undefined);
    const reaches = (value: number | undefined, threshold: number | undefined) => threshold === undefined ? false : value === undefined ? undefined : value >= threshold;
    const overMs = reaches(reasoningDurationMs, thresholdMs), overTokens = reaches(reasoningTokens, thresholdTokens);
    const heavy = overMs || overTokens ? true : settled && overMs === false && overTokens === false ? false : undefined;
    const step: ReasoningStepFact = { settled, ...(durationMs !== undefined ? { durationMs } : {}), ...(reasoningDurationMs !== undefined ? { reasoningDurationMs } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}), heavy, eventRecorded: steps.get(r.admitNo)?.eventRecorded ?? false };
    steps.set(r.admitNo, step);
    const execution = this.deps.dispatch().executionView.get(ref);
    // An ended execution was already handed back: late evidence completes the step facts but raises nothing and changes no conclusion.
    if (!heavy || step.eventRecorded || execution?.state !== 'running') return;
    step.eventRecorded = true;
    this.deps.audit.record(r.sessionID, 'model.heavy_reasoning', true, undefined, { ...(execution.challengeId !== undefined ? { challengeId: execution.challengeId } : {}), execution: ref, role: r.role,
      admitNo: r.admitNo, trigger: overMs && overTokens ? 'both' : overTokens ? 'tokens' : 'duration', ...(durationMs !== undefined ? { durationMs } : {}),
      ...(reasoningDurationMs !== undefined ? { reasoningDurationMs } : {}), ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(r.observedUsage.availability === 'reported' && r.observedUsage.output !== null ? { outputTokens: r.observedUsage.output } : {}),
      ...(thresholdMs !== undefined ? { thresholdMs } : {}), ...(thresholdTokens !== undefined ? { thresholdTokens } : {}) });
  }
  /**
   * Host counts of one execution shared by its cadence and its checkpoint. Only primary calls bound to it count; compactions need confirmed success.
   * 這些鍵會經 checkpointFacts 展開進審計，所以假設節奏（V26）只在 cadenceView 另取，不加在這裡。
   */
  private cadenceFacts(execution: Execution) {
    const primary = this.deps.models().recordsForExecution(execution.ref).filter(r => r.requestKind === 'primary').map(r => r.admitNo);
    const compactions = this.deps.models().confirmedCompactions(execution.ref), lastCompaction = compactions.at(-1) ?? 0;
    return { primary, compactions: compactions.length, primaryCallsSinceCompaction: primary.filter(n => n > lastCompaction).length,
      experimentsSinceWorkbook: this.cadenceFor(execution.ref)?.experimentsSinceWorkbook ?? 0 };
  }
  /** 欄位集合即 `solver.checkpoint` 審計 detail 的來源（`primary` 以外全部展開），內部旗標不得加進來。 */
  private checkpointFacts(execution: Execution) {
    const heavy = this.confirmedHeavySteps(execution.ref);
    return { ...this.cadenceFacts(execution), heavyReasoningSteps: heavy.length, heavyReasoningTotalMs: heavy.reduce((sum, s) => sum + (s.durationMs ?? 0), 0) };
  }
  /**
   * V22 §3.2: judges the checkpoint of the session's running domain-solver execution. While one is `due` it keeps the first reason in priority
   * order; only `post_compaction` can be satisfied by a workbook write, after which the triggers are judged again.
   * Runs inside the state queue only. Undefined when nothing is configured, no execution is running, or it is already in closure.
   * `admitting` is the call being admitted right now: it cannot have reasoning evidence yet, so the streak is judged on the calls before it.
   */
  private evaluateSolverCheckpoint(binding: Binding, now: number, admitting?: number): { execution: Execution; checkpoint: SolverCheckpoint } | undefined {
    if (binding.role !== 'domain-solver' || !this.deps.settings().solverCheckpointConfigured()) return undefined;
    const execution = this.deps.dispatch().turnExecution(binding), checkpoint = execution ? this.checkpointFor(execution.ref) : undefined;
    if (!execution || !checkpoint || this.solverClosures.get(execution.ref)?.state === 'closure') return undefined;
    this.drainRecordUpdates();
    const budget = this.deps.options().budget, facts = this.checkpointFacts(execution), cadence = this.cadenceFor(execution.ref);
    const newCompaction = facts.compactions > checkpoint.lastEvaluatedCompactions;
    checkpoint.lastEvaluatedCompactions = facts.compactions;
    if (checkpoint.due) return { execution, checkpoint };
    const turnElapsedMs = typeof execution.dispatchedAt === 'number' ? Math.max(0, now - execution.dispatchedAt) : undefined;
    const reached = (value: number | undefined, limit: number | undefined) => value !== undefined && limit !== undefined && value >= limit;
    const steps = this.reasoningSteps.get(execution.ref), ended = facts.primary.filter(n => n !== admitting).reverse();
    const firstOther = ended.findIndex(n => steps?.get(n)?.heavy !== true), streak = firstOther < 0 ? ended.length : firstOther;
    const reason: SolverCheckpointReason | undefined = reached(turnElapsedMs, budget.solverCheckpointAfterTurnMs) ? 'turn_wall_clock'
      : reached(facts.primary.length, budget.solverCheckpointAfterModelCalls) ? 'turn_model_calls'
      : budget.solverCheckpointOnCompactionWithoutWorkbook === true && newCompaction && this.deps.settings().contextSettings().workbook
        && (!(cadence?.hasWorkbookWrite ?? false) || facts.experimentsSinceWorkbook >= 1) ? 'post_compaction'
      : reached(streak, budget.solverCheckpointHeavyReasoningStreak) ? 'heavy_reasoning_streak'
      : reached(facts.heavyReasoningTotalMs, budget.solverCheckpointHeavyReasoningTotalMs) ? 'heavy_reasoning_total_ms' : undefined;
    if (reason) {
      checkpoint.due = { reason, triggeredAt: now };
      checkpoint.satisfied = undefined; // 新的 due 取代舊的已解除事實。
      const { primary, ...counts } = facts;
      this.deps.audit.record(binding.sessionID, 'solver.checkpoint', true, undefined, { challengeId: execution.challengeId, execution: execution.ref, reason, primaryCalls: primary.length, ...counts,
        ...(turnElapsedMs !== undefined ? { turnElapsedMs } : {}) });
    }
    return { execution, checkpoint };
  }
  /**
   * V22 §3.2: checkpoint part of a model.call admission, after the tracker counted the call. The first primary request that carries the due
   * checkpoint makes it presented and costs no grace. Each later primary uses one grace call; the first one beyond the grace enters the one-way
   * closure, and like any call that crosses a trigger it stays admitted and is not counted as a closure call. A compaction request never presents
   * the checkpoint even when it consumed the delivery: the full projection after it carries the checkpoint again.
   * 牆鐘寬限（solverCheckpointGraceMs）與次數寬限先到者生效。
   */
  admitSolverCheckpoint(binding: Binding, admitNo: number, requestKind: unknown, deliveries: ReadonlyArray<Record<string, unknown>>, now: number): void {
    const evaluated = this.evaluateSolverCheckpoint(binding, now, admitNo);
    if (!evaluated?.checkpoint.due || resolveRequestKind(requestKind) !== 'primary') return;
    const { execution, checkpoint } = evaluated, { reason } = evaluated.checkpoint.due;
    if (!checkpoint.presented) {
      const carried = deliveries.some(d => { const c = d.checkpoint as { due?: unknown; reason?: unknown; executionRef?: unknown } | undefined;
        return c?.due === true && c.reason === reason && c.executionRef === execution.ref; });
      if (!carried) return;
      checkpoint.presented = { admitNo, at: now, reason };
      this.deps.audit.record(binding.sessionID, 'solver.checkpoint.presented', true, undefined, { challengeId: execution.challengeId, execution: execution.ref, admitNo, reason });
      return;
    }
    const { solverCheckpointGraceCalls: graceCalls, solverCheckpointGraceMs: graceMs } = this.deps.options().budget;
    // 牆鐘兜底：admit() 與本次呼叫之間時鐘可能跨界。只設 graceMs 也要生效，所以放在 graceCalls 的提前返回之前。
    if (graceMs !== undefined && Math.max(0, now - checkpoint.presented.at) >= graceMs) {
      this.evaluateTimedClosure(binding.sessionID, execution, this.solverClosure(execution), binding.expiresAt, now, true);
      return;
    }
    if (graceCalls === undefined) return;
    if (checkpoint.graceCallsUsed < graceCalls) { checkpoint.graceCallsUsed++; return; }
    const closure = this.solverClosure(execution);
    this.evaluateTimedClosure(binding.sessionID, execution, closure, binding.expiresAt, now); // A timed trigger that also holds keeps its own reason.
    this.enterSolverClosure(binding.sessionID, execution, closure, 'checkpoint_grace_exhausted', { trigger: 'checkpoint_grace_exhausted', checkpointReason: reason,
      primaryCalls: this.checkpointFacts(execution).primary.length, graceCalls }, now);
  }
  /**
   * 成功的 workbook 寫入：之後的實驗才算「未寫入」，待落盤的 `post_compaction` 檢查點也隨之解除。
   * `slot` 必填，漏傳會讓假設節奏悄悄失準；只有 hypotheses 槽位（任何狀態或修訂）重置假設節奏。
   */
  noteWorkbookWrite(ref: string, slot: WorkbookSlot): void {
    const cadence = this.cadenceFor(ref);
    if (!cadence) return;
    cadence.hasWorkbookWrite = true; cadence.experimentsSinceWorkbook = 0;
    if (slot === 'hypotheses') { cadence.hasHypothesisWrite = true; cadence.experimentsSinceHypothesis = 0; }
    this.satisfyCompactionCheckpoint(ref, slot);
  }
  /**
   * `post_compaction` 只是要求落盤的提醒，寫入即可解除；其餘原因不可逆。closure 單向，已結束的 execution 的交回事實不得改寫。
   * 只讀既有狀態（不經 checkpointFor），查詢本身不建立檢查點；`lastEvaluatedCompactions` 保留，同一次壓縮不再觸發。
   */
  private satisfyCompactionCheckpoint(ref: string, slot: WorkbookSlot): void {
    const execution = this.deps.dispatch().executionView.get(ref), checkpoint = this.solverCheckpoints.get(ref);
    if (execution?.state !== 'running' || this.solverClosures.get(ref)?.state === 'closure' || checkpoint?.due?.reason !== 'post_compaction') return;
    const { reason } = checkpoint.due, wasPresented = checkpoint.presented !== undefined, { graceCallsUsed } = checkpoint;
    checkpoint.due = undefined; checkpoint.presented = undefined; checkpoint.graceCallsUsed = 0;
    checkpoint.satisfied = { reason, at: Date.now() };
    this.deps.audit.record(execution.childID ?? execution.parent, 'solver.checkpoint.satisfied', true, undefined,
      { ...(execution.challengeId !== undefined ? { challengeId: execution.challengeId } : {}), execution: execution.ref, reason, slot, wasPresented, graceCallsUsed });
  }
  /**
   * 交還時的宿主事實；讀取前呼叫端須先 drainRecordUpdates。純讀：不經 cadenceFor，以免查詢本身建立節奏狀態；假設兩欄只給 domain-solver。
   * `checkpointReason`：目前的 `due`；否則是已解除、其後沒有實驗且未進 closure 的 `post_compaction`（軟交接事實不因落盤而消失）。
   */
  handoverFacts(ref: string): { checkpointReason: SolverCheckpointReason | undefined; heavyReasoningSteps: number; experimentsSinceHypothesis?: number; hypothesisWritten?: boolean } {
    const cadence = this.solverCadences.get(ref), solver = this.deps.dispatch().executionView.get(ref)?.role === 'domain-solver';
    const checkpoint = this.solverCheckpoints.get(ref);
    const satisfied = checkpoint?.satisfied?.reason === 'post_compaction' && this.solverClosures.get(ref)?.state !== 'closure';
    return { checkpointReason: checkpoint?.due?.reason ?? (satisfied ? 'post_compaction' : undefined), heavyReasoningSteps: this.confirmedHeavySteps(ref).length,
      ...(solver ? { experimentsSinceHypothesis: cadence?.experimentsSinceHypothesis ?? 0, hypothesisWritten: cadence?.hasHypothesisWrite ?? false } : {}) };
  }
  /** V22 §3.2: refreshes the timed closure, then the checkpoint, inside the state queue and returns plain values for one projection. */
  contextSnapshot(binding: Binding): ContextSnapshot {
    const now = Date.now(), solver = this.refreshSolverClosure(binding, now), evaluated = this.evaluateSolverCheckpoint(binding, now);
    const turn = this.deps.dispatch().turnExecution(binding), running = this.deps.dispatch().runningExecutionOf(binding.sessionID);
    return {
      now, localStop: (running ? localStopFor(running)?.reason : undefined) ?? null,
      turn: turn ? { ...(turn.dispatchedAt !== undefined ? { dispatchedAt: turn.dispatchedAt } : {}), modelCalls: turn.modelCalls ?? 0 } : null,
      closure: solver ? { state: solver.state, reason: solver.reason ?? null } : null,
      ...(evaluated?.checkpoint.due ? { checkpoint: { executionRef: evaluated.execution.ref, view: this.checkpointView(evaluated.execution, evaluated.checkpoint, evaluated.checkpoint.due.reason, now) } } : {}),
      // V25 §3.1：綁定與 execution 的角色都須相符；沒有唯一 execution 時省略，不猜。
      ...(turn && binding.role === 'domain-solver' && turn.role === binding.role ? { cadence: this.cadenceView(turn, now) } : {})
    };
  }
  private cadenceView(execution: Execution, now: number): SolverCadenceView {
    const facts = this.cadenceFacts(execution), cadence = this.cadenceFor(execution.ref);
    return { experiments_since_workbook: facts.experimentsSinceWorkbook, compactions: facts.compactions, calls_since_compaction: facts.primaryCallsSinceCompaction,
      experiments_since_hypothesis: cadence?.experimentsSinceHypothesis ?? 0, hypothesis_written: cadence?.hasHypothesisWrite ?? false,
      ...(this.deps.firstTurnHalfElapsedNoCandidate?.(execution, now, this.deps.options().expiresAt) === true ? { first_turn_half_elapsed_no_candidate: true as const } : {}) };
  }
  private checkpointView(execution: Execution, checkpoint: SolverCheckpoint, reason: SolverCheckpointReason, now: number): SolverCheckpointView {
    const facts = this.checkpointFacts(execution), { solverCheckpointGraceCalls: graceCalls, solverCheckpointGraceMs: graceMs } = this.deps.options().budget;
    // 取整分鐘（同 budget.remaining_min）：逐毫秒的值會讓每次投影都變，delta 去重失效。未呈現時寬限尚未起算。
    const presentedMs = checkpoint.presented ? Math.max(0, now - checkpoint.presented.at) : 0;
    return { due: true, reason, primary_calls: facts.primary.length, calls_since_compaction: facts.primaryCallsSinceCompaction, compactions: facts.compactions,
      experiments_since_workbook: facts.experimentsSinceWorkbook, ...(graceCalls !== undefined ? { grace_calls_remaining: Math.max(0, graceCalls - checkpoint.graceCallsUsed) } : {}),
      ...(graceMs !== undefined ? { grace_remaining_min: Math.floor(Math.max(0, graceMs - presentedMs) / 60_000) } : {}),
      heavy_reasoning_steps: facts.heavyReasoningSteps, heavy_reasoning_total_ms: facts.heavyReasoningTotalMs };
  }
  // ---- context pressure ----

  /**
   * V19 Batch 4a: the one evaluation/audit entry for a terminal execution, idempotent per execution ref.
   * Cached null means evaluated without a trigger; a running execution (e.g. sync promotion) is not evaluated or cached.
   * No audit is written once the run has a stopReason. The ratio trigger has no result condition, so a long-session
   * cached prefix may trigger once at hand-back (at most one audit per execution, advisory only).
   */
  recordExecutionContextPressure(e: Execution): ContextPressureDecisionFact | undefined {
    if (!this.deps.settings().contextPressureConfigured()) return undefined;
    if (this.executionContextPressure.has(e.ref)) return this.executionContextPressure.get(e.ref) ?? undefined;
    if ((e.state !== 'completed' && e.state !== 'failed' && e.state !== 'cancelled') || this.deps.stopped()) return undefined;
    const result = evaluateContextPressure(this.deps.models().recordsForExecution(e.ref, e.childID), this.modelContextLimits,
      { warnRatio: this.deps.options().budget.contextPressureWarnRatio, minMaxTokens: this.deps.options().budget.contextPressureMinMaxTokens });
    this.executionContextPressure.set(e.ref, result?.decision ?? null);
    if (result && !this.contextPressureAudited.has(e.ref)) {
      this.contextPressureAudited.add(e.ref);
      this.deps.audit.record(e.childID ?? e.parent, 'context.pressure', true, undefined, { execution: e.ref, admitNo: result.admitNo, trigger: result.trigger,
        promptTokens: result.promptTokens, contextLimit: result.contextLimit, ratio: result.ratio, effectiveMaxTokens: result.effectiveMaxTokens, lengthCalls: result.lengthCalls });
    }
    return result?.decision;
  }
  /** Pure read of the cached evaluation; undefined when not evaluated or not triggered. */
  contextPressureOf(ref: string): ContextPressureDecisionFact | undefined { return this.executionContextPressure.get(ref) ?? undefined; }
  // ---- 已結算實驗與回合 ----

  /**
   * V21: counts one settled experiment (設計 §3「已結算實驗」). Called from settleResource() only for the settle that is counted in the telemetry
   * (`!hadCleanupUnknown`), so a late cleanup confirmation or a repeated settle never counts twice. The role comes from the host execution record,
   * never from the call: only domain-solver, recon and verifier executions run experiments. Admission refusals, connection failures,
   * cancellations and `cleanup_unknown` are not experiments. `batchHopStarted` holds, per http.batch item, whether an HTTP attempt was started.
   */
  noteSettledExperiment(resource: ExperimentCall, result: string, jobTerminalConfirmed: boolean, seq: number, outcomeFingerprint: string, batchHopStarted?: readonly boolean[]): void {
    const role = resource.execution ? this.deps.dispatch().executionView.get(resource.execution)?.role : undefined;
    if (!resource.challengeId || (role !== 'domain-solver' && role !== 'recon' && role !== 'verifier')) return;
    // http.batch: each item is an HTTP status (number) or an error code. A status always shows an attempt; `timeout` alone does not, because the shared
    // deadline also ends items that never left DNS (V27 §3.3.5), so it counts only with the host's own started fact. Refusals and connection failures do not.
    const batchItems = resource.tool === 'http.batch' && Array.isArray(resource.outcome?.results) ? resource.outcome.results as unknown[] : [];
    const experiment = resource.tool === 'http.request' ? result === 'completed' || result === 'timeout'
      : resource.tool === 'http.batch' ? (result === 'completed' || result === 'timeout') && batchItems.some((item, i) => typeof item === 'number' || (item === 'timeout' && batchHopStarted?.[i] === true))
      : resource.tool === 'job.run' ? jobTerminalConfirmed && result !== 'cancelled' && result !== 'failed_to_start' && result !== 'cleanup_unknown' : false;
    if (!experiment) return;
    this.settledExperiments.push({ challengeId: resource.challengeId, seq, outcomeFingerprint });
    const ref = resource.execution, cadence = ref ? this.cadenceFor(ref) : undefined;
    if (!ref || !cadence) return;
    cadence.experimentsSinceWorkbook++; cadence.experimentsSinceHypothesis++;
    // 解除後做過實驗，舊的已解除事實不得再代表交回狀態，之後再寫工作簿也不恢復；已結束的 execution 不因晚到的結算改寫交回事實。
    const checkpoint = this.solverCheckpoints.get(ref);
    if (checkpoint && this.deps.dispatch().executionView.get(ref)?.state === 'running') checkpoint.satisfied = undefined;
  }
  experimentsSince(challenge: string, seq: number): number { return this.settledExperiments.filter(e => e.challengeId === challenge && e.seq > seq).length; }
  /** 結算上一回合：有新結算的實驗就把無進展計數歸零，否則加一。每次回合結束只呼叫一次，在判斷是否開新回合之前。 */
  settleRound(): { experiments: SettledExperiment[]; noProgressRounds: number; closingRoundUsed: boolean } {
    const lc = this.lifecycle;
    const experiments = this.settledExperiments.slice(lc.roundBaseline);
    lc.roundBaseline = this.settledExperiments.length;
    lc.noProgressRounds = experiments.length > 0 ? 0 : lc.noProgressRounds + 1;
    return { experiments, noProgressRounds: lc.noProgressRounds, closingRoundUsed: lc.closingRoundUsed };
  }
  /** 已決定開新回合才遞增；回傳回合序號。 */
  openRound(mode: RoundMode): number {
    const lc = this.lifecycle;
    lc.hostRounds++;
    if (mode === 'closing') lc.closingRoundUsed = true;
    return lc.hostRounds;
  }
  /**
   * V21 (設計 §6): exactly one `run.end` per run. The launcher calls it with the decision's reason at a round-based end, and once more on the common path
   * after the main loop with the final stop reason; the first call wins, so the other paths (deadline, budget, cancel, model failure, error) need no
   * bookkeeping of their own.
   */
  recordRunEnd(endReason: string, now: number): void {
    const lc = this.lifecycle;
    if (lc.endReason !== undefined) return;
    lc.endReason = endReason;
    this.deps.audit.record(this.deps.rootSessionId() ?? '', 'run.end', true, undefined, { endReason, rounds: lc.hostRounds, remainingMs: Math.max(0, this.deps.options().expiresAt - now), noProgressRounds: lc.noProgressRounds,
      experiments: this.settledExperiments.length, ...(lc.lastStopReasonCode !== undefined ? { lastStopReasonCode: lc.lastStopReasonCode } : {}) });
  }
  /** V21: the lifecycle facts of `state/run.json`; `endReason` is null only before the run ended. */
  lifecycleSnapshot(): { endReason: string | null; hostRounds: number } { return { endReason: this.lifecycle.endReason ?? null, hostRounds: this.lifecycle.hostRounds }; }
  setLastStopReasonCode(code: StopReasonCode): void { this.lifecycle.lastStopReasonCode = code; }
  /** 認領本 run 唯一一次的 `stop.readiness`；先認領再組內容，重複呼叫得到 false。 */
  claimStopReadiness(): boolean {
    if (this.stopReadinessRecorded) return false;
    this.stopReadinessRecorded = true;
    return true;
  }
  markSkipReviewWithActiveChannels(): void { this.skipReviewWithActiveChannels = true; }
  get skipReviewUsedWithActiveChannels(): boolean { return this.skipReviewWithActiveChannels; }
}
