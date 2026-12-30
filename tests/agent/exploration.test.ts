import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, startScriptedModel, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { allFiles, call } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
const KEY = 'offline-model-key-0123456789';
const candidates = (count: number) => Array.from({ length: count }, (_, i) => ({
  action: `action-${i}`, expected_signal: `signal-${i}`, cost: i === 0 ? 'low' : 'medium', risk: i === 0 ? 'none' : 'low', reversible: i !== 1
}));

async function offlineExplorationRun(reply: (request: ChatRequest, index: number) => ScriptedReply, extra: Parameters<typeof offlineTask>[2] = {}) {
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('exploration-run-');
  const task = await offlineTask(directory, model.url, extra);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const dir = result.runDir!;
  return { result, received: model.requests, view: RunView.open(dir), state: JSON.parse(readFileSync(join(dir, 'state/run.json'), 'utf8')), dir };
}

it('plan → job → result → 重複同 job：下一請求收到提醒與完整 trace，result 顯示在 active 摘要', async () => {
  const { received, view, result } = await offlineExplorationRun(request => {
    const done = calledTools(request);
    if (!done.length) return call('ctf_exploration_plan', {
      goal: 'confirm the job output is stable', candidates: candidates(3), chosen_index: 1,
      rationale: 'one smallest run separates parsing from state', premise: 'local fixture'
    });
    if (!done.includes('ctf_job_run')) return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', "printf 'ready\\n'"] }] });
    if (!done.includes('ctf_exploration_result')) {
      return { toolCalls: [
        { name: 'ctf_exploration_result', arguments: { id: 'exp-1', outcome: 'confirmed', summary: 'output is ready', evidence: ['call_2_1'] } },
        { name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['sh', '-c', "printf 'ready\\n'"] }] } }
      ] };
    }
    return { text: '停止' };
  });
  expect(result.status).toBe('completed');

  const planTool = view.tool('call_1_1');
  expect(planTool.raw).toMatchObject({ id: 'exp-1', chosen: { action: 'action-1', cost: 'medium', risk: 'low', reversible: false }, activeCount: 1, recentActive: [] });
  const resultTool = view.tool('call_3_1');
  expect(resultTool.raw).toMatchObject({ id: 'exp-1', outcome: 'confirmed', superseded: [], activeCount: 1 });
  expect((resultTool.raw as { recentActive: unknown[] }).recentActive).toEqual([]);

  const exploration = view.exploration() as {
    plans: Record<string, unknown>[]; results: Record<string, unknown>[];
    duplicates: Record<string, unknown>[]; injections: string;
  };
  expect(exploration.plans).toHaveLength(1);
  expect(exploration.plans[0]).toMatchObject({
    id: 'exp-1', goal: 'confirm the job output is stable', candidateCount: 3, chosenIndex: 1,
    chosenAction: 'action-1', cost: 'medium', risk: 'low', reversible: false, premise: 'local fixture', activeCount: 1
  });
  expect(exploration.results).toHaveLength(1);
  expect(exploration.results[0]).toMatchObject({ id: 'exp-1', outcome: 'confirmed', superseded: [], activeCount: 1, summary: 'output is ready', evidence: ['call_2_1'] });
  expect(exploration.duplicates).toHaveLength(1);
  expect(exploration.duplicates[0]).toMatchObject({ tool: 'ctf_job_run', label: 'job sh (p)', occurrence: 2, threshold: 2, reminded: true, compaction: false });
  expect(exploration.duplicates[0]!.ref).toEqual(expect.any(String));
  expect(String(exploration.duplicates[0]!.status)).toContain('已注入');

  // 下一請求真的收到 duplicate 提醒與可用 ref。
  const reminderMessage = view.events.find(event => event.type === 'message.sent' && event.kind === 'reminder');
  expect(reminderMessage).toBeTruthy();
  const reminderText = String(reminderMessage!.text);
  expect(reminderText).toContain('同一個 job 操作已重複執行');
  expect(reminderText).toContain(`ref: ${String(exploration.duplicates[0]!.ref)}`);
  const delivered = view.events.find(event => event.type === 'message.delivered' && event.message === reminderMessage!.message);
  expect(delivered).toBeTruthy();
  expect(JSON.stringify(received[Number(delivered!.request) - 1]!.body.messages)).toContain('同一個 job 操作已重複執行');
});

