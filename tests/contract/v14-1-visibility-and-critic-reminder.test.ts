import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService, normalizeNativeToolArgs, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { MAX_WAIT_MS } from '../../apps/launcher/src/job-tools.js';
import { agentPermission, readProductConfig } from './helpers/v2-plugin-test-harness.js';

// V14.1 contract tests: the V14 switches are visible to the one role that uses each of them, and a Critic that ended without a note
// is named at the next solver declaration. Synthetic data only; no model, no container, no network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN = 'v14-1', SOLVER = 'domain-solver', CRITIC = 'recovery-critic', ANALYST = 'static-analyst';
const zeroNote = (ch = 'X') => `${ch}: latest recovery-critic execution ended with 0 progress.note (critic_notes_written=0) — dispatch a new recovery-critic session before continuing domain-solver`;
const closureWarning = (n: number, ch = 'X') => `${ch}: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });

/** Native dispatch path throughout: the task call registers the execution, the child's first message binds it, a native notice ends it. */
function fixture({ budget = {} as Partial<RunBudget>, workbook = true, disabledRoles = undefined as string[] | undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'v14-1-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const agents = new Map<string, string>(), tasks: Array<{ callID: string; child: string }> = [];
  const client = { session: {
    get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: sessionID !== 'root' ? [] : [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' },
      parts: tasks.map(t => ({ type: 'tool', tool: 'task', callID: t.callID, state: { metadata: { sessionId: t.child } } })) }] }),
    children: async () => ({ data: [] }), abort: async () => ({ data: true }), promptAsync: async () => ({ data: undefined })
  } };
  const materialsDir = join(root, 'X', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  writeFileSync(join(materialsDir, 'note.txt'), 'synthetic\n');
  // Half a minute past the hour, so the whole-minute budget facts do not roll over within a test.
  const expiresAt = Date.now() + 3_630_000;
  const options = { client, runId: RUN, experienceStore: store, expiresAt, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), context: { workbook },
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 10, ...budget } as RunBudget, ...(disabledRoles ? { disabledRoles } : {}),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [{ name: 'note.txt', size: 10, sha256: 'a'.repeat(64) }], materialsDir }] };
  const c = new ControlService(options as never);
  cleanups.push(() => c.stopAll('test'));
  c.bindRoot('root');
  let n = 0;
  const exec = (sid: string, tool: string, args: object = {}) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
  const assign = (role = SOLVER, extra: object = {}) => exec('root', 'challenge.assign', { role, challenge: 'X', ...extra });
  /** Declares once and clears again, so one test can ask repeatedly. */
  const warnings = async (role = SOLVER, extra: object = {}): Promise<string[] | undefined> => {
    const reply = await assign(role, extra);
    expect(reply.challenge).toBe('X');
    expect((c as any).declarations.get('root').get(role)).toBe('X');
    const audited = c.audit.filter(r => r.op === 'assign').at(-1)!.detail as { role: string; warnings?: string[] };
    expect(audited.role).toBe(role);
    expect(audited.warnings).toEqual(reply.warnings);
    expect('warnings' in reply).toBe('warnings' in audited);
    await exec('root', 'challenge.unassign', { role });
    return reply.warnings;
  };
  const start = async (child: string, role: string = CRITIC, resume = false) => {
    const callID = `dispatch-${++n}`;
    agents.set(child, role); tasks.push({ callID, child });
    if (!resume && role !== CRITIC) await assign(role);
    await c.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true, ...(resume ? { task_id: child } : {}) } });
    await c.handle(child, 'chat.message', { agent: role, messageID: `u-${callID}` });
    return live(child);
  };
  /** The stored execution record of the latest dispatch of a child session. */
  const live = (child: string): any => [...(c as any).executions.values()].filter((e: any) => e.childID === child).at(-1);
  const finish = (child: string, state: 'completed' | 'error' = 'completed') => c.handle('root', 'chat.message', { agent: 'coordinator', messageID: `done-${++n}`, parts: [{ type: 'text', synthetic: true,
    text: `<task id="${child}" state="${state}">\n<summary>Background task ${state === 'error' ? 'failed' : 'completed'}: [ctf:${live(child).ref}]</summary>\n<result>synthetic</result>` }] }) as Promise<any>;
  const note = (sid: string) => exec(sid, 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'critic checked' });
  const facts = (e: any) => (c as any).decisionFacts(e) as Record<string, unknown>;
  const closure = () => (c as any).record('root', 'solver.closure', true, undefined, { challengeId: 'X', execution: 'synthetic', trigger: 'turn_wall_clock' });
  /** A session of a role that is not dispatched natively here, with its running execution. */
  const plant = (sid: string, role: string, challengeId: string | undefined = 'X', version?: string) => {
    c.bindings.set(sid, { sessionID: sid, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) } as never);
    (c as any).executions.set(`ex-${sid}`, { ref: `ex-${sid}`, childID: sid, role, state: 'running', run: RUN, parent: 'root', ...(challengeId ? { challengeId } : {}), ...(version ? { version } : {}), delivered: true, source: { status: 'conflict' } });
  };
  const project = async (sid: string, placement = 'chat.message', visibleVersion?: string) => {
    const res = await c.handle(sid, 'context.prepare', { placement, messageID: `p${++n}`, callID: `p${n}`, ...(visibleVersion ? { visibleVersion } : {}) }) as any;
    return { res, text: (res.text ?? '') as string, body: res.text === undefined ? undefined : JSON.parse(res.text.slice(res.text.indexOf('{'))) };
  };
  const packageVersion = async () => {
    await start('s', SOLVER);
    await exec('s', 'workspace.write', { path: 'work/c.txt', content: 'candidate' });
    const { ref } = await exec('s', 'artifact.publish', { source: 'file', path: 'work/c.txt' });
    const { version } = await exec('s', 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
    await finish('s');
    return version as string;
  };
  return { c, options, exec, assign, warnings, start, finish, live, note, facts, closure, plant, project, packageVersion };
}

describe('V14.1 intake.parallel_static_analysis', () => {
  it('is absent when off, and neither an explicit false nor a launch that disables the role changes the block or its digest', async () => {
    const f = fixture();
    const off = await f.project('root');
    expect(Object.keys(off.body.intake)).toEqual(['deployment', 'callback', 'challenges']);
    expect(off.text).not.toContain('parallel_static_analysis');
    const intakeHash = (g: ReturnType<typeof fixture>, version: string) => (g.c as any).coordinatorBases.get('root').get(version).intakeHash as string;
    const hash = intakeHash(f, off.res.version);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    f.options.budget.allowParallelStaticAnalysis = false;
    expect((await f.project('root', 'tool.execute.after', off.res.version)).res).toEqual({ version: off.res.version, unchanged: true });
    for (const g of [fixture({ budget: { allowParallelStaticAnalysis: false } }), fixture({ budget: { allowParallelStaticAnalysis: true, staticAnalystMaxModelCalls: 5 }, disabledRoles: [ANALYST] })]) {
      const same = await g.project('root');
      expect(same.body.intake).toEqual(off.body.intake);
      expect(intakeHash(g, same.res.version)).toBe(hash);
    }
    const on = fixture({ budget: { allowParallelStaticAnalysis: true } });
    expect(intakeHash(on, (await on.project('root')).res.version)).not.toBe(hash);
  });

  it.each([[undefined, 12], [5, 5]])('with the switch on and staticAnalystMaxModelCalls=%s it states a limit of %i', async (configured, limit) => {
    const f = fixture({ budget: { allowParallelStaticAnalysis: true, ...(configured === undefined ? {} : { staticAnalystMaxModelCalls: configured }) } });
    const full = await f.project('root');
    expect(full.body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: limit });
    // Run-static: not repeated against a known base, complete again after a compaction.
    expect((await f.project('root', 'tool.execute.after', full.res.version)).res).toEqual({ version: full.res.version, unchanged: true });
    expect((await f.project('root', 'compacting', full.res.version)).body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: limit });
  });

  it('reaches the Coordinator with the workbook off too', async () => {
    const on = await fixture({ workbook: false, budget: { allowParallelStaticAnalysis: true } }).project('root');
    expect(on.body).not.toHaveProperty('workbook');
    expect(on.body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: 12 });
    expect((await fixture({ workbook: false }).project('root')).body.intake).not.toHaveProperty('parallel_static_analysis');
  });

  it.each([true, false])('the recovery-critic still sees no intake (workbook=%s)', async workbook => {
    const f = fixture({ workbook, budget: { allowParallelStaticAnalysis: true, allowAsyncJobs: true } });
    await f.start('s', SOLVER);
    if (workbook) await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic fact' });
    await f.start('critic');
    for (const placement of ['chat.message', 'compacting']) {
      const { text, body } = await f.project('critic', placement);
      if (workbook) expect(text).toContain('synthetic fact');
      expect(body ?? {}).not.toHaveProperty('intake');
      expect(text).not.toMatch(/parallel_static_analysis|async_jobs/);
    }
  });
});

describe('V14.1 state.async_jobs', () => {
  const ASYNC = { enabled: true, max_wait_ms: 30_000 };

  it('is absent when off, an explicit false keeps the version, and the switch alone adds exactly this field', async () => {
    const f = fixture();
    await f.start('s', SOLVER);
    const off = await f.project('s');
    expect(off.body.mode).toBe('full');
    expect(off.body.state).not.toHaveProperty('async_jobs');
    const hashes = (version: string) => (f.c as any).contextBases.get('s').get(version).state as Record<string, string>;
    f.options.budget.allowAsyncJobs = false;
    expect((await f.project('s', 'tool.execute.after', off.res.version)).res).toEqual({ version: off.res.version, unchanged: true });
    f.options.budget.allowAsyncJobs = true;
    const on = await f.project('s', 'tool.execute.after', off.res.version);
    expect(on.body).toMatchObject({ mode: 'delta', state: { async_jobs: ASYNC } });
    expect(Object.keys(on.body.state)).toEqual(['async_jobs']);
    const { async_jobs, ...rest } = hashes(on.res.version);
    expect(async_jobs).toMatch(/^[0-9a-f]{64}$/);
    expect(rest).toEqual(hashes(off.res.version));
  });

  it('the solver gets it in the full projection, not again in a delta, and again after a compaction', async () => {
    expect(MAX_WAIT_MS).toBe(ASYNC.max_wait_ms);
    const f = fixture({ budget: { allowAsyncJobs: true } });
    await f.start('s', SOLVER);
    const full = await f.project('s');
    expect(full.body).toMatchObject({ mode: 'full', state: { async_jobs: ASYNC } });
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic fact' });
    const delta = await f.project('s', 'tool.execute.after', full.res.version);
    expect(delta.body.mode).toBe('delta');
    expect(delta.text).toContain('synthetic fact');
    expect(delta.text).not.toContain('async_jobs');
    expect((await f.project('s', 'compacting', delta.res.version)).body).toMatchObject({ mode: 'full', state: { async_jobs: ASYNC } });
  });

  it('no other role gets it', async () => {
    const f = fixture({ budget: { allowAsyncJobs: true, allowParallelStaticAnalysis: true } });
    const version = await f.packageVersion();
    await f.start('a', ANALYST);
    f.plant('v', 'verifier', 'X', version);
    f.plant('r', 'recon');
    for (const sid of ['a', 'v', 'r', 'root']) for (const placement of ['chat.message', 'compacting']) {
      const { text } = await f.project(sid, placement);
      expect(text.length, `${sid} ${placement}`).toBeGreaterThan(0);
      expect(text, `${sid} ${placement}`).not.toContain('async_jobs');
    }
    // recon shares the solver's projection, so the same block is there without the field.
    expect((await f.project('r', 'compacting')).body.state).toHaveProperty('callback');
  });
});

describe('V14.1 challenge.assign names a Critic that ended without a note', () => {
  it('not without any Critic, not while the first one runs, and not once it wrote a note', async () => {
    const f = fixture();
    expect(await f.warnings()).toBeUndefined();
    await f.start('c1');
    expect(await f.warnings()).toBeUndefined();
    await f.note('c1');
    await f.finish('c1');
    expect(await f.warnings()).toBeUndefined();
  });

  it.each(['completed', 'error', 'cancelled'] as const)('a Critic that ended as %s without one: an audited warning, and the solver can still be dispatched', async end => {
    const f = fixture();
    await f.start('c1');
    if (end === 'cancelled') await f.exec('root', 'task.stop', { task_id: 'c1' }); else await f.finish('c1', end);
    expect(f.live('c1').state).toBe(end === 'error' ? 'failed' : end);
    expect(f.facts(f.live('c1'))).toMatchObject({ criticNotesWritten: 0 });
    expect(await f.warnings()).toEqual([zeroNote()]);
    expect((await f.start('s', SOLVER)).state).toBe('running');
  });

  it('does not need the workbook, and ignores a Critic of another run', async () => {
    const f = fixture({ workbook: false });
    await f.start('c1');
    await f.finish('c1');
    expect(await f.warnings()).toEqual([zeroNote()]);
    f.live('c1').run = 'other';
    expect(await f.warnings()).toBeUndefined();
  });

  it('stands beside the closure reminder, each on its own condition', async () => {
    const f = fixture();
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
    const f = fixture();
    await f.start('c1');
    await f.finish('c1');
    await f.start('c2');
    expect(await f.warnings()).toEqual([zeroNote()]);
    await f.note('c2');
    expect(f.live('c2').state).toBe('running');
    expect(await f.warnings()).toBeUndefined();
  });

  it('a Critic that failed to start has no session and counts as one without a note', async () => {
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture();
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
    const f = fixture({ budget: { solverClosureReserveMs: reserve } });
    await f.start('c1');
    await f.finish('c1');
    const clock = vi.spyOn(Date, 'now');
    const at = (remaining: number) => { clock.mockReturnValue(f.options.expiresAt - remaining); return f.warnings(); };
    expect(await at(reserve + 1)).toEqual([zeroNote()]);
    expect(await at(reserve)).toBeUndefined();
    expect(await at(reserve - 1)).toBeUndefined();
  });

  it('is for the domain-solver only', async () => {
    const f = fixture({ budget: { allowParallelStaticAnalysis: true } });
    const version = await f.packageVersion();
    await f.start('c1');
    await f.finish('c1');
    expect(await f.warnings()).toEqual([zeroNote()]);
    expect(await f.warnings(ANALYST)).toBeUndefined();
    expect(await f.warnings('verifier', { version })).toBeUndefined();
  });
});

// V16-1: the Coordinator's `parallel_static_analysis` line and the Solver's `async_jobs` line (their wording, `background=true`
// and the `wait_ms` range text) are no longer locked here. Host guarantees stay tested: the switches reach only their role in
// this file (intake / state projections, digests, versions) and `MAX_WAIT_MS` equals the projected `max_wait_ms`; job.run's
// `wait_ms` schema bounds are in v14-async-jobs-and-tail; native `subagent` always runs in the background (v15-opencode-v2-migration,
// `normalizeNativeToolArgs` refuses background=false; repeated below). Effective permissions of the named tools are checked below.
// Dispatch order in the first round and foreground use of a running handle are guidance: V16 P2 manual review and V16-4 observation.
describe('V14.1 role documents', () => {
  const doc = (role: string) => readFileSync(join(REPO, 'product/opencode/agents', `${role}.md`), 'utf8');

  it.each([['coordinator', 4_000], [SOLVER, 4_500]])('%s.md stays within %i bytes (V16-2)', (role, max) => {
    expect(Buffer.byteLength(doc(role as string), 'utf8')).toBeGreaterThan(0);
    expect(Buffer.byteLength(doc(role as string), 'utf8')).toBeLessThanOrEqual(max as number);
  });

  it('only the Coordinator may dispatch, and its native subagent dispatch always runs in the background', () => {
    const config = readProductConfig();
    expect(agentPermission(config, 'coordinator', 'subagent')).toBe('allow');
    for (const role of [SOLVER, CRITIC, ANALYST]) expect(agentPermission(config, role, 'subagent'), role).not.toBe('allow');
    expect(normalizeNativeToolArgs('subagent', { agent: ANALYST, background: true })).toMatchObject({ subagent_type: ANALYST, background: true });
    expect(() => normalizeNativeToolArgs('subagent', { agent: ANALYST, background: false })).toThrow(/subagent always runs in the background/);
  });

  it('the running-handle tools are the Solver\'s own: allowed to it, not to the Coordinator', () => {
    const config = readProductConfig();
    for (const tool of ['ctf_job_run', 'ctf_job_read', 'ctf_job_cancel']) {
      expect(agentPermission(config, SOLVER, tool), tool).toBe('allow');
      expect(agentPermission(config, 'coordinator', tool), tool).not.toBe('allow');
    }
  });
});
