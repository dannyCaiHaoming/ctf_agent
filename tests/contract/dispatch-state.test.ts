import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import type { DispatchFacts } from '../../apps/launcher/src/control/dispatch-state.js';
import type { ControlOptions, Execution, ExecutionTelemetry, Role } from '../../apps/launcher/src/control/types.js';
import { addRootSession, createDispatch } from './helpers/state-machine-fixture.js';

// V23：DispatchState 單獨建構，不需要 ControlService 或 SDK client。
const telemetry = (): ExecutionTelemetry => ({ published: 0, publishedRefs: [], workbookEntries: 0, http: { ok: 0, failed: 0, statusCodes: {} }, job: { exited: 0, timedOut: 0, other: 0, exitCodes: [] }, cleanupUnknown: 0 });

function setup(over: { budget?: Partial<ControlOptions['budget']>; maxSolvers?: number } = {}) {
  const options = {
    budget: { maxModelCalls: 100, maxObservableTokens: 1000, ...over.budget }, expiresAt: Date.now() + 60_000, runId: 'A',
    challenges: [{ id: 'X' }, { id: 'Y' }], ...(over.maxSolvers === undefined ? {} : { maxConcurrentSolversPerChallenge: over.maxSolvers })
  } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const ended: string[] = [], cancelled: string[] = [];
  const counts = telemetry();
  const { dispatch: state, log } = createDispatch({ options, settings }, {
    onExecutionEnded: e => { ended.push(`${e.ref}:${e.state}`); },
    onExecutionCancelled: e => { cancelled.push(e.ref); },
    telemetryOf: () => counts
  });
  const root = addRootSession(state, options.expiresAt, Date.now());
  const ops = () => log.entries.map(e => e.op);
  return { state, options, root, ended, cancelled, counts, log, ops };
}

const facts = (over: Partial<DispatchFacts> = {}): DispatchFacts => ({ dispatchText: 'd', predatesRedirect: () => false, contextSaturated: () => false, recordDispatchText: () => undefined, ...over });
type Fixture = ReturnType<typeof setup>;

/** 宣告、登記、建立 execution，並視需要綁定子會話。 */
function dispatch(f: Fixture, over: { callID?: string; background?: boolean; challenge?: string; child?: string } = {}): Execution {
  const { callID = 'c1', background = true, challenge = 'X', child } = over;
  f.state.setDeclaration('root', 'domain-solver', { challenge });
  const consumed = f.state.registerDispatch(f.root, callID, { subagent_type: 'domain-solver', background }, facts());
  const execution = f.state.openExecution(f.root, { callID, role: 'domain-solver', taskID: undefined, background }, consumed);
  if (!background) f.state.openSyncWait(execution, 'fp');
  if (child) {
    f.state.takePending('root', 'domain-solver');
    f.state.addChildBinding({ sessionID: child, role: 'domain-solver', parentID: 'root', via: 'dispatch', dispatchCallID: callID, challengeId: challenge, scope: 'run', expiresAt: f.options.expiresAt, state: 'active', boundAt: Date.now() }, background);
    f.state.attachBoundExecution('root', callID, child);
  }
  return execution;
}

