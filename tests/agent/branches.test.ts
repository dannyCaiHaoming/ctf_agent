/**
 * lead + 背景分支的離線接線測試：假模型走真實 `launch()`。只證明宿主編排、名額、取消、回報送達與紀錄，
 * 不代表真實模型會派分支或因此提升解題率。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, lastResult, startScriptedModel, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { launchBatch } from '../../apps/launcher/src/batch.js';
import { RunBudget } from '../../apps/launcher/src/budget.js';
import { JobManager, peakOverlap } from '../../apps/launcher/src/job-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { createModelRuntime, RequestSemaphore } from '../../apps/launcher/src/model-stream.js';
import { loadPiConfig } from '../../apps/launcher/src/pi-config.js';
import { repoRoot } from '../../apps/launcher/src/prepare.js';
import { loadReleaseProfile } from '../../apps/launcher/src/profile.js';
import type { PreparedChallenge } from '../../apps/launcher/src/run-prep.js';
import { wave1BranchRequests } from '../../apps/launcher/src/solve.js';
import { Trace } from '../../apps/launcher/src/trace.js';
import { RunView } from '../../scripts/trace.js';
import { listenOn } from '../helpers/net.js';
import { fakeDocker } from '../helpers/fake-docker.js';
import { call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { openAgent, type Agent } from '../../apps/launcher/src/agent.js';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import { Candidates } from '../../apps/launcher/src/candidate.js';
import { CompletionRequests } from '../../apps/launcher/src/completion-tools.js';
import { ExplorationLedger } from '../../apps/launcher/src/exploration.js';
import { CookieJar } from '../../apps/launcher/src/http-tools.js';
import { Experience, Notes } from '../../apps/launcher/src/memory.js';
import { effectiveDeployment } from '../../apps/launcher/src/profile.js';
import { solverTools, type Services, type SessionBinding } from '../../apps/launcher/src/tools.js';
import { createRedactor } from '../../apps/launcher/src/trace.js';

/**
 * 只有指定案例使用：分支或 lead 會話開好（還沒送任何訊息）時觸發；`branchCloseMs` 讓分支會話的 `close()` 同步耗時；
 * `wrapBranch` 換掉分支會話的個別方法。
 */
const opened = vi.hoisted(() => ({
  onBranch: undefined as undefined | (() => void), onSolver: undefined as undefined | (() => void), branchCloseMs: 0,
  wrapBranch: undefined as undefined | ((agent: import('../../apps/launcher/src/agent.js').Agent) => import('../../apps/launcher/src/agent.js').Agent)
}));
vi.mock('../../apps/launcher/src/agent.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../apps/launcher/src/agent.js')>();
  return {
    ...actual,
    openAgent: async (options: Parameters<typeof actual.openAgent>[0]) => {
      let agent = await actual.openAgent(options);
      if (options.role === 'branch') opened.onBranch?.();
      if (options.role === 'solver') opened.onSolver?.();
      if (options.role === 'branch' && opened.wrapBranch) agent = opened.wrapBranch(agent);
      const delayMs = opened.branchCloseMs;
      if (options.role !== 'branch' || !delayMs) return agent;
      const inner = agent;
      return { ...inner, close: () => { const until = performance.now() + delayMs; while (performance.now() < until); inner.close(); } };
    }
  };
});

const temp = useTempCleanup({ after: () => { opened.onBranch = undefined; opened.onSolver = undefined; opened.wrapBranch = undefined; opened.branchCloseMs = 0; vi.restoreAllMocks(); } });
/** 手動派發案例明確關閉開場自動分支。 */
const budget = { solverMaxBranches: 3, solverBranchAutoStart: false, maxSteps: 60, maxToolJobs: 12, maxObservableTokens: 400_000, maxContinuations: 0 };

const SOLVER = 'offline-sum-solver';
const branchSession = (index: number, batch = 1) => `offline-sum-branch-${batch}-${index}`;
const isBranch = (request: ChatRequest) => systemText(request).includes('角色：branch');
const isVerifier = (request: ChatRequest) => systemText(request).includes('角色：verifier');
const branchName = (request: ChatRequest) => /分支 ([^）"\\]+)）/.exec(JSON.stringify(request.messages.find(m => m.role === 'user')?.content))![1]!;
const done = (request: ChatRequest) => calledTools(request).length;
const parsed = (request: ChatRequest, tool: string) => JSON.parse(lastResult(request, tool)) as Record<string, any>;
const contentText = (content: unknown) => typeof content === 'string' ? content : (content as { text?: string }[]).map(part => part.text ?? '').join('');

const branchRun = (names: string[], extra: Record<string, unknown> = {}) =>
  call('ctf_solver_branch_run', { branches: names.map(name => ({ name, hypothesis: `假設 ${name}`, focus: '檢查材料' })), ...extra });
const report = (status = 'confirmed', extra: Record<string, unknown> = {}) => call('ctf_branch_report', { status, summary: '完成', findings: [], ...extra });
/** lead 第一回合派分支，之後停下。 */
const leadOnce = (first: ScriptedReply) => (request: ChatRequest): ScriptedReply => done(request) ? { text: '停止' } : first;

/** 一則訊息裡的分支回報；段落是標題、說明、一行 JSON。 */
const reportOutcomes = (text: string) => text.split('## 分支回報（宿主背景調查分支）').slice(1)
  .flatMap(section => (JSON.parse(section.split('\n')[2]!) as { outcomes: Record<string, any>[] }).outcomes);
/** 某次請求裡模型實際收到的分支回報（依送達順序）。 */
const reportsIn = (request: ChatRequest) => request.messages.filter(m => m.role === 'user').flatMap(m => reportOutcomes(contentText(m.content)));
const lastLeadRequest = (received: { body: ChatRequest }[]) => received.findLast(r => !isBranch(r.body) && !isVerifier(r.body) && r.body.tools?.length)!.body;
/** lead 最後一次請求裡的全部回報。 */
const leadReports = (received: { body: ChatRequest }[]) => reportsIn(lastLeadRequest(received));
/** 假模型實際收到的 lead 第一個請求裡的任務訊息。 */
const leadTask = (received: { body: ChatRequest }[]) => contentText(received.find(r => !isBranch(r.body))!.body.messages.find(m => m.role === 'user')!.content);

const events = (view: RunView, type: string, match: Record<string, unknown> = {}) =>
  view.events.filter(e => e.type === type && Object.entries(match).every(([key, value]) => e[key] === value));
const delivered = (view: RunView, id: string) => (view.tool(id) as { delivered: { content: string } }).delivered.content;
/** 依送出順序，送給某個 lead 的分支會話 id（含重複）。 */
const sentBranches = (view: RunView, session = SOLVER) => events(view, 'message.sent', { session }).flatMap(e => (e.branches as string[] | undefined) ?? []);
/** `handoff.return` 記下的完整分支結果，依會話排序。 */
const returns = (view: RunView) => events(view, 'handoff.return', { kind: 'branch' })
  .map(e => e.returned as Record<string, any>).sort((a, b) => String(a.session).localeCompare(String(b.session)));
const toolWindows = (view: RunView, tool: string, role: string) => events(view, 'tool.start', { tool, role }).map(start => ({
  start: Date.parse(String(start.at)), end: Date.parse(String(events(view, 'tool.end', { toolCallId: start.toolCallId })[0]!.at))
}));

it('手動派發立即返回：分支在背景並行，lead 不等它們；回報完成後各送達一次', async () => {
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const { result, view, state, received } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '0.6'] }] });
    if (!done(request)) return branchRun(['a', 'b', 'c']);
    // 收到回報後再呼叫一次工具：同一次 ask() 的 turn_end 不會重送已移出佇列的回報。
    return reportsIn(request).length && done(request) === 1 ? call('ctf_workspace_list', {}) : { text: '停止' };
  }, { budget });
  expect(result.status).toBe('completed');
  expect(state.problems).toEqual([]);
  expect(events(view, 'branch.auto')).toEqual([]);
  // 工具結果只表示已派發；lead 的下一個請求早於任何分支結束。
  expect(JSON.parse(delivered(view, 'call_1_1'))).toEqual({ batch: 1, started: 3, branches: ['a', 'b', 'c'].map((name, i) => ({ session: branchSession(i + 1), name })) });
  expect(events(view, 'model.request', { session: SOLVER })[1]!.seq).toBeLessThan(events(view, 'handoff.return')[0]!.seq);
  expect(events(view, 'branch.batch')).toEqual([expect.objectContaining({
    session: SOLVER, toolCallId: 'call_1_1', trigger: 'lead', batch: 1, requested: 3, maxConcurrent: 3, httpMode: 'readonly', wave: 2, mode: 'deep',
    outcomes: ['a', 'b', 'c'].map((name, i) => expect.objectContaining({ name, session: branchSession(i + 1), status: 'confirmed', modelCalls: 2, jobs: 1 }))
  })]);
  expect(peakOverlap(toolWindows(view, 'ctf_job_run', 'branch'))).toBe(3);
  expect(events(view, 'job.probes', { role: 'branch' })).toHaveLength(3);
  expect(events(view, 'handoff.dispatch', { kind: 'branch' }).map(e => e.to)).toEqual([1, 2, 3].map(i => branchSession(i)));
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['completed', 'completed', 'completed']);
  const dispatch = events(view, 'handoff.dispatch')[0]!;
  expect(dispatch).toMatchObject({ batch: 1, branchIndex: 1, name: 'a', httpMode: 'readonly', wave: 2, mode: 'deep', thinking: 'off', thinkingSource: 'config' });
  expect(dispatch.subBudget).toEqual({ seconds: expect.any(Number) });
  expect(String(dispatch.text)).toMatch(/授權目標：無，僅限離線材料[\s\S]*假設：假設 a[\s\S]*HTTP 模式：readonly[^\n]*\n可用時間 \d+ 秒（到期由宿主中止）；最後約 \d+ 秒只用來回報/);
  expect(String(dispatch.text)).not.toContain('模型呼叫');
  // 每份回報恰好送達一次，紀錄上帶分支會話 id（不是名稱）。
  expect(leadReports(received).map(o => [o.name, o.session, o.status, o.reportSource, o.summary]).sort())
    .toEqual(['a', 'b', 'c'].map((name, i) => [name, branchSession(i + 1), 'confirmed', 'structured', '完成']));
  expect([...sentBranches(view)].sort()).toEqual([1, 2, 3].map(i => branchSession(i)));
  for (const handoff of view.handoffs() as Record<string, any>[]) {
    expect(view.request(handoff.parentReceivedInRequest)).toMatchObject({ session: SOLVER });
    expect(JSON.stringify(handoff.parentReceived)).toContain('## 分支回報');
  }
  // 沒有可催的次數（maxContinuations 0）時等分支回報，全部收完才結束。
  expect(events(view, 'challenge.end')[0]).toMatchObject({ branchBatches: 1, branchesRun: 3, endReason: 'continuations_exhausted', continuations: 0 });
  // 每個分支結束就回收自己的 job 與容器，且有等待上限。
  expect(cleanup.mock.calls.map(([session, waitMs]) => [session, waitMs]).sort()).toEqual([1, 2, 3].map(i => [branchSession(i), 5_000]));
  // 啟用分支而未明確設定上限時，以預設值排隊。
  expect(view.request(1)).toHaveProperty('queueWaitMs');
});

it('分支回收失敗或超時只記在該分支與 trace，不讓 run 失敗', async () => {
  vi.spyOn(JobManager.prototype, 'cleanupSession').mockRejectedValueOnce(new Error('synthetic removal failure')).mockResolvedValueOnce('pending');
  const { result, view, state } = await offlineRun(temp, request => isBranch(request) ? report() : leadOnce(branchRun(['a', 'b']))(request), { budget });
  expect(result.status).toBe('completed');
  expect(state.problems).toEqual([]);
  const errors = ['synthetic removal failure', 'cleanup still running after 5000 ms'];
  expect(events(view, 'branch.cleanup_error').map(e => e.error).sort()).toEqual([...errors].sort());
  expect(returns(view).map(o => o.cleanupError).sort()).toEqual([...errors].sort());
  expect(returns(view).map(o => o.cleanupState).sort()).toEqual(['failed', 'pending']);
});

it('沒啟用分支也沒設定上限時不排隊', async () => {
  const { view } = await offlineRun(temp, () => ({ text: '停止' }), { budget: { maxContinuations: 0 } });
  expect(view.request(1)).not.toHaveProperty('queueWaitMs');
});

it('全域在途上限：lead 與 4 個分支共用 2 個名額；排隊時間另記，延遲不含排隊', async () => {
  const { result, view } = await offlineRun(temp, request =>
    isBranch(request) ? { ...report(), delayMs: 600 } : leadOnce(branchRun(['a', 'b', 'c', 'd']))(request),
  { budget: { ...budget, solverMaxBranches: 4, maxConcurrentModelRequests: 2 } });
  expect(result.status).toBe('completed');
  const inFlight = events(view, 'model.request').map(sent => ({
    start: Date.parse(String(sent.at)), end: Date.parse(String(events(view, 'model.response', { request: sent.request })[0]!.at))
  }));
  expect(peakOverlap(inFlight)).toBe(2);
  const queued = events(view, 'model.response').filter(e => Number(e.queueWaitMs) >= 500);
  expect(queued.length).toBeGreaterThanOrEqual(2);
  for (const response of queued) expect(Number(response.latencyMs)).toBeLessThan(Number(response.queueWaitMs) + 400);
});

it('分支只有時間上限：超過舊子配額的模型呼叫與 job 照常執行，回報照常交回', async () => {
  // 12 次模型呼叫、7 個 job：舊的每分支 10 次呼叫、6 個 job 上限會先切斷。
  const { view, state } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['long']))(request);
    if (done(request) < 7) return call('ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }] });
    return done(request) < 11 ? call('ctf_workspace_list', {}) : report();
  }, { budget });
  expect(state.problems).toEqual([]);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed', usage: expect.objectContaining({ modelCalls: 12, jobs: 7 }) })]);
  expect(events(view, 'tool.end', { session: branchSession(1) }).filter(e => e.isError)).toEqual([]);
});

it('剩餘時間不足時不開任何分支會話', async () => {
  const { view } = await offlineRun(temp, leadOnce(branchRun(['a'])), { budget }, { deadlineMs: 20_000 });
  expect(JSON.parse(delivered(view, 'call_1_1'))).toMatchObject({ refused: 'insufficient_time', requiredSeconds: 25 });
  expect(view.events.filter(e => e.type.startsWith('handoff.') || e.type === 'branch.batch')).toEqual([]);
});

it('名額按在途分支計：滿了回 branch_slots，回報後空位可補派；舊的子配額欄位被拒', async () => {
  const lead: ScriptedReply[] = [
    call('ctf_solver_branch_run', { branches: [{ name: 'x', hypothesis: 'h', focus: 'f' }], max_steps_per_branch: 3 }),
    branchRun(['a', 'b']), branchRun(['c', 'd']), branchRun(['c'])
  ];
  let turn = 0;
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return { ...report(), delayMs: 1_000 };
    if (turn < lead.length) return lead[turn++]!;
    // a、b、c 都回報後名額全空，可再派滿一批。
    if (turn === lead.length && reportsIn(request).length === 3) { turn++; return branchRun(['e', 'f', 'g']); }
    return { text: '停止' };
  }, { budget });
  expect(state.problems).toEqual([]);
  const runs = events(view, 'tool.end', { tool: 'ctf_solver_branch_run' });
  expect(runs[0]).toMatchObject({ isError: true, executed: false });
  expect(String(runs[0]!.result)).toContain('denied: argument');
  expect(runs.slice(1).map(e => e.raw)).toEqual([
    expect.objectContaining({ batch: 1, started: 2 }), expect.objectContaining({ refused: 'branch_slots', active: 2, requested: 2, available: 1 }),
    expect.objectContaining({ batch: 2, started: 1 }), expect.objectContaining({ batch: 3, started: 3 })
  ]);
  expect(runs.slice(1).flatMap(e => (e.raw as { branches?: { session: string }[] }).branches?.map(b => b.session) ?? [])).toEqual([
    branchSession(1), branchSession(2), branchSession(1, 2), branchSession(1, 3), branchSession(2, 3), branchSession(3, 3)
  ]);
  expect(events(view, 'handoff.dispatch')).toHaveLength(6);
});

