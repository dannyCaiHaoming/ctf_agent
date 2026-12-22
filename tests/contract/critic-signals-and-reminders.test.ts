import { describe, expect, it, vi } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { createPluginHarness } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createSwitchFixture } from './helpers/native-dispatch-fixture.js';

// Recovery Critic signals and reminders (V17-P2, split from critic-review-and-reads to stay under 1,200 lines): the V14.1
// challenge.assign zero-note reminder, the r35 hand-back Critic signals and the V5-2 Closure-to-Critic signal. Synthetic data only;
// no model, no container, no network. Each section keeps its own fixture on purpose (native dispatch versus direct bindings).
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); }, after: () => { vi.useRealTimers(); } });

// ---------------------------------------------------------------- V14.1 challenge.assign zero-note reminder

const RUN = 'v14-1', SOLVER = 'domain-solver', CRITIC = 'recovery-critic', ANALYST = 'static-analyst';
const zeroNote = (ch = 'X') => `${ch}: latest recovery-critic execution ended with 0 progress.note (critic_notes_written=0) — dispatch a new recovery-critic session before continuing domain-solver`;
const closureWarning = (n: number, ch = 'X') => `${ch}: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`;

/** Native dispatch path throughout: the task call registers the execution, the child's first message binds it, a native notice ends it. */
function assignFixture({ budget = {} as Partial<RunBudget>, workbook = true, disabledRoles = undefined as string[] | undefined } = {}) {
  const f = createSwitchFixture(temp, { runId: RUN, budget, workbook, ...(disabledRoles ? { disabledRoles } : {}) });
  /** Declares once and clears again, so one test can ask repeatedly. */
  const warnings = async (role = SOLVER, extra: object = {}): Promise<string[] | undefined> => {
    const reply = await f.assign(role, extra);
    expect(reply.challenge).toBe('X');
    expect((f.c as any).declarationRecords.get('root').get(role)?.challenge).toBe('X');
    const audited = f.c.audit.filter(r => r.op === 'assign').at(-1)!.detail as { role: string; warnings?: string[] };
    expect(audited.role).toBe(role);
    expect(audited.warnings).toEqual(reply.warnings);
    expect('warnings' in reply).toBe('warnings' in audited);
    await f.exec('root', 'challenge.unassign', { role });
    return reply.warnings;
  };
  return { ...f, warnings };
}