describe('DispatchState：宣告與派單登記', () => {
  it('宣告登記後只能消費一次，拒絕時宣告保留', () => {
    const f = setup();
    expect(f.state.checkDeclaration(f.root, { role: 'domain-solver', challenge: 'X' }, true)).toEqual({ role: 'domain-solver', challenge: 'X', version: undefined });
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'X' });
    expect(() => f.state.checkDeclaration(f.root, { role: 'domain-solver', challenge: 'X' }, true)).toThrow('challenge already declared');
    expect(() => f.state.registerDispatch(f.root, '', { subagent_type: 'domain-solver' }, facts())).toThrow('missing call id');
    expect(f.state.getDeclaration('root', 'domain-solver')).toEqual({ challenge: 'X' });
    expect(f.state.registerDispatch(f.root, 'c1', { subagent_type: 'domain-solver' }, facts())).toEqual({ challengeId: 'X' });
    expect(f.state.getDeclaration('root', 'domain-solver')).toBeUndefined();
    expect(f.state.pendingDispatch('root', 'domain-solver')).toMatchObject({ callID: 'c1', challengeId: 'X', dispatchText: 'd' });
    expect(() => f.state.checkDeclaration(f.root, { role: 'domain-solver', challenge: 'X' }, true)).toThrow('pending dispatch exists for role');
    f.state.takePending('root', 'domain-solver');
    expect(() => f.state.registerDispatch(f.root, 'c2', { subagent_type: 'domain-solver' }, facts())).toThrow('no challenge declared for role');
  });

  it('清除與到期、停止後讓宣告與待綁定派單失效', () => {
    const f = setup();
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'X' });
    expect(f.state.deleteDeclaration('root', 'domain-solver')).toBe(true);
    expect(f.state.deleteDeclaration('root', 'domain-solver')).toBe(false);
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'X' });
    f.state.live(f.root);
    f.root.expiresAt = 0;
    expect(() => f.state.live(f.root)).toThrow('binding lapsed');
    expect(f.state.getDeclaration('root', 'domain-solver')).toBeUndefined();
    f.root.expiresAt = Date.now() + 60_000;
    dispatch(f);
    f.state.setDeclaration('root', 'engineer', { challenge: 'X' });
    f.state.markRevoked(f.root);
    expect(() => f.state.live(f.root)).toThrow('session revoked');
    expect(f.state.pendingDispatch('root', 'domain-solver')).toBeUndefined();
    expect(f.state.getDeclaration('root', 'engineer')).toBeUndefined();
  });

  it('全部停止：同步取消在途 execution 並清掉派單狀態，且不觸發執行結束', () => {
    const f = setup();
    const e = dispatch(f, { child: 's1' });
    f.state.setDeclaration('root', 'engineer', { challenge: 'X' });
    f.state.markAllStopped();
    expect(e).toMatchObject({ state: 'cancelled', delivered: true, delivery: 'suppressed' });
    expect([...f.state.bindings.values()].map(b => b.state)).toEqual(['stopped', 'stopped']);
    expect(f.state.getDeclaration('root', 'engineer')).toBeUndefined();
    expect(f.cancelled).toEqual([e.ref]);
    expect(f.ended).toEqual([]);
    expect(() => f.state.live(f.root)).toThrow('run stopped');
  });

  it('並行計數：execution 與待綁定派單以呼叫計一次，超過上限即拒絕', () => {
    const f = setup();
    dispatch(f, { callID: 'c1' });
    expect(f.state.activeRoleCount('domain-solver', 'X')).toBe(1);
    expect(f.state.activeRoleCount('domain-solver', 'Y')).toBe(0);
    f.state.takePending('root', 'domain-solver');
    expect(() => f.state.checkDeclaration(f.root, { role: 'domain-solver', challenge: 'X' }, true)).toThrow('active domain-solver already exists');
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'X' });
    expect(() => f.state.registerDispatch(f.root, 'c2', { subagent_type: 'domain-solver' }, facts())).toThrow('active domain-solver already exists');
    expect(f.state.getDeclaration('root', 'domain-solver')).toEqual({ challenge: 'X' });
    const open = setup({ maxSolvers: 0 });
    dispatch(open);
    open.state.takePending('root', 'domain-solver');
    expect(open.state.checkDeclaration(open.root, { role: 'domain-solver', challenge: 'X' }, true)).toMatchObject({ challenge: 'X' });
  });

  it('清理中不可續接；只移除自己登記的那次清理', () => {
    const f = setup();
    const e = dispatch(f, { child: 's1' });
    e.state = 'completed';
    const resume = () => f.state.registerDispatch(f.root, 'r1', { subagent_type: 'domain-solver', task_id: 's1' }, facts());
    const first = Promise.resolve(), second = new Promise<void>(() => undefined);
    f.state.beginCleanup('s1', first);
    expect(resume).toThrow('previous execution cleanup still in progress');
    f.state.beginCleanup('s1', second);
    f.state.finishCleanup('s1', first);
    expect(resume).toThrow('previous execution cleanup still in progress');
    f.state.finishCleanup('s1', second);
    expect(resume()).toEqual({ challengeId: 'X' });
  });

  it('續接：進行中、身分不符、上層事實依序拒絕且不消費宣告', () => {
    const f = setup();
    const e = dispatch(f, { child: 's1' });
    const resume = (role: string, over: Partial<DispatchFacts> = {}) => f.state.registerDispatch(f.root, 'r1', { subagent_type: role, task_id: 's1' }, facts(over));
    expect(() => resume('engineer')).toThrow('task_id was created as domain-solver');
    expect(() => resume('domain-solver')).toThrow('execution still active');
    e.state = 'completed';
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'Y' });
    expect(() => resume('domain-solver')).toThrow('declared challenge differs');
    f.state.setDeclaration('root', 'domain-solver', { challenge: 'X' });
    const saturated = vi.fn(() => true);
    expect(() => resume('domain-solver', { predatesRedirect: () => true, contextSaturated: saturated })).toThrow('predates latest redirect');
    expect(saturated).not.toHaveBeenCalled();
    expect(() => resume('domain-solver', { contextSaturated: saturated })).toThrow('session context saturated');
    expect(f.state.getDeclaration('root', 'domain-solver')).toEqual({ challenge: 'X' });
    const texts: string[] = [];
    resume('domain-solver', { recordDispatchText: id => texts.push(id) });
    expect(texts).toEqual(['s1']);
    expect(f.state.getDeclaration('root', 'domain-solver')).toBeUndefined();
    expect(f.ops().at(-1)).toBe('dispatch.resume');
  });
});

