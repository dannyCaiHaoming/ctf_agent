import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { computeCompactionSettings, reinjectBudget } from '../../apps/launcher/src/compaction.js';
import { ExplorationLedger } from '../../apps/launcher/src/exploration.js';
import { startLocalTarget } from '../../fixtures/local-target/src/server.js';
import { solvingModel } from '../../fixtures/offline-task.js';
import { lastResult, systemText, type ChatRequest, type ReceivedRequest, type ScriptedReply } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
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
const candidates = (count: number) => Array.from({ length: count }, (_, i) => ({ action: `action-${i}`, expected_signal: `signal-${i}`, cost: 'low', risk: 'none' }));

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

async function challengeList(entry: Record<string, unknown>, numbers = '1 2 3\n'): Promise<string> {
  const directory = temp.tempDir('compaction-challenges-'), path = join(directory, 'challenges.json');
  for (const name of (entry.materials as string[] | undefined) ?? ['numbers.txt']) await writeFile(join(directory, name), numbers);
  await writeFile(path, JSON.stringify({ challenges: [{ id: 'offline-sum', title: '整數加總', materials: ['numbers.txt'], ...entry }] }));
  return path;
}

it('solver 的壓縮只送一次 CTF 摘要；下一次請求帶摘要、近期工具原文，並重注任務、筆記與探索', async () => {
  const turns: ScriptedReply[] = [
    call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK 材料是空白分隔的整數' }),
    call('ctf_exploration_plan', { goal: 'EXPLORE-GOAL', candidates: candidates(3), chosen_index: 0, rationale: 'smallest' }),
    call('ctf_exploration_result', { id: 'exp-1', outcome: 'refuted', summary: 'EXPLORE-REFUTED' }),
    call('skill', { name: 'recon-investigation' }),
    call('ctf_workspace_write', { path: 'work/solve.py', content: 'print(1)' }),
    call('ctf_artifact_publish', { source: 'file', path: 'work/solve.py' }),
    // 同一檔讀兩次觸發重複提醒；這則宿主訊息讓切點同時有較早對話與目前這一輪的前段。
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    work(9),
    { ...call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', 'printf RECENT-TOOL-OUTPUT'] }] }, filler(8_000)), usage: usage(15_000) }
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
  for (const expected of ['## Task, Scope & Constraints', '## Next Discriminating Experiment', '<task>', '授權目標：無，僅限離線材料', 'callback：',
    '提交：有裁判，剩餘次數 3；提交前必須先通過獨立驗證', '答案格式為 sum=<總和>', '<host-state>', 'NOTE-MARK', '- exp-1 [refuted] EXPLORE-GOAL',
    'recon-investigation/SKILL.md', '- work/solve.py', '<earlier-conversation>', '<current-turn-prefix>']) expect(summaryPrompt).toContain(expected);
  expect(summaryPrompt).toContain(`- ${(view.tool('call_6_1').raw as { ref: string }).ref}（published/`);
  // 首則任務訊息本身在待摘要的對話裡帶著預算行；宿主重組的任務區塊不帶（預算另有自己的重注）。
  expect(summaryPrompt.slice(0, summaryPrompt.indexOf('</task>'))).not.toContain('剩餘共用預算');

  const next = received[compaction!.nextRequest - 1]!.body, body = allText(next);
  expect(body).toContain('CTF-SUMMARY-MARK');
  expect(next.messages.filter(m => m.role === 'tool').map(m => text(m.content)).join('\n')).toContain('RECENT-TOOL-OUTPUT');
  expectTask(body);
  expect(body).toContain('提交前必須先通過獨立驗證');
  expect(body).toContain('這是你自己寫的有效筆記');
  expect(body).toContain('NOTE-MARK');
  expect(body).toContain('exp-1 [refuted] EXPLORE-GOAL');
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

  // 生命週期：序號遞增、摘要用量等於那次摘要回應回報的值、只有第二次有距上次壓縮的時間。
  const starts = view.events.filter(e => e.type === 'compaction.start'), ends = view.events.filter(e => e.type === 'compaction.end');
  expect([starts.map(e => e.cycle), ends.map(e => [e.cycle, e.summaryRequests])]).toEqual([[1, 2], [[1, 1], [2, 1]]]);
  expect(ends.map(e => e.tokensBefore)).toEqual(starts.map(e => e.tokensBefore));
  expect(ends.map(e => e.summaryUsage)).toEqual(view.events.filter(e => e.type === 'model.response' && e.kind === 'compaction').map(e => e.usage));
  expect(ends.map(e => [typeof e.durationMs, e.sincePrevCompactionMs === null])).toEqual([['number', true], ['number', false]]);
  expect(ends[1]!.sincePrevCompactionMs).toEqual(expect.any(Number));
  // aftermath 以 session+cycle 配對；第二次壓縮後沒有工具批次，保持 null。
  expect((view.compactions() as Record<string, any>[]).map(c => [c.cycle, c.aftermath?.actionCategory ?? null])).toEqual([[1, 'experiment'], [2, null]]);
  expect(view.timeline().join('\n')).toContain('壓縮後首批工具 cycle 1：experiment（ctf_workspace_write）');
});

it.each<[string, ScriptedReply]>([
  ['error', { status: 500 }],
  ['empty', { text: '' }],
  ['length', { text: 'partial', finishReason: 'length' }],
  ['tool_call', { toolCalls: [{ name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['true'] }] } }] }]
])('自訂摘要 %s 時退回 Pi 預設摘要，任務照樣重注', async (reason, failure) => {
  const { view, received, result } = await offlineRun(temp, script([work(1), work(2), work(3), work(4, 15_000)], request => isCtfSummary(request) ? failure : { text: 'DEFAULT-SUMMARY' }),
    { model: SMALL });
  expect(result.status).toBe('completed');
  const summaries = received.filter(r => isSummary(r.body));
  // length 會當次重試一次自訂摘要（2 次 CTF）再退回預設；其他失敗直接退回。
  expect(summaries.map(r => isCtfSummary(r.body))).toEqual(reason === 'length' ? [true, true, false] : [true, false]);
  expect(systemText(summaries.at(-1)!.body)).toContain('context summarization assistant');
  const [compaction] = view.compactions() as Record<string, any>[];
  expect(compaction).toMatchObject({ status: 'completed', source: 'fallback', fallbackReason: reason, summary: expect.stringContaining('DEFAULT-SUMMARY') });
  expect(view.events.filter(e => e.type === 'agent.hook_error')).toEqual([expect.objectContaining({ hook: 'compaction.custom', error: expect.stringContaining(reason) })]);
  expectTask(allText(received[compaction!.nextRequest - 1]!.body));

  // 自訂與預設摘要算在同一個生命週期；任一請求缺用量（500）就整筆 unavailable，否則各次相加。
  const end = view.events.find(e => e.type === 'compaction.end')!;
  const reported = view.events.filter(e => e.type === 'model.response' && e.kind === 'compaction').map(e => e.usage as 'unavailable' | { input: number; output: number });
  expect(end).toMatchObject({ cycle: 1, summaryRequests: reason === 'length' ? 3 : 2 });
  if (reason === 'error') expect(end.summaryUsage).toBe('unavailable');
  else {
    const usable = reported.filter((u): u is { input: number; output: number } => typeof u === 'object');
    expect(end.summaryUsage).toMatchObject({ input: usable.reduce((sum, u) => sum + u.input, 0), output: usable.reduce((sum, u) => sum + u.output, 0) });
  }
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

it('成功會重置失敗計數；連續兩次非 length 失敗後每 2 個 cycle 再試自訂摘要', async () => {
  const turns = [work(1), work(2), work(3), work(4, 15_000), work(5), work(6, 15_000), work(7), work(8, 15_000), work(9), work(10, 15_000), work(11), work(12, 15_000), work(13), work(14, 15_000)];
  let custom = 0, defaults = 0;
  const { view, received, result } = await offlineRun(temp, script(turns, request => {
    if (!isCtfSummary(request)) return { text: `DEFAULT-${++defaults}` };
    return ++custom === 2 ? { text: 'CTF-TWO' } : { status: 500 };
  }), { model: SMALL, budget: { maxSteps: 60, maxProviderRetries: 0 } });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => c.source)).toEqual(['fallback', 'custom', 'fallback', 'fallback', 'default', 'fallback']);
  expect(compactions.map(c => c.fallbackReason)).toEqual(['error', undefined, 'error', 'error', undefined, 'error']);
  // 第一次沒有先前歷史（預設摘要 1 次請求）；之後有歷史且切在一輪中間，預設摘要是歷史＋前段共 2 次。
  const order = received.filter(r => isSummary(r.body)).map(r => isCtfSummary(r.body) ? 'ctf' : 'pi');
  expect(order).toEqual(['ctf', 'pi', 'ctf', 'ctf', 'pi', 'pi', 'ctf', 'pi', 'pi', 'pi', 'pi', 'ctf', 'pi', 'pi']);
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
  expect(view.events.find(e => e.type === 'compaction.end')).toMatchObject({ cycle: 1, summaryRequests: 0, summaryUsage: null, durationMs: expect.any(Number) });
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
  expect(view.events.find(e => e.type === 'compaction.end')).toMatchObject({ cycle: 1, summaryRequests: 1, summaryUsage: 'unavailable' });
});

