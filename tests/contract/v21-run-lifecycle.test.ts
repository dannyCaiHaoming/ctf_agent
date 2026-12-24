import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// V21 host-owned run lifecycle (docs/superpowers/specs/2026-12-22-design-v21-host-owned-run-lifecycle.md). No model, no network, no target:
// the decision table and message builders are pure; the ControlService cases drive host facts directly; the launcher cases use a scripted engine.

// The engine start is faked for every launch() in this file (same seam as release-profiles-and-budgets.test.ts).
const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));

import { ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import {
  CLOSING_ROUND_MIN_REMAINING_MS, DECISION_END_REASONS, DEFAULT_MIN_DISPATCH_REMAINING_MS, NO_PROGRESS_ROUNDS_LIMIT, ROUND_MESSAGE_MAX_BYTES, STOP_AND_REPORT_NOTICE,
  allClosedReason, closingRoundMessage, decideRound, exploreRoundMessage, type ChallengeClosure, type RoundFacts
} from '../../apps/launcher/src/run-lifecycle.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { bindSession, createStubService, materialsIn, sharedChallenges } from './helpers/bound-service.js';
import { internalsOf, spyOnInternal, spyOnInternalPrototype } from './helpers/control-service-internals.js';

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fakeBridge.start.mockReset(); } });
const SECRET = 'synthetic-v21-secret-0123456789';

// ---------------------------------------------------------------------------------------------------------------------------------
// §3 decision table (pure)

const OPEN: RoundFacts = { closures: [null], remainingMs: 600_000, minDispatchRemainingMs: DEFAULT_MIN_DISPATCH_REMAINING_MS, openChallengeReserveActive: [false],
  modelCallsExhausted: false, noProgressRounds: 0, hasUnprocessedCandidate: false, closingRoundUsed: false };
const decide = (patch: Partial<RoundFacts>) => decideRound({ ...OPEN, ...patch });

