// Hypothesis manager contracts (V17-P7): hypothesis/experiment schemas and the host-owned experiment lifecycle,
// substantiated progress and stall windows, and route / budget / admission rules. Pure in-memory HypothesisManager
// fixtures from hypothesis-fixtures.ts (kept at its original path for the integration tests); each case builds its own.
import { describe, expect, it } from 'vitest';
import { HypothesisSchema, ExperimentSchema } from '@ctf/contracts';
import { HypothesisManager, experimentFingerprint } from '@ctf/supervisor';
import { ref, hypothesis, experiment, setup } from './hypothesis-fixtures.js';

// ---------------------------------------------------------------- lifecycle (hypothesis-lifecycle)

describe('hypothesis and experiment contracts', () => {
  it('requires exact declarations and rejects model supplied completion/progress flags', () => {
    expect(HypothesisSchema.safeParse(hypothesis()).success).toBe(true);
    expect(HypothesisSchema.safeParse({ ...hypothesis(), falsifier: '' }).success).toBe(false);
    expect(ExperimentSchema.safeParse({ ...experiment(), completed: true }).success).toBe(false);
    expect(ExperimentSchema.safeParse({ ...experiment(), procedure: [] }).success).toBe(false);
    expect(ExperimentSchema.safeParse({ ...experiment(), parameters: { x: Infinity } }).success).toBe(false);
  });
  it('canonicalizes key order while retaining every mechanical dependency and ordered step', () => {
    const original = experiment();
    const reordered = { ...original, parameters: { nested: { a: 1, b: 2 }, expression: '1+1' }, state_dependencies: { session: 's1', generation: 1 } };
    expect(experimentFingerprint(original)).toBe(experimentFingerprint(reordered));
    for (const changed of [
      { ...original, input_refs: [ref('c')] }, { ...original, state_dependencies: { generation: 2 } },
      { ...original, parameters: { expression: '2+2' } },
      { ...original, procedure: [{ id: 'request', tool: 'http.request', input: { path: '/other' } }] }
    ]) expect(experimentFingerprint(changed)).not.toBe(experimentFingerprint(original));
    expect(experimentFingerprint({ ...original, id: 'other', objective: 'wording change' })).toBe(experimentFingerprint(original));
  });
});