it('批次在回報截止時中止：job 夾到收尾保留，卡住的分支記 timed_out；回收拖過截止仍送達，之後 lead 能啟動驗證', { timeout: 40_000 }, async () => {
  const original = JobManager.prototype.cleanupSession;
  vi.spyOn(JobManager.prototype, 'cleanupSession').mockImplementation(async function (this: JobManager, session: string, waitMs?: number) {
    // hang 分支的回收拖到回報截止之後。
    if (session === branchSession(2)) await new Promise(resolve => setTimeout(resolve, 1_500));
    return original.call(this, session, waitMs);
  });
  const { view, state, received } = await offlineRun(temp, request => {
    if (isBranch(request)) {
      if (branchName(request) === 'hang') return { hang: true };
      return done(request) ? report('inconclusive') : call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '30'] }] });
    }
    if (isVerifier(request)) return solvingModel(request);
    if (!done(request)) return branchRun(['job', 'hang']);
    return reportsIn(request).length < 2 ? { text: '等分支回報' } : solvingModel(request);
  }, { budget }, { deadlineMs: 27_000 });
  expect(leadReports(received).map(o => [o.name, o.status, o.reportSource])).toEqual([['job', 'inconclusive', 'structured'], ['hang', 'timed_out', 'none']]);
  expect(events(view, 'job.probes.settled', { role: 'branch' })).toEqual([expect.objectContaining({ state: 'timed_out' })]);
  expect(events(view, 'message.sent', { session: branchSession(1) }).filter(e => String(e.text).includes('分支時間即將用完'))).toHaveLength(1);
  expect(events(view, 'handoff.return', { name: 'hang' })).toEqual([expect.objectContaining({ status: 'cancelled' })]);
  const batchEnd = events(view, 'branch.batch')[0]!.seq;
  expect(events(view, 'model.request', { role: 'branch' }).filter(e => e.seq > batchEnd)).toEqual([]);
  // lead 只在派發、停下與兩份回報時收到訊息：等待回收期間沒有多送請求。
  expect(events(view, 'message.sent', { session: SOLVER }).slice(0, 3).map(e => e.kind)).toEqual(['task', 'branch-report', 'branch-report']);
  expect(events(view, 'handoff.dispatch', { to: 'offline-sum-verifier-1' })).toHaveLength(1);
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
});

it('手動批次的 timeout_ms 到期記 timed_out，lead 不被阻塞', { timeout: 20_000 }, async () => {
  const { view } = await offlineRun(temp, request => isBranch(request) ? { hang: true } : leadOnce(branchRun(['a'], { timeout_ms: 5_000 }))(request), { budget });
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'timed_out' })]);
  expect(Number(returns(view)[0]!.durationMs)).toBeGreaterThanOrEqual(4_000);
  // 省略 mode 即 deep；顯式 timeout_ms 取代預設時間盒。
  expect(events(view, 'handoff.dispatch')[0]).toMatchObject({ mode: 'deep', wave: 2, subBudget: { seconds: 5 } });
  expect(events(view, 'model.request', { session: SOLVER })[1]!.seq).toBeLessThan(events(view, 'handoff.return')[0]!.seq);
});

it('取消樹：使用者停止時中止全部在途分支與它們的 job，不再送出請求', async () => {
  const controller = new AbortController();
  let branches = 0;
  const { result, view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['a', 'b']))(request);
    if (++branches === 2) setTimeout(() => controller.abort(), 500);
    return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '30'] }] });
  }, { budget }, { signal: controller.signal });
  expect(result.status).toBe('cancelled');
  expect(events(view, 'branch.batch')[0]!.outcomes).toEqual([expect.objectContaining({ status: 'cancelled' }), expect.objectContaining({ status: 'cancelled' })]);
  expect(events(view, 'job.probes.settled', { role: 'branch' }).map(e => e.state)).toEqual(['cancelled', 'cancelled']);
  expect(returns(view).map(o => [o.cancelReason, o.cleanupState])).toEqual(Array(2).fill(['run_stopped', 'confirmed']));
  const stopped = events(view, 'run.stop')[0]!.seq;
  expect(view.events.filter(e => e.type === 'model.request' && e.seq > stopped)).toEqual([]);
  expect(events(view, 'challenge.end')).toEqual([expect.objectContaining({ endReason: 'user_cancelled' })]);
});

it('排隊中的分支請求被停止時直接退隊，run 正常收尾', async () => {
  const controller = new AbortController();
  const { result, view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['a', 'b']))(request);
    setTimeout(() => controller.abort(), 500);
    return { hang: true };
  }, { budget: { ...budget, maxConcurrentModelRequests: 1 } }, { signal: controller.signal });
  expect(result.status).toBe('cancelled');
  expect(events(view, 'model.request', { role: 'branch' })).toHaveLength(1);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['cancelled', 'cancelled']);
  expect(returns(view).map(o => [o.cancelReason, o.cleanupState])).toEqual(Array(2).fill(['run_stopped', 'confirmed']));
});

it('分支會話開啟期間停止：開好後不送任何訊息', async () => {
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const controller = new AbortController();
  opened.onBranch = () => controller.abort();
  const { result, view } = await offlineRun(temp, leadOnce(branchRun(['a', 'b'])), { budget }, { signal: controller.signal });
  expect(result.status).toBe('cancelled');
  expect(events(view, 'model.request', { role: 'branch' })).toEqual([]);
  expect(events(view, 'message.sent', { role: 'branch' })).toEqual([]);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['cancelled', 'cancelled']);
  // 觸發停止的那一支已開好會話；兄弟分支可能還沒開始開（哪一支先開好不固定）。兩支都回收。
  expect(returns(view).map(o => o.cleanupState).sort()).toEqual(['confirmed', 'not_started']);
  expect(returns(view).map(o => o.cancelReason)).toEqual(['run_stopped', 'run_stopped']);
  expect(cleanup.mock.calls).toHaveLength(2);
});

it('lead 解出時取消仍在跑的分支：狀態 cancelled、回收完才寫 challenge.end；卡住的分支不佔 lead 的模型名額', async () => {
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const { result, view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return { hang: true };
    return !isVerifier(request) && !done(request) ? branchRun(['a', 'b', 'c']) : solvingModel(request);
  }, { budget });
  expect(result.status).toBe('completed');
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
  expect(returns(view).map(o => o.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  expect(returns(view).map(o => [o.cancelReason, o.cleanupState])).toEqual(Array(3).fill(['lead_finished', 'confirmed']));
  expect(events(view, 'branch.batch')[0]!.seq).toBeLessThan(events(view, 'challenge.end')[0]!.seq);
  expect(cleanup.mock.calls.map(([session]) => session).sort()).toEqual([1, 2, 3].map(i => branchSession(i)));
  for (const response of events(view, 'model.response', { role: 'solver' })) expect(Number(response.queueWaitMs)).toBeLessThan(500);
});

it('lead 模型出錯時即使有未送的回報也直接結束，並取消仍在跑的分支', async () => {
  let turns = 0;
  const { view } = await offlineRun(temp, request => {
    if (isBranch(request)) return branchName(request) === 'quick' ? report() : { hang: true };
    return turns++ ? { status: 500, delayMs: 1_500 } : branchRun(['quick', 'slow']);
  }, { budget: { ...budget, maxProviderRetries: 0 } });
  expect(events(view, 'challenge.end')[0]).toMatchObject({ endReason: expect.stringMatching(/^model_error: /) });
  expect(returns(view).map(o => [o.name, o.status, o.cancelReason])).toEqual([['quick', 'confirmed', null], ['slow', 'cancelled', 'lead_finished']]);
  expect(sentBranches(view)).toEqual([]);
});

it('turn_end 放不下回報時保留在佇列，lead 停下後以接續訊息送出一次', async () => {
  let turns = 0;
  const { view } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '摘要' };
    if (isBranch(request)) return report('confirmed', { summary: 'x'.repeat(1_500) });
    if (!turns++) return branchRun(['a']);
    // 這一回合回報的上下文已貼近壓縮門檻（視窗 16,000、保留 4,000），回報放不下。
    return turns === 2 ? { ...call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '2'] }] }), usage: { prompt_tokens: 11_700, completion_tokens: 10 } } : { text: '停止' };
  }, { budget, model: { contextWindow: 16_000, maxTokens: 1_000 } });
  const sent = events(view, 'message.sent', { session: SOLVER }).filter(e => Array.isArray(e.branches));
  expect(sent).toEqual([expect.objectContaining({ kind: 'branch-report', branches: [branchSession(1)] })]);
  expect(String(sent[0]!.text)).toContain('你停下來了');
});

it('背景分支 reject：喚醒等待中的 lead、其他分支照常送達並回收，清理完才往外拋', async () => {
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const original = Trace.prototype.event;
  vi.spyOn(Trace.prototype, 'event').mockImplementation(function (this: Trace, name: string, data: Record<string, unknown>) {
    if (name === 'handoff.return' && data.from === branchSession(1)) throw new Error('synthetic trace failure');
    return original.call(this, name, data);
  });
  const { result, view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return { ...report(), delayMs: branchName(request) === 'b' ? 1_000 : 0 };
    if (done(request) > 1) return { text: '停止' };
    // 第二回合晚於 a 失敗：取消工具把它歸在已結束，不中止任何分支。
    return done(request) ? { ...call('ctf_solver_branch_cancel', { sessions: [branchSession(1)] }), delayMs: 1_500 } : branchRun(['a', 'b']);
  }, { budget });
  expect(result.status).toBe('failed');
  expect(state.problems).toEqual(['offline-sum: synthetic trace failure']);
  expect(cleanup.mock.calls.map(([session]) => session).sort()).toEqual([branchSession(1), branchSession(2)]);
  expect(sentBranches(view)).toEqual([branchSession(2)]);
  expect(events(view, 'tool.end', { tool: 'ctf_solver_branch_cancel' })[0]!.raw).toEqual({
    cancelled: [], cancelling: [], already_finished: [{ session: branchSession(1), name: 'a', batch: 1, status: 'failed', error: 'synthetic trace failure' }]
  });
});

it('lead 會話開啟失敗時取消背景分支、等回收完才往外拋', async () => {
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  opened.onSolver = () => { throw new Error('synthetic open failure'); };
  const { result, view, state } = await offlineRun(temp, () => ({ hang: true }), { budget: { ...budget, solverBranchAutoStart: true } });
  expect(result.status).toBe('failed');
  expect(state.problems).toEqual(['offline-sum: synthetic open failure']);
  // 3 個名額保留 1 個給 lead：開場偵察派 2 支。
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['cancelled', 'cancelled']);
  expect(returns(view).map(o => o.cancelReason)).toEqual(['lead_finished', 'lead_finished']);
  expect(events(view, 'branch.batch')).toHaveLength(1);
  expect(cleanup.mock.calls).toHaveLength(2);
  expect(events(view, 'model.request', { role: 'solver' })).toEqual([]);
});

it('回報只認本題已發布的產物代號；同批「先發布後回報」與「先回報後發布」各自的結果', async () => {
  const FAKE = '11111111-1111-4111-8111-111111111111';
  const publish = (path: string) => ({ name: 'ctf_artifact_publish', arguments: { source: 'file', path } });
  const reportCall = (extra: Record<string, unknown> = {}) => report('confirmed', extra).toolCalls![0]!;
  let jobId = '';
  const { view, state } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['evidence', 'publish-first', 'report-first']))(request);
    const name = branchName(request), step = done(request);
    if (step === 0) return call('ctf_workspace_write', { path: `work/${name}.txt`, content: 'evidence' });
    if (name === 'publish-first') return { toolCalls: [publish('work/publish-first.txt'), reportCall()] };
    if (name === 'report-first') return { toolCalls: [reportCall(), publish('work/report-first.txt')] };
    if (step === 1) return { toolCalls: [publish('work/evidence.txt')] };
    if (step === 2) return call('ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }] });
    const ref = String(parsed(request, 'ctf_artifact_publish').ref);
    jobId = String(parsed(request, 'ctf_job_run').job);
    const args = { findings: [{ kind: 'fact', claim: 'c', evidence_refs: [ref, jobId] }], evidence_refs: [ref, FAKE, jobId] };
    return { toolCalls: [reportCall(args), reportCall()] };
  }, { budget });
  expect(state.problems).toEqual([]);
  const [evidence, publishFirst, reportFirst] = returns(view);
  const ref = evidence!.publishedRefs[0].ref as string;
  expect(evidence).toMatchObject({
    status: 'confirmed', unverifiedRefs: [FAKE, jobId], findings: [{ kind: 'fact', claim: 'c', evidence_refs: [ref] }],
    reportedRefs: [{ ref, path: `published/${ref}.bin`, size: 8, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), sourceKind: 'file' }]
  });
  const reports = events(view, 'tool.end', { tool: 'ctf_branch_report', session: branchSession(1) });
  expect(reports.map(e => e.isError)).toEqual([false, true]);
  expect(String(reports[1]!.result)).toContain('branch report already registered');
  // 同批先發布：照常完成並在會話結束後收進清單；先回報：之後的發布被拒。
  expect(publishFirst).toMatchObject({ status: 'confirmed', publishedRefs: [expect.objectContaining({ size: 8 })] });
  expect(reportFirst).toMatchObject({ status: 'confirmed', publishedRefs: [] });
  expect(String(events(view, 'tool.end', { tool: 'ctf_artifact_publish', session: branchSession(3) })[0]!.result)).toContain('denied: branch_closed');
  for (const session of [branchSession(2), branchSession(3)]) {
    expect(events(view, 'model.request', { session }), session).toHaveLength(2);
    expect(events(view, 'model.response', { session }).filter(e => e.sent === false), session).toEqual([expect.objectContaining({ error: 'branch_closed' })]);
  }
});

it('一次送多份超過 16 KiB 的回報時按分支逐欄裁剪：JSON 完整，每個分支保留名稱、狀態與明示引用的 ref', async () => {
  const publish = { name: 'ctf_artifact_publish', arguments: { source: 'file', path: 'work/e.txt' } };
  const names = ['a', 'b', 'c', 'd', 'e'];
  const { view, received } = await offlineRun(temp, request => {
    if (!isBranch(request)) {
      // lead 跑自己的 job 期間分支陸續回報，job 結束的那個 turn_end 一次帶上全部。
      if (!done(request)) return branchRun(names);
      return done(request) === 1 ? call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '5'] }] }) : { text: '停止' };
    }
    if (!done(request)) return call('ctf_workspace_write', { path: 'work/e.txt', content: 'e' });
    if (done(request) === 1) return { toolCalls: Array(20).fill(publish) };
    const refs = request.messages.filter(m => m.role === 'tool').flatMap(m => { const found = /"ref":"([\w-]+)"/.exec(contentText(m.content)); return found ? [found[1]!] : []; });
    const findings = Array.from({ length: 12 }, () => ({ kind: 'clue', claim: '線'.repeat(500), evidence_refs: refs.slice(0, 8) }));
    return call('ctf_branch_report', { status: 'confirmed', summary: '結'.repeat(2000), findings, recommended_next: '續'.repeat(500), evidence_refs: refs.slice(0, 16) });
  }, { budget: { ...budget, solverMaxBranches: 5 } });
  const messages = lastLeadRequest(received).messages.filter(m => m.role === 'user').map(m => contentText(m.content)).filter(text => text.includes('## 分支回報'));
  expect(messages).toHaveLength(1);
  const section = messages[0]!.slice(messages[0]!.indexOf('## 分支回報')).split('\n').slice(0, 3).join('\n');
  expect(Buffer.byteLength(section)).toBeLessThanOrEqual(16 * 1024);
  const branches = reportOutcomes(messages[0]!);
  expect(branches.map(o => o.name).sort()).toEqual(names);
  for (const branch of branches) {
    expect(branch).toMatchObject({ status: 'confirmed', truncated: true, publishedTotal: 20 });
    expect(branch.summary).toMatch(/^結+$/);
    const published = events(view, 'tool.end', { tool: 'ctf_artifact_publish', session: String(branch.session) }).map(e => (e.raw as { ref: string }).ref);
    expect(branch.publishedRefs.length).toBeGreaterThan(0);
    expect(published).toEqual(expect.arrayContaining(branch.publishedRefs.map((p: { ref: string }) => p.ref)));
    // 明示引用優先：保留宿主登記順序的前綴；自身發布的名額先給其中的項目（這裡明示的 16 筆都是自身發布）。
    const cited = (returns(view).find(o => o.session === branch.session)!.reportedRefs as { ref: string }[]).map(r => r.ref);
    expect(branch.reportedRefs).toHaveLength(16);
    expect(branch.reportedRefs).toEqual(cited.slice(0, 16));
    expect(cited).toEqual(expect.arrayContaining(branch.publishedRefs.map((p: { ref: string }) => p.ref)));
  }
});

