import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { type ControlService, PRODUCT_DISABLED_ROLES, ROLES, formatSalvageLine, SALVAGE_LINE_MAX_BYTES, type ExecutionSalvageSummary, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { CompletionRequests, type CompletionJudge, type SubmissionLimits } from '../../apps/launcher/src/completion-tools.js';
import { extractDisabledRoles, START_MESSAGE } from '../../apps/launcher/src/launch.js';
import { prepareRun } from '../../apps/launcher/src/run-prep.js';
import { readMaterial } from '../../apps/launcher/src/intake-tools.js';
import { startControlRpc } from '../../apps/launcher/src/control-rpc.js';
import { agentPermission, createPluginHarness, readProductConfig } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createNativeFixture } from './helpers/native-dispatch-fixture.js';
import { createControlHarness, jsonBytes, messageOf, parseContext, buildControlService } from './helpers/control-service-harness.js';
import { bindSession } from './helpers/bound-service.js';
import { internalsOf, spyOnInternal } from './helpers/control-service-internals.js';

// Role compression, dispatch and team integration (V17-P5b): the role-compression design §2-§5, the Coordinator
// stop contract and the G team integration flows. Synthetic data only; no model runtime, no container, no external network.
const SECRET = 'synthetic-store-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const ACTIVE_SUBAGENTS = 'active subagents: domain-solver, verifier, recovery-critic'; // V4 §2.1: engineer disabled
const body = parseContext;

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });

interface SetupOptions {
  disabled?: boolean; store?: boolean; workbook?: boolean; maxSolvers?: number;
  judges?: Record<string, CompletionJudge>; challenges?: (dir: string) => any[];
}
function setup(o: SetupOptions = {}) {
  const h = createControlHarness(temp, {
    runId: 'R',
    budget: { maxModelCalls: 50, maxObservableTokens: 100000 },
    // Half a minute off a whole minute: remaining_min cannot change during a test.
    expiresInMs: 30 * 60000 + 30000,
    challengeLayout: 'workspace',
    challenges: o.challenges ? (dir => o.challenges!(dir)) : [{ id: 'X' }, { id: 'Y' }],
    ...(o.store ? { store: { redactions: [SECRET] } } : {}),
    ...(o.workbook === false ? { context: { workbook: false } } : {}),
    ...(o.disabled === false ? {} : { disabledRoles: PRODUCT_DISABLED_ROLES }),
    ...(o.maxSolvers !== undefined ? { maxConcurrentSolversPerChallenge: o.maxSolvers } : {}),
    ...(o.judges ? { completionJudges: o.judges } : {}),
    redactions: [RUN_SECRET]
  });
  const service = h.service, store = h.store;
  const inject = (id: string, role: string, challengeId?: string, state = 'running') => {
    h.bindDirect(id, role, challengeId);
    internalsOf(service).executions.set(`ex-${id}`, { ref: `ex-${id}`, childID: id, role: role as never, state: state as never, run: 'R', parent: 'root', callID: `call-${id}`, challengeId, delivered: true, source: { status: 'conflict' } as never } as never);
  };
  const assign = (role: string, challenge?: string, session = 'root') =>
    h.execute(session, 'challenge.assign', { role, ...(challenge ? { challenge } : {}) }, { callID: `assign-${randomUUID()}` });
  const task = (callID: string, args: Record<string, unknown>, session = 'root') => h.before(session, 'task', args, { callID });
  /** Native dispatch + first child hook: the child binds to the exact creation call. */
  const dispatch = async (callID: string, child: string, role: string, challenge?: string, background = false) => {
    await h.dispatch(child, { role, background, callID, ...(challenge ? { challenge } : {}) });
  };
  const prepare = (session: string, input: Record<string, unknown>) => h.prepare(session, input);
  return { root: h.dir, store, service, inject, assign, task, dispatch, prepare, setIdentity: h.setIdentity };
}

describe('dual-layer role authorization (role-compression design §2)', () => {
  it('extracts disable: true product roles and passes them through launch; the start message no longer routes through Intake', () => {
    expect([...PRODUCT_DISABLED_ROLES]).toEqual(['intake', 'recon', 'reference', 'strategy', 'engineer']);
    expect(ROLES).toHaveLength(10); // historical parse set stays whole
    expect(extractDisabledRoles({ recon: { disable: true }, intake: { disable: true, description: 'x' }, coordinator: { mode: 'primary' }, strategy: { disable: 'true' }, unknown: { disable: true } }))
      .toEqual(['intake', 'recon']);
    // V15: the native v2 key is `disabled`; the v1 spelling is still read so a legacy map never re-enables a role.
    expect(extractDisabledRoles({ recon: { disabled: true }, intake: { disabled: true, description: 'x' }, coordinator: { mode: 'primary' }, strategy: { disabled: 'true' }, engineer: { disabled: false, disable: true }, unknown: { disabled: true } }))
      .toEqual(['intake', 'recon', 'engineer']);
    for (const value of [undefined, null, 'agent', [], { recon: null }]) expect(extractDisabledRoles(value)).toEqual([]);
    expect(START_MESSAGE).not.toContain('Intake');
    const product = join(__dirname, '../../product/opencode/opencode.json');
    if (existsSync(product)) {
      const config = JSON.parse(readFileSync(product, 'utf8')) as { agents?: unknown };
      expect(extractDisabledRoles(config.agents).sort()).toEqual([...PRODUCT_DISABLED_ROLES, 'static-analyst'].sort()); // V14: opt-in role, shipped disabled
    }
  });

  it('refuses disabled roles at challenge.assign/unassign (both layers), new task dispatch and resume, naming the active subagents', async () => {
    const { service, assign, task } = setup();
    for (const role of PRODUCT_DISABLED_ROLES) {
      await expect(assign(role, 'X')).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
      await expect(service.handle('root', 'tool.before', { tool: 'ctf_challenge_assign', callID: `b-${role}`, args: { role, challenge: 'X' } })).rejects.toThrow('role disabled');
      await expect(service.handle('root', 'tool.execute', { tool: 'challenge.unassign', callID: `u-${role}`, args: { role } })).rejects.toThrow('role disabled');
      await expect(task(`new-${role}`, { subagent_type: role })).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
      await expect(task(`resume-${role}`, { subagent_type: role, task_id: `old-${role}`, background: false })).rejects.toThrow('role disabled');
    }
    // An unknown role still names only the active subagents.
    await expect(task('bogus', { subagent_type: 'nobody' })).rejects.toThrow('subagent_type must be one of: domain-solver, verifier, recovery-critic');
    expect(service.audit.filter(a => a.op === 'dispatch.register')).toHaveLength(0);
    await service.stopAll('test');
  });

  it('refuses a disabled-role session at binding and at direct tool execution', async () => {
    const { service, inject, setIdentity } = setup({ store: true });
    setIdentity('late-recon', 'recon');
    await expect(service.handle('late-recon', 'chat.message', { agent: 'recon' })).rejects.toThrow('denied: dispatch: role disabled');
    expect(service.bindings.has('late-recon')).toBe(false);
    inject('old-recon', 'recon', 'X');
    await expect(service.handle('old-recon', 'tool.execute', { tool: 'recon.read', callID: 'r1', args: {} })).rejects.toThrow('denied: dispatch: role disabled');
    await expect(service.handle('old-recon', 'tool.execute', { tool: 'recon.note', callID: 'r2', args: { slot: 'facts', text: 'late fact' } })).rejects.toThrow('role disabled');
    await expect(service.handle('old-recon', 'tool.before', { tool: 'ctf_workspace_list', callID: 'r3', args: {} })).rejects.toThrow('role disabled');
    inject('old-intake', 'intake');
    await expect(service.handle('old-intake', 'tool.execute', { tool: 'challenge.list', callID: 'i1', args: {} })).rejects.toThrow('role disabled');
    await service.stopAll('test');
  });

  it('keeps the active roles dispatchable and historical recon workbook entries readable', async () => {
    const { service, store, dispatch, assign, task, inject, prepare, root } = setup({ store: true });
    // History written by a run whose product still enabled Recon (same store and run id).
    const historic = buildControlService({ client: { session: {} } as never, runId: 'R', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), experienceStore: store!,
      expiresAt: Date.now() + 60000, budget: { maxModelCalls: 5, maxObservableTokens: 1000 }, challenges: internalsOf(service).options.challenges });
    temp.register(() => historic.stopAll('test'));
    bindSession(historic, 'hist-recon', 'recon', 'X');
    await historic.handle('hist-recon', 'tool.execute', { tool: 'recon.note', callID: 'h1', args: { slot: 'facts', text: 'historical recon fact' } });
    await historic.stopAll('test');

    await dispatch('c-solver', 'solver-1', 'domain-solver', 'X');
    await expect(task('c-critic', { subagent_type: 'recovery-critic' })).resolves.toMatchObject({ allowed: true });
    await expect(service.handle('solver-1', 'tool.execute', { tool: 'recon.note', callID: 'n1', args: { slot: 'candidate', text: 'synthetic candidate' } })).resolves.toHaveProperty('id');
    // V4 §2.1: engineer is a disabled product role; the Domain Solver packages its own candidate.
    await expect(assign('engineer', 'X')).rejects.toThrow(`denied: dispatch: role disabled. ${ACTIVE_SUBAGENTS}`);
    await expect(service.handle('root', 'tool.before', { tool: 'ctf_challenge_assign', callID: 'v1', args: { role: 'verifier', challenge: 'X' } })).rejects.toThrow('verification version');

    const solverView = await prepare('solver-1', { placement: 'chat.message', messageID: 'p1' });
    expect(solverView.text).toContain('historical recon fact');
    const coordinatorView = body((await prepare('root', { placement: 'chat.message', messageID: 'p2' })).text);
    expect(JSON.stringify(coordinatorView.workbook)).toContain('historical recon fact');
    inject('critic', 'recovery-critic');
    expect((await prepare('critic', { placement: 'chat.message', messageID: 'p3' })).text).toContain('historical recon fact');
    await service.stopAll('test');
  });
});

