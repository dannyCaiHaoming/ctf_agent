import { describe, expect, it, vi } from 'vitest';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hardeningBudgetError } from '../../apps/cli/src/composition/releaseProfile.js';
import { classifyChildResult, type ChildMessage, type ChildSource } from '../../apps/launcher/src/child-result.js';
import { ControlService, familyFingerprint, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { MODEL_OUTPUT_LIMIT_LOW, outputLimitWarnings, rootContinuationTrigger } from '../../apps/launcher/src/launch.js';
import { modelUsageFinish, truncationStats } from '../../apps/launcher/src/model-reliability.js';
import { isPostCriticPending, ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { classifyRootResult, trailingContinuableTurns } from '../../apps/launcher/src/root-result.js';
import { provenanceTier } from '../../apps/launcher/src/workbook.js';
import { validateWorkspaceArgsShape } from '../../apps/launcher/src/workspace-tools.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// V18 WP-P1 host mechanical layer and the WP-P5 model/role-output parts: job reserve and per-execution job limit, child/root empty-length
// handling, call-family stagnation fingerprint, channel snapshot, stop readiness/gate, workspace path shape precheck, model.usage facts and
// role output caps. Synthetic data only; no model, no container, no network, no challenge material.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

const ROLES: ReadonlyArray<readonly [string, string, string | undefined]> = [
  ['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['solver-y', 'domain-solver', 'Y'], ['verifier-x', 'verifier', 'X'],
  ['static-x', 'static-analyst', 'X'], ['critic', 'recovery-critic', undefined]];

function hostFixture(opts: { budget?: Partial<RunBudget>; expiresInMs?: number; disabledRoles?: string[]; executions?: boolean } = {}) {
  const root = temp.tempDir('v18-host-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite')); temp.register(() => store.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({ client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    expiresAt: Date.now() + (opts.expiresInMs ?? 60 * 60000), budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, ...opts.budget } as RunBudget,
    ...(opts.disabledRoles ? { disabledRoles: opts.disabledRoles as never } : {}),
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials }, { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials }] });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of ROLES) {
    service.bindings.set(id, { sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 600000, state: 'active', boundAt: Date.now(), ...(challenge ? { challengeId: challenge } : {}) });
    if (opts.executions !== false && challenge) (service as any).executions.set(`ex-${id}`, { ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: { status: 'conflict' } });
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const before = (session: string, tool: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.before', { tool: `ctf_${tool.replaceAll('.', '_')}`, callID: `b${++n}`, args }) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const critic = (args: Record<string, unknown> = {}) => call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', ...args });
  const audit = (op: string) => service.audit.filter(a => a.op === op);
  return { service, store, call, before, note, critic, audit };
}
const QUESTION = { slot: 'questions', text: 'synthetic question' };

// ---------------------------------------------------------------- job reserve and per-execution job limit

