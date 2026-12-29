import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { offlineTask } from '../../fixtures/offline-task.js';
import { startScriptedModel, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { call } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
const FINGERPRINT_MATERIAL = '7 11 13 29 40\n# Next-Action fixture-id react-server-dom-webpack decodeReply decodeAction _bundlerConfig\n';
const PLAIN_MATERIAL = '7 11 13 29 40\n';
const LARGE_FINGERPRINT_MATERIAL = `${FINGERPRINT_MATERIAL}${'x'.repeat(16_000)}`;
const LARGE_PLAIN_MATERIAL = `${PLAIN_MATERIAL}${'x'.repeat(16_000)}`;

async function runWithMaterial(reply: (request: ChatRequest, index: number) => ScriptedReply, material: string, extra: Parameters<typeof offlineTask>[2] = {}) {
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('host-injection-');
  const task = await offlineTask(directory, model.url, extra);
  await writeFile(join(directory, 'numbers.txt'), material);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const dir = result.runDir!;
  return { result, received: model.requests, view: RunView.open(dir), state: JSON.parse(readFileSync(join(dir, 'state/run.json'), 'utf8')), dir };
}

it('context 餘量不足時 turn_end 不送 entries，pending 保留到壓縮後只送一次', async () => {
  let reads = 0;
  const { received, view, result } = await runWithMaterial(request => {
    if (!request.tools?.length) return { text: '摘要：保留注入與最近工具結果。' };
    if (reads++ === 0) {
      return {
        ...call('ctf_workspace_read', { path: 'materials/numbers.txt' }),
        usage: { prompt_tokens: 11_990, completion_tokens: 20 }
      };
    }
    // 重注也放不下整份參考，留到下一個有餘量的工具回合。
    if (reads === 2) return { ...call('ctf_workspace_list', { path: 'materials' }), usage: { prompt_tokens: 3_000, completion_tokens: 20 } };
    return { text: '收到注入後停止。' };
  }, LARGE_FINGERPRINT_MATERIAL, { model: { contextWindow: 16_000, maxTokens: 1000 }, budget: { maxToolJobs: 20 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, unknown>[];
  expect(compactions).not.toBe('未發生');
  const firstCompaction = view.events.find(event => event.type === 'compaction.start');
  expect(firstCompaction).toBeTruthy();

  // 餘量不足時不可先把 route 當成 turn_end entry 送出。
  const routes = view.events.filter(event => event.type === 'message.sent' && event.kind === 'skill-route');
  expect(routes).toHaveLength(1);
  expect(routes[0]!.seq).toBeGreaterThan(firstCompaction!.seq);
  const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects).toHaveLength(1);
  expect(injects[0]!.seq).toBeGreaterThan(firstCompaction!.seq);
  expect(injects[0]!.message).toEqual(expect.any(String));
  const delivered = view.events.find(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
  expect(delivered).toBeTruthy();
  expect(Number(delivered!.request)).toBeGreaterThan(Number(compactions[0]!.nextRequest));
  expect(JSON.stringify(received[Number(delivered!.request) - 1]!.body.messages)).toContain('### web-cve-playbook/references/cve-js-node.md');
});

it('budget 提醒在一般回合透過 turn_end entries 送達一次', async () => {
  let writes = 0;
  const { received, view, result } = await runWithMaterial(request => {
    if (!request.tools?.length) return { text: '不應壓縮' };
    if (writes < 5) {
      writes++;
      const usage = writes <= 4 ? { prompt_tokens: 10_000, completion_tokens: 20 } : { prompt_tokens: 100, completion_tokens: 20 };
      return { ...call('ctf_workspace_write', { path: `work/file-${writes}.txt`, content: `value-${writes}` }), usage };
    }
    return { text: '停止' };
  }, PLAIN_MATERIAL, { budget: { maxSteps: 20, maxToolJobs: 20, maxObservableTokens: 50_000, maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  expect(view.events.filter(event => event.type === 'compaction.start')).toHaveLength(0);
  const budgetMessages = view.events.filter(event => event.type === 'message.sent' && event.kind === 'budget');
  expect(budgetMessages).toHaveLength(1);
  expect(String(budgetMessages[0]!.text)).toContain('剩餘共用預算');
  const delivered = view.events.find(event => event.type === 'message.delivered' && event.message === budgetMessages[0]!.message);
  expect(delivered).toBeTruthy();
  expect(JSON.stringify(received[Number(delivered!.request) - 1]!.body.messages)).toContain('剩餘共用預算');
  // 同一次提醒不可在後續請求或壓縮路徑重複出現。
  expect(view.events.filter(event => event.type === 'message.sent' && event.kind !== 'task' && String(event.text ?? '').includes('剩餘共用預算'))).toHaveLength(1);
});

it('餘量不足時 budget 提醒 pending 會併入壓縮訊息送達一次', async () => {
  let writes = 0, readLarge = false, afterCompactionWrite = false;
  const reply = (request: ChatRequest): ScriptedReply => {
    if (!request.tools?.length) return { text: '摘要：保留預算提醒。' };
    if (writes < 3) {
      writes++;
      return { ...call('ctf_workspace_write', { path: `work/budget-${writes}.txt`, content: `v${writes}` }), usage: { prompt_tokens: 9_000, completion_tokens: 20 } };
    }
    if (!readLarge) {
      readLarge = true;
      return { ...call('ctf_workspace_read', { path: 'materials/numbers.txt' }), usage: { prompt_tokens: 11_990, completion_tokens: 20 } };
    }
    if (!afterCompactionWrite) {
      afterCompactionWrite = true;
      return { ...call('ctf_workspace_write', { path: 'work/after-compaction.txt', content: 'after' }), usage: { prompt_tokens: 100, completion_tokens: 20 } };
    }
    return { text: '停止' };
  };
  const { received, view, result } = await runWithMaterial(reply, LARGE_PLAIN_MATERIAL, { model: { contextWindow: 16_000, maxTokens: 1000 }, budget: { maxSteps: 30, maxToolJobs: 20, maxObservableTokens: 48_000, maxContinuations: 0 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, unknown>[];
  expect(compactions).not.toBe('未發生');
  // headroom 不足時不可先發 turn_end budget entry；改由壓縮合併訊息送出。
  expect(view.events.filter(event => event.type === 'message.sent' && event.kind === 'budget')).toHaveLength(0);
  const sent = view.events.filter(event => event.type === 'message.sent' && event.kind !== 'task' && String(event.text ?? '').includes('剩餘共用預算'));
  expect(sent).toHaveLength(1);
  const delivered = view.events.find(event => event.type === 'message.delivered' && event.message === sent[0]!.message);
  expect(delivered).toBeTruthy();
  expect(Number(delivered!.request)).toBeGreaterThanOrEqual(Number(compactions[0]!.nextRequest));
  expect(JSON.stringify(received[Number(delivered!.request) - 1]!.body.messages)).toContain('剩餘共用預算');
  // 沒有 notes/exploration 時不寫出空的 memory.inject / exploration.inject。
  expect(view.events.filter(event => event.type === 'memory.inject')).toHaveLength(0);
  expect(view.events.filter(event => event.type === 'exploration.inject')).toHaveLength(0);
});
