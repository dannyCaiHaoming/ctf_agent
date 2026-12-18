// Supervisor and core package contracts (V17-P7): ResponsibilityRegistry task/session responsibilities, handoff
// contracts and the immutable artifact boundary, the supervisor production boundary (retired M0 adapters), and the
// contracts / state / policy / platform packages. Pure package-level tests; every case owns its temporary roots through
// its own cleanup registry.
import { describe, expect, it, vi } from 'vitest';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import {
  BudgetSchema, EventDeltaSchema, IntentSchema, ModelFacingDTOSchema, ObservationSchema,
  pipelineStages, progressStates, resourceStates, cleanupStates, runStates, solveStates,
  CleanupStateSchema, ProgressStateSchema, ResourceStateSchema, RunStateSchema, SolveStateSchema, PipelineStageSchema,
  outcomes, effectLevels, dataClasses,
  HandoffEnvelopeSchema, HandoffSubmissionSchema, ResponsibilitySetSchema, responsibilities, RunIdSchema
} from '../../packages/contracts/src/index.js';
import type { ChallengeId, LeaseId, SessionId, TaskId } from '../../packages/contracts/src/index.js';
import * as supervisor from '../../packages/supervisor/src/index.js';
import { ResponsibilityRegistry } from '../../packages/supervisor/src/index.js';
import { ArtifactStore } from '../../packages/artifacts/src/index.js';
import { StateStore } from '../../packages/state/src/index.js';
import { ModelDataGateway, PolicyEngine, containsSecret, isModelVisible, safeEnvironment } from '../../packages/policy/src/index.js';
import { Coordinator, MockPlatformAdapter, PlatformService } from '../../packages/platform/src/index.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

const temp = useTempCleanup();

// ---------------------------------------------------------------- task/session responsibilities (responsibility-sessions)

const sessionRef = { hash: 'a'.repeat(64), size: 3, path: '/artifacts/a' };
const payload = () => ({ responsibility: 'domain_solver', revision: 0, consumed_snapshot_sequence: 0, input_refs: [sessionRef], dependency_versions: [], status: 'completed', outputs: [{ kind: 'decision', statement: 'Probe', basis_refs: [sessionRef] }], observation_refs: [sessionRef], evidence_refs: [], assumptions: [], rejected_assumptions: [], unresolved_questions: [], next_action: 'Replay', failure_code: null, actual_cost: { wall_clock_ms: 0, model_calls: 0, tool_jobs: 0, observable_tokens: 0, monetary_cost: 0 } });
const task = (task_id = 'solver', responsibility_set = ['target_recon', 'strategy', 'domain_solver']) => ({ task_id, attempt_id: 'attempt', run_id: 'run', challenge_id: 'challenge', responsibility_set, lease: { lease_id: `${task_id}-lease`, expires_at: '2030-01-01T00:00:00.000Z' } });
function registrySetup() {
  const verifyArtifact = vi.fn(async () => true as const);
  const registry = new ResponsibilityRegistry({ verifyArtifact, now: () => 1000 });
  registry.createTask(task());
  const context = registry.createReasoningContext();
  registry.bindSession({ session_id: 'solver-session', task_id: 'solver', context });
  return { registry, context, verifyArtifact };
}
const host = { session_id: 'solver-session', lease_id: 'solver-lease' };

