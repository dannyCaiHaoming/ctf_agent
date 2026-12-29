import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { computeCompactionSettings } from '../../apps/launcher/src/compaction.js';
import { RunContextIndex } from '../../apps/launcher/src/context-index.js';
import { solvingModel } from '../../fixtures/offline-task.js';
import { systemText, type ChatRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { call, offlineRun } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 真實 launch() 與 Pi 壓縮流程；只有模型是假的。以回覆裡的 usage 決定何時超過壓縮門檻。
const temp = useTempCleanup();

const SMALL = { contextWindow: 16_000, maxTokens: 1_000 };
const filler = (chars: number) => 'w'.repeat(chars);
const usage = (prompt: number) => ({ prompt_tokens: prompt, completion_tokens: 20 });
const isSummary = (request: ChatRequest) => !request.tools?.length;
const isCtfSummary = (request: ChatRequest) => isSummary(request) && systemText(request).includes('上下文摘要器');
const text = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : '';
const allText = (request: ChatRequest) => request.messages.map(m => text(m.content)).join('\n');

/** 一般回合依序取用 `turns`（用完後一律停止）；摘要請求交給 `summary`。 */
function script(turns: ScriptedReply[], summary: (request: ChatRequest, n: number) => ScriptedReply) {
  let turn = 0, summaries = 0;
  return (request: ChatRequest): ScriptedReply => isSummary(request) ? summary(request, ++summaries) : turns[turn++] ?? { text: '停止' };
}
/** 寫一個小檔的回合；附長文字讓切點之前有內容可摘要，不觸發重複提醒。 */
const work = (i: number, prompt?: number, chars = 8_000): ScriptedReply =>
  ({ ...call('ctf_workspace_write', { path: `work/f${i}.txt`, content: `${i}` }, filler(chars)), ...(prompt ? { usage: usage(prompt) } : {}) });

/** 壓縮後一定要回到上下文的任務事實。 */
const expectTask = (body: string) => {
  expect(body).toContain('以下是原任務與授權範圍');
  expect(body).toContain('授權目標：無，僅限離線材料');
  expect(body).toContain('提交：有裁判，剩餘次數 3');
  expect(body).toContain('答案格式為 sum=<總和>');
  expect(body.split('以下是原任務與授權範圍')[1]).not.toContain('剩餘共用預算');
};

async function challengeList(entry: Record<string, unknown>): Promise<string> {
  const directory = temp.tempDir('compaction-challenges-'), path = join(directory, 'challenges.json');
  await writeFile(join(directory, 'numbers.txt'), '1 2 3\n');
  await writeFile(path, JSON.stringify({ challenges: [{ id: 'offline-sum', title: '整數加總', materials: ['numbers.txt'], ...entry }] }));
  return path;
}

it('solver 的壓縮只送一次 CTF 摘要；下一次請求帶摘要、近期工具原文，並重注任務、筆記與回查索引', async () => {
  const turns: ScriptedReply[] = [
    call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK 材料是空白分隔的整數' }),
    call('skill', { name: 'recon-investigation' }),
    call('ctf_workspace_write', { path: 'work/solve.py', content: 'print(1)' }),
    call('ctf_artifact_publish', { source: 'file', path: 'work/solve.py' }),
    // 同一檔讀兩次觸發重複提醒；這則宿主訊息讓切點同時有較早對話與目前這一輪的前段。
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    work(9),
    { ...call('ctf_job_run', { argv: ['sh', '-c', 'printf RECENT-TOOL-OUTPUT'] }, filler(8_000)), usage: usage(15_000) }
  ];
  const { view, received, result, state } = await offlineRun(temp, script(turns, () => ({ text: '## Confirmed Facts\nCTF-SUMMARY-MARK' })),
    { model: SMALL, budget: { requireVerification: true } });
  expect(result.status).toBe('completed');

  const [compaction, ...rest] = view.compactions() as Record<string, any>[];
  expect(rest).toEqual([]);
  expect(compaction).toMatchObject({ status: 'completed', source: 'custom', summary: '## Confirmed Facts\nCTF-SUMMARY-MARK' });
  expect(compaction).not.toHaveProperty('fallbackReason');
  // 自訂摘要成功時 Pi 不再另外摘要，即使切點同時有較早對話與目前這一輪的前段。
  const summaries = received.filter(r => isSummary(r.body));
  expect(summaries).toHaveLength(1);
  expect(view.events.filter(e => e.type === 'model.request' && e.kind === 'compaction').map(e => e.thinking)).toEqual(['off']);

  const summaryPrompt = text(summaries[0]!.body.messages.at(-1)!.content);
  const publishedRef = (view.tool('call_4_1').raw as { ref: string }).ref;
  for (const expected of ['## Task, Scope & Constraints', '## Next Discriminating Experiment', '<task>', '授權目標：無，僅限離線材料', 'callback：',
    '提交：有裁判，剩餘次數 3；提交前必須先通過獨立驗證', '答案格式為 sum=<總和>', '<host-state>', 'NOTE-MARK', '- materials/numbers.txt（',
    'recon-investigation/SKILL.md', '- work/solve.py', '[tool=ctf_workspace_write id=call_3_1]', '<earlier-conversation>', '<current-turn-prefix>']) expect(summaryPrompt).toContain(expected);
  expect(summaryPrompt).toContain(`- ${publishedRef}（published/`);
  // 首則任務訊息本身在待摘要的對話裡帶著預算行；宿主重組的任務區塊不帶（預算另有自己的重注）。
  expect(summaryPrompt.slice(0, summaryPrompt.indexOf('</task>'))).not.toContain('剩餘共用預算');

  const next = received[compaction!.nextRequest - 1]!.body, body = allText(next);
  expect(body).toContain('CTF-SUMMARY-MARK');
  expect(next.messages.filter(m => m.role === 'tool').map(m => text(m.content)).join('\n')).toContain('RECENT-TOOL-OUTPUT');
  expectTask(body);
  expect(body).toContain('提交前必須先通過獨立驗證');
  expect(body).toContain('這是你自己寫的有效筆記');
  expect(body).toContain('NOTE-MARK');
  // 回查索引：讀過與寫過的檔案、job、publication、已載入 Skill 與完整索引位置；Skill 不另列第二份。
  const jobId = (view.tool('call_8_1').raw as { job: string }).job;
  for (const expected of ['- materials/numbers.txt（', '- work/solve.py', `- ${jobId} sh（exited，exit 0）`, `- ${publishedRef}（published/`,
    'recon-investigation/SKILL.md', '完整索引：work/.ctf-context.json']) expect(body).toContain(expected);
  expect(body.split('recon-investigation/SKILL.md')).toHaveLength(2);
  expect(state.usage.modelCalls).toBe(received.length);
});

it('第二次壓縮帶上先前摘要；超過 4096 tokens 的長摘要照樣接受，輸出上限不被壓回 4096', async () => {
  const turns = [work(1, undefined, 20_000), work(2, undefined, 20_000), work(3, undefined, 20_000), work(4, undefined, 20_000), work(5, 55_000, 20_000),
    work(6, undefined, 20_000), work(7, undefined, 20_000), work(8, undefined, 20_000), work(9, undefined, 20_000), work(10, 55_000, 20_000)];
  const long = `SUMMARY-ONE ${'s'.repeat(20_000)}`;
  const { view, received, result } = await offlineRun(temp, script(turns, (_, n) => ({ text: n === 1 ? long : 'SUMMARY-TWO' })),
    { model: { contextWindow: 64_000, maxTokens: 20_000 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => [c.status, c.source])).toEqual([['completed', 'custom'], ['completed', 'custom']]);
  const summaries = received.filter(r => isSummary(r.body));
  expect(summaries.every(r => isCtfSummary(r.body))).toBe(true);
  expect(Number(summaries[0]!.body.max_tokens)).toBeGreaterThan(4_096);
  expect(text(summaries[0]!.body.messages.at(-1)!.content)).not.toContain('<previous-summary>\n');
  const second = text(summaries[1]!.body.messages.at(-1)!.content);
  expect(second).toContain('<previous-summary>\nSUMMARY-ONE ssss');
  expect(second).toContain('增量更新');
});

it.each<[string, ScriptedReply]>([
  ['error', { status: 500 }],
  ['empty', { text: '' }],
  ['length', { text: 'partial', finishReason: 'length' }],
  ['tool_call', { toolCalls: [{ name: 'ctf_job_run', arguments: { argv: ['true'] } }] }]
])('自訂摘要 %s 時退回 Pi 預設摘要，任務照樣重注', async (reason, failure) => {
  const { view, received, result } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], request => isCtfSummary(request) ? failure : { text: 'DEFAULT-SUMMARY' }),
    { model: SMALL });
  expect(result.status).toBe('completed');
  const summaries = received.filter(r => isSummary(r.body));
  // 沒有先前歷史的 split turn：Pi 預設摘要只需一次請求。
  expect(summaries.map(r => isCtfSummary(r.body))).toEqual([true, false]);
  expect(systemText(summaries[1]!.body)).toContain('context summarization assistant');
  const [compaction] = view.compactions() as Record<string, any>[];
  expect(compaction).toMatchObject({ status: 'completed', source: 'fallback', fallbackReason: reason, summary: expect.stringContaining('DEFAULT-SUMMARY') });
  expect(view.events.filter(e => e.type === 'agent.hook_error')).toEqual([expect.objectContaining({ hook: 'compaction.custom', error: expect.stringContaining(reason) })]);
  expectTask(allText(received[compaction!.nextRequest - 1]!.body));
});

