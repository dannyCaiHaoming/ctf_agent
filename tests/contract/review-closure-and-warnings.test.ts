import {describe,expect,it,vi} from 'vitest';
import {mkdirSync, mkdtempSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService, PRODUCT_DISABLED_ROLES} from '../../apps/launcher/src/control-service.js';
import {ProgressLedger, progressDigest, validateProgressNote} from '../../apps/launcher/src/progress-ledger.js';
import {decodeArgs} from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { makeControlFixture } from './helpers/dispatch-control-fixture.js';
import { parseContext as body } from './helpers/control-service-harness.js';
import { activeEntries } from '../../apps/launcher/src/workbook.js';
import { workbookSection as section } from './helpers/workbook-fixtures.js';
import { createWorkbookViewFixture, testedPremises as tested } from './helpers/workbook-view-fixture.js';
import { STOP_AND_REPORT_NOTICE } from '../../apps/launcher/src/run-lifecycle.js';
import { withoutStopNotice } from './helpers/stop-notice.js';

// Review closure and Coordinator warnings (V17-P2): role-review batch 1 and §3.6 closure (C1-C3, M1-M4, P0-A), the r22 refutation
// scope and open-question reminders, the required_checks bounds (V12-3) and the MVP-1 redirect card count with the disabled engineer.
// The stop_and_report reminders of r21/r28, the V12-3 re-review time hint and the stage-1 solved silencing are in
// stop-and-report-reminders.test.ts. Synthetic data only; no model, no container, no network. Each section keeps its own fixture:
// their bindings, run ids, redactions and executions differ on purpose.
const SECRET = 'synthetic-control-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-a': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

function fixture(extra: Record<string, unknown> = {}, xTarget: unknown = null) {
  const root = temp.tempDir('role-review-'), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, redactions: [RUN_SECRET],
    challenges: [{id: 'X', title: null, target: xTarget as never, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}], ...extra});
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(ROLES)) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const criticNote = (args: Record<string, unknown>) => call('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'synthetic review', ...args});
  const publishFile = async (session: string, name: string) => {
    await call(session, 'workspace.write', {path: `work/${name}.txt`, content: `synthetic observation ${name}`});
    return (await call(session, 'artifact.publish', {source: 'file', path: `work/${name}.txt`})).ref as string;
  };
  return {root, store, service, call, note, criticNote, publishFile};
}
const view = async (service: ControlService, session: string) => {
  const projection = await service.handle(session, 'context.prepare', {placement: 'compacting'}) as any;
  return {projection, payload: body(projection.text)};
};
const SCOPE = 'synthetic tested scope';
const refutation = (text: string, refs: string[] = []) => ({slot: 'refuted', text, scope: SCOPE, ...(refs.length ? {evidence_refs: refs} : {}),
  premises: refs.length ? [{statement: `tested ${text}`, status: 'tested', refs}] : [{statement: `assumed ${text}`, status: 'assumed', refs: []}]});

describe('C1: Critic review binds (challenge, reviewed_ids)', () => {
  it('two challenges, three claims: reviewing A on X clears only A; same-challenge B and other-challenge C stay; pre_critic_refs never crosses challenges', async () => {
    const {service, note, criticNote, publishFile, store} = fixture();
    await note('recon', OPEN_QUESTION);
    await note('recon-y', OPEN_QUESTION);
    const refY = await publishFile('recon-y', 'y-scan');
    const refX = await publishFile('recon', 'x-scan');
    const a = await note('solver-a', refutation('claim A on X', [refX]));
    const b = await note('solver-a', refutation('claim B on X'));
    await criticNote({challenge: 'X', reviewed_ids: [a.id]});
    const c = await note('solver-y', refutation('claim C on Y written after the X review', [refY]));
    const d = await note('solver-a', refutation('claim D on X written after the X review', [refX]));

    for (const session of ['root', 'critic']) {
      const {payload} = await view(service, session);
      expect(section(payload, 'X').unreviewed_refutations).toEqual([b.id, d.id]);
      expect(section(payload, 'Y').unreviewed_refutations).toEqual([c.id]);
      // X's own review dates D's pre-review ref; the X review never dates Y's evidence.
      expect(section(payload, 'X').slots.refuted.find((e: any) => e.id === d.id).pre_critic_refs).toBe(1);
      expect(section(payload, 'Y').slots.refuted.find((e: any) => e.id === c.id)).not.toHaveProperty('pre_critic_refs');
    }
    // The ledger digest and terminal count use the same algorithm.
    const digest = progressDigest(service.audit as never, {runId: 'A'}) as any;
    expect(digest.unreviewedRefutations.map((u: any) => u.id)).toEqual([b.id, c.id, d.id]);

    // A Y note without reviewed_ids follows the legacy sequence rule on Y only.
    await criticNote({challenge: 'Y'});
    let {payload} = await view(service, 'root');
    expect(section(payload, 'Y')).not.toHaveProperty('unreviewed_refutations');
    expect(section(payload, 'X').unreviewed_refutations).toEqual([b.id, d.id]);
    // A legacy note (no challenge, no reviewed_ids) applies to every challenge.
    await criticNote({});
    ({payload} = await view(service, 'root'));
    expect(section(payload, 'X')).not.toHaveProperty('unreviewed_refutations');
    expect((progressDigest(service.audit as never, {runId: 'A'}) as any).unreviewedRefutations).toEqual([]);
    // An explicit list after the legacy note never re-opens or clears an entry it does not list.
    const e = await note('solver-a', refutation('claim E on X'));
    await criticNote({challenge: 'X', reviewed_ids: [a.id]});
    ({payload} = await view(service, 'root'));
    expect(section(payload, 'X').unreviewed_refutations).toEqual([e.id]);
    await service.stopAll('test');
    store.close();
  });

  it('validates challenge, reviewed_ids and required_checks; a challenge outside the run is refused; lists are deduplicated and sorted', async () => {
    const {service, criticNote, store} = fixture();
    await expect(criticNote({challenge: 'Z'})).rejects.toThrow('challenge outside run');
    await expect(criticNote({challenge: '   '})).rejects.toThrow('progress challenge');
    await expect(criticNote({challenge: 'x'.repeat(129)})).rejects.toThrow('progress challenge');
    await expect(criticNote({reviewed_ids: [0]})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({reviewed_ids: [1.5]})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({reviewed_ids: Array.from({length: 33}, (_, i) => i + 1)})).rejects.toThrow('progress reviewed_ids');
    await expect(criticNote({required_checks: ['a', 'b', 'c', 'd']})).rejects.toThrow('progress required_checks');
    await expect(criticNote({required_checks: ['  ']})).rejects.toThrow('progress required_checks');
    await expect(criticNote({required_checks: ['x'.repeat(161)]})).rejects.toThrow('progress required_checks');
    const ok = await criticNote({challenge: ' X ', reviewed_ids: [9, 3, 9], required_checks: [' check one ']});
    expect(ok).toMatchObject({challenge: 'X', reviewed_ids: [3, 9], required_checks: ['check one']});
    // Denied notes never count as reviews.
    expect(service.audit.filter(r => r.op === 'progress.note' && r.allow)).toHaveLength(1);

    const {createPluginHarness, schemaKeys} = await import('./helpers/v2-plugin-test-harness.js');
    const hooks = createPluginHarness({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['progress.note', 'progress.read']});
    expect(hooks.description('ctf_progress_note')).toContain('reviewed_ids');
    expect(hooks.description('ctf_progress_note')).toContain('required_checks');
    expect(schemaKeys('progress.note')).toEqual(expect.arrayContaining(['challenge', 'reviewed_ids', 'required_checks']));
    expect(hooks.description('ctf_progress_read')).toContain('criticHistory');
    expect(hooks.description('ctf_progress_read')).toContain('stagnation');
    await service.stopAll('test');
    store.close();
  });
});

