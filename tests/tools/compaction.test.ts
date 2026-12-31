import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import {
  buildCtfCompactionPrompt, classifyCompactionAction, COMPACTION_CONTINUATION_RULE, computeCompactionSettings, EMPTY_SNAPSHOT, formatCompactionHostSnapshot,
  formatEvidenceLine, formatNotesForCompaction, formatReinjectHostState, headBytes, reinjectBudget, serializeForCtfSummary, sortNotesByPriority, validateCompactionResponse, estimateTextTokens, REINJECT_HOST_STATE_MAX_BYTES,
  formatBranchIndex, REINJECT_BRANCH_INDEX_MAX_BYTES, type BranchIndexEntry, type CompactionHostSnapshot, type CompactionPromptInput
} from '../../apps/launcher/src/compaction.js';
import { Experience, Notes } from '../../apps/launcher/src/memory.js';
import { fitReinjection } from '../../apps/launcher/src/solve.js';
import { createRedactor } from '../../apps/launcher/src/trace.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const HEADINGS = ['## Task, Scope & Constraints', '## Target & Tech Stack', '## Confirmed Facts', '## Refuted Approaches', '## Active Hypotheses', '## Key Files & Artifacts', '## Next Discriminating Experiment'];
const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 1 });
const custom = (content: string | { type: 'text'; text: string }[]): AgentMessage => ({ role: 'custom', customType: 'skill-reference', content, display: false, timestamp: 1 });
const reply = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant', content: [{ type: 'text', text: 'summary text' }], api: 'openai-completions', provider: 'scripted', model: 'demo', stopReason: 'stop', timestamp: 1,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, ...over
});
const snapshot = (over: Partial<CompactionHostSnapshot> = {}): CompactionHostSnapshot => ({ ...EMPTY_SNAPSHOT, ...over });
const prompt = (over: Partial<CompactionPromptInput> = {}) => buildCtfCompactionPrompt({
  messagesToSummarize: [], turnPrefixMessages: [user('current turn')], isSplitTurn: true, snapshot: snapshot({ task: '授權目標：無' }), contextWindow: 128_000, modelMaxTokens: 4_000, ...over
});
const note = (i: number, text = `note text ${i}`) => ({ id: `note-${i}`, kind: 'fact', text, evidence: [] as string[] });
const block = (text: string, tag: string) => new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text)?.[1];

describe('computeCompactionSettings', () => {
  it.each([
    [1_000, 250, 250], [4_000, 1_000, 1_000], [16_000, 4_000, 4_000], [32_000, 8_000, 8_000], [64_000, 12_288, 15_000],
    [128_000, 19_200, 15_000], [200_000, 30_000, 20_000], [256_000, 38_400, 25_600], [384_000, 57_600, 38_400], [1_000_000, 72_000, 38_400]
  ])('window %i → reserve %i, keep %i', (window, reserveTokens, keepRecentTokens) => {
    expect(computeCompactionSettings(window)).toEqual({ reserveTokens, keepRecentTokens });
  });

  it('任何大於 1 的視窗：reserve 為正且小於視窗，reserve + keep 小於視窗', () => {
    // 視窗 1 沒有同時滿足「reserve > 0」與「reserve < 視窗」的整數。
    for (const window of [...Array.from({ length: 70_000 }, (_, i) => i + 2), 1_000_000, 2 ** 31]) {
      const { reserveTokens, keepRecentTokens } = computeCompactionSettings(window);
      if (!(reserveTokens > 0 && reserveTokens < window && keepRecentTokens >= 0 && reserveTokens + keepRecentTokens < window)) {
        expect.fail(`window ${window}: ${reserveTokens} + ${keepRecentTokens}`);
      }
    }
    expect(computeCompactionSettings(0)).toEqual({ reserveTokens: 1, keepRecentTokens: 0 });
  });

  it('16k 級小視窗維持原本的四分之一設定', () => {
    for (const window of [16_000, 16_384]) {
      expect(computeCompactionSettings(window)).toEqual({ reserveTokens: Math.ceil(window * 0.25), keepRecentTokens: Math.floor(window * 0.25) });
    }
  });
});