// -- 明示引用的交付：lead 實際收到的內容與壓縮後的索引 ------------------------------------------------------------

const writeWork = (name: string) => call('ctf_workspace_write', { path: `work/${name}.txt`, content: name });
const publishWork = (name: string) => ({ name: 'ctf_artifact_publish', arguments: { source: 'file', path: `work/${name}.txt` } });
/** 這個會話在請求歷史裡看得到的發布代號（依工具結果順序）。 */
const refsSeen = (request: ChatRequest) => request.messages.filter(m => m.role === 'tool')
  .flatMap(m => { const found = /"ref":"([\w-]+)"/.exec(contentText(m.content)); return found ? [found[1]!] : []; });

/** lead 先發布一個產物，派單時把代號當線索給分支；`share` 讓分支腳本拿到同一個代號。 */
const sharingLead = (names: string[], share: (ref: string) => void) => (request: ChatRequest): ScriptedReply => {
  const called = calledTools(request);
  if (!called.includes('ctf_workspace_write')) return writeWork('shared');
  if (!called.includes('ctf_artifact_publish')) return { toolCalls: [publishWork('shared')] };
  if (called.includes('ctf_solver_branch_run')) return { text: '停止' };
  const ref = String(parsed(request, 'ctf_artifact_publish').ref);
  share(ref);
  return call('ctf_solver_branch_run', { branches: names.map(name => ({ name, hypothesis: 'h', focus: 'f', evidence_refs: [ref] })) });
};

it('分支只在頂層引用 lead 的已發布產物，lead 實際收到核實代號', async () => {
  let shared = '';
  const lead = sharingLead(['a'], ref => { shared = ref; });
  const { view, state, received } = await offlineRun(temp,
    request => isBranch(request) ? report('confirmed', { evidence_refs: [shared] }) : lead(request), { budget });
  expect(state.problems).toEqual([]);
  // 工具登記與交接都帶這個代號；分支自己沒有發布。
  expect(events(view, 'tool.end', { tool: 'ctf_branch_report' }).map(e => e.raw)).toEqual([expect.objectContaining({ reportedRefs: [expect.objectContaining({ ref: shared })] })]);
  expect(returns(view)).toEqual([expect.objectContaining({ publishedRefs: [], reportedRefs: [expect.objectContaining({ ref: shared })] })]);
  // lead 收到的整個物件：沒有無故裁剪、沒有總數欄位。
  expect(leadReports(received)).toEqual([{
    name: 'a', session: branchSession(1), status: 'confirmed', reportSource: 'structured', summary: '完成',
    reportedRefs: [shared], publishedRefs: [], usage: expect.any(Object)
  }]);
  expect(sentBranches(view)).toEqual([branchSession(1)]);
  expect(view.handoffs()).toEqual([expect.objectContaining({ parentReceivedInRequest: expect.any(Number) })]);
});

it('分支另有自身發布時仍交付其他會話的明示引用', async () => {
  let shared = '';
  const lead = sharingLead(['a'], ref => { shared = ref; });
  const { view, received } = await offlineRun(temp, request => {
    if (!isBranch(request)) return lead(request);
    if (!done(request)) return writeWork('own');
    return done(request) === 1 ? { toolCalls: [publishWork('own')] } : report('confirmed', { evidence_refs: [shared] });
  }, { budget });
  const [own] = (returns(view)[0]!.publishedRefs as { ref: string }[]).map(p => p.ref);
  expect(own).not.toBe(shared);
  expect(leadReports(received)).toEqual([expect.objectContaining({ reportedRefs: [shared], publishedRefs: [{ ref: own, size: 3 }] })]);
  expect(leadReports(received)[0]).not.toHaveProperty('truncated');
});

it('頂層與 finding 的有效引用去重，未核實代號仍獨立列出', async () => {
  const X = '22222222-2222-4222-8222-222222222222', Y = '33333333-3333-4333-8333-333333333333';
  let shared = '';
  const lead = sharingLead(['a'], ref => { shared = ref; });
  const { view, received } = await offlineRun(temp, request => {
    if (!isBranch(request)) return lead(request);
    if (!done(request)) return writeWork('own');
    if (done(request) === 1) return { toolCalls: [publishWork('own')] };
    const own = String(parsed(request, 'ctf_artifact_publish').ref);
    return report('confirmed', { findings: [{ kind: 'fact', claim: 'c', evidence_refs: [shared, own, Y] }], evidence_refs: [shared, shared, X] });
  }, { budget });
  const [own] = (returns(view)[0]!.publishedRefs as { ref: string }[]).map(p => p.ref);
  // 頂層優先、再依 findings 出現順序，重複的代號只列一次；finding 保留自己的關聯。
  expect(leadReports(received)).toEqual([expect.objectContaining({
    reportedRefs: [shared, own], unverifiedRefs: [X, Y],
    findings: [{ kind: 'fact', claim: 'c', evidence_refs: [shared, own] }], publishedRefs: [{ ref: own, size: 3 }]
  })]);
  expect(leadReports(received)[0]).not.toHaveProperty('truncated');
});

it('結構化回報沒有有效引用時附空清單；沒有結構化回報時不附 reportedRefs', async () => {
  const X = '22222222-2222-4222-8222-222222222222';
  const { received } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['empty', 'silent']))(request);
    return branchName(request) === 'empty' ? report('refuted', { evidence_refs: [X] }) : { text: '沒有結論' };
  }, { budget });
  const outcomes = Object.fromEntries(leadReports(received).map(o => [o.name, o]));
  expect(outcomes.empty).toMatchObject({ reportSource: 'structured', reportedRefs: [], unverifiedRefs: [X] });
  expect(outcomes.silent).toMatchObject({ status: 'no_report', reportSource: 'last_text' });
  expect(outcomes.silent).not.toHaveProperty('reportedRefs');
});

it('大量發布時明示的較早產物優先且省略計數準確', async () => {
  const { view, received } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['bulk']))(request);
    if (done(request) === 0) return writeWork('e');
    // 第一筆單獨發布，確保它是登記順序裡最早的。
    if (done(request) === 1) return { toolCalls: [publishWork('e')] };
    if (done(request) === 2) return { toolCalls: Array(19).fill(publishWork('e')) };
    const [first] = refsSeen(request);
    const findings = Array.from({ length: 12 }, () => ({ kind: 'clue', claim: '線'.repeat(500), evidence_refs: [first] }));
    return report('confirmed', { summary: '結'.repeat(2000), findings, recommended_next: '續'.repeat(500), evidence_refs: [first] });
  }, { budget });
  const all = (returns(view)[0]!.publishedRefs as { ref: string }[]).map(p => p.ref);
  expect(all).toHaveLength(20);
  const [message] = lastLeadRequest(received).messages.filter(m => m.role === 'user').map(m => contentText(m.content)).filter(text => text.includes('## 分支回報'));
  expect(Buffer.byteLength(message!.slice(message!.indexOf('## 分支回報')).split('\n').slice(0, 3).join('\n'))).toBeLessThanOrEqual(16 * 1024);
  const [entry] = reportOutcomes(message!);
  expect(entry).toMatchObject({ reportedRefs: [all[0]], publishedTotal: 20, truncated: true });
  // 最早的明示引用先佔名額，其餘由新到舊補滿，輸出仍依登記順序。
  expect(entry!.publishedRefs.map((p: { ref: string }) => p.ref)).toEqual([all[0], ...all.slice(-15)]);
});

it('有效引用超過摘要上限時保留頂層前綴並標明完整數量', async () => {
  const { view, received } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['many']))(request);
    if (done(request) === 0) return writeWork('e');
    if (done(request) === 1) return { toolCalls: Array(18).fill(publishWork('e')) };
    const refs = refsSeen(request);
    return report('confirmed', { findings: [{ kind: 'fact', claim: 'c', evidence_refs: refs.slice(16, 18) }], evidence_refs: refs.slice(0, 16) });
  }, { budget });
  const cited = (returns(view)[0]!.reportedRefs as { ref: string }[]).map(r => r.ref);
  expect(cited).toHaveLength(18);
  const [entry] = leadReports(received);
  expect(entry).toMatchObject({ reportedRefs: cited.slice(0, 16), reportedTotal: 18, publishedTotal: 18, truncated: true });
  // 超出摘要上限的兩筆仍由 finding 保有關聯，完整集合在 handoff。
  expect(entry!.findings).toEqual([{ kind: 'fact', claim: 'c', evidence_refs: cited.slice(16) }]);
  expect(entry!.publishedRefs.map((p: { ref: string }) => p.ref).sort()).toEqual(cited.slice(0, 16).sort());
});

it('壓縮後明示引用與自身發布均可由分支索引找回', async () => {
  const X = '22222222-2222-4222-8222-222222222222';
  const filler = 'w'.repeat(8_000), work = (i: number) => call('ctf_workspace_write', { path: `work/f${i}.txt`, content: `${i}` }, filler);
  let shared = '', turn = 0;
  const leadScript = (request: ChatRequest): ScriptedReply => {
    turn++;
    if (turn === 1) return writeWork('shared');
    if (turn === 2) return { toolCalls: [publishWork('shared')] };
    if (turn === 3) {
      shared = String(parsed(request, 'ctf_artifact_publish').ref);
      return call('ctf_solver_branch_run', { branches: [{ name: 'bulk', hypothesis: 'h', focus: 'f', evidence_refs: [shared] }] });
    }
    if (turn === 4) return { text: '等分支回報' };
    if (turn <= 6) return work(turn - 4);
    return turn === 7 ? { ...work(3), usage: { prompt_tokens: 15_000, completion_tokens: 20 } } : { text: '停止' };
  };
  const { view, received } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '## Confirmed Facts\n摘要' };
    if (!isBranch(request)) return leadScript(request);
    if (!done(request)) return { ...writeWork('b'), delayMs: 500 };
    return done(request) === 1 ? { toolCalls: Array(6).fill(publishWork('b')) } : report('confirmed', { evidence_refs: [shared, X] });
  }, { budget, model: { contextWindow: 16_000, maxTokens: 1_000 } });
  const own = (returns(view)[0]!.publishedRefs as { ref: string }[]).map(p => p.ref);
  expect(own).toHaveLength(6);
  const lineStarting = (text: string, prefix: string) => text.split('\n').find(line => line.startsWith(prefix)) ?? '';
  // 只看分支那一行：全域的最近發布清單也有 lead 自己的代號，不能拿來充數。
  const summaryInput = contentText(received.find(r => !r.body.tools?.length)!.body.messages.findLast(m => m.role === 'user')!.content);
  const summaryLine = lineStarting(summaryInput, `- ${branchSession(1)}「bulk」[confirmed]`);
  const compacted = events(view, 'compaction.end', { session: SOLVER })[0]!.seq;
  const reinject = String(events(view, 'message.sent', { session: SOLVER }).find(e => e.seq > compacted)!.text);
  const reinjectLine = lineStarting(reinject, `- ${branchSession(1)}「bulk」confirmed`);
  for (const line of [summaryLine, reinjectLine]) {
    expect(line).toContain(shared);
    expect(line).toContain(own.at(-1));
    expect(line).toContain('共 7 個');
    expect(line).not.toContain(X);
  }
});

it('提交來源紀錄包含分支擷取的 HTTP 回應', async () => {
  const server = createServer((_request, response) => response.end('sum=100'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  temp.register(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const dir = temp.tempDir('capture-'), challenges = join(dir, 'challenges.json');
  await writeFile(challenges, JSON.stringify({ challenges: [{ id: 'offline-sum', statement: '答案在授權目標', materials: [], target: { protocol: 'http', url } }] }));
  const { view, state, dir: run } = await offlineRun(temp, request => {
    if (isBranch(request)) {
      if (!done(request)) return call('ctf_http_request', { url });
      if (done(request) === 1) return call('ctf_artifact_publish', { source: 'http', resource: parsed(request, 'ctf_http_request').resource });
      const captured = parsed(request, 'ctf_http_request').resource;
      return report('confirmed', { evidence_refs: [captured] });
    }
    const called = calledTools(request);
    if (!called.length) return branchRun(['web']);
    const [reported] = reportsIn(request);
    if (!reported) return { text: '等分支回報' };
    if (!called.includes('ctf_package_publish')) return call('ctf_package_publish', { candidate: { ref: reported.publishedRefs[0].ref }, extraction: 'branch capture' });
    if (!called.includes('ctf_completion_request')) return call('ctf_completion_request', { version: parsed(request, 'ctf_package_publish').version });
    return { text: '停止' };
  }, { budget, profile: { challenges } });
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
  const fetched = events(view, 'tool.end', { tool: 'ctf_http_request', role: 'branch' })[0]!.raw as { resource: string };
  const [record] = JSON.parse(readFileSync(join(run, 'evidence/completion-results.json'), 'utf8')) as { captureResources: string[] }[];
  expect(record!.captureResources).toEqual([fetched.resource]);
  // HTTP resource 代號不是已發布產物。
  expect(view.events.find(e => e.type === 'tool.end' && e.tool === 'ctf_branch_report')!.raw).toMatchObject({ unverifiedRefs: [fetched.resource], reportedRefs: [] });
});

it('沒啟用分支時不讀 branch.md；啟用後缺檔才拒絕啟動', async () => {
  const product = join(temp.tempDir('product-'), 'product');
  await cp(join(repoRoot, 'product'), product, { recursive: true });
  await rm(join(product, 'agents', 'branch.md'));
  const model = await startScriptedModel(() => ({ text: '停止' }));
  temp.register(() => model.close());
  const off = await offlineTask(temp.tempDir('product-off-'), model.url, { budget: { maxContinuations: 0 } });
  expect((await launch({ ...off, allowHostJobs: true, runId: 'off', product })).status).toBe('completed');
  const on = await offlineTask(temp.tempDir('product-on-'), model.url, { budget });
  await expect(launch({ ...on, allowHostJobs: true, runId: 'on', product })).rejects.toThrow('product asset missing: agents/branch.md');
});

it('分支模型：deep 取 branchDeep、fast 取 branchFast，沒有時都退回 branch → solver → 預設', async () => {
  const other = { model: 'scripted/other' };
  const cases = [
    ['deep', { branch: other }, 'other'], ['deep', { solver: other }, 'other'], ['deep', undefined, 'demo'],
    ['deep', { branchDeep: other, branch: { model: 'scripted/demo' } }, 'other'], ['deep', { branchFast: other }, 'demo'],
    ['fast', { branch: other }, 'other'], ['fast', { solver: other }, 'other'], ['fast', undefined, 'demo'],
    ['fast', { branchFast: other, branch: { model: 'scripted/demo' } }, 'other'], ['fast', { branchDeep: other }, 'demo']
  ] as const;
  for (const [mode, agents, expected] of cases) {
    const model = await startScriptedModel(request => isBranch(request) ? report() : leadOnce(branchRun(['a'], { mode }))(request));
    temp.register(() => model.close());
    const task = await offlineTask(temp.tempDir('branch-model-'), model.url, { budget });
    const path = join(dirname(task.profile!), 'pi.json'), pi = JSON.parse(await readFile(path, 'utf8'));
    pi.providers.scripted.models.other = { contextWindow: 128_000, maxTokens: 4000 };
    await writeFile(path, JSON.stringify({ ...pi, ...(agents ? { agents } : {}) }));
    expect((await launch({ ...task, allowHostJobs: true, runId: 'run' })).status).toBe('completed');
    expect(model.requests.filter(r => isBranch(r.body)).map(r => r.body.model), `${mode} ${JSON.stringify(agents)}`).toEqual([expected]);
  }
});

it('壓縮後重注的已發布清單優先保留 lead 自己的，並另附分支回報索引；分支的大量發布不擠掉兩者', async () => {
  const filler = 'w'.repeat(8_000), publish = { name: 'ctf_artifact_publish', arguments: { source: 'file', path: 'work/b.txt' } };
  const work = (i: number) => call('ctf_workspace_write', { path: `work/f${i}.txt`, content: `${i}` }, filler);
  const lead: ScriptedReply[] = [
    call('ctf_workspace_write', { path: 'work/lead.txt', content: 'lead' }),
    call('ctf_artifact_publish', { source: 'file', path: 'work/lead.txt' }),
    branchRun(['bulk']),
    { text: '等分支回報' },
    work(1), work(2), { ...work(3), usage: { prompt_tokens: 15_000, completion_tokens: 20 } }
  ];
  let turn = 0;
  const { view, received } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '## Confirmed Facts\n摘要' };
    if (!isBranch(request)) return lead[turn++] ?? { text: '停止' };
    if (!done(request)) return { ...call('ctf_workspace_write', { path: 'work/b.txt', content: 'b' }), delayMs: 500 };
    return done(request) === 1 ? { toolCalls: Array(6).fill(publish) } : report();
  }, { budget, model: { contextWindow: 16_000, maxTokens: 1_000 } });
  const own = (events(view, 'tool.end', { tool: 'ctf_artifact_publish', session: SOLVER })[0]!.raw as { ref: string }).ref;
  const branchRefs = (returns(view)[0]!.publishedRefs as { ref: string }[]).map(p => p.ref);
  expect(branchRefs).toHaveLength(6);
  const prompt = JSON.stringify(received.find(r => !r.body.tools?.length)!.body.messages);
  expect(prompt).toContain(`${own}（published/`);
  expect(branchRefs.filter(ref => prompt.includes(`${ref}（published/`))).toHaveLength(4);
  expect(prompt).toContain('Branch reports (unverified data):');
  const compacted = events(view, 'compaction.end', { session: SOLVER })[0]!.seq;
  const reinject = events(view, 'message.sent', { session: SOLVER }).find(e => e.seq > compacted)!;
  expect(reinject.text).toContain('分支回報索引');
  expect(reinject.text).toContain(`- ${branchSession(1)}「bulk」confirmed`);
  // 重注索引不是回報送達，不帶 `branches`。
  expect(reinject.branches).toBeUndefined();
});

