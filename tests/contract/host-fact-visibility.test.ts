import {describe,expect,it,vi} from 'vitest';
import {join} from 'node:path';
import {LocalPassiveCallbackBackend} from '../../apps/launcher/src/callback-tools.js';
import {type RunBudget} from '../../apps/launcher/src/control-service.js';
import {DEFAULT_TIMEOUT_MS, MAX_BODY_PATH_BYTES, MAX_REQUEST_BODY, MAX_TIMEOUT_MS} from '../../apps/launcher/src/http-tools.js';
import {MAX_WAIT_MS} from '../../apps/launcher/src/job-tools.js';
import {createPluginHarness, mockDecisionFacts} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createSwitchFixture, createBoundHostFixture, type BoundHostOptions } from './helpers/native-dispatch-fixture.js';
import { messageOf, CONTEXT_HEADER as HEADER } from './helpers/control-service-harness.js';
import { bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges, storeIn } from './helpers/bound-service.js';
import { writeMethodSkillPair } from './helpers/skill-fixtures.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Host-fact visibility: the V12-3 intake/progress.read projections, the V14.1 switch projections (parallel_static_analysis,
// async_jobs) and the r34 job.run quota. Synthetic data only; no model, no container, no network. Each section keeps its own
// fixture: their bindings, run ids and redactions differ on purpose.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- V12-3 mechanical visibility

const HOST_SECRET = 'synthetic-v12-secret-0123456789';
/** Sessions are bound directly; each solver has one running execution. */
const hostFixture = (options: BoundHostOptions = {}) => createBoundHostFixture(temp, HOST_SECRET, options);

// ---------------------------------------------------------------- V12-3

