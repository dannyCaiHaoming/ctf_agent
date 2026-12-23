/**
 * V23 行為基準：固定情境經公開入口驅動 ControlService，記錄完整 audit 序列、每步回傳值或錯誤文字、各角色 context 全文。
 *
 * **基準不同代表行為改變：退回造成差異的改動，不更新 `control-behavior-baseline.json`。** 本檔刻意不提供自動更新開關。
 * 基準由 `16ee52b` 的產品程式錄得。
 *
 * 全程本機：合成資料、127.0.0.1 上的假目標、零模型呼叫。時鐘只凍結 `Date`（由每一步明確推進），計時器維持真實。
 * 等背景工作一律用 `until`（見共用 helper），推進量固定，不隨機器負載漂移。
 *
 * 正規化規則（只換掉本來就不確定的值；同一原值對應同一佔位符）：
 *  1. 本情境的暫存根目錄 → `<ROOT>`；Node 執行檔路徑 → `<NODE>`。
 *  2. 假目標的隨機埠號（`127.0.0.1:N` 與值恰為 N 的 `port` 欄位）→ `<PORT>`。
 *  3. 由單調時鐘量得的耗時欄位 `durationMs`、`waitedMs` → `0`。
 *  4. 只有用到假目標的情境：內容含埠號的雜湊（`TARGET_VOLATILE_KEYS`）依欄位名與原值換成 `<key-K>`。
 *     context 的 `version` 在此列，其全文另行逐字比對。
 * `randomUUID` 以固定序列取代，故 id 與其衍生值原樣比對。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunBudget } from '../../apps/launcher/src/control-service.js';
import { check as checkAgainst, EPOCH, fakeTarget as startTarget, scenario as openScenario, type Target, until } from './helpers/behavior-baseline.js';
import type { createNativeFixture, NativeFixtureOptions } from './helpers/native-dispatch-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// 執行、資源等 id 改為每個情境從 1 起的固定序列，讓由它們衍生的版本與雜湊也固定，不必正規化。
const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal<typeof import('node:crypto')>(),
  randomUUID: () => `00000000-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`
}));

const BASELINE = join(dirname(fileURLToPath(import.meta.url)), 'control-behavior-baseline.json');
// 先掛時鐘再建任何服務；還原放在清理之後，讓 stopAll 仍看到固定時間。
beforeEach(() => { ids.next = 0; vi.useFakeTimers({ toFake: ['Date'], now: EPOCH }); });
const temp = useTempCleanup({ after: () => { vi.useRealTimers(); } });

const fakeTarget = () => startTarget(temp);
const scenario = (o: Omit<NativeFixtureOptions, 'runId'> = {}, target?: Target) => openScenario(temp, o, target);
const check = (name: string, actual: unknown) => checkAgainst(BASELINE, name, actual);

const budget = (extra: Partial<RunBudget>) => extra;

describe('V23 行為基準', () => {
  it('派單：前景與背景、結算、重複與失效宣告、並行上限、續接、task 取消', async () => {
    const s = await scenario({ budget: budget({ allowParallelStaticAnalysis: true }) });
    const { f, step, tool, dispatch, finish, model, context } = s;
    await context('root');
    await step('assign', () => f.assign('domain-solver'));
    await step('assign again', () => f.assign('domain-solver'));
    await step('unassign', () => f.exec('root', 'challenge.unassign', { role: 'domain-solver' }));
    await step('task without declaration', () => f.before('call-none', { subagent_type: 'domain-solver', background: true }));
    await step('assign unknown challenge', () => f.assign('domain-solver', 'Q'));
    await dispatch('s');
    await context('s');
    await step('second solver', () => f.dispatch('s2'));
    await dispatch('r', { role: 'recon', background: false });
    await context('r');
    await model('r', 'recon');
    await step('sync tool.after', () => f.c.handle('root', 'tool.after', { tool: 'task', callID: `dispatch-${lastCall(f, 'r')}`,
      metadata: { sessionId: 'r', parentSessionId: 'root' }, output: '<task id="r" state="completed">\n<task_result>synthetic recon text</task_result>\n</task>' }));
    await finish('s', 'completed', 'done-s');
    await step('finish replay', () => f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'done-s', parts: [] }));
    await tool('s', 'workspace.list');
    await dispatch('s', { resume: true });
    await context('s');
    await tool('root', 'task.stop', { task_id: 's' });
    await model('s', 'domain-solver');
    await tool('s', 'workspace.list');
    await finish('s', 'error');
    await dispatch('a', { role: 'static-analyst' });
    await context('a');
    await context('root', 'compacting');
    check('dispatch', s.record());
  });

  it('角色 context：各角色的完整投影', async () => {
    const s = await scenario({ budget: budget({ allowParallelStaticAnalysis: true }),
      challenge: () => ({ files: { 'note.txt': 'synthetic material\n' }, materials: [{ name: 'note.txt', size: 19, sha256: 'a'.repeat(64) }] }) });
    const { dispatch, context, tool, finish } = s;
    // intake、strategy、reference 不接受題目宣告，直接派單。
    for (const [sid, role] of [['i', 'intake'], ['g', 'strategy'], ['ref', 'reference'], ['r', 'recon'], ['s', 'domain-solver'], ['a', 'static-analyst']] as const) {
      await dispatch(sid, { role, ...(sid === 'i' || sid === 'g' || sid === 'ref' ? { challenge: null } : {}) });
      await context(sid);
    }
    await tool('r', 'recon.note', { slot: 'facts', text: 'synthetic fact' });
    await tool('r', 'recon.note', { slot: 'questions', text: 'synthetic question' });
    // engineer 需要工作簿上已有候選，而候選只能由 Domain Solver 寫入。
    await tool('s', 'recon.note', { slot: 'candidate', text: 'synthetic candidate hypothesis' });
    await dispatch('e', { role: 'engineer' });
    await context('e');
    await tool('s', 'workspace.write', { path: 'work/candidate.txt', content: 'synthetic candidate' });
    const published = await tool('s', 'artifact.publish', { source: 'file', path: 'work/candidate.txt' });
    const pack = await tool('s', 'package.publish', { candidate: { ref: published?.ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await finish('s');
    await dispatch('v', { role: 'verifier', version: pack?.version });
    await context('v');
    await dispatch('c', { role: 'recovery-critic' });
    await context('c');
    for (const sid of ['s', 'r', 'e', 'a', 'c', 'v']) await context(sid, 'compacting');
    await context('root');
    check('roles', s.record());
  });

  it('資源：檔案、HTTP redirect 與限額、job 與次數上限、結束清理、結算失敗', async () => {
    const target = await fakeTarget();
    const s = await scenario({ budget: budget({ maxToolJobs: 4, maxHttpHops: 7, allowHttpBatch: true, allowAsyncJobs: true }) }, target);
    const { dispatch, context, tool, finish, waitFor } = s;
    await dispatch('s');
    await tool('s', 'workspace.write', { path: 'work/a.txt', content: 'synthetic\n' });
    await tool('s', 'workspace.read', { path: 'work/a.txt' });
    await tool('s', 'workspace.list');
    await tool('s', 'workspace.write', { path: '../outside.txt', content: 'x' });
    await tool('s', 'artifact.publish', { source: 'file', path: 'work/a.txt' });
    await tool('s', 'http.request', { url: `${target.url}/one` });
    await tool('s', 'http.request', { url: `${target.url}/redirect`, follow_redirects: true });
    await tool('s', 'http.request', { url: `${target.url}/reset` });
    await tool('s', 'http.batch', { requests: [{ url: `${target.url}/b1` }, { url: `${target.url}/b2` }] });
    await tool('s', 'http.request', { url: `${target.url}/last` });
    await tool('s', 'http.request', { url: `${target.url}/over-limit` });
    await tool('s', 'job.run', { argv: [process.execPath, '-e', 'process.stdout.write("ok")'] });
    await tool('s', 'job.run', { argv: [process.execPath, '-e', 'process.exit(3)'] });
    await tool('s', 'job.run', { argv: ['/nonexistent-synthetic-binary'] });
    await tool('s', 'job.run', { argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], wait_ms: 100 });
    await tool('s', 'job.run', { argv: [process.execPath, '-e', ''] });
    await context('s');
    await finish('s');
    // 背景 job 隨執行結束被取消；等所有登記都結算。
    await until(() => expect(s.f.ops('tool.settled')).toHaveLength(s.f.ops('tool.registered').length));
    await context('root');
    check('resources', s.record());
  });

  it('Solver 生命週期：closure、closure 後拒絕探索、停滯計數、critic note 後續', async () => {
    const s = await scenario({ budget: budget({ solverClosureAfterModelCalls: 3, solverStagnationThreshold: 2 }) });
    const { dispatch, context, tool, model, finish } = s;
    const same = { argv: [process.execPath, '-e', 'process.stdout.write("same")'] };
    await dispatch('s');
    await model('s', 'domain-solver');
    await tool('s', 'job.run', same);
    await tool('s', 'job.run', same);
    await context('s');
    await tool('s', 'job.run', same);
    await finish('s');
    await dispatch('t');
    for (let i = 0; i < 3; i++) await model('t', 'domain-solver');
    await context('t');
    await tool('t', 'job.run', { argv: [process.execPath, '-e', ''] });
    await tool('t', 'recon.note', { slot: 'facts', text: 'synthetic handoff fact' });
    await finish('t');
    await dispatch('c', { role: 'recovery-critic' });
    await model('c', 'recovery-critic');
    await tool('c', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'synthetic redirect', challenge: 'X' });
    await finish('c');
    await context('root');
    await dispatch('t', { resume: true });
    await context('t');
    await tool('t', 'job.run', { argv: [process.execPath, '-e', ''] });
    check('solver-closure', s.record());
  });

  it('Solver 生命週期：closure 寬限用盡', async () => {
    const s = await scenario({ budget: budget({ solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 1 }) });
    const { dispatch, context, model, waitFor } = s;
    await dispatch('s');
    for (let i = 0; i < 4; i++) await model('s', 'domain-solver');
    await waitFor('solver.closure.cap.wake');
    await context('root');
    check('solver-cap', s.record());
  });

  it('Solver 生命週期：檢查點交接', async () => {
    const s = await scenario({ budget: budget({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 2 }) });
    const { f, step, dispatch, context, model, tool, finish } = s;
    await dispatch('s');
    await model('s', 'domain-solver');
    await model('s', 'domain-solver');
    // 帶著檢查點投影送出下一個請求才算已呈現，之後的呼叫開始扣寬限。
    const projected = await step('context s checkpoint', () => f.h.prepare('s', { placement: 'tool.execute.after', callID: 'checkpoint-call' }));
    await model('s', 'domain-solver', { contextDeliveries: [{ version: projected?.version, placement: 'tool.execute.after', callID: 'checkpoint-call' }] });
    await tool('s', 'job.run', { argv: [process.execPath, '-e', ''] });
    await tool('s', 'recon.note', { slot: 'facts', text: 'synthetic checkpoint fact' });
    await model('s', 'domain-solver');
    await model('s', 'domain-solver');
    await context('s');
    // 寬限用盡後進入 closure。
    await model('s', 'domain-solver');
    await tool('s', 'job.run', { argv: [process.execPath, '-e', ''] });
    await finish('s');
    await context('root');
    check('solver-checkpoint', s.record());
  });

  it('Solver 生命週期：reconTurns 上限', async () => {
    const s = await scenario({ budget: budget({ reconMaxModelCalls: 3, reconClosureReserve: 1 }) });
    const { dispatch, context, model, tool, waitFor } = s;
    await dispatch('r', { role: 'recon' });
    await model('r', 'recon');
    await context('r');
    await model('r', 'recon');
    await context('r');
    await tool('r', 'workspace.list');
    await model('r', 'recon');
    await model('r', 'recon');
    await waitFor('task.stop.result');
    await tool('r', 'workspace.list');
    await dispatch('r2', { role: 'recon' });
    await model('r2', 'recon');
    await context('root');
    check('recon-turns', s.record());
  });

  it('停止：在途呼叫時 stopAll、停止後新呼叫被拒', async () => {
    const target = await fakeTarget();
    const s = await scenario({}, target);
    const { f, step, settle, advance, dispatch, context, tool, model } = s;
    await dispatch('s');
    advance();
    const request = settle('held http', f.exec('s', 'http.request', { url: `${target.url}/hold/a` }));
    await until(() => expect(target.held()).toBe(1));
    advance();
    await f.c.stopAll('synthetic stop');
    await request;
    await step('stopAll again', () => f.c.stopAll('synthetic second stop'));
    await tool('s', 'workspace.list');
    await model('s', 'domain-solver');
    await context('root');
    await step('assign after stop', () => f.assign('domain-solver'));
    check('stop', s.record());
  });

  it('停止：hostRoundEnd、停止就緒與 run.end', async () => {
    const s = await scenario({ budget: budget({ maxRootContinuations: 3 }) });
    const { f, step, dispatch, tool, finish } = s;
    await step('round with nothing', () => f.c.hostRoundEnd());
    await dispatch('s');
    await tool('s', 'job.run', { argv: [process.execPath, '-e', ''] });
    await finish('s');
    await step('round after experiment', () => f.c.hostRoundEnd());
    for (let i = 0; i < 4; i++) await step(`idle round ${i}`, () => f.c.hostRoundEnd());
    await step('stopReadinessSummary', () => f.c.stopReadinessSummary());
    await step('recordStopReadiness', () => f.c.recordStopReadiness());
    await step('recordRunEnd', () => f.c.recordRunEnd('completed'));
    await step('recordRunEnd again', () => f.c.recordRunEnd('error'));
    await step('lifecycleSnapshot', () => f.c.lifecycleSnapshot());
    check('rounds', s.record());
  });
});

/** fixture 的派單 callID 流水號：取該子會話最近一次執行記錄的 callID。 */
function lastCall(f: ReturnType<typeof createNativeFixture>, child: string): string {
  return f.execution(child).callID.slice('dispatch-'.length);
}