describe('V14.1 challenge.assign names a Critic that ended without a note', () => {
  it('not without any Critic, not while the first one runs, and not once it wrote a note', async () => {
    const f = assignFixture();
    expect(await f.warnings()).toBeUndefined();
    await f.start('c1');
    expect(await f.warnings()).toBeUndefined();
    await f.note('c1');
    await f.finish('c1');
    expect(await f.warnings()).toBeUndefined();
  });

  it.each(['completed', 'error', 'cancelled'] as const)('a Critic that ended as %s without one: an audited warning, and the solver can still be dispatched', async end => {
    const f = assignFixture();
    await f.start('c1');
    if (end === 'cancelled') await f.exec('root', 'task.stop', { task_id: 'c1' }); else await f.finish('c1', end);
    expect(f.live('c1').state).toBe(end === 'error' ? 'failed' : end);
    expect(f.facts(f.live('c1'))).toMatchObject({ criticNotesWritten: 0 });
    expect(await f.warnings()).toEqual([zeroNote()]);
    expect((await f.start('s', SOLVER)).state).toBe('running');
  });

  it('does not need the workbook, and ignores a Critic of another run', async () => {
    const f = assignFixture({ workbook: false });
    await f.start('c1');
    await f.finish('c1');
    expect(await f.warnings()).toEqual([zeroNote()]);
    f.live('c1').run = 'other';
    expect(await f.warnings()).toBeUndefined();
  });

  it('stands beside the closure reminder, each on its own condition', async () => {
    const f = assignFixture();
    f.closure();
    expect(await f.warnings()).toEqual([closureWarning(1)]);
    await f.start('c1');
    await f.finish('c1');
    expect(await f.warnings()).toEqual([closureWarning(1), zeroNote()]);
    // Another Critic's note answers both at once.
    await f.start('c2');
    await f.note('c2');
    expect(await f.warnings()).toBeUndefined();
  });

  it('a newer Critic clears it with its note while still running, not by being dispatched', async () => {
    const f = assignFixture();
    await f.start('c1');
    await f.finish('c1');
    await f.start('c2');
    expect(await f.warnings()).toEqual([zeroNote()]);
    await f.note('c2');
    expect(f.live('c2').state).toBe('running');
    expect(await f.warnings()).toBeUndefined();
  });

  it('a Critic that failed to start has no session and counts as one without a note', async () => {
    const f = assignFixture();
    await f.start('c1');
    await f.note('c1');
    await f.finish('c1');
    await f.c.handle('root', 'tool.before', { tool: 'task', callID: 'lost', args: { subagent_type: CRITIC, background: true } });
    await f.c.handle('root', 'task.event', { callID: 'lost', state: 'error', error: 'synthetic start failure' });
    const lost = f.c.executionSnapshot().find(e => e.callID === 'lost')!;
    expect(lost.state).toBe('failed');
    expect(lost.childID).toBeUndefined();
    expect(f.facts(lost)).toMatchObject({ criticNotesWritten: 0 });
    expect(await f.warnings()).toEqual([zeroNote()]);
  });

  it('a resumed session is judged by the notes of its latest execution, exactly as decisionFacts does', async () => {
    const f = assignFixture();
    const first = await f.start('c1');
    await f.note('c1');
    await f.finish('c1');
    const second = await f.start('c1', CRITIC, true);
    expect(second.ref).not.toBe(first.ref);
    // Still running: the latest one that ended did write a note.
    expect(await f.warnings()).toBeUndefined();
    await f.finish('c1');
    expect(f.facts(first)).not.toHaveProperty('criticNotesWritten');
    expect(f.facts(second)).toMatchObject({ criticNotesWritten: 0 });
    expect(await f.warnings()).toEqual([zeroNote()]);
    const third = await f.start('c1', CRITIC, true);
    await f.note('c1');
    await f.finish('c1');
    expect(f.facts(third)).not.toHaveProperty('criticNotesWritten');
    expect(await f.warnings()).toBeUndefined();
  });

  it.each([['c1', true], ['c2', false], [undefined, true]] as const)('two Critics that end in reverse order are ranked by dispatch (note by %s, warning %s)', async (writer, warned) => {
    const f = assignFixture();
    await f.start('c1');
    await f.start('c2');
    if (writer) await f.note(writer);
    await f.finish('c2');
    await f.finish('c1');
    // c2 is the latest although c1 ended last: a note of the earlier c1 does not answer for it.
    expect(await f.warnings()).toEqual(warned ? [zeroNote()] : undefined);
  });

  it('is silent once the time reserve is active, including the exact boundary', async () => {
    const reserve = 60_000;
    const f = assignFixture({ budget: { solverClosureReserveMs: reserve } });
    await f.start('c1');
    await f.finish('c1');
    const clock = vi.spyOn(Date, 'now');
    const at = (remaining: number) => { clock.mockReturnValue(f.options.expiresAt - remaining); return f.warnings(); };
    expect(await at(reserve + 1)).toEqual([zeroNote()]);
    expect(await at(reserve)).toBeUndefined();
    expect(await at(reserve - 1)).toBeUndefined();
  });

  it('is for the domain-solver only', async () => {
    const f = assignFixture({ budget: { allowParallelStaticAnalysis: true } });
    const version = await f.packageVersion();
    await f.start('c1');
    await f.finish('c1');
    expect(await f.warnings()).toEqual([zeroNote()]);
    expect(await f.warnings(ANALYST)).toBeUndefined();
    expect(await f.warnings('verifier', { version })).toBeUndefined();
  });
});