describe('V21 §3 decision table', () => {
  it('constants match the design', () => {
    expect([NO_PROGRESS_ROUNDS_LIMIT, DEFAULT_MIN_DISPATCH_REMAINING_MS, CLOSING_ROUND_MIN_REMAINING_MS, ROUND_MESSAGE_MAX_BYTES]).toEqual([2, 60_000, 30_000, 2_048]);
  });

  it('opens the next explore round when nothing ends the run', () => {
    expect(decide({})).toEqual({ action: 'open_round', mode: 'explore' });
    expect(decide({ noProgressRounds: 1 })).toEqual({ action: 'open_round', mode: 'explore' });
  });

  it.each<[ChallengeClosure]>([['solved'], ['target_unreachable'], ['submission_unknown'], ['submission_exhausted'], ['candidate_only']])('row 1: every challenge closed by %s ends with that reason', closure => {
    expect(decide({ closures: [closure, closure] })).toEqual({ action: 'end', endReason: closure });
  });
  it('row 1: different closing reasons are `mixed`, no challenges is `no_challenges`, one open challenge keeps the run going', () => {
    expect(decide({ closures: ['solved', 'target_unreachable'] })).toEqual({ action: 'end', endReason: 'mixed' });
    expect(decide({ closures: [] })).toEqual({ action: 'end', endReason: 'no_challenges' });
    expect(decide({ closures: ['solved', null] })).toEqual({ action: 'open_round', mode: 'explore' });
    expect(allClosedReason([null])).toBeUndefined();
  });
  it('row 2: an exhausted model-call allowance ends the run', () => {
    expect(decide({ modelCallsExhausted: true })).toEqual({ action: 'end', endReason: 'model_calls_exhausted' });
  });
  it('row 3: time below the floor (default 60 s, or the configured floor), or every open reserve active, is time_exhausted without a candidate', () => {
    expect(decide({ remainingMs: 59_999 })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ remainingMs: 60_000 })).toEqual({ action: 'open_round', mode: 'explore' });
    expect(decide({ remainingMs: 200_000, minDispatchRemainingMs: 300_000 })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ openChallengeReserveActive: [true] })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    // One open challenge without an active reserve is enough to keep exploring.
    expect(decide({ closures: [null, null], openChallengeReserveActive: [true, false] })).toEqual({ action: 'open_round', mode: 'explore' });
  });
  it('row 3: an unconfigured reserve (never active) triggers nothing', () => {
    expect(decide({ remainingMs: 270_000, openChallengeReserveActive: [false] })).toEqual({ action: 'open_round', mode: 'explore' });
  });
  it('row 3: a closing round needs an unprocessed candidate, is used at most once and needs at least 30 s', () => {
    const low = { remainingMs: 45_000, hasUnprocessedCandidate: true };
    expect(decide(low)).toEqual({ action: 'open_round', mode: 'closing' });
    expect(decide({ ...low, closingRoundUsed: true })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ ...low, remainingMs: 29_999 })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ ...low, remainingMs: 30_000 })).toEqual({ action: 'open_round', mode: 'closing' });
    expect(decide({ remainingMs: 45_000 })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ openChallengeReserveActive: [true], hasUnprocessedCandidate: true })).toEqual({ action: 'open_round', mode: 'closing' });
    // A candidate never opens a closing round while the time is sufficient.
    expect(decide({ hasUnprocessedCandidate: true })).toEqual({ action: 'open_round', mode: 'explore' });
  });
  it('row 4: two consecutive rounds without a settled experiment end the run', () => {
    expect(decide({ noProgressRounds: 2 })).toEqual({ action: 'end', endReason: 'no_progress' });
    expect(decide({ noProgressRounds: 3 })).toEqual({ action: 'end', endReason: 'no_progress' });
  });

  it('the order is strict: closed > model calls > time > no_progress, and every end reason is reachable', () => {
    const everything: Partial<RoundFacts> = { modelCallsExhausted: true, remainingMs: 1_000, openChallengeReserveActive: [true], noProgressRounds: 5 };
    expect(decide({ ...everything, closures: ['solved'] })).toEqual({ action: 'end', endReason: 'solved' });
    expect(decide(everything)).toEqual({ action: 'end', endReason: 'model_calls_exhausted' });
    expect(decide({ ...everything, modelCallsExhausted: false })).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(decide({ ...everything, modelCallsExhausted: false, remainingMs: 600_000, openChallengeReserveActive: [false] })).toEqual({ action: 'end', endReason: 'no_progress' });
    const seen = new Set<string>();
    for (const facts of [{ closures: ['solved'] }, { closures: ['target_unreachable'] }, { closures: ['submission_unknown'] }, { closures: ['submission_exhausted'] }, { closures: ['candidate_only'] },
      { closures: ['solved', 'candidate_only'] }, { closures: [] }, { modelCallsExhausted: true }, { remainingMs: 1 }, { noProgressRounds: 2 }] as Array<Partial<RoundFacts>>) {
      const d = decide(facts);
      if (d.action === 'end') seen.add(d.endReason);
    }
    expect([...seen].sort()).toEqual([...DECISION_END_REASONS].sort());
  });

  it('the decision input has no self-report field: it depends on the declared host facts only', () => {
    expect(Object.keys(OPEN).sort()).toEqual(['closingRoundUsed', 'closures', 'hasUnprocessedCandidate', 'minDispatchRemainingMs', 'modelCallsExhausted', 'noProgressRounds',
      'openChallengeReserveActive', 'remainingMs']);
    // Extra self-reported keys (a stop code, readiness, a skip reason) are ignored by construction.
    const noisy = { ...OPEN, stopReasonCode: 'solved', readiness: 'ready', skipReviewReason: 'done', criticVerdict: 'stop' } as RoundFacts;
    expect(decideRound(noisy)).toEqual(decideRound(OPEN));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// §4 round messages (pure)

describe('V21 §4 round messages', () => {
  const view = (id: string, extra: Record<string, unknown> = {}) => ({ id, channels: ['http', 'jobs'], requiredChecks: [], closedQuestionIds: [], openQuestionIds: [], openHypothesisIds: [], ...extra });
  const base = { round: 2, remainingMs: 14 * 60_000 + 5_000, previousExperiments: 3, noProgressRounds: 1 };
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

  it('states the host facts, quotes the Critic checks as quotations and asks for an experiment; note-only does not count', () => {
    const text = exploreRoundMessage({ ...base, challenges: [view('X', { requiredChecks: ['check the scope', 'check the layer'], experimentsSinceCheckNote: 2, closedQuestionIds: [4], openQuestionIds: [5, 6], openHypothesisIds: [7] })] });
    expect(text.startsWith('[CTF host round 2]')).toBe(true);
    expect(text).toContain('剩餘約 14 分鐘');
    expect(text).toContain('上一回合已結算實驗 3 次');
    expect(text).toContain('連續無進展 1/2 回合');
    expect(text).toContain('(1) 「check the scope」 (2) 「check the layer」');
    expect(text).toContain('此 note 之後已結算實驗 2 次');
    expect(text).toContain('Critic 複核後才關閉且未再複核的 question #4');
    expect(text).toContain('仍 open 的 question #5,#6');
    expect(text).toContain('open hypothesis #7');
    expect(text).toContain('只寫 note 不算進展');
    expect(text).toContain('派 Critic');
    expect(text).toContain('渠道：http,jobs');
  });

  it('stays within 2,048 UTF-8 bytes and trims deterministically from the last challenge: ids first, then checks, then whole challenges, with counts', () => {
    const long = '檢'.repeat(55);
    const challenges = Array.from({ length: 80 }, (_, i) => view(`challenge-${String(i).padStart(2, '0')}`, { requiredChecks: [long, long, long], experimentsSinceCheckNote: 1,
      closedQuestionIds: [1, 2, 3], openQuestionIds: [4, 5, 6], openHypothesisIds: [7, 8, 9] }));
    const text = exploreRoundMessage({ ...base, challenges });
    expect(bytes(text)).toBeLessThanOrEqual(ROUND_MESSAGE_MAX_BYTES);
    expect(exploreRoundMessage({ ...base, challenges })).toBe(text);
    expect(text).toContain('已省略');
    expect(text).toMatch(/題目 \d+/);
    // The fixed action request survives any trimming, and the first challenge keeps its facts longer than the last.
    expect(text).toContain('行動要求');
    expect(text).toContain('challenge-00');
    expect(text).not.toContain('challenge-79');
    // A small input is not trimmed at all.
    const small = exploreRoundMessage({ ...base, challenges: [view('X', { requiredChecks: ['one'], openQuestionIds: [1] })] });
    expect(small).not.toContain('已省略');
  });
  it('trims the id lists of the last challenge before touching any check text', () => {
    const fill = Array.from({ length: 120 }, (_, i) => 1000 + i);
    const text = exploreRoundMessage({ ...base, challenges: [view('A', { requiredChecks: ['keep this check'], openQuestionIds: fill }), view('B', { requiredChecks: ['and this one'], openQuestionIds: fill })] });
    expect(bytes(text)).toBeLessThanOrEqual(ROUND_MESSAGE_MAX_BYTES);
    expect(text).toContain('「keep this check」');
    expect(text).toContain('「and this one」');
    expect(text).toMatch(/id清單 1(?!\d)/);
    expect(text).not.toMatch(/檢查文字 \d+/);
    // The first challenge keeps its ids; only the last one lost them.
    expect(text.match(/#1000,/g)).toHaveLength(1);
  });

  it('the closing round message asks only to verify, submit or withdraw, and stays bounded', () => {
    const text = closingRoundMessage({ round: 3, remainingMs: 45_000, candidateChallenges: ['X', 'Y'] });
    expect(text.startsWith('[CTF host round 3]')).toBe(true);
    expect(text).toContain('送驗、提交，或撤回');
    expect(text).toContain('不要開始新的探索');
    expect(text).toContain('X,Y');
    expect(text).not.toContain('派 Solver');
    const many = closingRoundMessage({ round: 3, remainingMs: 45_000, candidateChallenges: Array.from({ length: 400 }, (_, i) => `challenge-${i}-${'z'.repeat(100)}`) });
    expect(bytes(many)).toBeLessThanOrEqual(ROUND_MESSAGE_MAX_BYTES);
    expect(many).toMatch(/另 \d+ 題因長度上限省略/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// ControlService facts

const ROLES: Array<[string, string, string | undefined]> = [['recon-x', 'recon', 'X'], ['solver-x', 'domain-solver', 'X'], ['solver-y', 'domain-solver', 'Y'], ['verifier-x', 'verifier', 'X'], ['critic', 'recovery-critic', undefined]];
type Fixture = ReturnType<typeof fixture>;

function fixture(opts: { budget?: Partial<RunBudget>; remainingMs?: number; challenges?: string[]; store?: boolean; judges?: Record<string, unknown>; redactions?: string[] } = {}) {
  const root = temp.tempDir('v21-svc-'), materials = materialsIn(root);
  const store = opts.store === false ? undefined : new ExperienceStore(join(root, 'experience.sqlite'));
  if (store) temp.register(() => store.close());
  const ids = opts.challenges ?? ['X', 'Y'];
  const service = createStubService(root, { ...(store ? { experienceStore: store } : {}),
    expiresAt: Date.now() + (opts.remainingMs ?? 60 * 60_000), budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 4, ...opts.budget } as RunBudget,
    ...(opts.judges ? { completionJudges: opts.judges as never } : {}), ...(opts.redactions ? { redactions: opts.redactions } : {}),
    challenges: sharedChallenges(materials, ids) });
  temp.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, role, challenge] of ROLES) {
    bindSession(service, id, role, challenge, Date.now() + 600_000);
    if (challenge) internalsOf(service).executions.set(`ex-${id}`, { ref: `ex-${id}`, childID: id, role, state: 'completed', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: { status: 'associated' }, mode: 'sync', callID: `d-${id}` } as never);
  }
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', { tool, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const audit = (op: string) => service.audit.filter(a => a.op === op);
  const settle = (session: string, tool: string, result: string, extra: { exitCode?: number | null; confirmed?: boolean; outcome?: Record<string, unknown>; execution?: string | null; started?: boolean[] } = {}) => {
    const challenge = ROLES.find(r => r[0] === session)?.[2];
    const resource = { run: 'A', sessionID: session, ...(challenge ? { challengeId: challenge } : {}), callID: `r${++n}`, tool, state: 'active', controller: new AbortController(), deadline: Date.now() + 60_000,
      ...(extra.execution === null || !challenge ? {} : { execution: extra.execution ?? `ex-${session}` }) };
    // A managed call keeps its outcome facts on the resource itself (http.batch results), as the operation does.
    if (extra.outcome) (resource as any).outcome = extra.outcome;
    internalsOf(service).settleResource(resource as never, result, extra.exitCode, undefined, undefined, extra.confirmed ?? false, extra.started);
    return resource;
  };
  const experiments = () => internalsOf(service).settledExperiments.length as number;
  const round = (now?: number) => service.hostRoundEnd(now);
  return { service, store, call, audit, settle, experiments, round };
}
const record = (f: Fixture, patch: Record<string, unknown>) => (internalsOf(f.service).completions as unknown as { records: unknown[] }).records.push({ intent: '00000000-0000-4000-8000-000000000001', run: 'A', challenge: 'X', version: 'v1', judge: null,
  candidateSha256: 'a'.repeat(64), candidateSize: 1, state: 'confirmed', sent: true, solved: false, createdAt: 1, updatedAt: 1, ...patch });
const judge = (max?: number) => ({ id: 'judge', timeoutMs: 1_000, limits: { attempts: max === undefined ? { kind: 'unlimited' } : { kind: 'limited', max } }, submit: async () => ({}) });
const noteOf = (f: Fixture, session = 'solver-x', slot = 'facts', text = 'synthetic fact') => f.call(session, 'recon.note', { slot, text });

describe('V21 settled experiments (§3 已結算實驗)', () => {
  it('counts a completed or timed-out http call and a confirmed non-cancelled job of an experiment role, once, with challenge, seq and fingerprint', () => {
    const f = fixture();
    f.settle('solver-x', 'http.request', 'completed', { outcome: { status: 200 } });
    f.settle('recon-x', 'http.batch', 'timeout', { outcome: { status: 'batch', results: ['timeout'] }, started: [true] });
    f.settle('verifier-x', 'job.run', 'exited', { exitCode: 0, confirmed: true });
    f.settle('solver-x', 'job.run', 'timed_out', { confirmed: true });
    expect(f.experiments()).toBe(4);
    const rows = internalsOf(f.service).settledExperiments as Array<{ challengeId: string; seq: number; outcomeFingerprint: string }>;
    expect(rows.every(r => r.challengeId === 'X' && Number.isSafeInteger(r.seq) && /^[0-9a-f]{16}$/.test(r.outcomeFingerprint))).toBe(true);
    const settledSeqs = f.audit('tool.settled').map(a => a.seq);
    expect(rows.map(r => r.seq)).toEqual(settledSeqs);
  });

  it('does not count admission refusals, connection failures, cancellations, cleanup_unknown, unconfirmed jobs, non-experiment tools or non-experiment roles', () => {
    const f = fixture();
    for (const refusal of ['http hop limit', 'connection refused', 'connection reset', 'failed', 'cancelled']) f.settle('solver-x', 'http.request', refusal);
    f.settle('solver-x', 'http.batch', 'cancelled');
    f.settle('solver-x', 'job.run', 'cancelled', { confirmed: true });
    f.settle('solver-x', 'job.run', 'failed_to_start', { confirmed: true });
    f.settle('solver-x', 'job.run', 'exited', { confirmed: false });
    f.settle('solver-x', 'job.run', 'cleanup_unknown');
    for (const tool of ['callback.create', 'callback.poll', 'callback.close', 'workspace.write', 'artifact.publish']) f.settle('solver-x', tool, 'completed');
    // No execution (a coordinator or critic call) or an execution of another role is not an experiment.
    f.settle('critic', 'http.request', 'completed');
    f.settle('solver-x', 'http.request', 'completed', { execution: null });
    internalsOf(f.service).executions.get('ex-solver-x')!.role = 'engineer';
    f.settle('solver-x', 'http.request', 'completed');
    expect(f.experiments()).toBe(0);
  });

  it('http.batch counts only when an item has an HTTP status or timed out after its HTTP attempt started; all-refused and all-failed batches, and an aborted batch that never reached the target, do not', () => {
    const batch = (results: unknown[], result = 'completed', started?: boolean[]) => { const before = f.experiments(); f.settle('solver-x', 'http.batch', result, { outcome: { status: 'batch', results }, started }); return f.experiments() - before; };
    const f = fixture();
    expect(batch([200, 'connection refused'])).toBe(1);
    expect(batch(['http hop limit', 404])).toBe(1);
    expect(batch(['connection refused', 'timeout'], 'completed', [true, true])).toBe(1);
    // V27: a timeout without the host's started fact never reached the target; a started item that was refused does not lend it one.
    expect(batch(['connection refused', 'timeout'], 'timeout', [true, false])).toBe(0);
    expect(batch(['timeout', 'timeout'], 'timeout', [false, false])).toBe(0);
    expect(batch(['timeout', 'timeout'], 'timeout')).toBe(0);
    expect(batch(['timeout', 'timeout'], 'timeout', [false, true])).toBe(1);
    expect(batch(['timeout', 'timeout'], 'cleanup_unknown', [true, true])).toBe(0);
    expect(batch(['connection refused', 'connection reset', 'error', 'http hop limit'])).toBe(0);
    expect(batch(['cancelled', 'cancelled'], 'cancelled', [true, true])).toBe(0);
    expect(batch([])).toBe(0);
    // Aborted by the deadline: the whole call is `timeout`; only items that carry a status or a started `timeout` count.
    expect(batch(['connection refused', 'http hop limit'], 'timeout')).toBe(0);
    expect(batch([200, 'timeout'], 'timeout', [true, false])).toBe(1);
  });

  it('job.run: timed_out counts, failed_to_start and cancelled do not', () => {
    const f = fixture();
    f.settle('solver-x', 'job.run', 'timed_out', { confirmed: true });
    expect(f.experiments()).toBe(1);
    f.settle('solver-x', 'job.run', 'failed_to_start', { confirmed: true });
    f.settle('solver-x', 'job.run', 'cancelled', { confirmed: true });
    expect(f.experiments()).toBe(1);
  });

  it('never counts twice: a repeated settle and a late cleanup confirmation of a cleanup_unknown call add nothing', () => {
    const f = fixture();
    const resource = f.settle('solver-x', 'http.request', 'completed');
    internalsOf(f.service).settleResource(resource as never, 'completed');
    expect(f.experiments()).toBe(1);
    const unknown = f.settle('solver-x', 'job.run', 'cleanup_unknown');
    internalsOf(f.service).settleResource(unknown as never, 'exited', 0, undefined, undefined, true);
    expect(f.experiments()).toBe(1);
  });
});

describe('V21 round counters and the end-of-round entry', () => {
  const noProgress = (f: Fixture) => f.audit('run.round').map(a => (a.detail as any).noProgressRounds);

  it('V19 sequence: stop with 270 s left and no configured reserve opens the next round; after that two note-only rounds end with no_progress', async () => {
    const f = fixture({ remainingMs: 270_000, challenges: ['X'] });
    f.settle('solver-x', 'http.request', 'completed');
    // Round 0 (the start turn) had an experiment: the counter is reset and the run goes on although the Coordinator had stopped with 270 s left.
    const first = f.round();
    expect(first).toMatchObject({ action: 'open_round', mode: 'explore' });
    expect((first as { text: string }).text).toContain('剩餘約 4 分鐘');
    await noteOf(f);
    expect(f.round()).toMatchObject({ action: 'open_round' });
    await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: 'time_reserve' });
    expect(f.round()).toEqual({ action: 'end', endReason: 'no_progress' });
    expect(noProgress(f)).toEqual([0, 1]);
    expect(f.audit('run.round').map(a => (a.detail as any).round)).toEqual([1, 2]);
  });

  it('V18 sequence: 272 s left and a self-reported time_reserve opens the next round; the reply says the reserve is not configured', async () => {
    const f = fixture({ remainingMs: 272_000, challenges: ['X'] });
    const reply = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: 'time_reserve' });
    expect(reply.warnings).toContain(STOP_AND_REPORT_NOTICE);
    expect(reply.warnings.some((w: string) => w.includes('stop_reason_code=time_reserve') && w.includes('未配置 time_reserve') && w.includes('剩餘 4 分鐘'))).toBe(true);
    expect(f.round()).toMatchObject({ action: 'open_round', mode: 'explore' });
  });

  it('only a newly settled experiment resets the no-progress counter; refusals, connection failures, cancellations, notes and callbacks do not', async () => {
    const f = fixture({ challenges: ['X'] });
    expect(f.round()).toMatchObject({ action: 'open_round' }); // empty first round: 1
    f.settle('solver-x', 'http.request', 'connection refused');
    f.settle('solver-x', 'http.request', 'http hop limit');
    f.settle('solver-x', 'http.request', 'cancelled');
    f.settle('solver-x', 'job.run', 'cancelled', { confirmed: true });
    f.settle('solver-x', 'callback.poll', 'completed');
    await noteOf(f); await f.call('root', 'progress.note', { stage: 'solve', route: 'continue', summary: 'synthetic note' });
    expect(f.round()).toEqual({ action: 'end', endReason: 'no_progress' });
    expect(noProgress(f)).toEqual([1]);

    const g = fixture({ challenges: ['X'] });
    expect(g.round()).toMatchObject({ action: 'open_round' });
    g.settle('solver-x', 'http.request', 'completed');
    expect(g.round()).toMatchObject({ action: 'open_round' });
    expect(noProgress(g)).toEqual([1, 0]);
    expect(g.round()).toMatchObject({ action: 'open_round' });
    expect(g.round()).toEqual({ action: 'end', endReason: 'no_progress' });
  });

  it('rounds with experiments can follow one another without limit; the previous-round count and distinct outcomes are recorded', () => {
    const f = fixture({ challenges: ['X'] });
    for (let i = 0; i < 5; i++) {
      f.settle('solver-x', 'http.request', 'completed', { outcome: { status: 200 } });
      f.settle('solver-x', 'http.request', 'completed', { outcome: { status: i % 2 ? 404 : 200 } });
      expect(f.round()).toMatchObject({ action: 'open_round', mode: 'explore' });
    }
    const rounds = f.audit('run.round').map(a => a.detail as any);
    expect(rounds).toHaveLength(5);
    expect(rounds.every(r => r.previousExperiments === 2 && r.noProgressRounds === 0 && r.mode === 'explore')).toBe(true);
    expect(rounds.map(r => r.distinctOutcomes)).toEqual([1, 2, 1, 2, 1]);
  });

  it('one call updates the counter once and a returned decision does not depend on self-reports', async () => {
    const f = fixture({ challenges: ['X'] });
    await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: 'solved', skip_review_reason: 'done' });
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'stop_and_report', summary: 'synthetic review', challenge: 'X' });
    f.service.recordStopReadiness();
    expect(f.round()).toMatchObject({ action: 'open_round' });
    expect(noProgress(f)).toEqual([1]);
  });

  it('row 1 from host facts: solved, unreachable, submission unknown / exhausted, candidate_only, mixed and no_challenges', () => {
    const solved = fixture({ challenges: ['X'] }); record(solved, { solved: true, state: 'confirmed', judge: 'judge', businessOutcome: 'accepted' });
    expect(solved.round()).toEqual({ action: 'end', endReason: 'solved' });

    const unreachable = fixture({ challenges: ['X'] });
    vi.spyOn(internalsOf(unreachable.service).reachability, 'snapshot').mockReturnValue({ X: { active: true } } as never);
    expect(unreachable.round()).toEqual({ action: 'end', endReason: 'target_unreachable' });

    const unknown = fixture({ challenges: ['X'], judges: { X: judge(3) } }); record(unknown, { judge: 'judge', state: 'unknown', sent: true });
    expect(unknown.round()).toEqual({ action: 'end', endReason: 'submission_unknown' });

    const exhausted = fixture({ challenges: ['X'], judges: { X: judge(1) } }); record(exhausted, { judge: 'judge', state: 'confirmed', rejection: 'wrong_answer' });
    expect(exhausted.round()).toEqual({ action: 'end', endReason: 'submission_exhausted' });

    const roomLeft = fixture({ challenges: ['X'], judges: { X: judge(2) } }); record(roomLeft, { judge: 'judge', state: 'confirmed', rejection: 'wrong_answer' });
    expect(roomLeft.round()).toMatchObject({ action: 'open_round' });

    const candidateOnly = fixture({ challenges: ['X'] }); record(candidateOnly, { state: 'candidate_only', sent: false });
    expect(candidateOnly.round()).toEqual({ action: 'end', endReason: 'candidate_only' });
    // With a judge a candidate_only record is not a closed challenge.
    const judged = fixture({ challenges: ['X'], judges: { X: judge() } }); record(judged, { judge: 'judge', state: 'candidate_only', sent: false });
    expect(judged.round()).toMatchObject({ action: 'open_round' });

    const mixed = fixture();
    record(mixed, { solved: true, judge: 'judge', businessOutcome: 'accepted' });
    vi.spyOn(internalsOf(mixed.service).reachability, 'snapshot').mockReturnValue({ Y: { active: true } } as never);
    expect(mixed.round()).toEqual({ action: 'end', endReason: 'mixed' });

    expect(fixture({ challenges: [] }).round()).toEqual({ action: 'end', endReason: 'no_challenges' });
  });

  it('rows 2 to 4 from host facts: model calls, time (floor and configured reserve) and no_progress', () => {
    const calls = fixture({ challenges: ['X'], budget: { maxModelCalls: 5 } }); calls.service.admitted = 5;
    expect(calls.round()).toEqual({ action: 'end', endReason: 'model_calls_exhausted' });
    expect(fixture({ challenges: ['X'], remainingMs: 59_000 }).round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(fixture({ challenges: ['X'], remainingMs: 200_000, budget: { minDispatchRemainingMs: 300_000 } }).round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(fixture({ challenges: ['X'], remainingMs: 100_000, budget: { solverClosureReserveMs: 120_000 } }).round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(fixture({ challenges: ['X'], remainingMs: 100_000, budget: { solverClosureReserveMs: 50_000 } }).round()).toMatchObject({ action: 'open_round' });
    const idle = fixture({ challenges: ['X'] });
    expect([idle.round().action, idle.round().action]).toEqual(['open_round', 'end']);
  });

  it('closing round: only with an unprocessed candidate, at most once, never below 30 s; a new package version without a completion record counts', async () => {
    const withCandidate = async (remainingMs: number) => { const f = fixture({ challenges: ['X'], remainingMs }); await noteOf(f, 'solver-x', 'candidate', 'synthetic candidate'); return f; };
    const f = await withCandidate(45_000);
    const closing = f.round();
    expect(closing).toMatchObject({ action: 'open_round', mode: 'closing' });
    expect((closing as { text: string }).text).toContain('送驗、提交，或撤回');
    expect(f.round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(f.audit('run.round').map(a => (a.detail as any).mode)).toEqual(['closing']);
    expect((await withCandidate(25_000)).round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    expect(fixture({ challenges: ['X'], remainingMs: 45_000 }).round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    // A withdrawn candidate is no longer unprocessed.
    const withdrawn = fixture({ challenges: ['X'], remainingMs: 45_000 });
    const c = await noteOf(withdrawn, 'solver-x', 'candidate', 'synthetic candidate');
    await withdrawn.call('solver-x', 'recon.note', { slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: c.id });
    expect(withdrawn.round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    // A package version with and without a completion record.
    const pkg = fixture({ challenges: ['X'], remainingMs: 45_000 });
    spyOnInternal(pkg.service, 'latestPackages').mockReturnValue([['X', 'v1']]);
    expect(pkg.round()).toMatchObject({ action: 'open_round', mode: 'closing' });
    const done = fixture({ challenges: ['X'], remainingMs: 45_000, judges: { X: judge() } });
    spyOnInternal(done.service, 'latestPackages').mockReturnValue([['X', 'v1']]);
    record(done, { judge: 'judge', version: 'v1', state: 'confirmed', rejection: 'wrong_answer' });
    expect(done.round()).toEqual({ action: 'end', endReason: 'time_exhausted' });
    // A candidate on a closed challenge is not looked at.
    const closed = fixture({ challenges: ['X'], remainingMs: 45_000 });
    await noteOf(closed, 'solver-x', 'candidate', 'synthetic candidate'); record(closed, { solved: true, judge: 'judge', businessOutcome: 'accepted' });
    expect(closed.round()).toEqual({ action: 'end', endReason: 'solved' });
  });

  it('the explore message quotes the latest Critic redirect checks (cleaned, redacted) with the experiments settled after that note, and the open ids', async () => {
    const f = fixture({ challenges: ['X'], redactions: [SECRET] });
    const q = await noteOf(f, 'recon-x', 'questions', 'synthetic open question');
    f.settle('solver-x', 'http.request', 'completed'); // before the Critic note: not counted for the check
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'synthetic review', challenge: 'X', required_checks: [`probe ${SECRET} edge`, 'second check', 'third check'] });
    f.settle('solver-x', 'http.request', 'completed', { outcome: { status: 500 } });
    f.settle('solver-x', 'http.request', 'completed', { outcome: { status: 404 } });
    const result = f.round();
    expect(result.action).toBe('open_round');
    const text = (result as { text: string }).text;
    expect(text).not.toContain(SECRET);
    expect(text).toContain('「probe <redacted> edge」');
    expect(text).toContain('「third check」');
    expect(text).toContain('此 note 之後已結算實驗 2 次');
    expect(text).toContain(`仍 open 的 question #${q.id}`);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(ROUND_MESSAGE_MAX_BYTES);
  });

  it('later non-redirect Critic notes do not hide the checks; only a newer redirect with checks replaces them; the experiment count follows the redirect seq', async () => {
    const f = fixture({ challenges: ['X'] });
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'synthetic review', challenge: 'X', required_checks: ['old check'] });
    const redirectSeq = f.audit('progress.note').at(-1)!.seq;
    f.settle('solver-x', 'http.request', 'completed');
    for (const route of ['continue', 'stop_and_report']) await f.call('critic', 'progress.note', { stage: 'recovery', route, summary: 'synthetic review', challenge: 'X' });
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'synthetic review', challenge: 'X' }); // redirect without checks: not a replacement
    f.settle('solver-x', 'http.request', 'completed', { outcome: { status: 404 } });
    const first = (f.round() as { text: string }).text;
    expect(first).toContain('「old check」');
    expect(first).toContain('此 note 之後已結算實驗 2 次');
    expect(internalsOf(f.service).settledExperiments.every((e: { seq: number }) => e.seq > redirectSeq)).toBe(true);
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'synthetic review', challenge: 'X', required_checks: ['new check'] });
    f.settle('solver-x', 'http.request', 'completed');
    const second = (f.round() as { text: string }).text;
    expect(second).toContain('「new check」');
    expect(second).not.toContain('old check');
    expect(second).toContain('此 note 之後已結算實驗 1 次');
    // The stop warning keeps its own rule (the latest note decides): a later continue note clears that reminder but not the quoted checks.
    await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X' });
    f.settle('solver-x', 'http.request', 'completed');
    expect(internalsOf(f.service).latestCriticNote('X')!.detail.route).toBe('continue');
    expect((f.round() as { text: string }).text).toContain('「new check」');
  });
});