it('先前摘要放不進摘要請求時以 input_budget 退回預設摘要', async () => {
  const turns = [work(1), work(2), work(3), work(4, 15_000), work(5), work(6, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, request => ({ text: isCtfSummary(request) ? `BIG ${'b'.repeat(60_000)}` : 'DEFAULT-SUMMARY' })),
    { model: SMALL });
  expect(result.status).toBe('completed');
  const compactions = view.compactions() as Record<string, any>[];
  expect(compactions.map(c => [c.source, c.fallbackReason])).toEqual([['custom', undefined], ['fallback', 'input_budget']]);
  expect(received.filter(r => isCtfSummary(r.body))).toHaveLength(1);
  expectTask(allText(received[compactions[1]!.nextRequest - 1]!.body));
});

it('其他宿主區段拋錯時，任務仍進摘要輸入與壓縮後重注', async () => {
  const active = vi.spyOn(ExplorationLedger.prototype, 'active').mockImplementation(() => { throw new Error('ledger failure'); });
  temp.register(() => active.mockRestore());
  const turns = [call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }), work(1), work(2), work(3), work(4, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })), { model: SMALL });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  expect(compaction).toMatchObject({ status: 'completed', source: 'custom' });
  expect(text(received.find(r => isSummary(r.body))!.body.messages.at(-1)!.content)).toContain('授權目標：無，僅限離線材料');
  const body = allText(received[compaction!.nextRequest - 1]!.body);
  expectTask(body);
  expect(body).toContain('NOTE-MARK');
  expect(view.events.filter(e => e.type === 'retrieval.error').map(e => e.stage)).toEqual(['compaction.exploration', 'compaction.exploration']);
});

