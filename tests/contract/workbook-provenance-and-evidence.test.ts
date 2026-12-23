import {describe,expect,it} from 'vitest';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {workbookView, coordinatorView as coordinatorProjection, classifyEvidenceRef, summarizeEvidenceKinds, countTestedNonExecPremises} from '../../apps/launcher/src/workbook.js';
import {managedToolId} from '../../apps/opencode-plugin/src/index.js';
import {createPluginHarness} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {createWorkbookFixture, WORKBOOK_RUN_SECRET, WORKBOOK_SECRET, coordinatorView, workbookSection as section} from './helpers/workbook-fixtures.js';
import {createSolverRefsFixture} from './helpers/skill-fixtures.js';
import { parseContext as body, prepareContext as prepare } from './helpers/control-service-harness.js';
import { bindSession } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Workbook provenance and evidence (V17-P4): Recovery Critic closed_questions, claim escalation / provenance / review closure
// (2026-12-04 design) and r36 A2 settled http/job resource refs as evidence_refs. Synthetic data and offline services only.
// Unverified-premise design §2: every refuted entry names its premises. ASSUMED needs an open question on the challenge.
const ASSUMED = [{statement: 'synthetic assumption behind the refutation', status: 'assumed', refs: []}];
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const SECRET = WORKBOOK_SECRET;
const RUN_SECRET = WORKBOOK_RUN_SECRET;
const SCOPE = 'synthetic scope';
// Per-case cleanup: each case gets its own registry and its own fixture (helpers/workbook-fixtures).
const cleanup = useTempCleanup();
const fixture = () => createWorkbookFixture(cleanup);

describe('Recovery Critic closed_questions (unverified-premise design §2, candidate B)', () => {
  const HOST = {submission: null, packages: [], completions: [], executions: {}} as never;
  const critic = (store: ExperienceStore, clean = (t: string) => t) => coordinatorProjection([{id: 'X', rows: store.allRecords('A', 'X'), host: HOST}], 30, clean, undefined, 'recovery-critic');
  const coordinator = (store: ExperienceStore) => coordinatorProjection([{id: 'X', rows: store.allRecords('A', 'X'), host: HOST}], 30, (t: string) => t);
  const challenge = (p: any) => p.view.challenges[0];

  async function closeQuestions(note: ReturnType<typeof fixture>['note'], count: number, textOf = (i: number) => `closed ${i}`) {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      const q = await note('recon', {slot: 'questions', text: `question ${i}`});
      ids.push((await note('recon', {slot: 'questions', text: textOf(i), status: i % 2 ? 'answered' : 'dropped', supersedes: q.id})).id);
    }
    return ids;
  }

  it('lists the newest 8 closed questions with id, status and cleaned truncated text; closed entries stay out of the slots', async () => {
    const {store, note} = fixture();
    const open = await note('recon', {slot: 'questions', text: 'still open'});
    const ids = await closeQuestions(note, 10, i => `closed ${i} SYNTH-TOKEN ${'t'.repeat(200)}`);
    const p = critic(store, t => t.split('SYNTH-TOKEN').join('<redacted>'));
    const closed = challenge(p).closed_questions;
    expect(closed).toHaveLength(8);
    expect(closed.map((q: any) => q.id)).toEqual(ids.slice(-8));
    expect(closed.map((q: any) => q.status)).toEqual(ids.slice(-8).map((_, k) => (k + 2) % 2 ? 'answered' : 'dropped'));
    for (const q of closed) {
      expect(Object.keys(q).sort()).toEqual(['id', 'status', 'text']);
      // r22: closed-question lines are capped at 200 code points (CRITIC_CLOSED_QUESTION_LINE).
      expect(Array.from(q.text as string).length).toBe(200);
      expect(q.text).toContain('<redacted>');
      expect(q.text).not.toContain('SYNTH-TOKEN');
      expect((q.text as string).endsWith('…')).toBe(true);
    }
    // Closed questions are never slot entries; the open one is.
    expect(challenge(p).slots.questions.map((e: any) => e.id)).toEqual([open.id]);
    expect(p.included_ids).toEqual([open.id]);
    expect(p.chars).toBeLessThanOrEqual(12000);
    store.close();
  });

  it('keeps a short closed question whole and omits the field when nothing is closed', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'questions', text: 'only open'});
    expect(challenge(critic(store))).not.toHaveProperty('closed_questions');
    const [id] = await closeQuestions(note, 1, () => 'short reason');
    expect(challenge(critic(store)).closed_questions).toEqual([{id, status: 'dropped', text: 'short reason'}]);
    // A closing reason of exactly 200 code points is kept whole; one code point more is cut to 199 plus an ellipsis.
    const [whole, cut] = await closeQuestions(note, 2, i => i ? 'r'.repeat(201) : 'w'.repeat(200));
    const byId = new Map(challenge(critic(store)).closed_questions.map((q: any) => [q.id, q.text]));
    expect(byId.get(whole)).toBe('w'.repeat(200));
    expect(byId.get(cut)).toBe('r'.repeat(199) + '…');
    store.close();
  });

  it('is absent from the Coordinator view', async () => {
    const {store, note} = fixture();
    await closeQuestions(note, 3);
    expect(challenge(critic(store))).toHaveProperty('closed_questions');
    expect(challenge(coordinator(store))).not.toHaveProperty('closed_questions');
    expect(JSON.stringify(coordinator(store).view)).not.toContain('closed_questions');
    store.close();
  });

  it('stays within 12000 characters under 12 closures plus 24 dense refuted entries, with slots and premise counts unchanged in kind', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const dense = Array.from({length: 4}, (_, i) => ({statement: `assumed ${i} `.padEnd(80, 'a'), status: 'assumed', refs: []}));
    for (let i = 0; i < 24; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), scope: SCOPE, premises: dense});
    const ids = await closeQuestions(note, 12, i => `closure ${i} `.padEnd(200, 'c'));
    const p = critic(store);
    expect(p.chars).toBeLessThanOrEqual(12000);
    expect(p.view.coverage.max_chars).toBe(12000);
    expect(challenge(p).closed_questions.map((q: any) => q.id)).toEqual(ids.slice(-8));
    expect(p.view.coverage).not.toHaveProperty('capacity_shortfall');
    const slots = challenge(p).slots;
    expect(slots.questions).toHaveLength(1);
    for (const id of ids) expect(p.included_ids).not.toContain(id);
    expect(slots.refuted.length).toBeGreaterThan(0);
    for (const e of slots.refuted) expect(e).toMatchObject({premises_count: 4, assumed_count: 4});
    // The Coordinator's own view is unaffected by the closures.
    const c = coordinator(store);
    expect(c.chars).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(c.view)).not.toContain('closure 11');
    await service.stopAll('test');
    store.close();
  });
});