describe('V18 job reserve and solverTurnMaxJobs', () => {
  it('non-verifier job.run stops at maxToolJobs - reserve; the Verifier keeps the reserve; precheck never consumes', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 3, verificationJobReserve: 1 } });
    const s = service as any;
    for (let i = 0; i < 3; i++) expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 3 });
    s.admittedJobs = 1;
    expect(await before('recon-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 2 });
    s.admittedJobs = 2; // the last exploration slot is gone: only the reserve remains
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    await expect(before('recon-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect(await before('verifier-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 1 });
    s.admittedJobs = 3; // a Verifier admission consumed the reserve; nothing is refunded
    await expect(before('verifier-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job limit; remainingJobs=0');
    expect(s.admittedJobs).toBe(3);
  });

  it('a Verifier that runs first consumes from the shared count; exploration is judged on the same level (no double reservation)', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 3, verificationJobReserve: 1 } });
    (service as any).admittedJobs = 1; // one Verifier admission already counted
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    (service as any).admittedJobs = 2;
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
  });

  it('absent reserve keeps the plain maxToolJobs rule', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 2 } });
    (service as any).admittedJobs = 1;
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true, remainingJobs: 1 });
  });

  it('solverTurnMaxJobs counts per execution ref, not per session; other tools stay available; a missing execution is refused', async () => {
    const { service, before } = hostFixture({ budget: { maxToolJobs: 4, solverTurnMaxJobs: 2 } });
    const jobs = (service as any).executionJobs as Map<string, number>;
    jobs.set('ex-solver-x', 2);
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect(await before('solver-x', 'workspace.list', { path: 'work' })).toMatchObject({ allowed: true });
    // A new execution of the same session starts again from zero.
    const old = (service as any).executions.get('ex-solver-x'); old.state = 'completed';
    (service as any).executions.set('ex-solver-x-2', { ...old, ref: 'ex-solver-x-2', state: 'running' });
    expect(await before('solver-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    // The other challenge's solver has its own count; recon is not limited by the solver cap.
    jobs.set('ex-solver-y', 1);
    expect(await before('solver-y', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    expect(await before('recon-x', 'job.run', { argv: ['true'] })).toMatchObject({ allowed: true });
    (service as any).executions.get('ex-solver-x-2').state = 'completed';
    await expect(before('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job execution');
  });

  it('execute admits and counts before any start; a failed start is not refunded', async () => {
    const { service, call } = hostFixture({ budget: { maxToolJobs: 4, verificationJobReserve: 1, solverTurnMaxJobs: 1 } });
    await call('solver-x', 'job.run', { argv: ['true'] }).catch(() => undefined);
    expect((service as any).admittedJobs).toBe(1);
    expect((service as any).executionJobs.get('ex-solver-x')).toBe(1);
    await expect(call('solver-x', 'job.run', { argv: ['true'] })).rejects.toThrow('job exploration limit');
    expect((service as any).admittedJobs).toBe(1);
  });
});

// ---------------------------------------------------------------- child empty-length steps

describe('V18 child result: empty length steps before a final answer', () => {
  const source: ChildSource = { status: 'associated', userMessageID: 'u', observedAt: 1, reason: 'test' };
  const user: ChildMessage = { info: { id: 'u', sessionID: 'c', role: 'user', time: { created: 1 } } };
  const step = (id: string, created: number, completed: number, finish: string, text = ''): ChildMessage =>
    ({ info: { id, sessionID: 'c', role: 'assistant', parentID: 'u', finish, time: { created, completed } }, parts: text ? [{ type: 'text', text }] : [] });

  it('earlier strictly ordered empty length steps are intermediate; the last terminal decides', () => {
    const r = classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'length'), step('a3', 6, 7, 'stop', 'final answer')], 'c', source, true);
    expect(r).toMatchObject({ assistantMessageID: 'a3', finish: 'stop', completeness: 'complete', lengthSteps: 2 });
  });

  it('all-empty length steps stay incomplete and count the final one', () => {
    const r = classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'length')], 'c', source, true);
    expect(r).toMatchObject({ assistantMessageID: 'a2', finish: 'length', completeness: 'incomplete', lengthSteps: 2 });
  });

  it('a tie, an overlap, a non-empty earlier step or no trusted completion stays ambiguous', () => {
    for (const messages of [
      [user, step('a1', 2, 4, 'length'), step('a2', 4, 5, 'stop', 'x')],
      [user, step('a1', 2, 5, 'length'), step('a2', 3, 6, 'stop', 'x')],
      [user, step('a1', 2, 3, 'length', 'partial text'), step('a2', 4, 5, 'stop', 'x')],
      [user, step('a1', 2, 3, 'stop'), step('a2', 4, 5, 'stop', 'x')]
    ]) expect(classifyChildResult(messages, 'c', source, true).reason).toBe('multiple_assistants');
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), step('a2', 4, 5, 'stop', 'x')], 'c', source, false).reason).toBe('multiple_assistants');
  });

  it('duplicate identical ids are idempotent; a conflicting duplicate is refused; a single answer carries no lengthSteps', () => {
    const final = step('a2', 4, 5, 'stop', 'x');
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), final, final], 'c', source, true)).toMatchObject({ assistantMessageID: 'a2', lengthSteps: 1 });
    expect(classifyChildResult([user, step('a1', 2, 3, 'length'), final, step('a2', 4, 5, 'stop', 'y')], 'c', source, true).reason).toBe('message_conflict');
    expect(classifyChildResult([user, final], 'c', source, false)).not.toHaveProperty('lengthSteps');
  });
});

// ---------------------------------------------------------------- root continuation