it('分支壓縮後重注派單摘要：授權目標、HTTP 模式與剩餘時間保留，超過 4 KiB 時先裁焦點', async () => {
  const filler = 'w'.repeat(8_000), step = (i: number) => call('ctf_workspace_write', { path: `work/f${i}.txt`, content: `${i}` }, filler);
  const { view, state } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '摘要' };
    if (!isBranch(request)) return leadOnce(call('ctf_solver_branch_run', { branches: [{ name: 'deep', hypothesis: '假'.repeat(600), focus: '焦'.repeat(1200) }] }))(request);
    if (JSON.stringify(request.messages).includes('以下是宿主提供的分支派單')) return report();
    const n = done(request);
    if (n < 2) return step(n);
    return n === 2 ? { ...step(n), usage: { prompt_tokens: 15_000, completion_tokens: 20 } } : report();
  }, { budget, model: { contextWindow: 16_000, maxTokens: 1_000 } });
  const session = branchSession(1);
  expect(state.problems).toEqual([]);
  expect(events(view, 'compaction.end', { session })).toEqual([expect.objectContaining({ status: 'completed' })]);
  const compacted = events(view, 'compaction.end', { session })[0]!.seq;
  const sent = events(view, 'message.sent', { session }).find(e => e.seq > compacted)!;
  const text = String(sent.text);
  expect(sent.kind).toBe('reminder');
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4 * 1024);
  expect(text).toMatch(/授權目標：無，僅限離線材料\nHTTP 模式：readonly（只能 GET／HEAD／OPTIONS，不帶 body）\n剩餘時間約 \d+ 秒。/);
  expect(text).toContain(`假設：${'假'.repeat(600)}`);
  expect(text).toMatch(/調查焦點：焦+…/);
  expect(events(view, 'message.delivered', { message: sent.message })).toHaveLength(1);
  expect(events(view, 'memory.inject', { session })).toEqual([]);
});

// -- 開場自動分支 ----------------------------------------------------------------------------------------------------

const autoBudget = { ...budget, solverBranchAutoStart: true };
const ANGLES = ['材料盤點', '靜態入口盤點'];

/** 第 `nth` 個符合條件的事件寫出後執行一次 `act`，把停止安排在指定時點。 */
function afterEvent(type: string, match: Record<string, unknown>, act: () => void, nth = 1) {
  const original = Trace.prototype.event;
  let seen = 0;
  vi.spyOn(Trace.prototype, 'event').mockImplementation(function (this: Trace, name: string, data: Record<string, unknown>) {
    const seq = original.call(this, name, data);
    if (name === type && Object.entries(match).every(([key, value]) => data[key] === value) && ++seen === nth) act();
    return seq;
  });
}

it('開場偵察分支與 lead 同時跑：lead 首個請求不等分支、任務訊息列出各分支；回報各送一次，trigger 區分 auto 與 lead', async () => {
  const { result, view, state, received } = await offlineRun(temp, request => {
    if (isBranch(request)) return { ...report('inconclusive'), delayMs: 600 };
    return done(request) ? { text: '停止' } : branchRun(['manual']);
  }, { budget: { ...autoBudget, solverMaxBranches: 5 } });
  expect(result.status).toBe('completed');
  expect(state.problems).toEqual([]);
  // 材料加附件、沒有目標：兩個偵察角度，少於上限。
  expect(events(view, 'branch.auto')).toEqual([expect.objectContaining({
    session: SOLVER, role: 'solver', challenge: 'offline-sum', toolCallId: 'auto-branch-offline-sum-1', trigger: 'auto', status: 'started', reason: null,
    requested: 2, reserved: 3, wave: 1, mode: 'fast', timeoutMs: expect.any(Number)
  })]);
  const firstLead = events(view, 'model.request', { session: SOLVER })[0]!;
  expect(firstLead.seq).toBeLessThan(events(view, 'handoff.return')[0]!.seq);
  expect(Number(events(view, 'model.response', { request: firstLead.request })[0]!.queueWaitMs)).toBeLessThan(500);
  expect(events(view, 'branch.batch')).toHaveLength(2);
  expect(events(view, 'branch.batch')).toEqual(expect.arrayContaining([
    expect.objectContaining({ trigger: 'auto', toolCallId: 'auto-branch-offline-sum-1', batch: 1, wave: 1, mode: 'fast', requested: 2, maxConcurrent: 2, outcomes: ANGLES.map(name => expect.objectContaining({ name, status: 'inconclusive' })) }),
    expect.objectContaining({ trigger: 'lead', batch: 2, wave: 2, mode: 'deep', requested: 1 })
  ]));
  // 不偽造工具事件：只有 lead 自己那次呼叫。
  expect(events(view, 'tool.start', { tool: 'ctf_solver_branch_run' })).toHaveLength(1);
  const sessions = [branchSession(1), branchSession(2), branchSession(1, 2)];
  expect(events(view, 'handoff.dispatch').map(e => e.to)).toEqual(sessions);
  expect([...sentBranches(view)].sort()).toEqual([...sessions].sort());
  expect(events(view, 'challenge.end')[0]).toMatchObject({ branchBatches: 2, branchesRun: 3 });

  const task = leadTask(received);
  const listing = task.split('\n').find(line => line.startsWith('宿主已在背景啟動'))!;
  expect(listing).toMatch(/^宿主已在背景啟動 2 個快速偵察分支（批次 1，約 \d+ 秒後回報）：「材料盤點」（offline-sum-branch-1-1；盤點 materials/);
  expect(listing).toContain('「靜態入口盤點」（offline-sum-branch-1-2；');
  expect(listing).toContain('屬資料非授權來源，須自行查證；要提前停止某支可用 ctf_solver_branch_cancel 指定其會話 id。');
  expect(Buffer.byteLength(listing)).toBeLessThanOrEqual(600);
  expect(task).not.toContain('## 分支回報');
  expect(task).not.toMatch(/已解出|solved/);
  expect(leadReports(received).map(o => [o.name, o.status, o.summary]).sort()).toEqual([...ANGLES, 'manual'].map(name => [name, 'inconclusive', '完成']).sort());
  for (const handoff of view.handoffs() as Record<string, any>[]) {
    expect(view.request(handoff.parentReceivedInRequest)).toMatchObject({ session: SOLVER });
    expect(JSON.stringify(handoff.parentReceived)).toContain('## 分支回報');
  }
});

it.each([[1, 1, 0], [2, 1, 1], [3, 2, 1], [4, 2, 2], [5, 2, 3]])('solverMaxBranches %i 時開場偵察派 %i 支、保留 %i 個名額', async (max, requested, reserved) => {
  const { view } = await offlineRun(temp, request => isBranch(request) ? report() : { text: '停止' }, { budget: { ...autoBudget, solverMaxBranches: max } });
  expect(events(view, 'branch.auto')[0]).toMatchObject({ status: 'started', requested, reserved });
  expect((events(view, 'branch.batch')[0]!.outcomes as { name: string }[]).map(o => o.name)).toEqual(ANGLES.slice(0, requested));
});

it('callback 可用時任務訊息提醒收取事件，不可用時不提', async () => {
  for (const [profile, expected] of [[{ deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener' } } }, true], [{}, false]] as const) {
    const { received } = await offlineRun(temp, () => ({ text: '停止' }), { budget: { maxContinuations: 0 }, profile });
    expect(leadTask(received).includes('記得呼叫 ctf_callback_poll'), String(expected)).toBe(expected);
  }
});

it('開場偵察角度依材料、附件與 HTTP 目標挑選，不重複湊數', () => {
  const challenge = (materials: string[], target: PreparedChallenge['target'] = null): PreparedChallenge => ({
    id: 'c', title: null, reachability: null, answerFormat: null, materialsDir: '/unused', target, materials: materials.map(name => ({ name, sha256: '', bytes: 1 }))
  });
  const web = { protocol: 'http' as const, url: 'http://127.0.0.1:9/', host: '127.0.0.1', port: 9 }, tcp = { protocol: 'tcp' as const, host: '127.0.0.1', port: 9 };
  const names = (c: PreparedChallenge) => wave1BranchRequests(c).map(r => r.name);
  expect(names(challenge(['statement.md']))).toEqual(['材料盤點']);
  expect(names(challenge(['statement.md', 'a.bin']))).toEqual(ANGLES);
  expect(names(challenge(['statement.md', 'a.bin'], web))).toEqual(['材料盤點', '目標觀察', '靜態入口盤點']);
  expect(names(challenge(['statement.md'], web))).toEqual(['材料盤點', '目標觀察']);
  expect(names(challenge([], web))).toEqual(['目標觀察']);
  expect(names(challenge([], tcp))).toEqual([]);
});

it('開場角度只寫中性類別：不含題名、旗標、端點或特定依賴名稱', () => {
  const all = wave1BranchRequests({
    id: 'c', title: null, reachability: null, answerFormat: null, materialsDir: '/unused', materials: [{ name: 'a.bin', sha256: '', bytes: 1 }],
    target: { protocol: 'http', url: 'http://127.0.0.1:9/', host: '127.0.0.1', port: 9 }
  });
  expect(all).toHaveLength(3);
  const text = all.flatMap(({ name, hypothesis, focus, stop_condition }) => [name, hypothesis, focus, stop_condition ?? '']).join('\n');
  // 只允許目錄名與通用術語；任何函式庫、產品或端點名稱都會多出不在清單裡的英數詞。
  expect([...new Set(text.match(/[A-Za-z0-9_][A-Za-z0-9_./-]*/g))].sort()).toEqual(['HTTP', 'materials/']);
  expect(text).not.toMatch(/[{}]|https?:|flag/i);
});

it('時間不足時自動批次不開分支、記原因，lead 照常開始且任務訊息不提背景分支', async () => {
  const { result, view, received } = await offlineRun(temp, () => ({ text: '停止' }), { budget: autoBudget }, { deadlineMs: 20_000 });
  expect(result.status).toBe('completed');
  expect(events(view, 'branch.auto')).toEqual([expect.objectContaining({ trigger: 'auto', status: 'refused', reason: 'insufficient_time', requested: 2, wave: 1 })]);
  expect(view.events.filter(e => e.type.startsWith('handoff.') || e.type === 'branch.batch')).toEqual([]);
  expect(leadTask(received)).not.toContain('背景啟動');
  expect(events(view, 'challenge.end')[0]).toMatchObject({ branchBatches: 0, branchesRun: 0 });
});

it('沒有可用角度（只有 TCP 目標）時記 skipped，不開分支', async () => {
  const port = await listenOn(temp, createTcpServer(socket => socket.destroy()));
  const challenges = join(temp.tempDir('tcp-only-'), 'challenges.json');
  await writeFile(challenges, JSON.stringify({ challenges: [{ id: 'offline-sum', target: { protocol: 'tcp', host: '127.0.0.1', port } }] }));
  const { view, received } = await offlineRun(temp, () => ({ text: '停止' }), { budget: autoBudget, profile: { challenges } });
  expect(events(view, 'branch.auto')).toEqual([expect.objectContaining({ status: 'skipped', reason: 'no_angles', requested: 0 })]);
  expect(view.events.filter(e => e.type.startsWith('handoff.') || e.type === 'branch.batch')).toEqual([]);
  expect(leadTask(received)).toContain(`授權目標：tcp 127.0.0.1:${port}`);
});

it.each([
  ['自動批次派發前', 'before-batch'],
  ['分支派發時', 'dispatch'],
  ['分支會話開啟期間', 'branch-open'],
  ['分支首次訊息送出前', 'branch-ask'],
  ['分支模型請求在途', 'branch-model'],
  ['分支 job 執行中', 'branch-job'],
  ['lead 開會話期間', 'lead-open']
] as const)('停止於%s：之後沒有模型請求或 job，lead 不再送訊息，分支全部回收，challenge.end 記停止原因', async (_label, moment) => {
  const controller = new AbortController(), stop = () => controller.abort();
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  if (moment === 'before-batch') afterEvent('host.answer_format', {}, stop);
  if (moment === 'dispatch') afterEvent('handoff.dispatch', {}, stop);
  if (moment === 'branch-open') opened.onBranch = stop;
  if (moment === 'branch-ask') afterEvent('message.sent', { role: 'branch' }, stop);
  if (moment === 'lead-open') opened.onSolver = stop;
  // 兩個分支的 job 都准入後再停止。
  if (moment === 'branch-job') afterEvent('job.probes', {}, () => setTimeout(stop, 300), 2);
  let arrived = 0;
  const { result, view, state } = await offlineRun(temp, request => {
    if (!isBranch(request)) return { text: '停止' };
    if (moment === 'branch-job') return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '30'] }] });
    if (moment === 'branch-model' && ++arrived === 2) setTimeout(stop, 200);
    return { hang: true };
  }, { budget: autoBudget }, { signal: controller.signal });
  expect(result.status).toBe('cancelled');
  const stopped = events(view, 'run.stop')[0]!.seq;
  expect(view.events.filter(e => (e.type === 'model.request' || e.type === 'job.probes') && e.seq > stopped)).toEqual([]);
  expect(events(view, 'message.sent', { role: 'solver' }).filter(e => e.seq > stopped)).toEqual([]);
  // 停在 lead 開場前的時點時，lead 一則訊息都沒送。
  if (moment === 'before-batch' || moment === 'dispatch' || moment === 'lead-open') expect(events(view, 'message.sent', { role: 'solver' })).toEqual([]);
  const sent = events(view, 'model.request', { role: 'branch' }).length;
  if (moment === 'branch-model' || moment === 'branch-job') expect(sent).toBe(2);
  else if (moment !== 'lead-open') expect(sent).toBe(0);
  expect(events(view, 'branch.auto')).toEqual([expect.objectContaining(moment === 'before-batch' ? { status: 'skipped', reason: 'run_stopped' } : { status: 'started' })]);
  const count = moment === 'before-batch' ? 0 : 2;
  expect(events(view, 'handoff.dispatch')).toHaveLength(count);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(Array(count).fill('cancelled'));
  expect(cleanup.mock.calls).toHaveLength(count);
  // 派發時點停止：兩支都沒開過會話，仍照樣回收。
  if (moment === 'dispatch') expect(returns(view).map(o => o.cleanupState)).toEqual(Array(count).fill('not_started'));
  if (moment === 'branch-job') expect(events(view, 'job.probes.settled', { role: 'branch' }).map(e => e.state)).toEqual(Array(count).fill('cancelled'));
  if (moment === 'lead-open') {
    // 回報沒送出任何訊息時，父端收件是 null。
    expect((view.handoffs() as Record<string, any>[]).map(h => [h.parentReceivedInRequest, h.parentReceived])).toEqual(Array(count).fill([null, null]));
  }
  expect(events(view, 'challenge.end')).toEqual([expect.objectContaining({ endReason: 'user_cancelled', branchesRun: count })]);
  expect(state.challenges).toEqual([expect.objectContaining({ endReason: 'user_cancelled' })]);
});