describe('host owned experiment lifecycle', () => {
  it('requires a dispatched experiment and host issued matching ordered events', async () => {
    const { manager, events } = setup();
    expect(() => manager.completeExperiment('e1')).toThrow(/unknown/);
    const plan = experiment(); plan.procedure.push({ id: 'compare', tool: 'local.compare', input: { path: 'response' } });
    manager.startExperiment(plan);
    expect(() => manager.completeExperiment('e1')).toThrow(/runtime/);
    events.set('bad', { id: 'bad', experiment_id: 'e1', fingerprint: experimentFingerprint(plan), step_id: 'compare', outcome: 'success', failure_code: null, artifact_refs: [ref('b')] });
    await expect(manager.recordRuntimeEvent('bad')).rejects.toThrow(/ordered/);
    events.set('wrong', { ...events.get('bad') as object, id: 'wrong', step_id: 'request', fingerprint: '0'.repeat(64) });
    await expect(manager.recordRuntimeEvent('wrong')).rejects.toThrow(/fingerprint/);
    await expect(manager.recordRuntimeEvent('forged')).rejects.toThrow(/host event/);
  });
  it.each(['tool_invocation_error', 'output_parse_error', 'timeout', 'http_forbidden', 'platform_rate_limited', 'model_rate_limited'])('cannot reject mechanism from %s', async code => {
    const { manager, event } = setup(); manager.startExperiment(experiment());
    await event('failed', 'e1', 'failure', code); manager.completeExperiment('e1');
    await expect(manager.conclude('e1', { verdict: 'rejected', rationale: 'error means mechanism absent', evidence_refs: [ref('b')] })).rejects.toThrow(/mechanism/);
    await manager.conclude('e1', { verdict: 'inconclusive', rationale: 'tool did not discriminate', evidence_refs: [] });
    expect(manager.hypothesis('h1').state).toBe('inconclusive');
  });
  it('repairs in the same experiment then accepts substantiated mechanism rejection', async () => {
    const { manager, event, validations } = setup(); manager.startExperiment(experiment());
    await event('failed', 'e1', 'failure', 'output_parse_error');
    await expect(event('premature')).rejects.toThrow(/repair/);
    manager.recordActivity('e1', { kind: 'repair', reason: 'correct response decoder' });
    await event('success', 'e1', 'success', null, 'c'); manager.completeExperiment('e1');
    await manager.conclude('e1', { verdict: 'rejected', rationale: 'response contains literal expression under verified prerequisites', evidence_refs: [ref('c')] });
    expect(manager.hypothesis('h1')).toMatchObject({ state: 'rejected', contradicting_refs: [ref('c')] });
    expect(validations).toHaveLength(1);
    await expect(manager.conclude('e1', { verdict: 'supported', rationale: 'change mind', evidence_refs: [ref('c')] })).rejects.toThrow(/transition/);
  });
  it('rejects deduplicated dispatch unless a new reason is recorded', () => {
    const { manager } = setup(); manager.startExperiment(experiment());
    expect(() => manager.startExperiment(experiment('e2'))).toThrow(/fingerprint/);
    const replay = manager.startExperiment(experiment('e2'), { reason: 'original transcript was truncated; re-acquire complete discriminator', basis_refs: [ref('d')] });
    expect(replay.redispatch_reason?.reason).toContain('truncated');
    expect(() => manager.startExperiment(experiment('e3'), { reason: replay.redispatch_reason!.reason, basis_refs: [ref('d')] })).toThrow(/new reason/);
  });
  it('freezes returned records without freezing or retaining caller input', () => {
    const { manager } = setup(); const input = experiment(); const record = manager.startExperiment(input);
    input.parameters.expression = 'changed';
    expect(record.plan.parameters.expression).toBe('1+1');
    expect(() => Object.assign(record.plan.parameters, { expression: 'forged' })).toThrow();
    expect(() => Object.assign(manager.hypothesis('h1'), { state: 'rejected' })).toThrow();
  });
});

describe('negative host authority and state boundaries', () => {
  it('requires every procedure step and rejects reused runtime events', async () => {
    const { manager, events } = setup();
    const plan = experiment(); plan.procedure.push({ id: 'compare', tool: 'compare', input: { path: 'response' } });
    manager.startExperiment(plan);
    events.set('first', { id: 'first', experiment_id: 'e1', fingerprint: experimentFingerprint(plan), step_id: 'request', outcome: 'success', failure_code: null, artifact_refs: [ref('b')] });
    await manager.recordRuntimeEvent('first');
    expect(() => manager.completeExperiment('e1')).toThrow(/incomplete/);
    await expect(manager.recordRuntimeEvent('first')).rejects.toThrow(/consumed/);
    events.set('last', { ...events.get('first') as object, id: 'last', step_id: 'compare' });
    await manager.recordRuntimeEvent('last'); expect(manager.completeExperiment('e1').status).toBe('succeeded');
    expect(() => manager.completeExperiment('e1')).toThrow(/completed/);
  });
  it('requires artifact verification and refuses a runtime failure labeled hypothesis_falsified', async () => {
    const set = setup({ verifyArtifact: async () => { throw new Error('artifact missing'); } });
    set.manager.startExperiment(experiment());
    await expect(set.event('bad')).rejects.toThrow(/artifact missing/);
    expect(set.manager.experiment('e1').events).toHaveLength(0);
    const valid = setup(); valid.manager.startExperiment(experiment());
    await expect(valid.event('fake-verdict', 'e1', 'failure', 'hypothesis_falsified')).rejects.toThrow(/assessment/);
    expect(valid.manager.hypothesis('h1').state).toBe('testing');
  });
  it('rejects concluded-to-testing transitions and preserves conclusion rationale', async () => {
    const set = setup(); set.manager.startExperiment(experiment()); await set.event('done'); set.manager.completeExperiment('e1');
    await set.manager.conclude('e1', { verdict: 'stale', rationale: 'generation changed after experiment', evidence_refs: [] });
    expect(set.manager.experiment('e1').conclusion?.rationale).toContain('generation changed');
    expect(() => set.manager.startExperiment(experiment('e2'), { reason: 'new generation', basis_refs: [ref()] })).toThrow(/transition/);
  });
});

