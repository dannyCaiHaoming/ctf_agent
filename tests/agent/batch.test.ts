import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BatchPlan, BatchPlanInput } from '../../apps/launcher/src/allocation.js';
import { launchBatch, type BatchResult } from '../../apps/launcher/src/batch.js';
import { RunBudget } from '../../apps/launcher/src/budget.js';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { JobManager } from '../../apps/launcher/src/job-tools.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { closeModelGateway, createModelRuntime, ModelTransport, type ModelGateway } from '../../apps/launcher/src/model-stream.js';
import { loadPiConfig } from '../../apps/launcher/src/pi-config.js';
import { loadReleaseProfile } from '../../apps/launcher/src/profile.js';
import type { SingleRunInput, SingleRunResult } from '../../apps/launcher/src/run.js';
import { Trace } from '../../apps/launcher/src/trace.js';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, startScriptedModel, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { deferred, sleep } from '../helpers/async-utils.js';
import { fakeDocker, type FakeRun } from '../helpers/fake-docker.js';
import { listenHttp, listenOn } from '../helpers/net.js';
import { allFiles, batchFixture, call, offlineBatch, owner } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 批次入口與單題 run 的跨題獨立性、固定波次交接、清理與落盤失敗。只有本機 loopback 與假模型／假 docker。
// 以下接縫都是透傳，只有設定它的案例生效，並在每個案例後清掉。
const seam = vi.hoisted(() => ({
  execute: undefined as undefined | ((input: any, real: (input: any) => Promise<any>) => Promise<any>),
  planned: [] as Array<{ input: any; plan: any }>,
  link: undefined as undefined | ((to: string) => void),
  write: undefined as undefined | ((path: string) => void | Promise<void>),
  trace: undefined as undefined | ((line: string) => void)
}));
vi.mock('../../apps/launcher/src/run.js', async original => {
  const actual = await original<typeof import('../../apps/launcher/src/run.js')>();
  return { ...actual, executeSingleRun: (input: SingleRunInput) => seam.execute ? seam.execute(input, actual.executeSingleRun) : actual.executeSingleRun(input) };
});
vi.mock('../../apps/launcher/src/allocation.js', async original => {
  const actual = await original<typeof import('../../apps/launcher/src/allocation.js')>();
  return { ...actual, planBatch: (input: BatchPlanInput) => { const plan = actual.planBatch(input); seam.planned.push({ input, plan }); return plan; } };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => { seam.link?.(String(args[1])); return actual.link(...args); },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => { await seam.write?.(String(args[0])); return actual.writeFile(...args); }
  };
});
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const writeSync = (...args: unknown[]) => {
    if (seam.trace && Buffer.isBuffer(args[1])) seam.trace(args[1].toString('utf8'));
    return (actual.writeSync as (...a: unknown[]) => number)(...args);
  };
  return { ...actual, writeSync };
});

const temp = useTempCleanup({
  before: () => { Object.assign(seam, { execute: undefined, link: undefined, write: undefined, trace: undefined }); seam.planned.length = 0; },
  after: () => { vi.restoreAllMocks(); }
});

const stop = (): ScriptedReply => ({ text: '停止' });
const tool = (name: string, args: unknown, id: string, extra: ScriptedReply = {}): ScriptedReply => ({ ...extra, toolCalls: [{ name, arguments: args, id }] });
const job = (script: string, id: string) => tool('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', script] }] }, id);
const toolText = (view: RunView, id: string) => String((view.tool(id).delivered as { content: unknown }).content);
const outcomes = (result: BatchResult) => result.items.map(i => [i.challenge, i.status, i.code, i.issue ?? null]);
const mode = (path: string) => statSync(path).mode & 0o777;
const httpTarget = (url: string) => ({ protocol: 'http', url });
/** 排程案例用的假執行器結果：不建立任何資源。 */
const fake = (input: SingleRunInput, status: SingleRunResult['status'] = 'completed', unconfirmedSlots: SingleRunResult['unconfirmedSlots'] = []): SingleRunResult =>
  ({ code: status === 'completed' ? 0 : 1, status, runDir: input.prepared.runDir, unconfirmedSlots });
/** 依 `id/numbers.txt` 解題的清單欄位。 */
const sumTask = {
  entry: (id: string) => ({ statement: '把 numbers.txt 內所有整數加總', materials: [`${id}/numbers.txt`] }),
  files: { 'a/numbers.txt': '1 2 3\n', 'b/numbers.txt': '4 5\n', 'c/numbers.txt': '10\n' }
};
const judgeFor = (id: string, submit: CompletionJudge['submit']): CompletionJudge =>
  ({ id: `judge-${id}`, scope: `judge-${id}`, timeoutMs: 5000, limits: { attempts: { kind: 'limited', max: 3 } }, submit });

