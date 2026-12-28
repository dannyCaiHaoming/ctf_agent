import { describe, expect, it, vi } from 'vitest';
import { completionText, syncText, type DecisionFacts } from '../../apps/pi-extension/src/display.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { type RunBudget } from '../../apps/launcher/src/control-service.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { createModelSessionFixture } from './helpers/native-dispatch-fixture.js';
import { EVAL_LONG_SOFT_EXPECTED_BUDGET } from './eval-profile-expectations.js';

/**
 * V22 §3.2 / §3.3 host side: the soft hand-off checkpoint of a domain-solver execution (due, presented, grace, closure) and the heavy reasoning
 * facts behind it. Synthetic sessions and a movable clock only; no model, no container, no network.
 */

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const MARKER = 'SYNTH-REASONING-MARKER-0123456789';

type Projection = { version: string; unchanged?: boolean; payload: any; delivery: Record<string, unknown> };
function fixture(budget: Partial<RunBudget> = {}, options: { context?: Partial<ContextSettings>; leftMs?: number } = {}) {
  const realNow = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
  const root = temp.tempDir('checkpoint-');
  const { service, agents, exec, next, dispatch: start } = createModelSessionFixture(temp, root, {
    expiresInMs: options.leftMs ?? 120 * 60_000, context: options.context,
    budget: { maxModelCalls: 200, maxObservableTokens: 1_000_000, maxToolJobs: 20, ...budget }
  });
  const executions = () => internalsOf(service).executions as Map<string, any>;
  const dispatch = async (sid: string, role = 'domain-solver', taskId?: string) => {
    await start(sid, role, taskId);
    return [...executions().values()].findLast(e => e.childID === sid && e.state === 'running').ref as string;
  };
  const call = (sid: string, body: Record<string, unknown> = {}) =>
    service.handle(sid, 'model.call', { agent: agents.get(sid), provider: 'p', model: 'm', requestKind: 'primary', ...body }) as Promise<{ admitNo: number }>;
  const event = (sid: string, body: Record<string, unknown>) => service.handle(sid, 'model.event', body);
  const project = async (sid: string, visibleVersion?: string, placement = 'tool.execute.after'): Promise<Projection> => {
    const callID = `p${next()}`;
    const reply = await service.handle(sid, 'context.prepare', { placement, callID, ...(visibleVersion ? { visibleVersion } : {}) }) as any;
    return { version: reply.version, unchanged: reply.unchanged, payload: reply.text ? JSON.parse(reply.text.slice(reply.text.indexOf('{'))) : undefined, delivery: { version: reply.version, placement, callID } };
  };
  const audit = (op: string) => service.audit.filter(r => r.op === op).map(r => r.detail as any);
  const job = async (sid: string, output: string) => {
    await exec(sid, 'workspace.write', { path: `work/${output}.js`, content: `process.stdout.write(${JSON.stringify(output)})` });
    await exec(sid, 'job.run', { argv: [process.execPath, `${output}.js`] });
  };
  const note = (sid: string, text: string) => exec(sid, 'recon.note', { slot: 'facts', text });
  const before = (sid: string, tool: string) => service.handle(sid, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b${next()}`, args: {} }) as Promise<any>;
  /** One finished primary call: `reasonMs` of observed reasoning, then the terminal message with (or without) usage. */
  const step = async (sid: string, facts: { reasonMs?: number; tokens?: { input: number; output: number; reasoning: number }; body?: Record<string, unknown> } = {}) => {
    const { admitNo } = await call(sid, facts.body), messageID = `a${admitNo}`;
    await event(sid, { kind: 'message', messageID, created: Date.now() });
    if (facts.reasonMs !== undefined) {
      await event(sid, { kind: 'stream_phase', phase: 'reasoning', messageID, admitNo, attempt: 0 });
      offset += facts.reasonMs;
      await event(sid, { kind: 'stream_phase', phase: 'output', messageID, admitNo, attempt: 0 });
    }
    await event(sid, { kind: 'message', messageID, completed: Date.now(), finish: 'stop', ...(facts.tokens ? { tokens: facts.tokens } : {}) });
    return admitNo;
  };
  return { service, exec, dispatch, call, event, project, audit, job, note, before, step, advance: (ms: number) => { offset += ms; },
    decisionFacts: (ref: string) => internalsOf(service).decisionFacts(executions().get(ref)) as DecisionFacts,
    end: (ref: string) => { executions().get(ref).state = 'completed'; } };
}
const compaction = { requestKind: 'compaction' };
const usage = (reasoning: number, output = 5) => ({ input: 10, output, reasoning });

describe('V22 §3.2: due and the state projection', () => {
  it('an explicit false compaction trigger or thresholds without a trigger never raise a checkpoint', async () => {
    const f = fixture({ solverCheckpointOnCompactionWithoutWorkbook: false, heavyReasoningStepTokens: 1000 });
    await f.dispatch('sx');
    await f.step('sx', { tokens: usage(2000) });
    await f.call('sx', compaction); await f.call('sx');
    expect((await f.project('sx')).payload.state).not.toHaveProperty('checkpoint');
    expect(f.audit('model.heavy_reasoning')).toHaveLength(1); // Observation alone still records the fact.
  });

  it('turn_model_calls counts only bound primary calls, reports once, and without grace stays a reminder with the earlier closure shape', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 3 });
    const ref = await f.dispatch('sx');
    await f.call('sx'); await f.call('sx', compaction); await f.call('sx', { requestKind: 'mystery' }); await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await f.call('sx'); // Judged after the call was counted, so the third primary itself reaches the limit.
    expect(f.audit('solver.checkpoint')).toEqual([{ challengeId: 'X', execution: ref, reason: 'turn_model_calls', primaryCalls: 3, compactions: 0, primaryCallsSinceCompaction: 3,
      experimentsSinceWorkbook: 0, heavyReasoningSteps: 0, heavyReasoningTotalMs: 0, turnElapsedMs: expect.any(Number) }]);
    const { payload, delivery } = await f.project('sx');
    expect(payload.state.checkpoint).toEqual({ due: true, reason: 'turn_model_calls', primary_calls: 3, calls_since_compaction: 3, compactions: 0, experiments_since_workbook: 0,
      heavy_reasoning_steps: 0, heavy_reasoning_total_ms: 0 });
    expect(payload.state.closure).toEqual({ state: null, stop: null, run_stop: null });
    await f.call('sx', { contextDeliveries: [delivery] });
    for (let i = 0; i < 6; i++) await f.call('sx');
    expect(f.audit('solver.checkpoint')).toHaveLength(1);
    expect(f.audit('solver.checkpoint.presented')).toEqual([{ challengeId: 'X', execution: ref, admitNo: 6, reason: 'turn_model_calls' }]);
    expect(f.audit('solver.closure')).toEqual([]);
    expect(await f.before('sx', 'job.run')).toMatchObject({ allowed: true });
  });

  it('several reasons at once take the fixed priority, and the first reason never changes', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointAfterTurnMs: 60_000, heavyReasoningStepTokens: 1000, solverCheckpointHeavyReasoningStreak: 1 });
    await f.dispatch('sx');
    f.advance(60_000);
    await f.step('sx', { tokens: usage(2000) }); // Wall clock and, once settled, the streak both hold.
    await f.call('sx');
    expect(f.audit('solver.checkpoint').map(d => d.reason)).toEqual(['turn_wall_clock']);
    const g = fixture({ solverCheckpointAfterModelCalls: 2, heavyReasoningStepTokens: 1000, solverCheckpointHeavyReasoningStreak: 1 });
    await g.dispatch('sx');
    await g.step('sx', { tokens: usage(2000) });
    await g.call('sx'); // The second primary reaches both the call count and the streak in one evaluation.
    expect(g.audit('solver.checkpoint').map(d => d.reason)).toEqual(['turn_model_calls']);
    await g.step('sx', { tokens: usage(2000) });
    expect((await g.project('sx')).payload.state.checkpoint.reason).toBe('turn_model_calls');
  });
});

describe('V22 §3.2: post_compaction', () => {
  const budget = { solverCheckpointOnCompactionWithoutWorkbook: true };
  it('fires at the primary that confirms the compaction when nothing was written, and judges each compaction once', async () => {
    const f = fixture(budget);
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx', compaction);
    await f.project('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]); // An open compaction is no success yet.
    await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([expect.objectContaining({ reason: 'post_compaction', primaryCalls: 2, compactions: 1, primaryCallsSinceCompaction: 1 })]);
  });

  it('a fresh workbook entry holds it back; only an experiment of the same execution after that entry brings it back', async () => {
    const f = fixture(budget);
    await f.dispatch('sx'); await f.dispatch('sr', 'recon');
    await f.job('sx', 'one');
    await f.note('sx', 'synthetic observation');
    await f.job('sr', 'other'); // Another role's experiment never counts for the solver.
    await f.call('sx', compaction); await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await f.job('sx', 'two'); // The compaction was already judged; the experiment alone raises nothing.
    await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await f.call('sx', compaction); await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([expect.objectContaining({ reason: 'post_compaction', compactions: 2, experimentsSinceWorkbook: 1 })]);
  });

  it('a refused workbook write and another role writing are no workbook write of this execution', async () => {
    const f = fixture(budget);
    await f.dispatch('sx'); await f.dispatch('sr', 'recon');
    await expect(f.exec('sx', 'recon.note', { slot: 'facts' })).rejects.toThrow();
    await f.note('sr', 'recon observation');
    await f.call('sx', compaction); await f.call('sx');
    expect(f.audit('solver.checkpoint')).toHaveLength(1);
  });

  it('never fires without the workbook, nor for a failed, unconfirmed or idle-settled compaction', async () => {
    const off = fixture(budget, { context: { workbook: false } });
    await off.dispatch('sx'); await off.call('sx', compaction); await off.call('sx');
    expect(off.audit('solver.checkpoint')).toEqual([]);
    const f = fixture(budget);
    await f.dispatch('sx');
    await f.call('sx', compaction); await f.event('sx', { kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 500 }); await f.call('sx');
    await f.call('sx', compaction); await f.event('sx', { kind: 'status', status: 'idle' }); await f.call('sx');
    await f.call('sx', compaction); await f.project('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]);
  });
});

describe('V22 §3.2: post_compaction is satisfied by a workbook write', () => {
  const budget = { solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointGraceCalls: 1 };
  /** Primary, compaction, primary: the last one confirms the compaction and, without a fresh write, raises the checkpoint. */
  const compacted = async (f: ReturnType<typeof fixture>) => { await f.call('sx'); await f.call('sx', compaction); await f.call('sx'); };

  it('clears the presented checkpoint, forces a full projection without it, uses no more grace and keeps the hand-back fact until an experiment', async () => {
    const f = fixture(budget);
    const ref = await f.dispatch('sx');
    await compacted(f);
    const due = await f.project('sx');
    expect(due.payload.state.checkpoint).toMatchObject({ reason: 'post_compaction', grace_calls_remaining: 1 });
    await f.call('sx', { contextDeliveries: [due.delivery] });
    await f.note('sx', 'synthetic fact');
    expect(f.audit('solver.checkpoint.satisfied')).toEqual([
      { challengeId: 'X', execution: ref, reason: 'post_compaction', slot: 'facts', wasPresented: true, graceCallsUsed: 0 }]);
    const after = await f.project('sx', due.version);
    expect(after.payload.mode).toBe('full');
    expect(after.payload.state).not.toHaveProperty('checkpoint');
    for (let i = 0; i < 4; i++) await f.call('sx'); // Without the write, grace 1 would have closed on the second of these.
    expect(await f.before('sx', 'job.run')).toMatchObject({ allowed: true });
    expect([f.audit('solver.closure'), f.audit('solver.checkpoint').length]).toEqual([[], 1]);
    expect(f.decisionFacts(ref)).toMatchObject({ checkpointReason: 'post_compaction' });
    await f.job('sx', 'one');
    expect(f.decisionFacts(ref)).not.toHaveProperty('checkpointReason');
    expect(projectAudit(f.service.audit.filter(r => r.op === 'solver.checkpoint.satisfied'), 'A')).toEqual([expect.objectContaining({
      sessionId: 'sx', kind: 'budget', status: 'observed', challenge: 'X', summary: 'solver checkpoint satisfied: post_compaction via facts' })]);
  });

  it('a refused write, a replayed write and another role writing satisfy nothing; the grace still ends in closure', async () => {
    const f = fixture(budget);
    await f.dispatch('sx'); await f.dispatch('sr', 'recon');
    const write = () => f.service.handle('sx', 'tool.execute', { tool: 'recon.note', args: { slot: 'facts', text: 'synthetic observation' }, callID: 'fixed-call', messageID: 'fixed-message' });
    await write();
    await f.job('sx', 'one'); // An experiment after the entry is what makes the compaction ask again.
    await compacted(f);
    const due = await f.project('sx');
    await f.call('sx', { contextDeliveries: [due.delivery] });
    await expect(f.exec('sx', 'recon.note', { slot: 'facts' })).rejects.toThrow();
    await write(); // The same call replayed writes nothing new.
    await f.note('sr', 'recon observation');
    expect(f.audit('solver.checkpoint.satisfied')).toEqual([]);
    expect((await f.project('sx')).payload.state.checkpoint).toMatchObject({ reason: 'post_compaction' });
    await f.call('sx'); await f.call('sx');
    expect(f.audit('solver.closure').map(d => d.trigger)).toEqual(['checkpoint_grace_exhausted']);
    expect(internalsOf(f.service).closuresSinceReview('X')).toBe(1);
  });

  it('a checkpoint that was only prepared is satisfied as not presented, and the stale delivery presents nothing', async () => {
    const f = fixture(budget);
    await f.dispatch('sx');
    await compacted(f);
    const due = await f.project('sx');
    expect(due.payload.state.checkpoint).toMatchObject({ reason: 'post_compaction' });
    await f.note('sx', 'synthetic fact');
    await f.call('sx', { contextDeliveries: [due.delivery] });
    expect(f.audit('solver.checkpoint.satisfied')).toEqual([expect.objectContaining({ wasPresented: false, graceCallsUsed: 0 })]);
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
  });
});

describe('V22 §3.2: presented, grace and the closure upgrade', () => {
  it('checkpoint-only configuration: presented costs nothing, grace 1 allows exactly one more call, the next enters closure', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1, solverClosureGraceCalls: 2 });
    const ref = await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const due = await f.project('sx');
    expect(due.payload.state.checkpoint).toMatchObject({ grace_calls_remaining: 1 });
    expect(due.payload.state.closure).toEqual({ state: 'exploration', reason: null, stop: null, run_stop: null });
    await f.call('sx', { contextDeliveries: [due.delivery] });
    expect(f.audit('context.presented').at(-1)).toMatchObject({ checkpoint: { due: true, reason: 'turn_model_calls', executionRef: ref } });
    const presented = await f.project('sx', due.version);
    expect(presented.payload).toMatchObject({ mode: 'delta', state: { checkpoint: { primary_calls: 3, grace_calls_remaining: 1 } } });
    await f.call('sx', { contextDeliveries: [presented.delivery] });
    const used = await f.project('sx', presented.version);
    expect(used.payload.state.checkpoint.grace_calls_remaining).toBe(0);
    expect(f.audit('solver.closure')).toEqual([]);
    expect(await f.before('sx', 'job.run')).toMatchObject({ allowed: true });
    await f.call('sx', { contextDeliveries: [used.delivery] }); // The upgrading call itself stays admitted.
    expect(f.audit('solver.checkpoint.presented')).toHaveLength(1);
    expect(f.audit('solver.closure')).toEqual([{ challengeId: 'X', execution: ref, trigger: 'checkpoint_grace_exhausted', checkpointReason: 'turn_model_calls', primaryCalls: 5, graceCalls: 1 }]);
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
    // The checkpoint left the state, which a delta cannot say: the projection is full although a base is visible.
    const closed = await f.project('sx', used.version);
    expect(closed.payload.mode).toBe('full');
    expect(closed.payload.state).not.toHaveProperty('checkpoint');
    expect(closed.payload.state.closure).toMatchObject({ state: 'closure', reason: 'checkpoint_grace_exhausted' });
    // Counted once as an exploration closure, and its own grace starts after the upgrading call.
    expect(internalsOf(f.service).closuresSinceReview('X')).toBe(1);
    expect((progressDigest(f.service.audit as never, { runId: 'A' }) as any).stagnation.find((s: any) => s.challenge === 'X').closuresSinceReview).toBe(1);
    await f.call('sx'); await f.call('sx');
    await expect(f.call('sx')).rejects.toThrow('grace budget exhausted');
    expect(f.audit('solver.closure.cap')).toEqual([expect.objectContaining({ closureReason: 'checkpoint_grace_exhausted', closureCalls: 2 })]);
  });

  it('a compaction that takes the delivery presents nothing; the full projection after it does', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const taken = await f.project('sx');
    await f.project('sx', undefined, 'compacting');
    await f.call('sx', { ...compaction, contextDeliveries: [taken.delivery] });
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
    const anchored = await f.project('sx');
    expect(anchored.payload).toMatchObject({ mode: 'full', state: { checkpoint: { reason: 'turn_model_calls', grace_calls_remaining: 1 } } });
    const { admitNo } = await f.call('sx', { contextDeliveries: [anchored.delivery] });
    expect(f.audit('solver.checkpoint.presented')).toEqual([expect.objectContaining({ admitNo })]);
    await f.call('sx', compaction); // A compaction uses no grace either.
    await f.call('sx');
    expect(f.audit('solver.closure')).toEqual([]);
    await f.call('sx');
    expect(f.audit('solver.closure')).toHaveLength(1);
  });

  it('a delta without the checkpoint field is no presentation', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const first = await f.project('sx');
    await f.note('sx', 'synthetic observation');
    const second = await f.project('sx', first.version);
    expect(second.payload.mode).toBe('delta');
    expect(second.payload.state?.checkpoint).toBeUndefined();
    await f.call('sx', { contextDeliveries: [second.delivery] });
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
  });

  it('a refused request keeps the checkpoint unpresented until an admitted one carries it', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const { delivery } = await f.project('sx');
    await expect(f.call('sx', { ...compaction, contextDeliveries: [delivery, { ...delivery, version: 'unknown' }] })).rejects.toThrow();
    await expect(f.call('sx', { agent: 'verifier', contextDeliveries: [delivery] })).rejects.toThrow();
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
    await f.call('sx', { contextDeliveries: [delivery] });
    expect(f.audit('solver.checkpoint.presented')).toHaveLength(1);
  });

  it('a resumed session starts over: no stale checkpoint, and a replayed delivery of the old execution never matches', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    const first = await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const old = await f.project('sx');
    f.end(first);
    const second = await f.dispatch('sx', 'domain-solver', 'sx');
    expect(second).not.toBe(first);
    const fresh = await f.project('sx', old.version);
    expect(fresh.payload.mode).toBe('full');
    expect(fresh.payload.state).not.toHaveProperty('checkpoint');
    await f.call('sx'); await f.call('sx');
    expect(f.audit('solver.checkpoint').map(d => [d.execution, d.primaryCalls])).toEqual([[first, 2], [second, 2]]);
    await f.call('sx', { contextDeliveries: [old.delivery] });
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
    expect(f.decisionFacts(first).checkpointReason).toBe('turn_model_calls');
  });

  it('hard limits still refuse the call before any checkpoint bookkeeping', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1, maxModelCalls: 3 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const { delivery } = await f.project('sx');
    await f.call('sx', { contextDeliveries: [delivery] });
    await expect(f.call('sx')).rejects.toThrow('budget');
    expect(f.audit('solver.closure')).toEqual([]);
  });

  it('other roles never get a checkpoint', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceCalls: 1 });
    const ref = await f.dispatch('sr', 'recon');
    for (let i = 0; i < 5; i++) await f.call('sr');
    expect((await f.project('sr')).payload.state).not.toHaveProperty('checkpoint');
    expect(f.audit('solver.checkpoint')).toEqual([]);
    expect(f.decisionFacts(ref)).not.toHaveProperty('checkpointReason');
  });
});

describe('checkpoint wall-clock grace (solverCheckpointGraceMs)', () => {
  it.each([['primary', {}], ['compaction', compaction]] as const)('the %s call that crosses it stays admitted and uncounted, then exploration is refused', async (_kind, crossing) => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverCheckpointGraceMs: 240_000, solverClosureGraceCalls: 1 });
    const ref = await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    const due = await f.project('sx');
    expect(due.payload.state.checkpoint).toMatchObject({ reason: 'turn_model_calls', grace_remaining_min: 4 });
    expect(due.payload.state.checkpoint).not.toHaveProperty('grace_calls_remaining');
    expect(due.payload.state.closure).toMatchObject({ state: 'exploration', reason: null });
    await f.call('sx', { contextDeliveries: [due.delivery] });
    f.advance(130_000);
    const half = await f.project('sx', due.version);
    expect(half.payload.state.checkpoint.grace_remaining_min).toBe(1);
    expect(f.audit('solver.closure')).toEqual([]);
    f.advance(110_000);
    await f.call('sx', crossing);
    expect(f.audit('solver.closure')).toEqual([{ challengeId: 'X', execution: ref, trigger: 'checkpoint_grace_exhausted', checkpointReason: 'turn_model_calls', primaryCalls: 3,
      graceMs: 240_000, graceElapsedMs: expect.any(Number) }]);
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
    const closed = await f.project('sx', half.version);
    expect(closed.payload.mode).toBe('full');
    expect(closed.payload.state).not.toHaveProperty('checkpoint');
    expect(closed.payload.state.closure).toMatchObject({ state: 'closure', reason: 'checkpoint_grace_exhausted' });
    await f.call('sx'); // The only post-closure call: the crossing one was not counted.
    await expect(f.call('sx')).rejects.toThrow('grace budget exhausted');
    expect(f.audit('solver.closure.cap')).toEqual([expect.objectContaining({ closureReason: 'checkpoint_grace_exhausted', closureCalls: 1 })]);
  });

  it.each([true, false])('post_compaction is not judged at tool entry: a batch that writes the workbook (%s) decides at the next model.call', async writes => {
    const f = fixture({ solverCheckpointOnCompactionWithoutWorkbook: true, solverCheckpointGraceMs: 10_000 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx', compaction); await f.call('sx');
    const due = await f.project('sx');
    await f.call('sx', { contextDeliveries: [due.delivery] });
    f.advance(10_000); // The presenting call itself outlasted the grace.
    for (const tool of ['recon.note', 'job.run']) expect(await f.before('sx', tool), tool).toMatchObject({ allowed: true }); // Both entries precede both executions.
    if (writes) await f.note('sx', 'synthetic fact');
    await f.job('sx', 'one');
    expect(f.audit('solver.closure')).toEqual([]);
    await f.call('sx');
    expect(f.audit('solver.closure').map(d => [d.trigger, d.checkpointReason])).toEqual(writes ? [] : [['checkpoint_grace_exhausted', 'post_compaction']]);
    expect(f.audit('solver.checkpoint.satisfied')).toHaveLength(writes ? 1 : 0);
  });

  it('other reasons close at the tool entry that finds the grace spent', async () => {
    const f = fixture({ solverCheckpointAfterTurnMs: 10_000, solverCheckpointGraceMs: 10_000 });
    await f.dispatch('sx');
    f.advance(10_000);
    await f.call('sx');
    const due = await f.project('sx');
    await f.call('sx', { contextDeliveries: [due.delivery] });
    f.advance(10_000);
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
    expect(f.audit('solver.closure').map(d => [d.trigger, d.checkpointReason])).toEqual([['checkpoint_grace_exhausted', 'turn_wall_clock']]);
  });
});

describe('V22 §3.3: heavy reasoning steps', () => {
  it('duration and tokens that arrive one after the other give one event', async () => {
    const f = fixture({ heavyReasoningStepMs: 10_000, heavyReasoningStepTokens: 1000 });
    const ref = await f.dispatch('sx');
    const { admitNo } = await f.call('sx');
    await f.event('sx', { kind: 'message', messageID: 'a1', created: Date.now() });
    await f.event('sx', { kind: 'stream_phase', phase: 'reasoning', messageID: 'a1', admitNo, attempt: 0 });
    f.advance(20_000);
    // step.started -> tool.before -> step.ended: the tool settles the call, its usage arrives later.
    await f.before('sx', 'job.run');
    expect(f.audit('model.heavy_reasoning')).toEqual([{ challengeId: 'X', execution: ref, role: 'domain-solver', admitNo, trigger: 'duration', durationMs: expect.any(Number),
      reasoningDurationMs: expect.any(Number), thresholdMs: 10_000, thresholdTokens: 1000 }]);
    await f.event('sx', { kind: 'message', messageID: 'a1', completed: Date.now(), finish: 'tool-calls', tokens: usage(5000), text: MARKER });
    await f.project('sx');
    expect(f.audit('model.heavy_reasoning')).toHaveLength(1);
    expect(internalsOf(f.service).reasoningSteps.get(ref)!.get(admitNo)).toMatchObject({ settled: true, heavy: true, reasoningTokens: 5000, eventRecorded: true });
    expect(JSON.stringify(f.service.audit)).not.toContain(MARKER);
  });

  it('usage that arrives with the settlement gives the combined trigger, and the audit waits for the state queue', async () => {
    const f = fixture({ heavyReasoningStepMs: 10_000, heavyReasoningStepTokens: 1000 });
    await f.dispatch('sx');
    const admitNo = await f.step('sx', { reasonMs: 15_000, tokens: usage(1000, 7) });
    // The tracker hook only queued copies; nothing was judged or written outside the queue.
    expect(f.audit('model.heavy_reasoning')).toEqual([]);
    const queued = internalsOf(f.service).recordUpdates;
    expect(queued.length).toBeGreaterThan(0);
    queued.at(-1)!.durationMs = -1; // A copy: the tracker's own record is unaffected.
    expect(f.service.modelCallSnapshot().at(-1)!.durationMs).toBeGreaterThanOrEqual(15_000);
    queued.at(-1)!.durationMs = 15_000;
    await f.project('sx');
    expect(queued).toEqual([]);
    expect(f.audit('model.heavy_reasoning')).toEqual([expect.objectContaining({ admitNo, trigger: 'both', reasoningTokens: 1000, outputTokens: 7 })]);
  });

  it('missing evidence stays unknown: unavailable usage, zero tokens and a call without reasoning', async () => {
    const f = fixture({ heavyReasoningStepTokens: 1000 });
    const ref = await f.dispatch('sx');
    const unknown = await f.step('sx'), zero = await f.step('sx', { tokens: usage(0) });
    await f.project('sx');
    const steps = internalsOf(f.service).reasoningSteps.get(ref);
    expect(steps!.get(unknown)!.heavy).toBeUndefined();
    expect(steps!.get(zero)).toMatchObject({ heavy: false, reasoningTokens: 0 });
    const timed = fixture({ heavyReasoningStepMs: 10_000 });
    const timedRef = await timed.dispatch('sx');
    const none = await timed.step('sx'), unseen = await timed.step('sx', { tokens: usage(4000) });
    await timed.project('sx');
    const timedSteps = internalsOf(timed.service).reasoningSteps.get(timedRef);
    expect(timedSteps!.get(none)).toMatchObject({ heavy: false, reasoningDurationMs: 0 });
    // Reported reasoning that the host never saw streaming has an unknown duration, never 0.
    expect(timedSteps!.get(unseen)!.heavy).toBeUndefined();
    expect(timedSteps!.get(unseen)).not.toHaveProperty('reasoningDurationMs');
    expect(timed.audit('model.heavy_reasoning')).toEqual([]);
  });

  it('usage that arrives after the tools is judged at the next admission, and never moves to the call admitted meanwhile', async () => {
    const f = fixture({ heavyReasoningStepTokens: 1000, solverCheckpointHeavyReasoningStreak: 2 });
    const ref = await f.dispatch('sx');
    const late = async (messageID: string, reasoning: number) => f.event('sx', { kind: 'message', messageID, completed: Date.now(), finish: 'stop', tokens: usage(reasoning) });
    const open = async (messageID: string) => { await f.call('sx'); await f.event('sx', { kind: 'message', messageID, created: Date.now() }); await f.before('sx', 'job.run'); };
    await open('a1'); await open('a2');
    await late('a1', 2000); // The usage of the first call arrives after the second settled.
    await f.before('sx', 'job.run');
    const steps = internalsOf(f.service).reasoningSteps.get(ref);
    expect([steps!.get(1)!.heavy, steps!.get(2)!.heavy]).toEqual([true, undefined]);
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await late('a2', 2000);
    await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([expect.objectContaining({ reason: 'heavy_reasoning_streak', primaryCalls: 3 })]);
  });

  it('heavy_reasoning_total_ms sums whole calls of heavy steps only', async () => {
    const f = fixture({ heavyReasoningStepMs: 10_000, solverCheckpointHeavyReasoningTotalMs: 30_000 });
    await f.dispatch('sx');
    await f.step('sx', { reasonMs: 16_000 }); await f.step('sx', { reasonMs: 9_000 });
    await f.project('sx');
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await f.step('sx', { reasonMs: 16_000 });
    const { payload } = await f.project('sx');
    expect(payload.state.checkpoint).toMatchObject({ reason: 'heavy_reasoning_total_ms', heavy_reasoning_steps: 2 });
    expect(payload.state.checkpoint.heavy_reasoning_total_ms).toBeGreaterThanOrEqual(32_000);
    expect(payload.state.checkpoint.heavy_reasoning_total_ms).toBeLessThan(41_000);
  });

  it('late usage of an ended execution completes its facts but raises nothing and leaves the hand-back facts alone', async () => {
    const f = fixture({ heavyReasoningStepTokens: 1000, solverCheckpointHeavyReasoningStreak: 1 });
    const ref = await f.dispatch('sx');
    await f.call('sx'); await f.event('sx', { kind: 'message', messageID: 'a1', created: Date.now() }); await f.before('sx', 'job.run');
    f.end(ref);
    const facts = f.decisionFacts(ref);
    f.service.observeModelMessages('sx', [{ info: { id: 'a1', sessionID: 'sx', role: 'assistant', time: { created: Date.now(), completed: Date.now() }, finish: 'stop', tokens: usage(9000) } }]);
    const resumed = await f.dispatch('sx', 'domain-solver', 'sx');
    await f.call('sx'); await f.project('sx');
    expect(internalsOf(f.service).reasoningSteps.get(ref)!.get(1)).toMatchObject({ heavy: true, eventRecorded: false });
    expect(f.audit('model.heavy_reasoning')).toEqual([]);
    expect(f.audit('solver.checkpoint')).toEqual([]);
    for (const e of [ref, resumed]) { expect(f.decisionFacts(e)).not.toHaveProperty('heavyReasoningSteps'); expect(f.decisionFacts(e)).not.toHaveProperty('checkpointReason'); }
    expect(facts).not.toHaveProperty('heavyReasoningSteps');
  });
});

describe('V25 §3.1: state.cadence without any checkpoint key', () => {
  /** V26 起共 5 欄；未另給時，兩種實驗計數相同且還沒寫過 hypothesis。 */
  const cadence = (experiments_since_workbook: number, compactions = 0, calls_since_compaction = 0, experiments_since_hypothesis = experiments_since_workbook, hypothesis_written = false) =>
    ({ experiments_since_workbook, compactions, calls_since_compaction, experiments_since_hypothesis, hypothesis_written });
  const failing = async (f: ReturnType<typeof fixture>, sid: string) => {
    await f.exec(sid, 'workspace.write', { path: 'work/bad.js', content: 'process.exit(3)' });
    await f.exec(sid, 'job.run', { argv: [process.execPath, 'bad.js'] });
  };

  it('is always projected for a running domain-solver, counts experiments and restarts at a successful workbook write only', async () => {
    const f = fixture();
    await f.dispatch('sx'); await f.dispatch('sr', 'recon');
    const first = await f.project('sx');
    expect(first.payload.state.cadence).toEqual(cadence(0));
    expect(first.payload.state).not.toHaveProperty('checkpoint');
    await f.job('sx', 'one'); await failing(f, 'sx');
    await f.job('sr', 'other');
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(2));
    await expect(f.exec('sx', 'recon.note', { slot: 'facts' })).rejects.toThrow();
    await f.note('sr', 'recon observation');
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(2));
    const write = () => f.service.handle('sx', 'tool.execute', { tool: 'recon.note', args: { slot: 'facts', text: 'synthetic observation' }, callID: 'fixed-call', messageID: 'fixed-message' });
    await write();
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(0, 0, 0, 2));
    await f.job('sx', 'two');
    await write(); // The same call replayed writes nothing new.
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(1, 0, 0, 3));
    expect(f.audit('solver.checkpoint')).toEqual([]);
    expect((await f.project('sr')).payload.state).not.toHaveProperty('cadence');
  });

  it('keeps the raw solver.checkpoint detail to its V22 keys after a workbook write', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2 });
    const ref = await f.dispatch('sx');
    await f.note('sx', 'synthetic observation'); await f.job('sx', 'one'); await f.call('sx'); await f.call('sx');
    expect(f.audit('solver.checkpoint')).toEqual([{ challengeId: 'X', execution: ref, reason: 'turn_model_calls', primaryCalls: 2, compactions: 0, primaryCallsSinceCompaction: 2,
      experimentsSinceWorkbook: 1, heavyReasoningSteps: 0, heavyReasoningTotalMs: 0, turnElapsedMs: expect.any(Number) }]);
  });

  it('counts confirmed compactions and the primary calls after the last one, whether `ended` or the next primary confirms it', async () => {
    const f = fixture();
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    await f.call('sx', compaction);
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(0, 0, 2)); // Not confirmed yet.
    await f.call('sx');
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(0, 1, 1));
    // A separate run: the engine's `ended` names no compaction, so the host accepts it only for the session's single one.
    const g = fixture();
    await g.dispatch('sy'); await g.call('sy');
    await g.call('sy', compaction); await g.event('sy', { kind: 'compaction', status: 'ended' });
    expect((await g.project('sy')).payload.state.cadence).toEqual(cadence(0, 1, 0));
    await g.call('sy');
    expect((await g.project('sy')).payload.state.cadence).toEqual(cadence(0, 1, 1));
  });

  it('a resumed session starts from zero: experiments, compactions and calls stay with the old execution', async () => {
    const f = fixture();
    const first = await f.dispatch('sx');
    await f.job('sx', 'one'); await f.call('sx'); await f.call('sx', compaction); await f.call('sx');
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(1, 1, 1));
    f.end(first);
    await f.dispatch('sx', 'domain-solver', 'sx');
    expect((await f.project('sx')).payload.state.cadence).toEqual(cadence(0));
  });

  it('stays visible during closure, where the checkpoint is not', async () => {
    const f = fixture({ solverCheckpointAfterModelCalls: 2, solverClosureAfterModelCalls: 3 });
    await f.dispatch('sx');
    await f.call('sx'); await f.call('sx');
    expect((await f.project('sx')).payload.state).toMatchObject({ checkpoint: { due: true }, cadence: cadence(0, 0, 2) });
    await f.call('sx');
    const { state } = (await f.project('sx')).payload;
    expect(state.closure.state).toBe('closure');
    expect(state.cadence).toEqual(cadence(0, 0, 3));
    expect(state).not.toHaveProperty('checkpoint');
  });

  it('a delta carries it only when it changed, compaction sends it in full, and its disappearance forces a full projection', async () => {
    const f = fixture();
    const ref = await f.dispatch('sx');
    const first = await f.project('sx');
    expect(await f.project('sx', first.version)).toMatchObject({ unchanged: true, payload: undefined });
    await f.exec('sx', 'workspace.write', { path: 'work/a.txt', content: 'synthetic' });
    const other = await f.project('sx', first.version);
    expect(other.payload.mode).toBe('delta');
    expect(other.payload.state ?? {}).not.toHaveProperty('cadence');
    await f.job('sx', 'one');
    const changed = await f.project('sx', other.version);
    expect(changed.payload).toMatchObject({ mode: 'delta', state: { cadence: cadence(1) } });
    expect((await f.project('sx', changed.version, 'compacting')).payload).toMatchObject({ mode: 'full', state: { cadence: cadence(1) } });
    f.end(ref);
    const gone = await f.project('sx', changed.version);
    expect(gone.payload.mode).toBe('full');
    expect(gone.payload.state).not.toHaveProperty('cadence');
  });

  it('is projected with the workbook switched off', async () => {
    const f = fixture({}, { context: { workbook: false } });
    await f.dispatch('sx'); await f.job('sx', 'one');
    const { payload } = await f.project('sx');
    expect(payload).not.toHaveProperty('workbook');
    expect(payload.state.cadence).toEqual(cadence(1));
  });

  it('never reaches the static-analyst projection', async () => {
    const f = fixture({ allowParallelStaticAnalysis: true });
    await f.dispatch('sx'); await f.dispatch('sa', 'static-analyst');
    expect(Object.keys((await f.project('sa')).payload.state)).toEqual(['publications']);
  });
});

describe('V26: hypothesis cadence in the projection, the hand-back and the checkpoint', () => {
  const PREMISES = [{ statement: 'synthetic premise', status: 'assumed', refs: [] }];
  const hypothesisOf = async (f: ReturnType<typeof fixture>) => {
    const { experiments_since_hypothesis: n, hypothesis_written: written } = (await f.project('sx')).payload.state.cadence;
    return [n, written];
  };

  it('any hypotheses write restarts it, whatever the status or revision; a refuted entry replacing a hypothesis and a replayed write do not', async () => {
    const f = fixture({ maxToolJobs: 40 });
    await f.dispatch('sx');
    await f.exec('sx', 'recon.note', { slot: 'questions', text: 'synthetic question that would settle the premise' });
    let runs = 0;
    const settle = () => f.job('sx', `run${++runs}`);
    await settle();
    expect(await hypothesisOf(f)).toEqual([1, false]);
    const write = async (args: Record<string, unknown>) => Number((await f.exec('sx', 'recon.note', { slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis', ...args })).id);
    const open = await write({});
    expect(await hypothesisOf(f)).toEqual([0, true]);
    for (const args of [{ status: 'supported' }, { status: 'refuted', scope: 'synthetic scope', premises: PREMISES }, { supersedes: open }]) {
      await settle();
      expect(await hypothesisOf(f)).toEqual([1, true]);
      await write(args);
      expect(await hypothesisOf(f), JSON.stringify(args)).toEqual([0, true]);
    }
    const replaced = await write({ text: 'synthetic hypothesis to replace' });
    await settle();
    await f.exec('sx', 'recon.note', { slot: 'refuted', text: 'synthetic exclusion', scope: 'synthetic scope', premises: PREMISES, supersedes: replaced });
    expect(await hypothesisOf(f)).toEqual([1, true]);
    const fixed = () => f.service.handle('sx', 'tool.execute', { tool: 'recon.note', args: { slot: 'hypotheses', status: 'open', text: 'synthetic replay' }, callID: 'fixed-call', messageID: 'fixed-message' });
    await fixed();
    expect(await hypothesisOf(f)).toEqual([0, true]);
    await settle();
    await fixed();
    expect(await hypothesisOf(f)).toEqual([1, true]);
  });

  it('a change of these two fields alone is a delta with the cadence only; then unchanged, full on compaction, and full without it once gone', async () => {
    const f = fixture();
    const ref = await f.dispatch('sx');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()); // 凍結時間，投影裡只剩節奏會變。
    const inner = internalsOf(f.service);
    const settle = (seq: number) => inner.noteSettledExperiment({ tool: 'http.request', execution: ref, challengeId: 'X' }, 'completed', false, seq, 'fp');
    settle(1); inner.noteWorkbookWrite(ref, 'facts');
    const base = await f.project('sx');
    expect(base.payload.state.cadence).toMatchObject({ experiments_since_workbook: 0, experiments_since_hypothesis: 1, hypothesis_written: false });
    inner.noteWorkbookWrite(ref, 'hypotheses');
    const changed = await f.project('sx', base.version), cadence = { experiments_since_workbook: 0, compactions: 0, calls_since_compaction: 0, experiments_since_hypothesis: 0, hypothesis_written: true };
    expect(changed.version).not.toBe(base.version);
    expect(changed.payload).toMatchObject({ mode: 'delta', base_version: base.version });
    expect(changed.payload.state).toEqual({ cadence });
    expect(await f.project('sx', changed.version)).toMatchObject({ version: changed.version, unchanged: true, payload: undefined });
    expect((await f.project('sx', changed.version, 'compacting')).payload).toMatchObject({ mode: 'full', state: { cadence } });
    f.end(ref);
    const gone = await f.project('sx', changed.version);
    expect(gone.payload.mode).toBe('full');
    expect(gone.payload.state).not.toHaveProperty('cadence');
  });

  it('never reaches the raw solver.checkpoint detail or state.checkpoint, before or after a hypothesis was written', async () => {
    for (const entry of [{ slot: 'facts' }, { slot: 'hypotheses', status: 'open' }]) {
      const f = fixture({ solverCheckpointAfterModelCalls: 2 });
      const ref = await f.dispatch('sx');
      await f.exec('sx', 'recon.note', { ...entry, text: 'synthetic entry' }); await f.job('sx', 'one'); await f.call('sx'); await f.call('sx');
      expect(f.audit('solver.checkpoint'), entry.slot).toEqual([{ challengeId: 'X', execution: ref, reason: 'turn_model_calls', primaryCalls: 2, compactions: 0, primaryCallsSinceCompaction: 2,
        experimentsSinceWorkbook: 1, heavyReasoningSteps: 0, heavyReasoningTotalMs: 0, turnElapsedMs: expect.any(Number) }]);
      expect((await f.project('sx')).payload.state.checkpoint, entry.slot).toEqual({ due: true, reason: 'turn_model_calls', primary_calls: 2, calls_since_compaction: 2, compactions: 0,
        experiments_since_workbook: 1, heavy_reasoning_steps: 0, heavy_reasoning_total_ms: 0 });
    }
  });

  it('decision facts follow every stage of an execution, restart on resume, and reading them changes nothing', async () => {
    const f = fixture();
    const inner = internalsOf(f.service);
    const first = await f.dispatch('sx');
    const facts = (ref: string) => { const { experimentsSinceHypothesis, hypothesisWritten } = f.decisionFacts(ref); return [experimentsSinceHypothesis, hypothesisWritten]; };
    const audits = f.service.audit.length;
    expect(facts(first)).toEqual([0, false]);
    expect(inner.solverCadences.size).toBe(0);
    expect(f.service.audit).toHaveLength(audits);
    await f.job('sx', 'one'); await f.job('sx', 'two');
    expect(facts(first)).toEqual([2, false]);
    await f.note('sx', 'synthetic fact');
    expect(facts(first)).toEqual([2, false]);
    await f.exec('sx', 'recon.note', { slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis' });
    expect(facts(first)).toEqual([0, true]);
    await f.job('sx', 'three');
    expect(facts(first)).toEqual([1, true]);
    f.end(first);
    const resumed = await f.dispatch('sx', 'domain-solver', 'sx'), recon = await f.dispatch('sr', 'recon');
    expect(facts(resumed)).toEqual([0, false]);
    expect(facts(first)).toEqual([1, true]);
    await f.job('sr', 'four');
    for (const key of ['experimentsSinceHypothesis', 'hypothesisWritten']) expect(f.decisionFacts(recon)).not.toHaveProperty(key);
    expect(inner.solverCadences.size).toBe(1);
  });
});

describe('V22 §3.2 / §3.5: hand-over facts and the progress projection', () => {
  it('decision facts carry the reason and the step count, and every display path renders the same closed text', async () => {
    const f = fixture({ heavyReasoningStepTokens: 1000, solverCheckpointHeavyReasoningStreak: 1 });
    const ref = await f.dispatch('sx');
    await f.step('sx', { tokens: usage(2000) });
    await f.call('sx');
    const facts = f.decisionFacts(ref);
    expect(facts).toMatchObject({ checkpointReason: 'heavy_reasoning_streak', heavyReasoningSteps: 1 });
    const completion = { ref, role: 'domain-solver', completeness: 'complete', reason: 'ok', finish: 'stop', textChars: 1, source: 'associated' };
    // completionText serves both the background result and the synthetic notice; syncText the synchronous one.
    for (const text of [completionText({ ...completion, decisionFacts: facts }), syncText({ decisionFacts: facts })])
      expect(text).toContain(', checkpoint=heavy_reasoning_streak, heavy_reasoning_steps=1');
    for (const bad of [{ checkpointReason: MARKER }, { heavyReasoningSteps: 1.5 }, { heavyReasoningSteps: 0 }, { heavyReasoningSteps: MARKER as never }]) {
      const text = syncText({ decisionFacts: { remainingMs: 1, turnMs: 1, dispatches: {}, packaged: false, ...bad } });
      expect(text, JSON.stringify(bad)).not.toMatch(/checkpoint=|heavy_reasoning_steps=/);
      expect(text).not.toContain(MARKER);
    }
  });

  const event = (op: string, detail: Record<string, unknown>) =>
    projectAudit([{ seq: 1, at: 1, t: 1, sessionID: 's', op, allow: true, detail } as never], 'A')[0]! as any;

  it('projects the new events through strict whitelists', () => {
    const due = { challengeId: 'X', execution: 'ex-1', reason: 'post_compaction', primaryCalls: 3, primaryCallsSinceCompaction: 1, compactions: 1, turnElapsedMs: 5, experimentsSinceWorkbook: 0,
      heavyReasoningSteps: 0, heavyReasoningTotalMs: 0 };
    expect(event('solver.checkpoint', { ...due, text: MARKER })).toMatchObject({ kind: 'budget', challenge: 'X', facts: due, summary: 'solver checkpoint due: post_compaction' });
    expect(event('solver.checkpoint', { ...due, text: MARKER }).facts).toEqual(due);
    const presented = { challengeId: 'X', execution: 'ex-1', reason: 'turn_model_calls', admitNo: 9 };
    expect(event('solver.checkpoint.presented', presented)).toMatchObject({ kind: 'budget', facts: presented, summary: 'solver checkpoint attached to model call #9' });
    const satisfied = { challengeId: 'X', execution: 'ex-1', reason: 'post_compaction', slot: 'facts', wasPresented: true, graceCallsUsed: 0 };
    const projected = event('solver.checkpoint.satisfied', { ...satisfied, text: MARKER });
    expect(projected).toMatchObject({ kind: 'budget', status: 'observed', challenge: 'X', summary: 'solver checkpoint satisfied: post_compaction via facts' });
    expect(projected.facts).toEqual(satisfied);
    const heavy = { challengeId: 'X', execution: 'ex-1', role: 'domain-solver', admitNo: 4, trigger: 'both', durationMs: 9, reasoningDurationMs: 8, reasoningTokens: 7, outputTokens: 6, thresholdMs: 5, thresholdTokens: 4 };
    expect(event('model.heavy_reasoning', heavy)).toMatchObject({ kind: 'model', facts: heavy, summary: 'model call #4 heavy reasoning (both)' });
    const closure = { challengeId: 'X', execution: 'ex-1', trigger: 'checkpoint_grace_exhausted', checkpointReason: 'turn_model_calls', primaryCalls: 9, graceCalls: 6 };
    expect(event('solver.closure', closure)).toMatchObject({ kind: 'budget', facts: closure, summary: 'solver closure: checkpoint_grace_exhausted' });
    expect(event('solver.closure.cap', { closureReason: 'checkpoint_grace_exhausted', closureCalls: 4 }).facts).toEqual({ closureReason: 'checkpoint_grace_exhausted', closureCalls: 4 });
    expect(event('model.settled', { admitNo: 1, outcome: 'stream_stalled', timeoutSource: 'reasoning_timeout' }).facts.timeoutSource).toBe('reasoning_timeout');
  });

  it('a wall-clock closure also carries graceMs and graceElapsedMs; illegal values are dropped', () => {
    const base = { challengeId: 'X', execution: 'ex-1', trigger: 'checkpoint_grace_exhausted', checkpointReason: 'turn_wall_clock', primaryCalls: 2 };
    expect(event('solver.closure', { ...base, graceMs: 240_000, graceElapsedMs: 240_017 }).facts).toEqual({ ...base, graceMs: 240_000, graceElapsedMs: 240_017 });
    for (const bad of [-1, 1.5, '240000', Number.NaN, null, MARKER])
      expect(event('solver.closure', { ...base, graceMs: bad, graceElapsedMs: bad }).facts, String(bad)).toEqual(base);
  });

  it('drops or closes every illegal value and never echoes it', () => {
    const bad = { challengeId: `${MARKER} /x`, execution: { a: MARKER }, reason: MARKER, trigger: MARKER, role: MARKER, admitNo: 0, primaryCalls: -1, compactions: '3', turnElapsedMs: Number.NaN,
      durationMs: 1.5, reasoningTokens: MARKER, checkpointReason: MARKER, graceCalls: MARKER, closureReason: MARKER, timeoutSource: MARKER,
      slot: MARKER, wasPresented: 'true', graceCallsUsed: -1 };
    for (const op of ['solver.checkpoint', 'solver.checkpoint.presented', 'solver.checkpoint.satisfied', 'model.heavy_reasoning']) {
      const e = event(op, bad);
      expect(JSON.stringify(e), op).not.toContain(MARKER);
      expect(e, op).not.toHaveProperty('challenge');
      expect(e, op).not.toHaveProperty('facts');
    }
    expect(event('solver.checkpoint.satisfied', bad).summary).toBe('solver checkpoint satisfied: observed');
    expect(event('solver.checkpoint.satisfied', { graceCallsUsed: 1.5 })).not.toHaveProperty('facts');
    expect(event('solver.closure', { trigger: MARKER, checkpointReason: MARKER, graceCalls: MARKER }).facts).toEqual({ trigger: 'other' });
    expect(event('solver.closure', { execution: 'ex-1' }).facts).toEqual({ execution: 'ex-1' });
    expect(event('solver.closure.cap', bad).facts ?? {}).not.toHaveProperty('closureReason');
    expect(event('model.settled', bad).facts).not.toHaveProperty('timeoutSource');
  });
});

describe('V26.4: the eval-long-soft reminder ahead of the closure at 24 calls', () => {
  const { wallClockMs: _limit, maxSteps: _steps, ...SOFT } = EVAL_LONG_SOFT_EXPECTED_BUDGET;
  const { solverClosureAfterModelCalls: _closure, ...REMINDER_ONLY } = SOFT;
  type F = ReturnType<typeof fixture>;
  const calls = async (f: F, count: number) => { for (let i = 0; i < count; i++) await f.call('sx'); };
  const reasons = (f: F) => f.audit('solver.checkpoint').map(d => d.reason);

  it('call 12 is due, only a call that carries the projection presents it, nothing escalates, and call 24 still enters the original closure', async () => {
    const f = fixture(SOFT);
    const ref = await f.dispatch('sx');
    await calls(f, 11);
    expect(f.audit('solver.checkpoint')).toEqual([]);
    await calls(f, 1);
    expect(f.audit('solver.checkpoint')).toEqual([expect.objectContaining({ execution: ref, reason: 'turn_model_calls', primaryCalls: 12 })]);
    const due = await f.project('sx');
    expect(due.payload.state.checkpoint).toMatchObject({ due: true, reason: 'turn_model_calls', primary_calls: 12 });
    expect(due.payload.state.checkpoint).not.toHaveProperty('grace_calls_remaining');
    await calls(f, 1);
    expect(f.audit('solver.checkpoint.presented')).toEqual([]);
    await f.call('sx', { contextDeliveries: [due.delivery] });
    expect(f.audit('solver.checkpoint.presented')).toEqual([{ challengeId: 'X', execution: ref, admitNo: 14, reason: 'turn_model_calls' }]);
    await calls(f, 9);
    expect(f.audit('solver.closure')).toEqual([]);
    expect(await f.before('sx', 'job.run')).toMatchObject({ allowed: true });
    expect((await f.project('sx')).payload.state).toMatchObject({ checkpoint: { due: true, primary_calls: 23 }, closure: { state: 'exploration' } });
    await calls(f, 1);
    expect(f.audit('solver.closure')).toEqual([expect.objectContaining({ execution: ref, trigger: 'turn_model_calls', modelCalls: 24 })]);
    const { state } = (await f.project('sx')).payload;
    expect(state.closure).toMatchObject({ state: 'closure', reason: 'turn_model_calls' });
    expect(state).not.toHaveProperty('checkpoint');
    await expect(f.before('sx', 'job.run')).rejects.toThrow('solver closure');
    expect([f.audit('solver.checkpoint').length, f.audit('solver.checkpoint.presented').length]).toEqual([1, 1]);
  });

  it('counterexamples: a reminder at the same 24 calls, or an earlier time_reserve closure, is never raised', async () => {
    const same = fixture({ ...SOFT, solverCheckpointAfterModelCalls: 24 });
    await same.dispatch('sx');
    await calls(same, 25);
    expect(same.audit('solver.closure').map(d => d.trigger)).toEqual(['turn_model_calls']);
    expect(same.audit('solver.checkpoint')).toEqual([]);
    const late = fixture(SOFT, { leftMs: 240_000 });
    await late.dispatch('sx');
    await calls(late, 11);
    late.advance(185_000); // Inside the 60 s reserve that applies without a candidate.
    await calls(late, 2);
    expect(late.audit('solver.closure').map(d => d.trigger)).toEqual(['time_reserve']);
    expect(late.audit('solver.checkpoint')).toEqual([]);
  });

  it('600 s of one turn raises the reminder without any closure', async () => {
    const f = fixture(SOFT);
    await f.dispatch('sx');
    f.advance(590_000); await calls(f, 1);
    expect(reasons(f)).toEqual([]);
    f.advance(10_000); await calls(f, 1);
    expect(reasons(f)).toEqual(['turn_wall_clock']);
    expect(f.audit('solver.closure')).toEqual([]);
  });

  it('a confirmed compaction without a workbook write raises it; with the workbook off it does not', async () => {
    const f = fixture(SOFT), off = fixture(SOFT, { context: { workbook: false } });
    for (const g of [f, off]) { await g.dispatch('sx'); await calls(g, 1); await g.call('sx', compaction); await calls(g, 1); }
    expect(reasons(f)).toEqual(['post_compaction']);
    expect(reasons(off)).toEqual([]);
  });

  it('with the call closure removed (`off`) it stays a single reminder however many calls follow', async () => {
    const f = fixture(REMINDER_ONLY);
    await f.dispatch('sx');
    await calls(f, 12);
    await f.call('sx', { contextDeliveries: [(await f.project('sx')).delivery] });
    await calls(f, 27);
    expect([reasons(f), f.audit('solver.checkpoint.presented').length, f.audit('solver.closure')]).toEqual([['turn_model_calls'], 1, []]);
    expect((await f.project('sx')).payload.state.checkpoint).toMatchObject({ due: true, primary_calls: 40 });
    expect(await f.before('sx', 'job.run')).toMatchObject({ allowed: true });
  });

  it('long and large reasoning steps record no heavy step and raise nothing, because no threshold is configured', async () => {
    const f = fixture(SOFT);
    await f.dispatch('sx');
    for (let i = 0; i < 3; i++) await f.step('sx', { reasonMs: 150_000, tokens: usage(50_000) });
    await f.project('sx');
    expect(f.audit('model.heavy_reasoning')).toEqual([]);
    expect(f.audit('solver.checkpoint')).toEqual([]);
  });
});
