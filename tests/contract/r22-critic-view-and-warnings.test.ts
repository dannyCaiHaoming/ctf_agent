import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {coordinatorView, coordinatorBase, coordinatorDelta, CRITIC_MAX_CHARS, CRITIC_LINE, CRITIC_CLOSED_QUESTION_LINE, COORDINATOR_MAX_CHARS} from '../../apps/launcher/src/workbook.js';
import {WORKBOOK_SLOTS} from '../../apps/launcher/src/experience-store.js';

// Role-review design §2.2 and §3.6 (r22): the Recovery Critic view budget and short rows, entry-level delta rebuild, and two
// non-blocking reminders (a refutation without scope, open questions at stop_and_report). Synthetic data only; mechanical checks.
const LAUNDERING = 'tested premises cite only file-sourced artifacts; publish execution output directly via artifact.publish(source="job"|"http") rather than copying output into work/';
const NO_SCOPE = 'refuted entry omits scope; state the exact tested scope, layer, or filter criteria so later reviews do not over-generalize';
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const ROLES: Record<string, [string, string]> = {recon: ['recon', 'X'], 'solver-x': ['domain-solver', 'X'], 'recon-y': ['recon', 'Y'], 'solver-y': ['domain-solver', 'Y']};
const HOST = {submission: null, packages: [], completions: [], executions: {}};
const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const c of cleanups.splice(0).reverse()) await c(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'r22-')), materials = join(root, 'workspace/X/materials');
  cleanups.push(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3},
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const [id, [role, challenge]] of Object.entries(ROLES)) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: challenge});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: challenge, delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
  let n = 0;
  const call = (session: string, tool: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool, callID: `c${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  const note = (session: string, args: Record<string, unknown>) => call(session, 'recon.note', args);
  const publishFile = async (session: string, name: string) => {
    await call(session, 'workspace.write', {path: `work/${name}.txt`, content: `synthetic observation ${name}`});
    return (await call(session, 'artifact.publish', {source: 'file', path: `work/${name}.txt`})).ref as string;
  };
  const close = async (session: string, text: string, i: number) => {
    const q = await note(session, {slot: 'questions', text: `question to close ${i}`});
    return (await note(session, {slot: 'questions', text, status: i % 2 ? 'answered' : 'dropped', supersedes: q.id})).id as number;
  };
  const views = (role: 'coordinator' | 'recovery-critic', ids = ['X', 'Y'], maxChars?: number) =>
    coordinatorView(ids.map(id => ({id, rows: store.allRecords('A', id), host: HOST as never})).filter(c => c.rows.length), 30, (t: string) => t, maxChars, role);
  return {store, service, call, note, publishFile, close, views};
}
const tested = (ref: string, i = 0) => [{statement: `tested premise ${i} `.padEnd(60, 'p'), status: 'tested', refs: [ref]}];
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const cp = (s: string) => Array.from(s).length;
/** Rebuilds a Coordinator/Critic view from a visible base and an entry-level delta, normalized for comparison (slot lists ordered by id). */
function rebuild(base: any, delta: any) {
  const removed = new Set<number>(delta.removed), headers = new Map<string, any>((delta.challenges ?? []).map((h: any) => [h.challenge, h]));
  const gone = new Set<string>(delta.removed_challenges ?? []);
  const names = [...base.challenges.map((c: any) => c.challenge), ...[...headers.keys()].filter(k => !base.challenges.some((c: any) => c.challenge === k))].filter(k => !gone.has(k));
  const challenges = names.map(name => {
    const old = base.challenges.find((c: any) => c.challenge === name) ?? {challenge: name};
    const {slots: oldSlots, ...oldHeader} = old;
    const header = headers.get(name) ?? oldHeader;
    if (header.collapsed) return header;
    const slots = Object.fromEntries(WORKBOOK_SLOTS.map(slot => {
      const kept = (oldSlots?.[slot] ?? []).filter((e: any) => !removed.has(e.id));
      for (const {challenge, slot: s, ...e} of delta.upserted) if (challenge === name && s === slot) { const i = kept.findIndex((k: any) => k.id === e.id); if (i >= 0) kept[i] = e; else kept.push(e); }
      return [slot, kept];
    }));
    return {...header, slots};
  });
  return normalize({remaining_min: 'remaining_min' in delta ? delta.remaining_min : base.remaining_min, challenges, coverage: delta.coverage ?? base.coverage});
}
const normalize = (v: any) => ({remaining_min: v.remaining_min, coverage: v.coverage,
  challenges: v.challenges.map((c: any) => c.slots ? {...c, slots: Object.fromEntries(Object.entries(c.slots).map(([k, l]: [string, any]) => [k, [...l].sort((a, b) => a.id - b.id)]))} : c)});

describe('r22 §2.2: Critic view budget', () => {
  it('a single challenge within the slot caps needs no short row: 14 facts of 280, 3 scoped refutations and 6 closures of 180 stay whole', async () => {
    const {note, publishFile, close, views} = fixture();
    expect([CRITIC_MAX_CHARS, CRITIC_LINE, CRITIC_CLOSED_QUESTION_LINE, COORDINATOR_MAX_CHARS]).toEqual([12000, 300, 200, 8000]);
    await note('recon', OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    const facts: Array<[number, string]> = [];
    for (let i = 0; i < 14; i++) { const text = `fact ${i} `.padEnd(280, 'f'); facts.push([(await note('recon', {slot: 'facts', text, evidence_refs: [ref]})).id, text]); }
    const refuted: number[] = [];
    for (let i = 0; i < 3; i++) refuted.push((await note('solver-x', {slot: 'refuted', text: `route ${i} `.padEnd(160, 'r'), scope: `tested layer ${i} `.padEnd(120, 's'), evidence_refs: [ref], premises: tested(ref, i)})).id);
    const closures: Array<[number, string]> = [];
    for (let i = 0; i < 6; i++) { const text = `closure ${i} `.padEnd(180, 'c'); closures.push([await close('recon', text, i), text]); }

    const p = views('recovery-critic', ['X']) as any, x = p.view.challenges[0];
    console.log(`[single-challenge within caps] critic workbook chars=${p.chars} (short=${p.view.coverage.short_ids.length} omitted=${p.view.coverage.omitted_ids.length} truncated=${p.view.coverage.truncated_ids.length})`);
    expect(p.chars).toBeLessThanOrEqual(12000);
    expect(p.view.coverage.max_chars).toBe(12000);
    expect(p.view.coverage.short_ids).toEqual([]);
    expect(p.view.coverage.truncated_ids).toEqual([]);
    expect(p.view.coverage.omitted_ids).toEqual([]);
    for (const [id, text] of facts) expect(x.slots.facts.find((e: any) => e.id === id).text).toBe(text);
    for (const id of refuted) expect(x.slots.refuted.find((e: any) => e.id === id)).toMatchObject({scope: expect.any(String), tested_premises: [expect.objectContaining({statement: expect.any(String)})]});
    expect(x.closed_questions.map((q: any) => [q.id, q.text])).toEqual(closures);
    // The Coordinator keeps its own budget and line on the same rows.
    const c = views('coordinator', ['X']) as any;
    expect(c.view.coverage.max_chars).toBe(8000);
    expect(c.chars).toBeLessThanOrEqual(8000);
    for (const [id] of facts) expect(cp(c.view.challenges[0].slots.facts.find((e: any) => e.id === id).text)).toBe(120);
  });

  it('an explicit maxChars still wins over the role default', async () => {
    const {note, views} = fixture();
    await note('recon', OPEN_QUESTION);
    for (let i = 0; i < 6; i++) await note('recon', {slot: 'facts', text: `fact ${i} `.padEnd(280, 'f')});
    const p = views('recovery-critic', ['X'], 1500) as any;
    expect(p.view.coverage.max_chars).toBe(1500);
    expect(p.chars).toBeLessThanOrEqual(1500);
    expect(p.view.coverage.short_ids.length).toBeGreaterThan(0);
  });

  it('Critic short rows keep an 80-code-point one-line prefix, truncated, has_test and scope_truncated; a candidate never carries text in full rows, short rows or deltas', async () => {
    const {note, publishFile, views} = fixture();
    const original = new Map<number, string>();
    const put = async (session: string, args: Record<string, any>) => { const r = await note(session, args); original.set(r.id, args.text); return r.id as number; };
    await put('recon', OPEN_QUESTION);
    const ref = await publishFile('recon', 'probe');
    // Line separators in the oldest fact: short rows are one line.
    await put('recon', {slot: 'facts', text: 'first line of a fact\nsecond line third line '.padEnd(200, 'f'), scope: 'tested layer of the first fact', evidence_refs: [ref]});
    for (let i = 0; i < 21; i++) await put('recon', {slot: 'facts', text: `fact ${i} `.padEnd(280, 'f'), scope: `layer ${i} `.padEnd(140, 's'), evidence_refs: [ref]});
    for (let i = 0; i < 22; i++) await put('solver-x', {slot: 'refuted', text: `route ${i} `.padEnd(200, 'r'), scope: `filter ${i} `.padEnd(140, 's'), evidence_refs: [ref], premises: tested(ref, i)});
    for (let i = 0; i < 10; i++) await put('solver-x', {slot: 'hypotheses', status: 'open', text: `hypothesis ${i} `.padEnd(200, 'h'), test: `if true see A${i}; if false see B${i}`, evidence_refs: [ref]});
    const CANDIDATE = 'synthetic candidate body that must never be presented';
    const candidates: number[] = [];
    for (let i = 0; i < 4; i++) candidates.push(await put('solver-x', {slot: 'candidate', text: `${CANDIDATE} ${i}`, evidence_refs: [ref]}));

    const p = views('recovery-critic', ['X']) as any, x = p.view.challenges[0], short = new Set<number>(p.view.coverage.short_ids);
    console.log(`[critic short rows] critic workbook chars=${p.chars} (short=${short.size} omitted=${p.view.coverage.omitted_ids.length})`);
    expect(p.chars).toBeLessThanOrEqual(12000);
    expect(p.view.coverage).not.toHaveProperty('capacity_shortfall');
    // The slot caps alone (facts 20, refuted 20, hypotheses 8, candidate 3) put the oldest entries of each slot in short rows.
    expect(short.has(candidates[0]!)).toBe(true);
    const checked = {facts: 0, refuted: 0, hypotheses: 0};
    for (const [slot, list] of Object.entries(x.slots) as [string, any[]][]) for (const e of list) {
      if (slot === 'candidate') { expect(e).not.toHaveProperty('text'); expect(e).not.toHaveProperty('truncated'); continue; }
      if (!short.has(e.id)) continue;
      checked[slot as keyof typeof checked]++;
      const one = original.get(e.id)!.replace(/[\r\n\u2028\u2029]/g, '');
      expect(e.truncated).toBe(true);
      expect(cp(e.text)).toBeLessThanOrEqual(80);
      expect(e.text).toBe(cp(one) > 80 ? Array.from(one).slice(0, 79).join('') + '…' : one);
      expect(e).not.toHaveProperty('scope');
      expect(e).not.toHaveProperty('tested_premises');
      expect(e).not.toHaveProperty('test');
      if (slot === 'facts' || slot === 'refuted') expect(e.scope_truncated).toBe(true);
      if (slot === 'hypotheses') expect(e.has_test).toBe(true);
    }
    expect(checked.facts).toBeGreaterThan(0);
    expect(checked.refuted).toBeGreaterThan(0);
    expect(checked.hypotheses).toBeGreaterThan(0);
    expect(JSON.stringify(p.view)).not.toContain(CANDIDATE);
    // The Coordinator short rows stay text-free.
    const c = views('coordinator', ['X']) as any, cShort = new Set<number>(c.view.coverage.short_ids);
    for (const list of Object.values(c.view.challenges[0].slots) as any[][]) for (const e of list) if (cShort.has(e.id)) { expect(e).not.toHaveProperty('text'); expect(e).not.toHaveProperty('truncated'); }

    // Delta: a new candidate pushes another one into a short row; no upserted candidate carries text.
    const base = coordinatorBase(p.view, hash);
    candidates.push(await put('solver-x', {slot: 'candidate', text: `${CANDIDATE} late`, evidence_refs: [ref]}));
    const next = views('recovery-critic', ['X']) as any;
    const delta = coordinatorDelta(next.view, coordinatorBase(next.view, hash), base)!;
    const upCandidates = delta.upserted.filter((e: any) => e.slot === 'candidate');
    expect(upCandidates.map((e: any) => e.id)).toContain(candidates.at(-1));
    expect(next.view.coverage.short_ids).toEqual(expect.arrayContaining(candidates.slice(0, 2)));
    for (const e of upCandidates) expect(e).not.toHaveProperty('text');
    expect(JSON.stringify(delta)).not.toContain(CANDIDATE);
  });
});

describe('r22 §2.2: entry-level delta rebuild', () => {
  it('full-to-short replacement, a closed_questions header change and a challenge collapse rebuild the latest full Critic view; no stale scope or tested_premises remain', async () => {
    const {note, publishFile, close, views} = fixture();
    await note('recon', OPEN_QUESTION);
    const refX = await publishFile('recon', 'x-probe');
    const xf = await note('recon', {slot: 'facts', text: 'fact on X with a scope', scope: 'tested layer on X', evidence_refs: [refX]});
    await note('solver-x', {slot: 'refuted', text: 'route on X', scope: 'filter on X', evidence_refs: [refX], premises: tested(refX)});
    await close('recon', 'first closure on X', 0);
    await note('recon-y', OPEN_QUESTION);
    const refY = await publishFile('recon-y', 'y-probe');
    const yr = await note('solver-y', {slot: 'refuted', text: 'oldest route on Y', scope: 'filter on Y', evidence_refs: [refY], premises: tested(refY)});
    const v0 = views('recovery-critic') as any;
    const yRow0 = v0.view.challenges.find((c: any) => c.challenge === 'Y').slots.refuted.find((e: any) => e.id === yr.id);
    expect(yRow0).toMatchObject({scope: 'filter on Y', tested_premises: expect.any(Array)});
    const b0 = coordinatorBase(v0.view, hash);

    // Step 1: twenty more refutations on Y push the oldest into a short row; a new closure changes X's header.
    for (let i = 0; i < 20; i++) await note('solver-y', {slot: 'refuted', text: `route ${i} on Y`, scope: `filter ${i} on Y`, evidence_refs: [refY], premises: tested(refY, i)});
    await close('recon', 'second closure on X', 1);
    const v1 = views('recovery-critic') as any, b1 = coordinatorBase(v1.view, hash);
    expect(v1.view.coverage.short_ids).toContain(yr.id);
    const d1 = coordinatorDelta(v1.view, b1, b0)!;
    const up = d1.upserted.find((e: any) => e.id === yr.id);
    expect(up).toMatchObject({challenge: 'Y', slot: 'refuted', truncated: true, scope_truncated: true});
    expect(up).not.toHaveProperty('scope');
    expect(up).not.toHaveProperty('tested_premises');
    expect(up).not.toHaveProperty('ref_kinds');
    expect(d1.challenges?.find((h: any) => h.challenge === 'X')?.closed_questions?.map((q: any) => q.text)).toEqual(['first closure on X', 'second closure on X']);
    expect(rebuild(v0.view, d1)).toEqual(normalize(v1.view));

    // Step 2: Y keeps growing until the older challenge X collapses: its expanded slot ids leave through removed.
    const xIds = Object.values(v1.view.challenges.find((c: any) => c.challenge === 'X').slots).flat().map((e: any) => e.id);
    expect(xIds).toContain(xf.id);
    let v2: any;
    for (let batch = 0; batch < 20; batch++) {
      for (let i = 0; i < 8; i++) await note('recon-y', {slot: 'facts', text: `fact ${batch}.${i} on Y `.padEnd(280, 'f'), scope: `layer ${batch}.${i} `.padEnd(140, 's'), evidence_refs: [refY]});
      v2 = views('recovery-critic');
      if (v2.view.coverage.collapsed.includes('X')) break;
    }
    console.log(`[delta collapse] critic workbook chars=${v2.chars} (collapsed=[${v2.view.coverage.collapsed}] short=${v2.view.coverage.short_ids.length} omitted=${v2.view.coverage.omitted_ids.length})`);
    expect(v2.view.coverage.collapsed).toEqual(['X']);
    expect(v2.chars).toBeLessThanOrEqual(12000);
    expect(v2.view.coverage).not.toHaveProperty('capacity_shortfall');
    const d2 = coordinatorDelta(v2.view, coordinatorBase(v2.view, hash), b1)!;
    for (const id of xIds) expect(d2.removed).toContain(id);
    expect(d2.challenges?.find((h: any) => h.challenge === 'X')).toMatchObject({challenge: 'X', collapsed: true});
    expect(d2.challenges?.find((h: any) => h.challenge === 'X')).not.toHaveProperty('closed_questions');
    expect(rebuild(v1.view, d2)).toEqual(normalize(v2.view));
    // No stale wording survives in any short row of the rebuilt view.
    for (const c of rebuild(v1.view, d2).challenges) for (const list of Object.values(c.slots ?? {}) as any[][]) for (const e of list)
      if (v2.view.coverage.short_ids.includes(e.id)) { expect(e).not.toHaveProperty('scope'); expect(e).not.toHaveProperty('tested_premises'); }
  });
});

describe('r22 §3.6: non-blocking refutation scope warning on recon.note', () => {
  it('warns for refuted entries and refuted hypotheses (direct or through supersedes) with no non-blank scope of their own; the write always succeeds', async () => {
    const {service, note, publishFile} = fixture();
    await note('recon', OPEN_QUESTION);
    const file = await publishFile('recon', 'static');
    const job = {ref: 'synthetic-job-ref', sha256: 'd'.repeat(64), size: 4, source: {kind: 'job', run: 'A', challenge: 'X', sessionID: 'solver-x', execution: 'ex-solver-x', resource: 'r'}};
    const snapshot = (service as any).publicationSnapshot.bind(service);
    (service as any).publicationSnapshot = () => [...snapshot(), job];
    const assumed = [{statement: 'assumed premise', status: 'assumed', refs: []}];

    for (const scope of [undefined, '', '   \n ']) {
      const r = await note('solver-x', {slot: 'refuted', text: 'route excluded', premises: assumed, ...(scope === undefined ? {} : {scope})});
      expect(r).toHaveProperty('id');
      expect(r.warnings).toEqual([NO_SCOPE]);
    }
    const scoped = await note('solver-x', {slot: 'refuted', text: 'route excluded on a stated layer', scope: 'tested layer', premises: assumed});
    expect(scoped).not.toHaveProperty('warnings');
    expect((await note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'hypothesis refuted', premises: assumed})).warnings).toEqual([NO_SCOPE]);
    expect(await note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'hypothesis refuted on a layer', scope: 'tested layer', premises: assumed})).not.toHaveProperty('warnings');
    // Not refutations: no reminder.
    expect(await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'open hypothesis'})).not.toHaveProperty('warnings');
    expect(await note('recon', {slot: 'facts', text: 'unscoped fact'})).not.toHaveProperty('warnings');

    // supersedes: the new entry is judged on its own scope, never inherited from the one it replaces.
    const replaced = await note('solver-x', {slot: 'refuted', text: 'revised exclusion', premises: assumed, supersedes: scoped.id});
    expect(replaced.warnings).toEqual([NO_SCOPE]);
    expect(await note('solver-x', {slot: 'refuted', text: 'revised again with scope', scope: 'tested layer', premises: assumed, supersedes: replaced.id})).not.toHaveProperty('warnings');
    const h = await note('solver-x', {slot: 'hypotheses', status: 'open', text: 'hypothesis to refute'});
    expect((await note('solver-x', {slot: 'hypotheses', status: 'refuted', text: 'hypothesis to refute', premises: assumed, supersedes: h.id})).warnings).toEqual([NO_SCOPE]);

    // Combined with the laundering warning: laundering first, scope second; with scope only laundering; a direct execution ref with scope has none.
    expect((await note('solver-x', {slot: 'refuted', text: 'file-only exclusion', evidence_refs: [file], premises: tested(file)})).warnings).toEqual([LAUNDERING, NO_SCOPE]);
    expect((await note('solver-x', {slot: 'refuted', text: 'file-only scoped exclusion', scope: 'tested layer', evidence_refs: [file], premises: tested(file)})).warnings).toEqual([LAUNDERING]);
    expect(await note('solver-x', {slot: 'refuted', text: 'execution-backed exclusion', scope: 'tested layer', evidence_refs: [job.ref], premises: tested(job.ref)})).not.toHaveProperty('warnings');

    // An over-long scope is still refused by the store before any reminder.
    await expect(note('solver-x', {slot: 'refuted', text: 'too wide', scope: 's'.repeat(161), premises: assumed})).rejects.toThrow('scope exceeds 160');
  });
});

describe('r22 §3.6: stop_and_report open-question reminder', () => {
  const stop = (call: ReturnType<typeof fixture>['call'], args: Record<string, unknown> = {}) =>
    call('root', 'progress.note', {stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', ...args});
  const openQ = (ch: string, ids: number[]) => expect.stringContaining(`${ch}: open questions [${ids.join(',')}]`);

  it('lists open questions of every author until answered or dropped; a Critic review does not clear them; challenges stay separate', async () => {
    const {call, note} = fixture();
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
    await note('recon', {...OPEN_QUESTION, status: 'answered', supersedes: qRecon.id});
    await note('solver-x', {slot: 'questions', text: 'solver question', status: 'dropped', supersedes: qSolver.id});
    expect((await stop(call, {challenge: 'X'})).warnings).toEqual([openQ('X', [qCoord.id])]);
    await call('root', 'recon.note', {challenge: 'X', slot: 'questions', text: 'coordinator question settled', status: 'answered', supersedes: qCoord.id});
    expect(await stop(call, {challenge: 'X'})).not.toHaveProperty('warnings');
    // Y is untouched by X's closures.
    expect((await stop(call)).warnings).toEqual([openQ('Y', [qy.id])]);
    // skip_review_reason silences it; other routes never get it.
    expect(await stop(call, {skip_review_reason: 'deadline reached'})).not.toHaveProperty('warnings');
    expect(await call('root', 'progress.note', {stage: 'solve', route: 'continue', summary: 'go on', challenge: 'Y'})).not.toHaveProperty('warnings');
  });

  it('writes the returned warnings into the progress.note audit detail (and nothing when there are none)', async () => {
    const {service, call, note} = fixture();
    const q = await note('recon', OPEN_QUESTION);
    const warned = await stop(call, {challenge: 'X'});
    expect(warned.warnings).toEqual([openQ('X', [q.id])]);
    const notes = service.audit.filter(a => a.op === 'progress.note' && a.allow);
    expect((notes.at(-1)!.detail as {warnings?: string[]}).warnings).toEqual(warned.warnings);
    const quiet = await stop(call, {challenge: 'X', skip_review_reason: 'deadline reached'});
    expect(quiet).not.toHaveProperty('warnings');
    expect(service.audit.filter(a => a.op === 'progress.note' && a.allow).at(-1)!.detail).not.toHaveProperty('warnings');
  });

  it('an active target_unreachable fact suppresses it for that challenge while a proposed candidate is still reminded', async () => {
    const {service, call, note} = fixture();
    const q = await note('recon', OPEN_QUESTION);
    const cand = await note('solver-x', {slot: 'candidate', text: 'synthetic candidate'});
    const qy = await note('recon-y', OPEN_QUESTION);
    expect((await stop(call)).warnings).toEqual([openQ('X', [q.id]), expect.stringContaining(`X: proposed candidates [${cand.id}]`), openQ('Y', [qy.id])]);
    vi.spyOn((service as any).reachability, 'snapshot').mockReturnValue({X: {active: true}});
    expect((await stop(call)).warnings).toEqual([expect.stringContaining(`X: proposed candidates [${cand.id}]`), openQ('Y', [qy.id])]);
  });
});
