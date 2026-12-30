import { describe, expect, it } from 'vitest';
import {
  ActionTracker, ExplorationLedger, ExplorationRefused, formatExplorationContext, type ExplorationCandidate,
  type ExplorationSummary, type ToolRecordForTracker
} from '../../apps/launcher/src/exploration.js';

const candidate = (action: string): ExplorationCandidate => ({ action, expected_signal: `signal for ${action}`, cost: 'low', risk: 'none', reversible: true });
const planInput = (index = 0, count = 3) => ({
  goal: `test goal ${count}`, candidates: Array.from({ length: count }, (_, i) => candidate(`action-${i}`)),
  chosen_index: index, rationale: 'pick the smallest distinguishing experiment', premise: 'local fixture only'
});
const audit = (key: string, label: string, resultDigest: string, ref?: string) => ({
  actions: [{ key, label, resultDigest, ...(ref ? { ref } : {}) }]
});
const toolRecord = (tool: string, args: Record<string, unknown>, value: unknown, actionAudit?: ReturnType<typeof audit>, isError = false): ToolRecordForTracker => ({
  tool, args, value, isError, ...(actionAudit ? { audit: actionAudit } : {})
});
const writeRecord = (path: string, content: string, sha: string): ToolRecordForTracker => ({
  tool: 'ctf_workspace_write', args: { path, content }, isError: false, value: { path, size: content.length, sha256: sha }
});
const jobRecord = (argv: string[], resultDigest: string, job = 'job-1', value: unknown = { job, state: 'exited', exitCode: 0 }): ToolRecordForTracker => ({
  tool: 'ctf_job_run', args: { argv }, isError: false, value,
  audit: audit(`job:argv=${JSON.stringify(argv)}`, `job ${String(argv[0]).split('/').pop()}`, resultDigest, job)
});

