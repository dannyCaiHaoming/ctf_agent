import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../apps/launcher/src/control/audit-log.js';
import { ChildFlows } from '../../apps/launcher/src/control/child-flows.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../apps/launcher/src/control/dispatch-state.js';
import { ResourceLedger } from '../../apps/launcher/src/control/resource-ledger.js';
import { SolverLifecycle } from '../../apps/launcher/src/control/solver-lifecycle.js';
import type { Binding, ControlOptions, Resource } from '../../apps/launcher/src/control/types.js';

// V23：ChildFlows 搭真的狀態機與 audit；SDK、job、callback 用窄假件，佇列由測試提供（本類不自建佇列）。
const T0 = 1_000_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
afterEach(() => { vi.useRealTimers(); });

const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const flush = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  const world = { stopReason: undefined as string | undefined, snapshotFails: false };
  const client = {
    session: {
      abort: vi.fn(async (): Promise<{ data: boolean }> => ({ data: true })),
      promptAsync: vi.fn(async (_input: { messageID: string; sessionID: string }) => ({ data: {} })),
      messages: vi.fn(async () => ({ data: [] as never[] })),
      get: vi.fn(async () => ({ data: undefined })),
      children: vi.fn(async () => ({ data: [] }))
    }
  };
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000, allowIsolationSalvageSummary: true }, expiresAt: T0 + 600_000, runId: 'A',
    challenges: [{ id: 'X' }], client } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const dispatch: DispatchState = new DispatchState({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    onExecutionEnded: execution => flows.executionEnded(execution), onExecutionCancelled: () => undefined, telemetryOf: execution => ledger.telemetry(execution)
  });
  const log: AuditLog = new AuditLog(dispatch.bindings, () => undefined);
  const solver = new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch,
    models: () => ({ recordsForExecution: () => [], confirmedCompactions: () => [] }), stopped: () => Boolean(world.stopReason), rootSessionId: () => 'root', timeReserve: () => undefined
  });
  const ledger: ResourceLedger = new ResourceLedger({
    options: () => options, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch, solver: () => solver,
    httpLedger: () => ({ settled: () => undefined }), publicationSnapshot: () => []
  }, { perSecond: 1, burst: 2, maxHopsPerRun: 3 }, () => 0);
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => T): Promise<T> => { const result = tail.then(fn); tail = result.catch(() => undefined); return result; };
  const jobs = { cancelAll: vi.fn(async () => undefined) };
  const flows: ChildFlows = new ChildFlows({
    options: () => options, settings: () => settings, dispatch: () => dispatch, solver: () => solver, ledger: () => ledger,
    skills: () => ({ dispatchTexts: new Map(), recordDispatchText: () => undefined }), jobs: () => jobs,
    callbacks: () => ({ closeSession: async () => undefined, closeAll: async () => undefined }), models: () => ({ isolatedChildStops: 1 }),
    record: (...entry) => log.record(...entry), serial, stopReason: () => world.stopReason, rootSessionId: () => 'root',
    roots: () => { throw new Error('unused'); }, publicationSnapshot: () => [],
    resourceSnapshot: () => { if (world.snapshotFails) throw new Error('snapshot unavailable'); return ledger.resourceSnapshot(); },
    observeModelMessages: () => undefined
  }, 1_000);
  const root: Binding = { sessionID: 'root', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
  dispatch.addBinding(root);
  const execution = dispatch.openExecution(root, { callID: 'c1', role: 'domain-solver', taskID: 's1', background: true }, { challengeId: 'X' });
  const binding: Binding & { parentID: string } = { sessionID: 's1', role: 'domain-solver', parentID: 'root', via: 'dispatch', challengeId: 'X', scope: 'run',
    expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
  dispatch.addChildBinding(binding, true);
  const start = log.entries.length;
  /** 建置之後新增的 audit；`op` 加上喚醒結果等可辨識欄位。 */
  const trail = () => log.entries.slice(start).map(e => {
    const outcome = (e.detail as { outcome?: unknown } | undefined)?.outcome;
    return `${e.op}${typeof outcome === 'string' ? `:${outcome}` : ''}${e.allow ? '' : '!'}`;
  });
  const notice = (messageID: string, state = 'interrupted') => ({ messageID, parts: [{ type: 'text', synthetic: true,
    text: `<background-result kind="subagent" sessionID="s1" state="${state}" description="[ctf:${execution.ref}]">\nstopped\n</background-result>` }] });
  const resource = (): Resource => ({ run: 'A', sessionID: 's1', challengeId: 'X', callID: 'r1', tool: 'workspace.list', execution: execution.ref,
    state: 'active', controller: new AbortController(), deadline: T0 + 60_000 });
  return { world, client, jobs, log, dispatch, ledger, flows, binding, execution, trail, notice, resource };
}

describe('ChildFlows：喚醒父會話與原生通知', () => {
  it('喚醒先到：送出一次，之後的喚醒訊息與伴隨通知不再重送', async () => {
    const f = setup();
    await f.flows.isolateChildReliabilityStop('s1', 'model_timeout');
    expect(f.client.session.promptAsync).toHaveBeenCalledTimes(1);
    expect(f.trail()).toEqual(['task.cancel', 'revoke', 'aborted', 'task.stop.result', 'model.child_isolated', 'model.child_isolated.wake:sent']);
    expect(f.execution.isolationNotice).toBe('sent');
    const wakeID = f.client.session.promptAsync.mock.calls[0]![0].messageID;
    expect((await f.flows.receiveCompletion('root', f.notice(wakeID, 'error'))).refs).toEqual([f.execution.ref]);
    expect(f.execution).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: wakeID });
    // 伴隨的原生通知只登記配對，不再交付第二次，也不被當成重複完成拒絕。
    expect((await f.flows.receiveCompletion('root', f.notice('native-1'))).refs).toEqual([]);
    expect((await f.flows.receiveCompletion('root', f.notice('native-1'))).refs).toEqual([]);
    expect(f.execution.isolationCompanionMessageID).toBe('native-1');
    expect(f.trail().slice(6)).toEqual(['task.result']);
  });

  it('原生通知先到：喚醒在佇列內重查後記 already_delivered，不送出', async () => {
    const f = setup();
    const abort = deferred<{ data: boolean }>();
    f.client.session.abort.mockImplementationOnce(() => abort.promise);
    const isolated = f.flows.isolateChildReliabilityStop('s1', 'model_timeout');
    await flush();
    expect((await f.flows.receiveCompletion('root', f.notice('native-1'))).refs).toEqual([f.execution.ref]);
    abort.resolve({ data: true });
    await isolated;
    expect(f.client.session.promptAsync).not.toHaveBeenCalled();
    expect(f.execution.isolationNotice).toBe('delivered');
    expect(f.trail()).toEqual(['task.cancel', 'revoke', 'task.result', 'aborted', 'task.stop.result', 'model.child_isolated', 'model.child_isolated.wake:already_delivered']);
  });

  it('喚醒逾時記 failed 一次，不拋出', async () => {
    const f = setup();
    f.client.session.promptAsync.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const isolated = f.flows.isolateChildReliabilityStop('s1', 'model_timeout');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(isolated).resolves.toMatchObject({ state: 'stopped' });
    expect(f.execution.isolationNotice).toBe('failed');
    expect(f.trail().slice(-1)).toEqual(['model.child_isolated.wake:failed!']);
  });
});

