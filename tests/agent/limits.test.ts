import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, lastResult, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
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
  expect(view.events.find(e => e.type === 'job.probes')).toMatchObject({ toolCallId: 'call_1_1', probes: 2, parallel: false });
  const duplicates = view.events.filter(e => e.type === 'exploration.duplicate');
  expect(duplicates.map(e => e.label)).toEqual(expect.arrayContaining(['job sh (a)', 'job sh (b)']));
});

it('ctf_job_run parallel probes：單一呼叫內並行，輸出與摘要仍依 probe 順序', async () => {
  let step = 0;
  const { result, view } = await offlineRun(temp, () => {
    if (step++ === 0) return call('ctf_job_run', { parallel: true, probes: [
      { name: 'slow', argv: ['sleep', '0.4'] },
      { name: 'fast', argv: ['sh', '-c', 'printf fast'] }
    ] });
    return { text: '停止' };
  }, { budget: { maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const end = view.events.find(e => e.type === 'tool.end' && e.tool === 'ctf_job_run')!;
  const raw = end.raw as { probes: Array<Record<string, unknown>> };
  expect(raw.probes.map(p => [p.name, p.exitCode])).toEqual([['slow', 0], ['fast', 0]]);
  expect(view.events.find(e => e.type === 'job.probes')).toMatchObject({ probes: 2, parallel: true });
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