describe('V12-3 mechanical visibility', () => {
  const mounts = [{ source: `/srv/host-only-a/${HOST_SECRET}`, target: '/opt/pre/a' }, { source: '/srv/host-only-b', target: '/opt/pre/b' }, { source: '/srv/host-only-c', target: '/opt/pre/a' }, { source: '/srv/host-only-d', target: `/opt/pre/${HOST_SECRET}` }];
  const TARGETS = ['/opt/pre/a', '/opt/pre/b', '/opt/pre/<redacted>'];

  it('intake carries the pacing limits and container mount targets only when in force, for the Coordinator only', async () => {
    const off = hostFixture();
    const plain = (await off.context('root')).value.intake;
    expect(Object.keys(plain)).toEqual(['deployment', 'callback', 'challenges']);
    const on = hostFixture({ budget: { allowHttpBodyPacing: true }, toolMounts: mounts });
    const { text, value } = await on.context('root');
    expect(value.intake).toMatchObject({ http_body_pacing: { enabled: true, max_duration_ms: 45_000, max_chunks: 60, max_timeout_ms: 60_000 }, prefetched_mounts: TARGETS });
    expect(value.intake.callback).toEqual(plain.callback);
    expect(text).not.toContain('host-only'); expect(text).not.toContain(HOST_SECRET);
    const critic = await on.context('critic');
    expect(critic.value).not.toHaveProperty('intake');
    for (const key of ['http_body_pacing', 'prefetched_mounts']) expect(critic.text).not.toContain(key);
    // The opt-in without the explicit mode is not advertised.
    expect((await hostFixture({ budget: { allowHttpBodyPacing: true }, deployment: null }).context('root')).value.intake).not.toHaveProperty('http_body_pacing');
  });

  it('bounds the mount list to 16 entries of 160 characters', async () => {
    const many = Array.from({ length: 20 }, (_, k) => ({ source: `/srv/host-only-${k}`, target: `/opt/pre/${k}/${'d'.repeat(300)}` }));
    const listed = (await hostFixture({ toolMounts: many }).call('root', 'progress.read')).prefetchedMounts as string[];
    expect(listed).toHaveLength(16);
    expect(listed.every(t => t.length === 160)).toBe(true);
  });

  it('progress.read reports the limits in force to the Coordinator and the Critic; callback keeps its shape', async () => {
    const limits = { defaultTimeoutMs: DEFAULT_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS, maxBodyBytes: MAX_REQUEST_BODY, maxBodyPathBytes: MAX_BODY_PATH_BYTES, batchMax: 8 };
    const off = await hostFixture().call('root', 'progress.read');
    expect(off.httpBounds).toEqual({ ...limits, bodyPacingEnabled: false });
    expect(off).not.toHaveProperty('prefetchedMounts');
    expect(off.callbackUsage).toEqual({ registeredByChallenge: {}, totalRegistered: 0 });
    const f = hostFixture({ budget: { allowHttpBodyPacing: true }, toolMounts: mounts });
    for (const session of ['root', 'critic']) {
      const read = await f.call(session, 'progress.read');
      expect(read.httpBounds).toEqual({ ...limits, bodyPacingEnabled: true, bodyPacingMaxDurationMs: 45_000, bodyPacingMaxChunks: 60 });
      expect(read.prefetchedMounts).toEqual(TARGETS);
      expect(read.callback).toEqual(off.callback);
      expect(JSON.stringify(read)).not.toContain('host-only');
    }
  });

  it('callbackUsage counts successful creations per host-bound challenge, across two challenges in parallel', async () => {
    const callback = { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' };
    const backend = new LocalPassiveCallbackBackend({ bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' });
    temp.register(async () => { await backend.closeAll(); });
    const f = hostFixture({ deployment: { mode: 'local-docker', callback }, callbackBackend: backend });
    const [x] = await Promise.all([f.call('solver-X', 'callback.create', { protocol: 'http' }), f.call('solver-Y', 'callback.create', { protocol: 'http' }), f.call('solver-X', 'callback.create', { protocol: 'tcp' })]);
    // Refused creations, other callback tools, and records without a host-bound challenge never count.
    expect(await messageOf(f.call('solver-Y', 'callback.create', { protocol: 'tcp', responses: ['eA=='] }))).toBe('denied: callback respond disabled');
    await f.call('solver-X', 'callback.poll', { channel: x.channel });
    const record = (sessionID: string, op: string, detail: unknown) => internalsOf(f.service).record(sessionID, op, true, undefined, detail);
    record('critic', 'tool.execute', { tool: 'callback.create', challengeId: 'X' });
    record('solver-Y', 'tool.before', { tool: 'callback.create' });
    expect((await f.call('critic', 'progress.read')).callbackUsage).toEqual({ registeredByChallenge: { X: 2, Y: 1 }, totalRegistered: 3 });
  });
});

// ---------------------------------------------------------------- V14.1 switch projections

const RUN = 'v14-1', SOLVER = 'domain-solver', ANALYST = 'static-analyst';

/** Native dispatch path throughout: the task call registers the execution, the child's first message binds it, a native notice ends it. */
function switchFixture({ budget = {} as Partial<RunBudget>, workbook = true, disabledRoles = undefined as string[] | undefined } = {}) {
  const f = createSwitchFixture(temp, { runId: RUN, budget, workbook, ...(disabledRoles ? { disabledRoles } : {}) });
  /** Declares once and clears again, so one test can ask repeatedly. */
  const warnings = async (role = SOLVER, extra: object = {}): Promise<string[] | undefined> => {
    const reply = await f.assign(role, extra);
    expect(reply.challenge).toBe('X');
    expect(internalsOf(f.c).declarationRecords.get('root')!.get(role as never)?.challenge).toBe('X');
    const audited = f.c.audit.filter(r => r.op === 'assign').at(-1)!.detail as { role: string; warnings?: string[] };
    expect(audited.role).toBe(role);
    expect(audited.warnings).toEqual(reply.warnings);
    expect('warnings' in reply).toBe('warnings' in audited);
    await f.exec('root', 'challenge.unassign', { role });
    return reply.warnings;
  };
  return { ...f, warnings };
}

describe('V14.1 intake.parallel_static_analysis', () => {
  it('is absent when off, and neither an explicit false nor a launch that disables the role changes the block or its digest', async () => {
    const f = switchFixture();
    const off = await f.project('root');
    expect(Object.keys(off.body.intake)).toEqual(['deployment', 'callback', 'challenges']);
    expect(off.text).not.toContain('parallel_static_analysis');
    const intakeHash = (g: ReturnType<typeof switchFixture>, version: string) => internalsOf(g.c).context.state.coordinatorBases.get('root')!.get(version)!.intakeHash as string;
    const hash = intakeHash(f, off.res.version);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    f.options.budget.allowParallelStaticAnalysis = false;
    expect((await f.project('root', 'tool.execute.after', off.res.version)).res).toEqual({ version: off.res.version, unchanged: true });
    for (const g of [switchFixture({ budget: { allowParallelStaticAnalysis: false } }), switchFixture({ budget: { allowParallelStaticAnalysis: true, staticAnalystMaxModelCalls: 5 }, disabledRoles: [ANALYST] })]) {
      const same = await g.project('root');
      expect(same.body.intake).toEqual(off.body.intake);
      expect(intakeHash(g, same.res.version)).toBe(hash);
    }
    const on = switchFixture({ budget: { allowParallelStaticAnalysis: true } });
    expect(intakeHash(on, (await on.project('root')).res.version)).not.toBe(hash);
  });

  it.each([[undefined, 12], [5, 5]])('with the switch on and staticAnalystMaxModelCalls=%s it states a limit of %i', async (configured, limit) => {
    const f = switchFixture({ budget: { allowParallelStaticAnalysis: true, ...(configured === undefined ? {} : { staticAnalystMaxModelCalls: configured }) } });
    const full = await f.project('root');
    expect(full.body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: limit });
    // Run-static: not repeated against a known base, complete again after a compaction.
    expect((await f.project('root', 'tool.execute.after', full.res.version)).res).toEqual({ version: full.res.version, unchanged: true });
    expect((await f.project('root', 'compacting', full.res.version)).body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: limit });
  });

  it('reaches the Coordinator with the workbook off too', async () => {
    const on = await switchFixture({ workbook: false, budget: { allowParallelStaticAnalysis: true } }).project('root');
    expect(on.body).not.toHaveProperty('workbook');
    expect(on.body.intake.parallel_static_analysis).toEqual({ enabled: true, max_model_calls: 12 });
    expect((await switchFixture({ workbook: false }).project('root')).body.intake).not.toHaveProperty('parallel_static_analysis');
  });

  it.each([true, false])('the recovery-critic still sees no intake (workbook=%s)', async workbook => {
    const f = switchFixture({ workbook, budget: { allowParallelStaticAnalysis: true, allowAsyncJobs: true } });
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
    const f = switchFixture();
    await f.start('s', SOLVER);
    const off = await f.project('s');
    expect(off.body.mode).toBe('full');
    expect(off.body.state).not.toHaveProperty('async_jobs');
    const hashes = (version: string) => internalsOf(f.c).context.state.contextBases.get('s')!.get(version)!.state as Record<string, string>;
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
    const f = switchFixture({ budget: { allowAsyncJobs: true } });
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
    const f = switchFixture({ budget: { allowAsyncJobs: true, allowParallelStaticAnalysis: true } });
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

// ---------------------------------------------------------------- r34 job.run quota visibility

// r34 (B-level observability): the run-wide job.run quota is visible in the child state budget, progress.read and hand-back decision facts when
// `budget.maxToolJobs` is configured, and progress.read carries the same per-challenge undelivered reference hint as challenge.assign.
// Synthetic skills, synthetic audit records, local no-op jobs and offline services only.

function quotaFixture({maxToolJobs = 3 as number | null, context = {} as Record<string, unknown>, ids = ['X', 'Y'] as readonly string[]} = {}) {
  const root = temp.tempDir('r34-');
  const skillRoot = join(root, 'skills');
  writeMethodSkillPair(skillRoot);
  const materials = materialsIn(root, 'workspace/materials');
  const store = storeIn(temp, root);
  const service = createStubService(root, {experienceStore: store, skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, ...(maxToolJobs === null ? {} : {maxToolJobs})},
    challenges: sharedChallenges(materials, ids)});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) bindWorking(service, `recon-${id}`, 'recon', id);
  const {call, next} = createToolCaller(service);
  const note = (challenge: string) => call(`recon-${challenge}`, 'recon.note', {slot: 'facts', text: `synthetic fact on ${challenge}`});
  const job = (challenge = 'X') => call(`recon-${challenge}`, 'job.run', {argv: [process.execPath, '-e', ''], timeout_ms: 5000});
  const budget = async (challenge = 'X') => {
    const text = (await service.handle(`recon-${challenge}`, 'context.prepare', {messageID: `p${next()}`, placement: 'chat.message'}) as any).text as string;
    expect(text.startsWith(HEADER)).toBe(true);
    return JSON.parse(text.slice(HEADER.length)).state.budget;
  };
  const progress = () => call('root', 'progress.read', {});
  const presentFiles = (challenge: string, ...files: string[]) => internalsOf(service).record(`recon-${challenge}`, 'context.presented', true, undefined,
    {challenge, delivery: 'model_request', skill_references: {count: files.length, files}});
  const facts = (challenge = 'X') => internalsOf(service).decisionFacts(internalsOf(service).executions.get(`ex-recon-${challenge}`) as never);
  return {service, call, note, job, budget, progress, presentFiles, facts};
}

describe('r34 P1: job.run quota visibility', () => {
  it('state.budget carries admitted/max/remaining jobs when maxToolJobs is set and follows job.run admissions', async () => {
    const {job, budget} = quotaFixture();
    expect(await budget()).toMatchObject({admitted_jobs: 0, max_tool_jobs: 3, remaining_jobs: 3});
    await job();
    expect(await budget()).toMatchObject({admitted_jobs: 1, max_tool_jobs: 3, remaining_jobs: 2});
    // Run-wide: another challenge's admission is counted too.
    await job('Y');
    expect(await budget('X')).toMatchObject({admitted_jobs: 2, remaining_jobs: 1});
    await job();
    expect(await budget()).toMatchObject({admitted_jobs: 3, remaining_jobs: 0});
    // Refusal semantics unchanged; a refused call does not consume and the count never goes negative.
    await expect(job()).rejects.toThrow(/job limit.*remainingJobs=0/);
    expect(await budget()).toMatchObject({admitted_jobs: 3, max_tool_jobs: 3, remaining_jobs: 0});
  });

  it('state.budget omits the job keys when maxToolJobs is unset', async () => {
    const {job, budget} = quotaFixture({maxToolJobs: null});
    await job();
    const b = await budget();
    expect(b).toHaveProperty('admitted_model_calls');
    for (const k of ['admitted_jobs', 'max_tool_jobs', 'remaining_jobs']) expect(b).not.toHaveProperty(k);
  });

  it('progress.read completion.budget carries admittedJobs/maxToolJobs/remainingJobs when set and omits them when unset', async () => {
    const set = quotaFixture();
    expect((await set.progress()).completion.budget).toMatchObject({admittedJobs: 0, maxToolJobs: 3, remainingJobs: 3});
    await set.job();
    expect((await set.progress()).completion.budget).toMatchObject({admittedJobs: 1, maxToolJobs: 3, remainingJobs: 2, maxModelCalls: 50});
    const unset = quotaFixture({maxToolJobs: null});
    await unset.job();
    const b = (await unset.progress()).completion.budget;
    expect(b).toHaveProperty('maxModelCalls', 50);
    for (const k of ['admittedJobs', 'maxToolJobs', 'remainingJobs']) expect(b).not.toHaveProperty(k);
  });

  it('decisionFacts carries remainingJobs when set and omits it when unset', async () => {
    const set = quotaFixture();
    expect(set.facts()).toMatchObject({remainingJobs: 3});
    await set.job(); await set.job('Y');
    expect(set.facts()).toMatchObject({remainingJobs: 1});
    await set.job();
    expect(set.facts()).toMatchObject({remainingJobs: 0});
    const unset = quotaFixture({maxToolJobs: null});
    await unset.job();
    expect(unset.facts()).not.toHaveProperty('remainingJobs');
    expect(Object.keys(unset.facts()).sort()).toEqual(['dispatches', 'packaged', 'remainingMs', 'turnMs']);
  });

  it('plugin decisionLine appends jobs_left=N only when remainingJobs is a number', async () => {
    const fact = {role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated'};
    const base = {remainingMs: 760000, turnMs: 785000, dispatches: {'domain-solver': 4}, packaged: false};
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×4, packaged=no';
    for (const [decisionFacts, expected] of [[{...base, remainingJobs: 7}, `${line}, jobs_left=7`], [{...base, remainingJobs: 0}, `${line}, jobs_left=0`], [base, line]] as const) {
      const mocked = mockDecisionFacts(fact, decisionFacts);
      try {
        const h = createPluginHarness();
        // The prompt hook appends each fact block after a blank line; the last block is this fact.
        const output = {parts: [{text: (await h.prompt({sessionID: 'root', messageID: 'notice', text: ''})).split('\n\n').at(-1)!}]};
        const text: string = output.parts[0]!.text;
        expect(text.endsWith('\n' + expected)).toBe(true);
        expect(text).not.toContain('remainingJobs');
        const after = await h.toolAfter({sessionID: 'root', tool: 'task', callID: 'call', output: 'native', metadata: {}});
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});
