import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StagnationCall } from '../../apps/launcher/src/control/solver-lifecycle.js';
import { computeTimeReserve } from '../../apps/launcher/src/control/time-reserve.js';
import type { Binding, ChallengeTimeReserve, ControlOptions, Execution, Role, SolverCheckpoint, SolverCheckpointReason } from '../../apps/launcher/src/control/types.js';
import type { ModelCallRecord } from '../../apps/launcher/src/model-reliability.js';
import { completionText, syncText } from '../../apps/pi-extension/src/display.js';
import { createStateMachineScenario } from './helpers/state-machine-fixture.js';

// V23：SolverLifecycle 只搭真的 DispatchState，不需要 ControlService 或 SDK client。
const T0 = 1_000_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

const reserve = (active: boolean): ChallengeTimeReserve => ({ active, mode: 'full', effectiveReserveMs: 500, fullReserveMs: 500, remainingMs: 400, remainingBeforeReserveMs: 0, remainingBeforeReserveMin: 0 });

function setup(budget: Partial<ControlOptions['budget']> = {}) {
  const world = { reserveActive: false, stopped: false, primary: [] as ModelCallRecord[], compactions: [] as number[] };
  const scenario = createStateMachineScenario({
    t0: T0, budget,
    models: () => ({ recordsForExecution: () => world.primary, confirmedCompactions: () => world.compactions }),
    stopped: () => world.stopped,
    timeReserve: () => reserve(world.reserveActive),
    telemetryOf: () => { throw new Error('unused'); }
  });
  const { solver, dispatch, options, log, events } = scenario;
  /** 直接開一個 running 的子 execution（含子會話綁定）。 */
  const child = (sessionID = 's1', role: Role = 'domain-solver') => scenario.openChild(sessionID, role);
  const closureOf = (binding: Binding) => solver.contextSnapshot(binding).closure;
  return { solver, dispatch, options, world, log, child, events, closureOf };
}

const record = (over: Partial<ModelCallRecord> & { admitNo: number; executionRef: string }): ModelCallRecord => ({
  sessionID: 's1', role: 'domain-solver', requestKind: 'primary', outcome: 'completed', durationMs: 10, reasoningDurationMs: 1000,
  observedUsage: { availability: 'unavailable' }, ...over
}) as unknown as ModelCallRecord;

describe('SolverLifecycle：closure', () => {
  it('時間保留先於回合牆鐘，且單向只寫一次', () => {
    const f = setup({ solverClosureAfterTurnMs: 10 });
    const { binding } = f.child();
    f.world.reserveActive = true;
    vi.setSystemTime(T0 + 1000);
    expect(f.closureOf(binding)).toEqual({ state: 'closure', reason: 'time_reserve' });
    f.world.reserveActive = false;
    vi.setSystemTime(T0 + 2000);
    expect(f.closureOf(binding)).toEqual({ state: 'closure', reason: 'time_reserve' });
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['time_reserve']);
  });

  it('closure 狀態懶建立：未配置或非 domain-solver 時投影沒有 closure，計數與丟棄不建立狀態', () => {
    const off = setup();
    const a = off.child();
    expect(off.closureOf(a.binding)).toBeNull();
    const on = setup({ solverClosureAfterModelCalls: 5 });
    const b = on.child('s2', 'recon');
    expect(on.closureOf(b.binding)).toBeNull();
    const c = on.child('s3');
    expect(on.solver.countClosureCall(c.execution.ref)).toBeUndefined();
    on.solver.discardOutcomes(c.execution);
    expect(on.closureOf(c.binding)).toEqual({ state: 'exploration', reason: null });
  });

  it('觸發 closure 的准入不計入 closure 呼叫；之後超過上限回報事實', () => {
    const f = setup({ solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 1 });
    const { binding, execution } = f.child();
    execution.modelCalls = 1;
    f.solver.evaluateAdmissionTriggers(binding, execution, {});
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['turn_model_calls']);
    expect(f.solver.countClosureCall(execution.ref)).toBeUndefined();
    vi.setSystemTime(T0 + 30);
    expect(f.solver.countClosureCall(execution.ref)).toEqual({ now: T0 + 30, reason: 'turn_model_calls', closureCalls: 1, closureElapsedMs: 30, graceCalls: 1, graceMs: undefined });
    expect(f.solver.countClosureCall(execution.ref)?.closureCalls).toBe(1);
  });

  it('飽和請求只在前面沒有觸發時以 context_pressure 進入 closure；compaction 不算', () => {
    const f = setup({ contextClosureMinOutputTokens: 100 });
    const { binding, execution } = f.child();
    const body = { requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: 50 };
    f.solver.evaluateAdmissionTriggers(binding, execution, body);
    expect(f.events('solver.closure')).toEqual([]);
    f.solver.evaluateAdmissionTriggers(binding, execution, { ...body, requestKind: 'primary' });
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['context_pressure']);
  });
});