it.each([
  ['沒有題面', {}],
  ['題面超過重注上限', { statement: `答案格式為 sum=<總和>。${'z'.repeat(2_000)}` }],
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
  expect(Buffer.byteLength(mergedReinject(received, compaction!.nextRequest))).toBeLessThanOrEqual(2 * 1024);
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
  // 壓縮後 verifier 仍呼叫工具，但不記 aftermath、不帶續做原則。
  expect(view.events.filter(e => e.type === 'compaction.aftermath')).toEqual([]);
  expect(view.events.find(e => e.type === 'compaction.end')).toMatchObject({ session: 'offline-sum-verifier-1', cycle: 1 });
  for (const { body } of received) if (systemText(body).includes('角色：verifier')) expect(allText(body)).not.toContain('續做原則');
});

it('壓縮後依序重注任務、筆記（最新 next 置頂）、探索、續做原則，不帶已讀清單', async () => {
  const turns = [
    call('ctf_note_write', { kind: 'next', text: 'NEXT-OLD 讀材料' }),
    call('ctf_note_write', { kind: 'fact', text: 'FACT-MARK', evidence: ['call_1_1'] }),
    call('ctf_note_write', { kind: 'hypothesis', text: 'HYPO-MARK' }),
    call('ctf_note_write', { kind: 'next', text: 'NEXT-NEW 跑加總' }),
    call('ctf_exploration_plan', { goal: 'EXPLORE-GOAL', candidates: candidates(3), chosen_index: 0, rationale: 'smallest' }),
    call('ctf_exploration_result', { id: 'exp-1', outcome: 'inconclusive', summary: 'not yet', evidence: ['call_5_1'] }),
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', 'printf JOB-OUTPUT'] }] }, filler(8_000)),
    { ...work(9), usage: usage(15_000) }
  ];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })), { model: SMALL });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const merged = received[compaction!.nextRequest - 1]!.body.messages.map(m => text(m.content)).find(body => body.includes('以下是原任務與授權範圍'))!;
  const order = ['以下是原任務與授權範圍', '這是你自己寫的有效筆記', '[next] NEXT-NEW', '[hypothesis] HYPO-MARK', '[fact]（證據：call_1_1） FACT-MARK', '[next] NEXT-OLD',
    '以下是仍有效的探索紀錄', 'exp-1 [inconclusive]（證據：call_5_1） EXPLORE-GOAL', '續做原則：'];
  const at = order.map(mark => merged.indexOf(mark));
  expect(at.every(index => index >= 0), JSON.stringify(at)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  // 不附已讀檔案、job 清單或工具原文。
  const job = view.events.find(e => e.type === 'tool.end' && e.tool === 'ctf_job_run')!.raw as { job: string };
  for (const absent of ['materials/numbers.txt', job.job, 'JOB-OUTPUT']) expect(merged).not.toContain(absent);
  expect(view.events.find(e => e.type === 'memory.inject')).toMatchObject({ items: ['note-4', 'note-3', 'note-2', 'note-1'] });
});