describe('single active domain-solver per challenge (role-compression design §3.2)', () => {
  const DENIAL = 'active domain-solver already exists for challenge. wait for or stop the active domain-solver execution before dispatching another on the same challenge';
  const coordinator2 = (service: ControlService) =>
    service.bindings.set('coord-2', { sessionID: 'coord-2', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now() });

  it('counts a pending dispatch with an unknown start, once, and frees the slot when the start fails', async () => {
    const { service, assign, task } = setup();
    coordinator2(service);
    await assign('domain-solver', 'X');
    await task('c1', { subagent_type: 'domain-solver', background: true }); // pending, execution starting, no child yet
    await expect(assign('domain-solver', 'X', 'coord-2')).rejects.toThrow(DENIAL);
    await expect(assign('domain-solver', 'Y', 'coord-2')).resolves.toMatchObject({ challenge: 'Y' });
    await service.handle('coord-2', 'tool.execute', { tool: 'challenge.unassign', callID: 'u1', args: { role: 'domain-solver' } });
    await service.handle('root', 'task.event', { callID: 'c1', state: 'error', error: 'native start failed' });
    await expect(assign('domain-solver', 'X', 'coord-2')).resolves.toMatchObject({ challenge: 'X' });
    await service.stopAll('test');
  });

  it('does not double-count an execution and its pending entry (limit 2 admits a second, refuses a third)', async () => {
    const { service, assign, task } = setup({ maxSolvers: 2 });
    coordinator2(service);
    await assign('domain-solver', 'X');
    await task('c1', { subagent_type: 'domain-solver', background: true });
    await assign('domain-solver', 'X', 'coord-2');
    await task('c2', { subagent_type: 'domain-solver', background: true }, 'coord-2');
    service.bindings.set('coord-3', { ...service.bindings.get('coord-2')!, sessionID: 'coord-3' });
    await expect(assign('domain-solver', 'X', 'coord-3')).rejects.toThrow(DENIAL);
    await service.stopAll('test');
  });

  it('refuses at dispatch time too: a declaration made before another solver became active cannot start a second one', async () => {
    const { service, assign, task } = setup();
    coordinator2(service);
    await assign('domain-solver', 'X', 'coord-2'); // declared while the challenge was free
    await assign('domain-solver', 'X');
    await task('c1', { subagent_type: 'domain-solver', background: false });
    await expect(task('c2', { subagent_type: 'domain-solver', background: false }, 'coord-2')).rejects.toThrow(DENIAL);
    await service.stopAll('test');
  });

  it('refuses while another solver execution is starting or running, allows different challenges, and frees the slot after settlement or task.stop', async () => {
    const { service, inject, dispatch, assign, task } = setup();
    inject('other', 'domain-solver', 'X', 'starting');
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    internalsOf(service).executions.get('ex-other')!.state = 'running';
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    await expect(dispatch('cy', 'solver-y', 'domain-solver', 'Y')).resolves.toBeUndefined(); // concurrent on another challenge
    internalsOf(service).executions.get('ex-other')!.state = 'completed';
    await dispatch('cx', 'solver-x', 'domain-solver', 'X');
    await expect(assign('domain-solver', 'X')).rejects.toThrow(DENIAL);
    const stopped = await service.handle('root', 'tool.execute', { tool: 'task.stop', callID: 'stop-1', args: { task_id: 'solver-x' } }) as { state: string };
    expect(stopped.state).toBe('stopped');
    await expect(assign('domain-solver', 'X')).resolves.toMatchObject({ challenge: 'X' });
    await expect(task('cx2', { subagent_type: 'domain-solver' })).resolves.toMatchObject({ allowed: true });
    await service.stopAll('test');
  });

  it('refuses a cross-session resume of a solver while a different solver on the same challenge is active', async () => {
    const { service, inject, dispatch, task } = setup();
    await dispatch('c1', 'solver-1', 'domain-solver', 'X', true);
    const first = [...internalsOf(service).executions.values()].find((e: any) => e.childID === 'solver-1');
    first!.state = 'completed';
    inject('other', 'domain-solver', 'X', 'running');
    await expect(task('resume-1', { subagent_type: 'domain-solver', task_id: 'solver-1' })).rejects.toThrow(DENIAL);
    internalsOf(service).executions.get('ex-other')!.state = 'completed';
    await expect(task('resume-2', { subagent_type: 'domain-solver', task_id: 'solver-1' })).resolves.toMatchObject({ allowed: true });
    // The resumed session itself is now running: the existing same-session rule still refuses a duplicate resume.
    await expect(task('resume-3', { subagent_type: 'domain-solver', task_id: 'solver-1' })).rejects.toThrow('denied: dispatch');
    await service.stopAll('test');
  });

  it('turns off with 0', async () => {
    const { service, inject, assign } = setup({ maxSolvers: 0 });
    inject('other', 'domain-solver', 'X', 'running');
    await expect(assign('domain-solver', 'X')).resolves.toMatchObject({ challenge: 'X' });
    await service.stopAll('test');
  });
});