describe('SolverLifecycle：停滯', () => {
  const call = (execution: Execution): StagnationCall => ({ sessionID: 's1', tool: 'http.request', execution: execution.ref });
  const fp = (fingerprint: string) => ({ kind: 'fingerprint' as const, tool: 'http.request', fingerprint });

  it('依登記順序判斷，在途的較早呼叫擋住後面的；同一呼叫只記一次', () => {
    const f = setup({ solverStagnationThreshold: 2 });
    const { execution } = f.child();
    const a = call(execution), b = call(execution);
    f.solver.registerOutcomeOrder(a); f.solver.registerOutcomeOrder(b);
    expect([a.outcomeOrder, b.outcomeOrder]).toEqual([1, 2]);
    f.solver.recordStagnationOutcome(b, fp('same'));
    f.solver.recordStagnationOutcome(b, fp('same'));
    expect(f.events('solver.closure')).toEqual([]);
    f.solver.recordStagnationOutcome(a, fp('same'));
    expect(f.events('solver.closure')).toEqual([expect.objectContaining({ trigger: 'stagnation', streak: 2 })]);
  });

  it('重置丟掉之前登記的呼叫；同一發布物雜湊只重置一次', () => {
    const f = setup({ solverStagnationThreshold: 2 });
    const { execution } = f.child();
    const old = call(execution);
    f.solver.registerOutcomeOrder(old);
    f.solver.resetSolverStreak('s1', 'h1');
    f.solver.recordStagnationOutcome(old, fp('same'));
    const a = call(execution), b = call(execution);
    f.solver.registerOutcomeOrder(a); f.solver.recordStagnationOutcome(a, fp('same'));
    f.solver.resetSolverStreak('s1', 'h1');
    f.solver.registerOutcomeOrder(b); f.solver.recordStagnationOutcome(b, fp('same'));
    expect(f.events('solver.closure')).toHaveLength(1);
  });

  it('execution 結束後不再判斷', () => {
    const f = setup({ solverStagnationThreshold: 1 });
    const { execution } = f.child();
    const a = call(execution);
    f.solver.registerOutcomeOrder(a);
    execution.state = 'completed';
    f.solver.recordStagnationOutcome(a, fp('same'));
    expect(a.outcomeRecorded).toBe(true);
    expect(f.events('solver.closure')).toEqual([]);
  });
});

describe('SolverLifecycle：推理步驟與檢查點', () => {
  it('hook 只排入；drain 先套用同批全部更新再寫事件；已結束的 execution 不寫', () => {
    const f = setup({ heavyReasoningStepMs: 500 });
    const { execution } = f.child();
    f.solver.queueRecordUpdate(record({ admitNo: 1, executionRef: execution.ref, reasoningDurationMs: 100 }));
    f.solver.queueRecordUpdate(record({ admitNo: 1, executionRef: execution.ref }));
    expect(f.events('model.heavy_reasoning')).toEqual([]);
    expect(f.solver.handoverFacts(execution.ref).heavyReasoningSteps).toBe(0);
    f.solver.drainRecordUpdates();
    f.solver.drainRecordUpdates();
    expect(f.events('model.heavy_reasoning')).toEqual([expect.objectContaining({ admitNo: 1, trigger: 'duration', reasoningDurationMs: 1000 })]);
    execution.state = 'completed';
    f.solver.queueRecordUpdate(record({ admitNo: 2, executionRef: execution.ref }));
    f.solver.drainRecordUpdates();
    expect(f.solver.handoverFacts(execution.ref).heavyReasoningSteps).toBe(1);
    expect(f.events('model.heavy_reasoning')).toHaveLength(1);
  });

  it('已 due 仍更新已判斷的 compaction；呈現不扣寬限，compaction 請求不算呈現', () => {
    const f = setup({ solverCheckpointAfterModelCalls: 1, solverCheckpointGraceCalls: 1 });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    const carried = [{ checkpoint: { due: true, reason: 'turn_model_calls', executionRef: execution.ref } }];
    expect(f.solver.contextSnapshot(binding).checkpoint?.view).toMatchObject({ reason: 'turn_model_calls', grace_calls_remaining: 1, compactions: 0 });
    f.world.compactions = [2];
    expect(f.solver.contextSnapshot(binding).checkpoint?.view.compactions).toBe(1);
    f.solver.admitSolverCheckpoint(binding, 2, 'compaction', carried, T0);
    f.solver.admitSolverCheckpoint(binding, 3, 'primary', [], T0);
    expect(f.events('solver.checkpoint.presented')).toEqual([]);
    f.solver.admitSolverCheckpoint(binding, 4, 'primary', carried, T0);
    expect(f.events('solver.checkpoint.presented')).toEqual([expect.objectContaining({ admitNo: 4 })]);
    f.solver.admitSolverCheckpoint(binding, 5, 'primary', [], T0);
    expect(f.closureOf(binding)).toEqual({ state: 'exploration', reason: null });
    f.solver.admitSolverCheckpoint(binding, 6, 'primary', [], T0);
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['checkpoint_grace_exhausted']);
    expect(f.solver.countClosureCall(execution.ref)).toBeUndefined();
    expect(f.events('solver.checkpoint')).toHaveLength(1);
  });

  it('寬限用盡時先重算時間觸發，保留它自己的原因', () => {
    const f = setup({ solverCheckpointAfterModelCalls: 1, solverCheckpointGraceCalls: 0, solverClosureReserveMs: 500 });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    f.solver.admitSolverCheckpoint(binding, 2, 'primary', [{ checkpoint: { due: true, reason: 'turn_model_calls', executionRef: execution.ref } }], T0);
    f.world.reserveActive = true;
    f.solver.admitSolverCheckpoint(binding, 3, 'primary', [], T0);
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['time_reserve']);
  });

  it('首次實驗先入列再計入檢查點；非實驗與非實驗角色不計', () => {
    const f = setup({ solverCheckpointAfterModelCalls: 1 });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    f.solver.noteSettledExperiment({ tool: 'http.request', execution: execution.ref, challengeId: 'X' }, 'connection_failed', false, 4, 'no');
    f.solver.noteSettledExperiment({ tool: 'http.request', execution: execution.ref, challengeId: 'X' }, 'completed', false, 5, 'fp');
    expect(f.solver.experimentsSince('X', 0)).toBe(1);
    expect(f.solver.experimentsSince('X', 5)).toBe(0);
    expect(f.solver.contextSnapshot(binding).checkpoint?.view.experiments_since_workbook).toBe(1);
    f.solver.noteWorkbookWrite(execution.ref, 'facts');
    expect(f.solver.contextSnapshot(binding).checkpoint?.view.experiments_since_workbook).toBe(0);
  });
});