describe('V18 root continuation: length and missing_text', () => {
  const user = (id: string, t: number) => ({ info: { id, role: 'user', time: { created: t } }, parts: [] });
  const turn = (id: string, parent: string, t: number, finish: string, text = '', error?: unknown) =>
    ({ info: { id, role: 'assistant', parentID: parent, finish, ...(error ? { error } : {}), time: { created: t, completed: t + 1 } }, parts: text ? [{ type: 'text', text }] : [] });
  const judge = (messages: any[], max: number | undefined) => rootContinuationTrigger(classifyRootResult(messages), messages, max);

  it('absent maxRootContinuations keeps the HEAD rule: length only, up to two in a row', () => {
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'length')], undefined)).toBe('length');
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], undefined)).toBeUndefined();
    const three = [user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'length'), user('u3', 7), turn('a3', 'u3', 8, 'length')];
    expect(judge(three, undefined)).toBeUndefined();
  });

  it('configured: missing_text and alternating length/missing_text share one bound; 0 turns both off; errors never continue', () => {
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], 2)).toBe('missing_text');
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop', 'report')], 2)).toBeUndefined();
    const alt = [user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'stop')];
    expect(trailingContinuableTurns(alt)).toBe(2);
    expect(judge(alt, 2)).toBe('missing_text');
    expect(judge([...alt, user('u3', 7), turn('a3', 'u3', 8, 'length')], 2)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'length')], 0)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop')], 0)).toBeUndefined();
    expect(judge([user('u1', 1), turn('a1', 'u1', 2, 'stop', '', { name: 'x' })], 2)).toBeUndefined();
    // A text turn in between resets the run of continuable turns.
    expect(trailingContinuableTurns([user('u1', 1), turn('a1', 'u1', 2, 'length'), user('u2', 4), turn('a2', 'u2', 5, 'stop', 'ok'), user('u3', 7), turn('a3', 'u3', 8, 'stop')])).toBe(1);
  });
});

// ---------------------------------------------------------------- stagnation family fingerprint