// ---------------------------------------------------------------- r35 hand-back Critic signals

// r35 (B-level observability): hand-back decisionFacts surfaces positive closuresSinceReview and
// unreviewedRefutations for the execution's challenge, and the plugin decisionLine renders them
// as numbers-only facts (omitted when 0 or when workbook is disabled).
function signalFixture({workbook = true, ids = ['X', 'Y'] as readonly string[]} = {}) {
  const root = temp.tempDir('r35-');
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); temp.register(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({
    client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: {workbook} as never, expiresAt: Date.now() + 30 * 60000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))
  });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  for (const id of ids) {
    const solver = `solver-${id}`;
    service.bindings.set(solver, {sessionID: solver, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${solver}`, {ref: `ex-${solver}`, childID: solver, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) =>
    service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const recordClosure = (challenge: string, trigger: 'turn_model_calls' | 'stagnation' | 'time_reserve') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, {challengeId: challenge, execution: `ex-solver-${challenge}`, trigger});
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-solver-${challenge}`));
  return {service, call, recordClosure, facts};
}

describe('r35: hand-back decisionFacts Critic signals', () => {
  it('counts non-time_reserve closures per challenge and resets after an applicable Critic note or proposed candidate', async () => {
    const {call, recordClosure, facts} = signalFixture();
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');
    expect(facts('X')).not.toHaveProperty('unreviewedRefutations');

    recordClosure('X', 'turn_model_calls');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});
    expect(facts('Y')).not.toHaveProperty('closuresSinceReview');

    // time_reserve closures are excluded from exploration closure counts.
    recordClosure('X', 'time_reserve');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});

    recordClosure('X', 'stagnation');
    expect(facts('X')).toMatchObject({closuresSinceReview: 2});

    // A Critic note scoped to Y does not reset X.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'review Y only', challenge: 'Y'});
    expect(facts('X')).toMatchObject({closuresSinceReview: 2});

    // A Critic note scoped to X resets X's count and omits the key.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'review X', challenge: 'X', required_checks: ['check A']});
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');

    // Subsequent closure counts again and resets when a proposed candidate entry is recorded.
    recordClosure('X', 'turn_model_calls');
    expect(facts('X')).toMatchObject({closuresSinceReview: 1});
    await call('solver-X', 'recon.note', {slot: 'candidate', text: 'synthetic candidate on X', status: 'proposed'});
    expect(facts('X')).not.toHaveProperty('closuresSinceReview');
  });

  it('tracks unreviewedRefutations per challenge and omits when reviewed or when workbook is disabled', async () => {
    const {call, facts} = signalFixture();
    const q = await call('solver-X', 'recon.note', {slot: 'questions', text: 'open question for synthetic premise'});
    const premises = [{statement: 'synthetic premise', status: 'assumed', refs: []}];
    const r1 = await call('solver-X', 'recon.note', {slot: 'refuted', text: 'route A ruled out', scope: 'local check', premises, related_ids: [q.id]});
    const r2 = await call('solver-X', 'recon.note', {slot: 'hypotheses', text: 'route B ruled out', status: 'refuted', scope: 'local check', premises, related_ids: [q.id]});
    expect(facts('X')).toMatchObject({unreviewedRefutations: 2});
    expect(facts('Y')).not.toHaveProperty('unreviewedRefutations');

    // Partial review leaves 1 unreviewed refutation.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'checked first', challenge: 'X', reviewed_ids: [r1.id]});
    expect(facts('X')).toMatchObject({unreviewedRefutations: 1});

    // Reviewing the second clears unreviewedRefutations and omits the key.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'checked second', challenge: 'X', reviewed_ids: [r2.id], required_checks: ['next check']});
    expect(facts('X')).not.toHaveProperty('unreviewedRefutations');

    // Workbook disabled: unreviewedRefutations is never emitted.
    const disabled = signalFixture({workbook: false});
    expect(disabled.facts('X')).not.toHaveProperty('unreviewedRefutations');
  });

  it('plugin decisionLine renders closures_since_review and unreviewed_refutations only when positive', async () => {
    const fact = {role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated'};
    const base = {remainingMs: 760000, turnMs: 785000, dispatches: {'domain-solver': 2}, packaged: false};
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×2, packaged=no';
    const cases = [
      [{...base, remainingJobs: 20, closuresSinceReview: 2, unreviewedRefutations: 3}, `${line}, jobs_left=20, closures_since_review=2, unreviewed_refutations=3`],
      [{...base, closuresSinceReview: 1}, `${line}, closures_since_review=1`],
      [{...base, unreviewedRefutations: 1}, `${line}, unreviewed_refutations=1`],
      [{...base, closuresSinceReview: 0, unreviewedRefutations: 0}, line],
      [base, line],
    ] as const;
    for (const [decisionFacts, expected] of cases) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({result: body.operation === 'chat.message' ? {completionDisplays: [{ref: 'ref', ...fact, decisionFacts}]} : {syncDisplay: {callID: 'call', ...fact, decisionFacts}}}), {status: 200});
      });
      try {
        const h = createPluginHarness();
        // The prompt hook appends each fact block after a blank line; the last block is this fact.
        const output = {parts: [{text: (await h.prompt({sessionID: 'root', messageID: 'notice', text: ''})).split('\n\n').at(-1)!}]};
        expect(output.parts[0]!.text.endsWith('\n' + expected)).toBe(true);
        const after = await h.toolAfter({tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {}});
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});