describe('submission snapshot (role-compression design §3.3)', () => {
  const judge = (limits: SubmissionLimits | undefined, submit: CompletionJudge['submit']): CompletionJudge => ({ id: 'judge', scope: 'scope-1', timeoutMs: 5000, limits, submit });
  const reply = (status: string, extra: Record<string, unknown> = {}) => async ({ intent, challenge }: { intent: string; challenge: string }) => ({ intent, challenge, status, completed: status === 'accepted', ...extra });
  const requests = () => new CompletionRequests(temp.tempDir('snapshot-'));
  const bytes = (s: string) => async () => Buffer.from(s);
  const noop = () => undefined;

  it('reports the oracle-first eligibility with the same non-content rules as request()', async () => {
    const r = requests();
    const none = r.submissionSnapshot('R', 'X', undefined);
    expect(none).toMatchObject({ judge_available: false, allowed: false, in_flight: false, unknown_pending: false, oracle_first: { eligible_now: false } });
    expect(none.oracle_first.verification_required_reasons).toContain('no judge');
    expect(none).not.toHaveProperty('at');

    const open = judge({ attempts: { kind: 'unlimited' } }, reply('accepted'));
    expect(r.submissionSnapshot('R', 'X', open)).toEqual({ judge_available: true, allowed: true, remaining: null, next_allowed_at: null, in_flight: false, unknown_pending: false, reasons: [],
      oracle_first: { eligible_now: true, verification_required_reasons: [] } });
    expect(r.submissionSnapshot('R', 'X', open)).toEqual(r.submissionSnapshot('R', 'X', open)); // no volatile field

    // V4 §2.4: limited attempts admit oracle-first with at least 2 remaining.
    const limited = r.submissionSnapshot('R', 'X', judge({ attempts: { kind: 'limited', max: 3 } }, reply('accepted')));
    expect(limited).toMatchObject({ allowed: true, remaining: 3, oracle_first: { eligible_now: true, verification_required_reasons: [] } });
    const last = r.submissionSnapshot('R', 'X', judge({ attempts: { kind: 'limited', max: 1 } }, reply('accepted')));
    expect(last).toMatchObject({ allowed: true, remaining: 1, oracle_first: { eligible_now: false, verification_required_reasons: ['fewer than 2 submission attempts remaining'] } });
    const cooldown = r.submissionSnapshot('R', 'X', judge({ attempts: { kind: 'unlimited' }, cooldownMs: 1000 }, reply('accepted')));
    expect(cooldown).toMatchObject({ allowed: true, oracle_first: { eligible_now: false, verification_required_reasons: ['submission cooldown or block'] } });
    const blocked = r.submissionSnapshot('R', 'X', judge({ attempts: { kind: 'unlimited' }, blockedReason: 'synthetic block' }, reply('accepted')));
    expect(blocked.allowed).toBe(false);
    expect(blocked.oracle_first.verification_required_reasons).toEqual(['submission cooldown or block', 'synthetic block']);
  });

  it('records a prior wrong_answer, and request() still re-checks live rules independently of a snapshot', async () => {
    const r = requests(), wrong = judge({ attempts: { kind: 'unlimited' } }, reply('rejected', { rejection: 'wrong_answer' }));
    const before = r.submissionSnapshot('R', 'X', wrong);
    expect(before.oracle_first.eligible_now).toBe(true);
    await expect(r.request('R', { challenge: 'X', version: 'v1' }, wrong, bytes('first'), noop)).resolves.toMatchObject({ state: 'confirmed', rejection: 'wrong_answer' });
    const after = r.submissionSnapshot('R', 'X', wrong);
    expect(after).toMatchObject({ allowed: true, oracle_first: { eligible_now: false, verification_required_reasons: ['prior wrong_answer'] } });
    // The stale eligible snapshot authorizes nothing: different bytes go to the Verifier path; the same bytes hit history.
    await expect(r.request('R', { challenge: 'X', version: 'v2' }, wrong, bytes('second'), noop)).rejects.toThrow('verification required: prior wrong_answer');
    await expect(r.request('R', { challenge: 'X', version: 'v3' }, wrong, bytes('first'), noop)).resolves.toMatchObject({ state: 'confirmed', version: 'v1' });

    // An eligible snapshot taken under unlimited rules; the rules change before request(): request() refuses live.
    const changing = judge({ attempts: { kind: 'unlimited' } }, reply('accepted'));
    expect(r.submissionSnapshot('R', 'Y', changing).oracle_first.eligible_now).toBe(true);
    changing.limits = { attempts: { kind: 'limited', max: 1 } };
    await expect(r.request('R', { challenge: 'Y', version: 'v1' }, changing, bytes('y'), noop)).rejects.toThrow('verification required: fewer than 2 submission attempts remaining');
  });

  it('shows in_flight while a submission runs and unknown_pending after an unrelated reply', async () => {
    const r = requests();
    let release!: (value: unknown) => void;
    const slow = judge({ attempts: { kind: 'unlimited' } }, ({ intent, challenge }) => new Promise(resolve => { release = () => resolve({ intent, challenge, status: 'accepted', completed: true }); }));
    const work = r.request('R', { challenge: 'X', version: 'v1' }, slow, bytes('candidate'), noop);
    await new Promise(resolve => setTimeout(resolve, 20));
    const during = r.submissionSnapshot('R', 'X', slow);
    expect(during).toMatchObject({ in_flight: true, unknown_pending: true, allowed: false, oracle_first: { eligible_now: false } });
    expect(during.reasons).toContain('pending same challenge');
    await expect(r.request('R', { challenge: 'X', version: 'v2' }, slow, bytes('other'), noop)).rejects.toThrow('completion pending same challenge');
    release(undefined);
    await expect(work).resolves.toMatchObject({ state: 'confirmed', solved: true });
    expect(r.submissionSnapshot('R', 'X', slow)).toMatchObject({ in_flight: false, unknown_pending: false });

    const bad = judge({ attempts: { kind: 'unlimited' } }, async () => ({ unrelated: true }));
    await expect(r.request('R', { challenge: 'Z', version: 'v1' }, bad, bytes('z'), noop)).resolves.toMatchObject({ state: 'unknown' });
    const unknown = r.submissionSnapshot('R', 'Z', bad);
    expect(unknown).toMatchObject({ in_flight: false, unknown_pending: true, allowed: false });
    expect(unknown.oracle_first.verification_required_reasons).toContain('unknown same challenge; no resend');
    expect(() => r.request('R', { challenge: 'Z', version: 'v2' }, bad, bytes('z2'), noop)).toThrow('unknown same challenge; no resend');
  });
});

