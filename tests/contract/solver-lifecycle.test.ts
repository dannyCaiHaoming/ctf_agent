import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { SolverLifecycle, type StagnationCall } from '../../apps/launcher/src/control/solver-lifecycle.js';
import { computeTimeReserve } from '../../apps/launcher/src/control/time-reserve.js';
import type { Binding, ChallengeTimeReserve, ControlOptions, Execution, Role } from '../../apps/launcher/src/control/types.js';
import type { ModelCallRecord } from '../../apps/launcher/src/model-reliability.js';
import { addRootSession, createDispatch, openChildSession } from './helpers/state-machine-fixture.js';

// V23：SolverLifecycle 只搭真的 DispatchState，不需要 ControlService 或 SDK client。
const T0 = 1_000_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

const reserve = (active: boolean): ChallengeTimeReserve => ({ active, mode: 'full', effectiveReserveMs: 500, fullReserveMs: 500, remainingMs: 400, remainingBeforeReserveMs: 0, remainingBeforeReserveMin: 0 });

function setup(budget: Partial<ControlOptions['budget']> = {}) {
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000, ...budget }, expiresAt: T0 + 600_000, runId: 'A', challenges: [{ id: 'X' }] } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const world = { reserveActive: false, stopped: false, primary: [] as ModelCallRecord[], compactions: [] as number[] };
  const { dispatch, log } = createDispatch({ options, settings }, {
    onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined,
    telemetryOf: () => { throw new Error('unused'); }
  });
  const solver = new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    dispatch: () => dispatch,
    models: () => ({ recordsForExecution: () => world.primary, confirmedCompactions: () => world.compactions }),
    stopped: () => world.stopped, rootSessionId: () => 'root',
    timeReserve: () => reserve(world.reserveActive)
  });
  const root = addRootSession(dispatch, options.expiresAt, T0);
  /** 直接開一個 running 的子 execution（含子會話綁定）。 */
  const child = (sessionID = 's1', role: Role = 'domain-solver') => openChildSession(dispatch, root, sessionID, role, 'X', options.expiresAt, T0);
  const events = (op: string) => log.entries.filter(e => e.op === op).map(e => e.detail as Record<string, unknown>);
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