describe('C2: Critic structured view', () => {
  it('Critic full rows carry supersedes_id, tested_premises (ref_kinds, cleaned twice) and 300-char lines; the Coordinator view carries none of them', async () => {
    const {service, note, publishFile, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    const first = await note('recon', {slot: 'facts', text: 'header rule applies to every path'});
    const narrowed = await note('recon', {slot: 'facts', text: 'header rule applies to the documented path only', supersedes: first.id});
    const long = await note('recon', {slot: 'facts', text: `long fact `.padEnd(260, 'f')});
    // Redaction inflation: a stored text within 300 code units that grows past 300 code points once cleaned (6 -> 15 per synthetic flag).
    const inflated = await note('recon', {slot: 'facts', text: 'flag{} '.repeat(42)});
    const tested = await note('solver-a', {slot: 'refuted', text: 'route excluded on a tested premise', scope: SCOPE, evidence_refs: [ref], premises: [
      {statement: `probe saw ${RUN_SECRET} only`, status: 'tested', refs: [ref]},
      {statement: 'store-level secret ' + SECRET, status: 'tested', refs: [ref]},
      {statement: 'an assumption left open', status: 'assumed', refs: []}]});

    const {payload: k} = await view(service, 'critic');
    const kx = section(k, 'X');
    expect(kx.slots.facts.find((e: any) => e.id === narrowed.id).supersedes_id).toBe(first.id);
    expect(kx.slots.facts.find((e: any) => e.id === long.id)).not.toHaveProperty('supersedes_id');
    // r22: a 260-char fact is within the 300-char Critic line, kept whole and not reported truncated.
    const longText = kx.slots.facts.find((e: any) => e.id === long.id).text as string;
    expect(longText).toBe(`long fact `.padEnd(260, 'f'));
    expect(k.workbook.coverage.truncated_ids).not.toContain(long.id);
    const inflatedText = kx.slots.facts.find((e: any) => e.id === inflated.id).text as string;
    expect(Array.from(inflatedText).length).toBe(300);
    expect(inflatedText.endsWith('…')).toBe(true);
    expect(inflatedText).toContain('<redacted-flag>');
    expect(k.workbook.coverage.truncated_ids).toContain(inflated.id);
    const row = kx.slots.refuted.find((e: any) => e.id === tested.id);
    expect(row.tested_premises).toHaveLength(2);
    for (const p of row.tested_premises) {
      expect(Object.keys(p).sort()).toEqual(['ref_kinds', 'statement']);
      expect(p.ref_kinds).toEqual(['file']);
      expect(Array.from(p.statement as string).length).toBeLessThanOrEqual(80);
    }
    expect(JSON.stringify(row.tested_premises)).toContain('<redacted>');
    expect(JSON.stringify(k)).not.toContain(RUN_SECRET);
    expect(JSON.stringify(k)).not.toContain(SECRET);
    expect(row.assumed_premises).toEqual(['an assumption left open']);

    const {payload: c} = await view(service, 'root');
    const cx = section(c, 'X');
    const text = JSON.stringify(c);
    for (const field of ['supersedes_id', 'tested_premises', 'assumed_premises']) expect(text).not.toContain(field);
    expect(Array.from(cx.slots.facts.find((e: any) => e.id === long.id).text as string).length).toBe(120);
    expect(c.workbook.coverage.truncated_ids).toEqual(expect.arrayContaining([long.id, inflated.id]));
    expect(cx.slots.refuted.find((e: any) => e.id === tested.id)).toMatchObject({premises_count: 3, assumed_count: 1});
    await service.stopAll('test');
    store.close();
  });

  it('truncation at the 300/200/120-char boundaries never splits a 4-byte character into a lone surrogate', async () => {
    const {service, note, store} = fixture();
    // Emoji at code points 118, 198 and 298 of the cleaned text (the last one reached through redaction inflation, since a stored text holds
    // at most 300 code units): the old code-unit slices would have cut each one in half.
    const wide = 'a'.repeat(118) + '\u{1F600}' + 'a'.repeat(79) + '\u{1F600}' + 'flag{} '.repeat(6) + 'aaa' + '\u{1F600}' + 'a'.repeat(20);
    expect(wide.length).toBeLessThanOrEqual(300);
    const fact = await note('recon', {slot: 'facts', text: wide});
    const q = await note('recon', {slot: 'questions', text: 'closing question'});
    await note('recon', {slot: 'questions', text: wide, status: 'answered', supersedes: q.id});
    const lone = (s: string) => /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
    for (const [session, limit] of [['critic', 300], ['root', 120]] as const) {
      const {payload} = await view(service, session);
      const x = section(payload, 'X'), row = x.slots.facts.find((e: any) => e.id === fact.id);
      // Closed questions (Critic only) use their own 200-char line.
      const texts: Array<[string, number]> = [[row.text, limit], ...(session === 'critic' ? [[x.closed_questions[0].text, 200] as [string, number]] : [])];
      for (const [t, max] of texts) {
        expect(Array.from(t).length).toBe(max);
        expect(t.endsWith('…')).toBe(true);
        expect(lone(t)).toBe(false);
      }
      expect(payload.workbook.coverage.truncated_ids).toContain(fact.id);
    }
    await service.stopAll('test');
    store.close();
  });

  it('worst case: dense facts/refutations with tested premises, supersedes, scopes, tests, protected entries and closures on two challenges keep the Coordinator view <= 8000 and the Critic view <= 12000 chars with no capacity_shortfall', async () => {
    const {service, note, publishFile, store} = fixture();
    const refX = await publishFile('recon', 'x-static');
    const refY = await publishFile('recon-y', 'y-static');
    const dense = (ref: string) => Array.from({length: 4}, (_, i) => ({statement: `tested premise ${i} `.padEnd(80, 't'), status: 'tested', refs: [ref]}));
    for (const [recon, solver, ref] of [['recon', 'solver-a', refX], ['recon-y', 'solver-y', refY]] as const) {
      for (let i = 0; i < 8; i++) await note(recon, {slot: 'questions', text: `open question ${i} `.padEnd(300, 'q')});
      for (let i = 0; i < 8; i++) await note(solver, {slot: 'hypotheses', status: 'open', text: `open hypothesis ${i} `.padEnd(300, 'h'), scope: 's'.repeat(160), test: 't'.repeat(200), evidence_refs: [ref]});
      for (let i = 0; i < 3; i++) await note(solver, {slot: 'candidate', text: `candidate ${i}`, evidence_refs: [ref]});
      for (let i = 0; i < 24; i++) {
        const f = await note(recon, {slot: 'facts', text: `fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160), evidence_refs: [ref]});
        await note(recon, {slot: 'facts', text: `revised fact ${i} `.padEnd(300, 'f'), scope: 's'.repeat(160), evidence_refs: [ref], supersedes: f.id});
      }
      for (let i = 0; i < 24; i++) await note(solver, {slot: 'refuted', text: `route ${i} `.padEnd(300, 'r'), scope: 's'.repeat(160), evidence_refs: [ref], premises: dense(ref)});
      for (let i = 0; i < 6; i++) await note(solver, {slot: 'hypotheses', status: 'refuted', text: `refuted hypothesis ${i} `.padEnd(300, 'x'), scope: 's'.repeat(160), evidence_refs: [ref], premises: dense(ref)});
      for (let i = 0; i < 12; i++) {
        const q = await note(recon, {slot: 'questions', text: `closing question ${i}`});
        await note(recon, {slot: 'questions', text: `closure ${i} `.padEnd(300, 'c'), status: i % 2 ? 'answered' : 'dropped', supersedes: q.id});
      }
    }
    const critic = await view(service, 'critic');
    const coord = await view(service, 'root');
    const criticChars = JSON.stringify(critic.payload.workbook).length, coordChars = JSON.stringify(coord.payload.workbook).length;
    const state = (p: any) => {const c = p.payload.workbook.coverage; return `collapsed=[${c.collapsed}] short=${c.short_ids.length} omitted=${c.omitted_ids.length} truncated=${c.truncated_ids.length}`;};
    console.log(`[two-challenge worst case] critic workbook chars=${criticChars} (${state(critic)}), coordinator workbook chars=${coordChars} (${state(coord)})`);
    expect(criticChars).toBeLessThanOrEqual(12000);
    expect(coordChars).toBeLessThanOrEqual(8000);
    for (const [p, cap] of [[critic, 12000], [coord, 8000]] as const) {
      expect(p.payload.workbook.coverage.max_chars).toBe(cap);
      expect(p.payload.workbook.coverage).not.toHaveProperty('capacity_shortfall');
      expect(p.payload.workbook.coverage.omitted_ids.length + p.payload.workbook.coverage.short_ids.length).toBeGreaterThan(0);
    }
    const presented = service.audit.filter(r => r.op === 'context.presented').map(r => (r.detail as any).workbook);
    expect(presented).toHaveLength(2);
    for (const [w, cap] of [[presented[0], 12000], [presented[1], 8000]] as const) { expect(w).not.toHaveProperty('capacity_shortfall'); expect(w.chars).toBeLessThanOrEqual(cap); }
    // Whatever the pressure produced: a collapsed challenge is a header with counts only; Critic short rows of non-candidates carry an
    // 80-char one-line prefix marked truncated, candidates never carry text; Coordinator short rows carry no text.
    for (const [p, isCritic] of [[critic, true], [coord, false]] as const) {
      const w = p.payload.workbook, short = new Set<number>(w.coverage.short_ids);
      for (const c of w.challenges) {
        if (c.collapsed) { expect(Object.keys(c).sort()).toEqual(['active', 'challenge', 'collapsed']); expect(w.coverage.collapsed).toContain(c.challenge); continue; }
        for (const [slot, list] of Object.entries(c.slots) as [string, any[]][]) for (const e of list) {
          if (slot === 'candidate') { expect(e).not.toHaveProperty('text'); continue; }
          if (!short.has(e.id)) continue;
          if (!isCritic) { expect(e).not.toHaveProperty('text'); continue; }
          expect(e.truncated).toBe(true);
          expect(Array.from(e.text as string).length).toBeLessThanOrEqual(80);
          expect(e.text).not.toMatch(/[\r\n\u2028\u2029]/);
        }
      }
    }
    // Protected entries of the most recent challenge survive (never omitted for space).
    const live = [critic, coord].map(p => p.payload.workbook.challenges.find((c: any) => !c.collapsed));
    for (const c of live) {
      expect(c.slots.questions).toHaveLength(8);
      expect(c.slots.hypotheses.filter((e: any) => e.status === 'open')).toHaveLength(8);
      expect(c.slots.candidate).toHaveLength(3);
    }
    await service.stopAll('test');
    store.close();
  });
});

describe('C3: progress.read criticHistory and required_checks', () => {
  it('keeps the newest 4 Critic notes per challenge with challenge, reviewed_ids and cleaned required_checks; latestCritic is unchanged', async () => {
    const {service, call, criticNote, store} = fixture();
    for (let i = 0; i < 5; i++) await criticNote({summary: `x review ${i}`, challenge: 'X', reviewed_ids: [i + 1], nextAction: `next ${i}`});
    // Y's reviews never push X's out of the history.
    for (let i = 0; i < 5; i++) await criticNote({summary: `y review ${i}`, challenge: 'Y'});
    await criticNote({summary: 'with checks', challenge: 'X', required_checks: [`re-read the filter ${RUN_SECRET}`, 'probe flag{synthetic_rc} boundary', 'compare scopes']});
    await call('root', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'coordinator decision', challenge: 'X', required_checks: ['adopted check']});
    const digest = await call('critic', 'progress.read', {});
    expect(digest.criticHistory).toHaveLength(8);
    expect(digest.criticHistory.map((h: any) => h.summary)).toEqual(['x review 2', 'x review 3', 'x review 4', 'y review 1', 'y review 2', 'y review 3', 'y review 4', 'with checks']);
    const seqs = digest.criticHistory.map((h: any) => h.seq);
    expect(seqs).toEqual([...seqs].sort((a: number, b: number) => a - b));
    expect(digest.criticHistory.filter((h: any) => h.challenge === 'X').map((h: any) => h.summary)).toEqual(['x review 2', 'x review 3', 'x review 4', 'with checks']);
    expect(digest.criticHistory[0]).toMatchObject({challenge: 'X', stage: 'recovery', route: 'redirect', reviewed_ids: [3], nextAction: 'next 2'});
    expect(Object.keys(digest.criticHistory[0]).sort()).toEqual(['at', 'challenge', 'nextAction', 'reviewed_ids', 'route', 'seq', 'stage', 'summary']);
    const checks = digest.criticHistory[7].required_checks as string[];
    expect(checks).toHaveLength(3);
    expect(checks.join(' ')).not.toContain(RUN_SECRET);
    expect(checks.join(' ')).not.toContain('flag{synthetic_rc}');
    expect(digest.latestCritic.facts.summary).toBe('with checks');
    expect(digest.latestDecision.facts.summary).toBe('coordinator decision');
    // The raw audit holds the cleaned checks too.
    const raw = JSON.stringify(service.audit.filter(r => r.op === 'progress.note'));
    expect(raw).not.toContain(RUN_SECRET);
    await service.stopAll('test');
    store.close();
  });
});

describe('M4: host terminal facts in progress.md', () => {
  it('lists open ids, historical hypotheses test writes next to the current count, and renders challenge/reviewed_ids/required_checks', async () => {
    const {root, service, note, criticNote, call, store} = fixture();
    const q = await note('recon', OPEN_QUESTION);
    const closed = await note('recon', {slot: 'questions', text: 'closed question'});
    await note('recon', {slot: 'questions', text: 'answered', status: 'answered', supersedes: closed.id});
    const h1 = await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'tested hypothesis', test: 'if true see A; else B'});
    // Superseded hypothesis: its test write still counts historically; the replacement has no test.
    await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'replacement without test', supersedes: h1.id});
    const h3 = await note('solver-a', {slot: 'hypotheses', status: 'open', text: 'second tested', test: 'if true see C; else D'});
    const cand = await note('solver-a', {slot: 'candidate', text: 'candidate'});
    const refuted = await note('solver-a', refutation('excluded route'));
    await criticNote({challenge: 'X', reviewed_ids: [refuted.id], required_checks: ['re-check the scope', `confirm ${RUN_SECRET}`]});
    await call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'stop', challenge: 'X'});

    const dir = mkdtempSync(join(root, 'run-'));
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [RUN_SECRET]});
    await ledger.initialize();
    for (const record of service.audit) ledger.append(record);
    const last = service.audit.at(-1)!;
    ledger.append({...last, seq: last.seq + 1, op: 'stop_marked', allow: true, detail: {reason: 'completed'}} as never);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 10, maxObservableTokens: 1000},
      usage: {availability: 'reported', observableTokens: 1, lowerBound: false}, trustedResults: {publications: 0, verifications: 0, completions: 0}});
    const report = readFileSync(join(dir, 'progress.md'), 'utf8');
    const exits = report.split('\n').find(line => line.startsWith('- 工作簿出口'))!;
    const replacement = store.allRecords('A', 'X').find(r => r.note_json?.supersedes === h1.id)!;
    expect(exits).toContain(`open_ids questions=[${q.id}]／hypotheses=[${[Number(replacement.id), h3.id].sort((a, b) => a - b).join(',')}]／candidate=[${cand.id}]`);
    expect(exits).toContain('hypotheses_test_writes=2（現行 has_test=1）');
    expect(exits).toContain('unreviewed_refutations=0');
    const criticSection = report.slice(report.indexOf('## Recovery Critic 判斷'), report.indexOf('## Coordinator 決策'));
    expect(criticSection).toContain('challenge=`X`');
    expect(criticSection).toContain(`reviewed_ids=[${refuted.id}]`);
    expect(criticSection).toContain('必查項：(1) re-check the scope');
    expect(report).not.toContain(RUN_SECRET);
    const decisionSection = report.slice(report.indexOf('## Coordinator 決策'), report.indexOf('## 能力缺口候選'));
    expect(decisionSection).toContain('challenge=`X`');
    await service.stopAll('test');
    store.close();
  });
});

describe('P0-A: engineer dispatch requires an active proposed candidate', () => {
  const assign = (service: ControlService, role: string, challenge = 'X') =>
    service.handle('root', 'tool.execute', {tool: 'challenge.assign', callID: `assign-${role}-${Math.random()}`, messageID: 'm-assign', args: {role, challenge}}) as Promise<any>;
  const REASON = 'engineer requires an active proposed candidate in the challenge workbook; use recon or domain-solver for investigation';

  it('denies engineer without a candidate, allows it after a proposed candidate, denies again once withdrawn; recon and domain-solver unaffected', async () => {
    const {service, note, store} = fixture();
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);
    await expect(assign(service, 'recon')).resolves.toBeDefined();
    // Single-active-solver guard blocks a second domain-solver on X while ex-solver-a is still running; settle it first to test engineer guard independence.
    (service as any).executions.get('ex-solver-a').state = 'completed';
    await expect(assign(service, 'domain-solver')).resolves.toBeDefined();
    // A candidate on another challenge never unlocks X.
    await note('solver-y', {slot: 'candidate', text: 'candidate on Y'});
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);

    const cand = await note('solver-a', {slot: 'candidate', text: 'synthetic candidate'});
    await expect(assign(service, 'engineer')).resolves.toBeDefined();
    (service as any).declarations.get('root')?.delete('engineer');

    await note('solver-a', {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: cand.id});
    await expect(assign(service, 'engineer')).rejects.toThrow(REASON);
    await service.stopAll('test');
    store.close();
  });

  it('the guard also applies on the ctf_challenge_assign tool.before path', async () => {
    const {service, store} = fixture();
    await expect(service.handle('root', 'tool.before', {tool: 'ctf_challenge_assign', callID: 'b1', args: {role: 'engineer', challenge: 'X'}})).rejects.toThrow(REASON);
    await service.stopAll('test');
    store.close();
  });
});

// Role-review design (2026-12-04) §3.6 closure: M1/M3 skip_review_reason + non-blocking warnings, M2 redirect resume guard.
describe('M1/M3: progress.note skip_review_reason and non-blocking Coordinator warnings', () => {
  const stop = (call: ReturnType<typeof fixture>['call'], args: Record<string, unknown> = {}) =>
    withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args}));

  it('validates skip_review_reason (trimmed, 1..300) and keeps it redacted in the audit and progress.md', async () => {
    const {root, service, call, store} = fixture();
    await expect(stop(call, {skip_review_reason: '   '})).rejects.toThrow('denied: invalid skip_review_reason');
    await expect(stop(call, {skip_review_reason: 'x'.repeat(301)})).rejects.toThrow('denied: invalid skip_review_reason');
    await expect(stop(call, {skip_review_reason: 42})).rejects.toThrow('denied: invalid skip_review_reason');
    expect('denied: invalid skip_review_reason'.length).toBeLessThanOrEqual(200);
    expect((await stop(call, {skip_review_reason: ` ${'y'.repeat(300)} `})).skip_review_reason).toBe('y'.repeat(300));
    const ok = await stop(call, {challenge: 'X', skip_review_reason: `budget exhausted ${RUN_SECRET}`});
    expect(ok.skip_review_reason).toContain('budget exhausted');
    expect(ok.skip_review_reason).not.toContain(RUN_SECRET);
    expect(JSON.stringify(service.audit)).not.toContain(RUN_SECRET);

    const dir = mkdtempSync(join(root, 'run-'));
    const ledger = new ProgressLedger({directory: dir, runId: 'A', redactions: [RUN_SECRET]});
    await ledger.initialize();
    for (const record of service.audit) ledger.append(record);
    await ledger.finalize({status: 'completed', model: 'fake/model', budget: {maxModelCalls: 10, maxObservableTokens: 1000},
      usage: {availability: 'reported', observableTokens: 1, lowerBound: false}});
    const report = readFileSync(join(dir, 'progress.md'), 'utf8');
    const decisions = report.slice(report.indexOf('## Coordinator 決策'), report.indexOf('## 能力缺口候選'));
    expect(decisions).toContain('跳過復核理由：budget exhausted');
    expect(report).not.toContain(RUN_SECRET);
    expect(readFileSync(join(dir, 'progress.jsonl'), 'utf8')).not.toContain(RUN_SECRET);
    await service.stopAll('test');
    store.close();
  });

  it('stop_and_report with unreviewed refutations, open questions or proposed candidates returns warnings but is still recorded; skip_review_reason silences them', async () => {
    const {service, call, note, criticNote, store} = fixture();
    const question = await note('recon', OPEN_QUESTION);
    const refuted = await note('solver-a', refutation('excluded route on X'));
    const cand = await note('solver-a', {slot: 'candidate', text: 'synthetic candidate'});
    const before = service.audit.filter(r => r.op === 'progress.note').length;
    const warned = await stop(call, {challenge: 'X'});
    expect(warned.warnings).toHaveLength(3);
    expect(warned.warnings[0]).toContain(`X: unreviewed_refutations [${refuted.id}]`);
    expect(warned.warnings[0]).toContain('recovery-critic');
    expect(warned.warnings[1]).toContain(`X: open questions [${question.id}]`);
    expect(warned.warnings[2]).toContain(`X: proposed candidates [${cand.id}]`);
    expect(warned.warnings[2]).toContain('engineer');
    expect(service.audit.filter(r => r.op === 'progress.note' && r.allow)).toHaveLength(before + 1);
    expect(service.audit.at(-1)!.detail).not.toHaveProperty('warnings');

    expect(await stop(call, {challenge: 'X', skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    // A Critic review clears the refutation warning only; the question warning stays until the question is answered or dropped,
    // and the candidate warning stays until the candidate is withdrawn.
    await criticNote({challenge: 'X', reviewed_ids: [refuted.id]});
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([expect.stringContaining(`open questions [${question.id}]`), expect.stringContaining('proposed candidates')]);
    const answered = await note('recon', {...OPEN_QUESTION, status: 'answered', supersedes: question.id});
    // V18: the closure written after the latest Critic note is listed until a later Critic note covers it.
    const closure = expect.stringContaining(`X: post_critic_question_closures [${answered.id}]`);
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([closure, expect.stringContaining('proposed candidates')]);
    await note('solver-a', {slot: 'candidate', text: 'synthetic candidate', status: 'withdrawn', supersedes: cand.id});
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([closure]);
    await criticNote({challenge: 'X', reviewed_ids: [answered.id]});
    expect(await stop(call, {challenge: 'X'})).not.toHaveProperty('warnings');
    // Other routes and the Critic never get warnings.
    expect(await call('root', 'progress.note', {stage: 'solve', route: 'continue', summary: 'go on', challenge: 'X'})).not.toHaveProperty('warnings');
    expect(await criticNote({route: 'stop_and_report', challenge: 'Y'})).not.toHaveProperty('warnings');
    await service.stopAll('test');
    store.close();
  });

  it('a note without challenge checks every challenge separately', async () => {
    const {service, call, note, store} = fixture();
    const qx = await note('recon', OPEN_QUESTION);
    const rx = await note('solver-a', refutation('route on X'));
    const cy = await note('solver-y', {slot: 'candidate', text: 'candidate on Y'});
    const warned = await stop(call);
    // X's open question never appears under Y, nor Y's candidate under X.
    expect(warned.warnings).toEqual([expect.stringContaining(`X: unreviewed_refutations [${rx.id}]`), expect.stringContaining(`X: open questions [${qx.id}]`),
      expect.stringContaining(`Y: proposed candidates [${cy.id}]`)]);
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([expect.stringContaining(`Y: proposed candidates [${cy.id}]`)]);
    await service.stopAll('test');
    store.close();
  });

  it('an active target_unreachable fact suppresses the refutation and open-question warnings for that challenge, not the candidate warning', async () => {
    let clock = 1_700_000_000_000;
    const {service, call, note, store} = fixture({budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3, targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1},
      targetClock: () => clock, targetProbe: async () => ({reachable: false, error: 'ECONNREFUSED'})},
      {protocol: 'http', url: 'http://127.0.0.1:9', host: '127.0.0.1', port: 9});
    await note('recon', OPEN_QUESTION);
    const rx = await note('solver-a', refutation('route on X'));
    const cand = await note('solver-a', {slot: 'candidate', text: 'synthetic candidate'});
    expect((await stop(call, {challenge: 'X'})).warnings).toHaveLength(3);
    const refused = {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-a'};
    (service as any).reachability.refused('X', refused); clock += 10; (service as any).reachability.refused('X', refused);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(service.targetUnreachableSnapshot().X?.active).toBe(true);
    const warned = await stop(call, {challenge: 'X'});
    expect(warned.warnings).toEqual([expect.stringContaining(`X: proposed candidates [${cand.id}]`)]);
    expect(warned.warnings.join(' ')).not.toContain('unreviewed_refutations');
    expect(warned.warnings.join(' ')).not.toContain('open questions');
    // Y has no target fact, so its refutation and open-question checks still run.
    const qy = await note('recon-y', OPEN_QUESTION), ry = await note('solver-y', refutation('route on Y'));
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: proposed candidates`), expect.stringContaining(`Y: unreviewed_refutations [${ry.id}]`),
      expect.stringContaining(`Y: open questions [${qy.id}]`)]);
    expect(rx.id).toBeLessThan(ry.id);
    await service.stopAll('test');
    store.close();
  });

  it('redirect with required_checks warns until the Coordinator writes a questions entry after the latest applicable Critic note', async () => {
    const {service, call, criticNote, store} = fixture();
    const redirect = (args: Record<string, unknown> = {}) => call('root', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'adopt', challenge: 'X', required_checks: ['check the scope'], ...args});
    await criticNote({challenge: 'X', required_checks: ['check the scope']});
    const warned = await redirect();
    expect(warned.warnings).toEqual([expect.stringContaining('ctf_recon_note({ challenge, slot: "questions", text })')]);
    // Without required_checks, or without a challenge, there is nothing to card.
    expect(await redirect({required_checks: undefined})).not.toHaveProperty('warnings');
    expect(await call('root', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'adopt', required_checks: ['x']})).not.toHaveProperty('warnings');
    // A questions entry on another challenge does not count.
    await call('root', 'recon.note', {challenge: 'Y', slot: 'questions', text: 'check the scope on Y'});
    expect((await redirect()).warnings).toHaveLength(1);
    await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'check the scope'});
    expect(await redirect()).not.toHaveProperty('warnings');
    // A newer Critic note for X requires fresh cards; one for Y does not.
    await criticNote({challenge: 'Y'});
    expect(await redirect()).not.toHaveProperty('warnings');
    await criticNote({challenge: 'X'});
    expect((await redirect()).warnings).toHaveLength(1);
    await service.stopAll('test');
    store.close();
  });
});