describe('mechanical fingerprint normalization regressions', () => {
  it('deduplicates renamed procedure bookkeeping IDs without a recorded new reason', () => {
    const { manager } = setup(); const original = experiment(); manager.startExperiment(original);
    const renamed = { ...experiment('renamed'), procedure: [{ ...original.procedure[0]!, id: 'same-request-new-label' }] };
    expect(experimentFingerprint(renamed)).toBe(experimentFingerprint(original));
    expect(() => manager.startExperiment(renamed)).toThrow(/fingerprint/);
  });
  it('deduplicates relocated identical content and unordered/repeated evidence refs', () => {
    const { manager } = setup(); const original = { ...experiment(), input_refs: [ref('a'), ref('c')] };
    manager.startExperiment(original);
    const relocated = { ...original, id: 'relocated', input_refs: [{ ...ref('c'), path: '/archive/c' }, { ...ref('a'), path: '/archive/a' }, ref('a')] };
    expect(experimentFingerprint(relocated)).toBe(experimentFingerprint(original));
    expect(() => manager.startExperiment(relocated)).toThrow(/fingerprint/);
    expect(experimentFingerprint({ ...original, input_refs: [{ ...ref('a'), size: 2 }, ref('c')] })).not.toBe(experimentFingerprint(original));
  });
  it('retains executable paths, ordered procedure and ordered tool inputs as mechanical differences', () => {
    const original = experiment(); original.procedure.push({ id: 'compare', tool: 'local.compare', input: { path: '/tmp/response' } });
    for (const changed of [
      { ...original, procedure: [...original.procedure].reverse() },
      { ...original, procedure: [{ ...original.procedure[0]!, input: { path: '/other-executable-input' } }, original.procedure[1]!] },
      { ...original, parameters: { ordered_inputs: ['a', 'b'] } },
      { ...original, state_dependencies: { generation: 2, session: 's1' } }
    ]) expect(experimentFingerprint(changed)).not.toBe(experimentFingerprint(original));
    expect(experimentFingerprint({ ...original, parameters: { ordered_inputs: ['a', 'b'] } }))
      .not.toBe(experimentFingerprint({ ...original, parameters: { ordered_inputs: ['b', 'a'] } }));
  });
});

// ---------------------------------------------------------------- semantic progress (hypothesis-progress)

async function completed(set: ReturnType<typeof setup>, id: string, letter = 'b') {
  set.manager.startExperiment(experiment(id), id === 'e1' ? undefined : { reason: `new diagnostic requirement ${id}`, basis_refs: [ref('f')] });
  await set.event(`event-${id}`, id, 'success', null, letter);
  set.manager.completeExperiment(id);
}
const reduction = (id = 'e1', before = 100, after = 20, letter = 'b') => ({
  kind: 'search_space_reduction', experiment_id: id, scope: 'candidate keys', measure: 'candidate count', before, after,
  rationale: 'tested constraints eliminate candidates', evidence_refs: [ref(letter)]
});