describe('formatCompactionHostSnapshot', () => {
  it('列出五類宿主事實；全空回空字串', () => {
    expect(formatCompactionHostSnapshot(EMPTY_SNAPSHOT)).toBe('');
    expect(formatCompactionHostSnapshot(snapshot({ task: '任務不在這裡' }))).toBe('');
    const text = formatCompactionHostSnapshot(snapshot({
      task: '任務不在這裡',
      notes: [{ id: 'note-1', kind: 'refuted', text: 'static route ruled out', evidence: ['call_1_1'] }],
      explorations: [{ id: 'exp-1', status: 'refuted', goal: 'check route', action: 'GET /x', premise: 'no auth', summary: 'route is closed', evidence: ['work/http/1.bin'] }],
      writtenFiles: ['work/solve.py'],
      publications: [{ ref: 'ref-1', path: 'published/ref-1.bin', size: 12 }],
      loadedSkills: ['recon-investigation/SKILL.md']
    }));
    expect(text).toContain('- note-1 [refuted]（證據：call_1_1） static route ruled out');
    expect(text).toContain('- exp-1 [refuted]（證據：work/http/1.bin） check route｜動作：GET /x｜前提：no auth：route is closed');
    expect(text).toContain('- work/solve.py');
    expect(text).toContain('- ref-1（published/ref-1.bin，12 bytes）');
    expect(text).toContain('- recon-investigation/SKILL.md');
    expect(text).not.toContain('任務不在這裡');
    expect(text).not.toContain('未列出');
  });

  it('超過上限時保留最新的、寫明省略筆數，每一類都不被別類擠掉', () => {
    const notes = Array.from({ length: 60 }, (_, i) => note(i + 1, `${'x'.repeat(200)} #${i + 1}`));
    const text = formatCompactionHostSnapshot(snapshot({ notes, loadedSkills: ['web-exploitation/SKILL.md'] }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8 * 1024);
    // 放得下超過舊的 6 KiB 上限。
    expect(Buffer.byteLength(text)).toBeGreaterThan(6 * 1024);
    expect(text).toContain('- note-60 [fact]');
    expect(text).not.toContain('- note-1 [fact]');
    expect(text).toContain('web-exploitation/SKILL.md');
    const listed = text.split('\n').filter(line => line.startsWith('- note-')).length;
    expect(text).toContain(`（另有 ${notes.length - listed} 筆記錄因長度上限未列出；筆記可用 ctf_note_read 回查）`);
    // 保留下來的是連續的最新區段。
    expect(text).toContain(`- note-${notes.length - listed + 1} [fact]`);
    expect(text).not.toContain(`- note-${notes.length - listed} [fact]`);
  });

  it('筆記依續做優先序列出，超限時先留優先的，其他分區仍由新到舊', () => {
    const notes = [{ ...note(1, 'x'.repeat(200)), kind: 'next' }, ...Array.from({ length: 59 }, (_, i) => note(i + 2, 'y'.repeat(200)))];
    const writtenFiles = Array.from({ length: 30 }, (_, i) => `work/${'z'.repeat(100)}-${i + 1}.py`);
    const text = formatCompactionHostSnapshot(snapshot({ notes, writtenFiles }));
    expect(text.split('\n').slice(0, 3)).toEqual([expect.stringMatching(/^Notes:$/), expect.stringMatching(/^- note-1 \[next\] x/), expect.stringMatching(/^- note-60 \[fact\] y/)]);
    expect(text).not.toContain('- note-2 [fact]');
    expect(text).toContain('-30.py');
    expect(text).not.toContain('-1.py');
  });

  it('多位元組內容照 UTF-8 bytes 限長，不切半個字元；單筆過長只留開頭', () => {
    for (const maxBytes of [200, 333, 1_001]) {
      const text = formatCompactionHostSnapshot(snapshot({ notes: [note(1, '舊'.repeat(50)), note(2, '新'.repeat(3_000))] }), maxBytes);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes);
      expect(text).not.toContain('�');
      expect(text).toContain('- note-2 [fact] 新');
      expect(text).toContain('…');
    }
    expect(headBytes('中文', 4)).toBe('中');
  });
});

describe('sortNotesByPriority', () => {
  const of = (id: string, kind: string) => ({ id, kind });

  it('最新的 next 排最前，較舊的 next 併入其他；hypothesis → fact → refuted → 其他，同級最新在前', () => {
    const notes = [of('n1', 'hypothesis'), of('n2', 'next'), of('n3', 'fact'), of('n4', 'refuted'), of('n5', 'question'), of('n6', 'hypothesis'), of('n7', 'next'), of('n8', 'candidate'), of('n9', 'fact')];
    const before = [...notes];
    expect(sortNotesByPriority(notes).map(n => n.id)).toEqual(['n7', 'n6', 'n1', 'n9', 'n3', 'n4', 'n8', 'n5', 'n2']);
    expect(notes).toEqual(before);
    expect(sortNotesByPriority([of('a', 'fact'), of('b', 'refuted'), of('c', 'hypothesis')]).map(n => n.id)).toEqual(['c', 'a', 'b']);
    expect(sortNotesByPriority([])).toEqual([]);
  });
});

