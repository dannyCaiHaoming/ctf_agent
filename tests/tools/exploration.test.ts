import { describe, expect, it } from 'vitest';
import { ActionTracker, type ToolRecordForTracker } from '../../apps/launcher/src/exploration.js';
import { Trace } from '../../apps/launcher/src/trace.js';
import { RunView } from '../../scripts/trace.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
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

describe('舊 run 的探索事件', () => {
  it('plan／result／inject 欄位仍可由 RunView.exploration() 讀取', () => {
    const directory = temp.tempDir('exploration-legacy-'), trace = new Trace(directory, []);
    const at = { session: 's', role: 'solver', challenge: 'c' };
    trace.event('exploration.plan', { ...at, toolCallId: 'call_1_1', id: 'exp-1', goal: 'old goal', candidateCount: 3, chosenIndex: 1, chosenAction: 'action-1', cost: 'low', risk: 'none', reversible: true, premise: 'old premise', activeCount: 1 });
    trace.event('exploration.result', { ...at, toolCallId: 'call_2_1', id: 'exp-1', outcome: 'refuted', superseded: [], activeCount: 1, summary: 'ruled out', evidence: ['work/http/1.bin'] });
    trace.event('exploration.inject', { ...at, trigger: 'compaction', items: ['exp-1'], message: 's/message-1' });
    trace.event('message.delivered', { ...at, message: 's/message-1', request: 5, messageIndex: 2 });
    trace.close();
    expect(RunView.open(directory).exploration()).toMatchObject({
      plans: [{ id: 'exp-1', goal: 'old goal', candidateCount: 3, chosenIndex: 1, chosenAction: 'action-1', cost: 'low', risk: 'none', reversible: true, premise: 'old premise', activeCount: 1, toolCallId: 'call_1_1' }],
      results: [{ id: 'exp-1', outcome: 'refuted', superseded: [], activeCount: 1, summary: 'ruled out', evidence: ['work/http/1.bin'], toolCallId: 'call_2_1' }],
      duplicates: '未發生',
      injections: [{ trigger: 'compaction', items: ['exp-1'], message: 's/message-1', status: '已注入（第 5 次請求）' }]
    });
  });
});