/** 前三回合寫檔、第四回合超過 16k 視窗的門檻；`after` 是壓縮後的回合。 */
const compactThen = (...after: ScriptedReply[]) => [work(1), work(2), work(3), work(4, 15_000), ...after];
const afterRun = (turns: ScriptedReply[]) => offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })), { model: SMALL });
const aftermaths = (view: RunView) => view.events.filter(e => e.type === 'compaction.aftermath');
const read = () => call('ctf_workspace_read', { path: 'materials/numbers.txt' });

it.each<[string, ScriptedReply, string, string]>([
  ['讀取', read(), 'read', 'ctf_workspace_read'],
  ['實驗', call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', 'printf after'] }] }), 'experiment', 'ctf_job_run'],
  ['提交前發布', call('ctf_artifact_publish', { source: 'file', path: 'work/f1.txt' }), 'submit', 'ctf_artifact_publish'],
  ['更新狀態', call('ctf_note_write', { kind: 'next', text: '跑下一個實驗' }), 'state_update', 'ctf_note_write']
])('壓縮後第一批工具記一次 aftermath（%s）', async (_, first, category, tool) => {
  const { view, result } = await afterRun(compactThen(first, work(6)));
  expect(result.status).toBe('completed');
  const start = view.events.find(e => e.type === 'compaction.start')!;
  expect(aftermaths(view)).toEqual([expect.objectContaining({
    session: 'offline-sum-solver', role: 'solver', cycle: 1, tokensBefore: start.tokensBefore, observedTokens: expect.any(Number), firstTools: [tool],
    actionCategory: category, crossedCompactionDuplicates: 0, sinceCompactionMs: expect.any(Number), sincePrevCompactionMs: null
  })]);
  expect((view.compactions() as Record<string, any>[])[0]!.aftermath).toMatchObject({ actionCategory: category, firstTools: [tool], crossedCompactionDuplicates: 0 });
});

it('全無效呼叫的批次也記 aftermath（工具名取自 toolResults），之後的批次不再記', async () => {
  const invalid = { toolCalls: [{ name: 'ctf_missing_tool', arguments: {} }, { name: 'ctf_job_run', arguments: {} }] };
  const { view, result } = await afterRun(compactThen(invalid, read()));
  expect(result.status).toBe('completed');
  expect(view.events.filter(e => e.type === 'tool.end' && e.tool === 'ctf_job_run')).toEqual([expect.objectContaining({ executed: false, isError: true })]);
  expect(aftermaths(view)).toEqual([expect.objectContaining({ firstTools: ['ctf_missing_tool', 'ctf_job_run'], actionCategory: 'experiment', crossedCompactionDuplicates: null })]);
});

it('供應商沒回報用量時 observedTokens 記 unavailable', async () => {
  const { view, result } = await afterRun(compactThen({ ...read(), usage: null }));
  expect(result.status).toBe('completed');
  expect(aftermaths(view)).toEqual([expect.objectContaining({ observedTokens: 'unavailable', actionCategory: 'read' })]);
});

it('壓縮後重做相同操作：aftermath 記下跨壓縮重複數', async () => {
  const job = () => call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', 'printf same'] }] });
  const { view, result } = await afterRun([work(1), work(2), work(3), { ...job(), text: filler(8_000), usage: usage(15_000) }, job()]);
  expect(result.status).toBe('completed');
  expect(view.events.filter(e => e.type === 'exploration.duplicate')).toEqual([expect.objectContaining({ compaction: true })]);
  expect(aftermaths(view)).toEqual([expect.objectContaining({ actionCategory: 'experiment', crossedCompactionDuplicates: 1 })]);
});

it('壓縮後第一批就是解題提交：記 submit，重複數為未知', async () => {
  let version = '', step = 0;
  const json = (request: ChatRequest, tool: string) => JSON.parse(lastResult(request, tool)) as Record<string, string>;
  const steps: ((request: ChatRequest) => ScriptedReply)[] = [
    () => call('ctf_workspace_write', { path: 'work/a.txt', content: 'sum=100' }, filler(8_000)),
    () => call('ctf_artifact_publish', { source: 'file', path: 'work/a.txt' }, filler(8_000)),
    request => call('ctf_package_publish', { candidate: { ref: json(request, 'ctf_artifact_publish').ref }, extraction: 'file content' }, filler(8_000)),
    request => { version = json(request, 'ctf_package_publish').version!; return work(4, 15_000); },
    () => call('ctf_completion_request', { version })
  ];
  const { view, state } = await offlineRun(temp, request => isSummary(request) ? { text: 'CTF-SUMMARY' } : steps[step++]?.(request) ?? { text: '停止' }, { model: SMALL });
  expect(state.challenges[0]).toMatchObject({ outcome: 'solved' });
  expect(aftermaths(view)).toEqual([expect.objectContaining({ firstTools: ['ctf_completion_request'], actionCategory: 'submit', crossedCompactionDuplicates: null })]);
});

it('沒有開始事件的壓縮失敗（第二次 overflow 恢復）：生命週期欄位為 null，不占序號', async () => {
  const { view } = await offlineRun(temp, script([work(1), work(2), work(3), { status: 413 }, { status: 413 }], () => ({ text: 'CTF-SUMMARY' })), { model: SMALL });
  const ends = view.events.filter(e => e.type === 'compaction.end');
  expect(ends.map(e => [e.reason, e.status, e.cycle])).toEqual([['overflow', 'completed', 1], ['overflow', 'failed', null]]);
  expect(ends[1]).toMatchObject({ durationMs: null, tokensBefore: null, summaryRequests: null, summaryUsage: null, sincePrevCompactionMs: null });
  expect(view.events.filter(e => e.type === 'compaction.start')).toHaveLength(1);
});

it('舊紀錄沒有生命週期欄位時 compactions() 以 null 呈現', () => {
  const view = new RunView({ truncated: false, resolve: value => value, events: [
    { seq: 1, at: '2026-01-01T00:00:00.000Z', type: 'compaction.start', session: 's', tokensBefore: 10, summarized: [], kept: [] },
    { seq: 2, at: '2026-01-01T00:00:01.000Z', type: 'compaction.end', session: 's', status: 'completed', summary: 'old' }
  ] });
  expect(view.compactions()).toEqual([expect.objectContaining({
    status: 'completed', summary: 'old', cycle: null, durationMs: null, summaryRequests: null, summaryUsage: null, sincePrevCompactionMs: null, aftermath: null
  })]);
  expect(view.timeline()).toEqual(['00:00:00.000   壓縮開始：10 tokens，摘要 0 則、保留 0 則', '00:00:01.000   壓縮結束：completed']);
});

it('視窗 384000／輸出 64000：輸入約 250000 仍可要求 64000，門檻前收緊為 32768，超過 326400 才壓縮', async () => {
  const turns = [work(1, 250_000, 100_000), work(2, 325_900, 100_000), work(3, 326_900, 100_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })),
    { model: { contextWindow: 384_000, maxTokens: 64_000 }, budget: { maxObservableTokens: 2_000_000 } });
  expect(result.status).toBe('completed');
  expect([received[1], received[2]].map(r => Number(r!.body.max_tokens))).toEqual([64_000, 32_768]);
  expect(received.findIndex(r => isSummary(r.body))).toBe(3);
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'completed', source: 'custom' })]);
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
  const { view, result } = await offlineRun(temp, script(turns, request => isCtfSummary(request) ? { toolCalls: [{ name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['true'] }] } }] } : { text: 'DEFAULT-SUMMARY' }),
    { model: SMALL, budget: { maxContinuations: 3 } });
  expect(result.status).toBe('completed');
  expect(view.compactions()).toEqual([expect.objectContaining({ status: 'completed', source: 'fallback', fallbackReason: 'tool_call' })]);
  expect(view.events.find(e => e.type === 'challenge.end')).toMatchObject({ endReason: 'agent_stopped', continuations: 1 });
});

