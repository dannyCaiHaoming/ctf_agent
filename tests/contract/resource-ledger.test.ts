import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditRecord, ControlOptions, OutputSource, Resource, Role } from '../../apps/launcher/src/control/types.js';
import { fingerprintJson } from '../../apps/launcher/src/progress-ledger.js';
import { createStateMachineScenario } from './helpers/state-machine-fixture.js';

// V23：ResourceLedger 只搭真的 DispatchState 與 SolverLifecycle，不需要 ControlService 或 SDK client。
const T0 = 1_000_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

const limits = { perSecond: 1, burst: 2, maxHopsPerRun: 3 };

function setup(budget: Partial<ControlOptions['budget']> = {}) {
  const world = { monotonic: 0, onAudit: (_record: AuditRecord): void => undefined };
  const httpSettled: Array<[string, string]> = [];
  const scenario = createStateMachineScenario({
    t0: T0, budget, pacing: limits,
    timeReserve: () => undefined,
    monotonicNow: () => world.monotonic,
    onAudit: record => { world.onAudit(record); },
    onHttpSettled: (challenge, result) => { httpSettled.push([challenge, result]); }
  });
  const { ledger, solver, dispatch, log, options } = scenario;
  const child = (sessionID = 's1', role: Role = 'domain-solver') => scenario.openChild(sessionID, role);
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

  it('http.batch 的 started 事實只交給實驗判定：指紋、審計、快照與 Resource 都不受影響，重複結算最多一次', () => {
    const settle = (started?: boolean[]) => {
      const f = setup();
      const { execution } = f.child();
      const call = f.resource('k1', 'http.batch', { execution: execution.ref });
      f.ledger.setOutcome(call, { status: 'batch', results: ['timeout', 'timeout'] });
      for (let i = 0; i < 2; i++) f.ledger.settleResource(call, 'timeout', undefined, undefined, undefined, undefined, started);
      return { count: f.solver.experimentsSince('X', -1), detail: f.settledRecords().map(e => e.detail), snapshot: f.ledger.resourceSnapshot().map(r => ({ ...r, execution: 'e' })), keys: Object.keys(call).sort() };
    };
    const none = settle(), unsent = settle([false, false]), sent = settle([false, true]);
    expect([none.count, unsent.count, sent.count]).toEqual([0, 0, 1]);
    for (const other of [unsent, sent]) expect({ ...other, count: 0 }).toEqual(none);
    expect(Object.keys(sent.snapshot[0]!).sort()).toEqual(['callID', 'challengeId', 'deadline', 'execution', 'outcome', 'result', 'run', 'sessionID', 'state', 'tool']);
    expect(JSON.stringify([sent.snapshot, sent.detail])).not.toMatch(/started/i);
  });

  it('cleanup_unknown 後的遲到確認不因 started 補計實驗', () => {
    const f = setup();
    const { execution } = f.child();
    const call = f.resource('k1', 'http.batch', { execution: execution.ref });
    f.ledger.setOutcome(call, { status: 'batch', results: ['timeout'] });
    f.ledger.settleResource(call, 'cleanup_unknown', undefined, undefined, undefined, undefined, [true]);
    f.ledger.settleResource(call, 'timeout', undefined, undefined, undefined, undefined, [true]);
    expect(f.solver.experimentsSince('X', -1)).toBe(0);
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

describe('ResourceLedger：http.batch 失敗計數', () => {
  const none = { connectionReset: 0, timeout: 0, cancelled: 0, other: 0 };
  const settle = (results: unknown[] | undefined, tool = 'http.batch') => {
    const f = setup();
    const call = f.resource('k1', tool);
    if (results) f.ledger.setOutcome(call, { status: 'batch', results });
    f.ledger.settleResource(call, 'completed');
    return { f, detail: f.settledRecords()[0]!.detail as Record<string, unknown> };
  };

  it.each<[string, unknown[], Record<string, number>]>([
    ['全部 connection reset', ['connection reset', 'connection reset'], { total: 2, ok: 0, failed: 2, ...none, connectionReset: 2 }],
    ['部分成功（任何數字狀態碼都算 ok）', [200, 'connection reset', 500], { total: 3, ok: 2, failed: 1, ...none, connectionReset: 1 }],
    ['逾時、取消與其他字串', ['timeout', 'cancelled', 'connection refused', 'http rate', 'error'], { total: 5, ok: 0, failed: 5, ...none, timeout: 1, cancelled: 1, other: 3 }],
    ['非數字非字串的項目仍算 failed 與 other', [null, {}, true, undefined, 204], { total: 5, ok: 1, failed: 4, ...none, other: 4 }]
  ])('%s', (_name, results, expected) => {
    const summary = settle(results).detail.httpBatch as Record<string, number>;
    expect(summary).toEqual(expected);
    expect(summary.ok! + summary.failed!).toBe(summary.total);
    expect(summary.connectionReset! + summary.timeout! + summary.cancelled! + summary.other!).toBe(summary.failed);
  });

  it('只寫進 tool.settled 稽核：指紋與快照不含計數；其他工具與沒有 results 的批次不寫', () => {
    const results = ['timeout', 200];
    const { f, detail } = settle(results);
    expect(detail.outcomeFingerprint).toBe(fingerprintJson({ tool: 'http.batch', result: 'completed', status: 'batch', results }).slice(0, 16));
    expect(JSON.stringify(f.ledger.resourceSnapshot())).not.toContain('httpBatch');
    expect(settle(results, 'http.request').detail).not.toHaveProperty('httpBatch');
    expect(settle(undefined).detail).not.toHaveProperty('httpBatch');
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
