import {describe, expect, it} from 'vitest';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService, PRODUCT_DISABLED_ROLES, ROLES} from '../../apps/launcher/src/control-service.js';
import {CompletionRequests, type CompletionJudge, type SubmissionLimits} from '../../apps/launcher/src/completion-tools.js';
import {extractDisabledRoles, START_MESSAGE} from '../../apps/launcher/src/launch.js';

// Role-compression design §2, §3 and §5: synthetic data only, no model runtime.
const HEADER = '[CTF investigation context]\n';
const SECRET = 'synthetic-store-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const ACTIVE_SUBAGENTS = 'active subagents: domain-solver, verifier, recovery-critic'; // V4 §2.1: engineer disabled
const body = (text: string) => { expect(text.startsWith(HEADER)).toBe(true); return JSON.parse(text.slice(HEADER.length)); };

type Sessions = Record<string, {parentID?: string; agent?: string}>;
interface SetupOptions {
  disabled?: boolean; store?: boolean; workbook?: boolean; maxSolvers?: number;
  judges?: Record<string, CompletionJudge>; challenges?: (dir: string) => any[];
}
function setup(o: SetupOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'role-compression-'));
  const dir = (id: string) => { const d = join(root, 'workspace', id, 'materials'); mkdirSync(d, {recursive: true}); return d; };
  const sessions: Sessions = {};
  const native: Record<string, string> = {}; // callID -> child session id, as the native task part reports it
  const client = {session: {
    get: async ({sessionID}: {sessionID: string}) => ({data: {id: sessionID, ...sessions[sessionID]}}),
    messages: async ({sessionID}: {sessionID: string}) => ({data: [{info: {id: 'm', sessionID, role: 'user'}, parts: Object.entries(native).map(([callID, child]) => ({type: 'tool', tool: 'task', callID, state: {metadata: {sessionId: child}}}))}]}),
    children: async () => ({data: []}),
    abort: async () => ({data: true}),
  }};
  const store = o.store ? new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]) : undefined;
  const challenges = o.challenges ? o.challenges(root) : ['X', 'Y'].map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: dir(id)}));
  const service = new ControlService({client: client as never, runId: 'R', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    // Half a minute off a whole minute: remaining_min cannot change during a test.
    expiresAt: Date.now() + 30 * 60000 + 30000, budget: {maxModelCalls: 50, maxObservableTokens: 100000}, redactions: [RUN_SECRET], challenges,
    ...(store ? {experienceStore: store} : {}), ...(o.workbook === false ? {context: {workbook: false}} : {}),
    ...(o.disabled === false ? {} : {disabledRoles: PRODUCT_DISABLED_ROLES}),
    ...(o.maxSolvers !== undefined ? {maxConcurrentSolversPerChallenge: o.maxSolvers} : {}),
    ...(o.judges ? {completionJudges: o.judges} : {})});
  service.bindRoot('root');
  const inject = (id: string, role: string, challengeId?: string, state = 'running') => {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), ...(challengeId ? {challengeId} : {})});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state, run: 'R', parent: 'root', callID: `call-${id}`, challengeId, delivered: true, source: {status: 'conflict'}});
  };
  const assign = (role: string, challenge?: string, session = 'root') =>
    service.handle(session, 'tool.execute', {tool: 'challenge.assign', callID: `assign-${randomUUID()}`, args: {role, ...(challenge ? {challenge} : {})}}) as Promise<any>;
  const task = (callID: string, args: Record<string, unknown>, session = 'root') => service.handle(session, 'tool.before', {tool: 'task', callID, args}) as Promise<any>;
  /** Native dispatch + first child hook: the child binds to the exact creation call. */
  const dispatch = async (callID: string, child: string, role: string, challenge?: string, background = false) => {
    if (challenge) await assign(role, challenge);
    await task(callID, {subagent_type: role, background});
    sessions[child] = {parentID: 'root', agent: role}; native[callID] = child;
    await service.handle(child, 'chat.message', {agent: role});
  };
  const prepare = (session: string, input: Record<string, unknown>) => service.handle(session, 'context.prepare', input) as Promise<any>;
  return {root, dir, sessions, native, store, service, inject, assign, task, dispatch, prepare};
}