describe('清單選題與逐題準備', () => {
  it('多題清單直接 launch() 被拒：沒有模型請求，workspace 空，保留拒絕證據', async () => {
    const { dir, model, options } = await batchFixture(temp, { ids: ['a', 'b'], reply: stop });
    await expect(launch({ ...options, experience: 'isolated', runId: 'direct' })).rejects.toThrow('challenge list has several challenges; pass --challenge <id> or --batch');
    expect(model.requests).toEqual([]);
    expect(readdirSync(join(dir, 'runs/direct/workspace'))).toEqual([]);
    expect(readFileSync(join(dir, 'runs/direct/evidence/run-prep-rejection.json'), 'utf8')).toContain('several challenges');
  });

  it('指定一題時只解析、讀取與連線那一題', async () => {
    let connections = 0;
    const server = createServer((_req, res) => res.end()).on('connection', () => connections++);
    const port = await listenOn(temp, server);
    const { dir, model, options } = await batchFixture(temp, {
      ids: ['a', 'b'], reply: stop, entry: id => id === 'b' ? { materials: ['missing.txt'], target: httpTarget(`http://127.0.0.1:${port}/`) } : {}
    });
    expect(await launch({ ...options, experience: 'isolated', runId: 'one', challenge: 'a' })).toMatchObject({ code: 0, status: 'completed' });
    expect(connections).toBe(0);
    expect(readdirSync(join(dir, 'runs'))).toEqual(['one']);
    expect(readdirSync(join(dir, 'runs/one/workspace'))).toEqual(['a']);
    expect(model.requests.map(r => owner(r.body))).toEqual(['a']);
    await expect(launch({ ...options, experience: 'isolated', runId: 'two', challenge: 'A' })).rejects.toThrow('challenge not found in list: A');
  });

  it('單題準備失敗只記那一題：其他題照跑，份額不重新分配；重複 id 仍拒絕整批', async () => {
    const run = await offlineBatch(temp, {
      ids: ['a', 'b', 'c'], reply: stop, entry: id => id === 'a' ? { materials: ['missing.txt'] } : id === 'b' ? { target: httpTarget('not a url') } : {}
    });
    expect(outcomes(run.result)).toEqual([['a', 'blocked', 2, 'preparation_rejected'], ['b', 'blocked', 2, 'preparation_rejected'], ['c', 'completed', 0, null]]);
    expect(run.result).toMatchObject({ status: 'partial', code: 1 });
    expect(run.report.items.map(i => i.allocation.maxSteps)).toEqual([20, 20, 20]);
    for (const [id, reason] of [['a', 'does not exist'], ['b', 'target.url']] as const) {
      const dir = run.item(id).runDir!;
      expect(readdirSync(join(dir, 'workspace'))).toEqual([]);
      expect(readFileSync(join(dir, 'evidence/run-prep-rejection.json'), 'utf8')).toContain(reason);
    }
    expect(run.model.requests.map(r => owner(r.body))).toEqual(['c']);

    const duplicate = await batchFixture(temp, { ids: ['a', 'a'], reply: stop });
    await expect(launchBatch(duplicate.options)).rejects.toThrow('duplicate challenge id: a');
    expect(existsSync(join(duplicate.dir, 'runs'))).toBe(false);
  });

  it('全部在準備階段被拒時整批是 blocked；與失敗混合時是 failed', async () => {
    const all = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop, entry: () => ({ materials: ['missing.txt'] }) });
    expect(all.result).toMatchObject({ status: 'blocked', code: 2 });
    expect(all.report).toMatchObject({ status: 'blocked', code: 2 });
    const mixed = await offlineBatch(temp, { ids: ['a', 'b'], reply: () => ({ status: 400 }), entry: id => id === 'a' ? { materials: ['missing.txt'] } : {} });
    expect(mixed.result).toMatchObject({ status: 'failed', code: 1 });
    expect(outcomes(mixed.result)).toEqual([['a', 'blocked', 2, 'preparation_rejected'], ['b', 'failed', 1, null]]);
  });

  it('只把正規化後相同的 HTTP(S) origin 視為共用：路徑與省略的預設埠不算差異，scheme、主機與埠不同就分開', async () => {
    seam.execute = async input => fake(input);
    const targets: Record<string, Record<string, unknown>> = {
      a: { target: httpTarget('http://127.0.0.1/p'), extraTargets: [httpTarget('http://localhost:81/')] },
      b: { target: httpTarget('http://127.0.0.1:80/q') },
      c: { target: { protocol: 'https', url: 'https://127.0.0.1/' } },
      d: { target: { protocol: 'tcp', host: '127.0.0.1', port: 80 } }
    };
    await offlineBatch(temp, { ids: ['a', 'b', 'c', 'd'], reply: stop, budget: { httpBurst: 10 }, entry: id => targets[id]! });
    const [{ input, plan }] = seam.planned as [{ input: BatchPlanInput; plan: BatchPlan }];
    expect(input.challenges).toEqual([
      { id: 'a', origins: ['http://127.0.0.1', 'http://localhost:81'] }, { id: 'b', origins: ['http://127.0.0.1'] },
      { id: 'c', origins: ['https://127.0.0.1'] }, { id: 'd', origins: [] }
    ]);
    expect(plan.runs.map(r => Object.fromEntries([...r.limits.origins].map(([origin, share]) => [origin, share.burst])))).toEqual([
      { 'http://127.0.0.1': 5, 'http://localhost:81': 10 }, { 'http://127.0.0.1': 5 }, { 'https://127.0.0.1': 10 }, {}
    ]);
  });

  it('challengeSignals 只接受清單裡的 id 與 AbortSignal；部分映射有效', async () => {
    const fixture = await batchFixture(temp, { ids: ['a', 'b'], reply: stop });
    const signal = new AbortController().signal;
    await expect(launchBatch({ ...fixture.options, challengeSignals: { a: signal, z: signal } })).rejects.toThrow('challengeSignals names an unknown challenge');
    await expect(launchBatch({ ...fixture.options, challengeSignals: { a: {} as AbortSignal } })).rejects.toThrow('challengeSignals values must be AbortSignal');
    expect(existsSync(join(fixture.dir, 'runs'))).toBe(false);
    expect(fixture.model.requests).toEqual([]);
    expect(await launchBatch({ ...fixture.options, challengeSignals: { b: signal } })).toMatchObject({ status: 'completed', code: 0 });
  });
});