const FINGERPRINT_MATERIAL = '7 11 13 29 40\n# Next-Action fixture-id react-server-dom-webpack decodeReply decodeAction _bundlerConfig\n';

/** 壓縮後重注的合併訊息（含任務授權範圍的那一則）。 */
const mergedReinject = (received: ReceivedRequest[], nextRequest: number) =>
  received[nextRequest - 1]!.body.messages.map(m => text(m.content)).find(body => body.includes('以下是原任務與授權範圍'))!;

async function compactWithRouteAndNotes(contextWindow: number) {
  const trigger = contextWindow >= 128_000 ? 120_000 : 15_000;
  // 每步帶足夠的原文，讓實際訊息量超過 keepRecent，切點才會成立（合成 usage 本身不產生內容）。
  const turns: ScriptedReply[] = [
    call('ctf_note_write', { kind: 'fact', text: 'NOTE-1 材料是整數' }, filler(20_000)),
    call('ctf_note_write', { kind: 'hypothesis', text: 'NOTE-2 可能是加總' }, filler(20_000)),
    call('ctf_note_write', { kind: 'refuted', text: 'NOTE-3 不是乘法' }, filler(20_000)),
    call('ctf_note_write', { kind: 'next', text: 'NOTE-4 跑加總' }, filler(20_000)),
    call('ctf_exploration_plan', { goal: 'EXPLORE-GOAL', candidates: candidates(3), chosen_index: 0, rationale: 'smallest' }, filler(8_000)),
    call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)),
    work(7, trigger)
  ];
  return offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })), {
    model: { contextWindow, maxTokens: 4_000 },
    profile: { challenges: await challengeList({ statement: `答案格式為 sum=<總和>。${'z'.repeat(8_000)}` }, FINGERPRINT_MATERIAL) },
    budget: { maxObservableTokens: 400_000 }
  });
}

