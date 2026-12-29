import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import {
  buildCtfCompactionPrompt, computeCompactionSettings, EMPTY_SNAPSHOT, formatCompactionHostSnapshot, formatContextProjection, headBytes,
  validateCompactionResponse, type CompactionHostSnapshot, type CompactionPromptInput
} from '../../apps/launcher/src/compaction.js';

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
    [128_000, 19_200, 15_000], [200_000, 30_000, 15_000], [256_000, 32_000, 15_000], [1_000_000, 32_000, 15_000]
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
  it('列出各類宿主事實；全空回空字串', () => {
    expect(formatCompactionHostSnapshot(EMPTY_SNAPSHOT)).toBe('');
    expect(formatCompactionHostSnapshot(snapshot({ task: '任務不在這裡' }))).toBe('');
    const text = formatCompactionHostSnapshot(snapshot({
      task: '任務不在這裡',
      notes: [{ id: 'note-1', kind: 'refuted', text: 'static route ruled out', evidence: ['call_1_1'] }, { id: 'note-2', kind: 'fact', text: 'no evidence', evidence: [] }],
      readFiles: [{ path: 'materials/a.txt', size: 40, nextCursor: '32' }],
      writtenFiles: ['work/solve.py'],
      jobs: [{ job: 'job-1', label: 'python3', state: 'exited', exitCode: 0 }],
      httpResponses: [{ resource: 'res-1', label: 'GET https://service.example.test/x', status: 404, bodyPath: 'work/http/1.bin' }],
      publications: [{ ref: 'ref-1', path: 'published/ref-1.bin', size: 12 }],
      loadedSkills: ['recon-investigation/SKILL.md'],
      deferredSkills: ['web-exploitation/references/xxe-and-xml-parsers.md']
    }));
    expect(text).toContain('- note-1 [refuted]（證據：call_1_1）static route ruled out');
    expect(text).toContain('- note-2 [fact] no evidence');
    expect(text).toContain('- materials/a.txt（40 bytes，下一頁 cursor 32）');
    expect(text).toContain('- work/solve.py');
    expect(text).toContain('Jobs（state／exit 為 last observed）:\n- job-1 python3（exited，exit 0）');
    expect(text).toContain('- res-1 GET https://service.example.test/x → 404（work/http/1.bin）');
    expect(text).toContain('- ref-1（published/ref-1.bin，12 bytes）');
    expect(text).toContain('- recon-investigation/SKILL.md');
    expect(text).toContain('- web-exploitation/references/xxe-and-xml-parsers.md');
    expect(text).not.toContain('任務不在這裡');
    expect(text).not.toContain('未列出');
  });

  it('證據過長時仍先保住 note 代號、類別與短證據，正文不被證據擠掉', () => {
    const long = Array.from({ length: 16 }, (_, i) => `call-${i}-${'e'.repeat(180)}`);
    const text = formatCompactionHostSnapshot(snapshot({ notes: [
      { id: 'note-1', kind: 'fact', text: `SHORT-BODY ${'b'.repeat(3_000)}`, evidence: ['call_9_1'] },
      ...[2, 3].map(i => ({ id: `note-${i}`, kind: 'fact', text: `BODY-${i} ${'b'.repeat(2_000)}`, evidence: long }))
    ] }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6 * 1024);
    expect(text.startsWith('Notes:\n- note-1 [fact]（證據：call_9_1）SHORT-BODY')).toBe(true);
    for (const i of [2, 3]) expect(text).toMatch(new RegExp(`- note-${i} \\[fact\\]（證據：call-0-[^\\n]*…）BODY-${i} b{100}`));
  });

  it('超過上限時保留最新的、寫明省略筆數，每一類都不被別類擠掉', () => {
    const notes = Array.from({ length: 60 }, (_, i) => note(i + 1, `${'x'.repeat(200)} #${i + 1}`));
    const text = formatCompactionHostSnapshot(snapshot({ notes, loadedSkills: ['web-exploitation/SKILL.md'] }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6 * 1024);
    expect(text).toContain('- note-60 [fact]');
    expect(text).not.toContain('- note-1 [fact]');
    expect(text).toContain('web-exploitation/SKILL.md');
    const listed = text.split('\n').filter(line => line.startsWith('- note-')).length;
    expect(text).toContain(`（另有 ${notes.length - listed} 筆較舊記錄因長度上限未列出）`);
    // 保留下來的是連續的最新區段。
    expect(text).toContain(`- note-${notes.length - listed + 1} [fact]`);
    expect(text).not.toContain(`- note-${notes.length - listed} [fact]`);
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

describe('formatContextProjection', () => {
  it('只列回查 handle（不含筆記），有索引記錄才附完整索引位置，總長受同一上限', () => {
    const readFiles = Array.from({ length: 100 }, (_, i) => ({ path: `materials/file-${i}-${'p'.repeat(80)}`, size: i, nextCursor: null }));
    const text = formatContextProjection({ ...EMPTY_SNAPSHOT, readFiles, loadedSkills: ['recon-investigation/SKILL.md'] });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6 * 1024);
    expect(text).toContain('materials/file-99-');
    expect(text).toContain('recon-investigation/SKILL.md');
    expect(text.split('\n').at(-1)).toBe('完整索引：work/.ctf-context.json（用 ctf_workspace_read 讀取）');
    const skillsOnly = formatContextProjection({ ...EMPTY_SNAPSHOT, loadedSkills: ['recon-investigation/SKILL.md'] });
    expect(skillsOnly).not.toContain('完整索引');
    expect(formatContextProjection(snapshot({ notes: [note(1)] }))).toBe('');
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

  it('工具結果前標上已綁定的工具名稱與呼叫 ID；超過 2000 字元照樣截斷，原訊息不變', () => {
    const toolResult: AgentMessage = {
      role: 'toolResult', toolCallId: 'call_7_1', toolName: 'ctf_job_run', isError: false, timestamp: 1,
      content: [{ type: 'text', text: `${'r'.repeat(2_500)}TAIL-MARK` }]
    };
    const failed: AgentMessage = { role: 'toolResult', toolCallId: 'call_8_1', toolName: 'ctf_workspace_read', isError: true, timestamp: 1, content: [{ type: 'text', text: 'denied: workspace path' }] };
    const before = structuredClone([toolResult, failed]);
    const built = prompt({ messagesToSummarize: [toolResult, failed] })!;
    const conversation = block(built.userPrompt, 'earlier-conversation')!;
    expect(conversation).toContain(`[Tool result]: [tool=ctf_job_run id=call_7_1] ${'r'.repeat(100)}`);
    expect(conversation).toContain('[Tool result]: [tool=ctf_workspace_read id=call_8_1 error] denied: workspace path');
    expect(conversation).not.toContain('TAIL-MARK');
    expect([toolResult, failed]).toEqual(before);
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
    // 2 bytes/token 的保守估算：(32000 - 1000) × 0.85 × 2。
    expect(Buffer.byteLength(built.systemPrompt) + Buffer.byteLength(built.userPrompt)).toBeLessThanOrEqual(52_700);
    expect(block(built.userPrompt, 'task')).toBe(task);
    expect(block(built.userPrompt, 'previous-summary')).toBe(previousSummary);
    expect(built.userPrompt).toContain(HEADINGS.at(-1)!);
    const conversation = /<conversation>\n([\s\S]*?)\n<\/conversation>/.exec(built.userPrompt)![1]!;
    const [head, tail] = conversation.split(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/) as [string, string];
    expect(head).toContain('HEAD-MARK');
    expect(tail).toContain('TAIL-MARK');
    expect(conversation).not.toContain('�');
    expect(Buffer.byteLength(head) / (Buffer.byteLength(head) + Buffer.byteLength(tail))).toBeCloseTo(0.2, 2);
  });

  it('固定區塊本身放不下時回傳 undefined', () => {
    expect(prompt({ previousSummary: 'p'.repeat(30_000), contextWindow: 16_000, modelMaxTokens: 1_000 })).toBeUndefined();
    expect(prompt({ contextWindow: 1_000, modelMaxTokens: 1_000 })).toBeUndefined();
  });

  it('摘要輸出上限取模型上限與 16384 的較小者', () => {
    expect(prompt({ modelMaxTokens: 100_000, contextWindow: 200_000 })!.maxTokens).toBe(16_384);
    expect(prompt({ modelMaxTokens: 1_000 })!.maxTokens).toBe(1_000);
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
