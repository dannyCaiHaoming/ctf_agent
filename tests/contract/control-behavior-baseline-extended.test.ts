/**
 * V23 行為基準（補充）：第一份基準沒有走到的 audit——驗證與 completion、模型隔離與喚醒、context pressure、各種上限與失敗、
 * 資源遲到確認、時間觸發的 closure、過程記錄。
 *
 * **基準不同代表行為改變：退回造成差異的改動，不更新 `control-behavior-baseline-extended.json`。** 本檔刻意不提供自動更新開關。
 * 基準由 `16ee52b` 的產品程式錄得。
 *
 * 與 `control-behavior-baseline.test.ts` 同一套固定時鐘、`randomUUID` 序列與正規化規則（見該檔檔頭），不另加規則。
 * 失敗只從注入的相依物（模型事件、SDK client、ExperienceStore、callback backend、target probe、judge）與公開入口製造。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { check as checkAgainst, createSteps, EPOCH, fakeTarget, scenario as openScenario, snapshot, type Target, until } from './helpers/behavior-baseline.js';
import { createCandidatePackageFixture } from './helpers/candidate-package-fixture.js';
import { RecordingCallbackBackend, b64 } from './helpers/http-and-callback-harness.js';
import type { NativeFixtureOptions } from './helpers/native-dispatch-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal<typeof import('node:crypto')>(),
  randomUUID: () => `00000000-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`
}));

const BASELINE = join(dirname(fileURLToPath(import.meta.url)), 'control-behavior-baseline-extended.json');
beforeEach(() => { ids.next = 0; vi.useFakeTimers({ toFake: ['Date'], now: EPOCH }); });
const temp = useTempCleanup({ after: () => { vi.useRealTimers(); } });
const scenario = (o: Omit<NativeFixtureOptions, 'runId'> = {}, target?: Target) => openScenario(temp, o, target);
const check = (name: string, actual: unknown) => checkAgainst(BASELINE, name, actual);
type Scenario = Awaited<ReturnType<typeof openScenario>>;
/** 模型生命週期事件，走外掛使用的同一個公開 operation。 */
const event = (s: Scenario, sid: string, body: Record<string, unknown>) => s.step(`model.event ${sid} ${String(body.kind)}`, () => s.f.c.handle(sid, 'model.event', body));

// ---------------------------------------------------------------- 驗證與 completion

const report = (job: string, judgment = 'verified') => ({ judgment, mode: 'recompute', rationale: 'synthetic recomputation', sourceFlow: 'synthetic script reads the fixed input',
  premises: [{ statement: 'synthetic premise', status: 'assumed' }], issues: [], requirements: { continuousIntegrity: false, declaredDependenciesOnly: false },
  evidence: [{ kind: 'job', job, stream: 'stdout', necessary: true, context: 'whole stdout' }], comparison: { evidence: 0, start: 0, end: 9 } });
const CHECK_SCRIPT = "const b=require('node:fs').readFileSync('data/input.bin');process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),b.subarray(0,2)]))";

/** 合成 judge：依序回覆 `verdicts`。 */
function judge(...verdicts: Array<'accepted' | 'rejected'>): CompletionJudge {
  let n = 0;
  return { id: 'synthetic-judge', timeoutMs: 1000, limits: { attempts: { kind: 'unlimited' } }, submit: async ({ intent, challenge }) => {
    const status = verdicts[n++]!;
    return { intent, challenge, status, completed: status === 'accepted', ...(status === 'rejected' ? { rejection: 'wrong_answer' as const } : {}) };
  } };
}

