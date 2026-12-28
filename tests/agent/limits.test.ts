import { expect, it } from 'vitest';
import { solvingModel } from '../../fixtures/offline-task.js';
import { calledTools } from '../../fixtures/scripted-model.js';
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
  const run = () => call('ctf_job_run', { argv: ['true'] });
  const { view, state } = await offlineRun(temp, (_request, i) => i <= 2 ? run() : { text: '停止' }, { budget: { maxToolJobs: 1 } });
  expect(state.usage.jobs).toBe(1);
  expect(view.tool('call_2_1')).toMatchObject({ isError: true, delivered: { content: expect.stringContaining('no job.run left') } });
});

it('時限：中止在途請求與 job，狀態是 deadline_exceeded', async () => {
  const { result, view, state } = await offlineRun(temp, () => call('ctf_job_run', { argv: ['sleep', '30'] }), {}, { deadlineMs: 1500 });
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