describe('Coordinator-only intake projection (role-compression design §3.1)', () => {
  const STATEMENT = 'synthetic statement body that must stay out of the projection';
  const challenges = () => (root: string) => {
    const dir = (id: string) => { const d = join(root, 'workspace', id, 'materials'); mkdirSync(d, { recursive: true }); return d; };
    const x = dir('X');
    writeFileSync(join(x, 'statement.md'), STATEMENT);
    return [
      { id: 'X', title: `Synthetic web ${RUN_SECRET} ${'t'.repeat(200)}`, target: { protocol: 'http', url: 'http://user:pw@127.0.0.1:8080/path?token=q-secret', host: '127.0.0.1', port: 8080 },
        extraTargets: [{ protocol: 'tcp', host: '127.0.0.1', port: 9001 }], reachability: { checkedAt: '2026-12-04T00:00:00.000Z', reachable: true, timeoutMs: 1000 },
        materials: [{ name: 'statement.md', sha256: 'a'.repeat(64), bytes: STATEMENT.length }, { name: 'app.bin', sha256: 'b'.repeat(64), bytes: 4 }], materialsDir: x },
      { id: 'Y', title: null, target: { protocol: 'tcp', host: 'svc.internal', port: 9000 }, reachability: null, materials: [], materialsDir: dir('Y') },
      { id: 'Z', title: 'No target', target: null, reachability: null, materials: Array.from({ length: 20 }, (_, i) => ({ name: `m${i}.txt`, sha256: 'c'.repeat(64), bytes: 1 })), materialsDir: dir('Z') },
    ];
  };
  const judgeX = (): CompletionJudge => ({ id: 'judge', scope: 'scope-x', timeoutMs: 5000, limits: { attempts: { kind: 'unlimited' } }, submit: async () => ({}) });

  it('shows every prepared challenge, sanitized, on the first turn of an empty run; versions, unchanged, delta on submission change, compaction', async () => {
    const judges = { X: judgeX() };
    const { service, prepare, root } = setup({ store: true, judges, challenges: challenges() });
    expect(service.executionSnapshot()).toHaveLength(0);
    const first = await prepare('root', { placement: 'chat.message', messageID: 'm1' });
    const full = body(first.text);
    expect(full.mode).toBe('full');
    expect(full.workbook.challenges).toEqual([]); // empty workbook, still no active challenge
    expect(full.intake.deployment).toEqual({ mode: 'local-docker' });
    expect(full.intake.callback).toMatchObject({ status: 'unconfigured' });
    expect(full.intake.challenges.map((c: any) => c.id)).toEqual(['X', 'Y', 'Z']);
    const [x, y, z] = full.intake.challenges;
    expect(x.target).toEqual({ protocol: 'http', endpoint: 'http://127.0.0.1:8080' });
    expect(x.extra_target_count).toBe(1);
    expect(x.reachability_checked_at).toBe('2026-12-04T00:00:00.000Z');
    expect(Array.from(x.title as string).length).toBeLessThanOrEqual(120);
    expect(x.materials).toEqual({ count: 2, names: ['statement.md', 'app.bin'] });
    expect(x.submission_snapshot).toMatchObject({ judge_available: true, allowed: true, oracle_first: { eligible_now: true } });
    expect(y.target).toEqual({ protocol: 'tcp', endpoint: 'svc.internal:9000' });
    expect(y).not.toHaveProperty('extra_target_count');
    expect(y.submission_snapshot).toMatchObject({ judge_available: false, oracle_first: { eligible_now: false } });
    expect(z).toMatchObject({ title: 'No target', target: null, materials: { count: 20 } });
    expect(z.materials.names).toHaveLength(16);
    for (const forbidden of [STATEMENT, RUN_SECRET, 'token=', 'q-secret', 'user:pw', root, 'materialsDir', '/path'])
      expect(first.text).not.toContain(forbidden);
    expect(JSON.stringify(full.workbook).length).toBeLessThanOrEqual(8000);

    // Stable state: unchanged.
    expect(await prepare('root', { placement: 'chat.message', messageID: 'm2', visibleVersion: first.version })).toEqual({ version: first.version, unchanged: true });

    // A submission state change invalidates the version and resends intake as a delta.
    judges.X.limits = { attempts: { kind: 'limited', max: 1 } };
    const changed = await prepare('root', { placement: 'chat.message', messageID: 'm3', visibleVersion: first.version });
    expect(changed.version).not.toBe(first.version);
    const delta = body(changed.text);
    expect(delta).toMatchObject({ mode: 'delta', base_version: first.version });
    expect(delta).not.toHaveProperty('workbook');
    expect(delta.intake.challenges[0].submission_snapshot).toMatchObject({ remaining: 1, oracle_first: { eligible_now: false, verification_required_reasons: ['fewer than 2 submission attempts remaining'] } });

    // Compaction always sends the full view with intake.
    const compact = body((await prepare('root', { placement: 'compacting', visibleVersion: changed.version })).text);
    expect(compact.mode).toBe('full');
    expect(compact.intake.challenges).toHaveLength(3);
    await service.stopAll('test');
  });

  it('sends workbook delta and intake together when both change, and keeps the workbook within 8000 characters', async () => {
    const judges = { X: judgeX() };
    const { service, prepare, inject } = setup({ store: true, judges, challenges: challenges() });
    const first = await prepare('root', { placement: 'chat.message', messageID: 'm1' });
    inject('solver-x', 'domain-solver', 'X');
    inject('solver-y', 'domain-solver', 'Y');
    for (const session of ['solver-x', 'solver-y'])
      for (let i = 0; i < 20; i++) await service.handle(session, 'tool.execute', { tool: 'recon.note', callID: `${session}-${i}`, args: { slot: 'facts', text: `fact ${i} `.padEnd(300, 'f') } });
    judges.X.limits = { attempts: { kind: 'unlimited' }, cooldownMs: 5 };
    const next = body((await prepare('root', { placement: 'chat.message', messageID: 'm2', visibleVersion: first.version })).text);
    expect(next.mode).toBe('delta');
    expect(next.workbook.mode).toBe('entries');
    expect(next.intake.challenges[0].submission_snapshot.oracle_first.verification_required_reasons).toEqual(['submission cooldown or block']);
    const full = body((await prepare('root', { placement: 'compacting' })).text);
    expect(JSON.stringify(full.workbook).length).toBeLessThanOrEqual(8000);
    expect(full.intake.challenges).toHaveLength(3);
    // The workbook header carries the enriched submission facts too.
    const header = full.workbook.challenges.find((c: any) => c.challenge === 'X');
    expect(JSON.stringify(header)).toContain('oracle_first');
    await service.stopAll('test');
  });

  it('never gives intake to the Recovery Critic', async () => {
    const judges = { X: judgeX() };
    const { service, prepare, inject } = setup({ store: true, judges, challenges: challenges() });
    inject('critic', 'recovery-critic');
    inject('solver-x', 'domain-solver', 'X');
    await service.handle('solver-x', 'tool.execute', { tool: 'recon.note', callID: 'n1', args: { slot: 'facts', text: 'a fact' } });
    const critic = await prepare('critic', { placement: 'chat.message', messageID: 'c1' });
    expect(body(critic.text)).not.toHaveProperty('intake');
    expect(critic.text).not.toContain('"intake"');
    const compact = await prepare('critic', { placement: 'compacting' });
    expect(body(compact.text)).not.toHaveProperty('intake');
    await service.stopAll('test');
  });

  it('carries intake on the workbook-off Coordinator path, versioned by its digest', async () => {
    const judges = { X: judgeX() };
    const { service, prepare } = setup({ workbook: false, judges, challenges: challenges() });
    const first = await prepare('root', { placement: 'chat.message', messageID: 'm1' });
    const full = body(first.text);
    expect(full).not.toHaveProperty('workbook');
    expect(full.intake.challenges.map((c: any) => c.id)).toEqual(['X', 'Y', 'Z']);
    expect(first.text).not.toContain(STATEMENT);
    expect(await prepare('root', { placement: 'chat.message', messageID: 'm2', visibleVersion: first.version })).toEqual({ version: first.version, unchanged: true });
    judges.X.limits = { attempts: { kind: 'limited', max: 2 } };
    const changed = await prepare('root', { placement: 'chat.message', messageID: 'm3', visibleVersion: first.version });
    expect(changed.version).not.toBe(first.version);
    expect(body(changed.text).intake.challenges[0].submission_snapshot.remaining).toBe(2);
    await service.stopAll('test');
  });
});

describe('file laundering warning and refutation scope on recon.note (role-compression design §3.4, V19 B2a)', () => {
  const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';
  const SCOPE_REQUIRED = 'refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
  it('refuses unscoped refutations, and warns when scoped tested premises cite only file artifacts rather than job/http publications', async () => {
    const { service, inject } = setup({ store: true });
    inject('solver-x', 'domain-solver', 'X');
    const pub = (kind: string) => ({ ref: randomUUID(), sha256: 'd'.repeat(64), size: 4, source: { kind, run: 'R', challenge: 'X', sessionID: 'solver-x', execution: 'ex-solver-x', resource: 'r' } });
    const file = pub('file'), job = pub('job'), http = pub('http');
    Reflect.set(service, 'publicationSnapshot', () => [file, job, http]);
    let n = 0;
    type NoteResult = {id?: number; warnings?: string[]};
    const note = (args: Record<string, unknown>) => service.handle('solver-x', 'tool.execute', { tool: 'recon.note', callID: `w${++n}`, args }).then(result => result as NoteResult);
    const tested = (ref: string) => [{ statement: 'observed in the experiment output', status: 'tested', refs: [ref] }];
    const scope = 'tested layer and input form of the synthetic experiment';

    // Five unscoped refutation shapes are refused before any write, including job/http and mixed evidence refs.
    const unscoped: Record<string, unknown>[] = [
      { slot: 'refuted', text: 'route A does not apply', evidence_refs: [file.ref], premises: tested(file.ref) },
      { slot: 'hypotheses', status: 'refuted', text: 'route B refuted', evidence_refs: [file.ref], premises: tested(file.ref) },
      { slot: 'refuted', text: 'route refuted by job', evidence_refs: [job.ref], premises: tested(job.ref) },
      { slot: 'refuted', text: 'route refuted by http', evidence_refs: [http.ref], premises: tested(http.ref) },
      { slot: 'refuted', text: 'route C refuted', evidence_refs: [file.ref, job.ref], premises: [{ statement: 'both', status: 'tested', refs: [file.ref, job.ref] }] },
    ];
    for (const args of unscoped) await expect(note(args)).rejects.toThrow(SCOPE_REQUIRED);

    // Six legal scoped writes in order: the laundering warning stands on its own, execution refs get no warnings key,
    // a mixed file+job premise is not laundering, and an unscoped fact is unchanged.
    const scopedFile = await note({ slot: 'refuted', text: 'route D does not apply', scope, evidence_refs: [file.ref], premises: tested(file.ref) });
    expect(scopedFile).toHaveProperty('id');
    expect(scopedFile.warnings).toEqual([LAUNDERING]);
    const scopedHyp = await note({ slot: 'hypotheses', status: 'refuted', text: 'route E refuted', scope, evidence_refs: [file.ref], premises: tested(file.ref) });
    expect(scopedHyp.warnings).toEqual([LAUNDERING]);
    const directJob = await note({ slot: 'refuted', text: `scoped route refuted by ${job.ref.slice(0, 4)}`, scope, evidence_refs: [job.ref], premises: tested(job.ref) });
    expect(directJob).toHaveProperty('id');
    expect(directJob).not.toHaveProperty('warnings');
    const directHttp = await note({ slot: 'refuted', text: `scoped route refuted by ${http.ref.slice(0, 4)}`, scope, evidence_refs: [http.ref], premises: tested(http.ref) });
    expect(directHttp).toHaveProperty('id');
    expect(directHttp).not.toHaveProperty('warnings');
    const scopedMixed = await note({ slot: 'refuted', text: 'route C refuted', scope, evidence_refs: [file.ref, job.ref], premises: [{ statement: 'both', status: 'tested', refs: [file.ref, job.ref] }] });
    expect(scopedMixed).toHaveProperty('id');
    expect(scopedMixed).not.toHaveProperty('warnings');
    const fact = await note({ slot: 'facts', text: 'a fact citing a file', evidence_refs: [file.ref] });
    expect(fact).toHaveProperty('id');
    expect(fact).not.toHaveProperty('warnings');
    // Bare job:/http: handles are still not content evidence; a scope lets the call reach the evidence_refs refusal.
    await expect(note({ slot: 'refuted', text: 'bare handle', scope, evidence_refs: ['job:abc'], premises: tested('job:abc') })).rejects.toThrow('evidence_refs must be complete refs');

    const entries = service.audit.filter(a => a.op === 'workbook.entry');
    expect(entries).toHaveLength(6);
    expect(entries.map(a => (a.detail as {tested_non_exec?: number}).tested_non_exec)).toEqual([1, 1, 0, 0, 0, undefined]);
    await service.stopAll('test');
  });
});

