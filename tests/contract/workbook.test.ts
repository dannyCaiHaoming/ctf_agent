import {describe, expect, it} from 'vitest';
import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {progressDigest} from '../../apps/launcher/src/progress-ledger.js';
import {workbookView, workbookBase, workbookDelta, coordinatorView as coordinatorProjection, classifyEvidenceRef, summarizeEvidenceKinds, countTestedNonExecPremises} from '../../apps/launcher/src/workbook.js';

// Team-decision design §6.1: workbook entries, supersede rules, fold, caps and injection. Synthetic data only.
const HEADER = '[CTF investigation context]\n';
// Unverified-premise design §2: every refuted entry names its premises. ASSUMED needs an open question on the challenge.
const ASSUMED = [{statement: 'synthetic assumption behind the refutation', status: 'assumed', refs: []}];
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const SECRET = 'synthetic-control-secret-0123456789';
const RUN_SECRET = 'synthetic-run-redaction-9876543210';
const ROLES: Record<string, string> = {recon: 'recon', 'solver-a': 'domain-solver', 'solver-b': 'domain-solver', engineer: 'engineer', verifier: 'verifier'};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'workbook-')), materials = join(root, 'workspace/X/materials');
  mkdirSync(materials, {recursive: true});
  const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
  const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
  // Half a minute off a whole minute: remaining_min (part of the Coordinator view version) cannot change during a test.
  const service = new ControlService({client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000 + 30000,
    budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3}, redactions: [RUN_SECRET],
    challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}, {id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]});
  service.bindRoot('root');
  for (const [id, role] of Object.entries(ROLES)) {
    service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
    (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: {status: 'conflict'}});
  }
  service.bindings.set('recon-y', {sessionID: 'recon-y', role: 'recon', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'Y'});
  let n = 0;
  const note = (session: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool: 'recon.note', callID: `n${++n}`, messageID: `m${n}`, args}) as Promise<any>;
  return {root, store, service, note};
}
function seed(store: ExperienceStore, count: number, session = 'recon') {
  for (let i = 0; i < count; i++) {
    const scope = {run: 'A', challenge: 'X', session, call: `${session}-c${i}`, message: `${session}-m${i}`};
    store.start(scope, 'workspace.read', {path: `materials/f${i}`});
    store.finish(scope, 'completed', {data: `r${i}`});
  }
}
const body = (text: string) => { expect(text.startsWith(HEADER)).toBe(true); return JSON.parse(text.slice(HEADER.length)); };
const prepare = (service: ControlService, session: string, input: Record<string, unknown>) => service.handle(session, 'context.prepare', input) as Promise<any>;
const texts = (view: any, slot: string) => view.slots[slot].map((e: any) => e.text);

describe('challenge workbook entries (team-decision §6.1)', () => {
  it('accepts every slot and rejects malformed entries', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'facts', text: 'service answers on the documented entry', scope: 'staging only'});
    await note('recon', {slot: 'hypotheses', text: 'input reaches the parser unchanged', status: 'open'});
    await note('recon', {slot: 'questions', text: 'which component handles uploads?'});
    await note('recon', {slot: 'refuted', text: 'default credentials do not apply', premises: ASSUMED});
    await note('solver-a', {slot: 'candidate', text: 'candidate material in a published artifact'});
    const stored = store.allRecords('A', 'X').map(r => r.note_json);
    expect(stored.map(n => [n.slot, n.status ?? null])).toEqual([['facts', null], ['hypotheses', 'open'], ['questions', 'open'], ['refuted', null], ['candidate', 'proposed']]);
    await expect(note('recon', {slot: 'facts', text: 'x'.repeat(301)})).rejects.toThrow('exceeds 300 characters');
    // One refusal names the field, its actual length and the limit, so a single corrected call suffices.
    await expect(note('recon', {slot: 'facts', text: 'x'.repeat(301)})).rejects.toThrow('(text: 301 characters, limit 300); split or shorten it');
    await expect(note('recon', {slot: 'facts', text: 'ok', scope: 's'.repeat(170)})).rejects.toThrow('(scope: 170 characters, limit 160)');
    await expect(note('recon', {slot: 'hypotheses', status: 'open', text: 'ok', test: 't'.repeat(201)})).rejects.toThrow('(test: 201 characters, limit 200)');
    await expect(note('recon', {slot: 'refuted', text: 'ok', premises: [{statement: 'p'.repeat(81), status: 'assumed', refs: []}]})).rejects.toThrow('(premises[0].statement: 81 characters, limit 80)');
    // Schema-level refusals are no longer an opaque control error.
    await expect(note('recon', {slot: 'facts', text: 'x'.repeat(4001)})).rejects.toThrow('recon.note arguments rejected: text too long (text: 4001 characters, limit 4000)');
    await expect(note('recon', {slot: 'facts', text: 'ok', evidence_refs: Array(33).fill('artifact:x')})).rejects.toThrow('evidence_refs too long (evidence_refs: 33 items, limit 32)');
    await expect(note('recon', {slot: 'facts', text: 'ok', evidence_refs: ['e'.repeat(161)]})).rejects.toThrow('evidence_refs[0] too long (evidence_refs[0]: 161 characters, limit 160)');
    await expect(note('recon', {slot: 'facts', text: 'ok', colour: 'x'})).rejects.toThrow(/unknown field\(s\) colour; accepted fields: kind, related_ids, .*premises/);
    await expect(note('recon', {slot: 'facts', text: 42})).rejects.toThrow('text must be string, received number');
    await expect(note('recon', {slot: 'nope', text: 'ok'})).rejects.toThrow('slot must be one of facts|hypotheses|refuted|questions|candidate');
    await expect(note('recon', {slot: 'hypotheses', text: 'missing status'})).rejects.toThrow('require status');
    await expect(note('recon', {slot: 'hypotheses', text: 'bad status', status: 'maybe'})).rejects.toThrow('status must be one of');
    await expect(note('recon', {slot: 'facts', text: 'fact with status', status: 'open'})).rejects.toThrow('take no status');
    await expect(note('recon', {kind: 'handoff', slot: 'facts', text: 'handoff entry'})).rejects.toThrow('must be a decision');
    await expect(note('recon', {text: 'text without slot'})).rejects.toThrow('require slot');
    store.close();
  });

  it('lets only the Domain Solver write candidate entries', async () => {
    const {store, service, note} = fixture();
    await expect(note('recon', {slot: 'candidate', text: 'recon candidate'})).rejects.toThrow('candidate entries are written by the Domain Solver only');
    await expect(coordinatorNote(service, {challenge: 'X', slot: 'candidate', text: 'coordinator candidate'})).rejects.toThrow('can only write questions');
    await expect(note('solver-a', {slot: 'candidate', text: 'solver candidate'})).resolves.toHaveProperty('id');
    store.close();
  });

  it('refuses unbound related_ids and evidence_refs with actionable messages', async () => {
    const {store, note} = fixture();
    await expect(note('solver-a', {slot: 'facts', text: 'fact with a shortened ref', evidence_refs: ['b962d132']})).rejects.toThrow('evidence_refs must be complete refs');
    await expect(note('recon', {observation: 'decision with a foreign record', related_ids: [999]})).rejects.toThrow('related_ids 999 is not a record of this challenge');
    store.close();
  });

  it('cleans secrets and flag forms from entry text on write', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'facts', text: `token ${SECRET} and flag{synthetic} seen at https://a.example.test`});
    const text = store.allRecords('A', 'X')[0].note_json.text as string;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('flag{synthetic}');
    store.close();
  });

  it('supersedes by role across sessions, never across roles, slots or challenges, and only an active entry', async () => {
    const {store, note} = fixture();
    const s1 = await note('solver-a', {slot: 'hypotheses', text: 'first guess', status: 'open'});
    const s2 = await note('solver-b', {slot: 'hypotheses', text: 'first guess supported', status: 'supported', supersedes: s1.id});
    await expect(note('solver-b', {slot: 'hypotheses', text: 'fork', status: 'open', supersedes: s1.id})).rejects.toThrow(`active entry is ${s2.id}`);
    const r1 = await note('recon', {slot: 'facts', text: 'recon fact'});
    await expect(note('solver-a', {slot: 'facts', text: 'solver rewrites recon', supersedes: r1.id})).rejects.toThrow(`related_ids [${r1.id}]`);
    await note('recon', OPEN_QUESTION);
    await expect(note('solver-a', {slot: 'refuted', text: 'solver retires recon fact', supersedes: r1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'hypotheses', text: 'recon rewrites solver', status: 'open', supersedes: s2.id})).rejects.toThrow('its own role');
    // hypotheses -> refuted and facts -> refuted (same role, any session) are the only cross-slot supersedes.
    const s3 = await note('solver-a', {slot: 'refuted', text: 'guess refuted by the second experiment', supersedes: s2.id, premises: ASSUMED});
    const f1 = await note('solver-a', {slot: 'facts', text: 'solver fact'});
    await expect(note('solver-a', {slot: 'questions', text: 'fact turned into question', supersedes: f1.id})).rejects.toThrow('only hypotheses and facts may be superseded by a refuted entry');
    await expect(note('solver-b', {slot: 'refuted', text: 'fact retired', status: 'refuted', supersedes: f1.id})).rejects.toThrow('take no status; omit it');
    const f2 = await note('solver-b', {slot: 'refuted', text: 'earlier solver fact did not hold', supersedes: f1.id, premises: ASSUMED});
    const after = workbookView(store.allRecords('A', 'X'), 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(after.slots.facts.map((e: any) => e.id)).not.toContain(f1.id);
    expect(after.slots.refuted.map((e: any) => e.id)).toContain(f2.id);
    const y = await note('recon-y', {slot: 'facts', text: 'other challenge'});
    await expect(note('recon', {slot: 'facts', text: 'cross challenge', supersedes: y.id})).rejects.toThrow('workbook entry of this challenge');
    // Read-time annotation; stored rows unchanged.
    const page = store.records('A', 'X', {kind: 'decision', limit: 40});
    const by = Object.fromEntries(page.records.map((r: any) => [r.id, r.superseded_by]));
    expect([by[s1.id], by[s2.id], by[s3.id]]).toEqual([s2.id, s3.id, null]);
    expect(store.allRecords('A', 'X').some((r: any) => 'superseded_by' in r)).toBe(false);
    store.close();
  });

  it('lets the Domain Solver close a Recon hypothesis (hypotheses or refuted); every other cross-role supersede stays refused', async () => {
    const {store, note} = fixture();
    await note('recon', OPEN_QUESTION);
    const h1 = await note('recon', {slot: 'hypotheses', text: 'recon guess one', status: 'open'});
    const h2 = await note('recon', {slot: 'hypotheses', text: 'recon guess two', status: 'open'});
    const supported = await note('solver-a', {slot: 'hypotheses', text: 'recon guess one supported', status: 'supported', supersedes: h1.id});
    const refuted = await note('solver-b', {slot: 'refuted', text: 'recon guess two did not hold', supersedes: h2.id, premises: ASSUMED});
    const rows = store.allRecords('A', 'X');
    expect(rows.find((r: any) => r.id === supported.id)?.role).toBe('domain-solver');
    expect(rows.find((r: any) => r.id === refuted.id)?.role).toBe('domain-solver');
    const view = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(view.slots.hypotheses.map((e: any) => e.id)).toEqual([supported.id]);
    expect(view.slots.refuted.map((e: any) => e.id)).toContain(refuted.id);
    // The Solver closes Recon hypotheses only: Recon facts, refuted and questions stay Recon's.
    const h3 = await note('recon', {slot: 'hypotheses', text: 'recon guess three', status: 'open'});
    await expect(note('solver-a', {slot: 'questions', text: 'hypothesis as question', supersedes: h3.id})).rejects.toThrow('its own role');
    const fact = await note('recon', {slot: 'facts', text: 'recon fact'});
    await expect(note('solver-a', {slot: 'facts', text: 'solver rewrites recon fact', supersedes: fact.id})).rejects.toThrow('its own role');
    await expect(note('solver-a', {slot: 'refuted', text: 'solver retires recon fact', supersedes: fact.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('solver-a', {slot: 'hypotheses', text: 'fact as hypothesis', status: 'open', supersedes: fact.id})).rejects.toThrow('its own role');
    const reconRefuted = await note('recon', {slot: 'refuted', text: 'recon refutation', premises: ASSUMED});
    await expect(note('solver-a', {slot: 'refuted', text: 'solver rewrites recon refutation', supersedes: reconRefuted.id, premises: ASSUMED})).rejects.toThrow('its own role');
    const question = await note('recon', {slot: 'questions', text: 'recon question'});
    await expect(note('solver-a', {slot: 'questions', text: 'solver answers recon question', status: 'answered', supersedes: question.id})).rejects.toThrow('its own role');
    // The reverse direction stays closed: Recon cannot supersede a Solver hypothesis, including one that closed a Recon entry.
    const s1 = await note('solver-a', {slot: 'hypotheses', text: 'solver guess', status: 'open'});
    await expect(note('recon', {slot: 'hypotheses', text: 'recon rewrites solver', status: 'refuted', supersedes: s1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'refuted', text: 'recon retires solver guess', supersedes: s1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'hypotheses', text: 'recon reopens', status: 'open', supersedes: supported.id})).rejects.toThrow('its own role');
    store.close();
  });

  it('tool descriptions state the Solver-over-Recon hypothesis supersede, direct experiment refs and the engineer assignment boundary', async () => {
    const {createCtfAgentHooks} = await import('../../apps/opencode-plugin/src/index.js');
    const hooks = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['recon.note', 'challenge.assign']});
    const description = (name: string) => (hooks.tool as Record<string, {description: string}>)[`ctf_${name.replaceAll('.', '_')}`]!.description;
    expect(description('recon.note')).toContain('the Domain Solver may also supersede a Recon hypotheses entry');
    expect(description('recon.note')).toContain('cite its job/http capture ref');
    expect(description('recon.note')).toContain('source="file"');
    expect(description('challenge.assign')).toContain('Declare engineer only when the challenge workbook already has a proposed candidate');
    expect(description('challenge.assign')).toContain('goes to domain-solver (recon is disabled by the default product config');
  });

  it('admits the Solver for workbook entries only; Engineer and Verifier cannot write; Recon decisions and handoffs unchanged', async () => {
    const {store, note} = fixture();
    await expect(note('solver-a', {observation: 'plain decision'})).rejects.toThrow('solver notes must be workbook entries');
    await expect(note('solver-a', {kind: 'handoff', observation: 'handoff'})).rejects.toThrow('solver notes must be workbook entries');
    await expect(note('engineer', {slot: 'candidate', text: 'engineer entry'})).rejects.toThrow('tool not permitted');
    await expect(note('verifier', {slot: 'facts', text: 'verifier entry'})).rejects.toThrow('tool not permitted');
    await expect(note('recon', {observation: 'plain recon decision'})).resolves.toHaveProperty('id');
    store.close();
  });
});

