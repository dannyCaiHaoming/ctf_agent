// 唯讀查詢 CLI 的契約（V35 §3A）：篩選語義、二次去敏、路徑與損壞檔的拒絕、跟隨模式與入口。
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { redactProgressText } from '../../apps/launcher/src/progress/redaction.js';
import type { ProgressEvent } from '../../apps/launcher/src/progress/types.js';
import type { AuditRecord } from '../../apps/launcher/src/control/types.js';
import { followProgress, runCli } from '../../scripts/run-query-lib.js';
// 只為型別檢查：tsconfig 不收 scripts/，經由測試匯入才會檢查到入口。
import type {} from '../../scripts/run-query.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temp = useTempCleanup();

const T0 = Date.parse('2026-01-02T03:04:05.000Z');
const SECRET = 'flag{synthetic-run-query}';
const HIDDEN = 'synthetic-hidden-detail';
const FREE_TEXT = 'synthetic-free-text';

const record = (seq: number, op: string, over: Partial<AuditRecord> = {}): AuditRecord =>
  ({ seq, t: seq * 1000, at: T0 + seq * 1000, sessionID: 's1', op, allow: true, ...over });
const solver = { role: 'domain-solver', challengeId: 'X' } as const;

const RECORDS: readonly AuditRecord[] = [
  record(1, 'bind', { sessionID: 'root', role: 'coordinator', detail: { role: 'coordinator', via: 'root' } }),
  record(2, 'model.call', { ...solver, detail: { admitNo: 1, role: 'domain-solver', requestKind: 'primary', extra: HIDDEN } }),
  record(3, 'tool.registered', { ...solver, detail: { callID: 'c1', tool: 'workspace.read', safeArgs: { path: SECRET, nested: { note: SECRET } } } }),
  record(4, 'tool.settled', { ...solver, detail: { callID: 'c1', tool: 'workspace.read', result: 'completed' } }),
  record(5, 'solver.checkpoint', { ...solver, detail: { challengeId: 'X', execution: 'e1', reason: 'turn_model_calls', primaryCalls: 1 } }),
  record(6, 'solver.closure', { ...solver, detail: { challengeId: 'X', execution: 'e1', trigger: 'checkpoint_grace_exhausted' } }),
  record(7, 'tool.before', { ...solver, allow: false, reason: `over limit\nsecond\u001b[31m ${SECRET}`, detail: { tool: 'job.run', hidden: HIDDEN } }),
  record(8, 'model.child_isolated', { sessionID: 'root', detail: { ref: 'r1', role: 'domain-solver', challenge: 'X', reason: 'child_provider_error' } }),
  record(9, 'progress.note', { sessionID: 'root', role: 'coordinator', detail: { stage: 'work', route: 'continue', summary: FREE_TEXT, challenge: 'X' } }),
  record(10, 'run.end', { sessionID: 'root', detail: { endReason: 'budget', rounds: 2 } }),
];

const RUN = { runId: 'run-synthetic', status: 'failed', stopReason: 'budget', endReason: 'budget', hostRounds: 2, model: 'fake/model', admittedModelCalls: 3,
  usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, reasoning_tokens: 2, lowerBound: false } };

const jsonl = (events: readonly unknown[]) => events.map(event => `${JSON.stringify(event)}\n`).join('');

interface Parts { run?: unknown; progress?: string; audit?: string }

/** 預設三個檔案都有：`progress.jsonl` 與稽核檔來自同一組紀錄。以 `undefined` 覆寫即不寫該檔。 */
function runDirectory(parts: Parts = {}): string {
  const dir = temp.tempDir('run-query-');
  const files: Parts = { run: RUN, progress: jsonl(projectAudit(RECORDS, RUN.runId)), audit: JSON.stringify(RECORDS), ...parts };
  mkdirSync(join(dir, 'state'));
  mkdirSync(join(dir, 'evidence'));
  if (files.run !== undefined) writeFileSync(join(dir, 'state', 'run.json'), typeof files.run === 'string' ? files.run : JSON.stringify(files.run));
  if (files.progress !== undefined) writeFileSync(join(dir, 'progress.jsonl'), files.progress);
  if (files.audit !== undefined) writeFileSync(join(dir, 'evidence', 'control-audit.json'), files.audit);
  return dir;
}

async function cli(...argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await runCli(argv, { stdout: line => out.push(line), stderr: line => err.push(line) });
  return { code, out, err: err.join('\n'), all: [...out, ...err].join('\n') };
}