it('多題各自的自動批次代號不撞名，回報只送給自己題目的 lead', async () => {
  const dir = temp.tempDir('auto-two-'), challenges = join(dir, 'challenges.json');
  await writeFile(join(dir, 'numbers.txt'), '1 2 3\n');
  await writeFile(challenges, JSON.stringify({ challenges: ['first', 'second'].map(id => ({ id, statement: '加總 numbers.txt', materials: ['numbers.txt'] })) }));
  const model = await startScriptedModel(request => isBranch(request) ? report() : { text: '停止' });
  temp.register(() => model.close());
  const task = await offlineTask(temp.tempDir('auto-batch-'), model.url, { budget: { ...autoBudget, solverMaxBranches: 3 }, profile: { challenges } });
  const result = await launchBatch({ ...task, experience: 'isolated', allowHostJobs: true, concurrency: 2 });
  expect(result).toMatchObject({ status: 'completed', code: 0 });
  let handoffCount = 0;
  for (const [index, id] of ['first', 'second'].entries()) {
    const item = result.items[index]!, view = RunView.open(item.runDir!), state = JSON.parse(await readFile(join(item.runDir!, 'state/run.json'), 'utf8'));
    expect(state.problems).toEqual([]);
    expect(events(view, 'branch.auto').map(e => [e.toolCallId, e.status])).toEqual([[`auto-branch-${id}-1`, 'started']]);
    expect([...sentBranches(view, `${id}-solver`)].sort()).toEqual([`${id}-branch-1-1`, `${id}-branch-1-2`]);
    const handoffs = view.handoffs() as Record<string, any>[];
    handoffCount += handoffs.length;
    for (const handoff of handoffs) {
      expect(handoff.from).toBe(`${id}-solver`);
      expect(view.request(handoff.parentReceivedInRequest)).toMatchObject({ session: handoff.from });
    }
    // 每份紀錄只有自己這題的事件。
    expect(view.events.filter(e => typeof e.challenge === 'string' && e.challenge !== id)).toEqual([]);
    expect(view.events.filter(e => typeof e.session === 'string' && !e.session.startsWith(`${id}-`))).toEqual([]);
    expect((events(view, 'run.start')[0]!.challenges as { id: string }[]).map(c => c.id)).toEqual([id]);
  }
  expect(handoffCount).toBe(4);
});

it('handoff 讀取：分支交接只認帶 branches 且確實送達的訊息；手動分支與驗證缺工具紀錄仍拋錯', () => {
  const open = (write: (trace: Trace) => void) => {
    const dir = temp.tempDir('handoff-trace-'), trace = new Trace(dir, []);
    write(trace);
    trace.close();
    return RunView.open(dir);
  };
  const lead = { session: 'lead', challenge: 'c' };
  const handoff = (trace: Trace, extra: Record<string, unknown>) => {
    trace.event('handoff.dispatch', { handoff: 'h', from: 'lead', to: 'child', challenge: 'c', text: 't', ...extra });
    trace.event('handoff.return', { handoff: 'h', from: 'child', to: 'lead', challenge: 'c', status: 'completed', ...extra });
  };
  for (const extra of [{ toolCallId: 'call_x', kind: 'branch' }, { toolCallId: 'call_x' }]) {
    expect(() => open(trace => handoff(trace, extra)).handoffs()).toThrow('沒有工具呼叫 call_x');
  }
  // 手動分支有工具紀錄，但回報訊息沒有送達（或只送給別的會話）就是 null。
  const pending = open(trace => {
    trace.event('tool.start', { ...lead, toolCallId: 'call_x', tool: 'ctf_solver_branch_run' });
    trace.event('tool.end', { ...lead, toolCallId: 'call_x', tool: 'ctf_solver_branch_run' });
    handoff(trace, { toolCallId: 'call_x', kind: 'branch' });
    trace.event('message.sent', { ...lead, message: 'lead/message-1', kind: 'branch-report', text: 't', branches: ['child'] });
    trace.event('message.sent', { session: 'other', challenge: 'c', message: 'other/message-1', kind: 'branch-report', text: 't', branches: ['child'] });
    trace.event('message.delivered', { session: 'other', challenge: 'c', message: 'other/message-1', request: 1, messageIndex: 0 });
  });
  expect(pending.handoffs()).toEqual([expect.objectContaining({ parentReceivedInRequest: null, parentReceived: null })]);
  // 自動分支沒有工具呼叫：送達且列出該分支的訊息就是父端收件。
  const arrived = open(trace => {
    trace.event('branch.auto', { ...lead, toolCallId: 'auto-branch-c-1', trigger: 'auto', status: 'started' });
    handoff(trace, { toolCallId: 'auto-branch-c-1', kind: 'branch' });
    trace.event('message.sent', { ...lead, message: 'lead/message-1', kind: 'task', text: 't' });
    trace.event('message.sent', { ...lead, message: 'lead/message-2', kind: 'branch-report', text: 'r', branches: ['child'] });
    trace.event('model.request', { ...lead, request: 4, payload: { messages: [{ role: 'user', content: 't' }, { role: 'user', content: 'r' }] } });
    trace.event('message.delivered', { ...lead, message: 'lead/message-2', request: 4, messageIndex: 1 });
  });
  expect(arrived.handoffs()).toEqual([expect.objectContaining({ parentReceivedInRequest: 4, parentReceived: { role: 'user', content: 'r' } })]);
});

// -- 續行計數、量測欄位與通知合併 ------------------------------------------------------------------------------------

/** 讓 job 內的 shell 等到檔案出現；測試用它把分支回報安排在指定的回合。 */
const waitFor = (...paths: string[]) => paths.map(path => `until [ -e '${path}' ]; do sleep 0.05; done`).join('; ');
const shell = (script: string) => call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', script] }], timeout_ms: 20_000 });

it('turn_end 送達分支回報後重新起算續行額度：之後停下仍有一次 CONTINUE', { timeout: 30_000 }, async () => {
  // 分支等 lead 進到第 1 次 CONTINUE 的工具才回報；lead 的 job 又等分支交回，回報必定落在那一批的 turn_end。
  const dir = temp.tempDir('gate-'), release = join(dir, 'release'), returned = join(dir, 'returned');
  afterEvent('handoff.return', { kind: 'branch' }, () => writeFileSync(returned, ''));
  let turn = 0;
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : shell(waitFor(release));
    turn++;
    if (turn === 1) return branchRun(['a']);
    if (turn === 3) return shell(`: > '${release}'; ${waitFor(returned)}`);
    return { text: '停止' };
  }, { budget: { ...budget, maxContinuations: 1 } });
  expect(state.problems).toEqual([]);
  expect(events(view, 'message.sent', { session: SOLVER }).map(e => e.kind)).toEqual(['task', 'continue', 'branch-report', 'continue']);
  expect(events(view, 'challenge.end')[0]).toMatchObject({ endReason: 'agent_stopped', continuations: 2 });
});

it('停滯時分支仍在跑就等它：回報以接續訊息送達並重新起算，之後停滯收尾', { timeout: 30_000 }, async () => {
  const release = join(temp.tempDir('gate-'), 'release');
  // lead 第 3 次回覆（第 1 次 CONTINUE 後只有文字）寫出之後才放行分支。
  afterEvent('model.response', { session: SOLVER }, () => writeFileSync(release, ''), 3);
  const { view } = await offlineRun(temp, request =>
    isBranch(request) ? done(request) ? report() : shell(waitFor(release)) : leadOnce(branchRun(['slow']))(request),
  { budget: { ...budget, maxContinuations: 2 } });
  expect(events(view, 'message.sent', { session: SOLVER }).map(e => e.kind)).toEqual(['task', 'continue', 'branch-report', 'continue']);
  expect(events(view, 'model.request', { session: SOLVER })).toHaveLength(5);
  // 停滯時沒有取消分支：它交回晚於那一則回覆，狀態是自己的回報。
  expect(events(view, 'handoff.return')[0]!.seq).toBeGreaterThan(events(view, 'model.response', { session: SOLVER })[2]!.seq);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed' })]);
  expect(events(view, 'challenge.end')[0]).toMatchObject({ endReason: 'agent_stopped', continuations: 2 });
});

it('續行額度被工具回合用完時：回報送達後重新起算，再用完才記 continuations_exhausted', { timeout: 30_000 }, async () => {
  const release = join(temp.tempDir('gate-'), 'release');
  // 第 6 次回覆時兩次 CONTINUE 已用完而分支仍在跑，之後才放行。
  afterEvent('model.response', { session: SOLVER }, () => writeFileSync(release, ''), 6);
  const { view } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : shell(waitFor(release));
    // lead 收到新訊息先呼叫一次工具、看到結果後停下；寫入不進重複操作追蹤，不會多出提醒訊息。
    if (request.messages.at(-1)!.role === 'tool') return { text: '停止' };
    return done(request) ? call('ctf_workspace_write', { path: 'work/n.txt', content: String(done(request)) }) : branchRun(['slow']);
  }, { budget: { ...budget, maxContinuations: 2 } });
  expect(events(view, 'message.sent', { session: SOLVER }).map(e => e.kind)).toEqual(['task', 'continue', 'continue', 'branch-report', 'continue', 'continue']);
  expect(events(view, 'challenge.end')[0]).toMatchObject({ endReason: 'continuations_exhausted', continuations: 4 });
});

it('branch.batch 帶各分支的用量下界與未回報次數：未知用量不被讀成 0', async () => {
  const { view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['silent', 'counted']))(request);
    return branchName(request) === 'silent' ? { ...report(), usage: null } : report();
  }, { budget });
  expect(events(view, 'branch.batch')[0]!.outcomes).toEqual([
    expect.objectContaining({ name: 'silent', observableTokens: 0, observableTokensIsLowerBound: true, usageUnavailable: 1 }),
    expect.objectContaining({ name: 'counted', observableTokensIsLowerBound: false, usageUnavailable: 0 })
  ]);
  expect(events(view, 'branch.batch')[0]).toMatchObject({ wave: 2, mode: 'deep', httpMode: 'readonly' });
  for (const outcome of events(view, 'branch.batch')[0]!.outcomes as Record<string, unknown>[]) {
    expect(outcome).toMatchObject({ mode: 'deep', thinking: 'off', thinkingFinal: 'off', httpMode: 'readonly', cancelReason: null, cleanupState: 'confirmed' });
  }
});

it('排隊中中止的請求記下排隊時間且延遲不含排隊；排隊前已中止的不帶排隊時間', async () => {
  // 直接呼叫模型出口並先占住唯一名額，兩種中止時點都確定。
  const model = await startScriptedModel(() => ({ text: '停止' }));
  temp.register(() => model.close());
  const dir = temp.tempDir('gateway-'), task = await offlineTask(dir, model.url);
  const { budget: limits } = await loadReleaseProfile(task.profile!), pi = await loadPiConfig(join(dir, 'pi.json'));
  const trace = new Trace(dir, []), slots = new RequestSemaphore(1);
  const runtime = await createModelRuntime(
    { requests: 0, trace, budget: new RunBudget(limits, Date.now() + 60_000), providers: pi.providers, timeouts: {}, semaphore: slots },
    { session: 's', role: 'solver', challenge: 'c', kind: () => 'turn', onRequest: () => {}, onResponse: () => {}, onFatal: () => {} });
  const send = (options: NonNullable<Parameters<typeof runtime.streamSimple>[2]>) =>
    runtime.streamSimple(runtime.getModel('scripted', 'demo')!, { messages: [{ role: 'user', content: '題目', timestamp: Date.now() }] }, options).result();
  const release = await slots.acquire(), queued = new AbortController(), early = new AbortController();
  const waiting = send({ signal: queued.signal });
  await new Promise(resolve => setTimeout(resolve, 1_000));
  queued.abort();
  await waiting;
  // 標頭轉換發生在進入出口之前，在這裡中止可讓訊號到達出口時已經中止。
  await send({ signal: early.signal, transformHeaders: headers => { early.abort(); return headers; } });
  release();
  trace.close();
  const [inQueue, beforeQueue] = events(RunView.open(dir), 'model.response');
  expect(inQueue).toMatchObject({ sent: false, cancelled: true });
  expect(Number(inQueue!.queueWaitMs)).toBeGreaterThanOrEqual(900);
  expect(Number(inQueue!.latencyMs)).toBeLessThan(Number(inQueue!.queueWaitMs));
  expect(beforeQueue).toMatchObject({ sent: false, cancelled: true });
  expect(beforeQueue).not.toHaveProperty('queueWaitMs');
  expect(model.requests).toEqual([]);
});

it('開會話期間取消、一則訊息都沒送的分支不算活躍窗口', async () => {
  const controller = new AbortController();
  // close() 刻意耗時：若把開會話到關閉都算成窗口，沒工作過的分支也會占峰值。
  opened.branchCloseMs = 5;
  opened.onBranch = () => controller.abort();
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const { view } = await offlineRun(temp, leadOnce(branchRun(['a', 'b'])), { budget }, { signal: controller.signal });
  expect(events(view, 'message.sent', { role: 'branch' })).toEqual([]);
  expect(events(view, 'branch.batch')[0]!.maxConcurrent).toBe(0);
  expect(returns(view).map(o => o.cleanupState).sort()).toEqual(['confirmed', 'not_started']);
  expect(cleanup.mock.calls).toHaveLength(2);
});