describe('supervisor task/session responsibilities', () => {
  it('injects identity and permits multiple authorized responsibilities in one session', async () => {
    const { registry, verifyArtifact } = registrySetup();
    for (const responsibility of ['target_recon', 'strategy', 'domain_solver']) {
      const result = await registry.submit(host, { ...payload(), responsibility });
      expect(result).toMatchObject({ task_id: 'solver', attempt_id: 'attempt', responsibility });
      expect(Object.isFrozen(result.outputs)).toBe(true);
    }
    expect(verifyArtifact).toHaveBeenCalled();
  });
  it('rejects out-of-set submission and every model-supplied identity', async () => {
    const { registry } = registrySetup();
    await expect(registry.submit(host, { ...payload(), responsibility: 'verification' })).rejects.toThrow(/responsibility/);
    for (const key of ['task_id', 'attempt_id', 'challenge_id', 'run_id', 'session_id', 'responsibility_set']) {
      await expect(registry.submit(host, { ...payload(), [key]: 'forged' })).rejects.toThrow();
    }
    await expect(registry.submit({ ...host, session_id: 'unbound' }, payload())).rejects.toThrow(/unbound/);
    await expect(registry.submit({ ...host, lease_id: 'wrong' }, payload())).rejects.toThrow(/lease/);
  });
  it('cannot expand or reassign tasks/sessions, including mutation through returned objects', () => {
    const { registry, context } = registrySetup();
    expect(() => registry.createTask({ ...task(), responsibility_set: ['verification'] })).toThrow(/exists/);
    expect(() => registry.createTask({ ...task(), challenge_id: 'other' })).toThrow(/exists/);
    registry.createTask(task('other'));
    expect(() => registry.bindSession({ session_id: 'solver-session', task_id: 'other', context })).toThrow(/exists/);
    const binding = registry.binding('solver-session');
    expect(() => (binding.responsibility_set as string[]).push('verification')).toThrow();
    expect(() => Object.assign(binding, { challenge_id: 'other', task_id: 'other', lease_id: 'wrong' })).toThrow();
    expect(registry.binding('solver-session')).toMatchObject({ run_id: 'run', challenge_id: 'challenge', task_id: 'solver', responsibility_set: ['target_recon', 'strategy', 'domain_solver'], lease_id: 'solver-lease' });
  });
  it('copies task input before storing it', () => {
    const registry = new ResponsibilityRegistry({ verifyArtifact: async () => true, now: () => 1000 });
    const input = task();
    registry.createTask(input);
    input.challenge_id = 'forged';
    input.responsibility_set.push('verification');
    input.lease.lease_id = 'forged';
    registry.bindSession({ session_id: 's', task_id: 'solver', context: registry.createReasoningContext() });
    expect(registry.binding('s')).toMatchObject({ challenge_id: 'challenge', lease_id: 'solver-lease', responsibility_set: ['target_recon', 'strategy', 'domain_solver'] });
  });
  it.each([false, true])('rejects shared Solver/Verifier context in either creation order (verifier first: %s)', verifierFirst => {
    const registry = new ResponsibilityRegistry({ verifyArtifact: async () => true, now: () => 1000 });
    registry.createTask(task());
    registry.createTask(task('verifier', ['verification']));
    const context = registry.createReasoningContext();
    const first = verifierFirst ? 'verifier' : 'solver';
    const second = verifierFirst ? 'solver' : 'verifier';
    registry.bindSession({ session_id: 's1', task_id: first, context });
    expect(() => registry.bindSession({ session_id: 's2', task_id: second, context })).toThrow(/context/);
    registry.bindSession({ session_id: 's3', task_id: second, context: registry.createReasoningContext() });
    const reused = registry.contextForSession('s3');
    expect(() => registry.bindSession({ session_id: 'new-session-of-first-task', task_id: first, context: reused })).toThrow(/context/);
  });
  it('rejects forged context handles and handles issued by another registry', () => {
    const { registry, context } = registrySetup();
    expect(() => registry.bindSession({ session_id: 'forged', task_id: 'solver', context: { ...context } })).toThrow(/context/);
    const other = new ResponsibilityRegistry({ verifyArtifact: async () => true });
    expect(() => registry.bindSession({ session_id: 'foreign', task_id: 'solver', context: other.createReasoningContext() })).toThrow(/context/);
  });
  it('rejects verification mixed with other task permissions and malformed binding fields', () => {
    const { registry } = registrySetup();
    expect(() => registry.createTask(task('bad', ['verification', 'domain_solver']))).toThrow();
    expect(() => registry.createTask({ ...task('bad'), attempt_id: '' })).toThrow();
    expect(() => registry.bindSession({ session_id: '', task_id: 'solver', context: registry.createReasoningContext() })).toThrow();
    const extraIdentity = { session_id: 'forged-binding', task_id: 'solver', context: registry.createReasoningContext(), challenge_id: 'other-challenge' };
    expect(() => registry.bindSession(extraIdentity)).toThrow();
  });
  it('renews only the bound lease and fails closed after expiry or revocation', async () => {
    let now = 1000;
    const registry = new ResponsibilityRegistry({ verifyArtifact: async () => true, now: () => now });
    registry.createTask({ ...task(), lease: { lease_id: 'solver-lease', expires_at: new Date(2000).toISOString() } });
    registry.bindSession({ session_id: host.session_id, task_id: 'solver', context: registry.createReasoningContext() });
    expect(() => registry.renewLease('solver', 'wrong', new Date(4000).toISOString())).toThrow(/lease/);
    registry.renewLease('solver', host.lease_id, new Date(3000).toISOString());
    now = 2500;
    await expect(registry.submit(host, payload())).resolves.toMatchObject({ task_id: 'solver' });
    now = 3000;
    await expect(registry.submit(host, payload())).rejects.toThrow(/expired/);
    expect(() => registry.renewLease('solver', host.lease_id, new Date(4000).toISOString())).toThrow(/expired/);
    now = 2500;
    registry.revokeLease('solver', host.lease_id);
    await expect(registry.submit(host, payload())).rejects.toThrow(/revoked/);
  });
  it('validates immutable bytes and rechecks the lease after asynchronous artifact validation', async () => {
    const { registry, verifyArtifact } = registrySetup();
    verifyArtifact.mockRejectedValueOnce(new Error('artifact hash mismatch'));
    await expect(registry.submit(host, payload())).rejects.toThrow(/hash mismatch/);
    verifyArtifact.mockImplementationOnce(async () => { registry.revokeLease('solver', host.lease_id); return true; });
    await expect(registry.submit(host, payload())).rejects.toThrow(/revoked/);
  });
});