it('ctx.modelRegistry.complete 拋錯時記 exception 並退回預設摘要', async () => {
  const complete = vi.spyOn(ModelRuntime.prototype, 'complete').mockRejectedValueOnce(new Error('synthetic summary failure'));
  temp.register(() => complete.mockRestore());
  const { view, received, result } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], () => ({ text: 'DEFAULT-SUMMARY' })), { model: SMALL });
  expect(result.status).toBe('completed');
  expect(received.filter(r => isSummary(r.body))).toHaveLength(1);
  expect((view.compactions() as Record<string, any>[])[0]).toMatchObject({ status: 'completed', source: 'fallback', fallbackReason: 'exception' });
  expect(view.events.find(e => e.type === 'agent.hook_error')).toMatchObject({ hook: 'compaction.custom', error: 'synthetic summary failure' });
});

it('成功會重置失敗計數；連續兩次失敗後該會話直接用預設摘要', async () => {
  const turns = [work(1), work(2), work(3), work(4, 15_000), work(5), work(6, 15_000), work(7), work(8, 15_000), work(9), work(10, 15_000), work(11), work(12, 15_000)];
  let custom = 0, defaults = 0;
  const { view, received, result } = await offlineRun(temp, script(turns, request => {
    if (!isCtfSummary(request)) return { text: `DEFAULT-${++defaults}` };
    return ++custom === 2 ? { text: 'CTF-TWO' } : { status: 500 };
  }), { model: SMALL, budget: { maxSteps: 60, maxProviderRetries: 0 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => c.source)).toEqual(['fallback', 'custom', 'fallback', 'fallback', 'default']);
  expect(compactions.map(c => c.fallbackReason)).toEqual(['error', undefined, 'error', 'error', undefined]);
  // 第一次沒有先前歷史（預設摘要 1 次請求）；之後有歷史且切在一輪中間，預設摘要是歷史＋前段共 2 次。
  const order = received.filter(r => isSummary(r.body)).map(r => isCtfSummary(r.body) ? 'ctf' : 'pi');
  expect(order).toEqual(['ctf', 'pi', 'ctf', 'ctf', 'pi', 'pi', 'ctf', 'pi', 'pi', 'pi', 'pi']);
});

it.each([0, 1])('自訂與預設摘要都失敗時不無限重試（maxProviderRetries %i）', async retries => {
  const { view, received, result } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], () => ({ status: 500 })),
    { model: SMALL, budget: { maxProviderRetries: retries } });
  expect(result.status).toBe('completed');
  // 自訂摘要一次；預設摘要一次，加上設定的重試次數。
  expect(received.filter(r => isSummary(r.body)).map(r => isCtfSummary(r.body))).toEqual([true, ...Array.from({ length: 1 + retries }, () => false)]);
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'failed', source: 'fallback', fallbackReason: 'error' })]);
});