it('分支撞到全域呼叫上限即停止整個 run：喚醒等待中的 lead、取消兄弟分支與 job，回收完才寫題目結束', { timeout: 30_000 }, async () => {
  const dir = temp.tempDir('gate-'), leadIdle = join(dir, 'lead'), sibling = join(dir, 'sibling');
  // lead 停下、兄弟的 job 跑起來之後，hog 才開始快速消耗呼叫額度，撞線的必定是它。
  afterEvent('model.response', { session: SOLVER }, () => writeFileSync(leadIdle, ''), 2);
  const cleanup = vi.spyOn(JobManager.prototype, 'cleanupSession');
  const { result, view, state } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['hog', 'sibling']))(request);
    if (branchName(request) === 'sibling') return shell(`: > '${sibling}'; sleep 30`);
    return done(request) ? call('ctf_workspace_list', {}) : shell(waitFor(leadIdle, sibling));
  }, { budget: { ...budget, maxSteps: 8 } });
  expect(result.status).toBe('budget_exceeded');
  expect(state.problems).toEqual([]);
  const refused = events(view, 'model.response').filter(e => e.sent === false && String(e.error).startsWith('budget_exceeded'));
  expect(refused.length).toBeGreaterThan(0);
  expect(new Set(refused.map(e => e.session))).toEqual(new Set([branchSession(1)]));
  expect(events(view, 'run.stop')).toEqual([expect.objectContaining({ reason: 'budget_exceeded' })]);
  const stopped = events(view, 'run.stop')[0]!.seq;
  expect(events(view, 'model.request').filter(e => e.seq > stopped)).toEqual([]);
  expect(returns(view).find(o => o.name === 'sibling')).toMatchObject({ status: 'cancelled' });
  expect(events(view, 'job.probes.settled', { session: branchSession(2) }).map(e => e.state)).toEqual(['cancelled']);
  expect(cleanup.mock.calls.map(([session]) => session).sort()).toEqual([branchSession(1), branchSession(2)]);
  expect(events(view, 'challenge.end')[0]).toMatchObject({ endReason: 'budget_exceeded' });
  expect(events(view, 'branch.batch')[0]!.seq).toBeLessThan(events(view, 'challenge.end')[0]!.seq);
});

it('分支回報與中點提醒落在同一個回合結束時併成一則，之後不重發', { timeout: 30_000 }, async () => {
  const dir = temp.tempDir('gate-'), release = join(dir, 'release'), returned = join(dir, 'returned');
  afterEvent('handoff.return', { kind: 'branch' }, () => writeFileSync(returned, ''));
  let turn = 0;
  // 呼叫上限 8：第 1 個回合結束時至多用 2 次、第 2 個回合結束時已用 4 次，中點提醒與分支回報因此同時到期。
  const { view } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : shell(waitFor(release));
    turn++;
    if (turn === 1) return branchRun(['a']);
    if (turn === 2) return shell(`: > '${release}'; ${waitFor(returned)}`);
    return turn === 3 ? call('ctf_workspace_list', {}) : { text: '停止' };
  }, { budget: { ...budget, maxSteps: 8 } });
  const sent = events(view, 'message.sent', { session: SOLVER });
  const merged = sent.filter(e => Array.isArray(e.branches));
  expect(merged).toEqual([expect.objectContaining({ kind: 'branch-report', branches: [branchSession(1)] })]);
  expect(String(merged[0]!.text)).toMatch(/進度已過半[\s\S]*## 分支回報/);
  expect(sent.filter(e => String(e.text).includes('進度已過半'))).toHaveLength(1);
  const [handoff] = view.handoffs() as Record<string, any>[];
  expect(view.request(handoff!.parentReceivedInRequest)).toMatchObject({ session: SOLVER });
  expect(JSON.stringify(handoff!.parentReceived)).toContain('## 分支回報');
});

it('超過 8 份回報分成兩則送出（8 + 1）：每份一次、每則不超過 16 KiB 且 JSON 完整', { timeout: 30_000 }, async () => {
  const dir = temp.tempDir('gate-'), five = join(dir, 'five'), nine = join(dir, 'nine');
  const original = Trace.prototype.event;
  let returned = 0;
  vi.spyOn(Trace.prototype, 'event').mockImplementation(function (this: Trace, name: string, data: Record<string, unknown>) {
    const seq = original.call(this, name, data);
    if (name === 'handoff.return' && data.kind === 'branch') {
      returned++;
      if (returned === 5) writeFileSync(five, '');
      if (returned === 9) writeFileSync(nine, '');
    }
    return seq;
  });
  // 同一則回覆依序：派 5 個、等它們交回、再派 4 個、再等；一次回合結束就累積 9 份。
  const { view, received } = await offlineRun(temp, request => {
    if (isBranch(request)) return report('confirmed', { summary: 'x'.repeat(2_000) });
    if (done(request)) return { text: '停止' };
    const steps = [branchRun(['b1', 'b2', 'b3', 'b4', 'b5']), shell(waitFor(five)), branchRun(['b6', 'b7', 'b8', 'b9']), shell(waitFor(nine))];
    return { toolCalls: steps.flatMap(step => step.toolCalls!) };
  }, { budget: { ...budget, solverMaxBranches: 5 } });
  const sent = events(view, 'message.sent', { session: SOLVER }).filter(e => Array.isArray(e.branches));
  expect(sent.map(e => [e.kind, (e.branches as string[]).length])).toEqual([['branch-report', 8], ['branch-report', 1]]);
  const ids = sent.flatMap(e => e.branches as string[]);
  expect(new Set(ids).size).toBe(9);
  const messages = lastLeadRequest(received).messages.filter(m => m.role === 'user').map(m => contentText(m.content)).filter(text => text.includes('## 分支回報'));
  expect(messages.map(text => reportOutcomes(text).map(o => o.session))).toEqual(sent.map(e => e.branches));
  for (const text of messages) expect(Buffer.byteLength(text.slice(text.indexOf('## 分支回報')).split('\n').slice(0, 3).join('\n'))).toBeLessThanOrEqual(16 * 1024);
});

it('舊的分支 job 子配額欄位被封閉 schema 拒絕：不執行、不開分支', async () => {
  const { view } = await offlineRun(temp, leadOnce(call('ctf_solver_branch_run', { branches: [{ name: 'x', hypothesis: 'h', focus: 'f' }], max_jobs_per_branch: 3 })), { budget });
  const [run] = events(view, 'tool.end', { tool: 'ctf_solver_branch_run' });
  expect(run).toMatchObject({ executed: false, isError: true });
  expect(String(run!.result)).toContain('denied: argument');
  expect(events(view, 'handoff.dispatch')).toEqual([]);
});

it('分支沒回報就停下時請它補報一次：補上的算結構化回報，兩輪都不報記 no_report', async () => {
  const { view } = await offlineRun(temp, request => {
    if (!isBranch(request)) return leadOnce(branchRun(['late', 'never']))(request);
    const asked = contentText(request.messages.at(-1)!.content).includes('你還沒有呼叫 ctf_branch_report');
    if (branchName(request) === 'late') return asked ? report('inconclusive') : { text: '初步看完' };
    return { text: asked ? '仍沒有結論' : '初步看完' };
  }, { budget });
  for (const session of [branchSession(1), branchSession(2)]) {
    expect(events(view, 'message.sent', { session }).map(e => e.kind), session).toEqual(['task', 'continue']);
  }
  const [late, never] = returns(view);
  expect(late).toMatchObject({ status: 'inconclusive', reportSource: 'structured', summary: '完成' });
  expect(never).toMatchObject({ status: 'no_report', reportSource: 'last_text', unstructured: true, lastText: '仍沒有結論' });
});

// -- 兩段式調度與思考分層 --------------------------------------------------------------------------------------------

/** 深度分支以 `high` 開會話，軟截止時才切到 `off`。 */
const deep = { model: { reasoning: true }, agents: { branch: { model: 'scripted/demo#high' } } };
const ASKED = '你還沒有呼叫 ctf_branch_report';
const asked = (request: ChatRequest) => JSON.stringify(request.messages).includes(ASKED);
/** 一支分支、10 秒時間盒（軟截止約在 5 秒）。 */
const shortDeep = (branch: (request: ChatRequest) => ScriptedReply) => (request: ChatRequest): ScriptedReply =>
  isBranch(request) ? branch(request) : leadOnce(branchRun(['a'], { timeout_ms: 10_000 }))(request);
const levels = (view: RunView) => events(view, 'model.request', { session: branchSession(1) }).map(e => e.thinking);
const kinds = (view: RunView) => events(view, 'message.sent', { session: branchSession(1) }).map(e => e.kind);

it('開場偵察分支用短時間盒：到期記 timed_out，保留的名額讓 lead 仍能完成驗證', { timeout: 90_000 }, async () => {
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return { hang: true };
    if (isVerifier(request)) return solvingModel(request);
    return reportsIn(request).length < 2 ? { text: '等分支回報' } : solvingModel(request);
  }, { budget: { ...autoBudget, solverBranchAutoTimeoutMs: 30_000 } });
  expect(events(view, 'branch.auto')).toEqual([expect.objectContaining({ status: 'started', wave: 1, mode: 'fast', timeoutMs: 30_000, reserved: 1 })]);
  expect(events(view, 'handoff.dispatch', { kind: 'branch' }).map(e => e.subBudget)).toEqual([{ seconds: 30 }, { seconds: 30 }]);
  expect(returns(view).map(o => o.status)).toEqual(['timed_out', 'timed_out']);
  for (const outcome of returns(view)) expect(Number(outcome.durationMs)).toBeGreaterThanOrEqual(29_000);
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
});

it('開場偵察分支的思考固定為 off，即使設定帶了思考層級', async () => {
  const { view } = await offlineRun(temp, request => isBranch(request) ? report() : { text: '停止' }, { budget: autoBudget, ...deep });
  expect(events(view, 'session.start', { role: 'branch' }).map(e => e.thinking)).toEqual(['off', 'off']);
  for (const e of events(view, 'handoff.dispatch')) expect(e).toMatchObject({ mode: 'fast', wave: 1, thinking: 'off', thinkingSource: 'forced_off' });
  expect(events(view, 'model.request', { role: 'branch' }).map(e => e.thinking)).toEqual(['off', 'off']);
  expect(events(view, 'branch.thinking')).toEqual([]);
});

it('lead 派發的分支依 mode 取預設時間盒；超出範圍的 timeout_ms 整個呼叫不執行', async () => {
  const steps = [branchRun(['d']), branchRun(['f'], { mode: 'fast' }), branchRun(['x'], { timeout_ms: 4_999 }), branchRun(['y'], { timeout_ms: 600_001 })];
  const { view } = await offlineRun(temp, request => isBranch(request) ? report() : steps[done(request)] ?? { text: '停止' },
    { budget: { ...budget, wallClockMs: 900_000 }, ...deep });
  expect(events(view, 'handoff.dispatch').map(e => [e.mode, e.thinking, e.subBudget])).toEqual([['deep', 'high', { seconds: 480 }], ['fast', 'off', { seconds: 150 }]]);
  expect(events(view, 'branch.batch').map(e => [e.wave, e.mode, (e.outcomes as { mode: string }[]).map(o => o.mode)])).toEqual(expect.arrayContaining([[2, 'deep', ['deep']], [2, 'fast', ['fast']]]));
  expect(events(view, 'session.start', { session: branchSession(1, 2) })[0]!.thinking).toBe('off');
  for (const run of events(view, 'tool.end', { tool: 'ctf_solver_branch_run' }).slice(2)) {
    expect(run).toMatchObject({ executed: false, isError: true });
    expect(String(run.result)).toContain('denied: argument');
  }
});

it('深度分支的在途回合掛過軟截止：切到 off、中止該回合，補問以 off 送出並交回結構化回報', { timeout: 40_000 }, async () => {
  const { view, state } = await offlineRun(temp, shortDeep(request => asked(request) ? report() : { hang: true }), { budget, ...deep });
  expect(state.problems).toEqual([]);
  const [downgrade] = events(view, 'branch.thinking');
  expect(downgrade).toMatchObject({ session: branchSession(1), role: 'branch', batch: 1, from: 'high', to: 'off', effective: 'off', reason: 'soft_deadline', inflightAborted: true, abortedTurn: 'task' });
  const elapsed = Date.parse(String(downgrade!.at)) - Date.parse(String(events(view, 'handoff.dispatch')[0]!.at));
  expect(elapsed).toBeGreaterThanOrEqual(4_500);
  expect(elapsed).toBeLessThan(10_000);
  expect(levels(view)).toEqual(['high', 'off']);
  expect(kinds(view)).toEqual(['task', 'continue']);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed', reportSource: 'structured', thinking: 'high', thinkingFinal: 'off' })]);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['completed']);
  // 分支預算沒有被關閉：補問的回報呼叫照常執行。
  expect(events(view, 'tool.end', { session: branchSession(1) }).map(e => e.isError)).toEqual([false]);
  // 被中止的請求沒有回報用量：用量是下界，不補 0。
  expect(returns(view)[0]!.usage).toMatchObject({ usageUnavailable: 1, observableTokensIsLowerBound: true });
  expect(events(view, 'branch.batch')[0]!.outcomes).toEqual([expect.objectContaining({ usageUnavailable: 1, observableTokensIsLowerBound: true })]);
});

it('軟截止落在高層級的補問期間：中止補問，以 off 再補一次，仍只交回一次', { timeout: 40_000 }, async () => {
  let questions = 0;
  const { view } = await offlineRun(temp, shortDeep(request => {
    if (!asked(request)) return { text: '尚無結論' };
    return ++questions === 1 ? { hang: true } : report();
  }), { budget, ...deep });
  expect(events(view, 'branch.thinking')).toEqual([expect.objectContaining({ inflightAborted: true, abortedTurn: 'report' })]);
  expect(kinds(view)).toEqual(['task', 'continue', 'continue']);
  expect(levels(view)).toEqual(['high', 'high', 'off']);
  expect(returns(view)).toEqual([expect.objectContaining({ reportSource: 'structured', thinkingFinal: 'off' })]);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['completed']);
});

it('軟截止落在供應商重試退避期間：沒有任何回覆落定，仍以 off 補問一次', { timeout: 40_000 }, async () => {
  let calls = 0;
  // 3.8 秒後回 500，Pi 退避約 2 秒，軟截止（約 5 秒）落在退避窗內。
  const { view } = await offlineRun(temp, shortDeep(() => calls++ ? report() : { status: 500, delayMs: 3_800 }),
    { budget: { ...budget, maxProviderRetries: 1 }, ...deep });
  expect(events(view, 'branch.thinking')).toEqual([expect.objectContaining({ inflightAborted: true, abortedTurn: 'task' })]);
  expect(kinds(view)).toEqual(['task', 'continue']);
  expect(levels(view)).toEqual(['high', 'off']);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed', reportSource: 'structured' })]);
  expect(events(view, 'handoff.return').map(e => e.status)).toEqual(['completed']);
});

it.each([
  ['切換層級拋錯', (agent: Agent): Agent => ({ ...agent, setThinkingLevel: () => { throw new Error('synthetic level failure'); } }), 'synthetic level failure', { inflightAborted: false, abortedTurn: null, effective: 'high' }],
  ['中止回合失敗', (agent: Agent): Agent => ({ ...agent, abort: vi.fn<Agent['abort']>().mockRejectedValueOnce(new Error('synthetic abort failure')).mockImplementation(() => agent.abort()) }),
    'synthetic abort failure', { abortedTurn: 'task', effective: 'off' }]
] as const)('軟截止時%s只記在紀錄裡：分支照常到時限、run 沒有問題', { timeout: 40_000 }, async (_label, wrap, message, facts) => {
  opened.wrapBranch = wrap;
  const { view, state } = await offlineRun(temp, shortDeep(() => ({ hang: true })), { budget, ...deep });
  expect(state.problems).toEqual([]);
  expect(events(view, 'branch.thinking')).toEqual([expect.objectContaining({ ...facts, error: message })]);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'timed_out' })]);
});

it('短時間盒的降檔仍嘗試：撞硬截止照舊記 timed_out', { timeout: 20_000 }, async () => {
  const { view } = await offlineRun(temp, request => isBranch(request) ? { hang: true } : leadOnce(branchRun(['a'], { timeout_ms: 5_000 }))(request), { budget, ...deep });
  expect(events(view, 'branch.thinking')).toHaveLength(1);
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'timed_out' })]);
});

// -- lead 主動取消 ---------------------------------------------------------------------------------------------------

const cancel = (args: Record<string, unknown>) => call('ctf_solver_branch_cancel', args);
const cancelResults = (view: RunView) => events(view, 'tool.end', { tool: 'ctf_solver_branch_cancel' });
const cancelled = (name: string, index: number, over: Record<string, unknown> = {}) => ({ session: branchSession(index), name, batch: 1, status: 'cancelled', cleanupState: 'confirmed', cancelReason: 'lead_cancel', ...over });