// Coordinator stop contract (g-coordinator-stop): synthetic data and loopback targets only.
async function coordinatorFixture(target?: string) {
  const h = createControlHarness(temp, {
    runId: 'coordinator-stop',
    budget: { maxModelCalls: 100, maxObservableTokens: 1000, allowAsyncJobs: true },
    expiresInMs: 60000,
    challenges: [{ id: 'X', target: target ?? null }]
  });
  const c = h.service;
  async function bind(id: string, role = 'recon') {
    let version: string | undefined;
    if (role === 'verifier') {
      if (![...c.bindings.values()].some(b => b.role === 'engineer')) await bind('d-engineer', 'engineer');
      const engineer = [...c.bindings.values()].find(b => b.role === 'engineer')!.sessionID;
      await h.execute(engineer, 'workspace.write', { path: 'work/d-input', content: 'x' }, { callID: 'd-input-write' });
      const a = await h.execute(engineer, 'artifact.publish', { source: 'file', path: 'work/d-input' }, { callID: 'd-input-publish' }) as { ref: string };
      const p = await h.execute(engineer, 'package.publish', { candidate: { ref: a.ref, start: 0, end: 1 }, files: [], extraction: 'all', premises: [] }, { callID: 'd-package-publish' }) as { version: string };
      version = p.version;
    }
    const challenge = ['recon', 'engineer', 'domain-solver', 'verifier'].includes(role) ? 'X' : undefined;
    await h.dispatch(id, {
      role, challenge, version, background: role === 'engineer' || role === 'verifier',
      callID: `dispatch-${id}`, toolAfter: role === 'engineer' || role === 'verifier'
    });
  }
  await bind('a'); await bind('b');
  return { c, bind, abort: h.abort, dir: h.dir };
}
async function coordExec(c: ControlService, id: string, tool: string, args: object, callID = `call-${Math.random()}`) {
  await c.handle(id, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, args, callID });
  return c.handle(id, 'tool.execute', { tool, args, callID });
}

it('Coordinator product plugin stops only owned child, idempotently through real RPC', async () => {
  const { c, abort } = await coordinatorFixture(); const rpc = await startControlRpc((id, op, input, signal) => c.handle(id, op, input, signal)); temp.register(rpc.close);
  const h = createPluginHarness({ controlUrl: rpc.url, controlToken: rpc.token, tools: ['task.stop'] });
  async function stop() { return h.run('task.stop', { task_id: 'a' }, { sessionID: 'root', callID: `stop-${Math.random()}`, signal: new AbortController().signal }); }
  const results = await Promise.all([stop(), stop()]); expect(results.map(r => JSON.parse(r.output).state)).toEqual(['stopped', 'stopped']);
  expect(abort.mock.calls.filter(([p]) => (p as { sessionID: string }).sessionID === 'a')).toHaveLength(1);
  expect(c.bindings.get('a')?.state).toBe('revoked'); expect(c.bindings.get('b')?.state).toBe('active');
  await expect(c.handle('a', 'model.call', { agent: 'recon' })).rejects.toThrow('session revoked');
});
it('rejects every other role in before and execute, forged/other parent/run/expired handles', async () => {
  const { c, bind, abort } = await coordinatorFixture();
  for (const role of ['intake', 'recon', 'reference', 'strategy', 'domain-solver', 'engineer', 'verifier', 'recovery-critic']) { const id = `role-${role}`; await bind(id, role); for (const op of ['tool.before', 'tool.execute']) await expect(c.handle(id, op, { tool: op === 'tool.before' ? 'ctf_task_stop' : 'task.stop', args: { task_id: 'a' } })).rejects.toThrow('tool not permitted'); }
  for (const task_id of ['root', 'no-such-child', null, 9]) await expect(coordExec(c, 'root', 'task.stop', { task_id })).rejects.toThrow('task handle');
  c.bindings.get('a')!.parentID = 'foreign'; await expect(coordExec(c, 'root', 'task.stop', { task_id: 'a' })).rejects.toThrow('task handle'); c.bindings.get('a')!.parentID = 'root';
  c.bindings.get('a')!.expiresAt = Date.now() - 1; await expect(coordExec(c, 'root', 'task.stop', { task_id: 'a' })).rejects.toThrow('task expired');
  const other = await coordinatorFixture(); await other.bind('foreign-run'); await expect(coordExec(c, 'root', 'task.stop', { task_id: 'foreign-run' })).rejects.toThrow('task handle'); expect(abort).not.toHaveBeenCalled();
});
it('execute rechecks ownership and expiry after before approval', async () => {
  const { c } = await coordinatorFixture(); await c.handle('root', 'tool.before', { tool: 'ctf_task_stop', args: { task_id: 'a' } }); c.bindings.get('a')!.expiresAt = Date.now() - 1;
  await expect(c.handle('root', 'tool.execute', { tool: 'task.stop', args: { task_id: 'a' } })).rejects.toThrow('task expired');
});
it('cancels blocked HTTP and delivered process group, retains output, sibling continues', async () => {
  let entered!: () => void; const ready = new Promise<void>(r => entered = r); const target = createServer((_q, r) => { r.writeHead(200); r.write('held'); entered(); }); await new Promise<void>(r => target.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { target.closeAllConnections(); target.close(() => r()); }));
  const url = `http://127.0.0.1:${(target.address() as { port: number }).port}`; const { c, dir } = await coordinatorFixture(url);
  const argv = [process.execPath, '-e', "const ch=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});require('fs').writeFileSync('grandchild.pid',String(ch.pid));console.log('retained');setInterval(()=>{},1000)"];
  await coordExec(c, 'a', 'job.run', { argv, wait_ms: 0 }, 'delivered'); const peer = await coordExec(c, 'b', 'job.run', { argv, wait_ms: 0 }, 'peer') as { job: string };
  const pid = async (id: string) => Number(await readFile(join(dir, 'X/work', id, 'grandchild.pid'), 'utf8')); await vi.waitFor(async () => { expect(await pid('a')).toBeGreaterThan(0); expect(await pid('b')).toBeGreaterThan(0); }); const a = await pid('a'), b = await pid('b');
  const http = coordExec(c, 'a', 'http.request', { url, timeout_ms: 30000 }, 'http').catch(e => String(e)); await ready;
  expect(await coordExec(c, 'root', 'task.stop', { task_id: 'a' })).toMatchObject({ state: 'stopped', resources: 'settled', sessionAbort: 'confirmed' }); expect(await http).toContain('cancelled'); expect(() => process.kill(a, 0)).toThrow(); expect(() => process.kill(b, 0)).not.toThrow();
  expect(await coordExec(c, 'b', 'job.read', { job: peer.job, stream: 'stdout' })).toMatchObject({ state: 'running' }); expect(c.resourceSnapshot().find(r => r.callID === 'delivered')).toMatchObject({ state: 'settled', result: 'cancelled' });
  const outputs = await import('node:fs/promises').then(fs => fs.readdir(join(dir, 'state/jobs/a'))); expect(outputs.length).toBe(1);
});
it('completed jobs remain exited when stopped; abort failure and unknown reap never claim stopped', async () => {
  const { c, abort } = await coordinatorFixture(); await coordExec(c, 'a', 'job.run', { argv: [process.execPath, '-e', 'console.log("done")'], wait_ms: 1000 }, 'done');
  abort.mockRejectedValueOnce(new Error('fixture abort unavailable'));
  expect(await coordExec(c, 'root', 'task.stop', { task_id: 'a' })).toMatchObject({ state: 'unknown', resources: 'settled', sessionAbort: 'unknown' }); expect(c.resourceSnapshot().find(r => r.callID === 'done')).toMatchObject({ state: 'settled', result: 'exited' });
  const realKill = process.kill.bind(process); await coordExec(c, 'b', 'job.run', { argv: ['sleep', '30'], wait_ms: 0 }, 'unknown'); const spy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => pid < 0 && signal === 0 ? true : realKill(pid, signal));
  try { expect(await coordExec(c, 'root', 'task.stop', { task_id: 'b' })).toMatchObject({ state: 'unknown', resources: 'unknown' }); expect(c.resourceSnapshot().find(r => r.callID === 'unknown')).toMatchObject({ state: 'unknown', result: 'cleanup_unknown' }); } finally { spy.mockRestore(); }
}, 10000);
it('stop waits outside global queue, rechecks parent expiry and retains unknown abort without retry', async () => {
  const { c, abort } = await coordinatorFixture(); let release!: (value: { data: boolean }) => void; abort.mockImplementationOnce(() => new Promise(r => release = r));
  const first = coordExec(c, 'root', 'task.stop', { task_id: 'a' }); await vi.waitFor(() => expect(c.bindings.get('a')?.state).toBe('revoked'));
  expect(await c.handle('b', 'model.call', { agent: 'recon' })).toMatchObject({ role: 'recon' });
  release({ data: true }); expect(await first).toMatchObject({ state: 'stopped' });
  await c.handle('root', 'tool.before', { tool: 'ctf_task_stop', args: { task_id: 'b' } }); c.bindings.get('root')!.expiresAt = Date.now() - 1;
  await expect(c.handle('root', 'tool.execute', { tool: 'task.stop', args: { task_id: 'b' } })).rejects.toThrow('binding lapsed'); expect(c.bindings.get('b')?.state).toBe('active');
});
it('actual completion and stop race settles resource exactly once and repeated stop does not abort twice', async () => {
  const { c, dir, abort } = await coordinatorFixture(); const argv = [process.execPath, '-e', "console.log('ready');const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync('finish')){clearInterval(t);process.exit(0)}},5)"];
  await coordExec(c, 'a', 'job.run', { argv, wait_ms: 0 }, 'race');
  const rows = c.resourceSnapshot(); const job = rows.find(r => r.callID === 'race')!.job!;
  await vi.waitFor(async () => expect(await coordExec(c, 'a', 'job.read', { job, stream: 'stdout' })).toMatchObject({ data: Buffer.from('ready\n').toString('base64') }));
  const { writeFile } = await import('node:fs/promises'); await Promise.all([writeFile(join(dir, 'X/work/a/finish'), 'done'), coordExec(c, 'root', 'task.stop', { task_id: 'a' })]);
  expect(c.resourceSnapshot().find(r => r.callID === 'race')?.state).toBe('settled'); expect(c.audit.filter(r => r.op === 'tool.settled' && (r.detail as { callID: string })?.callID === 'race')).toHaveLength(1);
  await coordExec(c, 'root', 'task.stop', { task_id: 'a' }); expect(abort.mock.calls.filter(([p]) => (p as { sessionID: string }).sessionID === 'a')).toHaveLength(1);
});
it('tool visibility grants stop exclusively to Coordinator', async () => {
  const config = readProductConfig(); const roles = Object.keys(config.agents).filter(role => config.agents[role]!.permissions); expect(roles).toContain('coordinator');
  for (const role of roles) expect(agentPermission(config, role, 'ctf_task_stop') === 'allow').toBe(role === 'coordinator');
  expect(config.permissions.some(r => r.action === 'ctf_task_stop' && r.effect === 'allow')).toBe(false);
});
it('an unreturned SDK abort is bounded and cached as unknown, with no blind retry', async () => {
  const { c, abort } = await coordinatorFixture(); abort.mockImplementationOnce(() => new Promise(() => {})); vi.useFakeTimers();
  try { const stopped = coordExec(c, 'root', 'task.stop', { task_id: 'a' }); await vi.advanceTimersByTimeAsync(4001); expect(await stopped).toMatchObject({ state: 'unknown', sessionAbort: 'unknown' }); expect(await coordExec(c, 'root', 'task.stop', { task_id: 'a' })).toMatchObject({ state: 'unknown', alreadyStopped: true }); expect(abort.mock.calls.filter(([p]) => (p as { sessionID: string }).sessionID === 'a')).toHaveLength(1); } finally { vi.useRealTimers(); }
});