/** 候選包 fixture 加上步驟紀錄；`verifyPackage` 走到一筆已登記的驗證結果。 */
async function delivery(injected: CompletionJudge) {
  const f = await createCandidatePackageFixture(temp, injected);
  const { steps, step } = createSteps();
  const tool = (sid: string, name: string, args: object = {}) => step(`${name} ${sid}`, () => f.exec(sid, name, args));
  const verifyPackage = async (judgment: string) => {
    const script = await step('publish check', () => f.publish('engineer', 'work/check.cjs', Buffer.from(CHECK_SCRIPT)));
    const pack = await tool('engineer', 'package.publish', { ...f.args, files: [...f.args.files, { kind: 'artifact', ref: script?.ref, path: 'check.cjs', purpose: 'script' }] });
    await step('bind verifier', () => f.bind('verifier', 'verifier', 'X', pack?.version));
    const prepared = await tool('verifier', 'package.prepare');
    const job = await tool('verifier', 'job.run', { preparation: prepared?.preparation, argv: [process.execPath, 'check.cjs'], timeout_ms: 5000 });
    await tool('verifier', 'verification.report', report('synthetic-missing-job', judgment));
    const result = await tool('verifier', 'verification.report', report(job?.job, judgment));
    return { version: pack?.version as string, result: result?.result as string };
  };
  const context = (sid: string) => step(`context ${sid}`, () => f.s.handle(sid, 'context.prepare', { placement: 'compacting' }));
  const record = () => snapshot(f.s, f.root, steps);
  return { ...f, tool, step, context, verifyPackage, record };
}

// ---------------------------------------------------------------- 回呼

/** 不開任何 listener 的假 backend；每個通道都回報靜態 TCP 序列停滯。 */
class StalledCallbackBackend extends RecordingCallbackBackend {
  channelObservations() {
    return Object.fromEntries(this.creates.map((_, i) => [`tok-${i + 1}`,
      { revision: 1, hadConnection: true, staticTcpStallObserved: true, totalEvents: 1, droppedEvents: 0, staticServes: 1, activeConnections: 0 }]));
  }
}

