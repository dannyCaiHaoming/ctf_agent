import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../apps/launcher/src/control/audit-log.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../apps/launcher/src/control/dispatch-state.js';
import { ResourceLedger } from '../../apps/launcher/src/control/resource-ledger.js';
import { SolverLifecycle } from '../../apps/launcher/src/control/solver-lifecycle.js';
import type { AuditRecord, Binding, ControlOptions, Execution, OutputSource, Resource, Role } from '../../apps/launcher/src/control/types.js';

// V23：ResourceLedger 只搭真的 DispatchState 與 SolverLifecycle，不需要 ControlService 或 SDK client。
const T0 = 1_000_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

const limits = { perSecond: 1, burst: 2, maxHopsPerRun: 3 };

function setup(budget: Partial<ControlOptions['budget']> = {}) {
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000, ...budget }, expiresAt: T0 + 600_000, runId: 'A', challenges: [{ id: 'X' }] } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const world = { monotonic: 0, onAudit: (_record: AuditRecord): void => undefined };
  const httpSettled: Array<[string, string]> = [];
  const dispatch: DispatchState = new DispatchState({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined,
    telemetryOf: execution => ledger.telemetry(execution)
  });
  const log = new AuditLog(dispatch.bindings, record => { world.onAudit(record); });
  const solver = new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    dispatch: () => dispatch,
    models: () => ({ recordsForExecution: () => [], confirmedCompactions: () => [] }),
    stopped: () => false, rootSessionId: () => 'root', timeReserve: () => undefined
  });
  const ledger: ResourceLedger = new ResourceLedger({
    options: () => options, audit: { record: (...entry) => log.record(...entry) },
    dispatch: () => dispatch, solver: () => solver,
    httpLedger: () => ({ settled: (challenge, result) => { httpSettled.push([challenge, result]); } }),
    publicationSnapshot: () => []
  }, limits, () => world.monotonic);
  const root: Binding = { sessionID: 'root', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
  dispatch.addBinding(root);
  const child = (sessionID = 's1', role: Role = 'domain-solver'): { binding: Binding; execution: Execution } => {
    const execution = dispatch.openExecution(root, { callID: `c-${sessionID}`, role, taskID: sessionID, background: true }, { challengeId: 'X' });
    const binding: Binding = { sessionID, role, parentID: 'root', via: 'dispatch', challengeId: 'X', scope: 'run', expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
    dispatch.addBinding(binding);
    return { binding, execution };
  };
  const resource = (callID: string, tool: string, over: Partial<Resource> = {}): Resource => {
    const operation: Resource = { run: 'A', sessionID: 's1', challengeId: 'X', callID, tool, state: 'active', controller: new AbortController(), deadline: T0 + 60_000, ...over };
    ledger.register(`${operation.sessionID}/${callID}`, operation, {});
    return operation;
  };
  const settledRecords = () => log.entries.filter(e => e.op === 'tool.settled');
  return { ledger, solver, dispatch, log, world, options, httpSettled, child, resource, settledRecords };
}

const output = (kind: 'http' | 'job', ref: string): OutputSource => ({
  source: { kind, run: 'A', challenge: 'X', sessionID: 's1', execution: 'e', resource: ref }, settled: kind === 'http', cleanlySettled: false, seq: 0
});

describe('ResourceLedger：結算', () => {
  it('只結算一次；cleanup_unknown 後的遲到確認改狀態並寫第二筆 tool.settled，但遙測與實驗不重複計', () => {
    const f = setup();
    const { execution } = f.child();
    const experiments = vi.spyOn(f.solver, 'noteSettledExperiment');
    const call = f.resource('k1', 'job.run', { execution: execution.ref });
    f.ledger.settleResource(call, 'cleanup_unknown');
    expect(call.state).toBe('unknown');
    f.ledger.settleResource(call, 'exited', 0, undefined, undefined, true);
    f.ledger.settleResource(call, 'failed');
    expect(call).toMatchObject({ state: 'settled', result: 'exited', hadCleanupUnknown: true });
    expect(f.settledRecords().map(e => e.allow)).toEqual([false, true]);
    expect(f.ledger.telemetry(execution.ref)).toMatchObject({ cleanupUnknown: 1, job: { exited: 0, timedOut: 0, other: 0, exitCodes: [] } });
    expect(experiments).not.toHaveBeenCalled();

    const clean = f.resource('k2', 'http.request', { execution: execution.ref });
    f.ledger.settleResource(clean, 'completed');
    f.ledger.settleResource(clean, 'completed');
    expect(experiments).toHaveBeenCalledTimes(1);
    expect(f.ledger.telemetry(execution.ref).http.failed).toBe(1);
  });

  it('cleanup_unknown 仍佔 HTTP 與 pacing 名額、仍算未完成；HttpLedger 只在確定結算時通知', () => {
    const f = setup();
    const call = f.resource('k1', 'http.request', { httpSlots: 1, paced: true });
    expect(f.ledger.pacedHttpSaturated('X')).toBe(true);
    f.ledger.settleResource(call, 'cleanup_unknown');
    expect(f.ledger.pacedHttpSaturated('X')).toBe(true);
    expect(f.ledger.httpSlotsExceeded('X', 7)).toBe(false);
    expect(f.ledger.httpSlotsExceeded('X', 8)).toBe(true);
    expect(f.ledger.hasUnsettled()).toBe(true);
    expect(f.ledger.unsettled('s1')).toEqual([call]);
    expect(f.httpSettled).toEqual([]);
    f.ledger.settleResource(call, 'completed');
    expect(f.ledger.hasUnsettled()).toBe(false);
    expect(f.ledger.pacedHttpSaturated('X')).toBe(false);
    expect(f.httpSettled).toEqual([['X', 'completed']]);
  });

  it('輸出的 seq 取 tool.settled 的回傳值，onAudit 同步重入也不改讀目前 seq', () => {
    const f = setup();
    f.ledger.recordOutput('h1', output('http', 'h1'));
    const call = f.resource('k1', 'http.request');
    f.ledger.addOutputKey(call, 'h1');
    f.world.onAudit = record => { if (record.op === 'tool.settled') f.log.record('s1', 'reentrant', true); };
    f.ledger.settleResource(call, 'completed');
    const out = f.ledger.outputSourceView.get('h1')!;
    expect(out.seq).toBe(f.settledRecords()[0]!.seq);
    expect(out.seq).toBeLessThan(f.log.seq);
    expect(out.cleanlySettled).toBe(true);
  });

  it('cleanlySettled 需要已結算、無 cleanup_unknown 紀錄且未中止', () => {
    const f = setup();
    const run = (ref: string, arrange: (call: Resource) => void) => {
      f.ledger.recordOutput(ref, output('http', ref));
      const call = f.resource(ref, 'http.request');
      f.ledger.addOutputKey(call, ref);
      arrange(call);
      f.ledger.settleResource(call, 'completed');
      return f.ledger.outputSourceView.get(ref)!.cleanlySettled;
    };
    expect(run('ok', () => undefined)).toBe(true);
    expect(run('late', call => f.ledger.settleResource(call, 'cleanup_unknown'))).toBe(false);
    expect(run('aborted', call => call.controller.abort('stopped'))).toBe(false);
  });

  it('job 輸出只在終局確認時可引用', () => {
    const f = setup();
    const job = (ref: string, result: string, confirmed: boolean) => {
      f.ledger.recordOutput(ref, output('job', ref));
      const call = f.resource(ref, 'job.run');
      f.ledger.setJob(call, ref);
      f.ledger.settleResource(call, result, 0, undefined, undefined, confirmed);
      return f.ledger.settledOutput(ref, 'A', 'X') !== undefined;
    };
    expect(job('j-ok', 'exited', true)).toBe(true);
    expect(job('j-unconfirmed', 'failed', false)).toBe(false);
    expect(job('j-unknown', 'cleanup_unknown', true)).toBe(false);
    expect([...f.ledger.challengeRefKinds('A', 'X')]).toEqual([['j-ok', 'job']]);
    expect(f.ledger.settledOutput('j-ok', 'B', 'X')).toBeUndefined();
  });

  it('resourceSnapshot 省略內部欄位並回傳淺複本，保留欄位順序', () => {
    const f = setup();
    const call = f.resource('k1', 'http.request', { familyFingerprint: 'fam', hadCleanupUnknown: true, background: true });
    f.ledger.watch(call, undefined, () => undefined);
    const [record] = f.ledger.resourceSnapshot();
    expect(Object.keys(record!)).toEqual(['run', 'sessionID', 'challengeId', 'callID', 'tool', 'state', 'deadline']);
    expect(record).not.toBe(call);
  });

  it('背景資源清單只含本 execution 仍在跑者；resourceDone 以 job 終局登記值優先', () => {
    const f = setup();
    const running = f.resource('k1', 'job.run', { execution: 'e1', background: true });
    f.resource('k2', 'job.run', { execution: 'e2', background: true });
    f.resource('k3', 'job.run', { execution: 'e1' });
    expect(f.ledger.backgroundLeftBy('e1')).toEqual([running]);
    const work = Promise.resolve(), terminal = Promise.resolve();
    running.done = work;
    expect(f.ledger.resourceDone(running)).toBe(work);
    f.ledger.trackTerminalDone('s1/k1', terminal);
    expect(f.ledger.resourceDone(running)).toBe(terminal);
  });

  it('截止計時器中止呼叫；RPC 已中止時立即放棄；結算後兩者解除', () => {
    const f = setup();
    const rpc = new AbortController();
    const abandon = vi.fn();
    const timed = f.resource('k1', 'http.request', { deadline: T0 + 10 });
    f.ledger.watch(timed, rpc.signal, abandon);
    vi.advanceTimersByTime(10);
    expect(timed.controller.signal.reason).toBe('deadline');
    f.ledger.settleResource(timed, 'timeout');
    rpc.abort();
    expect(abandon).not.toHaveBeenCalled();
    f.ledger.watch(f.resource('k2', 'http.request'), rpc.signal, abandon);
    expect(abandon).toHaveBeenCalledTimes(1);
  });
});

describe('ResourceLedger：job 次數', () => {
  it('檢查後立即扣減，用完即拒絕；保留給 Verifier 的部分只有 Verifier 可用', () => {
    const f = setup({ maxToolJobs: 2, verificationJobReserve: 1 });
    const solver = f.child(), verifier = f.child('v1', 'verifier');
    f.ledger.admitJob(solver.binding);
    expect(() => f.ledger.admitJob(solver.binding)).toThrow('denied');
    expect(f.ledger.admittedJobs).toBe(1);
    f.ledger.admitJob(verifier.binding);
    expect(() => f.ledger.checkToolJobs()).toThrow('job limit; remainingJobs=0');
    expect(f.ledger.admittedJobs).toBe(2);
  });

  it('每回合上限按 execution 計，未設定時不記', () => {
    const limited = setup({ maxToolJobs: 5, solverTurnMaxJobs: 1 });
    const { binding } = limited.child();
    expect(limited.ledger.roleJobsRemaining(binding)).toBe(1);
    limited.ledger.admitJob(binding);
    expect(limited.ledger.roleJobsRemaining(binding)).toBe(0);
    expect(() => limited.ledger.admitJob(binding)).toThrow('denied');
    expect(limited.ledger.admittedJobs).toBe(1);

    const free = setup({ maxToolJobs: 5 });
    const other = free.child();
    free.ledger.admitJob(other.binding);
    expect(free.ledger.roleJobsRemaining(other.binding)).toBeUndefined();
  });
});

describe('ResourceLedger：HTTP hop', () => {
  it('依 origin 補充桶、run 總量共用；退還同時還原桶與總量', () => {
    const f = setup();
    const url = 'http://target.example/';
    const first = f.ledger.admitHttpHop(url);
    expect(typeof first).toBe('function');
    f.ledger.admitHttpHop(url);
    expect(f.ledger.admitHttpHop(url)).toBe('http rate');
    expect(f.ledger.remainingHttpHops()).toBe(1);
    (first as () => void)();
    expect(f.ledger.remainingHttpHops()).toBe(2);
    expect(typeof f.ledger.admitHttpHop(url)).toBe('function');
    f.world.monotonic = 1000;
    expect(typeof f.ledger.admitHttpHop(url)).toBe('function');
    expect(f.ledger.httpRunTotalExhausted()).toBe(true);
    expect(f.ledger.admitHttpHop('http://other.example/')).toBe('http run total');
  });
});

describe('ResourceLedger：遙測與 adapter 快取', () => {
  it('發布登記到 execution；非 UUID 的 ref 只計數', () => {
    const f = setup();
    f.ledger.notePublished('e1', 'not-a-uuid');
    expect(f.ledger.publishedBy('e1')).toEqual(new Set(['not-a-uuid']));
    expect(f.ledger.telemetry('e1')).toMatchObject({ published: 1, publishedRefs: [] });
  });

  it('cookie jar 每題一份', () => {
    const f = setup();
    expect(f.ledger.cookieJar('X')).toBe(f.ledger.cookieJar('X'));
    expect(f.ledger.cookieJar('Y')).not.toBe(f.ledger.cookieJar('X'));
  });
});