describe('各 run 互不影響', () => {
  it('一題用完自己的呼叫額度只停那一題，另一題照常完成', async () => {
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], budget: { maxSteps: 6 }, reply: request => {
        if (owner(request) === 'a') return call('ctf_workspace_list', {});
        return calledTools(request).length ? stop() : { ...call('ctf_workspace_list', {}), delayMs: 300 };
      }
    });
    expect(outcomes(run.result)).toEqual([['a', 'budget_exceeded', 1, null], ['b', 'completed', 0, null]]);
    expect([run.item('a').usage!.modelCalls, run.item('b').usage!.modelCalls]).toEqual([3, 2]);
    expect(run.model.requests.filter(r => owner(r.body) === 'a')).toHaveLength(3);
    expect(run.view('b').events.filter(e => e.type === 'run.stop')).toEqual([]);
    expect(run.state('b')).toMatchObject({ stopReason: 'completed', problems: [] });
    expect(run.view('a').stop()).toMatchObject({ stopReason: 'budget_exceeded' });
  });

  it('job 與 hop 額度用盡只拒絕自己那一題的工具', async () => {
    const hits: string[] = [];
    const server = await listenHttp(temp, (req, res) => { hits.push(req.url!.slice(1)); res.end('ok'); });
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], budget: { maxToolJobs: 2, maxHttpHops: 2 }, entry: () => ({ target: httpTarget(`${server.origin}/`) }),
      reply: request => {
        const id = owner(request), done = calledTools(request).length;
        const get = (callId: string) => tool('ctf_http_request', { url: `${server.origin}/${id}` }, callId);
        const steps = id === 'a' ? [job('true', 'j1'), job('true', 'j2'), get('h1'), get('h2')] : [job('true', 'j1'), get('h1')];
        return steps[done] ?? stop();
      }
    });
    expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'completed', 0, null]]);
    const a = run.view('a'), b = run.view('b');
    expect(toolText(a, 'j2')).toContain('no job.run left');
    expect(toolText(a, 'h2')).toContain('http run total');
    expect([a.tool('j1').isError, a.tool('h1').isError, b.tool('j1').isError, b.tool('h1').isError]).toEqual([false, false, false, false]);
    expect(hits.sort()).toEqual(['a', 'b']);
  });

  it('一題超額被取消時，另一題在途的模型請求與 job 延續到正常完成', async () => {
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], budget: { maxSteps: 8 }, reply: request => {
        if (owner(request) === 'a') return call('ctf_workspace_list', {});
        return calledTools(request).length ? { text: '停止', delayMs: 300 } : job('sleep 1.5; echo job-of-b', 'job-b');
      }
    });
    expect(outcomes(run.result)).toEqual([['a', 'budget_exceeded', 1, null], ['b', 'completed', 0, null]]);
    const b = run.view('b');
    expect(toolText(b, 'job-b')).toContain('job-of-b');
    const stopped = run.view('a').events.find(e => e.type === 'run.stop')!;
    expect(Date.parse(String(stopped.at))).toBeLessThan(Date.parse(String(b.tool('job-b').endedAt)));
  });

  it.each(['trace', 'model'] as const)('A 的 %s 失敗不影響 B 的紀錄、會話與結果', async kind => {
    // A 的第一筆模型回應寫不進去：run 已在途，之後的紀錄全部失敗。
    if (kind === 'trace') seam.trace = line => { if (line.includes('"type":"model.response"') && line.includes('"a-solver"')) throw new Error('synthetic disk full'); };
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], reply: request => {
        if (owner(request) === 'a' && kind === 'model') return { status: 400 };
        return calledTools(request).length ? stop() : call('ctf_workspace_list', {});
      }
    });
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, null], ['b', 'completed', 0, null]]);
    expect(run.state('a')).toMatchObject({ status: 'failed', traceComplete: kind === 'model' });
    expect(run.state('b')).toMatchObject({ status: 'completed', traceComplete: true, problems: [] });
    expect(run.view('b').stop()).toMatchObject({ status: 'completed' });
    expect(run.model.requests.filter(r => owner(r.body) === 'b')).toHaveLength(2);
  });

  it('同時執行的兩個 run 用相同的 session 與 toolCallId 字面值，各自只查得到自己的請求與工具結果', async () => {
    const sentinels = ['sentinel-one', 'sentinel-two'];
    const runs = await Promise.all(sentinels.map(async sentinel => {
      const fixture = await batchFixture(temp, {
        ids: ['same'], reply: request => calledTools(request).length ? stop() : tool('ctf_note_write', { kind: 'fact', text: sentinel }, 'call_same', { delayMs: 200 })
      });
      const result = await launch({ ...fixture.options, experience: 'isolated', runId: 'run' });
      return { view: RunView.open(result.runDir!), requests: fixture.model.requests };
    }));
    runs.forEach(({ view, requests }, index) => {
      const own = sentinels[index]!, other = sentinels[1 - index]!, tool = view.tool('call_same');
      expect(JSON.stringify(tool.arguments)).toContain(own);
      expect(tool.deliveredInRequest).toBe(2);
      expect(JSON.stringify([tool, view.request(2), requests.map(r => r.body)])).not.toContain(other);
      expect(new Set(view.events.filter(e => e.type === 'model.request').map(e => e.session))).toEqual(new Set(['same-solver']));
    });
  });

  it('兩個 gateway 各用自己的時限與連線；關閉一個不影響另一個在途與之後的請求', async () => {
    const model = await startScriptedModel(request => ({ text: 'ok', delayMs: JSON.stringify(request.messages).includes('slow') ? 500 : 0 }));
    temp.register(() => model.close());
    const dir = temp.tempDir('gateway-'), task = await offlineTask(dir, model.url);
    const { budget } = await loadReleaseProfile(task.profile!), pi = await loadPiConfig(join(dir, 'pi.json'));
    const used: Array<[ModelTransport, number]> = [], dispatcherFor = ModelTransport.prototype.dispatcherFor;
    vi.spyOn(ModelTransport.prototype, 'dispatcherFor').mockImplementation(function (this: ModelTransport, ms: number) {
      used.push([this, ms]);
      return dispatcherFor.call(this, ms);
    });
    const open = async (name: string, requestMs: number) => {
      const trace = new Trace(temp.tempDir(`gateway-${name}-`), []), transport = new ModelTransport();
      temp.register(() => trace.close());
      const gateway: ModelGateway = { requests: 0, trace, budget: new RunBudget(budget, Date.now() + 60_000), providers: pi.providers, timeouts: { requestMs }, transport };
      const runtime = await createModelRuntime(gateway, { session: name, role: 'solver', challenge: name, kind: () => 'turn', onRequest: () => {}, onResponse: () => {}, onFatal: () => {} });
      const send = (text: string) => runtime.streamSimple(runtime.getModel('scripted', 'demo')!, { messages: [{ role: 'user', content: text, timestamp: Date.now() }] }).result();
      return { gateway, transport, send };
    };
    const a = await open('a', 5_000), b = await open('b', 30_000);
    await Promise.all([a.send('a1'), b.send('b1')]);
    const inFlight = b.send('b2 slow');
    await sleep(100);
    expect(await closeModelGateway(a.gateway)).toEqual({ unconfirmed: false });
    expect((await inFlight).stopReason).toBe('stop');
    expect((await b.send('b3')).stopReason).toBe('stop');
    expect((await a.send('a2')).stopReason).toBe('error');
    expect(used.map(([transport, ms]) => `${transport === a.transport ? 'a' : 'b'}:${ms}`).sort()).toEqual(['a:5000', 'b:30000', 'b:30000', 'b:30000']);
    expect(await closeModelGateway(b.gateway)).toEqual({ unconfirmed: false });
  });

  it('每個 run 只收到自己題目的裁判與固定候選；沒有裁判的題維持 candidate_only', async () => {
    const seen: Array<[string, string, string]> = [];
    const judge = (id: string) => judgeFor(id, async ({ intent, challenge, bytes }) => {
      seen.push([id, challenge, bytes.toString('utf8')]);
      return { intent, challenge, status: 'accepted', completed: true };
    });
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c'], reply: solvingModel, budget: { maxSteps: 90, maxToolJobs: 30, maxObservableTokens: 900_000 }, ...sumTask },
      { completionJudges: { a: judge('a'), b: judge('b') } });
    expect(seen.sort()).toEqual([['a', 'a', 'sum=6'], ['b', 'b', 'sum=9']]);
    expect(run.result.items.map(i => i.outcome)).toEqual(['solved', 'solved', 'candidate_only']);
    expect(['a', 'b', 'c'].map(id => run.view(id).events.find(e => e.type === 'run.start')!.judges)).toEqual([['a'], ['b'], []]);
  });

  it('一題的提交結果未知時不重送，另一題的提交記帳不受影響', async () => {
    const sent: string[] = [];
    const judges = {
      a: judgeFor('a', async () => { sent.push('a'); throw new Error('synthetic lost reply'); }),
      b: judgeFor('b', async ({ intent, challenge }) => { sent.push('b'); return { intent, challenge, status: 'accepted', completed: true }; })
    };
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], budget: { maxSteps: 60, maxToolJobs: 20, maxObservableTokens: 600_000 }, ...sumTask,
      // 結果未知後模型再要求提交一次，宿主必須拒絕重送。
      reply: request => calledTools(request).filter(name => name === 'ctf_completion_request').length >= 2 ? stop() : solvingModel(request)
    }, { completionJudges: judges });
    expect(sent.sort()).toEqual(['a', 'b']);
    expect(run.result.items.map(i => i.outcome)).toEqual(['unknown', 'solved']);
    const records = (id: string) => JSON.parse(readFileSync(join(run.item(id).runDir!, 'evidence/completion-results.json'), 'utf8')) as Array<{ challenge: string; state: string; sent: boolean }>;
    expect(records('a').filter(r => r.sent).map(r => [r.challenge, r.state])).toEqual([['a', 'unknown']]);
    expect(records('b').map(r => [r.challenge, r.state])).toEqual([['b', 'confirmed']]);
  });

  it('批次中先完成的題存下的經驗，後面的題讀不到，也不建立跨 run 經驗檔', async () => {
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], profile: { experience: { save: true } }, reply: request => {
        const done = calledTools(request).length;
        if (done) return stop();
        return owner(request) === 'a' ? tool('ctf_note_write', { kind: 'fact', text: 'zebrasentinel belongs to a' }, 'note-a') : tool('ctf_experience_search', { query: 'zebrasentinel' }, 'search-b');
      }
    }, { concurrency: 1, deadlineMs: 4_000 });
    expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'completed', 0, null]]);
    expect(readFileSync(join(run.item('a').runDir!, 'state/experience.jsonl'), 'utf8')).toContain('zebrasentinel');
    expect(toolText(run.view('b'), 'search-b')).not.toContain('belongs to a');
    expect(run.view('b').tool('search-b').isError).toBe(false);
    expect(existsSync(join(run.dir, 'runs/experience.jsonl'))).toBe(false);
  });
});

