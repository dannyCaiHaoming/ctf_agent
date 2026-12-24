import { beforeEach, describe, expect, it, vi } from 'vitest';
import { completionText, syncText } from '../../apps/opencode-plugin/src/display.js';
import type { Publication } from '../../apps/launcher/src/artifact-tools.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { isFirstSolverTurnPastHalfway } from '../../apps/launcher/src/control/execution-facts.js';
import type { ControlOptions, Execution } from '../../apps/launcher/src/control/types.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { parseResult } from './helpers/control-service-harness.js';
import { createNativeFixture, type NativeFixtureOptions } from './helpers/native-dispatch-fixture.js';
import { addRootSession, createDispatch, createIdleSolver, openChildSession } from './helpers/state-machine-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { rawEntry } from './helpers/workbook-fixtures.js';

// V26.2：首輪剩餘牆鐘過半且無候選的唯讀事實。全合成：不連線、不跑模型，時間一律由測試推進。
const T0 = Date.UTC(2026, 0, 1);
/** 期限 3 分鐘，於 T0 派發時半程正好是 T0+90_000。 */
const LEFT = 180_000, HALF = 90_000;
const at = (ms: number) => { vi.setSystemTime(T0 + ms); };
/** 清理前先還原時鐘：服務停止流程要用真的時間。 */
const temp = useTempCleanup({ before: () => { vi.useRealTimers(); }, after: () => { vi.restoreAllMocks(); } });
// 先凍結 T0 才建 service，派發時間與期限因此都是定值；只換 Date，非同步流程仍用真的計時器。
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }); });

const FIVE = { experiments_since_workbook: 0, compactions: 0, calls_since_compaction: 0, experiments_since_hypothesis: 0, hypothesis_written: false };
const SIX = { ...FIVE, first_turn_half_elapsed_no_candidate: true };
const TOKEN = ', first_turn_half_elapsed_no_candidate=true';

describe('isFirstSolverTurnPastHalfway（V26.2 §2.1）', () => {
  const execution = (over: Partial<Execution> = {}) => ({ ref: 'r1', run: 'A', challengeId: 'X', role: 'domain-solver', state: 'running', dispatchedAt: 0, ...over }) as Execution;
  const first = execution();

  it.each([
    ['偶數：半程前 1 ms', 1000, 499, false], ['偶數：等號成立', 1000, 500, true], ['偶數：半程後 1 ms', 1000, 501, true],
    ['到期', 1000, 1000, true], ['過期', 1000, 5000, true],
    ['奇數：500 不足半程', 1001, 500, false], ['奇數：501', 1001, 501, true], ['只剩 1 ms：起點', 1, 0, false], ['只剩 1 ms：到期', 1, 1, true]
  ])('%s', (_, span, elapsed, expected) => {
    // 平移起點不得改變結果：分母是派發當時的剩餘時間，不是絕對期限。
    for (const start of [0, T0]) {
      const e = execution({ dispatchedAt: start });
      expect(isFirstSolverTurnPastHalfway([e], e, start + elapsed, start + span)).toBe(expected);
    }
  });

  it('時間缺漏、非有限、倒置或早於派發時一律不成立', () => {
    expect(isFirstSolverTurnPastHalfway([first], first, 600, 1000)).toBe(true);
    for (const dispatchedAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const e = execution({ dispatchedAt: dispatchedAt as number });
      expect(isFirstSolverTurnPastHalfway([e], e, 600, 1000), String(dispatchedAt)).toBe(false);
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isFirstSolverTurnPastHalfway([first], first, bad, 1000), `now ${bad}`).toBe(false);
      expect(isFirstSolverTurnPastHalfway([first], first, 600, bad), `expiresAt ${bad}`).toBe(false);
    }
    // 兩個有限數相減仍可能溢位。
    const far = execution({ dispatchedAt: -Number.MAX_VALUE });
    expect(isFirstSolverTurnPastHalfway([far], far, 0, Number.MAX_VALUE)).toBe(false);
    const late = execution({ dispatchedAt: 1000 });
    expect(isFirstSolverTurnPastHalfway([late], late, 2000, 1000)).toBe(false);
    expect(isFirstSolverTurnPastHalfway([late], late, 2000, 999)).toBe(false);
    expect(isFirstSolverTurnPastHalfway([late], late, 999, 1001)).toBe(false);
  });

  it('首次依記錄順序取同 run、同題的第一筆 domain-solver，不論它是否已結束', () => {
    const recon = execution({ ref: 'r0', role: 'recon' }), second = execution({ ref: 'r2' });
    const check = (records: Execution[], e: Execution) => isFirstSolverTurnPastHalfway(records, e, 900, 1000);
    expect(check([recon, first], first)).toBe(true);
    expect(check([recon, first, second], second)).toBe(false);
    for (const state of ['failed', 'cancelled', 'completed'] as const) expect(check([execution({ state }), second], second), state).toBe(false);
    expect(check([execution({ ref: 'b', run: 'B' }), execution({ ref: 'y', challengeId: 'Y' }), first], first)).toBe(true);
    expect(check([], first)).toBe(false);
    for (const challengeId of [undefined, '']) { const e = execution({ challengeId }); expect(check([e], e), String(challengeId)).toBe(false); }
  });

  it('角色與 ref 錯配，或同 ref 的派發時間與宿主記錄不一致時不成立', () => {
    const recon = execution({ ref: 'r0', role: 'recon' }), records = [recon, first];
    expect(isFirstSolverTurnPastHalfway(records, execution({ ref: 'r0' }), 900, 1000)).toBe(false);
    expect(isFirstSolverTurnPastHalfway(records, execution({ role: 'recon' }), 900, 1000)).toBe(false);
    expect(isFirstSolverTurnPastHalfway([execution({ dispatchedAt: undefined })], first, 900, 1000)).toBe(false);
    expect(isFirstSolverTurnPastHalfway([execution({ dispatchedAt: 1 })], first, 900, 1000)).toBe(false);
    expect(isFirstSolverTurnPastHalfway([execution()], first, 900, 1000)).toBe(true); // 內容一致的副本可以。
  });
});