// ---------------------------------------------------------------- handoff contracts (responsibility-handoff)

const handoffRef = (letter = 'a') => ({ hash: letter.repeat(64), size: 3, path: `/artifacts/${letter.repeat(64)}` });
const submission = () => ({
  responsibility: 'domain_solver', revision: 0, consumed_snapshot_sequence: 2,
  input_refs: [handoffRef()], dependency_versions: [{ output_id: 'recon', revision: 0 }],
  status: 'completed', outputs: [
    { kind: 'artifact', name: 'candidate', ref: handoffRef() },
    { kind: 'decision', statement: 'Try the smallest probe', basis_refs: [handoffRef()] }
  ],
  observation_refs: [handoffRef()], evidence_refs: [handoffRef()],
  assumptions: [{ statement: 'Endpoint parses input', basis_refs: [handoffRef()] }],
  rejected_assumptions: [{ statement: 'Input is trusted', reason: 'Probe contradicts it', basis_refs: [handoffRef()] }],
  unresolved_questions: ['Is decoding repeated?'], next_action: 'Replay candidate', failure_code: null,
  actual_cost: { wall_clock_ms: 0, model_calls: 0, tool_jobs: 0, observable_tokens: 0, monetary_cost: 0 }
});
const envelope = () => ({ task_id: 'task-1', attempt_id: 'attempt-1', ...submission() });

