import {describe,expect,it,vi} from 'vitest';
import {type RunBudget} from '../../apps/launcher/src/control-service.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createBoundHostFixture, type BoundHostOptions } from './helpers/native-dispatch-fixture.js';
import { withoutStopNotice } from './helpers/stop-notice.js';
import { createAssignHintFixture } from './helpers/skill-fixtures.js';
import { createJudgedFixture } from './helpers/judged-completion-fixture.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Coordinator stop_and_report reminders (V17-P2, split from review-closure-and-warnings to stay under 1,200 lines): the r21 §3 and
// r28 reminders for open hypotheses, open questions and post-Critic progress, the V12-3 time left for a Critic re-review, and the
// stage-1 silencing for host-confirmed solved challenges. Synthetic data only; no model, no container, no network. Each section keeps
// its own fixture: their bindings, run ids, judges and executions differ on purpose.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- r21 §3 / r28 stop_and_report reminders

const serviceFixture = (context: Record<string, unknown> = {}) => createAssignHintFixture(temp, context);

describe('r21 §3: stop_and_report reminders for open hypotheses and post-Critic workbook progress', () => {
  const stop = (call: ReturnType<typeof serviceFixture>['call'], args: Record<string, unknown> = {}) =>
    withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', ...args}));

  // r28: with no applicable Critic note for a challenge, working-role facts/hypotheses get a non-blocking reminder.
  const NO_CRITIC = 'no applicable recovery-critic note yet';

  it('r28: an active target_unreachable fact suppresses the no-Critic reminder for that challenge', async () => {
    const {service, call, note} = serviceFixture();
    const f = await note('recon-x', {slot: 'facts', text: 'synthetic fact without review'});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: ${NO_CRITIC} for workbook entries [${f.id}]`)]);
    vi.spyOn(internalsOf(service).reachability, 'snapshot').mockReturnValue({X: {active: true}} as never);
    expect(await stop(call)).not.toHaveProperty('warnings');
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

const solvedFixture = (oracleText: string, extraChallenge = false) => createJudgedFixture(temp, oracleText, extraChallenge);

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
