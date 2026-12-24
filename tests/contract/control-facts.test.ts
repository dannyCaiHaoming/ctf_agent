import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { CallbackManager } from '../../apps/launcher/src/callback-tools.js';
import type { CompletionRequests } from '../../apps/launcher/src/completion-tools.js';
import type { Publication } from '../../apps/launcher/src/artifact-tools.js';
import { AuditView } from '../../apps/launcher/src/control/audit-view.js';
import { ControlFacts } from '../../apps/launcher/src/control/control-facts.js';
import { ControlSettings } from '../../apps/launcher/src/control/control-settings.js';
import { EvidenceFacts } from '../../apps/launcher/src/control/evidence-facts.js';
import { ResourceLedger } from '../../apps/launcher/src/control/resource-ledger.js';
import type { ControlOptions, Role } from '../../apps/launcher/src/control/types.js';
import { HOST_FACTS_MAX_BYTES } from '../../apps/launcher/src/control/projections.js';
import { addRootSession, createDispatch, createIdleSolver, createQuietLedger, openChildSession } from './helpers/state-machine-fixture.js';
import { rawEntry } from './helpers/workbook-fixtures.js';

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
  const { dispatch, log } = createDispatch({ options, settings }, {
    onExecutionEnded: () => undefined, onExecutionCancelled: () => undefined, telemetryOf: execution => ledger.telemetry(execution)
  });
  const solver = createIdleSolver({ options, settings, dispatch, log });
  const ledger: ResourceLedger = createQuietLedger({ options, settings, dispatch, log }, solver, () => world.publications);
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
  const root = addRootSession(dispatch, options.expiresAt, T0);
  const child = (sessionID: string, role: Role = 'domain-solver', challengeId: string | undefined = 'X') =>
    openChildSession(dispatch, root, sessionID, role, challengeId, options.expiresAt, T0);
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
  const publication = (ref: string, kind: string, challenge = 'X') => ({ ref, sha256: '0', size: 1, source: { run: 'A', challenge, kind, sessionID: 's1', execution: 'e', resource: ref } }) as unknown as Publication;
  return { options, store, log, dispatch, ledger, solver, evidence, facts, world, child, write, criticNote, publication };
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

  it('停止就緒：已結束而未寫 note 的 Recovery Critic 記 latest_critic_zero_note，寫了就歸零', () => {
    const f = setup({}, ['X']);
    const zeroNote = () => f.facts.stopReadiness('X', T0).blockers.latest_critic_zero_note;
    expect(zeroNote()).toBe(0);
    const { execution } = f.child('critic', 'recovery-critic', undefined);
    execution.state = 'completed';
    expect(zeroNote()).toBe(1);
    f.criticNote();
    expect(zeroNote()).toBe(0);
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

describe('ControlFacts：host_facts 的 live 方向計數（V26 §2.2）', () => {
  type Block = { challenges: Array<Record<string, unknown>>; omitted?: Record<string, number> };
  const hostFacts = (f: ReturnType<typeof setup>, ids: readonly string[]) => f.facts.hostFacts(ids, T0) as Block;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const direction = (open_hypotheses: number, open_questions: number, open_hypotheses_missing_test_or_prediction: number) =>
    ({ open_hypotheses, open_questions, open_hypotheses_missing_test_or_prediction });
  const hypothesis = (over: Record<string, unknown> = {}) => ({ slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis', ...over });

  it('只計 live 的 open 條目；test 或 prediction 任一缺漏、空白或非字串，每列只計一次', () => {
    const f = setup();
    const add = (args: Record<string, unknown>) => f.write('s1', 'domain-solver', args);
    const both = { test: 'synthetic test', prediction: 'synthetic prediction' };
    add(question);
    const old = add(hypothesis());
    add(hypothesis({ ...both, supersedes: old }));
    expect(hostFacts(f, ['X']).challenges[0]!.direction).toEqual(direction(1, 1, 0));
    add(hypothesis()); add(hypothesis({ test: both.test })); add(hypothesis({ prediction: both.prediction }));
    expect(hostFacts(f, ['X']).challenges[0]!.direction).toEqual(direction(4, 1, 3));
    // 規則訂立前的歷史列：缺省 status 視為 open；空白與非字串視為缺漏。
    rawEntry(f.store, 'X', { slot: 'hypotheses', text: 'raw', ...both });
    for (const bad of [{ test: '  ' }, { test: 7 }, { prediction: ' \n' }, { prediction: ['x'] }]) rawEntry(f.store, 'X', { slot: 'hypotheses', text: 'raw', ...both, ...bad });
    rawEntry(f.store, 'X', { slot: 'questions', text: 'raw' });
    expect(hostFacts(f, ['X']).challenges[0]!.direction).toEqual(direction(9, 2, 7));
    // 已有結論、已結案或被取代的條目，以及其他槽位都不計。
    add(hypothesis({ status: 'supported' })); add(hypothesis({ status: 'refuted', scope: refuted.scope, premises: refuted.premises })); add(refuted);
    add({ slot: 'facts', text: 'synthetic fact' });
    for (const status of ['answered', 'dropped']) add({ ...question, status });
    add({ ...question, supersedes: add(question) });
    const [x, y] = hostFacts(f, ['X', 'Y']).challenges;
    expect(x!.direction).toEqual(direction(9, 3, 7));
    expect(x!.stop_readiness).toMatchObject({ blockers: { open_hypotheses: 9, open_questions: 3 } });
    expect(f.facts.stopReadiness('X', T0).blockers).toMatchObject({ open_hypotheses: 9, open_questions: 3 });
    expect(y!.direction).toEqual(direction(0, 0, 0));
  });

  it('沒有 store 或工作簿關閉時省略，而且不算被略去', () => {
    const ids = Array.from({ length: 6 }, (_, i) => `c${i}-${'x'.repeat(40)}`);
    const off = setup({}, ids);
    off.write('s1', 'domain-solver', hypothesis(), undefined, ids[0]!);
    (off.options as { context?: unknown }).context = { workbook: false };
    const none = setup({}, ids);
    (none.options as { experienceStore?: unknown }).experienceStore = undefined;
    for (const f of [off, none]) {
      const block = hostFacts(f, ids);
      expect(block.challenges.every(c => !('direction' in c))).toBe(true);
      expect(block.omitted!.channels).toBeGreaterThan(0);
      expect(block.omitted).not.toHaveProperty('direction');
    }
    expect(off.facts.hostFacts([], T0)).toBeUndefined();
  });

  // V18 基準在這裡逐字寫死，不由受測程式產生：A 題有一條 open hypothesis 與一條 open question，三題都還沒有 Critic 覆核。
  const CHANNELS = { http: 'not_applicable', jobs: 'unavailable', callback: 'unconfigured', any_active: true };
  const baseline = (ids: readonly string[], withChannels: number): Block => ({
    challenges: ids.map((challenge, i) => ({ challenge, phase: 'explore',
      stop_readiness: { status: 'blocked', blockers: { no_critic_review: 1, ...(i === 0 ? { open_hypotheses: 1, open_questions: 1 } : {}) } },
      ...(i < withChannels ? { channels: CHANNELS } : {}) })),
    ...(withChannels < ids.length ? { omitted: { channels: ids.length - withChannels } } : {})
  });
  /** 只加長最後一題的 id，讓基準剛好是指定的位元組數。 */
  const idsFor = (target: number, withChannels: number) => {
    const ids = ['A', 'B', 'C'], pad = target - bytes(baseline(ids, withChannels));
    expect(pad).toBeGreaterThanOrEqual(0);
    return ['A', 'B', `C${'x'.repeat(pad)}`];
  };
  const COUNTS = [direction(1, 1, 1), direction(0, 0, 0), direction(0, 0, 0)];
  const ONE = bytes({ a: 0, direction: COUNTS[0] }) - bytes({ a: 0 }), NEW_OMITTED = Buffer.byteLength(',"omitted":{"direction":3}'), OLD_OMITTED = Buffer.byteLength(',"direction":3');
  const MAX = HOST_FACTS_MAX_BYTES;
  it.each([
    ['三題都剛好放得下', MAX - 3 * ONE, 3, 3, 0],
    ['差 1 位元組：只略去尾端一題', MAX - 3 * ONE + 1, 3, 2, 1],
    ['略去兩題', MAX - 2 * ONE - NEW_OMITTED + 1, 3, 1, 2],
    ['只剩計數剛好放得下', MAX - NEW_OMITTED, 3, 0, 3],
    ['計數差 1 位元組：退回基準', MAX - NEW_OMITTED + 1, 3, 0, 0],
    ['基準恰好 1024：退回基準', MAX, 3, 0, 0],
    ['已有 omitted.channels：計數剛好放得下', MAX - OLD_OMITTED, 2, 0, 3],
    ['已有 omitted.channels：計數差 1 位元組，退回基準', MAX - OLD_OMITTED + 1, 2, 0, 0],
    ['已有 omitted.channels 且基準恰好 1024', MAX, 2, 0, 0]
  ] as const)('1,024 B 壓力：%s', (_, target, withChannels, kept, dropped) => {
    const ids = idsFor(target, withChannels), base = baseline(ids, withChannels);
    expect(bytes(base)).toBe(target);
    const f = setup({}, ids);
    f.write('s1', 'domain-solver', hypothesis(), undefined, 'A'); f.write('s1', 'domain-solver', question, undefined, 'A');
    const block = hostFacts(f, ids);
    const omitted = { ...base.omitted, ...(dropped ? { direction: dropped } : {}) };
    // V27 §3.4：比結構，不比鍵順序；陣列順序、鍵集與每個值仍須與獨立基準一致。
    expect(block).toEqual({ challenges: base.challenges.map((c, i) => i < kept ? { ...c, direction: COUNTS[i] } : c), ...(Object.keys(omitted).length ? { omitted } : {}) });
    expect(bytes(block)).toBeLessThanOrEqual(MAX);
    const stripped = Object.fromEntries(Object.entries(block.omitted ?? {}).filter(([key]) => key !== 'direction'));
    expect({ challenges: block.challenges.map(({ direction: _direction, ...c }) => c), ...(Object.keys(stripped).length ? { omitted: stripped } : {}) }).toEqual(base);
    expect(hostFacts(f, ids)).toEqual(block);
  });
});