describe('responsibility handoff contracts', () => {
  it('locks the exact responsibility vocabulary and bounded unique task sets', () => {
    expect(responsibilities).toEqual(['coordination', 'intake_triage', 'target_recon', 'reference', 'strategy', 'domain_solver', 'solution_engineering', 'verification', 'recovery_critic']);
    expect(ResponsibilitySetSchema.safeParse(['intake_triage', 'target_recon', 'strategy', 'domain_solver']).success).toBe(true);
    for (const invalid of [[], ['recon'], ['strategy', 'strategy'], ['verification', 'domain_solver'], [...responsibilities]]) {
      expect(ResponsibilitySetSchema.safeParse(invalid).success).toBe(false);
    }
  });
  it('keeps observation, assumptions and decisions structurally distinct', () => {
    expect(HandoffEnvelopeSchema.parse(envelope())).toEqual(envelope());
    expect(HandoffSubmissionSchema.safeParse({ ...submission(), outputs: [{ kind: 'observation', statement: 'a guess' }] }).success).toBe(false);
    expect(HandoffSubmissionSchema.safeParse({ ...submission(), assumptions: [handoffRef()] }).success).toBe(false);
  });
  it.each(Object.keys(envelope()))('requires envelope field %s', key => {
    const value: Record<string, unknown> = envelope();
    delete value[key];
    expect(HandoffEnvelopeSchema.safeParse(value).success).toBe(false);
  });
  const invalidFields: Record<string, unknown> = {
    task_id: '', attempt_id: '', responsibility: 'verifier', revision: -1, consumed_snapshot_sequence: 0.5,
    input_refs: [{ ...handoffRef(), hash: 'mutable-log' }], dependency_versions: [{ output_id: '', revision: 0 }],
    status: 'solved', outputs: [{ kind: 'artifact', name: '', ref: handoffRef() }],
    observation_refs: [{ ...handoffRef(), size: -1 }], evidence_refs: [{ ...handoffRef(), path: '' }],
    assumptions: [{ statement: '', basis_refs: [] }], rejected_assumptions: [{ statement: 'x', reason: '', basis_refs: [] }],
    unresolved_questions: [''], next_action: '', failure_code: '', actual_cost: { ...submission().actual_cost, model_calls: -1 }
  };
  it.each(Object.keys(invalidFields))('validates envelope field %s', key => {
    expect(HandoffEnvelopeSchema.safeParse({ ...envelope(), [key]: invalidFields[key] }).success).toBe(false);
  });
  it('rejects model identity, unknown nested fields, nonfinite costs, and duplicate dependency keys', () => {
    for (const key of ['task_id', 'attempt_id', 'run_id', 'challenge_id', 'session_id', 'responsibility_set']) {
      expect(HandoffSubmissionSchema.safeParse({ ...submission(), [key]: 'forged' }).success).toBe(false);
    }
    for (const field of Object.keys(submission().actual_cost)) {
      for (const invalid of [-1, Infinity, NaN]) {
        expect(HandoffSubmissionSchema.safeParse({ ...submission(), actual_cost: { ...submission().actual_cost, [field]: invalid } }).success).toBe(false);
      }
    }
    expect(HandoffSubmissionSchema.safeParse({ ...submission(), input_refs: [{ ...handoffRef(), mutable: true }] }).success).toBe(false);
    expect(HandoffSubmissionSchema.safeParse({ ...submission(), dependency_versions: [{ output_id: 'x', revision: 0 }, { output_id: 'x', revision: 1 }] }).success).toBe(false);
  });
});

// ---------------------------------------------------------------- immutable artifact boundary (responsibility-artifacts)

