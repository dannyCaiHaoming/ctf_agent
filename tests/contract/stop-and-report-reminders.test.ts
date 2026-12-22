import {describe,expect,it,vi} from 'vitest';
import {mkdirSync, writeFileSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import type {CompletionJudge} from '../../apps/launcher/src/completion-tools.js';
import {ControlService, type RunBudget} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createBoundHostFixture, type BoundHostOptions } from './helpers/native-dispatch-fixture.js';
import { withoutStopNotice } from './helpers/stop-notice.js';

// Coordinator stop_and_report reminders (V17-P2, split from review-closure-and-warnings to stay under 1,200 lines): the r21 §3 and
// r28 reminders for open hypotheses, open questions and post-Critic progress, the V12-3 time left for a Critic re-review, and the
// stage-1 silencing for host-confirmed solved challenges. Synthetic data only; no model, no container, no network. Each section keeps
// its own fixture: their bindings, run ids, judges and executions differ on purpose.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- r21 §3 / r28 stop_and_report reminders

function serviceFixture(context: Record<string, unknown> = {}) {
  const root = temp.tempDir('r21-');
  const skillRoot = join(root, 'skills');
  mkdirSync(join(skillRoot, 'synth-method', 'references'), {recursive: true});
  writeFileSync(join(skillRoot, 'synth-method', 'SKILL.md'), '---\nname: synth-method\ndescription: Synthetic method skill. Second sentence.\n---\nbody\n');
  writeFileSync(join(skillRoot, 'synth-method', 'references', 'a-noted.md'), '---\ndescription: Synthetic usage note.\n---\n# A\n');
  writeFileSync(join(skillRoot, 'synth-method', 'references', 'b-plain.md'), '# B\nplain body\n');
  const materials = join(root, 'workspace/X/materials'); mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite')); temp.register(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot, context: context as never,
    expiresAt: Date.now() + 30 * 60000, budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of [['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['recon-y', 'recon', 'Y'], ['solver-y', 'domain-solver', 'Y']] as const) {
    service.bindings.set(id, {sessionID: id, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    // Solver sessions carry no running execution, so a new domain-solver assign is not refused by the one-solver slot.
    if (role !== 'domain-solver') (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  // Each assign starts from a cleared declaration, like a Coordinator re-declaring before another dispatch.
  const assign = async (role: string, challenge: string) => { await call('root', 'challenge.unassign', {role}); return call('root', 'challenge.assign', {role, challenge}); };
  return {service, store, call, note, assign};
}
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};

describe('r21 §3: stop_and_report reminders for open hypotheses and post-Critic workbook progress', () => {
  const stop = (call: ReturnType<typeof serviceFixture>['call'], args: Record<string, unknown> = {}) =>
    withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...args}));
  const critic = (call: ReturnType<typeof serviceFixture>['call'], args: Record<string, unknown> = {}) =>
    call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', ...args});

  it('lists open hypotheses and open questions until they are closed; the note is always recorded; skip_review_reason silences it', async () => {
    const {service, call, note} = serviceFixture();
    const q = await note('recon-x', OPEN_QUESTION);
    const h = await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis'});
    const before = service.audit.filter(a => a.op === 'progress.note' && a.allow).length;
    // r22: the open question (default status open) is listed after the open hypothesis.
    // r28: with no applicable Critic note yet, working-role facts/hypotheses are also listed.
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: open hypotheses [${h.id}]`), expect.stringContaining(`X: open questions [${q.id}]`), expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${h.id}]`)]);
    expect(service.audit.filter(a => a.op === 'progress.note' && a.allow)).toHaveLength(before + 1);
    expect(await stop(call, {skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    const hs = await note('solver-x', {slot: 'hypotheses', status: 'supported', text: 'synthetic hypothesis supported', supersedes: h.id});
    const noCritic = expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${hs.id}]`);
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: open questions [${q.id}]`), noCritic]);
    await note('recon-x', {...OPEN_QUESTION, status: 'answered', supersedes: q.id});
    expect((await stop(call)).warnings).toEqual([noCritic]);
  });

  it('lists facts/hypotheses written by working roles after the latest Critic note for that challenge; a newer Critic note clears it', async () => {
    const {call, note} = serviceFixture();
    const q1 = await note('recon-x', OPEN_QUESTION);
    const openQ = (ids: number[]) => expect.stringContaining(`X: open questions [${ids.join(',')}]`);
    const fx0 = await note('recon-x', {slot: 'facts', text: 'synthetic fact before review'});
    // No Critic note yet: r28 lists each challenge's working-role entries as unreviewed. X's open question is reminded on X only.
    const fy0 = await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y before any review'});
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([expect.stringContaining(`Y: no applicable recovery-critic note yet for workbook entries [${fy0.id}]`)]);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id]), expect.stringContaining(`X: no applicable recovery-critic note yet for workbook entries [${fx0.id}]`)]);
    // A Critic review never closes a question.
    await critic(call);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id])]);
    const f = await note('solver-x', {slot: 'facts', text: 'synthetic fact after review'});
    const q2 = await note('recon-x', OPEN_QUESTION);
    const q3 = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question after review'});
    // Open questions of every author are listed; post-Critic progress counts working-role facts/hypotheses only.
    expect((await stop(call)).warnings).toEqual([openQ([q1.id, q2.id, q3.id]), expect.stringContaining(`X: workbook entries after the latest Critic review [${f.id}]`)]);
    // A review of Y does not cover X.
    await critic(call, {challenge: 'Y'});
    expect((await stop(call)).warnings).toHaveLength(2);
    await critic(call);
    expect((await stop(call)).warnings).toEqual([openQ([q1.id, q2.id, q3.id])]);
    // Only answering or dropping a question (supersedes) clears it, whoever wrote it.
    const d1 = await note('recon-x', {...OPEN_QUESTION, status: 'dropped', supersedes: q1.id});
    const a2 = await note('recon-x', {...OPEN_QUESTION, status: 'answered', supersedes: q2.id});
    // V18: closures after the latest Critic note are listed until a later Critic note covers them.
    const closures = (ids: number[]) => expect.stringContaining(`X: post_critic_question_closures [${ids.join(',')}]`);
    expect((await stop(call)).warnings).toEqual([openQ([q3.id]), closures([d1.id, a2.id])]);
    const a3 = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question settled', status: 'answered', supersedes: q3.id});
    expect((await stop(call)).warnings).toEqual([closures([d1.id, a2.id, a3.id])]);
    await critic(call, {reviewed_ids: [d1.id, a2.id, a3.id]});
    expect(await stop(call)).not.toHaveProperty('warnings');
    // Y's own review dates Y entries only.
    const fy = await note('solver-y', {slot: 'facts', text: 'synthetic fact on Y'});
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([expect.stringContaining(`Y: workbook entries after the latest Critic review [${fy.id}]`)]);
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  it('an active target_unreachable fact suppresses the open-hypothesis, open-question and post-Critic reminders for that challenge', async () => {
    const {service, call, note} = serviceFixture();
    await note('recon-x', OPEN_QUESTION);
    await critic(call);
    await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis'});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining('open hypotheses'), expect.stringContaining('open questions'), expect.stringContaining('after the latest Critic review')]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  // r28: with no applicable Critic note for a challenge, working-role facts/hypotheses get a non-blocking reminder.
  const NO_CRITIC = 'no applicable recovery-critic note yet';
  const stopAll = (call: ReturnType<typeof serviceFixture>['call']) =>
    withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop'}));

  it('r28: an empty workbook or only Coordinator questions does not trigger the no-Critic reminder', async () => {
    const {call} = serviceFixture();
    expect(await stop(call)).not.toHaveProperty('warnings');
    const q = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question'});
    const warnings = (await stop(call)).warnings as string[];
    expect(warnings).toEqual([expect.stringContaining(`X: open questions [${q.id}]`)]);
    expect(warnings.some(w => w.includes(NO_CRITIC))).toBe(false);
  });

  it('r28: an active target_unreachable fact suppresses the no-Critic reminder for that challenge', async () => {
    const {service, call, note} = serviceFixture();
    const f = await note('recon-x', {slot: 'facts', text: 'synthetic fact without review'});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: ${NO_CRITIC} for workbook entries [${f.id}]`)]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect(await stop(call)).not.toHaveProperty('warnings');
  });

  it('r28: a named Critic note on X does not cover Y; an unnamed stop reminds Y only', async () => {
    const {call, note} = serviceFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    const fy = await note('recon-y', {slot: 'facts', text: 'synthetic fact on Y'});
    await critic(call);
    expect((await stopAll(call)).warnings).toEqual([expect.stringContaining(`Y: ${NO_CRITIC} for workbook entries [${fy.id}]`)]);
  });

  it('r28: a legacy Critic note without challenge applies to every challenge', async () => {
    const {service, call, note} = serviceFixture();
    await note('recon-x', {slot: 'facts', text: 'synthetic fact on X'});
    await note('solver-y', {slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis on Y'});
    expect(((await stopAll(call)).warnings as string[]).filter(w => w.includes(NO_CRITIC))).toHaveLength(2);
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic legacy review'});
    expect(service.audit.some(a => a.op === 'progress.note' && a.allow && a.role === 'recovery-critic' && (a.detail as any)?.challenge === undefined)).toBe(true);
    expect(await stopAll(call)).not.toHaveProperty('warnings');
  });
});

// ---------------------------------------------------------------- V12-3 Critic re-review time hint

const HOST_SECRET = 'synthetic-v12-secret-0123456789';
/** Sessions are bound directly; each solver has one running execution. */
const hostFixture = (options: BoundHostOptions = {}) => createBoundHostFixture(temp, HOST_SECRET, options);

describe('V12-3 stop warning states the time left for a Critic re-review', () => {
  const RESERVE = 120_000, HINT = /\(remaining_before_reserve_min=(\d+) — enough time for a 0-job recovery-critic re-review\)/;
  async function warnings(remainingMinutes: number, budget: Partial<RunBudget> = { solverClosureReserveMs: RESERVE }, extra: Record<string, unknown> = {}) {
    const f = hostFixture({ budget, ids: ['X'], expiresInMs: RESERVE + remainingMinutes * 60_000 + 30_000 });
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X' });
    await f.call('solver-X', 'recon.note', { slot: 'facts', text: 'synthetic fact after the review' });
    const reply = await withoutStopNotice(f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...extra }));
    return (reply.warnings ?? []) as string[];
  }

  it('is appended to the existing warning from three whole minutes on, and the note stays accepted', async () => {
    const [warning, ...rest] = await warnings(3);
    expect(rest).toEqual([]);
    expect(warning).toMatch(/^X: workbook entries after the latest Critic review \[\d+\] — dispatch recovery-critic to review them before stopping, or set skip_review_reason \(/);
    expect(HINT.exec(warning!)![1]).toBe('3');
  });

  it('is absent below three minutes or without a configured reserve; skip_review_reason still silences the warning', async () => {
    for (const list of [await warnings(2), await warnings(20, {})]) { expect(list).toHaveLength(1); expect(list[0]).not.toMatch(HINT); expect(list[0]!.endsWith('or set skip_review_reason')).toBe(true); }
    expect(await warnings(20, undefined, { skip_review_reason: 'synthetic reason' })).toEqual([]);
  });

  describe('at the exact millisecond', () => {
    const NOW = 1_800_000_000_000;
    /** One step of the synthetic history: the Critic review, or a solver workbook entry in the named slot. */
    type Step = 'review' | 'facts' | 'hypotheses' | 'questions';
    /** Frozen clock: exactly `beforeReserveMs` are left before the reserve in force starts. */
    async function frozen(beforeReserveMs: number, reserveMs: number, budget: Partial<RunBudget>, steps: readonly Step[], extra: Record<string, unknown> = {}) {
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const f = hostFixture({ budget, ids: ['X'], expiresInMs: reserveMs + beforeReserveMs });
      for (const step of steps) {
        if (step === 'review') await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X' });
        else await f.call('solver-X', 'recon.note', { slot: step, text: `synthetic ${step} entry`, ...(step === 'hypotheses' ? { status: 'open' } : {}) });
      }
      const time = (await f.call('root', 'progress.read')).timeReserve?.X;
      const reply = await withoutStopNotice(f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...extra }));
      return { warnings: (reply.warnings ?? []) as string[], time };
    }
    // The shorter reserve is the one in force while the challenge has no candidate.
    const MODES = [['full', 300_000, { solverClosureReserveMs: 300_000 }], ['no_candidate', 120_000, { solverClosureReserveMs: 300_000, solverClosureNoCandidateReserveMs: 120_000 }]] as const;

    it.each(MODES)('%s reserve: 180,000 ms before it state 3 minutes, 179,999 ms state nothing', async (mode, reserve, budget) => {
      const at = await frozen(180_000, reserve, budget, ['review', 'facts']);
      expect(at.time).toMatchObject({ mode, effectiveReserveMs: reserve });
      expect(at.warnings).toHaveLength(1);
      expect(HINT.exec(at.warnings[0]!)![1]).toBe('3');
      const below = await frozen(179_999, reserve, budget, ['review', 'facts']);
      expect(below.warnings).toHaveLength(1);
      expect(below.warnings[0]).toContain('workbook entries after the latest Critic review');
      expect(below.warnings[0]!.endsWith('or set skip_review_reason')).toBe(true);
    });

    it('open hypotheses and questions without new work after the review keep their own warnings and carry no time', async () => {
      const open = ['hypotheses', 'questions', 'review'] as const;
      const { warnings: list } = await frozen(600_000, RESERVE, { solverClosureReserveMs: RESERVE }, open);
      expect(list).toHaveLength(2);
      expect(list[0]).toMatch(/^X: open hypotheses \[\d+\] — .* or set skip_review_reason$/);
      expect(list[1]).toMatch(/^X: open questions \[\d+\] — .* or set skip_review_reason$/);
      expect(list.join()).not.toContain('remaining_before_reserve_min');
      expect((await frozen(600_000, RESERVE, { solverClosureReserveMs: RESERVE }, open, { skip_review_reason: 'synthetic reason' })).warnings).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------- stage-1 solved-challenge silencing

async function solvedFixture(oracleText: string, extraChallenge = false) {
  const dir = temp.tempDir('stage1-opt-');
  const mat1 = join(dir, 'c1/materials');
  const mat2 = join(dir, 'c2/materials');
  await mkdir(mat1, { recursive: true });
  if (extraChallenge) await mkdir(mat2, { recursive: true });
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  temp.register(async () => store.close());
  const oracle = Buffer.from(oracleText, 'utf8');
  const judge: CompletionJudge = {
    id: 'synthetic-exact',
    scope: 'synthetic/c1',
    timeoutMs: 5000,
    limits: { attempts: { kind: 'unlimited' } },
    submit: async ({ intent, challenge, bytes }) => {
      const ok = bytes.equals(oracle);
      return { intent, challenge, status: ok ? 'accepted' : 'rejected', completed: ok, ...(ok ? {} : { rejection: 'wrong_answer' }) };
    },
  };
  const identities: Record<string, { parentID: string; agent: string }> = {
    solver: { parentID: 'root', agent: 'domain-solver' },
    eng: { parentID: 'root', agent: 'engineer' },
  };
  const challenges = [
    { id: 'c1', title: 'C1', target: null, materialsDir: mat1, materials: [], reachability: null },
    ...(extraChallenge ? [{ id: 'c2', title: 'C2', target: null, materialsDir: mat2, materials: [], reachability: null }] : []),
  ];
  const service = new ControlService({
    client: {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ data: identities[sessionID] }),
        messages: async () => ({
          data: [{
            info: { id: 'u-root', role: 'user' },
            parts: [
              { type: 'tool', tool: 'task', callID: 'd-solver', state: { metadata: { sessionId: 'solver' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng', state: { metadata: { sessionId: 'eng' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng-wrap', state: { metadata: { sessionId: 'eng' } } },
            ],
          }],
        }),
        children: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
      },
    } as never,
    runId: 'run-stage1',
    budget: { maxModelCalls: 40, maxObservableTokens: 500000 },
    expiresAt: Date.now() + 600000,
    workdir: join(dir, 'opencode'),
    skillRoot: dir,
    experienceStore: store,
    challenges,
    completionJudges: { c1: judge },
  });
  service.bindRoot('root');
  temp.register(() => service.stopAll('cleanup'));

  await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'c1' } });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-solver', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('solver', 'chat.message', { agent: 'domain-solver', messageID: 'u-solver' });

  const exec = (sid: string, tool: string, args: Record<string, unknown>, callID = `${tool}-${Math.random()}`) =>
    service.handle(sid, 'tool.execute', { tool, callID, args }) as Promise<Record<string, unknown>>;

  return { service, exec };
}

describe('stage-1 optimizations: solved stop_and_report silencing and wrong_answer boundary facts', () => {
  it('suppresses stop_and_report reminders for host-confirmed solved challenges while keeping unsolved challenges warned', async () => {
    const oracle = 'SYNTHETIC_TOKEN_0123456789';
    const { service, exec } = await solvedFixture(oracle, true);

    // Seed workbook open questions, hypotheses, facts, and proposed candidate on c1 and c2.
    await exec('root', 'recon.note', { challenge: 'c1', slot: 'questions', text: 'open question on c1' });
    await exec('root', 'recon.note', { challenge: 'c2', slot: 'questions', text: 'open question on c2' });
    await exec('solver', 'workspace.write', { path: 'work/out.txt', content: oracle });
    const pub = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/out.txt' });
    await exec('solver', 'recon.note', { slot: 'facts', text: 'observed token', evidence_refs: [pub.ref] });
    await exec('solver', 'recon.note', { slot: 'candidate', status: 'proposed', text: 'proposed candidate', evidence_refs: [pub.ref] });

    // Before c1 is solved, stop_and_report warns for both c1 and c2.
    const before = await withoutStopNotice(exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'pre-solve check' }));
    expect((before.warnings as string[]).some(w => w.startsWith('c1:'))).toBe(true);
    expect((before.warnings as string[]).some(w => w.startsWith('c2:'))).toBe(true);

    // Package exact bytes and confirm solved via host-bound judge.
    await exec('root', 'challenge.assign', { role: 'engineer', challenge: 'c1' });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-eng', args: { subagent_type: 'engineer', background: true } });
    await service.handle('eng', 'chat.message', { agent: 'engineer', messageID: 'u-eng' });
    const pkg = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 0, end: oracle.length },
      files: [{ kind: 'artifact', ref: pub.ref, path: 'evidence/out.txt', purpose: 'evidence' }],
      extraction: 'exact token bytes',
      premises: [],
    });
    expect(pkg.warnings).toBeUndefined();

    const completed = await exec('root', 'completion.request', { challenge: 'c1', version: pkg.version });
    expect(completed.solved).toBe(true);
    expect(completed.candidateFacts).toBeUndefined();

    // After c1 is confirmed solved, c1-scoped stop_and_report emits no warnings, while run-scoped still warns on unsolved c2.
    const afterC1 = await withoutStopNotice(exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', challenge: 'c1', summary: 'c1 solved' }));
    expect(afterC1.warnings).toBeUndefined();

    const afterRun = await withoutStopNotice(exec('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'run finalize' }));
    expect((afterRun.warnings as string[]).some(w => w.startsWith('c1:'))).toBe(false);
    expect((afterRun.warnings as string[]).some(w => w.startsWith('c2:'))).toBe(true);
  });
});