it('16k 視窗：重注受 2 KiB 預算限制，先裁掉 Skill route，保留任務與續做原則', async () => {
  const { view, received, result } = await compactWithRouteAndNotes(16_000);
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const merged = mergedReinject(received, compaction!.nextRequest);
  expect(Buffer.byteLength(merged)).toBeLessThanOrEqual(2 * 1024);
  expect(merged).toContain('授權目標：無，僅限離線材料');
  expect(merged).toContain('續做原則：');
  // 壓縮前已送過的參考只可出現在已載入索引。
  expect(merged.split('\n').filter(line => !line.startsWith('已載入 Skill 參考')).join('\n')).not.toContain('web-cve-playbook/references/cve-js-node.md');
  expect(merged).not.toContain('高頻 Web CVE 排查');
});

it('128k 視窗：重注預算足夠時保留已載入 Skill 索引與全部筆記', async () => {
  const { view, received, result } = await compactWithRouteAndNotes(128_000);
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const merged = mergedReinject(received, compaction!.nextRequest);
  expect(Buffer.byteLength(merged)).toBeLessThanOrEqual(reinjectBudget(128_000));
  expect(merged).toMatch(/已載入 Skill 參考.*web-cve-playbook\/references\/cve-js-node\.md/);
  for (const marker of ['NOTE-1', 'NOTE-2', 'NOTE-3', 'NOTE-4']) expect(merged).toContain(marker);
});

it('重注 headroom 不足時改送最小重注、記 compaction.headroom，且不標記筆記已注入', async () => {
  const turns: ScriptedReply[] = [
    call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }, filler(8_000)),
    work(2),
    work(3, 15_000)
  ];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: `BIG ${'S'.repeat(40_000)}` })), { model: SMALL });
  expect(result.status).toBe('completed');
  expect(view.events.find(e => e.type === 'agent.hook_error')).toMatchObject({ hook: 'compaction.headroom' });
  const [compaction] = view.compactions() as Record<string, any>[];
  const body = allText(received[compaction!.nextRequest - 1]!.body);
  expect(body).toContain('授權目標：無，僅限離線材料');
  expect(body).toContain('續做原則：');
  expect(body).not.toContain('NOTE-MARK');
  expect(body).not.toContain('這是你自己寫的有效筆記');
  expect(view.events.filter(e => e.type === 'memory.inject')).toEqual([]);
});

