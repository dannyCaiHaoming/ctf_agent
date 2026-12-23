import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import { STOP_AND_REPORT_NOTICE } from '../../apps/launcher/src/run-lifecycle.js';
import type { CompletionRequests } from '../../apps/launcher/src/completion-tools.js';
import type { Publication } from '../../apps/launcher/src/artifact-tools.js';
import { AuditLog } from '../../apps/launcher/src/control/audit-log.js';
import { AuditView } from '../../apps/launcher/src/control/audit-view.js';
import { ControlFacts } from '../../apps/launcher/src/control/control-facts.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../apps/launcher/src/control/dispatch-state.js';
import { EvidenceFacts } from '../../apps/launcher/src/control/evidence-facts.js';
import { ResourceLedger } from '../../apps/launcher/src/control/resource-ledger.js';
import { SolverLifecycle } from '../../apps/launcher/src/control/solver-lifecycle.js';
import type { AuditRecord, Binding, ControlOptions, Role } from '../../apps/launcher/src/control/types.js';

// V23：兩個唯讀判斷類別只搭真的狀態機、AuditLog 與 ExperienceStore，不建 ControlService。
const T0 = 1_000_000;
let dir: string;
const stores: ExperienceStore[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); dir = mkdtempSync(join(tmpdir(), 'v23-facts-')); });
afterEach(() => { vi.useRealTimers(); for (const s of stores.splice(0)) s.db.close(); rmSync(dir, { recursive: true, force: true }); });

function setup(budget: Partial<ControlOptions['budget']> = {}, ids: readonly string[] = ['X', 'Y']) {
  const store = new ExperienceStore(join(dir, `experience-${stores.length}.sqlite`), []);
  stores.push(store);
  const options = { budget: { maxModelCalls: 100, maxObservableTokens: 1000, ...budget }, expiresAt: T0 + 600_000, runId: 'A',
    challenges: ids.map(id => ({ id, target: null })), experienceStore: store } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const world = { publications: [] as Publication[], completions: [] as ReturnType<CompletionRequests['snapshot']>, unreachable: new Set<string>(), admitted: 0, observed: 0 };
  const dispatch: DispatchState = new DispatchState({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined, telemetryOf: execution => ledger.telemetry(execution)
  });
  const log: AuditLog = new AuditLog(dispatch.bindings, (_record: AuditRecord) => undefined);
  const solver = new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch,
    models: () => ({ recordsForExecution: () => [], confirmedCompactions: () => [] }), stopped: () => false, rootSessionId: () => 'root', timeReserve: () => undefined
  });
  const ledger: ResourceLedger = new ResourceLedger({
    options: () => options, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch, solver: () => solver,
    httpLedger: () => ({ settled: () => undefined }), publicationSnapshot: () => world.publications
  }, { perSecond: 1, burst: 2, maxHopsPerRun: 3 }, () => 0);
  const auditView = new AuditView(log.entries, options);
  const evidence: EvidenceFacts = new EvidenceFacts({
    options: () => options, settings: () => settings, audit: () => log.entries, auditView: () => auditView, dispatch: () => dispatch,
    ledger: () => ledger, publicationSnapshot: () => world.publications
  });
  const callbacks = new CallbackManager({ config: settings.deployment.callback, redactions: [], effectiveDeploymentMode: settings.deployment.mode,
    allowHttpStatic: false, allowRespond: false });
  const submission = { in_flight: false, unknown_pending: false, judge_available: false, remaining: 0 };
  const facts = new ControlFacts({
    options: () => options, settings: () => settings, audit: () => log.entries, auditView: () => auditView, evidence: () => evidence,
    dispatch: () => dispatch, solver: () => solver, ledger: () => ledger, callbacks: () => callbacks,
    reachability: () => ({ fact: id => world.unreachable.has(id) ? { origin: 'o' } as never : undefined,
      snapshot: () => Object.fromEntries([...world.unreachable].map(id => [id, { active: true } as never])) }),
    publicationSnapshot: () => world.publications, completionSnapshot: () => world.completions,
    submissionSnapshot: () => submission as never, admitted: () => world.admitted, observed: () => world.observed
  });
  const root: Binding = { sessionID: 'root', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
  dispatch.addBinding(root);
  const child = (sessionID: string, role: Role = 'domain-solver', challengeId: string | undefined = 'X') => {
    const execution = dispatch.openExecution(root, { callID: `c-${sessionID}`, role, taskID: sessionID, background: true }, challengeId ? { challengeId } : {});
    const binding: Binding = { sessionID, role, parentID: 'root', via: 'dispatch', ...(challengeId ? { challengeId } : {}), scope: 'run', expiresAt: options.expiresAt, state: 'active', boundAt: T0 };
    dispatch.addBinding(binding);
    return { binding, execution };
  };
  let call = 0;
  /** 寫入一筆 workbook 紀錄並照 facade 的形狀記稽核。 */
  const write = (session: string, role: Role, args: Record<string, unknown>, audited: Record<string, unknown> = args, challenge = 'X') => {
    const note = store.note({ run: 'A', challenge, session, role, call: `w${++call}` }, args, () => true, { isExecEvidence: () => true }) as { id: number; sequence: number };
    log.record(session, 'workbook.entry', true, undefined, { challenge, slot: args.slot, id: note.id,
      ...(typeof audited.status === 'string' ? { status: audited.status } : {}), ...(typeof audited.supersedes === 'number' ? { supersedes: audited.supersedes } : {}),
      ...(audited.invalidates ? { invalidates: audited.invalidates } : {}) });
    return note.id;
  };
  const criticNote = (detail: Record<string, unknown> = { challenge: 'X' }) => {
    if (!dispatch.bindings.has('critic')) child('critic', 'recovery-critic', undefined);
    return log.record('critic', 'progress.note', true, undefined, detail);
  };
  const closure = (challengeId = 'X', trigger = 'turn_model_calls') => log.record('root', 'solver.closure', true, undefined, { challengeId, trigger });
  const publication = (ref: string, kind: string, challenge = 'X') => ({ ref, sha256: '0', size: 1, source: { run: 'A', challenge, kind, sessionID: 's1', execution: 'e', resource: ref } }) as unknown as Publication;
  return { options, store, log, dispatch, ledger, solver, evidence, facts, world, child, write, criticNote, closure, publication };
}

