import {describe,expect,it,vi} from 'vitest';
import {mkdirSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {LocalPassiveCallbackBackend} from '../../apps/launcher/src/callback-tools.js';
import {ExperienceStore, WORKBOOK_SLOTS} from '../../apps/launcher/src/experience-store.js';
import {ControlService, type RunBudget} from '../../apps/launcher/src/control-service.js';
import {DEFAULT_TIMEOUT_MS, MAX_BODY_PATH_BYTES, MAX_REQUEST_BODY, MAX_TIMEOUT_MS} from '../../apps/launcher/src/http-tools.js';
import {MAX_WAIT_MS} from '../../apps/launcher/src/job-tools.js';
import {coordinatorBase, coordinatorDelta, coordinatorView as coordinatorProjection, workbookView, CRITIC_MAX_CHARS, CRITIC_LINE, CRITIC_CLOSED_QUESTION_LINE, COORDINATOR_MAX_CHARS} from '../../apps/launcher/src/workbook.js';
import {createPluginHarness} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createSwitchFixture, createBoundHostFixture, type BoundHostOptions } from './helpers/native-dispatch-fixture.js';
import { messageOf } from './helpers/control-service-harness.js';
import { createWorkbookViewFixture, testedPremises as tested } from './helpers/workbook-view-fixture.js';
import { STOP_AND_REPORT_NOTICE } from '../../apps/launcher/src/run-lifecycle.js';
import { withoutStopNotice } from './helpers/stop-notice.js';

// Critic view and mechanical visibility (V17-P2): the r22 Recovery Critic view budget and entry-level delta rebuild, the r32 time
// reserve fact and Critic redirect reminder, the V12-3 intake/progress.read visibility, the V14.1 switch projections
// (parallel_static_analysis, async_jobs) and the r34 job.run quota. Synthetic data only; no model, no container, no network. Each
// section keeps its own fixture: their bindings, clocks, run ids and redactions differ on purpose.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- r32 time reserve and redirect reminder

// r32 design v2: the host time_reserve fact shared by solver closure, the Coordinator/Critic header and progress.read, and the
// non-blocking stop_and_report reminder for a Critic redirect with required_checks and no later domain-solver dispatch registration.
// Synthetic local data only; every assertion is about mechanical clock comparisons, identities, sequences and serialized sizes.
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-store-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const FULL = 480_000, SMALL = 120_000, MIN = 60_000;
const T0 = 1_900_000_000_000;
const RESERVE = {solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: SMALL};

interface Options {challenges?: string[]; budget?: Partial<RunBudget>; remainingMs?: number; running?: boolean; xTarget?: unknown; extra?: Record<string, unknown>}
function fixture({challenges = ['X', 'Y'], budget = {}, remainingMs = 30 * MIN, running = true, xTarget = null, extra = {}}: Options = {}) {
  let now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const root = temp.tempDir('r32-');
  for (const id of challenges) mkdirSync(join(root, `workspace/${id}/materials`), {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  temp.register(() => store.close());
  const agents = new Map<string, string>();
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: agents.get(sessionID)}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const expiresAt = T0 + remainingMs;
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3, ...budget}, redactions: [RUN_SECRET],
    challenges: challenges.map(id => ({id, title: null, target: (id === 'X' ? xTarget : null) as never, reachability: null, materials: [], materialsDir: join(root, `workspace/${id}/materials`)})), ...extra});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const c of challenges) for (const [sid, role] of [[`recon-${c}`, 'recon'], [`solver-${c}`, 'domain-solver']] as const) {
    service.bindings.set(sid, {sessionID: sid, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt, state: 'active', boundAt: T0, challengeId: c});
    if (running) (service as any).executions.set(`ex-${sid}`, {ref: `ex-${sid}`, childID: sid, role, state: 'running', run: 'A', parent: 'root', challengeId: c, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt, state: 'active', boundAt: T0});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const candidate = (c: string, text = `synthetic candidate ${SECRET} ${RUN_SECRET}`) => note(`solver-${c}`, {slot: 'candidate', text});
  const withdraw = (c: string, id: number) => note(`solver-${c}`, {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: id});
  const criticNote = (args: Record<string, unknown>) => call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic review', ...args});
  const stop = (args: Record<string, unknown> = {}) => withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args}));
  const read = () => call('root', 'progress.read', {});
  const remaining = (ms: number) => { now = expiresAt - ms; };
  const advance = (ms: number) => { now += ms; };
  const view = async (session = 'root') => {
    const projection = await service.handle(session, 'context.prepare', {placement: 'compacting'}) as any;
    expect(projection.text.startsWith(HEADER)).toBe(true);
    return JSON.parse(projection.text.slice(HEADER.length)).workbook;
  };
  const header = async (c: string, session = 'root') => (await view(session)).challenges.find((x: any) => x.challenge === c);
  const check = (session: string) => service.handle(session, 'tool.before', {tool: 'ctf_job_run', callID: `b${++n}`, args: {}}).then(() => 'allowed', (e: Error) => e.message);
  const closures = () => service.audit.filter(r => r.op === 'solver.closure');
  const fakePackages = (entries: Array<{run: string; challenge: string}>) => {
    const real = service.publicationSnapshot.bind(service);
    (service as any).publicationSnapshot = () => [...real(), ...entries.map((s, i) => ({ref: `pkg-${i}`, sha256: '0'.repeat(64), size: 1, source: {...s, kind: 'package', sessionID: 'eng', execution: null}}))];
  };
  /** Inserts a workbook row directly with an explicit update time, for dense fixtures and collapse ordering. */
  const rawEntry = (challenge: string, entry: unknown, role: string, updatedAt: number) => {
    const sequence = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', challenge) as any).n);
    store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
      .run(`raw-${challenge}-${sequence}`, 'A', challenge, `raw-${role}`, role, sequence, JSON.stringify(entry), updatedAt, updatedAt);
  };
  // Dispatch helpers (M2 fixture shape): declare, register through the native task hook, then bind the child.
  const register = async (sid: string, challenge: string) => {
    agents.set(sid, 'domain-solver');
    await call('root', 'challenge.assign', {role: 'domain-solver', challenge});
    const callID = `t${++n}`;
    await service.handle('root', 'tool.before', {tool: 'task', callID, args: {subagent_type: 'domain-solver', background: true}});
    return async () => {
      await service.handle('root', 'tool.after', {tool: 'task', callID, metadata: {sessionId: sid}, output: 'running'});
      await service.handle(sid, 'chat.message', {agent: 'domain-solver'});
    };
  };
  const settle = (sid: string) => { for (const e of (service as any).executions.values()) if (e.childID === sid) e.state = 'completed'; };
  const dispatch = async (sid: string, challenge: string) => { await (await register(sid, challenge))(); settle(sid); };
  const resume = (sid: string) => service.handle('root', 'tool.before', {tool: 'task', callID: `r${++n}`, args: {subagent_type: 'domain-solver', task_id: sid, background: true}}) as Promise<any>;
  return {root, store, service, expiresAt, call, note, candidate, withdraw, criticNote, stop, read, remaining, advance, view, header, check, closures, fakePackages, rawEntry, register, dispatch, settle, resume,
    get now() { return now; }};
}

/** Rebuilds a Coordinator/Critic view from a visible base and an entry-level delta (same shape as the r22 rebuild), normalized for comparison. */
function rebuild(base: any, delta: any) {
  const removed = new Set<number>(delta.removed), headers = new Map<string, any>((delta.challenges ?? []).map((h: any) => [h.challenge, h]));
  const gone = new Set<string>(delta.removed_challenges ?? []);
  const names = [...base.challenges.map((c: any) => c.challenge), ...[...headers.keys()].filter(k => !base.challenges.some((c: any) => c.challenge === k))].filter(k => !gone.has(k));
  const challenges = names.map(name => {
    const old = base.challenges.find((c: any) => c.challenge === name) ?? {challenge: name};
    const {slots: oldSlots, ...oldHeader} = old;
    const header = headers.get(name) ?? oldHeader;
    if (header.collapsed) return header;
    const slots = Object.fromEntries(WORKBOOK_SLOTS.map(slot => {
      const kept = (oldSlots?.[slot] ?? []).filter((e: any) => !removed.has(e.id));
      for (const {challenge, slot: s, ...e} of delta.upserted) if (challenge === name && s === slot) { const i = kept.findIndex((k: any) => k.id === e.id); if (i >= 0) kept[i] = e; else kept.push(e); }
      return [slot, kept];
    }));
    return {...header, slots};
  });
  return normalize({guidance: base.guidance, remaining_min: 'remaining_min' in delta ? delta.remaining_min : base.remaining_min, challenges, coverage: delta.coverage ?? base.coverage});
}
const normalize = (v: any) => ({guidance: v.guidance, remaining_min: v.remaining_min, coverage: v.coverage,
  challenges: [...v.challenges].sort((a: any, b: any) => a.challenge.localeCompare(b.challenge))
    .map((c: any) => c.slots ? {...c, slots: Object.fromEntries(Object.entries(c.slots).map(([k, l]: [string, any]) => [k, [...l].sort((a, b) => a.id - b.id)]))} : c)});