it('摘要時共用預算用完：取消壓縮、不退回預設摘要', async () => {
  const { view, received, result, state } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], () => ({ text: 'never sent' })),
    { model: SMALL, budget: { maxSteps: 4 } });
  expect(result.status).toBe('budget_exceeded');
  expect(received).toHaveLength(4);
  expect(state.usage.modelCalls).toBe(4);
  expect(view.events.filter(e => e.type === 'model.response' && e.kind === 'compaction')).toEqual([expect.objectContaining({ sent: false })]);
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'cancelled', source: 'custom', cancelReason: 'budget_exceeded' })]);
});

it.each<[string, 'user' | 'deadline', string]>([
  ['使用者停止', 'user', 'cancelled'],
  ['時間到', 'deadline', 'deadline_exceeded']
])('摘要途中%s：取消壓縮、不再送任何請求', async (_, how, status) => {
  const controller = new AbortController();
  const { view, received, result } = await offlineRun(temp,
    script([work(1), work(2), work(3), work(4, 15_000)], () => { if (how === 'user') controller.abort(); return { hang: true }; }),
    { model: SMALL, ...(how === 'deadline' ? { budget: { wallClockMs: 4_000 } } : {}) }, { signal: controller.signal });
  expect(result.status).toBe(status);
  expect(received).toHaveLength(5);
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'cancelled', source: 'custom', cancelReason: 'aborted' })]);
});