describe('ExplorationLedger', () => {
  it('records plans and resolves with evidence while keeping refuted entries active', () => {
    const ledger = new ExplorationLedger(() => '2026-01-01T00:00:00.000Z');
    const planned = ledger.plan(planInput(1, 3));
    expect(planned).toMatchObject({ id: 'exp-1', chosenIndex: 1, status: 'planned', supersedes: [], supersededBy: null });
    expect(planned.candidates).toHaveLength(3);
    expect(ledger.active()).toEqual([expect.objectContaining({ id: 'exp-1', status: 'planned' })]);
    const { entry, superseded } = ledger.result({ id: 'exp-1', outcome: 'refuted', summary: 'response identical', evidence: ['work/http/1.bin'] });
    expect(superseded).toEqual([]);
    expect(entry).toMatchObject({ status: 'refuted', summary: 'response identical', evidence: ['work/http/1.bin'], resolvedAt: '2026-01-01T00:00:00.000Z' });
    expect(ledger.active()).toMatchObject([{ id: 'exp-1', status: 'refuted', summary: 'response identical' }]);
    expect(ledger.recentActive('exp-1')).toEqual([]);
    expect(ledger.recentActive(undefined, 8)).toHaveLength(1);
  });

  it('enforces the plan limit, schema bounds, chosen_index and duplicate resolution rules', () => {
    const ledger = new ExplorationLedger();
    for (let i = 0; i < 8; i++) expect(ledger.plan(planInput(i % 3, 3)).id).toBe(`exp-${i + 1}`);
    expect(() => ledger.plan(planInput())).toThrow(ExplorationRefused);
    expect(() => ledger.plan(planInput())).toThrow(/plan limit/);
    const bounds = new ExplorationLedger();
    for (const [input, pattern] of [
      [{ ...planInput(), candidates: [candidate('a'), candidate('b')] }, /candidates/],
      [{ ...planInput(), candidates: [candidate('a'), candidate('b'), candidate('c'), candidate('d'), candidate('e'), candidate('f')] }, /candidates/],
      [{ ...planInput(3, 3) }, /chosen_index/],
      [{ ...planInput(), chosen_index: -1 }, /chosen_index/],
      [{ ...planInput(), goal: 'x'.repeat(501) }, /goal/],
      [{ ...planInput(), rationale: 'x'.repeat(501) }, /rationale/],
      [{ ...planInput(), premise: 'x'.repeat(301) }, /premise/],
      [{ ...planInput(), candidates: [{ ...candidate('a'), action: 'x'.repeat(301) }, candidate('b'), candidate('c')] }, /action/],
      [{ ...planInput(), candidates: [{ ...candidate('a'), expected_signal: 'x'.repeat(301) }, candidate('b'), candidate('c')] }, /expected_signal/]
    ] as const) expect(() => bounds.plan(input as never)).toThrow(pattern);

    const fresh = new ExplorationLedger();
    fresh.plan(planInput());
    expect(() => fresh.result({ id: 'exp-99', outcome: 'confirmed', summary: 'x' })).toThrow(/result id/);
    expect(fresh.result({ id: 'exp-1', outcome: 'inconclusive', summary: 'not enough evidence' }).entry.status).toBe('inconclusive');
    expect(() => fresh.result({ id: 'exp-1', outcome: 'confirmed', summary: 'again' })).toThrow(/already resolved/);
    expect(() => fresh.result({ id: 'exp-1', outcome: 'confirmed', summary: 'x'.repeat(501) })).toThrow(/already resolved/);
    const lengthLedger = new ExplorationLedger();
    lengthLedger.plan(planInput());
    for (const input of [
      { id: 'exp-1', outcome: 'confirmed' as const, summary: 'x'.repeat(501) },
      { id: 'exp-1', outcome: 'confirmed' as const, summary: 'ok', evidence: Array.from({ length: 17 }, () => 'e') },
      { id: 'exp-1', outcome: 'confirmed' as const, summary: 'ok', evidence: ['x'.repeat(201)] },
      { id: 'exp-1', outcome: 'confirmed' as const, summary: 'ok', supersedes: Array.from({ length: 17 }, () => 'exp-1') }
    ]) expect(() => lengthLedger.result(input)).toThrow(ExplorationRefused);
  });

  it('validates supersedes: no self, unknown or already superseded entries', () => {
    const ledger = new ExplorationLedger();
    ledger.plan(planInput()); ledger.plan(planInput()); ledger.plan(planInput());
    expect(() => ledger.result({ id: 'exp-1', outcome: 'confirmed', summary: 'x', supersedes: ['exp-1'] })).toThrow(/supersedes self/);
    expect(() => ledger.result({ id: 'exp-1', outcome: 'confirmed', summary: 'x', supersedes: ['exp-42'] })).toThrow(/unknown/);
    const first = ledger.result({ id: 'exp-1', outcome: 'confirmed', summary: 'first', supersedes: ['exp-2'] });
    expect(first.superseded).toEqual(['exp-2']);
    expect(ledger.get('exp-2')?.supersededBy).toBe('exp-1');
    expect(ledger.active().map(item => item.id)).toEqual(['exp-1', 'exp-3']);
    expect(() => ledger.result({ id: 'exp-2', outcome: 'refuted', summary: 'late' })).toThrow(/already superseded/);
    expect(() => ledger.result({ id: 'exp-3', outcome: 'refuted', summary: 'x', supersedes: ['exp-2'] })).toThrow(/already superseded/);
    expect(() => ledger.result({ id: 'exp-1', outcome: 'confirmed', summary: 'x', supersedes: ['exp-3'] })).toThrow(/already resolved/);
    // 反向 supersede 已解析的條目可行；舊條目從 active 移除。
    ledger.plan(planInput());
    const replace = ledger.result({ id: 'exp-4', outcome: 'inconclusive', summary: 'new premise', supersedes: ['exp-1'] });
    expect(replace.superseded).toEqual(['exp-1']);
    expect(ledger.active().map(item => item.id)).toEqual(['exp-3', 'exp-4']);
    expect(ledger.active().map(item => item.id)).toContain('exp-3');
    expect(ledger.active().find(item => item.id === 'exp-3')?.status).toBe('planned');
  });

  it('formats at most 12 active entries and 6 KiB for compaction, including refuted entries', () => {
    const summaries: ExplorationSummary[] = Array.from({ length: 15 }, (_, i) => ({
      id: `exp-${i + 1}`, goal: `goal-${i + 1}`, chosen: candidate(`a-${i}`), rationale: 'r', status: i === 3 ? 'refuted' : 'planned',
      ...(i === 3 ? { summary: 'ruled out route' } : {}), evidence: [], supersedes: [], at: '2026-01-01T00:00:00.000Z'
    }));
    const formatted = formatExplorationContext(summaries)!;
    expect(formatted.text).toContain('exp-15');
    expect(formatted.text).not.toContain('- exp-1 [');
    expect(formatted.text).toContain('exp-4 [refuted] goal-4｜動作：a-3：ruled out route');
    expect(formatted.includedIds).toHaveLength(12);
    expect(formatted.includedIds).not.toContain('exp-1');
    expect(formatted.includedIds).toContain('exp-4');
    expect(Buffer.byteLength(formatted.text)).toBeLessThanOrEqual(6 * 1024);
    const tiny = formatExplorationContext([{ ...summaries[0]!, goal: 'x'.repeat(500) }], 12, 200)!;
    expect(Buffer.byteLength(tiny.text)).toBeLessThanOrEqual(200);
    expect(tiny.includedIds).toEqual(['exp-1']);

    // 超過 6 KiB 時只回報真的寫進文字的 id，並註明省略筆數。
    const long = Array.from({ length: 8 }, (_, i) => ({
      ...summaries[0]!, id: `exp-${i + 1}`, goal: `目標-${i + 1}-${'長'.repeat(300)}`, summary: '結'.repeat(500),
      status: 'refuted' as const, chosen: candidate('a')
    }));
    const capped = formatExplorationContext(long)!;
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(6 * 1024);
    expect(capped.includedIds.length).toBeLessThan(8);
    expect(capped.omittedCount).toBe(8 - capped.includedIds.length);
    expect(capped.text).toContain('未列出');
    for (const id of capped.includedIds) expect(capped.text).toContain(`- ${id} [`);
    for (let i = 0; i < 8; i++) {
      const id = `exp-${i + 1}`;
      if (!capped.includedIds.includes(id)) expect(capped.text).not.toContain(`- ${id} [`);
    }
    expect(formatExplorationContext([])).toBeUndefined();
  });
});