it('headroom 不足的最小重注記為一般提醒，不沿用完整重注的 memory 類型', async () => {
  const turns = [call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }, filler(8_000)), work(2), work(3, 15_000)];
  const { view, result } = await offlineRun(temp, script(turns, () => ({ text: `BIG ${'S'.repeat(40_000)}` })), { model: SMALL });
  expect(result.status).toBe('completed');
  expect(view.events.filter(e => e.type === 'message.sent' && e.headroom === 'minimal').map(e => e.kind)).toEqual(['reminder']);
});

it('壓縮後重注的已寫檔依最近寫入取最多 10 筆，最新在前', async () => {
  const rewrite = call('ctf_workspace_write', { path: 'work/f2.txt', content: '2b' }, filler(8_000));
  const turns = [...Array.from({ length: 14 }, (_, i) => work(i + 1)), rewrite, work(15, 120_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })),
    { model: { contextWindow: 128_000, maxTokens: 4_000 }, budget: { maxSteps: 60, maxObservableTokens: 1_000_000 } });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const merged = mergedReinject(received, compaction!.nextRequest);
  expect(merged).toContain(`已寫入的檔案：\n- ${[15, 2, 14, 13, 12, 11, 10, 9, 8, 7].map(i => `work/f${i}.txt`).join('、')}`);
  for (const dropped of ['work/f6.txt', 'work/f1.txt']) expect(merged).not.toContain(dropped);
});

it('長工具結果的尾端與 toolCallId 進入 CTF 摘要請求', async () => {
  const turns = [call('ctf_workspace_read', { path: 'materials/numbers.txt' }, filler(8_000)), work(2), work(3), work(4, 15_000)];
  const { received, result } = await offlineRun(temp, script(turns, () => ({ text: 'CTF-SUMMARY' })),
    { model: SMALL, profile: { challenges: await challengeList({}, `${'1 '.repeat(3_000)}TAIL-MARK\n`) } });
  expect(result.status).toBe('completed');
  const summary = text(received.find(r => isCtfSummary(r.body))!.body.messages.at(-1)!.content);
  expect(summary).toContain('[Tool result ctf_workspace_read id=call_1_1]: ');
  expect(summary).toContain('TAIL-MARK');
  expect(summary).toContain('chars omitted ...]');
});

it.each([
  ['一般重注', 'CTF-SUMMARY'],
  ['最小重注', `BIG ${'S'.repeat(40_000)}`]
])('長材料清單與超長標題：%s限 2 KiB，整行精簡後保留授權與提交限制', async (kind, summary) => {
  const materials = Array.from({ length: 55 }, (_, i) => `sample-${i}.txt`);
  const turns = [call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }, filler(8_000)), work(2), work(3, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: summary })),
    { model: SMALL, budget: { requireVerification: true }, profile: { challenges: await challengeList({ title: '長標題'.repeat(200), materials }) } });
  expect(result.status).toBe('completed');
  const merged = mergedReinject(received, (view.compactions() as Record<string, any>[])[0]!.nextRequest);
  expect(Buffer.byteLength(merged)).toBeLessThanOrEqual(2 * 1024);
  expect(merged).toContain('# 任務：offline-sum\n授權目標：無，僅限離線材料\n材料（materials/）：共 55 個檔案');
  expect(merged).toContain('提交：有裁判，剩餘次數 3；提交前必須先通過獨立驗證');
  expect(merged).toContain('續做原則：');
  // 先精簡長行，一般重注不必為它們丟掉筆記。
  expect(merged.includes('NOTE-MARK')).toBe(kind === '一般重注');
});

it.each([
  ['一般重注', 'CTF-SUMMARY'],
  ['最小重注', `BIG ${'S'.repeat(40_000)}`]
])('超長授權目標：%s限 2 KiB，整行明示省略而非截出半個目標', async (kind, summary) => {
  const target = await startLocalTarget();
  temp.register(() => target.close());
  const turns = [call('ctf_note_write', { kind: 'fact', text: 'NOTE-MARK' }, filler(8_000)), work(2), work(3, 15_000)];
  const { view, received, result } = await offlineRun(temp, script(turns, () => ({ text: summary })),
    { model: SMALL, budget: { requireVerification: true }, profile: { challenges: await challengeList({ materials: [], target: { protocol: 'http', url: `${target.url}/${'a'.repeat(3_000)}` } }) } });
  expect(result.status).toBe('completed');
  const merged = mergedReinject(received, (view.compactions() as Record<string, any>[])[0]!.nextRequest);
  expect(Buffer.byteLength(merged)).toBeLessThanOrEqual(2 * 1024);
  expect(merged).not.toContain('aaaa');
  expect(merged).toContain('授權目標：內容過長，此處省略。省略不代表放寬：只可操作原任務列明的目標，無法確認是否列明時不得連線。');
  expect(merged).toContain('提交：有裁判，剩餘次數 3；提交前必須先通過獨立驗證');
  expect(merged).toContain('續做原則：');
  expect(merged.includes('NOTE-MARK')).toBe(kind === '一般重注');
});