describe('V21 lifecycle records', () => {
  it('records one run.end whatever the path; the first reason wins; the snapshot feeds state/run.json', () => {
    const f = fixture({ challenges: ['X'] });
    expect(f.service.lifecycleSnapshot()).toEqual({ endReason: null, hostRounds: 0 });
    f.round();
    f.service.recordRunEnd('no_progress');
    f.service.recordRunEnd('deadline');
    const ends = f.audit('run.end');
    expect(ends).toHaveLength(1);
    expect(ends[0]!.detail).toMatchObject({ endReason: 'no_progress', rounds: 1, noProgressRounds: 1, experiments: 0 });
    expect(Object.keys(ends[0]!.detail as object).sort()).toEqual(['endReason', 'experiments', 'noProgressRounds', 'remainingMs', 'rounds']);
    expect(f.service.lifecycleSnapshot()).toEqual({ endReason: 'no_progress', hostRounds: 1 });
  });

  it('run.end carries the last self-reported code as a claim, and the ledger projection keeps whitelisted values only', async () => {
    const f = fixture({ challenges: ['X'] });
    await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: 'channels_exhausted' });
    f.round(); f.service.recordRunEnd('time_exhausted');
    expect(f.audit('run.end')[0]!.detail).toMatchObject({ endReason: 'time_exhausted', lastStopReasonCode: 'channels_exhausted' });
    const events = (progressDigest(f.service.audit, { runId: 'A' }) as any).recent;
    const end = events.find((e: any) => e.op === 'run.end'), rnd = events.find((e: any) => e.op === 'run.round');
    expect(end.facts).toMatchObject({ endReason: 'time_exhausted', lastStopReasonCode: 'channels_exhausted', rounds: 1 });
    expect(rnd.facts).toMatchObject({ round: 1, mode: 'explore', previousExperiments: 0, noProgressRounds: 1 });
    const hostile = [{ seq: 1, t: 1, at: 1, sessionID: 'root', op: 'run.end', allow: true, detail: { endReason: `solved ${SECRET}`, lastStopReasonCode: 'invented', rounds: -1, experiments: 2.5, text: 'free' } },
      { seq: 2, t: 2, at: 2, sessionID: 'root', op: 'run.round', allow: true, detail: { mode: 'weird', round: '3', remainingMs: 5, free: 'text' } }] as any;
    const projected = (progressDigest(hostile, { runId: 'A', redactions: [SECRET] }) as any).recent;
    expect(projected.find((e: any) => e.op === 'run.end').facts).toEqual({});
    expect(projected.find((e: any) => e.op === 'run.round').facts).toEqual({ remainingMs: 5 });
  });

  it('progress.note stop_and_report: the notice is always present, independent of skip_review_reason and of the workbook; stopReasonSupported only for checkable codes', async () => {
    const f = fixture({ challenges: ['X'] });
    const plain = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', skip_review_reason: 'deadline reached' });
    expect(plain.warnings).toEqual([STOP_AND_REPORT_NOTICE]);
    expect(plain).toMatchObject({ route: 'stop_and_report' });
    const noStore = fixture({ challenges: ['X'], store: false });
    expect((await noStore.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop' })).warnings).toEqual([STOP_AND_REPORT_NOTICE]);
    const other = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: 'capability_gap' });
    expect((other.warnings as string[]).some(w => w.startsWith('stop_reason_code='))).toBe(false);
    expect(other.warnings).toContain(STOP_AND_REPORT_NOTICE);
    const notes = f.audit('progress.note').map(a => a.detail as Record<string, unknown>);
    expect(notes.every(d => !('stopReasonSupported' in d))).toBe(true);
    // Only the Coordinator's stop_and_report gets it; a continue note and a Critic note do not.
    expect(await f.call('root', 'progress.note', { stage: 'solve', route: 'continue', summary: 'synthetic note', challenge: 'X' })).not.toHaveProperty('warnings');
    expect((await f.call('critic', 'progress.note', { stage: 'recovery', route: 'stop_and_report', summary: 'synthetic review', challenge: 'X' })).warnings ?? []).not.toContain(STOP_AND_REPORT_NOTICE);
  });

  it.each<[string, Partial<RunBudget>, (f: Fixture) => void, boolean, string?]>([
    ['solved', {}, f => record(f, { solved: true, judge: 'judge', businessOutcome: 'accepted' }), true],
    ['solved', {}, () => undefined, false, '未被可信回執確認解出的題目：X'],
    ['target_unreachable', {}, f => vi.spyOn(internalsOf(f.service).reachability, 'snapshot').mockReturnValue({ X: { active: true } } as never), true],
    ['target_unreachable', {}, () => undefined, false, 'reachability 未確認不可達的題目：X'],
    ['budget_exhausted', {}, f => { f.service.admitted = 50; }, true],
    ['budget_exhausted', {}, () => undefined, false, '額度未用完'],
    ['time_reserve', { solverClosureReserveMs: 3_600_000 }, () => undefined, true],
    ['time_reserve', { solverClosureReserveMs: 60_000 }, () => undefined, false, 'time_reserve 未生效的題目：X'],
    ['time_reserve', {}, () => undefined, false, '未配置 time_reserve'],
    ['channels_exhausted', {}, () => undefined, false, '仍有可用渠道的題目：X'],
    ['channels_exhausted', {}, f => { spyOnInternal(f.service, 'channelCapabilities').mockReturnValue({ challenge: { anyActiveObservationChannel: false } } as never); }, true]
  ])('stopReasonSupported for %s against host facts (supported=%s)', async (code, budget, arrange, supported, fact) => {
    const f = fixture({ challenges: ['X'], budget });
    arrange(f);
    const reply = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X', stop_reason_code: code });
    const detail = f.audit('progress.note').at(-1)!.detail as any;
    expect(detail.stopReasonSupported).toBe(supported);
    expect(reply.warnings).toContain(STOP_AND_REPORT_NOTICE);
    const mismatch = (reply.warnings as string[]).filter(w => w.startsWith(`stop_reason_code=${code}`));
    expect(mismatch).toHaveLength(supported ? 0 : 1);
    if (fact) expect(mismatch[0]).toContain(fact);
    // The new audit field is a boolean: no model text is copied into it.
    expect(typeof detail.stopReasonSupported).toBe('boolean');
    expect(JSON.stringify(detail.warnings)).not.toContain('synthetic stop');
  });

  it('time_reserve projection: unconfigured is a fixed {configured:false, active:false} and challengeTimeReserve stays undefined; configured keeps its shape', async () => {
    const off = fixture({ challenges: ['X'] });
    expect(internalsOf(off.service).challengeTimeReserve('X', Date.now())).toBeUndefined();
    await noteOf(off);
    expect((await off.call('root', 'progress.read', {})).timeReserve).toEqual({ configured: false, active: false });
    const on = fixture({ challenges: ['X'], budget: { solverClosureReserveMs: 120_000 } });
    expect(internalsOf(on.service).challengeTimeReserve('X', Date.now())).toMatchObject({ active: false, effectiveReserveMs: 120_000 });
    const read = (await on.call('root', 'progress.read', {})).timeReserve;
    expect(Object.keys(read)).toEqual(['X']);
    expect(Object.keys(read.X).sort()).toEqual(['active', 'effectiveReserveMs', 'fullReserveMs', 'mode', 'remainingBeforeReserveMs', 'remainingMs']);
    expect(read.X).not.toHaveProperty('configured');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// launcher level: scripted engine

function syntheticProfile(budget: Record<string, unknown> = {}) {
  const dir = temp.tempDir('v21-launch-'), file = join(dir, 'profile.json');
  vi.stubEnv('SYNTH_PROVIDER_KEY', 'synthetic-provider-key-1234567890');
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
  writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'synthetic statement' }] }));
  writeFileSync(file, JSON.stringify({ profileId: 'synthetic-v21', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
    budget: { wallClockMs: 700_000, maxSteps: 50, maxToolJobs: 3, maxObservableTokens: 1_000_000, ...budget }, os: { platform: 'linux' } }));
  mkdirSync(join(dir, 'runs'));
  return { file, dir };
}
const assistant = (id: string, extra: Record<string, unknown> = {}) => ({ info: { id, sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 1, output: 1, reasoning: 0 }, finish: 'stop',
  time: { created: 2, completed: 3 }, ...extra }, parts: [{ type: 'text', text: 'synthetic report' }] });