describe('SolverLifecycle：post_compaction 由落盤解除（V22 §3.2 版本註記 2026-12-27）', () => {
  const carried = (ref: string, reason: SolverCheckpointReason = 'post_compaction') => [{ checkpoint: { due: true, reason, executionRef: ref } }];
  const checkpointsOf = (solver: unknown) => (solver as { solverCheckpoints: Map<string, SolverCheckpoint> }).solverCheckpoints;
  /** primary #1 之後有一次已確認壓縮（admitNo 2），primary #3 是壓縮後的下一個呼叫；尚未寫工作簿。 */
  function compacted(budget: Partial<ControlOptions['budget']> = {}) {
    const f = setup({ solverCheckpointOnCompactionWithoutWorkbook: true, ...budget });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref }), record({ admitNo: 3, executionRef: execution.ref })];
    f.world.compactions = [2];
    const admit = (admitNo: number, deliveries: ReadonlyArray<Record<string, unknown>> = []) => f.solver.admitSolverCheckpoint(binding, admitNo, 'primary', deliveries, T0);
    const due = () => f.solver.contextSnapshot(binding).checkpoint?.view;
    const settle = () => f.solver.noteSettledExperiment({ tool: 'http.request', execution: execution.ref, challengeId: 'X' }, 'completed', false, 1, 'fp');
    const write = (slot: 'facts' | 'hypotheses' = 'facts') => f.solver.noteWorkbookWrite(execution.ref, slot);
    const reason = () => f.solver.handoverFacts(execution.ref).checkpointReason;
    return { ...f, binding, execution, admit, due, settle, write, reason };
  }
  type F = ReturnType<typeof compacted>;

  it('寬限期內落盤即解除：記一筆審計，之後不扣寬限、不升級，交回仍帶軟交接事實', () => {
    const f = compacted({ solverCheckpointGraceCalls: 2 });
    f.admit(3);
    f.admit(4, carried(f.execution.ref));
    f.admit(5);
    f.write();
    expect(f.events('solver.checkpoint.satisfied')).toEqual([
      { challengeId: 'X', execution: f.execution.ref, reason: 'post_compaction', slot: 'facts', wasPresented: true, graceCallsUsed: 1 }]);
    expect(f.due()).toBeUndefined();
    for (const admitNo of [6, 7, 8]) f.admit(admitNo, carried(f.execution.ref));
    expect(f.closureOf(f.binding)).toEqual({ state: 'exploration', reason: null });
    expect(f.events('solver.closure')).toEqual([]);
    expect(f.reason()).toBe('post_compaction');
    f.write(); // 已無 due：第二次寫入不再記解除。
    expect(f.events('solver.checkpoint.satisfied')).toHaveLength(1);
  });

  it('尚未呈現就落盤：wasPresented=false，舊 delivery 之後不記呈現、不扣寬限', () => {
    const f = compacted({ solverCheckpointGraceCalls: 1 });
    expect(f.due()).toMatchObject({ reason: 'post_compaction' });
    f.write('hypotheses');
    expect(f.events('solver.checkpoint.satisfied')).toEqual([expect.objectContaining({ slot: 'hypotheses', wasPresented: false, graceCallsUsed: 0 })]);
    for (const admitNo of [4, 5, 6]) f.admit(admitNo, carried(f.execution.ref));
    expect([f.events('solver.checkpoint.presented'), f.events('solver.closure')]).toEqual([[], []]);
  });

  it('未設寬限的純提醒同樣解除', () => {
    const f = compacted();
    f.admit(3); f.admit(4, carried(f.execution.ref)); f.admit(5);
    f.write();
    expect(f.events('solver.checkpoint.satisfied')).toEqual([expect.objectContaining({ wasPresented: true, graceCallsUsed: 0 })]);
    expect(f.due()).toBeUndefined();
  });

  it('同一次壓縮不再觸發；之後的實驗清掉已解除事實；新壓縮以完整寬限重新成立', () => {
    const f = compacted({ solverCheckpointGraceCalls: 2 });
    f.admit(3); f.admit(4, carried(f.execution.ref)); f.admit(5); // 解除前已用掉 1 次寬限。
    f.write();
    f.settle(); // 解除後緊接著有新實驗：已判斷過的那次壓縮不得重觸發。
    expect(f.due()).toBeUndefined();
    expect(f.reason()).toBeUndefined();
    f.write();
    f.world.compactions = [2, 6]; // 沒有新實驗的新壓縮只是已評估。
    expect(f.due()).toBeUndefined();
    f.settle(); // 只有新實驗、沒有新壓縮：不重觸發舊壓縮。
    expect(f.due()).toBeUndefined();
    f.world.compactions = [2, 6, 9];
    expect(f.due()).toMatchObject({ reason: 'post_compaction', compactions: 3, experiments_since_workbook: 1, grace_calls_remaining: 2 });
    expect(f.events('solver.checkpoint')).toHaveLength(2);
    expect(f.events('solver.checkpoint').at(-1)).toMatchObject({ reason: 'post_compaction', compactions: 3, experimentsSinceWorkbook: 1 });
    f.admit(10, carried(f.execution.ref));
    expect(f.events('solver.checkpoint.presented').map(e => e.admitNo)).toEqual([4, 10]);
  });

  it('解除當下已達標的呼叫數門檻立即接手，不被壓制；新 due 清掉已解除事實', () => {
    const f = setup({ solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    const { binding, execution } = f.child();
    const reason = () => f.solver.contextSnapshot(binding).checkpoint?.view.reason;
    f.world.primary = [record({ admitNo: 2, executionRef: execution.ref })];
    f.world.compactions = [1];
    expect(reason()).toBe('post_compaction');
    f.world.primary = [...f.world.primary, record({ admitNo: 3, executionRef: execution.ref })];
    expect(reason()).toBe('post_compaction'); // 已 due：第一個原因不改寫。
    f.solver.noteWorkbookWrite(execution.ref, 'facts');
    expect(reason()).toBe('turn_model_calls');
    expect(f.log.entries.filter(e => e.op.startsWith('solver.checkpoint')).map(e => [e.op, (e.detail as { reason: string }).reason])).toEqual([
      ['solver.checkpoint', 'post_compaction'], ['solver.checkpoint.satisfied', 'post_compaction'], ['solver.checkpoint', 'turn_model_calls']]);
    expect(f.solver.handoverFacts(execution.ref).checkpointReason).toBe('turn_model_calls');
  });

  it.each<[SolverCheckpointReason, Partial<ControlOptions['budget']>, (f: ReturnType<typeof setup>, ref: string) => void]>([
    ['turn_model_calls', { solverCheckpointAfterModelCalls: 1 }, () => undefined],
    ['turn_wall_clock', { solverCheckpointAfterTurnMs: 10_000 }, () => { vi.setSystemTime(T0 + 10_000); }],
    ['heavy_reasoning_streak', { solverCheckpointHeavyReasoningStreak: 1, heavyReasoningStepMs: 500 },
      (f, ref) => { f.solver.queueRecordUpdate(record({ admitNo: 1, executionRef: ref })); }],
    ['heavy_reasoning_total_ms', { solverCheckpointHeavyReasoningTotalMs: 30_000, heavyReasoningStepMs: 500 },
      (f, ref) => { f.solver.queueRecordUpdate(record({ admitNo: 1, executionRef: ref, durationMs: 30_000 })); }]
  ])('%s 不因落盤解除，寬限用盡照常升級', (reason, budget, arrange) => {
    const f = setup({ ...budget, solverCheckpointGraceCalls: 1 });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    arrange(f, execution.ref);
    const admit = (admitNo: number) => f.solver.admitSolverCheckpoint(binding, admitNo, 'primary', carried(execution.ref, reason), Date.now());
    admit(2); admit(3); // 呈現，再用掉唯一的寬限。
    f.solver.noteWorkbookWrite(execution.ref, 'facts');
    expect(f.solver.contextSnapshot(binding).checkpoint?.view).toMatchObject({ reason, grace_calls_remaining: 0 });
    expect(f.events('solver.checkpoint.satisfied')).toEqual([]);
    expect(f.events('solver.checkpoint.presented')).toHaveLength(1);
    admit(4);
    expect(f.events('solver.closure').map(e => e.trigger)).toEqual(['checkpoint_grace_exhausted']);
    expect(f.solver.handoverFacts(execution.ref).checkpointReason).toBe(reason);
  });

  it.each<[string, Partial<ControlOptions['budget']>, (f: F) => void]>([
    ['checkpoint_grace_exhausted', { solverCheckpointGraceCalls: 0 }, f => { f.admit(3, carried(f.execution.ref)); f.admit(4); }],
    ['time_reserve', { solverClosureReserveMs: 500 }, f => { f.due(); f.world.reserveActive = true; }],
    ['stagnation', { solverStagnationThreshold: 1 }, f => {
      f.due();
      const call: StagnationCall = { sessionID: 's1', tool: 'http.request', execution: f.execution.ref };
      f.solver.registerOutcomeOrder(call);
      f.solver.recordStagnationOutcome(call, { kind: 'fingerprint', tool: 'http.request', fingerprint: 'same' });
    }]
  ])('已因 %s 進入 closure：落盤不反轉、不記解除，交回原因不變', (closureReason, budget, enter) => {
    const f = compacted(budget);
    enter(f);
    expect(f.closureOf(f.binding)).toEqual({ state: 'closure', reason: closureReason });
    f.write();
    expect(f.closureOf(f.binding)).toEqual({ state: 'closure', reason: closureReason });
    expect(f.events('solver.checkpoint.satisfied')).toEqual([]);
    expect(f.reason()).toBe('post_compaction');
  });

  it('execution 結束後的落盤與晚到實驗都不改寫交回事實', () => {
    const pending = compacted({ solverCheckpointGraceCalls: 1 });
    pending.due();
    pending.execution.state = 'completed';
    pending.write();
    expect(pending.events('solver.checkpoint.satisfied')).toEqual([]);
    expect(pending.reason()).toBe('post_compaction');
    const satisfied = compacted({ solverCheckpointGraceCalls: 1 });
    satisfied.due(); satisfied.write();
    satisfied.execution.state = 'completed';
    satisfied.settle(); satisfied.write();
    expect(satisfied.reason()).toBe('post_compaction');
    expect(satisfied.events('solver.checkpoint.satisfied')).toHaveLength(1);
  });

  it('交回事實三態：解除後立即交回帶軟交接；做過實驗即省略且不因再寫而復活；進入 closure 後省略', () => {
    const lines = (f: F) => {
      const { checkpointReason } = f.solver.handoverFacts(f.execution.ref);
      const decisionFacts = { remainingMs: 1, turnMs: 1, dispatches: {}, packaged: false, ...(checkpointReason ? { checkpointReason } : {}) };
      return [syncText({ decisionFacts }),
        completionText({ ref: 'ex-1', role: 'domain-solver', completeness: 'complete', reason: 'ok', finish: 'stop', textChars: 1, source: 'associated', decisionFacts })];
    };
    const immediate = compacted();
    immediate.due(); immediate.write();
    expect(immediate.reason()).toBe('post_compaction');
    for (const text of lines(immediate)) expect(text).toContain(', checkpoint=post_compaction');
    const worked = compacted();
    worked.due(); worked.write(); worked.settle();
    expect(worked.reason()).toBeUndefined();
    for (const text of lines(worked)) expect(text).not.toContain('checkpoint=');
    worked.write();
    expect(worked.reason()).toBeUndefined();
    const closed = compacted({ solverClosureReserveMs: 500 });
    closed.due(); closed.write();
    closed.world.reserveActive = true;
    expect(closed.closureOf(closed.binding)?.state).toBe('closure');
    expect(closed.reason()).toBeUndefined();
  });

  it('落盤、實驗與交回查詢都不替未評估的 execution 建立檢查點狀態', () => {
    const f = compacted({ solverCheckpointGraceCalls: 1 });
    f.write(); f.settle(); f.reason();
    expect(checkpointsOf(f.solver).size).toBe(0);
  });
});

