import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTempCleanup } from './helpers/temp-cleanup.js';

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
