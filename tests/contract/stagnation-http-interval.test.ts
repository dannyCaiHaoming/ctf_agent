import { describe, expect, it } from 'vitest';
import type { AuditRecord } from '../../apps/launcher/src/control-service.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { renderProgressMarkdown } from '../../apps/launcher/src/progress/markdown.js';
import { stagnation, type StagnationSignal } from '../../apps/launcher/src/progress/stagnation.js';
import { bindSession, createStubService, createToolCaller } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// V25 §3.3：距上次 HTTP 呼叫以來的 job 結算數，只看宿主事件的呼叫層級事實。全為合成審計，不執行任何工具。
const temp = useTempCleanup();
const NOTE = (n: number) => `；距上次 HTTP 呼叫完成或逾時以來，結束或逾時的 job.run 共 ${n} 次`;
// V32：未寫過 hypotheses 時附在行尾的呼叫級計數。
const NO_HYP_NOTE = (n: number) => `；尚未寫入 hypotheses（已完成或逾時的 HTTP／job 呼叫共 ${n} 次）`;
type Entry = [op: string, detail: Record<string, unknown>, over?: Partial<AuditRecord>];

let calls = 0;
const settled = (tool: string, result: string, detail: Record<string, unknown> = {}, over: Partial<AuditRecord> = {}): Entry =>
  ['tool.settled', { callID: `c${++calls}`, tool, result, outcomeFingerprint: 'ab12', ...detail }, over];
const http = (result = 'completed', detail = {}, over = {}) => settled('http.request', result, detail, over);
const batch = (result = 'completed', detail = {}, over = {}) => settled('http.batch', result, detail, over);
const job = (result = 'exited', detail: Record<string, unknown> = { exitCode: 0 }, over = {}) => settled('job.run', result, detail, over);
const closure = (over = {}): Entry => ['solver.closure', { challengeId: 'X', trigger: 'turn_model_calls' }, over];
const on = (challengeId: string) => ({ challengeId });

const audit = (entries: Entry[]): AuditRecord[] => entries.map(([op, detail, over], i) =>
  ({ seq: i + 1, t: i, at: 1_900_000_000_000 + i, sessionID: 's1', op, allow: true, role: 'domain-solver', challengeId: 'X', detail, ...over }));
const signals = (entries: Entry[]) => stagnation(projectAudit(audit(entries), 'A'));
const interval = (entries: Entry[], challenge = 'X') => signals(entries).find(s => s.challenge === challenge)?.jobsSinceLastHttpCall;
const markdown = (entries: Entry[]) => renderProgressMarkdown(projectAudit(audit(entries), 'A'),
  { status: 'completed', model: 'fake/model', budget: { maxModelCalls: 1, maxObservableTokens: 1 }, usage: { availability: 'reported', observableTokens: 0, lowerBound: false } });
const line = (entries: Entry[], challenge = 'X') => markdown(entries).split('\n').find(l => l.startsWith(`- \`${challenge}\`: `) && !l.includes('最後事件'));