describe('證據前置與筆記重注', () => {
  const refs = Array.from({ length: 16 }, (_, i) => `call_${i}_${'r'.repeat(180)}`);
  const evidenceItems = (line: string) => /（證據：([^）]*)）/.exec(line)![1]!.split('、');

  it('全部放得下時完全不裁（單筆超過四分之一也一樣），依優先序列出並回報實際寫入的代號', () => {
    expect(formatNotesForCompaction([
      { id: 'note-1', kind: 'fact', text: 'f', evidence: ['call_1_1', 'job-2'] },
      { id: 'note-2', kind: 'hypothesis', text: 'h', evidence: [] },
      { id: 'note-3', kind: 'next', text: 'do it', evidence: [] }
    ])).toEqual({
      text: '先前的對話已壓縮。這是你自己寫的有效筆記：\n- note-3 [next] do it\n- note-2 [hypothesis] h\n- note-1 [fact]（證據：call_1_1、job-2） f',
      includedIds: ['note-3', 'note-2', 'note-1'], omittedCount: 0
    });
    const long = { id: 'note-1', kind: 'fact', text: '長'.repeat(1_000), evidence: ['call_1_1'] };
    expect(formatNotesForCompaction([long])!.text).toBe(`先前的對話已壓縮。這是你自己寫的有效筆記：\n- note-1 [fact]（證據：call_1_1） ${long.text}`);
    expect(formatCompactionHostSnapshot(snapshot({ notes: [long] }))).toBe(`Notes:\n- note-1 [fact]（證據：call_1_1） ${long.text}`);
    expect(formatNotesForCompaction([])).toBeUndefined();
  });

  it('超限時保留行首與整個代號、證據至多占單行一半，正文只裁尾端', () => {
    const line = formatNotesForCompaction([{ id: 'note-1', kind: 'fact', text: `HEAD${'中'.repeat(2_000)}TAIL`, evidence: refs }])!.text.split('\n')[1]!;
    expect(line.startsWith(`- note-1 [fact]（證據：${refs[0]}、`)).toBe(true);
    const items = evidenceItems(line);
    expect(items.slice(0, -1).every(item => refs.includes(item))).toBe(true);
    expect(items.at(-1)).toBe(`另略 ${refs.length - items.length + 1} 項`);
    expect(Buffer.byteLength(/（證據：[^）]*）/.exec(line)![0])).toBeLessThanOrEqual(768);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_536);
    expect(line).toContain('） HEAD中');
    expect(line).not.toContain('TAIL');
    expect(line).not.toContain('\uFFFD');
    expect(line.endsWith('中…')).toBe(true);
  });

  it('正文放得下就不裁也不加省略號；只有一個代號放不下時整個略去', () => {
    const line = formatEvidenceLine('- note-1 [fact]', refs, 'short', 1_536);
    expect(line.endsWith('） short')).toBe(true);
    // 上限 100：行首與省略標記 43 bytes、省略號 3 bytes，正文剩 54。
    expect(formatEvidenceLine('- note-1 [fact]', [refs[0]!], 'x'.repeat(100), 100)).toBe(`- note-1 [fact]（證據：另略 1 項） ${'x'.repeat(54)}…`);
    expect(formatEvidenceLine('- note-1 [fact]', [], 'body')).toBe('- note-1 [fact] body');
  });

  it('超過 6 KiB 時依優先序放入，includedIds 只列寫進去的筆記並寫明省略筆數', () => {
    const notes = Array.from({ length: 12 }, (_, i) => ({ id: `note-${i + 1}`, kind: i === 0 ? 'next' : 'fact', text: '字'.repeat(600), evidence: [`call_${i + 1}_1`] }));
    const result = formatNotesForCompaction(notes)!;
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(6 * 1024);
    expect(result.includedIds.slice(0, 3)).toEqual(['note-1', 'note-12', 'note-11']);
    expect(result.includedIds.length).toBeLessThan(12);
    expect(result.omittedCount).toBe(12 - result.includedIds.length);
    expect(result.text).toContain(`（另有 ${result.omittedCount} 筆筆記因長度上限未列出，可用 ctf_note_read 回查）`);
    for (const { id } of notes) expect(result.text.includes(`- ${id} [`), id).toBe(result.includedIds.includes(id));
    for (const id of result.includedIds) expect(result.text).toContain(`（證據：call_${id.slice(5)}_1）`);
  });

  it('續做原則是固定短文字（400 bytes 內）', () => {
    expect(Buffer.byteLength(COMPACTION_CONTINUATION_RULE)).toBeLessThanOrEqual(400);
    for (const word of ['[next]', 'ctf_note_write', 'supersedes', 'kind:"next"']) expect(COMPACTION_CONTINUATION_RULE).toContain(word);
  });
});

describe('classifyCompactionAction', () => {
  it.each([
    ['submit', ['ctf_completion_request', 'ctf_verify_candidate', 'ctf_package_publish', 'ctf_artifact_publish']],
    ['experiment', ['ctf_job_run', 'ctf_job_cancel', 'ctf_http_request', 'ctf_http_batch', 'ctf_workspace_write', 'ctf_workspace_diff', 'ctf_callback_create', 'ctf_callback_poll', 'ctf_callback_close']],
    ['read', ['ctf_workspace_read', 'ctf_workspace_search', 'ctf_workspace_list', 'ctf_workspace_view', 'ctf_job_read', 'ctf_note_read', 'ctf_artifact_read', 'ctf_package_read', 'ctf_experience_search', 'ctf_experience_read', 'skill']],
    ['state_update', ['ctf_note_write', 'ctf_exploration_plan', 'ctf_exploration_result']],
    ['other', ['ctf_verification_report', 'ctf_unknown_tool']]
  ])('%s', (category, tools) => {
    for (const tool of tools) expect(classifyCompactionAction([tool]), tool).toBe(category);
  });

  it.each<[string[], string]>([
    [['ctf_note_write', 'ctf_workspace_read', 'ctf_job_run', 'ctf_completion_request'], 'submit'],
    [['ctf_note_write', 'ctf_workspace_read', 'ctf_job_run'], 'experiment'],
    [['ctf_note_write', 'skill'], 'read'],
    [['ctf_verification_report', 'ctf_note_write'], 'state_update'],
    [[], 'other']
  ])('混合批次 %j → %s', (tools, category) => {
    expect(classifyCompactionAction(tools)).toBe(category);
  });
});