describe('V18 call-family fingerprint', () => {
  it('is bounded to listed fields: values, bodies and numeric ids do not change it; method, path shape and flag names do', () => {
    const a = familyFingerprint('http.request', { method: 'post', url: 'http://h.test/api/items/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' });
    expect(familyFingerprint('http.request', { method: 'POST', url: 'http://h.test/api/items/456?page=9&q=zz', headers: { 'x-a': 'other' }, body: 'beta' })).toBe(a);
    expect(familyFingerprint('http.request', { method: 'GET', url: 'http://h.test/api/items/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' })).not.toBe(a);
    expect(familyFingerprint('http.request', { method: 'POST', url: 'http://h.test/api/users/123?q=1&page=2', headers: { 'X-A': '1' }, body: 'alpha' })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    const j = familyFingerprint('job.run', { argv: ['/usr/bin/tool', '--mode=a', 'input-1'] });
    expect(familyFingerprint('job.run', { argv: ['tool', '--mode=b', 'input-2'] })).toBe(j);
    expect(familyFingerprint('job.run', { argv: ['tool', '--other', 'input-2'] })).not.toBe(j);
    expect(familyFingerprint('job.run', { argv: ['tool', '--mode=a', 'input-1', 'extra'] })).not.toBe(j);
  });

  it('family_and_outcome fixes the family at registration of a domain-solver call; outcome_only keeps the old key', () => {
    for (const mode of ['outcome_only', 'family_and_outcome'] as const) {
      const { service } = hostFixture({ budget: { stagnationMode: mode, solverStagnationThreshold: 3 } });
      const resource: any = { tool: 'http.request', execution: 'ex-solver-x' };
      (service as any).registerOutcomeOrder(resource, { url: 'http://h.test/a/1' });
      expect(resource.outcomeOrder).toBe(1);
      if (mode === 'family_and_outcome') expect(resource.familyFingerprint).toBe(familyFingerprint('http.request', { url: 'http://h.test/a/1' }));
      else expect(resource.familyFingerprint).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------- channel snapshot

describe('V18 channel snapshot', () => {
  it('reports unconfigured callbacks, an inapplicable HTTP target and the job reserve; pure projection', () => {
    const { service } = hostFixture({ budget: { maxToolJobs: 4, verificationJobReserve: 1 } });
    const auditBefore = service.audit.length;
    const { challenge } = service.channelCapabilities(undefined, 'X');
    expect(challenge).toMatchObject({ challenge: 'X', http: { applicable: false, targetUnreachable: false }, jobs: { remaining: 4, explorationRemaining: 3, reserve: 1 },
      workspace: { roots: ['materials', 'work', 'published'] }, anyActiveObservationChannel: true });
    expect(challenge!.callback.status).not.toBe('available');
    expect(challenge!.callback).not.toHaveProperty('challengeActiveRemaining');
    (service as any).admittedJobs = 3;
    expect(service.channelCapabilities(undefined, 'X').challenge).toMatchObject({ jobs: { remaining: 1, explorationRemaining: 0 }, anyActiveObservationChannel: false });
    expect(service.audit.length).toBe(auditBefore);
  });

  it('binding layer follows role permissions and the per-execution job limit', () => {
    const { service } = hostFixture({ budget: { maxToolJobs: 4, solverTurnMaxJobs: 2 } });
    const of = (id: string) => service.channelCapabilities(service.bindings.get(id)).binding;
    expect(of('solver-x')).toMatchObject({ role: 'domain-solver', tools: { http: true, jobs: true, callback: false, workspace: true }, roleJobsRemaining: 2 });
    expect(of('static-x')).toMatchObject({ tools: { http: false, jobs: false, workspace: true } });
    expect(of('verifier-x')).toMatchObject({ tools: { http: false, jobs: true } });
    expect(of('verifier-x')).not.toHaveProperty('roleJobsRemaining');
    expect(service.channelCapabilities(service.bindings.get('root')).binding).toMatchObject({ role: 'coordinator', tools: { http: false, jobs: false, callback: false, workspace: false } });
  });

  it('progress.read lists every challenge and the caller binding', async () => {
    const { call } = hostFixture();
    const read = await call('root', 'progress.read', {});
    expect(Object.keys(read.channels.challenges)).toEqual(['X', 'Y']);
    expect(read.channels.challenges.X).not.toHaveProperty('challenge');
    expect(read.channels.binding).toMatchObject({ role: 'coordinator' });
  });
});

// ---------------------------------------------------------------- stop readiness and gate

describe('V18 stop readiness', () => {
  it('per-entry post-Critic coverage: a later review covers only listed ids; a legacy note without reviewed_ids covers all', () => {
    const entry = { id: 5, challenge: 'X', seq: 10 };
    expect(isPostCriticPending(entry, [])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3, challenge: 'X' }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [4] }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [5] }])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'X', reviewed_ids: [] }])).toBe(true);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12 }])).toBe(false);
    expect(isPostCriticPending(entry, [{ seq: 3 }, { seq: 12, challenge: 'Y' }])).toBe(true);
  });

  it('counts blockers of all nine codes; exempts an unreachable target', async () => {
    const { service, note, critic } = hostFixture();
    expect(service.stopReadiness('X')).toMatchObject({ status: 'blocked', blockers: { no_critic_review: 1 } });
    const q = await note('recon-x', QUESTION);
    const h = await note('solver-x', { slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis' });
    await critic();
    const a = await note('recon-x', { ...QUESTION, status: 'answered', supersedes: q.id });
    const f = await note('solver-x', { slot: 'facts', text: 'synthetic fact' });
    const r = service.stopReadiness('X');
    expect(Object.keys(r.blockers).sort()).toEqual(['critic_redirect_unexecuted', 'latest_critic_zero_note', 'no_critic_review', 'open_hypotheses', 'open_questions',
      'post_critic_closed_questions', 'post_critic_entries', 'proposed_candidates', 'unreviewed_refutations']);
    expect(r).toMatchObject({ status: 'blocked', blockers: { no_critic_review: 0, open_hypotheses: 1, open_questions: 0, post_critic_closed_questions: 1, post_critic_entries: 1 },
      ids: { open_hypotheses: [h.id], post_critic_closed_questions: [a.id], post_critic_entries: [f.id] } });
    await critic({ reviewed_ids: [a.id, f.id] });
    expect(service.stopReadiness('X').blockers).toMatchObject({ post_critic_closed_questions: 0, post_critic_entries: 0, open_hypotheses: 1 });
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({ X: { active: true } });
    expect(service.stopReadiness('X')).toMatchObject({ status: 'exempt', exempt: 'target_unreachable' });
  });

  it('visibility is bounded: at most 8 closed questions and 16 ids, overflow flagged; counts stay complete', async () => {
    const { service, note, critic } = hostFixture();
    await critic();
    for (let i = 0; i < 10; i++) {
      const q = await note('recon-x', { slot: 'questions', text: `synthetic question ${i}` });
      await note('recon-x', { slot: 'questions', text: `closed ${i}`, status: 'dropped', supersedes: q.id });
    }
    for (let i = 0; i < 12; i++) await note('solver-x', { slot: 'facts', text: `synthetic fact ${i}` });
    const r = service.stopReadiness('X');
    expect(r.blockers).toMatchObject({ post_critic_closed_questions: 10, post_critic_entries: 12 });
    expect(r.ids.post_critic_closed_questions).toHaveLength(8);
    expect(r.ids.post_critic_entries).toHaveLength(8);
    expect(r.overflow).toBe(true);
  });

  it('records one fixed-field stop.readiness audit, with the skip-review fact taken when the note was written', async () => {
    const { service, call, audit } = hostFixture();
    await call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', skip_review_reason: 'deadline reached' });
    service.recordStopReadiness(); service.recordStopReadiness();
    expect(audit('stop.readiness')).toHaveLength(1);
    expect(audit('stop.readiness')[0]!.detail).toMatchObject({ status: 'blocked', activeChannels: true, skipReviewUsedWithActiveChannels: true, enforced: false,
      blockers: { no_critic_review: 2 }, exemptChallenges: 0, blockedChallenges: 2 });
  });
});