// Unified design 2026-12-04 (Gaps 1-5): hypothesis discriminating `test`, Critic `scope` visibility,
// evidence ref provenance classification, pre-Critic ref chronology, and unreviewed refutations tracking.
describe('claim escalation, provenance and review closure (2026-12-04 design)', () => {
  const withCritic = (service: ControlService) => {
    bindSession(service, 'critic', 'recovery-critic');
  };
  const criticView = async (service: ControlService, input: Record<string, unknown> = {messageID: 'kc1', placement: 'chat.message'}) => {
    const projection = await prepare(service, 'critic', input);
    return {projection, payload: projection.text ? body(projection.text) : undefined};
  };
  const publishFile = async (service: ControlService, name: string, content = 'synthetic static file observation') => {
    await service.handle('recon', 'tool.execute', {tool: 'workspace.write', callID: `ww-${name}`, messageID: `wm-${name}`, args: {path: `work/${name}.txt`, content}});
    return ((await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: `ap-${name}`, messageID: `am-${name}`, args: {source: 'file', path: `work/${name}.txt`}})) as {ref: string}).ref;
  };
  const publishJob = async (service: ControlService, tag: string) => {
    const job = (await service.handle('solver-a', 'tool.execute', {
      tool: 'job.run', callID: `jr-${tag}`, messageID: `jm-${tag}`,
      args: {argv: [process.execPath, '-e', `process.stdout.write('synthetic-${tag}')`], timeout_ms: 5000}
    })) as {job: string};
    return ((await service.handle('solver-a', 'tool.execute', {
      tool: 'artifact.publish', callID: `apj-${tag}`, messageID: `amj-${tag}`,
      args: {source: 'job', job: job.job, stream: 'stdout'}
    })) as {ref: string}).ref;
  };

  it('Gap 2: validates hypotheses.test (<=200 chars, non-empty, hypotheses-only), cleans secrets, and projects test vs has_test per role', async () => {
    const {store, service, note} = fixture();
    withCritic(service);
    await expect(note('recon', {observation: 'plain note', test: 'if true A; if false B'})).rejects.toThrow('test is only accepted on hypotheses entries');
    await expect(note('recon', {slot: 'facts', text: 'fact', test: 'if true A; if false B'})).rejects.toThrow('test is only accepted on hypotheses entries');
    await expect(note('recon', {slot: 'refuted', text: 'ref', test: 'if true A; if false B', premises: ASSUMED})).rejects.toThrow('test is only accepted on hypotheses entries');
    await expect(note('recon', {slot: 'questions', text: 'q', test: 'if true A; if false B'})).rejects.toThrow('test is only accepted on hypotheses entries');
    await expect(note('solver-a', {slot: 'candidate', text: 'cand', test: 'if true A; if false B'})).rejects.toThrow('test is only accepted on hypotheses entries');
    await expect(note('recon', {slot: 'hypotheses', text: 'h', status: 'open', test: '   '})).rejects.toThrow('test cannot be empty');
    await expect(note('recon', {slot: 'hypotheses', text: 'h', status: 'open', test: 't'.repeat(201)})).rejects.toThrow('exceeds 200 characters');

    const withTest = await note('solver-a', {slot: 'hypotheses', text: 'branch behavior differs on boundary input', status: 'open', test: `if header kept see ${SECRET} ${RUN_SECRET}; else see flag{synthetic}`});
    const noTest = await note('solver-a', {slot: 'hypotheses', text: 'secondary hypothesis without test', status: 'open'});

    // Recon/Solver full view keeps cleaned `test` and omits it when absent.
    const rows = store.allRecords('A', 'X');
    const solverFull = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    const solverWithTest = solverFull.slots.hypotheses.find((e: any) => e.id === withTest.id);
    const solverNoTest = solverFull.slots.hypotheses.find((e: any) => e.id === noTest.id);
    expect(solverWithTest.test).toContain('<redacted>');
    expect(solverWithTest.test).not.toContain(SECRET);
    expect(solverWithTest.test).not.toContain('flag{synthetic}');
    expect(solverNoTest).not.toHaveProperty('test');

    // Fill 8 more hypotheses so `withTest`/`noTest` compress into short rows, then add a newest full hypothesis cleaned only at presentation.
    for (let i = 0; i < 8; i++) await note('solver-a', {slot: 'hypotheses', text: `filler ${i}`, status: 'open'});
    const withPresentationSecret = await note('solver-a', {slot: 'hypotheses', text: 'presentation cleanup', status: 'open', test: 'if true see presentation-secret-7788; else baseline'});
    store.addRedactions(['presentation-secret-7788']);

    const auditEntries = ((service as any).audit as any[]).filter(r => r.op === 'workbook.entry');
    expect(auditEntries.find(r => r.detail.id === withTest.id).detail.has_test).toBe(true);
    expect(auditEntries.find(r => r.detail.id === noTest.id).detail).not.toHaveProperty('has_test');

    const solverCompressed = workbookView(store.allRecords('A', 'X'), 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(solverCompressed.slots.hypotheses.find((e: any) => e.id === withTest.id)).toMatchObject({truncated: true, has_test: true});
    expect(solverCompressed.slots.hypotheses.find((e: any) => e.id === noTest.id)).not.toHaveProperty('has_test');

    // Coordinator gets `has_test: true` (no `test` text); Critic full row gets double-redacted `test`, short row gets `has_test: true`.
    const coord = await coordinatorView(service);
    expect(coord.projection.text).not.toContain('baseline');
    expect(coord.projection.text).not.toContain('presentation-secret-7788');
    const cx = section(coord.payload, 'X');
    expect(cx.slots.hypotheses.find((e: any) => e.id === withTest.id)).toMatchObject({has_test: true});
    expect(cx.slots.hypotheses.find((e: any) => e.id === noTest.id)).not.toHaveProperty('has_test');
    expect(cx.slots.hypotheses.find((e: any) => e.id === withPresentationSecret.id)).not.toHaveProperty('test');
    expect(cx.slots.hypotheses.find((e: any) => e.id === withPresentationSecret.id)).toMatchObject({has_test: true});

    const critic = await criticView(service);
    expect(critic.projection.text).not.toContain(RUN_SECRET);
    expect(critic.projection.text).not.toContain('presentation-secret-7788');
    const kx = section(critic.payload, 'X');
    expect(kx.slots.hypotheses.find((e: any) => e.id === withTest.id)).toMatchObject({has_test: true}); // compressed as >8 newest
    const criticPres = kx.slots.hypotheses.find((e: any) => e.id === withPresentationSecret.id);
    expect(criticPres.test).toContain('<redacted>');
    expect(criticPres.test).not.toContain('presentation-secret-7788');

    // Plugin tool schema advertises test (<=200 chars) and unreviewedRefutations.
    const {createPluginHarness} = await import('./helpers/v2-plugin-test-harness.js');
    const hooks = createPluginHarness({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'progress.read']});
    expect(hooks.description('ctf_recon_note')).toContain('at most 200 characters');
    expect(hooks.description('ctf_progress_read')).toContain('unreviewedRefutations');

    await service.stopAll('test');
    store.close();
  });

  it('Gap 1: exposes cleaned, CRITIC_LINE-bounded scope on Critic full rows while keeping Coordinator whitelisted', async () => {
    const {store, service, note} = fixture();
    withCritic(service);
    const factScope = `only checks header pair ${RUN_SECRET} ` + 's'.repeat(95);
    // Store-cleaned on write (SECRET at the 160-char scope cap expands to a longer marker): a scope beyond CRITIC_LINE is truncated at presentation.
    const longScope = (SECRET + ' ').repeat(4).slice(0, 160);
    const refScope = 'scan predicate: class filter on static index only';
    const hypScope = 'narrow branch path only';
    // Redaction inflation (6 -> 15 code points per synthetic flag): a 154-char scope is stored as 352 code points, past CRITIC_LINE (300).
    const inflatedScope = 'flag{} '.repeat(22);
    const f = await note('recon', {slot: 'facts', text: 'parsed header rule', scope: factScope});
    const fLong = await note('recon', {slot: 'facts', text: 'second header rule', scope: longScope});
    const fInflated = await note('recon', {slot: 'facts', text: 'third header rule', scope: inflatedScope});
    await note('recon', OPEN_QUESTION);
    const r = await note('solver-a', {slot: 'refuted', text: 'no sink in filtered subset', scope: refScope, premises: ASSUMED});
    const h = await note('solver-a', {slot: 'hypotheses', text: 'alternate tail bypasses check', status: 'open', scope: hypScope});
    const q = await note('solver-a', {slot: 'questions', text: 'unscoped question', scope: 'must never appear on questions'});

    const coord = await coordinatorView(service);
    expect(coord.projection.text).not.toContain('scan predicate');
    expect(coord.projection.text).not.toContain('narrow branch path');
    const cx = section(coord.payload, 'X');
    expect(cx.slots.facts.find((e: any) => e.id === f.id)).not.toHaveProperty('scope');

    const critic = await criticView(service);
    expect(critic.projection.text).not.toContain(RUN_SECRET);
    const kx = section(critic.payload, 'X');
    const cf = kx.slots.facts.find((e: any) => e.id === f.id);
    expect(cf.scope).toContain('<redacted>');
    expect(cf.scope.endsWith('…')).toBe(false);
    expect(cf.scope).not.toContain(RUN_SECRET);
    const cfLong = kx.slots.facts.find((e: any) => e.id === fLong.id);
    expect(cfLong.scope).not.toContain(SECRET);
    expect(Array.from(cfLong.scope as string).length).toBeLessThanOrEqual(300);
    const cfInflated = kx.slots.facts.find((e: any) => e.id === fInflated.id).scope as string;
    expect(Array.from(cfInflated).length).toBe(300);
    expect(cfInflated.endsWith('…')).toBe(true);
    expect(cfInflated.startsWith('<redacted-flag> <redacted-flag>')).toBe(true);
    expect(cfInflated).not.toContain('flag{');
    expect(critic.payload.workbook.coverage.truncated_ids).not.toContain(f.id);
    expect(kx.slots.refuted.find((e: any) => e.id === r.id).scope).toBe(refScope);
    expect(kx.slots.hypotheses.find((e: any) => e.id === h.id).scope).toBe(hypScope);
    expect(kx.slots.questions.find((e: any) => e.id === q.id)).not.toHaveProperty('scope');

    await service.stopAll('test');
    store.close();
  });

  it('Gap 3: classifies evidence_refs provenance mechanically, records non-exec tested counts without blocking, and shows tested text only as Critic tested_premises', async () => {
    const kinds = new Map<string, string>([['ref-http', 'http'], ['ref-job', 'job'], ['ref-file', 'file']]);
    expect(classifyEvidenceRef('ref-http', kinds)).toBe('http');
    expect(classifyEvidenceRef('ref-job', kinds)).toBe('job');
    expect(classifyEvidenceRef('ref-file', kinds)).toBe('file');
    expect(classifyEvidenceRef('episode:ep1@1', kinds)).toBe('episode');
    expect(classifyEvidenceRef('lesson:les1@2', kinds)).toBe('lesson');
    expect(classifyEvidenceRef('missing', kinds)).toBe('unknown');
    expect(summarizeEvidenceKinds(['ref-file', 'ref-http', 'ref-file'], kinds)).toEqual(['file', 'http']);
    expect(countTestedNonExecPremises([
      {statement: 'a', status: 'tested', refs: ['ref-file']},
      {statement: 'b', status: 'tested', refs: ['ref-job', 'ref-file']},
      {statement: 'c', status: 'assumed', refs: []},
    ], kinds)).toBe(1);

    const {store, service, note} = fixture();
    withCritic(service);
    const fileRef = await publishFile(service, 'static-scan');
    const jobRef = await publishJob(service, 'exec-probe');
    // Seed a completed lesson in ExperienceStore so a lesson:id@v ref is valid without mocking.
    const ep = store.saveDraft({run_id: 'prev', challenge_id: 'X', outcome: 'solved', outcome_ref: {}, end_reason: 'completed', input: {sources: []}});
    store.saveEpisode({...ep, episode_status: 'completed', content: {summary: 's', tech_tags: [], steps: [], failed_paths: [], unresolved: [], experience_refs: []}});
    const withLesson = store.completeLessons({...ep, episode_status: 'completed'}, [{title: 't', tags: [], when: 'w', steps: [], checks: [], avoid: [], limits: []}]);
    const lessonRef = `lesson:${withLesson.lesson_ids[0]}@1`;

    // Non-blocking: tested premise backed only by file + lesson writes cleanly, but surfaces provenance & non-exec count.
    const nonExec = await note('solver-a', {
      slot: 'refuted', text: 'excluded on static file plus lesson only', scope: SCOPE,
      evidence_refs: [fileRef, lessonRef],
      premises: [{statement: 'secret tested premise wording must not reach Critic', status: 'tested', refs: [fileRef, lessonRef]}]
    });
    const execBacked = await note('solver-a', {
      slot: 'hypotheses', text: 'refuted with genuine job execution evidence', status: 'refuted', scope: SCOPE,
      evidence_refs: [jobRef, fileRef],
      premises: [{statement: 'job probe failed consistently', status: 'tested', refs: [jobRef]}]
    });

    const auditEntries = ((service as any).audit as any[]).filter(r => r.op === 'workbook.entry');
    expect(auditEntries.find(r => r.detail.id === nonExec.id).detail).toMatchObject({evidence_kinds: ['file', 'lesson'], tested_non_exec: 1});
    expect(auditEntries.find(r => r.detail.id === execBacked.id).detail).toMatchObject({evidence_kinds: ['file', 'job'], tested_non_exec: 0});

    const coord = await coordinatorView(service);
    const cx = section(coord.payload, 'X');
    expect(cx.slots.refuted.find((e: any) => e.id === nonExec.id)).toMatchObject({premises_count: 1, assumed_count: 0, tested_non_exec_count: 1});
    expect(cx.slots.hypotheses.find((e: any) => e.id === execBacked.id)).not.toHaveProperty('tested_non_exec_count');
    expect(cx.slots.refuted.find((e: any) => e.id === nonExec.id)).not.toHaveProperty('ref_kinds');

    // Role-review design §2.2 (C2) replaces the earlier no-tested-text rule: the Critic full row carries tested_premises (statement + ref_kinds); the Coordinator never does.
    expect(coord.projection.text).not.toContain('secret tested premise wording');
    expect(coord.projection.text).not.toContain('tested_premises');
    const critic = await criticView(service);
    const kx = section(critic.payload, 'X');
    expect(kx.slots.refuted.find((e: any) => e.id === nonExec.id).tested_premises).toEqual([{statement: 'secret tested premise wording must not reach Critic', ref_kinds: ['file', 'lesson']}]);
    expect(kx.slots.hypotheses.find((e: any) => e.id === execBacked.id).tested_premises).toEqual([{statement: 'job probe failed consistently', ref_kinds: ['job']}]);
    expect(kx.slots.refuted.find((e: any) => e.id === nonExec.id)).toMatchObject({ref_kinds: ['file', 'lesson'], tested_non_exec_count: 1});
    expect(kx.slots.hypotheses.find((e: any) => e.id === execBacked.id)).toMatchObject({ref_kinds: ['file', 'job']});
    expect(kx.slots.hypotheses.find((e: any) => e.id === execBacked.id)).not.toHaveProperty('tested_non_exec_count');
    // V18: Critic-only evidence_meta per ref (kind, publication, read eligibility); a lesson ref is no publication.
    expect(kx.slots.refuted.find((e: any) => e.id === nonExec.id).evidence_meta).toEqual([
      {ref: fileRef, kind: 'file', published: true, readable: true}, {ref: lessonRef, kind: 'lesson', published: false, readable: false}]);
    expect(kx.slots.hypotheses.find((e: any) => e.id === execBacked.id).evidence_meta).toEqual([
      {ref: jobRef, kind: 'job', published: true, readable: true}, {ref: fileRef, kind: 'file', published: true, readable: true}]);
    expect(coord.projection.text).not.toContain('evidence_meta');

    await service.stopAll('test');
    store.close();
  });

  it('Gap 4 & Gap 5: marks pre_critic_refs chronology, surfaces unreviewed_refutations across deltas, and clears them on Critic progress.note', async () => {
    const {store, service, note} = fixture();
    withCritic(service);
    const oldScanRef = await publishJob(service, 'old-scan');
    const firstRefuted = await note('solver-a', {
      slot: 'refuted', text: 'pre-critic exclusion citing old scan', scope: SCOPE,
      evidence_refs: [oldScanRef], premises: [{statement: 'old scan tested', status: 'tested', refs: [oldScanRef]}]
    });

    // Before any Critic progress.note, firstRefuted appears in unreviewed_refutations, without pre_critic_refs.
    const c1 = await coordinatorView(service, {messageID: 'cu-1', placement: 'chat.message'});
    expect(section(c1.payload, 'X').unreviewed_refutations).toEqual([firstRefuted.id]);
    expect(section(c1.payload, 'X').slots.refuted.find((e: any) => e.id === firstRefuted.id)).not.toHaveProperty('pre_critic_refs');
    const k1 = await criticView(service, {messageID: 'ku-1', placement: 'chat.message'});
    expect(section(k1.payload, 'X').unreviewed_refutations).toEqual([firstRefuted.id]);

    // Critic writes progress.note -> firstRefuted is now reviewed; unreviewed_refutations disappears via delta.
    await service.handle('critic', 'tool.execute', {
      tool: 'progress.note', callID: 'cpn-1', messageID: 'cpm-1',
      args: {stage: 'recovery', route: 'redirect', summary: 're-verify predicate before relying on scan'}
    });
    const c2 = await coordinatorView(service, {placement: 'tool.execute.after', callID: 'cd-2', visibleVersion: c1.projection.version});
    expect(c2.payload.mode).toBe('delta');
    expect(c2.payload.workbook.challenges.find((c: any) => c.challenge === 'X')).not.toHaveProperty('unreviewed_refutations');

    // Publish post-Critic disassembly evidence, then write new refutation citing BOTH pre-Critic scan and post-Critic read!
    const postCriticRef = await publishFile(service, 'post-critic-disasm');
    const mixedNew = await note('solver-a', {
      slot: 'refuted', text: 'new exclusion still built on pre-critic scan', scope: SCOPE,
      evidence_refs: [oldScanRef, postCriticRef],
      premises: [{statement: 'combined prior scan and new read', status: 'tested', refs: [oldScanRef, postCriticRef]}]
    });
    const cleanNew = await note('solver-a', {
      slot: 'hypotheses', text: 'clean post-critic refutation using new evidence only', status: 'refuted', scope: SCOPE,
      evidence_refs: [postCriticRef], premises: [{statement: 'only post-critic check', status: 'tested', refs: [postCriticRef]}]
    });

    const c3 = await coordinatorView(service, {placement: 'tool.execute.after', callID: 'cd-3', visibleVersion: c2.projection.version});
    expect(c3.payload.mode).toBe('delta');
    expect(c3.payload.workbook.challenges.find((c: any) => c.challenge === 'X').unreviewed_refutations).toEqual([mixedNew.id, cleanNew.id]);
    const upsertedMixed = c3.payload.workbook.upserted.find((e: any) => e.id === mixedNew.id);
    const upsertedClean = c3.payload.workbook.upserted.find((e: any) => e.id === cleanNew.id);
    expect(upsertedMixed.pre_critic_refs).toBe(1);
    expect(upsertedClean).not.toHaveProperty('pre_critic_refs');

    const kFull = await criticView(service, {placement: 'compacting'});
    expect(section(kFull.payload, 'X').unreviewed_refutations).toEqual([mixedNew.id, cleanNew.id]);
    expect(section(kFull.payload, 'X').slots.refuted.find((e: any) => e.id === mixedNew.id).pre_critic_refs).toBe(1);

    // Superseding a post-Critic refutation removes the superseded id and keeps the newest active id.
    const replaced = await note('solver-a', {
      slot: 'refuted', text: 'replaced post-critic exclusion', scope: SCOPE, supersedes: mixedNew.id,
      evidence_refs: [postCriticRef], premises: [{statement: 'updated', status: 'tested', refs: [postCriticRef]}]
    });
    const c4 = await coordinatorView(service, {placement: 'compacting'});
    expect(section(c4.payload, 'X').unreviewed_refutations).toEqual([cleanNew.id, replaced.id]);

    // A second Critic progress.note clears both remaining unreviewed refutations.
    await service.handle('critic', 'tool.execute', {
      tool: 'progress.note', callID: 'cpn-2', messageID: 'cpm-2',
      args: {stage: 'recovery', route: 'continue', summary: 'reviewed updated refutations'}
    });
    const c5 = await coordinatorView(service, {placement: 'compacting'});
    expect(section(c5.payload, 'X')).not.toHaveProperty('unreviewed_refutations');

    await service.stopAll('test');
    store.close();
  });

  it('worst-case pressure with scope, test, provenance, pre_critic_refs, and 12 closures keeps the Coordinator view <= 8000 and the Critic view <= 12000 chars', async () => {
    const {store, service, note} = fixture();
    withCritic(service);
    await note('recon', OPEN_QUESTION);
    const staticRef = await publishFile(service, 'pre-critic-static');
    await service.handle('critic', 'tool.execute', {
      tool: 'progress.note', callID: 'cpn-stress', messageID: 'cpm-stress',
      args: {stage: 'recovery', route: 'redirect', summary: 'baseline critic review'}
    });
    await note('solver-a', {slot: 'hypotheses', text: 'open hypothesis with test'.padEnd(180, 'h'), status: 'open', test: 'if true see response A; if false see baseline response B'.padEnd(200, 't'), scope: 'branch B only'});
    const densePremises = [
      ...Array.from({length: 3}, (_, i) => ({statement: `assumed ${i} `.padEnd(80, 'a'), status: 'assumed', refs: [] as string[]})),
      {statement: 'static non-exec tested premise'.padEnd(80, 't'), status: 'tested', refs: [staticRef]}
    ];
    for (let i = 0; i < 24; i++) {
      await note('solver-a', {
        slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), scope: `filtered subset ${i} `.padEnd(160, 's'),
        evidence_refs: [staticRef], premises: densePremises
      });
    }
    for (let i = 0; i < 12; i++) {
      const q = await note('recon', {slot: 'questions', text: `question ${i}`});
      await note('recon', {slot: 'questions', text: `closure ${i} `.padEnd(200, 'c'), status: i % 2 ? 'answered' : 'dropped', supersedes: q.id});
    }

    const critic = await criticView(service, {placement: 'compacting'});
    const coord = await coordinatorView(service, {placement: 'compacting'});
    expect(critic.projection.text.length).toBeLessThanOrEqual(12200); // payload + envelope header
    expect(critic.payload.workbook.coverage.max_chars).toBe(12000);
    expect(coord.payload.workbook.coverage.max_chars).toBe(8000);
    const criticChars = JSON.stringify(critic.payload.workbook).length, coordChars = JSON.stringify(coord.payload.workbook).length;
    const state = (w: any) => `collapsed=[${w.coverage.collapsed}] short=${w.coverage.short_ids.length} omitted=${w.coverage.omitted_ids.length} truncated=${w.coverage.truncated_ids.length}`;
    console.log(`[single-challenge worst case] critic workbook chars=${criticChars} (${state(critic.payload.workbook)}), coordinator workbook chars=${coordChars} (${state(coord.payload.workbook)})`);
    expect(criticChars).toBeLessThanOrEqual(12000);
    expect(coordChars).toBeLessThanOrEqual(8000);
    expect(critic.payload.workbook.coverage).not.toHaveProperty('capacity_shortfall');
    expect(coord.payload.workbook.coverage).not.toHaveProperty('capacity_shortfall');

    const kx = section(critic.payload, 'X');
    expect(kx.unreviewed_refutations).toHaveLength(16);
    expect(kx.slots.hypotheses[0]).toMatchObject({test: expect.any(String)});
    for (const e of kx.slots.refuted) expect(e).toMatchObject({premises_count: 4, assumed_count: 3, tested_non_exec_count: 1, pre_critic_refs: 1});
    // r22: Critic short rows (named by coverage.short_ids) keep an 80-code-point one-line prefix marked truncated and flag a dropped scope;
    // a candidate short row never carries text, and a hypothesis short row keeps has_test.
    const criticShort = new Set<number>(critic.payload.workbook.coverage.short_ids);
    expect(criticShort.size).toBeGreaterThan(0);
    for (const [slot, list] of Object.entries(kx.slots) as [string, any[]][]) for (const e of list) {
      if (!criticShort.has(e.id)) continue;
      expect(e).not.toHaveProperty('scope');
      if (slot === 'candidate') { expect(e).not.toHaveProperty('text'); continue; }
      expect(e.truncated).toBe(true);
      expect(Array.from(e.text as string).length).toBeLessThanOrEqual(80);
      if (slot === 'refuted') expect(e.scope_truncated).toBe(true);
    }
    const cx = section(coord.payload, 'X');
    expect(cx.slots.hypotheses[0]).toMatchObject({has_test: true});
    expect(cx.slots.hypotheses[0]).not.toHaveProperty('test');
    for (const e of cx.slots.refuted) {
      expect(e).toMatchObject({premises_count: 4, assumed_count: 3, tested_non_exec_count: 1, pre_critic_refs: 1});
      expect(e).not.toHaveProperty('scope');
      expect(e).not.toHaveProperty('ref_kinds');
    }

    await service.stopAll('test');
    store.close();
  });
});