const events = async (...argv: string[]) => {
  const result = await cli('events', ...argv, '--format', 'jsonl');
  expect(result.code).toBe(0);
  return result.out.map(line => JSON.parse(line) as ProgressEvent);
};
const seqs = async (...argv: string[]) => (await events(...argv)).map(event => event.seq);
const summaryOf = async (...argv: string[]) => {
  const result = await cli('summary', ...argv, '--json');
  expect(result.code).toBe(0);
  return JSON.parse(result.out[0]!) as Record<string, unknown>;
};

function redacted(value: unknown): unknown {
  if (typeof value === 'string') return redactProgressText(value);
  if (Array.isArray(value)) return value.map(redacted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactProgressText(key), redacted(item)]));
}

describe('run-query summary', () => {
  it('reports run fields, counts, denials and triggers from run.json and progress', async () => {
    const summary = await summaryOf(runDirectory());
    expect(summary).toEqual({
      runId: 'run-synthetic', source: 'run.json+progress', runJsonMissing: false, status: 'failed', stopReason: 'budget', endReason: 'budget', hostRounds: 2,
      model: 'fake/model', admittedModelCalls: 3, usage: { availability: 'reported', observableTokens: 17, lowerBound: false },
      eventCount: 10, opCounts: { bind: 1, 'model.call': 1, 'model.child_isolated': 1, 'progress.note': 1, 'run.end': 1, 'solver.checkpoint': 1,
        'solver.closure': 1, 'tool.before': 1, 'tool.registered': 1, 'tool.settled': 1 },
      deniedCount: 1, denialsByOpReason: [{ op: 'tool.before', reason: 'over limit\nsecond\u001b[31m <redacted-flag>', count: 1 }],
      closureTriggers: { checkpoint_grace_exhausted: 1 }, checkpointReasons: { turn_model_calls: 1 }, childIsolations: 1,
    });
  });

  it('prints a text report with control characters escaped', async () => {
    const result = await cli('summary', runDirectory());
    expect(result.code).toBe(0);
    expect(result.out).toContain('denied 1x tool.before: over limit\\u000asecond\\u001b[31m <redacted-flag>');
    expect(result.out.join('\n')).toContain('observableTokens: 17');
  });

  it('keeps unobtainable usage as null instead of zero', async () => {
    const unavailable = await summaryOf(runDirectory({ run: { ...RUN, usageTotal: { availability: 'unavailable', input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, lowerBound: true } } }));
    expect(unavailable.usage).toEqual({ availability: 'unavailable', observableTokens: null, lowerBound: true });
    // `reported` 但少任一計數欄位時不可把缺值當 0：整組 observableTokens 記 null。
    const partial = await summaryOf(runDirectory({ run: { ...RUN, usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, lowerBound: false } } }));
    expect(partial.usage).toEqual({ availability: 'reported', observableTokens: null, lowerBound: false });
    const cancelled = await summaryOf(runDirectory({ run: { runId: 'run-synthetic', status: 'cancelled', stopReason: 'user_cancelled' }, progress: undefined, audit: undefined }));
    expect(cancelled).toMatchObject({ source: 'run.json', status: 'cancelled', hostRounds: null, endReason: null, model: 'unavailable', eventCount: 0,
      usage: { availability: 'unavailable', observableTokens: null, lowerBound: null } });
  });

  it('works without run.json and never takes the directory name as the run id', async () => {
    const dir = runDirectory({ run: undefined, audit: undefined });
    expect(await summaryOf(dir)).toMatchObject({ runId: 'unknown', source: 'progress', runJsonMissing: true, status: 'unavailable', model: 'unavailable', eventCount: 10 });
  });

  it('falls back to the audit file only under auto, and names the source used', async () => {
    const dir = runDirectory({ progress: undefined });
    expect(await summaryOf(dir)).toMatchObject({ source: 'run.json+audit', eventCount: 10 });
    expect(await summaryOf(runDirectory(), '--source', 'audit')).toMatchObject({ source: 'run.json+audit' });
    expect((await cli('summary', dir, '--source', 'progress')).code).toBe(1);
  });
});