describe('M2: a Coordinator redirect retires older domain-solver sessions', () => {
  const MESSAGE = 'denied: dispatch: domain-solver session predates latest redirect. dispatch a fresh domain-solver without task_id';
  async function dispatchFixture(challengeIds: string[] = ['X', 'Y']) {
    const root = temp.tempDir('redirect-resume-');
    const store = new ExperienceStore(join(root, 'experience.sqlite'), []);
    const agents = new Map<string, string>();
    const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: agents.get(sessionID)}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
    const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000,
      budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
      challenges: challengeIds.map(id => ({id, title: null, target: null, reachability: null, materials: [], materialsDir: join(root, `workspace/${id}/materials`)}))});
    for (const id of challengeIds) mkdirSync(join(root, `workspace/${id}/materials`), {recursive: true});
    service.bindRoot('root');
    service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => service.handle(sid, 'tool.execute', {tool, args, callID: `c${++n}`, messageID: `m${n}`}) as Promise<any>;
    const register = async (sid: string, challenge: string) => {
      agents.set(sid, 'domain-solver');
      await exec('root', 'challenge.assign', {role: 'domain-solver', challenge});
      const callID = `t${++n}`;
      await service.handle('root', 'tool.before', {tool: 'task', callID, args: {subagent_type: 'domain-solver', background: true}});
      return async () => {
        await service.handle('root', 'tool.after', {tool: 'task', callID, metadata: {sessionId: sid}, output: 'running'});
        await service.handle(sid, 'chat.message', {agent: 'domain-solver'});
      };
    };
    const dispatch = async (sid: string, challenge: string) => { await (await register(sid, challenge))(); settle(sid); };
    const settle = (sid: string) => { for (const e of (service as any).executions.values()) if (e.childID === sid) e.state = 'completed'; };
    const resume = (sid: string) => service.handle('root', 'tool.before', {tool: 'task', callID: `r${++n}`, args: {subagent_type: 'domain-solver', task_id: sid, background: true}}) as Promise<any>;
    const decide = (route: string, challenge?: string) => exec('root', 'progress.note', {stage: 'recovery', route, summary: 'synthetic decision', ...(challenge ? {challenge} : {})});
    const cleanup = async () => { await service.stopAll('test'); store.close(); };
    return {service, exec, register, dispatch, settle, resume, decide, cleanup};
  }

  it('multi-challenge: a redirect on X refuses resuming the older X solver only; a fresh solver is unaffected; the message stays under the plugin limit', async () => {
    const f = await dispatchFixture();
    await f.dispatch('sx', 'X'); await f.dispatch('sy', 'Y');
    await f.decide('redirect', 'X');
    await expect(f.resume('sx')).rejects.toThrow(MESSAGE);
    expect(MESSAGE.length).toBeLessThanOrEqual(200);
    expect(await f.resume('sy')).toMatchObject({allowed: true});
    f.settle('sy');
    // A legacy redirect without a challenge never crosses challenges in a multi-challenge run.
    await f.decide('redirect');
    expect(await f.resume('sy')).toMatchObject({allowed: true});
    f.settle('sy');
    // A solver dispatched after the redirect resumes normally.
    await f.dispatch('sx2', 'X');
    expect(await f.resume('sx2')).toMatchObject({allowed: true});
    await f.cleanup();
  });

  it('single-challenge: a legacy redirect without challenge applies; continue and a lone Critic redirect never lock', async () => {
    const f = await dispatchFixture(['X']);
    await f.dispatch('s1', 'X');
    await f.decide('continue', 'X');
    expect(await f.resume('s1')).toMatchObject({allowed: true});
    f.settle('s1');
    // The Critic's redirect is a recommendation; only the Coordinator adopting it locks.
    await f.exec('critic', 'progress.note', {stage: 'recovery', route: 'redirect', summary: 'critic suggestion', challenge: 'X'});
    expect(await f.resume('s1')).toMatchObject({allowed: true});
    f.settle('s1');
    await f.decide('redirect');
    await expect(f.resume('s1')).rejects.toThrow(MESSAGE);
    const denied = f.service.audit.filter(r => r.op === 'tool.before' && !r.allow).at(-1);
    expect(denied).toBeDefined();
    await f.cleanup();
  });

  it('a session registered before the redirect but bound after it is still older and refused', async () => {
    const f = await dispatchFixture();
    const bind = await f.register('late', 'X');
    await f.decide('redirect', 'X');
    await bind();
    f.settle('late');
    await expect(f.resume('late')).rejects.toThrow(MESSAGE);
    // A bare injected binding with no dispatch.register or bind record is never blocked.
    f.service.bindings.set('injected', {sessionID: 'injected', role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
    (f.service as any).dispatched.set('injected', {parent: 'root', role: 'domain-solver', background: true});
    expect(await f.resume('injected')).toMatchObject({allowed: true});
    await f.cleanup();
  });
});

