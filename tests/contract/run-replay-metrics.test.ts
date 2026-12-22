import { describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { criticReviewOf, foldWorkbookAuditState, isRefutationReviewed, workbookAuditKey } from '../../apps/launcher/src/progress-ledger.js';
import { CHALLENGE, MARK, SECTIONS, check, createReplaySynth, replay, replayV2, sectionQuality, type Row } from './helpers/replay-synth.js';

// V18 WP-P0: `tests/manual/post-fix-verify.py check --replay-metrics` (replay-metrics/v1) over synthetic run directories written here.
// Every id, role, reason, ref and name below is fictional; no model, no container, no network.
const temp = useTempCleanup();
const { SynthRun, healthyRun, goldenRun } = createReplaySynth(temp);
type SynthRun = InstanceType<typeof SynthRun>;
const quality = (m: Row) => Object.fromEntries(SECTIONS.map(s => [s, m.quality[s].status]));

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