it('壓縮後重新注入有效探索帳本（含 refuted）、不寫空 memory.inject，且探索文字不泄漏假金鑰', async () => {
  let planned = false, resulted = false, finalSent = false, fillers = 0;
  const reply = (request: ChatRequest): ScriptedReply => {
    if (!request.tools?.length) return { text: '摘要：保留探索紀錄與最近工具結果。' };
    const usage = { prompt_tokens: 9000, completion_tokens: 20 };
    if (!planned) {
      planned = true;
      return { ...call('ctf_exploration_plan', { goal: 'rule out the static route', candidates: candidates(3), chosen_index: 2, rationale: 'measure one side effect' }), usage };
    }
    if (!resulted) {
      resulted = true;
      return { ...call('ctf_exploration_result', { id: 'exp-1', outcome: 'refuted', summary: `route ruled out; key ${KEY}`, evidence: ['work/http/1.bin'] }), usage };
    }
    if (!finalSent && fillers < 3) {
      fillers++;
      return { ...call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', `printf 'fill-${fillers} ${'p'.repeat(400)}'`] }] }, 'filler reasoning '.repeat(300)), usage };
    }
    if (!finalSent) {
      finalSent = true;
      return {
        toolCalls: [{ name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['sh', '-c', "printf 'FINAL-MARKER '; i=0; while [ $i -lt 500 ]; do printf 'qqqqqqqqqq'; i=$((i+1)); done"] }] } }],
        usage: { prompt_tokens: 11600, completion_tokens: 20 }
      };
    }
    return { text: '依探索紀錄停止' };
  };
  const { received, view, result, dir } = await offlineExplorationRun(reply, { model: { contextWindow: 16_000, maxTokens: 1000 }, budget: { maxToolJobs: 20 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, unknown>[];
  expect(compactions).not.toBe('未發生');
  const nextRequest = Number(compactions[0]!.nextRequest);
  const body = JSON.stringify(received[nextRequest - 1]!.body.messages);
  expect(body).toContain('exp-1 [refuted]（證據：work/http/1.bin） rule out the static route');
  expect(body).toContain('route ruled out');
  expect(body).toContain('FINAL-MARKER');

  const exploration = view.exploration() as { results: Record<string, unknown>[]; injections: Record<string, unknown>[] };
  expect(exploration.results[0]).toMatchObject({ id: 'exp-1', outcome: 'refuted' });
  expect(exploration.injections).toHaveLength(1);
  expect(exploration.injections[0]).toMatchObject({ trigger: 'compaction', items: ['exp-1'] });
  expect(String(exploration.injections[0]!.status)).toContain('已注入');
  // 無 notes：不記 memory.inject，且不會出現 items: []。
  expect(view.events.filter(event => event.type === 'memory.inject')).toHaveLength(0);
  expect((view.memory() as { injections: string }).injections).toBe('未發生');

  // 假金鑰只存在於模型輸入，不落任何保存檔案。
  for (const file of allFiles(dir)) expect(readFileSync(file, 'utf8').includes(KEY), file).toBe(false);
});

it('schema 擋 <3/>5 候選且不執行；chosen_index 越界在工具內拒絕；verifier 沒有探索工具', async () => {
  const two = candidates(2), six = candidates(6);
  const bad = await offlineExplorationRun(request => {
    if (calledTools(request).length) return { text: '停止' };
    return { toolCalls: [
      { name: 'ctf_exploration_plan', arguments: { goal: 'too few', candidates: two, chosen_index: 0, rationale: 'x' } },
      { name: 'ctf_exploration_plan', arguments: { goal: 'too many', candidates: six, chosen_index: 0, rationale: 'x' } },
      { name: 'ctf_exploration_plan', arguments: { goal: 'out of range', candidates: candidates(3), chosen_index: 4, rationale: 'x' } }
    ] };
  });
  expect(bad.view.tool('call_1_1')).toMatchObject({ executed: false, isError: true, processed: expect.stringContaining('denied') });
  expect(bad.view.tool('call_1_2')).toMatchObject({ executed: false, isError: true, processed: expect.stringContaining('denied') });
  expect(bad.view.tool('call_1_3')).toMatchObject({ executed: true, isError: true, processed: expect.stringContaining('chosen_index') });
  expect(bad.view.events.filter(event => event.type === 'exploration.plan')).toHaveLength(0);

  const normal = await startScriptedModel(solvingModel);
  temp.register(() => normal.close());
  const directory = temp.tempDir('exploration-verifier-');
  const task = await offlineTask(directory, normal.url);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  expect(result.status).toBe('completed');
  const tools = (role: string) => normal.requests.find(request => JSON.stringify(request.body.messages[0]).includes(`角色：${role}`))!.body.tools!.map(t => t.function.name).sort();
  const verifier = tools('verifier'), solver = tools('solver');
  expect(verifier.filter(name => name.startsWith('ctf_exploration'))).toEqual([]);
  expect(verifier).not.toContain('ctf_exploration_plan');
  expect(verifier).not.toContain('ctf_exploration_result');
  expect(solver).toEqual(expect.arrayContaining(['ctf_exploration_plan', 'ctf_exploration_result']));
  expect(solver).not.toContain('ctf_exploration_read');
});
