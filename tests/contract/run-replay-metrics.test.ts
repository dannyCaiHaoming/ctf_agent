import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { criticReviewOf, foldWorkbookAuditState, isRefutationReviewed, workbookAuditKey } from '../../apps/launcher/src/progress-ledger.js';

// V18 WP-P0: `tests/manual/post-fix-verify.py check --replay-metrics` (replay-metrics/v1) over synthetic run directories written here.
// Every id, role, reason, ref and name below is fictional; no model, no container, no network.
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tests', 'manual', 'post-fix-verify.py');
const temp = useTempCleanup();

/** Planted in every free-text position; no replay output may contain it. */
const MARK = 'synthetic-v18-marker';
const SECTIONS = ['truncation', 'jobBurn', 'evidenceReadability', 'scopeAndProvenance', 'postCriticWrites', 'stopReadiness', 'knowledgeFunnel'] as const;
const CHALLENGE = `chal-${MARK}`;

type Row = Record<string, any>;
interface LogOptions { allow?: boolean; reason?: string }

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

function check(dirs: string[], flags: string[], format: 'json' | 'md' = 'json') {
  const r = spawnSync('python3', ['-B', '-I', SCRIPT, 'check', ...dirs, '--format', format, ...flags], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function replay(dir: string): Row {
  const r = check([dir], ['--replay-metrics']);
  expect([r.status, r.stderr]).toEqual([0, '']);
  const metrics = JSON.parse(r.stdout).runs[0].replayMetrics;
  expect(JSON.stringify(metrics)).not.toContain(MARK);
  return metrics;
}
const quality = (m: Row) => Object.fromEntries(SECTIONS.map(s => [s, m.quality[s].status]));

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

describe('V18 replay-metrics: schema, sources and a healthy run', () => {
  it('reports every section complete with exact values from the six fixed sources', () => {
    const m = replay(healthyRun().write());
    expect(Object.keys(m)).toEqual(['schema', 'sources', 'quality', ...SECTIONS]);
    expect(m.schema).toBe('replay-metrics/v1');
    expect(m.sources).toEqual({ state: 'ok', completion: 'ok', audit: 'ok', progress: 'ok', modelCalls: 'ok', toolResources: 'ok' });
    expect(quality(m)).toEqual(Object.fromEntries(SECTIONS.map(s => [s, 'complete'])));
    expect(m.truncation).toEqual({ totalCalls: 2, lengthCalls: 0, emptyOutputLengthCalls: 0, byRole: { coordinator: { total: 1, length: 0 }, 'domain-solver': { total: 1, length: 0 } }, emptyChildCompletions: 0 });
    expect(m.jobBurn).toEqual({ admitted: 3, maxToolJobs: 3, exhaustedAtElapsedMs: 20, maxSingleExecutionShare: 0.6667, postExhaustionHttpCalls: 1 });
    expect(m.evidenceReadability).toEqual({ criticArtifactSourceDenials: 0, criticLaterRecoveredReads: 0, workspacePathDenials: 0, beforeExecuteMismatches: 0 });
    expect(m.scopeAndProvenance).toEqual({ refutationsMissingScope: 0, testedNonExecEntries: 0, supportedHypothesesFileOnly: 0, openHypothesesWithoutTest: 0, staticAnalystZeroRefCaps: 0 });
    expect(m.postCriticWrites).toEqual({ lastCriticSeqCount: 1, postCriticEntryIds: 0, postCriticClosedQuestionIds: 0, skipReviewUsedWithActiveChannels: false });
    expect(m.stopReadiness).toEqual({ status: 'ready', stopReason: 'completed', remainingMsAtStop: 120_000, observableTokensUsed: 160, maxObservableTokens: 5000,
      zeroCandidateEarlyStop: false, activeChannelsAtStop: false, blockers: {} });
    expect(m.knowledgeFunnel).toEqual({ installedRefs: 10, suggested: 2, delivered: 1, read: 1, suggestedDelivered: 1, suggestedRead: 1,
      rates: { delivery: 0.5, read: 0.5 }, postDeliveryEvents: { newToolFamilies: 1, workbookEntries: 4, hypothesesWithTest: 1 }, appliedProxyObserved: true });
  });

  it('renders a markdown section per run after the main table, with no free text', () => {
    const dirs = [healthyRun().write('first'), healthyRun().write('second')];
    const md = check(dirs, ['--replay-metrics'], 'md');
    expect([md.status, md.stderr]).toEqual([0, '']);
    expect(md.stdout.match(/^### Replay metrics: run #\d+$/gm)).toEqual(['### Replay metrics: run #1', '### Replay metrics: run #2']);
    expect(md.stdout).toContain('| jobBurn.maxSingleExecutionShare | 0.667 |');
    expect(md.stdout).not.toContain(MARK);
  });
});

describe('V18 replay-metrics: failure scenarios', () => {
  it('truncation: length finishes, confirmed empty outputs, unavailable usage, closed role keys and confirmed empty child results', () => {
    const r = healthyRun();
    r.modelCalls = [];
    r.call(1, 'coordinator', 'length', { availability: 'reported', input: 10, output: 0, reasoning: 0 });
    r.call(2, 'domain-solver', 'length', { availability: 'reported', input: 10, output: 0, reasoning: 0 });
    r.call(3, 'domain-solver', 'length', { availability: 'unavailable', input: null, output: null, reasoning: null });
    r.call(4, `role-${MARK}`, 'length', { availability: 'reported', input: 10, output: 7, reasoning: 0 });
    r.call(5, 'recovery-critic', 'stop');
    r.log(70, 'task.result', 'root', 'coordinator', { ref: 'ref-1', resultFacts: { completeness: 'incomplete', textChars: 0, finish: 'length', reason: MARK } });
    r.log(71, 'task.result', 'root', 'coordinator', { ref: 'ref-2', resultFacts: { completeness: 'unknown', textChars: 0, reason: MARK } });
    r.log(72, 'task.result', 'root', 'coordinator', { ref: 'ref-3', resultFacts: { completeness: 'complete', textChars: 42 } });
    const m = replay(r.write());
    expect(m.truncation).toEqual({ totalCalls: 5, lengthCalls: 4, emptyOutputLengthCalls: 2,
      byRole: { coordinator: { total: 1, length: 1 }, 'domain-solver': { total: 2, length: 2 }, 'recovery-critic': { total: 1, length: 0 }, other: { total: 1, length: 1 } },
      emptyChildCompletions: 1 });
    expect(m.quality.truncation).toEqual({ status: 'partial', codes: ['usage_unavailable'] });
    // Only unavailable usage on the length calls: the empty count is unknown, never 0.
    const unknownOnly = new SynthRun();
    unknownOnly.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    unknownOnly.call(1, 'coordinator', 'length', { availability: 'unavailable', input: null, output: null, reasoning: null });
    expect(replay(unknownOnly.write()).truncation).toMatchObject({ lengthCalls: 1, emptyOutputLengthCalls: null });
  });

  it('jobBurn: exhaustion point, executions without a link and a missing resource file', () => {
    const r = healthyRun();
    r.resources[1]!.execution = undefined;
    const unlinked = replay(r.write());
    expect(unlinked.jobBurn).toMatchObject({ admitted: 3, maxSingleExecutionShare: null, postExhaustionHttpCalls: 1 });
    expect(unlinked.quality.jobBurn).toEqual({ status: 'partial', codes: ['execution_unlinked'] });
    const missing = replay(healthyRun().write('no-resources', ['evidence/tool-resources.json']));
    expect(missing.sources.toolResources).toBe('missing');
    expect(missing.jobBurn.maxSingleExecutionShare).toBeNull();
    expect(missing.quality.jobBurn).toEqual({ status: 'partial', codes: ['tool_resources_missing'] });
    const unconfigured = healthyRun();
    unconfigured.state.budget = {};
    expect(replay(unconfigured.write()).jobBurn).toEqual({ admitted: 3, maxToolJobs: null, exhaustedAtElapsedMs: null, maxSingleExecutionShare: 0.6667, postExhaustionHttpCalls: null });
  });

  it('evidenceReadability: critic artifact-source denials, later recovery by the same ref, workspace path and before/execute mismatches', () => {
    const r = healthyRun();
    r.register(80, 'critic-1', 'recovery-critic', 'a1', 'artifact.read', { ref: 'art-1' });
    r.log(81, 'tool.execute', 'critic-1', 'recovery-critic', { tool: 'artifact.read', callID: 'a1', error: MARK }, { allow: false, reason: 'denied: artifact source' });
    r.log(82, 'tool.before', 'critic-1', 'recovery-critic', { tool: 'ctf_artifact_read', callID: 'a2', error: MARK }, { allow: false, reason: 'denied: artifact source' });
    r.register(83, 'critic-1', 'recovery-critic', 'a3', 'artifact.read', { ref: 'art-1' }); r.settle(84, 'critic-1', 'recovery-critic', 'a3', 'artifact.read');
    r.log(85, 'tool.before', 'solver-a', 'domain-solver', { tool: 'ctf_workspace_read', callID: 'w1', result: 'returned' });
    r.log(86, 'tool.execute', 'solver-a', 'domain-solver', { tool: 'workspace.read', callID: 'w1', error: MARK }, { allow: false, reason: 'denied: workspace path' });
    r.log(87, 'tool.execute', 'solver-a', 'domain-solver', { tool: 'workspace.read', callID: 'w2', error: MARK }, { allow: false, reason: `denied: ${MARK}` });
    const m = replay(r.write());
    expect(m.evidenceReadability).toEqual({ criticArtifactSourceDenials: 2, criticLaterRecoveredReads: 1, workspacePathDenials: 1, beforeExecuteMismatches: 1 });
    expect(m.quality.evidenceReadability).toEqual({ status: 'partial', codes: ['ref_unlinked'] });
  });

  it('scopeAndProvenance: missing scope, file-only support, open hypotheses without a test, supersedes and zero-ref static caps; absent fields are never guessed', () => {
    const r = healthyRun();
    r.entry(90, 'solver-a', 'domain-solver', { slot: 'refuted', id: 5, scope_present: false, tested_non_exec: 1 });
    r.entry(91, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 6, status: 'supported', provenance_tier: 'static_only' });
    r.entry(92, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 7, status: 'open' });
    // Superseded open hypothesis: only its terminal replacement (refuted, scoped) counts.
    r.entry(93, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 8 });
    r.entry(94, 'solver-a', 'domain-solver', { slot: 'hypotheses', id: 9, status: 'refuted', supersedes: 8, scope_present: true });
    r.log(95, 'static_analyst.cap', 'static-1', 'static-analyst', { challengeId: CHALLENGE, refs: 0 });
    r.log(96, 'static_analyst.cap', 'static-2', 'static-analyst', { challengeId: CHALLENGE, refs: 2 });
    const m = replay(r.write());
    expect(m.scopeAndProvenance).toEqual({ refutationsMissingScope: 1, testedNonExecEntries: 1, supportedHypothesesFileOnly: 1, openHypothesesWithoutTest: 1, staticAnalystZeroRefCaps: 1 });
    expect(m.quality.scopeAndProvenance.status).toBe('complete');
    // An older run: refutations and supported hypotheses without the new host fields.
    const old = healthyRun();
    for (const row of old.audit) if (row.op === 'workbook.entry') { delete row.detail.scope_present; delete row.detail.provenance_tier; }
    for (const row of old.progress) if (row.op === 'workbook.entry') { delete row.facts.scope_present; delete row.facts.provenance_tier; }
    const legacy = replay(old.write());
    expect(legacy.scopeAndProvenance).toMatchObject({ refutationsMissingScope: null, supportedHypothesesFileOnly: null, openHypothesesWithoutTest: 0 });
    expect(legacy.quality.scopeAndProvenance).toEqual({ status: 'partial', codes: ['field_absent'] });
  });

  it('postCriticWrites: per-entry coverage, reviewed_ids, closed questions and the skip-review snapshot', () => {
    const r = healthyRun();
    r.entry(100, 'root', 'coordinator', { slot: 'questions', id: 10, status: 'answered' });
    r.entry(101, 'root', 'coordinator', { slot: 'facts', id: 11 });
    r.entry(102, 'root', 'coordinator', { slot: 'questions', id: 12 });
    r.entry(103, 'root', 'coordinator', { slot: 'questions', id: 13, status: 'dropped', supersedes: 12 });
    // A later Critic note that reviews only entry 11 leaves 10 and 13 pending.
    r.log(104, 'progress.note', 'critic-2', 'recovery-critic', { challenge: CHALLENGE, reviewed_ids: [11] });
    // A note about another challenge does not cover anything here.
    r.log(105, 'progress.note', 'critic-3', 'recovery-critic', { challenge: `other-${MARK}` });
    const readiness = r.audit.find(row => row.op === 'stop.readiness')!;
    readiness.detail.skipReviewUsedWithActiveChannels = true;
    r.progress[readiness.seq - 1]!.facts = readiness.detail;
    const m = replay(r.write());
    expect(m.postCriticWrites).toEqual({ lastCriticSeqCount: 2, postCriticEntryIds: 2, postCriticClosedQuestionIds: 2, skipReviewUsedWithActiveChannels: true });
    expect(m.quality.postCriticWrites.status).toBe('complete');
  });

  it('stopReadiness: the host snapshot with closed blocker keys, and an older run without it', () => {
    const r = healthyRun();
    const readiness = r.audit.find(row => row.op === 'stop.readiness')!;
    readiness.detail = { status: `status-${MARK}`, remainingMs: 9_000, activeChannels: true,
      blockers: { open_hypotheses: 2, post_critic_entries: 1, [`blocker-${MARK}`]: 5, no_critic_review: 'many' } };
    r.progress[readiness.seq - 1]!.facts = readiness.detail;
    const m = replay(r.write());
    expect(m.stopReadiness).toMatchObject({ status: 'other', remainingMsAtStop: 9_000, activeChannelsAtStop: true, blockers: { post_critic_entries: 1, open_hypotheses: 2 } });
    expect(Object.keys(m.stopReadiness.blockers)).toEqual(['post_critic_entries', 'open_hypotheses']);

    const old = new SynthRun();
    old.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    old.log(10, 'stop_marked', 'root', 'coordinator', { reason: 'completed' });
    const legacy = replay(old.write());
    expect(legacy.stopReadiness).toEqual({ status: null, stopReason: 'completed', remainingMsAtStop: null, observableTokensUsed: 160, maxObservableTokens: 5000,
      zeroCandidateEarlyStop: true, activeChannelsAtStop: null, blockers: null });
    expect(legacy.quality.stopReadiness).toEqual({ status: 'partial', codes: ['event_absent'] });
    expect(legacy.quality.knowledgeFunnel).toEqual({ status: 'unavailable', codes: ['event_absent'] });
    expect(legacy.knowledgeFunnel).toBeNull();
    expect(legacy.postCriticWrites.skipReviewUsedWithActiveChannels).toBeNull();
  });
});

describe('V18 replay-metrics: missing, broken, duplicated and hostile sources', () => {
  it('a missing or corrupt source gives its fixed quality code and null, never 0 or exception text', () => {
    const missing = replay(healthyRun().write('missing', ['evidence/model-calls.json', 'evidence/control-audit.json']));
    expect(missing.sources).toMatchObject({ modelCalls: 'missing', audit: 'missing' });
    expect(missing.truncation).toEqual({ totalCalls: null, lengthCalls: null, emptyOutputLengthCalls: null, byRole: null, emptyChildCompletions: null });
    expect(missing.quality.truncation).toEqual({ status: 'unavailable', codes: ['audit_missing', 'model_calls_missing'] });
    for (const s of ['jobBurn', 'evidenceReadability', 'scopeAndProvenance', 'postCriticWrites', 'knowledgeFunnel'] as const)
      expect(missing.quality[s]).toEqual({ status: 'unavailable', codes: ['audit_missing'] });
    expect(missing.jobBurn).toMatchObject({ admitted: null, maxToolJobs: 3 });
    // State still stands on its own for the stop fields.
    expect(missing.quality.stopReadiness.status).toBe('partial');
    expect(missing.stopReadiness).toMatchObject({ stopReason: 'completed', observableTokensUsed: 160, zeroCandidateEarlyStop: null });

    const corrupt = healthyRun().write('corrupt');
    writeFileSync(join(corrupt, 'evidence', 'control-audit.json'), `[{"seq": 1, "op": "${MARK}"`);
    writeFileSync(join(corrupt, 'evidence', 'model-calls.json'), `{"admitNo": "${MARK}"}`);
    const broken = replay(corrupt);
    expect(broken.sources).toMatchObject({ audit: 'invalid', modelCalls: 'invalid' });
    expect(broken.quality.truncation.codes).toEqual(['source_invalid']);
    expect(broken.quality.postCriticWrites).toEqual({ status: 'unavailable', codes: ['source_invalid'] });
  });

  it('a repeated audit event counts once, a repeated model record counts once and a conflicting one is dropped', () => {
    const r = healthyRun();
    const job = r.audit.find(row => row.op === 'tool.registered' && row.detail.callID === 'j1')!;
    r.audit.push(structuredClone(job));
    r.modelCalls.push(structuredClone(r.modelCalls[0]!));
    r.modelCalls.push({ ...structuredClone(r.modelCalls[1]!), finish: 'length' });
    const m = replay(r.write());
    expect(m.jobBurn.admitted).toBe(3);
    expect(m.quality.jobBurn.codes).toEqual(['duplicate_event']);
    // The dropped conflicting record may have been a length call: the zero is unknown, never 0.
    expect(m.truncation).toMatchObject({ totalCalls: 1, lengthCalls: null, emptyOutputLengthCalls: null });
    expect(m.quality.truncation.codes).toEqual(['conflicting_record', 'duplicate_event', 'duplicate_record']);
  });

  it('dynamic keys are folded into closed sets and challenge ids, roles, reasons and refs never reach the report', () => {
    const r = healthyRun();
    r.call(9, `${MARK}-role`, 'length');
    r.log(110, 'tool.execute', `sess-${MARK}`, `role-${MARK}`, { tool: `tool-${MARK}`, callID: `call-${MARK}` }, { allow: false, reason: `denied: ${MARK}` });
    r.log(111, `op-${MARK}`, `sess-${MARK}`, `role-${MARK}`, { [MARK]: MARK });
    const dir = r.write();
    const json = check([dir], ['--replay-metrics', '--diagnostics']), md = check([dir], ['--replay-metrics', '--diagnostics'], 'md');
    expect([json.status, md.status]).toEqual([0, 0]);
    const metrics = JSON.parse(json.stdout).runs[0].replayMetrics;
    expect(Object.keys(metrics.truncation.byRole)).toEqual(['coordinator', 'domain-solver', 'other']);
    expect(JSON.stringify(metrics)).not.toContain(MARK);
    expect(md.stdout.slice(md.stdout.indexOf('### Replay metrics'))).not.toContain(MARK);
  });

  it('a source linked into a transcript or solving-data area of the run is refused; a plain link inside the run is read', () => {
    const r = healthyRun();
    const dir = r.write('links', ['evidence/model-calls.json', 'evidence/tool-resources.json', 'state/run.json']);
    for (const sub of ['workspace/chal/materials', 'evidence/copies']) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, 'evidence', `messages-${MARK}.json`), JSON.stringify(r.modelCalls));
    writeFileSync(join(dir, 'workspace', 'chal', 'materials', 'res.json'), JSON.stringify(r.resources));
    writeFileSync(join(dir, 'workspace', 'run.json'), JSON.stringify(r.state));
    symlinkSync(`messages-${MARK}.json`, join(dir, 'evidence', 'model-calls.json'));
    symlinkSync('../workspace/chal/materials/res.json', join(dir, 'evidence', 'tool-resources.json'));
    symlinkSync('../workspace/run.json', join(dir, 'state', 'run.json'));
    const m = replay(dir);
    expect(m.sources).toMatchObject({ modelCalls: 'forbidden', toolResources: 'forbidden', state: 'forbidden' });
    expect(m.quality.truncation.codes).toContain('source_forbidden');
    expect(m.quality.jobBurn.codes).toEqual(['source_forbidden']);
    expect(m.jobBurn.maxToolJobs).toBeNull();
    // The ordinary diagnostics refuse the same link as an escaped source.
    const diag = JSON.parse(check([dir], ['--diagnostics']).stdout).runs[0].diagnostics;
    expect(diag.quality.termination.problems).toHaveProperty('source_escaped');

    const inside = healthyRun().write('inside', ['evidence/model-calls.json']);
    writeFileSync(join(inside, 'evidence', 'calls-copy.json'), JSON.stringify(healthyRun().modelCalls));
    symlinkSync('calls-copy.json', join(inside, 'evidence', 'model-calls.json'));
    const ok = replay(inside);
    expect(ok.sources.modelCalls).toBe('ok');
    expect(ok.quality.truncation.status).toBe('complete');
  });
});