describe('取消', () => {
  it('啟動前取消單題：記 cancelled_before_start，另一題完成，整批訊號不受影響', async () => {
    const own = new AbortController(), batch = new AbortController();
    own.abort();
    const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop }, { signal: batch.signal, challengeSignals: { a: own.signal } });
    expect(outcomes(run.result)).toEqual([['a', 'cancelled', 1, 'cancelled_before_start'], ['b', 'completed', 0, null]]);
    expect(run.result.status).toBe('partial');
    expect(batch.signal.aborted).toBe(false);
    expect(run.model.requests.map(r => owner(r.body))).toEqual(['b']);
  });

  it('執行中取消單題：該題停止並回收，另一題在途的請求與 job 正常完成', async () => {
    const own = new AbortController(), batch = new AbortController();
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], reply: request => {
        if (owner(request) === 'a') { setTimeout(() => own.abort(), 200); return { hang: true }; }
        return calledTools(request).length ? { text: '停止', delayMs: 300 } : job('sleep 1; echo job-of-b', 'job-b');
      }
    }, { signal: batch.signal, challengeSignals: { a: own.signal } });
    expect(outcomes(run.result)).toEqual([['a', 'cancelled', 1, null], ['b', 'completed', 0, null]]);
    expect(run.state('a')).toMatchObject({ stopReason: 'user_cancelled', problems: [] });
    expect(run.state('b')).toMatchObject({ stopReason: 'completed', problems: [] });
    expect(toolText(run.view('b'), 'job-b')).toContain('job-of-b');
    expect(batch.signal.aborted).toBe(false);
  });

  it('A 在 runtime 解壓中被取消：B 的預取等 A 的容器行程退出才開始，兩者零重疊', async () => {
    const docker = fakeDocker(temp), own = new AbortController(), url = 'https://gds.oracle.com/download/rt_linux-x64_bin.tar.gz';
    // runtime 由唯讀預熱來源提供，不經網路；掃描結果讓兩題都要解壓。
    const archive = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1]), sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
    const seed = temp.tempDir('dep-seed-');
    mkdirSync(join(seed, 'runtime'));
    writeFileSync(join(seed, 'runtime', `url-${sha(url)}.json`), JSON.stringify({ url, sha256: sha(archive), ext: '.tar.gz', bytes: archive.length }));
    writeFileSync(join(seed, 'runtime', `${sha(archive)}.tar.gz`), archive);
    docker.scanResult({ files: [], poms: [], texts: [{ root: '/m/0', path: 'statement.md', content: Buffer.from(url).toString('base64') }], skipped: 0 });
    docker.stubbornRuns(':/out', 300);
    const running = offlineBatch(temp, { ids: ['a', 'b'], reply: stop }, { toolImage: 'fake-tools:latest', depCache: seed, challengeSignals: { a: own.signal } });
    await vi.waitFor(() => expect(docker.runs().some(r => r.event === 'start' && r.argv.some(a => a.endsWith(':/out')))).toBe(true), { timeout: 10_000 });
    own.abort();
    const run = await running;
    expect(outcomes(run.result)).toEqual([['a', 'cancelled', 1, 'cancelled_before_start'], ['b', 'completed', 0, null]]);
    const runs = docker.runs(), of = (id: string) => (r: FakeRun) => r.argv.some(a => a.startsWith(`${run.item(id).runDir}/`));
    // 事件依實際發生順序寫入：A 的最後一筆（忽略 SIGTERM 的解壓退出）必須早於 B 的第一筆。
    expect(runs.findLastIndex(of('a'))).toBeLessThan(runs.findIndex(of('b')));
    expect(runs.filter(of('a')).slice(-3).map(r => r.event)).toEqual(['start', 'sigterm', 'exit']);
    expect(readdirSync(join(run.item('a').runDir!, 'state/prefetch/deps/runtime/unpacked'))).toEqual([]);
  });

  it('取消等待波次中的題目：不等到它的窗口，也不啟動它', async () => {
    const other = new AbortController(), started = Date.now();
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], reply: request => { if (owner(request) === 'a') other.abort(); return { text: '停止', delayMs: 200 }; }
    }, { concurrency: 1, challengeSignals: { b: other.signal } });
    expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'cancelled', 1, 'cancelled_before_start']]);
    expect(run.model.requests.map(r => owner(r.body))).toEqual(['a']);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('整批取消：執行中的題取消並收尾，之後的波次不啟動，仍寫出批次索引', async () => {
    const batch = new AbortController();
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c'], reply: () => { setTimeout(() => batch.abort(), 100); return { hang: true }; } },
      { concurrency: 1, signal: batch.signal });
    expect(outcomes(run.result)).toEqual([['a', 'cancelled', 1, null], ['b', 'cancelled', 1, 'cancelled_before_start'], ['c', 'cancelled', 1, 'cancelled_before_start']]);
    expect(run.result).toMatchObject({ status: 'cancelled', code: 1 });
    expect(run.report).toMatchObject({ status: 'cancelled', code: 1 });
    expect(run.model.requests).toHaveLength(1);
  });

  it('準備期間整批取消：不再準備下一題，也不啟動任何 run', async () => {
    const batch = new AbortController();
    seam.write = path => { if (path.endsWith('evidence/challenges.json')) batch.abort(); };
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c'], reply: stop }, { signal: batch.signal });
    expect(run.result.items.map(i => i.issue)).toEqual(Array(3).fill('cancelled_before_start'));
    expect(run.result.status).toBe('cancelled');
    expect(readdirSync(join(run.result.batchDir!, 'runs'))).toHaveLength(1);
    expect(run.model.requests).toEqual([]);
  });
});