/** Tracks one session's visible projection through deltas and checks every rebuild against the full view and the role cap. */
function tracker(f: ReturnType<typeof fixture>, session: string, cap: number) {
  let visible: string | undefined, rebuilt: any, step = 0;
  const parse = (text: string) => JSON.parse(text.slice(HEADER.length));
  return {
    async sync() {
      const res = await f.service.handle(session, 'context.prepare', visible ? {placement: 'tool.execute.after', callID: `${session}-d${++step}`, visibleVersion: visible} : {placement: 'chat.message', messageID: `${session}-u${++step}`}) as any;
      let delta: any = null;
      if (!res.unchanged) {
        const payload = parse(res.text);
        if (payload.mode === 'delta') { delta = payload.workbook ?? null; if (delta) rebuilt = rebuild(rebuilt, delta); }
        else rebuilt = normalize(payload.workbook);
        visible = res.version;
      }
      const full = await f.view(session);
      expect(rebuilt).toEqual(normalize(full));
      expect(JSON.stringify(full).length).toBeLessThanOrEqual(cap);
      expect(full.coverage.max_chars).toBe(cap);
      expect(full.coverage).not.toHaveProperty('capacity_shortfall');
      return {full, delta, mode: res.unchanged ? 'unchanged' : parse(res.text).mode};
    },
  };
}

const hostReserve = (active: boolean, mode: 'full' | 'no_candidate', min: number) =>
  ({active, mode, effective_reserve_ms: mode === 'full' ? FULL : SMALL, full_reserve_ms: FULL, no_candidate_reserve_ms: SMALL, remaining_before_reserve_min: min});
const readReserve = (active: boolean, mode: 'full' | 'no_candidate', remainingMs: number) => {
  const effective = mode === 'full' ? FULL : SMALL;
  return {active, mode, effectiveReserveMs: effective, fullReserveMs: FULL, noCandidateReserveMs: SMALL, remainingMs, remainingBeforeReserveMs: Math.max(0, remainingMs - effective)};
};

describe('r32 §2.1: one time_reserve fact, instantaneous header vs one-way solver closure', () => {
  it('without solverClosureReserveMs the header and progress.read state an unconfigured, inactive reserve (V21 §5)', async () => {
    const f = fixture();
    await f.note('recon-X', {slot: 'facts', text: 'synthetic fact'});
    for (const session of ['root', 'critic']) expect((await f.header('X', session)).time_reserve).toEqual({configured: false, active: false});
    const read = await f.read();
    expect(read.timeReserve).toEqual({configured: false, active: false});
    expect(read).toHaveProperty('completion');
    expect(read).toHaveProperty('callback');
  });

  it('no_candidate/full switching, withdrawal falls back to no_candidate and active=false, while the entered solver closure stays one-way', async () => {
    const f = fixture({budget: RESERVE});
    await f.note('recon-X', {slot: 'facts', text: 'synthetic fact'});
    f.remaining(16 * MIN);
    for (const session of ['root', 'critic']) expect((await f.header('X', session)).time_reserve).toEqual(hostReserve(false, 'no_candidate', 14));
    expect((await f.read()).timeReserve.X).toEqual(readReserve(false, 'no_candidate', 16 * MIN));

    f.remaining(5 * MIN);
    expect((await f.header('X')).time_reserve).toEqual(hostReserve(false, 'no_candidate', 3));
    expect(await f.check('solver-X')).toBe('allowed');
    expect(f.closures()).toHaveLength(0);

    const cand = await f.candidate('X');
    expect((await f.header('X')).time_reserve).toEqual(hostReserve(true, 'full', 0));
    expect((await f.read()).timeReserve.X).toEqual(readReserve(true, 'full', 5 * MIN));
    expect(await f.check('solver-X')).toMatch('solver closure');
    expect(f.closures()).toHaveLength(1);
    // The closure event and the shared fact use the same numbers.
    expect(f.closures()[0]!.detail).toMatchObject({trigger: 'time_reserve', remainingMs: 5 * MIN, reserveMs: FULL, challengeId: 'X', execution: 'ex-solver-X'});

    await f.withdraw('X', cand.id);
    for (const session of ['root', 'critic']) expect((await f.header('X', session)).time_reserve).toEqual(hostReserve(false, 'no_candidate', 3));
    expect((await f.read()).timeReserve.X).toEqual(readReserve(false, 'no_candidate', 5 * MIN));
    // The running execution keeps its closure; nothing new is recorded.
    expect(await f.check('solver-X')).toMatch('solver closure');
    expect((f.service as any).solverClosures.get('ex-solver-X').state).toBe('closure');
    expect(f.closures()).toHaveLength(1);
  });

  it('a package published in this run keeps mode=full after the candidate is withdrawn', async () => {
    const f = fixture({budget: RESERVE});
    f.remaining(5 * MIN);
    const cand = await f.candidate('X');
    f.fakePackages([{run: 'A', challenge: 'X'}]);
    await f.withdraw('X', cand.id);
    expect((await f.header('X')).time_reserve).toEqual(hostReserve(true, 'full', 0));
    expect((await f.read()).timeReserve.X).toEqual(readReserve(true, 'full', 5 * MIN));
    // X's package never changes Y's reserve.
    expect((await f.read()).timeReserve.Y).toEqual(readReserve(false, 'no_candidate', 5 * MIN));
  });

  it('the boundary remainingMs === effectiveReserveMs is active, one millisecond more is not', async () => {
    const f = fixture({budget: RESERVE});
    await f.note('recon-X', {slot: 'facts', text: 'synthetic fact'});
    f.remaining(SMALL + 1);
    expect((await f.header('X')).time_reserve).toEqual(hostReserve(false, 'no_candidate', 0));
    expect((await f.read()).timeReserve.X).toEqual({...readReserve(false, 'no_candidate', SMALL + 1), remainingBeforeReserveMs: 1});
    expect(await f.check('solver-X')).toBe('allowed');
    f.remaining(SMALL);
    expect((await f.header('X')).time_reserve).toEqual(hostReserve(true, 'no_candidate', 0));
    const at = (await f.read()).timeReserve.X;
    expect(at).toEqual(readReserve(true, 'no_candidate', SMALL));
    expect(at.remainingMs).toBe(at.effectiveReserveMs);
    expect(await f.check('solver-X')).toMatch('solver closure');
    expect(f.closures()[0]!.detail).toMatchObject({remainingMs: SMALL, reserveMs: SMALL});
  });
});