it('SolverLifecycle 未注入查詢時省略該鍵', () => {
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000 }, expiresAt: T0 + LEFT, runId: 'A', challenges: [{ id: 'X' }] } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const { dispatch, log } = createDispatch({ options, settings }, { onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined, telemetryOf: () => { throw new Error('unused'); } });
  const solver = createIdleSolver({ options, settings, dispatch, log });
  const { binding } = openChildSession(dispatch, addRootSession(dispatch, options.expiresAt, T0), 's1', 'domain-solver', 'X', options.expiresAt, T0);
  at(HALF);
  expect(solver.contextSnapshot(binding).cadence).toEqual(FIVE);
});

/** 完整 service（含 store 與可監聽的 promptAsync），以正式派發路徑建立 execution。 */
function fixture(options: Partial<NativeFixtureOptions> = {}) {
  const f = createNativeFixture(temp, { runId: 'A', expiresInMs: LEFT, ...options });
  const inner = internalsOf(f.c);
  const record = (ref: string) => inner.executions.get(ref)!;
  const decision = (ref: string) => inner.decisionFacts(record(ref));
  const project = async (sid: string, visible?: string, placement = 'tool.execute.after') => {
    const res = await f.prepare(sid, placement, visible);
    return { version: res.version as string, unchanged: res.unchanged as boolean | undefined, payload: res.text === undefined ? undefined : parseResult(res) };
  };
  /** 兩個讀取面必須一致：回傳共同的判斷；不一致時測試失敗。 */
  const elapsed = async (sid: string, ref: string) => {
    const projected = (await project(sid)).payload.state.cadence, facts = decision(ref);
    if ('firstTurnHalfElapsedNoCandidate' in facts) expect(facts.firstTurnHalfElapsedNoCandidate).toBe(true);
    if ('first_turn_half_elapsed_no_candidate' in projected) expect(projected.first_turn_half_elapsed_no_candidate).toBe(true);
    expect('first_turn_half_elapsed_no_candidate' in projected).toBe('firstTurnHalfElapsedNoCandidate' in facts);
    return 'firstTurnHalfElapsedNoCandidate' in facts;
  };
  const candidate = async (sid: string, extra: object = {}) => (await f.exec(sid, 'recon.note', { slot: 'candidate', text: 'synthetic candidate', ...extra })).id as number;
  const pack = async (sid: string) => {
    await f.write(sid, 'work/c.txt', 'candidate');
    await f.exec(sid, 'package.publish', { candidate: { ref: await f.publish(sid, 'work/c.txt'), start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
  };
  return { ...f, inner, record, decision, project, elapsed, candidate, pack };
}

describe('首次派發與隔離', () => {
  it('以派發當時的剩餘時間為分母：run 開始後才派發，半程隨之後移', async () => {
    const f = fixture();
    at(60_000);
    const ref = await f.dispatch('sx');
    for (const [ms, expected] of [[HALF, false], [119_999, false], [120_000, true]] as const) { at(ms); expect(await f.elapsed('sx', ref), String(ms)).toBe(expected); }
  });

  it('先派其他角色不搶首輪；其他角色自己沒有這個事實', async () => {
    const f = fixture({ budget: { allowParallelStaticAnalysis: true } });
    const recon = await f.dispatch('sr', { role: 'recon' }), solver = await f.dispatch('sx'), analyst = await f.dispatch('sa', { role: 'static-analyst' });
    at(HALF);
    expect(await f.elapsed('sx', solver)).toBe(true);
    for (const [sid, ref] of [['sr', recon], ['sa', analyst]] as const) {
      expect((await f.project(sid)).payload.state, sid).not.toHaveProperty('cadence');
      expect(f.decision(ref), sid).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    }
  });

  it('同題第二次新派與 task_id 續接都不是首輪；另一題各算各的', async () => {
    const f = fixture({ ids: ['X', 'Y'] });
    const first = await f.dispatch('s1');
    await f.complete('s1');
    const second = await f.dispatch('s2');
    await f.complete('s2');
    const resumed = await f.dispatch('s1', { resume: true });
    const other = await f.dispatch('sy', { challenge: 'Y' });
    expect(resumed).not.toBe(first);
    expect(f.record(resumed).childID).toBe(f.record(first).childID);
    at(LEFT - 1);
    expect(await f.elapsed('s1', resumed)).toBe(false);
    expect(f.decision(second)).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    expect(await f.elapsed('sy', other)).toBe(true);
    await f.candidate('sy');
    expect(await f.elapsed('sy', other)).toBe(false);
    expect(f.decision(first)).toMatchObject({ firstTurnHalfElapsedNoCandidate: true }); // Y 的候選不影響 X 的首輪。
  });

  it('首次派發啟動失敗仍佔用首輪', async () => {
    const f = fixture();
    f.h.setIdentity('s0', 'domain-solver');
    await f.assign('domain-solver');
    await f.before('failed-call', { subagent_type: 'domain-solver', background: true });
    await f.c.handle('root', 'task.event', { callID: 'failed-call', state: 'error', error: 'synthetic start failure' });
    const ref = await f.dispatch('sx');
    expect([...f.inner.executions.values()].map(e => e.state)).toEqual(['failed', 'running']);
    at(LEFT - 1);
    expect(await f.elapsed('sx', ref)).toBe(false);
  });
});

describe('候選與打包', () => {
  it('proposed 候選抑制，撤盡後恢復；雙提案只撤一筆仍抑制', async () => {
    const f = fixture(), ref = await f.dispatch('sx');
    at(HALF);
    expect(await f.elapsed('sx', ref)).toBe(true);
    const [a, b] = [await f.candidate('sx'), await f.candidate('sx', { text: 'another synthetic candidate' })];
    expect(await f.elapsed('sx', ref)).toBe(false);
    await f.candidate('sx', { status: 'withdrawn', supersedes: a });
    expect(await f.elapsed('sx', ref)).toBe(false);
    await f.candidate('sx', { status: 'withdrawn', supersedes: b });
    expect(await f.elapsed('sx', ref)).toBe(true);
    rawEntry(f.store!, 'X', { slot: 'candidate', text: 'raw row written before status existed' });
    expect(await f.elapsed('sx', ref)).toBe(false);
  });

  it('只有同 run、同題的 package 抑制', async () => {
    const f = fixture(), ref = await f.dispatch('sx');
    at(HALF);
    await f.write('sx', 'work/a.txt', 'synthetic'); await f.publish('sx', 'work/a.txt');
    expect(await f.elapsed('sx', ref)).toBe(true);
    const publication = (kind: string, run = 'A', challenge = 'X') => ({ ref: `${kind}-${run}-${challenge}`, sha256: '0', size: 1, source: { run, challenge, kind } }) as unknown as Publication;
    const others = [...['file', 'http', 'job', 'recon'].map(kind => publication(kind)), publication('package', 'B'), publication('package', 'A', 'Y')];
    const snapshot = vi.spyOn(f.c, 'publicationSnapshot').mockReturnValue(others);
    expect(f.decision(ref)).toMatchObject({ firstTurnHalfElapsedNoCandidate: true });
    snapshot.mockReturnValue([...others, publication('package')]);
    expect(f.decision(ref)).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    snapshot.mockRestore();
    await f.pack('sx');
    expect(await f.elapsed('sx', ref)).toBe(false);
  });

  it('沒有 store 或工作簿關閉時無法確認，一律省略', async () => {
    const none = fixture({ store: false }), off = fixture({ context: { workbook: false } });
    const [a, b] = [await none.dispatch('sx'), await off.dispatch('sx')];
    at(HALF);
    expect(none.decision(a)).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    expect(await off.elapsed('sx', b)).toBe(false);
  });
});

describe('執行中的 state.cadence', () => {
  it('跨過半程只送含新鍵的 cadence，且不以分鐘取整；之後 unchanged，壓縮送 full，execution 結束強制 full', async () => {
    const f = fixture(), ref = await f.dispatch('sx');
    at(HALF - 1);
    const base = await f.project('sx');
    expect(base.payload.state.cadence).toEqual(FIVE);
    at(HALF);
    const changed = await f.project('sx', base.version);
    expect(changed.version).not.toBe(base.version);
    expect(changed.payload).toMatchObject({ mode: 'delta', base_version: base.version });
    expect(changed.payload.state).toEqual({ cadence: SIX }); // budget 沒有變動，表示兩個時刻的整分鐘欄位相同。
    expect(await f.project('sx', changed.version)).toMatchObject({ version: changed.version, unchanged: true, payload: undefined });
    const full = (await f.project('sx', changed.version, 'compacting')).payload;
    expect(full).toMatchObject({ mode: 'full', state: { budget: { remaining_min: 1, turn_elapsed_min: 1 } } });
    expect(full.state.budget).toEqual(base.payload.state.budget);
    expect(full.state.cadence).toEqual(SIX);
    f.record(ref).state = 'completed';
    const gone = (await f.project('sx', changed.version)).payload;
    expect(gone.mode).toBe('full');
    expect(gone.state).not.toHaveProperty('cadence');
  });

  it.each(['candidate', 'package'] as const)('%s 之後的 delta 帶回不含新鍵的 5 欄', async kind => {
    const f = fixture();
    await f.dispatch('sx');
    at(HALF);
    const base = await f.project('sx');
    expect(base.payload.state.cadence).toEqual(SIX);
    await (kind === 'candidate' ? f.candidate('sx') : f.pack('sx'));
    const { payload } = await f.project('sx', base.version);
    expect(payload.mode).toBe('delta');
    expect(payload.state.cadence).toEqual(FIVE);
  });

  it('closure 期間仍然投影', async () => {
    const f = fixture({ budget: { solverClosureAfterTurnMs: HALF } });
    await f.dispatch('sx');
    at(HALF);
    expect((await f.project('sx')).payload.state).toMatchObject({ closure: { state: 'closure', reason: 'turn_wall_clock' }, cadence: SIX });
  });

  it('不進 state.checkpoint 與 solver.checkpoint 審計', async () => {
    const f = fixture({ budget: { solverCheckpointAfterTurnMs: HALF } }), ref = await f.dispatch('sx');
    at(HALF);
    const { state } = (await f.project('sx')).payload;
    expect(state.cadence).toEqual(SIX);
    expect(state.checkpoint).toEqual({ due: true, reason: 'turn_wall_clock', primary_calls: 0, calls_since_compaction: 0, compactions: 0, experiments_since_workbook: 0,
      heavy_reasoning_steps: 0, heavy_reasoning_total_ms: 0 });
    expect(f.ops('solver.checkpoint').map(r => r.detail)).toEqual([{ challengeId: 'X', execution: ref, reason: 'turn_wall_clock', primaryCalls: 0, compactions: 0, primaryCallsSinceCompaction: 0,
      experimentsSinceWorkbook: 0, heavyReasoningSteps: 0, heavyReasoningTotalMs: 0, turnElapsedMs: HALF }]);
  });
});

describe('交回與背景通知', () => {
  it('背景：值取自通知送達當下；同 messageID 重播沿用首份快照', async () => {
    const early = fixture(), late = fixture();
    const [a, b] = [await early.dispatch('sx'), await late.dispatch('sx')];
    at(HALF - 1);
    const before = await early.finish('sx', 'completed', 'n1');
    expect(before.completionDisplays[0].decisionFacts).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    expect(completionText(before.completionDisplays[0])).not.toContain('first_turn_half_elapsed');
    at(HALF);
    expect(early.decision(a)).toMatchObject({ firstTurnHalfElapsedNoCandidate: true });
    expect(await early.finish('sx', 'completed', 'n1')).toEqual(before);

    const after = await late.finish('sx', 'completed', 'n1');
    expect(after.completionDisplays[0].decisionFacts).toMatchObject({ firstTurnHalfElapsedNoCandidate: true });
    expect(completionText(after.completionDisplays[0]).endsWith(`, hypothesis_written=false${TOKEN}`)).toBe(true);
    rawEntry(late.store!, 'X', { slot: 'candidate', status: 'proposed', text: 'candidate recorded after delivery' });
    expect(late.decision(b)).not.toHaveProperty('firstTurnHalfElapsedNoCandidate');
    expect(await late.finish('sx', 'completed', 'n1')).toEqual(after);
  });

  describe.each([['同步結束', {}, '<task id="sx" state="completed">\n<task_result>report</task_result>\n</task>'], ['同步升背景', { background: true }, 'running']] as const)('%s', (_, metadata, output) => {
    it.each([[HALF - 1, false], [HALF, true]])('在 +%i ms 交回：%s，重複回覆不再顯示', async (ms, expected) => {
      const f = fixture(), ref = await f.h.dispatch('sx', { challenge: 'X', background: false, callID: 'sync', messageID: 'u1' });
      const after = () => f.c.handle('root', 'tool.after', { tool: 'task', callID: 'sync', metadata: { parentSessionId: 'root', sessionId: 'sx', ...metadata }, output }) as Promise<any>;
      at(ms);
      const { syncDisplay } = await after();
      expect(f.record(ref).state).toBe('background' in metadata ? 'running' : 'completed');
      expect(syncDisplay.decisionFacts.firstTurnHalfElapsedNoCandidate).toBe(expected ? true : undefined);
      expect(syncText(syncDisplay).endsWith(`, hypothesis_written=false${expected ? TOKEN : ''}`)).toBe(true);
      at(LEFT - 1);
      expect(await after()).toEqual({ ok: true });
    });
  });
});

describe('純讀與無副作用', () => {
  /** closure 與檢查點都已配置但遠未到門檻，三個 Map 因此都有內容可比。 */
  const configured = { budget: { solverClosureAfterModelCalls: 40, solverCheckpointAfterModelCalls: 40 } };
  const states = (f: ReturnType<typeof fixture>) => structuredClone({ cadences: [...f.inner.solverCadences], checkpoints: [...f.inner.solverCheckpoints], closures: [...f.inner.solverClosures] });

  it('讀取 decisionFacts 不建立節奏狀態、不改任何生命週期 Map、不寫審計', async () => {
    const f = fixture(configured), ref = await f.dispatch('sx');
    at(HALF);
    const read = () => {
      const maps = states(f), audit = structuredClone(f.c.audit);
      const facts = f.decision(ref);
      expect(facts).toMatchObject({ firstTurnHalfElapsedNoCandidate: true });
      expect(f.decision(ref)).toEqual(facts);
      expect(states(f)).toEqual(maps);
      expect(f.c.audit).toEqual(audit);
      return maps;
    };
    expect(read().cadences).toEqual([]);
    await f.project('sx');
    const maps = read();
    for (const [name, entries] of Object.entries(maps)) expect(entries, name).toHaveLength(1);
  });

  it('事實成立後不喚醒 coordinator、不設計時器、不開回合，也不改停止與生命週期狀態', async () => {
    const f = fixture(configured), ref = await f.dispatch('sx');
    /** 投影本身固定會留審計；只比較過半前後各一次投影新增的種類。 */
    const audited = async (read: () => Promise<unknown>) => { const from = f.c.audit.length; await read(); return f.c.audit.slice(from).map(r => r.op); };
    at(HALF - 1);
    const ordinary = await audited(async () => expect(await f.elapsed('sx', ref)).toBe(false));
    const observe = () => ({ ...states(f), lifecycle: f.c.lifecycleSnapshot(), outstanding: f.c.hasOutstandingWork(), stop: f.c.stopReason, state: f.record(ref).state });
    const before = observe(), prompts = f.prompt.mock.calls.length;
    const timers = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'setInterval')], roundEnd = vi.spyOn(f.c, 'hostRoundEnd');
    at(HALF);
    // 先確認兩個讀取面真的都是 true，下面的「沒有發生」才有意義。
    expect(await audited(async () => expect(await f.elapsed('sx', ref)).toBe(true))).toEqual(ordinary);
    for (const timer of timers) expect(timer).not.toHaveBeenCalled();
    expect(roundEnd).not.toHaveBeenCalled();
    expect(f.prompt.mock.calls).toHaveLength(prompts);
    expect(observe()).toEqual(before);
    expect(before).toMatchObject({ outstanding: true, stop: undefined, state: 'running', lifecycle: { endReason: null, hostRounds: 0 } });
  });
});