describe('V18 stop gate', () => {
  const ask = (service: ControlService, extra: Partial<Parameters<ControlService['stopGate']>[0]> = {}) =>
    service.stopGate({ assistantMessageID: 'a1', rootComplete: true, outstandingWork: false, ...extra });

  it('disabled by default: no gate, no audit', () => {
    const { service, audit } = hostFixture();
    expect(ask(service)).toEqual({ action: 'stop', reason: 'disabled' });
    expect(audit('stop.gate')).toEqual([]);
  });

  it('one aggregated continuation for a stop without a Critic note, then exhausted; every evaluation is audited', async () => {
    const { service, note, audit } = hostFixture({ budget: { enforceStopGate: true } });
    const q = await note('recon-x', QUESTION);
    const first = ask(service);
    expect(first.action).toBe('continue');
    const text = (first as { text: string }).text;
    expect(text).toMatch(/^\[CTF host stop gate\]/);
    expect(text).toContain(`X: no_critic_review=1, open_questions=1 [${q.id}]`);
    expect(text).toContain('Y: no_critic_review=1');
    expect(ask(service, { assistantMessageID: 'a2' })).toEqual({ action: 'stop', reason: 'exhausted' });
    expect(audit('stop.gate').map(a => (a.detail as any).action)).toEqual(['continue', 'stop']);
  });

  it('same assistant and unchanged blockers exit; a changed source may continue again within the hard limit', async () => {
    const { service, note } = hostFixture({ budget: { enforceStopGate: true, stopGateMaxContinuations: 2 } });
    await note('recon-x', QUESTION);
    expect(ask(service).action).toBe('continue');
    expect(ask(service)).toEqual({ action: 'stop', reason: 'same_assistant' });
    expect(ask(service, { assistantMessageID: 'a2' })).toEqual({ action: 'stop', reason: 'unchanged' });
    await note('recon-x', { slot: 'questions', text: 'another synthetic question' });
    expect(ask(service, { assistantMessageID: 'a3' }).action).toBe('continue');
    await note('recon-x', { slot: 'questions', text: 'third synthetic question' });
    expect(ask(service, { assistantMessageID: 'a4' })).toEqual({ action: 'stop', reason: 'exhausted' });
  });

  it('never continues past a stopping run, an incomplete root, outstanding work, a disabled Critic or too little time', async () => {
    expect(ask(hostFixture({ budget: { enforceStopGate: true } }).service, { rootComplete: false })).toEqual({ action: 'stop', reason: 'root_incomplete' });
    expect(ask(hostFixture({ budget: { enforceStopGate: true } }).service, { outstandingWork: true })).toEqual({ action: 'stop', reason: 'outstanding_work' });
    expect(ask(hostFixture({ budget: { enforceStopGate: true }, expiresInMs: 60_000 }).service)).toEqual({ action: 'stop', reason: 'min_critic_time' });
    expect(ask(hostFixture({ budget: { enforceStopGate: true, minDispatchRemainingMs: 600_000 }, expiresInMs: 300_000 }).service)).toEqual({ action: 'stop', reason: 'dispatch_reserve' });
    const disabled = hostFixture({ budget: { enforceStopGate: true }, disabledRoles: ['recovery-critic'] });
    await disabled.note('recon-x', QUESTION);
    expect(ask(disabled.service)).toEqual({ action: 'stop', reason: 'critic_unavailable' });
    const stopping = hostFixture({ budget: { enforceStopGate: true } });
    await stopping.service.stopAll('deadline');
    expect(ask(stopping.service)).toEqual({ action: 'stop', reason: 'run_stopping' });
    const calls = hostFixture({ budget: { enforceStopGate: true, maxModelCalls: 1 } });
    (calls.service as any).admitted = 1;
    expect(ask(calls.service)).toEqual({ action: 'stop', reason: 'model_calls' });
  });

  it('multi-challenge: exempt challenges are skipped; all exempt or ready lets the stop proceed', async () => {
    const { service, note, critic } = hostFixture({ budget: { enforceStopGate: true } });
    const reach = vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({ Y: { active: true } });
    await note('recon-x', QUESTION);
    const r = ask(service);
    expect(r.action).toBe('continue');
    expect((r as { text: string }).text).not.toContain('Y:');
    reach.mockReturnValue({ X: { active: true }, Y: { active: true } });
    expect(ask(service, { assistantMessageID: 'a2' })).toEqual({ action: 'stop', reason: 'all_exempt' });
    const ready = hostFixture({ budget: { enforceStopGate: true } });
    await ready.critic(); await ready.critic({ challenge: 'Y' });
    expect(ready.service.stopReadiness('X').status).toBe('ready');
    expect(ask(ready.service)).toEqual({ action: 'stop', reason: 'ready' });
    void critic;
  });
});