// G team integration (g-team-integration): real run preparation, workspace reads and role permissions.
async function teamFixture() {
  const dir = realpathSync(temp.tempDir('g-team-'));
  await mkdir(join(dir, 'evidence'));
  await writeFile(join(dir, 'binary.bin'), Buffer.from([0, 255, 1, 2, 3, 4, 5, 6, 7]));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'a'.repeat(32767) + '界'.repeat(20), materials: ['binary.bin'] }] }));
  const challenges = await prepareRun({ challengesPath: join(dir, 'challenges.json'), workspace: join(dir, 'workspace'), evidence: join(dir, 'evidence'), secrets: [] });
  const h = createControlHarness(temp, {
    dir,
    budget: { maxModelCalls: 100, maxObservableTokens: 10000, allowParallelStaticAnalysis: true },
    expiresInMs: 60000,
    challenges: () => challenges
  });
  const c = h.service;
  async function bind(id: string, role: string) {
    let version: string | undefined;
    if (role === 'verifier') {
      const engineer = [...c.bindings.values()].find(b => b.role === 'engineer')!.sessionID;
      await h.execute(engineer, 'workspace.write', { path: 'work/d-input', content: 'x' }, { callID: 'd-input-write' });
      const a = await h.execute(engineer, 'artifact.publish', { source: 'file', path: 'work/d-input' }, { callID: 'd-input-publish' }) as { ref: string };
      const p = await h.execute(engineer, 'package.publish', { candidate: { ref: a.ref, start: 0, end: 1 }, files: [], extraction: 'all', premises: [] }, { callID: 'd-package-publish' }) as { version: string };
      version = p.version;
    }
    const challenge = ['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst'].includes(role) ? 'X' : undefined;
    await h.dispatch(id, {
      role, challenge, version, background: role === 'engineer' || role === 'verifier',
      callID: `dispatch-${id}`, toolAfter: role === 'engineer' || role === 'verifier'
    });
  }
  const execute = (id: string, tool: string, args: Record<string, unknown> = {}) => h.call(id, tool, args);
  return { c, dir, challenges, bind, execute };
}

// Missing first-bind preparation or a common work root breaks real E materials and session isolation.
it('E prepareRun binds the real materials and prepares separate work before first admission', async () => {
  const { c, dir, challenges, bind, execute } = await teamFixture();
  await bind('intake', 'intake');
  expect(await execute('intake', 'challenge.list')).toMatchObject({ challenges: [{ id: 'X' }] });
  await bind('solver', 'domain-solver'); await bind('engineer', 'engineer');
  expect(challenges[0]!.materialsDir).toBe(join(dir, 'workspace/X/materials'));
  for (const id of ['solver', 'engineer']) {
    expect(c.bindings.get(id)).toMatchObject({ challengeId: 'X' });
    expect((await import('node:fs/promises').then(fs => fs.stat(join(dir, 'workspace/X/work', id)))).isDirectory()).toBe(true);
    await expect(c.handle(id, 'model.call', { agent: id === 'solver' ? 'domain-solver' : 'engineer' })).resolves.toHaveProperty('admitNo');
  }
  await execute('solver', 'workspace.write', { path: 'work/private.txt', content: 'solver only' });
  await execute('engineer', 'workspace.write', { path: 'work/private.txt', content: 'engineer only' });
  expect(await readFile(join(dir, 'workspace/X/work/solver/private.txt'), 'utf8')).toBe('solver only');
  expect(await execute('engineer', 'workspace.read', { path: 'work/private.txt' })).toMatchObject({ text: 'engineer only' });
  await expect(execute('engineer', 'workspace.read', { path: 'work/../solver/private.txt' })).rejects.toThrow('workspace path');
  await expect(execute('engineer', 'workspace.read', { path: join(dir, 'workspace/X/work/solver/private.txt') })).rejects.toThrow('workspace path');
  for (const path of ['materials/statement.md', 'published/fake.txt']) await expect(execute('engineer', 'workspace.write', { path, content: 'no' })).rejects.toThrow();
});

// Divergent page/cursor/binary handling would make Intake and Solver see different pinned evidence.
it('E and G read the same UTF-8 pages and binary signature and reject escaping links', async () => {
  const { dir, challenges, bind, execute } = await teamFixture(); await bind('solver', 'domain-solver');
  for (const path of ['statement.md', 'binary.bin']) {
    let cursor: string | undefined;
    do {
      const e = await readMaterial(challenges, { id: 'X', path, cursor });
      const g = await execute('solver', 'workspace.read', { path: `materials/${path}`, cursor }) as Record<string, unknown>;
      const { id: _id, path: _path, ...expected } = e;
      expect(g).toEqual({ path: `materials/${path}`, ...expected });
      cursor = 'nextCursor' in e ? e.nextCursor ?? undefined : undefined;
    } while (cursor);
  }
  await expect(readMaterial(challenges, { id: 'X', path: 'statement.md', cursor: '32768' })).rejects.toThrow('cursor');
  await expect(execute('solver', 'workspace.read', { path: 'materials/statement.md', cursor: '32768' })).rejects.toThrow('cursor');
  await symlink(join(dir, 'binary.bin'), join(challenges[0]!.materialsDir, 'escape'));
  await expect(readMaterial(challenges, { id: 'X', path: 'escape' })).rejects.toThrow('material path');
  await expect(execute('solver', 'workspace.read', { path: 'materials/escape' })).rejects.toThrow('workspace path');
});