describe('run-query events and find', () => {
  it('filters by comma separated op, kind, role, challenge, status and session', async () => {
    const dir = runDirectory();
    expect(await seqs(dir, '--op', 'tool.registered,tool.settled')).toEqual([3, 4]);
    expect(await seqs(dir, '--kind', 'model')).toEqual([2, 8]);
    expect(await seqs(dir, '--role', 'domain-solver', '--status', 'denied')).toEqual([7]);
    expect(await seqs(dir, '--challenge', 'X', '--op', 'model.call,solver.closure')).toEqual([2, 6]);
    expect(await seqs(dir, '--session', 'root')).toEqual([1, 8, 9, 10]);
    expect(await seqs(dir, '--op', 'no.such.op')).toEqual([]);
  });

  it('applies inclusive since and until on elapsed milliseconds or ISO time', async () => {
    const dir = runDirectory();
    expect(await seqs(dir, '--since', '3000', '--until', '5000')).toEqual([3, 4, 5]);
    expect(await seqs(dir, '--since', '2026-01-02T03:04:08.000Z', '--until', '2026-01-02T11:04:10.000+08:00')).toEqual([3, 4, 5]);
  });

  it('takes the first or the last matches up to the limit and says when it cut some', async () => {
    const dir = runDirectory();
    expect(await seqs(dir, '--limit', '2')).toEqual([1, 2]);
    expect(await seqs(dir, '--limit', '2', '--tail')).toEqual([9, 10]);
    expect((await cli('events', dir, '--limit', '2')).err).toContain('符合 10 筆，只輸出 2 筆');
    expect((await cli('events', dir)).err).toBe('');
  });

  it('prints one escaped line per event without the free text facts', async () => {
    const result = await cli('events', runDirectory(), '--limit', '5000');
    expect(result.out).toHaveLength(10);
    expect(result.out.join('')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(result.out[6]).toContain('over limit\\u000asecond\\u001b[31m <redacted-flag>');
    expect(result.out.join('\n')).not.toContain(FREE_TEXT);
  });

  it('never prints flags or detail keys outside the projection', async () => {
    for (const source of ['progress', 'audit']) {
      const dir = runDirectory();
      for (const format of ['line', 'jsonl']) {
        const result = await cli('events', dir, '--source', source, '--format', format, '--limit', '5000');
        expect(result.out).toHaveLength(10);
        expect(result.all).not.toContain(SECRET);
        expect(result.all).not.toContain(HIDDEN);
      }
    }
  });

  it('redacts op, sessionId and nested keys on the progress source too', async () => {
    const [base] = projectAudit(RECORDS, RUN.runId);
    const tainted = { ...base, op: SECRET, sessionId: SECRET, role: SECRET, summary: `note ${SECRET}`, facts: { [SECRET]: SECRET, nested: { [SECRET]: [SECRET] } } };
    const dir = runDirectory({ progress: jsonl([tainted]) });
    const result = await cli('events', dir, '--source', 'progress', '--format', 'jsonl', '--limit', '5000');
    expect(result.code).toBe(0);
    expect(result.all).not.toContain(SECRET);
    const parsed = JSON.parse(result.out[0]!) as ProgressEvent;
    expect(parsed).toEqual(JSON.parse(JSON.stringify(redacted(tainted))));
    expect(parsed.op).toBe('<redacted-flag>');
    expect(parsed.sessionId).toBe('<redacted-flag>');
    expect(Object.keys(parsed.facts!)).toContain('<redacted-flag>');
    const lineResult = await cli('events', dir, '--source', 'progress', '--limit', '5000');
    expect(lineResult.code).toBe(0);
    expect(lineResult.all).not.toContain(SECRET);
  });

  it('escapes bidi control characters in text output', async () => {
    const [first] = projectAudit(RECORDS, RUN.runId);
    const dir = runDirectory({ progress: jsonl([{ ...first, summary: 'left\u202eright' }]) });
    const result = await cli('events', dir, '--source', 'progress');
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('left\\u202eright');
    expect(result.out[0]).not.toContain('\u202e');
  });

  it('returns for the audit source exactly the redacted projection of the audit records', async () => {
    const dir = runDirectory();
    const expected = JSON.parse(JSON.stringify(redacted(projectAudit(RECORDS, RUN.runId)))) as ProgressEvent[];
    expect(await events(dir, '--source', 'audit', '--limit', '5000')).toEqual(expected);
  });

  it('finds a literal substring of the event json, with optional case folding', async () => {
    const dir = runDirectory();
    const found = async (...argv: string[]) => (await cli('find', dir, ...argv, '--format', 'jsonl')).out.map(line => (JSON.parse(line) as ProgressEvent).seq);
    expect(await found('--text', 'workspace.read')).toEqual([3, 4]);
    expect(await found('--text', 'WORKSPACE.READ')).toEqual([]);
    expect(await found('--text', 'WORKSPACE.READ', '--ignore-case')).toEqual([3, 4]);
    expect(await found('--text', 'work.*read')).toEqual([]);
    expect(await found('--text', 'workspace.read', '--limit', '1')).toEqual([3]);
    expect((await cli('find', dir, '--text', 'no such text')).code).toBe(0);
  });
});

describe('run-query rejections', () => {
  const failure = async (argv: string[], code: number, message: string) => {
    const result = await cli(...argv);
    expect(result.code).toBe(code);
    expect(result.err).toContain(message);
    expect(result.all).not.toContain(SECRET);
  };

  it('refuses symlinked files, symlinked parents and a symlinked run directory', async () => {
    const real = runDirectory();
    const linked = runDirectory({ progress: undefined, audit: undefined });
    symlinkSync(join(real, 'progress.jsonl'), join(linked, 'progress.jsonl'));
    await failure(['events', linked], 1, 'unsafe_path: progress.jsonl');
    await failure(['events', linked, '--follow'], 1, 'unsafe_path: progress.jsonl');
    const parent = temp.tempDir('run-query-');
    symlinkSync(join(real, 'evidence'), join(parent, 'evidence'));
    await failure(['events', parent, '--source', 'audit'], 1, 'unsafe_path: evidence/control-audit.json');
    const alias = join(temp.tempDir('run-query-'), 'alias');
    symlinkSync(real, alias);
    await failure(['summary', alias], 1, 'unsafe_path: run directory');
  });

  it('reports missing and damaged files by name and line without echoing their content', async () => {
    await failure(['events', runDirectory({ progress: undefined, audit: undefined })], 1, 'file_missing: progress.jsonl, evidence/control-audit.json');
    await failure(['events', join(temp.tempDir('run-query-'), 'absent')], 1, 'file_missing: run directory');
    const [first] = projectAudit(RECORDS, RUN.runId);
    await failure(['events', runDirectory({ progress: `${JSON.stringify(first)}\n{"${SECRET}\n` })], 1, 'json_invalid: progress.jsonl:2');
    await failure(['events', runDirectory({ progress: `${JSON.stringify({ ...first, seq: SECRET })}\n` })], 1, 'event_invalid: progress.jsonl:1');
    await failure(['summary', runDirectory({ run: `{"${SECRET}` })], 1, 'json_invalid: state/run.json');
    await failure(['summary', runDirectory({ run: '[]' })], 1, 'run_invalid: state/run.json');
    await failure(['events', runDirectory({ audit: `"${SECRET}"` }), '--source', 'audit'], 1, 'audit_invalid: evidence/control-audit.json');
    await failure(['events', runDirectory({ audit: JSON.stringify([RECORDS[0], { op: SECRET }]) }), '--source', 'audit'], 1, 'audit_invalid: evidence/control-audit.json[1]');
  });

  it('reports a JSON syntax error with only the fixed message even when the parser message would quote the source', async () => {
    // 這個樣本讓 JSON.parse 的例外訊息含原文字片段；輸出只能有固定代碼與行號。
    const dir = runDirectory({ progress: `{"flag": ${SECRET}}\n` });
    const result = await cli('events', dir);
    expect(result.code).toBe(1);
    expect(result.err).toBe('run-query: json_invalid: progress.jsonl:1');
    expect(result.all).not.toContain(SECRET);
  });

  it('ignores a half written last line', async () => {
    const [first, second] = projectAudit(RECORDS, RUN.runId);
    const dir = runDirectory({ progress: `${JSON.stringify(first)}\n${JSON.stringify(second).slice(0, 20)}` });
    expect(await seqs(dir)).toEqual([1]);
  });

  it.each([
    [['events', 'DIR', '--no-such-flag'], '--no-such-flag'],
    [['events', 'DIR', '--limit', '0'], '--limit'],
    [['events', 'DIR', '--limit', 'all'], '--limit'],
    [['events', 'DIR', '--since', 'yesterday'], '--since'],
    [['events', 'DIR', '--until', '2026-01-02T03:04:05'], '--until'],
    [['events', 'DIR', '--source', 'other'], '--source'],
    [['events', 'DIR', '--format', 'xml'], '--format'],
    [['events', 'DIR', '--poll-ms', '100'], '--poll-ms'],
    [['events', 'DIR', '--follow', '--poll-ms', '1'], '--poll-ms'],
    [['events', 'DIR', '--follow', '--source', 'audit'], '--follow'],
    [['events', 'DIR', '--follow', '--tail'], '--follow'],
    [['events', 'DIR', '--follow', '--limit', '5'], '--follow'],
    [['find', 'DIR'], '--text'],
    [['summary'], '<runDir>'],
    [['summary', 'DIR', 'DIR'], '<runDir>'],
    [['delete', 'DIR'], '用法'],
  ])('exits 2 for the flag error in %j', async (argv, message) => {
    const dir = runDirectory();
    await failure(argv.map(arg => arg === 'DIR' ? dir : arg), 2, message);
  });
});

describe('run-query follow', () => {
  const lines = (count: number) => projectAudit(RECORDS, RUN.runId).slice(0, count);

  function following(dir: string) {
    const stop = new AbortController(), seen: number[] = [], notes: string[] = [];
    const done = followProgress(dir, {}, event => { seen.push(event.seq); notes.push(event.summary); }, { pollMs: 50, signal: stop.signal });
    const settled = done.then(() => 'ended', error => (error as Error).message);
    temp.register(async () => { stop.abort(); await settled; });
    return { stop, seen, notes, done, settled };
  }

  it('emits existing events, then completed appended lines, until aborted', async () => {
    const [first, second] = lines(2);
    const dir = runDirectory({ progress: jsonl([first]) });
    const { stop, seen, notes, done } = following(dir);
    await vi.waitFor(() => expect(seen).toEqual([1]));
    // 在多位元組字元中間切開：半個字元與半行都要等到補齊。
    const bytes = Buffer.from(`${JSON.stringify({ ...second, summary: '合成摘要' })}\n`);
    const cut = bytes.indexOf(Buffer.from('合')) + 1;
    const path = join(dir, 'progress.jsonl');
    appendFileSync(path, bytes.subarray(0, cut));
    await new Promise(wake => setTimeout(wake, 200));
    expect(seen).toEqual([1]);
    appendFileSync(path, bytes.subarray(cut));
    await vi.waitFor(() => expect(seen).toEqual([1, 2]));
    expect(notes[1]).toBe('合成摘要');
    stop.abort();
    await expect(done).resolves.toBeUndefined();
  });

  it('fails when the file shrinks or is replaced', async () => {
    const shrunk = runDirectory({ progress: jsonl(lines(2)) });
    const first = following(shrunk);
    await vi.waitFor(() => expect(first.seen).toEqual([1, 2]));
    truncateSync(join(shrunk, 'progress.jsonl'), 10);
    expect(await first.settled).toBe('file_truncated: progress.jsonl');

    const replaced = runDirectory({ progress: jsonl(lines(1)) });
    const second = following(replaced);
    await vi.waitFor(() => expect(second.seen).toEqual([1]));
    writeFileSync(join(replaced, 'next'), jsonl(lines(2)));
    renameSync(join(replaced, 'next'), join(replaced, 'progress.jsonl'));
    expect(await second.settled).toBe('file_replaced: progress.jsonl');
  });

  it('runs the entry as a process, and ends a followed run with 0 on SIGINT', async () => {
    const dir = runDirectory();
    const script = join(REPO, 'scripts', 'run-query.ts');
    const summary = spawnSync(process.execPath, ['--import', 'tsx', script, 'summary', dir, '--json'], { cwd: REPO, encoding: 'utf8' });
    expect(summary.stderr).toBe('');
    expect(summary.status).toBe(0);
    expect(JSON.parse(summary.stdout)).toMatchObject({ runId: 'run-synthetic', eventCount: 10 });
    const rejected = spawnSync(process.execPath, ['--import', 'tsx', script, 'events', dir, '--limit', '0'], { cwd: REPO, encoding: 'utf8' });
    expect(rejected.status).toBe(2);

    const child = spawn(process.execPath, ['--import', 'tsx', script, 'events', dir, '--follow', '--poll-ms', '50', '--format', 'jsonl'], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    temp.register(() => { child.kill('SIGKILL'); });
    let printed = '';
    child.stdout.on('data', chunk => { printed += String(chunk); });
    const closed = new Promise<[number | null, NodeJS.Signals | null]>(done => child.on('close', (code, signal) => done([code, signal])));
    await vi.waitFor(() => expect(printed.split('\n').length).toBeGreaterThan(10), { timeout: 15_000 });
    child.kill('SIGINT');
    expect(await closed).toEqual([0, null]);
  }, 60_000);
});
