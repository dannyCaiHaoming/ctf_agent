import { expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TempCleanup } from './temp-cleanup.js';

/** Synthetic run directories and `post-fix-verify.py check` readers shared by the replay-metrics test files. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const SCRIPT = join(REPO, 'tests', 'manual', 'post-fix-verify.py');

/** Planted in every free-text position; no replay output may contain it. */
export const MARK = 'synthetic-v18-marker';
export const SECTIONS = ['truncation', 'jobBurn', 'evidenceReadability', 'scopeAndProvenance', 'postCriticWrites', 'stopReadiness', 'knowledgeFunnel'] as const;
export const CHALLENGE = `chal-${MARK}`;

export type Row = Record<string, any>;
interface LogOptions { allow?: boolean; reason?: string }
interface LoggableRun { state: Row; log(t: number, op: string, session: string, role: string, detail: Row): number }

/** The host stop events and terminal state of a completed synthetic run. */
export function finishRun(r: LoggableRun): void {
  r.log(30, 'stop_marked', 'root', 'coordinator', { reason: 'completed' });
  r.log(31, 'stop_enumerated', 'root', 'coordinator', { sessions: ['root'] });
  r.state.status = 'completed'; r.state.stopReason = 'completed';
  r.state.timeline = [{ t: 0, event: 'start' }, { t: 67, event: 'root_idle' }, { t: 74, event: 'opencode_closed' }];
}
export const criticLog = (r: LoggableRun, t: number, detail: Row = {}) =>
  r.log(t, 'progress.note', 'critic-1', 'recovery-critic', { challenge: CHALLENGE, stage: 'recovery', route: 'continue', summary: 'synthetic review', ...detail });