const USER = { info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] };

/**
 * A scripted root: every promptAsync is recorded with its text; `onPrompt(index, text, service)` runs inside it so a test can settle experiments "during" a round.
 * The root reads as idle with the same finished assistant message unless `messages()` is overridden.
 */
function scriptedEngine(script: { onPrompt?: (index: number, text: string, service: ControlService) => void; messages?: (service: ControlService) => unknown[]; status?: (signal?: AbortSignal) => Record<string, { type: string }> | Promise<Record<string, { type: string }>>; statusFails?: boolean } = {}) {
  const prompts: string[] = [];
  let service: ControlService | undefined;
  const original = ControlService.prototype.bindRoot;
  vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { service = this; return original.call(this, id); });
  fakeBridge.start.mockResolvedValue({ version: 'fake-1', close: async () => {}, client: { track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
    session: { create: async () => ({ data: { id: 'root' } }), get: async () => ({ data: { id: 'root' } }), children: async () => ({ data: [] }), abort: async () => ({ data: true }),
      promptAsync: async (input: { parts: Array<{ text: string }> }) => { const text = input.parts[0]!.text; prompts.push(text); script.onPrompt?.(prompts.length - 1, text, service!); return {}; },
      messages: async () => ({ data: script.messages ? script.messages(service!) : [USER, assistant('a1')] }),
      status: async (_input: unknown, options?: { signal?: AbortSignal }) => { if (script.statusFails) throw new Error('status unavailable'); return { data: script.status ? await script.status(options?.signal) : { root: { type: 'idle' } } }; } } } });
  return { prompts, service: () => service! };
}
/** An http experiment of the solver execution, as a settled managed call would leave it. */
function experiment(service: ControlService, result = 'completed') {
  const executions = internalsOf(service).executions as Map<string, unknown>;
  if (!executions.has('ex-launch')) executions.set('ex-launch', { ref: 'ex-launch', childID: 'child', role: 'domain-solver', state: 'completed', run: 'run', parent: 'root', challengeId: 'X', delivered: true, source: { status: 'associated' }, mode: 'sync', callID: 'd1' });
  internalsOf(service).settleResource({ run: 'run', sessionID: 'child', challengeId: 'X', callID: `k${Math.random()}`, tool: 'http.request', state: 'active', controller: new AbortController(), deadline: Date.now() + 60_000, execution: 'ex-launch' }, result);
}
async function run(p: { file: string; dir: string }, options: { deadlineMs?: number; signal?: AbortSignal } = {}) {
  const result = await launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'run', allowHostJobs: true, toolImage: undefined, deadlineMs: options.deadlineMs ?? 120_000, ...(options.signal ? { signal: options.signal } : {}) });
  const read = (rel: string) => JSON.parse(readFileSync(join(p.dir, 'runs/run', rel), 'utf8'));
  const audit = read('evidence/control-audit.json') as Array<{ op: string; detail?: any }>;
  return { result, state: read('state/run.json'), audit, progress: readFileSync(join(p.dir, 'runs/run/progress.md'), 'utf8'),
    ops: (op: string) => audit.filter(a => a.op === op), events: (event: string) => (read('state/run.json').timeline as Array<{ event: string; detail?: any }>).filter(t => t.event === event) };
}