const refuted = { slot: 'refuted', text: 'synthetic exclusion', scope: 'synthetic tested scope', premises: [{ statement: 'synthetic premise', status: 'assumed', refs: [] }] };
const question = { slot: 'questions', text: 'synthetic question that would settle the assumption' };

describe('EvidenceFacts', () => {
  it('SQLite 的 invalidates 與稽核關係不一致時，Critic 覆核不算數', () => {
    const consistent = setup();
    consistent.write('s1', 'domain-solver', question);
    const target = consistent.write('s1', 'domain-solver', refuted);
    consistent.write('s1', 'domain-solver', { slot: 'facts', text: 'exec fact', evidence_refs: ['r'], invalidates: [target] });
    consistent.criticNote();
    expect(consistent.evidence.auditProvenance('A', 'X', consistent.store.allRecords('A', 'X')).allUnreviewedRefutations).toEqual([]);

    const mismatch = setup();
    mismatch.write('s1', 'domain-solver', question);
    const id = mismatch.write('s1', 'domain-solver', refuted);
    const args = { slot: 'facts', text: 'exec fact', evidence_refs: ['r'], invalidates: [id] };
    mismatch.write('s1', 'domain-solver', args, { slot: 'facts' });
    mismatch.criticNote();
    const provenance = mismatch.evidence.auditProvenance('A', 'X', mismatch.store.allRecords('A', 'X'));
    expect(provenance.unreviewedRefutations).toEqual([id]);
    expect([...provenance.provenance.reviewedRefutationIds]).toEqual([]);
  });

  it('static-analyst 看不到內部成品，拒絕方式與未知 ref 相同', () => {
    const f = setup();
    const { binding } = f.child('sa', 'static-analyst');
    f.world.publications.push(f.publication('internal', 'recon'), f.publication('shown', 'file'), f.publication('unmarked', 'file'));
    f.ledger.markExplicitPublished('internal');
    f.ledger.markExplicitPublished('shown');
    expect(f.evidence.visiblePublications(binding, 'A').map(p => p.ref)).toEqual(['shown']);
    const refusal = (ref: string) => { try { f.evidence.checkVisibleRef(binding, 'A', ref); return 'allowed'; } catch (error) { return String(error); } };
    expect(refusal('internal')).toBe(refusal('never-existed'));
    expect(refusal('unmarked')).toBe(refusal('never-existed'));
    expect(refusal('internal')).toContain('artifact source');
    expect(refusal('shown')).toBe('allowed');
  });

  it('最新 package 依題目順序回傳每題最後一版', () => {
    const f = setup();
    f.world.publications.push(f.publication('y1', 'package', 'Y'), f.publication('x1', 'package'), f.publication('x2', 'package'), f.publication('other', 'file'));
    expect(f.evidence.latestPackages()).toEqual([['X', 'x2'], ['Y', 'y1']]);
  });
});