describe('DispatchState：同步與背景的狀態轉移', () => {
  it('同步結算只轉移一次，執行結束只在結算位置觸發一次', () => {
    const f = setup();
    const e = dispatch(f, { background: false, child: 's1' });
    const c = f.state.syncCall('root', 'c1')!;
    expect(e.state).toBe('running');
    f.state.settleSync(c, 'completed');
    f.state.settleSync(c, 'failed');
    f.state.taskEvent('root', { callID: 'c1', state: 'error' });
    expect(e.state).toBe('completed');
    expect(f.ended).toEqual([`${e.ref}:completed`]);
    expect(f.ops().filter(op => op === 'sync.settled')).toHaveLength(1);
  });

  it('同步取消走取消通知，不觸發執行結束', () => {
    const f = setup();
    const e = dispatch(f, { background: false, child: 's1' });
    f.state.settleSync(f.state.syncCall('root', 'c1')!, 'cancelled');
    expect(f.cancelled).toEqual([e.ref]);
    expect(f.ended).toEqual([]);
  });

  it('背景啟動失敗：starting 不觸發執行結束，running 觸發一次且重播無效', () => {
    const starting = setup();
    const first = dispatch(starting);
    starting.state.taskEvent('root', { callID: 'c1', state: 'error', error: 'boom' });
    expect(first).toMatchObject({ state: 'failed', delivery: 'stop_reply', result: 'boom' });
    expect(starting.state.pendingDispatch('root', 'domain-solver')).toBeUndefined();
    expect(starting.ended).toEqual([]);
    const running = setup();
    const second = dispatch(running, { child: 's1' });
    running.state.taskEvent('root', { callID: 'c1', state: 'error' });
    running.state.taskEvent('root', { callID: 'c1', state: 'error' });
    expect(running.ended).toEqual([`${second.ref}:failed`]);
    expect(running.ops().filter(op => op === 'task.start.failed')).toHaveLength(1);
  });

  it('本地停止不改寫已結束的 execution，並釋放父會話等待', () => {
    const f = setup();
    const e = dispatch(f, { background: false, child: 's1' });
    f.state.releaseParentWait(e, 'solver_closure_grace_exhausted');
    expect(f.state.syncCall('root', 'c1')).toMatchObject({ state: 'done', facts: { reason: 'solver_closure_grace_exhausted' } });
    expect(f.state.pendingDispatch('root', 'domain-solver')).toBeUndefined();
    expect(e.isolationNotice).toBeUndefined();
    expect(f.state.cancelForStop(e)).toBe(true);
    expect(f.state.cancelForStop(e)).toBe(false);
    expect(e).toMatchObject({ state: 'cancelled', delivery: 'stop_reply' });
    const bg = setup();
    const background = dispatch(bg, { child: 's1' });
    bg.state.releaseParentWait(background, 'r');
    expect(background.isolationNotice).toBe('pending');
    expect(bg.state.hasOutstandingWork(Date.now())).toBe(true);
    bg.state.sendPendingNotice(background);
    bg.state.failPendingNotice(background);
    expect(background.isolationNotice).toBe('sent');
    bg.state.setIsolationNoticeAckMs(1000);
    expect(bg.state.hasOutstandingWork(background.isolationNoticeSentAt! + 999)).toBe(true);
    expect(bg.state.hasOutstandingWork(background.isolationNoticeSentAt! + 1000)).toBe(false);
  });

  it('完成通知排入佇列後由下一次模型請求標為已送達', () => {
    const f = setup();
    const e = dispatch(f, { child: 's1' });
    f.state.takePending('root', 'domain-solver');
    f.state.completeByNotice(e, 'completed', 'done');
    f.state.queueNotice(e, 'm1', false);
    expect(e).toMatchObject({ delivered: true, delivery: 'queued', resultFacts: { reason: 'missing_source' } });
    expect(f.state.hasOutstandingWork(Date.now())).toBe(true);
    f.state.consumeNotices('root', new Set(['m1']), 2);
    f.state.consumeNotices('root', new Set(['m1']), 3);
    expect(e.delivery).toBe('consumed');
    expect(f.ops().filter(op => op === 'task.delivered')).toHaveLength(1);
    expect(f.state.hasOutstandingWork(Date.now())).toBe(false);
  });

  it('完成回覆的重播快照不受之後的修改影響', () => {
    const f = setup();
    const reply = { bound: true, completionDisplays: [{ ref: 'r1' }] };
    f.state.rememberCompletionReply('k', reply);
    reply.completionDisplays.push({ ref: 'r2' });
    expect(f.state.completionReply('k')?.completionDisplays).toEqual([{ ref: 'r1' }]);
  });

  it('task.stop 只接受自己派出、未到期且仍可停止的子會話', () => {
    const f = setup();
    dispatch(f, { child: 's1' });
    const child = f.state.bindings.get('s1')!;
    expect(f.state.checkTaskStop(f.root, { task_id: 's1' })).toBe(child);
    expect(() => f.state.checkTaskStop(f.root, { task_id: 'nobody' })).toThrow('task handle');
    f.state.markRevoked(child);
    expect(() => f.state.checkTaskStop(f.root, { task_id: 's1' })).toThrow('task handle');
    f.state.setChildStop('s1', Promise.resolve({ state: 'stopped', resources: 'settled', sessionAbort: 'confirmed' }));
    expect(f.state.checkTaskStop(f.root, { task_id: 's1' })).toBe(child);
    child.expiresAt = 0;
    expect(() => f.state.checkTaskStop(f.root, { task_id: 's1' })).toThrow('task expired');
  });
});