describe('V21 launcher loop', () => {
  it('rounds with experiments open one after another, then no_progress ends the run as completed; run.json and the ledger carry the host facts', async () => {
    const engine = scriptedEngine({ onPrompt: (index, _text, service) => { if (index <= 1) experiment(service); } });
    const out = await run(syntheticProfile());
    expect(out.result).toMatchObject({ code: 0, status: 'completed' });
    // prompt 0 is the start message; prompts 1..3 are host rounds. Rounds 0 and 1 had experiments, rounds 2 and 3 only idled.
    expect(engine.prompts).toHaveLength(4);
    expect(engine.prompts.slice(1).map(t => t.startsWith('[CTF host round'))).toEqual([true, true, true]);
    expect(engine.prompts[1]).toContain('[CTF host round 1]');
    expect(out.ops('run.round').map(a => a.detail.noProgressRounds)).toEqual([0, 0, 1]);
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.ops('run.end')[0]!.detail).toMatchObject({ endReason: 'no_progress', rounds: 3, noProgressRounds: 2, experiments: 2 });
    expect(out.state).toMatchObject({ status: 'completed', stopReason: 'completed', endReason: 'no_progress', hostRounds: 3 });
    expect(out.events('host_round')).toHaveLength(3);
    expect(out.events('root_idle')[0]!.detail).toMatchObject({ endReason: 'no_progress' });
    expect(out.ops('stop.readiness')).toHaveLength(1);
    expect(out.progress).toContain('Host run 生命週期（宿主事實）: endReason=no_progress');
    expect(out.progress).toContain('宿主回合=3');
  }, 30_000);

  it('work in flight does not trigger a round: the run waits for its deadline and ends with exactly one run.end equal to its stop reason', async () => {
    const engine = scriptedEngine({ status: () => ({ root: { type: 'idle' } }) });
    const p = syntheticProfile();
    const origin = ControlService.prototype.hasOutstandingWork;
    vi.spyOn(ControlService.prototype, 'hasOutstandingWork').mockImplementation(function (this: ControlService, ...args: Parameters<typeof origin>) { void args; return true; });
    const out = await run(p, { deadlineMs: 2_500 });
    expect(out.result.status).toBe('deadline_exceeded');
    expect(engine.prompts).toHaveLength(1);
    expect(out.ops('run.round')).toHaveLength(0);
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.ops('run.end')[0]!.detail.endReason).toBe('deadline');
    expect(out.state).toMatchObject({ stopReason: 'deadline', endReason: 'deadline', hostRounds: 0 });
  }, 30_000);

  it('a stop reason that appears at the recheck right before the round decision pre-empts it: no round is recorded for a prompt that is never sent', async () => {
    let reads = 0;
    const engine = scriptedEngine({ messages: service => { reads++; if (reads === 5) void service.stopAll('budget'); return [USER, assistant('a1')]; } });
    const out = await run(syntheticProfile());
    // Reads: loop top, idle snapshot (1st idle); loop top, idle snapshot, the pre-round recheck (2nd idle, where the stop reason appears).
    expect(reads).toBeGreaterThanOrEqual(5);
    expect(out.result.status).toBe('budget_exceeded');
    expect(engine.prompts).toHaveLength(1);
    expect(out.ops('run.round')).toHaveLength(0);
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.state).toMatchObject({ stopReason: 'budget', endReason: 'budget', hostRounds: 0 });
  }, 30_000);

  it('the observable-token budget stops the run before any round decision', async () => {
    const engine = scriptedEngine();
    const out = await run(syntheticProfile({ maxObservableTokens: 1 }));
    expect(out.result.status).toBe('budget_exceeded');
    expect(engine.prompts).toHaveLength(1);
    expect(out.ops('run.round')).toHaveLength(0);
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.state).toMatchObject({ stopReason: 'budget', endReason: 'budget' });
  }, 30_000);

  it('user cancellation ends with exactly one run.end equal to user_cancelled', async () => {
    const controller = new AbortController();
    scriptedEngine({ status: () => { controller.abort(); return { root: { type: 'busy' } }; } });
    const out = await run(syntheticProfile(), { signal: controller.signal });
    expect(out.result.status).toBe('cancelled');
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.state).toMatchObject({ stopReason: 'user_cancelled', endReason: 'user_cancelled' });
  }, 30_000);

  // V27 §3.3.3: the timer runs on the monotonic clock, so it can fire while the wall clock still reads before the deadline.
  describe('a deadline timer that fires before the wall clock reaches the deadline', () => {
    const LAG_MS = 5_000;
    /**
     * The first SDK status call waits for its own signal; the wall clock steps back before it, so only the timer can know the deadline passed.
     * Later calls (the bounded cleanup) go to `cleanup`.
     */
    const waitingStatus = ({ whenAborted = () => {}, whenWaiting = () => {}, cleanup = () => ({ root: { type: 'idle' } }) }: { whenAborted?: () => void; whenWaiting?: () => void; cleanup?: () => Record<string, { type: string }> } = {}) => (signal?: AbortSignal) => {
      if (vi.isMockFunction(Date.now)) return cleanup();
      const real = Date.now;
      vi.spyOn(Date, 'now').mockImplementation(() => real() - LAG_MS);
      whenWaiting();
      return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => { whenAborted(); reject(signal!.reason); }, { once: true }));
    };

    it('ends the interrupted SDK wait as the deadline, exit code 1, with one run.end', async () => {
      scriptedEngine({ status: waitingStatus() });
      const out = await run(syntheticProfile(), { deadlineMs: 700 });
      expect(out.result).toMatchObject({ code: 1, status: 'deadline_exceeded' });
      expect(out.ops('run.end').map(a => a.detail.endReason)).toEqual(['deadline']);
      expect(out.state).toMatchObject({ stopReason: 'deadline', endReason: 'deadline' });
      expect(out.events('error')).toEqual([]);
    }, 30_000);

    it('a failing cleanup may still end the run as failed, but the recorded reason stays the deadline', async () => {
      scriptedEngine({ status: waitingStatus({ cleanup: () => { throw new Error('synthetic cleanup failure'); } }) });
      const out = await run(syntheticProfile(), { deadlineMs: 700 });
      expect(out.result).toMatchObject({ code: 1, status: 'failed' });
      expect(out.ops('run.end').map(a => a.detail.endReason)).toEqual(['deadline']);
    }, 30_000);

    it('an external cancel seen at the same moment wins', async () => {
      const controller = new AbortController();
      scriptedEngine({ status: waitingStatus({ whenAborted: () => controller.abort() }) });
      const out = await run(syntheticProfile(), { deadlineMs: 700, signal: controller.signal });
      expect(out.result.status).toBe('cancelled');
      expect(out.ops('run.end').map(a => a.detail.endReason)).toEqual(['user_cancelled']);
    }, 30_000);

    it('an already locked budget stop keeps its reason', async () => {
      const engine = scriptedEngine({ status: waitingStatus({ whenWaiting: () => { void engine.service().stopAll('budget'); } }) });
      const out = await run(syntheticProfile(), { deadlineMs: 700 });
      expect(out.result.status).toBe('budget_exceeded');
      expect(out.ops('run.end').map(a => a.detail.endReason)).toEqual(['budget']);
      expect(out.state).toMatchObject({ stopReason: 'budget', endReason: 'budget' });
    }, 30_000);
  });

  it('a local error ends with exactly one run.end equal to error', async () => {
    scriptedEngine({ statusFails: true });
    const out = await run(syntheticProfile());
    expect(out.result.status).toBe('failed');
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.state).toMatchObject({ stopReason: 'error', endReason: 'error' });
    expect(out.progress).toContain('endReason=error');
  }, 30_000);

  it('a failing root request (model fault) ends with exactly one run.end equal to the final stop reason', async () => {
    scriptedEngine({ messages: () => [USER, assistant('a1', { error: { name: 'APIError', data: { message: 'synthetic provider failure', statusCode: 500, isRetryable: true } } })] });
    const out = await run(syntheticProfile());
    expect(out.result.status).not.toBe('completed');
    expect(out.ops('run.end')).toHaveLength(1);
    expect(out.ops('run.round')).toHaveLength(0);
    expect(out.state.endReason).toBe(out.state.stopReason);
    expect(['provider_error', 'error', 'model_request_timeout', 'model_stream_stalled']).toContain(out.state.endReason);
  }, 30_000);

  it('a length continuation comes before the round decision, is not a round, and keeps its own audit', async () => {
    let continued = false;
    const engine = scriptedEngine({ onPrompt: (index) => { if (index === 1) continued = true; },
      messages: () => [USER, continued ? assistant('a2', { finish: 'stop' }) : assistant('a1', { finish: 'length' })] });
    const p = syntheticProfile(), out = await run(p);
    expect(out.result.status).toBe('completed');
    expect(engine.prompts[1]).not.toContain('[CTF host round');
    const ledger = readFileSync(join(p.dir, 'runs/run/progress.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { op: string });
    expect(ledger.filter(e => e.op === 'root.continuation')).toHaveLength(1);
    expect(engine.prompts.filter(t => t.startsWith('[CTF host round'))).toHaveLength(out.ops('run.round').length);
    expect(out.state.hostRounds).toBe(out.ops('run.round').length);
    expect(out.state.rootContinuations).toBe(1);
    expect(out.ops('run.end')).toHaveLength(1);
  }, 30_000);

  it('the closing round is sent once and only with an unprocessed candidate; the run then ends with time_exhausted', async () => {
    spyOnInternalPrototype('unprocessedCandidateChallenges').mockReturnValue(['X']);
    const engine = scriptedEngine({ onPrompt: (_i, _t, service) => experiment(service) });
    const out = await run(syntheticProfile(), { deadlineMs: 50_000 });
    expect(out.result.status).toBe('completed');
    const closing = engine.prompts.filter(t => t.includes('宿主收束回合'));
    expect(closing).toHaveLength(1);
    expect(out.ops('run.round').map(a => a.detail.mode)).toEqual(['closing']);
    expect(out.state).toMatchObject({ endReason: 'time_exhausted', hostRounds: 1 });
  }, 30_000);

  it('without an unprocessed candidate the same shortage ends at once with time_exhausted and sends no round', async () => {
    const engine = scriptedEngine();
    const out = await run(syntheticProfile(), { deadlineMs: 50_000 });
    expect(out.result.status).toBe('completed');
    expect(engine.prompts).toHaveLength(1);
    expect(out.state).toMatchObject({ endReason: 'time_exhausted', hostRounds: 0, stopReason: 'completed' });
    expect(out.ops('run.end')).toHaveLength(1);
  }, 30_000);
});