describe('V18 replay-metrics: the option leaves the existing report unchanged', () => {
  it('adds one key per run and changes nothing in the default or --diagnostics output, in either format', () => {
    const dirs = [healthyRun().write('one'), new SynthRun().write('two'), healthyRun().write('three', ['evidence/control-audit.json'])];
    for (const base of [[], ['--diagnostics']]) {
      const off = check(dirs, base), on = check(dirs, [...base, '--replay-metrics']);
      expect([off.status, on.status, off.stderr, on.stderr]).toEqual([0, 0, '', '']);
      expect(off.stdout).not.toContain('replayMetrics');
      const plain = JSON.parse(off.stdout), full = JSON.parse(on.stdout);
      for (const run of full.runs) { expect(run.replayMetrics.schema).toBe('replay-metrics/v1'); delete run.replayMetrics; }
      expect(full).toEqual(plain);
      if (base.length) for (const run of plain.runs) expect(run.diagnostics.version).toBe(2);
      const md = check(dirs, base, 'md'), mdFull = check(dirs, [...base, '--replay-metrics'], 'md');
      expect(mdFull.stdout.startsWith(md.stdout.trimEnd())).toBe(true);
      expect(md.stdout).not.toContain('Replay metrics');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V19 Batch 2b: replay-metrics/v2 with the isolated contextPressure section.

const V2_SECTIONS = [...SECTIONS, 'contextPressure'] as const;
const CONTEXT_KEYS = ['maxPromptTokens', 'totalCacheReadTokens', 'callsWithPromptUsage', 'promptUsageUnavailableCalls',
  'minEffectiveMaxTokens', 'maxTokensUnavailableCalls', 'invalidEngineMaxTokensCalls', 'compactionCalls', 'contextPressureEvents'] as const;

const GOLDEN_V1_JSON = `{
  "runs": [
    {
      "run": "golden-run",
      "hasAudit": true,
      "hasProgress": true,
      "solved": false,
      "submissions": 0,
      "status": "completed",
      "stopReason": "completed",
      "usage": {
        "availability": "reported",
        "observableTokens": 16,
        "lowerBound": false
      },
      "revision": {
        "commit": null,
        "productDirty": null,
        "configSha256": null
      },
      "critic": {
        "notes": 0,
        "views": 0,
        "viewsGt8k": 0,
        "maxChars": 0,
        "truncatedViews": 0,
        "firstTruncatedSeq": null,
        "shortRowViews": 0,
        "skipReviewFlagged": 0
      },
      "closures": {
        "total": 0,
        "byReason": {},
        "anomalyZeroCritic": false
      },
      "dispatches": {
        "domain-solver": 0,
        "recovery-critic": 0,
        "engineer": 0,
        "verifier": 0
      },
      "skillDelivery": {
        "refsDeliveredEvents": 0,
        "undeliveredHints": 0
      },
      "testedNonExec": {
        "events": 0,
        "testedPremiseEntries": 0,
        "distinctEntryIds": 0,
        "terminalUnsupersededIds": 0,
        "firstSeq": null
      },
      "tools": {
        "reconNoteDenied": 0,
        "httpBatchOk": 0,
        "httpBatchDenied": 0,
        "callbackCreateOk": 0,
        "callbackCreateDenied": 0
      },
      "denialsByReason": {},
      "transport": {
        "heartbeatEvents": 0,
        "rpcErrorCount": 0,
        "firstRpcErrorSeq": null
      },
      "replayMetrics": {
        "schema": "replay-metrics/v1",
        "sources": {
          "state": "ok",
          "completion": "ok",
          "audit": "ok",
          "progress": "ok",
          "modelCalls": "ok",
          "toolResources": "ok"
        },
        "quality": {
          "truncation": {
            "status": "complete",
            "codes": []
          },
          "jobBurn": {
            "status": "complete",
            "codes": []
          },
          "evidenceReadability": {
            "status": "complete",
            "codes": []
          },
          "scopeAndProvenance": {
            "status": "complete",
            "codes": []
          },
          "postCriticWrites": {
            "status": "complete",
            "codes": []
          },
          "stopReadiness": {
            "status": "complete",
            "codes": []
          },
          "knowledgeFunnel": {
            "status": "complete",
            "codes": []
          }
        },
        "truncation": {
          "totalCalls": 1,
          "lengthCalls": 0,
          "emptyOutputLengthCalls": 0,
          "byRole": {
            "coordinator": {
              "total": 1,
              "length": 0
            }
          },
          "emptyChildCompletions": 0
        },
        "jobBurn": {
          "admitted": 1,
          "maxToolJobs": 2,
          "exhaustedAtElapsedMs": null,
          "maxSingleExecutionShare": 1.0,
          "postExhaustionHttpCalls": 0
        },
        "evidenceReadability": {
          "criticArtifactSourceDenials": 0,
          "criticLaterRecoveredReads": 0,
          "workspacePathDenials": 0,
          "beforeExecuteMismatches": 0
        },
        "scopeAndProvenance": {
          "refutationsMissingScope": 0,
          "testedNonExecEntries": 0,
          "supportedHypothesesFileOnly": 0,
          "openHypothesesWithoutTest": 0,
          "staticAnalystZeroRefCaps": 0
        },
        "postCriticWrites": {
          "lastCriticSeqCount": 0,
          "postCriticEntryIds": 0,
          "postCriticClosedQuestionIds": 0,
          "skipReviewUsedWithActiveChannels": false
        },
        "stopReadiness": {
          "status": "ready",
          "stopReason": "completed",
          "remainingMsAtStop": 60000,
          "observableTokensUsed": 16,
          "maxObservableTokens": 1000,
          "zeroCandidateEarlyStop": true,
          "activeChannelsAtStop": false,
          "blockers": {}
        },
        "knowledgeFunnel": {
          "installedRefs": 2,
          "suggested": 1,
          "delivered": 1,
          "read": 1,
          "suggestedDelivered": 1,
          "suggestedRead": 1,
          "rates": {
            "delivery": 0.5,
            "read": 1
          },
          "postDeliveryEvents": {
            "newToolFamilies": 0,
            "workbookEntries": 1,
            "hypothesesWithTest": 0
          },
          "appliedProxyObserved": false
        }
      }
    }
  ]
}
`;

const GOLDEN_V1_MD = `| Run | Solved | Status / Stop | Usage | Commit | Critic (notes / views / >8K / trunc) | Closures (zero-Critic?) | Solver disp | Refs deliv | P6 tested_non_exec (non-exec / terminal / denom / first seq) | recon.note denied | http.batch (ok/deny) | cb.create (ok/deny) | Denials (by tool:reason) |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |
| golden-run | unsolved | completed / completed | 16 | unknown | 0 / 0 / 0 / 0 | 0 | 0 | 0 | 0 / 0 / 0 | 0 | 0/0 | 0/0 | - |

### Replay metrics: run #1

| Source | Status |
| --- | --- |
| state | ok |
| completion | ok |
| audit | ok |
| progress | ok |
| modelCalls | ok |
| toolResources | ok |

| Section | Quality | Codes |
| --- | --- | --- |
| truncation | complete | - |
| jobBurn | complete | - |
| evidenceReadability | complete | - |
| scopeAndProvenance | complete | - |
| postCriticWrites | complete | - |
| stopReadiness | complete | - |
| knowledgeFunnel | complete | - |

| Metric | Value |
| --- | --- |
| truncation.totalCalls | 1 |
| truncation.lengthCalls | 0 |
| truncation.emptyOutputLengthCalls | 0 |
| truncation.byRole.coordinator.total | 1 |
| truncation.byRole.coordinator.length | 0 |
| truncation.emptyChildCompletions | 0 |
| jobBurn.admitted | 1 |
| jobBurn.maxToolJobs | 2 |
| jobBurn.exhaustedAtElapsedMs | n/a |
| jobBurn.maxSingleExecutionShare | 1 |
| jobBurn.postExhaustionHttpCalls | 0 |
| evidenceReadability.criticArtifactSourceDenials | 0 |
| evidenceReadability.criticLaterRecoveredReads | 0 |
| evidenceReadability.workspacePathDenials | 0 |
| evidenceReadability.beforeExecuteMismatches | 0 |
| scopeAndProvenance.refutationsMissingScope | 0 |
| scopeAndProvenance.testedNonExecEntries | 0 |
| scopeAndProvenance.supportedHypothesesFileOnly | 0 |
| scopeAndProvenance.openHypothesesWithoutTest | 0 |
| scopeAndProvenance.staticAnalystZeroRefCaps | 0 |
| postCriticWrites.lastCriticSeqCount | 0 |
| postCriticWrites.postCriticEntryIds | 0 |
| postCriticWrites.postCriticClosedQuestionIds | 0 |
| postCriticWrites.skipReviewUsedWithActiveChannels | no |
| stopReadiness.status | ready |
| stopReadiness.stopReason | completed |
| stopReadiness.remainingMsAtStop | 60000 |
| stopReadiness.observableTokensUsed | 16 |
| stopReadiness.maxObservableTokens | 1000 |
| stopReadiness.zeroCandidateEarlyStop | yes |
| stopReadiness.activeChannelsAtStop | no |
| knowledgeFunnel.installedRefs | 2 |
| knowledgeFunnel.suggested | 1 |
| knowledgeFunnel.delivered | 1 |
| knowledgeFunnel.read | 1 |
| knowledgeFunnel.suggestedDelivered | 1 |
| knowledgeFunnel.suggestedRead | 1 |
| knowledgeFunnel.rates.delivery | 0.5 |
| knowledgeFunnel.rates.read | 1 |
| knowledgeFunnel.postDeliveryEvents.newToolFamilies | 0 |
| knowledgeFunnel.postDeliveryEvents.workbookEntries | 1 |
| knowledgeFunnel.postDeliveryEvents.hypothesesWithTest | 0 |
| knowledgeFunnel.appliedProxyObserved | no |
`;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected object');
  return value as Record<string, unknown>;
}

function parseRunReplay(stdout: string): Record<string, unknown> {
  const report = asRecord(JSON.parse(stdout));
  const runs = report.runs;
  if (!Array.isArray(runs) || runs.length === 0) throw new Error('missing runs');
  return asRecord(asRecord(runs[0]).replayMetrics);
}

function sectionQuality(metrics: Record<string, unknown>, section: string): { status: string; codes: string[] } {
  const entry = asRecord(asRecord(metrics.quality)[section]);
  const status = entry.status, codes = entry.codes;
  if (typeof status !== 'string' || !Array.isArray(codes) || codes.some(code => typeof code !== 'string')) {
    throw new Error('invalid quality entry');
  }
  return { status, codes: codes as string[] };
}

function contextOf(metrics: Record<string, unknown>): Record<string, unknown> | null {
  const value = metrics.contextPressure;
  if (value === null) return null;
  return asRecord(value);
}

function replayV2(dir: string): Record<string, unknown> {
  const r = check([dir], ['--replay-metrics', '--replay-metrics-version', '2']);
  expect([r.status, r.stderr]).toEqual([0, '']);
  const metrics = parseRunReplay(r.stdout);
  expect(JSON.stringify(metrics)).not.toContain(MARK);
  return metrics;
}

interface CallOptions {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number | null;
  promptTokens?: number;
  observedUsage?: unknown;
  promptUsage?: unknown;
  requestMaxTokens?: unknown;
  requestKind?: unknown;
  omit?: readonly string[];
  extra?: Record<string, unknown>;
}

function makeCall(admitNo: number, opts: CallOptions = {}): Record<string, unknown> {
  const input = opts.input ?? 10;
  const cacheRead = opts.cacheRead ?? 0;
  const record: Record<string, unknown> = {
    admitNo, sessionID: 'root', role: 'coordinator', finish: 'stop',
    observedUsage: 'observedUsage' in opts ? opts.observedUsage : { availability: 'reported', input, output: 5, reasoning: 0 },
    promptUsage: 'promptUsage' in opts ? opts.promptUsage : {
      availability: 'reported', promptTokens: opts.promptTokens ?? input + cacheRead, cacheRead,
      cacheWrite: 'cacheWrite' in opts ? opts.cacheWrite : null,
    },
    requestMaxTokens: 'requestMaxTokens' in opts ? opts.requestMaxTokens : {
      availability: 'reported', hostCap: 1000, engineMaxTokens: 1000, effectiveMaxTokens: 1000,
    },
    requestKind: 'requestKind' in opts ? opts.requestKind : 'primary',
    ...(opts.extra ?? {}),
  };
  for (const key of opts.omit ?? []) delete record[key];
  return record;
}

function healthyV2Run(calls: Array<Record<string, unknown>>, options: { thresholds?: boolean; admitted?: number } = {}): SynthRun {
  const r = healthyRun();
  r.modelCalls = calls;
  const state = asRecord(r.state);
  const budget = asRecord(state.budget);
  if (options.thresholds ?? true) {
    budget.contextPressureWarnRatio = 0.75;
    budget.contextPressureMinMaxTokens = 2048;
  }
  state.admittedModelCalls = options.admitted ?? calls.length;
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

function appendPressureEvent(r: SynthRun, count = 1): void {
  for (let i = 0; i < count; i += 1) r.log(200 + i, 'context.pressure', 'root', 'coordinator', { promptTokens: 130, note: MARK });
}

describe('V19 replay-metrics/v2: version regression and golden snapshot', () => {
  it('R01: implicit and explicit v1 are byte-identical to the fixed pre-v2 JSON and Markdown golden outputs', () => {
    const dir = goldenRun();
    const implicit = check([dir], ['--replay-metrics']);
    const explicit = check([dir], ['--replay-metrics', '--replay-metrics-version', '1']);
    expect(implicit).toEqual({ status: 0, stdout: GOLDEN_V1_JSON, stderr: '' });
    expect(explicit).toEqual(implicit);
    const mdImplicit = check([dir], ['--replay-metrics'], 'md');
    const mdExplicit = check([dir], ['--replay-metrics', '--replay-metrics-version', '1'], 'md');
    expect(mdImplicit).toEqual({ status: 0, stdout: GOLDEN_V1_MD, stderr: '' });
    expect(mdExplicit).toEqual(mdImplicit);
    for (const base of [[], ['--diagnostics']]) {
      const off = check([dir], base), on = check([dir], [...base, '--replay-metrics']);
      const onExplicit = check([dir], [...base, '--replay-metrics', '--replay-metrics-version', '1']);
      expect([off.status, on.status, onExplicit.status, off.stderr, on.stderr, onExplicit.stderr]).toEqual([0, 0, 0, '', '', '']);
      expect(off.stdout).not.toContain('replayMetrics');
      expect(on.stdout).toBe(onExplicit.stdout);
      const v1 = parseRunReplay(on.stdout);
      expect(v1.schema).toBe('replay-metrics/v1');
      expect(Object.keys(v1)).toEqual(['schema', 'sources', 'quality', ...SECTIONS]);
      expect('contextPressure' in v1).toBe(false);
      const md = check([dir], base, 'md'), mdOn = check([dir], [...base, '--replay-metrics'], 'md');
      const mdExplicitOn = check([dir], [...base, '--replay-metrics', '--replay-metrics-version', '1'], 'md');
      expect([md.status, mdOn.status, mdExplicitOn.status]).toEqual([0, 0, 0]);
      expect(md.stdout).not.toContain('Replay metrics');
      expect(mdOn.stdout).toBe(mdExplicitOn.stdout);
      const v2 = replayV2(dir);
      expect(v2.schema).toBe('replay-metrics/v2');
      expect(Object.keys(v2)).toEqual(['schema', 'sources', 'quality', ...V2_SECTIONS]);
      expect(Object.keys(asRecord(v2.quality))).toEqual([...V2_SECTIONS]);
      expect(v2.sources).toEqual(v1.sources);
      for (const section of SECTIONS) {
        expect(v2[section]).toEqual(v1[section]);
        expect(sectionQuality(v2, section)).toEqual(sectionQuality(v1, section));
      }
    }
  });
});

describe('V19 replay-metrics/v2: contextPressure values and quality', () => {
  it('R02: a complete Batch 2a sample reports all eight sections complete with exact aggregates', () => {
    const calls = [
      makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130, cacheWrite: null,
        requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }, requestKind: 'primary' }),
      makeCall(2, { input: 50, cacheRead: 20, promptTokens: 70, cacheWrite: 5,
        requestMaxTokens: { availability: 'host_cap_only', hostCap: 800, engineMaxTokens: null, effectiveMaxTokens: 800 }, requestKind: 'compaction' }),
    ];
    const dir = healthyV2Run(calls, { admitted: 2 }).write('v2-healthy');
    const m = replayV2(dir);
    expect(m.schema).toBe('replay-metrics/v2');
    expect(Object.keys(m)).toEqual(['schema', 'sources', 'quality', ...V2_SECTIONS]);
    expect(Object.keys(asRecord(m.quality))).toEqual([...V2_SECTIONS]);
    expect(m.sources).toEqual({ state: 'ok', completion: 'ok', audit: 'ok', progress: 'ok', modelCalls: 'ok', toolResources: 'ok' });
    for (const section of V2_SECTIONS) expect(sectionQuality(m, section)).toEqual({ status: 'complete', codes: [] });
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: 50, callsWithPromptUsage: 2, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 500, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 1, contextPressureEvents: 0,
    });
    expect(Object.keys(contextOf(m) ?? {})).toEqual([...CONTEXT_KEYS]);
    const events = healthyV2Run(calls, { admitted: 2 });
    appendPressureEvent(events, 2);
    expect(contextOf(replayV2(events.write('v2-events')))?.contextPressureEvents).toBe(2);
  });

  it('R03: old pre-V19 runs and an empty model-calls.json are unavailable(field_absent), never partial or zero', () => {
    for (const [name, run] of [['v2-old', healthyRun()], ['v2-empty', healthyRun()]] as const) {
      if (name === 'v2-empty') run.modelCalls = [];
      const dir = run.write(name);
      const v1 = parseRunReplay(check([dir], ['--replay-metrics']).stdout);
      const v2 = replayV2(dir);
      expect(sectionQuality(v2, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['field_absent'] });
      expect(contextOf(v2)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
      for (const section of SECTIONS) {
        expect(v2[section]).toEqual(v1[section]);
        expect(sectionQuality(v2, section)).toEqual(sectionQuality(v1, section));
      }
    }
  });

  it('R04: a Batch 2a run without pressure thresholds or events is partial(event_absent) with a null event count', () => {
    const calls = [makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 }), makeCall(2, { input: 50, cacheRead: 20, promptTokens: 70 })];
    const dir = healthyV2Run(calls, { thresholds: false, admitted: 2 }).write('v2-batch2a');
    const m = replayV2(dir);
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['event_absent'] });
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: 50, callsWithPromptUsage: 2, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: null,
    });
  });

  it('R05: requestMaxTokens four states, requestKind three states and their aggregate semantics', () => {
    const calls = [
      makeCall(1, { input: 10, requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }, requestKind: 'primary' }),
      makeCall(2, { promptUsage: { availability: 'unavailable', promptTokens: null, cacheRead: null, cacheWrite: null },
        requestMaxTokens: { availability: 'host_cap_only', hostCap: 900, engineMaxTokens: null, effectiveMaxTokens: 900 }, requestKind: 'compaction' }),
      makeCall(3, { input: 20, cacheRead: 5, promptTokens: 25,
        requestMaxTokens: { availability: 'invalid_engine_value', hostCap: 800, engineMaxTokens: null, effectiveMaxTokens: 800 }, requestKind: 'unknown' }),
      makeCall(4, { input: 30, requestMaxTokens: { availability: 'unobserved', hostCap: 700, engineMaxTokens: null, effectiveMaxTokens: null }, requestKind: 'primary' }),
    ];
    const m = replayV2(healthyV2Run(calls, { admitted: 4 }).write('v2-states'));
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 30, totalCacheReadTokens: null, callsWithPromptUsage: 3, promptUsageUnavailableCalls: 1,
      minEffectiveMaxTokens: 500, maxTokensUnavailableCalls: 1, invalidEngineMaxTokensCalls: 1,
      compactionCalls: 1, contextPressureEvents: 0,
    });
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent', 'usage_unavailable'] });
    const primary = replayV2(healthyV2Run([makeCall(1)], { admitted: 1 }).write('v2-primary'));
    expect(contextOf(primary)?.compactionCalls).toBe(0);
    expect(sectionQuality(primary, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    const unknown = replayV2(healthyV2Run([makeCall(1, { requestKind: 'unknown' })], { admitted: 1 }).write('v2-kind-unknown'));
    expect(contextOf(unknown)?.compactionCalls).toBeNull();
    expect(sectionQuality(unknown, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent'] });
  });

  it('R06: legal zeros stay zero while unknown empty sets stay null', () => {
    const zero = replayV2(healthyV2Run([makeCall(1, { input: 0, cacheRead: 0 })], { admitted: 1 }).write('v2-zero'));
    expect(contextOf(zero)).toEqual({
      maxPromptTokens: 0, totalCacheReadTokens: 0, callsWithPromptUsage: 1, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(zero, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    const unavailable = { availability: 'unavailable', promptTokens: null, cacheRead: null, cacheWrite: null };
    const none = replayV2(healthyV2Run([makeCall(1, { promptUsage: unavailable }), makeCall(2, { promptUsage: unavailable })], { admitted: 2 }).write('v2-unavailable'));
    expect(contextOf(none)).toEqual({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: 0, promptUsageUnavailableCalls: 2,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(none, 'contextPressure')).toEqual({ status: 'partial', codes: ['usage_unavailable'] });
    const empty = replayV2(healthyV2Run([], { admitted: 0 }).write('v2-no-calls'));
    expect(contextOf(empty)).toEqual({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: 0, promptUsageUnavailableCalls: 0,
      minEffectiveMaxTokens: null, maxTokensUnavailableCalls: 0, invalidEngineMaxTokensCalls: 0,
      compactionCalls: 0, contextPressureEvents: 0,
    });
    expect(sectionQuality(empty, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
  });

  it('R07: partial missing fields keep observed maxima and turn zero counts into null', () => {
    const calls = [
      makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 }),
      { admitNo: 2, sessionID: 'root', role: 'coordinator', finish: 'stop', observedUsage: { availability: 'reported', input: 10, output: 5, reasoning: 0 } },
    ];
    const m = replayV2(healthyV2Run(calls, { admitted: 2 }).write('v2-partial'));
    expect(contextOf(m)).toEqual({
      maxPromptTokens: 130, totalCacheReadTokens: null, callsWithPromptUsage: 1, promptUsageUnavailableCalls: null,
      minEffectiveMaxTokens: 1000, maxTokensUnavailableCalls: null, invalidEngineMaxTokensCalls: null,
      compactionCalls: null, contextPressureEvents: 0,
    });
    expect(sectionQuality(m, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent'] });
  });

  it('R08: malformed numbers, enum values, missing inner keys and overflow are reported without crashing', () => {
    const calls = [
      makeCall(1, { promptUsage: { availability: 'unavailable', promptTokens: 5, cacheRead: null, cacheWrite: null } }),
      makeCall(2, { input: 0, cacheRead: 10, promptTokens: 5 }),
      makeCall(3, { promptUsage: { availability: 'reported', promptTokens: 10, cacheRead: 0 } }),
      makeCall(4, { promptUsage: 'not-an-object' }),
      makeCall(5, { input: 10, promptTokens: 10, promptUsage: { availability: 'reported', promptTokens: 10, cacheRead: 0, cacheWrite: null },
        requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 400 } }),
      makeCall(6, { requestMaxTokens: { availability: 'future_state', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 } }),
      makeCall(7, { requestMaxTokens: { availability: 'unobserved', hostCap: true, engineMaxTokens: null, effectiveMaxTokens: null } }),
      makeCall(8, { omit: ['requestMaxTokens'] }),
      makeCall(9, { requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500 } }),
      makeCall(10, { requestKind: null }),
      makeCall(11, { requestKind: `kind-${MARK}` }),
      makeCall(12, { promptUsage: { availability: 'reported', promptTokens: true, cacheRead: -1, cacheWrite: 1.5 } }),
      makeCall(13, { promptUsage: { availability: 'reported', promptTokens: '10', cacheRead: 0, cacheWrite: null } }),
      makeCall(14, { requestMaxTokens: { availability: 'reported', hostCap: 9007199254740992, engineMaxTokens: 500, effectiveMaxTokens: 500 } }),
    ];
    const dir = healthyV2Run(calls, { admitted: calls.length }).write('v2-invalid');
    const r = check([dir], ['--replay-metrics', '--replay-metrics-version', '2']);
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).not.toContain(MARK);
    const m = parseRunReplay(r.stdout);
    const q = sectionQuality(m, 'contextPressure');
    expect(q.status).toBe('partial');
    expect(q.codes).toContain('malformed_record');
    expect(contextOf(m)).toMatchObject({ maxPromptTokens: 10, totalCacheReadTokens: null, callsWithPromptUsage: 8, promptUsageUnavailableCalls: null });
    const big = 5000000000000000;
    const overflow = replayV2(healthyV2Run([
      makeCall(1, { input: 10, cacheRead: big, promptTokens: big + 10 }),
      makeCall(2, { input: 10, cacheRead: big, promptTokens: big + 10 }),
    ], { admitted: 2 }).write('v2-overflow'));
    expect(contextOf(overflow)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(overflow)?.maxPromptTokens).toBe(big + 10);
    expect(sectionQuality(overflow, 'contextPressure')).toEqual({ status: 'partial', codes: ['invalid_aggregate'] });
  });

  it('R09: missing, invalid, escaped and forbidden sources keep nulls and never read forbidden links', () => {
    const missing = replayV2(healthyRun().write('v2-missing-calls', ['evidence/model-calls.json']));
    expect(sectionQuality(missing, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['model_calls_missing'] });
    expect(contextOf(missing)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    const missingWithBudget = healthyRun();
    const budgetState = asRecord(missingWithBudget.state);
    asRecord(budgetState.budget).contextPressureWarnRatio = 0.75;
    budgetState.admittedModelCalls = 0;
    const budgetDir = missingWithBudget.write('v2-missing-budget', ['evidence/model-calls.json']);
    const withBudget = replayV2(budgetDir);
    expect(sectionQuality(withBudget, 'contextPressure')).toEqual({ status: 'partial', codes: ['model_calls_missing'] });
    expect(contextOf(withBudget)?.contextPressureEvents).toBe(0);

    const missingWithEvent = healthyRun();
    appendPressureEvent(missingWithEvent, 1);
    const eventDir = missingWithEvent.write('v2-missing-event', ['evidence/model-calls.json']);
    const withEvent = replayV2(eventDir);
    expect(sectionQuality(withEvent, 'contextPressure')).toEqual({ status: 'partial', codes: ['model_calls_missing'] });
    expect(contextOf(withEvent)?.contextPressureEvents).toBe(1);

    const auditMissing = replayV2(healthyV2Run([makeCall(1)], { thresholds: false, admitted: 1 }).write('v2-audit-missing', ['evidence/control-audit.json']));
    expect(sectionQuality(auditMissing, 'contextPressure')).toEqual({ status: 'partial', codes: ['audit_missing'] });
    expect(contextOf(auditMissing)?.contextPressureEvents).toBeNull();
    expect(contextOf(auditMissing)?.maxPromptTokens).toBe(10);

    const forbidden = healthyRun().write('v2-forbidden', ['evidence/model-calls.json']);
    mkdirSync(join(forbidden, 'evidence'), { recursive: true });
    writeFileSync(join(forbidden, 'evidence', `messages-${MARK}.json`), '[]');
    symlinkSync(`messages-${MARK}.json`, join(forbidden, 'evidence', 'model-calls.json'));
    const forb = replayV2(forbidden);
    expect(forb.sources).toMatchObject({ modelCalls: 'forbidden' });
    expect(sectionQuality(forb, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['source_forbidden'] });

    const escaped = healthyRun().write('v2-escaped', ['evidence/model-calls.json']);
    const outside = join(temp.tempDir('replay-outside-'), 'calls.json');
    writeFileSync(outside, '[]');
    mkdirSync(join(escaped, 'evidence'), { recursive: true });
    symlinkSync(outside, join(escaped, 'evidence', 'model-calls.json'));
    const esc = replayV2(escaped);
    expect(esc.sources).toMatchObject({ modelCalls: 'escaped' });
    expect(sectionQuality(esc, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['source_escaped'] });

    const auditLink = healthyV2Run([makeCall(1)], { admitted: 1 }).write('v2-audit-link', ['evidence/control-audit.json']);
    mkdirSync(join(auditLink, 'evidence'), { recursive: true });
    writeFileSync(join(auditLink, 'evidence', `messages-audit-${MARK}.json`), '[]');
    symlinkSync(`messages-audit-${MARK}.json`, join(auditLink, 'evidence', 'control-audit.json'));
    const linkedAudit = replayV2(auditLink);
    expect(linkedAudit.sources).toMatchObject({ audit: 'forbidden' });
    expect(sectionQuality(linkedAudit, 'contextPressure')).toEqual({ status: 'partial', codes: ['source_forbidden'] });
    expect(contextOf(linkedAudit)?.contextPressureEvents).toBeNull();
  });

  it('R10: duplicate, conflicting and admission-missing records are deduplicated, dropped or downgraded', () => {
    const duplicate = replayV2(healthyV2Run([makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 }), makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 })], { admitted: 1 }).write('v2-dup'));
    expect(contextOf(duplicate)?.totalCacheReadTokens).toBe(20);
    expect(contextOf(duplicate)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(duplicate, 'contextPressure').codes).toEqual(['duplicate_record']);

    const conflicting = replayV2(healthyV2Run([
      makeCall(1, { input: 10, cacheRead: 20, promptTokens: 30 }),
      { ...makeCall(2), finish: 'stop' }, { ...makeCall(2), finish: 'length' },
    ], { admitted: 2 }).write('v2-conflict'));
    expect(contextOf(conflicting)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(conflicting)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(conflicting)?.compactionCalls).toBeNull();
    expect(contextOf(conflicting)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(conflicting, 'contextPressure').codes).toContain('conflicting_record');

    const allConflict = replayV2(healthyV2Run([
      { ...makeCall(1), finish: 'stop' }, { ...makeCall(1), finish: 'length' },
    ], { thresholds: false, admitted: 1 }).write('v2-all-conflict'));
    expect(sectionQuality(allConflict, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['conflicting_record'] });
    expect(contextOf(allConflict)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    const missingAdmission = replayV2(healthyV2Run([makeCall(1)], { admitted: 3 }).write('v2-missing-admission'));
    expect(contextOf(missingAdmission)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(missingAdmission)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(missingAdmission, 'contextPressure').codes).toContain('malformed_record');

    const auditDuplicate = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(auditDuplicate, 1);
    const pressureRow = auditDuplicate.audit.find(row => row.op === 'context.pressure');
    if (!pressureRow) throw new Error('missing synthetic pressure event');
    auditDuplicate.audit.push(structuredClone(pressureRow));
    const dupMetrics = replayV2(auditDuplicate.write('v2-audit-dup'));
    expect(contextOf(dupMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(dupMetrics, 'contextPressure').codes).toContain('duplicate_event');

    const auditConflict = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(auditConflict, 1);
    const conflictRow = auditConflict.audit.find(row => row.op === 'context.pressure');
    if (!conflictRow) throw new Error('missing synthetic pressure event');
    auditConflict.audit.push({ ...structuredClone(conflictRow), t: conflictRow.t + 1, detail: { promptTokens: 999 } });
    const conflictMetrics = replayV2(auditConflict.write('v2-audit-conflict'));
    expect(contextOf(conflictMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(conflictMetrics, 'contextPressure').codes).toContain('audit_lossy');
  });

  it('R15: every requestMaxTokens state requires all four keys and reported prompt must match observedUsage input', () => {
    const states: Array<[string, Record<string, unknown>]> = [
      ['reported', { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500 }],
      ['host_cap_only', { availability: 'host_cap_only', hostCap: 1000, engineMaxTokens: null, effectiveMaxTokens: 1000 }],
      ['invalid_engine_value', { availability: 'invalid_engine_value', hostCap: 1000, engineMaxTokens: null, effectiveMaxTokens: 1000 }],
      ['unobserved', { availability: 'unobserved', hostCap: null, engineMaxTokens: null, effectiveMaxTokens: null }],
    ];
    const missingKeyCalls: Record<string, unknown>[] = [];
    let admit = 0;
    for (const [, base] of states) {
      for (const key of ['availability', 'hostCap', 'engineMaxTokens', 'effectiveMaxTokens']) {
        admit += 1;
        const broken = { ...base };
        delete broken[key];
        missingKeyCalls.push(makeCall(admit, { requestMaxTokens: broken }));
      }
    }
    const missingKeyMetrics = replayV2(healthyV2Run(missingKeyCalls, { admitted: missingKeyCalls.length }).write('v2-missing-inner'));
    expect(sectionQuality(missingKeyMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
    expect(contextOf(missingKeyMetrics)).toMatchObject({
      maxPromptTokens: 10, callsWithPromptUsage: 16, minEffectiveMaxTokens: null, maxTokensUnavailableCalls: null,
      invalidEngineMaxTokensCalls: null, compactionCalls: 0,
    });

    const mismatchCalls = [
      makeCall(1, { observedUsage: { availability: 'reported', input: 99, output: 5, reasoning: 0 } }),
      makeCall(2, { observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null } }),
      makeCall(3, { omit: ['observedUsage'] }),
      makeCall(4, { observedUsage: { availability: 'reported', input: '10', output: 5, reasoning: 0 } }),
    ];
    const mismatch = replayV2(healthyV2Run(mismatchCalls, { admitted: mismatchCalls.length }).write('v2-observed-mismatch'));
    expect(sectionQuality(mismatch, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
    expect(contextOf(mismatch)).toMatchObject({ maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: null, promptUsageUnavailableCalls: null });

    const mixedKind = replayV2(healthyV2Run([
      makeCall(1, { requestKind: [] }), makeCall(2, { requestKind: 'compaction' }), makeCall(3, { requestKind: 'unknown' }),
    ], { admitted: 3 }).write('v2-kind-mixed'));
    expect(contextOf(mixedKind)?.compactionCalls).toBe(1);
    expect(sectionQuality(mixedKind, 'contextPressure')).toEqual({ status: 'partial', codes: ['field_absent', 'malformed_record'] });
  });

  it('R16: unverifiable audit/progress streams and admission coverage never confirm zero events or zero calls', () => {
    const emptyAudit = healthyV2Run([makeCall(1)], { admitted: 1 });
    emptyAudit.audit = [];
    emptyAudit.progress = [];
    expect(contextOf(replayV2(emptyAudit.write('v2-empty-audit')))?.contextPressureEvents).toBeNull();

    const emptyProgress = healthyV2Run([makeCall(1)], { admitted: 1 });
    emptyProgress.progress = [];
    expect(contextOf(replayV2(emptyProgress.write('v2-empty-progress')))?.contextPressureEvents).toBeNull();

    const foreignProgress = healthyV2Run([makeCall(1)], { admitted: 1 });
    foreignProgress.progress = foreignProgress.progress.map(row => ({ ...row, runId: 'other-run' }));
    expect(contextOf(replayV2(foreignProgress.write('v2-foreign-progress')))?.contextPressureEvents).toBeNull();

    const missingRunId = healthyV2Run([makeCall(1)], { admitted: 1 });
    delete (missingRunId.state as Record<string, unknown>).runId;
    expect(contextOf(replayV2(missingRunId.write('v2-missing-runid')))?.contextPressureEvents).toBeNull();

    const joinMismatch = healthyV2Run([makeCall(1)], { admitted: 1 });
    joinMismatch.audit.push({ seq: 999, t: 999, at: 1999, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 1 } });
    expect(contextOf(replayV2(joinMismatch.write('v2-join-mismatch')))?.contextPressureEvents).toBeNull();

    const positiveAdmission = replayV2(healthyV2Run([], { admitted: 2 }).write('v2-empty-positive-admission'));
    expect(contextOf(positiveAdmission)?.contextPressureEvents).toBeNull();
    expect(contextOf(positiveAdmission)).toMatchObject({
      maxPromptTokens: null, totalCacheReadTokens: null, callsWithPromptUsage: null, promptUsageUnavailableCalls: null,
      minEffectiveMaxTokens: null, maxTokensUnavailableCalls: null, invalidEngineMaxTokensCalls: null, compactionCalls: null,
    });
    expect(sectionQuality(positiveAdmission, 'contextPressure').codes).toContain('malformed_record');

    const auditAdmission = healthyV2Run([], { admitted: 0 });
    auditAdmission.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const auditAdmissionMetrics = replayV2(auditAdmission.write('v2-empty-audit-admission'));
    expect(contextOf(auditAdmissionMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(auditAdmissionMetrics)?.callsWithPromptUsage).toBeNull();
    expect(sectionQuality(auditAdmissionMetrics, 'contextPressure').codes).toContain('malformed_record');

    const partialAudit = healthyV2Run([makeCall(1), makeCall(2)], { admitted: 2 });
    partialAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const partialAuditMetrics = replayV2(partialAudit.write('v2-partial-audit-admissions'));
    expect(contextOf(partialAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(partialAuditMetrics)?.callsWithPromptUsage).toBe(2);
    expect(contextOf(partialAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(partialAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    const missingProgressAdmit = healthyV2Run([makeCall(1)], { admitted: 1 });
    missingProgressAdmit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressAdmission = missingProgressAdmit.progress.find(row => row.op === 'model.call');
    if (!progressAdmission) throw new Error('missing progress model.call');
    progressAdmission.facts = {};
    const missingProgressMetrics = replayV2(missingProgressAdmit.write('v2-progress-missing-admit'));
    expect(contextOf(missingProgressMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(missingProgressMetrics, 'contextPressure').codes).toContain('malformed_record');

    const sessionMismatch = healthyV2Run([makeCall(1, { extra: { sessionID: 'other-session' } })], { admitted: 1 });
    sessionMismatch.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sessionMismatchMetrics = replayV2(sessionMismatch.write('v2-session-mismatch'));
    expect(contextOf(sessionMismatchMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(sessionMismatchMetrics, 'contextPressure').codes).toContain('malformed_record');

    const auditGap = healthyV2Run([makeCall(1), makeCall(2), makeCall(3)], { admitted: 3 });
    auditGap.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    auditGap.log(121, 'model.call', 'root', 'coordinator', { admitNo: 3 });
    const auditGapMetrics = replayV2(auditGap.write('v2-audit-gap-vs-calls'));
    expect(contextOf(auditGapMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(auditGapMetrics, 'contextPressure').codes).toContain('malformed_record');

    const HUGE = 9007199254740991;
    const hugeState = healthyV2Run([makeCall(1)], { admitted: 1 });
    hugeState.state.admittedModelCalls = HUGE;
    const hugeStateMetrics = replayV2(hugeState.write('v2-huge-state'));
    expect(contextOf(hugeStateMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeStateMetrics, 'contextPressure').codes).toContain('malformed_record');
    const hugeCall = replayV2(healthyV2Run([makeCall(HUGE)], { admitted: 1 }).write('v2-huge-call'));
    expect(contextOf(hugeCall)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeCall, 'contextPressure').codes).toContain('malformed_record');
    const hugeAudit = healthyV2Run([makeCall(1)], { admitted: 1 });
    hugeAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: HUGE });
    const hugeAuditMetrics = replayV2(hugeAudit.write('v2-huge-audit'));
    expect(contextOf(hugeAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(hugeAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Normalized lossy model-calls records must prevent confirming zero events.
    const droppedConflict = healthyV2Run([makeCall(1), makeCall(2), { ...makeCall(2), finish: 'length' }], { admitted: 1 });
    droppedConflict.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const droppedConflictMetrics = replayV2(droppedConflict.write('v2-dropped-conflict'));
    expect(contextOf(droppedConflictMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(droppedConflictMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(droppedConflictMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(droppedConflictMetrics, 'contextPressure').codes).toContain('conflicting_record');

    const droppedMalformed = healthyV2Run([makeCall(1), makeCall(0)], { admitted: 1 });
    droppedMalformed.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const droppedMalformedMetrics = replayV2(droppedMalformed.write('v2-dropped-malformed'));
    expect(contextOf(droppedMalformedMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(droppedMalformedMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(droppedMalformedMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(droppedMalformedMetrics, 'contextPressure').codes).toContain('malformed_record');

    const allMalformed = replayV2(healthyV2Run([makeCall(-1)], { admitted: 0 }).write('v2-all-malformed'));
    expect(contextOf(allMalformed)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(allMalformed, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['malformed_record'] });

    // Identity conflicts removed by stream binding and progress-only admissions still invalidate call-side zero counts.
    const progressSession = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressSession.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressSessionRow = progressSession.progress.find(row => row.op === 'model.call');
    if (!progressSessionRow) throw new Error('missing progress session row');
    progressSessionRow.sessionId = 'other-session';
    const progressSessionMetrics = replayV2(progressSession.write('v2-progress-session'));
    expect(contextOf(progressSessionMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressSessionMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(progressSessionMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(progressSessionMetrics)?.compactionCalls).toBeNull();
    expect(contextOf(progressSessionMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(progressSessionMetrics, 'contextPressure').codes).toContain('malformed_record');

    const progressRole = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressRole.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressRoleRow = progressRole.progress.find(row => row.op === 'model.call');
    if (!progressRoleRow) throw new Error('missing progress role row');
    progressRoleRow.role = 'other-role';
    const progressRoleMetrics = replayV2(progressRole.write('v2-progress-role'));
    expect(contextOf(progressRoleMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressRoleMetrics)?.totalCacheReadTokens).toBeNull();
    expect(sectionQuality(progressRoleMetrics, 'contextPressure').codes).toContain('malformed_record');

    const progressExtra = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    progressExtra.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const extraSeq = Math.max(...progressExtra.progress.map(row => Number(row.seq))) + 1;
    progressExtra.progress.push({ v: 1, seq: extraSeq, at: 1000 + 121, elapsedMs: 121, runId: progressExtra.state.runId,
      sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } });
    const progressExtraMetrics = replayV2(progressExtra.write('v2-progress-extra-admission'));
    expect(contextOf(progressExtraMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(progressExtraMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(progressExtraMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(progressExtraMetrics)?.callsWithPromptUsage).toBe(1);
    expect(sectionQuality(progressExtraMetrics, 'contextPressure').codes).toContain('malformed_record');

    for (const admittedValue of ['missing', true] as const) {
      const noStateCount = healthyV2Run([], { admitted: 0 });
      noStateCount.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      if (admittedValue === 'missing') delete (noStateCount.state as Record<string, unknown>).admittedModelCalls;
      else (noStateCount.state as Record<string, unknown>).admittedModelCalls = true;
      const noStateMetrics = replayV2(noStateCount.write(`v2-audit-admission-${String(admittedValue)}`));
      expect(sectionQuality(noStateMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });
      expect(contextOf(noStateMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
    }

    // Missing seq must not fail the whole builder; positive events stay observable.
    const missingAuditSeq = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(missingAuditSeq, 1);
    missingAuditSeq.audit.push({ t: 140, at: 1140, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 1 } });
    const missingAuditSeqMetrics = replayV2(missingAuditSeq.write('v2-missing-audit-seq'));
    expect(contextOf(missingAuditSeqMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(missingAuditSeqMetrics, 'contextPressure')).toMatchObject({ status: 'partial' });
    expect(sectionQuality(missingAuditSeqMetrics, 'contextPressure').codes).toContain('malformed_record');

    const missingProgressSeq = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(missingProgressSeq, 1);
    missingProgressSeq.progress.push({ v: 1, elapsedMs: 140, runId: missingProgressSeq.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
    const missingProgressSeqMetrics = replayV2(missingProgressSeq.write('v2-missing-progress-seq'));
    expect(contextOf(missingProgressSeqMetrics)?.contextPressureEvents).toBe(1);
    expect(sectionQuality(missingProgressSeqMetrics, 'contextPressure')).toMatchObject({ status: 'partial' });
    expect(sectionQuality(missingProgressSeqMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Same-seq conflicting admissions on one or both sides invalidate call-side zero counts.
    const sameSeqProgress = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    sameSeqProgress.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sameSeq = Math.max(...sameSeqProgress.progress.map(row => Number(row.seq))) + 1;
    sameSeqProgress.progress.push(
      { v: 1, seq: sameSeq, elapsedMs: 121, runId: sameSeqProgress.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: sameSeq, elapsedMs: 121, runId: sameSeqProgress.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    const sameSeqProgressMetrics = replayV2(sameSeqProgress.write('v2-same-seq-progress'));
    expect(contextOf(sameSeqProgressMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(sameSeqProgressMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(sameSeqProgressMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(sameSeqProgressMetrics, 'contextPressure').codes).toContain('malformed_record');

    const sameSeqAudit = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    sameSeqAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const sameAuditSeq = Math.max(...sameSeqAudit.audit.map(row => Number(row.seq))) + 1;
    sameSeqAudit.audit.push(
      { seq: sameAuditSeq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 2 } },
      { seq: sameAuditSeq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 3 } },
    );
    const sameSeqAuditMetrics = replayV2(sameSeqAudit.write('v2-same-seq-audit'));
    expect(contextOf(sameSeqAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(sameSeqAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(sameSeqAuditMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(sameSeqAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Legal root.continuation reuse of the last seq is excluded, not an admission conflict.
    const continuation = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const callSeq = continuation.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    continuation.progress.push({ v: 1, seq: callSeq, elapsedMs: 121, runId: continuation.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'root.continuation', status: 'observed', facts: {} });
    const continuationMetrics = replayV2(continuation.write('v2-root-continuation'));
    expect(sectionQuality(continuationMetrics, 'contextPressure')).toEqual({ status: 'complete', codes: [] });
    expect(contextOf(continuationMetrics)).toMatchObject({ contextPressureEvents: 0, totalCacheReadTokens: 2, callsWithPromptUsage: 1, compactionCalls: 0 });

    // Empty calls plus progress-only admission with state 0/missing/true.
    for (const admittedValue of ['zero', 'missing', true] as const) {
      const progressOnly = healthyV2Run([], { admitted: 0 });
      const seq = progressOnly.log(120, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' }) + 1;
      progressOnly.progress.push({ v: 1, seq, elapsedMs: 121, runId: progressOnly.state.runId, sessionId: 'root',
        role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
      if (admittedValue === 'missing') delete (progressOnly.state as Record<string, unknown>).admittedModelCalls;
      else if (admittedValue === true) (progressOnly.state as Record<string, unknown>).admittedModelCalls = true;
      const progressOnlyMetrics = replayV2(progressOnly.write(`v2-progress-only-admission-${String(admittedValue)}`));
      expect(sectionQuality(progressOnlyMetrics, 'contextPressure').status).toBe('partial');
      expect(sectionQuality(progressOnlyMetrics, 'contextPressure').codes).toContain('malformed_record');
      expect(contextOf(progressOnlyMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));
    }

    // An invalid progress admission status (e.g. failed) must not be treated as a valid observed admission.
    const badStatus = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    badStatus.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const badStatusRow = badStatus.progress.find(row => row.op === 'model.call');
    if (!badStatusRow) throw new Error('missing progress status row');
    badStatusRow.status = 'failed';
    const badStatusMetrics = replayV2(badStatus.write('v2-bad-progress-status'));
    expect(contextOf(badStatusMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(badStatusMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(badStatusMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(badStatusMetrics, 'contextPressure').codes).toContain('malformed_record');

    // Audit missing must not disable progress-side admission anomaly detection.
    for (const anomaly of ['same-seq', 'missing-seq', 'duplicate-seq'] as const) {
      const auditMissing = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      auditMissing.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const next = Math.max(...auditMissing.progress.map(row => Number(row.seq))) + 1;
      if (anomaly === 'same-seq') {
        auditMissing.progress.push(
          { v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
          { v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
        );
      } else if (anomaly === 'missing-seq') {
        auditMissing.progress.push({ v: 1, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root',
          role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } });
      } else {
        auditMissing.progress.push({ v: 1, seq: next, elapsedMs: 121, runId: auditMissing.state.runId, sessionId: 'root',
          role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 1 } });
      }
      const auditMissingMetrics = replayV2(auditMissing.write(`v2-audit-missing-${anomaly}`, ['evidence/control-audit.json']));
      expect(contextOf(auditMissingMetrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(auditMissingMetrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(auditMissingMetrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(auditMissingMetrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(auditMissingMetrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(auditMissingMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
    }

    // An admission candidate missing required event fields is an admission coverage defect, not silently ignored.
    for (const [source, field] of [
      ['audit', 't'], ['audit', 'sessionID'],
      ['progress', 'elapsedMs'], ['progress', 'sessionId'], ['progress', 'status'],
    ] as const) {
      const missingField = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      missingField.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const seq = Math.max(...missingField.audit.map(row => Number(row.seq))) + 1;
      if (source === 'audit') {
        const row: Record<string, unknown> = { seq, t: 121, at: 1121, sessionID: 'root', op: 'model.call', allow: true, role: 'coordinator', detail: { admitNo: 2 } };
        delete row[field];
        missingField.audit.push(row);
      } else {
        const row: Record<string, unknown> = { v: 1, seq, at: 1121, elapsedMs: 121, runId: missingField.state.runId,
          sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } };
        delete row[field];
        missingField.progress.push(row);
      }
      const missingFieldMetrics = replayV2(missingField.write(`v2-missing-field-${source}-${field}`));
      expect(contextOf(missingFieldMetrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(missingFieldMetrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(missingFieldMetrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(missingFieldMetrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(missingFieldMetrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(missingFieldMetrics, 'contextPressure').codes).toContain('malformed_record');
    }

    // Empty calls with audit missing and a progress admission conflict must stay partial, not unavailable(field_absent).
    const emptyProgressConflict = healthyV2Run([], { admitted: 0 });
    const conflictSeq = Math.max(...emptyProgressConflict.audit.map(row => Number(row.seq))) + 1;
    emptyProgressConflict.progress.push(
      { v: 1, seq: conflictSeq, elapsedMs: 121, runId: emptyProgressConflict.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: conflictSeq, elapsedMs: 121, runId: emptyProgressConflict.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    const emptyProgressMetrics = replayV2(emptyProgressConflict.write('v2-empty-audit-missing-progress-conflict', ['evidence/control-audit.json']));
    expect(sectionQuality(emptyProgressMetrics, 'contextPressure').status).toBe('partial');
    expect(sectionQuality(emptyProgressMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
    expect(contextOf(emptyProgressMetrics)).toEqual(Object.fromEntries(CONTEXT_KEYS.map(key => [key, null])));

    // Same-seq malformed non-admission variants must still participate in canonical conflict comparison.
    const deniedComplete = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const deniedSeq = deniedComplete.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    deniedComplete.progress.push({ v: 1, seq: deniedSeq, elapsedMs: 121, runId: deniedComplete.state.runId, sessionId: 'root',
      role: 'coordinator', op: 'model.call', status: 'denied', facts: { admitNo: 1 } });
    const deniedCompleteMetrics = replayV2(deniedComplete.write('v2-same-seq-denied-complete'));
    expect(contextOf(deniedCompleteMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(deniedCompleteMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(deniedCompleteMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(deniedCompleteMetrics, 'contextPressure').codes).toContain('malformed_record');

    for (const [name, omitAudit, reverse] of [
      ['denied-malformed-no-audit', true, false],
      ['denied-malformed-audit', false, false],
      ['denied-malformed-reverse', false, true],
    ] as const) {
      const variant = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
      const seq = variant.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
      const deniedRow = { v: 1, seq, runId: variant.state.runId, sessionId: 'root', role: 'coordinator',
        op: 'model.call', status: 'denied', facts: { admitNo: 1 } };
      if (reverse) variant.progress.unshift(deniedRow);
      else variant.progress.push(deniedRow);
      const dir = variant.write(`v2-same-seq-${name}`, omitAudit ? ['evidence/control-audit.json'] : []);
      const metrics = replayV2(dir);
      expect(contextOf(metrics)?.contextPressureEvents).toBeNull();
      expect(contextOf(metrics)?.totalCacheReadTokens).toBeNull();
      expect(contextOf(metrics)?.callsWithPromptUsage).toBe(1);
      expect(contextOf(metrics)?.promptUsageUnavailableCalls).toBeNull();
      expect(contextOf(metrics)?.compactionCalls).toBeNull();
      expect(sectionQuality(metrics, 'contextPressure').codes).toContain('malformed_record');
      if (omitAudit) expect(sectionQuality(metrics, 'contextPressure').codes).toContain('audit_missing');
    }

    const deniedAudit = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const auditDeniedSeq = deniedAudit.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    deniedAudit.audit.push({ seq: auditDeniedSeq, at: 1121, sessionID: 'root', op: 'model.call', allow: false, role: 'coordinator', detail: { admitNo: 1 } });
    const deniedAuditMetrics = replayV2(deniedAudit.write('v2-same-seq-audit-denied-malformed'));
    expect(contextOf(deniedAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.totalCacheReadTokens).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(deniedAuditMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(deniedAuditMetrics, 'contextPressure').codes).toContain('malformed_record');

    const invalidAuditSource = healthyV2Run([makeCall(1, { input: 10, cacheRead: 2, promptTokens: 12 })], { admitted: 1 });
    const invalidAuditSeq = invalidAuditSource.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const invalidAuditDir = invalidAuditSource.write('v2-audit-non-array');
    writeFileSync(join(invalidAuditDir, 'evidence', 'control-audit.json'), '{}');
    invalidAuditSource.progress.push(
      { v: 1, seq: invalidAuditSeq + 1, elapsedMs: 121, runId: invalidAuditSource.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 2 } },
      { v: 1, seq: invalidAuditSeq + 1, elapsedMs: 121, runId: invalidAuditSource.state.runId, sessionId: 'root', role: 'coordinator', op: 'model.call', status: 'observed', facts: { admitNo: 3 } },
    );
    writeFileSync(join(invalidAuditDir, 'progress.jsonl'), invalidAuditSource.progress.map(row => `${JSON.stringify(row)}\n`).join(''));
    const invalidAuditMetrics = replayV2(invalidAuditDir);
    expect(contextOf(invalidAuditMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(invalidAuditMetrics, 'contextPressure').codes).toEqual(expect.arrayContaining(['source_invalid', 'malformed_record']));

    const gap = healthyV2Run([makeCall(1), makeCall(3)], { admitted: 2 });
    gap.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    gap.log(121, 'model.call', 'root', 'coordinator', { admitNo: 3 });
    const gapMetrics = replayV2(gap.write('v2-admission-gap'));
    expect(contextOf(gapMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(sectionQuality(gapMetrics, 'contextPressure').codes).toContain('malformed_record');

    const duplicate = healthyV2Run([makeCall(1)], { admitted: 1 });
    duplicate.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    duplicate.log(121, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const duplicateMetrics = replayV2(duplicate.write('v2-duplicate-admission'));
    expect(contextOf(duplicateMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(duplicateMetrics, 'contextPressure').codes).toContain('malformed_record');

    const crossSource = healthyV2Run([makeCall(1)], { admitted: 1 });
    crossSource.log(120, 'model.call', 'root', 'coordinator', { admitNo: 1 });
    const progressCall = crossSource.progress.find(row => row.op === 'model.call');
    if (!progressCall) throw new Error('missing progress model.call');
    progressCall.facts = { ...asRecord(progressCall.facts), admitNo: 2 };
    const crossMetrics = replayV2(crossSource.write('v2-cross-source-admission'));
    expect(contextOf(crossMetrics)?.contextPressureEvents).toBeNull();
    expect(contextOf(crossMetrics)?.callsWithPromptUsage).toBe(1);
    expect(contextOf(crossMetrics)?.promptUsageUnavailableCalls).toBeNull();
    expect(contextOf(crossMetrics)?.compactionCalls).toBeNull();
    expect(sectionQuality(crossMetrics, 'contextPressure').codes).toContain('malformed_record');
  });

  it('R17: malformed budget containers and invalid thresholds stay malformed even without an audit source', () => {
    const listBudget = healthyV2Run([makeCall(1)], { admitted: 1 });
    appendPressureEvent(listBudget, 1);
    listBudget.state.budget = [];
    const listMetrics = replayV2(listBudget.write('v2-budget-list'));
    expect(contextOf(listMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(listMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });

    const nullBudget = healthyV2Run([makeCall(1)], { admitted: 1 });
    nullBudget.state.budget = null;
    const nullMetrics = replayV2(nullBudget.write('v2-budget-null'));
    expect(contextOf(nullMetrics)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(nullMetrics, 'contextPressure')).toEqual({ status: 'partial', codes: ['malformed_record'] });

    const badThresholdNoAudit = healthyV2Run([makeCall(1)], { admitted: 1, thresholds: false });
    asRecord(badThresholdNoAudit.state.budget).contextPressureWarnRatio = 0.5;
    const noAudit = replayV2(badThresholdNoAudit.write('v2-bad-threshold-no-audit', ['evidence/control-audit.json']));
    expect(contextOf(noAudit)?.contextPressureEvents).toBeNull();
    expect(sectionQuality(noAudit, 'contextPressure').codes).toEqual(expect.arrayContaining(['audit_missing', 'malformed_record']));
  });
});

describe('V19 replay-metrics/v2: isolation, privacy, rendering and CLI versions', () => {
  it('R11: a throwing contextPressure builder is isolated, restored and leaks no exception text', () => {
    const dir = healthyV2Run([makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 })], { admitted: 1 }).write('v2-isolation');
    const python = `import importlib.util, json, sys
from pathlib import Path
script, run_dir, mark = sys.argv[1:4]
spec = importlib.util.spec_from_file_location("pfv", script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
original = mod.REPLAY_BUILDERS_V2["contextPressure"]
def exploding(_ctx, _q):
    raise RuntimeError(mark)
try:
    mod.REPLAY_BUILDERS_V2["contextPressure"] = exploding
    snap = mod.RunSnapshot(Path(run_dir).resolve(), True)
    failed = mod.replay_metrics(snap, 2)
finally:
    mod.REPLAY_BUILDERS_V2["contextPressure"] = original
normal_v1 = mod.analyze_run(Path(run_dir), False, True, 1)["replayMetrics"]
normal_v2 = mod.analyze_run(Path(run_dir), False, True, 2)["replayMetrics"]
sys.stdout.write(json.dumps({"failed": failed, "md": "\\n".join(mod.render_replay(1, failed)), "normal_v1": normal_v1, "normal_v2": normal_v2}))`;
    const result = spawnSync('python3', ['-B', '-I', '-c', python, SCRIPT, dir, MARK], { encoding: 'utf8' });
    expect([result.status, result.stderr]).toEqual([0, '']);
    expect(result.stdout).not.toContain(MARK);
    const parsed = asRecord(JSON.parse(result.stdout));
    const failed = asRecord(parsed.failed);
    const normalV1 = asRecord(parsed.normal_v1);
    const normalV2 = asRecord(parsed.normal_v2);
    expect(failed.contextPressure).toBeNull();
    expect(sectionQuality(failed, 'contextPressure')).toEqual({ status: 'unavailable', codes: ['replay_failed'] });
    for (const section of SECTIONS) {
      expect(failed[section]).toEqual(normalV1[section]);
      expect(sectionQuality(failed, section)).toEqual(sectionQuality(normalV1, section));
    }
    const md = String(parsed.md);
    expect(md).toContain('### Replay metrics: run #1');
    expect(md).toContain('| contextPressure | unavailable | replay_failed |');
    expect(md).not.toContain('| contextPressure.');
    expect(md).not.toContain(MARK);
    expect(md).not.toContain('Traceback');
    expect(normalV2.schema).toBe('replay-metrics/v2');
    expect(contextOf(normalV2)?.contextPressureEvents).toBe(0);
  });

  it('R12: planted free text in every contextPressure data position never reaches JSON or Markdown', () => {
    const r = healthyV2Run([makeCall(1, {
      promptUsage: { availability: 'reported', promptTokens: 30, cacheRead: 20, cacheWrite: null, [`extra-${MARK}`]: MARK },
      requestMaxTokens: { availability: 'reported', hostCap: 1000, engineMaxTokens: 500, effectiveMaxTokens: 500, [`extra-${MARK}`]: MARK },
      requestKind: `kind-${MARK}`,
      extra: { [`unknown-${MARK}`]: MARK },
    })], { admitted: 1 });
    appendPressureEvent(r, 1);
    const dir = r.write('v2-privacy');
    for (const format of ['json', 'md'] as const) {
      const out = check([dir], ['--replay-metrics', '--replay-metrics-version', '2'], format);
      expect([out.status, out.stderr]).toEqual([0, '']);
      expect(out.stdout).not.toContain(MARK);
      expect(out.stdout).not.toContain('Traceback');
    }
  });

  it('R13: Markdown v2 renders contextPressure quality and metric rows, and a null section still renders', () => {
    const dir = healthyV2Run([makeCall(1, { input: 100, cacheRead: 30, promptTokens: 130 })], { admitted: 1 }).write('v2-markdown');
    const md = check([dir], ['--replay-metrics', '--replay-metrics-version', '2'], 'md');
    expect([md.status, md.stderr]).toEqual([0, '']);
    expect(md.stdout).toContain('### Replay metrics: run #1');
    expect(md.stdout).toContain('| contextPressure | complete | - |');
    expect(md.stdout).toContain('| contextPressure.maxPromptTokens | 130 |');
    expect(md.stdout).toContain('| contextPressure.contextPressureEvents | 0 |');
    expect(md.stdout).not.toContain(MARK);
  });

  it('R14: replay version CLI combinations fail with exit code 2 and empty stdout', () => {
    const dir = healthyRun().write('v2-cli');
    for (const flags of [
      ['--replay-metrics-version', '2'], ['--replay-metrics-version', '1'],
      ...['3', '0', '-1', '01', '2.0', 'abc', 'v2'].map(value => ['--replay-metrics', '--replay-metrics-version', value]),
    ]) {
      const r = check([dir], flags);
      expect([r.status, r.stdout, r.stderr.length > 0], JSON.stringify(flags)).toEqual([2, '', true]);
    }
  });
});

// ---------------------------------------------------------------- V19 B2b T15/T18: invalidates replay consistency

describe('V19 B2b replay-metrics: invalidates folding, review, restoration and consistency', () => {
  const OTHER = 'chal-other';
  const finishRun = (r: SynthRun) => {
    r.log(30, 'stop_marked', 'root', 'coordinator', { reason: 'completed' });
    r.log(31, 'stop_enumerated', 'root', 'coordinator', { sessions: ['root'] });
    r.state.status = 'completed'; r.state.stopReason = 'completed';
    r.state.timeline = [{ t: 0, event: 'start' }, { t: 67, event: 'root_idle' }, { t: 74, event: 'opencode_closed' }];
  };
  const criticLog = (r: SynthRun, t: number, detail: Row = {}) =>
    r.log(t, 'progress.note', 'critic-1', 'recovery-critic', { challenge: CHALLENGE, stage: 'recovery', route: 'continue', summary: 'synthetic review', ...detail });
  const baseInvalidated = () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    criticLog(r, 1, { review_mode: 'stop_review', reviewed_ids: [] });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 10, scope_present: false, tested_non_exec: 1, premises_tested: 0, premises_assumed: 1 });
    r.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 20, invalidates: [10], evidence_kinds: ['http'], provenance_tier: 'exec' });
    criticLog(r, 4, { reviewed_ids: [20] });
    r.log(10, 'stop.readiness', 'root', 'coordinator', { status: 'blocked', remainingMs: 1000, activeChannels: false, skipReviewUsedWithActiveChannels: false, blockers: { unreviewed_refutations: 0 } });
    return r;
  };

  it('T15: an invalidated refutation leaves scope stats, a Critic review of its source clears pending, and superseding the last source restores it', () => {
    const before = baseInvalidated();
    finishRun(before);
    const dirBefore = before.write('inv-before');
    const mBefore = replay(dirBefore);
    expect(mBefore.scopeAndProvenance).toMatchObject({ refutationsMissingScope: 0, testedNonExecEntries: 0 });
    expect(mBefore.postCriticWrites).toMatchObject({ postCriticEntryIds: 0, postCriticClosedQuestionIds: 0 });
    expect(mBefore.quality.scopeAndProvenance.status).toBe('complete');

    const restored = baseInvalidated();
    restored.entry(5, 'solver-a', 'domain-solver', { slot: 'facts', id: 21, supersedes: 20, evidence_kinds: ['job'], provenance_tier: 'exec' });
    finishRun(restored);
    const dirRestored = restored.write('inv-restored');
    const mRestored = replay(dirRestored);
    expect(mRestored.scopeAndProvenance).toMatchObject({ refutationsMissingScope: 1, testedNonExecEntries: 1 });
    expect(mRestored.postCriticWrites.postCriticEntryIds).toBe(2);
    const v2Restored = replayV2(dirRestored);
    for (const section of SECTIONS) {
      expect(v2Restored[section]).toEqual(mRestored[section]);
      expect(sectionQuality(v2Restored, section)).toEqual(sectionQuality(mRestored, section));
    }

    const cleared = baseInvalidated();
    cleared.entry(5, 'solver-a', 'domain-solver', { slot: 'facts', id: 21, supersedes: 20, evidence_kinds: ['job'], provenance_tier: 'exec' });
    criticLog(cleared, 6, { reviewed_ids: [10, 21] });
    finishRun(cleared);
    const mCleared = replay(cleared.write('inv-cleared'));
    expect(mCleared.scopeAndProvenance).toMatchObject({ refutationsMissingScope: 1, testedNonExecEntries: 1 });
    expect(mCleared.postCriticWrites.postCriticEntryIds).toBe(0);
  });

  it('T15: pre-Critic pending counts follow the source-review clearing formula (2 -> 1 -> 0)', () => {
    const withPreCritic = () => {
      const r = new SynthRun();
      r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
      criticLog(r, 1, { review_mode: 'stop_review', reviewed_ids: [] });
      r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 10, scope_present: false });
      r.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 20, invalidates: [10] });
      return r;
    };
    const before = withPreCritic();
    finishRun(before);
    expect(replay(before.write('inv-pre-before')).postCriticWrites.postCriticEntryIds).toBe(2);
    const onlyR = withPreCritic();
    criticLog(onlyR, 4, { review_mode: 'stop_review', reviewed_ids: [10] });
    finishRun(onlyR);
    expect(replay(onlyR.write('inv-pre-r')).postCriticWrites.postCriticEntryIds).toBe(1);
    const onlyF = withPreCritic();
    criticLog(onlyF, 4, { review_mode: 'stop_review', reviewed_ids: [20] });
    finishRun(onlyF);
    expect(replay(onlyF.write('inv-pre-f')).postCriticWrites.postCriticEntryIds).toBe(0);
  });

  it('T15: illegal/mixed invalidates fields are ignored whole, cross-challenge same ids stay isolated, denied events are ignored and the marker never leaks', () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 40, scope_present: false });
    r.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 41, invalidates: [40, MARK] });
    r.entry(4, 'solver-a', 'domain-solver', { slot: 'refuted', id: 42, scope_present: false });
    r.entry(5, 'solver-a', 'domain-solver', { slot: 'facts', id: 43, invalidates: [42, 42] });
    r.entry(6, 'solver-a', 'domain-solver', { slot: 'refuted', id: 44, scope_present: false });
    r.entry(7, 'solver-a', 'domain-solver', { slot: 'facts', id: 45, invalidates: [44, 1, 2, 3, 4] });
    r.log(8, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: CHALLENGE, slot: 'facts', id: 46, invalidates: [44] }, { allow: false });
    r.log(9, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: OTHER, slot: 'refuted', id: 40, scope_present: false });
    r.log(10, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: OTHER, slot: 'facts', id: 50, invalidates: [40] });
    finishRun(r);
    const m = replay(r.write('inv-malformed'));
    expect(m.scopeAndProvenance).toMatchObject({ refutationsMissingScope: 3, testedNonExecEntries: 0 });
    expect(m.quality.scopeAndProvenance.status).toBe('complete');
    expect(JSON.stringify(m)).not.toContain(MARK);
    // A superseded key is permanently dead: reusing its id later never revives it in the offline fold.
    const reused = new SynthRun();
    reused.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    reused.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 70, scope_present: false });
    reused.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 71, supersedes: 70 });
    reused.entry(4, 'solver-a', 'domain-solver', { slot: 'refuted', id: 70, scope_present: false });
    finishRun(reused);
    expect(replay(reused.write('inv-dead-reuse')).scopeAndProvenance).toMatchObject({ refutationsMissingScope: 0, testedNonExecEntries: 0 });
  });

  it('T15: a dead-key supersede event still restores its affected refutation in Python replay and TS fold', () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 1, scope_present: false });
    r.entry(3, 'solver-a', 'domain-solver', { slot: 'facts', id: 2, invalidates: [1] });
    r.entry(4, 'solver-a', 'domain-solver', { slot: 'facts', id: 3 });
    r.entry(5, 'solver-a', 'domain-solver', { slot: 'facts', id: 4, supersedes: 3 });
    criticLog(r, 6, {});
    r.entry(7, 'solver-a', 'domain-solver', { slot: 'facts', id: 3, supersedes: 2 });
    finishRun(r);
    const events = r.audit.filter(a => a.op === 'workbook.entry' && a.allow && a.role !== 'recovery-critic').map(a => ({
      seq: a.seq, challenge: typeof a.detail.challenge === 'string' ? a.detail.challenge : null, id: a.detail.id, slot: a.detail.slot,
      ...(typeof a.detail.status === 'string' ? { status: a.detail.status } : {}),
      ...(typeof a.detail.supersedes === 'number' ? { supersedes: a.detail.supersedes } : {}),
      invalidates: a.detail.invalidates,
    }));
    const fold = foldWorkbookAuditState(events);
    const keyR = workbookAuditKey(CHALLENGE, 1), keyId3 = workbookAuditKey(CHALLENGE, 3);
    expect(fold.live.has(keyId3)).toBe(false);
    expect(fold.restoredSeq.get(keyR)).toBe(7);
    expect(fold.invalidators.get(keyR) ?? []).toEqual([]);
    expect(fold.entrySeq.get(keyId3)).toBe(7);
    const dir = r.write('inv-dead-key-restore');
    const m = replay(dir);
    expect(m.scopeAndProvenance.refutationsMissingScope).toBe(1);
    expect(m.postCriticWrites.postCriticEntryIds).toBe(1);
    const v2 = replayV2(dir);
    expect(v2.scopeAndProvenance).toEqual(m.scopeAndProvenance);
    expect(v2.postCriticWrites).toEqual(m.postCriticWrites);
  });

  it('T18: the TS replay metrics match the Python self-test on the identical event sequence and stay version-consistent', () => {
    const r = new SynthRun();
    r.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    r.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 10, scope_present: false, tested_non_exec: 1, premises_tested: 0, premises_assumed: 1 });
    r.log(3, 'workbook.entry', 'solver-a', 'domain-solver', { challenge: OTHER, slot: 'refuted', id: 10, scope_present: false, tested_non_exec: 0, premises_tested: 0, premises_assumed: 1 });
    r.entry(4, 'solver-a', 'domain-solver', { slot: 'facts', id: 20, invalidates: [10], evidence_kinds: ['http'], provenance_tier: 'exec' });
    criticLog(r, 5, { reviewed_ids: [10] });
    r.entry(6, 'solver-a', 'domain-solver', { slot: 'hypotheses', status: 'refuted', id: 12, scope_present: true });
    r.entry(7, 'solver-a', 'domain-solver', { slot: 'facts', id: 21, invalidates: [10, 12], evidence_kinds: ['job'], provenance_tier: 'exec' });
    r.entry(8, 'solver-a', 'domain-solver', { slot: 'facts', id: 22, supersedes: 20, invalidates: [10], evidence_kinds: ['http'], provenance_tier: 'exec' });
    r.entry(9, 'solver-a', 'domain-solver', { slot: 'facts', id: 23, supersedes: 21, evidence_kinds: ['job'], provenance_tier: 'exec' });
    r.entry(10, 'solver-a', 'domain-solver', { slot: 'facts', id: 24, supersedes: 22, evidence_kinds: ['http'], provenance_tier: 'exec' });
    criticLog(r, 11, { reviewed_ids: [10] });
    criticLog(r, 12, { review_mode: 'stop_review' });
    criticLog(r, 13, {});
    r.entry(14, 'solver-a', 'domain-solver', { slot: 'refuted', id: 13, scope_present: false, tested_non_exec: 1 });
    r.entry(15, 'solver-a', 'domain-solver', { slot: 'facts', id: 25, invalidates: [13] });
    r.entry(16, 'solver-a', 'domain-solver', { slot: 'refuted', id: 14, scope_present: false });
    r.entry(17, 'solver-a', 'domain-solver', { slot: 'facts', id: 26, invalidates: [14, 'evil'] });
    r.entry(18, 'solver-a', 'domain-solver', { slot: 'facts', id: 27, invalidates: [27] });
    r.entry(19, 'solver-a', 'domain-solver', { slot: 'facts', id: 28, invalidates: [10, 11, 12, 13, 14] });
    r.entry(20, 'solver-a', 'domain-solver', { slot: 'facts', id: 29, invalidates: [999] });
    r.log(21, 'stop.readiness', 'root', 'coordinator', { status: 'blocked', remainingMs: 1000, activeChannels: false, skipReviewUsedWithActiveChannels: false, blockers: { unreviewed_refutations: 3 } });
    finishRun(r);
    const dir = r.write('inv-ts-python');
    const v1 = replay(dir);
    expect(v1.quality.scopeAndProvenance.status).toBe('complete');
    expect(v1.scopeAndProvenance).toEqual({ refutationsMissingScope: 3, testedNonExecEntries: 1, supportedHypothesesFileOnly: 0, openHypothesesWithoutTest: 0, staticAnalystZeroRefCaps: 0 });
    expect(v1.postCriticWrites).toEqual({ lastCriticSeqCount: 1, postCriticEntryIds: 7, postCriticClosedQuestionIds: 0, skipReviewUsedWithActiveChannels: false });
    const v2 = replayV2(dir);
    for (const section of SECTIONS) expect(v2[section]).toEqual(v1[section]);

    const events = r.audit.filter(a => a.op === 'workbook.entry' && a.allow && a.role !== 'recovery-critic').map(a => ({
      seq: a.seq, challenge: typeof a.detail.challenge === 'string' ? a.detail.challenge : null, id: a.detail.id, slot: a.detail.slot,
      ...(typeof a.detail.status === 'string' ? { status: a.detail.status } : {}),
      ...(typeof a.detail.supersedes === 'number' ? { supersedes: a.detail.supersedes } : {}),
      invalidates: a.detail.invalidates,
    }));
    const fold = foldWorkbookAuditState(events);
    const key = (challenge: string, id: number) => workbookAuditKey(challenge, id);
    expect(fold.live.has(key(CHALLENGE, 10))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 12))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 13))).toBe(true);
    expect(fold.live.has(key(CHALLENGE, 14))).toBe(true);
    expect(fold.live.has(key(OTHER, 10))).toBe(true);
    for (const dead of [20, 21, 22]) expect(fold.live.has(key(CHALLENGE, dead)), `dead ${dead}`).toBe(false);
    expect(fold.restoredSeq.get(key(CHALLENGE, 10))).toBe(10);
    expect(fold.restoredSeq.get(key(CHALLENGE, 12))).toBe(9);
    expect(fold.restoredSeq.has(key(CHALLENGE, 13))).toBe(false);
    expect(fold.restoredSeq.has(key(CHALLENGE, 14))).toBe(false);
    expect(fold.invalidators.get(key(CHALLENGE, 10)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(CHALLENGE, 12)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(CHALLENGE, 13))).toEqual([{ id: 25, seq: 15 }]);
    expect(fold.invalidators.get(key(CHALLENGE, 14)) ?? []).toEqual([]);
    expect(fold.invalidators.get(key(OTHER, 10)) ?? []).toEqual([]);
    expect(fold.entrySeq.get(key(CHALLENGE, 10))).toBe(2);
    expect(fold.entrySeq.get(key(OTHER, 10))).toBe(3);
    expect(fold.entrySeq.get(key(CHALLENGE, 12))).toBe(6);
    expect(fold.entrySeq.get(key(CHALLENGE, 13))).toBe(14);
    expect(fold.entrySeq.get(key(CHALLENGE, 14))).toBe(16);
    for (const dead of [20, 21, 22]) expect(fold.entrySeq.get(key(CHALLENGE, dead)), `dead seq ${dead}`).toBe(dead === 20 ? 4 : dead === 21 ? 7 : 8);

    const reviews = r.audit.filter(a => a.op === 'progress.note' && a.allow && a.role === 'recovery-critic').map(a => criticReviewOf(a.seq, a.detail));
    const reviewed = (challenge: string, id: number) => {
      const k = key(challenge, id);
      const entry = fold.live.get(k)!;
      const effectiveSeq = Math.max(fold.entrySeq.get(k) ?? entry.seq, fold.restoredSeq.get(k) ?? 0);
      const activeInvalidators = fold.invalidators.get(k) ?? [];
      return isRefutationReviewed({ id, challenge, seq: effectiveSeq, ...(activeInvalidators.length ? { activeInvalidators } : {}) }, reviews);
    };
    expect(reviewed(CHALLENGE, 10)).toBe(true);
    expect(reviewed(CHALLENGE, 12)).toBe(true);
    expect(reviewed(CHALLENGE, 13)).toBe(false);
    expect(reviewed(CHALLENGE, 14)).toBe(false);
    expect(reviewed(OTHER, 10)).toBe(false);
    const activeRefutations = [key(CHALLENGE, 10), key(CHALLENGE, 12), key(CHALLENGE, 13), key(CHALLENGE, 14), key(OTHER, 10)]
      .map(k => fold.live.get(k)!).filter(e => !(fold.invalidators.get(key(e.challenge!, e.id)) ?? []).length);
    expect(activeRefutations.filter(e => e.challenge === CHALLENGE && e.slot === 'refuted').length).toBe(2);
    expect(activeRefutations.some(e => e.challenge === OTHER && e.id === 10)).toBe(true);
    expect(v1.postCriticWrites.postCriticEntryIds).toBe(7);
  });

  it('T15: more than 16 post-Critic refutations and more than 8 sources keep exact counts without truncation', () => {
    const many = new SynthRun();
    many.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    criticLog(many, 2, {});
    for (let i = 0; i < 18; i++) many.entry(3 + i, 'solver-a', 'domain-solver', { slot: 'refuted', id: 100 + i, scope_present: true });
    finishRun(many);
    const mMany = replay(many.write('inv-many'));
    expect(mMany.postCriticWrites.postCriticEntryIds).toBe(18);

    const sources = new SynthRun();
    sources.log(0, 'bind', 'root', 'coordinator', { role: 'coordinator', via: 'root' });
    sources.entry(2, 'solver-a', 'domain-solver', { slot: 'refuted', id: 300, scope_present: false });
    for (let i = 0; i < 10; i++) sources.entry(3 + i, 'solver-a', 'domain-solver', { slot: 'facts', id: 301 + i, invalidates: [300] });
    finishRun(sources);
    const mSources = replay(sources.write('inv-sources'));
    expect(mSources.scopeAndProvenance.refutationsMissingScope).toBe(0);
    expect(mSources.quality.scopeAndProvenance.status).toBe('complete');
  });
});

// ---------------------------------------------------------------- V19 B2b T15: historical v1/v2 golden bytes

describe('V19 B2b T15: fixed historical fixture stays byte-identical in v1 and v2 JSON/Markdown', () => {
  const GOLDEN_V2_JSON = `{
  "runs": [
    {
      "run": "golden-run",
      "hasAudit": true,
      "hasProgress": true,
      "solved": false,
      "submissions": 0,
      "status": "completed",
      "stopReason": "completed",
      "usage": {
        "availability": "reported",
        "observableTokens": 16,
        "lowerBound": false
      },
      "revision": {
        "commit": null,
        "productDirty": null,
        "configSha256": null
      },
      "critic": {
        "notes": 0,
        "views": 0,
        "viewsGt8k": 0,
        "maxChars": 0,
        "truncatedViews": 0,
        "firstTruncatedSeq": null,
        "shortRowViews": 0,
        "skipReviewFlagged": 0
      },
      "closures": {
        "total": 0,
        "byReason": {},
        "anomalyZeroCritic": false
      },
      "dispatches": {
        "domain-solver": 0,
        "recovery-critic": 0,
        "engineer": 0,
        "verifier": 0
      },
      "skillDelivery": {
        "refsDeliveredEvents": 0,
        "undeliveredHints": 0
      },
      "testedNonExec": {
        "events": 0,
        "testedPremiseEntries": 0,
        "distinctEntryIds": 0,
        "terminalUnsupersededIds": 0,
        "firstSeq": null
      },
      "tools": {
        "reconNoteDenied": 0,
        "httpBatchOk": 0,
        "httpBatchDenied": 0,
        "callbackCreateOk": 0,
        "callbackCreateDenied": 0
      },
      "denialsByReason": {},
      "transport": {
        "heartbeatEvents": 0,
        "rpcErrorCount": 0,
        "firstRpcErrorSeq": null
      },
      "replayMetrics": {
        "schema": "replay-metrics/v2",
        "sources": {
          "state": "ok",
          "completion": "ok",
          "audit": "ok",
          "progress": "ok",
          "modelCalls": "ok",
          "toolResources": "ok"
        },
        "quality": {
          "truncation": {
            "status": "complete",
            "codes": []
          },
          "jobBurn": {
            "status": "complete",
            "codes": []
          },
          "evidenceReadability": {
            "status": "complete",
            "codes": []
          },
          "scopeAndProvenance": {
            "status": "complete",
            "codes": []
          },
          "postCriticWrites": {
            "status": "complete",
            "codes": []
          },
          "stopReadiness": {
            "status": "complete",
            "codes": []
          },
          "knowledgeFunnel": {
            "status": "complete",
            "codes": []
          },
          "contextPressure": {
            "status": "unavailable",
            "codes": [
              "field_absent"
            ]
          }
        },
        "truncation": {
          "totalCalls": 1,
          "lengthCalls": 0,
          "emptyOutputLengthCalls": 0,
          "byRole": {
            "coordinator": {
              "total": 1,
              "length": 0
            }
          },
          "emptyChildCompletions": 0
        },
        "jobBurn": {
          "admitted": 1,
          "maxToolJobs": 2,
          "exhaustedAtElapsedMs": null,
          "maxSingleExecutionShare": 1.0,
          "postExhaustionHttpCalls": 0
        },
        "evidenceReadability": {
          "criticArtifactSourceDenials": 0,
          "criticLaterRecoveredReads": 0,
          "workspacePathDenials": 0,
          "beforeExecuteMismatches": 0
        },
        "scopeAndProvenance": {
          "refutationsMissingScope": 0,
          "testedNonExecEntries": 0,
          "supportedHypothesesFileOnly": 0,
          "openHypothesesWithoutTest": 0,
          "staticAnalystZeroRefCaps": 0
        },
        "postCriticWrites": {
          "lastCriticSeqCount": 0,
          "postCriticEntryIds": 0,
          "postCriticClosedQuestionIds": 0,
          "skipReviewUsedWithActiveChannels": false
        },
        "stopReadiness": {
          "status": "ready",
          "stopReason": "completed",
          "remainingMsAtStop": 60000,
          "observableTokensUsed": 16,
          "maxObservableTokens": 1000,
          "zeroCandidateEarlyStop": true,
          "activeChannelsAtStop": false,
          "blockers": {}
        },
        "knowledgeFunnel": {
          "installedRefs": 2,
          "suggested": 1,
          "delivered": 1,
          "read": 1,
          "suggestedDelivered": 1,
          "suggestedRead": 1,
          "rates": {
            "delivery": 0.5,
            "read": 1
          },
          "postDeliveryEvents": {
            "newToolFamilies": 0,
            "workbookEntries": 1,
            "hypothesesWithTest": 0
          },
          "appliedProxyObserved": false
        },
        "contextPressure": {
          "maxPromptTokens": null,
          "totalCacheReadTokens": null,
          "callsWithPromptUsage": null,
          "promptUsageUnavailableCalls": null,
          "minEffectiveMaxTokens": null,
          "maxTokensUnavailableCalls": null,
          "invalidEngineMaxTokensCalls": null,
          "compactionCalls": null,
          "contextPressureEvents": null
        }
      }
    }
  ]
}
`;
  const GOLDEN_V2_MD = `| Run | Solved | Status / Stop | Usage | Commit | Critic (notes / views / >8K / trunc) | Closures (zero-Critic?) | Solver disp | Refs deliv | P6 tested_non_exec (non-exec / terminal / denom / first seq) | recon.note denied | http.batch (ok/deny) | cb.create (ok/deny) | Denials (by tool:reason) |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |
| golden-run | unsolved | completed / completed | 16 | unknown | 0 / 0 / 0 / 0 | 0 | 0 | 0 | 0 / 0 / 0 | 0 | 0/0 | 0/0 | - |

### Replay metrics: run #1

| Source | Status |
| --- | --- |
| state | ok |
| completion | ok |
| audit | ok |
| progress | ok |
| modelCalls | ok |
| toolResources | ok |

| Section | Quality | Codes |
| --- | --- | --- |
| truncation | complete | - |
| jobBurn | complete | - |
| evidenceReadability | complete | - |
| scopeAndProvenance | complete | - |
| postCriticWrites | complete | - |
| stopReadiness | complete | - |
| knowledgeFunnel | complete | - |
| contextPressure | unavailable | field_absent |

| Metric | Value |
| --- | --- |
| truncation.totalCalls | 1 |
| truncation.lengthCalls | 0 |
| truncation.emptyOutputLengthCalls | 0 |
| truncation.byRole.coordinator.total | 1 |
| truncation.byRole.coordinator.length | 0 |
| truncation.emptyChildCompletions | 0 |
| jobBurn.admitted | 1 |
| jobBurn.maxToolJobs | 2 |
| jobBurn.exhaustedAtElapsedMs | n/a |
| jobBurn.maxSingleExecutionShare | 1 |
| jobBurn.postExhaustionHttpCalls | 0 |
| evidenceReadability.criticArtifactSourceDenials | 0 |
| evidenceReadability.criticLaterRecoveredReads | 0 |
| evidenceReadability.workspacePathDenials | 0 |
| evidenceReadability.beforeExecuteMismatches | 0 |
| scopeAndProvenance.refutationsMissingScope | 0 |
| scopeAndProvenance.testedNonExecEntries | 0 |
| scopeAndProvenance.supportedHypothesesFileOnly | 0 |
| scopeAndProvenance.openHypothesesWithoutTest | 0 |
| scopeAndProvenance.staticAnalystZeroRefCaps | 0 |
| postCriticWrites.lastCriticSeqCount | 0 |
| postCriticWrites.postCriticEntryIds | 0 |
| postCriticWrites.postCriticClosedQuestionIds | 0 |
| postCriticWrites.skipReviewUsedWithActiveChannels | no |
| stopReadiness.status | ready |
| stopReadiness.stopReason | completed |
| stopReadiness.remainingMsAtStop | 60000 |
| stopReadiness.observableTokensUsed | 16 |
| stopReadiness.maxObservableTokens | 1000 |
| stopReadiness.zeroCandidateEarlyStop | yes |
| stopReadiness.activeChannelsAtStop | no |
| knowledgeFunnel.installedRefs | 2 |
| knowledgeFunnel.suggested | 1 |
| knowledgeFunnel.delivered | 1 |
| knowledgeFunnel.read | 1 |
| knowledgeFunnel.suggestedDelivered | 1 |
| knowledgeFunnel.suggestedRead | 1 |
| knowledgeFunnel.rates.delivery | 0.5 |
| knowledgeFunnel.rates.read | 1 |
| knowledgeFunnel.postDeliveryEvents.newToolFamilies | 0 |
| knowledgeFunnel.postDeliveryEvents.workbookEntries | 1 |
| knowledgeFunnel.postDeliveryEvents.hypothesesWithTest | 0 |
| knowledgeFunnel.appliedProxyObserved | no |
| contextPressure.maxPromptTokens | n/a |
| contextPressure.totalCacheReadTokens | n/a |
| contextPressure.callsWithPromptUsage | n/a |
| contextPressure.promptUsageUnavailableCalls | n/a |
| contextPressure.minEffectiveMaxTokens | n/a |
| contextPressure.maxTokensUnavailableCalls | n/a |
| contextPressure.invalidEngineMaxTokensCalls | n/a |
| contextPressure.compactionCalls | n/a |
| contextPressure.contextPressureEvents | n/a |
`;
  it('emits byte-identical v2 JSON and Markdown and identical v1/v2 sections for the fixed historical fixture', () => {
    const dir = goldenRun();
    const v2 = check([dir], ['--replay-metrics', '--replay-metrics-version', '2']);
    expect(v2).toEqual({ status: 0, stdout: GOLDEN_V2_JSON, stderr: '' });
    const v2md = check([dir], ['--replay-metrics', '--replay-metrics-version', '2'], 'md');
    expect(v2md).toEqual({ status: 0, stdout: GOLDEN_V2_MD, stderr: '' });
    const v1 = check([dir], ['--replay-metrics', '--replay-metrics-version', '1']);
    const a = JSON.parse(v1.stdout).runs[0].replayMetrics, b = JSON.parse(v2.stdout).runs[0].replayMetrics;
    for (const section of SECTIONS) {
      expect(b[section]).toEqual(a[section]);
      expect(b.quality[section]).toEqual(a.quality[section]);
    }
  });
});