describe('next 筆記', () => {
  const temp = useTempCleanup();

  it('可以寫入與取代；跨 run 經驗不保存 next 與 candidate', async () => {
    const notes = new Notes(), first = notes.write({ kind: 'next', text: '先讀 A' });
    notes.write({ kind: 'next', text: '改跑 B', supersedes: [first.id] });
    notes.write({ kind: 'candidate', text: 'sum=1' });
    notes.write({ kind: 'fact', text: '材料是整數' });
    expect(notes.read({ kind: 'next' }).map(n => n.text)).toEqual(['改跑 B']);
    const store = new Experience(join(temp.tempDir('experience-'), 'experience.jsonl'), createRedactor([]));
    const saved = await store.save({ run: 'r', challenge: 'a', title: null, solved: false, notes: notes.read() });
    expect(saved?.notes).toEqual([{ kind: 'fact', text: '材料是整數' }]);
    await expect(store.save({ run: 'r', challenge: 'a', title: null, solved: false, notes: notes.read({ kind: 'next' }) })).resolves.toBeUndefined();
  });
});

describe('buildCtfCompactionPrompt', () => {
  it('固定欄名、任務與宿主狀態在內；對話分成較早部分與目前這一輪', () => {
    const built = prompt({ messagesToSummarize: [user('earlier words')], snapshot: snapshot({ task: '授權目標：無', notes: [note(1)] }) })!;
    expect(HEADINGS.filter(heading => !built.userPrompt.includes(heading))).toEqual([]);
    expect(built.systemPrompt).toContain('上下文摘要器');
    expect(block(built.userPrompt, 'task')).toBe('授權目標：無');
    expect(block(built.userPrompt, 'host-state')).toContain('- note-1 [fact] note text 1');
    expect(block(built.userPrompt, 'earlier-conversation')).toContain('[User]: earlier words');
    expect(block(built.userPrompt, 'current-turn-prefix')).toContain('[User]: current turn');
    expect(built.userPrompt).not.toContain('<previous-summary>\n');
    expect(built.userPrompt).not.toContain('增量更新');
    expect(built.userPrompt).toContain('這一輪還沒結束');
    const whole = prompt({ messagesToSummarize: [user('only history')], turnPrefixMessages: [], isSplitTurn: false })!;
    expect(whole.userPrompt).toContain('only history');
    expect(whole.userPrompt).not.toContain('</current-turn-prefix>');
    expect(whole.userPrompt).not.toContain('這一輪還沒結束');
  });

  it('摘要指示說明 next 筆記的用途，固定欄名不變', () => {
    const built = prompt({ snapshot: snapshot({ notes: [{ ...note(1, 'run B'), kind: 'next' }] }) })!;
    expect(built.systemPrompt).toContain('[next]');
    expect(built.userPrompt).toContain('最新的 [next] 仍適用且尚未完成時排第一');
    expect(block(built.userPrompt, 'host-state')).toContain('- note-1 [next] run B');
  });

  it('有先前摘要時附上原文並要求增量更新', () => {
    const built = prompt({ previousSummary: 'PREVIOUS: exp-1 refuted' })!;
    expect(block(built.userPrompt, 'previous-summary')).toBe('PREVIOUS: exp-1 refuted');
    expect(built.userPrompt).toContain('增量更新');
  });

  it('過長的宿主注入訊息（字串或區塊）只取前 2000 字，且不改原訊息', () => {
    const messages = [custom(`${'a'.repeat(3_000)}END-STRING`), custom([{ type: 'text', text: 'b'.repeat(1_500) }, { type: 'text', text: `${'c'.repeat(1_500)}END-BLOCK` }])];
    const before = structuredClone(messages);
    const built = prompt({ messagesToSummarize: messages })!;
    expect(built.userPrompt).not.toContain('END-STRING');
    expect(built.userPrompt).not.toContain('END-BLOCK');
    expect(built.userPrompt).toContain(`${'a'.repeat(2_000)}\n[... 1010 more characters truncated]`);
    expect(built.userPrompt).toContain(`${'b'.repeat(1_500)}${'c'.repeat(500)}\n[... 1009 more characters truncated]`);
    expect(messages).toEqual(before);
  });

  it('對話超過輸入上限時保留前 20% 與後 80%，其餘區塊完整', () => {
    const task = `任務${'t'.repeat(7_000)}`, previousSummary = `先前${'p'.repeat(6_000)}`;
    const built = prompt({ turnPrefixMessages: [user(`HEAD-MARK${'中'.repeat(60_000)}TAIL-MARK`)], snapshot: snapshot({ task }), previousSummary, contextWindow: 32_000, modelMaxTokens: 1_000 })!;
    // token 預算：(32000 - 1000) × 0.85；ASCII /4、非 ASCII 每字元 1 token。
    expect(estimateTextTokens(built.systemPrompt) + estimateTextTokens(built.userPrompt)).toBeLessThanOrEqual(26_350);
    expect(block(built.userPrompt, 'task')).toBe(task);
    expect(block(built.userPrompt, 'previous-summary')).toBe(previousSummary);
    expect(built.userPrompt).toContain(HEADINGS.at(-1)!);
    const conversation = /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(built.userPrompt)![1]!;
    const [head, tail] = conversation.split(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/) as [string, string];
    expect(head).toContain('HEAD-MARK');
    expect(tail).toContain('TAIL-MARK');
    expect(conversation).not.toContain('�');
    expect(estimateTextTokens(head) / (estimateTextTokens(head) + estimateTextTokens(tail))).toBeCloseTo(0.2, 2);
  });

  it('固定區塊本身放不下時回傳 undefined', () => {
    expect(prompt({ previousSummary: 'p'.repeat(60_000), contextWindow: 16_000, modelMaxTokens: 1_000 })).toBeUndefined();
    expect(prompt({ snapshot: snapshot({ task: '任'.repeat(2_000) }), contextWindow: 1_000, modelMaxTokens: 1_000 })).toBeUndefined();
  });

  it('摘要輸出上限取模型上限與 16384 的較小者', () => {
    expect(prompt({ modelMaxTokens: 100_000, contextWindow: 200_000 })!.maxTokens).toBe(16_384);
    expect(prompt({ modelMaxTokens: 1_000 })!.maxTokens).toBe(1_000);
  });

  it('軟目標隨模型輸出上限調整：4k 輸出上限時降到 2457，大模型仍為 6000', () => {
    expect(prompt({ modelMaxTokens: 4_096 })!.systemPrompt).toContain('以約 2457 tokens 為軟目標');
    expect(prompt({ modelMaxTokens: 64_000, contextWindow: 128_000 })!.systemPrompt).toContain('以約 6000 tokens 為軟目標');
  });

  it('摘要輸入以 token 計：100 KiB 英文不被裁，等長中文會裁；重試提示帶輸出上限', () => {
    const english = prompt({ turnPrefixMessages: [user(`HEAD-MARK${'a'.repeat(100_000)}TAIL-MARK`)], contextWindow: 128_000, modelMaxTokens: 4_000 })!;
    expect(english.userPrompt).toContain('HEAD-MARK');
    expect(english.userPrompt).toContain('TAIL-MARK');
    expect(english.userPrompt).not.toContain('bytes omitted');
    const chinese = prompt({ turnPrefixMessages: [user(`HEAD-MARK${'中'.repeat(120_000)}TAIL-MARK`)], contextWindow: 128_000, modelMaxTokens: 4_000 })!;
    expect(chinese.userPrompt).toContain('bytes omitted');
    expect(estimateTextTokens('a'.repeat(4))).toBe(1);
    expect(estimateTextTokens('中')).toBe(1);
    expect(prompt({ modelMaxTokens: 4_096, retryAfterLength: true })!.userPrompt).toContain('前一次摘要因長度截斷，這次限 4096 tokens 內');
  });
});