describe('workbook fold and caps', () => {
  it('gives full text to the newest entries per slot, shortens older ones instead of omitting them, and hides closed entries', async () => {
    const {store, note} = fixture();
    const facts = [];
    for (let i = 0; i < 21; i++) facts.push(await note('recon', {slot: 'facts', text: `fact ${i}`}));
    const q = await note('recon', {slot: 'questions', text: 'open question'});
    await note('recon', {slot: 'questions', text: 'answered question', status: 'answered', supersedes: q.id});
    const c = await note('solver-a', {slot: 'candidate', text: 'candidate'});
    await note('solver-a', {slot: 'candidate', text: 'withdrawn candidate', status: 'withdrawn', supersedes: c.id});
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const {view, omitted_ids, short_ids} = workbookView(store.allRecords('A', 'X'), 'domain-solver', host);
    expect(texts(view, 'facts')).toHaveLength(21);
    expect((view as any).slots.facts[0]).toMatchObject({id: facts[0].id, slot: 'facts', role: 'recon', text: 'fact 0…', truncated: true, evidence_refs_count: 0});
    expect(texts(view, 'facts')[1]).toBe('fact 1');
    expect(omitted_ids).toEqual([]);
    expect(short_ids).toEqual([facts[0].id]);
    expect(view.coverage.full_ids).toHaveLength(20);
    expect(view.slots.questions).toEqual([]);
    expect(view.slots.candidate).toEqual([]);
    expect(view.coverage.complete).toBe(true);
    // A short row expands by id.
    expect(store.records('A', 'X', {ids: [facts[0].id]}).records[0].note_json.text).toBe('fact 0');
    store.close();
  });

  it('under total-cap pressure shortens the oldest facts and refuted routes first and omits nothing while short rows fit', async () => {
    const {store, note} = fixture();
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push((await note('recon', {slot: 'facts', text: `${i}:` + 'f'.repeat(280)})).id);
    await note('recon', OPEN_QUESTION);
    for (let i = 0; i < 20; i++) ids.push((await note('recon', {slot: 'refuted', text: `${i}:` + 'r'.repeat(280), scope: 'synthetic scope', premises: ASSUMED})).id);
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const result = workbookView(store.allRecords('A', 'X'), 'recon', host);
    expect(result.chars).toBeLessThanOrEqual(12000);
    expect(result.omitted_ids).toEqual([]);
    expect(result.short_ids.length).toBeGreaterThan(0);
    // By age only: the shortened ids are exactly the oldest ones.
    expect(result.short_ids).toEqual(ids.slice(0, result.short_ids.length));
    const shortRefuted = (result.view as any).slots.refuted.find((e: any) => e.truncated);
    if (shortRefuted) expect(shortRefuted.scope_truncated).toBe(true);
    for (const e of (result.view as any).slots.facts.filter((x: any) => x.truncated)) expect(Array.from(e.text).length).toBe(81);
    store.close();
  });

  it('drops short facts before any open hypothesis or question, and keeps a ninth open hypothesis as a short row', async () => {
    const {store, note} = fixture();
    const facts: number[] = [], hyps: number[] = [], questions: number[] = [];
    for (let i = 0; i < 150; i++) facts.push((await note('recon', {slot: 'facts', text: `${i}:` + 'f'.repeat(280)})).id);
    for (let i = 0; i < 9; i++) hyps.push((await note('recon', {slot: 'hypotheses', text: `${i}:` + 'h'.repeat(280), status: 'open'})).id);
    for (let i = 0; i < 3; i++) await note('recon', {slot: 'hypotheses', text: `s${i}:` + 'h'.repeat(280), status: 'supported'});
    for (let i = 0; i < 8; i++) questions.push((await note('recon', {slot: 'questions', text: `${i}:` + 'q'.repeat(280)})).id);
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const result = workbookView(store.allRecords('A', 'X'), 'recon', host);
    expect(result.chars).toBeLessThanOrEqual(12000);
    expect(result.omitted_ids.length).toBeGreaterThan(0);
    expect(result.omitted_ids.every(id => facts.includes(id))).toBe(true);
    // Oldest facts go first.
    expect(result.omitted_ids).toEqual(facts.slice(0, result.omitted_ids.length));
    for (const id of [...hyps, ...questions]) expect(result.included_ids).toContain(id);
    expect(result.capacity_shortfall).toBeUndefined();
    expect((result.view as any).coverage.capacity_shortfall).toBeUndefined();
    store.close();
  });

  it('drops a protected entry only as a named capacity shortfall when even short rows cannot fit', async () => {
    const {store, note} = fixture();
    const hyps = [];
    for (let i = 0; i < 300; i++) hyps.push((await note('recon', {slot: 'hypotheses', text: `${i}:` + 'h'.repeat(200), status: 'open'})).id);
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const result = workbookView(store.allRecords('A', 'X'), 'recon', host);
    const coverage = (result.view as any).coverage;
    expect(result.chars).toBeLessThanOrEqual(12000);
    expect(result.capacity_shortfall).toBe(true);
    expect(coverage.capacity_shortfall).toBe(true);
    expect(coverage.protected_omitted_ids).toEqual(result.omitted_ids);
    expect(result.omitted_ids).toEqual(hyps.slice(0, result.omitted_ids.length));
    expect(coverage.full_ids).toEqual([]);
    store.close();
  });

  it('keeps a fourth proposed candidate for the Solver as a short row', async () => {
    const {store, note} = fixture();
    const cands = [];
    for (let i = 0; i < 4; i++) cands.push((await note('solver-a', {slot: 'candidate', text: `candidate ${i} in a ref`})).id);
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const result = workbookView(store.allRecords('A', 'X'), 'domain-solver', host);
    expect(result.included_ids).toEqual(cands);
    expect(result.short_ids).toEqual([cands[0]]);
    expect(result.omitted_ids).toEqual([]);
    store.close();
  });

  it('carries a full-to-short change of an older entry in the entry delta', async () => {
    const {store, note} = fixture();
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const facts: number[] = [];
    for (let i = 0; i < 20; i++) facts.push((await note('recon', {slot: 'facts', text: `fact ${i}`})).id);
    const hash = (v: unknown) => JSON.stringify(v);
    const before = workbookView(store.allRecords('A', 'X'), 'domain-solver', host).view;
    const added = (await note('recon', {slot: 'facts', text: 'fact 20'})).id;
    const after = workbookView(store.allRecords('A', 'X'), 'domain-solver', host).view;
    const d: any = workbookDelta(after, workbookBase(after, hash), workbookBase(before, hash));
    expect(d.upserted.map((e: any) => e.id).sort((a: number, b: number) => a - b)).toEqual([facts[0], added]);
    expect(d.upserted.find((e: any) => e.id === facts[0])).toMatchObject({truncated: true});
    expect(d.removed).toEqual([]);
    store.close();
  });

  it('builds role views: Engineer sees only candidates; Recon sees no candidate slot; no role repeats the publication catalog', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'facts', text: 'fact'});
    await note('solver-a', {slot: 'candidate', text: 'candidate'});
    const host = {goal: {challenge: 'X', materials: ['statement.md'], submission: null}, candidate_host: {packages: ['p1'], completions: []}};
    const engineer = workbookView(store.allRecords('A', 'X'), 'engineer', host).view as any;
    expect(Object.keys(engineer.slots)).toEqual(['candidate']);
    expect(engineer).toHaveProperty('candidate_host');
    expect(engineer).not.toHaveProperty('goal');
    const recon = workbookView(store.allRecords('A', 'X'), 'recon', host).view as any;
    expect(Object.keys(recon.slots)).toEqual(['facts', 'hypotheses', 'refuted', 'questions']);
    expect(recon).not.toHaveProperty('candidate_host');
    for (const v of [engineer, recon, workbookView(store.allRecords('A', 'X'), 'domain-solver', host).view as any]) expect(v).not.toHaveProperty('materials');
    store.close();
  });
});