describe('SolverLifecycle：檢查點牆鐘寬限（solverCheckpointGraceMs）', () => {
  const GRACE = 240_000;
  const carried = (ref: string, reason: SolverCheckpointReason = 'turn_model_calls') => [{ checkpoint: { due: true, reason, executionRef: ref } }];
  /** turn_model_calls 檢查點（primary #1 已記錄），呼叫 #2 在 T0 呈現它。 */
  function presented(budget: Partial<ControlOptions['budget']> = {}) {
    vi.setSystemTime(T0);
    const f = setup({ solverCheckpointAfterModelCalls: 1, solverCheckpointGraceMs: GRACE, ...budget });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    const admit = (admitNo: number, at: number, requestKind = 'primary') => f.solver.admitSolverCheckpoint(binding, admitNo, requestKind, carried(execution.ref), at);
    admit(2, T0);
    return { ...f, binding, execution, admit };
  }
  const exhausted = (ref: string, graceElapsedMs: number, checkpointReason: SolverCheckpointReason = 'turn_model_calls') =>
    ({ challengeId: 'X', execution: ref, trigger: 'checkpoint_grace_exhausted', checkpointReason, primaryCalls: 1, graceMs: GRACE, graceElapsedMs });

  it('只設 graceMs：未呈現不計時；呈現後到期，工具入口即時收束且審計帶 graceMs／graceElapsedMs', () => {
    const f = setup({ solverCheckpointAfterModelCalls: 1, solverCheckpointGraceMs: GRACE });
    const { binding, execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref })];
    const view = () => f.solver.contextSnapshot(binding).checkpoint?.view;
    expect(view()).toMatchObject({ grace_remaining_min: 4 });
    expect(view()).not.toHaveProperty('grace_calls_remaining');
    vi.setSystemTime(T0 + 10 * GRACE);
    f.solver.checkSolverClosure(binding, 'http.request'); // 只有 due、未呈現：不收束。
    f.solver.evaluateAdmissionTriggers(binding, execution, {});
    expect(f.closureOf(binding)).toEqual({ state: 'exploration', reason: null });
    f.solver.admitSolverCheckpoint(binding, 2, 'primary', carried(execution.ref), Date.now());
    vi.setSystemTime(Date.now() + 60_001);
    expect(view()).toMatchObject({ grace_remaining_min: 2 });
    vi.setSystemTime(T0 + 11 * GRACE - 1);
    expect(f.closureOf(binding)).toEqual({ state: 'exploration', reason: null });
    vi.setSystemTime(T0 + 11 * GRACE);
    expect(() => f.solver.checkSolverClosure(binding, 'http.request')).toThrow('solver closure');
    expect(f.events('solver.closure')).toEqual([exhausted(execution.ref, GRACE)]);
    expect(view()).toBeUndefined();
  });

  it('准入路徑同樣判定：兜底在本次呼叫內收束；壓縮呼叫不走兜底，由時間判定收束', () => {
    const fallback = presented();
    fallback.admit(3, T0 + GRACE - 1);
    expect(fallback.events('solver.closure')).toEqual([]);
    fallback.admit(4, T0 + GRACE);
    expect(fallback.events('solver.closure')).toEqual([exhausted(fallback.execution.ref, GRACE)]);
    expect(fallback.solver.countClosureCall(fallback.execution.ref)).toBeUndefined();
    const compaction = presented();
    compaction.admit(3, T0 + GRACE, 'compaction');
    expect(compaction.events('solver.closure')).toEqual([]);
    vi.setSystemTime(T0 + GRACE);
    compaction.solver.evaluateAdmissionTriggers(compaction.binding, compaction.execution, { requestKind: 'compaction' });
    expect(compaction.events('solver.closure')).toEqual([exhausted(compaction.execution.ref, GRACE)]);
  });

  it('time_reserve 與 turn_wall_clock 先於牆鐘寬限；同時成立保留它們的原因', () => {
    const reserved = presented({ solverClosureReserveMs: 500 });
    reserved.world.reserveActive = true;
    vi.setSystemTime(T0 + GRACE);
    expect(reserved.closureOf(reserved.binding)).toEqual({ state: 'closure', reason: 'time_reserve' });
    const turn = presented({ solverClosureAfterTurnMs: GRACE });
    vi.setSystemTime(T0 + GRACE);
    turn.solver.evaluateAdmissionTriggers(turn.binding, turn.execution, {});
    expect(turn.events('solver.closure').map(e => e.trigger)).toEqual(['turn_wall_clock']);
  });

  it('與呼叫數寬限先到者生效；呼叫數觸發的審計鍵不變', () => {
    const byCalls = presented({ solverCheckpointGraceCalls: 1 });
    byCalls.admit(3, T0 + 1); byCalls.admit(4, T0 + 2);
    expect(byCalls.events('solver.closure')).toEqual([
      { challengeId: 'X', execution: byCalls.execution.ref, trigger: 'checkpoint_grace_exhausted', checkpointReason: 'turn_model_calls', primaryCalls: 1, graceCalls: 1 }]);
    const byClock = presented({ solverCheckpointGraceCalls: 5 });
    byClock.admit(3, T0 + GRACE);
    expect(byClock.events('solver.closure')).toEqual([exhausted(byClock.execution.ref, GRACE)]);
  });

  describe('post_compaction：牆鐘只在 model.call 准入路徑判定', () => {
    /** 呈現請求本身耗時超過寬限，時鐘停在它回傳第一批工具的時刻。 */
    function late() {
      vi.setSystemTime(T0);
      const f = setup({ solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointGraceMs: GRACE });
      const { binding, execution } = f.child();
      f.world.primary = [record({ admitNo: 1, executionRef: execution.ref }), record({ admitNo: 3, executionRef: execution.ref })];
      f.world.compactions = [2];
      f.solver.admitSolverCheckpoint(binding, 3, 'primary', carried(execution.ref, 'post_compaction'), T0);
      expect(f.events('solver.checkpoint.presented')).toHaveLength(1);
      vi.setSystemTime(T0 + GRACE + 1);
      const nextCall = () => { f.solver.evaluateAdmissionTriggers(binding, execution, {}); f.solver.admitSolverCheckpoint(binding, 4, 'primary', [], Date.now()); };
      return { ...f, binding, execution, nextCall };
    }

    it('同批 [recon.note, 其他工具] 的入口不收束，寫入先解除，下一次 model.call 不再收束', () => {
      const f = late();
      for (const tool of ['recon.note', 'http.request', 'recon.note']) f.solver.checkSolverClosure(f.binding, tool); // before、before、execute
      expect(f.solver.contextSnapshot(f.binding)).toMatchObject({ closure: { state: 'exploration' }, checkpoint: { view: { grace_remaining_min: 0 } } });
      f.solver.noteWorkbookWrite(f.execution.ref, 'facts');
      f.solver.checkSolverClosure(f.binding, 'http.request'); // 同批另一個工具的 execute
      f.nextCall();
      expect(f.events('solver.closure')).toEqual([]);
      expect(f.events('solver.checkpoint.satisfied')).toHaveLength(1);
    });

    it('同批沒有成功寫入：下一次 model.call 收束，之後寫入不解除', () => {
      const f = late();
      for (const tool of ['http.request', 'job.run']) f.solver.checkSolverClosure(f.binding, tool);
      expect(f.events('solver.closure')).toEqual([]);
      f.nextCall();
      expect(f.events('solver.closure')).toEqual([{ ...exhausted(f.execution.ref, GRACE + 1, 'post_compaction'), primaryCalls: 2 }]);
      f.solver.noteWorkbookWrite(f.execution.ref, 'facts');
      expect(f.closureOf(f.binding)).toEqual({ state: 'closure', reason: 'checkpoint_grace_exhausted' });
      expect(f.events('solver.checkpoint.satisfied')).toEqual([]);
    });

    it('兜底單獨也判定；到期前寫入解除後不再觸發', () => {
      const fallback = late();
      fallback.solver.admitSolverCheckpoint(fallback.binding, 4, 'primary', [], Date.now());
      expect(fallback.events('solver.closure').map(e => e.trigger)).toEqual(['checkpoint_grace_exhausted']);
      const early = late();
      vi.setSystemTime(T0 + GRACE - 1);
      early.solver.noteWorkbookWrite(early.execution.ref, 'facts');
      vi.setSystemTime(T0 + 3 * GRACE);
      early.solver.checkSolverClosure(early.binding, 'http.request');
      early.nextCall();
      expect(early.events('solver.closure')).toEqual([]);
    });
  });
});