// ---------------------------------------------------------------- V19 B2a refutation scope hard contract

const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';
const SCOPE_REQUIRED = 'refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
const SCOPE_DENIED = `denied: ${SCOPE_REQUIRED}`;

describe('V19 B2a: refuted entries and hypotheses require their own non-blank scope', () => {
  const assumed = [{statement: 'assumed premise', status: 'assumed', refs: []}];
  const tested = (ref: string) => [{statement: 'observed in the experiment output', status: 'tested', refs: [ref]}];

  it('T05: rejects missing or blank scopes end to end for both roles and both refutation shapes, accepts 160-char scopes, and still refuses 161', async () => {
    const {service, note} = createWorkbookViewFixture(temp);
    await note('recon', OPEN_QUESTION);
    const marker = 'synthetic note body marker 4455';
    for (const session of ['recon', 'solver-x']) {
      for (const shape of [
        {slot: 'refuted', text: `route excluded ${marker}`},
        {slot: 'hypotheses', status: 'refuted', text: `hypothesis refuted ${marker}`},
      ]) {
        for (const scope of [undefined, '', '   \n ', ' '.repeat(160)]) {
          const args = {...shape, premises: assumed, ...(scope === undefined ? {} : {scope})};
          let message = '';
          try { await note(session, args); } catch (error) { message = (error as Error).message; }
          expect(message).toBe(SCOPE_DENIED);
          expect(message.length).toBeLessThanOrEqual(200);
          expect(message).not.toContain(marker);
        }
      }
    }
    // Valid scopes, including the 160-code-unit boundary, write cleanly and are audited as scope_present: true.
    const boundary = 's'.repeat(160);
    const refuted = await note('recon', {slot: 'refuted', text: 'scoped boundary refutation', scope: boundary, premises: assumed});
    const hyp = await note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'scoped boundary hypothesis', scope: boundary, premises: assumed});
    for (const written of [refuted, hyp]) {
      expect(written).toHaveProperty('id');
      expect(written).not.toHaveProperty('warnings');
      const event = service.audit.find(a => a.op === 'workbook.entry' && (a.detail as {id?: number}).id === written.id);
      expect(event?.detail).toMatchObject({scope_present: true});
    }
    // 161 code units remains refused end to end.
    await expect(note('solver-x', {slot: 'refuted', text: 'too wide', scope: 's'.repeat(161), premises: assumed})).rejects.toThrow('scope exceeds 160');
  });

  it('T06: supersedes never inherits scope on any of the three refutation paths; the target stays active until a scoped replacement', async () => {
    const {store, note} = createWorkbookViewFixture(temp);
    await note('recon', OPEN_QUESTION);
    const active = () => activeEntries(store.allRecords('A', 'X')).map(e => e.id);
    // (1) scoped refuted -> refuted (same role).
    const first = await note('solver-x', {slot: 'refuted', text: 'first scoped exclusion', scope: SCOPE, premises: assumed});
    await expect(note('solver-x', {slot: 'refuted', text: 'unscoped revision', premises: assumed, supersedes: first.id})).rejects.toThrow(SCOPE_DENIED);
    await expect(note('solver-x', {slot: 'refuted', text: 'blank revision', scope: '   ', premises: assumed, supersedes: first.id})).rejects.toThrow(SCOPE_DENIED);
    expect(active()).toContain(first.id);
    const second = await note('solver-x', {slot: 'refuted', text: 'scoped revision', scope: SCOPE, premises: assumed, supersedes: first.id});
    expect(active()).toContain(second.id);
    expect(active()).not.toContain(first.id);

    // (2) scoped hypotheses(open) -> hypotheses(refuted), including the Domain Solver closing a Recon hypothesis.
    const openHyp = await note('recon', {slot: 'hypotheses', text: 'recon scoped guess', status: 'open', scope: 'branch layer'});
    await expect(note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'unscoped close', premises: assumed, supersedes: openHyp.id})).rejects.toThrow(SCOPE_DENIED);
    expect(active()).toContain(openHyp.id);
    const closedHyp = await note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'scoped close', scope: 'branch layer 2', premises: assumed, supersedes: openHyp.id});
    expect(active()).toContain(closedHyp.id);
    expect(active()).not.toContain(openHyp.id);

    // (3) scoped facts -> refuted, and scoped Recon hypotheses -> refuted by the Domain Solver.
    const fact = await note('solver-x', {slot: 'facts', text: 'scoped fact', scope: 'static layer'});
    await expect(note('solver-x', {slot: 'refuted', text: 'unscoped fact retirement', premises: assumed, supersedes: fact.id})).rejects.toThrow(SCOPE_DENIED);
    expect(active()).toContain(fact.id);
    const retired = await note('solver-x', {slot: 'refuted', text: 'scoped fact retirement', scope: 'static layer 2', premises: assumed, supersedes: fact.id});
    expect(active()).toContain(retired.id);
    expect(active()).not.toContain(fact.id);
    const crossHyp = await note('recon', {slot: 'hypotheses', text: 'recon scoped guess two', status: 'open', scope: 'cross layer'});
    await expect(note('solver-x', {slot: 'refuted', text: 'unscoped cross retirement', premises: assumed, supersedes: crossHyp.id})).rejects.toThrow(SCOPE_DENIED);
    expect(active()).toContain(crossHyp.id);
    const crossRetired = await note('solver-x', {slot: 'refuted', text: 'scoped cross retirement', scope: 'cross layer 2', premises: assumed, supersedes: crossHyp.id});
    expect(active()).toContain(crossRetired.id);
    expect(active()).not.toContain(crossHyp.id);
  });

  it('T07: a refused write has no SQLite, workbook.entry, telemetry, streak or stopReadiness side effects; only one denial is audited', async () => {
    const {store, service, note} = createWorkbookViewFixture(temp);
    await note('recon', OPEN_QUESTION);
    const existing = await note('solver-x', {slot: 'refuted', text: 'existing unreviewed exclusion', scope: SCOPE, premises: assumed});
    const now = Date.now();
    const readinessBefore = service.stopReadiness('X', now);
    expect(readinessBefore.ids.unreviewed_refutations ?? []).toContain(existing.id);
    expect((readinessBefore.ids.unreviewed_refutations ?? []).length).toBeGreaterThan(0);
    const dbState = () => {
      const row = store.db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS maxId, COALESCE(MAX(sequence),0) AS maxSeq FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as {n:number;maxId:number;maxSeq:number};
      return {n: Number(row.n), maxId: Number(row.maxId), maxSeq: Number(row.maxSeq)};
    };
    const telemetry = () => (Reflect.get(service, 'executionTelemetry') as Map<string, {workbookEntries: number}>).get('ex-solver-x')?.workbookEntries ?? 0;
    const processFailures = () => Reflect.get(service, 'processFailures') as Map<string, {at: number; callID?: string}>;
    const dbBefore = dbState();
    const wbBefore = service.audit.filter(a => a.op === 'workbook.entry').length;
    const auditBefore = service.audit.length;
    const telemetryBefore = telemetry();
    const resetSpy = vi.spyOn(Object.getPrototypeOf(service), 'resetSolverStreak');
    const evidenceSpy = vi.spyOn(Object.getPrototypeOf(service), 'isValidEvidenceRef');
    expect(processFailures().size).toBe(0);

    const marker = 'refused unscoped exclusion body';
    await expect(note('solver-x', {slot: 'refuted', text: marker, evidence_refs: ['synthetic-unchecked-ref'], premises: assumed})).rejects.toThrow(SCOPE_DENIED);

    expect(dbState()).toEqual(dbBefore);
    expect(service.audit.filter(a => a.op === 'workbook.entry').length).toBe(wbBefore);
    expect(telemetry()).toBe(telemetryBefore);
    expect(resetSpy).not.toHaveBeenCalled();
    expect(evidenceSpy).not.toHaveBeenCalled();
    expect(processFailures().size).toBe(0);
    expect(service.stopReadiness('X', now)).toEqual(readinessBefore);
    const newAudit = service.audit.slice(auditBefore);
    expect(newAudit).toHaveLength(1);
    expect(newAudit[0]).toMatchObject({op: 'tool.execute', allow: false, reason: SCOPE_DENIED, sessionID: 'solver-x'});
    expect(newAudit[0]?.detail).toMatchObject({tool: 'recon.note', callID: expect.any(String), denialCategory: 'other'});
    expect(JSON.stringify(newAudit)).not.toContain(marker);

    // The refused call consumed no sequence: the next successful write takes the very next SQLite sequence.
    const next = await note('solver-x', {slot: 'facts', text: 'post-refusal fact'});
    expect(next.sequence).toBe(dbBefore.maxSeq + 1);
    expect(next.id).toBe(dbBefore.maxId + 1);
    expect(resetSpy).toHaveBeenCalledTimes(1);
  });

  it('T08: a refused refutation does not reset the Solver stagnation streak, while a scoped write does', async () => {
    const budget = {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 10, solverStagnationThreshold: 3};
    const prepare = async (f: ReturnType<typeof fixture>) => {
      await f.call('solver-a', 'workspace.write', {path: 'work/a.js', content: "process.stdout.write('same')"});
    };
    const runTwice = async (f: ReturnType<typeof fixture>) => {
      for (let i = 0; i < 2; i++) await f.call('solver-a', 'job.run', {argv: [process.execPath, 'a.js']});
    };
    // Group 1: two identical outcomes, refused unscoped refutation, third identical outcome still triggers stagnation closure.
    const refusedFixture = fixture({budget});
    await refusedFixture.note('recon', OPEN_QUESTION);
    await prepare(refusedFixture);
    await runTwice(refusedFixture);
    await expect(refusedFixture.note('solver-a', {slot: 'refuted', text: 'unscoped stall escape', premises: assumed})).rejects.toThrow(SCOPE_DENIED);
    expect(refusedFixture.service.audit.filter(r => r.op === 'solver.closure')).toHaveLength(0);
    await refusedFixture.call('solver-a', 'job.run', {argv: [process.execPath, 'a.js']});
    const closures = refusedFixture.service.audit.filter(r => r.op === 'solver.closure');
    expect(closures).toHaveLength(1);
    expect(closures[0]?.detail).toMatchObject({trigger: 'stagnation', streak: 3, threshold: 3, challengeId: 'X', execution: 'ex-solver-a'});
    await refusedFixture.service.stopAll('test');

    // Group 2: independent execution; a scoped refutation resets the streak, so two later identical outcomes stay below threshold.
    const scopedFixture = fixture({budget});
    await scopedFixture.note('recon', OPEN_QUESTION);
    await prepare(scopedFixture);
    await runTwice(scopedFixture);
    await scopedFixture.note('solver-a', {slot: 'refuted', text: 'scoped progress entry', scope: SCOPE, premises: assumed});
    await runTwice(scopedFixture);
    expect(scopedFixture.service.audit.filter(r => r.op === 'solver.closure')).toHaveLength(0);
    await scopedFixture.service.stopAll('test');
  });

  it('T09: a missing scope is refused before the file-laundering warning, which remains for scoped file-only premises', async () => {
    const {service, note, publishFile} = createWorkbookViewFixture(temp);
    const file = await publishFile('recon', 'static');
    const job = {ref: 'synthetic-job-ref', sha256: 'd'.repeat(64), size: 4, source: {kind: 'job', run: 'A', challenge: 'X', sessionID: 'solver-x', execution: 'ex-solver-x', resource: 'r'}};
    const http = {ref: 'synthetic-http-ref', sha256: 'e'.repeat(64), size: 4, source: {kind: 'http', run: 'A', challenge: 'X', sessionID: 'solver-x', execution: 'ex-solver-x', resource: 'r'}};
    const snapshot = (Reflect.get(service, 'publicationSnapshot') as () => unknown[]).bind(service);
    Reflect.set(service, 'publicationSnapshot', () => [...snapshot(), job, http]);

    await expect(note('solver-x', {slot: 'refuted', text: 'file-only exclusion', evidence_refs: [file], premises: tested(file)})).rejects.toThrow(SCOPE_DENIED);
    expect(service.audit.filter(a => a.op === 'workbook.entry')).toHaveLength(0);
    const laundered = await note('solver-x', {slot: 'refuted', text: 'file-only scoped exclusion', scope: SCOPE, evidence_refs: [file], premises: tested(file)});
    expect(laundered.warnings).toEqual([LAUNDERING]);
    for (const ref of [job.ref, http.ref]) {
      const direct = await note('solver-x', {slot: 'refuted', text: `scoped route refuted by ${ref.slice(0, 4)}`, scope: SCOPE, evidence_refs: [ref], premises: tested(ref)});
      expect(direct).toHaveProperty('id');
      expect(direct).not.toHaveProperty('warnings');
    }
    expect(service.audit.filter(a => a.op === 'workbook.entry').map(a => (a.detail as {tested_non_exec?: number}).tested_non_exec)).toEqual([1, 0, 0]);
  });
});

