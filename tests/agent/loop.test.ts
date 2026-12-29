import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ANSWER, solvingModel, unfinishedModel } from '../../fixtures/offline-task.js';
import { calledTools, lastResult } from '../../fixtures/scripted-model.js';
import { startLocalTarget } from '../../fixtures/local-target/src/server.js';
import { allFiles, call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 真實 launch()、Pi SDK、HTTP 串流與子行程；只有模型是假的，所以只證明工程鏈路。
const temp = useTempCleanup();

it('解出：完整迴圈、獨立驗證、可信提交，且只靠保存的資料就能還原每一步', async () => {
  const { result, received, view, state, dir } = await offlineRun(temp, solvingModel);
  expect(result).toMatchObject({ code: 0, status: 'completed' });
  expect(state.challenges).toEqual([{ challenge: 'offline-sum', outcome: 'solved', endReason: 'solved' }]);

  // 模型輸入：紀錄還原出來的主體與假模型實際收到的逐欄相同。
  expect(state.modelRequests).toBe(received.length);
  received.forEach(({ body }, i) => expect(view.request(i + 1).payload).toEqual(body));
  // 模型輸出。
  expect(view.response(1)).toMatchObject({ text: '先讀題面與材料。', reasoning: '先看題面與材料。', finishReason: 'toolUse', usage: { input: 101, output: 10 } });

  // 工具：觸發的請求、參數、原始結果，以及下一次請求裡模型真正看到的訊息。
  const jobs = view.events.filter(e => e.type === 'tool.start' && e.tool === 'ctf_job_run'), job = view.tool(String(jobs[0]!.toolCallId));
  expect(job).toMatchObject({ executed: true, exitCode: 0, timedOut: false, sourceComplete: true, processing: 'none', triggeredByRequest: 4, deliveredInRequest: 5 });
  expect(JSON.stringify(job.raw)).toContain(ANSWER);
  expect(job.delivered).toMatchObject({ role: 'tool', content: JSON.stringify(job.raw) });
  expect(received[4]!.body.messages.at(-1)).toEqual(job.delivered);

  // 記憶與檢索：區分寫入、沒有讀取、查無結果。
  expect(view.memory()).toMatchObject({ reads: '沒有執行讀取', injections: '未發生', writes: [{ note: 'note-1', citedInRequests: [] }] });
  const retrieval = view.retrieval() as { type: string; source: string; emptyReason: string | null; injectedContent: string | null }[];
  expect(retrieval.find(r => r.source === 'experience')).toMatchObject({ type: 'retrieval.search', results: [], emptyReason: expect.any(String) });
  expect(retrieval.find(r => r.source === 'skill')!.injectedContent).toContain('name: recon-investigation');

  // 交接：派出的文字就是子會話收到的任務；子會話的結論回到父會話的工具結果。
  const [handoff] = view.handoffs() as Record<string, any>[];
  expect(handoff).toMatchObject({ from: 'offline-sum-solver', to: 'offline-sum-verifier-1', status: 'completed', childFinalText: '候選可由包內材料重現。', childTextTruncated: false });
  expect(JSON.stringify(received[handoff!.childReceivedInRequest - 1]!.body.messages.at(-1))).toContain('驗證任務：offline-sum');
  expect(handoff!.parentReceived.content).toContain('候選可由包內材料重現。');

  expect(view.compactions()).toBe('未發生');
  expect(view.stop()).toMatchObject({ status: 'completed', challenges: [{ outcome: 'solved', endReason: 'solved' }] });

  // 回查索引只由 solver 建立；verifier 同樣讀檔、跑 job，但沒有索引。
  const indexes = allFiles(dir).filter(file => file.endsWith('.ctf-context.json'));
  expect(indexes).toEqual([join(dir, 'workspace/offline-sum/work/offline-sum-solver/.ctf-context.json')]);
  expect(JSON.parse(readFileSync(indexes[0]!, 'utf8'))).toMatchObject({
    readFiles: [{ path: 'materials/statement.md' }, { path: 'materials/numbers.txt' }], jobs: [{ label: 'sh', state: 'exited', exitCode: 0 }]
  });
});

it('未解出：失敗的 job 與模型的說明都保存，不會被記成成功', async () => {
  const { result, view, state, dir } = await offlineRun(temp, unfinishedModel);
  expect(result.status).toBe('completed');
  expect(state.challenges).toEqual([{ challenge: 'offline-sum', outcome: 'unsolved', endReason: 'agent_stopped' }]);
  const job = view.tool('call_1_1');
  expect(job).toMatchObject({ exitCode: 3, deliveredInRequest: 2 });
  expect(JSON.stringify(job.raw)).toContain('missing input');
  expect(view.stop().challenges[0]!.finalText).toContain('無法得出答案');
  expect(view.handoffs()).toBe('未發生');
  expect(JSON.parse(readFileSync(join(dir, 'evidence/completion-results.json'), 'utf8'))).toEqual([]);
});

it('模型自稱完成不算解出；裁判拒絕的答案也不算', async () => {
  const claims = await offlineRun(temp, () => ({ text: `已解出，答案是 ${ANSWER}` }));
  expect(claims.state.challenges[0].outcome).toBe('unsolved');
  const wrong = await offlineRun(temp, request => {
    const done = calledTools(request), json = (tool: string) => JSON.parse(lastResult(request, tool));
    if (!done.length) return call('ctf_workspace_write', { path: 'work/a.txt', content: 'sum=1' });
    if (!done.includes('ctf_artifact_publish')) return call('ctf_artifact_publish', { source: 'file', path: 'work/a.txt' });
    if (!done.includes('ctf_package_publish')) return call('ctf_package_publish', { candidate: { ref: json('ctf_artifact_publish').ref }, extraction: '猜的' });
    if (!done.includes('ctf_completion_request')) return call('ctf_completion_request', { version: json('ctf_package_publish').version });
    return { text: '答案被拒絕。' };
  });
  expect(wrong.view.tool('call_4_1').raw).toMatchObject({ solved: false, rejection: 'wrong_answer' });
  expect(wrong.state.challenges[0].outcome).toBe('unsolved');
});

it('壓縮：記下被摘要與保留的訊息、摘要內容、重新注入的筆記，以及壓縮後模型真正看到的上下文', async () => {
  const page = 'x'.repeat(9000);
  let turns = 0;
  const { view, received, result } = await offlineRun(temp, request => {
    if (!request.tools?.length) return { text: '摘要：材料已讀過。' };
    turns++;
    const usage = { prompt_tokens: Math.round(JSON.stringify(request.messages).length / 4), completion_tokens: 20 };
    if (turns === 1) return { ...call('ctf_note_write', { kind: 'fact', text: '重要結論：數字以空白分隔' }), usage };
    if (turns <= 8) return { ...call('ctf_job_run', { argv: ['sh', '-c', `printf '${page.slice(0, 1500)}'`] }, page.slice(0, 5000)), usage };
    return { text: '依 note-1 停在這裡。', usage };
  }, { model: { contextWindow: 16_000, maxTokens: 1000 }, budget: { maxToolJobs: 20 } });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  expect(compaction).toMatchObject({ status: 'completed', summary: expect.stringContaining('摘要：材料已讀過。') });
  expect(compaction!.summarized.length).toBeGreaterThan(0);
  const after = JSON.stringify(received[compaction!.nextRequest - 1]!.body.messages);
  expect(after).toContain('摘要：材料已讀過。');
  expect(view.request(compaction!.nextRequest).context).toMatchObject({ removed: expect.arrayContaining([expect.anything()]) });
  const summaryRequest = view.events.find(e => e.type === 'model.request' && e.kind === 'compaction')!;
  expect(summaryRequest.thinking).toBe('off');
  const { injections, writes } = view.memory() as { injections: { status: string; items: string[] }[]; writes: { citedInRequests: number[] }[] };
  expect(injections[0]).toMatchObject({ items: ['note-1'], status: expect.stringContaining('已注入') });
  expect(received.some(r => JSON.stringify(r.body.messages).includes('這是你自己寫的有效筆記'))).toBe(true);
  expect(writes[0]!.citedInRequests.length).toBeGreaterThan(0);
});

it('HTTP 只到授權來源；回應可固定成候選並由裁判接受', async () => {
  const target = await startLocalTarget();
  temp.register(() => target.close());
  const outside = await startLocalTarget();
  temp.register(() => outside.close());
  const profile = { challenges: 'web.json' };
  const { writeFile } = await import('node:fs/promises');
  const model = (request: Parameters<typeof calledTools>[0]) => {
    const done = calledTools(request), last = (tool: string) => JSON.parse(lastResult(request, tool));
    if (!done.length) return { toolCalls: [{ name: 'ctf_http_request', arguments: { url: `${outside.url}/` } }] };
    if (done.length === 1) return call('ctf_http_request', { url: `${target.url}/robots.txt` });
    if (done.length === 2) return call('ctf_http_request', { url: `${target.url}${/\/static\/\S+\.txt/.exec(last('ctf_http_request').bodyPreview ?? JSON.stringify(last('ctf_http_request')))![0]}` });
    if (done.length === 3) return call('ctf_artifact_publish', { source: 'http', resource: last('ctf_http_request').resource });
    if (done.length === 4) return call('ctf_package_publish', { candidate: { ref: last('ctf_artifact_publish').ref }, extraction: '整個回應本體' });
    return call('ctf_completion_request', { version: last('ctf_package_publish').version });
  };
  const web = join(temp.tempDir('web-list-'), 'web.json');
  await writeFile(web, JSON.stringify({ challenges: [{ id: 'web', target: { protocol: 'http', url: target.url } }] }));
  const { view, state } = await offlineRun(temp, model, { profile: { ...profile, challenges: web } }, {
    completionJudges: { web: { id: 'web', scope: 'web', timeoutMs: 5000, limits: { attempts: { kind: 'unlimited' } }, submit: async ({ intent, challenge, bytes }) =>
      bytes.toString() === target.flag ? { intent, challenge, status: 'accepted', completed: true } : { intent, challenge, status: 'rejected', completed: false, rejection: 'wrong_answer' } } }
  });
  expect(view.tool('call_1_1')).toMatchObject({ isError: true, processed: expect.stringContaining('denied') });
  expect(state.usage.httpHops).toBe(2);
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
});