describe('substantiated semantic progress and stall windows', () => {
  it('ignores empty windows and waits; requests Strategy after two real completed no-progress windows then optionally one Critic', async () => {
    const set = setup(); const { manager } = set;
    expect(manager.finishWindow()).toMatchObject({ completed_experiments: [], consecutive_no_progress: 0, request: null });
    manager.startExperiment(experiment()); manager.recordActivity('e1', { kind: 'wait', reason: 'approved job remains within deadline' });
    expect(manager.finishWindow().consecutive_no_progress).toBe(0);
    await set.event('e1-done'); manager.completeExperiment('e1');
    expect(manager.finishWindow()).toMatchObject({ consecutive_no_progress: 1, request: null });
    expect(() => manager.requestRecoveryCritic('need independent diagnosis')).toThrow(/Strategy/);
    await completed(set, 'e2');
    expect(manager.finishWindow()).toMatchObject({ consecutive_no_progress: 2, request: 'strategy' });
    expect(() => manager.requestRecoveryCritic('need independent diagnosis')).toThrow(/Strategy/);
    manager.strategyReplanned('reinspect generation and discriminator');
    expect(manager.requestRecoveryCritic('new strategy still has unresolved assumptions').request).toBe('recovery_critic');
    expect(() => manager.requestRecoveryCritic('again')).toThrow(/once/);
  });
  it('repair and transient retry do not reset a stalled window; repairs are bounded', async () => {
    const set = setup(); const { manager } = set; await completed(set, 'e1'); manager.finishWindow();
    manager.startExperiment(experiment('e2'), { reason: 're-acquire diagnostic output', basis_refs: [ref('a')] });
    await set.event('bad', 'e2', 'failure', 'tool_invocation_error');
    manager.recordActivity('e2', { kind: 'repair', reason: 'correct quoting' });
    await set.event('bad-again', 'e2', 'failure', 'timeout');
    expect(() => manager.recordActivity('e2', { kind: 'repair', reason: 'try again' })).toThrow(/budget/);
    manager.recordActivity('e2', { kind: 'transient_retry', reason: 'observe Retry-After without redispatch' });
    manager.completeExperiment('e2');
    expect(manager.finishWindow()).toMatchObject({ consecutive_no_progress: 2, request: 'strategy' });
  });
  it('requires quantitative evidence, a completed experiment and explicit host substantiation', async () => {
    const set = setup(); const { manager } = set;
    await expect(manager.recordProgress(reduction())).rejects.toThrow(/unknown/);
    await completed(set, 'e1');
    for (const claim of [reduction('e1', 20, 20), reduction('e1', 10, 20), { ...reduction(), evidence_refs: [] }, { ...reduction(), semantic_progress: true }, reduction('e1', 100, 20, 'c')]) {
      await expect(manager.recordProgress(claim)).rejects.toThrow();
    }
    expect((await manager.recordProgress(reduction())).accepted).toBe(true);
    expect(manager.finishWindow()).toMatchObject({ consecutive_no_progress: 0 });
    await completed(set, 'e2');
    expect((await manager.recordProgress({ ...reduction('e2'), rationale: 'same evidence renamed' })).accepted).toBe(false);
    expect(manager.finishWindow().consecutive_no_progress).toBe(1);
    await completed(set, 'e3', 'c');
    await expect(manager.recordProgress(reduction('e3', 100, 10, 'c'))).rejects.toThrow(/baseline/);
    expect((await manager.recordProgress(reduction('e3', 20, 10, 'c'))).accepted).toBe(true);
    expect(manager.finishWindow().consecutive_no_progress).toBe(0);
  });
  it('rejects unsupported host validation and never counts arbitrary output or a caller boolean', async () => {
    const manager = new HypothesisManager({ verifyArtifact: async () => true, resolveRuntimeEvent: async () => ({}), validateProgress: async () => ({ substantiation: '' }) });
    manager.addHypothesis(hypothesis()); manager.setRoutes({ primary: 'h1', counterprobe: null });
    await expect(manager.recordProgress({ kind: 'poll', semantic_progress: true })).rejects.toThrow();
    const set = setup(); await completed(set, 'e1');
    await expect(set.manager.recordProgress({ kind: 'evidence', experiment_id: 'e1', hypothesis_id: 'unrelated', verdict: 'supported', rationale: 'new output', evidence_refs: [ref('b')] })).rejects.toThrow(/hypothesis/);
  });
  it('accepts verifiable intermediate values and corrected semantic prerequisites, not a generic repair label', async () => {
    const set = setup(); await completed(set, 'e1');
    expect((await set.manager.recordProgress({ kind: 'verified_result', experiment_id: 'e1', result_type: 'replayable_poc', result: 'local script replays discriminator', evidence_refs: [ref('b')], rationale: 'verified deterministic replay' })).accepted).toBe(true);
    set.manager.finishWindow(); await completed(set, 'e2', 'c');
    await expect(set.manager.recordProgress({ kind: 'prerequisite_correction', experiment_id: 'e2', error_type: 'repair', scope: 'parser', before: 'bad', after: 'good', rationale: 'fixed', evidence_refs: [ref('c')] })).rejects.toThrow();
    expect((await set.manager.recordProgress({ kind: 'prerequisite_correction', experiment_id: 'e2', error_type: 'session', scope: 'session identity', before: 'expired s1', after: 'verified s2', rationale: 'identity query proves original experiment used wrong session', evidence_refs: [ref('c')] })).accepted).toBe(true);
  });
});