describe('DispatchState：salvage', () => {
  it('未開啟時不建立；開啟時於停止完成後只封存一次', async () => {
    const off = setup();
    const ignored = dispatch(off, { child: 's1' });
    off.state.beginSalvage(ignored);
    expect(off.state.hasSalvage(ignored)).toBe(false);
    expect(off.state.salvageLine(ignored)).toBeUndefined();

    const f = setup({ budget: { allowIsolationSalvageSummary: true } });
    const e = dispatch(f, { child: 's1' });
    let stop!: () => void;
    f.state.beginSalvage(e, new Promise<void>(resolve => { stop = resolve; }));
    f.state.beginSalvage(e);
    expect(e.salvageSealed).toBeUndefined();
    expect(f.state.salvageLine(e)).toBeDefined();
    f.counts.published = 2;
    stop();
    await vi.waitFor(() => expect(e.salvageSealed).toMatchObject({ execution: e.ref, published: 2 }));
    f.counts.published = 3;
    f.state.beginSalvage(e);
    expect(e.salvageSealed?.published).toBe(2);
    expect(e.salvageSealed?.stopFailed).toBeUndefined();
  });
});

describe('DispatchState：V26.4 派發時間下限 180 秒', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const REFUSED = 'insufficient remaining time for new dispatch', RESERVE = { minDispatchRemainingMs: 180_000 };
  const LIMITED = ['domain-solver', 'recovery-critic', 'static-analyst'] as const;
  /** 凍結時間，讓 run 剛好剩 `ms`。 */
  const left = (f: Fixture, ms: number) => { vi.spyOn(Date, 'now').mockReturnValue(f.options.expiresAt - ms); };
  const start = (budget: Partial<ControlOptions['budget']> = {}) => { const f = setup({ budget: { allowParallelStaticAnalysis: true, ...budget } }); left(f, 600_000); return f; };
  /** recovery-critic 直接派發，不經宣告；verifier 的宣告須帶版本。 */
  const declarationOf = (role: Role) => role === 'recovery-critic' ? undefined : { challenge: 'X', ...(role === 'verifier' ? { version: 'v1' } : { focusIds: [3, 5] }) };
  const declare = (f: Fixture, role: Role) => { const record = declarationOf(role); if (record) f.state.setDeclaration('root', role, record); return record; };
  const register = (f: Fixture, role: Role, callID: string, taskID?: string) =>
    f.state.registerDispatch(f.root, callID, { subagent_type: role, background: true, ...(taskID ? { task_id: taskID } : {}) }, facts());
  /** 已結束、可續接的子會話。 */
  function settled(f: Fixture, role: Role) {
    declare(f, role);
    const consumed = register(f, role, 'c1'), execution = f.state.openExecution(f.root, { callID: 'c1', role, taskID: undefined, background: true }, consumed);
    f.state.takePending('root', role);
    f.state.addChildBinding({ sessionID: 's1', role, parentID: 'root', via: 'dispatch', dispatchCallID: 'c1', ...(consumed.challengeId ? { challengeId: consumed.challengeId } : {}), scope: 'run',
      expiresAt: f.options.expiresAt, state: 'active', boundAt: Date.now() }, true);
    f.state.attachBoundExecution('root', 'c1', 's1');
    execution.state = 'completed';
  }

  it.each(LIMITED.flatMap(role => [[role, 'new'], [role, 'resume']] as const))('%s %s：114000／179999 拒絕並保留宣告與 focus，同一宣告在 180000 可用', (role, kind) => {
    const f = start(RESERVE), taskID = kind === 'resume' ? 's1' : undefined;
    if (taskID) settled(f, role);
    const declared = declare(f, role), before = f.ops();
    for (const ms of [114_000, 179_999]) {
      left(f, ms);
      expect(() => register(f, role, 'r1', taskID), String(ms)).toThrow(REFUSED);
      expect(f.state.getDeclaration('root', role), String(ms)).toEqual(declared);
      expect(f.state.pendingDispatch('root', role), String(ms)).toBeUndefined();
      expect(f.ops(), String(ms)).toEqual(before);
    }
    left(f, 180_000);
    expect(register(f, role, 'r1', taskID)).toEqual(declared ? { challengeId: 'X', focusIds: [3, 5] } : taskID ? { challengeId: undefined } : {});
    expect(f.state.getDeclaration('root', role)).toBeUndefined();
    expect(f.ops().at(-1)).toBe(taskID ? 'dispatch.resume' : 'dispatch.register');
  });

  it.each(LIMITED)('%s：180001 允許新派', role => {
    const f = start(RESERVE);
    declare(f, role);
    left(f, 180_001);
    expect(() => register(f, role, 'c1')).not.toThrow();
  });

  it('verifier 不受時間下限限制，新派與續接都放行', () => {
    const fresh = start(RESERVE);
    declare(fresh, 'verifier');
    left(fresh, 114_000);
    expect(register(fresh, 'verifier', 'c1')).toEqual({ challengeId: 'X', version: 'v1' });
    const resumed = start(RESERVE);
    settled(resumed, 'verifier');
    declare(resumed, 'verifier');
    left(resumed, 10);
    expect(register(resumed, 'verifier', 'r1', 's1')).toEqual({ challengeId: 'X', version: 'v1' });
  });

  it.each([114_000, 59_999, 10])('缺鍵時剩 %i ms 仍直接放行新派與續接：60 秒只屬於回合判斷', ms => {
    for (const role of LIMITED) {
      const fresh = start();
      declare(fresh, role);
      left(fresh, ms);
      expect(() => register(fresh, role, 'c1'), role).not.toThrow();
      const resumed = start();
      settled(resumed, role);
      left(resumed, ms);
      expect(() => register(resumed, role, 'r1', 's1'), role).not.toThrow();
    }
  });
});