describe('ChildFlows：停止', () => {
  it('重複停止回傳同一個 Promise，只撤銷、abort 與記錄一次', async () => {
    const f = setup();
    const first = f.flows.stopChild(f.binding);
    expect(f.flows.stopChild(f.binding, true)).toBe(first);
    expect(f.binding.state).toBe('revoked');
    await expect(first).resolves.toEqual({ executionRef: f.execution.ref, state: 'stopped', resources: 'settled', sessionAbort: 'confirmed' });
    expect(f.client.session.abort).toHaveBeenCalledTimes(1);
    expect(f.trail()).toEqual(['task.cancel', 'revoke', 'aborted', 'task.stop.result']);
  });

  it('隔離重複呼叫回傳同一個 Promise', async () => {
    const f = setup();
    const first = f.flows.isolateChildReliabilityStop('s1', 'model_timeout');
    expect(f.flows.isolateChildReliabilityStop('s1', 'model_timeout')).toBe(first);
    await first;
    expect(f.trail().filter(op => op === 'model.child_isolated')).toHaveLength(1);
  });

  it('資源超過 4 秒未結束才標 cleanup_unknown', async () => {
    const f = setup();
    const resource = f.resource();
    resource.done = new Promise(() => undefined);
    f.ledger.register('s1/r1', resource, {});
    const stopped = f.flows.stopChild(f.binding);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(resource.controller.signal.aborted).toBe(true);
    expect(resource.state).toBe('active');
    await vi.advanceTimersByTimeAsync(1);
    await expect(stopped).resolves.toMatchObject({ state: 'unknown', resources: 'unknown', sessionAbort: 'confirmed' });
    expect(resource).toMatchObject({ state: 'unknown', result: 'cleanup_unknown' });
    expect(f.trail()).toEqual(['task.cancel', 'revoke', 'tool.settled!', 'aborted', 'task.stop.result!']);
  });
});

