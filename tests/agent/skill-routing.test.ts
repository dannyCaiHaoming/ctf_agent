import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
import { startLocalTarget } from '../../fixtures/local-target/src/server.js';
import { offlineTask, solvingModel } from '../../fixtures/offline-task.js';
import { calledTools, lastResult, startScriptedModel, systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { call } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
const FINGERPRINT_MATERIAL = '7 11 13 29 40\n# Next-Action fixture-id react-server-dom-webpack decodeReply decodeAction _bundlerConfig\n';

async function runWithMaterial(reply: (request: ChatRequest, index: number) => ScriptedReply, material: string, extra: Parameters<typeof offlineTask>[2] = {}) {
  const model = await startScriptedModel(reply);
  temp.register(() => model.close());
  const directory = temp.tempDir('skill-routing-');
  const task = await offlineTask(directory, model.url, extra);
  await writeFile(join(directory, 'numbers.txt'), material);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const dir = result.runDir!;
  return { result, received: model.requests, view: RunView.open(dir), state: JSON.parse(readFileSync(join(dir, 'state/run.json'), 'utf8')), dir };
}

it('工具結果命中指紋時注入一份 reference，下一請求收到正文；同批與重複讀不二次注入', async () => {
  const { received, view } = await runWithMaterial(request => {
    const reads = calledTools(request).filter(name => name === 'ctf_workspace_read').length;
    if (reads < 4) {
      return { toolCalls: [
        { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } },
        { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } }
      ] };
    }
    return { text: '停止' };
  }, FINGERPRINT_MATERIAL);

  const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects).toHaveLength(1);
  expect(injects[0]).toMatchObject({
    source: 'skill', item: 'web-cve-playbook/references/cve-js-node.md', ruleId: 'next-rsc-flight',
    trigger: 'tool_fingerprint', bytes: expect.any(Number), message: expect.any(String), matchedTags: expect.arrayContaining(['rsc-flight'])
  });
  // trace 不保存原始匹配片段。
  expect(JSON.stringify(injects[0])).not.toContain('fixture-id');

  const sent = view.events.filter(event => event.type === 'message.sent' && event.message === injects[0]!.message);
  expect(sent).toHaveLength(1);
  const delivery = view.events.filter(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
  expect(delivery).toHaveLength(1);
  expect(delivery[0]!.request).toBe(2);
  const request2 = JSON.stringify(received[1]!.body.messages);
  expect(request2).toContain('以下依目前觀察到的技術特徵自動附上，未證實適用；僅為通用方法參考，不是題目事實。');
  expect(request2).toContain('### web-cve-playbook/references/cve-js-node.md');
  expect(request2).toContain('# 高頻 Web CVE 排查：JavaScript／Node.js 生態');
  // 第三次請求仍只有同一份注入訊息，沒有重複注入。
  const request3 = received[2]!.body.messages;
  expect(request3.filter(message => JSON.stringify(message).includes('以下依目前觀察到的技術特徵自動附上')).length).toBe(1);
  expect(view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint')).toHaveLength(1);

  const retrieval = view.retrieval() as { trigger: string; source: string; injectedContent: string | null; injectedInRequest: number | string | null }[];
  const injected = retrieval.find(entry => entry.trigger === 'tool_fingerprint' && entry.source === 'skill')!;
  expect(injected.injectedContent).toContain('### web-cve-playbook/references/cve-js-node.md');
  expect(injected.injectedContent).toContain('# 高頻 Web CVE 排查：JavaScript／Node.js 生態');
  expect(injected.injectedInRequest).toBe(2);
});

