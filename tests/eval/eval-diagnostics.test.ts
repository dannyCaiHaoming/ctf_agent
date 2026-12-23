import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// `tests/manual/post-fix-verify.py`: the run report (V8-3), `check --diagnostics` (V13) and its `concurrency` section (V14-1A), over
// synthetic run directories (V17-P1). The cases over records written by the real host stay in tests/contract/eval-diagnostics.test.ts.
// No model, no container, no network.
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { CONCURRENCY_MARK, check, checkConcurrency, createDiagnosticsRuns, report, section, type Row } from '../contract/helpers/eval-diagnostics-runs.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tests', 'manual', 'post-fix-verify.py');
const temp = useTempCleanup();
const { tempDir, save } = createDiagnosticsRuns(temp);

describe('V8-3 post-fix-verify report', () => {
  it('keeps the existing keys and adds status, stopReason, usage and revision from a launcher-shaped run.json', () => {
    const run = join(tempDir(), 'r1');
    for (const d of ['state', 'evidence']) mkdirSync(join(run, d), { recursive: true });
    writeFileSync(join(run, 'evidence', 'completion-results.json'), '[]');
    writeFileSync(join(run, 'state', 'run.json'), JSON.stringify({ status: 'deadline_exceeded', stopReason: 'deadline', configSha256: 'c'.repeat(64), productRevision: { commit: 'a'.repeat(40), productDirty: true },
      usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, reasoning_tokens: 1, lowerBound: true } }));
    const check = (format: string) => execFileSync('python3', ['-B', '-I', SCRIPT, 'check', run, '--format', format], { encoding: 'utf8' });
    const [r] = JSON.parse(check('json')).runs;
    expect(Object.keys(r)).toEqual(expect.arrayContaining(['run', 'hasAudit', 'hasProgress', 'solved', 'submissions', 'stopReason', 'critic', 'closures', 'dispatches', 'skillDelivery', 'testedNonExec', 'tools', 'denialsByReason', 'transport']));
    expect(r).toMatchObject({ solved: false, status: 'deadline_exceeded', stopReason: 'deadline', usage: { availability: 'reported', observableTokens: 16, lowerBound: true },
      revision: { commit: 'a'.repeat(40), productDirty: true, configSha256: 'c'.repeat(64) } });
    expect(check('md')).toContain(`| unsolved | deadline_exceeded / deadline | >=16 (lb) | ${'a'.repeat(12)}* |`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V13: `check --diagnostics`.

/** Planted wherever a run record can hold free text; no diagnostics output may contain any of it. */
const MARK = 'synthetic-v13-marker';
const SECTIONS = ['timing', 'lifecycle', 'tools', 'termination', 'concurrency'] as const;

interface RunFiles { state?: unknown; completion?: unknown; audit?: unknown; progress?: unknown }
/** Writes one run directory; a string or Buffer is written as is, anything else as JSON (progress: one row per line), undefined not at all. */
function writeRun(files: RunFiles, name = 'run') {
  const dir = join(tempDir(), name);
  for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
  const put = (path: string, value: unknown) => {
    if (value === undefined) return;
    writeFileSync(join(dir, path), typeof value === 'string' || Buffer.isBuffer(value) ? value
      : path.endsWith('.jsonl') ? (value as unknown[]).map(row => `${JSON.stringify(row)}\n`).join('') : JSON.stringify(value));
  };
  put('state/run.json', files.state); put('evidence/completion-results.json', files.completion);
  put('evidence/control-audit.json', files.audit); put('progress.jsonl', files.progress);
  return dir;
}

/** A small coherent run in which every free-text position of the audit and progress records carries the marker. */
function markedRun(): Required<RunFiles> {
  const audit: Array<Record<string, any>> = [], progress: Array<Record<string, any>> = [];
  const log = (t: number, op: string, detail: Record<string, unknown>, { allow = true, reason = undefined as string | undefined } = {}) => {
    const seq = audit.length + 1;
    audit.push({ seq, t, at: 1_000 + t, sessionID: `root-${MARK}`, op, allow, role: 'coordinator', detail, ...(reason ? { reason } : {}) });
    progress.push({ v: 1, seq, at: 1_000 + t, elapsedMs: t, runId: `run-${MARK}`, sessionId: `root-${MARK}`, role: 'coordinator', op, status: allow ? 'observed' : 'denied', facts: detail });
  };
  log(0, 'bind', { role: 'coordinator', via: 'root', note: MARK });
  log(10, 'model.call', { admitNo: 1, role: 'coordinator', messageID: MARK });
  log(60, 'model.settled', { admitNo: 1, outcome: 'completed', timeoutSource: 'none', durationMs: 50, error: `https://${MARK}.invalid/` });
  log(70, 'tool.execute', { tool: 'artifact.read', callID: `call-${MARK}` }, { allow: false, reason: `unexpected ${MARK}` });
  log(75, 'tool.execute', { tool: `tool-${MARK}`, callID: `call-2-${MARK}` }, { allow: false, reason: MARK });
  log(80, 'model.call', { admitNo: 2, role: 'coordinator', messageID: MARK });
  log(95, 'model.settled', { admitNo: 2, outcome: `outcome-${MARK}`, timeoutSource: MARK, durationMs: 15 });
  log(100, 'stop_marked', { reason: `reason-${MARK}` });
  return { audit, progress, completion: [], state: { runId: `run-${MARK}`, rootSessionId: `root-${MARK}`, status: `status-${MARK}`, stopReason: `reason-${MARK}`,
    timeline: [{ t: 0, event: 'start' }, { t: 120, event: 'opencode_closed', detail: MARK }] } };
}

describe('V13 check --diagnostics: the option and the report without it', () => {
  it('adds one key per run and changes nothing else, in either format', () => {
    const dirs = [writeRun(markedRun(), 'first'), writeRun({}, 'second'), writeRun(markedRun(), 'third')];
    const off = check(dirs, 'json', false), on = check(dirs, 'json', true);
    expect([off.status, on.status, off.stderr, on.stderr]).toEqual([0, 0, '', '']);
    const plain = JSON.parse(off.stdout), full = JSON.parse(on.stdout);
    expect(off.stdout).not.toContain('diagnostics');
    for (const run of full.runs) {
      expect(run.diagnostics).toMatchObject({ version: 2 });
      expect(Object.keys(run.diagnostics)).toEqual(['version', 'quality', ...SECTIONS]);
      expect(Object.keys(run.diagnostics.quality)).toEqual([...SECTIONS]);
      delete run.diagnostics;
    }
    expect(full).toEqual(plain);
    // Markdown: the plain report is an unbroken prefix, then one section per input position.
    const md = check(dirs, 'md', false), mdFull = check(dirs, 'md', true);
    expect([md.status, mdFull.status, md.stderr, mdFull.stderr]).toEqual([0, 0, '', '']);
    expect(mdFull.stdout.startsWith(md.stdout.trimEnd())).toBe(true);
    expect(md.stdout).not.toContain('Diagnostics');
    expect(mdFull.stdout.match(/^### Diagnostics: run #\d+$/gm)).toEqual([1, 2, 3].map(n => `### Diagnostics: run #${n}`));
  });

  it('the built-in self-test passes', () => {
    expect(execFileSync('python3', ['-B', '-I', SCRIPT, '--self-test'], { encoding: 'utf8' }).trim()).toBe('self-test ok');
  });
});

describe('V13 diagnostics carry closed values only', () => {
  it('free text from ids, reasons, tools, outcomes and details never reaches them', () => {
    const dir = writeRun(markedRun());
    const { diagnostics } = report(dir);
    expect(JSON.stringify(diagnostics)).not.toContain(MARK);
    // The events are still counted, under the closed fallbacks.
    expect(diagnostics.timing).toMatchObject({ admitted: 2, paired: 2 });
    expect(diagnostics.tools.totals).toMatchObject({ executeDenied: 2 });
    expect(diagnostics.tools.byTool['artifact.read'].executeCauses).toEqual({ other: 1 });
    const md = check([dir], 'md', true);
    expect(md.stdout.slice(md.stdout.indexOf('### Diagnostics'))).not.toContain(MARK);
    expect(md.stderr).toBe('');
  });

  it('unreadable, malformed and escaping sources are reported as such, without an exception text or a zero', () => {
    const outside = join(tempDir(), 'outside.json');
    writeFileSync(outside, JSON.stringify(markedRun().audit));
    const escaping = writeRun({ ...markedRun(), audit: undefined });
    symlinkSync(outside, join(escaping, 'evidence', 'control-audit.json'));
    const cases: Array<[string, string]> = [
      ['missing files', writeRun({})],
      ['malformed JSON', writeRun({ state: `{"${MARK}`, completion: `["${MARK}`, audit: `[{"${MARK}`, progress: `{"${MARK}\n` })],
      ['scalars', writeRun({ state: JSON.stringify(MARK), completion: '7', audit: 'true', progress: `"${MARK}"\n` })],
      ['invalid UTF-8', writeRun({ ...markedRun(), audit: Buffer.from([0x5b, 0xff, 0xfe, 0x5d]), progress: Buffer.from([0xff, 0xfe, 0x0a]) })],
      ['symlink escape', escaping]
    ];
    for (const [name, dir] of cases) {
      for (const format of ['json', 'md'] as const) {
        const r = check([dir], format, true);
        expect([r.status, r.stderr], `${name} ${format}`).toEqual([0, '']);
        expect(r.stdout, `${name} ${format}`).not.toContain('Traceback');
      }
      const { diagnostics } = report(dir);
      expect(JSON.stringify(diagnostics), name).not.toContain(MARK);
      // Without a readable audit no section may claim a complete picture, and unknown counts are null.
      for (const section of SECTIONS) expect(diagnostics.quality[section].status, `${name} ${section}`).not.toBe('complete');
      expect(diagnostics.timing?.admitted ?? null, name).toBeNull();
      expect(diagnostics.tools?.totals?.executeDenied ?? null, name).toBeNull();
      // Registrations are in both streams, so an intact progress ledger alone still proves that there were none.
      expect(diagnostics.tools?.totals?.registered ?? null, name).toBe(name === 'symlink escape' ? 0 : null);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V14-1A: the `concurrency` section.

/** `seq` is the position after sorting by time, as the host would have assigned it; insertion order breaks ties. */
class Run {
  private readonly events: Array<{ t: number; op: string; session: string; role: string; detail: Row; allow: boolean; durationMs?: number }> = [];
  constructor() { this.log(0, 'bind', 'root', { role: 'coordinator', via: 'root' }); }
  log(t: number, op: string, session: string, detail: Row, { role = session === 'root' ? 'coordinator' : 'domain-solver', allow = true, durationMs = undefined as number | undefined } = {}) {
    this.events.push({ t, op, session, role, detail, allow, ...(durationMs !== undefined ? { durationMs } : {}) });
    return this;
  }
  model(admitNo: number, start: number, end: number, session = 'root') {
    this.log(start, 'model.call', session, { admitNo, messageID: CONCURRENCY_MARK });
    return this.log(end, 'model.settled', session, { admitNo, outcome: 'completed', timeoutSource: 'none', durationMs: end - start });
  }
  tool(callID: string, start: number, end: number, session: string, { tool = 'http.request', result = 'completed' } = {}) {
    this.log(start, 'tool.registered', session, { callID, tool });
    return this.settle(callID, end, session, { tool, result, durationMs: end - start });
  }
  settle(callID: string, t: number, session: string, { tool = 'http.request', result = 'completed', durationMs = undefined as number | undefined } = {}) {
    return this.log(t, 'tool.settled', session, { callID, tool, result }, { allow: result !== 'cleanup_unknown', ...(durationMs !== undefined ? { durationMs } : {}) });
  }
  dispatch(t: number, ref: string, child: string, { mode = 'background', resume = false } = {}) {
    const callID = `dispatch-${ref}`;
    this.log(t, resume ? 'dispatch.resume' : 'dispatch.register', 'root', { role: 'domain-solver', ...(resume ? { taskId: child } : { callID }) });
    this.log(t, 'task.execution', 'root', { mode, ref, run: 'r', parent: 'root', callID, role: 'domain-solver', ...(resume ? { childID: child } : {}) });
    return resume ? this : this.log(t, 'bind', child, { role: 'domain-solver', via: 'dispatch', sdkParentID: 'root', callID });
  }
  rows() {
    const ordered = this.events.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t || a.i - b.i).map(({ e }) => e);
    const audit: Row[] = ordered.map((e, i) => ({ seq: i + 1, t: e.t, at: 1_000_000 + e.t, sessionID: e.session, op: e.op, allow: e.allow, role: e.role, detail: e.detail }));
    const progress: Row[] = ordered.map((e, i) => ({ v: 1, seq: i + 1, elapsedMs: e.t, runId: 'r', sessionId: e.session, role: e.role, op: e.op,
      status: e.allow ? 'observed' : 'unknown', facts: { ...e.detail, ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}) } }));
    return { audit, progress, closedAt: Math.max(...ordered.map(e => e.t)) + 10 };
  }
  write({ audit = true, progress = true } = {}) {
    const rows = this.rows();
    return save(audit ? rows.audit : undefined, progress ? rows.progress.map(row => `${JSON.stringify(row)}\n`).join('') : undefined, 'r', rows.closedAt);
  }
}
describe('V14-1A concurrency: model intervals', () => {
  it('overlap is strict: touching and zero-length intervals add nothing to the peak', () => {
    const { value, quality } = section(new Run().model(1, 0, 80).model(2, 40, 100, 'a').model(3, 100, 130, 'b').model(4, 50, 50, 'c').write());
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ modelSpanSumMs: 170, modelSpanUnionMs: 130, modelPeakInFlight: 2, modelOverlapMs: 40, modelAvgInFlight: 170 / 130 });
  });

  it('a repeated record counts once and leaves the section partial', () => {
    const run = new Run().model(1, 0, 10).model(2, 5, 20, 'a');
    run.log(20, 'model.settled', 'root', { admitNo: 1, outcome: 'completed', timeoutSource: 'none', durationMs: 20 });
    run.log(21, 'model.call', 'a', { admitNo: 2 });
    const { value, quality } = section(run.write());
    expect(value).toMatchObject({ modelSpanSumMs: 25, modelSpanUnionMs: 20, modelPeakInFlight: 2, modelAvgInFlight: null });
    expect(quality.status).toBe('partial');
    expect(Object.keys(quality.problems)).toEqual(expect.arrayContaining(['duplicate_admission', 'duplicate_settlement']));
  });

  it('without any model call the average is unknown, not zero', () => {
    expect(section(new Run().log(5, 'stop_marked', 'root', { reason: 'completed' }).write()).value).toMatchObject({ modelSpanSumMs: 0, modelPeakInFlight: 0, modelAvgInFlight: null });
  });
});

describe('V14-1A concurrency: tool calls', () => {
  it('counts overlapping pairs inside one session only, and never claims that they came from one model turn', () => {
    const run = new Run().tool('a', 100, 140, 's').tool('b', 120, 160, 's').tool('c', 160, 170, 's').tool('d', 165, 165, 's').tool('e', 100, 170, 'other');
    const { value, quality } = section(run.write());
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ toolSessionsWithOverlap: 1, toolOverlapPairs: 1, sameTurnAttribution: 'unknown' });
    // Both streams hold every settlement; each is counted once.
    expect(value.resourceCleanup).toEqual({ settledOk: 5, settledFailed: 0, cleanupUnknownEvents: 0, cleanupUnknownFinal: 0 });
  });

  it('durations exist only in the progress ledger: without it overlaps are unknown while the audit still gives the rest', () => {
    const run = new Run().model(1, 0, 10).tool('a', 10, 30, 's').tool('b', 20, 40, 's');
    expect(section(run.write({ progress: false })).value).toMatchObject({ toolSessionsWithOverlap: null, toolOverlapPairs: null, modelSpanSumMs: 10, resourceCleanup: { settledOk: 2 } });
    expect(section(run.write({ audit: false })).value).toMatchObject({ toolOverlapPairs: 1, modelSpanSumMs: null, modelPeakInFlight: null, backgroundDeliveries: null, resourceCleanup: { settledOk: 2 } });
  });

  it('an unknown cleanup is listed as an event and, only when nothing confirmed it, as final', () => {
    const run = new Run().tool('confirmed', 10, 20, 's', { tool: 'job.run', result: 'cleanup_unknown' }).tool('open', 10, 25, 's', { tool: 'job.run', result: 'cleanup_unknown' }).tool('stopped', 30, 35, 's', { tool: 'job.run', result: 'cancelled' });
    run.settle('confirmed', 40, 's', { tool: 'job.run', result: 'cancelled', durationMs: 30 });
    expect(section(run.write()).value.resourceCleanup).toEqual({ settledOk: 0, settledFailed: 2, cleanupUnknownEvents: 2, cleanupUnknownFinal: 1 });
  });
});

describe('V14-1A concurrency: background deliveries', () => {
  it('follows the execution ref, so a resumed session is two deliveries, repeats are one, and a synchronous call is none', () => {
    const run = new Run().dispatch(1, `one-${CONCURRENCY_MARK}`, 's');
    const one = { ref: `one-${CONCURRENCY_MARK}` }, two = { ref: 'two' };
    run.log(5, 'task.completion', 'root', { ...one, childID: 's', state: 'completed' }).log(6, 'task.result', 'root', one).log(7, 'task.delivered', 'root', one);
    run.log(8, 'task.completion.ignored', 'root', one).log(9, 'task.completion.ignored', 'root', one);
    run.dispatch(10, 'two', 's', { resume: true });
    run.log(12, 'solver.closure.cap', 's', { execution: 'two' }).log(12, 'task.cancel', 's', two).log(13, 'solver.closure.cap.wake', 's', { ...two, outcome: 'sent' });
    run.dispatch(14, 'three', 't').log(15, 'model.child_isolated', 't', { ref: 'three' }).log(16, 'model.child_isolated.wake', 't', { ref: 'three', outcome: 'already_delivered' });
    run.dispatch(17, 'sync', 'u', { mode: 'sync' }).log(18, 'model.child_isolated', 'u', { ref: 'sync' });
    expect(section(run.write()).value.backgroundDeliveries).toEqual({ dispatched: 3, completed: 1, resultObserved: 1, delivered: 1, ignoredCompletions: 1, stopped: 2, wakeSent: 1 });
  });

  it('an event that names no known execution is a reported problem, not a delivery', () => {
    const { value, quality } = section(new Run().dispatch(1, 'one', 's').log(5, 'task.completion', 'root', { ref: 'unseen', childID: 's', state: 'completed' }).write());
    expect(value.backgroundDeliveries).toMatchObject({ dispatched: 1, completed: 0 });
    expect(quality).toMatchObject({ status: 'partial', problems: { unknown_execution_ref: { count: 1 } } });
  });

  it('Markdown lists the nested counts under their own keys', () => {
    const md = checkConcurrency(new Run().model(1, 0, 10).dispatch(11, 'one', 's').write(), 'md');
    for (const line of ['| Concurrency | Value |', '| modelPeakInFlight | 1 |', '| sameTurnAttribution | unknown |', '| backgroundDeliveries.dispatched | 1 |', '| resourceCleanup.settledOk | 0 |']) expect(md).toContain(line);
  });
});