describe('r22 §3.6: stop_and_report open-question reminder', () => {
  const stop = (call: ReturnType<typeof createWorkbookViewFixture>['call'], args: Record<string, unknown> = {}) =>
    withoutStopNotice(call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args}));
  const openQ = (ch: string, ids: number[]) => expect.stringContaining(`${ch}: open questions [${ids.join(',')}]`);

  it('lists open questions of every author until answered or dropped; a Critic review does not clear them; challenges stay separate', async () => {
    const {call, note} = createWorkbookViewFixture(temp);
    const qRecon = await note('recon', OPEN_QUESTION);
    const qSolver = await note('solver-x', {slot: 'questions', text: 'solver question', status: 'open'});
    const qCoord = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question'});
    const qy = await note('recon-y', OPEN_QUESTION);
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([openQ('X', [qRecon.id, qSolver.id, qCoord.id])]);
    expect((await stop(call, {challenge: 'Y'})).warnings).toEqual([openQ('Y', [qy.id])]);
    expect((await stop(call)).warnings).toEqual([openQ('X', [qRecon.id, qSolver.id, qCoord.id]), openQ('Y', [qy.id])]);
    // A Critic review (even one listing the ids) never closes a question.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', reviewed_ids: [qRecon.id, qSolver.id, qCoord.id]});
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([openQ('X', [qRecon.id, qSolver.id, qCoord.id])]);
    const aRecon = await note('recon', {...OPEN_QUESTION, status: 'answered', supersedes: qRecon.id});
    const dSolver = await note('solver-x', {slot: 'questions', text: 'solver question', status: 'dropped', supersedes: qSolver.id});
    const closures = (ids: number[]) => expect.stringContaining(`X: post_critic_question_closures [${ids.join(',')}]`);
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([openQ('X', [qCoord.id]), closures([aRecon.id, dSolver.id])]);
    const aCoord = await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question settled', status: 'answered', supersedes: qCoord.id});
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([closures([aRecon.id, dSolver.id, aCoord.id])]);
    // V18: a later Critic note listing the closures clears them.
    await call('critic', 'progress.note', {stage: 'recovery', route: 'continue', summary: 'synthetic review', challenge: 'X', reviewed_ids: [aRecon.id, dSolver.id, aCoord.id]});
    expect(await stop(call, {challenge: 'X'})).not.toHaveProperty('warnings');
    // Y is untouched by X's closures.
    expect((await stop(call)).warnings).toEqual([openQ('Y', [qy.id])]);
    // skip_review_reason silences it; other routes never get it.
    expect(await stop(call, {skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    expect(await call('root', 'progress.note', {stage: 'solve', route: 'continue', summary: 'go on', challenge: 'Y'})).not.toHaveProperty('warnings');
  });

  it('writes the returned warnings into the progress.note audit detail (and nothing when there are none)', async () => {
    const {service, call, note} = createWorkbookViewFixture(temp);
    const q = await note('recon', OPEN_QUESTION);
    const warned = await stop(call, {challenge: 'X'});
    expect(warned.warnings).toEqual([openQ('X', [q.id])]);
    const notes = service.audit.filter(a => a.op === 'progress.note' && a.allow);
    // The audit keeps the V21 fixed notice after the review warnings the reply showed (the helper only hides it from the reply).
    expect((notes.at(-1)!.detail as {warnings?: string[]}).warnings).toEqual([...warned.warnings!, STOP_AND_REPORT_NOTICE]);
    const quiet = await stop(call, {challenge: 'X', skip_review_reason: 'deadline reached'});
    expect(quiet).not.toHaveProperty('warnings');
    expect((service.audit.filter(a => a.op === 'progress.note' && a.allow).at(-1)!.detail as {warnings?: string[]}).warnings).toEqual([STOP_AND_REPORT_NOTICE]);
  });

  it('an active target_unreachable fact suppresses it for that challenge while a proposed candidate is still reminded', async () => {
    const {service, call, note} = createWorkbookViewFixture(temp);
    const q = await note('recon', OPEN_QUESTION);
    const cand = await note('solver-x', {slot: 'candidate', text: 'synthetic candidate'});
    const qy = await note('recon-y', OPEN_QUESTION);
    expect((await stop(call)).warnings).toEqual([openQ('X', [q.id]), expect.stringContaining(`X: proposed candidates [${cand.id}]`), openQ('Y', [qy.id])]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: proposed candidates [${cand.id}]`), openQ('Y', [qy.id])]);
  });
});

// ---------------------------------------------------------------- V12-3 required_checks bounds

describe('required_checks bounds: plugin schema and host validator', () => {
  const note = { stage: 'recovery', route: 'redirect', summary: 'synthetic' };
  const schema = { safeParse: (required_checks: string[]) => { try { return { success: true, data: (decodeArgs('progress.note', { ...note, required_checks }) as { required_checks: string[] }).required_checks }; } catch { return { success: false, data: undefined }; } } };
  const host = (required_checks: unknown) => validateProgressNote({ stage: 'recovery', route: 'redirect', summary: 'synthetic', required_checks }).required_checks;
  const PAIR = '\u{1F9EA}';
  const ERROR = 'progress required_checks must be at most 3 non-empty checks of at most 160 characters';

  it.each<[string, string[], boolean, string[] | null]>([
    ['160 characters', ['a'.repeat(160)], true, ['a'.repeat(160)]],
    ['161 characters', ['a'.repeat(161)], false, null],
    ['three checks', ['a', 'b', 'c'], true, ['a', 'b', 'c']],
    ['four checks', ['a', 'b', 'c', 'd'], false, null],
    ['an empty check', [''], false, null],
    // The two layers differ on purpose: only the host trims.
    ['only spaces', ['   '], true, null],
    ['160 characters inside spaces', [` ${'a'.repeat(160)} `], false, ['a'.repeat(160)]],
    // Length counts UTF-16 code units, so one astral character counts twice.
    ['80 surrogate pairs', [PAIR.repeat(80)], true, [PAIR.repeat(80)]],
    ['81 surrogate pairs', [PAIR.repeat(81)], false, null]
  ])('%s', (_name, checks, pluginAccepts, hostKeeps) => {
    const parsed = schema.safeParse(checks);
    expect(parsed.success).toBe(pluginAccepts);
    // Accepted text arrives whole: neither layer shortens a check.
    if (pluginAccepts) expect(parsed.data).toEqual(checks);
    if (hostKeeps) expect(host(checks)).toEqual(hostKeeps); else expect(() => host(checks)).toThrow(ERROR);
  });
});

// ---------------------------------------------------------------- MVP-1 redirect card count and disabled engineer

describe('MVP-1 §2.2.5 & §2.2.7: redirect card count & disabled engineer / disabled-recon engineer denial', () => {
  it('checks exact Coordinator questions card count against required_checks.length excluding supersedes', async () => {
    const { dispatch, callTool } = await makeControlFixture(temp, { disabledRoles: PRODUCT_DISABLED_ROLES });
    await dispatch('critic-1', 'recovery-critic');
    await callTool('critic-1', 'progress.note', {
      stage: 'recovery', route: 'redirect', challenge: 'X',
      summary: 'needs two checks', required_checks: ['verify route A', 'verify route B']
    });

    const w0 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(w0.warnings).toEqual([expect.stringContaining('0/2 new Coordinator questions since latest Critic note (count check only)')]);
    expect(w0.warnings[0]).toContain('ctf_recon_note({ challenge, slot: "questions", text })');

    const q1 = await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', text: 'verify route A' });
    const w1 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(w1.warnings).toEqual([expect.stringContaining('1/2 new Coordinator questions')]);

    // Closing/updating an existing card via supersedes does not count as creating a new check card.
    await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', status: 'answered', supersedes: q1.id, text: 'verify route A updated' });
    const wStill1 = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(wStill1.warnings).toEqual([expect.stringContaining('1/2 new Coordinator questions')]);

    await callTool('root', 'recon.note', { challenge: 'X', slot: 'questions', text: 'verify route B' });
    const wOk = await callTool('root', 'progress.note', {
      stage: 'strategy', route: 'redirect', challenge: 'X',
      summary: 'adopt checks', required_checks: ['verify route A', 'verify route B']
    });
    expect(wOk.warnings).toBeUndefined();

    // V4 §2.1: the product configuration disables engineer at the control-layer entry.
    await expect(callTool('root', 'challenge.assign', { role: 'engineer', challenge: 'X' }))
      .rejects.toThrow('denied: dispatch: role disabled. active subagents: domain-solver, verifier, recovery-critic');

    // With engineer explicitly enabled and recon disabled, the engineer denial still omits recon.
    const legacy = await makeControlFixture(temp, { disabledRoles: PRODUCT_DISABLED_ROLES.filter(role => role !== 'engineer') });
    await expect(legacy.callTool('root', 'challenge.assign', { role: 'engineer', challenge: 'X' }))
      .rejects.toThrow('engineer requires an active proposed candidate in the challenge workbook; use domain-solver for investigation');
  });
});

// ---------------------------------------------------------------- V19 B2b: invalidates review closure, stop readiness and replay safety

describe('V19 B2b: invalidates stop blockers, review clearing, restoration and atomicity', () => {
  const EXEC_REQUIRED = 'invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
  let execCounter = 0;
  const execRef = (service: ControlService, challenge = 'X', kind: 'http' | 'job' = 'http') => {
    const ref = `synthetic-${kind}-ref-${challenge}-${++execCounter}`;
    (service as any).outputSources.set(ref, { source: { kind, run: 'A', challenge, sessionID: 'solver-a', execution: 'ex-solver-a', resource: ref }, settled: true, seq: (service as any).seq, bytes: Buffer.from('synthetic'), complete: true });
    return ref;
  };
  const dbState = (store: ExperienceStore) => {
    const row = store.db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS maxId, COALESCE(MAX(sequence),0) AS maxSeq FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number; maxId: number; maxSeq: number };
    return { n: Number(row.n), maxId: Number(row.maxId), maxSeq: Number(row.maxSeq) };
  };
  const telemetry = (service: ControlService) => (Reflect.get(service, 'executionTelemetry') as Map<string, { workbookEntries: number }>).get('ex-solver-a')?.workbookEntries ?? 0;
  const close = async (f: ReturnType<typeof fixture>) => { await f.service.stopAll('test'); f.store.close(); };

  it('T05: legacy same-challenge decision and handoff rows sharing one call_id replay by matching kind; cross-challenge reuse still refuses', async () => {
    const f = fixture();
    const { service, store } = f;
    const insertRaw = (kind: 'decision' | 'handoff', note: Record<string, unknown>) => {
      const sequence = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number }).n);
      const info = store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,call_id,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'completed',1,?,?)`)
        .run(`raw-dual-${kind}`, 'A', 'X', 'recon', 'recon', 'legacy-dual', sequence, kind, JSON.stringify(note), Date.now(), Date.now());
      return { id: Number(info.lastInsertRowid), sequence };
    };
    const decision = insertRaw('decision', { kind: 'decision', related_ids: [], evidence_refs: [], slot: 'facts', text: 'legacy dual decision' });
    const handoff = insertRaw('handoff', { kind: 'handoff', related_ids: [], evidence_refs: [], observation: 'legacy dual handoff' });
    const rowCount = () => Number((store.db.prepare('SELECT COUNT(*) AS n FROM recon_turns').get() as { n: number }).n);
    const wbCount = () => service.audit.filter(a => a.op === 'workbook.entry').length;
    const rowsBefore = rowCount(), wbBefore = wbCount();
    const decisionReplay = await service.handle('recon', 'tool.execute', { tool: 'recon.note', callID: 'legacy-dual', messageID: 'ld-d', args: { slot: 'facts', text: 'legacy dual decision' } }) as any;
    expect(decisionReplay).toMatchObject({ id: decision.id, sequence: decision.sequence });
    const handoffReplay = await service.handle('recon', 'tool.execute', { tool: 'recon.note', callID: 'legacy-dual', messageID: 'ld-h', args: { kind: 'handoff', observation: 'legacy dual handoff' } }) as any;
    expect(handoffReplay).toMatchObject({ id: handoff.id, sequence: handoff.sequence });
    // Legacy handoff replay across different argument shapes keeps returning the original row.
    const handoffDifferent = await service.handle('recon', 'tool.execute', { tool: 'recon.note', callID: 'legacy-dual', messageID: 'ld-h2', args: { kind: 'handoff', observation: 'different legacy handoff' } }) as any;
    expect(handoffDifferent).toMatchObject({ id: handoff.id, sequence: handoff.sequence });
    expect({ rows: rowCount(), wb: wbCount() }).toEqual({ rows: rowsBefore, wb: wbBefore });
    expect(() => store.note({ run: 'A', challenge: 'Y', session: 'recon', call: 'legacy-dual' }, { slot: 'facts', text: 'legacy dual decision' }, () => true))
      .toThrow('recon.note call_id was already used in a different challenge');
    expect({ rows: rowCount(), wb: wbCount() }).toEqual({ rows: rowsBefore, wb: wbBefore });
    await close(f);
  });

  it('T05: refused invalidates writes, replay conflicts and missing call_ids leave zero side effects and consume no sequence', async () => {
    const f = fixture();
    const { service, store, note, call } = f;
    const httpRef = execRef(service);
    const R = await note('solver-a', refutation('valid refutation target', [httpRef]));
    const R2 = await note('solver-a', refutation('superseded refutation target', [httpRef]));
    const R2sup = await note('solver-a', { ...refutation('superseding refutation target', [httpRef]), supersedes: R2.id });
    const now = Date.now();
    const resetSpy = vi.spyOn(Object.getPrototypeOf(service), 'resetSolverStreak');
    const before = { db: dbState(store), wb: service.audit.filter(a => a.op === 'workbook.entry').length, telemetry: telemetry(service), readiness: service.stopReadiness('X', now), audit: service.audit.length, resets: resetSpy.mock.calls.length };
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ slot: 'facts', text: 'bad target fact', evidence_refs: [httpRef], invalidates: [999999] }, 'is not a workbook entry of this challenge'],
      [{ slot: 'facts', text: 'duplicate target fact', evidence_refs: [httpRef], invalidates: [R.id, R.id] }, 'invalidates must not contain duplicate entry ids'],
      [{ slot: 'facts', text: 'missing exec fact', invalidates: [R.id] }, EXEC_REQUIRED],
      [{ slot: 'facts', text: 'superseded target fact', evidence_refs: [httpRef], invalidates: [R2.id] }, `is already superseded; active entry is ${R2sup.id}`],
    ];
    for (const [args, message] of refusals) {
      const auditBefore = service.audit.length;
      await expect(note('solver-a', args), message).rejects.toThrow(message);
      const added = service.audit.slice(auditBefore);
      expect(added, message).toHaveLength(1);
      expect(added[0]).toMatchObject({ op: 'tool.execute', allow: false, sessionID: 'solver-a' });
      expect(added[0]?.reason).toContain(message);
    }
    expect(dbState(store)).toEqual(before.db);
    expect(service.audit.filter(a => a.op === 'workbook.entry').length).toBe(before.wb);
    expect(telemetry(service)).toBe(before.telemetry);
    expect(service.stopReadiness('X', now)).toEqual(before.readiness);
    expect(resetSpy.mock.calls.length).toBe(before.resets);
    const next = await note('solver-a', { slot: 'facts', text: 'post refusal fact' });
    expect(next.sequence).toBe(before.db.maxSeq + 1);
    expect(next.id).toBe(before.db.maxId + 1);
    expect(resetSpy.mock.calls.length).toBe(before.resets + 1);
    expect(telemetry(service)).toBe(before.telemetry + 1);

    // Same call_id identical request is an idempotent replay; conflicts (remove/change/self) refuse with zero side effects.
    const replayArgs = { slot: 'facts', text: 'replay fact', evidence_refs: [httpRef], invalidates: [R.id] };
    const first = await service.handle('solver-a', 'tool.execute', { tool: 'recon.note', callID: 'replay-inv', messageID: 'rp-1', args: replayArgs }) as any;
    const afterFirst = { db: dbState(store), wb: service.audit.filter(a => a.op === 'workbook.entry').length, telemetry: telemetry(service), readiness: service.stopReadiness('X', now), resets: resetSpy.mock.calls.length };
    const replay = await service.handle('solver-a', 'tool.execute', { tool: 'recon.note', callID: 'replay-inv', messageID: 'rp-2', args: replayArgs }) as any;
    expect(replay).toMatchObject({ id: first.id, sequence: first.sequence });
    expect(replay).not.toHaveProperty('replayed');
    expect({ db: dbState(store), wb: service.audit.filter(a => a.op === 'workbook.entry').length, telemetry: telemetry(service), readiness: service.stopReadiness('X', now), resets: resetSpy.mock.calls.length }).toEqual(afterFirst);
    for (const [badArgs, message] of [
      [{ slot: 'facts', text: 'replay fact', evidence_refs: [httpRef] }, 'recon.note call_id was already used with different arguments'],
      [{ ...replayArgs, invalidates: [R2.id] }, 'recon.note call_id was already used with different arguments'],
      [{ ...replayArgs, invalidates: [first.id] }, 'invalidates cannot target itself'],
    ] as Array<[Record<string, unknown>, string]>) {
      await expect(service.handle('solver-a', 'tool.execute', { tool: 'recon.note', callID: 'replay-inv', messageID: 'rp-bad', args: badArgs }), message).rejects.toThrow(message);
    }
    expect({ db: dbState(store), wb: service.audit.filter(a => a.op === 'workbook.entry').length, telemetry: telemetry(service), readiness: service.stopReadiness('X', now), resets: resetSpy.mock.calls.length }).toEqual({ db: afterFirst.db, wb: afterFirst.wb, telemetry: afterFirst.telemetry, readiness: afterFirst.readiness, resets: afterFirst.resets });
    // A blank or missing call_id is refused before any row is written.
    const rowsBeforeBlank = dbState(store).n;
    for (const callId of [undefined, '   ']) {
      const scope = { run: 'A', challenge: 'X', session: 'solver-a', ...(callId === undefined ? {} : { call: callId }) };
      expect(() => store.note(scope, { slot: 'facts', text: 'blank call fact', evidence_refs: [httpRef], invalidates: [R.id] }, () => true, { isExecEvidence: () => true })).toThrow('invalidates writes require a non-empty call_id');
    }
    expect(dbState(store).n).toBe(rowsBeforeBlank);
    const seqBefore = dbState(store).maxSeq;
    const last = await note('solver-a', { slot: 'facts', text: 'sequence continuity after replay' });
    expect(last.sequence).toBe(seqBefore + 1);
    // Missing/blank call_id is only refused for new invalidates writes; ordinary notes still insert and return their own row.
    const plainScope = { run: 'A', challenge: 'X', session: 'solver-a' };
    const plainOne = store.note(plainScope, { slot: 'facts', text: 'no call one' }, () => true) as { sequence: number };
    const plainTwo = store.note({ ...plainScope, call: '   ' }, { slot: 'facts', text: 'blank call two' }, () => true) as { sequence: number };
    expect(plainTwo.sequence).toBe(plainOne.sequence + 1);
    void call;
    await close(f);
  });

  it('T07: a model-written invalidates does not clear unreviewed_refutations, warnings or decisionFacts', async () => {
    {
      const f = fixture();
      const { service, store, note } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route refuted before any critic', [httpRef]));
      const F = await note('solver-a', { slot: 'facts', text: 'exec fact before any critic', evidence_refs: [httpRef], invalidates: [R.id] });
      const readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      const provenance = (service as any).auditProvenance('A', 'X', store.allRecords('A', 'X'));
      expect(provenance.unreviewedRefutations).toContain(R.id);
      expect(provenance.allUnreviewedRefutations).toContain(R.id);
      const facts = (service as any).decisionFacts((service as any).executions.get('ex-solver-a'));
      expect(typeof facts.unreviewedRefutations).toBe('number');
      expect(facts.unreviewedRefutations).toBe(1);
      const warned = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X' });
      expect(warned.warnings.join('\n')).toContain(`unreviewed_refutations [${R.id}]`);
      expect(F).toHaveProperty('id');
      await close(f);
    }
    {
      const f = fixture();
      const { service, store, note, criticNote } = f;
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'triage', reviewed_ids: [] });
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route refuted after triage', [httpRef]));
      const F = await note('solver-a', { slot: 'facts', text: 'exec fact after triage', evidence_refs: [httpRef], invalidates: [R.id] });
      const readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.blockers.post_critic_entries).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.ids.post_critic_entries).toEqual([F.id]);
      await close(f);
    }
    {
      const f = fixture();
      const { service, note, criticNote } = f;
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'triage', reviewed_ids: [] });
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route refuted with unrelated review', [httpRef]));
      const F = await note('solver-a', { slot: 'facts', text: 'exec fact with unrelated review', evidence_refs: [httpRef], invalidates: [R.id] });
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [99999] });
      const readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.blockers.post_critic_entries).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.ids.post_critic_entries).toEqual([F.id]);
      await close(f);
    }
    {
      // SQLite relation with a missing workbook.entry audit source fails closed: R stays unreviewed even after a Critic review of R.
      const f = fixture();
      const { service, store, note, criticNote } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route with unaudited source', [httpRef]));
      const seq = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number }).n);
      store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
        .run(`raw-${seq}`, 'A', 'X', 'raw-solver', 'domain-solver', seq, JSON.stringify({ slot: 'facts', text: 'unaudited source', invalidates: [R.id] }), Date.now(), Date.now());
      const sourceId = Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as { id: number }).id);
      let readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      const { payload } = await view(service, 'critic');
      expect(section(payload, 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: false, invalidated_by: [sourceId] });
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      await close(f);
    }
  });

  it('T08: reviewing the source, both ids or a legacy note clears the blocker; reviewing only R still leaves a post-Critic F pending', async () => {
    const fresh = async (tag: string) => {
      const f = fixture();
      const httpRef = execRef(f.service);
      const R = await f.note('solver-a', refutation(`route refuted ${tag}`, [httpRef]));
      const F = await f.note('solver-a', { slot: 'facts', text: `exec fact ${tag}`, evidence_refs: [httpRef], invalidates: [R.id] });
      return { ...f, httpRef, R, F };
    };
    for (const variant of ['source', 'both', 'legacy'] as const) {
      const f = await fresh(variant);
      const reviewArgs = variant === 'source' ? { review_mode: 'stop_review', reviewed_ids: [f.F.id] }
        : variant === 'both' ? { review_mode: 'stop_review', reviewed_ids: [f.R.id, f.F.id] }
        : {};
      await f.criticNote({ route: 'continue', challenge: 'X', ...reviewArgs });
      const readiness = f.service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations, variant).toBe(0);
      expect(readiness.blockers.post_critic_entries, variant).toBe(0);
      expect((f.service as any).auditProvenance('A', 'X', f.store.allRecords('A', 'X')).unreviewedRefutations).toEqual([]);
      const { payload } = await view(f.service, 'critic');
      expect(section(payload, 'X').invalidated_refutations.find((e: any) => e.id === f.R.id), variant).toMatchObject({ reviewed: true });
      await close(f);
    }
    {
      const f = await fresh('only-R');
      await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'triage', reviewed_ids: [] });
      const F = await f.note('solver-a', { slot: 'facts', text: 'late exec fact', evidence_refs: [f.httpRef], invalidates: [f.R.id] });
      await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [f.R.id] });
      const readiness = f.service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(0);
      expect(readiness.blockers.post_critic_entries).toBe(1);
      expect(readiness.ids.post_critic_entries).toEqual([F.id]);
      await close(f);
    }
    {
      const f = fixture();
      const httpRef = execRef(f.service);
      const R = await f.note('solver-a', refutation('route reviewed before any source', [httpRef]));
      await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
      expect(f.service.stopReadiness('X').blockers.unreviewed_refutations).toBe(0);
      const F = await f.note('solver-a', { slot: 'facts', text: 'post review exec fact', evidence_refs: [httpRef], invalidates: [R.id] });
      const readiness = f.service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.blockers.post_critic_entries).toBe(1);
      expect(readiness.ids.post_critic_entries).toEqual([F.id]);
      const { payload } = await view(f.service, 'critic');
      expect(section(payload, 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: false });
      await f.criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [F.id] });
      const cleared = f.service.stopReadiness('X');
      expect(cleared.blockers.unreviewed_refutations).toBe(0);
      expect(cleared.blockers.post_critic_entries).toBe(0);
      const after = await view(f.service, 'critic');
      expect(section(after.payload, 'X').invalidated_refutations.find((e: any) => e.id === R.id)).toMatchObject({ reviewed: true });
      await close(f);
    }
  });

  it('T09: restoring a refutation after its last source is superseded requires a new review; partial source retirement reopens it too', async () => {
    for (const variant of ['legacy', 'source', 'both'] as const) {
      const f = fixture();
      const { service, note, criticNote } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation(`restored route ${variant}`, [httpRef]));
      const F = await note('solver-a', { slot: 'facts', text: `source fact ${variant}`, evidence_refs: [httpRef], invalidates: [R.id] });
      const reviewArgs = variant === 'source' ? { review_mode: 'stop_review', reviewed_ids: [F.id] }
        : variant === 'both' ? { review_mode: 'stop_review', reviewed_ids: [R.id, F.id] }
        : {};
      await criticNote({ route: 'continue', challenge: 'X', ...reviewArgs });
      expect(service.stopReadiness('X').blockers.unreviewed_refutations).toBe(0);
      const retire = await note('solver-a', { slot: 'facts', text: `retire source ${variant}`, evidence_refs: [httpRef], supersedes: F.id });
      const readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations, variant).toBe(1);
      expect(readiness.ids.unreviewed_refutations, variant).toEqual([R.id]);
      const { payload } = await view(service, 'critic');
      const kx = section(payload, 'X');
      expect(kx.slots.refuted.find((e: any) => e.id === R.id), variant).toBeDefined();
      expect(kx, variant).not.toHaveProperty('invalidated_refutations');
      expect(kx.unreviewed_refutations, variant).toContain(R.id);
      const root = await view(service, 'root');
      expect(section(root.payload, 'X').slots.refuted.find((e: any) => e.id === R.id), variant).toBeDefined();
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id, retire.id] });
      const cleared = service.stopReadiness('X');
      expect(cleared.blockers.unreviewed_refutations, variant).toBe(0);
      expect(cleared.blockers.post_critic_entries, variant).toBe(0);
      await close(f);
    }
    {
      const f = fixture();
      const { service, note, criticNote } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('partial source route', [httpRef]));
      const F1 = await note('solver-a', { slot: 'facts', text: 'source one', evidence_refs: [httpRef], invalidates: [R.id] });
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [F1.id] });
      const F2 = await note('solver-a', { slot: 'facts', text: 'source two', evidence_refs: [httpRef], invalidates: [R.id] });
      // F1 still covers R while F2 is only pending post-Critic.
      let readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(0);
      expect(readiness.ids.post_critic_entries).toEqual([F2.id]);
      const retire = await note('solver-a', { slot: 'facts', text: 'retire source one', evidence_refs: [httpRef], supersedes: F1.id });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.blockers.post_critic_entries).toBe(2);
      expect(readiness.ids.post_critic_entries).toEqual(expect.arrayContaining([F2.id, retire.id]));
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [F2.id, retire.id] });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(0);
      expect(readiness.blockers.post_critic_entries).toBe(0);
      await close(f);
    }
  });

  it('T05: Coordinator same-challenge replay is idempotent, cross-challenge reuse refuses with zero side effects and sequence stays continuous', async () => {
    const f = fixture();
    const { service, store } = f;
    const dbCount = (challenge: string) => Number((store.db.prepare('SELECT COUNT(*) AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', challenge) as { n: number }).n);
    const wbCount = () => service.audit.filter(a => a.op === 'workbook.entry').length;
    const coord = (callID: string, args: Record<string, unknown>) => service.handle('root', 'tool.execute', { tool: 'recon.note', callID, messageID: `coord-${callID}`, args }) as Promise<any>;
    const argsX = { challenge: 'X', slot: 'questions', text: 'coordinator replay question' };
    const first = await coord('coord-replay', argsX);
    expect(first).toMatchObject({ id: expect.any(Number), sequence: 1 });
    const before = { x: dbCount('X'), y: dbCount('Y'), wb: wbCount() };
    const replay = await coord('coord-replay', argsX);
    expect(replay).toMatchObject({ id: first.id, sequence: first.sequence });
    expect(replay).not.toHaveProperty('replayed');
    expect({ x: dbCount('X'), y: dbCount('Y'), wb: wbCount() }).toEqual(before);

    const auditBefore = service.audit.length;
    await expect(coord('coord-replay', { ...argsX, challenge: 'Y' })).rejects.toThrow('recon.note call_id was already used in a different challenge');
    const added = service.audit.slice(auditBefore);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ op: 'tool.execute', allow: false, sessionID: 'root' });
    expect(added[0]?.reason).toContain('recon.note call_id was already used in a different challenge');
    expect({ x: dbCount('X'), y: dbCount('Y'), wb: wbCount() }).toEqual(before);

    const nextY = await coord('coord-next-y', { challenge: 'Y', slot: 'questions', text: 'next question on Y' });
    expect(nextY.sequence).toBe(1);
    const nextX = await coord('coord-next-x', { challenge: 'X', slot: 'questions', text: 'next question on X' });
    expect(nextX.sequence).toBe(first.sequence + 1);
    expect(wbCount()).toBe(before.wb + 2);
    await close(f);
  });

  it('T09: an unaudited source retired by an audited or unaudited replacement keeps the refutation unreviewed until a post-retirement review', async () => {
    {
      const f = fixture();
      const { service, store, note, criticNote } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route with unaudited source retired by audit', [httpRef]));
      const insertRaw = (noteObj: Record<string, unknown>) => {
        const seq = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number }).n);
        store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
          .run(`raw-${seq}`, 'A', 'X', 'raw-solver', 'domain-solver', seq, JSON.stringify(noteObj), Date.now(), Date.now());
        return Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as { id: number }).id);
      };
      const sourceId = insertRaw({ slot: 'facts', text: 'unaudited source', invalidates: [R.id] });
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
      let readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      const F2 = await note('solver-a', { slot: 'facts', text: 'audited replacement', evidence_refs: [httpRef], supersedes: sourceId });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.blockers.post_critic_entries).toBe(1);
      expect(readiness.ids.post_critic_entries).toEqual([F2.id]);
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [F2.id] });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect(readiness.blockers.post_critic_entries).toBe(0);
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
      readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(0);
      expect(readiness.blockers.post_critic_entries).toBe(0);
      await close(f);
    }
    {
      const f = fixture();
      const { service, store, note, criticNote } = f;
      const httpRef = execRef(service);
      const R = await note('solver-a', refutation('route with unaudited source retired unaudited', [httpRef]));
      const insertRaw = (noteObj: Record<string, unknown>) => {
        const seq = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number }).n);
        store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
          .run(`raw-${seq}`, 'A', 'X', 'raw-solver', 'domain-solver', seq, JSON.stringify(noteObj), Date.now(), Date.now());
        return Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as { id: number }).id);
      };
      const sourceId = insertRaw({ slot: 'facts', text: 'unaudited source', invalidates: [R.id] });
      insertRaw({ slot: 'facts', text: 'unaudited replacement', supersedes: sourceId });
      await criticNote({ route: 'continue', challenge: 'X', review_mode: 'stop_review', reviewed_ids: [R.id] });
      const readiness = service.stopReadiness('X');
      expect(readiness.blockers.unreviewed_refutations).toBe(1);
      expect(readiness.ids.unreviewed_refutations).toEqual([R.id]);
      expect((service as any).auditProvenance('A', 'X', store.allRecords('A', 'X')).unreviewedRefutations).toContain(R.id);
      await close(f);
    }
  });
});