it('先前摘要放不進摘要請求時以 input_budget 退回預設摘要', async () => {
  const turns = [work(1), work(2), work(3), work(4, 15_000), work(5), work(6, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, request => ({ text: isCtfSummary(request) ? `BIG ${'b'.repeat(30_000)}` : 'DEFAULT-SUMMARY' })),
    { model: SMALL });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => [c.source, c.fallbackReason])).toEqual([['custom', undefined], ['fallback', 'input_budget']]);
  expect(received.filter(r => isCtfSummary(r.body))).toHaveLength(1);
  expectTask(allText(received[compactions[1]!.nextRequest - 1]!.body));
});

it('其他宿主區段拋錯時，任務仍進摘要輸入與壓縮後重注', async () => {
  const snapshot = vi.spyOn(RunContextIndex.prototype, 'snapshot').mockImplementation(() => { throw new Error('index failure'); });
  temp.register(() => snapshot.mockRestore());
  const turns = [call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }), work(1), work(2), work(3), work(4, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })), { model: SMALL });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  expect(compaction).toMatchObject({ status: 'completed', source: 'custom' });
  expect(text(received.find(r => isSummary(r.body))!.body.messages.at(-1)!.content)).toContain('授權目標：無，僅限離線材料');
  const body = allText(received[compaction!.nextRequest - 1]!.body);
  expectTask(body);
  expect(body).toContain('NOTE-MARK');
  expect(view.events.filter(e => e.type === 'retrieval.error').map(e => e.stage)).toEqual(['compaction.index', 'compaction.index']);
});

it.each([
  ['沒有題面', {}],
  ['題面超過 8 KiB', { statement: `答案格式為 sum=<總和>。${'z'.repeat(20_000)}` }]
])('%s：任務照樣重注', async (_, entry) => {
  const { view, received, result } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], () => ({ text: 'CTF-SUMMARY' })),
    { model: SMALL, profile: { challenges: await challengeList(entry) } });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const body = allText(received[compaction!.nextRequest - 1]!.body);
  expect(body).toContain('以下是原任務與授權範圍');
  expect(body).toContain('授權目標：無，僅限離線材料');
  expect(body).toContain('提交：有裁判，剩餘次數 3');
  if ('statement' in entry) {
    expect(body).toContain(`[statement truncated; total ${Buffer.byteLength(entry.statement)} bytes; read materials/statement.md]`);
    expect(body).not.toContain('z'.repeat(8_192));
  } else expect(body).not.toContain('題面原文');
});