// Progress notes are human-review aids, not a second judge: only the existing Critic and Coordinator may write them.
it('records bounded Critic judgement and Coordinator decision separately and denies other roles', async () => {
  const { c, bind, execute } = await teamFixture();
  await bind('critic', 'recovery-critic');
  const digest = await execute('critic', 'progress.read', { limit: 5 }) as { schema: string; eventCount: number; recent: unknown[] };
  expect(digest.schema).toBe('progress-digest/v1');
  expect(digest.eventCount).toBeGreaterThan(0);
  expect(digest.recent.length).toBeLessThanOrEqual(5);

  const capabilityGap = { kind: 'harness_contract', detail: 'Synthetic job has no network access' };
  const note = {
    stage: 'recovery', route: 'redirect', summary: 'job reached its network boundary',
    blocker: 'network unavailable to job', repeatedRoute: 'job.run/call-a', nextAction: 'review the local inputs',
    capabilityGap
  };
  const critic = await execute('critic', 'progress.note', note);
  expect(critic).toMatchObject({ source: 'recovery-critic', route: 'redirect', capabilityGap });
  const decision = await execute('root', 'progress.note', {
    stage: 'recovery', route: 'continue', summary: 'accepted redirect', nextAction: 'revise experiment'
  }) as { source: string; route: string };
  expect(decision).toMatchObject({ source: 'coordinator', route: 'continue' });
  const notes = c.audit.filter(record => record.op === 'progress.note');
  expect(notes.map(record => record.role)).toEqual(['recovery-critic', 'coordinator']);
  expect(notes[0]?.detail).toMatchObject({ capabilityGap });

  await bind('solver', 'domain-solver');
  await expect(execute('solver', 'progress.read', {})).rejects.toThrow('tool not permitted');
  await expect(execute('solver', 'progress.note', note)).rejects.toThrow('tool not permitted');
  await expect(execute('critic', 'progress.note', { stage: 'solve', route: 'loop', summary: 'bad route' })).rejects.toThrow('progress route');
  await expect(execute('critic', 'progress.note', { stage: 'solve', route: 'continue', summary: 'bad gap', capabilityGap: { kind: 'magic', detail: 'x' } })).rejects.toThrow('progress capability gap');
});

// C must deny direct execution as well as hook visibility; Verifier keeps local recomputation only.
it('enforces all ten roles at both hooks and execution, with independent Verifier work', async () => {
  const { bind, execute, c } = await teamFixture();
  // V14: the static-analyst has a challenge and a workspace, yet is refused exactly like the roles without one.
  for (const role of ['intake', 'reference', 'strategy', 'recovery-critic', 'static-analyst']) {
    await bind(role, role);
    for (const tool of ['workspace.write', 'job.run', 'http.request']) {
      await expect(execute(role, tool, { path: 'work/x', content: 'no', argv: [process.execPath, '-e', ''], url: 'http://127.0.0.1:1' })).rejects.toThrow('tool not permitted');
      await expect(c.handle(role, 'tool.execute', { tool, callID: `bypass-${role}-${tool}`, args: {} })).rejects.toThrow('tool not permitted');
    }
  }
  for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) {
    await bind(role, role);
    await execute(role, 'workspace.write', { path: 'work/own.txt', content: role });
    expect(await execute(role, 'workspace.read', { path: 'work/own.txt' })).toMatchObject({ text: role });
    const prepared = role === 'verifier' ? await execute(role, 'package.prepare', {}) as { preparation: string } : undefined;
    const result = await execute(role, 'job.run', { ...(prepared ? { preparation: prepared.preparation } : {}), argv: [process.execPath, '-e', 'console.log(6*7)'], timeout_ms: 3000 });
    expect(result).toMatchObject({ state: 'exited', exitCode: 0 });
    if (role === 'engineer' || role === 'verifier') {
      await expect(execute(role, 'http.request', { url: 'http://127.0.0.1:1' })).rejects.toThrow('tool not permitted');
      await expect(c.handle(role, 'tool.execute', { tool: 'http.request', callID: `direct-${role}`, args: {} })).rejects.toThrow('tool not permitted');
    }
  }
  await expect(execute('root', 'workspace.write', { path: 'work/x', content: 'no' })).rejects.toThrow('tool not permitted');
  await expect(execute('verifier', 'workspace.read', { path: 'work/../domain-solver/own.txt' })).rejects.toThrow('workspace path');
});

it('gates workspace.diff like workspace.read at hooks and execution and keeps each session private', async () => {
  const { bind, execute, c, dir } = await teamFixture();
  for (const role of ['intake', 'reference', 'strategy', 'recovery-critic']) await bind(role, role);
  for (const id of ['root', 'intake', 'reference', 'strategy', 'recovery-critic']) {
    await expect(execute(id, 'workspace.diff', { a: 'materials/statement.md', b: 'materials/statement.md' })).rejects.toThrow('tool not permitted');
    await expect(c.handle(id, 'tool.execute', { tool: 'workspace.diff', callID: `direct-${id}`, args: {} })).rejects.toThrow('tool not permitted');
  }
  for (const role of ['recon', 'domain-solver', 'engineer', 'verifier']) {
    await bind(role, role);
    await execute(role, 'workspace.write', { path: 'work/before', content: 'old\n' });
    await execute(role, 'workspace.write', { path: 'work/after', content: role + '\n' });
    expect(await execute(role, 'workspace.diff', { a: 'work/before', b: 'work/after' })).toMatchObject({
      differences: [{ type: 'changed', a: { line: 1, text: 'old\n' }, b: { line: 1, text: role + '\n' } }], truncated: false
    });
  }
  await symlink(join(dir, 'workspace/X/work/domain-solver/after'), join(dir, 'workspace/X/work/verifier/link'));
  for (const path of ['.', 'work/../domain-solver/after', join(dir, 'workspace/X/work/domain-solver/after'), 'work/link']) {
    for (const side of ['a', 'b']) await expect(execute('verifier', 'workspace.diff',
      { a: 'work/before', b: 'work/after', [side]: path })).rejects.toThrow('workspace path');
  }
});