describe('dual-layer role authorization (role-compression design §2)', () => {
  it('extracts disable: true product roles and passes them through launch; the start message no longer routes through Intake', () => {
    expect([...PRODUCT_DISABLED_ROLES]).toEqual(['intake', 'recon', 'reference', 'strategy', 'engineer']);
    expect(ROLES).toHaveLength(10); // historical parse set stays whole
    expect(extractDisabledRoles({recon: {disable: true}, intake: {disable: true, description: 'x'}, coordinator: {mode: 'primary'}, strategy: {disable: 'true'}, unknown: {disable: true}}))
      .toEqual(['intake', 'recon']);
    // V15: the native v2 key is `disabled`; the v1 spelling is still read so a legacy map never re-enables a role.
    expect(extractDisabledRoles({recon: {disabled: true}, intake: {disabled: true, description: 'x'}, coordinator: {mode: 'primary'}, strategy: {disabled: 'true'}, engineer: {disabled: false, disable: true}, unknown: {disabled: true}}))
      .toEqual(['intake', 'recon', 'engineer']);
    for (const value of [undefined, null, 'agent', [], {recon: null}]) expect(extractDisabledRoles(value)).toEqual([]);
    expect(START_MESSAGE).not.toContain('Intake');
    const product = join(__dirname, '../../product/opencode/opencode.json');
    if (existsSync(product)) {
      const config = JSON.parse(readFileSync(product, 'utf8')) as {agents?: unknown};
      expect(extractDisabledRoles(config.agents).sort()).toEqual([...PRODUCT_DISABLED_ROLES, 'static-analyst'].sort()); // V14: opt-in role, shipped disabled
    }
  });

  it('refuses disabled roles at challenge.assign/unassign (both layers), new task dispatch and resume, naming the active subagents', async () => {
    const {service, assign, task} = setup();
    for (const role of PRODUCT_DISABLED_ROLES) {
      await expect(assign(role, 'X')).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
      await expect(service.handle('root', 'tool.before', {tool: 'ctf_challenge_assign', callID: `b-${role}`, args: {role, challenge: 'X'}})).rejects.toThrow('role disabled');
      await expect(service.handle('root', 'tool.execute', {tool: 'challenge.unassign', callID: `u-${role}`, args: {role}})).rejects.toThrow('role disabled');
      await expect(task(`new-${role}`, {subagent_type: role})).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
      await expect(task(`resume-${role}`, {subagent_type: role, task_id: `old-${role}`, background: false})).rejects.toThrow('role disabled');
    }
    // An unknown role still names only the active subagents.
    await expect(task('bogus', {subagent_type: 'nobody'})).rejects.toThrow('subagent_type must be one of: domain-solver, verifier, recovery-critic');
    expect(service.audit.filter(a => a.op === 'dispatch.register')).toHaveLength(0);
    await service.stopAll('test');
  });

  it('refuses a disabled-role session at binding and at direct tool execution', async () => {
    const {service, sessions, inject} = setup({store: true});
    sessions['late-recon'] = {parentID: 'root', agent: 'recon'};
    await expect(service.handle('late-recon', 'chat.message', {agent: 'recon'})).rejects.toThrow('denied: dispatch: role disabled');
    expect(service.bindings.has('late-recon')).toBe(false);
    inject('old-recon', 'recon', 'X');
    await expect(service.handle('old-recon', 'tool.execute', {tool: 'recon.read', callID: 'r1', args: {}})).rejects.toThrow('denied: dispatch: role disabled');
    await expect(service.handle('old-recon', 'tool.execute', {tool: 'recon.note', callID: 'r2', args: {slot: 'facts', text: 'late fact'}})).rejects.toThrow('role disabled');
    await expect(service.handle('old-recon', 'tool.before', {tool: 'ctf_workspace_list', callID: 'r3', args: {}})).rejects.toThrow('role disabled');
    inject('old-intake', 'intake');
    await expect(service.handle('old-intake', 'tool.execute', {tool: 'challenge.list', callID: 'i1', args: {}})).rejects.toThrow('role disabled');
    await service.stopAll('test');
  });

  it('keeps the active roles dispatchable and historical recon workbook entries readable', async () => {
    const {service, store, dispatch, assign, task, inject, prepare, root} = setup({store: true});
    // History written by a run whose product still enabled Recon (same store and run id).
    const historic = new ControlService({client: {session: {}} as never, runId: 'R', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), experienceStore: store!,
      expiresAt: Date.now() + 60000, budget: {maxModelCalls: 5, maxObservableTokens: 1000}, challenges: (service as any).options.challenges});
    historic.bindings.set('hist-recon', {sessionID: 'hist-recon', role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
    await historic.handle('hist-recon', 'tool.execute', {tool: 'recon.note', callID: 'h1', args: {slot: 'facts', text: 'historical recon fact'}});
    await historic.stopAll('test');

    await dispatch('c-solver', 'solver-1', 'domain-solver', 'X');
    await expect(task('c-critic', {subagent_type: 'recovery-critic'})).resolves.toMatchObject({allowed: true});
    await expect(service.handle('solver-1', 'tool.execute', {tool: 'recon.note', callID: 'n1', args: {slot: 'candidate', text: 'synthetic candidate'}})).resolves.toHaveProperty('id');
    // V4 §2.1: engineer is a disabled product role; the Domain Solver packages its own candidate.
    await expect(assign('engineer', 'X')).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
    await expect(service.handle('root', 'tool.before', {tool: 'ctf_challenge_assign', callID: 'v1', args: {role: 'verifier', challenge: 'X'}})).rejects.toThrow('verification version');

    const solverView = await prepare('solver-1', {placement: 'chat.message', messageID: 'p1'});
    expect(solverView.text).toContain('historical recon fact');
    const coordinatorView = body((await prepare('root', {placement: 'chat.message', messageID: 'p2'})).text);
    expect(JSON.stringify(coordinatorView.workbook)).toContain('historical recon fact');
    inject('critic', 'recovery-critic');
    expect((await prepare('critic', {placement: 'chat.message', messageID: 'p3'})).text).toContain('historical recon fact');
    await service.stopAll('test');
    store!.close();
  });
});

describe('single active domain-solver per challenge (role-compression design §3.2)', () => {
  const DENIAL = 'active domain-solver already exists for challenge. wait for or stop the active domain-solver execution before dispatching another on the same challenge';
  const coordinator2 = (service: ControlService) =>
    service.bindings.set('coord-2', {sessionID: 'coord-2', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});

  it('counts a pending dispatch with an unknown start, once, and frees the slot when the start fails', async () => {
    const {service, assign, task} = setup();
    coordinator2(service);
    await assign('domain-solver', 'X');
    await task('c1', {subagent_type: 'domain-solver', background: true}); // pending, execution starting, no child yet
    await expect(assign('domain-solver', 'X', 'coord-2')).rejects.toThrow(DENIAL);
    await expect(assign('domain-solver', 'Y', 'coord-2')).resolves.toMatchObject({challenge: 'Y'});
    await service.handle('coord-2', 'tool.execute', {tool: 'challenge.unassign', callID: 'u1', args: {role: 'domain-solver'}});
    await service.handle('root', 'task.event', {callID: 'c1', state: 'error', error: 'native start failed'});
    await expect(assign('domain-solver', 'X', 'coord-2')).resolves.toMatchObject({challenge: 'X'});
    await service.stopAll('test');
  });

  it('does not double-count an execution and its pending entry (limit 2 admits a second, refuses a third)', async () => {
    const {service, assign, task} = setup({maxSolvers: 2});
    coordinator2(service);
    await assign('domain-solver', 'X');
    await task('c1', {subagent_type: 'domain-solver', background: true});
    await assign('domain-solver', 'X', 'coord-2');
    await task('c2', {subagent_type: 'domain-solver', background: true}, 'coord-2');
    service.bindings.set('coord-3', {...service.bindings.get('coord-2')!, sessionID: 'coord-3'});
    await expect(assign('domain-solver', 'X', 'coord-3')).rejects.toThrow(DENIAL);
    await service.stopAll('test');
  });

  it('refuses at dispatch time too: a declaration made before another solver became active cannot start a second one', async () => {
    const {service, assign, task} = setup();
    coordinator2(service);
    await assign('domain-solver', 'X', 'coord-2'); // declared while the challenge was free
    await assign('domain-solver', 'X');
    await task('c1', {subagent_type: 'domain-solver', background: false});
    await expect(task('c2', {subagent_type: 'domain-solver', background: false}, 'coord-2')).rejects.toThrow(DENIAL);
    await service.stopAll('test');
  });

  it('refuses while another solver execution is starting or running, allows different challenges, and frees the slot after settlement or task.stop', async () => {
    const {service, inject, dispatch, assign, task} = setup();
    inject('other', 'domain-solver', 'X', 'starting');
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    (service as any).executions.get('ex-other').state = 'running';
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    await expect(dispatch('cy', 'solver-y', 'domain-solver', 'Y')).resolves.toBeUndefined(); // concurrent on another challenge
    (service as any).executions.get('ex-other').state = 'completed';
    await dispatch('cx', 'solver-x', 'domain-solver', 'X');
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    const stopped = await service.handle('root', 'tool.execute', {tool: 'task.stop', callID: 'stop-1', args: {task_id: 'solver-x'}}) as {state: string};
    expect(stopped.state).toBe('stopped');
    await expect(assign('domain-solver', 'X')).resolves.toMatchObject({challenge: 'X'});
    await expect(task('cx2', {subagent_type: 'domain-solver'})).resolves.toMatchObject({allowed: true});
    await service.stopAll('test');
  });

  it('refuses a cross-session resume of a solver while a different solver on the same challenge is active', async () => {
    const {service, inject, dispatch, task} = setup();
    await dispatch('c1', 'solver-1', 'domain-solver', 'X', true);
    const first = [...(service as any).executions.values()].find((e: any) => e.childID === 'solver-1');
    first.state = 'completed';
    inject('other', 'domain-solver', 'X', 'running');
    await expect(task('resume-1', {subagent_type: 'domain-solver', task_id: 'solver-1'})).rejects.toThrow(DENIAL);
    (service as any).executions.get('ex-other').state = 'completed';
    await expect(task('resume-2', {subagent_type: 'domain-solver', task_id: 'solver-1'})).resolves.toMatchObject({allowed: true});
    // The resumed session itself is now running: the existing same-session rule still refuses a duplicate resume.
    await expect(task('resume-3', {subagent_type: 'domain-solver', task_id: 'solver-1'})).rejects.toThrow('denied: dispatch');
    await service.stopAll('test');
  });

  it('turns off with 0', async () => {
    const {service, inject, assign} = setup({maxSolvers: 0});
    inject('other', 'domain-solver', 'X', 'running');
    await expect(assign('domain-solver', 'X')).resolves.toMatchObject({challenge: 'X'});
    await service.stopAll('test');
  });
});

describe('submission snapshot (role-compression design §3.3)', () => {
  const judge = (limits: SubmissionLimits | undefined, submit: CompletionJudge['submit']): CompletionJudge => ({id: 'judge', scope: 'scope-1', timeoutMs: 5000, limits, submit});
  const reply = (status: string, extra: Record<string, unknown> = {}) => async ({intent, challenge}: {intent: string; challenge: string}) => ({intent, challenge, status, completed: status === 'accepted', ...extra});
  const requests = () => new CompletionRequests(mkdtempSync(join(tmpdir(), 'snapshot-')));
  const bytes = (s: string) => async () => Buffer.from(s);
  const noop = () => undefined;

  it('reports the oracle-first eligibility with the same non-content rules as request()', async () => {
    const r = requests();
    const none = r.submissionSnapshot('R', 'X', undefined);
    expect(none).toMatchObject({judge_available: false, allowed: false, in_flight: false, unknown_pending: false, oracle_first: {eligible_now: false}});
    expect(none.oracle_first.verification_required_reasons).toContain('no judge');
    expect(none).not.toHaveProperty('at');

    const open = judge({attempts: {kind: 'unlimited'}}, reply('accepted'));
    expect(r.submissionSnapshot('R', 'X', open)).toEqual({judge_available: true, allowed: true, remaining: null, next_allowed_at: null, in_flight: false, unknown_pending: false, reasons: [],
      oracle_first: {eligible_now: true, verification_required_reasons: []}});
    expect(r.submissionSnapshot('R', 'X', open)).toEqual(r.submissionSnapshot('R', 'X', open)); // no volatile field

    // V4 §2.4: limited attempts admit oracle-first with at least 2 remaining.
    const limited = r.submissionSnapshot('R', 'X', judge({attempts: {kind: 'limited', max: 3}}, reply('accepted')));
    expect(limited).toMatchObject({allowed: true, remaining: 3, oracle_first: {eligible_now: true, verification_required_reasons: []}});
    const last = r.submissionSnapshot('R', 'X', judge({attempts: {kind: 'limited', max: 1}}, reply('accepted')));
    expect(last).toMatchObject({allowed: true, remaining: 1, oracle_first: {eligible_now: false, verification_required_reasons: ['fewer than 2 submission attempts remaining']}});
    const cooldown = r.submissionSnapshot('R', 'X', judge({attempts: {kind: 'unlimited'}, cooldownMs: 1000}, reply('accepted')));
    expect(cooldown).toMatchObject({allowed: true, oracle_first: {eligible_now: false, verification_required_reasons: ['submission cooldown or block']}});
    const blocked = r.submissionSnapshot('R', 'X', judge({attempts: {kind: 'unlimited'}, blockedReason: 'synthetic block'}, reply('accepted')));
    expect(blocked.allowed).toBe(false);
    expect(blocked.oracle_first.verification_required_reasons).toEqual(['submission cooldown or block', 'synthetic block']);
  });

  it('records a prior wrong_answer, and request() still re-checks live rules independently of a snapshot', async () => {
    const r = requests(), wrong = judge({attempts: {kind: 'unlimited'}}, reply('rejected', {rejection: 'wrong_answer'}));
    const before = r.submissionSnapshot('R', 'X', wrong);
    expect(before.oracle_first.eligible_now).toBe(true);
    await expect(r.request('R', {challenge: 'X', version: 'v1'}, wrong, bytes('first'), noop)).resolves.toMatchObject({state: 'confirmed', rejection: 'wrong_answer'});
    const after = r.submissionSnapshot('R', 'X', wrong);
    expect(after).toMatchObject({allowed: true, oracle_first: {eligible_now: false, verification_required_reasons: ['prior wrong_answer']}});
    // The stale eligible snapshot authorizes nothing: different bytes go to the Verifier path; the same bytes hit history.
    await expect(r.request('R', {challenge: 'X', version: 'v2'}, wrong, bytes('second'), noop)).rejects.toThrow('verification required: prior wrong_answer');
    await expect(r.request('R', {challenge: 'X', version: 'v3'}, wrong, bytes('first'), noop)).resolves.toMatchObject({state: 'confirmed', version: 'v1'});

    // An eligible snapshot taken under unlimited rules; the rules change before request(): request() refuses live.
    const changing = judge({attempts: {kind: 'unlimited'}}, reply('accepted'));
    expect(r.submissionSnapshot('R', 'Y', changing).oracle_first.eligible_now).toBe(true);
    changing.limits = {attempts: {kind: 'limited', max: 1}};
    await expect(r.request('R', {challenge: 'Y', version: 'v1'}, changing, bytes('y'), noop)).rejects.toThrow('verification required: fewer than 2 submission attempts remaining');
  });

  it('shows in_flight while a submission runs and unknown_pending after an unrelated reply', async () => {
    const r = requests();
    let release!: (value: unknown) => void;
    const slow = judge({attempts: {kind: 'unlimited'}}, ({intent, challenge}) => new Promise(resolve => { release = () => resolve({intent, challenge, status: 'accepted', completed: true}); }));
    const work = r.request('R', {challenge: 'X', version: 'v1'}, slow, bytes('candidate'), noop);
    await new Promise(resolve => setTimeout(resolve, 20));
    const during = r.submissionSnapshot('R', 'X', slow);
    expect(during).toMatchObject({in_flight: true, unknown_pending: true, allowed: false, oracle_first: {eligible_now: false}});
    expect(during.reasons).toContain('pending same challenge');
    await expect(r.request('R', {challenge: 'X', version: 'v2'}, slow, bytes('other'), noop)).rejects.toThrow('completion pending same challenge');
    release(undefined);
    await expect(work).resolves.toMatchObject({state: 'confirmed', solved: true});
    expect(r.submissionSnapshot('R', 'X', slow)).toMatchObject({in_flight: false, unknown_pending: false});

    const bad = judge({attempts: {kind: 'unlimited'}}, async () => ({unrelated: true}));
    await expect(r.request('R', {challenge: 'Z', version: 'v1'}, bad, bytes('z'), noop)).resolves.toMatchObject({state: 'unknown'});
    const unknown = r.submissionSnapshot('R', 'Z', bad);
    expect(unknown).toMatchObject({in_flight: false, unknown_pending: true, allowed: false});
    expect(unknown.oracle_first.verification_required_reasons).toContain('unknown same challenge; no resend');
    expect(() => r.request('R', {challenge: 'Z', version: 'v2'}, bad, bytes('z2'), noop)).toThrow('unknown same challenge; no resend');
  });
});

describe('Coordinator-only intake projection (role-compression design §3.1)', () => {
  const STATEMENT = 'synthetic statement body that must stay out of the projection';
  const challenges = () => (root: string) => {
    const dir = (id: string) => { const d = join(root, 'workspace', id, 'materials'); mkdirSync(d, {recursive: true}); return d; };
    const x = dir('X');
    writeFileSync(join(x, 'statement.md'), STATEMENT);
    return [
      {id: 'X', title: `Synthetic web ${RUN_SECRET} ${'t'.repeat(200)}`, target: {protocol: 'http', url: 'http://user:pw@127.0.0.1:8080/path?token=q-secret', host: '127.0.0.1', port: 8080},
        extraTargets: [{protocol: 'tcp', host: '127.0.0.1', port: 9001}], reachability: {checkedAt: '2026-12-04T00:00:00.000Z', reachable: true, timeoutMs: 1000},
        materials: [{name: 'statement.md', sha256: 'a'.repeat(64), bytes: STATEMENT.length}, {name: 'app.bin', sha256: 'b'.repeat(64), bytes: 4}], materialsDir: x},
      {id: 'Y', title: null, target: {protocol: 'tcp', host: 'svc.internal', port: 9000}, reachability: null, materials: [], materialsDir: dir('Y')},
      {id: 'Z', title: 'No target', target: null, reachability: null, materials: Array.from({length: 20}, (_, i) => ({name: `m${i}.txt`, sha256: 'c'.repeat(64), bytes: 1})), materialsDir: dir('Z')},
    ];
  };
  const judgeX = (): CompletionJudge => ({id: 'judge', scope: 'scope-x', timeoutMs: 5000, limits: {attempts: {kind: 'unlimited'}}, submit: async () => ({})});

  it('shows every prepared challenge, sanitized, on the first turn of an empty run; versions, unchanged, delta on submission change, compaction', async () => {
    const judges = {X: judgeX()};
    const {service, store, prepare, root} = setup({store: true, judges, challenges: challenges()});
    expect(service.executionSnapshot()).toHaveLength(0);
    const first = await prepare('root', {placement: 'chat.message', messageID: 'm1'});
    const full = body(first.text);
    expect(full.mode).toBe('full');
    expect(full.workbook.challenges).toEqual([]); // empty workbook, still no active challenge
    expect(full.intake.deployment).toEqual({mode: 'local-docker'});
    expect(full.intake.callback).toMatchObject({status: 'unconfigured'});
    expect(full.intake.challenges.map((c: any) => c.id)).toEqual(['X', 'Y', 'Z']);
    const [x, y, z] = full.intake.challenges;
    expect(x.target).toEqual({protocol: 'http', endpoint: 'http://127.0.0.1:8080'});
    expect(x.extra_target_count).toBe(1);
    expect(x.reachability_checked_at).toBe('2026-12-04T00:00:00.000Z');
    expect(Array.from(x.title as string).length).toBeLessThanOrEqual(120);
    expect(x.materials).toEqual({count: 2, names: ['statement.md', 'app.bin']});
    expect(x.submission_snapshot).toMatchObject({judge_available: true, allowed: true, oracle_first: {eligible_now: true}});
    expect(y.target).toEqual({protocol: 'tcp', endpoint: 'svc.internal:9000'});
    expect(y).not.toHaveProperty('extra_target_count');
    expect(y.submission_snapshot).toMatchObject({judge_available: false, oracle_first: {eligible_now: false}});
    expect(z).toMatchObject({title: 'No target', target: null, materials: {count: 20}});
    expect(z.materials.names).toHaveLength(16);
    for (const forbidden of [STATEMENT, RUN_SECRET, 'token=', 'q-secret', 'user:pw', root, 'materialsDir', '/path'])
      expect(first.text).not.toContain(forbidden);
    expect(JSON.stringify(full.workbook).length).toBeLessThanOrEqual(8000);

    // Stable state: unchanged.
    expect(await prepare('root', {placement: 'chat.message', messageID: 'm2', visibleVersion: first.version})).toEqual({version: first.version, unchanged: true});

    // A submission state change invalidates the version and resends intake as a delta.
    judges.X.limits = {attempts: {kind: 'limited', max: 1}};
    const changed = await prepare('root', {placement: 'chat.message', messageID: 'm3', visibleVersion: first.version});
    expect(changed.version).not.toBe(first.version);
    const delta = body(changed.text);
    expect(delta).toMatchObject({mode: 'delta', base_version: first.version});
    expect(delta).not.toHaveProperty('workbook');
    expect(delta.intake.challenges[0].submission_snapshot).toMatchObject({remaining: 1, oracle_first: {eligible_now: false, verification_required_reasons: ['fewer than 2 submission attempts remaining']}});

    // Compaction always sends the full view with intake.
    const compact = body((await prepare('root', {placement: 'compacting', visibleVersion: changed.version})).text);
    expect(compact.mode).toBe('full');
    expect(compact.intake.challenges).toHaveLength(3);
    await service.stopAll('test');
    store!.close();
  });

  it('sends workbook delta and intake together when both change, and keeps the workbook within 8000 characters', async () => {
    const judges = {X: judgeX()};
    const {service, store, prepare, inject} = setup({store: true, judges, challenges: challenges()});
    const first = await prepare('root', {placement: 'chat.message', messageID: 'm1'});
    inject('solver-x', 'domain-solver', 'X');
    inject('solver-y', 'domain-solver', 'Y');
    for (const session of ['solver-x', 'solver-y'])
      for (let i = 0; i < 20; i++) await service.handle(session, 'tool.execute', {tool: 'recon.note', callID: `${session}-${i}`, args: {slot: 'facts', text: `fact ${i} `.padEnd(300, 'f')}});
    judges.X.limits = {attempts: {kind: 'unlimited'}, cooldownMs: 5};
    const next = body((await prepare('root', {placement: 'chat.message', messageID: 'm2', visibleVersion: first.version})).text);
    expect(next.mode).toBe('delta');
    expect(next.workbook.mode).toBe('entries');
    expect(next.intake.challenges[0].submission_snapshot.oracle_first.verification_required_reasons).toEqual(['submission cooldown or block']);
    const full = body((await prepare('root', {placement: 'compacting'})).text);
    expect(JSON.stringify(full.workbook).length).toBeLessThanOrEqual(8000);
    expect(full.intake.challenges).toHaveLength(3);
    // The workbook header carries the enriched submission facts too.
    const header = full.workbook.challenges.find((c: any) => c.challenge === 'X');
    expect(JSON.stringify(header)).toContain('oracle_first');
    await service.stopAll('test');
    store!.close();
  });

  it('never gives intake to the Recovery Critic', async () => {
    const judges = {X: judgeX()};
    const {service, store, prepare, inject} = setup({store: true, judges, challenges: challenges()});
    inject('critic', 'recovery-critic');
    inject('solver-x', 'domain-solver', 'X');
    await service.handle('solver-x', 'tool.execute', {tool: 'recon.note', callID: 'n1', args: {slot: 'facts', text: 'a fact'}});
    const critic = await prepare('critic', {placement: 'chat.message', messageID: 'c1'});
    expect(body(critic.text)).not.toHaveProperty('intake');
    expect(critic.text).not.toContain('"intake"');
    const compact = await prepare('critic', {placement: 'compacting'});
    expect(body(compact.text)).not.toHaveProperty('intake');
    await service.stopAll('test');
    store!.close();
  });

  it('carries intake on the workbook-off Coordinator path, versioned by its digest', async () => {
    const judges = {X: judgeX()};
    const {service, prepare} = setup({workbook: false, judges, challenges: challenges()});
    const first = await prepare('root', {placement: 'chat.message', messageID: 'm1'});
    const full = body(first.text);
    expect(full).not.toHaveProperty('workbook');
    expect(full.intake.challenges.map((c: any) => c.id)).toEqual(['X', 'Y', 'Z']);
    expect(first.text).not.toContain(STATEMENT);
    expect(await prepare('root', {placement: 'chat.message', messageID: 'm2', visibleVersion: first.version})).toEqual({version: first.version, unchanged: true});
    judges.X.limits = {attempts: {kind: 'limited', max: 2}};
    const changed = await prepare('root', {placement: 'chat.message', messageID: 'm3', visibleVersion: first.version});
    expect(changed.version).not.toBe(first.version);
    expect(body(changed.text).intake.challenges[0].submission_snapshot.remaining).toBe(2);
    await service.stopAll('test');
  });
});

describe('non-blocking file laundering warning on recon.note (role-compression design §3.4)', () => {
  const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';
  // Role-review design §3.6 (r22): a refutation without a non-blank scope gets a second, independent non-blocking warning after the laundering one.
  const NO_SCOPE = 'refuted entry omits scope; state the exact tested scope, layer, or filter criteria so later reviews do not over-generalize';
  it('warns when tested premises cite only file artifacts, not when they cite job/http publications; the write always succeeds', async () => {
    const {service, store, inject} = setup({store: true});
    inject('solver-x', 'domain-solver', 'X');
    const pub = (kind: string) => ({ref: randomUUID(), sha256: 'd'.repeat(64), size: 4, source: {kind, run: 'R', challenge: 'X', sessionID: 'solver-x', execution: 'ex-solver-x', resource: 'r'}});
    const file = pub('file'), job = pub('job'), http = pub('http');
    (service as any).publicationSnapshot = () => [file, job, http];
    let n = 0;
    const note = (args: Record<string, unknown>) => service.handle('solver-x', 'tool.execute', {tool: 'recon.note', callID: `w${++n}`, args}) as Promise<any>;
    const tested = (ref: string) => [{statement: 'observed in the experiment output', status: 'tested', refs: [ref]}];

    // Original samples (no scope): the laundering warning comes first, the missing-scope warning second.
    const laundered = await note({slot: 'refuted', text: 'route A does not apply', evidence_refs: [file.ref], premises: tested(file.ref)});
    expect(laundered).toHaveProperty('id');
    expect(laundered.warnings).toEqual([LAUNDERING, NO_SCOPE]);
    const hyp = await note({slot: 'hypotheses', status: 'refuted', text: 'route B refuted', evidence_refs: [file.ref], premises: tested(file.ref)});
    expect(hyp.warnings).toEqual([LAUNDERING, NO_SCOPE]);

    for (const ref of [job.ref, http.ref]) {
      const direct = await note({slot: 'refuted', text: `route refuted by ${ref.slice(0, 4)}`, evidence_refs: [ref], premises: tested(ref)});
      expect(direct.warnings).toEqual([NO_SCOPE]);
    }
    const mixed = await note({slot: 'refuted', text: 'route C refuted', evidence_refs: [file.ref, job.ref], premises: [{statement: 'both', status: 'tested', refs: [file.ref, job.ref]}]});
    expect(mixed.warnings).toEqual([NO_SCOPE]);
    const fact = await note({slot: 'facts', text: 'a fact citing a file', evidence_refs: [file.ref]});
    expect(fact).not.toHaveProperty('warnings');
    // Bare job:/http: handles are still not content evidence.
    await expect(note({slot: 'refuted', text: 'bare handle', evidence_refs: ['job:abc'], premises: tested('job:abc')})).rejects.toThrow('evidence_refs must be complete refs');

    // Scoped controls: the laundering warning stands on its own, and a direct execution ref gets no warnings key at all.
    const scope = 'tested layer and input form of the synthetic experiment';
    const scopedFile = await note({slot: 'refuted', text: 'route D does not apply', scope, evidence_refs: [file.ref], premises: tested(file.ref)});
    expect(scopedFile.warnings).toEqual([LAUNDERING]);
    const scopedHyp = await note({slot: 'hypotheses', status: 'refuted', text: 'route E refuted', scope, evidence_refs: [file.ref], premises: tested(file.ref)});
    expect(scopedHyp.warnings).toEqual([LAUNDERING]);
    for (const ref of [job.ref, http.ref]) {
      const direct = await note({slot: 'refuted', text: `scoped route refuted by ${ref.slice(0, 4)}`, scope, evidence_refs: [ref], premises: tested(ref)});
      expect(direct).toHaveProperty('id');
      expect(direct).not.toHaveProperty('warnings');
    }
    const entries = service.audit.filter(a => a.op === 'workbook.entry');
    expect(entries.map(a => (a.detail as any).tested_non_exec)).toEqual([1, 1, 0, 0, 0, undefined, 1, 1, 0, 0]);
    await service.stopAll('test');
    store!.close();
  });
});
