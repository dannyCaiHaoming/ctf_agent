import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, startScriptedModel, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { call } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
// 探索 plan／result 退休後，原有保障由別處承接：沒有有效筆記時不寫空 memory.inject 見 host-injection.test.ts，
// 假金鑰不落任何保存檔案見 security.test.ts 的全目錄掃描。

async function offlineExplorationRun(reply: (request: ChatRequest, index: number) => ScriptedReply, extra: Parameters<typeof offlineTask>[2] = {}) {
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('exploration-run-');
  const task = await offlineTask(directory, model.url, extra);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const dir = result.runDir!;
  return { result, received: model.requests, view: RunView.open(dir), state: JSON.parse(readFileSync(join(dir, 'state/run.json'), 'utf8')), dir };
}

it('重複同 job：下一請求收到提醒與完整 trace', async () => {
  const { received, view, result } = await offlineExplorationRun(request => {
    const jobs = calledTools(request).filter(name => name === 'ctf_job_run').length;
    return jobs < 2 ? call('ctf_job_run', { argv: ['sh', '-c', "printf 'ready\\n'"] }) : { text: '停止' };
  });
  expect(result.status).toBe('completed');

  const exploration = view.exploration() as { plans: string; results: string; duplicates: Record<string, unknown>[]; injections: string };
  expect(exploration).toMatchObject({ plans: '未發生', results: '未發生', injections: '未發生' });
  expect(exploration.duplicates).toHaveLength(1);
  expect(exploration.duplicates[0]).toMatchObject({ tool: 'ctf_job_run', label: 'job sh', occurrence: 2, threshold: 2, reminded: true, compaction: false });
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

it('退休的探索工具不在 solver／verifier 工具表，直接呼叫不執行並回錯誤', async () => {
  const retired = [
    { name: 'ctf_exploration_plan', arguments: { goal: 'g', candidates: [], chosen_index: 0, rationale: 'r' } },
    { name: 'ctf_exploration_result', arguments: { id: 'exp-1', outcome: 'refuted', summary: 's' } }
  ];
  const tried = new Set<string>();
  const { received, view, result } = await offlineExplorationRun(request => {
    const role = systemText(request).includes('角色：verifier') ? 'verifier' : 'solver';
    if (tried.has(role)) return solvingModel(request);
    tried.add(role);
    return { toolCalls: retired };
  });
  expect(result.status).toBe('completed');

  for (const role of ['solver', 'verifier']) {
    const names = received.find(request => systemText(request.body).includes(`角色：${role}`))!.body.tools!.map(t => t.function.name);
    expect(names.filter(name => name.startsWith('ctf_exploration')), role).toEqual([]);
  }
  const calls = view.events.filter(event => event.type === 'tool.start' && String(event.tool).startsWith('ctf_exploration'));
  expect(calls.map(event => event.role)).toEqual(['solver', 'solver', 'verifier', 'verifier']);
  for (const event of calls) expect(view.tool(String(event.toolCallId))).toMatchObject({ executed: false, isError: true });
  expect(view.events.filter(event => ['exploration.plan', 'exploration.result', 'exploration.inject'].includes(event.type))).toEqual([]);
});