export function check(dirs: string[], flags: string[], format: 'json' | 'md' = 'json') {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', ...dirs, '--format', format, ...flags], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
export function replay(dir: string): Row {
  const r = check([dir], ['--replay-metrics']);
  expect([r.status, r.stderr]).toEqual([0, '']);
  const metrics = JSON.parse(r.stdout).runs[0].replayMetrics;
  expect(JSON.stringify(metrics)).not.toContain(MARK);
  return metrics;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
}

export function parseRunReplay(stdout: string): Record<string, unknown> {
  const report = asRecord(JSON.parse(stdout));
  const runs = report.runs;
  if (!Array.isArray(runs) || runs.length === 0) throw new Error('missing runs');
  return asRecord(asRecord(runs[0]).replayMetrics);
}

export function sectionQuality(metrics: Record<string, unknown>, section: string): { status: string; codes: string[] } {
  const entry = asRecord(asRecord(metrics.quality)[section]);
  const status = entry.status, codes = entry.codes;
  if (typeof status !== 'string' || !Array.isArray(codes) || codes.some(code => typeof code !== 'string')) {
    throw new Error('invalid quality entry');
  }
  return { status, codes: codes as string[] };
}
export function replayV2(dir: string): Record<string, unknown> {
  const r = check([dir], ['--replay-metrics', '--replay-metrics-version', '2']);
  expect([r.status, r.stderr]).toEqual([0, '']);
  const metrics = parseRunReplay(r.stdout);
  expect(JSON.stringify(metrics)).not.toContain(MARK);
  return metrics;
}

export function createReplaySynth(temp: TempCleanup) {
  /** One fictional run in the launcher's shape: each audit row is projected into progress.jsonl as progress-ledger.ts does. */
  class SynthRun {
    audit: Row[] = []; progress: Row[] = []; modelCalls: Row[] = []; resources: Row[] = []; completion: unknown = [];
    state: Row = { runId: `run-${MARK}`, rootSessionId: 'root', status: 'completed', stopReason: 'completed',
      budget: { maxToolJobs: 3, maxObservableTokens: 5000 },
      usageTotal: { availability: 'reported', input_tokens: 100, output_tokens: 50, reasoning_tokens: 10, lowerBound: false } };

    log(t: number, op: string, session: string, role: string, detail: Row, { allow = true, reason }: LogOptions = {}): number {
      const seq = this.audit.length + 1;
      this.audit.push({ seq, t, at: 1_000 + t, sessionID: session, op, allow, role, detail, ...(reason ? { reason } : {}) });
      this.progress.push({ v: 1, seq, at: 1_000 + t, elapsedMs: t, runId: this.state.runId, sessionId: session, role, op, status: allow ? 'observed' : 'denied', facts: detail });
      return seq;
    }
    register(t: number, session: string, role: string, callID: string, tool: string, safeArgs: Row = {}) { return this.log(t, 'tool.registered', session, role, { callID, tool, safeArgs }); }
    settle(t: number, session: string, role: string, callID: string, tool: string, result = 'completed') { return this.log(t, 'tool.settled', session, role, { callID, tool, result }); }
    entry(t: number, session: string, role: string, detail: Row) { return this.log(t, 'workbook.entry', session, role, { challenge: CHALLENGE, text: MARK, ...detail }); }
    call(admitNo: number, role: string, finish: string | null, usage: Row = { availability: 'reported', input: 10, output: 5, reasoning: 0 }) {
      this.modelCalls.push({ admitNo, sessionID: `s-${MARK}`, role, provider: MARK, model: MARK, finish, observedUsage: usage, outcome: 'completed' });
    }
    write(name = 'run', omit: string[] = []): string {
      const dir = join(temp.tempDir('replay-metrics-'), name);
      for (const sub of ['state', 'evidence']) mkdirSync(join(dir, sub), { recursive: true });
      const files: Record<string, string> = {
        'state/run.json': JSON.stringify(this.state), 'evidence/completion-results.json': JSON.stringify(this.completion),
        'evidence/control-audit.json': JSON.stringify(this.audit), 'progress.jsonl': this.progress.map(r => `${JSON.stringify(r)}\n`).join(''),
        'evidence/model-calls.json': JSON.stringify(this.modelCalls), 'evidence/tool-resources.json': JSON.stringify(this.resources)
      };
      for (const [path, body] of Object.entries(files)) if (!omit.includes(path)) writeFileSync(join(dir, path), body);
      return dir;
    }
  }

  /** A coherent run that exercises every section and carries the new host events. */
  function healthyRun(): SynthRun {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    // Two solver executions: three job.run admissions exhaust maxToolJobs=3.
    r.register(10, 'solver-a', 'domain-solver', 'j1', 'job.run'); r.settle(11, 'solver-a', 'domain-solver', 'j1', 'job.run');
    r.register(12, 'solver-a', 'domain-solver', 'j2', 'job.run'); r.settle(13, 'solver-a', 'domain-solver', 'j2', 'job.run');
    r.register(20, 'solver-b', 'domain-solver', 'j3', 'job.run'); r.settle(21, 'solver-b', 'domain-solver', 'j3', 'job.run');
    r.register(22, 'solver-b', 'domain-solver', 'h1', 'http.request'); r.settle(23, 'solver-b', 'domain-solver', 'h1', 'http.request');
    r.resources.push(...[['solver-a', 'j1', 'exec-a'], ['solver-a', 'j2', 'exec-a'], ['solver-b', 'j3', 'exec-b'], ['solver-b', 'h1', 'exec-b']]
      .map(([sessionID, callID, execution]) => ({ run: r.state.runId, sessionID, callID, tool: callID!.startsWith('j') ? 'job.run' : 'http.request', state: 'settled', execution })));
    // Workbook: one scoped refutation, one supported exec hypothesis, one open hypothesis with a test, a candidate.
    r.entry(30, 'solver-a', 'domain-solver', { slot: 'refuted', id: 1, scope_present: true });
    r.entry(31, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 2, status: 'supported', provenance_tier: 'exec' });
    r.entry(32, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 3, has_test: true });
    r.entry(33, 'solver-a', 'domain-solver', { slot: 'candidate', id: 4, status: 'proposed' });
    r.log(40, 'progress.note', 'critic-1', 'recovery-critic', { challenge: CHALLENGE, stage: MARK });
    r.log(50, 'stop.readiness', 'root', 'coordinator', { status: 'ready', remainingMs: 120_000, activeChannels: false, skipReviewUsedWithActiveChannels: false, blockers: {} });
    r.log(51, 'knowledge.funnel', 'root', 'coordinator', { schema: 'knowledge-funnel/v1', installedRefs: 10, suggested: 2, delivered: 1, read: 1, suggestedDelivered: 1, suggestedRead: 1,
      rates: { delivery: 0.5, read: 0.5 }, postDeliveryEvents: { newToolFamilies: 1, workbookEntries: 4, hypothesesWithTest: 1 }, appliedProxyObserved: true });
    r.log(60, 'stop_marked', 'root', 'coordinator', { reason: 'completed' });
    r.call(1, 'coordinator', 'stop'); r.call(2, 'domain-solver', 'tool-calls');
    return r;
  }

  function goldenRun(): string {
    const root = temp.tempDir('replay-golden-');
    const dir = join(root, 'golden-run');
    mkdirSync(join(dir, 'state'), { recursive: true });
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    const runId = 'run-golden';
    const audit: unknown[] = [], progress: unknown[] = [];
    const log = (t: number, op: string, session: string, role: string, detail: Record<string, unknown>) => {
      const seq = audit.length + 1;
      audit.push({ seq, t, at: 1000 + t, sessionID: session, op, allow: true, role, detail });
      progress.push({ v: 1, seq, at: 1000 + t, elapsedMs: t, runId, sessionId: session, role, op, status: 'observed', facts: detail });
    };
    log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    log(10, 'tool.registered', 'solver-a', 'domain-solver', { callID: 'j1', tool: 'job.run', safeArgs: {} });
    log(11, 'tool.settled', 'solver-a', 'domain-solver', { callID: 'j1', tool: 'job.run', result: 'completed' });
    log(20, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: 'chal-golden', slot: 'hypotheses', id: 1, status: 'supported', provenance_tier: 'exec', scope_present: true });
    log(30, 'stop.readiness', 'root', 'coordinator', { status: 'ready', remainingMs: 60000, activeChannels: false, skipReviewUsedWithActiveChannels: false, blockers: {} });
    log(31, 'knowledge.funnel', 'root', 'coordinator', {
      schema: 'knowledge-funnel/v1', installedRefs: 2, suggested: 1, delivered: 1, read: 1, suggestedDelivered: 1, suggestedRead: 1,
      rates: { delivery: 0.5, read: 1 }, postDeliveryEvents: { newToolFamilies: 0, workbookEntries: 1, hypothesesWithTest: 0 }, appliedProxyObserved: false,
    });
    log(40, 'stop_marked', 'root', 'coordinator', { reason: 'completed' });
    log(41, 'stop_enumerated', 'root', 'coordinator', { sessions: ['root'] });
    const state = {
      runId, rootSessionId: 'root', status: 'completed', stopReason: 'completed',
      budget: { maxToolJobs: 2, maxObservableTokens: 1000 },
      usageTotal: { availability: 'reported', input_tokens: 10, output_tokens: 5, reasoning_tokens: 1, lowerBound: false },
      timeline: [{ t: 0, event: 'start' }, { t: 100, event: 'opencode_closed' }],
    };
    const modelCalls = [{
      admitNo: 1, sessionID: 'root', role: 'coordinator', provider: 'p', model: 'm', finish: 'stop',
      observedUsage: { availability: 'reported', input: 10, output: 5, reasoning: 0 }, outcome: 'completed',
    }];
    const resources = [{ run: runId, sessionID: 'solver-a', callID: 'j1', tool: 'job.run', state: 'settled', execution: 'exec-a' }];
    writeFileSync(join(dir, 'state/run.json'), JSON.stringify(state));
    writeFileSync(join(dir, 'evidence/completion-results.json'), '[]');
    writeFileSync(join(dir, 'evidence/control-audit.json'), JSON.stringify(audit));
    writeFileSync(join(dir, 'progress.jsonl'), progress.map(row => `${JSON.stringify(row)}\n`).join(''));
    writeFileSync(join(dir, 'evidence/model-calls.json'), JSON.stringify(modelCalls));
    writeFileSync(join(dir, 'evidence/tool-resources.json'), JSON.stringify(resources));
    return dir;
  }
  return { SynthRun, healthyRun, goldenRun };
}