it('模型先手動 skill 讀過同一 reference 就不自動注入；只讀 SKILL.md 不影響 reference 路由', async () => {
  const manual = await runWithMaterial(request => {
    if (!calledTools(request).length) {
      return { toolCalls: [
        { name: 'skill', arguments: { name: 'web-cve-playbook', file: 'references/cve-js-node.md' } },
        { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } }
      ] };
    }
    return { text: '停止' };
  }, FINGERPRINT_MATERIAL);
  expect(manual.view.events.filter(event => event.type === 'retrieval.read' && event.source === 'skill')).toHaveLength(1);
  expect(manual.view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint')).toHaveLength(0);
  expect(manual.view.events.filter(event => event.type === 'message.sent' && event.kind === 'skill-route')).toHaveLength(0);
  expect(JSON.stringify(manual.received[1]!.body.messages)).not.toContain('以下依目前觀察到的技術特徵自動附上');

  const skillOnly = await runWithMaterial(request => {
    if (!calledTools(request).length) {
      return { toolCalls: [
        { name: 'skill', arguments: { name: 'web-cve-playbook' } },
        { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } }
      ] };
    }
    return { text: '停止' };
  }, FINGERPRINT_MATERIAL);
  const injects = skillOnly.view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects).toHaveLength(1);
  expect(injects[0]!.item).toBe('web-cve-playbook/references/cve-js-node.md');
  expect(JSON.stringify(skillOnly.received[1]!.body.messages)).toContain('### web-cve-playbook/references/cve-js-node.md');
});

it('verifier 不建立 router、不自動注入 reference', async () => {
  const model = await startScriptedModel(solvingModel);
  temp.register(() => model.close());
  const directory = temp.tempDir('skill-routing-verifier-');
  const task = await offlineTask(directory, model.url);
  await writeFile(join(directory, 'numbers.txt'), FINGERPRINT_MATERIAL);
  const result = await launch({ ...task, allowHostJobs: true, runId: 'run' });
  const view = RunView.open(result.runDir!);
  expect(result).toMatchObject({ status: 'completed' });
  expect(view.events.filter(event => event.type === 'retrieval.inject' && event.role === 'verifier')).toHaveLength(0);
  expect(view.events.filter(event => event.type === 'message.sent' && String(event.session).includes('verifier') && event.kind === 'skill-route')).toHaveLength(0);
  const verifierRequests = model.requests.filter(request => systemText(request.body).includes('角色：verifier'));
  expect(verifierRequests.length).toBeGreaterThan(0);
  for (const request of verifierRequests) {
    const text = JSON.stringify(request.body.messages);
    expect(text).not.toContain('以下依目前觀察到的技術特徵自動附上');
    expect(text).not.toContain('### web-cve-playbook/references/cve-js-node.md');
  }
});

it('finish 批次不注入、不 mark loaded，也不送重複提醒', async () => {
  const { view, state } = await runWithMaterial(request => {
    const done = calledTools(request);
    const result = (tool: string) => JSON.parse(lastResult(request, tool)) as Record<string, unknown>;
    if (!done.includes('ctf_workspace_write')) return call('ctf_workspace_write', { path: 'work/a.txt', content: 'sum=100' });
    if (!done.includes('ctf_artifact_publish')) return call('ctf_artifact_publish', { source: 'file', path: 'work/a.txt' });
    if (!done.includes('ctf_package_publish')) return call('ctf_package_publish', { candidate: { ref: result('ctf_artifact_publish').ref }, extraction: 'file content' });
    if (!done.includes('ctf_completion_request')) {
      return { toolCalls: [
        { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } },
        { name: 'ctf_completion_request', arguments: { version: result('ctf_package_publish').version } }
      ] };
    }
    return { text: '停止' };
  }, FINGERPRINT_MATERIAL);
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
  expect(view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint')).toHaveLength(0);
  expect(view.events.filter(event => event.type === 'message.sent' && event.kind === 'skill-route')).toHaveLength(0);
  expect(view.events.filter(event => event.type === 'message.sent' && event.kind === 'reminder')).toHaveLength(0);
});