describe('r32 §2.2: dense two-challenge capacity, collapse/expand and delta rebuild for both roles', () => {
  it('Coordinator <= 8000 and Recovery Critic <= 12000 through full view, candidate switch, collapse and re-expansion; deltas rebuild every full view', async () => {
    const f = fixture({budget: RESERVE, remainingMs: 16 * MIN});
    const dense = (c: string, at: number, facts: number) => {
      for (let i = 0; i < 6; i++) f.rawEntry(c, {kind: 'decision', slot: 'questions', text: `open question ${i} `.padEnd(300, 'q')}, 'recon', at);
      for (let i = 0; i < 6; i++) f.rawEntry(c, {kind: 'decision', slot: 'hypotheses', status: 'open', text: `open hypothesis ${i} `.padEnd(300, 'h'), scope: 's'.repeat(160), test: 't'.repeat(200)}, 'domain-solver', at);
      for (let i = 0; i < facts; i++) f.rawEntry(c, {kind: 'decision', slot: 'facts', text: `fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160)}, 'recon', at);
      for (let i = 0; i < 6; i++) f.rawEntry(c, {kind: 'decision', slot: 'refuted', text: `route ${i} `.padEnd(300, 'r'), scope: 's'.repeat(160)}, 'domain-solver', at);
    };
    dense('X', T0 - 20_000, 4);
    dense('Y', T0 - 10_000, 4);
    const roles = [tracker(f, 'root', 8000), tracker(f, 'critic', 12000)] as const;
    const headers = (full: any) => Object.fromEntries(full.challenges.map((c: any) => [c.challenge, c]));

    // Initial full projection: both challenges open with their time_reserve header.
    for (const t of roles) {
      const {full, mode} = await t.sync();
      expect(mode).toBe('full');
      expect(full.coverage.collapsed).toEqual([]);
      expect(headers(full).X.time_reserve).toEqual(hostReserve(false, 'no_candidate', 14));
      expect(headers(full).Y.time_reserve).toEqual(hostReserve(false, 'no_candidate', 14));
    }

    // A candidate on X switches X's header to the full reserve; the delta carries the changed header.
    const cand = await f.candidate('X');
    for (const t of roles) {
      const {full, delta} = await t.sync();
      expect(headers(full).X.time_reserve).toEqual(hostReserve(false, 'full', 8));
      expect(delta.challenges.find((h: any) => h.challenge === 'X').time_reserve).toEqual(hostReserve(false, 'full', 8));
    }
    await f.withdraw('X', cand.id);
    for (const t of roles) expect(headers((await t.sync()).full).X.time_reserve).toEqual(hostReserve(false, 'no_candidate', 14));

    // Pressure on the newer Y collapses the older X: its header keeps only counts, progress.read still reports both challenges.
    f.advance(1000);
    for (let i = 0; i < 160; i++) f.rawEntry('Y', {kind: 'decision', slot: 'facts', text: `pressure fact ${i} `.padEnd(300, 'p'), scope: 's'.repeat(160)}, 'recon', f.now);
    for (const t of roles) {
      const {full} = await t.sync();
      expect(full.coverage.collapsed).toEqual(['X']);
      expect(Object.keys(headers(full).X).sort()).toEqual(['active', 'challenge', 'collapsed']);
      expect(headers(full).X).not.toHaveProperty('time_reserve');
      expect(headers(full).Y.time_reserve).toEqual(hostReserve(false, 'no_candidate', 13));
    }
    expect((await f.read()).timeReserve).toEqual({X: readReserve(false, 'no_candidate', 16 * MIN - 1000), Y: readReserve(false, 'no_candidate', 16 * MIN - 1000)});

    // A newer X write re-expands X (Y collapses instead) and time_reserve returns to X's header.
    f.advance(1000);
    await f.candidate('X');
    for (const t of roles) {
      const {full} = await t.sync();
      expect(full.coverage.collapsed).toEqual(['Y']);
      expect(headers(full).X.time_reserve).toEqual(hostReserve(false, 'full', 7));
      expect(headers(full).Y).not.toHaveProperty('time_reserve');
    }
  });

  it('a non-whole-minute reserve (90_000 ms): remaining_min and remaining_before_reserve_min cross minutes at different instants and both deltas rebuild', async () => {
    const f = fixture({budget: {solverClosureReserveMs: 90_000}, remainingMs: 610_000});
    await f.note('recon-X', {slot: 'facts', text: 'synthetic fact'});
    await f.note('recon-Y', {slot: 'facts', text: 'synthetic fact'});
    const exact = (min: number) => ({active: false, mode: 'full', effective_reserve_ms: 90_000, full_reserve_ms: 90_000, remaining_before_reserve_min: min});
    for (const [session, cap] of [['root', 8000], ['critic', 12000]] as const) {
      f.remaining(610_000);
      const t = tracker(f, session, cap);
      let {full} = await t.sync();
      expect(full.remaining_min).toBe(10);
      expect(full.challenges.map((c: any) => c.time_reserve)).toEqual([exact(8), exact(8)]);
      // 590_000 ms: remaining_min crosses to 9, the reserve header stays at 8.
      f.remaining(590_000);
      let delta: any;
      ({full, delta} = await t.sync());
      expect(full.remaining_min).toBe(9);
      expect(delta.remaining_min).toBe(9);
      expect(delta).not.toHaveProperty('challenges');
      // 569_000 ms: remaining_min stays 9, the reserve header crosses to 7.
      f.remaining(569_000);
      ({full, delta} = await t.sync());
      expect(full.challenges.map((c: any) => c.time_reserve)).toEqual([exact(7), exact(7)]);
      expect(delta).not.toHaveProperty('remaining_min');
      expect(delta.challenges.map((h: any) => h.time_reserve)).toEqual([exact(7), exact(7)]);
    }
    expect((await f.read()).timeReserve.X).toEqual({active: false, mode: 'full', effectiveReserveMs: 90_000, fullReserveMs: 90_000, remainingMs: 569_000, remainingBeforeReserveMs: 479_000});
  });
});

describe('r32 §2.3: progress.read timeReserve', () => {
  it('computes each challenge independently, carries no candidate text or secret, and keeps the existing keys', async () => {
    const f = fixture({budget: RESERVE, remainingMs: 6 * MIN});
    await f.candidate('X');
    const read = await f.read();
    expect(read.timeReserve).toEqual({X: readReserve(true, 'full', 6 * MIN), Y: readReserve(false, 'no_candidate', 6 * MIN)});
    expect(Object.keys(read.timeReserve)).toEqual(['X', 'Y']);
    for (const value of Object.values(read.timeReserve) as any[]) for (const v of Object.values(value)) expect(['boolean', 'number', 'string'].includes(typeof v)).toBe(true);
    const serialized = JSON.stringify(read.timeReserve);
    for (const leak of ['synthetic candidate', SECRET, RUN_SECRET]) expect(serialized).not.toContain(leak);
    expect(JSON.stringify(read)).not.toContain(SECRET);
    expect(JSON.stringify(read)).not.toContain(RUN_SECRET);
    expect(read).toHaveProperty('completion.challenges');
    expect(read).toHaveProperty('completion.budget.deadline', f.expiresAt);
    expect(read).toHaveProperty('callback');
  });

  it('a single configured reserve has no noCandidateReserveMs; a closed workbook keeps mode=full', async () => {
    const single = fixture({budget: {solverClosureReserveMs: FULL}, remainingMs: 10 * MIN});
    expect((await single.read()).timeReserve.Y).toEqual({active: false, mode: 'full', effectiveReserveMs: FULL, fullReserveMs: FULL, remainingMs: 10 * MIN, remainingBeforeReserveMs: 2 * MIN});
    const off = fixture({budget: RESERVE, remainingMs: 5 * MIN});
    (off.service as any).options.context = {workbook: false};
    expect((await off.read()).timeReserve).toEqual({X: readReserve(true, 'full', 5 * MIN), Y: readReserve(true, 'full', 5 * MIN)});
    // The closed workbook sends no workbook projection; progress.read is where the reserve stays visible.
    const projection = await off.service.handle('root', 'context.prepare', {placement: 'compacting'}) as any;
    expect(projection.text === undefined || !('workbook' in JSON.parse(projection.text.slice(HEADER.length)))).toBe(true);
  });
});

describe('r32 §2.4: Critic redirect with required_checks and no later domain-solver dispatch registration', () => {
  const lastCriticSeq = (f: ReturnType<typeof fixture>) => f.service.audit.filter(r => r.op === 'progress.note' && r.allow && r.role === 'recovery-critic').at(-1)!.seq;
  const message = (c: string, seq: number, checks: number, reserve = '') =>
    `${c}: latest recovery-critic note (seq ${seq}) recommended redirect (${checks} required_checks) with no later domain-solver dispatch registered for this challenge${reserve} — review redirect or set skip_review_reason`;

  it('warns with host facts and the time_reserve fact, is audited, survives a Coordinator redirect note and a resume, and clears on dispatch.register', async () => {
    const f = fixture({budget: RESERVE, remainingMs: 16 * MIN, running: false});
    await f.dispatch('old-x', 'X');
    await f.criticNote({challenge: 'X', required_checks: ['check the scope', 'check the layer']});
    const seq = lastCriticSeq(f);
    const expected = message('X', seq, 2, ' (time_reserve active=false, effective_reserve_ms=120000, remaining_before_reserve_min=14)');
    const warned = await f.stop({challenge: 'X'});
    expect(warned.warnings).toEqual([expected]);
    const audited = f.service.audit.filter(r => r.op === 'progress.note' && r.role === 'coordinator').at(-1)!;
    expect((audited.detail as any).warnings).toEqual([expected, STOP_AND_REPORT_NOTICE]);
    // Resuming the older session is not a new registration.
    expect(await f.resume('old-x')).toMatchObject({allowed: true});
    expect(f.service.audit.some(r => r.op === 'dispatch.resume' && r.seq > seq)).toBe(true);
    f.settle('old-x');
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([expected]);
    // Writing the Coordinator redirect note alone does not either.
    await f.call('root', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'adopt', challenge: 'X', required_checks: ['check the scope']});
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([expected]);
    // A domain-solver registration for Y does not clear X.
    await f.dispatch('fresh-y', 'Y');
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([expected]);
    expect(await f.stop({challenge: 'X', skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    await f.register('fresh-x', 'X');
    expect(f.service.audit.some(r => r.op === 'dispatch.register' && (r.detail as any).challengeId === 'X' && r.seq > seq)).toBe(true);
    expect(await f.stop({challenge: 'X'})).not.toHaveProperty('warnings');
  });

  it('without a configured reserve the reminder carries no time_reserve fact', async () => {
    const f = fixture({running: false});
    await f.criticNote({challenge: 'X', required_checks: ['check the scope']});
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([message('X', lastCriticSeq(f), 1)]);
  });

  it('multi-challenge: an unnamed legacy Critic note neither warns for X or Y nor hides an earlier named X redirect; single-challenge attributes it', async () => {
    const f = fixture({budget: RESERVE, remainingMs: 16 * MIN, running: false});
    await f.criticNote({required_checks: ['legacy check']});
    expect(await f.stop()).not.toHaveProperty('warnings');
    await f.criticNote({challenge: 'X', required_checks: ['check the scope']});
    const named = lastCriticSeq(f);
    await f.criticNote({required_checks: ['legacy check']});
    await f.criticNote({route: 'continue'});
    const warned = await f.stop();
    expect(warned.warnings).toEqual([message('X', named, 1, ' (time_reserve active=false, effective_reserve_ms=120000, remaining_before_reserve_min=14)')]);
    expect(warned.warnings.join(' ')).not.toContain('Y:');

    const single = fixture({challenges: ['X'], running: false});
    await single.criticNote({required_checks: ['check the scope', 'check the layer', 'check the filter']});
    expect((await single.stop()).warnings).toEqual([message('X', lastCriticSeq(single), 3)]);
    expect((await single.stop({challenge: 'X'})).warnings).toEqual([message('X', lastCriticSeq(single), 3)]);
  });

  it('a later attributed Critic note that continues, stops or redirects without required_checks clears it; other challenges stay untouched', async () => {
    const f = fixture({running: false});
    await f.criticNote({challenge: 'X', required_checks: ['check the scope']});
    await f.criticNote({challenge: 'Y', required_checks: ['check the scope on Y']});
    const ySeq = lastCriticSeq(f);
    expect((await f.stop()).warnings).toHaveLength(2);
    for (const route of ['continue', 'stop_and_report', 'redirect']) {
      await f.criticNote({challenge: 'X', required_checks: ['check the scope']});
      expect((await f.stop({challenge: 'X'})).warnings).toHaveLength(1);
      await f.criticNote({challenge: 'X', route});
      expect(await f.stop({challenge: 'X'})).not.toHaveProperty('warnings');
    }
    expect((await f.stop()).warnings).toEqual([message('Y', ySeq, 1)]);
  });

  it('a normal stop without an open Critic redirect gets no time reminder even when time_reserve is not active', async () => {
    const f = fixture({budget: RESERVE, remainingMs: 25 * MIN, running: false});
    expect((await f.read()).timeReserve.X.active).toBe(false);
    expect(await f.stop()).not.toHaveProperty('warnings');
    expect(await f.stop({challenge: 'X'})).not.toHaveProperty('warnings');
    await f.criticNote({challenge: 'X', route: 'stop_and_report'});
    expect(await f.stop({challenge: 'X'})).not.toHaveProperty('warnings');
  });

  it('an active target_unreachable fact suppresses the reminder for that challenge, not the proposed-candidate warning', async () => {
    let clock = 1_700_000_000_000;
    const f = fixture({running: false, budget: {targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1}, xTarget: {protocol: 'http', url: 'http://127.0.0.1:9', host: '127.0.0.1', port: 9},
      extra: {targetClock: () => clock, targetProbe: async () => ({reachable: false, error: 'ECONNREFUSED'})}});
    await f.criticNote({challenge: 'X', required_checks: ['check the scope']});
    const cand = await f.candidate('X');
    const seq = lastCriticSeq(f);
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([message('X', seq, 1), expect.stringContaining(`X: proposed candidates [${cand.id}]`)]);
    const refused = {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-X'};
    (f.service as any).reachability.refused('X', refused); clock += 10; (f.service as any).reachability.refused('X', refused);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(f.service.targetUnreachableSnapshot().X?.active).toBe(true);
    expect((await f.stop({challenge: 'X'})).warnings).toEqual([expect.stringContaining(`X: proposed candidates [${cand.id}]`)]);
  });
});

// ---------------------------------------------------------------- r22 §2.2 Critic view budget and delta rebuild

const VIEW_OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cp = (s: string) => Array.from(s).length;
/** Rebuilds a Coordinator/Critic view from a visible base and an entry-level delta, normalized for comparison (slot lists ordered by id). */
function rebuildView(base: any, delta: any) {
  const removed = new Set<number>(delta.removed), headers = new Map<string, any>((delta.challenges ?? []).map((h: any) => [h.challenge, h]));
  const gone = new Set<string>(delta.removed_challenges ?? []);
  const names = [...base.challenges.map((c: any) => c.challenge), ...[...headers.keys()].filter(k => !base.challenges.some((c: any) => c.challenge === k))].filter(k => !gone.has(k));
  const challenges = names.map(name => {
    const old = base.challenges.find((c: any) => c.challenge === name) ?? {challenge: name};
    const {slots: oldSlots, ...oldHeader} = old;
    const header = headers.get(name) ?? oldHeader;
    if (header.collapsed) return header;
    const slots = Object.fromEntries(WORKBOOK_SLOTS.map(slot => {
      const kept = (oldSlots?.[slot] ?? []).filter((e: any) => !removed.has(e.id));
      for (const {challenge, slot: s, ...e} of delta.upserted) if (challenge === name && s === slot) { const i = kept.findIndex((k: any) => k.id === e.id); if (i >= 0) kept[i] = e; else kept.push(e); }
      return [slot, kept];
    }));
    return {...header, slots};
  });
  return normalizeView({remaining_min: 'remaining_min' in delta ? delta.remaining_min : base.remaining_min, challenges, coverage: delta.coverage ?? base.coverage});
}
const normalizeView = (v: any) => ({remaining_min: v.remaining_min, coverage: v.coverage,
  challenges: v.challenges.map((c: any) => c.slots ? {...c, slots: Object.fromEntries(Object.entries(c.slots).map(([k, l]: [string, any]) => [k, [...l].sort((a, b) => a.id - b.id)]))} : c)});

describe('r22 §2.2: Critic view budget', () => {
  it('a single challenge within the slot caps needs no short row: 14 facts of 280, 3 scoped refutations and 6 closures of 180 stay whole', async () => {
    const {note, publishFile, close, views} = createWorkbookViewFixture(temp);
    expect([CRITIC_MAX_CHARS, CRITIC_LINE, CRITIC_CLOSED_QUESTION_LINE, COORDINATOR_MAX_CHARS]).toEqual([12000, 300, 200, 8000]);
    await note('recon', VIEW_OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    const facts: Array<[number, string]> = [];
    for (let i = 0; i < 14; i++) { const text = `fact ${i} `.padEnd(280, 'f'); facts.push([(await note('recon', {slot: 'facts', text, evidence_refs: [ref]})).id, text]); }
    const refuted: number[] = [];
    for (let i = 0; i < 3; i++) refuted.push((await note('solver-x', {slot: 'refuted', text: `route ${i} `.padEnd(160, 'r'), scope: `tested layer ${i} `.padEnd(120, 's'), evidence_refs: [ref], premises: tested(ref, i)})).id);
    const closures: Array<[number, string]> = [];
    for (let i = 0; i < 6; i++) { const text = `closure ${i} `.padEnd(180, 'c'); closures.push([await close('recon', text, i), text]); }

    const p = views('recovery-critic', ['X']) as any, x = p.view.challenges[0];
    console.log(`[single-challenge within caps] critic workbook chars=${p.chars} (short=${p.view.coverage.short_ids.length} omitted=${p.view.coverage.omitted_ids.length} truncated=${p.view.coverage.truncated_ids.length})`);
    expect(p.chars).toBeLessThanOrEqual(12000);
    expect(p.view.coverage.max_chars).toBe(12000);
    expect(p.view.coverage.short_ids).toEqual([]);
    expect(p.view.coverage.truncated_ids).toEqual([]);
    expect(p.view.coverage.omitted_ids).toEqual([]);
    for (const [id, text] of facts) expect(x.slots.facts.find((e: any) => e.id === id).text).toBe(text);
    for (const id of refuted) expect(x.slots.refuted.find((e: any) => e.id === id)).toMatchObject({scope: expect.any(String), tested_premises: [expect.objectContaining({statement: expect.any(String)})]});
    expect(x.closed_questions.map((q: any) => [q.id, q.text])).toEqual(closures);
    // The Coordinator keeps its own budget and line on the same rows.
    const c = views('coordinator', ['X']) as any;
    expect(c.view.coverage.max_chars).toBe(8000);
    expect(c.chars).toBeLessThanOrEqual(8000);
    for (const [id] of facts) expect(cp(c.view.challenges[0].slots.facts.find((e: any) => e.id === id).text)).toBe(120);
  });

  it('an explicit maxChars still wins over the role default', async () => {
    const {note, views} = createWorkbookViewFixture(temp);
    await note('recon', VIEW_OPEN_QUESTION);
    for (let i = 0; i < 6; i++) await note('recon', {slot: 'facts', text: `fact ${i} `.padEnd(280, 'f')});
    const p = views('recovery-critic', ['X'], 1500) as any;
    expect(p.view.coverage.max_chars).toBe(1500);
    expect(p.chars).toBeLessThanOrEqual(1500);
    expect(p.view.coverage.short_ids.length).toBeGreaterThan(0);
  });

  it('Critic short rows keep an 80-code-point one-line prefix, truncated, has_test and scope_truncated; a candidate never carries text in full rows, short rows or deltas', async () => {
    const {note, publishFile, views} = createWorkbookViewFixture(temp);
    const original = new Map<number, string>();
    const put = async (session: string, args: Record<string, any>) => { const r = await note(session, args); original.set(r.id, args.text); return r.id as number; };
    await put('recon', VIEW_OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    // Line separators in the oldest fact: short rows are one line.
    await put('recon', {slot: 'facts', text: 'first line of a fact\nsecond line third line '.padEnd(200, 'f'), scope: 'tested layer of the first fact', evidence_refs: [ref]});
    for (let i = 0; i < 21; i++) await put('recon', {slot: 'facts', text: `fact ${i} `.padEnd(280, 'f'), scope: `layer ${i} `.padEnd(140, 's'), evidence_refs: [ref]});
    for (let i = 0; i < 22; i++) await put('solver-x', {slot: 'refuted', text: `route ${i} `.padEnd(200, 'r'), scope: `filter ${i} `.padEnd(140, 's'), evidence_refs: [ref], premises: tested(ref, i)});
    for (let i = 0; i < 10; i++) await put('solver-x', {slot: 'hypotheses', status: 'open', text: `hypothesis ${i} `.padEnd(200, 'h'), test: `if true see A${i}; if false see B${i}`, evidence_refs: [ref]});
    const CANDIDATE = 'synthetic candidate body that must never be presented';
    const candidates: number[] = [];
    for (let i = 0; i < 4; i++) candidates.push(await put('solver-x', {slot: 'candidate', text: `${CANDIDATE} ${i}`, evidence_refs: [ref]}));

    const p = views('recovery-critic', ['X']) as any, x = p.view.challenges[0], short = new Set<number>(p.view.coverage.short_ids);
    console.log(`[critic short rows] critic workbook chars=${p.chars} (short=${short.size} omitted=${p.view.coverage.omitted_ids.length})`);
    expect(p.chars).toBeLessThanOrEqual(12000);
    expect(p.view.coverage).not.toHaveProperty('capacity_shortfall');
    // The slot caps alone (facts 20, refuted 20, hypotheses 8, candidate 3) put the oldest entries of each slot in short rows.
    expect(short.has(candidates[0]!)).toBe(true);
    const checked = {facts: 0, refuted: 0, hypotheses: 0};
    for (const [slot, list] of Object.entries(x.slots) as [string, any[]][]) for (const e of list) {
      if (slot === 'candidate') { expect(e).not.toHaveProperty('text'); expect(e).not.toHaveProperty('truncated'); continue; }
      if (!short.has(e.id)) continue;
      checked[slot as keyof typeof checked]++;
      const one = original.get(e.id)!.replace(/[\r\n\u2028\u2029]/g, '');
      expect(e.truncated).toBe(true);
      expect(cp(e.text)).toBeLessThanOrEqual(80);
      expect(e.text).toBe(cp(one) > 80 ? Array.from(one).slice(0, 79).join('') + '…' : one);
      expect(e).not.toHaveProperty('scope');
      expect(e).not.toHaveProperty('tested_premises');
      expect(e).not.toHaveProperty('test');
      if (slot === 'facts' || slot === 'refuted') expect(e.scope_truncated).toBe(true);
      if (slot === 'hypotheses') expect(e.has_test).toBe(true);
    }
    expect(checked.facts).toBeGreaterThan(0);
    expect(checked.refuted).toBeGreaterThan(0);
    expect(checked.hypotheses).toBeGreaterThan(0);
    expect(JSON.stringify(p.view)).not.toContain(CANDIDATE);
    // The Coordinator short rows stay text-free.
    const c = views('coordinator', ['X']) as any, cShort = new Set<number>(c.view.coverage.short_ids);
    for (const list of Object.values(c.view.challenges[0].slots) as any[][]) for (const e of list) if (cShort.has(e.id)) { expect(e).not.toHaveProperty('text'); expect(e).not.toHaveProperty('truncated'); }

    // Delta: a new candidate pushes another one into a short row; no upserted candidate carries text.
    const base = coordinatorBase(p.view, hash);
    candidates.push(await put('solver-x', {slot: 'candidate', text: `${CANDIDATE} late`, evidence_refs: [ref]}));
    const next = views('recovery-critic', ['X']) as any;
    const delta = coordinatorDelta(next.view, coordinatorBase(next.view, hash), base)!;
    const upCandidates = delta.upserted.filter((e: any) => e.slot === 'candidate');
    expect(upCandidates.map((e: any) => e.id)).toContain(candidates.at(-1));
    expect(next.view.coverage.short_ids).toEqual(expect.arrayContaining(candidates.slice(0, 2)));
    for (const e of upCandidates) expect(e).not.toHaveProperty('text');
    expect(JSON.stringify(delta)).not.toContain(CANDIDATE);
  });
});

describe('r22 §2.2: entry-level delta rebuild', () => {
  it('full-to-short replacement, a closed_questions header change and a challenge collapse rebuild the latest full Critic view; no stale scope or tested_premises remain', async () => {
    const {note, publishFile, close, views} = createWorkbookViewFixture(temp);
    await note('recon', VIEW_OPEN_QUESTION);
    const refX = await publishFile('recon', 'x-probe');
    const xf = await note('recon', {slot: 'facts', text: 'fact on X with a scope', scope: 'tested layer on X', evidence_refs: [refX]});
    await note('solver-x', {slot: 'refuted', text: 'route on X', scope: 'filter on X', evidence_refs: [refX], premises: tested(refX)});
    await close('recon', 'first closure on X', 0);
    await note('recon-y', VIEW_OPEN_QUESTION);
    const refY = await publishFile('recon-y', 'y-probe');
    const yr = await note('solver-y', {slot: 'refuted', text: 'oldest route on Y', scope: 'filter on Y', evidence_refs: [refY], premises: tested(refY)});
    const v0 = views('recovery-critic') as any;
    const yRow0 = v0.view.challenges.find((c: any) => c.challenge === 'Y').slots.refuted.find((e: any) => e.id === yr.id);
    expect(yRow0).toMatchObject({scope: 'filter on Y', tested_premises: expect.any(Array)});
    const b0 = coordinatorBase(v0.view, hash);

    // Step 1: twenty more refutations on Y push the oldest into a short row; a new closure changes X's header.
    for (let i = 0; i < 20; i++) await note('solver-y', {slot: 'refuted', text: `route ${i} on Y`, scope: `filter ${i} on Y`, evidence_refs: [refY], premises: tested(refY, i)});
    await close('recon', 'second closure on X', 1);
    const v1 = views('recovery-critic') as any, b1 = coordinatorBase(v1.view, hash);
    expect(v1.view.coverage.short_ids).toContain(yr.id);
    const d1 = coordinatorDelta(v1.view, b1, b0)!;
    const up = d1.upserted.find((e: any) => e.id === yr.id);
    expect(up).toMatchObject({challenge: 'Y', slot: 'refuted', truncated: true, scope_truncated: true});
    expect(up).not.toHaveProperty('scope');
    expect(up).not.toHaveProperty('tested_premises');
    expect(up).not.toHaveProperty('ref_kinds');
    expect(d1.challenges?.find((h: any) => h.challenge === 'X')?.closed_questions?.map((q: any) => q.text)).toEqual(['first closure on X', 'second closure on X']);
    expect(rebuildView(v0.view, d1)).toEqual(normalizeView(v1.view));

    // Step 2: Y keeps growing until the older challenge X collapses: its expanded slot ids leave through removed.
    const xIds = Object.values(v1.view.challenges.find((c: any) => c.challenge === 'X').slots).flat().map((e: any) => e.id);
    expect(xIds).toContain(xf.id);
    let v2: any;
    for (let batch = 0; batch < 20; batch++) {
      for (let i = 0; i < 8; i++) await note('recon-y', {slot: 'facts', text: `fact ${batch}.${i} on Y `.padEnd(280, 'f'), scope: `layer ${batch}.${i} `.padEnd(140, 's'), evidence_refs: [refY]});
      v2 = views('recovery-critic');
      if (v2.view.coverage.collapsed.includes('X')) break;
    }
    console.log(`[delta collapse] critic workbook chars=${v2.chars} (collapsed=[${v2.view.coverage.collapsed}] short=${v2.view.coverage.short_ids.length} omitted=${v2.view.coverage.omitted_ids.length})`);
    expect(v2.view.coverage.collapsed).toEqual(['X']);
    expect(v2.chars).toBeLessThanOrEqual(12000);
    expect(v2.view.coverage).not.toHaveProperty('capacity_shortfall');
    const d2 = coordinatorDelta(v2.view, coordinatorBase(v2.view, hash), b1)!;
    for (const id of xIds) expect(d2.removed).toContain(id);
    expect(d2.challenges?.find((h: any) => h.challenge === 'X')).toMatchObject({challenge: 'X', collapsed: true});
    expect(d2.challenges?.find((h: any) => h.challenge === 'X')).not.toHaveProperty('closed_questions');
    expect(rebuildView(v1.view, d2)).toEqual(normalizeView(v2.view));
    // No stale wording survives in any short row of the rebuilt view.
    for (const c of rebuildView(v1.view, d2).challenges) for (const list of Object.values(c.slots ?? {}) as any[][]) for (const e of list)
      if (v2.view.coverage.short_ids.includes(e.id)) { expect(e).not.toHaveProperty('scope'); expect(e).not.toHaveProperty('tested_premises'); }
  });
});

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
    const record = (sessionID: string, op: string, detail: unknown) => (f.service as any).record(sessionID, op, true, undefined, detail);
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

describe('V14.1 intake.parallel_static_analysis', () => {
  it('is absent when off, and neither an explicit false nor a launch that disables the role changes the block or its digest', async () => {
    const f = switchFixture();
    const off = await f.project('root');
    expect(Object.keys(off.body.intake)).toEqual(['deployment', 'callback', 'challenges']);
    expect(off.text).not.toContain('parallel_static_analysis');
    const intakeHash = (g: ReturnType<typeof switchFixture>, version: string) => (g.c as any).coordinatorBases.get('root').get(version).intakeHash as string;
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
  for (const [skill, refs] of [['skill-a', [['a-only', ''], ['shared', 'Note A.']]], ['skill-b', [['shared', 'Note B.']]]] as const) {
    mkdirSync(join(skillRoot, skill, 'references'), {recursive: true});
    writeFileSync(join(skillRoot, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic method skill. Second sentence.\n---\nbody\n`);
    for (const [ref, note] of refs) writeFileSync(join(skillRoot, skill, 'references', `${ref}.md`), note ? `---\ndescription: ${note}\n---\n# ${ref}\n` : `# ${ref}\nplain body\n`);
  }
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); temp.register(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, ...(maxToolJobs === null ? {} : {maxToolJobs})},
    challenges: ids.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: materials}))});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const id of ids) {
    const recon = `recon-${id}`;
    service.bindings.set(recon, {sessionID: recon, role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id});
    (service as any).executions.set(`ex-${recon}`, {ref: `ex-${recon}`, childID: recon, role: 'recon', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: {status: 'conflict'}});
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (challenge: string) => call(`recon-${challenge}`, 'recon.note', {slot: 'facts', text: `synthetic fact on ${challenge}`});
  const job = (challenge = 'X') => call(`recon-${challenge}`, 'job.run', {argv: [process.execPath, '-e', ''], timeout_ms: 5000});
  const budget = async (challenge = 'X') => {
    const text = (await service.handle(`recon-${challenge}`, 'context.prepare', {messageID: `p${++n}`, placement: 'chat.message'}) as any).text as string;
    expect(text.startsWith(HEADER)).toBe(true);
    return JSON.parse(text.slice(HEADER.length)).state.budget;
  };
  const progress = () => call('root', 'progress.read', {});
  const presentFiles = (challenge: string, ...files: string[]) => (service as any).record(`recon-${challenge}`, 'context.presented', true, undefined,
    {challenge, delivery: 'model_request', skill_references: {count: files.length, files}});
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-recon-${challenge}`));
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
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({result: body.operation === 'chat.message' ? {completionDisplays: [{ref: 'ref', ...fact, decisionFacts}]} : {syncDisplay: {callID: 'call', ...fact, decisionFacts}}}), {status: 200});
      });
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

// ---------------------------------------------------------------- V19 B2b: Critic invalidated_refutations block, bounds and visibility

describe('V19 B2b T10/T11: Critic invalidated_refutations, pressure compression, delta and role visibility', () => {
  const HOST = {submission: null, packages: [], completions: [], executions: {}};
  const EXEC = (service: ControlService, challenge = 'X', kind: 'http' | 'job' = 'http') => {
    const ref = `synthetic-${kind}-ref-${challenge}-${Math.random().toString(36).slice(2)}`;
    (service as any).outputSources.set(ref, { source: { kind, run: 'A', challenge, sessionID: `solver-${challenge}`, execution: `ex-solver-${challenge}`, resource: ref }, settled: true, seq: (service as any).seq, bytes: Buffer.from('synthetic'), complete: true });
    return ref;
  };
  const tested = (ref: string) => [{ statement: 'observed in execution output', status: 'tested', refs: [ref] }];
  const lone = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
  const clean = (t: string) => t;

  it('T10: bounds invalidated_refutations to the newest 8, caps text/scope/sources, redacts, and switches full rows to critic short counts', async () => {
    const f = fixture();
    const R: number[] = [], F: number[] = [];
    for (let i = 0; i < 9; i++) {
      const kind: 'http' | 'job' = i % 2 ? 'job' : 'http';
      const ref = EXEC(f.service, 'X', kind);
      const text = i === 8 ? `route eight ${RUN_SECRET} flag{synthetic}` : `route ${i}`;
      const scope = i === 8 ? 'flag{} '.repeat(20) : `scope ${i}`;
      R.push((await f.note('solver-X', { slot: 'refuted', text, scope, evidence_refs: [ref], premises: tested(ref) })).id);
      F.push((await f.note('solver-X', { slot: 'facts', text: `source ${i}`, evidence_refs: [ref], invalidates: [R[i]!] })).id);
    }
    const longText = 'a'.repeat(198) + '😀' + 'b'.repeat(30);
    const longRef = EXEC(f.service, 'X', 'http');
    const R9 = (await f.note('solver-X', { slot: 'refuted', text: longText, scope: 's'.repeat(160), evidence_refs: [longRef], premises: tested(longRef) })).id;
    R.push(R9);
    for (let k = 0; k < 10; k++) {
      const kind: 'http' | 'job' = k % 2 ? 'job' : 'http';
      const ref = EXEC(f.service, 'X', kind);
      await f.note('solver-X', { slot: 'facts', text: `source for nine ${k}`, evidence_refs: [ref], invalidates: [R9] });
    }
    await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R9] });
    const wb = await f.view('critic');
    const cx = wb.challenges.find((c: any) => c.challenge === 'X');
    expect(cx.invalidated_refutations).toHaveLength(8);
    expect(cx.invalidated_refutations_omitted).toBe(2);
    expect(cx.invalidated_refutations.map((e: any) => e.id)).toEqual(R.slice(2));
    const nine = cx.invalidated_refutations.find((e: any) => e.id === R9);
    expect(nine).toMatchObject({ slot: 'refuted', invalidated_by_count: 10, invalidated_by_omitted: 2, reviewed: true, invalidated_by_ref_kinds: ['http', 'job'] });
    expect(nine.invalidated_by).toHaveLength(8);
    expect(Array.from(nine.text as string)).toHaveLength(200);
    expect((nine.text as string).endsWith('…')).toBe(true);
    expect(lone(nine.text as string)).toBe(false);
    expect(nine).not.toHaveProperty('status');
    const eight = cx.invalidated_refutations.find((e: any) => e.id === R[8]);
    expect(eight).toMatchObject({ reviewed: false, invalidated_by_count: 1 });
    expect(eight).not.toHaveProperty('invalidated_by_omitted');
    expect(Array.from(eight.scope as string)).toHaveLength(160);
    expect((eight.scope as string).endsWith('…')).toBe(true);
    expect(eight.text).not.toContain(RUN_SECRET);
    expect(eight.text).not.toContain('flag{');
    expect(eight.scope).not.toContain('flag{');
    expect(JSON.stringify(cx)).not.toContain(RUN_SECRET);
    expect(JSON.stringify(cx)).not.toContain('flag{');

    // Full -> short switch: F0 (the oldest fact source) carries invalidates_ids in full rows, then critic short has invalidates_count only.
    const beforeCritic = await f.view('critic');
    const beforeX = beforeCritic.challenges.find((c: any) => c.challenge === 'X');
    expect(beforeX.slots.facts.find((e: any) => e.id === F[0])).toMatchObject({ invalidates_ids: [R[0]] });
    const beforeCoord = await f.view('root');
    const beforeCX = beforeCoord.challenges.find((c: any) => c.challenge === 'X');
    expect(beforeCX.slots.facts.find((e: any) => e.id === F[0])).toMatchObject({ invalidates_ids: [R[0]] });
    expect(beforeCX).not.toHaveProperty('invalidated_refutations');
    expect(beforeCX.slots.facts.find((e: any) => e.id === F[0])).not.toHaveProperty('invalidated_by');
    await f.note('solver-X', { slot: 'facts', text: 'extra fact one' });
    await f.note('solver-X', { slot: 'facts', text: 'extra fact two' });
    const afterCritic = await f.view('critic');
    const afterX = afterCritic.challenges.find((c: any) => c.challenge === 'X');
    const shortFact = afterX.slots.facts.find((e: any) => e.id === F[0]);
    expect(shortFact).toMatchObject({ truncated: true, invalidates_count: 1 });
    expect(shortFact).not.toHaveProperty('invalidates_ids');
    const afterCoord = await f.view('root');
    const afterCX = afterCoord.challenges.find((c: any) => c.challenge === 'X');
    const coordShort = afterCX.slots.facts.find((e: any) => e.id === F[0]);
    expect(coordShort).not.toHaveProperty('invalidates_ids');
    expect(coordShort).not.toHaveProperty('invalidates_count');
    expect(afterCX).not.toHaveProperty('invalidated_refutations');
    await f.service.stopAll('test');
  });

  it('T10: critic delta rebuild covers a new invalidation, reviewed flip and restoration removal', async () => {
    const f = fixture();
    const ref = EXEC(f.service, 'X', 'http');
    const R = await f.note('solver-X', { slot: 'refuted', text: 'route for delta', scope: 'synthetic scope', evidence_refs: [ref], premises: tested(ref) });
    const F1 = await f.note('solver-X', { slot: 'facts', text: 'source one', evidence_refs: [ref], invalidates: [R.id] });
    const t = tracker(f, 'critic', 12000);
    const first = await t.sync();
    expect(first.full.challenges.find((c: any) => c.challenge === 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: false, invalidated_by: [F1.id] });
    const F2 = await f.note('solver-X', { slot: 'facts', text: 'source two', evidence_refs: [ref], invalidates: [R.id] });
    const second = await t.sync();
    expect(second.mode).toBe('delta');
    expect(second.full.challenges.find((c: any) => c.challenge === 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: false, invalidated_by: [F1.id, F2.id], invalidated_by_count: 2 });
    await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
    const third = await t.sync();
    expect(third.mode).toBe('delta');
    expect(third.full.challenges.find((c: any) => c.challenge === 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: true });
    await f.note('solver-X', { slot: 'facts', text: 'source one retired', evidence_refs: [ref], supersedes: F1.id });
    const fourth = await t.sync();
    expect(fourth.full.challenges.find((c: any) => c.challenge === 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: true, invalidated_by: [F2.id] });
    await f.note('solver-X', { slot: 'facts', text: 'source two retired', evidence_refs: [ref], supersedes: F2.id });
    const fifth = await t.sync();
    const x = fifth.full.challenges.find((c: any) => c.challenge === 'X');
    expect(x).not.toHaveProperty('invalidated_refutations');
    expect(x.slots.refuted.map((e: any) => e.id)).toContain(R.id);
    await f.service.stopAll('test');
  });

  it('T10: collapsed challenges keep the exact 3-key contract, re-expand restores the block and coordinatorDelta rebuilds both', () => {
    const mk = (id: number, sequence: number, slot: string, note: Record<string, unknown>, updatedAt: number) =>
      ({ id, sequence, kind: 'decision', role: 'domain-solver', updated_at: updatedAt, created_at: updatedAt, note_json: { slot, ...note } });
    const xRows = [
      mk(1, 1, 'refuted', { text: 'x refuted' }, 1000),
      mk(2, 2, 'facts', { text: 'x source', invalidates: [1] }, 1000),
    ];
    const yRows = [
      mk(3, 1, 'refuted', { text: 'y refuted' }, 2000),
      mk(4, 2, 'facts', { text: 'y source', invalidates: [3] }, 2000),
    ];
    const host = (c: string) => ({ ...HOST, goal: { challenge: c, materials: [], submission: null } });
    const singleY = coordinatorProjection([{ id: 'Y', rows: yRows, host: host('Y') as never }], 30, clean, undefined, 'recovery-critic');
    const smallCap = singleY.chars + 20;
    const challenges1 = [{ id: 'X', rows: xRows, host: host('X') as never }, { id: 'Y', rows: yRows, host: host('Y') as never }];
    const v1: any = coordinatorProjection(challenges1, 30, clean, smallCap, 'recovery-critic').view;
    const x1 = v1.challenges.find((c: any) => c.challenge === 'X'), y1 = v1.challenges.find((c: any) => c.challenge === 'Y');
    expect(x1).toMatchObject({ collapsed: true });
    expect(Object.keys(x1).sort()).toEqual(['active', 'challenge', 'collapsed']);
    expect(x1).not.toHaveProperty('invalidated_refutations');
    expect(y1).not.toHaveProperty('collapsed');
    if (y1.invalidated_refutations) expect(y1.invalidated_refutations.map((e: any) => e.id)).toEqual([3]);
    else expect(y1.invalidated_refutations_omitted).toBeGreaterThan(0);
    const yRows2 = [...yRows, mk(5, 3, 'facts', { text: 'y source two', invalidates: [3] }, 3000)];
    const challenges2 = [{ id: 'X', rows: xRows, host: host('X') as never }, { id: 'Y', rows: yRows2, host: host('Y') as never }];
    const v2: any = coordinatorProjection(challenges2, 30, clean, smallCap, 'recovery-critic').view;
    const hash = (v: unknown) => JSON.stringify(v);
    const delta: any = coordinatorDelta(v2, coordinatorBase(v2, hash), coordinatorBase(v1, hash));
    expect(rebuild(normalize(v1), delta)).toEqual(normalize(v2));
    const expanded: any = coordinatorProjection(challenges2, 30, clean, 12000, 'recovery-critic').view;
    const xOpen = expanded.challenges.find((c: any) => c.challenge === 'X'), yOpen = expanded.challenges.find((c: any) => c.challenge === 'Y');
    expect(xOpen).not.toHaveProperty('collapsed');
    expect(xOpen.invalidated_refutations.map((e: any) => e.id)).toEqual([1]);
    expect(yOpen.invalidated_refutations.find((e: any) => e.id === 3)).toMatchObject({ invalidated_by: [4, 5], invalidated_by_count: 2 });
    const expandedDelta: any = coordinatorDelta(expanded, coordinatorBase(expanded, hash), coordinatorBase(v2, hash));
    expect(rebuild(normalize(v2), expandedDelta)).toEqual(normalize(expanded));
    const collapsedDelta: any = coordinatorDelta(v2, coordinatorBase(v2, hash), coordinatorBase(expanded, hash));
    expect(rebuild(normalize(expanded), collapsedDelta)).toEqual(normalize(v2));
  });

  it('T10: pressure compresses invalidated_refutations before ordinary rows and never sacrifices protected entries in the controlled fixture', () => {
    const rows: any[] = [];
    let id = 1, sequence = 1;
    const add = (slot: string, note: Record<string, unknown>, role = 'domain-solver') => {
      rows.push({ id: id++, sequence: sequence++, kind: 'decision', role, updated_at: 1000, created_at: 1000, note_json: { slot, ...note } });
      return id - 1;
    };
    const protectedIds = [
      add('questions', { status: 'open', text: 'open question protected' }, 'recon'),
      add('hypotheses', { status: 'open', text: 'open hypothesis protected', test: 'if true A; else B' }),
      add('candidate', { status: 'proposed', text: 'proposed candidate protected' }),
    ];
    add('questions', { status: 'dropped', text: 'closed question reason protected' }, 'recon');
    for (let j = 0; j < 4; j++) {
      const target = add('refuted', { text: `refuted ${j} ` + 'r'.repeat(220), scope: 's'.repeat(160), premises: [] });
      for (let k = 0; k < 3; k++) add('facts', { text: `source ${j}-${k} ` + 'f'.repeat(80), invalidates: [target] });
    }
    const challenges = [{ id: 'X', rows, host: { ...HOST, goal: { challenge: 'X', materials: [], submission: null } } as never }];
    const full = coordinatorProjection(challenges, 30, clean, undefined, 'recovery-critic');
    const fullBlock = (full.view as any).challenges.find((c: any) => c.challenge === 'X').invalidated_refutations;
    expect(fullBlock).toHaveLength(4);
    expect(full.view.coverage).not.toHaveProperty('capacity_shortfall');
    const seen = { invalidatedBy: false, text: false, scope: false, removed: false };
    for (const cap of [full.chars - 1, full.chars - 60, full.chars - 150, full.chars - 300, full.chars - 550, full.chars - 900, full.chars - 1300, full.chars - 1800, full.chars - 2600]) {
      const result = coordinatorProjection(challenges, 30, clean, cap, 'recovery-critic');
      expect(result.chars, `cap ${cap}`).toBeLessThanOrEqual(cap);
      expect(result.view.coverage, `cap ${cap}`).not.toHaveProperty('capacity_shortfall');
      for (const pid of protectedIds) expect(result.included_ids, `cap ${cap} protected ${pid}`).toContain(pid);
      const cx = (result.view as any).challenges.find((c: any) => c.challenge === 'X');
      if (cx.invalidated_refutations) {
        for (const item of cx.invalidated_refutations) {
          if (item.truncated_fields) {
            const order = ['text', 'scope', 'invalidated_by'];
            expect(item.truncated_fields).toEqual([...item.truncated_fields].sort((a: string, b: string) => order.indexOf(a) - order.indexOf(b)));
            if (item.truncated_fields.includes('invalidated_by')) seen.invalidatedBy = true;
            if (item.truncated_fields.includes('text')) { seen.text = true; expect(Array.from(item.text as string).length).toBeLessThanOrEqual(80); }
            if (item.truncated_fields.includes('scope')) { seen.scope = true; expect(item).not.toHaveProperty('scope'); }
          }
          expect(lone(item.text as string)).toBe(false);
          expect(item.invalidated_by_count).toBe(3);
        }
      } else {
        expect(cx.invalidated_refutations_omitted, `cap ${cap}`).toBeGreaterThan(0);
        seen.removed = true;
      }
    }
    expect(seen).toEqual({ invalidatedBy: true, text: true, scope: true, removed: true });
    const expanded: any = coordinatorProjection(challenges, 30, clean, full.chars + 100, 'recovery-critic').view;
    const expandedX = expanded.challenges.find((c: any) => c.challenge === 'X');
    expect(expandedX.invalidated_refutations).toEqual(fullBlock);
    expect(expandedX).not.toHaveProperty('invalidated_refutations_omitted');
  });

  it('T10: single and two-challenge worst pressure with invalidates stays within 12,000/8,000 chars without shortfall', () => {
    const mk = (id: number, sequence: number, slot: string, note: Record<string, unknown>, updatedAt: number) =>
      ({ id, sequence, kind: 'decision', role: 'domain-solver', updated_at: updatedAt, created_at: updatedAt, note_json: { slot, ...note } });
    const makeChallengeRows = (baseId: number, updatedAt: number) => {
      const rows: any[] = [];
      let id = baseId, sequence = 1;
      rows.push(mk(id++, sequence++, 'questions', { status: 'open', text: 'open question '.padEnd(180, 'q') }, updatedAt));
      rows.push(mk(id++, sequence++, 'hypotheses', { status: 'open', text: 'open hypothesis '.padEnd(180, 'h'), test: 't'.repeat(160) }, updatedAt));
      rows.push(mk(id++, sequence++, 'candidate', { status: 'proposed', text: 'candidate protected' }, updatedAt));
      for (let j = 0; j < 6; j++) {
        const target = id++;
        rows.push(mk(target, sequence++, 'refuted', { text: `refuted ${j} ` + 'r'.repeat(220), scope: 's'.repeat(160), premises: [{ statement: 'assumed', status: 'assumed', refs: [] }] }, updatedAt));
        for (let k = 0; k < 3; k++) rows.push(mk(id++, sequence++, 'facts', { text: `source ${j}-${k} `.padEnd(160, 'f'), invalidates: [target] }, updatedAt));
      }
      return rows;
    };
    const challenges = [
      { id: 'X', rows: makeChallengeRows(1, 1000), host: { ...HOST, goal: { challenge: 'X', materials: [], submission: null } } as never },
      { id: 'Y', rows: makeChallengeRows(1000, 2000), host: { ...HOST, goal: { challenge: 'Y', materials: [], submission: null } } as never },
    ];
    const critic = coordinatorProjection(challenges, 30, clean, undefined, 'recovery-critic');
    const coord = coordinatorProjection(challenges, 30, clean);
    expect(critic.chars).toBeLessThanOrEqual(12000);
    expect(coord.chars).toBeLessThanOrEqual(8000);
    expect(critic.view.coverage).not.toHaveProperty('capacity_shortfall');
    expect(coord.view.coverage).not.toHaveProperty('capacity_shortfall');
    for (const c of (critic.view as any).challenges) {
      if (c.collapsed) expect(Object.keys(c).sort()).toEqual(['active', 'challenge', 'collapsed']);
      else for (const slot of ['questions', 'hypotheses', 'candidate']) expect(c.slots[slot].length).toBeGreaterThan(0);
    }
  });

  it('T10: control-character and JSON-escaped stress compresses the new block explicitly without shortfall or protected loss', () => {
    const rows: any[] = [];
    let id = 1, sequence = 1;
    const add = (slot: string, note: Record<string, unknown>, role = 'domain-solver') => {
      rows.push({ id: id++, sequence: sequence++, kind: 'decision', role, updated_at: 1000, created_at: 1000, note_json: { slot, ...note } });
      return id - 1;
    };
    const protectedIds = [
      add('questions', { status: 'open', text: 'open question protected \u0001\u0002' }, 'recon'),
      add('hypotheses', { status: 'open', text: 'open hypothesis protected', test: 'if true A; else B' }),
      add('candidate', { status: 'proposed', text: 'proposed candidate protected' }),
    ];
    add('questions', { status: 'dropped', text: 'closed question reason protected \u0001' }, 'recon');
    for (let j = 0; j < 4; j++) {
      const target = add('refuted', { text: '\u0001\u0002'.repeat(110), scope: '\u0002\u0001'.repeat(80), premises: [] });
      for (let k = 0; k < 2; k++) add('facts', { text: `source ${j}-${k} ` + '\u0001\u0002'.repeat(40), invalidates: [target] });
    }
    const challenges = [{ id: 'X', rows, host: { ...HOST, goal: { challenge: 'X', materials: [], submission: null } } as never }];
    const full = coordinatorProjection(challenges, 30, clean, undefined, 'recovery-critic');
    expect(full.chars).toBeLessThanOrEqual(12000);
    expect(full.view.coverage).not.toHaveProperty('capacity_shortfall');
    for (const pid of protectedIds) expect(full.included_ids).toContain(pid);
    const cx = (full.view as any).challenges.find((c: any) => c.challenge === 'X');
    const items = cx.invalidated_refutations ?? [];
    expect(items.length + (cx.invalidated_refutations_omitted ?? 0)).toBe(4);
    expect(items.some((item: any) => item.truncated_fields?.length) || (cx.invalidated_refutations_omitted ?? 0) > 0).toBe(true);
    for (const item of items) expect(item.invalidated_by_count).toBe(2);
    const coord = coordinatorProjection(challenges, 30, clean);
    expect(coord.chars).toBeLessThanOrEqual(8000);
    expect(coord.view.coverage).not.toHaveProperty('capacity_shortfall');
  });

  it('T11: role views remove invalidated refutations and strip invalidates/invalidated_by; Coordinator and Verifier stay isolated', async () => {
    const f = fixture();
    const ref = EXEC(f.service, 'X', 'http');
    const R = await f.note('solver-X', { slot: 'refuted', text: 'invalidated route', scope: 'synthetic scope', evidence_refs: [ref], premises: tested(ref) });
    const F = await f.note('solver-X', { slot: 'facts', text: 'live source fact', evidence_refs: [ref], invalidates: [R.id] });
    const P = await f.note('solver-X', { slot: 'facts', text: 'plain live fact' });
    const C = await f.note('solver-X', { slot: 'candidate', text: `SYNTH-CANDIDATE-${SECRET}` });
    const rows = f.store.allRecords('A', 'X');
    const host = { goal: { challenge: 'X', materials: [], submission: null }, candidate_host: { packages: [], completions: [] } };
    for (const role of ['recon', 'domain-solver', 'engineer', 'static-analyst'] as const) {
      const view = workbookView(rows, role, host).view as any;
      const all = Object.values(view.slots).flat() as any[];
      expect(all.some((e: any) => e.id === R.id), role).toBe(false);
      for (const e of all) {
        expect(e, role).not.toHaveProperty('invalidates');
        expect(e, role).not.toHaveProperty('invalidated_by');
      }
      if (role !== 'engineer') {
        expect(view.slots.facts.some((e: any) => e.id === F.id), role).toBe(true);
        expect(JSON.stringify(view.slots)).not.toContain('invalidates');
      }
    }
    const coordinator = await f.view('root');
    const cx = coordinator.challenges.find((c: any) => c.challenge === 'X');
    expect(cx).not.toHaveProperty('invalidated_refutations');
    expect(cx.slots.facts.find((e: any) => e.id === F.id)).toMatchObject({ invalidates_ids: [R.id] });
    expect(cx.slots.facts.find((e: any) => e.id === P.id)).not.toHaveProperty('invalidates_ids');
    expect(JSON.stringify(cx)).not.toContain('invalidated_by');
    const critic = await f.view('critic');
    const kx = critic.challenges.find((c: any) => c.challenge === 'X');
    expect(kx.invalidated_refutations.map((e: any) => e.id)).toEqual([R.id]);
    expect(JSON.stringify(kx)).not.toContain(`SYNTH-CANDIDATE-${SECRET}`);
    expect(kx.slots.candidate.find((e: any) => e.id === C.id)).not.toHaveProperty('text');
    // A bare Verifier binding receives no workbook projection.
    f.service.bindings.set('verifier', { sessionID: 'verifier', role: 'verifier', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X' });
    const verifier = await f.service.handle('verifier', 'context.prepare', { placement: 'compacting' }) as any;
    expect(JSON.stringify(verifier ?? {})).not.toContain('workbook');
    expect(JSON.stringify(verifier ?? {})).not.toContain(String(R.id));
    await f.service.stopAll('test');
  });
});