// ---------------------------------------------------------------- workspace path hint and shape precheck

describe('V18 workspace path shape precheck', () => {
  it('tool.before refuses the same shapes execution refuses, with the fixed code and hint; missing arguments are left to execution', async () => {
    const { before, call } = hostFixture();
    for (const [tool, args] of [['workspace.read', { path: '/etc/passwd' }], ['workspace.view', { path: 'work' }], ['workspace.list', { path: '../x' }], ['workspace.diff', { a: 'work/a', b: 'x' }]] as const) {
      const pre = await before('solver-x', tool, args).then(() => 'allowed', (e: Error) => e.message);
      const exec = await call('solver-x', tool, args).then(() => 'allowed', (e: Error) => e.message);
      expect(pre, tool).toMatch(/^denied: workspace path\./);
      expect(exec, tool).toMatch(/^denied: workspace path/);
    }
    expect(await before('solver-x', 'workspace.view', {})).toMatchObject({ allowed: true });
    expect(await before('solver-x', 'workspace.read', { path: 'published/abc.bin' })).toMatchObject({ allowed: true });
    expect(() => validateWorkspaceArgsShape('workspace.list', { path: 'work/' })).not.toThrow();
    expect(() => validateWorkspaceArgsShape('workspace.view', { path: 'work/a.png' })).not.toThrow();
  });

  it('a path through a regular file is refused with the extract-first hint', async () => {
    const { call } = hostFixture();
    await call('solver-x', 'workspace.write', { path: 'work/archive.zip', content: 'synthetic' });
    const message = await call('solver-x', 'workspace.read', { path: 'work/archive.zip/inner.txt' }).then(() => 'allowed', (e: Error) => e.message);
    expect(message).toMatch(/^denied: workspace path/);
    expect(message).toContain('extract it into work/');
  });
});

// ---------------------------------------------------------------- model usage, truncation stats and role output caps