describe('清理與落盤失敗', () => {
  it.each(['stage', 'publish'] as const)('state/run.json 的 %s 失敗：該題不得回報 completed 並記 persistence_failed，另一題照常', async step => {
    let target: string | undefined;
    seam.execute = (input: SingleRunInput, real) => {
      if (input.prepared.challenge.id === 'a') target = join(input.prepared.runDir, 'state/run.json');
      return real(input);
    };
    const fail = (path: string) => { if (target && path.startsWith(target)) throw new Error('synthetic persistence failure'); };
    if (step === 'stage') seam.write = fail; else seam.link = fail;
    const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop });
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, 'persistence_failed'], ['b', 'completed', 0, null]]);
    expect(run.result).toMatchObject({ status: 'partial', code: 1 });
    expect(readdirSync(join(run.item('a').runDir!, 'state')).filter(name => name.startsWith('run.json'))).toEqual([]);
    // 發布失敗時 trace 早已寫下 completed；最終成敗以入口回傳與批次索引為準。
    expect(run.view('a').stop().status).toBe(step === 'publish' ? 'completed' : 'failed');
    expect(run.report.items.map(i => i.status)).toEqual(['failed', 'completed']);
    expect(run.state('b')).toMatchObject({ status: 'completed' });
  });

  it.each(['run.end', 'trace close', 'container cleanup', 'callback cleanup'] as const)('%s 失敗：同一 run 的其他清理照做、該題失敗，另一題正常', async fault => {
    const docker = fault === 'container cleanup' ? fakeDocker(temp) : undefined;
    docker?.failRemoval('-a-solver');
    const closeAll = CallbackManager.prototype.closeAll, close = Trace.prototype.close;
    const cancelJobs = vi.spyOn(JobManager.prototype, 'cancelAll'), closeCallbacks = vi.spyOn(CallbackManager.prototype, 'closeAll');
    let runDirA = '';
    seam.execute = (input: SingleRunInput, real) => {
      if (input.prepared.challenge.id === 'a') runDirA = input.prepared.runDir;
      return real(input);
    };
    if (fault === 'run.end') seam.trace = line => { if (line.includes('"type":"run.end"') && line.includes('"challenge":"a"')) throw new Error('synthetic disk full'); };
    if (fault === 'trace close') vi.spyOn(Trace.prototype, 'close').mockImplementation(function (this: Trace) {
      close.call(this);
      if (this.directory === runDirA) throw new Error('synthetic close failure');
    });
    if (fault === 'callback cleanup') closeCallbacks.mockImplementationOnce(async function (this: CallbackManager) {
      await closeAll.call(this);
      throw new Error('synthetic callback failure');
    });
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], reply: request => calledTools(request).length ? stop() : job('true', `job-${owner(request)}`)
    }, { concurrency: 1, deadlineMs: 6_000, ...(docker ? { toolImage: 'fake-tools:latest' } : {}) });
    const external = fault === 'container cleanup' || fault === 'callback cleanup';
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, external ? 'cleanup_failed' : null], ['b', 'completed', 0, null]]);
    expect(run.state('a')).toMatchObject({ status: 'failed', traceComplete: external });
    if (external) expect(run.state('a').problems).toContainEqual(expect.stringContaining(fault));
    expect(run.state('b')).toMatchObject({ status: 'completed', problems: [], traceComplete: true });
    // 兩題各自做完收尾：一步失敗不跳過其他清理。
    expect(cancelJobs.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(closeCallbacks).toHaveBeenCalledTimes(2);
    if (docker) expect(docker.calls().filter(c => c[0] === 'rm')).toHaveLength(2);
  });

  it('batch.json 發布失敗：批次回報失敗，但子題結果原樣保留、沒有任何一題重跑', async () => {
    seam.link = path => { if (path.endsWith('/batch.json')) throw new Error('synthetic publish failure'); };
    const fixture = await batchFixture(temp, { ids: ['a', 'b'], reply: stop });
    const result = await launchBatch(fixture.options);
    expect(result).toMatchObject({ code: 1, status: 'failed', issue: 'batch_report_failed' });
    expect(outcomes(result)).toEqual([['a', 'completed', 0, null], ['b', 'completed', 0, null]]);
    expect(readdirSync(result.batchDir!)).toEqual(['runs']);
    for (const item of result.items) expect(JSON.parse(readFileSync(join(item.runDir!, 'state/run.json'), 'utf8'))).toMatchObject({ status: 'completed' });
    expect(fixture.model.requests).toHaveLength(2);
  });

  it('合成憑證不出現在任何結果、紀錄或批次索引；目錄 0700、狀態與證據 0600', async () => {
    const secret = 'offline-model-key-0123456789';
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], entry: id => id === 'b' ? { target: httpTarget(`http://127.0.0.1:1/${secret}`) } : {},
      reply: request => calledTools(request).length ? { text: `完成 ${secret}` } : tool('ctf_note_write', { kind: 'fact', text: `金鑰 ${secret}` }, 'note')
    });
    expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'blocked', 2, 'preparation_rejected']]);
    const root = join(run.dir, 'runs'), files = allFiles(root);
    for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toContain(secret);
    expect(JSON.stringify(run.result)).not.toContain(secret);
    const batchDir = run.result.batchDir!, runDirs = run.result.items.map(i => i.runDir!);
    const directories = [join(root, 'batches'), batchDir, join(batchDir, 'runs'), ...runDirs.flatMap(dir => [dir, ...['engine', 'workspace', 'state', 'evidence'].map(name => join(dir, name))])];
    for (const dir of directories) expect(mode(dir), dir).toBe(0o700);
    const sensitive = [join(batchDir, 'batch.json'), ...files.filter(f => /\/(evidence\/[^/]+|state\/run\.json|trace\.jsonl|blobs\.jsonl)$/.test(f))];
    expect(sensitive.length).toBeGreaterThanOrEqual(8);
    for (const file of sensitive) expect(mode(file), file).toBe(0o600);
  });
});