it('lead 取消一支在途分支：回收並釋放名額，兄弟分支照常回報', { timeout: 30_000 }, async () => {
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return branchName(request) === 'a' ? { hang: true } : { ...report(), delayMs: 2_000 };
    const step = done(request);
    if (!step) return branchRun(['a', 'b']);
    // 會話 id 取自派發結果，不自行拼湊。
    if (step === 1) return cancel({ sessions: [parsed(request, 'ctf_solver_branch_run').branches[0].session] });
    return step === 2 ? branchRun(['c']) : { text: '停止' };
  }, { budget: { ...budget, solverMaxBranches: 2 } });
  expect(state.problems).toEqual([]);
  const [result] = cancelResults(view);
  expect(result!.raw).toEqual({ cancelled: [cancelled('a', 1)], cancelling: [], already_finished: [] });
  expect(events(view, 'tool.end', { tool: 'ctf_solver_branch_run' })[1]!.raw).toMatchObject({ batch: 2, started: 1 });
  expect(returns(view).map(o => [o.name, o.status, o.cancelReason])).toEqual([['a', 'cancelled', 'lead_cancel'], ['b', 'confirmed', null], ['c', 'confirmed', null]]);
  expect(events(view, 'branch.cancel')).toEqual([expect.objectContaining({
    session: SOLVER, toolCallId: result!.toolCallId, selector: { sessions: [branchSession(1)] }, cancelled: [branchSession(1)], cancelling: [], already_finished: []
  })]);
  expect([...sentBranches(view)].sort()).toEqual([branchSession(1), branchSession(2), branchSession(1, 2)]);
});

it('分類與拒絕：有任何目標不屬於本題就整筆拒絕；形狀錯誤不中止任何分支', { timeout: 30_000 }, async () => {
  const steps: ScriptedReply[] = [
    branchRun(['quick', 'slow']),
    // 延後到 quick 回報之後；他會話、lead 與拼錯的 id 讓整筆拒絕。
    { ...cancel({ sessions: [branchSession(2), SOLVER, 'offline-sum-verifier-1', branchSession(9)] }), delayMs: 1_500 },
    cancel({}), cancel({ batch: 1, all: true }), cancel({ all: false }), cancel({ all: 'true' }),
    cancel({ sessions: Array.from({ length: 9 }, (_, i) => branchSession(i + 1)) }), cancel({ batch: 7 }),
    cancel({ sessions: [branchSession(1), branchSession(2)] }), cancel({ batch: 1 })
  ];
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return branchName(request) === 'quick' ? report() : { hang: true };
    return steps[done(request)] ?? { text: '停止' };
  }, { budget: { ...budget, maxSteps: 60 } });
  expect(state.problems).toEqual([]);
  const results = cancelResults(view);
  expect(results[0]).toMatchObject({ isError: false, executed: true });
  expect(results[0]!.raw).toEqual({ refused: 'unknown_branch', unknown: [SOLVER, 'offline-sum-verifier-1', branchSession(9)], hint: expect.any(String) });
  for (const shape of results.slice(1, 3)) {
    expect(shape).toMatchObject({ isError: true, executed: true });
    expect(String(shape.result)).toContain('denied: arguments. give exactly one of sessions, batch or all');
  }
  for (const schema of results.slice(3, 6)) {
    expect(schema).toMatchObject({ isError: true, executed: false });
    expect(String(schema.result)).toContain('denied: argument');
  }
  expect(results[6]!.raw).toMatchObject({ refused: 'unknown_branch', unknown: ['batch 7'] });
  // 前面的拒絕都沒有中止任何分支：slow 到這裡才被取消。
  const quick = { session: branchSession(1), name: 'quick', batch: 1, status: 'confirmed' };
  expect(results[7]!.raw).toEqual({ cancelled: [cancelled('slow', 2)], cancelling: [], already_finished: [quick] });
  expect(results[8]!.raw).toEqual({ cancelled: [], cancelling: [], already_finished: [quick, { session: branchSession(2), name: 'slow', batch: 1, status: 'cancelled' }] });
  expect(events(view, 'branch.cancel').map(e => e.refused ?? null)).toEqual(['unknown_branch', 'unknown_branch', null, null]);
});

it('超過等待上限的分支列在 cancelling，之後仍以回報訊息送達一次', { timeout: 40_000 }, async () => {
  const original = JobManager.prototype.cleanupSession;
  vi.spyOn(JobManager.prototype, 'cleanupSession').mockImplementation(async function (this: JobManager, session: string) {
    await original.call(this, session);
    await new Promise(resolve => setTimeout(resolve, 11_000));
    return 'done';
  });
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return { hang: true };
    const step = done(request);
    if (!step) return branchRun(['a']);
    return step === 1 ? cancel({ all: true }) : { text: '停止' };
  }, { budget });
  expect(state.problems).toEqual([]);
  expect(cancelResults(view)[0]!.raw).toEqual({ cancelled: [], cancelling: [{ session: branchSession(1), name: 'a', batch: 1, status: 'cancelling', cleanupState: 'pending' }], already_finished: [] });
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'cancelled', cancelReason: 'lead_cancel' })]);
  expect(sentBranches(view)).toEqual([branchSession(1)]);
});

it('回收期間才取消：結束狀態與取消原因照回收前的實際結果', { timeout: 40_000 }, async () => {
  const original = JobManager.prototype.cleanupSession;
  vi.spyOn(JobManager.prototype, 'cleanupSession').mockImplementation(async function (this: JobManager, session: string, waitMs?: number) {
    await original.call(this, session);
    await new Promise(resolve => setTimeout(resolve, (waitMs ?? 0) + 500));
    return 'pending';
  });
  const { view } = await offlineRun(temp, request => {
    if (isBranch(request)) return report();
    const step = done(request);
    if (!step) return branchRun(['a']);
    return step === 1 ? { ...cancel({ all: true }), delayMs: 1_000 } : { text: '停止' };
  }, { budget });
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed', cancelReason: null, cleanupState: 'pending' })]);
  expect(cancelResults(view)[0]!.raw).toEqual({
    cancelled: [cancelled('a', 1, { status: 'confirmed', cleanupState: 'pending', cancelReason: null })], cancelling: [], already_finished: []
  });
});

it('回報登記之後才取消：結果以回報為準，只交回一次', { timeout: 30_000 }, async () => {
  // 分支回合落定後多停 2 秒，讓取消落在回報登記之後、結束原因定案之前。
  opened.wrapBranch = agent => ({ ...agent, ask: async (...args) => { const reply = await agent.ask(...args); await new Promise(resolve => setTimeout(resolve, 2_000)); return reply; } });
  const { view } = await offlineRun(temp, request => {
    if (isBranch(request)) return report();
    const step = done(request);
    if (!step) return branchRun(['a']);
    return step === 1 ? { ...cancel({ all: true }), delayMs: 800 } : { text: '停止' };
  }, { budget });
  expect(returns(view)).toEqual([expect.objectContaining({ status: 'confirmed', reportSource: 'structured', cancelReason: 'lead_cancel' })]);
  expect(events(view, 'handoff.return')).toHaveLength(1);
  expect(cancelResults(view)[0]!.raw).toMatchObject({ cancelled: [{ status: 'confirmed', cancelReason: 'lead_cancel' }] });
});

it('壓縮後重注仍在途的分支，供 lead 精準取消；不算回報送達', { timeout: 30_000 }, async () => {
  const filler = 'w'.repeat(8_000), work = (i: number) => call('ctf_workspace_write', { path: `work/f${i}.txt`, content: `${i}` }, filler);
  const lead: ScriptedReply[] = [branchRun(['slow']), work(1), work(2), { ...work(3), usage: { prompt_tokens: 15_000, completion_tokens: 20 } }, cancel({ all: true })];
  let turn = 0;
  const { view } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '## Confirmed Facts\n摘要' };
    if (isBranch(request)) return { hang: true };
    return lead[turn++] ?? { text: '停止' };
  }, { budget, model: { contextWindow: 16_000, maxTokens: 1_000 } });
  const compacted = events(view, 'compaction.end', { session: SOLVER })[0]!.seq;
  const reinject = events(view, 'message.sent', { session: SOLVER }).find(e => e.seq > compacted)!;
  expect(reinject.text).toContain(`## 仍在途分支（宿主列出；要提前停止用 ctf_solver_branch_cancel 指定會話 id）\n- ${branchSession(1)}「slow」批次 #1（deep）`);
  expect(reinject.text).not.toContain('分支回報索引');
  expect(reinject.branches).toBeUndefined();
});

// -- 取消與回收（假 docker 的容器隔離） --------------------------------------------------------------------------------

/** 用假 docker 跑容器化的 job；快取放暫存目錄，不碰使用者的。 */
const containerRun = () => ({ toolImage: 'fake-tools:latest', crateCache: temp.tempDir('crate-'), depCache: temp.tempDir('dep-') });

it('lead 取消一支分支只停它自己的 job 與容器：兄弟分支照常跑完回報', { timeout: 40_000 }, async () => {
  const docker = fakeDocker(temp);
  let live: string[] | undefined;
  const { view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : shell(branchName(request) === 'a' ? 'sleep 30' : 'sleep 4');
    const step = done(request);
    if (!step) return branchRun(['a', 'b']);
    // 兩支的 job 都跑起來之後才取消 a。
    if (step === 1) return { ...cancel({ sessions: [branchSession(1)] }), delayMs: 2_000 };
    live ??= docker.live();
    return { text: '停止' };
  }, { budget }, containerRun());
  expect(state.problems).toEqual([]);
  expect(live!.filter(name => name.includes(branchSession(1)))).toEqual([]);
  expect(live!.filter(name => name.includes(branchSession(2)))).toHaveLength(1);
  expect(events(view, 'job.probes.settled', { session: branchSession(1) }).map(e => e.state)).toEqual(['cancelled']);
  expect(events(view, 'job.probes.settled', { session: branchSession(2) }).map(e => e.state)).toEqual(['exited']);
  expect(returns(view).map(o => [o.name, o.status, o.cancelReason, o.cleanupState])).toEqual([['a', 'cancelled', 'lead_cancel', 'confirmed'], ['b', 'confirmed', null, 'confirmed']]);
  expect(docker.live()).toEqual([]);
});

it('回收結果如實記錄：移除拖過等待上限是 pending，移除失敗是 failed', { timeout: 40_000 }, async () => {
  const docker = fakeDocker(temp);
  docker.slowRemoval(branchSession(1), 6_000);
  docker.failRemoval(branchSession(2));
  const { result, view, state } = await offlineRun(temp, request => {
    if (isBranch(request)) return done(request) ? report() : shell('true');
    if (!done(request)) return branchRun(['slow', 'stuck']);
    // 兩份回報都到了之後解除移除失敗，讓 run 結尾的清理能完成。
    if (reportsIn(request).length === 2) docker.failRemoval('');
    return { text: '停止' };
  }, { budget }, containerRun());
  expect(result.status).toBe('completed');
  expect(state.problems).toEqual([]);
  expect(returns(view).map(o => [o.name, o.cleanupState])).toEqual([['slow', 'pending'], ['stuck', 'failed']]);
  expect(returns(view)[0]!.cleanupError).toBe('cleanup still running after 5000 ms');
  expect(events(view, 'branch.cleanup_error').map(e => e.session).sort()).toEqual([branchSession(1), branchSession(2)]);
  expect(docker.live()).toEqual([]);
});

// -- trace 讀取 ---------------------------------------------------------------------------------------------------------

/** 合成紀錄：`lead` 以 `toolCallId` 派出分支 `child`（題目 `c`）；其餘事件由各案例寫。回傳讀取函式。 */
function branchHandoffs(write: (trace: Trace) => void, toolCallId = 'call_x') {
  const dir = temp.tempDir('handoff-strict-'), trace = new Trace(dir, []);
  trace.event('handoff.dispatch', { handoff: 'h', from: 'lead', to: 'child', challenge: 'c', toolCallId, kind: 'branch', text: 't' });
  write(trace);
  trace.close();
  return () => RunView.open(dir).handoffs() as Record<string, any>[];
}
function toolRecord(trace: Trace, types: string[] = ['tool.start', 'tool.end'], extra: Record<string, unknown> = {}) {
  for (const type of types) trace.event(type, { session: 'lead', challenge: 'c', toolCallId: 'call_x', tool: 'ctf_solver_branch_run', ...extra });
}
/** 父會話收到分支回報的三筆紀錄；`extra` 改寫其中任一筆的歸屬。 */
function leadReceipt(trace: Trace, extra: { sent?: object; request?: object; delivered?: object } = {}) {
  trace.event('message.sent', { session: 'lead', challenge: 'c', message: 'lead/message-1', kind: 'branch-report', text: 'r', branches: ['child'], ...extra.sent });
  trace.event('model.request', { session: 'lead', challenge: 'c', request: 1, payload: { messages: [{ role: 'user', content: 'r' }] }, ...extra.request });
  trace.event('message.delivered', { session: 'lead', challenge: 'c', message: 'lead/message-1', request: 1, messageIndex: 0, ...extra.delivered });
}

it.each([
  ['只有開始', (trace: Trace) => toolRecord(trace, ['tool.start'])],
  ['只有結束', (trace: Trace) => toolRecord(trace, ['tool.end'])],
  ['開始屬於其他會話', (trace: Trace) => { toolRecord(trace, ['tool.start'], { session: 'other' }); toolRecord(trace, ['tool.end']); }],
  ['兩筆都屬於其他題目', (trace: Trace) => toolRecord(trace, ['tool.start', 'tool.end'], { challenge: 'd' })]
])('handoff 讀取：手動分支的工具紀錄%s即拋錯', (_label, write) => {
  expect(branchHandoffs(write)).toThrow('沒有完整的工具呼叫紀錄 call_x');
});

it.each([
  ['refused', { status: 'refused' }], ['skipped', { status: 'skipped' }], ['其他會話', { session: 'other' }], ['其他題目', { challenge: 'd' }]
])('handoff 讀取：branch.auto 屬於%s時不當成自動分支', (_label, extra) => {
  const read = branchHandoffs(trace => { trace.event('branch.auto', { session: 'lead', challenge: 'c', toolCallId: 'auto-branch-c-1', status: 'started', ...extra }); }, 'auto-branch-c-1');
  expect(read).toThrow('沒有工具呼叫 auto-branch-c-1');
});

it('handoff 讀取：不同會話重用同一個工具呼叫代號時，仍用派出者自己的紀錄', () => {
  const read = branchHandoffs(trace => {
    // 他會話的同代號事件先寫：只取第一筆再比會話會誤拒。
    toolRecord(trace, ['tool.start', 'tool.end'], { session: 'other', challenge: 'd', tool: 'ctf_workspace_list' });
    toolRecord(trace);
    leadReceipt(trace);
  });
  expect(read()).toEqual([expect.objectContaining({ parentReceivedInRequest: 1, parentReceived: { role: 'user', content: 'r' } })]);
});

it.each([
  ['請求屬於其他會話', { request: { session: 'other' } }], ['請求屬於其他題目', { request: { challenge: 'd' } }],
  ['送達紀錄屬於其他會話', { delivered: { session: 'other' } }], ['回報訊息屬於其他題目', { sent: { challenge: 'd' } }]
])('handoff 讀取：%s時父端收件是 null', (_label, extra) => {
  const read = branchHandoffs(trace => { toolRecord(trace); leadReceipt(trace, extra); });
  expect(read()).toEqual([expect.objectContaining({ parentReceivedInRequest: null, parentReceived: null })]);
});

it('handoff 讀取：交回只配同一分支、同一父會話與題目的紀錄', () => {
  const read = branchHandoffs(trace => {
    toolRecord(trace);
    trace.event('handoff.return', { handoff: 'h', from: 'stranger', to: 'lead', challenge: 'c', status: 'completed' });
    trace.event('handoff.return', { handoff: 'h', from: 'child', to: 'lead', challenge: 'd', status: 'completed' });
  });
  expect(read()).toEqual([expect.objectContaining({ status: '沒有返回紀錄' })]);
});