describe('SolverLifecycle：進度節奏（V25 §3.1）', () => {
  it('未配置檢查點也計數；只有合格實驗算數，成功寫入歸零，且不寫審計', () => {
    const f = setup();
    const { binding, execution } = f.child();
    const settle = (tool: string, result: string, confirmed = false, outcome?: Record<string, unknown>) =>
      f.solver.noteSettledExperiment({ tool, execution: execution.ref, challengeId: 'X', ...(outcome ? { outcome } : {}) }, result, confirmed, 1, 'fp');
    const count = () => f.solver.contextSnapshot(binding).cadence?.experiments_since_workbook;
    expect(f.solver.contextSnapshot(binding)).toMatchObject({ closure: null, cadence: { experiments_since_workbook: 0, compactions: 0, calls_since_compaction: 0 } });
    for (const result of ['cancelled', 'failed_to_start', 'cleanup_unknown']) settle('job.run', result, true);
    settle('job.run', 'exited', false); settle('http.request', 'connection_refused'); settle('http.batch', 'completed', false, { results: ['connection_refused'] });
    expect(count()).toBe(0);
    settle('job.run', 'exited', true); settle('job.run', 'timed_out', true); settle('http.request', 'completed'); settle('http.request', 'timeout'); settle('http.batch', 'completed', false, { results: [200] });
    expect(count()).toBe(5);
    f.solver.noteWorkbookWrite(execution.ref, 'facts');
    expect(count()).toBe(0);
    expect(f.log.entries.filter(e => e.op.startsWith('solver.'))).toEqual([]);
  });

  it('續接後，舊 execution 遲到的結算與寫入不影響新的計數', () => {
    const f = setup();
    const old = f.child();
    old.execution.state = 'completed';
    const resumed = f.child();
    f.solver.noteSettledExperiment({ tool: 'http.request', execution: old.execution.ref, challengeId: 'X' }, 'timeout', false, 1, 'late');
    expect(f.solver.contextSnapshot(resumed.binding).cadence?.experiments_since_workbook).toBe(0);
    f.solver.noteSettledExperiment({ tool: 'http.request', execution: resumed.execution.ref, challengeId: 'X' }, 'completed', false, 2, 'new');
    f.solver.noteWorkbookWrite(old.execution.ref, 'facts');
    expect(f.solver.contextSnapshot(resumed.binding).cadence?.experiments_since_workbook).toBe(1);
  });

  it('沒有唯一的 running execution、execution 角色不符或其他角色時省略', () => {
    const f = setup();
    const solver = f.child();
    f.child('s1'); // 同一會話的第二個 running execution：無法判定是哪一個，不猜。
    expect(f.solver.contextSnapshot(solver.binding)).not.toHaveProperty('cadence');
    const ended = f.child('s2');
    ended.execution.state = 'completed';
    expect(f.solver.contextSnapshot(ended.binding)).not.toHaveProperty('cadence');
    const mismatch = f.child('s3', 'recon');
    expect(f.solver.contextSnapshot({ ...mismatch.binding, role: 'domain-solver' })).not.toHaveProperty('cadence');
    for (const role of ['recon', 'engineer', 'static-analyst', 'verifier'] as const) {
      const { binding, execution } = f.child(`r-${role}`, role);
      f.solver.noteSettledExperiment({ tool: 'http.request', execution: execution.ref, challengeId: 'X' }, 'completed', false, 1, 'fp');
      f.solver.noteWorkbookWrite(execution.ref, 'facts');
      expect(f.solver.contextSnapshot(binding)).not.toHaveProperty('cadence');
    }
  });
});