describe('預取的逐題配置', () => {
  it('預取份額交給各題：分到零份額的類別整類略過', async () => {
    fakeDocker(temp);
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c', 'd', 'e'], reply: stop }, { toolImage: 'fake-tools:latest' });
    expect(run.report.items.map(i => i.prefetchLimits.runtimeUrls)).toEqual([1, 1, 1, 1, 0]);
    expect(run.result.items.map(i => (JSON.parse(readFileSync(join(i.runDir!, 'evidence/prefetch.json'), 'utf8')) as { runtimes: { reason?: string } }).runtimes.reason ?? null))
      .toEqual([null, null, null, null, 'batch_allocation_zero']);
  });

  it('使用者指定的快取只作唯讀預熱：寫入與掛載都在各題私有目錄', async () => {
    const docker = fakeDocker(temp), crate = 'synthetic-crate', checksum = createHash('sha256').update(crate).digest('hex');
    const lockfile = `version = 4\n\n[[package]]\nname = "demo"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${checksum}"\n`;
    docker.scanResult({ files: [{ root: '/m/0', path: 'Cargo.lock', content: Buffer.from(lockfile).toString('base64') }], poms: [], texts: [], skipped: 0 });
    const seed = temp.tempDir('crate-seed-');
    writeFileSync(join(seed, `${checksum}.crate`), crate);
    // 預熱沒命中時也不得連外：只放行本機假模型。
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => String(input).startsWith('http://127.0.0.1') ? realFetch(input, init) : Promise.reject(new Error('external request in test')));
    const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop }, { toolImage: 'fake-tools:latest', crateCache: seed });
    for (const item of run.result.items) {
      const record = JSON.parse(readFileSync(join(item.runDir!, 'evidence/prefetch.json'), 'utf8')) as { crates: unknown; mounts: Array<{ source: string }> };
      expect(record.crates).toMatchObject({ result: 'ready', cacheHits: 1, downloaded: 0 });
      expect(readFileSync(join(item.runDir!, 'state/prefetch/crates', `${checksum}.crate`), 'utf8')).toBe(crate);
      expect(record.mounts.length).toBeGreaterThan(0);
      for (const mount of record.mounts) expect(mount.source.startsWith(item.runDir!)).toBe(true);
    }
    expect(readdirSync(seed)).toEqual([`${checksum}.crate`]);
  });
});