describe('workbook injection', () => {
  it('a new Solver session sees upstream entries beyond recent steps and a 200-entry index', async () => {
    const {store, service, note} = fixture();
    await note('recon', {slot: 'facts', text: 'upstream fact from recon'});
    await note('solver-a', {slot: 'questions', text: 'question left by the previous solver'});
    seed(store, 205, 'recon');
    const payload = body((await prepare(service, 'solver-b', {messageID: 'u1', placement: 'chat.message'})).text);
    expect(payload.mode).toBe('full');
    expect(payload.recent).toEqual([]);
    // Default index mode is summary: the 200-entry index is not inlined, the summary counts every step.
    expect(payload).not.toHaveProperty('index');
    expect(payload.index_summary.total).toBe(207);
    expect(texts(payload.workbook, 'facts')).toEqual(['upstream fact from recon']);
    expect(texts(payload.workbook, 'questions')).toEqual(['question left by the previous solver']);
    expect(payload.workbook.goal.challenge).toBe('X');
    store.close();
  });

  it('lists a published artifact once, in state.publications, not again in the workbook', async () => {
    const {root, store, service, note} = fixture();
    await note('recon', {slot: 'facts', text: 'fact'});
    mkdirSync(join(root, 'workspace/X/work/recon'), {recursive: true});
    writeFileSync(join(root, 'workspace/X/work/recon/baseline'), 'baseline bytes');
    const p = await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: 'p1', messageID: 'mp1', args: {source: 'file', path: 'work/baseline'}}) as any;
    const payload = body((await prepare(service, 'solver-b', {messageID: 'u1', placement: 'chat.message'})).text);
    expect(payload.state.publications.map((x: any) => x.ref)).toEqual([p.ref]);
    expect(payload.workbook).not.toHaveProperty('materials');
    expect(JSON.stringify(payload.workbook)).not.toContain(p.ref);
    store.close();
  });

  it('delta carries the workbook only when it changed; compaction and unknown versions return the full workbook', async () => {
    const {store, service, note} = fixture();
    await note('recon', {slot: 'facts', text: 'first fact'});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    seed(store, 2, 'solver-a');
    const toolOnly = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c1', visibleVersion: first.version});
    expect(body(toolOnly.text)).not.toHaveProperty('workbook');
    const added = await note('solver-a', {slot: 'facts', text: 'second fact'});
    const changed = body((await prepare(service, 'solver-a', {messageID: 'u1', placement: 'tool.execute.after', callID: 'c2', visibleVersion: toolOnly.version})).text);
    expect(changed.mode).toBe('delta');
    // Entry-level delta: only the new entry and the changed coverage, not the whole workbook again.
    expect(changed.workbook).toMatchObject({mode: 'entries', removed: []});
    expect(changed.workbook.upserted.map((e: any) => [e.slot, e.text])).toEqual([['facts', 'second fact']]);
    expect(changed.workbook).not.toHaveProperty('slots');
    expect(changed.workbook).not.toHaveProperty('goal');
    await note('solver-a', {slot: 'facts', text: 'second fact, narrowed', supersedes: added.id});
    const compacted = body((await prepare(service, 'solver-a', {placement: 'compacting'})).text);
    expect(compacted.mode).toBe('full');
    expect(texts(compacted.workbook, 'facts')).toEqual(['first fact', 'second fact, narrowed']);
    expect(body((await prepare(service, 'solver-a', {messageID: 'u2', placement: 'chat.message', visibleVersion: 'unknown'})).text).workbook).toBeDefined();
    store.close();
  });

  it('audits the presented workbook ids and fails closed when the fold cannot be built', async () => {
    const {store, service, note} = fixture();
    const fact = await note('recon', {slot: 'facts', text: 'audited fact'});
    const projection = await prepare(service, 'engineer', {messageID: 'u1', placement: 'chat.message'});
    expect(body(projection.text).workbook.slots).toEqual({candidate: []});
    const solver = await prepare(service, 'solver-a', {messageID: 's1', placement: 'chat.message'});
    await service.handle('solver-a', 'model.call', {agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 's1', contextDeliveries: [{version: solver.version, placement: 'chat.message', messageID: 's1'}]});
    const presented = service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'solver-a').at(-1)!.detail as any;
    expect(presented.workbook).toMatchObject({sent: 'full', included_ids: [fact.id], omitted_ids: []});
    // Verifier receives no projection at all.
    await expect(prepare(service, 'verifier', {messageID: 'v1', placement: 'chat.message'})).resolves.toEqual({});
    store.db.exec('ALTER TABLE recon_turns RENAME TO recon_turns_hidden');
    await expect(prepare(service, 'solver-a', {messageID: 's2', placement: 'chat.message'})).rejects.toThrow();
    await expect(service.handle('solver-a', 'model.call', {agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 's2', contextDeliveries: []})).rejects.toThrow(/context projection/);
    store.db.exec('ALTER TABLE recon_turns_hidden RENAME TO recon_turns');
    store.close();
  });

  it('end to end through the product plugin: a Recon entry reaches the next Solver request', async () => {
    const {vi} = await import('vitest');
    const {createCtfAgentHooks} = await import('../../apps/opencode-plugin/src/index.js');
    const {store, service} = fixture();
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
      catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
    });
    try {
      const h = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'recon.read']});
      const entry = await service.handle('recon', 'tool.execute', {tool: 'recon.note', callID: 'e1', messageID: 'rm1', args: {slot: 'hypotheses', text: 'hypothesis handed to the solver', status: 'open'}}) as any;
      const output: any = {message: {id: 'su1'}, parts: [{id: 'p', type: 'text', text: 'dispatch'}]};
      await h['chat.message']!({sessionID: 'solver-a', agent: 'domain-solver', messageID: 'su1'} as never, output);
      const appended = body(output.parts.at(-1).text);
      expect(appended.workbook.slots.hypotheses).toEqual([expect.objectContaining({id: entry.id, role: 'recon', status: 'open', text: 'hypothesis handed to the solver'})]);
      await h['chat.params']!({sessionID: 'solver-a', agent: 'domain-solver', message: {id: 'su1'}, model: {providerID: 'stub', id: 'scripted'}} as never, {} as never);
      const presented = service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'solver-a').map(a => a.detail as any);
      expect(presented.at(-1).workbook.included_ids).toEqual([entry.id]);
    } finally { mocked.mockRestore(); store.close(); }
  });

  it('episode sources keep the Solver as author of its entries', async () => {
    const {store, service, note} = fixture();
    const entry = await note('solver-a', {slot: 'facts', text: 'solver authored fact'});
    const inputs = await service.learningInputs();
    const sources = inputs.flatMap((e: any) => e.input?.sources ?? []);
    const source = sources.find((s: any) => s.ref === `recon:${entry.id}`);
    expect(source?.content?.role).toBe('domain-solver');
    store.close();
  });
});