describe('V21 legacy compatibility', () => {
  it('a run from before V21 (stop.gate and stop.readiness with `enforced`, no run.end) still projects and renders without a host lifecycle claim', () => {
    const legacy = [{ seq: 1, t: 1, at: 1, sessionID: 'root', op: 'stop.readiness', allow: true, detail: { status: 'blocked', remainingMs: 5, activeChannels: true, enforced: true, blockers: { no_critic_review: 1 } } },
      { seq: 2, t: 2, at: 2, sessionID: 'root', role: 'coordinator', op: 'stop.gate', allow: true, detail: { action: 'continue', reason: 'blocked', sequence: 1, remainingMs: 5, challenges: 1, blockers: { no_critic_review: 1 } } }] as any;
    const events = (progressDigest(legacy, { runId: 'A' }) as any).recent;
    expect(events.find((e: any) => e.op === 'stop.readiness').facts).toMatchObject({ status: 'blocked', enforced: true });
    expect(events.find((e: any) => e.op === 'stop.gate').facts).toMatchObject({ action: 'continue', reason: 'blocked', sequence: 1 });
  });
});

describe('V26.4: round decisions with a 180 s dispatch reserve', () => {
  const EXHAUSTED = { action: 'end', endReason: 'time_exhausted' }, EXPLORE = { action: 'open_round', mode: 'explore' }, CLOSING = { action: 'open_round', mode: 'closing' };
  /** The closure reserves of eval-long-soft; the round floor is the dispatch reserve. */
  const SOFT = { minDispatchRemainingMs: 180_000, solverClosureReserveMs: 180_000, solverClosureNoCandidateReserveMs: 60_000 };
  /** Spec §2.3, by remaining ms: without a candidate or package, with an unprocessed candidate, and the latter once the closing round is used. */
  const TABLE = [
    [29_999, EXHAUSTED, EXHAUSTED, EXHAUSTED],
    [30_000, EXHAUSTED, CLOSING, EXHAUSTED],
    [114_000, EXHAUSTED, CLOSING, EXHAUSTED],
    [179_999, EXHAUSTED, CLOSING, EXHAUSTED],
    [180_000, EXPLORE, CLOSING, EXHAUSTED],
    [180_001, EXPLORE, EXPLORE, EXPLORE]
  ] as const;
  const soft = (budget: Partial<RunBudget> = SOFT) => fixture({ challenges: ['X'], budget });
  /** Ends the round with exactly `ms` left. */
  const roundAt = (f: Fixture, ms: number) => f.round(internalsOf(f.service).options.expiresAt - ms);
  const withCandidate = async () => { const f = soft(); await noteOf(f, 'solver-x', 'candidate', 'synthetic candidate'); return f; };

  it('the floor alone: strictly below 180000 the time is short, exactly 180000 is enough while no reserve is active', () => {
    const at = (remainingMs: number, patch: Partial<RoundFacts> = {}) => decide({ remainingMs, minDispatchRemainingMs: 180_000, ...patch });
    for (const ms of [114_000, 179_999]) {
      expect(at(ms)).toEqual(EXHAUSTED);
      expect(at(ms, { hasUnprocessedCandidate: true })).toEqual(CLOSING);
      expect(at(ms, { hasUnprocessedCandidate: true, closingRoundUsed: true })).toEqual(EXHAUSTED);
    }
    for (const ms of [180_000, 180_001]) for (const hasUnprocessedCandidate of [false, true]) expect(at(ms, { hasUnprocessedCandidate })).toEqual(EXPLORE);
  });

  it.each(TABLE)('host facts with %i ms left follow the full reserve table', async (ms, none, candidate, closingUsed) => {
    expect(roundAt(soft(), ms)).toMatchObject(none);
    expect(roundAt(await withCandidate(), ms)).toMatchObject(candidate);
    const used = await withCandidate();
    expect(roundAt(used, 100_000)).toMatchObject(CLOSING);
    used.settle('solver-x', 'http.request', 'completed'); // Keeps no_progress out of the second decision.
    expect(roundAt(used, ms)).toMatchObject(closingUsed);
  });

  it('a published package that was already processed applies the full reserve but opens no closing round', async () => {
    const published = async (processed: boolean) => {
      const f = fixture({ challenges: ['X'], budget: SOFT, judges: { X: judge() } });
      const execution = internalsOf(f.service).executions.get('ex-solver-x')!;
      execution.state = 'running'; // Publishing needs a running execution; the fixture's are finished.
      await f.call('solver-x', 'workspace.write', { path: 'work/candidate.txt', content: 'candidate' });
      const { ref } = await f.call('solver-x', 'artifact.publish', { source: 'file', path: 'work/candidate.txt' });
      const { version } = await f.call('solver-x', 'package.publish', { candidate: { ref, start: 0, end: 9 }, files: [], extraction: 'all', premises: [] });
      execution.state = 'completed';
      if (processed) record(f, { judge: 'judge', version, state: 'confirmed', rejection: 'wrong_answer' });
      return f;
    };
    expect(roundAt(await published(false), 180_000)).toMatchObject(CLOSING);
    for (const ms of [30_000, 114_000, 179_999, 180_000]) expect(roundAt(await published(true), ms), String(ms)).toEqual(EXHAUSTED);
    expect(roundAt(await published(true), 180_001)).toMatchObject(EXPLORE);
  });

  it('without the key the host still passes the 60 s fallback, and only the explicit 180000 moves the floor', () => {
    expect(roundAt(soft({}), 59_999)).toEqual(EXHAUSTED);
    for (const ms of [60_000, 114_000, 179_999]) {
      expect(roundAt(soft({}), ms), String(ms)).toMatchObject(EXPLORE);
      expect(roundAt(soft({ minDispatchRemainingMs: 180_000 }), ms), String(ms)).toEqual(EXHAUSTED);
    }
    expect(roundAt(soft({ minDispatchRemainingMs: 180_000 }), 180_000)).toMatchObject(EXPLORE);
  });
});