// r36 A2: settled http/job resource refs as workbook evidence_refs.
const EVIDENCE_REFUSAL = 'evidence_refs must be complete refs returned by a publish call, settled http/job resource of this challenge, or episode:id@version / lesson:id@version; shortened or copied-looking refs are not accepted';
const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';

describe('r36 A2: settled http/job resource refs as workbook evidence_refs', () => {
  type Out = { source: Record<string, unknown>; settled: boolean; seq: number; terminalResult?: string; bytes?: Buffer; complete?: boolean };
  function a2() {
    const f = createSolverRefsFixture(cleanup);
    const outputs = internalsOf(f.service).outputSources as unknown as Map<string, Out>;
    let k = 0;
    const resource = (tool: string, extra: Record<string, unknown> = {}) => ({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: `rc${++k}`, tool,
      state: 'active', controller: new AbortController(), deadline: Date.now() + 60_000, execution: 'ex-solver-1', ...extra });
    const src = (kind: string, ref: string, over: Record<string, unknown> = {}) => ({ kind, run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1', resource: ref, ...over });
    /** Mirrors the http.request path: captured at call time (settled, seq now), then the call settles and the seq moves to its tool.settled record. */
    const http = (ref: string, over: Record<string, unknown> = {}) => {
      outputs.set(ref, { source: src('http', ref, over), bytes: Buffer.from('synthetic'), complete: true, settled: true, seq: internalsOf(f.service).seq });
      const r = resource('http.request', { outputKeys: [ref] });
      internalsOf(f.service).settleResource(r as never, 'completed');
      return r;
    };
    /** Mirrors job.run onRegistered: registered, not settled. */
    const job = (ref: string, over: Record<string, unknown> = {}) => {
      outputs.set(ref, { source: src('job', ref, over), settled: false, seq: internalsOf(f.service).seq });
      return resource('job.run', { job: ref });
    };
    const settle = (r: unknown, result: string, jobTerminalConfirmed = true) => internalsOf(f.service).settleResource(r as never, result, 0, undefined, undefined, jobTerminalConfirmed);
    const lastSettledSeq = () => f.service.audit.filter(a => a.op === 'tool.settled').at(-1)!.seq;
    const note = (args: Record<string, unknown>, session = 'solver-1') => f.call(session, 'recon.note', args);
    return { ...f, outputs, http, job, settle, lastSettledSeq, note };
  }

  it('http resources are citable once captured; their seq is the exact tool.settled seq (request and every batch item)', async () => {
    const { http, outputs, lastSettledSeq, note, settle, service } = a2();
    http('http-res-1');
    expect(outputs.get('http-res-1')).toMatchObject({ settled: true, seq: lastSettledSeq() });
    // Batch: one call, several captured items, one settle.
    for (const ref of ['http-item-1', 'http-item-2']) outputs.set(ref, { source: { kind: 'http', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 0 });
    settle({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: 'batch', tool: 'http.batch', state: 'active', controller: new AbortController(), deadline: 0, outputKeys: ['http-item-1', 'http-item-2'] }, 'completed');
    expect(outputs.get('http-item-1')!.seq).toBe(lastSettledSeq());
    expect(outputs.get('http-item-2')!.seq).toBe(lastSettledSeq());
    const written = await note({ slot: 'facts', text: 'observed in a captured response', evidence_refs: ['http-res-1', 'http-item-2'] });
    expect(written).toHaveProperty('id');
    expect(service.audit.filter(a => a.op === 'tool.settled').length).toBe(2);
  });

  it('a job is rejected while running and after cleanup_unknown, accepted at every known terminal result', async () => {
    const { job, settle, outputs, lastSettledSeq, note } = a2();
    const running = job('job-run-1');
    await expect(note({ slot: 'facts', text: 'running job', evidence_refs: ['job-run-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    settle(running, 'cleanup_unknown');
    expect(outputs.get('job-run-1')).toMatchObject({ settled: false, terminalResult: 'cleanup_unknown', seq: lastSettledSeq() });
    await expect(note({ slot: 'facts', text: 'unknown cleanup job', evidence_refs: ['job-run-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    // A later known terminal result of the same resource settles it.
    settle(running, 'completed');
    expect(outputs.get('job-run-1')).toMatchObject({ settled: true, terminalResult: 'completed', seq: lastSettledSeq() });
    expect(await note({ slot: 'facts', text: 'completed job', evidence_refs: ['job-run-1'] })).toHaveProperty('id');
    for (const result of ['failed', 'timed_out', 'cancelled']) {
      const r = job(`job-${result}`);
      settle(r, result);
      expect(outputs.get(`job-${result}`)).toMatchObject({ settled: true, terminalResult: result, seq: lastSettledSeq() });
      expect(await note({ slot: 'facts', text: `job ended ${result}`, evidence_refs: [`job-${result}`] })).toHaveProperty('id');
    }
  });

  it('rejects cross-challenge, cross-run, non-execution kinds, shortened and fabricated refs', async () => {
    const { http, job, settle, outputs, note } = a2();
    http('http-other-challenge', { challenge: 'Y' });
    http('http-other-run', { run: 'B' });
    http('http-good-0123456789');
    settle(job('job-other-challenge', { challenge: 'Y' }), 'completed');
    outputs.set('recon-kind', { source: { kind: 'recon', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 1 });
    outputs.set('file-kind', { source: { kind: 'file', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 1 });
    for (const ref of ['http-other-challenge', 'http-other-run', 'job-other-challenge', 'recon-kind', 'file-kind', 'http-good', 'http-good-012345678', 'job:abc', 'http:abc', 'job-unknown'])
      await expect(note({ slot: 'facts', text: `bad ref ${ref}`, evidence_refs: [ref] }), ref).rejects.toThrow(EVIDENCE_REFUSAL);
    // The Y-challenge solver can cite its own challenge's resource.
    expect(await note({ slot: 'facts', text: 'own challenge', evidence_refs: ['http-other-challenge'] }, 'solver-y')).toHaveProperty('id');
  });

  it('the Coordinator questions path shares the same rule', async () => {
    const { http, job, call } = a2();
    http('http-coord-1');
    job('job-coord-running');
    expect(await call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'open', text: 'does the capture hold?', evidence_refs: ['http-coord-1'] })).toHaveProperty('id');
    await expect(call('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'open', text: 'running job', evidence_refs: ['job-coord-running'] })).rejects.toThrow(EVIDENCE_REFUSAL);
    await expect(call('root', 'recon.note', { challenge: 'Y', slot: 'questions', status: 'open', text: 'wrong challenge', evidence_refs: ['http-coord-1'] })).rejects.toThrow(EVIDENCE_REFUSAL);
  });

  it('challengeRefKinds classifies settled http/job refs as execution sources (no laundering warning) and publications still override', async () => {
    const { http, job, settle, service, note } = a2();
    http('http-kind-1');
    settle(job('job-kind-1'), 'completed');
    job('job-kind-running');
    http('http-kind-y', { challenge: 'Y' });
    const pub = { ref: 'pub-file-1', sha256: 'e'.repeat(64), size: 4, source: { kind: 'file', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' } };
    (service as any).publicationSnapshot = () => [pub];
    const kinds = internalsOf(service).challengeRefKinds('A', 'X') as Map<string, string>;
    expect(Object.fromEntries(kinds)).toEqual({ 'http-kind-1': 'http', 'job-kind-1': 'job', 'pub-file-1': 'file' });
    const scope = 'synthetic tested layer';
    const tested = (ref: string) => [{ statement: 'observed in the execution output', status: 'tested', refs: [ref] }];
    for (const ref of ['http-kind-1', 'job-kind-1']) {
      const direct = await note({ slot: 'refuted', text: `route refuted by ${ref}`, scope, evidence_refs: [ref], premises: tested(ref) });
      expect(direct).toHaveProperty('id');
      expect(direct).not.toHaveProperty('warnings');
    }
    const laundered = await note({ slot: 'refuted', text: 'route refuted by a file copy', scope, evidence_refs: ['pub-file-1'], premises: tested('pub-file-1') });
    expect(laundered.warnings).toEqual([LAUNDERING]);
    const entries = service.audit.filter(a => a.op === 'workbook.entry' && (a.detail as any).slot === 'refuted').map(a => (a.detail as any).tested_non_exec);
    expect(entries).toEqual([0, 0, 1]);
  });

  it('auditProvenance.refSeq carries settled http/job refs at their tool.settled seq, keeping an earlier audit seq for the same ref', async () => {
    const { http, job, settle, service, lastSettledSeq } = a2();
    http('http-seq-1');
    const httpSeq = lastSettledSeq();
    const r = job('job-seq-1');
    settle(r, 'completed');
    const jobSeq = lastSettledSeq();
    job('job-seq-running');
    internalsOf(service).record('solver-1', 'recon.snapshot', true, undefined, { ref: 'http-seq-2', source: { challenge: 'X' } });
    const snapSeq = service.audit.at(-1)!.seq;
    http('http-seq-2');
    const refSeq = internalsOf(service).auditProvenance('A', 'X', []).provenance.refSeq as Map<string, number>;
    expect(refSeq.get('http-seq-1')).toBe(httpSeq);
    expect(refSeq.get('job-seq-1')).toBe(jobSeq);
    expect(refSeq.has('job-seq-running')).toBe(false);
    expect(refSeq.get('http-seq-2')).toBe(snapSeq);
    expect((internalsOf(service).auditProvenance('A', 'Y', []).provenance.refSeq as Map<string, number>).has('http-seq-1')).toBe(false);
  });

  it('a job settled via outer error catch (without confirmed waitSettled terminal) stays uncitable, including real job.run rejection', async () => {
    const { job, settle, outputs, note, service, call } = a2();
    // 1. Direct outer-catch settleResource path (jobTerminalConfirmed omitted / false).
    const unconfirmed = job('job-unconfirmed-err');
    settle(unconfirmed, 'failed', false);
    expect(outputs.get('job-unconfirmed-err')).toMatchObject({ settled: false, terminalResult: 'failed' });
    await expect(note({ slot: 'facts', text: 'unconfirmed error settle', evidence_refs: ['job-unconfirmed-err'] })).rejects.toThrow(EVIDENCE_REFUSAL);

    // 2. Real job.run path where onRegistered registers the job, then waitSettled rejects into the outer catch block.
    const jobs = internalsOf(service).jobs;
    const origRun = jobs.run.bind(jobs);
    const origWait = jobs.waitSettled.bind(jobs);
    jobs.run = (async (_b: unknown, _a: unknown, opts?: { onRegistered: (id: string) => void }) => {
      opts!.onRegistered('job-real-reject');
      return { job: 'job-real-reject', state: 'running' };
    }) as never;
    jobs.waitSettled = async () => { throw new Error('wait failed'); };
    try {
      await expect(call('solver-1', 'job.run', { argv: ['true'] })).rejects.toThrow('failed');
    } finally {
      jobs.run = origRun;
      jobs.waitSettled = origWait;
    }
    expect(outputs.get('job-real-reject')).toMatchObject({ settled: false, terminalResult: 'failed' });
    await expect(note({ slot: 'facts', text: 'rejected waitSettled job', evidence_refs: ['job-real-reject'] })).rejects.toThrow(EVIDENCE_REFUSAL);
  });

  it('tool.settled seq written to outputSources is immune to synchronous onAudit re-entry', async () => {
    const { outputs, settle, service } = a2();
    let reentered = false;
    internalsOf(service).options.onAudit = (rec: { op: string; seq: number }) => {
      if (rec.op === 'tool.settled' && !reentered) {
        reentered = true;
        internalsOf(service).record('solver-1', 'synthetic.reentrant', true);
      }
    };
    outputs.set('http-reenter', { source: { kind: 'http', run: 'A', challenge: 'X', sessionID: 'solver-1', execution: 'ex-solver-1' }, settled: true, seq: 0 });
    settle({ run: 'A', sessionID: 'solver-1', challengeId: 'X', callID: 're1', tool: 'http.request', state: 'active', controller: new AbortController(), deadline: 0, outputKeys: ['http-reenter'] }, 'completed');
    const settledRec = service.audit.find(a => a.op === 'tool.settled' && (a.detail as any)?.callID === 're1')!;
    const reentrantRec = service.audit.find(a => a.op === 'synthetic.reentrant')!;
    expect(reentrantRec.seq).toBeGreaterThan(settledRec.seq);
    expect(outputs.get('http-reenter')!.seq).toBe(settledRec.seq);
  });

  it('refusal text and the recon.note description name http/job resource refs', () => {
    const hooks = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['recon.note'] });
    const description = hooks.description(managedToolId('recon.note'));
    expect(description.endsWith('evidence_refs: artifact refs, http/job resource refs, or episode:id@version / lesson:id@version. No secrets.')).toBe(true);
    expect(EVIDENCE_REFUSAL.startsWith('evidence_refs must be complete refs')).toBe(true);
  });
});

describe('V18 workbook.entry prediction/filter facts and the open-hypothesis warning (WP-P2/P4)', () => {
  const OPEN_WITHOUT_TEST = 'open hypothesis without discriminating test';
  it('audits has_prediction/has_filter as booleans only, never their text', async () => {
    const {service, note} = fixture();
    await note('recon', {slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis', prediction: `would show ${SECRET}`});
    await note('recon', {slot: 'facts', text: 'synthetic fact', filter: 'synthetic predicate'});
    await note('recon', {slot: 'facts', text: 'plain fact'});
    const entries = service.audit.filter(a => a.op === 'workbook.entry').map(a => a.detail as any);
    expect(entries.map(d => [d.slot, d.has_prediction ?? null, d.has_filter ?? null])).toEqual([['hypotheses', true, null], ['facts', null, true], ['facts', null, null]]);
    expect(JSON.stringify(entries)).not.toMatch(/would show|synthetic predicate/);
  });

  it('warns on an open hypothesis without test only once the challenge has facts; a test, another status or another challenge does not', async () => {
    const {note} = fixture();
    const accepted = (r: any) => { expect(r.id).toEqual(expect.any(Number)); return r; };
    expect(accepted(await note('recon', {slot: 'hypotheses', status: 'open', text: 'before any fact'}))).not.toHaveProperty('warnings');
    await note('recon', {slot: 'facts', text: 'synthetic fact'});
    expect((await note('recon', {slot: 'hypotheses', status: 'open', text: 'after a fact'})).warnings).toEqual([expect.stringContaining(OPEN_WITHOUT_TEST)]);
    expect(accepted(await note('recon', {slot: 'hypotheses', status: 'open', text: 'with a test', test: 'synthetic discriminating observation'}))).not.toHaveProperty('warnings');
    expect(await note('recon', {slot: 'hypotheses', status: 'open', text: 'with only a prediction', prediction: 'p'}).then(r => r.warnings)).toEqual([expect.stringContaining(OPEN_WITHOUT_TEST)]);
    // Y has no facts of its own.
    expect(accepted(await note('recon-y', {slot: 'hypotheses', status: 'open', text: 'other challenge'}))).not.toHaveProperty('warnings');
  });
});

describe('V19 B2b T04: invalidates requires host-classified http/job execution evidence (fail-closed)', () => {
  const EXEC_REQUIRED = 'invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
  it('rejects empty, file-only, episode/lesson, package/recon, forged mixed and missing-options calls; accepts settled http/job resources, http/job publications and mixed file+job', async () => {
    const {store, service, note} = fixture();
    const seedExec = (kind: 'http'|'job', ref: string) => {
      internalsOf(service).outputSources.set(ref, { source: { kind, run: 'A', challenge: 'X', sessionID: 'solver-a', execution: 'ex-solver-a', resource: ref }, settled: true, seq: internalsOf(service).seq, bytes: Buffer.from('synthetic'), complete: true } as never);
      return ref;
    };
    const httpRes = seedExec('http', 'synthetic-http-resource');
    const jobRes = seedExec('job', 'synthetic-job-resource');
    let n = 0;
    const call = (tool: string, args: Record<string, unknown>) => service.handle('solver-a', 'tool.execute', { tool, callID: `t04-${++n}`, messageID: `t04-m-${n}`, args }) as Promise<any>;
    await call('workspace.write', { path: 'work/t04-file.txt', content: 'synthetic static file' });
    const fileRef = (await call('artifact.publish', { source: 'file', path: 'work/t04-file.txt' })).ref as string;
    const ep = store.saveDraft({ run_id: 'prev', challenge_id: 'X', outcome: 'solved', outcome_ref: {}, end_reason: 'completed', input: { sources: [] } });
    store.saveEpisode({ ...ep, episode_status: 'completed', content: { summary: 's', tech_tags: [], steps: [], failed_paths: [], unresolved: [], experience_refs: [] } });
    const episodeRef = `episode:${ep.episode_id}@${ep.version}`;
    const withLesson = store.completeLessons({ ...ep, episode_status: 'completed' }, [{ title: 't', tags: [], when: 'w', steps: [], checks: [], avoid: [], limits: [] }]);
    const lessonRef = `lesson:${withLesson.lesson_ids[0]}@1`;
    const originalSnapshot = service.publicationSnapshot.bind(service);
    const pub = (ref: string, kind: string) => ({ ref, sha256: 'e'.repeat(64), size: 4, source: { kind, run: 'A', challenge: 'X', sessionID: 'solver-a', execution: 'ex-solver-a' } });
    const packagePub = pub('synthetic-package-publication', 'package');
    const reconPub = pub('synthetic-recon-publication', 'recon');
    const httpPub = pub('synthetic-http-publication', 'http');
    const jobPub = pub('synthetic-job-publication', 'job');
    (service as any).publicationSnapshot = () => [...originalSnapshot(), packagePub, reconPub, httpPub, jobPub];

    const R = await note('solver-a', {
      slot: 'refuted', text: 'route refuted with execution evidence', scope: 'synthetic scope',
      evidence_refs: [httpRes], premises: [{ statement: 'observed in http capture', status: 'tested', refs: [httpRes] }],
    });
    const reject = async (args: Record<string, unknown>, label: string) =>
      await expect(note('solver-a', { slot: 'facts', text: `fact ${label}`, invalidates: [R.id], ...args }), label).rejects.toThrow(EXEC_REQUIRED);
    await reject({}, 'no refs');
    await reject({ evidence_refs: [] }, 'empty refs');
    await reject({ evidence_refs: [fileRef] }, 'file only');
    await reject({ evidence_refs: [episodeRef] }, 'episode only');
    await reject({ evidence_refs: [lessonRef] }, 'lesson only');
    await reject({ evidence_refs: [packagePub.ref] }, 'package publication');
    await reject({ evidence_refs: [reconPub.ref] }, 'recon publication');
    await expect(note('solver-a', { slot: 'facts', text: 'forged mixed', evidence_refs: ['b962d132', httpRes], invalidates: [R.id] }))
      .rejects.toThrow('evidence_refs must be complete refs');

    // Direct store call without options.isExecEvidence fails closed.
    const before = Number((store.db.prepare('SELECT COUNT(*) AS n FROM recon_turns').get() as { n: number }).n);
    expect(() => store.note({ run: 'A', challenge: 'X', session: 'solver-a', call: 't04-direct-no-options' },
      { slot: 'facts', text: 'direct no options', evidence_refs: [httpRes], invalidates: [R.id] }, () => true)).toThrow(EXEC_REQUIRED);
    expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM recon_turns').get() as { n: number }).n)).toBe(before);

    const accepted: Array<[string, string[]]> = [
      ['settled http resource', [httpRes]],
      ['settled job resource', [jobRes]],
      ['http publication', [httpPub.ref]],
      ['job publication', [jobPub.ref]],
      ['mixed file and job', [fileRef, jobRes]],
    ];
    for (const [label, refs] of accepted) {
      const written = await note('solver-a', { slot: 'facts', text: `accepted ${label}`, evidence_refs: refs, invalidates: [R.id] });
      expect(written, label).toHaveProperty('id');
      const event = service.audit.find(a => a.op === 'workbook.entry' && (a.detail as { id?: number }).id === written.id);
      expect(event?.detail, label).toMatchObject({ invalidates: [R.id] });
    }
    store.close();
  });
});