describe('SolverLifecycle：假設節奏（V26 §2.1、§2.3）', () => {
  const settle = (f: ReturnType<typeof setup>, ref: string, tool = 'http.request', result = 'completed', confirmed = false, outcome?: Record<string, unknown>) =>
    f.solver.noteSettledExperiment({ tool, execution: ref, challengeId: 'X', ...(outcome ? { outcome } : {}) }, result, confirmed, 1, 'fp');
  const view = (workbook: number, hypothesis: number, written: boolean) =>
    ({ experiments_since_workbook: workbook, compactions: 0, calls_since_compaction: 0, experiments_since_hypothesis: hypothesis, hypothesis_written: written });

  it('首寫前照樣累加；其他槽位只清工作簿計數，hypotheses 才清假設計數', () => {
    const f = setup();
    const { binding, execution } = f.child();
    const cadence = () => f.solver.contextSnapshot(binding).cadence;
    expect(cadence()).toEqual(view(0, 0, false));
    settle(f, execution.ref); settle(f, execution.ref);
    expect(cadence()).toEqual(view(2, 2, false));
    for (const slot of ['facts', 'refuted', 'questions', 'candidate'] as const) {
      f.solver.noteWorkbookWrite(execution.ref, slot);
      expect(cadence(), slot).toEqual(view(0, 2, false));
    }
    f.solver.noteWorkbookWrite(execution.ref, 'hypotheses');
    expect(cadence()).toEqual(view(0, 0, true));
    settle(f, execution.ref);
    f.solver.noteWorkbookWrite(execution.ref, 'refuted');
    expect(cadence()).toEqual(view(0, 1, true));
    expect(f.log.entries.filter(e => e.op.startsWith('solver.'))).toEqual([]);
  });

  it('與工作簿計數採同一實驗資格；一次 http.batch 只計一次', () => {
    const f = setup();
    const { binding, execution } = f.child();
    const cadence = () => f.solver.contextSnapshot(binding).cadence;
    for (const result of ['cancelled', 'failed_to_start', 'cleanup_unknown']) settle(f, execution.ref, 'job.run', result, true);
    settle(f, execution.ref, 'job.run', 'exited', false);
    for (const result of ['connection_refused', 'cancelled', 'cleanup_unknown']) settle(f, execution.ref, 'http.request', result);
    settle(f, execution.ref, 'http.batch', 'completed', false, { results: ['connection_refused', 'denied'] });
    expect(cadence()).toEqual(view(0, 0, false));
    settle(f, execution.ref, 'http.batch', 'completed', false, { results: [200, 404, 'timeout'] });
    expect(cadence()).toEqual(view(1, 1, false));
    settle(f, execution.ref, 'http.request', 'timeout'); settle(f, execution.ref, 'job.run', 'exited', true); settle(f, execution.ref, 'job.run', 'timed_out', true);
    expect(cadence()).toEqual(view(4, 4, false));
  });

  it('寫入前已送出、寫入後才結算的實驗依結算時序計入；續接的新 ref 從零起算，互不影響', () => {
    const f = setup();
    const old = f.child();
    f.solver.noteWorkbookWrite(old.execution.ref, 'hypotheses');
    settle(f, old.execution.ref); // 寫入後才結算。
    expect(f.solver.contextSnapshot(old.binding).cadence).toEqual(view(1, 1, true));
    old.execution.state = 'completed';
    const resumed = f.child();
    expect(f.solver.contextSnapshot(resumed.binding).cadence).toEqual(view(0, 0, false));
    settle(f, old.execution.ref, 'http.request', 'timeout'); f.solver.noteWorkbookWrite(old.execution.ref, 'hypotheses');
    settle(f, resumed.execution.ref);
    expect(f.solver.contextSnapshot(resumed.binding).cadence).toEqual(view(1, 1, false));
    const other = f.child('s2');
    expect(f.solver.contextSnapshot(other.binding).cadence).toEqual(view(0, 0, false));
  });

  it('交回事實純讀：不建立節奏狀態；非 domain-solver 或未知 ref 沒有這兩欄', () => {
    const f = setup();
    const cadences = (f.solver as unknown as { solverCadences: Map<string, unknown> }).solverCadences;
    const { execution } = f.child();
    expect(f.solver.handoverFacts(execution.ref)).toEqual({ checkpointReason: undefined, heavyReasoningSteps: 0, experimentsSinceHypothesis: 0, hypothesisWritten: false });
    expect(cadences.size).toBe(0);
    settle(f, execution.ref);
    expect(f.solver.handoverFacts(execution.ref)).toMatchObject({ experimentsSinceHypothesis: 1, hypothesisWritten: false });
    f.solver.noteWorkbookWrite(execution.ref, 'hypotheses');
    execution.state = 'completed';
    expect(f.solver.handoverFacts(execution.ref)).toMatchObject({ experimentsSinceHypothesis: 0, hypothesisWritten: true });
    const refs = (['recovery-critic', 'verifier', 'static-analyst', 'recon', 'engineer'] as const).map(role => f.child(`r-${role}`, role).execution.ref);
    for (const ref of [...refs, 'unknown-ref']) {
      expect(f.solver.handoverFacts(ref)).not.toHaveProperty('experimentsSinceHypothesis');
      expect(f.solver.handoverFacts(ref)).not.toHaveProperty('hypothesisWritten');
    }
    expect(cadences.size).toBe(1);
  });
});

