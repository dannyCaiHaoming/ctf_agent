import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RunBudget } from '../../apps/launcher/src/budget.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { createModelRuntime, ModelTransport, RequestSemaphore, type ModelGateway } from '../../apps/launcher/src/model-stream.js';
import { loadPiConfig } from '../../apps/launcher/src/pi-config.js';
import { loadReleaseProfile } from '../../apps/launcher/src/profile.js';
import { Trace } from '../../apps/launcher/src/trace.js';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, lastResult, startScriptedModel, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { RunView } from '../../scripts/trace.js';
import { sleep } from '../helpers/async-utils.js';
import { call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const forever = () => call('ctf_workspace_list', {});

it('模型呼叫上限：達到後停止，不再送出任何請求', async () => {
  const { result, received, state, view } = await offlineRun(temp, forever, { budget: { maxSteps: 3 } });
  expect(result).toMatchObject({ code: 1, status: 'budget_exceeded' });
  expect(received).toHaveLength(3);
  expect(state).toMatchObject({ stopReason: 'budget_exceeded', challenges: [{ outcome: 'unsolved', endReason: 'budget_exceeded' }] });
  // 被拒絕的第四次沒有送出，紀錄不能把它寫成一次請求。
  expect(view.events.filter(e => e.type === 'model.request')).toHaveLength(3);
  expect(view.events.findLast(e => e.type === 'model.response')).toMatchObject({ request: null, sent: false });
});

it('token 上限：輸出上限會收窄到剩餘額度，用完即停', async () => {
  const { result, received } = await offlineRun(temp, () => ({ ...forever(), usage: { prompt_tokens: 900, completion_tokens: 100 } }), { budget: { maxObservableTokens: 2500 } });
  expect(result.status).toBe('budget_exceeded');
  expect(received.map(r => r.body.max_tokens ?? r.body.max_completion_tokens)).toEqual([2500, 1500, 500]);
});

it('job 上限：超過後只拒絕 job，並把拒絕原因交給模型', async () => {
  const run = () => call('ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }] });
  const { view, state } = await offlineRun(temp, (_request, i) => i <= 2 ? run() : { text: '停止' }, { budget: { maxToolJobs: 1 } });
  expect(state.usage.jobs).toBe(1);
  expect(view.tool('call_2_1')).toMatchObject({ isError: true, delivered: { content: expect.stringContaining('no job.run left') } });
});

it('job 拒單（會話容量、參數、額度用盡）不扣額度、不記 job.probes', async () => {
  const probes = (name: string, argv: string[]) => ({ probes: [{ name, argv }] });
  const sleeping = (name: string) => ({ name: 'ctf_job_run', arguments: probes(name, ['sleep', '0.5']) });
  const turns: ScriptedReply[] = [
    { toolCalls: [sleeping('a'), sleeping('b'), sleeping('c')] },
    call('ctf_job_run', probes('nul', ['true', 'x'.repeat(5_000)])),
    call('ctf_job_run', probes('d', ['true'])),
    call('ctf_job_run', probes('e', ['true']))
  ];
  const { view, state, result } = await offlineRun(temp, (_request, i) => turns[i - 1] ?? { text: '停止' }, { budget: { maxToolJobs: 3, maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const content = (id: string) => (view.tool(id) as { delivered: { content: string } }).delivered.content;
  const first = ['call_1_1', 'call_1_2', 'call_1_3'];
  const refused = first.filter(id => content(id).includes('denied: session job limit'));
  expect(refused).toHaveLength(1);
  expect(content('call_2_1')).toContain('denied: argv');
  expect(content('call_4_1')).toContain('no job.run left');
  expect(state.usage.jobs).toBe(3);
  expect(view.events.filter(e => e.type === 'job.probes').map(e => e.toolCallId).sort()).toEqual([...first.filter(id => !refused.includes(id)), 'call_3_1']);
});

/** 宿主送出的訊息裡帶中點提醒的那幾則。 */
const halfwayNotes = (view: Awaited<ReturnType<typeof offlineRun>>['view']) => view.events.filter(e => e.type === 'message.sent' && String(e.text).includes('進度已過半'));
const noteTurns = (count: number, kinds: string[] = []) => (_request: ChatRequest, i: number): ScriptedReply =>
  i <= count ? call('ctf_note_write', { kind: kinds[i - 1] ?? 'fact', text: `note ${i}` }) : { text: '停止' };

it('過半且沒有 next 筆記：收斂提醒只送一次，記為一般提醒並送達下一次請求', async () => {
  const { view, result } = await offlineRun(temp, noteTurns(8), { budget: { maxSteps: 12, maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const [note, ...rest] = halfwayNotes(view);
  expect(rest).toEqual([]);
  expect(note).toMatchObject({ kind: 'reminder' });
  expect(note!.text).toMatch(/^進度已過半（剩餘時間 \d+ 秒、呼叫 6）。/);
  expect(Buffer.byteLength(String(note!.text))).toBeLessThanOrEqual(360);
  expect(view.events.find(e => e.type === 'message.delivered' && e.message === note!.message)).toMatchObject({ request: 7 });
});

it('已自己寫 next 筆記就不送中點提醒', async () => {
  const { view, result } = await offlineRun(temp, noteTurns(8, ['next']), { budget: { maxSteps: 12, maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  expect(halfwayNotes(view)).toEqual([]);
});

it('同時達到低預算時只送低預算提醒，不再送中點提醒', async () => {
  const turns = (_request: ChatRequest, i: number): ScriptedReply => i === 1 ? { ...call('ctf_note_write', { kind: 'fact', text: 'n' }), usage: { prompt_tokens: 900, completion_tokens: 100 } } : { text: '停止' };
  const { view } = await offlineRun(temp, turns, { budget: { maxSteps: 2, maxObservableTokens: 1_200, maxContinuations: 0 } });
  expect(view.events.filter(e => e.type === 'message.sent' && e.kind === 'budget').map(e => String(e.text))).toEqual([expect.stringContaining('剩餘共用預算')]);
  expect(halfwayNotes(view)).toEqual([]);
});

it('時限：中止在途請求與 job，狀態是 deadline_exceeded', async () => {
  const { result, view, state } = await offlineRun(temp, () => call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '30'] }] }), {}, { deadlineMs: 1500 });
  expect(result.status).toBe('deadline_exceeded');
  expect(Date.parse(state.endedAt) - Date.parse(state.startedAt)).toBeLessThan(6000);
  expect(view.stop()).toMatchObject({ status: 'deadline_exceeded', stopReason: 'deadline' });
});

it('使用者主動停止：在途模型請求被取消並如實記錄', async () => {
  const controller = new AbortController();
  const { result, view } = await offlineRun(temp, () => { setTimeout(() => controller.abort(), 100); return { hang: true }; }, {}, { signal: controller.signal });
  expect(result.status).toBe('cancelled');
  expect(view.response(1)).toMatchObject({ cancelled: true, finishReason: 'aborted', usage: 'unavailable' });
});

it('供應商暫時性錯誤：重試一次並互相連結，兩次都計入上限', async () => {
  const { result, view, state } = await offlineRun(temp, (request, i) => i === 1 ? { status: 503 } : solvingModel(request));
  expect(result.status).toBe('completed');
  expect(view.response(1)).toMatchObject({ finishReason: 'error', httpStatus: 503, usage: 'unavailable' });
  expect(view.request(2)).toMatchObject({ retryOf: 1 });
  expect(state.usage).toMatchObject({ modelCalls: state.modelRequests, usageUnavailable: 1, observableTokensIsLowerBound: true });
});

it('串流停滯：由計時器中止，重試用完後 run 失敗而不是完成', async () => {
  const { result, view, received } = await offlineRun(temp, () => ({ hang: true }), { budget: { modelStreamIdleTimeoutMs: 1000 } });
  expect(result.status).toBe('failed');
  expect(received).toHaveLength(2);
  expect(view.response(1)).toMatchObject({ timeout: 'stream_idle', error: expect.stringContaining('timed out') });
});

it('供應商沒回報用量：記為 unavailable，不以 0 代替', async () => {
  const { view, state } = await offlineRun(temp, () => ({ text: '停止', usage: null }));
  expect(view.response(1).usage).toBe('unavailable');
  expect(state.usage).toMatchObject({ observableTokens: 0, observableTokensIsLowerBound: true });
});

it('驗證者沒有登記報告：求解者收到失敗，且要求驗證時不能提交', async () => {
  const { view, state } = await offlineRun(temp, request => {
    if (JSON.stringify(request.messages[0]).includes('角色：verifier')) return { text: '我覺得是對的。' };
    const reply = solvingModel(request);
    if (reply.toolCalls?.[0]?.name !== 'ctf_completion_request') return reply;
    if (calledTools(request).includes('ctf_completion_request')) return { text: '停止' };
    return call('ctf_completion_request', { version: (reply.toolCalls[0].arguments as { version: string }).version });
  }, { budget: { requireVerification: true } });
  const [handoff] = view.handoffs() as Record<string, any>[];
  expect(handoff!.returned).toMatchObject({ effectiveJudgment: 'none', reason: 'the verifier ended without a report' });
  expect(state.challenges[0].outcome).toBe('unsolved');
});


it('ctf_job_run probes：一次 job 執行多個 probe、回摘要，重複時每個 probe 各記一筆重複', async () => {
  const probes = { probes: [
    { name: 'a', argv: ['sh', '-c', 'printf A'] },
    { name: 'b', argv: ['sh', '-c', 'printf B'] }
  ] };
  let step = 0;
  const { result, view } = await offlineRun(temp, () => {
    if (step === 0) { step++; return call('ctf_job_run', probes); }
    if (step === 1) { step++; return call('ctf_job_run', probes); }
    return { text: '停止' };
  }, { budget: { maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const ends = view.events.filter(e => e.type === 'tool.end' && e.tool === 'ctf_job_run');
  expect(ends).toHaveLength(2);
  const first = ends[0]!.raw as { job: string; state: string; probes: Array<Record<string, unknown>> };
  expect(first.state).toBe('exited');
  expect(first.probes.map(p => [p.name, p.exitCode, p.timedOut, p.stdoutBytes])).toEqual([['a', 0, false, 1], ['b', 0, false, 1]]);
  expect(view.events.find(e => e.type === 'job.probes')).toMatchObject({ toolCallId: 'call_1_1', probes: 2, concurrencyCap: 2 });
  expect(view.events.find(e => e.type === 'job.probes.settled')).toMatchObject({ toolCallId: 'call_1_1', probes: 2, started: 2, failedToStart: 0, concurrencyCap: 2, maxConcurrent: 2, state: 'exited' });
  const duplicates = view.events.filter(e => e.type === 'exploration.duplicate');
  expect(duplicates.map(e => e.label)).toEqual(expect.arrayContaining(['job sh (a)', 'job sh (b)']));
});

it('ctf_job_run probes 一律並行：單一呼叫內並行，輸出與摘要仍依 probe 順序', async () => {
  let step = 0;
  const { result, view } = await offlineRun(temp, () => {
    if (step++ === 0) return call('ctf_job_run', { probes: [
      { name: 'slow', argv: ['sleep', '0.4'] },
      { name: 'fast', argv: ['sh', '-c', 'printf fast'] }
    ] });
    return { text: '停止' };
  }, { budget: { maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const end = view.events.find(e => e.type === 'tool.end' && e.tool === 'ctf_job_run')!;
  const raw = end.raw as { probes: Array<Record<string, unknown>> };
  expect(raw.probes.map(p => [p.name, p.exitCode])).toEqual([['slow', 0], ['fast', 0]]);
  expect(view.events.find(e => e.type === 'job.probes')).toMatchObject({ probes: 2, concurrencyCap: 2 });
  expect(view.events.find(e => e.type === 'job.probes.settled')).toMatchObject({ probes: 2, maxConcurrent: 2 });
});

it('已移除的 parallel 鍵：schema 直接拒絕、不執行、不扣 job 額度', async () => {
  const probes = [{ name: 'p', argv: ['true'] }];
  const turns: ScriptedReply[] = [call('ctf_job_run', { parallel: true, probes }), call('ctf_job_run', { parallel: false, probes })];
  const { view, state, result } = await offlineRun(temp, (_request, i) => turns[i - 1] ?? { text: '停止' }, { budget: { maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  for (const id of ['call_1_1', 'call_2_1']) {
    expect(view.tool(id)).toMatchObject({ isError: true, executed: false, delivered: { content: expect.stringContaining('denied: argument') } });
  }
  expect(state.usage.jobs).toBe(0);
  expect(view.events.filter(e => e.type === 'job.probes' || e.type === 'job.probes.settled')).toEqual([]);
});

it('提交前格式預檢：錯格式不送裁判、不寫 completion-results，修正後才 accepted', async () => {
  const dir = temp.tempDir('format-guard-');
  await writeFile(join(dir, 'numbers.txt'), '1 2 3\n');
  const challenges = join(dir, 'challenges.json');
  await writeFile(challenges, JSON.stringify({ challenges: [{ id: 'offline-sum', title: '格式測驗', statement: '請輸出答案，格式為 demo{...}。', materials: ['numbers.txt'] }] }));
  const seen: string[] = [];
  const judge: CompletionJudge = {
    id: 'format-judge', scope: 'format-scope', timeoutMs: 1000, limits: { attempts: { kind: 'unlimited' } },
    submit: async ({ intent, challenge, bytes }) => {
      const text = bytes.toString('utf8'); seen.push(text);
      return text === 'demo{ok}' ? { intent, challenge, status: 'accepted', completed: true } : { intent, challenge, status: 'rejected', completed: false, rejection: 'wrong_answer' };
    }
  };
  let step = 0, refused: unknown;
  const result = (request: ChatRequest, tool: string) => JSON.parse(lastResult(request, tool) || '{}') as Record<string, any>;
  const reply = (request: ChatRequest): ScriptedReply => {
    if (step === 0) { step++; return call('ctf_workspace_write', { path: 'work/bad.txt', content: 'bad' }); }
    if (step === 1) { step++; return call('ctf_artifact_publish', { source: 'file', path: 'work/bad.txt' }); }
    if (step === 2) { step++; return call('ctf_package_publish', { candidate: { ref: result(request, 'ctf_artifact_publish').ref }, extraction: 'file' }); }
    if (step === 3) { step++; return call('ctf_completion_request', { version: result(request, 'ctf_package_publish').version }); }
    if (step === 4) { step++; refused = result(request, 'ctf_completion_request'); return call('ctf_workspace_write', { path: 'work/good.txt', content: 'demo{ok}' }); }
    if (step === 5) { step++; return call('ctf_artifact_publish', { source: 'file', path: 'work/good.txt' }); }
    if (step === 6) { step++; return call('ctf_package_publish', { candidate: { ref: result(request, 'ctf_artifact_publish').ref }, extraction: 'file' }); }
    if (step === 7) { step++; return call('ctf_completion_request', { version: result(request, 'ctf_package_publish').version }); }
    return { text: '停止' };
  };
  const { state } = await offlineRun(temp, reply, { profile: { challenges } }, { completionJudges: { 'offline-sum': judge } });
  expect(refused).toEqual({ refused: 'answer_format', expected: 'demo{...}', actualPrefix: 'bad' });
  expect(seen).toEqual(['demo{ok}']);
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
});

it('驗證時間保護：剩餘時間不足時 ctf_verify_candidate 拒絕且不開 verifier 會話', async () => {
  let step = 0;
  const reply = (request: ChatRequest): ScriptedReply => {
    if (systemText(request).includes('角色：verifier')) return { text: '不應啟動' };
    if (step === 0) { step++; return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sleep', '3'] }] }); }
    if (step === 1) { step++; return call('ctf_verify_candidate', { version: 'missing' }); }
    return { text: '停止' };
  };
  const { view } = await offlineRun(temp, reply, { budget: { maxContinuations: 0 } }, { deadlineMs: 4_000 });
  const end = view.events.find(e => e.type === 'tool.end' && e.tool === 'ctf_verify_candidate')!;
  expect(end.raw).toMatchObject({ refused: 'insufficient_time', requiredSeconds: 1 });
  expect(view.events.filter(e => e.type === 'handoff.dispatch')).toEqual([]);
});


it('同回合多個獨立 ctf_job_run 由 Pi 平行執行（時間窗重疊，仍受每會話 2 個在途 job 限制）', async () => {
  let step = 0;
  const { result, view, state } = await offlineRun(temp, () => {
    if (step++ === 0) return { toolCalls: [
      { name: 'ctf_job_run', arguments: { probes: [{ name: 'a', argv: ['sleep', '0.5'] }] } },
      { name: 'ctf_job_run', arguments: { probes: [{ name: 'b', argv: ['sleep', '0.5'] }] } }
    ] };
    return { text: '停止' };
  }, { budget: { maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  expect(state.usage.jobs).toBe(2);
  const starts = view.events.filter(e => e.type === 'tool.start' && e.tool === 'ctf_job_run');
  const ends = view.events.filter(e => e.type === 'tool.end' && e.tool === 'ctf_job_run');
  expect(starts).toHaveLength(2);
  expect(ends).toHaveLength(2);
  expect(new Date(starts[1]!.at).getTime()).toBeLessThan(new Date(ends[0]!.at).getTime());
  expect(new Date(starts[0]!.at).getTime()).toBeLessThan(new Date(ends[1]!.at).getTime());
});

it('每題三份上限：規則 3 命中但被優先序擠出，只記 retrieval.defer', async () => {
  // 同一份材料同時命中四條規則：前三條依優先序佔滿每題三份，jvm-file-write-exec（78）被擠出。
  const material = [
    'ObjectInputStream in; resolveClass filter with disallowed list;',
    'Files.write(Paths.get("WEB-INF/classes/" + name), data);',
    'ClassLoader loader; loader.loadClass(name);',
    'static { init(); }'
  ].join('\n');
  let step = 0;
  const reply = (): ScriptedReply => {
    if (step === 0) { step++; return call('ctf_workspace_read', { path: 'materials/numbers.txt' }); }
    if (step === 1) { step++; return call('ctf_workspace_list', { path: 'materials' }); }
    if (step === 2) { step++; return call('ctf_note_write', { kind: 'fact', text: '讀過材料' }); }
    return { text: '停止' };
  };
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('limits-route-');
  const task = await offlineTask(directory, model.url, { budget: { maxContinuations: 0 } });
  await writeFile(join(directory, 'numbers.txt'), material);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const view = RunView.open(result.runDir!);
  expect(result.status).toBe('completed');
  const injects = view.events.filter(e => e.type === 'retrieval.inject' && e.trigger === 'tool_fingerprint');
  expect(injects.map(e => [e.ruleId, e.item])).toEqual([
    ['java-filtered-deser-chains', 'web-exploitation/references/deserialization-and-chains.md'],
    ['java-filtered-deser-cve-java', 'web-cve-playbook/references/cve-java-jvm.md'],
    ['classpath-write-exec', 'web-exploitation/references/file-upload-and-path.md']
  ]);
  const deferred = view.events.filter(e => e.type === 'retrieval.defer' && e.ruleId === 'jvm-file-write-exec');
  expect(deferred).toHaveLength(1);
  expect(deferred[0]).toMatchObject({ trigger: 'tool_fingerprint', source: 'skill', item: 'web-exploitation/references/file-write-to-exec.md', reason: 'challenge_limit' });
  expect(JSON.stringify(model.requests.map(request => request.body.messages))).not.toContain('### web-exploitation/references/file-write-to-exec.md');
});

/** 讓單調時鐘可以被往前撥：模擬截止已過、但截止計時器還沒執行。 */
function steerClock() {
  const real = performance.now.bind(performance);
  let skew = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
  return () => { skew = 120_000; };
}

it.each(['排隊取得名額之後', '准入預留之後、送出之前'] as const)('硬截止在%s才過且計時器尚未觸發：不送出、不記帳、不重試，停止原因是 deadline', async moment => {
  const expire = steerClock();
  if (moment === '排隊取得名額之後') {
    const acquire = RequestSemaphore.prototype.acquire;
    vi.spyOn(RequestSemaphore.prototype, 'acquire').mockImplementation(async function (this: RequestSemaphore, signal?: AbortSignal) {
      const release = await acquire.call(this, signal);
      expire();
      return release;
    });
  } else {
    const admit = RunBudget.prototype.admitModelCall;
    vi.spyOn(RunBudget.prototype, 'admitModelCall').mockImplementation(function (this: RunBudget, wanted: number) {
      const cap = admit.call(this, wanted);
      expire();
      return cap;
    });
  }
  const fetched = vi.spyOn(globalThis, 'fetch');
  const { result, received, state, view } = await offlineRun(temp, () => ({ text: '停止' }), { budget: { maxConcurrentModelRequests: 1, maxProviderRetries: 2 } });
  expect(result).toMatchObject({ code: 1, status: 'deadline_exceeded' });
  expect(fetched).not.toHaveBeenCalled();
  expect(received).toEqual([]);
  expect(state).toMatchObject({ stopReason: 'deadline', modelRequests: 0, problems: [], usage: { modelCalls: 0, observableTokens: 0, usageUnavailable: 0 } });
  expect(view.events.filter(e => e.type === 'model.request')).toEqual([]);
  const responses = view.events.filter(e => e.type === 'model.response');
  expect(responses).toHaveLength(1);
  expect(responses[0]).toMatchObject({ sent: false, cancelled: true, finishReason: 'aborted' });
});

it('中止後傳輸層尚未回報停下：排隊中的請求不能提早取得名額，回報後只歸還一次', async () => {
  const model = await startScriptedModel(() => ({ text: '停止' }));
  temp.register(() => model.close());
  const dir = temp.tempDir('gateway-'), task = await offlineTask(dir, model.url);
  const { budget } = await loadReleaseProfile(task.profile!), pi = await loadPiConfig(join(dir, 'pi.json'));
  // 第一次嘗試交給不主動回呼的 dispatcher：fetch 會隨中止而拒絕，但傳輸層要到測試放行才回報停下。
  const stuck: Array<{ onError(error: Error): void }> = [];
  vi.spyOn(ModelTransport.prototype, 'dispatcherFor').mockImplementationOnce(() => ({
    compose: (wrap: (dispatch: (options: unknown, handler: { onError(error: Error): void }) => boolean) => unknown) => ({ dispatch: wrap((_options, handler) => { stuck.push(handler); return true; }) })
  }) as never);
  const slots = new RequestSemaphore(1), trace = new Trace(temp.tempDir('gateway-trace-'), []);
  temp.register(() => trace.close());
  const gateway: ModelGateway = { requests: 0, trace, budget: new RunBudget(budget, Date.now() + 60_000), providers: pi.providers, timeouts: {}, semaphore: slots };
  const runtime = await createModelRuntime(gateway, { session: 's', role: 'solver', challenge: 'c', kind: () => 'turn', onRequest: () => {}, onResponse: () => {}, onFatal: () => {} });
  const send = (signal?: AbortSignal) => runtime.streamSimple(runtime.getModel('scripted', 'demo')!, { messages: [{ role: 'user', content: '題目', timestamp: Date.now() }] }, signal ? { signal } : {}).result();

  const cancel = new AbortController(), first = send(cancel.signal);
  while (!stuck.length) await sleep(5);
  const second = send();
  cancel.abort();
  expect((await first).stopReason).toBe('aborted');
  // 超過中止寬限仍不交出名額。
  await sleep(700);
  expect(model.requests).toEqual([]);

  // Node 26 的 fetch 使用 v2 handler（onResponseError）；Node 24 使用舊介面的 onError。兩者都代表傳輸層回報停下。
  const handler = stuck[0]! as unknown as { onError?: (error: Error) => void; onResponseError?: (controller: unknown, error: Error) => void };
  try {
    if (handler.onError) handler.onError(new Error('synthetic transport stop'));
    else handler.onResponseError?.(undefined, new Error('synthetic transport stop'));
  } catch { /* fetch 端早已結束 */ }
  expect((await second).stopReason).toBe('stop');
  // 只歸還一次：容量仍是 1。
  const release = await slots.acquire();
  let extra = false;
  const queued = slots.acquire().then(done => { extra = true; done(); });
  await sleep(20);
  expect(extra).toBe(false);
  release();
  await queued;
});