describe('V18 model usage facts and role output caps', () => {
  const rec = (role: string, finish: string | null, output?: number) => ({ role, finish, observedUsage: output === undefined ? { availability: 'unavailable' } : { availability: 'reported', input: 1, output, reasoning: 0 } }) as any;

  it('truncationStats counts length finishes per role and empty reported outputs; unavailable usage is never counted as empty', () => {
    expect(truncationStats([rec('coordinator', 'stop', 5), rec('coordinator', 'length', 0), rec('recon', 'length'), rec('recon', 'length', 9)])).toEqual({
      total: 4, length: 3, emptyOutputLength: 1, byRole: { coordinator: { total: 2, length: 1 }, recon: { total: 2, length: 2 } } });
    expect([null, 'stop', 'length', 'weird'].map(f => modelUsageFinish(f))).toEqual(['unknown', 'stop', 'length', 'other']);
  });

  it('roleMaxOutputTokens only tightens the admission cap and is recorded in model.usage once per admission', async () => {
    const { service, audit } = hostFixture({ budget: { maxObservableTokens: 5_000, roleMaxOutputTokens: { recon: 1_024, coordinator: 9_999 } } });
    await expect(service.handle('recon-x', 'model.call', { agent: 'recon' })).resolves.toMatchObject({ maxOutputTokens: 1_024, admitNo: 1 });
    await expect(service.handle('root', 'model.call', { agent: 'coordinator' })).resolves.toMatchObject({ maxOutputTokens: 5_000, admitNo: 2 });
    await expect(service.handle('solver-x', 'model.call', { agent: 'domain-solver' })).resolves.toMatchObject({ maxOutputTokens: 5_000, admitNo: 3 });
    expect(audit('model.call').map(a => (a.detail as any).hostProjectionBytes)).toEqual([0, 0, 0]);
    expect(service.recordModelUsage()).toBe(3);
    expect(service.recordModelUsage()).toBe(0);
    expect(audit('model.usage').map(a => a.detail)).toEqual([
      expect.objectContaining({ admitNo: 1, maxOutputTokens: 1_024, availability: 'unavailable', input: null, output: null, reasoning: null }),
      expect.objectContaining({ admitNo: 2, maxOutputTokens: 5_000 }), expect.objectContaining({ admitNo: 3, maxOutputTokens: 5_000 })]);
  });

  it('warns model_output_limit_low from the declared model limit or a role cap, never from an unknown limit alone', () => {
    const config = { provider: { p: { models: { small: { limit: { output: 4_096 } }, big: { limit: { output: 65_536 } }, unknown: {} } } } };
    expect(outputLimitWarnings({ config, agentModels: { coordinator: 'p/small' }, roles: ['coordinator'] })).toEqual(['model_output_limit_low']);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/big', roles: ['coordinator', 'recon'] })).toEqual([]);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/unknown', roles: ['recon'] })).toEqual([]);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/big', roles: ['recon'], roleMaxOutputTokens: { recon: MODEL_OUTPUT_LIMIT_LOW } })).toEqual(['model_output_limit_low']);
    expect(outputLimitWarnings({ config, agentModels: {}, defaultModel: 'p/unknown', roles: ['recon'], roleMaxOutputTokens: { recon: MODEL_OUTPUT_LIMIT_LOW + 1 } })).toEqual([]);
  });
});

// ---------------------------------------------------------------- provenance and budget validation

