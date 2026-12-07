import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ExperienceStore, WORKBOOK_SLOTS} from '../../apps/launcher/src/experience-store.js';
import {ControlService, type RunBudget} from '../../apps/launcher/src/control-service.js';

// r32 design v2: the host time_reserve fact shared by solver closure, the Coordinator/Critic header and progress.read, and the
// non-blocking stop_and_report reminder for a Critic redirect with required_checks and no later domain-solver dispatch registration.
// Synthetic local data only; every assertion is about mechanical clock comparisons, identities, sequences and serialized sizes.
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-store-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const FULL = 480_000, SMALL = 120_000, MIN = 60_000;
const T0 = 1_900_000_000_000;
const RESERVE = {solverClosureReserveMs: FULL, solverClosureNoCandidateReserveMs: SMALL};
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); vi.restoreAllMocks(); });

interface Options {challenges?: string[]; budget?: Partial<RunBudget>; remainingMs?: number; running?: boolean; xTarget?: unknown; extra?: Record<string, unknown>}
function fixture({challenges = ['X', 'Y'], budget = {}, remainingMs = 30 * MIN, running = true, xTarget = null, extra = {}}: Options = {}) {
  let now = T0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const root = mkdtempSync(join(tmpdir(), 'r32-'));
  cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  for (const id of challenges) mkdirSync(join(root, `workspace/${id}/materials`), {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  cleanups.push(() => store.close());
  const agents = new Map<string, string>();
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: agents.get(sessionID)}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const expiresAt = T0 + remainingMs;
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3, ...budget}, redactions: [RUN_SECRET],
    challenges: challenges.map(id => ({id, title: null, target: (id === 'X' ? xTarget : null) as never, reachability: null, materials: [], materialsDir: join(root, `workspace/${id}/materials`)})), ...extra});
  cleanups.push(() => service.stopAll('test'));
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
  const stop = (args: Record<string, unknown> = {}) => call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args});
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
  it('without solverClosureReserveMs neither the header nor progress.read carries a time reserve', async () => {
    const f = fixture();
    await f.note('recon-X', {slot: 'facts', text: 'synthetic fact'});
    for (const session of ['root', 'critic']) expect(await f.header('X', session)).not.toHaveProperty('time_reserve');
    const read = await f.read();
    expect(read).not.toHaveProperty('timeReserve');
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
    expect((audited.detail as any).warnings).toEqual([expected]);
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