describe('固定波次排程與名額交接', () => {
  it.each([
    [['completed', 'completed', 'completed'], 'completed', 0],
    [['failed', 'completed', 'budget_exceeded'], 'partial', 1],
    [['failed', 'deadline_exceeded', 'cancelled'], 'failed', 1]
  ] as const)('各題狀態 %j 不論完成順序都依清單排列，整批為 %s', async (statuses, status, code) => {
    const ids = ['a', 'b', 'c'], delays = [150, 80, 0];
    seam.execute = async (input: SingleRunInput) => {
      const index = ids.indexOf(input.prepared.challenge.id);
      await sleep(delays[index]!);
      return fake(input, statuses[index]);
    };
    const run = await offlineBatch(temp, { ids, reply: stop });
    expect(run.result.items.map(i => [i.index, i.challenge, i.status])).toEqual(ids.map((id, i) => [i, id, statuses[i]]));
    expect(run.report.items.map(i => i.challenge)).toEqual(ids);
    expect(run.result).toMatchObject({ status, code });
  });

  it('一題的完成、錯誤或取消不改變另一題的限額與窗口', async () => {
    const observed: unknown[] = [];
    for (const outcome of ['completed', 'throws', 'cancelled'] as const) {
      seam.execute = async (input: SingleRunInput) => {
        if (input.prepared.challenge.id === 'b') observed.push({ limits: input.limits, window: Math.round(input.window.deadlineMs - input.window.startMs) });
        else if (outcome === 'throws') throw new Error('synthetic executor failure');
        return fake(input);
      };
      const cancel = new AbortController();
      if (outcome === 'cancelled') cancel.abort();
      const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop, budget: { maxSteps: 7 } }, outcome === 'cancelled' ? { challengeSignals: { a: cancel.signal } } : {});
      expect(run.item('a').issue ?? run.item('a').status).toBe({ completed: 'completed', throws: 'execution_failed', cancelled: 'cancelled_before_start' }[outcome]);
    }
    expect(observed).toHaveLength(3);
    expect(observed[1]).toEqual(observed[0]);
    expect(observed[2]).toEqual(observed[0]);
  });

  it.each(['empty', 'unconfirmed', 'throws', 'late'] as const)('同名額前序為 %s 時，後序只有在確認釋放且窗口內才啟動', async previous => {
    const starts: Array<{ id: string; at: number; windowStart: number }> = [];
    seam.execute = async (input: SingleRunInput) => {
      const id = input.prepared.challenge.id;
      starts.push({ id, at: performance.now(), windowStart: input.window.startMs });
      if (id === 'b') return fake(input);
      if (previous === 'throws') throw new Error('synthetic executor failure');
      if (previous === 'late') await sleep(2_300);
      return fake(input, 'completed', previous === 'unconfirmed' ? ['model'] : []);
    };
    const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop }, { concurrency: 1, deadlineMs: 2_000 });
    if (previous === 'empty') {
      expect(run.item('b')).toMatchObject({ status: 'completed', wave: 1 });
      expect(starts[1]!.at).toBeGreaterThanOrEqual(starts[1]!.windowStart - 1);
    } else {
      expect(run.item('b')).toMatchObject({ status: 'failed', code: 1, issue: 'slot_release_unconfirmed' });
      expect(starts.map(s => s.id)).toEqual(['a']);
    }
  });

  it.each(['model', 'paced_http'] as const)('第一波某名額的 %s 回收未知：同名額後序不啟動，另一名額照常', async resource => {
    const executed: string[] = [];
    seam.execute = async (input: SingleRunInput) => {
      const id = input.prepared.challenge.id;
      executed.push(id);
      return id === 'a' ? fake(input, 'failed', [resource]) : fake(input);
    };
    const run = await offlineBatch(temp, {
      ids: ['a', 'b', 'c', 'd'], reply: stop, profile: { deployment: { mode: 'local-docker' } }, budget: { maxConcurrentModelRequests: 2, allowHttpBodyPacing: true }
    }, { concurrency: 2, deadlineMs: 4_000 });
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, null], ['b', 'completed', 0, null], ['c', 'failed', 1, 'slot_release_unconfirmed'], ['d', 'completed', 0, null]]);
    expect(executed).toEqual(['a', 'b', 'd']);
    expect(run.report.items.map(i => i.modelSlots)).toEqual([1, 1, 1, 1]);
  });

  it('回收只是較慢時，後序在確認後、原窗口內啟動；同時在途的模型名額不超過上限', async () => {
    const log: Array<{ id: string; start: number; end: number; deadline: number; slots: number }> = [];
    seam.execute = async (input: SingleRunInput) => {
      const id = input.prepared.challenge.id, entry = { id, start: performance.now(), end: Infinity, deadline: input.window.deadlineMs, slots: input.limits.modelSlots! };
      log.push(entry);
      await sleep(id === 'a' ? 2_500 : 100);
      entry.end = performance.now();
      return fake(input);
    };
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c', 'd'], reply: stop, budget: { maxConcurrentModelRequests: 2 } }, { concurrency: 2, deadlineMs: 4_000 });
    expect(run.result.status).toBe('completed');
    const at = (id: string) => log.find(e => e.id === id)!;
    expect(at('c').start).toBeGreaterThanOrEqual(at('a').end);
    expect(at('c').start).toBeLessThan(at('c').deadline);
    for (const entry of log) expect(log.filter(o => o.start <= entry.start && entry.start < o.end).reduce((sum, o) => sum + o.slots, 0)).toBeLessThanOrEqual(2);
  });

  it.each(['late', 'unknown'] as const)('C=1 時第一題交接 %s：第二題不啟動，也不能替第三題清掉交接狀態', async handoff => {
    const ran: Array<{ id: string; at: number; deadline: number }> = [];
    seam.execute = async (input: SingleRunInput) => {
      const id = input.prepared.challenge.id;
      ran.push({ id, at: performance.now(), deadline: input.window.deadlineMs });
      if (id !== 'a') return fake(input);
      if (handoff === 'unknown') return fake(input, 'failed', ['model']);
      await sleep(2_300);
      return fake(input);
    };
    const run = await offlineBatch(temp, { ids: ['a', 'b', 'c'], reply: stop }, { concurrency: 1, deadlineMs: 3_000 });
    expect(run.item('b')).toMatchObject({ status: 'failed', issue: 'slot_release_unconfirmed' });
    if (handoff === 'late') {
      expect(run.item('c')).toMatchObject({ status: 'completed' });
      expect(ran.map(r => r.id)).toEqual(['a', 'c']);
      expect(ran[1]!.at).toBeLessThan(ran[1]!.deadline);
    } else {
      expect(run.item('c')).toMatchObject({ status: 'failed', issue: 'slot_release_unconfirmed' });
      expect(ran.map(r => r.id)).toEqual(['a']);
    }
  });

  it('paced HTTP 回收未確認時，同名額的下一波不啟動也沒有新請求；另一名額照常', async () => {
    const hits: string[] = [];
    const server = await listenHttp(temp, (req, res) => { hits.push(req.url!.slice(1)); res.end('ok'); });
    const stuck = deferred();
    temp.register(() => stuck.resolve());
    seam.write = path => path.includes('/workspace/a/work/') && path.includes('/http/') ? stuck.promise : undefined;
    const run = await offlineBatch(temp, {
      ids: ['a', 'b', 'c', 'd'], profile: { deployment: { mode: 'local-docker' } }, budget: { allowHttpBodyPacing: true },
      entry: () => ({ target: httpTarget(`${server.origin}/`) }),
      // 後續波次的 origin 名額從 0 個 token 起算，回覆延後一點讓它補滿一個。
      reply: request => calledTools(request).length ? stop() : tool('ctf_http_request',
        { url: `${server.origin}/${owner(request)}`, method: 'POST', body: 'x'.repeat(64), body_pacing: { chunk_bytes: 32, interval_ms: 100 }, timeout_ms: 1000 }, 'paced', { delayMs: 400 })
    }, { concurrency: 2, deadlineMs: 8_000 });
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, 'cleanup_failed'], ['b', 'completed', 0, null], ['c', 'failed', 1, 'slot_release_unconfirmed'], ['d', 'completed', 0, null]]);
    expect(run.state('a').problems).toContainEqual(expect.stringContaining('http cleanup'));
    expect(hits.sort()).toEqual(['a', 'b', 'd']);
  });

  it('同一 origin 跨兩波的實際請求不超過原速率包絡：第二波不重領整個突發量', async () => {
    const arrivals: Array<{ at: number; from: string }> = [];
    const server = await listenHttp(temp, (req, res) => { arrivals.push({ at: performance.now(), from: req.url!.slice(1) }); res.end('ok'); });
    const gets = (id: string, from: number, count: number): ScriptedReply => ({
      toolCalls: Array.from({ length: count }, (_, i) => ({ name: 'ctf_http_request', arguments: { url: `${server.origin}/${id}` }, id: `${id}-${from + i}` }))
    });
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], budget: { httpRatePerSecond: 1, httpBurst: 2 }, entry: () => ({ target: httpTarget(`${server.origin}/`) }),
      reply: request => {
        const id = owner(request), done = calledTools(request).length;
        if (!done) return { ...gets(id, 0, 3), ...(id === 'a' ? { delayMs: 2_300 } : {}) };
        if (id === 'b' && done === 3) return { ...gets(id, 3, 1), delayMs: 1_500 };
        return stop();
      }
    }, { concurrency: 1, deadlineMs: 8_000 });
    expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'completed', 0, null]]);
    expect(arrivals.map(a => a.from)).toEqual(['a', 'a', 'b']);
    expect(toolText(run.view('b'), 'b-0')).toContain('http rate');
    // 任一段時間內的實際請求數不超過突發量加上經過時間的補充量（留 0.2 個 token 給量測抖動）。
    for (let i = 0; i < arrivals.length; i++) for (let j = i; j < arrivals.length; j++) {
      expect(j - i + 1).toBeLessThanOrEqual(2 + (arrivals[j]!.at - arrivals[i]!.at) / 1000 + 0.2);
    }
  });

  it.each(['closed', 'delayed', 'unconfirmed'] as const)('固定 callback 埠：前題監聽器關閉狀態 %s 時，下一題能否接手', async closing => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise(resolve => probe.close(resolve));
    const events: string[] = [], held: Server[] = [];
    const listen = Server.prototype.listen, close = Server.prototype.close;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
      if (args[0] === port) events.push('listen');
      return (listen as (...a: unknown[]) => Server).apply(this, args);
    });
    vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, callback?: (error?: Error) => void) {
      if ((this.address() as AddressInfo | null)?.port !== port) return close.call(this, callback);
      if (closing === 'unconfirmed') { held.push(this); return this; }
      const finish = () => { events.push('close'); close.call(this, callback); };
      if (closing === 'delayed') setTimeout(finish, 800); else finish();
      return this;
    });
    temp.register(() => { for (const server of held) { server.closeAllConnections(); close.call(server); } });
    const run = await offlineBatch(temp, {
      ids: ['a', 'b'], profile: { deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1', httpPort: port } } },
      reply: request => calledTools(request).length ? stop() : tool('ctf_callback_create', { protocol: 'http' }, 'listener')
    }, { concurrency: 1, deadlineMs: 6_000 });
    if (closing === 'unconfirmed') {
      expect(outcomes(run.result)).toEqual([['a', 'failed', 1, 'cleanup_failed'], ['b', 'failed', 1, 'slot_release_unconfirmed']]);
      expect(events).toEqual(['listen']);
    } else {
      expect(outcomes(run.result)).toEqual([['a', 'completed', 0, null], ['b', 'completed', 0, null]]);
      expect(events.filter(e => e === 'listen')).toHaveLength(2);
      expect(events.indexOf('close')).toBeLessThan(events.lastIndexOf('listen'));
      for (const id of ['a', 'b']) expect(run.view(id).tool('listener').isError).toBe(false);
    }
  });

  it('模型傳輸在中止後仍未回報停下時：該題清理失敗並回報 model 未確認，同名額下一題不啟動', async () => {
    // 第一筆請求交給永不回呼的 dispatcher：fetch 會隨中止而拒絕，傳輸層卻始終沒有回報停下。
    vi.spyOn(ModelTransport.prototype, 'dispatcherFor').mockImplementationOnce(() => ({ compose: (wrap: (dispatch: () => boolean) => unknown) => ({ dispatch: wrap(() => true) }) }) as never);
    const results: SingleRunResult[] = [];
    seam.execute = async (input, real) => { const result = await real(input); results.push(result); return result; };
    const run = await offlineBatch(temp, { ids: ['a', 'b'], reply: stop }, { concurrency: 1, deadlineMs: 3_000 });
    expect(results.map(r => r.unconfirmedSlots)).toEqual([['model']]);
    expect(outcomes(run.result)).toEqual([['a', 'failed', 1, 'cleanup_failed'], ['b', 'failed', 1, 'slot_release_unconfirmed']]);
    expect(run.state('a')).toMatchObject({ stopReason: 'deadline' });
    expect(run.state('a').problems).toContain('model cleanup: request not confirmed stopped');
    expect(run.model.requests).toEqual([]);
  });
});