describe('V18 provenance and hardening budget validation', () => {
  it('provenance tier: exec beats static_only beats none', () => {
    const kinds = new Map([['p-http', 'http'], ['p-job', 'job'], ['p-file', 'file']]);
    expect(provenanceTier([], kinds)).toBe('none');
    expect(provenanceTier(['p-unknown'], kinds)).toBe('none');
    expect(provenanceTier(['p-file', 'lesson:x@1'], kinds)).toBe('static_only');
    expect(provenanceTier(['p-file', 'p-job'], kinds)).toBe('exec');
    expect(provenanceTier(['p-http'], kinds)).toBe('exec');
  });

  it('workbook.entry audit carries scope presence, evidence ref count and tier; a supported hypothesis without exec evidence warns, non-blocking', async () => {
    const { note, audit } = hostFixture();
    await note('solver-x', { slot: 'facts', text: 'synthetic fact' });
    expect(audit('workbook.entry').at(-1)!.detail).toMatchObject({ scope_present: false, evidence_ref_count: 0, provenance_tier: 'none' });
    const supported = await note('solver-x', { slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis' });
    expect(supported.id).toEqual(expect.any(Number));
    expect(supported.warnings).toContainEqual(expect.stringMatching(/^supported_non_exec:/));
    expect(audit('workbook.entry').at(-1)!.detail).toMatchObject({ slot: 'hypotheses', status: 'supported', provenance_tier: 'none' });
    const open = await note('solver-x', { slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis' });
    expect(open.warnings ?? []).not.toContainEqual(expect.stringMatching(/^supported_non_exec:/));
    expect(audit('workbook.entry').at(-1)!.detail).not.toHaveProperty('provenance_tier');
  });

  it('hardeningBudgetError checks ranges and the maxToolJobs dependency; the constructor refuses the same', () => {
    expect(hardeningBudgetError({})).toBeUndefined();
    expect(hardeningBudgetError({ maxToolJobs: 3, verificationJobReserve: 2, solverTurnMaxJobs: 3 })).toBeUndefined();
    expect(hardeningBudgetError({ verificationJobReserve: 0 })).toBe('budget.verificationJobReserve');
    expect(hardeningBudgetError({ maxToolJobs: 3, verificationJobReserve: 3 })).toBe('budget.verificationJobReserve');
    expect(hardeningBudgetError({ maxToolJobs: 3, solverTurnMaxJobs: 0 })).toBe('budget.solverTurnMaxJobs');
    expect(hardeningBudgetError({ maxToolJobs: 3, solverTurnMaxJobs: 4 })).toBe('budget.solverTurnMaxJobs');
    expect(hardeningBudgetError({ stagnationMode: 'family' })).toBe('budget.stagnationMode');
    expect(hardeningBudgetError({ enforceStopGate: 1 })).toBe('budget.enforceStopGate');
    expect(hardeningBudgetError({ stopGateMinCriticMs: 29_999 })).toBe('budget.stopGateMinCriticMs');
    expect(hardeningBudgetError({ stopGateMaxContinuations: 3 })).toBe('budget.stopGateMaxContinuations');
    expect(hardeningBudgetError({ maxRootContinuations: 6 })).toBe('budget.maxRootContinuations');
    expect(hardeningBudgetError({ roleMaxOutputTokens: { recon: 255 } })).toBe('budget.roleMaxOutputTokens.recon');
    expect(hardeningBudgetError({ roleMaxOutputTokens: { nobody: 1_000 } })).toBe('budget.roleMaxOutputTokens.unknown');
    expect(hardeningBudgetError({ roleMaxOutputTokens: [] })).toBe('budget.roleMaxOutputTokens');
    expect(() => hostFixture({ budget: { maxToolJobs: 2, verificationJobReserve: 2 } })).toThrow('budget.verificationJobReserve');
  });
});

// ---------------------------------------------------------------- progress ledger whitelist

describe('V18 progress ledger facts', () => {
  it('keeps the fixed stop.readiness / stop.gate / model.usage fields and drops everything else', async () => {
    const dir = temp.tempDir('v18-ledger-'), startedAt = Date.now();
    const ledger = new ProgressLedger({ directory: dir, runId: 'run-v18', startedAt });
    await ledger.initialize();
    const blockers = { unreviewed_refutations: 0, post_critic_entries: 2, post_critic_closed_questions: 1, no_critic_review: 0, critic_redirect_unexecuted: 0,
      open_hypotheses: 1, open_questions: 0, proposed_candidates: 0, latest_critic_zero_note: 0 };
    const events = [
      { op: 'model.usage', sessionID: 'root', role: 'coordinator', detail: { admitNo: 1, finish: 'length', availability: 'reported', input: 10, output: 0, reasoning: 0, maxOutputTokens: 900, text: 'dropped' } },
      { op: 'stop.readiness', sessionID: 'root', role: 'coordinator', detail: { status: 'blocked', remainingMs: 1234, activeChannels: true, skipReviewUsedWithActiveChannels: false,
        blockers: { ...blockers, invented_code: 3 }, overflow: false, exemptChallenges: 0, blockedChallenges: 1, enforced: true, ids: [1, 2] } },
      { op: 'stop.gate', sessionID: 'root', role: 'coordinator', detail: { action: 'continue', reason: 'blocked', sequence: 1, remainingMs: 1200, challenges: 1, blockers, text: 'dropped' } }
    ];
    events.forEach((e, i) => ledger.append({ seq: i + 1, t: i + 1, at: startedAt + i + 1, allow: true, ...e } as never));
    await ledger.finalize({ status: 'completed', model: 'fake/model', budget: { maxModelCalls: 10, maxObservableTokens: 1000 }, usage: { availability: 'reported', observableTokens: 10, lowerBound: false } });
    const rows = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const text = JSON.stringify(rows);
    expect(text).not.toContain('dropped');
    expect(text).not.toContain('invented_code');
    const factsOf = (op: string) => { const row = rows.find(r => r.op === op); return row.facts ?? row.detail; };
    expect(factsOf('model.usage')).toMatchObject({ admitNo: 1, finish: 'length', availability: 'reported', output: 0, maxOutputTokens: 900 });
    expect(factsOf('stop.readiness')).toMatchObject({ status: 'blocked', remainingMs: 1234, activeChannels: true, skipReviewUsedWithActiveChannels: false, blockers });
    expect(factsOf('stop.readiness')).not.toHaveProperty('ids');
    expect(factsOf('stop.gate')).toMatchObject({ action: 'continue', reason: 'blocked', sequence: 1, blockers });
  });
});