describe('evidence substantiation cannot be laundered through repeats', () => {
  it('rejects host denial/empty proof and retains no progress or verdict', async () => {
    for (const validateProgress of [async () => { throw new Error('not discriminating evidence'); }, async () => ({ substantiation: '' })]) {
      const set = setup({ validateProgress }); await completed(set, 'e1');
      await expect(set.manager.conclude('e1', { verdict: 'rejected', rationale: 'model says so', evidence_refs: [ref('b')] })).rejects.toThrow();
      expect(set.manager.hypothesis('h1').state).toBe('testing');
      expect(set.manager.progressRecords()).toHaveLength(0);
    }
  });
  it('host checks a changed meaning even when its artifact was already counted as progress', async () => {
    const set = setup({ validateProgress: async claim => {
      if (claim.kind === 'evidence') throw new Error('response does not refute mechanism');
      return { substantiation: 'candidate count verified from response' };
    } }); await completed(set, 'e1');
    await set.manager.recordProgress(reduction());
    await expect(set.manager.conclude('e1', { verdict: 'rejected', rationale: 'relabel quantitative proof', evidence_refs: [ref('b')] })).rejects.toThrow(/does not refute/);
    expect(set.manager.hypothesis('h1').state).toBe('testing');
  });
  it('serializes concurrent semantic claims so repeated evidence counts once', async () => {
    const set = setup(); await completed(set, 'e1');
    const results = await Promise.all([set.manager.recordProgress(reduction()), set.manager.recordProgress(reduction())]);
    expect(results.map(result => result.accepted)).toEqual([true, false]);
    expect(set.manager.progressRecords()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- routes and admission (hypothesis-routes)

const decisions = [{ result: 'literal output', decision: 'park primary and test literal parsing' }, { result: 'evaluated output', decision: 'continue primary' }];
describe('one primary and a genuinely cheaper discriminating counterprobe', () => {
  it('rejects multiple primaries, equal cost solutions and a probe without a primary', () => {
    const { manager } = setup(); manager.addHypothesis(hypothesis('h2'));
    expect(() => manager.setRoutes({ primary: ['h1', 'h2'], counterprobe: null })).toThrow();
    expect(() => manager.setRoutes({ primary: 'h1', counterprobe: { hypothesis_id: 'h2', result_to_decision: decisions } })).toThrow(/cheaper/);
    expect(() => manager.setRoutes({ primary: null, counterprobe: { hypothesis_id: 'h2', result_to_decision: decisions } })).toThrow(/primary/);
    expect(manager.hypothesis('h1').route_status).toBe('primary');
  });
  it('requires different observations to change the decision and parks replaced routes atomically', () => {
    const { manager } = setup(); manager.addHypothesis(hypothesis('h2', { wall_ms: 10, tokens: 10, remote_units: 1 }));
    for (const result_to_decision of [[], [decisions[0]], [decisions[0], { result: 'other', decision: decisions[0]!.decision }]]) {
      expect(() => manager.setRoutes({ primary: 'h1', counterprobe: { hypothesis_id: 'h2', result_to_decision } })).toThrow();
    }
    const routes = manager.setRoutes({ primary: 'h1', counterprobe: { hypothesis_id: 'h2', result_to_decision: decisions } });
    expect(manager.hypothesis('h2').route_status).toBe('probe');
    expect(Object.isFrozen(routes.counterprobe!.result_to_decision)).toBe(true);
    manager.setRoutes({ primary: 'h2', counterprobe: null });
    expect(manager.hypothesis('h1').route_status).toBe('parked');
  });
});

describe('route budget and state dependency enforcement', () => {
  it('cannot declare a cheap probe then dispatch a full-cost experiment or omit known state', async () => {
    const { manager } = setup(); manager.addHypothesis(hypothesis('h2', { wall_ms: 10, tokens: 10, remote_units: 1 }));
    manager.setRoutes({ primary: 'h1', counterprobe: { hypothesis_id: 'h2', result_to_decision: decisions } });
    const { experiment } = await import('./hypothesis-fixtures.js');
    expect(() => manager.startExperiment(experiment('probe', 'h2'))).toThrow(/cost budget/);
    expect(() => manager.startExperiment({ ...experiment(), state_dependencies: { generation: 1 } })).toThrow(/state dependency/);
  });
});

describe('route updates during host verification', () => {
  it('does not restore an old primary assignment when an async conclusion completes', async () => {
    const set = setup({ validateProgress: async () => {
      set.manager.setRoutes({ primary: 'h2', counterprobe: null });
      return { substantiation: 'literal response verified' };
    } });
    const { experiment, ref } = await import('./hypothesis-fixtures.js');
    set.manager.addHypothesis(hypothesis('h2')); set.manager.startExperiment(experiment());
    await set.event('done'); set.manager.completeExperiment('e1');
    await set.manager.conclude('e1', { verdict: 'rejected', rationale: 'literal response', evidence_refs: [ref('b')] });
    expect(set.manager.hypothesis('h1')).toMatchObject({ state: 'rejected', route_status: 'parked' });
    expect(set.manager.hypothesis('h2').route_status).toBe('primary');
  });
});

describe('running experiment admission regressions', () => {
  it('cannot park a running primary then admit a second full-cost route', async () => {
    const { manager } = setup(); const { experiment } = await import('./hypothesis-fixtures.js');
    manager.addHypothesis(hypothesis('h2')); manager.startExperiment(experiment());
    expect(() => manager.setRoutes({ primary: 'h2', counterprobe: null })).toThrow(/running/);
    expect(manager.hypothesis('h1').route_status).toBe('primary');
    expect(manager.hypothesis('h2').route_status).toBe('queued');
    expect(() => manager.startExperiment({ ...experiment('second', 'h2'), parameters: { discriminator: 'different' } })).toThrow(/active route/);
    expect(() => manager.setRoutes({ primary: null, counterprobe: null })).toThrow(/running/);
  });
  it('cannot reclassify running full-cost work as a cheap probe', async () => {
    const { manager } = setup(); const { experiment } = await import('./hypothesis-fixtures.js');
    manager.addHypothesis(hypothesis('h2', { wall_ms: 200, tokens: 200, remote_units: 20 }));
    manager.startExperiment(experiment());
    // A larger new declaration must not launder already-admitted primary work into the probe slot.
    expect(() => manager.setRoutes({ primary: 'h2', counterprobe: { hypothesis_id: 'h1', result_to_decision: decisions } })).toThrow(/running/);
    expect(manager.hypothesis('h1').route_status).toBe('primary');
  });
  it('allows a bounded cheap probe alongside a running primary, and switching after host completion', async () => {
    const set = setup(); const { manager } = set; const { experiment } = await import('./hypothesis-fixtures.js');
    manager.addHypothesis(hypothesis('cheap', { wall_ms: 10, tokens: 10, remote_units: 1 }));
    manager.startExperiment(experiment());
    manager.setRoutes({ primary: 'h1', counterprobe: { hypothesis_id: 'cheap', result_to_decision: decisions } });
    manager.startExperiment({ ...experiment('probe', 'cheap'), budget: { wall_ms: 10, tokens: 10, remote_units: 1 }, parameters: { discriminator: 'cheap precondition check' } });
    expect(manager.experiment('e1').status).toBe('running'); expect(manager.experiment('probe').status).toBe('running');
    expect(() => manager.setRoutes({ primary: 'h1', counterprobe: null })).toThrow(/running/);
    await set.event('primary-done'); manager.completeExperiment('e1');
    // Receipt must bind the real probe plan/fingerprint, not the default fixture plan.
    const { experimentFingerprint } = await import('@ctf/supervisor');
    const { ref } = await import('./hypothesis-fixtures.js');
    set.events.set('probe-done', { id: 'probe-done', experiment_id: 'probe', fingerprint: experimentFingerprint(manager.experiment('probe').plan), step_id: 'request', outcome: 'success', failure_code: null, artifact_refs: [ref('c')] });
    await manager.recordRuntimeEvent('probe-done'); manager.completeExperiment('probe');
    manager.setRoutes({ primary: 'cheap', counterprobe: null });
    expect(manager.hypothesis('h1').route_status).toBe('parked'); expect(manager.hypothesis('cheap').route_status).toBe('primary');
  });
});