describe('V25 §3.3：jobsSinceLastHttpCall', () => {
  it('跨 workbook 寫入、新產物與 Critic note 累加；這些事件只影響各自的既有計數', () => {
    const entries: Entry[] = [closure(), http(), job()];
    const step = (...more: Entry[]) => { entries.push(...more); return signals(entries)[0]!; };
    expect(step()).toMatchObject({ toolsSinceWorkbookChange: 2, closuresSinceReview: 1, jobsSinceLastHttpCall: 1 });
    expect(step(['workbook.entry', { challenge: 'X', slot: 'facts', id: 1, sequence: 1 }])).toMatchObject({ toolsSinceWorkbookChange: 0, jobsSinceLastHttpCall: 1 });
    expect(step(job('exited', { exitCode: 2 }), ['artifact.published', { ref: 'r', sha256: 'f'.repeat(64) }])).toMatchObject({ toolsSinceWorkbookChange: 0, jobsSinceLastHttpCall: 2 });
    expect(step(job(), ['progress.note', { challenge: 'X', stage: 'recovery', route: 'continue', summary: 'synthetic' }, { role: 'recovery-critic' }]))
      .toMatchObject({ toolsSinceWorkbookChange: 1, closuresSinceReview: 0, jobsSinceLastHttpCall: 3 });
    expect(step(closure())).toMatchObject({ jobsSinceLastHttpCall: 3 });
    expect(line(entries)).toMatch(new RegExp(`觸發探索 closure 1 次${NOTE(3)}${NO_HYP_NOTE(4)}$`));
    const digest = progressDigest(audit(entries), { runId: 'A', limit: 1 });
    expect(digest.recent).toHaveLength(1);
    expect(digest.stagnation).toEqual(signals(entries));
  });

  it('completed 與 timeout 的 http.request／http.batch 都歸零，歸零值保留 0；歸零不看批次子項狀態', () => {
    for (const call of [http(), http('timeout'), batch(), batch('timeout')]) {
      expect(interval([call, job(), job()])).toBe(2);
      expect(interval([http(), job(), call])).toBe(0);
    }
    expect(line([http(), job(), http()])).toMatch(new RegExp(`${NOTE(0)}${NO_HYP_NOTE(3)}$`));
  });

  it('只有 exited／timed_out 的 job 計入，不論 exit code；其他終態與其他工具不計', () => {
    expect(interval([http(), job('exited', { exitCode: 9 }), job('timed_out', {})])).toBe(2);
    expect(interval([http(), job('failed_to_start', {}), job('cancelled', {}), settled('job.wait', 'exited'), settled('workspace.write', 'completed')])).toBe(0);
  });

  it('未完成的 HTTP 呼叫不歸零也不啟動；denied 與 unknown 事件不計', () => {
    for (const result of ['connection_refused', 'connection_reset', 'cancelled']) {
      expect(interval([http(result), job()])).toBeUndefined();
      expect(interval([http(), job(), http(result)])).toBe(1);
    }
    const denied = { allow: false };
    expect(interval([http('completed', {}, denied), job()])).toBeUndefined();
    expect(interval([http(), job('exited', {}, denied), job('exited', {}, { allow: false, reason: 'cleanup_unknown' })])).toBe(0);
  });

  it('cleanup_unknown 本身不計，之後遲到的終態依事件各計一次', () => {
    const lost = job('cleanup_unknown', {}, { allow: false });
    expect(interval([http(), lost])).toBe(0);
    expect(interval([http(), lost, job('exited'), lost, job('timed_out', {})])).toBe(2);
  });

  it('缺結果指紋的事件仍計入新統計，既有指紋統計不變', () => {
    const bare = { outcomeFingerprint: undefined };
    const [signal] = signals([job(), http('completed', bare), job('exited', bare), job('exited', bare)]);
    expect(signal).toEqual({ challenge: 'X', consecutiveSameOutcome: 1, lastRepeatedTool: null, toolsSinceWorkbookChange: 1, closuresSinceReview: 0, repeatedOutcomes: [], jobsSinceLastHttpCall: 2,
      callsSinceLastHypothesis: 4, hypothesisWritten: false });
  });

  it('沒有合格 HTTP 歷史時完全省略欄位與文案', () => {
    const entries = [job(), http('connection_refused')];
    expect(Object.keys(signals(entries)[0]!)).toEqual(['challenge', 'consecutiveSameOutcome', 'lastRepeatedTool', 'toolsSinceWorkbookChange', 'closuresSinceReview', 'repeatedOutcomes',
      'callsSinceLastHypothesis', 'hypothesisWritten'] satisfies Array<keyof StagnationSignal>);
    expect(line(entries)).toBe(`- \`X\`: 最近連續相同結果 1 次；距上次工作簿條目／新產物發布已執行 2 次${NO_HYP_NOTE(1)}`);
  });

  it('各題獨立，穿插事件不改變既有列的順序', () => {
    const entries = [batch('completed', {}, on('X')), job('exited', {}, on('Y')), job('exited', {}, on('X')), http('completed', {}, on('Y'))];
    expect(signals(entries).map(s => [s.challenge, s.jobsSinceLastHttpCall])).toEqual([['Y', 0], ['X', 1]]);
    // closure 先登記的題目排在前面；time_reserve 不計數，也不佔位置。
    const order = (trigger: string) => signals([['solver.closure', { challengeId: 'Y', trigger }, on('Y')], job(), job('exited', {}, on('Y'))])
      .map(s => [s.challenge, s.closuresSinceReview]);
    expect(order('turn_model_calls')).toEqual([['Y', 1], ['X', 0]]);
    expect(order('time_reserve')).toEqual([['X', 0], ['Y', 0]]);
  });

  it('只有 http.batch 不成列；有 closure 時走無指紋分支並附上文案', () => {
    expect(signals([batch()])).toEqual([]);
    expect(markdown([batch()])).toContain('- 尚無 http.request／job.run 結果指紋。');
    expect(line([batch(), closure()])).toBe(`- \`X\`: 無工具結果指紋；自上次 Critic／候選後觸發探索 closure 1 次${NOTE(0)}${NO_HYP_NOTE(1)}`);
  });

  it('progress.read 帶出同一統計，小 limit 不截短', async () => {
    const service = createStubService(temp.tempDir('http-interval-'), { expiresAt: Date.now() + 60_000, budget: { maxModelCalls: 5, maxObservableTokens: 100 } });
    temp.register(() => service.stopAll('test'));
    service.bindRoot('root');
    bindSession(service, 'sx', 'domain-solver', 'X');
    for (const [op, detail] of [http(), job(), job()]) internalsOf(service).record('sx', op, true, undefined, detail);
    const { call } = createToolCaller(service);
    const reply = await call('root', 'progress.read', { limit: 1 }) as { recent: unknown[]; stagnation: StagnationSignal[] };
    expect(reply.recent).toHaveLength(1);
    expect(reply.stagnation).toEqual([expect.objectContaining({ challenge: 'X', jobsSinceLastHttpCall: 2 })]);
  });
});