describe('validateCompactionResponse', () => {
  it('完整結束且有文字才接受，不要求 Markdown 欄名', () => {
    expect(validateCompactionResponse(reply(), false)).toEqual({ ok: true, summary: 'summary text' });
  });

  it('中止一律取消，不算摘要失敗', () => {
    expect(validateCompactionResponse(reply(), true)).toEqual({ ok: false, cancelled: true, detail: 'aborted' });
    expect(validateCompactionResponse(reply({ stopReason: 'aborted' }), false)).toEqual({ ok: false, cancelled: true, detail: 'aborted' });
  });

  it.each<[string, Partial<AssistantMessage>]>([
    ['error', { stopReason: 'error', errorMessage: 'upstream 500' }],
    ['length', { stopReason: 'length' }],
    ['tool_call', { stopReason: 'toolUse' }],
    ['tool_call', { content: [{ type: 'text', text: 'x' }, { type: 'toolCall', id: 'c1', name: 'ctf_job_run', arguments: {} }] }],
    ['incomplete', { stopReason: 'pending' }],
    ['incomplete', { stopReason: 'deferred' }],
    ['empty', { content: [] }],
    ['empty', { content: [{ type: 'text', text: ' \n\t ' }] }]
  ])('%s: %o', (reason, over) => {
    expect(validateCompactionResponse(reply(over), false)).toMatchObject({ ok: false, cancelled: false, reason });
  });

  it('錯誤時保留供應商訊息', () => {
    expect(validateCompactionResponse(reply({ stopReason: 'error', errorMessage: 'upstream 500' }), false)).toMatchObject({ detail: 'upstream 500' });
  });
});

describe('reinjectBudget 與 formatReinjectHostState', () => {
  it('重注預算為視窗 8%，介於 2 KiB 與 24 KiB', () => {
    expect(reinjectBudget(16_000)).toBe(2_048);
    expect(reinjectBudget(32_000)).toBe(2_560);
    expect(reinjectBudget(128_000)).toBe(10_240);
    expect(reinjectBudget(400_000)).toBe(24_576);
    expect(reinjectBudget(1_000_000)).toBe(24_576);
  });

  it('宿主狀態只列代號與狀態，各段有上限且合計 ≤ 2 KiB；空狀態回空字串', () => {
    expect(formatReinjectHostState({ publications: [], runningJobs: [], writtenFiles: [] })).toBe('');
    const publications = Array.from({ length: 8 }, (_, i) => ({ ref: `art-${i}`, path: `published/art-${i}`, size: i + 1 }));
    const writtenFiles = Array.from({ length: 15 }, (_, i) => `work/f${i}.txt`);
    const text = formatReinjectHostState({ publications, runningJobs: ['job-1', 'job-2'], submission: { unknown: true, inFlight: false }, writtenFiles });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REINJECT_HOST_STATE_MAX_BYTES);
    expect(text).toContain('art-7');
    expect(text).not.toContain('art-2');
    expect(text).toContain('job-1');
    expect(text).toContain('不得重發');
    expect(text).toContain('work/f14.txt');
    expect(text).not.toContain('work/f4.txt');
    expect(formatReinjectHostState({ publications: [], runningJobs: [], submission: { unknown: false, inFlight: true }, writtenFiles: [] })).toContain('進行中的提交');
  });

  it('已寫檔最新在前最多 10 筆；超過 512 bytes 時整條取捨，不截出半個路徑', () => {
    const only = (writtenFiles: string[]) => formatReinjectHostState({ publications: [], runningJobs: [], writtenFiles });
    const long = Array.from({ length: 10 }, (_, i) => `work/${'d'.repeat(90)}-${i}.txt`);
    const text = only(long), [title, line, ...rest] = text.slice('宿主狀態：\n'.length).split('\n');
    expect([title, rest]).toEqual(['已寫入的檔案：', []]);
    expect(line!.slice('- '.length).split('、')).toEqual(long.slice(-4).reverse());
    expect(Buffer.byteLength(`${title}\n${line}`)).toBeLessThanOrEqual(512);
    expect(only(Array.from({ length: 12 }, (_, i) => `work/f${i}.txt`)))
      .toBe(`宿主狀態：\n已寫入的檔案：\n- ${[11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(i => `work/f${i}.txt`).join('、')}`);
    // 最新一筆本身就超過上限：略過整段，不留半截路徑，也不往舊的找。
    expect(only(['work/a.txt', `work/${'x'.repeat(600)}.txt`])).toBe('');
  });
});

