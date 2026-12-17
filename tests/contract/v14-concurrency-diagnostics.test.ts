import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService, type AuditRecord } from '../../apps/launcher/src/control-service.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';

// V14-1A contract tests: the `concurrency` section of `post-fix-verify.py check --diagnostics`, over synthetic records and over records
// written by the real ControlService and ProgressLedger. No model, no container, loopback HTTP only.

const SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'tests', 'manual', 'post-fix-verify.py');
/** Planted in ids and free text; no diagnostics output may contain it. */
const MARK = 'synthetic-v14-marker';
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-diag-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

type Row = Record<string, any>;
/** `seq` is the position after sorting by time, as the host would have assigned it; insertion order breaks ties. */
class Run {
  private readonly events: Array<{ t: number; op: string; session: string; role: string; detail: Row; allow: boolean; durationMs?: number }> = [];
  constructor() { this.log(0, 'bind', 'root', { role: 'coordinator', via: 'root' }); }
  log(t: number, op: string, session: string, detail: Row, { role = session === 'root' ? 'coordinator' : 'domain-solver', allow = true, durationMs = undefined as number | undefined } = {}) {
    this.events.push({ t, op, session, role, detail, allow, ...(durationMs !== undefined ? { durationMs } : {}) });
    return this;
  }
  model(admitNo: number, start: number, end: number, session = 'root') {
    this.log(start, 'model.call', session, { admitNo, messageID: MARK });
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
function save(audit: unknown, progress: string | undefined, runId: string, closedAt: number) {
  const dir = join(tempDir(), 'run');
  for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'state/run.json'), JSON.stringify({ runId, rootSessionId: 'root', status: 'completed', stopReason: 'completed', budget: {}, timeline: [{ t: 0, event: 'start' }, { t: closedAt, event: 'opencode_closed' }] }));
  writeFileSync(join(dir, 'evidence/completion-results.json'), '[]');
  if (audit !== undefined) writeFileSync(join(dir, 'evidence/control-audit.json'), JSON.stringify(audit));
  if (progress !== undefined) writeFileSync(join(dir, 'progress.jsonl'), progress);
  return dir;
}
function check(dir: string, format: 'json' | 'md') {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', dir, '--format', format, '--diagnostics'], { encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout;
}
const section = (dir: string) => {
  const { diagnostics } = JSON.parse(check(dir, 'json')).runs[0];
  expect(JSON.stringify(diagnostics)).not.toContain(MARK);
  return { value: diagnostics.concurrency as Row, quality: diagnostics.quality.concurrency as { status: string; problems: Row } };
};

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
    const run = new Run().dispatch(1, `one-${MARK}`, 's');
    const one = { ref: `one-${MARK}` }, two = { ref: 'two' };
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
    const md = check(new Run().model(1, 0, 10).dispatch(11, 'one', 's').write(), 'md');
    for (const line of ['| Concurrency | Value |', '| modelPeakInFlight | 1 |', '| sameTurnAttribution | unknown |', '| backgroundDeliveries.dispatched | 1 |', '| resourceCleanup.settledOk | 0 |']) expect(md).toContain(line);
  });
});

describe('V14-1A concurrency reads what the host writes', () => {
  it('two overlapping requests, a background child and its delivery, from the real service and ledger', async () => {
    const held: ServerResponse[] = [];
    const server = createServer((_req, res) => { held.push(res); if (held.length === 2) for (const r of held) setTimeout(() => r.end('body'), 40); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const root = tempDir(), materialsDir = join(root, 'X', 'materials'), startedAt = Date.now();
    mkdirSync(materialsDir, { recursive: true });
    const ledger = new ProgressLedger({ directory: root, runId: 'real', redactions: [], startedAt });
    await ledger.initialize();
    const c = new ControlService({ client: { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: 'domain-solver' } }),
      messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'm', sessionID: 'root', role: 'user' }, parts: [{ type: 'tool', tool: 'task', callID: 'd', state: { metadata: { sessionId: 's' } } }] }] }),
      children: async () => ({ data: [] }), abort: async () => ({ data: true }) } } as never, runId: 'real', budget: { maxModelCalls: 5, maxObservableTokens: 1_000 }, expiresAt: Date.now() + 60_000,
      workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), onAudit: (record: AuditRecord) => ledger.append(record),
      challenges: [{ id: 'X', title: null, target: { protocol: 'http', url, host: '127.0.0.1', port: Number(new URL(url).port) }, reachability: null, materials: [], materialsDir }] } as never);
    cleanups.push(() => c.stopAll('test'));
    c.bindRoot('root');
    await c.handle('root', 'tool.execute', { tool: 'challenge.assign', callID: 'as', args: { role: 'domain-solver', challenge: 'X' } });
    await c.handle('root', 'tool.before', { tool: 'task', callID: 'd', args: { subagent_type: 'domain-solver', background: true } });
    await c.handle('s', 'chat.message', { agent: 'domain-solver', messageID: 'u' });
    await Promise.all(['h1', 'h2'].map(callID => c.handle('s', 'tool.execute', { tool: 'http.request', callID, args: { url: `${url}/${MARK}` } })));
    const { ref } = c.executionSnapshot()[0]!;
    await c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'done', parts: [{ type: 'text', synthetic: true, text: `<task id="s" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>\n<result>${MARK}</result>` }] });
    await c.stopAll('completed');
    await ledger.flush();
    const { value, quality } = section(save(c.audit, readFileSync(join(root, 'progress.jsonl'), 'utf8'), 'real', Date.now() - startedAt + 100));
    expect(quality).toEqual({ status: 'complete', problems: {} });
    expect(value).toMatchObject({ toolSessionsWithOverlap: 1, toolOverlapPairs: 1, backgroundDeliveries: { dispatched: 1, completed: 1, resultObserved: 1, stopped: 0 }, resourceCleanup: { settledOk: 2, cleanupUnknownFinal: 0 } });
  });
});
