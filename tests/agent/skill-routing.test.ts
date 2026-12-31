import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launch } from '../../apps/launcher/src/launch.js';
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

it('注入遇壓縮且重注放不下整份 reference：壓縮後首批仍有筆記與本批工具結果，之後整份補送一次', async () => {
  let noteSent = false, finalSent = false, followUpSent = false, fillers = 0;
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
        return { ...call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', `printf 'filler-${fillers} ${'p'.repeat(400)}'`] }] }, 'filler reasoning '.repeat(300)), usage };
      }
      finalSent = true;
      return {
        toolCalls: [
          { name: 'ctf_workspace_read', arguments: { path: 'materials/numbers.txt' } },
          { name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['sh', '-c', "printf 'FINAL-TOOL-RESULT-MARKER-1234567890 '; i=0; while [ $i -lt 500 ]; do printf 'qqqqqqqqqq'; i=$((i+1)); done"] }] } }
        ],
        usage: { prompt_tokens: 11600, completion_tokens: 20 }
      };
    }
    // 壓縮後再一個正常用量的工具回合：turn_end 有餘量時補送 pending reference。
    if (!followUpSent) {
      followUpSent = true;
      return { ...call('ctf_workspace_list', { path: 'materials' }), usage: { prompt_tokens: 3000, completion_tokens: 20 } };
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
  expect(body).toContain('FINAL-TOOL-RESULT-MARKER-1234567890');
  // 2 KiB 的重注放不下整份參考：不送半份。
  expect(body).not.toContain('以下依目前觀察到的技術特徵自動附上');
  expect(body).not.toContain('### web-cve-playbook/references/cve-js-node.md');
  expect(view.events.filter(event => event.type === 'tool.undelivered')).toEqual([]);
  expect(view.events.filter(event => event.type === 'memory.inject' && event.message === undefined)).toEqual([]);
  const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
  expect(injects).toHaveLength(1);
  const delivered = view.events.filter(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
  expect(delivered).toHaveLength(1);
  expect(Number(delivered[0]!.request)).toBeGreaterThan(nextRequest);
  const reference = readFileSync(new URL('../../product/skills/web-cve-playbook/references/cve-js-node.md', import.meta.url), 'utf8');
  const request = received[Number(delivered[0]!.request) - 1]!.body.messages;
  expect(request.filter(message => JSON.stringify(message).includes('以下依目前觀察到的技術特徵自動附上'))).toHaveLength(1);
  expect(JSON.stringify(request)).toContain(JSON.stringify(reference).slice(1, -1));
});

it('新增三條規則：命中後各注入一份對應 reference，下一請求收到正文', async () => {
  const CALLBACK_PROFILE = { deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'local-listener' } } };
  const cases = [
    {
      ruleId: 'race-condition-exploit', item: 'web-exploitation/references/race-condition.md', heading: '# 競態條件檢驗與並發請求（Race Condition / TOCTOU）',
      material: '7 11 13 29 40\n# TOCTOU: race condition between balance check and coupon redeem\n', callback: false
    },
    {
      ruleId: 'jvm-file-write-exec', item: 'web-exploitation/references/file-write-to-exec.md', heading: '# 檔案寫入升級為程式碼執行（File Write → Code Execution）',
      material: '7 11 13 29 40\n# JarFile jar = new JarFile(path); URLClassLoader loader; NoClassDefFoundError after jar 覆寫\n', callback: false
    },
    {
      ruleId: 'callback-exfil-and-flag-enum', item: 'web-exploitation/references/post-rce-and-host-boundary.md', heading: '# Web 執行後的主機邊界與本機提權',
      material: '7 11 13 29 40\n', callback: true
    }
  ];
  for (const testCase of cases) {
    const { received, view } = await runWithMaterial(request => {
      if (!calledTools(request).length) {
        return testCase.callback ? call('ctf_callback_create', { protocol: 'http' }) : call('ctf_workspace_read', { path: 'materials/numbers.txt' });
      }
      return { text: '停止' };
    }, testCase.material, { budget: { maxContinuations: 0 }, ...(testCase.callback ? { profile: CALLBACK_PROFILE } : {}) });

    const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
    expect(injects, testCase.ruleId).toHaveLength(1);
    expect(injects[0]).toMatchObject({ source: 'skill', item: testCase.item, ruleId: testCase.ruleId, message: expect.any(String) });
    const sent = view.events.filter(event => event.type === 'message.sent' && event.message === injects[0]!.message);
    expect(sent, testCase.ruleId).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'skill-route' });
    const delivery = view.events.filter(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
    expect(delivery, testCase.ruleId).toHaveLength(1);
    expect(delivery[0]!.request).toBe(2);
    const body = JSON.stringify(received[1]!.body.messages);
    expect(body).toContain(`### ${testCase.item}`);
    expect(body).toContain(JSON.stringify(testCase.heading).slice(1, -1));
    // 路由結果不保存原始匹配片段。
    expect(JSON.stringify(injects[0])).not.toContain('TOCTOU');
  }
});

it('第二批兩條規則：命中後各注入一份對應 reference，下一請求收到正文', async () => {
  const cases = [
    {
      ruleId: 'auth-account-takeover', item: 'web-exploitation/references/auth-and-account-flows.md',
      heading: '# 認證流程、帳號復原與速率限制觀測（Auth & Account Flows）',
      material: '7 11 13 29 40\n# reset_token = issue_reset_token(user); failed_attempts += 1\n', snippet: 'reset_token'
    },
    {
      ruleId: 'business-logic-workflow', item: 'web-exploitation/references/business-logic-flaws.md',
      heading: '# 業務邏輯、工作流程狀態機與跨步不變量（Business Logic Flaws）',
      material: '7 11 13 29 40\n# if order_status != "paid" and current_step < 3: apply_coupon(cart, promo_code)\n', snippet: 'order_status'
    }
  ];
  for (const testCase of cases) {
    const { received, view } = await runWithMaterial(request => {
      if (!calledTools(request).length) return call('ctf_workspace_read', { path: 'materials/numbers.txt' });
      return { text: '停止' };
    }, testCase.material, { budget: { maxContinuations: 0 } });

    const injects = view.events.filter(event => event.type === 'retrieval.inject' && event.trigger === 'tool_fingerprint');
    expect(injects, testCase.ruleId).toHaveLength(1);
    expect(injects[0]).toMatchObject({ source: 'skill', item: testCase.item, ruleId: testCase.ruleId, message: expect.any(String) });
    const sent = view.events.filter(event => event.type === 'message.sent' && event.message === injects[0]!.message);
    expect(sent, testCase.ruleId).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'skill-route' });
    const delivery = view.events.filter(event => event.type === 'message.delivered' && event.message === injects[0]!.message);
    expect(delivery, testCase.ruleId).toHaveLength(1);
    expect(delivery[0]!.request).toBe(2);
    const body = JSON.stringify(received[1]!.body.messages);
    expect(body).toContain(`### ${testCase.item}`);
    expect(body).toContain(JSON.stringify(testCase.heading).slice(1, -1));
    // 路由結果不保存原始匹配片段。
    expect(JSON.stringify(injects[0])).not.toContain(testCase.snippet);
  }
});