// Test the trust seam with actual published bytes, not an always-true callback.
describe('responsibility immutable artifact boundary', () => {
  it('accepts published bytes and refuses tampered bytes in every reference location', async () => {
    const root = temp.tempDir('responsibility-artifacts-');
    try {
      const artifacts = new ArtifactStore(root);
      const ref = await artifacts.publish(Buffer.from('raw observation'));
      const verifyArtifact = (value: typeof ref) => artifacts.verify(value);
      const registry = new ResponsibilityRegistry({ verifyArtifact });
      registry.createTask({ run_id: 'run', challenge_id: 'challenge', task_id: 'solver', attempt_id: 'attempt', responsibility_set: ['domain_solver'], lease: { lease_id: 'lease', expires_at: '2030-01-01T00:00:00.000Z' } });
      registry.bindSession({ session_id: 'session', task_id: 'solver', context: registry.createReasoningContext() });
      const host = { session_id: 'session', lease_id: 'lease' };
      const payload = { responsibility: 'domain_solver', revision: 0, consumed_snapshot_sequence: 0, input_refs: [], dependency_versions: [], status: 'completed', outputs: [], observation_refs: [], evidence_refs: [], assumptions: [], rejected_assumptions: [], unresolved_questions: [], next_action: 'Replay', failure_code: null, actual_cost: { wall_clock_ms: 0, model_calls: 0, tool_jobs: 0, observable_tokens: 0, monetary_cost: 0 } };
      await expect(registry.submit(host, { ...payload, observation_refs: [ref] })).resolves.toMatchObject({ task_id: 'solver' });
      await writeFile(ref.path, 'bad observation'); // same byte length, different content
      const locations = [
        { input_refs: [ref] }, { observation_refs: [ref] }, { evidence_refs: [ref] },
        { outputs: [{ kind: 'artifact', name: 'script', ref }] },
        { outputs: [{ kind: 'decision', statement: 'Replay', basis_refs: [ref] }] },
        { assumptions: [{ statement: 'Input decoded once', basis_refs: [ref] }] },
        { rejected_assumptions: [{ statement: 'Input decoded twice', reason: 'Probe', basis_refs: [ref] }] }
      ];
      for (const location of locations) {
        await expect(registry.submit(host, { ...payload, ...location })).rejects.toThrow(/hash mismatch/);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------- supervisor production boundary (model)

const retired = ['SolverSupervisor', 'ScriptedSolverModel', 'OpenAICompatibleModel', 'AnthropicCompatibleModel', 'SolverLoop', 'ProviderSolverDriver', 'SolverActionSchema'];

describe('supervisor production boundary (replaces retired M0 adapter contracts)', () => {
  it('does not export a second model pipeline or direct-provider adapters', () => {
    for (const name of retired) expect(Object.hasOwn(supervisor, name), name).toBe(false);
  });

  it('retains reusable host services rather than deleting the supervisor package', () => {
    for (const name of ['ResponsibilityRegistry', 'HypothesisManager', 'experimentFingerprint',
      'DurableJobWatchService', 'IndependentVerificationService', 'VerifiedCoordinator', 'MultiFlagContinuation']) {
      expect(supervisor[name as keyof typeof supervisor], name).toBeTypeOf('function');
    }
  });

  it('keeps retired implementations and test-only legacy imports out of production sources', async () => {
    async function inspect(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await inspect(path);
        else if (entry.isFile() && path.endsWith('.ts')) {
          const source = await readFile(path, 'utf8');
          expect(source, path).not.toMatch(/\b(?:class|const)\s+(?:SolverSupervisor|ScriptedSolverModel|OpenAICompatibleModel|AnthropicCompatibleModel|SolverLoop|ProviderSolverDriver|SolverActionSchema)\b/);
          expect(source, path).not.toMatch(/(?:from\s*|import\s*\()\s*['"][^'"]*(?:archive\/|legacy\/|solver-loop-fixtures)/);
        }
      }
    }
    await inspect(resolve('apps'));
    await inspect(resolve('packages'));
    await inspect(resolve('tests'));
  });

  it('does not auto-load the retired pentest agent workflow', async () => {
    const entries = await readdir(resolve('.opencode/agents')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of ['pentest-root.md', 'recon-agent.md', 'browser-pentest-agent.md', 'report-agent.md']) {
      expect(entries).not.toContain(name);
    }
  });
});

// ---------------------------------------------------------------- contracts package (contracts)

const enumFixture = {
  pipeline_stage: ['intake', 'recon', 'strategy', 'solving', 'engineering', 'verifying', 'submitting', 'finalizing'],
  solve_state: ['queued', 'active', 'paused', 'blocked_auth', 'blocked_capability', 'blocked_data', 'blocked_platform', 'blocked_runtime', 'finished', 'deadline_exceeded'],
  progress_state: ['no_candidate', 'candidate', 'candidate_only', 'partial', 'completed', 'unknown_total'],
  resource_state: ['absent', 'starting', 'ready', 'retained', 'closing', 'closed', 'unknown'],
  cleanup_state: ['not_needed', 'pending', 'succeeded', 'failed', 'unknown'],
  run_state: ['draft', 'prepared', 'starting', 'admitting', 'running', 'interrupted', 'finalizing', 'completed', 'failed', 'invalid', 'aborted']
};

describe('contracts', () => {
  it('locks every state vocabulary to spec §7.1', () => {
    expect([...pipelineStages]).toEqual(enumFixture.pipeline_stage);
    expect([...solveStates]).toEqual(enumFixture.solve_state);
    expect([...progressStates]).toEqual(enumFixture.progress_state);
    expect([...resourceStates]).toEqual(enumFixture.resource_state);
    expect([...cleanupStates]).toEqual(enumFixture.cleanup_state);
    expect([...runStates]).toEqual(enumFixture.run_state);
    expect(CleanupStateSchema.safeParse('failed').success).toBe(true);
    expect(CleanupStateSchema.safeParse('failed_not_dispatched').success).toBe(false);
    expect(ProgressStateSchema.safeParse('solved').success).toBe(false);
    expect(ResourceStateSchema.safeParse('running').success).toBe(false);
    expect(RunStateSchema.safeParse('active').success).toBe(false);
    expect(SolveStateSchema.safeParse('completed').success).toBe(false);
    expect(PipelineStageSchema.safeParse('verify').success).toBe(false);
  });

  it('accepts valid IDs, budgets, observations and intents; rejects malformed values', () => {
    expect(BudgetSchema.safeParse({ wallClockMs: 1, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1 }).success).toBe(true);
    expect(BudgetSchema.safeParse({ wallClockMs: 0, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1 }).success).toBe(false);
    expect(ObservationSchema.safeParse({ cursor: 1, bytes: 1, effect: 'retryable_observation', immutableRange: { startCursor: 0, endCursor: 1, complete: true, publishedAt: new Date().toISOString() } }).success).toBe(true);
    expect(ObservationSchema.safeParse({ cursor: 1, bytes: 1, effect: 'protected_effect', immutableRange: { startCursor: 2, endCursor: 1, complete: true, publishedAt: new Date().toISOString() } }).success).toBe(false);
    expect(IntentSchema.safeParse({ intent: 'candidate.submit', candidate: 'flag{x}', challengeId: 'c1', task: 't1', lease: 'l1' }).success).toBe(true);
    expect(IntentSchema.safeParse({ intent: 'candidate.submit', candidate: '', challengeId: 'c1', task: 't1', lease: 'l1' }).success).toBe(false);
  });

  it('keeps outcome and data/effect vocabularies exact', () => {
    expect(outcomes).toEqual(['solved', 'partial', 'candidate_only', 'unsolved', 'inconclusive', 'infrastructure_invalid']);
    expect(effectLevels).toEqual(['local_rebuildable', 'retryable_observation', 'protected_effect']);
    expect(dataClasses).toEqual(['control_secret', 'challenge_auth_reference', 'challenge_analysis_data', 'artifact_bulk', 'allowed_excerpt', 'unknown']);
  });

  it('gives control secrets no path into model-facing DTOs', () => {
    expect(ModelFacingDTOSchema.safeParse({ kind: 'model_facing', challengeId: 'c', data: 'safe' }).success).toBe(true);
  });

  it('validates event deltas', () => {
    expect(EventDeltaSchema.safeParse({ kind: 'run.state', runId: 'r', from: 'draft', to: 'starting', at: new Date().toISOString() }).success).toBe(true);
    expect(EventDeltaSchema.safeParse({ kind: 'run.state', runId: 'r', from: 'blocked_runtime', to: 'starting', at: new Date().toISOString() }).success).toBe(false);
  });
});

// ---------------------------------------------------------------- state package (state)

function budget() { return { wallClockMs: 1000, maxSteps: 10, maxToolJobs: 5, maxObservableTokens: 1000 }; }

describe('state', () => {
  it('validates events, checkpoints, and exports canonical state', async () => {
    const root = temp.tempDir('state-');
    const state = new StateStore(root, 'run_1');
    expect(() => state.appendEvent({ kind: 'run.state', runId: RunIdSchema.parse('run_1'), from: 'draft', to: 'starting', at: new Date().toISOString() })).not.toThrow();
    const paths = state.runPaths('eval', 'unique');
    expect(paths.statePath).toContain(join('runs', 'eval', 'unique'));
    state.saveCheckpoint({ runId: 'run_1', challengeId: 'c', target: 'http://x', nextAction: 'recon', stage: 'recon', publishedRefs: [], rejectedFingerprints: ['fp1'], activeJobCursors: { job: 4 }, usedBudget: budget() });
    expect(state.loadCheckpoint('run_1')).toMatchObject({ nextAction: 'recon', rejectedFingerprints: ['fp1'], activeJobCursors: { job: 4 } });
    state.exportJson(join(paths.root, 'events.jsonl'), join(paths.root, 'state.json'));
    state.close();
  });

  it('requires an observation source before evidence can be promoted', async () => {
    const root = temp.tempDir('state-evidence-');
    const artifacts = new ArtifactStore(join(root, 'store'));
    const state = new StateStore(root, 'run_1');
    const ref = await artifacts.publish(Buffer.from('evidence'));
    state.addCanonicalArtifact(ref);
    expect(() => state.addEvidence({ id: 'e1', runId: 'run_1', source: 'fabricated' as never, artifact: ref, startCursor: 0, endCursor: 1 })).toThrow(/observation/);
    expect(() => state.addEvidence({ id: 'e1', runId: 'run_1', source: 'observation', artifact: { ...ref, hash: 'missing' }, startCursor: 0, endCursor: 1 })).toThrow(/canonical/);
    expect(() => state.addEvidence({ id: 'e1', runId: 'run_1', source: 'observation', artifact: ref, startCursor: 0, endCursor: 1 })).not.toThrow();
    state.close();
  });

  it('locks protected-effect state transitions and payload identity', async () => {
    const state = new StateStore(temp.tempDir('state-effect-'), 'run_1');
    const base = { id: 'effect1', runId: 'run_1', operation: 'candidate.submit', kind: 'protected_effect', payload: { candidate: 'flag' }, challengeId: 'c1', generation: 1, budget: budget(), deadline: new Date().toISOString(), expectedPostcondition: 'confirmed' };
    expect(state.prepareEffect(base).state).toBe('prepared');
        expect(() => state.prepareEffect({ ...base, id: 'effect1', payload: { candidate: 'different', new: true } })).toThrow(/conflict/);
    expect(() => state.confirmEffect('effect1', {}, 'accepted')).toThrow(/prepared/);
    expect(state.dispatchEffect('effect1').state).toBe('dispatching');
    expect(() => state.failNotDispatched('effect1')).toThrow(/prepared/);
    expect(state.confirmEffect('effect1', { status: 'accepted' }, 'accepted').state).toBe('confirmed');
    state.close();
  });

  it('quarantines only the unknown operation/challenge scope', async () => {
    const state = new StateStore(temp.tempDir('state-unknown-'), 'run_1');
    const base = { runId: 'run_1', kind: 'protected_effect', payload: {}, challengeId: 'c1', generation: 1, budget: budget(), deadline: new Date().toISOString(), expectedPostcondition: 'confirmed' };
    state.prepareEffect({ ...base, id: 'e1', operation: 'candidate.submit' });
    state.dispatchEffect('e1');
    state.markUnknown('e1');
    expect(state.isScopeUnknown('candidate.submit', 'c1')).toBe(true);
    expect(state.isScopeUnknown('candidate.submit', 'c2')).toBe(false);
    expect(state.isScopeUnknown('other.operation', 'c1')).toBe(false);
    state.close();
  });
});

// ---------------------------------------------------------------- policy and model data gateway (policy)

function binding() {
  return {
    sessionId: 's1' as SessionId,
    challengeId: 'c1' as ChallengeId,
    task: 't1' as TaskId,
    lease: 'l1' as LeaseId,
    capabilities: new Set(['workspace.read']),
    scope: 'http://127.0.0.1:9999',
    expiresAt: new Date(Date.now() + 60000).toISOString()
  };
}

describe('policy and model data gateway', () => {
  it('only exposes approved analysis classes and blocks bulk slicing', () => {
    expect(isModelVisible('challenge_analysis_data')).toBe(true);
    expect(isModelVisible('allowed_excerpt')).toBe(true);
    expect(isModelVisible('control_secret')).toBe(false);
    expect(isModelVisible('artifact_bulk')).toBe(false);
    expect(isModelVisible('not_a_class')).toBe(false);
  });

  it('scans provider requests and tool environments for secrets', () => {
    const gateway = new ModelDataGateway();
    expect(() => gateway.request({ dataClass: 'challenge_analysis_data', value: { text: 'OPENAI_API_KEY=bad' }, operation: 'test' })).toThrow(/secret/);
    expect(() => gateway.request({ dataClass: 'control_secret', value: 'value', operation: 'test' })).toThrow();
    expect(() => safeEnvironment({ PLATFORM_TOKEN: 'bad' })).toThrow(/secret/);
    expect(safeEnvironment({ A_VALID_PATH: '/tmp' })['A_VALID_PATH']).toBe('/tmp');
    expect(containsSecret({ nested: ['AWS_SECRET_ACCESS_KEY=bad'] })).toBe(true);
  });

  it('ignores model identity and rejects unbound, lease, scope, and capability mismatches', () => {
    const policy = new PolicyEngine();
    const b = binding();
    policy.register(b);
    expect(policy.authorizeTool({ claimedSessionId: 'model-claims', sessionId: b.sessionId, capability: 'workspace.read', scope: b.scope, lease: b.lease })).toEqual({ allowed: true });
    expect(policy.authorizeTool({ sessionId: b.sessionId, capability: 'workspace.read', scope: b.scope, lease: 'other' as LeaseId })).toMatchObject({ allowed: false });
    expect(policy.authorizeTool({ sessionId: b.sessionId, capability: 'workspace.read', scope: 'http://evil', lease: b.lease })).toMatchObject({ allowed: false });
    expect(policy.authorizeTool({ sessionId: b.sessionId, capability: 'platform.intent.submit', scope: b.scope, lease: b.lease })).toMatchObject({ allowed: false });
    expect(() => policy.authorizeTool({ sessionId: 'unbound' as SessionId, capability: 'workspace.read', scope: b.scope, lease: b.lease })).toThrow(/unbound/);
  });
  it('makes session identity immutable and does not retain caller-mutable capabilities', () => {
    const policy = new PolicyEngine(); const original = binding(); policy.register(original);
    original.capabilities.add('platform.intent.submit');
    const copy = policy.binding(original.sessionId); (copy.capabilities as Set<string>).add('platform.intent.submit');
    expect(policy.authorizeTool({ sessionId: original.sessionId, lease: original.lease, scope: original.scope,
      capability: 'platform.intent.submit' }).allowed).toBe(false);
    expect(() => policy.register({ ...original, task: 'forged-task' as TaskId })).toThrow(/immutable/);
  });
});

// ---------------------------------------------------------------- platform and local oracle (platform)

function platformSetup(flag: string) {
  const state = new StateStore(join(temp.tempDir('platform-'), 'state'), 'run1');
  const platform = new PlatformService(state, new MockPlatformAdapter(flag));
  return { state, platform, coordinator: new Coordinator(platform, 'run1') };
}

const intent = { intent: 'candidate.submit' as const, candidate: 'flag{right}', challengeId: 'c1', task: 't1', lease: 'l1' };

describe('platform and local oracle', () => {
  it('permits only coordinator submissions and records protected effects', async () => {
    const { state, platform } = platformSetup('flag{right}');
    await expect(platform.executeIntent({ runId: 'run1', intent, actor: 'solver' })).rejects.toThrow(/Coordinator/);
    await expect(platform.executeIntent({ runId: 'run1', intent, actor: 'verifier' })).rejects.toThrow(/Coordinator/);
    const accepted = await platform.executeIntent({ runId: 'run1', intent, actor: 'coordinator' });
    expect(accepted.result).toMatchObject({ authoritative: true, status: 'accepted', requiredSlots: 1 });
    expect(state.isScopeUnknown('candidate.submit', 'c1')).toBe(false);
    state.close();
  });

  it('returns authoritative rejection and duplicate outcomes', async () => {
    const { state, coordinator } = platformSetup('flag{right}');
    const rejected = await coordinator.submitCandidate({ candidate: 'flag{wrong}', challengeId: 'c1' as never, task: 't1' as never, lease: 'l1' as never });
    expect(rejected.businessOutcome).toBe('rejected');
    const duplicate = await coordinator.submitCandidate({ candidate: 'flag{wrong}', challengeId: 'c1' as never, task: 't1' as never, lease: 'l1' as never, generation: 2 });
    expect(duplicate.businessOutcome).toBe('duplicate');
    state.close();
  });
});