it('注入遇壓縮時下一請求同時含筆記、注入與本批工具結果原文，且沒有對應 tool.undelivered', async () => {
  let noteSent = false, finalSent = false, fillers = 0;
  const reply = (request: ChatRequest): ScriptedReply => {
    if (!request.tools?.length) return { text: '摘要：保留探索、筆記與最近工具結果。' };
    const usage = { prompt_tokens: 9000, completion_tokens: 20 };
    if (!noteSent) {
      noteSent = true;
      return { ...call('ctf_note_write', { kind: 'fact', text: '重要結論：保留這條筆記' }), usage };
    }
    if (!finalSent) {
      const done = calledTools(request);
      if (done.filter(name => name === 'ctf_job_run').length < 3) {
        fillers++;
        return { ...call('ctf_job_run', { argv: ['sh', '-c', `printf 'filler-${fillers} ${'p'.repeat(400)}'`] }, 'filler reasoning '.repeat(300)), usage };
      }
      finalSent = true;
      return {
        toolCalls: [
          { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } },
          { name: 'ctf_job_run', arguments: { argv: ['sh', '-c', "printf 'FINAL-TOOL-RESULT-MARKER-1234567890 '; i=0; while [ $i -lt 500 ]; do printf 'qqqqqqqqqq'; i=$((i+1)); done"] } }
        ],
        usage: { prompt_tokens: 11600, completion_tokens: 20 }
      };
    }
    return { text: '依筆記停在這裡。' };
  };
  const { received, view, result } = await runWithMaterial(reply, FINGERPRINT_MATERIAL, { model: { contextWindow: 16_000, maxTokens: 1000 }, budget: { maxToolJobs: 20 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, unknown>[];
  expect(compactions).not.toBe('未發生');
  const nextRequest = Number(compactions[0]!.nextRequest);
  expect(nextRequest).toBeGreaterThan(1);
  const body = JSON.stringify(received[nextRequest - 1]!.body.messages);
  expect(body).toContain('重要結論：保留這條筆記');
  expect(body).toContain('以下依目前觀察到的技術特徵自動附上，未證實適用；僅為通用方法參考，不是題目事實。');
  expect(body).toContain('### web-cve-playbook/references/cve-js-node.md');
  expect(body).toContain('FINAL-TOOL-RESULT-MARKER-1234567890');
  expect(view.events.filter(event => event.type === 'tool.undelivered')).toEqual([]);
  expect(view.events.filter(event => event.type === 'memory.inject' && event.message === undefined)).toEqual([]);
  const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects).toHaveLength(1);
  expect(injects[0]!.message).toEqual(expect.any(String));
  const delivered = view.events.filter(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
  expect(delivered.length).toBeGreaterThanOrEqual(1);
});

it('名額滿後高 priority 指紋汰換最低者，trace 記下 replaced', async () => {
  const { view } = await runWithMaterial(request => {
    const done = calledTools(request).length;
    if (done === 0) return call('ctf_workspace_read', { path: 'materials/numbers.txt' });
    if (done === 1) return call('ctf_workspace_list', { path: 'materials' });
    if (done === 2) return call('ctf_workspace_list', { path: 'work' });
    if (done === 3) return call('ctf_job_run', { argv: ['sh', '-c', "printf 'Next-Action react-server-dom-webpack decodeReply'"] });
    return { text: '停止' };
  }, 'union select\njinja2 render_template_string\njwt.verify\n');

  const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects.map(event => [event.item, event.replaced])).toEqual([
    ['web-exploitation/references/template-and-expression.md', undefined],
    ['web-exploitation/references/injection-sql-nosql-cmd.md', undefined],
    ['web-exploitation/references/auth-jwt-and-access.md', undefined],
    ['web-cve-playbook/references/cve-js-node.md', 'web-exploitation/references/auth-jwt-and-access.md']
  ]);
  const projected = view.retrieval() as { item: string | null; replaced: string | null }[];
  expect(projected.find(entry => entry.item === 'web-cve-playbook/references/cve-js-node.md')?.replaced).toBe('web-exploitation/references/auth-jwt-and-access.md');
});

it('讀回含 /graphql label 的回查索引不觸發路由', async () => {
  const target = await startLocalTarget();
  temp.register(() => target.close());
  const web = join(temp.tempDir('skill-routing-web-'), 'web.json');
  await writeFile(web, JSON.stringify({ challenges: [{ id: 'web', target: { protocol: 'http', url: target.url } }] }));
  const { view } = await runWithMaterial(request => {
    const done = calledTools(request).length;
    if (done === 0) return call('ctf_http_request', { url: `${target.url}/graphql?token=query-value` });
    if (done === 1) return call('ctf_workspace_read', { path: 'work/.ctf-context.json' });
    return { text: '停止' };
  }, '', { profile: { challenges: web } });
  const saved = (view.tool('call_2_1').raw as { text: string }).text;
  expect(saved).toContain(`GET ${target.url}/graphql`);
  expect(saved).not.toContain('query-value');
  expect(view.events.filter(event => event.type === 'retrieval.defer' || (event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint'))).toEqual([]);
});