describe('SolverLifecycle：context pressure 與回合', () => {
  it('context pressure 每個 execution 只判定一次；running 與停止後不寫，也不快取', () => {
    const f = setup({ contextPressureWarnRatio: 0.5 });
    f.solver.setModelContextLimits(new Map([['p/m', 100]]));
    const { execution } = f.child();
    f.world.primary = [record({ admitNo: 1, executionRef: execution.ref, provider: 'p', model: 'm', promptUsage: { availability: 'reported', promptTokens: 90 } } as never)];
    expect(f.solver.recordExecutionContextPressure(execution)).toBeUndefined();
    execution.state = 'completed';
    f.world.stopped = true;
    expect(f.solver.recordExecutionContextPressure(execution)).toBeUndefined();
    expect(f.events('context.pressure')).toEqual([]);
    f.world.stopped = false;
    const decision = f.solver.recordExecutionContextPressure(execution);
    expect(decision).toBeDefined();
    expect(f.solver.recordExecutionContextPressure(execution)).toEqual(decision);
    expect(f.solver.contextPressureOf(execution.ref)).toEqual(decision);
    expect(f.events('context.pressure')).toHaveLength(1);
    const low = f.child('s2').execution;
    low.state = 'failed';
    f.world.primary = [];
    expect(f.solver.recordExecutionContextPressure(low)).toBeUndefined();
    f.world.primary = [record({ admitNo: 2, executionRef: low.ref, provider: 'p', model: 'm', promptUsage: { availability: 'reported', promptTokens: 90 } } as never)];
    expect(f.solver.recordExecutionContextPressure(low)).toBeUndefined(); // 快取的 null 不重新判定
  });

  it('先結算上一回合，決定開新回合才遞增；run.end 與 stop.readiness 只認領一次', () => {
    const f = setup();
    const { execution } = f.child('v1', 'verifier');
    f.solver.noteSettledExperiment({ tool: 'http.request', execution: execution.ref, challengeId: 'X' }, 'completed', false, 1, 'fp');
    expect(f.solver.settleRound()).toMatchObject({ experiments: [{ seq: 1 }], noProgressRounds: 0, closingRoundUsed: false });
    expect(f.solver.lifecycleSnapshot()).toEqual({ endReason: null, hostRounds: 0 });
    expect(f.solver.openRound('closing')).toBe(1);
    expect(f.solver.settleRound()).toEqual({ experiments: [], noProgressRounds: 1, closingRoundUsed: true });
    f.solver.setLastStopReasonCode('solved');
    f.solver.recordRunEnd('completed', T0);
    f.solver.recordRunEnd('error', T0);
    expect(f.events('run.end')).toEqual([{ endReason: 'completed', rounds: 1, remainingMs: 600_000, noProgressRounds: 1, experiments: 1, lastStopReasonCode: 'solved' }]);
    expect(f.solver.lifecycleSnapshot()).toEqual({ endReason: 'completed', hostRounds: 1 });
    expect([f.solver.claimStopReadiness(), f.solver.claimStopReadiness()]).toEqual([true, false]);
    expect(f.solver.skipReviewUsedWithActiveChannels).toBe(false);
    f.solver.markSkipReviewWithActiveChannels();
    expect(f.solver.skipReviewUsedWithActiveChannels).toBe(true);
  });
});

describe('computeTimeReserve', () => {
  it('只有另設 no-candidate 保留時才詢問候選；未配置回 undefined', () => {
    const asked = vi.fn(() => false);
    expect(computeTimeReserve({}, T0, T0 + 1000, asked)).toBeUndefined();
    expect(computeTimeReserve({ solverClosureReserveMs: 2000 }, T0, T0 + 1000, asked)).toMatchObject({ active: true, mode: 'full' });
    expect(asked).not.toHaveBeenCalled();
    expect(computeTimeReserve({ solverClosureReserveMs: 2000, solverClosureNoCandidateReserveMs: 500 }, T0, T0 + 1000, asked)).toMatchObject({ active: false, mode: 'no_candidate', effectiveReserveMs: 500 });
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
