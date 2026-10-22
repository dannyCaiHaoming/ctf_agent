import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ArtifactStore } from '@ctf/artifacts';
import { ArtifactHashSchema, type EventDelta } from '@ctf/contracts';
import { SolverActionSchema, type SolverAction } from '@ctf/supervisor';
import { dispatch as canonicalDispatch, scripted, setup } from './solver-loop-fixtures.js';

const compact = (procedureTool = 'job.run', command = [process.execPath, 'solve.mjs']): SolverAction => ({
  kind: 'dispatch', claim: 'the staged script decodes the supplied challenge text',
  falsifier: 'a successful complete run returns the original literal text unchanged',
  expected_observation: 'stdout contains a decoded flag-shaped line',
  expected_support: 'stdout contains the expected decoded flag-shaped line',
  expected_refutation: 'a successful complete run returns the original literal text unchanged',
  objective: 'run the staged decoder once and inspect its complete output',
  procedure: [{ tool: procedureTool, input: { command } }]
} as SolverAction);

describe('SolverLoop host-owned dispatch bookkeeping', () => {
  it('keeps legacy canonical dispatch without hypothesis and synthesizes one from experiment semantics', async () => {
    const full = canonicalDispatch();
    if (full.kind !== 'dispatch' || !('hypothesis' in full)) throw new Error('fixture must provide canonical dispatch');
    const refRoot = await mkdtemp(join(tmpdir(), 'legacy-dispatch-ref-'));
    const published = await new ArtifactStore(join(refRoot, 'artifacts')).publish(Buffer.from('legacy supplied input'));
    const ref = { ...published, hash: ArtifactHashSchema.parse(published.hash) };
    const legacy = { kind: 'dispatch' as const, experiment: { ...full.experiment, input_refs: [ref] } } as SolverAction;
    const { driver } = scripted([legacy, { kind: 'tool', tool: 'job.run', input: { command: [process.execPath, 'solve.mjs'] }, step_id: 'run' }, { kind: 'stop', reason: 'observed' }]);
    const env = await setup('t1-script-error', driver);
    try {
      expect((await env.loop.run()).status).toBe('no_route');
      const started = env.state.events().find((event): event is Extract<EventDelta, { kind: 'solver.activity' }> => event.kind === 'solver.activity' && event.activity === 'experiment.started')!;
      const experiment = started.data.experiment as { plan: { id: string; hypothesis_id: string; input_refs: unknown[] } };
      const hypothesis = started.data.hypothesis as { id: string; claim: string; falsifier: string; expected_observation: string; minimal_experiment: string };
      expect(hypothesis.id).toMatch(/^hypothesis_/);
      expect(hypothesis.id).toBe(experiment.plan.hypothesis_id);
      expect(experiment.plan.id).toMatch(/^experiment_/);
      expect(experiment.plan.input_refs).toEqual([ref]);
      expect(hypothesis.claim).toBe(full.experiment.objective);
      expect(hypothesis.minimal_experiment).toBe(full.experiment.objective);
      expect(hypothesis.falsifier).toBe(full.experiment.expected_refutation);
      expect(hypothesis.expected_observation).toBe(full.experiment.expected_support);
    } finally { await env.close(); await rm(refRoot, { recursive: true, force: true }); }
  });
  it('injects matching IDs, step IDs, full refs, dependencies, and bounded budgets, then infers job.run identity', async () => {
    const refRoot = await mkdtemp(join(tmpdir(), 'host-bookkeeping-ref-'));
    const published = await new ArtifactStore(join(refRoot, 'artifacts')).publish(Buffer.from('provided material'));
    const ref = { ...published, hash: ArtifactHashSchema.parse(published.hash) };
    const { driver, requests } = scripted([compact(), { kind: 'tool', tool: 'job.run', input: { command: [process.execPath, 'solve.mjs'] } }, { kind: 'stop', reason: 'observed' }]);
    const env = await setup('t1-script-error', driver, { challenge: { ready: true, description: 'Inspect supplied material', material_refs: [ref], snapshot: { generation: 7, mode: 'fixture' } } });
    try {
      expect((await env.loop.run()).status).toBe('no_route');
      const started = env.state.events().find((event): event is Extract<EventDelta, { kind: 'solver.activity' }> => event.kind === 'solver.activity' && event.activity === 'experiment.started')!;
      const experiment = started.data.experiment as { plan: { id: string; hypothesis_id: string; procedure: Array<{ id: string }>; input_refs: unknown[]; state_dependencies: Record<string, unknown>; budget: { wall_ms: number; tokens: number; remote_units: number } } };
      const hypothesis = started.data.hypothesis as { id: string; cost: { wall_ms: number; tokens: number; remote_units: number }; state_dependencies: Record<string, unknown> };
      expect(hypothesis.id).toMatch(/^hypothesis_/);
      expect(experiment.plan.id).toMatch(/^experiment_/);
      expect(experiment.plan.hypothesis_id).toBe(hypothesis.id);
      expect(experiment.plan.procedure[0]!.id).toMatch(/^step_1_/);
      expect(experiment.plan.input_refs).toEqual([ref]);
      expect(experiment.plan.state_dependencies).toEqual({ generation: 7, mode: 'fixture' });
      expect(hypothesis.state_dependencies).toEqual(experiment.plan.state_dependencies);
      expect(experiment.plan.budget.wall_ms).toBeGreaterThan(0);
      expect(experiment.plan.budget.wall_ms).toBeLessThanOrEqual(10_000);
      expect(experiment.plan.budget).toMatchObject({ tokens: 1_000, remote_units: 0 });
      expect(hypothesis.cost).toEqual(experiment.plan.budget);
      expect(requests[1]!.experiment!.plan.procedure[0]!.id).toBe(experiment.plan.procedure[0]!.id);
      const result = env.state.events().find((event): event is Extract<EventDelta, { kind: 'solver.activity' }> => event.kind === 'solver.activity' && event.activity === 'tool.result')!;
      expect((result.data.receipt as { step_id: string }).step_id).toBe(experiment.plan.procedure[0]!.id);
    } finally { await env.close(); await rm(refRoot, { recursive: true, force: true }); }
  });

  it('resolves model uses paths to immutable refs from the current workspace bytes', async () => {
    const action = { ...compact(), uses: ['solve.mjs'] } as SolverAction;
    const { driver } = scripted([action, { kind: 'stop', reason: 'materialized' }]);
    const env = await setup('t1-script-error', driver, { challenge: { ready: true, description: 'Use the current script', material_refs: [],
      workspace_files: ['solve.mjs'], snapshot: { generation: 1 } } });
    try {
      await env.loop.run();
      const started = env.state.events().find((event): event is Extract<EventDelta, { kind: 'solver.activity' }> => event.kind === 'solver.activity' && event.activity === 'experiment.started')!;
      const experiment = started.data.experiment as { plan: { input_refs: Array<{ hash: string; size: number; path: string }> } };
      expect(experiment.plan.input_refs).toHaveLength(1);
      expect(await env.artifacts.read(experiment.plan.input_refs[0]!)).toEqual(await env.runtime.workspace('solver').read('solve.mjs'));
    } finally { await env.close(); }
  });

  it('rejects malformed or out-of-scope proposals', async () => {
    const malformed = { kind: 'dispatch', claim: 'x', falsifier: 'y', expected_observation: 'z', minimal_experiment: 'm', procedure: [{ tool: 'job.run', input: { command: ['node', 'solve.mjs'] }, id: 'model-step' }] };
    const unsupported = { ...compact(), procedure: [{ tool: 'candidate.submit', input: {} }] };
    expect(SolverActionSchema.safeParse(malformed).success).toBe(false);
    expect(SolverActionSchema.safeParse(unsupported).success).toBe(false);
    const canonical = canonicalDispatch();
    if (canonical.kind !== 'dispatch' || !('hypothesis' in canonical)) throw new Error('fixture must provide canonical dispatch');
    const { driver, requests } = scripted([{ ...canonical, experiment: { ...canonical.experiment, budget: { ...canonical.experiment.budget, remote_units: 1 } } }, request => {
      expect(request.observation).toMatchObject({ failure_code: 'scope_denied', outcome: 'failure' });
      return { kind: 'stop', reason: 'out-of-scope action denied' };
    }]);
    const env = await setup('t1-script-error', driver);
    try {
      expect(await env.loop.run()).toMatchObject({ status: 'no_route' });
      expect(requests).toHaveLength(2);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.started')).toHaveLength(0);
    } finally { await env.close(); }
  });

  it('keeps scope checks when normalizing a hypothesis-free legacy dispatch', async () => {
    const full = canonicalDispatch();
    if (full.kind !== 'dispatch' || !('hypothesis' in full)) throw new Error('fixture must provide canonical dispatch');
    const legacy = { kind: 'dispatch' as const, experiment: { ...full.experiment, budget: { ...full.experiment.budget, remote_units: 1 } } } as SolverAction;
    const { driver, requests } = scripted([legacy, request => {
      expect(request.observation).toMatchObject({ tool: 'solver.dispatch', failure_code: 'scope_denied', outcome: 'failure' });
      return { kind: 'stop', reason: 'out-of-scope legacy action denied' };
    }]);
    const env = await setup('t1-script-error', driver);
    try {
      expect(await env.loop.run()).toMatchObject({ status: 'no_route' });
      expect(requests).toHaveLength(2);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.started')).toHaveLength(0);
    } finally { await env.close(); }
  });

  it('feeds remote and unsupported dispatch denials back before an allowed alternate route succeeds', async () => {
    const full = canonicalDispatch();
    if (full.kind !== 'dispatch' || !('hypothesis' in full)) throw new Error('fixture must provide canonical dispatch');
    const remote = { ...full, experiment: { ...full.experiment, budget: { ...full.experiment.budget, remote_units: 1 } } } as SolverAction;
    const unsupportedLegacy = { kind: 'dispatch' as const, experiment: { ...full.experiment,
      procedure: [{ id: 'unsupported-step', tool: 'shell.exec', input: {} }] } } as SolverAction;
    const { driver, requests } = scripted([remote, request => {
      expect(request.observation).toMatchObject({ tool: 'solver.dispatch', outcome: 'failure', failure_code: 'scope_denied' });
      expect(request.observation!.raw).toContain('remote units');
      return unsupportedLegacy;
    }, request => {
      expect(request.observation).toMatchObject({ tool: 'solver.dispatch', outcome: 'failure', failure_code: 'scope_denied' });
      expect(request.observation!.raw).toContain('outside the admitted run scope');
      return { kind: 'dispatch', claim: 'payload is locally readable', falsifier: 'the payload cannot be read',
        expected_observation: 'the host retains the payload bytes', expected_support: 'the payload bytes are readable',
        expected_refutation: 'a complete read contradicts the expected payload bytes', objective: 'read the staged payload',
        procedure: [{ tool: 'workspace.read', input: { path: 'payload.txt' } }] };
    }, request => ({ kind: 'tool', tool: 'workspace.read', input: { path: 'payload.txt' }, step_id: request.experiment!.plan.procedure[0]!.id }),
    { kind: 'stop', reason: 'allowed alternate route completed' }]);
    const env = await setup('t1-script-error', driver);
    try {
      expect(await env.loop.run()).toMatchObject({ status: 'no_route' });
      expect(requests).toHaveLength(5);
      expect(requests[1]!.observation!.artifact_refs).toHaveLength(1);
      expect(requests[2]!.observation!.artifact_refs).toHaveLength(1);
      expect(requests[4]!.observation).toMatchObject({ tool: 'workspace.read', outcome: 'success' });
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'experiment.started')).toHaveLength(1);
      const toolStarts = env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.started');
      expect(toolStarts).toHaveLength(1);
      expect(toolStarts[0]).toMatchObject({ data: { tool: 'workspace.read', input: { path: 'payload.txt' } } });
      const denied = env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.result' && event.data.tool === 'solver.dispatch');
      expect(denied).toHaveLength(2);
      expect(env.loop.hypotheses.experiment(requests[3]!.experiment!.plan.id).status).toBe('succeeded');
      expect(env.loop.hypotheses.hypothesis(requests[3]!.experiment!.plan.hypothesis_id).contradicting_refs).toHaveLength(0);
    } finally { await env.close(); }
  });

  it.each(['revoked authority', 'expired run budget'] as const)('keeps %s terminal before classifying an out-of-scope legacy dispatch', async invariant => {
    const full = canonicalDispatch();
    if (full.kind !== 'dispatch' || !('hypothesis' in full)) throw new Error('fixture must provide canonical dispatch');
    const outOfScope = { kind: 'dispatch' as const, experiment: { ...full.experiment,
      procedure: [{ id: 'unsupported-step', tool: 'shell.exec', input: {} }] } } as SolverAction;
    const expiredAt = Date.now() + 20_000;
    let calls = 0;
    const env = await setup('t1-script-error', { async decide() {
      calls++;
      if (invariant === 'revoked authority') env.registry.revokeLease('solver', 'lease');
      else vi.spyOn(Date, 'now').mockReturnValue(expiredAt);
      return { action: outOfScope, usage: { provenance: 'deterministic', input_tokens: 1, output_tokens: 1, model_calls: 0 } };
    } });
    try {
      const result = await env.loop.run();
      expect(result.status).toBe(invariant === 'revoked authority' ? 'blocked' : 'resource_exhausted');
      expect(result.reason).toContain(invariant === 'revoked authority' ? 'lease revoked' : 'wall deadline exceeded');
      expect(calls).toBe(1);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.result' && event.data.tool === 'solver.dispatch')).toHaveLength(0);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'experiment.started')).toHaveLength(0);
    } finally { vi.restoreAllMocks(); await env.close(); }
  });

  it.each(['revoked authority', 'expired run budget'] as const)('checks %s before host-bookkeeping a compact dispatch', async invariant => {
    let calls = 0;
    const expiredAt = Date.now() + 20_000;
    const env = await setup('t1-script-error', { async decide() {
      calls++;
      if (invariant === 'revoked authority') env.registry.revokeLease('solver', 'lease');
      else vi.spyOn(Date, 'now').mockReturnValue(expiredAt);
      return { action: compact(), usage: { provenance: 'deterministic', input_tokens: 1, output_tokens: 1, model_calls: 0 } };
    } });
    try {
      const result = await env.loop.run();
      expect(result.status).toBe(invariant === 'revoked authority' ? 'blocked' : 'resource_exhausted');
      expect(calls).toBe(1);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'experiment.started')).toHaveLength(0);
      expect(env.state.events().filter(event => event.kind === 'solver.activity' && event.activity === 'tool.result' && event.data.tool === 'solver.dispatch')).toHaveLength(0);
    } finally { vi.restoreAllMocks(); await env.close(); }
  });
});