it('時間線列出分支批次與 probes 的結構化摘要，不帶分支自述與 undefined', () => {
  const dir = temp.tempDir('timeline-trace-'), trace = new Trace(dir, []);
  trace.event('branch.auto', { session: 'lead', toolCallId: 'auto-branch-c-1', trigger: 'auto', status: 'started', reason: null, requested: 3 });
  trace.event('branch.auto', { session: 'lead', toolCallId: 'auto-branch-c-2', trigger: 'auto', status: 'refused', reason: 'insufficient_time', requested: 2 });
  trace.event('branch.batch', { session: 'lead', toolCallId: 'x', trigger: 'auto', batch: 1, requested: 3, maxConcurrent: 2, httpMode: 'readonly',
    outcomes: [{ name: 'a', status: 'confirmed', summary: '分支自述' }, { name: 'b', status: 'timed_out' }, { name: 'c', status: 'confirmed' }] });
  trace.event('branch.cleanup_error', { session: 'c-branch-1-1', batch: 1, error: 'cleanup still running after 5000 ms' });
  trace.event('job.probes', { session: 'lead', toolCallId: 'call_1', probes: 3, concurrencyCap: 3 });
  // 舊紀錄沒有 concurrencyCap。
  trace.event('job.probes', { session: 'lead', toolCallId: 'call_2', probes: 2, parallel: false });
  trace.event('job.probes.settled', { session: 'lead', toolCallId: 'call_1', job: 'j1', state: 'timed_out', probes: 3, started: 2, failedToStart: 1, concurrencyCap: 3, maxConcurrent: 2 });
  trace.event('branch.batch', { session: 'lead', toolCallId: 'y', trigger: 'lead', batch: 2, wave: 2, mode: 'deep', requested: 2, maxConcurrent: 2, httpMode: 'mixed',
    outcomes: [{ name: 'd', status: 'confirmed', httpMode: 'shared' }, { name: 'e', status: 'cancelled', httpMode: 'readonly' }] });
  trace.event('branch.thinking', { session: 'c-branch-2-1', batch: 2, from: 'high', to: 'off', effective: 'off', reason: 'soft_deadline', inflightAborted: true, abortedTurn: 'task' });
  trace.event('branch.thinking', { session: 'c-branch-2-2', batch: 2, from: 'high', to: 'off', effective: 'high', reason: 'soft_deadline', inflightAborted: false, abortedTurn: null, error: 'synthetic' });
  trace.event('branch.cancel', { session: 'lead', toolCallId: 'call_3', selector: { all: true }, cancelled: ['c-branch-2-2'], cancelling: [], already_finished: ['c-branch-2-1'] });
  trace.event('branch.cancel', { session: 'lead', toolCallId: 'call_4', selector: { sessions: ['x'] }, cancelled: [], cancelling: [], already_finished: [], refused: 'unknown_branch' });
  trace.close();
  // 去掉開頭的時間戳。
  expect(RunView.open(dir).timeline().map(line => line.slice(13))).toEqual([
    '  自動分支 started，請求 3 路',
    '  自動分支 refused（insufficient_time），請求 2 路',
    '  分支批次 #1（auto）：請求 3、峰值 2、模式 readonly（confirmed 2、timed_out 1）',
    '  分支回收錯誤 c-branch-1-1（批次 #1）：cleanup still running after 5000 ms',
    '  probes 准入 call_1：3 個，並發上限 3',
    '  probes 准入 call_2：2 個',
    '  probes 落定 j1：timed_out，2/3 啟動（失敗 1），實測峰值 2/3',
    '  分支批次 #2（lead、wave 2、deep）：請求 2、峰值 2、模式 shared／readonly（confirmed 1、cancelled 1）',
    '  分支思考降檔 c-branch-2-1：high→off（中止在途回合）',
    '  分支思考降檔 c-branch-2-2：high→high，錯誤 synthetic',
    '  lead 取消分支：1 支',
    '  lead 取消分支：0 支（拒單 unknown_branch）'
  ]);
});

// -- 驗證交接的工具紀錄：同代號跨會話、跨題目時只認派出者自己的 --------------------------------------------------------

const LEAD = { session: 'lead', challenge: 'c' }, OTHER = { session: 'other', challenge: 'd' };
/** 一次 `call_1` 驗證工具呼叫的紀錄；`types` 選要寫哪幾筆。 */
function verifyRecords(trace: Trace, owner: object, types: string[] = ['tool.start', 'tool.end']) {
  for (const type of types) trace.event(type, { ...owner, toolCallId: 'call_1', tool: 'ctf_verify_candidate' });
}
/** 帶工具結果的模型請求與它的送達紀錄；`stamp` 是送達紀錄上的歸屬欄位。 */
function verifyDelivery(trace: Trace, owner: object, request: number, content: string, stamp: object = owner) {
  trace.event('model.request', { ...owner, request, payload: { messages: [{ role: 'tool', content }] } });
  trace.event('tool.delivered', { ...stamp, toolCallId: 'call_1', request, messageIndex: 0 });
}
/** 合成紀錄：`lead`（題目 `c`）以 `call_1` 把驗證交給 `child` 並收到交回；其餘事件由各案例寫。回傳讀取函式。 */
function verifyHandoffs(write: (trace: Trace) => void) {
  const dir = temp.tempDir('handoff-verify-'), trace = new Trace(dir, []);
  trace.event('handoff.dispatch', { handoff: 'h', from: 'lead', to: 'child', challenge: 'c', toolCallId: 'call_1', text: 't' });
  trace.event('handoff.return', { handoff: 'h', from: 'child', to: 'lead', challenge: 'c', status: 'completed' });
  write(trace);
  trace.close();
  return () => RunView.open(dir).handoffs() as Record<string, any>[];
}

it('handoff 讀取：驗證交接用派出者自己的工具紀錄與送達請求，不取同代號的他會話紀錄', () => {
  const read = verifyHandoffs(trace => {
    // 他會話的同代號紀錄先寫且完整：只按代號取第一筆就會拿到它的請求與內容。
    verifyRecords(trace, OTHER);
    verifyDelivery(trace, OTHER, 1, '他會話結果');
    verifyRecords(trace, LEAD);
    verifyDelivery(trace, LEAD, 2, '本會話結果');
  });
  expect(read()).toEqual([expect.objectContaining({ parentReceivedInRequest: 2, parentReceived: { role: 'tool', content: '本會話結果' } })]);
});

it.each([
  ['只有會話不同', { session: 'other', challenge: 'c' }],
  ['只有題目不同', { session: 'lead', challenge: 'd' }]
])('handoff 讀取：同代號的完整紀錄%s、派出者自己沒有工具紀錄即拋錯', (_label, owner) => {
  const read = verifyHandoffs(trace => {
    verifyRecords(trace, owner);
    verifyDelivery(trace, owner, 1, '他人結果');
  });
  expect(read).toThrow('沒有工具呼叫 call_1');
});

it('handoff 讀取：送達紀錄缺會話與題目欄位時看它指向的請求，他會話或他題的請求跳過', () => {
  const read = verifyHandoffs(trace => {
    verifyRecords(trace, LEAD);
    // 三筆送達都沒有歸屬欄位；前兩筆指向的請求分別只有會話、只有題目不符。
    verifyDelivery(trace, { session: 'other', challenge: 'c' }, 1, '他會話結果', {});
    verifyDelivery(trace, { session: 'lead', challenge: 'd' }, 2, '他題結果', {});
    verifyDelivery(trace, LEAD, 3, '本會話結果', {});
  });
  expect(read()).toEqual([expect.objectContaining({ parentReceivedInRequest: 3, parentReceived: { role: 'tool', content: '本會話結果' } })]);
});

it.each(['tool.start', 'tool.end'])('handoff 讀取：紀錄截斷、派出者只剩 %s 且結果未送達時不拋錯，也不借用他會話的送達', type => {
  const read = verifyHandoffs(trace => {
    verifyRecords(trace, OTHER);
    verifyDelivery(trace, OTHER, 1, '他會話結果');
    verifyRecords(trace, LEAD, [type]);
  });
  expect(read()).toEqual([expect.objectContaining({ parentReceivedInRequest: null, parentReceived: '模型沒有收到（未發生）' })]);
});

// -- 時間線：欄位不全的 branch.batch ------------------------------------------------------------------------------------

it.each([
  ['缺 trigger 與 httpMode', { batch: 1, requested: 3, maxConcurrent: 2, outcomes: [{ name: 'a', status: 'confirmed', summary: '分支自述' }, { name: 'b', status: 'timed_out' }] },
    '  分支批次 #1：請求 3、峰值 2（confirmed 1、timed_out 1）'],
  ['缺 outcomes', { trigger: 'lead', batch: 2, requested: 2, maxConcurrent: 2, httpMode: 'readonly' }, '  分支批次 #2（lead）：請求 2、峰值 2、模式 readonly'],
  ['outcomes 不是陣列', { trigger: 'lead', batch: 2, requested: 2, maxConcurrent: 2, httpMode: 'readonly', outcomes: '分支自述' }, '  分支批次 #2（lead）：請求 2、峰值 2、模式 readonly'],
  ['outcomes 有殘缺元素', { trigger: 'lead', batch: 3, requested: 4, maxConcurrent: 2, httpMode: 'readonly',
    outcomes: [null, '分支自述', 7, { summary: '分支自述' }, { status: '' }, { status: 5 }, { status: 'confirmed', summary: '分支自述' }] },
    '  分支批次 #3（lead）：請求 4、峰值 2、模式 readonly（confirmed 1）'],
  ['缺 batch', { trigger: 'auto', requested: 1, maxConcurrent: 1, httpMode: 'shared', outcomes: [] }, '  分支批次（auto）：請求 1、峰值 1、模式 shared'],
  ['只有 batch', { batch: 4 }, '  分支批次 #4']
])('時間線：branch.batch %s時只列有效欄位', (_label, data, expected) => {
  const dir = temp.tempDir('timeline-batch-'), trace = new Trace(dir, []);
  trace.event('branch.batch', { session: 'lead', ...data });
  trace.close();
  const lines = RunView.open(dir).timeline().map(line => line.slice(13));
  expect(lines).toEqual([expected]);
  expect(lines.join('\n')).not.toMatch(/undefined|分支自述/);
});

// -- 回傳 running handle 之後的操作截止 ---------------------------------------------------------------------------------

/**
 * 不經 `launch()`：現行 `launch()` 的 run 截止與 job 的操作截止是兩個幾乎同時到期的計時器，落定狀態有競態。
 * 這裡用完整的工具—會話接線（`solverTools`、`openAgent`、`JobManager`）隔開 run 停止路徑；不代表 `launch()` 下一定記不到 `timed_out`。
 */
it('工具—會話接線（不經 launch）：wait_ms 0 回傳 running 後，probes 到操作截止由 job 自己記 timed_out 並回收', { timeout: 30_000 }, async () => {
  let toolReply = '';
  const model = await startScriptedModel(request => {
    if (!calledTools(request).length) return call('ctf_job_run', { wait_ms: 0, timeout_ms: 60_000, probes: [0, 1, 2, 3, 4].map(i => ({ name: `p${i}`, argv: ['sleep', '30'] })) });
    toolReply = lastResult(request, 'ctf_job_run');
    return { text: '稍後再讀' };
  });
  temp.register(() => model.close());
  const dir = temp.tempDir('job-deadline-'), task = await offlineTask(dir, model.url, { budget: { allowAsyncJobs: true } });
  const { budget: limits } = await loadReleaseProfile(task.profile!), pi = await loadPiConfig(join(dir, 'pi.json'));
  const roots = { materialsDir: join(dir, 'materials'), workDir: join(dir, 'work'), publishedDir: join(dir, 'published') };
  for (const path of Object.values(roots)) await mkdir(path);
  const trace = new Trace(dir, []), jobs = new JobManager({ jobsRoot: join(dir, 'jobs') });
  let agent: Agent | undefined;
  // 先停完 job（落定事件要寫得進紀錄），再關會話與紀錄；案例中途失敗也不留子行程。
  temp.register(async () => { await jobs.cancelAll(); agent?.close(); trace.close(); });

  // 操作截止等於 run 截止；要留得下開會話與兩個模型回合。
  const shared = new RunBudget(limits, Date.now() + 5_500);
  const services: Services = {
    run: 'run', runDir: dir, skillRoot: join(dir, 'skills'), trace, budget: shared, secrets: [], jobs, deployment: effectiveDeployment(undefined), hasToolImage: false,
    callbacks: new CallbackManager(), candidates: new Candidates('run', new CompletionRequests(join(dir, 'completion')), {}),
    experience: new Experience(join(dir, 'experience.jsonl'), createRedactor([]))
  };
  const binding: SessionBinding = {
    session: SOLVER, role: 'solver', execution: randomUUID(), roots,
    state: {
      challenge: { id: 'offline-sum', title: null, target: null, reachability: null, answerFormat: null, materials: [], materialsDir: roots.materialsDir },
      notes: new Notes(), jar: new CookieJar(), httpBodies: new Map(), loadedSkills: new Set(), exploration: new ExplorationLedger()
    }
  };
  const fatals: Error[] = [], ran = vi.spyOn(JobManager.prototype, 'run');
  agent = await openAgent({
    gateway: { requests: 0, trace, budget: shared, providers: pi.providers, timeouts: {} }, session: SOLVER, role: 'solver', challenge: 'offline-sum',
    directory: join(dir, 'engine'), model: pi.model, systemPrompt: '離線接線測試', maxRetries: 0, onFatal: error => { fatals.push(error); },
    tools: solverTools(services, binding, { active: () => {}, verify: async () => { throw new Error('unused'); } })
  });
  expect((await agent.ask('開始', 'task')).error).toBeUndefined();
  expect(fatals).toEqual([]);
  const started = JSON.parse(toolReply) as { job: string; state: string };
  expect(started.state).toBe('running');
  expect(jobs.running(SOLVER)).toEqual([started.job]);

  const owned = { sessionId: SOLVER, challengeId: 'offline-sum', role: 'solver' as const, ...roots };
  let giveUp: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    jobs.waitSettled(owned, started.job), new Promise<'still_running'>(resolve => { giveUp = setTimeout(resolve, 10_000, 'still_running'); })
  ]);
  clearTimeout(giveUp);
  expect(settled).toMatchObject({ job: started.job, state: 'timed_out', reapIncomplete: false });
  // 並發上限 4：第 5 個在截止後不再啟動。
  expect((settled as { probes: { name: string }[] }).probes.map(p => p.name)).toEqual(['p0', 'p1', 'p2', 'p3']);
  expect(jobs.running(SOLVER)).toEqual([]);
  expect(jobs.terminalStreams(owned, started.job)).toMatchObject({ stdout: { complete: true }, stderr: { complete: true } });
  // 工具回傳時已清掉自己的計時器與訊號轉發：截止過後交給 job 的訊號仍未中止，落定只能來自 job 自己的計時器。
  const operation = ran.mock.calls[0]![2]!;
  expect(operation.deadline).toBe(shared.deadline);
  expect(operation.signal.aborted).toBe(false);

  const view = RunView.open(dir), owner = { session: SOLVER, role: 'solver', challenge: 'offline-sum', toolCallId: 'call_1_1' };
  expect(view.tool('call_1_1')).toMatchObject({ raw: { job: started.job, state: 'running' }, sourceComplete: false, isError: false, deliveredInRequest: 2 });
  expect(events(view, 'job.probes')).toEqual([expect.objectContaining({ ...owner, probes: 5, concurrencyCap: 4 })]);
  expect(events(view, 'job.probes.settled')).toEqual([expect.objectContaining({ ...owner, job: started.job, state: 'timed_out', probes: 5, started: 4, failedToStart: 0, concurrencyCap: 4, maxConcurrent: 4 })]);
});