describe('V23 行為基準（補充）', () => {
  it('驗證與 completion（拒絕）：rejected 判定被拒、角色被拒、judge 判錯後拒絕另一版本', async () => {
    const d = await delivery(judge('rejected'));
    const { version, result } = await d.verifyPackage('rejected');
    await d.tool('root', 'verification.read', { challenge: 'X', version, result });
    await d.tool('root', 'completion.request', { challenge: 'X', version, result });
    await d.tool('engineer', 'completion.request', { challenge: 'X', version });
    await d.tool('root', 'completion.request', { challenge: 'X', version });
    const other = await d.tool('engineer', 'package.publish', { ...d.args, candidate: { ...d.args.candidate, end: 13 } });
    await d.tool('root', 'completion.request', { challenge: 'X', version: other?.version });
    await d.context('root');
    check('completion-rejected', d.record());
  });

  it('驗證與 completion（接受）：verified 結果交 judge，重送回同一紀錄', async () => {
    const d = await delivery(judge('accepted'));
    const { version, result } = await d.verifyPackage('verified');
    await d.tool('root', 'verification.read', { challenge: 'X', version, result });
    await d.tool('root', 'completion.request', { challenge: 'X', version, result });
    await d.tool('root', 'completion.request', { challenge: 'X', version, result });
    await d.context('root');
    check('completion-accepted', d.record());
  });

  it('模型：retry、重推理、隔離、喚醒成功與失敗、salvage 交回與 task.delivered', async () => {
    const sent: any[] = [];
    let failWake = false;
    const s = await scenario({ budget: { allowIsolationSalvageSummary: true, maxProviderRetries: 3, modelRequestTimeoutMs: 600_000, heavyReasoningStepTokens: 1000, maxChildReliabilityStops: 3 },
      promptAsync: async input => { sent.push(input); if (failWake) throw new Error('synthetic wake failure'); return { data: undefined }; } });
    const { dispatch, context, tool, model, step, waitFor } = s;
    await dispatch('s');
    const first = await model('s', 'domain-solver');
    await event(s, 's', { kind: 'status', status: 'retry', attempt: 1, statusCode: 529 });
    await event(s, 's', { kind: 'message', messageID: 'a1', created: EPOCH });
    await event(s, 's', { kind: 'stream_phase', phase: 'reasoning', messageID: 'a1', admitNo: first?.admitNo, attempt: 1 });
    await event(s, 's', { kind: 'message', messageID: 'a1', completed: EPOCH + 1000, finish: 'stop', tokens: { input: 10, output: 5, reasoning: 2000 } });
    await tool('s', 'workspace.write', { path: 'work/a.txt', content: 'synthetic\n' });
    await tool('s', 'artifact.publish', { source: 'file', path: 'work/a.txt' });
    await step('isolate s', () => s.f.isolate('s'));
    await waitFor('model.child_isolated.wake');
    await step('wake received', () => s.f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake-s', parts: sent[0].parts }));
    await model('root', 'coordinator', { requestMessageIDs: ['wake-s'] });
    await context('root');
    failWake = true;
    await dispatch('t');
    await model('t', 'domain-solver');
    await step('isolate t', () => s.f.isolate('t'));
    await waitFor('model.child_isolated.wake', 2);
    await context('root');
    await step('recordModelUsage', () => s.f.c.recordModelUsage());
    check('isolation', s.record());
  });

  it('context pressure、compaction、usage 讀取失敗與預算用盡', async () => {
    const s = await scenario({ budget: { contextPressureWarnRatio: 0.75 }, harness: { modelContextLimits: new Map([['fake/model', 128_000]]) } });
    const { dispatch, context, model, finish, step, f } = s;
    await dispatch('s');
    await model('s', 'domain-solver', { requestMaxTokensObserved: true, engineMaxTokens: 4096 });
    const user = `u-dispatch-${f.c.executionSnapshot().at(-1)!.callID.replace('dispatch-', '')}`;
    await step('observe messages', () => f.c.observeModelMessages('s', [
      { info: { id: 'mm-1', role: 'user', sessionID: 's' } }, { info: { id: user, role: 'user', sessionID: 's' } },
      { info: { id: 'a1', role: 'assistant', sessionID: 's', parentID: 'mm-1', finish: 'stop', time: { created: EPOCH, completed: EPOCH + 1 },
        tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 95_900, write: 0 } } } }]));
    await finish('s');
    await context('root');
    await dispatch('s', { resume: true });
    await model('s', 'domain-solver', { requestKind: 'compaction' });
    await event(s, 's', { kind: 'compaction', status: 'ended', tokens: { input: 1000, output: 200, reasoning: 0 } });
    await context('s', 'compacting');
    await model('s', 'domain-solver');
    await step('recordModelUsage', () => f.c.recordModelUsage());
    const messages = f.client.session.messages;
    f.client.session.messages = (async () => { throw new Error('synthetic sdk failure'); }) as never;
    await step('checkBudget with unreadable usage', () => f.c.checkBudget());
    await model('s', 'domain-solver');
    f.client.session.messages = messages;
    await step('observeUsage', () => f.c.observeUsage('s', [{ info: { id: 'big', role: 'assistant', sessionID: 's', tokens: { input: 200_000, output: 0, reasoning: 0 } } }] as never));
    await step('checkBudget', () => f.c.checkBudget());
    await until(() => expect(f.ops('aborted')).not.toHaveLength(0));
    await model('s', 'domain-solver');
    check('pressure-and-budget', s.record());
  });

  it('static-analyst 呼叫上限、同步派單失敗、背景啟動失敗', async () => {
    const s = await scenario({ budget: { allowParallelStaticAnalysis: true, staticAnalystMaxModelCalls: 1, allowIsolationSalvageSummary: true } });
    const { dispatch, context, model, step, waitFor, f } = s;
    await dispatch('a', { role: 'static-analyst' });
    await model('a', 'static-analyst');
    await model('a', 'static-analyst');
    await waitFor('static_analyst.cap.wake');
    await waitFor('static_analyst.cap.settled');
    await context('root');
    await step('sync task', () => f.before('sync-1', { subagent_type: 'intake', background: false }));
    await step('sync task error', () => f.c.handle('root', 'task.event', { callID: 'sync-1', state: 'error' }));
    await step('assign', () => f.assign('domain-solver'));
    await step('background task', () => f.before('start-1', { subagent_type: 'domain-solver', background: true }));
    await step('start failure', () => f.c.handle('root', 'task.event', { callID: 'start-1', state: 'error', error: 'synthetic start failure' }));
    await context('root');
    check('caps-and-start-failures', s.record());
  });

  it('資源：cleanup_unknown 後遲到確認、RPC 放棄', async () => {
    const target = await fakeTarget(temp);
    const backend = new RecordingCallbackBackend();
    let release!: () => void;
    backend.hold = new Promise<void>(r => { release = r; });
    const s = await scenario({ harness: { callbackBackend: backend, deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' } } } }, target);
    const { dispatch, context, tool, step, settle, f } = s;
    await dispatch('s');
    const abort = new AbortController();
    const abandoned = settle('abandoned http', f.c.handle('s', 'tool.execute', { tool: 'http.request', callID: 'held-http', args: { url: `${target.url}/hold/a` } }, abort.signal));
    await until(() => expect(target.held()).toBe(1));
    await step('abort rpc', () => abort.abort());
    await abandoned;
    const late = settle('held callback.create', f.exec('s', 'callback.create', { protocol: 'http' }));
    await until(() => expect(backend.creates).toHaveLength(1));
    // 停止等待資源最多 4 秒（真實計時器），之後記 cleanup_unknown；放行後同一呼叫才遲到確認。
    await tool('root', 'task.stop', { task_id: 's' });
    await step('release backend', () => release());
    await late;
    await until(() => expect(f.ops('tool.settled').length).toBeGreaterThanOrEqual(3));
    await context('root');
    check('cleanup-unknown', s.record());
  }, 20_000);

  it('回呼開關流程與靜態停滯提示', async () => {
    const backend = new StalledCallbackBackend();
    const s = await scenario({ budget: { allowCallbackRespond: true }, harness: { callbackBackend: backend,
      deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' } } } });
    const { dispatch, context, tool, finish } = s;
    await dispatch('s');
    const a = await tool('s', 'callback.create', { protocol: 'tcp', responses: [b64('R1')] });
    const b = await tool('s', 'callback.create', { protocol: 'tcp', responses: [b64('R1')] });
    await tool('s', 'callback.poll', { channel: a?.channel });
    await tool('s', 'callback.poll', { channel: a?.channel });
    await tool('s', 'callback.close', { channel: a?.channel });
    await tool('s', 'callback.poll', { channel: b?.channel });
    await context('s');
    await finish('s');
    await context('root');
    check('callback', s.record());
  });

  it('目標不可達：連線被拒達門檻後經 probe 確認', async () => {
    const closed = createServer();
    await new Promise<void>(r => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>(r => closed.close(() => r()));
    const target = { url: `http://127.0.0.1:${port}`, port, held: () => 0 };
    const s = await scenario({ budget: { targetUnreachableRefusals: 3, targetUnreachableSpanMs: 60_000, maxHttpHops: 10 },
      harness: { targetProbe: async () => ({ reachable: false, error: 'ECONNREFUSED' }) } }, target);
    const { dispatch, context, tool, advance, waitFor, finish } = s;
    await dispatch('s');
    for (let i = 0; i < 3; i++) { advance(60_000); await tool('s', 'http.request', { url: `${target.url}/r${i}` }); }
    await waitFor('target.unreachable');
    await context('s');
    await finish('s');
    await context('root');
    check('unreachable', s.record());
  });

  it('時間觸發的 closure：回合牆鐘與到期保留時間', async () => {
    const s = await scenario({ budget: { solverClosureAfterTurnMs: 60_000, solverClosureReserveMs: 120_000 }, expiresInMs: 600_000 });
    const { dispatch, context, tool, model, finish, advance } = s;
    await dispatch('s');
    await model('s', 'domain-solver');
    advance(60_000);
    await tool('s', 'workspace.list');
    await context('s');
    await tool('s', 'job.run', { argv: [process.execPath, '-e', ''] });
    await finish('s');
    await dispatch('t');
    await model('t', 'domain-solver');
    advance(420_000);
    await model('t', 'domain-solver');
    await context('t');
    await tool('t', 'job.run', { argv: [process.execPath, '-e', ''] });
    await finish('t');
    await context('root');
    check('timed-closure', s.record());
  });

  it('過程記錄：工作簿作廢、經驗查詢、交接快照、critic 讀產物、知識訊號與漏斗', async () => {
    const target = await fakeTarget(temp);
    const s = await scenario({}, target);
    const { dispatch, context, tool, step, finish, f } = s;
    const skill = join(f.options.skillRoot, 'synthetic-skill');
    mkdirSync(join(skill, 'references'), { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: synthetic-skill\ndescription: synthetic\n---\nsynthetic body\n');
    writeFileSync(join(skill, 'references', 'note.md'), 'synthetic reference\n');
    await dispatch('r', { role: 'recon' });
    await tool('r', 'experience.search', { query: 'synthetic' });
    // 相對路徑（依 workdir 解析）：絕對暫存路徑會進入交接快照的雜湊。
    await step('native read', () => f.check('r', 'read', { filePath: relative(f.options.workdir, join(skill, 'references', 'note.md')) }));
    await step('native skill', () => f.check('r', 'skill', { name: 'synthetic-skill' }));
    await step('skill completed', () => f.c.handle('r', 'process.event', { part: { sessionID: 'r', type: 'tool', tool: 'skill', callID: 'skill-1', messageID: 'pm1', state: { status: 'completed', input: { name: 'synthetic-skill' }, output: 'synthetic' } } }));
    await step('native part', () => f.c.handle('r', 'process.event', { part: { sessionID: 'r', type: 'tool', tool: 'bash', callID: 'native-1', messageID: 'pm2', state: { status: 'error', input: { command: 'synthetic' }, error: 'synthetic native error' } } }));
    await tool('r', 'recon.note', { kind: 'handoff', assessment: 'synthetic assessment', next_reason: 'synthetic reason' });
    await finish('r');
    await dispatch('s');
    const captured = await tool('s', 'http.request', { url: `${target.url}/evidence` });
    const old = await tool('s', 'recon.note', { slot: 'refuted', text: 'synthetic refuted route', scope: 'synthetic scope', evidence_refs: [captured?.resource],
      premises: [{ statement: 'synthetic premise', status: 'tested', refs: [captured?.resource] }] });
    await tool('s', 'recon.note', { slot: 'facts', text: 'synthetic new fact', evidence_refs: [captured?.resource], invalidates: [old?.id] });
    await tool('s', 'workspace.write', { path: 'work/a.txt', content: 'synthetic\n' });
    const published = await tool('s', 'artifact.publish', { source: 'file', path: 'work/a.txt' });
    await context('s');
    await finish('s');
    await dispatch('c', { role: 'recovery-critic' });
    await tool('c', 'artifact.read', { ref: published?.ref });
    await context('c');
    await finish('c');
    await context('root');
    await step('recordKnowledgeFunnel', () => f.c.recordKnowledgeFunnel());
    check('records', s.record());
  });

  it('過程儲存失敗：原生事件、收尾工具、背景 job 終態', async () => {
    const s = await scenario({ budget: { allowAsyncJobs: true }, ids: ['X', 'Y', 'Z'] });
    const { dispatch, context, tool, step, waitFor, f } = s;
    const store = f.store!;
    const fail = () => { throw new Error('synthetic storage failure'); };
    await dispatch('s');
    const start = vi.spyOn(store, 'start').mockImplementationOnce(fail);
    await step('native part', () => f.c.handle('s', 'process.event', { part: { sessionID: 's', type: 'tool', tool: 'bash', callID: 'native-1', messageID: 'pm1', state: { status: 'running', input: { command: 'synthetic' } } } }));
    await tool('s', 'workspace.list');
    start.mockRestore();
    await dispatch('t', { challenge: 'Y' });
    const closing = vi.spyOn(store, 'start').mockImplementationOnce(fail);
    await tool('t', 'workspace.write', { path: 'work/a.txt', content: 'synthetic\n' });
    closing.mockRestore();
    await dispatch('u', { challenge: 'Z' });
    const finishRow = store.finish.bind(store);
    vi.spyOn(store, 'finish').mockImplementation((scope, status, ...rest) => status === 'exited' ? fail() : finishRow(scope, status, ...rest));
    await tool('u', 'job.run', { argv: [process.execPath, '-e', 'setTimeout(() => {}, 700)'], wait_ms: 50 });
    await waitFor('process.terminal');
    await until(() => expect(f.ops('tool.settled')).toHaveLength(f.ops('tool.registered').length));
    await context('root');
    check('storage-failures', s.record());
  });
});