it('verifier 的壓縮用 Pi 預設摘要，不帶 CTF 模板或宿主快照，也不重注', async () => {
  let turns = 0;
  const { view, received, result } = await offlineRun(temp, request => {
    if (isSummary(request)) return { text: 'VERIFIER-SUMMARY' };
    if (!systemText(request).includes('角色：verifier')) return solvingModel(request);
    turns++;
    if (turns <= 4) return { ...work(turns), ...(turns === 4 ? { usage: usage(15_000) } : {}) };
    if (turns === 5) return call('ctf_verification_report', { judgment: 'inconclusive', mode: 'unable', rationale: 'offline', sourceFlow: 'offline' });
    return { text: '回報完畢。' };
  }, { model: SMALL });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => [c.session, c.status, c.source])).toEqual([['offline-sum-verifier-1', 'completed', 'default']]);
  const summaries = received.filter(r => isSummary(r.body));
  expect(summaries.length).toBeGreaterThan(0);
  for (const { body } of summaries) {
    expect(isCtfSummary(body)).toBe(false);
    expect(allText(body)).not.toContain('<host-state>');
    expect(allText(body)).not.toContain('## Task, Scope & Constraints');
  }
  expect(view.events.filter(e => ['memory.inject', 'exploration.inject', 'retrieval.inject'].includes(e.type) && e.role === 'verifier')).toEqual([]);
  expect(allText(received[compactions[0]!.nextRequest - 1]!.body)).not.toContain('以下是原任務與授權範圍');
});

it.each([[32_000, 24_000], [64_000, 51_712], [128_000, 108_800]])('視窗 %i：低於門檻 %i 不壓縮且保有輸出空間，超過才壓縮', async (window, threshold) => {
  const { reserveTokens } = computeCompactionSettings(window);
  expect(window - reserveTokens).toBe(threshold);
  const turns = [work(1, threshold - 500, 40_000), work(2, undefined, 40_000), work(3, threshold + 500, 40_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })),
    { model: { contextWindow: window, maxTokens: 32_000 }, budget: { maxObservableTokens: 1_000_000 } });
  expect(result.status).toBe('completed');
  // 緊貼門檻的正常回合：Pi 依剩餘視窗收緊上限，仍至少留下 reserve 扣掉 4096 安全量的輸出空間。
  expect(isSummary(received[1]!.body)).toBe(false);
  expect(Number(received[1]!.body.max_tokens)).toBeGreaterThanOrEqual(reserveTokens - 4_096);
  expect(received.findIndex(r => isSummary(r.body))).toBe(3);
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'completed', source: 'custom' })]);
});

it('摘要回應裡的 tool call 不算本次回覆的工具呼叫，不會多送一次續行', async () => {
  const turns = [work(1), work(2), work(3), { text: '第一次停下。' }, { text: '仍然停下。', usage: usage(15_000) }];
  const { view, result } = await offlineRun(temp, script(turns, request => isCtfSummary(request) ? { toolCalls: [{ name: 'ctf_job_run', arguments: { argv: ['true'] } }] } : { text: 'DEFAULT-SUMMARY' }),
    { model: SMALL, budget: { maxContinuations: 3 } });
  expect(result.status).toBe('completed');
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'completed', source: 'fallback', fallbackReason: 'tool_call' })]);
  expect(view.events.find(e => e.type === 'challenge.end')).toMatchObject({ endReason: 'agent_stopped', continuations: 1 });
});

it('回查索引落盤失敗只記一次 retrieval.error，不中止 run', async () => {
  // job 先佔住索引檔名，之後每批落盤都失敗。
  const { view, result } = await offlineRun(temp, script([
    call('ctf_job_run', { argv: ['mkdir', '.ctf-context.json'] }),
    call('ctf_workspace_read', { path: 'materials/numbers.txt' })
  ], () => ({ text: 'unused' })));
  expect(result.status).toBe('completed');
  expect(view.events.filter(e => e.type === 'retrieval.error').map(e => e.stage)).toEqual(['context_index.flush']);
});