it('壓縮後重注帶已發布 ref、執行中 job 與已寫檔', async () => {
  let step = 0, ref = '', jobId = '';
  const reply = (request: ChatRequest): ScriptedReply => {
    if (isSummary(request)) return { text: 'CTF-SUMMARY' };
    if (step === 0) { step++; return call('ctf_workspace_write', { path: 'work/a.txt', content: 'sum=100' }, filler(8_000)); }
    if (step === 1) { step++; return call('ctf_artifact_publish', { source: 'file', path: 'work/a.txt' }, filler(8_000)); }
    if (step === 2) { ref = (JSON.parse(lastResult(request, 'ctf_artifact_publish')) as { ref: string }).ref; step++; return call('ctf_job_run', { probes: [{ name: 'p', argv: ['sh', '-c', 'sleep 5'] }], wait_ms: 0 }, filler(8_000)); }
    if (step === 3) { jobId = (JSON.parse(lastResult(request, 'ctf_job_run')) as { job: string }).job; step++; return work(4, 15_000); }
    return { text: '停止' };
  };
  const { view, received, result } = await offlineRun(temp, reply, { model: SMALL, budget: { allowAsyncJobs: true } });
  expect(result.status).toBe('completed');
  const [compaction] = view.compactions() as Record<string, any>[];
  const merged = mergedReinject(received, compaction!.nextRequest);
  expect(merged).toContain(ref);
  expect(merged).toContain(jobId);
  expect(merged).toContain('work/a.txt');
  expect(merged).toContain('執行中的 job');
});

it('週期統計：完成週期計一般請求、重試、跨壓縮重複、筆記入選與送達；失敗與缺配對另列', () => {
  const ev = (seq: number, type: string, extra: Record<string, unknown> = {}) => ({ seq, at: '2026-01-01T00:00:00.000Z', type, session: 's', ...extra });
  const events = [
    ev(1, 'memory.write', { note: 'note-1', superseded: [], content: { id: 'note-1' } }),
    ev(2, 'compaction.start', { cycle: 1, tokensBefore: 100, summarized: [], kept: [] }),
    ev(3, 'compaction.end', { cycle: 1, status: 'completed', summary: 'S' }),
    ev(4, 'message.sent', { message: 's/message-1', kind: 'memory', text: '重注' }),
    ev(5, 'memory.inject', { trigger: 'compaction', store: 'notes', items: ['note-1'], message: 's/message-1' }),
    ev(6, 'model.request', { request: 1, kind: 'turn' }),
    ev(7, 'message.delivered', { message: 's/message-1', request: 1 }),
    ev(8, 'model.response', { request: 1, kind: 'turn', usage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 } }),
    ev(9, 'exploration.duplicate', { compaction: true, id: 'dup-1' }),
    ev(10, 'compaction.aftermath', { cycle: 1, observedTokens: 120, crossedCompactionDuplicates: 0 }),
    ev(11, 'model.request', { request: 2, kind: 'turn', retryOf: 1 }),
    ev(12, 'model.response', { request: 2, kind: 'turn', usage: 'unavailable' }),
    ev(13, 'compaction.end', { cycle: 2, status: 'failed' }),
    ev(14, 'compaction.start', { cycle: 3, tokensBefore: 50, summarized: [], kept: [] })
  ];
  const rows = new RunView({ truncated: false, resolve: value => value, events }).compactionCycles() as Record<string, any>[];
  expect(rows[0]).toMatchObject({
    session: 's', cycle: 1, status: 'completed', incomplete: false, turnRequests: 2, retries: 1,
    firstBatchCrossed: 0, cycleCrossed: 1, activeBefore: 1, included: 1, deliveredNotes: 1, reminderDelivered: true,
    firstInput: 100, observedAfterFirstBatch: 120, reportedUsage: '1/2', turnUsage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 }
  });
  expect(rows.slice(1).map(r => [r.cycle, r.status, r.incomplete])).toEqual([[2, 'failed', true], [3, 'incomplete', true]]);
  expect(rows[1]!.turnRequests).toBeNull();
});