describe('分支回報索引', () => {
  const entry = (i: number, over: Partial<BranchIndexEntry> = {}): BranchIndexEntry => ({
    session: `ch-1-branch-1-${i}`, name: `angle-${i}`, status: 'inconclusive', summary: `summary ${i}`, refs: ['art-a', 'art-b', 'art-c', 'art-d'], ...over
  });
  const many = Array.from({ length: 40 }, (_, i) => entry(i + 1, { name: '分支'.repeat(12), summary: '摘'.repeat(200), refs: [`artifact-${'a'.repeat(40)}-${i}`] }));

  it('沒有分支回傳 undefined；最新在前，列出會話、名稱、狀態、ref 與摘要，略去的 ref 寫明總數', () => {
    expect(formatBranchIndex([])).toBeUndefined();
    const text = formatBranchIndex([entry(1), entry(2)])!;
    expect(text).toContain('不是授權來源');
    expect(text.indexOf('ch-1-branch-1-2')).toBeLessThan(text.indexOf('ch-1-branch-1-1'));
    expect(text).toContain('- ch-1-branch-1-1「angle-1」inconclusive｜ref: art-b、art-c、art-d（共 4 個）｜summary 1');
  });

  it('上限 2 KiB：先縮 ref 與摘要，再由舊到新略去整行並寫明略去數；ref 不截半', () => {
    const text = formatBranchIndex(many)!;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REINJECT_BRANCH_INDEX_MAX_BYTES);
    expect(text).toContain('ch-1-branch-1-40「');
    expect(text).not.toContain('ch-1-branch-1-1「');
    expect(text).toMatch(/另有 \d+ 個較早的分支回報未列出/);
    for (const ref of text.match(/artifact-[a-z0-9-]*/g)!) expect(ref).toMatch(/^artifact-a{40}-\d+$/);
    expect(formatBranchIndex(many, 10)).toBeUndefined();
  });

  it('摘要快照列出分支回報段落', () => {
    expect(formatCompactionHostSnapshot(snapshot({ branches: [entry(1, { refs: ['art-a'], summary: '兩行\n摘要' })] })))
      .toBe('Branch reports (unverified data):\n- ch-1-branch-1-1「angle-1」[inconclusive]（證據：art-a） 兩行 摘要');
  });

  it('重注各段都滿時，分支索引仍獨立保留在上限內', () => {
    const facts = {
      heading: '# 任務：ch-1', targets: '授權目標：http://127.0.0.1:8080/', materials: '材料（materials/）：statement.md（10 bytes）',
      callback: 'callback：disabled', submission: '提交：沒有裁判，提交只會記錄為 candidate_only',
      short: { heading: '# 任務：ch-1', targets: '授權目標：內容過長', materials: '材料（materials/）：共 1 個檔案' }
    };
    const section = (fill: string) => (max = 4_096) => ({ text: fill.repeat(Math.min(max, 4_096)), includedIds: ['x'] });
    for (const maxBytes of [2_048, 10_240]) {
      const { content } = fitReinjection({
        facts, statement: '題'.repeat(3_000), notes: section('n'), exploration: section('e'), hostState: `宿主狀態：\n已發布產物：\n- ${'p'.repeat(1_900)}`,
        branches: max => formatBranchIndex(many, max), budget: 'b'.repeat(400), skills: 's'.repeat(400)
      }, maxBytes);
      expect(Buffer.byteLength(content)).toBeLessThanOrEqual(maxBytes);
      expect(content).toContain('授權目標：http://127.0.0.1:8080/');
      expect(content).toContain('分支回報索引');
      expect(content).toContain('ch-1-branch-1-40「');
    }
  });
});