// V14-2C contract tests: the inventory handed back with a locally stopped child.
const RUN = 'critic-run';
/** Loopback target: /hold never answers, /binary is not text, /status/<n> sets the status, /long is several pages, the rest echoes a marker. */
async function criticTarget() {
  const server = createServer((req, res) => {
    const [, first, value] = req.url!.split('/');
    if (first === 'hold') return;
    if (first === 'status') res.statusCode = Number(value);
    res.end(first === 'binary' ? Buffer.from([0, 255, 254, 1]) : first === 'long' ? '旗'.repeat(30_000) : `body ${first} ${SECRET}`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  temp.register(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function criticFixture({ budget = {} as Partial<RunBudget>, url = null as string | null, promptAsync = async (_input: any): Promise<unknown> => ({ data: undefined }) } = {}) {
  const f = createNativeFixture(temp, { runId: RUN, budget, url, ids: ['X', 'Y'], store: {}, redactions: [SECRET], isolationNoticeAckMs: 1000, promptAsync });
  return { ...f, notice: f.failedNotice };
}

describe('V14-2C inventory of a locally stopped child', { timeout: 20_000 }, () => {
  const on = { allowIsolationSalvageSummary: true, maxChildReliabilityStops: 4 };
  const CAP = { solverClosureAfterModelCalls: 1, solverClosureGraceCalls: 1 };
  const LINE = /^salvage\(exec=[0-9a-f-]{36}\): pub=\d+ wb=\d+ http=\d+\/\d+ job=\d+\/\d+\/\d+ unk=\d+/;
  /** A child with one publication, one workbook entry, two http answers, one failed request and two ended jobs. */
  async function worked(budget: Partial<RunBudget>, background = true, options: { promptAsync?: (input: any) => Promise<unknown> } = {}) {
    const f = criticFixture({ url: await criticTarget(), budget: { ...on, ...budget }, ...options });
    await f.dispatch('s', { background });
    await f.write('s', 'work/a.txt', `content ${SECRET}`);
    const ref = await f.publish('s', 'work/a.txt');
    await f.exec('s', 'recon.note', { slot: 'facts', text: 'synthetic observation' });
    await f.http('s', 'status/200'); await f.http('s', 'status/404');
    await f.exec('s', 'http.request', { url: `${internalsOf(f.c).options.challenges![0]!.target!.url}/hold`, timeout_ms: 200 }).catch(() => undefined);
    await f.job('s', `process.stdout.write('${SECRET}')`); await f.job('s', 'process.exitCode = 3');
    return { ...f, ref, line: (extra = '') => `salvage(exec=${f.execution('s').ref}): pub=1 wb=1 http=2/1 job=2/0/0 unk=0${extra} refs=[${ref}]` };
  }
  const summary = { published: 1, workbookEntries: 1, http: { ok: 2, failed: 1, statusCodes: { 200: 1, 404: 1 } }, job: { exited: 2, timedOut: 0, other: 0, exitCodes: [0, 3] }, cleanupUnknown: 0 };

  it('isolation: the wake carries the sealed line and is still received as one completion notice', async () => {
    const f = await worked({});
    await f.isolate('s');
    const text = f.prompt.mock.calls[0]![0].parts[0].text as string;
    expect(text).toContain(`\n${f.line()}\n</background-result>`);
    expect(f.ops('model.child_isolated')).toMatchObject([{ allow: true, detail: { salvage: { execution: f.execution('s').ref, publishedRefs: [f.ref], ...summary } } }]);
    const reply = await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'wake-1', parts: f.prompt.mock.calls[0]![0].parts }) as any;
    expect(reply.completionDisplays).toHaveLength(1);
    expect(reply.completionDisplays[0]).toMatchObject({ ref: f.execution('s').ref, localStop: { refs: [f.ref] } });
    // The line is in the text already, so it is not repeated beside it.
    expect(reply.completionDisplays[0]).not.toHaveProperty('salvage');
    expect(JSON.stringify([text, f.ops('model.child_isolated'), f.ops('task.result')])).not.toContain(SECRET);
    expect(() => structuredClone(f.c.executionSnapshot())).not.toThrow();
  });

  it('closure cap: the wake and the settled audit record carry it', async () => {
    const f = await worked(CAP);
    for (let i = 0; i < 2; i++) await f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' });
    expect(await messageOf(f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' }))).toBe('denied: solver closure: grace budget exhausted');
    await vi.waitFor(() => expect(f.ops('solver.closure.cap.settled')).toHaveLength(1));
    expect(f.ops('solver.closure.cap.settled')[0]).toMatchObject({ allow: true, detail: { challengeId: 'X', execution: f.execution('s').ref, stopState: 'stopped', salvage: summary } });
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toContain(f.line());
  });

  it('a native notice during the stop is answered at once from the current counts, and the sealed record follows unchanged by it', async () => {
    const f = await worked({ allowAsyncJobs: true });
    await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    let release!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { release = () => r({ data: true }); }));
    const stopping = f.isolate('s');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const { completionDisplays: [display] } = await f.notice('s', 'native-1');
    expect(display.salvage).toMatch(LINE);
    expect(display.salvage).toContain(' stop_pending=true');
    release();
    await stopping;
    expect(f.ops('model.child_isolated')).toMatchObject([{ detail: { salvage: { job: { exited: 2, other: 1 } } } }]);
    expect((f.ops('model.child_isolated')[0]!.detail as any).salvage).not.toHaveProperty('stopPending');
    expect((f.ops('task.result')[0]!.detail as any).salvage).toBe(display.salvage);
    expect(f.ops('model.child_isolated.wake')).toMatchObject([{ detail: { outcome: 'already_delivered' } }]);
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a synchronous hand-back does not wait for the child stop', async () => {
    const f = await worked({}, false);
    let release!: () => void;
    f.client.session.abort.mockImplementationOnce(() => new Promise(r => { release = () => r({ data: true }); }));
    const stopping = f.isolate('s');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const callID = f.execution('s').callID;
    const reply = await f.c.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: 's', parentSessionId: 'root' }, output: '<task id="s" state="error">aborted</task>' }) as any;
    expect(reply.syncDisplay).toMatchObject({ callID, salvage: f.line(' stop_pending=true') });
    release();
    await stopping;
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('a failed child stop is stated, and counts stay those of the moment', async () => {
    const f = await worked(CAP);
    for (let i = 0; i < 2; i++) await f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' });
    spyOnInternal(f.c, 'stopChild').mockRejectedValue(new Error('synthetic stop failure'));
    await messageOf(f.c.handle('s', 'model.call', { agent: 'domain-solver', messageID: 'u' }));
    await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(1));
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toContain(f.line(' stop_failed=true'));
    expect(f.ops('solver.closure.cap.settled')).toMatchObject([{ allow: false, reason: 'stop failed', detail: { salvage: { stopFailed: true, ...summary } } }]);
    vi.restoreAllMocks();
  });

  it('a call whose cleanup stays unknown is counted as such, and a late confirmation does not move it', async () => {
    const f = await worked({ allowAsyncJobs: true });
    const { job } = await f.job('s', 'setInterval(() => {}, 1000)', { wait_ms: 0 });
    const resource = [...internalsOf(f.c).resources.values()].find((r: any) => r.job === job);
    internalsOf(f.c).settleResource(resource as never, 'cleanup_unknown');
    await f.isolate('s');
    expect(resource!.state).toBe('settled');
    expect(f.ops('model.child_isolated')).toMatchObject([{ detail: { salvage: { ...summary, cleanupUnknown: 1 } } }]);
  });

  it('off by default: no line, no new audit fields, and the notice text of before', async () => {
    const f = await worked({ allowIsolationSalvageSummary: undefined, ...CAP });
    await f.isolate('s');
    expect(f.prompt.mock.calls[0]![0].parts[0].text).toBe(`<background-result kind="subagent" sessionID="s" state="error" description="[ctf:${f.execution('s').ref}]">\n` +
      'Host isolated background child session (child_model_request_timeout). Check workbook, publications and remaining budget before deciding next step.\n</background-result>');
    expect(JSON.stringify(f.c.audit)).not.toContain('salvage');
    expect(f.ops('solver.closure.cap.settled')).toEqual([]);
    expect(internalsOf(f.c).salvageReady.size).toBe(0);
  });

  it('the line never exceeds its byte cap: refs go first, counts are clamped, and the fixed part stays whole', () => {
    const ref = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const s: ExecutionSalvageSummary = { execution: ref(0), published: 9, publishedRefs: Array.from({ length: 9 }, (_, i) => ref(i + 1)), workbookEntries: 2, http: { ok: 3, failed: 4, statusCodes: {} },
      job: { exited: 5, timedOut: 6, other: 7, exitCodes: [] }, cleanupUnknown: 8 };
    const line = formatSalvageLine(s);
    expect(line).toBe(`salvage(exec=${ref(0)}): pub=9 wb=2 http=3/4 job=5/6/7 unk=8 refs=[${[1, 2, 3, 4].map(ref).join(',')}]`);
    const huge = 10 ** 15;
    const worst = formatSalvageLine({ ...s, published: huge, workbookEntries: huge, http: { ok: huge, failed: huge, statusCodes: {} }, job: { exited: huge, timedOut: huge, other: huge, exitCodes: [] }, cleanupUnknown: huge, stopPending: true, stopFailed: true });
    expect(worst).toContain('unk=999999 stop_pending=true stop_failed=true');
    for (const text of [line, worst]) { expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SALVAGE_LINE_MAX_BYTES); expect(text).not.toContain('\n'); }
    expect(formatSalvageLine({ ...s, publishedRefs: [] })).not.toContain('refs=');
  });

  it('the status table keeps at most eight keys, folding the rarest code into other', async () => {
    const f = criticFixture({ url: await criticTarget(), budget: on });
    await f.dispatch('s');
    for (const status of [200, 200, 201, 202, 203, 206, 400, 401, 403, 404]) await f.http('s', `status/${status}`);
    await f.isolate('s');
    const { statusCodes, ok } = (f.ops('model.child_isolated')[0]!.detail as any).salvage.http;
    expect(Object.keys(statusCodes).length).toBeLessThanOrEqual(8);
    expect([ok, Object.values(statusCodes as Record<string, number>).reduce((a, b) => a + b, 0), statusCodes['200']]).toEqual([10, 10, 2]);
    expect(statusCodes.other).toBeGreaterThan(1);
    expect(jsonBytes(statusCodes)).toBeLessThan(200);
  });
});