describe('ControlFacts', () => {
  it('交接數字：零值與未觸發欄位省略，欄位順序固定；closure 後建議覆核', () => {
    const f = setup({ maxToolJobs: 3 });
    const { execution } = f.child('s1');
    f.child('r1', 'recon');
    vi.setSystemTime(T0 + 1000);
    expect(f.facts.decisionFacts(execution)).toEqual({ remainingMs: 599_000, turnMs: 1000, dispatches: { 'domain-solver': 1, recon: 1 }, packaged: false, remainingJobs: 3 });
    f.closure();
    f.closure('X', 'time_reserve');
    const after = f.facts.decisionFacts(execution);
    expect(Object.keys(after)).toEqual(['remainingMs', 'turnMs', 'dispatches', 'packaged', 'remainingJobs', 'closuresSinceReview', 'criticReviewRecommended']);
    expect(after).toMatchObject({ closuresSinceReview: 1, criticReviewRecommended: true });
    f.write('s1', 'domain-solver', { slot: 'candidate', text: 'synthetic candidate' });
    expect(f.facts.criticReviewRecommended('X', Date.now(), 'A')).toBe(false);
  });

  it('停止就緒：阻擋計數、可見 id 與豁免', () => {
    const f = setup();
    const open = f.write('s1', 'domain-solver', { slot: 'hypotheses', text: 'synthetic hypothesis', status: 'open' });
    const question = f.write('s1', 'domain-solver', { slot: 'questions', text: 'synthetic question' });
    const readiness = f.facts.stopReadiness('X', T0);
    expect(readiness).toMatchObject({ status: 'blocked', remainingMs: 600_000, overflow: false, ids: { open_hypotheses: [open], open_questions: [question] } });
    expect(readiness.blockers).toMatchObject({ open_hypotheses: 1, open_questions: 1, no_critic_review: 1, proposed_candidates: 0 });
    f.world.completions = [{ run: 'A', challenge: 'X', solved: true } as never];
    expect(f.facts.stopReadiness('X', T0)).toMatchObject({ status: 'exempt', exempt: 'solved' });
    expect(f.facts.stopReadinessSummary(T0)).toMatchObject({ status: 'blocked', skipReviewUsedWithActiveChannels: false, blockers: { open_hypotheses: 0, no_critic_review: 1 } });
  });

  it('host_facts：空題目省略；每題欄位順序固定', () => {
    const f = setup({}, ['X']);
    expect(f.facts.hostFacts([], T0)).toBeUndefined();
    const block = f.facts.hostFacts(['X'], T0) as { challenges: Array<Record<string, unknown>> };
    expect(Object.keys(block)).toEqual(['challenges']);
    expect(Object.keys(block.challenges[0]!)).toEqual(['challenge', 'phase', 'stop_readiness', 'channels']);
    expect(block.challenges[0]).toMatchObject({ challenge: 'X', phase: 'explore', stop_readiness: { status: 'blocked', blockers: { no_critic_review: 1 } } });
  });

  it('停止提醒：順序固定，已解出題目跳過，不可達時只留候選提醒', () => {
    const f = setup();
    const { binding } = f.child('s1');
    const root = f.dispatch.bindings.get('root')!;
    const open = f.write('s1', 'domain-solver', { slot: 'hypotheses', text: 'synthetic hypothesis', status: 'open' });
    const question = f.write('s1', 'domain-solver', { slot: 'questions', text: 'synthetic question' });
    const candidate = f.write('s1', 'domain-solver', { slot: 'candidate', text: 'synthetic candidate' });
    f.write('s2', 'domain-solver', { slot: 'questions', text: 'other question' }, { slot: 'questions' }, 'Y');
    f.world.completions = [{ run: 'A', challenge: 'Y', solved: true } as never];
    const note = { route: 'stop_and_report', stage: 'finalize', summary: 'synthetic' } as never;
    expect(f.facts.coordinatorNoteWarnings(binding, note)).toEqual([]);
    const warnings = f.facts.coordinatorNoteWarnings(root, note);
    expect(warnings.map(w => w.split(' [')[0])).toEqual(['X: open hypotheses', 'X: open questions',
      'X: no applicable recovery-critic note yet for workbook entries', 'X: proposed candidates']);
    expect(warnings[0]).toContain(`[${open}]`);
    expect(warnings[1]).toContain(`[${question}]`);
    f.world.unreachable.add('X');
    expect(f.facts.coordinatorNoteWarnings(root, note)).toEqual([expect.stringContaining(`X: proposed candidates [${candidate}]`)]);
  });

  it('stop_and_report：只判定 Coordinator；宿主無法支持時附事實', () => {
    const f = setup({}, ['X']);
    const root = f.dispatch.bindings.get('root')!;
    const note = { route: 'stop_and_report', stop_reason_code: 'budget_exhausted' } as never;
    expect(f.facts.stopAndReportFacts(f.child('s1').binding, note, T0)).toEqual({ warnings: [] });
    f.world.admitted = 2;
    expect(f.facts.stopAndReportFacts(root, note, T0)).toEqual({ stopReasonSupported: false,
      warnings: [STOP_AND_REPORT_NOTICE, 'stop_reason_code=budget_exhausted 與宿主事實不符：模型呼叫 2/100、可觀測 token 0/1000，額度未用完'] });
    f.world.admitted = 100;
    expect(f.facts.stopAndReportFacts(root, note, T0)).toEqual({ stopReasonSupported: true, warnings: [STOP_AND_REPORT_NOTICE] });
  });

  it('回合判斷：有未解題目就開回合，全部解出即結束，且不寫 audit', () => {
    const f = setup({}, ['X']);
    const before = f.log.entries.length;
    const open = f.facts.roundDecision({ noProgressRounds: 0, closingRoundUsed: false }, T0);
    expect(open).toMatchObject({ open: ['X'], candidateChallenges: [], remainingMs: 600_000, decision: { action: 'open_round' } });
    f.world.completions = [{ run: 'A', challenge: 'X', solved: true } as never];
    expect(f.facts.roundDecision({ noProgressRounds: 0, closingRoundUsed: false }, T0).decision.action).toBe('end');
    expect(f.log.entries).toHaveLength(before);
  });
});