describe('分支回報索引的明示引用', () => {
  const entry = (over: Partial<BranchIndexEntry> = {}): BranchIndexEntry => ({ session: 'ch-1-branch-1-1', name: 'angle', status: 'confirmed', refs: [], ...over });
  const line = (text: string) => text.split('\n').find(l => l.startsWith('- ch-1-branch-1-1'))!;
  const listed = (text: string) => text.match(/(?:cited|own)-[\w]+/g) ?? [];

  it('索引同時保留明示引用與非重複的自身發布', () => {
    expect(line(formatBranchIndex([entry({ reportedRefs: ['cited-A'], refs: ['own-B', 'own-C', 'own-D'] })])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: cited-A、own-C、own-D（共 4 個）');
    // 兩集合的交集只列一次。
    expect(line(formatBranchIndex([entry({ reportedRefs: ['cited-A'], refs: ['cited-A', 'own-B'] })])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: cited-A、own-B');
    expect(line(formatBranchIndex([entry()])!)).toBe('- ch-1-branch-1-1「angle」confirmed');
    // 沒有明示引用時沿用最近發布的順序。
    expect(line(formatBranchIndex([entry({ refs: ['own-A', 'own-B', 'own-C', 'own-D'] })])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: own-B、own-C、own-D（共 4 個）');
  });

  it('索引縮到一筆 ref 時優先保留明示引用', () => {
    for (const [cited, expected] of [[['cited-A'], ['cited-A']], [['cited-A', 'cited-B'], ['cited-A', 'cited-A,cited-B']]] as const) {
      const shown = new Set<string>();
      for (let maxBytes = 0; maxBytes <= 400; maxBytes++) {
        const text = formatBranchIndex([entry({ reportedRefs: [...cited], refs: ['own-C', 'own-D'] })], maxBytes);
        if (!text) continue;
        expect(Buffer.byteLength(text), `${maxBytes}`).toBeLessThanOrEqual(maxBytes);
        const refs = listed(line(text));
        // 明示引用永遠排最前，代號只整個出現。
        expect(refs[0], `${maxBytes} ${line(text)}`).toBe('cited-A');
        for (const ref of refs) expect([...cited, 'own-C', 'own-D']).toContain(ref);
        shown.add(refs.join());
      }
      // 兩筆明示引用時，兩個名額都給明示引用。
      for (const refs of expected) expect([...shown], `${cited.length}`).toContain(refs);
    }
  });

  it('索引省略數以完整去重總量計算', () => {
    const four = entry({ reportedRefs: ['cited-1', 'cited-2', 'cited-3', 'cited-4'], refs: ['own-5', 'own-6', 'own-7', 'own-8'], refTotal: 20 });
    expect(line(formatBranchIndex([four])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: cited-1、cited-2、cited-3（共 20 個）');
    expect(formatCompactionHostSnapshot(snapshot({ branches: [four] }))).toBe('Branch reports (unverified data):\n- ch-1-branch-1-1「angle」[confirmed]（證據：cited-1、cited-2、cited-3、cited-4，共 20 個） ');
    // 沒有另記總數時以兩集合聯集計。
    expect(line(formatBranchIndex([entry({ reportedRefs: ['cited-A', 'own-B'], refs: ['own-B', 'own-C', 'own-D'] })])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: cited-A、own-B、own-D（共 4 個）');
  });

  it('摘要快照和重注索引採用一致的明示引用優先順序', () => {
    const one = entry({ reportedRefs: ['cited-A'], refs: ['own-B', 'own-C', 'own-D', 'own-E'], refTotal: 9, summary: 's' });
    expect(formatCompactionHostSnapshot(snapshot({ branches: [one] })).split('\n')[1])
      .toBe('- ch-1-branch-1-1「angle」[confirmed]（證據：cited-A、own-C、own-D、own-E，共 9 個） s');
    expect(line(formatBranchIndex([one])!)).toBe('- ch-1-branch-1-1「angle」confirmed｜ref: cited-A、own-D、own-E（共 9 個）｜s');
    // 單行 byte 限制再略去代號時只寫完整總數，不另寫「另略」，也不截半。
    const long = entry({ reportedRefs: [`cited-${'a'.repeat(400)}`], refs: [`own-${'b'.repeat(400)}`, `own-${'c'.repeat(400)}`], refTotal: 12, summary: 's' });
    const clipped = formatCompactionHostSnapshot(snapshot({ branches: [long] }), 1_000);
    expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(1_000);
    expect(clipped).toContain('（證據：共 12 個）');
    expect(clipped).not.toContain('另略');
    expect(listed(clipped)).toEqual([]);
    // 重注整段上限 2 KiB：40 個分支各帶長代號時仍只列完整代號，明示引用在前。
    const many = Array.from({ length: 40 }, (_, i) => entry({ session: `ch-1-branch-1-${i}`, reportedRefs: [`cited-${'a'.repeat(40)}${i}`], refs: [`own-${'b'.repeat(40)}${i}`], refTotal: 5 }));
    const index = formatBranchIndex(many)!;
    expect(Buffer.byteLength(index)).toBeLessThanOrEqual(REINJECT_BRANCH_INDEX_MAX_BYTES);
    for (const row of index.split('\n').filter(l => l.startsWith('- '))) {
      expect(listed(row)[0]).toMatch(/^cited-a{40}\d+$/);
      for (const ref of listed(row)) expect(ref).toMatch(/^(cited-a{40}|own-b{40})\d+$/);
    }
  });
});

describe('摘要輸入、length 重試與極小空間', () => {
  const result = (id: string, content: string, over: { toolName?: string; isError?: boolean } = {}): AgentMessage =>
    ({ role: 'toolResult', toolCallId: id, toolName: over.toolName ?? 'ctf_job_run', content: [{ type: 'text', text: content }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }], isError: over.isError ?? false, timestamp: 1 });

  it('serializeForCtfSummary：忽略 system、思考與圖片，工具結果帶名稱與 toolCallId，長結果保留頭尾', () => {
    const text = serializeForCtfSummary([
      { role: 'system', content: 'SYSTEM-MARK', timestamp: 1 },
      { role: 'user', content: [{ type: 'text', text: 'USER-MARK' }, { type: 'image', data: 'aW1n', mimeType: 'image/png' }], timestamp: 1 },
      reply({ content: [{ type: 'thinking', thinking: 'THINK-MARK' }, { type: 'text', text: 'SAY-MARK' }, { type: 'toolCall', id: 'call_7', name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['true'] }] } }] }),
      result('call_7', `HEAD-MARK${'a'.repeat(5_000)}TAIL-MARK`),
      result('call_8', 'denied: job handle', { toolName: 'ctf_job_read', isError: true }),
      custom(`CUSTOM-MARK${'c'.repeat(3_000)}END-CUSTOM`)
    ]);
    expect(text.split('\n\n')).toEqual([
      '[User]: USER-MARK',
      '[Assistant]: SAY-MARK',
      '[Assistant tool calls]: ctf_job_run({"probes":[{"name":"p","argv":["true"]}]})',
      `[Tool result ctf_job_run id=call_7]: HEAD-MARK${'a'.repeat(1_591)}\n[... 1018 chars omitted ...]\n${'a'.repeat(2_391)}TAIL-MARK`,
      '[Tool result ctf_job_read id=call_8 [error]]: denied: job handle',
      `[User]: CUSTOM-MARK${'c'.repeat(1_989)}\n[... 1021 more characters truncated]`
    ]);
    for (const hidden of ['SYSTEM-MARK', 'THINK-MARK', 'aW1n', 'END-CUSTOM']) expect(text).not.toContain(hidden);
    // 剛好 4000 字元不裁；切點落在代理對中間時整個字元讓出。
    expect(serializeForCtfSummary([result('call_1', 'z'.repeat(4_000))])).toContain(`: ${'z'.repeat(4_000)}`);
    const emoji = serializeForCtfSummary([result('call_2', `${'a'.repeat(1_599)}😀${'b'.repeat(5_000)}😀${'c'.repeat(2_399)}`)]);
    expect(emoji).toContain(`: ${'a'.repeat(1_599)}\n[... `);
    expect(emoji.endsWith(`...]\n${'c'.repeat(2_399)}`)).toBe(true);
    expect(emoji).not.toMatch(/\p{Surrogate}/u);
  });

  it('摘要請求經由同一序列化：長工具結果尾端與 toolCallId 進得去', () => {
    const built = prompt({ messagesToSummarize: [result('call_9', `${'a'.repeat(9_000)}EXIT-STATUS-TAIL`)] })!;
    expect(block(built.userPrompt, 'earlier-conversation')).toContain('[Tool result ctf_job_run id=call_9]: ');
    expect(built.userPrompt).toContain('EXIT-STATUS-TAIL');
  });

  it('length 重試只把軟目標降半（至少 512、不高於原目標），輸出上限不變', () => {
    const large = { modelMaxTokens: 64_000, contextWindow: 384_000 };
    const first = prompt(large)!, retry = prompt({ ...large, retryAfterLength: true })!;
    expect(first.systemPrompt).toContain('以約 6000 tokens 為軟目標');
    expect(retry.systemPrompt).toContain('以約 3000 tokens 為軟目標');
    expect(retry.userPrompt).toContain('前一次摘要因長度截斷，這次限 16384 tokens 內，請精簡敘述至約 3000 tokens。');
    expect(retry.maxTokens).toBe(first.maxTokens);
    expect(prompt({ modelMaxTokens: 4_096, retryAfterLength: true })!.systemPrompt).toContain('以約 1228 tokens 為軟目標');
    expect(prompt({ modelMaxTokens: 300, retryAfterLength: true })!.systemPrompt).toContain('以約 180 tokens 為軟目標');
  });

  it('formatEvidenceLine 極小上限不超出、不切半截證據代號', () => {
    const body = 'y'.repeat(200);
    // 50 bytes：前綴剩不到一個省略號的空間，只留整個前綴；連前綴都放不下就只留行首。
    expect(formatEvidenceLine('- exp-1 [inconclusive]', ['work/http/response-1.bin'], body, 50)).toBe('- exp-1 [inconclusive]（證據：另略 1 項）');
    expect(formatEvidenceLine('- exp-12 [inconclusive]', Array.from({ length: 16 }, (_, i) => `call_${i}_1`), body, 50)).toBe('- exp-12 [inconclusive]');
    const refs = ['call_1_1', 'job-77'];
    for (let maxBytes = 0; maxBytes <= 120; maxBytes++) {
      const line = formatEvidenceLine('- note-1 [fact]', refs, body, maxBytes);
      expect(Buffer.byteLength(line), `${maxBytes}`).toBeLessThanOrEqual(maxBytes);
      for (const ref of refs) expect(line.includes(ref.slice(0, 3)), `${maxBytes} ${line}`).toBe(line.includes(ref));
      expect(line).not.toContain('\uFFFD');
    }
  });
});