/** Inserts a raw slotted decision without write-time cleaning, to test presentation-time cleaning and per-entry failure. */
function rawEntry(store: ExperienceStore, challenge: string, note: unknown, role = 'recon', updatedAt = Date.now()) {
  const sequence = Number((store.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', challenge) as any).n);
  store.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,sequence,kind,note_json,status,original_complete,created_at,updated_at) VALUES(?,?,?,?,?,?,'decision',?,'completed',1,?,?)`)
    .run(`raw-${challenge}-${sequence}`, 'A', challenge, `raw-${role}`, role, sequence, JSON.stringify(note), updatedAt, updatedAt);
  return Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as any).id);
}
const coordinatorNote = (service: ControlService, args: Record<string, unknown>, call = `c${Math.random()}`) =>
  service.handle('root', 'tool.execute', {tool: 'recon.note', callID: call, messageID: `m-${call}`, args}) as Promise<any>;
const coordinatorView = async (service: ControlService, input: Record<string, unknown> = {messageID: 'cu1', placement: 'chat.message'}) => {
  const projection = await prepare(service, 'root', input);
  return {projection, payload: projection.text ? body(projection.text) : undefined};
};
const section = (payload: any, challenge: string) => payload.workbook.challenges.find((c: any) => c.challenge === challenge);

describe('Coordinator workbook writes', () => {
  it('writes questions for a named challenge of this run and nothing else', async () => {
    const {store, service, note} = fixture();
    const q = await coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'which input path is still untested?'});
    const row = store.allRecords('A', 'X').find(r => Number(r.id) === q.id)!;
    expect([row.role, row.challenge_id, row.note_json.slot, row.note_json.challenge]).toEqual(['coordinator', 'X', 'questions', undefined]);
    await expect(coordinatorNote(service, {slot: 'questions', text: 'no challenge'})).rejects.toThrow('must name a challenge of this run');
    await expect(coordinatorNote(service, {challenge: 'Z', slot: 'questions', text: 'unknown challenge'})).rejects.toThrow('must name a challenge of this run');
    for (const args of [{slot: 'facts', text: 'fact'}, {slot: 'hypotheses', text: 'h', status: 'open'}, {slot: 'refuted', text: 'r'}, {slot: 'candidate', text: 'c'}, {observation: 'plain'}, {kind: 'handoff', slot: 'questions', text: 'handoff'}])
      await expect(coordinatorNote(service, {challenge: 'X', ...args})).rejects.toThrow('can only write questions');
    await expect(note('recon', {challenge: 'X', slot: 'facts', text: 'recon names a challenge'})).rejects.toThrow('challenge is bound by the host');
    await expect(note('solver-a', {challenge: 'X', slot: 'facts', text: 'solver names a challenge'})).rejects.toThrow('challenge is bound by the host');
    store.close();
  });

  it('supersedes any role\'s question; nobody else crosses roles; never across challenges or slots', async () => {
    const {store, service, note} = fixture();
    const rq = await note('recon', {slot: 'questions', text: 'recon question'});
    const sq = await note('solver-a', {slot: 'questions', text: 'solver question'});
    await expect(coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'recon question answered', status: 'answered', supersedes: rq.id})).resolves.toHaveProperty('id');
    const cq = await coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'solver question reordered', supersedes: sq.id});
    await expect(note('recon', {slot: 'questions', text: 'recon rewrites coordinator', supersedes: cq.id})).rejects.toThrow('its own role');
    await expect(note('solver-a', {slot: 'questions', text: 'solver rewrites coordinator', supersedes: cq.id})).rejects.toThrow('its own role');
    const fact = await note('recon', {slot: 'facts', text: 'recon fact'});
    await expect(coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'fact as question', supersedes: fact.id})).rejects.toThrow();
    await expect(coordinatorNote(service, {challenge: 'Y', slot: 'questions', text: 'cross challenge', supersedes: cq.id})).rejects.toThrow('workbook entry of this challenge');
    store.close();
  });
});

describe('Coordinator workbook view', () => {
  it('cleans text again at presentation: run redactions, flag forms and values added after the write', async () => {
    const {store, service, note} = fixture();
    rawEntry(store, 'X', {kind: 'decision', slot: 'questions', text: `raw ${RUN_SECRET} flag{synthetic} Cookie: session=abc Authorization: Bearer tok123`, status: 'open'});
    await note('recon', {slot: 'hypotheses', text: 'later-secret-value-4455 flows into the template', status: 'open'});
    store.addRedactions(['later-secret-value-4455']);
    const {projection} = await coordinatorView(service);
    for (const leaked of [RUN_SECRET, 'flag{synthetic}', 'later-secret-value-4455', 'session=abc', 'tok123']) expect(projection.text).not.toContain(leaked);
    store.close();
  });

  it('presents whitelisted fields only: one-line facts, no candidate text, no scope, index or state', async () => {
    const {store, service, note} = fixture();
    const fact = await note('recon', {slot: 'facts', text: 'f'.repeat(200), scope: 'scope stays out'});
    await note('recon', {slot: 'hypotheses', text: 'h'.repeat(250), status: 'open'});
    await note('solver-a', {slot: 'candidate', text: 'candidate text must not reach the coordinator'});
    await note('solver-a', {slot: 'questions', text: 'q'.repeat(250)});
    const {projection, payload} = await coordinatorView(service);
    const x = section(payload, 'X');
    expect(x.slots.facts[0].text).toHaveLength(120);
    expect(payload.workbook.coverage.truncated_ids).toEqual([fact.id]);
    expect(x.slots.hypotheses[0].text).toHaveLength(250);
    expect(x.slots.questions[0].text).toHaveLength(250);
    expect(x.slots.candidate[0]).toEqual({id: expect.any(Number), role: 'domain-solver', status: 'proposed', evidence_refs: []});
    expect(projection.text).not.toContain('candidate text must not reach');
    expect(projection.text).not.toContain('scope stays out');
    expect(projection.text).not.toContain('related_ids');
    for (const key of ['index', 'recent', 'state', 'experience']) expect(payload).not.toHaveProperty(key);
    expect(x).toMatchObject({submission: expect.any(Object), packages: [], completions: [], executions: expect.objectContaining({'domain-solver': {total: 2, running: 2}})});
    expect(payload.workbook.remaining_min).toEqual(expect.any(Number));
    store.close();
  });

  it('carries cleaned evidence refs with hypotheses, not with questions', async () => {
    const {store, service} = fixture();
    const ref = '0b7e4c1a-6f2d-4e8b-9a35-1c2d3e4f5a6b';
    const h = rawEntry(store, 'X', {kind: 'decision', slot: 'hypotheses', text: 'supported by a published response', status: 'supported', evidence_refs: [ref, `leak-${RUN_SECRET}`]});
    const q = rawEntry(store, 'X', {kind: 'decision', slot: 'questions', text: 'which layer refused it', status: 'open', evidence_refs: [ref]});
    const {projection, payload} = await coordinatorView(service);
    const x = section(payload, 'X');
    const hyp = x.slots.hypotheses.find((e: any) => e.id === h);
    expect(hyp.evidence_refs).toHaveLength(2);
    expect(hyp.evidence_refs[0]).toBe(ref);
    expect(projection.text).not.toContain(RUN_SECRET);
    expect(x.slots.questions.find((e: any) => e.id === q)).not.toHaveProperty('evidence_refs');
    store.close();
  });

  it('omits an entry that cannot be assembled and keeps the others', async () => {
    const {store, service, note} = fixture();
    const good = await note('recon', {slot: 'facts', text: 'good fact'});
    const bad = rawEntry(store, 'X', {kind: 'decision', slot: 'facts', text: {not: 'a string'}});
    const {payload} = await coordinatorView(service);
    expect(section(payload, 'X').slots.facts.map((e: any) => e.id)).toEqual([good.id]);
    expect(payload.workbook.coverage.failed_ids).toEqual([bad]);
    expect(payload.workbook.coverage.failed_reasons[bad]).toBe('assembly_failed');
    store.close();
  });

  it('lists only challenges with executions or entries; shortens first and collapses the least recently updated challenge only when short rows do not fit', async () => {
    const {store, service} = fixture();
    let {payload} = await coordinatorView(service);
    expect(payload.workbook.challenges.map((c: any) => c.challenge)).toEqual(['X']);
    const t = Date.now();
    for (let i = 0; i < 20; i++) rawEntry(store, 'X', {kind: 'decision', slot: 'questions', text: `${i}:` + 'x'.repeat(280)}, 'recon', t - 10000);
    for (let i = 0; i < 20; i++) rawEntry(store, 'Y', {kind: 'decision', slot: 'questions', text: `${i}:` + 'y'.repeat(280)}, 'recon', t);
    for (const [c, at] of [['X', t - 10000], ['Y', t]] as const) for (let i = 0; i < 8; i++) rawEntry(store, c, {kind: 'decision', slot: 'hypotheses', text: `${i}:` + 'h'.repeat(280), status: 'open'}, 'recon', at);
    ({payload} = await coordinatorView(service, {messageID: 'cu2', placement: 'chat.message'}));
    // Short rows fit: both challenges stay open and nothing is omitted.
    expect(payload.workbook.coverage.collapsed).toEqual([]);
    expect(payload.workbook.coverage.omitted_ids).toEqual([]);
    expect(payload.workbook.coverage.short_ids.length).toBeGreaterThan(0);
    expect(JSON.stringify(payload.workbook).length).toBeLessThanOrEqual(8000);
    for (let i = 0; i < 120; i++) rawEntry(store, 'X', {kind: 'decision', slot: 'facts', text: `${i}:` + 'x'.repeat(200)}, 'recon', t - 10000);
    for (let i = 0; i < 120; i++) rawEntry(store, 'Y', {kind: 'decision', slot: 'facts', text: `${i}:` + 'y'.repeat(200)}, 'recon', t);
    ({payload} = await coordinatorView(service, {messageID: 'cu3', placement: 'chat.message'}));
    expect(section(payload, 'X')).toMatchObject({collapsed: true, active: expect.objectContaining({questions: 20, hypotheses: 8})});
    expect(payload.workbook.coverage.collapsed).toEqual(['X']);
    expect(JSON.stringify(payload.workbook).length).toBeLessThanOrEqual(8000);
    store.close();
  });

  it('a single challenge over the cap is never collapsed: short rows first, then only the oldest facts are omitted', async () => {
    const {store, service} = fixture();
    const questions: number[] = [], hyps: number[] = [], facts: number[] = [];
    for (let i = 0; i < 20; i++) questions.push(rawEntry(store, 'X', {kind: 'decision', slot: 'questions', text: `${i}:` + 'q'.repeat(280)}));
    for (let i = 0; i < 8; i++) hyps.push(rawEntry(store, 'X', {kind: 'decision', slot: 'hypotheses', text: `${i}:` + 'h'.repeat(280), status: 'open'}));
    for (let i = 0; i < 200; i++) facts.push(rawEntry(store, 'X', {kind: 'decision', slot: 'facts', text: `${i}:` + 'f'.repeat(280)}));
    const {payload} = await coordinatorView(service);
    const coverage = payload.workbook.coverage;
    expect(section(payload, 'X').collapsed).toBeUndefined();
    expect(coverage.omitted_ids.length).toBeGreaterThan(0);
    expect(coverage.omitted_ids).toEqual(facts.slice(0, coverage.omitted_ids.length));
    for (const id of [...questions, ...hyps]) expect([...coverage.full_ids, ...coverage.short_ids]).toContain(id);
    expect(coverage.capacity_shortfall).toBeUndefined();
    // Coordinator short rows carry no text.
    const shortQuestion = section(payload, 'X').slots.questions.find((e: any) => coverage.short_ids.includes(e.id));
    expect(shortQuestion).toEqual({id: shortQuestion.id, role: 'recon'});
    expect(JSON.stringify(payload.workbook).length).toBeLessThanOrEqual(8000);
    store.close();
  });

  it('keeps cleaned evidence refs on short hypothesis rows of the Coordinator view', () => {
    const rows = Array.from({length: 12}, (_, i) => ({id: i + 1, sequence: i + 1, role: 'recon', kind: 'decision', updated_at: i,
      note_json: {slot: 'hypotheses', status: 'open', text: `h${i}`, evidence_refs: [`artifact:x${i}`]}}));
    const {view, short_ids} = coordinatorProjection([{id: 'X', rows, host: {submission: null, packages: [], completions: [], executions: {}}}], 10, t => t) as any;
    expect(short_ids).toEqual([1, 2, 3, 4]);
    expect(view.challenges[0].slots.hypotheses[0]).toEqual({id: 1, role: 'recon', status: 'open', evidence_refs: ['artifact:x0']});
  });
});

describe('Coordinator workbook injection', () => {
  it('sends entry deltas on change, unchanged otherwise, full on compaction; failures block only the Coordinator', async () => {
    const {store, service, note} = fixture();
    const first = await prepare(service, 'root', {messageID: 'cu1', placement: 'chat.message'});
    expect(body(first.text).mode).toBe('full');
    expect(await prepare(service, 'root', {placement: 'tool.execute.after', callID: 't1', visibleVersion: first.version})).toEqual({version: first.version, unchanged: true});
    const q = await note('solver-a', {slot: 'questions', text: 'new solver question'});
    const changed = body((await prepare(service, 'root', {placement: 'tool.execute.after', callID: 't2', visibleVersion: first.version})).text);
    expect(changed).toMatchObject({mode: 'delta', base_version: first.version, workbook: {mode: 'entries', removed: []}});
    expect(changed.workbook.upserted).toEqual([expect.objectContaining({id: q.id, challenge: 'X', slot: 'questions', text: 'new solver question'})]);
    expect(changed.workbook).not.toHaveProperty('remaining_min');
    await prepare(service, 'root', {placement: 'compacting'});
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'root').at(-1)).toMatchObject({detail: {challenge: null, mode: 'full', delivery: 'compaction_context', workbook: {included_ids: [q.id]}}});
    await service.handle('root', 'model.call', {agent: 'coordinator', provider: 'stub', model: 'scripted', messageID: 'cu1', contextDeliveries: [{version: first.version, placement: 'chat.message', messageID: 'cu1'}]});
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'root' && (a.detail as any).placement === 'chat.message')).toHaveLength(1);
    store.db.exec('ALTER TABLE recon_turns RENAME TO recon_turns_hidden');
    await expect(prepare(service, 'root', {messageID: 'cu2', placement: 'chat.message'})).rejects.toThrow();
    await expect(service.handle('root', 'model.call', {agent: 'coordinator', provider: 'stub', model: 'scripted', messageID: 'cu2', contextDeliveries: []})).rejects.toThrow(/context projection/);
    store.db.exec('ALTER TABLE recon_turns_hidden RENAME TO recon_turns');
    store.close();
  });

  it('end to end through the product plugin: a Solver question reaches the Coordinator, is answered, and leaves the next Solver view', async () => {
    const {vi} = await import('vitest');
    const {createCtfAgentHooks} = await import('../../apps/opencode-plugin/src/index.js');
    const {store, service} = fixture();
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
      catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
    });
    try {
      const h = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'recon.read']});
      const q = await service.handle('solver-a', 'tool.execute', {tool: 'recon.note', callID: 'sq', messageID: 'sm', args: {slot: 'questions', text: 'does the parser accept nested input?'}}) as any;
      const toolOutput = {title: 't', output: 'native', metadata: {}};
      await h['tool.execute.after']!({sessionID: 'root', tool: 'task', callID: 'task1', args: {}}, toolOutput);
      const coordinator = body(toolOutput.output.slice('native\n'.length));
      expect(section(coordinator, 'X').slots.questions).toEqual([expect.objectContaining({id: q.id, role: 'domain-solver', text: 'does the parser accept nested input?'})]);
      await coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'answered by the last solver round', status: 'answered', supersedes: q.id});
      const output: any = {message: {id: 'su9'}, parts: [{id: 'p', type: 'text', text: 'dispatch'}]};
      await h['chat.message']!({sessionID: 'solver-b', agent: 'domain-solver', messageID: 'su9'} as never, output);
      expect(body(output.parts.at(-1).text).workbook.slots.questions).toEqual([]);
    } finally { mocked.mockRestore(); store.close(); }
  });
});

describe('workbook entry-level delta', () => {
  it('merging entry deltas onto the first full view rebuilds every later full view', async () => {
    const {store, service, note} = fixture();
    const merge = (view: any, d: any) => {
      const next = structuredClone(view);
      for (const id of d.removed) for (const slot of Object.keys(next.slots)) next.slots[slot] = next.slots[slot].filter((e: any) => e.id !== id);
      for (const e of d.upserted) {
        for (const slot of Object.keys(next.slots)) next.slots[slot] = next.slots[slot].filter((x: any) => x.id !== e.id);
        next.slots[e.slot] = [...next.slots[e.slot], e].sort((a: any, b: any) => a.id - b.id);
      }
      for (const k of Object.keys(d)) if (!['mode', 'upserted', 'removed'].includes(k)) next[k] = d[k];
      return next;
    };
    const sortSlots = (view: any) => ({...view, slots: Object.fromEntries(Object.entries(view.slots).map(([k, v]: any) => [k, [...v].sort((a: any, b: any) => a.id - b.id)]))});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    let view = body(first.text).workbook, visible = first.version, step = 0;
    const h = await note('recon', {slot: 'hypotheses', text: 'guess', status: 'open'});
    const q = await note('recon', {slot: 'questions', text: 'question'});
    for (const write of [
      () => note('solver-a', {slot: 'facts', text: 'fact one'}),
      () => note('recon', {slot: 'refuted', text: 'guess refuted', supersedes: h.id, premises: ASSUMED}),
      () => coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'answered', status: 'answered', supersedes: q.id}),
      () => note('solver-a', {slot: 'candidate', text: 'candidate in a ref'}),
    ]) {
      await write();
      const next = await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: `d${++step}`, visibleVersion: visible});
      const d = body(next.text);
      expect(d.mode).toBe('delta');
      view = merge(view, d.workbook);
      const full = body((await prepare(service, 'solver-a', {placement: 'compacting'})).text).workbook;
      expect(sortSlots(view)).toEqual(sortSlots(full));
      visible = next.version;
    }
    store.close();
  });

  it('sends far less than the whole workbook per change once the workbook is large', async () => {
    const {store, service, note} = fixture();
    for (let i = 0; i < 15; i++) await note('recon', {slot: 'facts', text: `${i}:` + 'f'.repeat(250)});
    const first = await prepare(service, 'solver-a', {messageID: 'u1', placement: 'chat.message'});
    const fullChars = JSON.stringify(body(first.text).workbook).length;
    await note('solver-a', {slot: 'facts', text: 'one more fact'});
    const d = body((await prepare(service, 'solver-a', {placement: 'tool.execute.after', callID: 'x', visibleVersion: first.version})).text).workbook;
    expect(d.upserted).toHaveLength(1);
    expect(JSON.stringify(d).length).toBeLessThan(fullChars / 5);
    store.close();
  });
});

describe('Coordinator entry-level delta', () => {
  it('merging Coordinator deltas onto the first full view rebuilds every later full view', async () => {
    const {store, service, note} = fixture();
    const merge = (view: any, d: any) => {
      const next = structuredClone(view);
      const drop = (id: number) => { for (const c of next.challenges) if (c.slots) for (const k of Object.keys(c.slots)) c.slots[k] = c.slots[k].filter((e: any) => e.id !== id); };
      for (const id of d.removed) drop(id);
      next.challenges = next.challenges.filter((c: any) => !(d.removed_challenges ?? []).includes(c.challenge));
      for (const h of d.challenges ?? []) {
        const i = next.challenges.findIndex((c: any) => c.challenge === h.challenge);
        const slots = h.collapsed ? undefined : (i >= 0 && next.challenges[i].slots) || {facts: [], hypotheses: [], refuted: [], questions: [], candidate: []};
        const merged = slots ? {...h, slots} : h;
        if (i >= 0) next.challenges[i] = merged; else next.challenges.push(merged);
      }
      for (const {challenge, slot, ...e} of d.upserted) {
        drop(e.id);
        const c = next.challenges.find((x: any) => x.challenge === challenge);
        c.slots[slot] = [...c.slots[slot], e].sort((a: any, b: any) => a.id - b.id);
      }
      for (const k of ['remaining_min', 'coverage']) if (k in d) next[k] = d[k];
      return next;
    };
    const norm = (view: any) => ({...view, challenges: [...view.challenges].sort((a: any, b: any) => a.challenge.localeCompare(b.challenge)).map((c: any) => c.slots ? {...c, slots: Object.fromEntries(Object.entries(c.slots).map(([k, v]: any) => [k, [...v].sort((a: any, b: any) => a.id - b.id)]))} : c)});
    const first = await prepare(service, 'root', {messageID: 'cu1', placement: 'chat.message'});
    let view = body(first.text).workbook, visible = first.version, step = 0;
    const h = await note('recon', {slot: 'hypotheses', text: 'guess', status: 'open'});
    const q = await note('solver-a', {slot: 'questions', text: 'question'});
    for (const write of [
      () => note('recon', {slot: 'facts', text: 'f'.repeat(200)}),
      () => note('recon', {slot: 'refuted', text: 'guess refuted', supersedes: h.id, premises: ASSUMED}),
      () => coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'answered', status: 'answered', supersedes: q.id}),
      () => note('solver-a', {slot: 'candidate', text: 'candidate in a ref'}),
      () => note('recon-y', {slot: 'facts', text: 'second challenge appears'}),
    ]) {
      await write();
      const next = await prepare(service, 'root', {placement: 'tool.execute.after', callID: `cd${++step}`, visibleVersion: visible});
      const d = body(next.text);
      expect(d.mode).toBe('delta');
      view = merge(view, d.workbook);
      const full = body((await prepare(service, 'root', {placement: 'compacting'})).text).workbook;
      expect(norm(view)).toEqual(norm(full));
      visible = next.version;
    }
    store.close();
  });
});

describe('Recovery Critic read-only workbook view', () => {
  it('delivers cleaned read-only full and delta views with target_unreachable, preserves Coordinator delta base, and keeps tools read-only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workbook-critic-'));
    const materials = join(root, 'workspace/X/materials');
    mkdirSync(materials, {recursive: true});
    const store = new ExperienceStore(join(root, 'experience.sqlite'), [SECRET]);
    let clock = 1_700_000_000_000;
    const client = {session: {get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root'}}), messages: async () => ({data: []}), children: async () => ({data: []}), abort: async () => ({data: true})}};
    const service = new ControlService({
      client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
      expiresAt: Date.now() + 30 * 60000 + 30000,
      budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3, targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1},
      redactions: [RUN_SECRET],
      targetClock: () => clock,
      targetProbe: async () => ({reachable: false, error: 'ECONNREFUSED'}),
      challenges: [{id: 'X', title: null, target: {protocol: 'http', url: 'http://127.0.0.1:9', host: '127.0.0.1', port: 9}, reachability: null, materials: [], materialsDir: materials}]
    });
    service.bindRoot('root');
    for (const [id, role] of Object.entries({recon: 'recon', 'solver-a': 'domain-solver'})) {
      service.bindings.set(id, {sessionID: id, role: role as never, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: 'X'});
      (service as any).executions.set(`ex-${id}`, {ref: `ex-${id}`, childID: id, role, state: 'running', run: 'A', parent: 'root', challengeId: 'X', delivered: true, source: {status: 'conflict'}});
    }
    service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});

    let n = 0;
    await service.handle('recon', 'tool.execute', {tool: 'workspace.write', callID: 'ww1', messageID: 'wm1', args: {path: 'work/probe.txt', content: 'synthetic probe observation'}});
    const pub = await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: 'ap1', messageID: 'am1', args: {source: 'file', path: 'work/probe.txt'}}) as {ref: string};
    const note = (session: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', {tool: 'recon.note', callID: `cn${++n}`, messageID: `cm${n}`, args}) as Promise<any>;
    const ref = pub.ref;
    const fact = await note('recon', {slot: 'facts', text: `endpoint probed ${RUN_SECRET}`, evidence_refs: [ref]});
    const hyp = await note('recon', {slot: 'hypotheses', text: 'hypothesis flag{synthetic} holds', status: 'open', evidence_refs: [ref]});
    const oldHyp = await note('solver-a', {slot: 'hypotheses', text: 'stale path', status: 'open'});
    const refuted = await note('solver-a', {slot: 'refuted', text: 'stale path refuted by test', supersedes: oldHyp.id, evidence_refs: [ref], premises: [{statement: 'synthetic tested premise', status: 'tested', refs: [ref]}]});
    const q = await note('solver-a', {slot: 'questions', text: 'which check remains open?'});
    await note('solver-a', {slot: 'candidate', text: 'candidate secret text must stay hidden', evidence_refs: [ref]});

    // Establish target_unreachable through ControlService's reachability probe.
    (service as any).reachability.refused('X', {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-a'});
    clock += 10;
    (service as any).reachability.refused('X', {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-a'});
    await new Promise(resolve => setTimeout(resolve, 10));

    // Coordinator receives full view first; Critic must still receive its own full view and delta independently.
    const rootFirst = await prepare(service, 'root', {messageID: 'ru1', placement: 'chat.message'});
    expect(body(rootFirst.text).mode).toBe('full');

    const criticFirst = await prepare(service, 'critic', {messageID: 'cu1', placement: 'chat.message'});
    const criticFull = body(criticFirst.text);
    expect(criticFull.mode).toBe('full');
    expect(criticFirst.text).not.toContain(RUN_SECRET);
    expect(criticFirst.text).not.toContain('flag{synthetic}');
    expect(criticFirst.text).not.toContain('candidate secret text must stay hidden');
    expect(criticFull.workbook.guidance).toContain('Read-only workbook view for Recovery Critic');
    expect(criticFull.workbook.guidance).not.toContain('Write or close questions with recon.note');
    const x = criticFull.workbook.challenges.find((c: any) => c.challenge === 'X');
    expect(x.target_unreachable).toMatchObject({origin: 'http://127.0.0.1:9', count: 2});
    expect(x.slots.facts).toEqual([expect.objectContaining({id: fact.id, evidence_refs: [ref]})]);
    expect(x.slots.hypotheses).toEqual([expect.objectContaining({id: hyp.id, status: 'open', evidence_refs: [ref]})]);
    expect(x.slots.refuted).toEqual([expect.objectContaining({id: refuted.id, evidence_refs: [ref]})]);
    expect(x.slots.questions).toEqual([expect.objectContaining({id: q.id, status: 'open'})]);
    expect(x.slots.candidate).toEqual([{id: expect.any(Number), role: 'domain-solver', status: 'proposed', evidence_refs: [ref]}]);

    // Unchanged on next poll; delta on new entry; Coordinator's own delta base stays unaffected.
    expect(await prepare(service, 'critic', {placement: 'tool.execute.after', callID: 'ct1', visibleVersion: criticFirst.version})).toEqual({version: criticFirst.version, unchanged: true});
    const q2 = await note('solver-a', {slot: 'questions', text: 'follow-up critic question'});
    const criticDelta = body((await prepare(service, 'critic', {placement: 'tool.execute.after', callID: 'ct2', visibleVersion: criticFirst.version})).text);
    expect(criticDelta.mode).toBe('delta');
    expect(criticDelta.base_version).toBe(criticFirst.version);
    expect(criticDelta.workbook.upserted).toEqual([expect.objectContaining({id: q2.id, challenge: 'X', slot: 'questions', text: 'follow-up critic question'})]);

    const rootDelta = body((await prepare(service, 'root', {placement: 'tool.execute.after', callID: 'rt1', visibleVersion: rootFirst.version})).text);
    expect(rootDelta.mode).toBe('delta');
    expect(rootDelta.base_version).toBe(rootFirst.version);
    expect(rootDelta.workbook.upserted).toEqual([expect.objectContaining({id: q2.id, challenge: 'X', slot: 'questions'})]);

    // Read-only enforcement: recovery-critic still cannot write workbook, read recon, or access workspace.
    await expect(service.handle('critic', 'tool.execute', {tool: 'recon.note', callID: 'cn-deny', args: {challenge: 'X', slot: 'questions', text: 'nope'}})).rejects.toThrow('tool not permitted');
    await expect(service.handle('critic', 'tool.execute', {tool: 'recon.read', callID: 'cr-deny', args: {}})).rejects.toThrow('tool not permitted');
    await expect(service.handle('critic', 'tool.execute', {tool: 'workspace.read', callID: 'wr-deny', args: {path: 'materials/statement.md'}})).rejects.toThrow('tool not permitted');

    // context.workbook: false disables Critic workbook projection too.
    const noWbStore = new ExperienceStore(join(root, 'no-wb.sqlite'), [SECRET]);
    const noWbService = new ControlService({
      client: client as never, runId: 'B', experienceStore: noWbStore, workdir: join(root, 'opencode-nowb'), skillRoot: join(root, 'skills'),
      expiresAt: Date.now() + 60000, budget: {maxModelCalls: 10, maxObservableTokens: 1000}, context: {index: 'summary', workbook: false},
      challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]
    });
    noWbService.bindRoot('root');
    noWbService.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
    expect(await prepare(noWbService, 'critic', {messageID: 'cu-off', placement: 'chat.message'})).toEqual({});

    noWbStore.close();
    store.close();
  });
});

// Unverified-premise design (2026-11-29) §2 candidate A and §4 acceptance: a refuted route names the premises it rests on,
// an assumed premise leaves an answerable open question, and every view exposes how many premises are assumed. Synthetic data only.
describe('refuted entries carry their premises (unverified-premise design §2)', () => {
  const TESTED = (ref: string) => [{statement: 'synthetic observed premise', status: 'tested', refs: [ref]}];

  it('rejects a refuted entry without premises, and premises on any other slot', async () => {
    const {service, note} = fixture();
    await expect(note('recon', {slot: 'refuted', text: 'route excluded without stating its basis'})).rejects.toThrow('refuted entries and refuted hypotheses require premises');
    for (const args of [{slot: 'facts', text: 'fact'}, {slot: 'hypotheses', text: 'h', status: 'open'}, {slot: 'questions', text: 'q'}]) {
      await expect(note('recon', {...args, premises: ASSUMED})).rejects.toThrow('premises are only accepted on refuted entries and on hypotheses with status refuted');
    }
    await expect(note('solver-a', {slot: 'candidate', text: 'c', premises: ASSUMED})).rejects.toThrow('premises are only accepted on refuted entries and on hypotheses with status refuted');
    await expect(note('recon', {observation: 'plain decision', premises: ASSUMED})).rejects.toThrow('premises require slot refuted, or slot hypotheses with status refuted');
    await expect(service.stopAll('test')).resolves.toBeUndefined();
  });

  it('rejects malformed premises: shape, status, length, count', async () => {
    const {service, note} = fixture();
    await note('recon', OPEN_QUESTION);
    const base = {slot: 'refuted', text: 'route excluded'} as const;
    for (const premises of [
      [], 'not-an-array', [{}], [{statement: 's', status: 'assumed'}], [{statement: 's', status: 'assumed', refs: [], extra: 1}],
      [{statement: '   ', status: 'assumed', refs: []}], [{statement: 'x'.repeat(81), status: 'assumed', refs: []}],
      [{statement: 's', status: 'maybe', refs: []}], [{statement: 's', status: 'assumed', refs: 'not-an-array'}],
      Array.from({length: 5}, () => ASSUMED[0]),
    ]) await expect(note('recon', {...base, premises} as any)).rejects.toThrow();
    expect((await note('recon', {...base, premises: ASSUMED})).id).toBeGreaterThan(0);
    // Four premises is the cap and is accepted.
    expect((await note('recon', {...base, premises: Array.from({length: 4}, () => ASSUMED[0])})).id).toBeGreaterThan(0);
    await service.stopAll('test');
  });

  it('requires an open question when a premise is assumed, and accepts one added, named or already present', async () => {
    const {service, note} = fixture();
    // No question anywhere: refused.
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: ASSUMED})).rejects.toThrow('requires an open question');
    // Named in related_ids: accepted.
    const q = await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: ASSUMED, related_ids: [q.id]})).resolves.toMatchObject({id: expect.any(Number)});
    // A question that was open but is later closed no longer supports a new assumed-premise refutation.
    await note('recon', {slot: 'questions', text: 'settled', status: 'answered', supersedes: q.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded again', premises: ASSUMED})).rejects.toThrow('requires an open question');
    await service.stopAll('test');
  });

  it('naming a question that was later answered or dropped in related_ids does not satisfy the open-question check', async () => {
    const {service, note} = fixture();
    const HYP = {slot: 'hypotheses', text: 'synthetic hypothesis', status: 'refuted'} as const;
    // Q1 open, then answered by a superseding entry; no other open question exists.
    const q1 = await note('recon', OPEN_QUESTION);
    await note('recon', {slot: 'questions', text: 'settled', status: 'answered', supersedes: q1.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: ASSUMED, related_ids: [q1.id]})).rejects.toThrow('requires an open question');
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q1.id]})).rejects.toThrow('requires an open question');
    // Q2 open, then dropped by a superseding entry: the old id is refused the same way.
    const q2 = await note('recon', OPEN_QUESTION);
    await note('recon', {slot: 'questions', text: 'no longer relevant', status: 'dropped', supersedes: q2.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: ASSUMED, related_ids: [q2.id]})).rejects.toThrow('requires an open question');
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q2.id]})).rejects.toThrow('requires an open question');
    // Q3 still open and not superseded: naming it is accepted.
    const q3 = await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: ASSUMED, related_ids: [q3.id]})).resolves.toMatchObject({id: expect.any(Number)});
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q3.id]})).resolves.toMatchObject({id: expect.any(Number)});
    await service.stopAll('test');
  });

  it('a tested premise must cite one of the entry\'s own evidence refs; the host checks presence, not truth', async () => {
    const {service, note} = fixture();
    await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', evidence_refs: ['artifact:synthetic-ref-1'], premises: TESTED('artifact:synthetic-ref-1')})).rejects.toThrow('evidence_refs must be complete refs');
    // The ref validator rejects an unknown ref before premises are checked; a known ref is only available after a publish, so assert the ordering the other way:
    // a tested premise naming a ref that is not on the entry is refused even when the entry has valid-looking refs of its own.
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: [{statement: 's', status: 'tested', refs: ['artifact:not-on-entry']}]})).rejects.toThrow();
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', premises: [{statement: 's', status: 'tested', refs: []}]})).rejects.toThrow('a tested premise cites at least one');
    await service.stopAll('test');
  });

  it('presents premises per role: Solver and Critic read them, the Coordinator and short rows only learn counts', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const mixed = await note('solver-a', {slot: 'refuted', text: 'route excluded on one observed and one assumed premise', premises: [...ASSUMED, {statement: 'assumed too', status: 'assumed', refs: []}]});
    const rows = store.allRecords('A', 'X');
    expect((rows.find(r => Number(r.id) === mixed.id) as any).note_json.premises).toHaveLength(2);

    const solver = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(solver.slots.refuted).toEqual([expect.objectContaining({id: mixed.id, premises: expect.arrayContaining([expect.objectContaining({status: 'assumed'})])})]);
    expect(solver.slots.refuted[0]).not.toHaveProperty('assumed_count');

    const coordinator = coordinatorProjection([{id: 'X', rows, host: {submission: null, packages: [], completions: [], executions: {}}}], 30, (t: string) => t).view as any;
    const cEntry = coordinator.challenges[0].slots.refuted.find((e: any) => e.id === mixed.id);
    expect(cEntry).toMatchObject({premises_count: 2, assumed_count: 2});
    expect(cEntry).not.toHaveProperty('premises');

    const critic = coordinatorProjection([{id: 'X', rows, host: {submission: null, packages: [], completions: [], executions: {}}}], 30, (t: string) => t, undefined, 'recovery-critic').view as any;
    const kEntry = critic.challenges[0].slots.refuted.find((e: any) => e.id === mixed.id);
    // The Critic reads the text of assumed premises (what it must review) plus counts; it does not receive the premises array itself.
    expect(kEntry).toMatchObject({premises_count: 2, assumed_count: 2, assumed_premises: ['synthetic assumption behind the refutation', 'assumed too']});
    expect(kEntry).not.toHaveProperty('premises');
    await service.stopAll('test');
  });

  it('under view pressure the assumed count survives on short rows; a tested premise reaches the Critic only as a short tested_premises summary', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    // Four premises per entry, three of them assumed, each at the statement cap: the densest legal refuted entry.
    const dense = [...Array.from({length: 3}, (_, i) => ({statement: `assumed ${i} `.padEnd(80, 'a'), status: 'assumed', refs: []})), {statement: 'observed '.padEnd(80, 'o'), status: 'assumed', refs: []}];
    for (let i = 0; i < 24; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), premises: dense});
    const rows = store.allRecords('A', 'X');
    const host = {submission: null, packages: [], completions: [], executions: []} as never;
    const critic = coordinatorProjection([{id: 'X', rows, host}], 30, (t: string) => t, undefined, 'recovery-critic');
    const refuted = (critic.view as any).challenges[0].slots.refuted;
    // r22: the Critic view has its own 12000-char budget; the Coordinator keeps 8000.
    expect(critic.chars).toBeLessThanOrEqual(12000);
    expect((critic.view as any).coverage.max_chars).toBe(12000);
    // Every presented refuted row, full or short, still says how many assumptions stand behind it.
    expect(refuted.length).toBeGreaterThan(0);
    for (const e of refuted) expect(e).toMatchObject({premises_count: 4, assumed_count: 4});
    expect(refuted.some((e: any) => Array.isArray(e.assumed_premises))).toBe(true);
    const coordinator = coordinatorProjection([{id: 'X', rows, host}], 30, (t: string) => t);
    expect(coordinator.chars).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(coordinator.view)).not.toContain('assumed_premises');

    // Role-review design §2.2 (C2): a tested premise reaches the Critic full row as {statement, ref_kinds} only, never as assumed_premises,
    // and never reaches the Coordinator. A real published artifact supplies the evidence ref, as in any run.
    await service.handle('recon', 'tool.execute', {tool: 'workspace.write', callID: 'ww-p', messageID: 'wm-p', args: {path: 'work/premise.txt', content: 'synthetic settling observation'}});
    const pub = await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: 'ap-p', messageID: 'am-p', args: {source: 'file', path: 'work/premise.txt'}}) as {ref: string};
    const testedOnly = await note('solver-a', {slot: 'refuted', text: 'route excluded on an observed premise', evidence_refs: [pub.ref], premises: [{statement: 'observed premise text', status: 'tested', refs: [pub.ref]}]});
    const rows2 = store.allRecords('A', 'X');
    const critic2 = coordinatorProjection([{id: 'X', rows: rows2, host}], 30, (t: string) => t, undefined, 'recovery-critic').view as any;
    const tEntry = critic2.challenges[0].slots.refuted.find((e: any) => e.id === testedOnly.id);
    expect(tEntry).toMatchObject({premises_count: 1, assumed_count: 0});
    expect(tEntry).not.toHaveProperty('assumed_premises');
    expect(tEntry.tested_premises).toEqual([{statement: 'observed premise text', ref_kinds: ['unknown']}]);
    expect(JSON.stringify(coordinatorProjection([{id: 'X', rows: rows2, host}], 30, (t: string) => t).view)).not.toContain('observed premise text');
    await service.stopAll('test');
  });
});

// Unverified-premise design §2/§6 (2026-11-29): a hypothesis marked `status: refuted` is a refutation like any `refuted` entry and
// follows the same premise rule, so the status value is not an exit around the gate. Synthetic data only.
describe('refuted hypotheses carry their premises like refuted entries (unverified-premise design §6)', () => {
  const HYP = {slot: 'hypotheses', text: 'synthetic hypothesis', status: 'refuted'} as const;
  const HOST = {submission: null, packages: [], completions: [], executions: []} as never;
  async function publish(service: ControlService, tag: string) {
    await service.handle('recon', 'tool.execute', {tool: 'workspace.write', callID: `ww-${tag}`, messageID: `wm-${tag}`, args: {path: `work/${tag}.txt`, content: `synthetic observation ${tag}`}});
    return (await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: `ap-${tag}`, messageID: `am-${tag}`, args: {source: 'file', path: `work/${tag}.txt`}}) as {ref: string}).ref;
  }

  it('(a) rejects a refuted hypothesis without premises, from either role that can write hypotheses', async () => {
    const {service, note} = fixture();
    await expect(note('recon', HYP)).rejects.toThrow('refuted hypotheses require premises');
    await expect(note('solver-a', HYP)).rejects.toThrow('refuted hypotheses require premises');
    await expect(note('recon', {...HYP, premises: []})).rejects.toThrow('refuted hypotheses require premises');
    await service.stopAll('test');
  });

  it('(b) an assumed premise needs an open question: refused with none, accepted when added or named', async () => {
    const {service, note} = fixture();
    await expect(note('recon', {...HYP, premises: ASSUMED})).rejects.toThrow('requires an open question');
    const q = await note('recon', OPEN_QUESTION);
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q.id]})).resolves.toMatchObject({id: expect.any(Number)});
    // The same check applies after the question is closed.
    await note('recon', {slot: 'questions', text: 'settled', status: 'answered', supersedes: q.id});
    await expect(note('recon', {...HYP, premises: ASSUMED})).rejects.toThrow('requires an open question');
    // Superseding an open hypothesis with a refuted one stays in-slot and goes through the same check.
    const q2 = await note('recon', OPEN_QUESTION);
    const open = await note('recon', {slot: 'hypotheses', text: 'synthetic guess', status: 'open'});
    const refuted = await note('recon', {...HYP, premises: ASSUMED, supersedes: open.id, related_ids: [q2.id]});
    expect(refuted.id).toBeGreaterThan(open.id);
    await service.stopAll('test');
  });

  it('(c) a tested premise must cite a ref on this entry: empty refs and refs outside the entry are refused', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const r1 = await publish(service, 'one'), r2 = await publish(service, 'two');
    await expect(note('recon', {...HYP, premises: [{statement: 's', status: 'tested', refs: []}]})).rejects.toThrow('a tested premise cites at least one');
    await expect(note('recon', {...HYP, evidence_refs: [r1], premises: [{statement: 's', status: 'tested', refs: [r2]}]})).rejects.toThrow('a premise ref must be one of the entry');
    await expect(note('recon', {...HYP, premises: [{statement: 's', status: 'tested', refs: [r1]}]})).rejects.toThrow('a premise ref must be one of the entry');
    const ok = await note('recon', {...HYP, evidence_refs: [r1], premises: [{statement: 'observed', status: 'tested', refs: [r1]}]});
    expect((store.allRecords('A', 'X').find(r => Number(r.id) === ok.id) as any).note_json).toMatchObject({slot: 'hypotheses', status: 'refuted', premises: [{status: 'tested', refs: [r1]}]});
    // Shape rules are shared with refuted entries: statement length and count caps.
    await expect(note('recon', {...HYP, premises: [{statement: 'x'.repeat(81), status: 'assumed', refs: []}]})).rejects.toThrow();
    await expect(note('recon', {...HYP, premises: Array.from({length: 5}, () => ASSUMED[0])})).rejects.toThrow();
    await service.stopAll('test');
  });

  it('(d) open and supported hypotheses do not accept premises', async () => {
    const {service, note} = fixture();
    for (const status of ['open', 'supported']) {
      await expect(note('recon', {slot: 'hypotheses', text: 'h', status, premises: ASSUMED})).rejects.toThrow('premises are only accepted on refuted entries and on hypotheses with status refuted');
    }
    await expect(note('recon', {slot: 'facts', text: 'f', premises: ASSUMED})).rejects.toThrow('premises are only accepted');
    // Open and supported hypotheses without premises are unchanged.
    await expect(note('recon', {slot: 'hypotheses', text: 'h', status: 'open'})).resolves.toHaveProperty('id');
    await expect(note('recon', {slot: 'hypotheses', text: 'h2', status: 'supported'})).resolves.toHaveProperty('id');
    await service.stopAll('test');
  });

  it('(e) views: Solver reads the premises, the Coordinator only counts, the Critic counts plus assumed text', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const h = await note('solver-a', {...HYP, premises: [...ASSUMED, {statement: 'assumed too', status: 'assumed', refs: []}]});
    const rows = store.allRecords('A', 'X');
    const solver = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(solver.slots.hypotheses).toEqual([expect.objectContaining({id: h.id, status: 'refuted', premises: expect.arrayContaining([expect.objectContaining({status: 'assumed'})])})]);
    const recon = workbookView(rows, 'recon', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    expect(recon.slots.hypotheses[0].premises).toHaveLength(2);

    const coordinator = coordinatorProjection([{id: 'X', rows, host: HOST}], 30, (t: string) => t).view as any;
    const cEntry = coordinator.challenges[0].slots.hypotheses.find((e: any) => e.id === h.id);
    expect(cEntry).toMatchObject({premises_count: 2, assumed_count: 2});
    expect(cEntry).not.toHaveProperty('premises');
    expect(cEntry).not.toHaveProperty('assumed_premises');

    const critic = coordinatorProjection([{id: 'X', rows, host: HOST}], 30, (t: string) => t, undefined, 'recovery-critic').view as any;
    const kEntry = critic.challenges[0].slots.hypotheses.find((e: any) => e.id === h.id);
    expect(kEntry).toMatchObject({premises_count: 2, assumed_count: 2, assumed_premises: ['synthetic assumption behind the refutation', 'assumed too']});
    expect(kEntry).not.toHaveProperty('premises');
    await service.stopAll('test');
  });

  it('(f) under dense short-row pressure the counts stay; the Critic view stays within 12000 and the Coordinator view within 8000 characters', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const dense = Array.from({length: 4}, (_, i) => ({statement: `assumed ${i} `.padEnd(80, 'a'), status: 'assumed', refs: []}));
    for (let i = 0; i < 12; i++) await note('solver-a', {slot: 'hypotheses', text: `hypothesis ${i} `.padEnd(120, 'h'), status: 'refuted', premises: dense});
    for (let i = 0; i < 20; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), premises: dense});
    const rows = store.allRecords('A', 'X');
    const critic = coordinatorProjection([{id: 'X', rows, host: HOST}], 30, (t: string) => t, undefined, 'recovery-critic');
    expect(critic.chars).toBeLessThanOrEqual(12000);
    expect((critic.view as any).coverage.max_chars).toBe(12000);
    const hyps = (critic.view as any).challenges[0].slots.hypotheses;
    expect(hyps.length).toBeGreaterThan(0);
    for (const e of hyps) expect(e).toMatchObject({premises_count: 4, assumed_count: 4});
    const coordinator = coordinatorProjection([{id: 'X', rows, host: HOST}], 30, (t: string) => t);
    expect(coordinator.chars).toBeLessThanOrEqual(8000);
    for (const e of (coordinator.view as any).challenges[0].slots.hypotheses) expect(e).toMatchObject({premises_count: 4, assumed_count: 4});
    // The Solver short rows carry the counts too.
    const solver = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}});
    expect(solver.short_ids.length).toBeGreaterThan(0);
    for (const e of (solver.view as any).slots.hypotheses.filter((x: any) => x.truncated)) expect(e).toMatchObject({premises_count: 4, assumed_count: 4});
    await service.stopAll('test');
  });
});

// Unverified-premise design §2 candidate B: closed questions stay visible to stop decisions and the Recovery Critic. Synthetic data only.
describe('workbook.entry audit events (unverified-premise design §2, candidate B)', () => {
  const entries = (service: ControlService) => ((service as any).audit as any[]).filter(r => r.op === 'workbook.entry');
  const publish = async (service: ControlService) => {
    await service.handle('recon', 'tool.execute', {tool: 'workspace.write', callID: 'ww1', messageID: 'wm1', args: {path: 'work/probe.txt', content: 'synthetic probe observation'}});
    return ((await service.handle('recon', 'tool.execute', {tool: 'artifact.publish', callID: 'ap1', messageID: 'am1', args: {source: 'file', path: 'work/probe.txt'}})) as {ref: string}).ref;
  };

  it('records slot, id, sequence, effective status, supersedes and premise counts after a successful slotted write', async () => {
    const {store, service, note} = fixture();
    const ref = await publish(service);
    const fact = await note('recon', {slot: 'facts', text: 'plain fact'});
    const q = await note('recon', {slot: 'questions', text: 'open by default'});
    const closed = await note('recon', {slot: 'questions', text: 'closed again', status: 'dropped', supersedes: q.id});
    await note('recon', OPEN_QUESTION);
    const refuted = await note('solver-a', {slot: 'refuted', text: 'route excluded', evidence_refs: [ref], premises: [{statement: 'seen', status: 'tested', refs: [ref]}, {statement: 'assumed', status: 'assumed', refs: []}]});
    const hyp = await note('solver-a', {slot: 'hypotheses', text: 'hypothesis refuted', status: 'refuted', evidence_refs: [ref], premises: [{statement: 'seen', status: 'tested', refs: [ref]}]});
    const open = await note('solver-a', {slot: 'hypotheses', text: 'plain hypothesis', status: 'open'});
    const events = entries(service);
    expect(events).toHaveLength(7);
    const detail = (id: number) => events.find(r => r.detail.id === id).detail;
    expect(detail(fact.id)).toEqual({challenge: 'X', slot: 'facts', id: fact.id, sequence: fact.sequence, text: 'plain fact', execution: 'ex-recon'});
    expect(detail(q.id)).toMatchObject({slot: 'questions', status: 'open'});
    expect(detail(closed.id)).toMatchObject({slot: 'questions', status: 'dropped', supersedes: q.id, sequence: closed.sequence});
    expect(detail(refuted.id)).toMatchObject({slot: 'refuted', premises_tested: 1, premises_assumed: 1});
    expect(detail(refuted.id)).not.toHaveProperty('status');
    expect(detail(hyp.id)).toMatchObject({slot: 'hypotheses', status: 'refuted', premises_tested: 1, premises_assumed: 0});
    expect(detail(open.id)).not.toHaveProperty('premises_tested');
    // The author role and challenge come from the binding and scope, not from the event body.
    expect(events.find(r => r.detail.id === fact.id)).toMatchObject({sessionID: 'recon', role: 'recon', allow: true});
    await service.stopAll('test');
    store.close();
  });

  it('records no event for handoffs, decisions without slot, or refused writes', async () => {
    const {store, service, note} = fixture();
    await note('recon', {kind: 'handoff', observation: 'handoff'});
    await note('recon', {observation: 'plain recon decision'});
    await expect(note('recon', {slot: 'refuted', text: 'no premises'})).rejects.toThrow('require premises');
    await expect(note('solver-a', {slot: 'facts', text: 'x', supersedes: 99999})).rejects.toThrow();
    await expect(note('engineer', {slot: 'candidate', text: 'engineer entry'})).rejects.toThrow('tool not permitted');
    expect(entries(service)).toEqual([]);
    await note('recon', {slot: 'facts', text: 'accepted'});
    expect(entries(service)).toHaveLength(1);
    await service.stopAll('test');
    store.close();
  });

  it('records the Coordinator\'s questions writes with the named challenge', async () => {
    const {store, service} = fixture();
    const q = await coordinatorNote(service, {challenge: 'Y', slot: 'questions', text: 'coordinator question'});
    const closed = await coordinatorNote(service, {challenge: 'Y', slot: 'questions', text: 'coordinator closes it', status: 'answered', supersedes: q.id});
    const events = entries(service);
    expect(events.map(r => r.detail)).toEqual([
      {challenge: 'Y', slot: 'questions', id: q.id, sequence: q.sequence, status: 'open', text: 'coordinator question', execution: null},
      {challenge: 'Y', slot: 'questions', id: closed.id, sequence: closed.sequence, status: 'answered', supersedes: q.id, text: 'coordinator closes it', execution: null}]);
    expect(events[0]).toMatchObject({role: 'coordinator', sessionID: 'root'});
    await expect(coordinatorNote(service, {challenge: 'Y', slot: 'facts', text: 'refused'})).rejects.toThrow();
    expect(entries(service)).toHaveLength(2);
    store.close();
  });

  it('cleans the reason and truncates it to one Coordinator line', async () => {
    const {store, service, note} = fixture();
    const long = `closed because ${RUN_SECRET} flag{synthetic} ` + 'x'.repeat(200);
    await note('recon', {slot: 'questions', text: long, status: 'dropped'});
    const text = entries(service)[0].detail.text as string;
    expect(Array.from(text).length).toBeLessThanOrEqual(120);
    expect(text.endsWith('…')).toBe(true);
    expect(text).not.toContain(RUN_SECRET);
    expect(text).not.toContain('flag{synthetic}');
    expect(text).toContain('closed because');
    store.close();
  });

  it('feeds progress.read workbookClosures: only closed questions, the latest 8, reason truncated, empty without closures', async () => {
    const {store, service, note} = fixture();
    const digest = () => progressDigest((service as any).audit, {runId: 'A', redactions: [RUN_SECRET]}) as any;
    expect(digest().workbookClosures).toEqual([]);
    await note('recon', {slot: 'facts', text: 'a fact'});
    const open = await note('recon', {slot: 'questions', text: 'stays open'});
    expect(digest().workbookClosures).toEqual([]);
    const ids: number[] = [];
    for (let i = 0; i < 10; i++) {
      const q = await note('recon', {slot: 'questions', text: `q${i}`});
      const c = await note('recon', {slot: 'questions', text: `${i} ${'r'.repeat(200)}`, status: i % 2 ? 'answered' : 'dropped', supersedes: q.id});
      ids.push(c.id);
    }
    await note('solver-a', {slot: 'hypotheses', text: 'a hypothesis is not a question closure', status: 'open'});
    const closures = digest().workbookClosures;
    expect(closures).toHaveLength(8);
    expect(closures.map((c: any) => c.id)).toEqual(ids.slice(-8));
    expect(closures.map((c: any) => c.status)).toEqual(ids.slice(-8).map((_, k) => (k + 2) % 2 ? 'answered' : 'dropped'));
    for (const c of closures) {
      expect(Object.keys(c).sort()).toEqual(['id', 'reason', 'seq', 'status']);
      expect(Array.from(c.reason).length).toBeLessThanOrEqual(120);
      expect(c.id).not.toBe(open.id);
    }
    expect(closures.map((c: any) => c.seq)).toEqual([...closures.map((c: any) => c.seq)].sort((a, b) => a - b));
    store.close();
  });
});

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
    for (let i = 0; i < 24; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), premises: dense});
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
    service.bindings.set('critic', {sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now()});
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
    const {createCtfAgentHooks} = await import('../../apps/opencode-plugin/src/index.js');
    const hooks = createCtfAgentHooks({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'progress.read']});
    expect(hooks.tool!['ctf_recon_note']!.description).toContain('at most 200 characters');
    expect(hooks.tool!['ctf_progress_read']!.description).toContain('unreviewedRefutations');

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
      slot: 'refuted', text: 'excluded on static file plus lesson only',
      evidence_refs: [fileRef, lessonRef],
      premises: [{statement: 'secret tested premise wording must not reach Critic', status: 'tested', refs: [fileRef, lessonRef]}]
    });
    const execBacked = await note('solver-a', {
      slot: 'hypotheses', text: 'refuted with genuine job execution evidence', status: 'refuted',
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

    await service.stopAll('test');
    store.close();
  });

  it('Gap 4 & Gap 5: marks pre_critic_refs chronology, surfaces unreviewed_refutations across deltas, and clears them on Critic progress.note', async () => {
    const {store, service, note} = fixture();
    withCritic(service);
    const oldScanRef = await publishJob(service, 'old-scan');
    const firstRefuted = await note('solver-a', {
      slot: 'refuted', text: 'pre-critic exclusion citing old scan',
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
      slot: 'refuted', text: 'new exclusion still built on pre-critic scan',
      evidence_refs: [oldScanRef, postCriticRef],
      premises: [{statement: 'combined prior scan and new read', status: 'tested', refs: [oldScanRef, postCriticRef]}]
    });
    const cleanNew = await note('solver-a', {
      slot: 'hypotheses', text: 'clean post-critic refutation using new evidence only', status: 'refuted',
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
      slot: 'refuted', text: 'replaced post-critic exclusion', supersedes: mixedNew.id,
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