describe('formatExplorationContext 證據前置', () => {
  const base: ExplorationSummary = {
    id: 'exp-1', goal: 'goal-1', chosen: candidate('a-1'), rationale: 'r', status: 'refuted', summary: 'ruled out',
    evidence: ['work/http/1.bin', 'call_2_1'], supersedes: [], at: '2026-01-01T00:00:00.000Z'
  };

  it('puts whole evidence refs before the text and clips bodies only when the section exceeds its limit', () => {
    expect(formatExplorationContext([base])!.text).toBe('先前的對話已壓縮。以下是仍有效的探索紀錄：\n- exp-1 [refuted]（證據：work/http/1.bin、call_2_1） goal-1｜動作：a-1：ruled out');
    // 單筆超過四分之一但整段放得下：不裁。
    const long = { ...base, summary: '結'.repeat(1_000) };
    expect(formatExplorationContext([long])!.text.endsWith(`：${long.summary}`)).toBe(true);
    // 整段超限：各筆裁正文，證據代號整個保留或整個略去。
    const refs = Array.from({ length: 16 }, (_, i) => `work/http/${i}-${'r'.repeat(180)}.bin`);
    const many = Array.from({ length: 5 }, (_, i) => ({ ...base, id: `exp-${i + 1}`, summary: '結'.repeat(1_000), evidence: refs }));
    const formatted = formatExplorationContext(many)!;
    expect(Buffer.byteLength(formatted.text)).toBeLessThanOrEqual(6 * 1024);
    expect(formatted.includedIds).toContain('exp-5');
    expect(formatted.includedIds).not.toContain('exp-1');
    for (const line of formatted.text.split('\n').filter(item => item.startsWith('- exp-'))) {
      const items = /（證據：([^）]*)）/.exec(line)![1]!.split('、');
      expect(items.slice(0, -1).every(item => refs.includes(item))).toBe(true);
      expect(items.at(-1)).toBe(`另略 ${refs.length - items.length + 1} 項`);
      expect(line).toContain('） goal-1');
      expect(line.endsWith('…')).toBe(true);
    }
  });
});