// ---- V5-2 Closure-to-Critic ----
function closureFixture({ workbook = true, store = true, budget = {} as Record<string, unknown>, ids = ['X', 'Y'] as readonly string[] } = {}) {
  const root = temp.tempDir('v5-cc-');
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, { recursive: true });
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) temp.register(() => experienceStore.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    client: client as never, runId: 'A', ...(experienceStore ? { experienceStore } : {}), workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: { workbook } as never, expiresAt: Date.now() + 30 * 60000,
    budget: { maxModelCalls: 50, maxObservableTokens: 10000, ...budget },
    challenges: ids.map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: materials }))
  });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  service.bindings.set('critic', { sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now() });
  for (const id of ids) {
    const solver = `solver-${id}`;
    service.bindings.set(solver, { sessionID: solver, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id });
    (service as any).executions.set(`ex-${solver}`, { ref: `ex-${solver}`, childID: solver, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: { status: 'conflict' } });
  }
  let n = 0;
  const call = (session: string, name: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', { tool: name, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const recordClosure = (challenge: string, trigger: 'turn_model_calls' | 'stagnation' | 'time_reserve') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, { challengeId: challenge, execution: `ex-solver-${challenge}`, trigger });
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-solver-${challenge}`));
  const recommended = (challenge = 'X') => (service as any).criticReviewRecommended(challenge, Date.now()) as boolean;
  const assign = async (challenge = 'X', role = 'domain-solver') => {
    for (const e of (service as any).executions.values()) e.state = 'completed';
    await call('root', 'challenge.unassign', { role });
    return call('root', 'challenge.assign', { role, challenge });
  };
  return { service, call, recordClosure, facts, recommended, assign };
}
const WARNING = (n: number, ch = 'X') => `${ch}: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`;

describe('V5-2 Closure-to-Critic signal', () => {
  it('a first turn_model_calls or stagnation closure without a candidate recommends review: decisionFacts flag and non-blocking assign warnings (audited)', async () => {
    for (const trigger of ['turn_model_calls', 'stagnation'] as const) {
      const f = closureFixture();
      expect(f.facts('X')).not.toHaveProperty('criticReviewRecommended');
      expect(await f.assign('X')).toEqual({ challenge: 'X' });
      f.recordClosure('X', trigger);
      expect(f.facts('X')).toMatchObject({ closuresSinceReview: 1, criticReviewRecommended: true });
      expect(f.facts('Y')).not.toHaveProperty('criticReviewRecommended');
      const reply = await f.assign('X');
      expect(reply).toEqual({ challenge: 'X', warnings: [WARNING(1)] });
      expect(f.service.audit.filter(a => a.op === 'assign').at(-1)!.detail).toMatchObject({ role: 'domain-solver', challenge: 'X', warnings: [WARNING(1)] });
      // Never blocks: the declaration is committed.
      expect((f.service as any).declarationRecords.get('root').get('domain-solver')?.challenge).toBe('X');
      // Other roles never get warnings.
      expect(await f.assign('X', 'recon')).toEqual({ challenge: 'X' });
      f.recordClosure('X', 'stagnation');
      expect((await f.assign('X')).warnings).toEqual([WARNING(2)]);
    }
  });

  it('seven negatives: no store, workbook off, proposed candidate, package, time reserve, unreachable target, newer Critic note', async () => {
    const check = async (f: ReturnType<typeof closureFixture>) => {
      expect(f.recommended('X')).toBe(false);
      expect(f.facts('X')).not.toHaveProperty('criticReviewRecommended');
      expect(await f.assign('X')).not.toHaveProperty('warnings');
    };
    // 1. no experience store
    { const f = closureFixture({ store: false }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 2. workbook off
    { const f = closureFixture({ workbook: false }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 3. an active proposed candidate (recorded before the closure, so the closure still counts)
    { const f = closureFixture(); await f.call('solver-X', 'recon.note', { slot: 'candidate', text: 'synthetic candidate', status: 'proposed' }); f.recordClosure('X', 'stagnation');
      expect(f.facts('X')).toMatchObject({ closuresSinceReview: 1 }); await check(f); }
    // 4. a published package
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls');
      const snapshot = f.service.publicationSnapshot();
      vi.spyOn(f.service, 'publicationSnapshot').mockReturnValue([...snapshot, { ref: 'p', sha256: '0', size: 1, source: { run: 'A', challenge: 'X', kind: 'package' } } as never]);
      await check(f); vi.restoreAllMocks(); }
    // 5. time reserve active
    { const f = closureFixture({ budget: { solverClosureReserveMs: 60 * 60000 } }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 6. target marked unreachable
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls');
      vi.spyOn((f.service as any).reachability, 'fact').mockReturnValue({ origin: 'tcp://x', firstSeenAt: 1, count: 10, confirmedAt: 2 });
      await check(f); vi.restoreAllMocks(); }
    // 7. a newer applicable Critic note
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls'); expect(f.recommended('X')).toBe(true);
      await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'reviewed X', challenge: 'X' });
      await check(f); }
    // time_reserve closures alone never count.
    { const f = closureFixture(); f.recordClosure('X', 'time_reserve'); await check(f); }
  });

  it('plugin decisionLine renders critic_review_recommended=true only when the host flag is true; other text unchanged', async () => {
    const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
    const base = { remainingMs: 760000, turnMs: 785000, dispatches: { 'domain-solver': 1 }, packaged: false };
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×1, packaged=no';
    const cases = [
      [{ ...base, closuresSinceReview: 1, criticReviewRecommended: true }, `${line}, closures_since_review=1, critic_review_recommended=true`],
      [{ ...base, closuresSinceReview: 1, criticReviewRecommended: false }, `${line}, closures_since_review=1`],
      [{ ...base, criticReviewRecommended: 'true' }, line],
      [base, line]
    ] as const;
    for (const [decisionFacts, expected] of cases) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: body.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } } }), { status: 200 });
      });
      try {
        const h = createPluginHarness();
        // The prompt hook appends each fact block after a blank line; the last block is this fact.
        const text = (await h.prompt({ sessionID: 'root', messageID: 'notice', text: '' })).split('\n\n').at(-1)!;
        expect(text.endsWith('\n' + expected)).toBe(true);
        const after = await h.toolAfter({ tool: 'task', sessionID: 'root', callID: 'call', output: 'native', metadata: {} });
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});