describe('ChildFlows：上限停止的失敗分支', () => {
  const capped = (f: ReturnType<typeof setup>) => {
    f.dispatch.setLocalStop(f.execution, 'closureCapStop', { reason: 'solver_closure_grace_exhausted', refs: [] });
    f.dispatch.releaseParentWait(f.execution, 'solver_closure_grace_exhausted');
    return f.flows.stopCappedChild(f.binding, f.execution, f.execution.closureCapStop!, 'solver_closure_grace_exhausted', 'solver.closure.cap');
  };

  it('停止 Promise 失敗：記 stop failed、封存清單標 stopFailed，仍喚醒父會話', async () => {
    const f = setup();
    f.world.snapshotFails = true;
    await capped(f);
    expect(f.trail()).toEqual(['task.cancel', 'revoke', 'aborted', 'task.stop.result!', 'solver.closure.cap.settled!', 'solver.closure.cap.wake:sent']);
    expect(f.execution.salvageSealed?.stopFailed).toBe(true);
  });

  it('stopChild 同步拋錯：保底撤銷並終止 execution，再結算與喚醒', async () => {
    const f = setup();
    vi.spyOn(f.flows, 'stopChild').mockImplementation(() => { throw new Error('synthetic'); });
    await capped(f);
    expect(f.binding.state).toBe('revoked');
    expect(f.execution).toMatchObject({ state: 'cancelled', delivery: 'stop_reply' });
    expect(f.trail()).toEqual(['task.stop.result!', 'solver.closure.cap.settled!', 'solver.closure.cap.wake:sent']);
  });
});

describe('ChildFlows：完成通知重播', () => {
  it('同一訊息重播不重做轉移；換訊息視為重複完成', async () => {
    const f = setup();
    const first = await f.flows.receiveCompletion('root', f.notice('m1', 'completed'));
    expect(first.refs).toEqual([f.execution.ref]);
    expect([...first.replayed]).toEqual([]);
    expect(f.execution).toMatchObject({ state: 'completed', delivered: true, delivery: 'queued' });
    const again = await f.flows.receiveCompletion('root', f.notice('m1', 'completed'));
    expect(again.refs).toEqual([f.execution.ref]);
    expect([...again.replayed]).toEqual([f.execution.ref]);
    await expect(f.flows.receiveCompletion('root', f.notice('m2', 'completed'))).rejects.toThrow('duplicate completion');
    expect(f.trail()).toEqual(['task.completion', 'task.result', 'task.completion.replayed', 'task.completion.ignored']);
  });

  it('run 已停止時抑制送達並拒絕', async () => {
    const f = setup();
    f.world.stopReason = 'cancelled';
    await expect(f.flows.receiveCompletion('root', f.notice('m1', 'completed'))).rejects.toThrow('run stopped');
    expect(f.execution.delivery).toBe('suppressed');
    expect(f.trail()).toEqual(['task.completion', 'task.result']);
  });
});