describe('ActionTracker', () => {
  it('reminds on the second identical job result but not on a different result', () => {
    const tracker = new ActionTracker();
    const record = jobRecord(['sh', '-c', 'printf ok'], 'digest-1');
    expect(tracker.ingest([record])).toEqual([]);
    const events = tracker.ingest([record]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'exploration.duplicate', occurrence: 2, threshold: 2, reminded: true, tool: 'ctf_job_run', ref: 'job-1' });
    expect(events[0]!.label).toBe('job sh');
    const reminder = tracker.peekReminder();
    expect(reminder?.text).toContain('ref: job-1');
    expect(reminder?.text).toContain('同一個 job 操作已重複');
    expect(reminder!.text.length).toBeLessThanOrEqual(600);
    // 同參數但結果不同：新結果不提醒。
    expect(tracker.ingest([jobRecord(['sh', '-c', 'printf ok'], 'digest-2', 'job-2')])).toEqual([]);
    // 同一 (動作,結果) 只提醒一次；第 3 次只記 trace。
    const third = tracker.ingest([record]);
    expect(third).toHaveLength(1);
    expect(third[0]!.reminded).toBe(false);
    expect(tracker.reminderCount).toBe(1);
    expect(tracker.pendingReminderCount).toBe(1);
  });

  it('does not treat a job with different written-file content hashes as the same action', () => {
    const tracker = new ActionTracker();
    const argv = ['python3', 'work/solve.py'];
    const run = jobRecord(argv, 'same-output', 'job-a');
    tracker.ingest([writeRecord('work/solve.py', 'print(1)', 'hash-v1'), run]);
    expect(tracker.ingest([run])).toHaveLength(1);
    // 改寫檔案後指紋改變，即使 argv 與輸出相同也不應誤報重複。
    const runB = jobRecord(argv, 'same-output', 'job-b');
    expect(tracker.ingest([writeRecord('work/solve.py', 'print(2)', 'hash-v2'), runB])).toEqual([]);
    expect(tracker.writtenPaths().has('work/solve.py')).toBe(true);
  });

  it('moves a rewritten path to the end of writtenFiles without changing its fingerprint rules', () => {
    const tracker = new ActionTracker();
    tracker.ingest([writeRecord('work/a.py', '1', 'hash-a1'), writeRecord('work/b.py', '1', 'hash-b1'), writeRecord('work/c.py', '1', 'hash-c1')]);
    tracker.ingest([writeRecord('work/a.py', '2', 'hash-a2')]);
    expect([...tracker.writtenFiles().keys()]).toEqual(['work/b.py', 'work/c.py', 'work/a.py']);
    expect(tracker.writtenFingerprint()).toBe('work/a.py:hash-a2,work/b.py:hash-b1,work/c.py:hash-c1');
    // 失敗的寫入不改變順序。
    tracker.ingest([{ ...writeRecord('work/b.py', '3', 'hash-b3'), isError: true }]);
    expect([...tracker.writtenFiles().keys()]).toEqual(['work/b.py', 'work/c.py', 'work/a.py']);
  });

  it('normalizes workspace read cursor (empty vs 0), tracks from-start rereads and ignores failures', () => {
    const tracker = new ActionTracker();
    const value = { path: 'materials/numbers.txt', size: 3, text: '1 2', offset: 0, nextCursor: null, done: true };
    const first = toolRecord('ctf_workspace_read', { path: 'materials/numbers.txt' }, value, audit('read:materials/numbers.txt:cursor=0', 'read materials/numbers.txt', 'digest-r', 'materials/numbers.txt'));
    expect(tracker.ingest([first])).toEqual([]);
    const second = toolRecord('ctf_workspace_read', { path: 'materials/numbers.txt', cursor: '0' }, value, audit('read:materials/numbers.txt:cursor=0', 'read materials/numbers.txt', 'digest-r', 'materials/numbers.txt'));
    const events = tracker.ingest([second]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reminded: true, readFromStart: 2 });
    expect(tracker.readFromStartCount('materials/numbers.txt')).toBe(2);
    expect(tracker.ingest([toolRecord('ctf_workspace_read', { path: 'materials/numbers.txt', cursor: '1' }, value, audit('read:materials/numbers.txt:cursor=1', 'read materials/numbers.txt', 'digest-r', 'materials/numbers.txt'))])).toEqual([]);
    expect(tracker.ingest([toolRecord('ctf_workspace_list', {}, { entries: [] }, audit('list:', 'list (roots)', 'x'), true)])).toEqual([]);
  });

  it('reminds on HTTP only from the third identical result and includes bodyPath ref', () => {
    const tracker = new ActionTracker();
    const args = { url: 'https://service.example.test/items?token=query-secret', method: 'GET' };
    const record = toolRecord('ctf_http_request', args, { status: 200, bodyPath: 'work/http/1.bin' },
      audit('http:GET /items?token=query-secret', 'HTTP GET https://service.example.test/items', '200:digest', 'work/http/1.bin'));
    expect(tracker.ingest([record])).toEqual([]);
    expect(tracker.ingest([record])).toEqual([]);
    const events = tracker.ingest([record]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reminded: true, occurrence: 3, threshold: 3, tool: 'ctf_http_request', ref: 'work/http/1.bin' });
    expect(events[0]!.label).not.toContain('query-secret');
    const reminder = tracker.peekReminder();
    expect(reminder?.text).toContain('work/http/1.bin');
    expect(reminder?.text).not.toContain('query-secret');
  });

  it('uses a compaction-specific reminder after compaction instead of asking to look up an old result', () => {
    const tracker = new ActionTracker();
    const record = jobRecord(['python3', 'work/a.py'], 'digest-c', 'job-c');
    expect(tracker.ingest([record])).toEqual([]);
    tracker.noteCompaction();
    const second = tracker.ingest([record]);
    expect(second[0]).toMatchObject({ reminded: true, compaction: true });
    const reminder = tracker.peekReminder();
    expect(reminder?.text).toContain('先寫 ctf_note_write 記錄結論，再決定是否重讀');
    expect(reminder?.text).toContain('ref: job-c');
    expect(reminder?.text).not.toContain('先確認既有輸出');
    // 同一 (動作,結果) 只提醒一次：再重複只記 trace。
    const third = tracker.ingest([record]);
    expect(third[0]).toMatchObject({ reminded: false });
  });

  it('caps reminders at five per challenge and merges at most three items within 600 chars', () => {
    const tracker = new ActionTracker();
    for (let i = 0; i < 6; i++) {
      const record = jobRecord(['node', `work/job-${i}.js`], `digest-${i}`, `job-${i}`);
      tracker.ingest([record]);
      const events = tracker.ingest([record]);
      expect(events[0]!.reminded).toBe(i < 5);
    }
    expect(tracker.reminderCount).toBe(5);
    expect(tracker.pendingReminderCount).toBe(5);
    const merged = tracker.peekReminder(3, 600)!;
    expect(merged.items).toHaveLength(3);
    expect(merged.text.length).toBeLessThanOrEqual(600);
    expect(merged.text.split('\n')).toHaveLength(3);
    tracker.commitReminder(merged.items);
    expect(tracker.pendingReminderCount).toBe(2);
  });

  it('keeps trace labels free of query strings, header values, body and later argv', () => {
    const tracker = new ActionTracker();
    const record = jobRecord(['python3', '-c', 'Authorization: Bearer secret-arg-body'], 'digest-safe', 'job-x');
    tracker.ingest([record]);
    const events = tracker.ingest([record]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('secret-arg-body');
    expect(serialized).not.toContain('Authorization');
    expect(events[0]!.label).toBe('job python3');
    expect(events[0]).not.toHaveProperty('key');
    expect(events[0]).not.toHaveProperty('resultDigest');
  });
});
