import {describe,expect,it} from 'vitest';
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ExperienceStore, NoteRefused, checkWorkbookEntry} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {progressDigest} from '../../apps/launcher/src/progress-ledger.js';
import {workbookView, workbookBase, workbookDelta, activeEntries, liveWorkbookEntries, invalidatedRefutations, coordinatorView as coordinatorProjection} from '../../apps/launcher/src/workbook.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {createWorkbookFixture, openWorkbookStore, WORKBOOK_RUN_SECRET, WORKBOOK_SECRET, coordinatorView, workbookSection as section} from './helpers/workbook-fixtures.js';
import { parseContext as body, prepareContext as prepare } from './helpers/control-service-harness.js';

// Team-decision design §6.1: workbook entries, supersede rules, fold, caps and injection. Synthetic data only.
// Critic closed_questions and the claim escalation / provenance / review closure suites live in workbook-provenance-and-evidence.
// Unverified-premise design §2: every refuted entry names its premises. ASSUMED needs an open question on the challenge.
const ASSUMED = [{statement: 'synthetic assumption behind the refutation', status: 'assumed', refs: []}];
const OPEN_QUESTION = {slot: 'questions', text: 'synthetic question that would settle the assumption'};
const SCOPE = 'synthetic tested scope';
const SECRET = WORKBOOK_SECRET;
const RUN_SECRET = WORKBOOK_RUN_SECRET;
// Per-case cleanup: each case gets its own registry and its own fixture (helpers/workbook-fixtures).
const cleanup = useTempCleanup();
const openStore = (path: string) => openWorkbookStore(cleanup, path);
const fixture = () => createWorkbookFixture(cleanup);
function seed(store: ExperienceStore, count: number, session = 'recon') {
  for (let i = 0; i < count; i++) {
    const scope = {run: 'A', challenge: 'X', session, call: `${session}-c${i}`, message: `${session}-m${i}`};
    store.start(scope, 'workspace.read', {path: `materials/f${i}`});
    store.finish(scope, 'completed', {data: `r${i}`});
  }
}
const texts = (view: any, slot: string) => view.slots[slot].map((e: any) => e.text);

describe('challenge workbook entries (team-decision §6.1)', () => {
  it('accepts every slot and rejects malformed entries', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'facts', text: 'service answers on the documented entry', scope: 'staging only'});
    await note('recon', {slot: 'hypotheses', text: 'input reaches the parser unchanged', status: 'open'});
    await note('recon', {slot: 'questions', text: 'which component handles uploads?'});
    await note('recon', {slot: 'refuted', text: 'default credentials do not apply', scope: SCOPE, premises: ASSUMED});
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
    await expect(note('solver-a', {slot: 'refuted', text: 'solver retires recon fact', scope: SCOPE, supersedes: r1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'hypotheses', text: 'recon rewrites solver', status: 'open', supersedes: s2.id})).rejects.toThrow('its own role');
    // hypotheses -> refuted and facts -> refuted (same role, any session) are the only cross-slot supersedes.
    const s3 = await note('solver-a', {slot: 'refuted', text: 'guess refuted by the second experiment', scope: SCOPE, supersedes: s2.id, premises: ASSUMED});
    const f1 = await note('solver-a', {slot: 'facts', text: 'solver fact'});
    await expect(note('solver-a', {slot: 'questions', text: 'fact turned into question', supersedes: f1.id})).rejects.toThrow('only hypotheses and facts may be superseded by a refuted entry');
    await expect(note('solver-b', {slot: 'refuted', text: 'fact retired', status: 'refuted', supersedes: f1.id})).rejects.toThrow('take no status; omit it');
    const f2 = await note('solver-b', {slot: 'refuted', text: 'earlier solver fact did not hold', scope: SCOPE, supersedes: f1.id, premises: ASSUMED});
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
    const refuted = await note('solver-b', {slot: 'refuted', text: 'recon guess two did not hold', scope: SCOPE, supersedes: h2.id, premises: ASSUMED});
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
    await expect(note('solver-a', {slot: 'refuted', text: 'solver retires recon fact', scope: SCOPE, supersedes: fact.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('solver-a', {slot: 'hypotheses', text: 'fact as hypothesis', status: 'open', supersedes: fact.id})).rejects.toThrow('its own role');
    const reconRefuted = await note('recon', {slot: 'refuted', text: 'recon refutation', scope: SCOPE, premises: ASSUMED});
    await expect(note('solver-a', {slot: 'refuted', text: 'solver rewrites recon refutation', scope: SCOPE, supersedes: reconRefuted.id, premises: ASSUMED})).rejects.toThrow('its own role');
    const question = await note('recon', {slot: 'questions', text: 'recon question'});
    await expect(note('solver-a', {slot: 'questions', text: 'solver answers recon question', status: 'answered', supersedes: question.id})).rejects.toThrow('its own role');
    // The reverse direction stays closed: Recon cannot supersede a Solver hypothesis, including one that closed a Recon entry.
    const s1 = await note('solver-a', {slot: 'hypotheses', text: 'solver guess', status: 'open'});
    await expect(note('recon', {slot: 'hypotheses', text: 'recon rewrites solver', status: 'refuted', scope: SCOPE, supersedes: s1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'refuted', text: 'recon retires solver guess', scope: SCOPE, supersedes: s1.id, premises: ASSUMED})).rejects.toThrow('its own role');
    await expect(note('recon', {slot: 'hypotheses', text: 'recon reopens', status: 'open', supersedes: supported.id})).rejects.toThrow('its own role');
    store.close();
  });

  it('tool descriptions state the Solver-over-Recon hypothesis supersede, direct experiment refs and the engineer assignment boundary', async () => {
    const {createPluginHarness} = await import('./helpers/v2-plugin-test-harness.js');
    const hooks = createPluginHarness({controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['recon.note', 'challenge.assign']});
    const description = (name: string) => hooks.description(name);
    expect(description('recon.note')).toContain('the Domain Solver may also supersede a Recon hypotheses entry');
    expect(description('recon.note')).toContain('cite its job/http capture ref');
    expect(description('recon.note')).toContain('source="file"');
    expect(description('recon.note')).toContain('Refuted entries/hypotheses need scope & premises');
    expect(description('recon.note')).not.toContain('optional scope');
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

// V19 B2a: refuted entries and refuted hypotheses require a non-blank scope on the entry itself; supersedes never inherits it.
describe('V19 B2a: refutation scope hard contract', () => {
  const REQUIRED = 'refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
  const REFUTED = {slot: 'refuted', text: 'route excluded', premises: ASSUMED} as const;
  const HYP_REFUTED = {slot: 'hypotheses', text: 'hypothesis refuted', status: 'refuted', premises: ASSUMED} as const;

  it('T01: checkWorkbookEntry rejects missing or blank scopes for both refutation shapes', () => {
    expect(REQUIRED.length).toBe(109);
    expect(('denied: ' + REQUIRED).length).toBe(117);
    for (const base of [REFUTED, HYP_REFUTED]) {
      for (const scope of [undefined, '', '   \t\r\n ', '\u00a0\u3000\u2028\ufeff', ' '.repeat(160)]) {
        const args = {kind: 'decision', ...base, ...(scope === undefined ? {} : {scope})};
        expect(() => checkWorkbookEntry(args), JSON.stringify(scope)).toThrow(NoteRefused);
        expect(() => checkWorkbookEntry(args), JSON.stringify(scope)).toThrow(REQUIRED);
      }
    }
  });

  it('T02: scope length boundaries, defensive type checks and exact stored value without trimming', async () => {
    const withScope = (scope: string) => ({kind: 'decision', ...REFUTED, scope});
    expect(checkWorkbookEntry(withScope('s'.repeat(160)))).toMatchObject({slot: 'refuted'});
    expect(checkWorkbookEntry(withScope('🧪'.repeat(80)))).toMatchObject({slot: 'refuted'});
    expect(checkWorkbookEntry(withScope('  scoped  '))).toMatchObject({slot: 'refuted'});
    for (const [scope, length] of [['s'.repeat(161), 161], [' '.repeat(161), 161], [' ' + 's'.repeat(160), 161], ['🧪'.repeat(81), 162]] as const) {
      expect(() => checkWorkbookEntry(withScope(scope))).toThrow(`workbook scope exceeds 160 characters (scope: ${length} characters, limit 160)`);
    }
    // @ts-expect-error scope is typed string; direct callers can still pass a non-string at runtime.
    expect(() => checkWorkbookEntry({kind: 'decision', slot: 'refuted', text: 'route excluded', scope: 123, premises: ASSUMED})).toThrow(NoteRefused);
    // @ts-expect-error scope is typed string; direct callers can still pass null at runtime.
    expect(() => checkWorkbookEntry({kind: 'decision', slot: 'refuted', text: 'route excluded', scope: null, premises: ASSUMED})).toThrow('scope must be a string');

    const {store, note} = fixture();
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: 123, premises: ASSUMED})).rejects.toThrow('scope must be string, received number');
    await note('recon', OPEN_QUESTION);
    const spaced = '  scoped  ';
    const written = await note('recon', {slot: 'refuted', text: 'route excluded with spaced scope', scope: spaced, premises: ASSUMED});
    const stored = store.allRecords('A', 'X').find(r => Number(r.id) === written.id)!.note_json;
    expect(stored.scope).toBe(spaced);
    const hyp = await note('recon', {slot: 'hypotheses', text: 'refuted hypothesis with spaced scope', status: 'refuted', scope: spaced, premises: ASSUMED});
    expect(store.allRecords('A', 'X').find(r => Number(r.id) === hyp.id)!.note_json.scope).toBe(spaced);
    store.close();
  });

  it('T03: earlier field errors keep priority over a missing scope, and overlong scope wins over a bad premise', () => {
    const check = (args: Parameters<typeof checkWorkbookEntry>[0]) => () => checkWorkbookEntry(args);
    expect(check({kind: 'decision', slot: undefined, scope: SCOPE, text: 'x'})).toThrow('text, status, scope and supersedes require slot');
    expect(check({kind: 'handoff', ...REFUTED})).toThrow('a workbook entry must be a decision, not a handoff');
    expect(check({kind: 'decision', ...REFUTED, text: '   '})).toThrow('a workbook entry requires text');
    expect(check({kind: 'decision', ...REFUTED, text: 'x'.repeat(301)})).toThrow('workbook text exceeds 300 characters');
    expect(check({kind: 'decision', ...REFUTED, scope: 's'.repeat(161)})).toThrow('(scope: 161 characters, limit 160)');
    expect(check({kind: 'decision', ...REFUTED, scope: 's'.repeat(161), premises: [{statement: 'p'.repeat(81), status: 'assumed', refs: []}]})).toThrow('(scope: 161 characters, limit 160)');
    expect(check({kind: 'decision', ...REFUTED, test: 'synthetic test'})).toThrow('test is only accepted on hypotheses entries');
    expect(check({kind: 'decision', ...REFUTED, prediction: 'synthetic prediction'})).toThrow('prediction is only accepted on hypotheses entries');
    expect(check({kind: 'decision', ...REFUTED, status: 'refuted'})).toThrow('refuted entries take no status; omit it');
    expect(check({kind: 'decision', slot: 'refuted', text: 'route excluded'})).toThrow('refuted entries and refuted hypotheses require premises');
    expect(check({kind: 'decision', slot: 'hypotheses', text: 'hypothesis refuted', status: 'refuted'})).toThrow('refuted entries and refuted hypotheses require premises');
    expect(check({kind: 'decision', ...REFUTED, premises: [{}]})).toThrow('each premise has exactly the fields statement, status and refs');
    expect(check({kind: 'decision', ...REFUTED, premises: [{statement: 'p'.repeat(81), status: 'assumed', refs: []}]})).toThrow('(premises[0].statement: 81 characters, limit 80)');
    expect(check({kind: 'decision', ...REFUTED, premises: [{statement: 's', status: 'tested', refs: ['artifact:not-on-entry']}]})).toThrow('a premise ref must be one of the entry\'s own evidence_refs');
    expect(check({kind: 'decision', slot: 'hypotheses', text: 'h'})).toThrow('hypotheses entries require status (open|supported|refuted)');
    expect(check({kind: 'decision', slot: 'hypotheses', text: 'h', status: 'maybe'})).toThrow('hypotheses status must be one of open|supported|refuted');
    // filter checks (step 7) also precede the scope gate.
    expect(check({kind: 'decision', ...REFUTED, filter: '   '})).toThrow('filter cannot be empty');
    expect(check({kind: 'decision', ...REFUTED, filter: 'f'.repeat(121)})).toThrow('(filter: 121 characters, limit 120)');
    expect(check({kind: 'decision', ...HYP_REFUTED, filter: ''})).toThrow('filter cannot be empty');
    // Only after premises pass does the missing scope surface.
    expect(check({kind: 'decision', ...REFUTED})).toThrow(REQUIRED);
    expect(check({kind: 'decision', ...HYP_REFUTED})).toThrow(REQUIRED);
  });

  it('T04: non-refutation slots keep scope optional and still enforce its length', async () => {
    const {store, note} = fixture();
    const writes: Array<[string, Record<string, unknown>]> = [
      ['recon', {slot: 'facts', text: 'synthetic fact'}],
      ['recon', {slot: 'hypotheses', status: 'open', text: 'synthetic open hypothesis', test: 'synthetic test'}],
      ['recon', {slot: 'hypotheses', status: 'supported', text: 'synthetic supported hypothesis'}],
      ['recon', {slot: 'questions', status: 'open', text: 'synthetic open question'}],
      ['recon', {slot: 'questions', status: 'answered', text: 'synthetic answered question'}],
      ['recon', {slot: 'questions', status: 'dropped', text: 'synthetic dropped question'}],
      ['solver-a', {slot: 'candidate', status: 'proposed', text: 'synthetic proposed candidate'}],
      ['solver-a', {slot: 'candidate', status: 'withdrawn', text: 'synthetic withdrawn candidate'}],
    ];
    for (const [session, args] of writes) {
      const result = await note(session, args);
      expect(result).toHaveProperty('id');
      expect(JSON.stringify(result.warnings ?? [])).not.toContain('scope');
    }
    await expect(note('recon', {observation: 'plain decision without slot'})).resolves.toHaveProperty('id');
    await expect(note('recon', {kind: 'handoff', observation: 'handoff without slot'})).resolves.toBeDefined();
    await expect(note('recon', {slot: 'facts', text: 'overlong scope fact', scope: 's'.repeat(161)})).rejects.toThrow('(scope: 161 characters, limit 160)');
    expect(() => checkWorkbookEntry({kind: 'decision', slot: 'facts', text: 'fact', scope: 's'.repeat(161)})).toThrow('(scope: 161 characters, limit 160)');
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
    const {createPluginHarness} = await import('./helpers/v2-plugin-test-harness.js');
    const {store, service} = fixture();
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
      catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
    });
    try {
      const h = createPluginHarness({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'recon.read']});
      const entry = await service.handle('recon', 'tool.execute', {tool: 'recon.note', callID: 'e1', messageID: 'rm1', args: {slot: 'hypotheses', text: 'hypothesis handed to the solver', status: 'open'}}) as any;
      const prompt = await h.prompt({sessionID: 'solver-a', agent: 'domain-solver', messageID: 'su1', text: 'dispatch'});
      expect(prompt.startsWith('dispatch\n\n')).toBe(true);
      const appended = body(prompt.slice('dispatch\n\n'.length));
      expect(appended.workbook.slots.hypotheses).toEqual([expect.objectContaining({id: entry.id, role: 'recon', status: 'open', text: 'hypothesis handed to the solver'})]);
      await h.context({sessionID: 'solver-a', agent: 'domain-solver', messageID: 'su1', model: {providerID: 'stub', id: 'scripted'}});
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

describe('V19 B2a: legacy unscoped SQLite rows', () => {
  const REQUIRED = 'refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
  it('T10: legacy unscoped refuted and refuted-hypothesis rows still project, stay out of unreviewed_refutations without audit, and are superseded only with a new scope', async () => {
    const {store, service, note} = fixture();
    const legacyRefuted = rawEntry(store, 'X', {kind: 'decision', slot: 'refuted', text: 'legacy unscoped refuted entry'});
    const legacyHyp = rawEntry(store, 'X', {kind: 'decision', slot: 'hypotheses', text: 'legacy unscoped refuted hypothesis', status: 'refuted'});
    const rows = store.allRecords('A', 'X');
    const page = store.records('A', 'X', {kind: 'decision', limit: 40});
    const byId = new Map(page.records.map(r => [Number(r.id), r]));
    expect(byId.get(legacyRefuted)?.note_json).toMatchObject({slot: 'refuted', text: 'legacy unscoped refuted entry'});
    expect(byId.get(legacyRefuted)?.note_json).not.toHaveProperty('scope');
    expect(byId.get(legacyHyp)?.note_json).toMatchObject({slot: 'hypotheses', status: 'refuted'});
    const host = {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}};
    const solverView = workbookView(rows, 'domain-solver', host).view;
    expect((solverView.slots.refuted ?? []).map(e => e.id)).toContain(legacyRefuted);
    expect((solverView.slots.hypotheses ?? []).map(e => e.id)).toContain(legacyHyp);
    const challenges = [{id: 'X', rows, host: {submission: null, packages: [], completions: [], executions: {}} as never}];
    for (const role of ['coordinator', 'recovery-critic'] as const) {
      const projected = coordinatorProjection(challenges, 30, (t: string) => t, undefined, role).view;
      const challengeView = projected.challenges.find(c => c.challenge === 'X');
      if (!challengeView || !('slots' in challengeView)) throw new Error('expected full challenge view');
      expect((challengeView.slots.refuted ?? []).map(e => e.id)).toContain(legacyRefuted);
      expect((challengeView.slots.hypotheses ?? []).map(e => e.id)).toContain(legacyHyp);
    }
    // Raw rows have no successful workbook.entry audit, so stopReadiness keeps them out of unreviewed_refutations.
    const readiness = service.stopReadiness('X', 1_700_000_000_000);
    expect(readiness.ids.unreviewed_refutations ?? []).toEqual([]);
    const {payload} = await coordinatorView(service);
    expect(section(payload, 'X')).not.toHaveProperty('unreviewed_refutations');

    // A new unscoped refutation cannot supersede either legacy row; both stay active.
    await expect(note('recon', {slot: 'refuted', text: 'replacement without scope', supersedes: legacyRefuted, premises: ASSUMED})).rejects.toThrow(REQUIRED);
    await expect(note('recon', {slot: 'hypotheses', status: 'refuted', text: 'hypothesis replacement without scope', supersedes: legacyHyp, premises: ASSUMED})).rejects.toThrow(REQUIRED);
    const activeAfterRefusals = activeEntries(store.allRecords('A', 'X')).map(e => e.id);
    expect(activeAfterRefusals).toEqual(expect.arrayContaining([legacyRefuted, legacyHyp]));

    // With its own scope and an open question, each legacy row is superseded cleanly.
    await note('recon', OPEN_QUESTION);
    const replacedRefuted = await note('recon', {slot: 'refuted', text: 'scoped replacement refutation', scope: SCOPE, supersedes: legacyRefuted, premises: ASSUMED});
    const replacedHyp = await note('recon', {slot: 'hypotheses', status: 'refuted', text: 'scoped replacement hypothesis', scope: SCOPE, supersedes: legacyHyp, premises: ASSUMED});
    const activeAfter = activeEntries(store.allRecords('A', 'X')).map(e => e.id);
    expect(activeAfter).toEqual(expect.arrayContaining([replacedRefuted.id, replacedHyp.id]));
    expect(activeAfter).not.toContain(legacyRefuted);
    expect(activeAfter).not.toContain(legacyHyp);
    store.close();
  });
});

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
    const {createPluginHarness} = await import('./helpers/v2-plugin-test-harness.js');
    const {store, service} = fixture();
    const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      try { return new Response(JSON.stringify({result: await service.handle(b.sessionID, b.operation, b.input)}), {status: 200}); }
      catch (error) { return new Response(JSON.stringify({error: String((error as Error).message)}), {status: 403}); }
    });
    try {
      const h = createPluginHarness({controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: ['recon.note', 'recon.read']});
      const q = await service.handle('solver-a', 'tool.execute', {tool: 'recon.note', callID: 'sq', messageID: 'sm', args: {slot: 'questions', text: 'does the parser accept nested input?'}}) as any;
      const toolOutput = await h.toolAfter({sessionID: 'root', tool: 'task', callID: 'task1', output: 'native', metadata: {}});
      const coordinator = body(toolOutput.output.slice('native\n'.length));
      expect(section(coordinator, 'X').slots.questions).toEqual([expect.objectContaining({id: q.id, role: 'domain-solver', text: 'does the parser accept nested input?'})]);
      await coordinatorNote(service, {challenge: 'X', slot: 'questions', text: 'answered by the last solver round', status: 'answered', supersedes: q.id});
      const prompt = await h.prompt({sessionID: 'solver-b', agent: 'domain-solver', messageID: 'su9', text: 'dispatch'});
      expect(body(prompt.slice('dispatch\n\n'.length)).workbook.slots.questions).toEqual([]);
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
      () => note('recon', {slot: 'refuted', text: 'guess refuted', scope: SCOPE, supersedes: h.id, premises: ASSUMED}),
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
      () => note('recon', {slot: 'refuted', text: 'guess refuted', scope: SCOPE, supersedes: h.id, premises: ASSUMED}),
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
    const root = cleanup.tempDir('workbook-critic-');
    const materials = join(root, 'workspace/X/materials');
    mkdirSync(materials, {recursive: true});
    const store = openStore(join(root, 'experience.sqlite'));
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
    const refuted = await note('solver-a', {slot: 'refuted', text: 'stale path refuted by test', scope: SCOPE, supersedes: oldHyp.id, evidence_refs: [ref], premises: [{statement: 'synthetic tested premise', status: 'tested', refs: [ref]}]});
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
    const noWbStore = openStore(join(root, 'no-wb.sqlite'));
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
    const base = {slot: 'refuted', text: 'route excluded', scope: 'synthetic scope'} as const;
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
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: ASSUMED})).rejects.toThrow('requires an open question');
    // Named in related_ids: accepted.
    const q = await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: ASSUMED, related_ids: [q.id]})).resolves.toMatchObject({id: expect.any(Number)});
    // A question that was open but is later closed no longer supports a new assumed-premise refutation.
    await note('recon', {slot: 'questions', text: 'settled', status: 'answered', supersedes: q.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded again', scope: SCOPE, premises: ASSUMED})).rejects.toThrow('requires an open question');
    await service.stopAll('test');
  });

  it('naming a question that was later answered or dropped in related_ids does not satisfy the open-question check', async () => {
    const {service, note} = fixture();
    const HYP = {slot: 'hypotheses', text: 'synthetic hypothesis', status: 'refuted', scope: 'synthetic scope'} as const;
    // Q1 open, then answered by a superseding entry; no other open question exists.
    const q1 = await note('recon', OPEN_QUESTION);
    await note('recon', {slot: 'questions', text: 'settled', status: 'answered', supersedes: q1.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: ASSUMED, related_ids: [q1.id]})).rejects.toThrow('requires an open question');
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q1.id]})).rejects.toThrow('requires an open question');
    // Q2 open, then dropped by a superseding entry: the old id is refused the same way.
    const q2 = await note('recon', OPEN_QUESTION);
    await note('recon', {slot: 'questions', text: 'no longer relevant', status: 'dropped', supersedes: q2.id});
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: ASSUMED, related_ids: [q2.id]})).rejects.toThrow('requires an open question');
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q2.id]})).rejects.toThrow('requires an open question');
    // Q3 still open and not superseded: naming it is accepted.
    const q3 = await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: ASSUMED, related_ids: [q3.id]})).resolves.toMatchObject({id: expect.any(Number)});
    await expect(note('recon', {...HYP, premises: ASSUMED, related_ids: [q3.id]})).resolves.toMatchObject({id: expect.any(Number)});
    await service.stopAll('test');
  });

  it('a tested premise must cite one of the entry\'s own evidence refs; the host checks presence, not truth', async () => {
    const {service, note} = fixture();
    await note('recon', OPEN_QUESTION);
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, evidence_refs: ['artifact:synthetic-ref-1'], premises: TESTED('artifact:synthetic-ref-1')})).rejects.toThrow('evidence_refs must be complete refs');
    // checkWorkbookEntry checks premise refs against the entry's own evidence_refs before store.note validates those evidence_refs;
    // a tested premise naming a ref that is not on the entry is refused with the premise-ref message.
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: [{statement: 's', status: 'tested', refs: ['artifact:not-on-entry']}]})).rejects.toThrow('a premise ref must be one of the entry\'s own evidence_refs');
    await expect(note('recon', {slot: 'refuted', text: 'route excluded', scope: SCOPE, premises: [{statement: 's', status: 'tested', refs: []}]})).rejects.toThrow('a tested premise cites at least one');
    await service.stopAll('test');
  });

  it('presents premises per role: Solver and Critic read them, the Coordinator and short rows only learn counts', async () => {
    const {service, note, store} = fixture();
    await note('recon', OPEN_QUESTION);
    const mixed = await note('solver-a', {slot: 'refuted', text: 'route excluded on one observed and one assumed premise', scope: SCOPE, premises: [...ASSUMED, {statement: 'assumed too', status: 'assumed', refs: []}]});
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
    for (let i = 0; i < 24; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), scope: SCOPE, premises: dense});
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
    const testedOnly = await note('solver-a', {slot: 'refuted', text: 'route excluded on an observed premise', scope: SCOPE, evidence_refs: [pub.ref], premises: [{statement: 'observed premise text', status: 'tested', refs: [pub.ref]}]});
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
  const HYP = {slot: 'hypotheses', text: 'synthetic hypothesis', status: 'refuted', scope: 'synthetic scope'} as const;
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
    // Missing premises still win over a missing scope: the unscoped shape keeps the premise refusal.
    await expect(note('recon', {slot: 'hypotheses', text: 'synthetic hypothesis', status: 'refuted'})).rejects.toThrow('refuted hypotheses require premises');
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
    for (let i = 0; i < 12; i++) await note('solver-a', {slot: 'hypotheses', text: `hypothesis ${i} `.padEnd(120, 'h'), status: 'refuted', scope: SCOPE, premises: dense});
    for (let i = 0; i < 20; i++) await note('solver-a', {slot: 'refuted', text: `route ${i} `.padEnd(120, 'r'), scope: SCOPE, premises: dense});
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
    const refuted = await note('solver-a', {slot: 'refuted', text: 'route excluded', scope: SCOPE, evidence_refs: [ref], premises: [{statement: 'seen', status: 'tested', refs: [ref]}, {statement: 'assumed', status: 'assumed', refs: []}]});
    const hyp = await note('solver-a', {slot: 'hypotheses', text: 'hypothesis refuted', status: 'refuted', scope: SCOPE, evidence_refs: [ref], premises: [{statement: 'seen', status: 'tested', refs: [ref]}]});
    const open = await note('solver-a', {slot: 'hypotheses', text: 'plain hypothesis', status: 'open'});
    const events = entries(service);
    expect(events).toHaveLength(7);
    const detail = (id: number) => events.find(r => r.detail.id === id).detail;
    expect(detail(fact.id)).toEqual({challenge: 'X', slot: 'facts', id: fact.id, sequence: fact.sequence, text: 'plain fact', execution: 'ex-recon',
      scope_present: false, evidence_ref_count: 0, provenance_tier: 'none'});
    expect(detail(q.id)).toMatchObject({slot: 'questions', status: 'open'});
    expect(detail(closed.id)).toMatchObject({slot: 'questions', status: 'dropped', supersedes: q.id, sequence: closed.sequence});
    expect(detail(refuted.id)).toMatchObject({slot: 'refuted', premises_tested: 1, premises_assumed: 1, scope_present: true});
    expect(detail(refuted.id)).not.toHaveProperty('status');
    expect(detail(hyp.id)).toMatchObject({slot: 'hypotheses', status: 'refuted', premises_tested: 1, premises_assumed: 0, scope_present: true});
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
      {challenge: 'Y', slot: 'questions', id: q.id, sequence: q.sequence, status: 'open', text: 'coordinator question', execution: null, scope_present: false, evidence_ref_count: 0},
      {challenge: 'Y', slot: 'questions', id: closed.id, sequence: closed.sequence, status: 'answered', supersedes: q.id, text: 'coordinator closes it', execution: null, scope_present: false,
        evidence_ref_count: 0}]);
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

describe('V18 workbook prediction and filter (WP-P4)', () => {
  it('prediction on hypotheses, filter on facts, refuted entries and refuted hypotheses; every other placement is refused with its rule', async () => {
    const {store, note} = fixture();
    await note('recon', {slot: 'hypotheses', status: 'open', text: 'synthetic hypothesis', test: 'synthetic test', prediction: 'p'.repeat(160)});
    await note('recon', {slot: 'facts', text: 'synthetic fact', filter: 'f'.repeat(120)});
    await note('recon', OPEN_QUESTION);
    await note('recon', {slot: 'refuted', text: 'synthetic refuted route', scope: SCOPE, premises: ASSUMED, filter: 'synthetic scan predicate'});
    await note('recon', {slot: 'hypotheses', status: 'refuted', text: 'synthetic refuted hypothesis', scope: SCOPE, premises: ASSUMED, filter: 'synthetic scan predicate', prediction: 'synthetic prediction'});
    const stored = store.allRecords('A', 'X').map(r => r.note_json).filter(n => n.prediction !== undefined || n.filter !== undefined);
    expect(stored.map(n => [n.slot, n.status ?? null, n.prediction?.length ?? null, n.filter?.length ?? null])).toEqual([
      ['hypotheses', 'open', 160, null], ['facts', null, null, 120], ['refuted', null, null, 24], ['hypotheses', 'refuted', 20, 24]]);
    const PREDICTION = 'prediction is only accepted on hypotheses entries', FILTER = 'filter is only accepted on facts, refuted entries and hypotheses with status refuted';
    await expect(note('recon', {slot: 'facts', text: 'ok', prediction: 'p'})).rejects.toThrow(PREDICTION);
    await expect(note('recon', {slot: 'questions', text: 'ok', prediction: 'p'})).rejects.toThrow(PREDICTION);
    await expect(note('recon', {kind: 'decision', observation: 'no slot', prediction: 'p'})).rejects.toThrow(PREDICTION);
    await expect(note('recon', {slot: 'hypotheses', status: 'open', text: 'ok', filter: 'f'})).rejects.toThrow(FILTER);
    await expect(note('recon', {slot: 'hypotheses', status: 'supported', text: 'ok', filter: 'f'})).rejects.toThrow(FILTER);
    await expect(note('recon', {slot: 'questions', text: 'ok', filter: 'f'})).rejects.toThrow(FILTER);
    await expect(note('recon', {kind: 'decision', observation: 'no slot', filter: 'f'})).rejects.toThrow(FILTER);
    await expect(note('recon', {slot: 'hypotheses', status: 'open', text: 'ok', prediction: 'p'.repeat(161)})).rejects.toThrow('(prediction: 161 characters, limit 160)');
    await expect(note('recon', {slot: 'facts', text: 'ok', filter: 'f'.repeat(121)})).rejects.toThrow('(filter: 121 characters, limit 120)');
    await expect(note('recon', {slot: 'hypotheses', status: 'open', text: 'ok', prediction: '  '})).rejects.toThrow('prediction cannot be empty');
    await expect(note('recon', {slot: 'facts', text: 'ok', filter: ''})).rejects.toThrow('filter cannot be empty');
    await expect(note('recon', {slot: 'facts', text: 'ok', filter: 7})).rejects.toThrow('filter must be string, received number');
    await expect(note('recon', {slot: 'facts', text: 'ok', colour: 'x'})).rejects.toThrow(/accepted fields: .*test, prediction, filter, supersedes/);
    store.close();
  });

  it('full rows carry the text, short and Coordinator rows only has_prediction/has_filter, the Critic reads both; history outside the rules is ignored', () => {
    let id = 0;
    const row = (note: Record<string, unknown>, role = 'recon') => ({id: ++id, sequence: id, kind: 'decision', role, note_json: note});
    const rows = [
      // History written outside the rules: a prediction on a fact, a filter on an open hypothesis, a non-string field.
      row({slot: 'facts', text: 'old fact', prediction: 'stale prediction', filter: 9}),
      row({slot: 'hypotheses', status: 'open', text: 'old hypothesis', filter: 'stale filter', prediction: 'old prediction'}),
      // An over-long stored prediction is clipped to its write limit.
      row({slot: 'hypotheses', status: 'open', text: 'long prediction', prediction: '預'.repeat(200)}),
      ...Array.from({length: 7}, (_, i) => row({slot: 'hypotheses', status: 'open', text: `hypothesis ${i}`, prediction: `prediction ${i}`})),
      row({slot: 'facts', text: 'filtered fact', filter: 'synthetic predicate'}),
    ];
    const view = workbookView(rows, 'domain-solver', {goal: {challenge: 'X', materials: [], submission: null}, candidate_host: {packages: [], completions: []}}).view as any;
    const facts = view.slots.facts, hypotheses = view.slots.hypotheses;
    expect(facts.find((e: any) => e.text === 'old fact')).not.toHaveProperty('prediction');
    expect(facts.find((e: any) => e.text === 'old fact')).not.toHaveProperty('filter');
    expect(facts.find((e: any) => e.text === 'filtered fact').filter).toBe('synthetic predicate');
    // Nine open hypotheses against a cap of eight: the oldest is a short row with flags only.
    const short = hypotheses.filter((e: any) => e.truncated);
    expect(short.map((e: any) => e.id)).toEqual([2]);
    expect(short[0]).toMatchObject({has_prediction: true});
    expect(short[0]).not.toHaveProperty('has_filter');
    expect(short[0]).not.toHaveProperty('prediction');
    const long = hypotheses.find((e: any) => e.id === 3);
    expect(Array.from(long.prediction)).toHaveLength(160);
    expect(hypotheses.find((e: any) => e.id === 4).prediction).toBe('prediction 0');

    const clean = (s: string) => s;
    const challenges = [{id: 'X', rows, host: {submission: null, packages: [], completions: [], executions: {}}}];
    const coordinator = coordinatorProjection(challenges, 10, clean).view as any, critic = coordinatorProjection(challenges, 10, clean, undefined, 'recovery-critic').view as any;
    const c = coordinator.challenges[0].slots, r = critic.challenges[0].slots;
    const byId = (list: any[], n: number) => list.find((e: any) => e.id === n);
    expect(byId(c.hypotheses, 4)).toMatchObject({has_prediction: true});
    expect(byId(c.hypotheses, 4)).not.toHaveProperty('prediction');
    expect(byId(c.facts, 11)).toMatchObject({has_filter: true});
    expect(byId(c.facts, 11)).not.toHaveProperty('filter');
    expect(byId(r.hypotheses, 4).prediction).toBe('prediction 0');
    expect(byId(r.facts, 11).filter).toBe('synthetic predicate');
    expect(byId(r.facts, 1)).not.toHaveProperty('prediction');
    expect(JSON.stringify(coordinator)).not.toContain('stale');
    expect(JSON.stringify(critic)).not.toContain('stale');
  });
});

// ---------------------------------------------------------------- V19 B2b: cross-slot invalidates, workbook fold and full-challenge reads

describe('V19 B2b: cross-slot invalidates writes, fold and full-challenge projections', () => {
  const SLOT_REFUSAL = 'invalidates is only accepted on facts entries and hypotheses with status supported';
  const EXEC_REFUSAL = 'invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
  const EXEC = (service: ControlService, challenge = 'X', kind: 'http' | 'job' = 'http', suffix = '') => {
    const ref = `synthetic-${kind}-ref-${challenge}${suffix}`;
    (service as any).outputSources.set(ref, { source: { kind, run: 'A', challenge, sessionID: 'solver-a', execution: 'ex-solver-a', resource: ref }, settled: true, seq: (service as any).seq, bytes: Buffer.from('synthetic'), complete: true });
    return ref;
  };
  const directScope = (call?: string, run = 'A', challenge = 'X', session = 'recon') => ({ run, challenge, session, ...(call === undefined ? {} : { call }) });
  const tested = (ref: string) => [{ statement: 'observed in execution output', status: 'tested', refs: [ref] }];
  const HOST = { goal: { challenge: 'X', materials: [], submission: null }, candidate_host: { packages: [], completions: [] } };

  it('T01: accepts invalidates only on facts and supported hypotheses across checkWorkbookEntry and store.note', async () => {
    expect(checkWorkbookEntry({ kind: 'decision', slot: 'facts', text: 'fact', invalidates: [2, 1] })).toEqual({ slot: 'facts', invalidates: [1, 2] });
    expect(checkWorkbookEntry({ kind: 'decision', slot: 'hypotheses', status: 'supported', text: 'hyp', invalidates: [3] })).toEqual({ slot: 'hypotheses', status: 'supported', invalidates: [3] });
    for (const args of [
      { kind: 'decision', invalidates: [1] },
      { kind: 'decision', slot: 'refuted', text: 'route', scope: SCOPE, premises: ASSUMED, invalidates: [1] },
      { kind: 'decision', slot: 'questions', text: 'q', invalidates: [1] },
      { kind: 'decision', slot: 'candidate', text: 'c', invalidates: [1] },
      { kind: 'decision', slot: 'hypotheses', status: 'open', text: 'h', invalidates: [1] },
      { kind: 'decision', slot: 'hypotheses', status: 'refuted', text: 'h', scope: SCOPE, premises: ASSUMED, invalidates: [1] },
    ]) expect(() => checkWorkbookEntry(args as Parameters<typeof checkWorkbookEntry>[0]), JSON.stringify(args)).toThrow(SLOT_REFUSAL);
    expect(() => checkWorkbookEntry({ kind: 'decision', slot: 'hypotheses', text: 'h', invalidates: [1] })).toThrow('require status');
    expect(() => checkWorkbookEntry({ kind: 'handoff', slot: 'facts', text: 'h', invalidates: [1] })).toThrow('must be a decision');

    const { store, service, note } = fixture();
    const httpRef = EXEC(service);
    const R = await note('recon', { slot: 'refuted', text: 'refuted route', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const directMatrix: Array<[Record<string, unknown>, string]> = [
      [{ invalidates: [R.id] }, SLOT_REFUSAL],
      [{ kind: 'handoff', slot: 'facts', text: 'h', invalidates: [R.id] }, 'must be a decision'],
      [{ slot: 'refuted', text: 'route', scope: SCOPE, premises: ASSUMED, invalidates: [R.id] }, SLOT_REFUSAL],
      [{ slot: 'questions', text: 'q', invalidates: [R.id] }, SLOT_REFUSAL],
      [{ slot: 'candidate', text: 'c', invalidates: [R.id] }, SLOT_REFUSAL],
      [{ slot: 'hypotheses', status: 'open', text: 'h', invalidates: [R.id] }, SLOT_REFUSAL],
      [{ slot: 'hypotheses', status: 'refuted', text: 'h', scope: SCOPE, premises: ASSUMED, invalidates: [R.id] }, SLOT_REFUSAL],
      [{ slot: 'hypotheses', text: 'h', invalidates: [R.id] }, 'require status'],
    ];
    for (const [index, [args, message]] of directMatrix.entries())
      expect(() => store.note(directScope(`direct-bad-${index}`), args, () => true, { isExecEvidence: () => true }), JSON.stringify(args)).toThrow(message);
    const directFact = store.note(directScope('direct-fact'), { slot: 'facts', text: 'direct fact', evidence_refs: [httpRef], invalidates: [R.id] }, () => true, { isExecEvidence: r => r === httpRef }) as { id: number };
    expect(directFact.id).toEqual(expect.any(Number));
    const directHyp = store.note(directScope('direct-hyp'), { slot: 'hypotheses', status: 'supported', text: 'direct supported hypothesis', evidence_refs: [httpRef], invalidates: [R.id] }, () => true, { isExecEvidence: r => r === httpRef }) as { id: number };
    expect(directHyp.id).toEqual(expect.any(Number));
    expect(await note('solver-a', { slot: 'facts', text: 'service fact', evidence_refs: [httpRef], invalidates: [R.id] })).toHaveProperty('id');
    expect(await note('solver-a', { slot: 'hypotheses', status: 'supported', text: 'supported hypothesis', evidence_refs: [httpRef], invalidates: [R.id] })).toHaveProperty('id');
    await expect(note('recon', { slot: 'questions', text: 'q', invalidates: [R.id] })).rejects.toThrow(SLOT_REFUSAL);
    store.close();
  });

  it('T02: validates raw array length before uniqueness, safe integers, same-write supersedes and stores sorted ids', async () => {
    const base = { kind: 'decision', slot: 'facts', text: 'fact' } as const;
    expect(() => checkWorkbookEntry({ ...base, invalidates: [] })).toThrow('invalidates cannot be empty; omit it or list 1 to 4 refuted entry ids');
    expect(() => checkWorkbookEntry({ ...base, invalidates: [1, 2, 3, 4, 5] })).toThrow('invalidates accepts at most 4 entry ids (invalidates: 5 items, limit 4)');
    expect(() => checkWorkbookEntry({ ...base, invalidates: [1, 1, 2, 3, 4] })).toThrow('invalidates accepts at most 4 entry ids (invalidates: 5 items, limit 4)');
    expect(() => checkWorkbookEntry({ ...base, invalidates: [1, 1] })).toThrow('invalidates must not contain duplicate entry ids');
    for (const bad of [[0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], ['1']])
      expect(() => checkWorkbookEntry({ ...base, invalidates: bad }), JSON.stringify(bad)).toThrow('invalidates must contain positive safe integer entry ids');
    expect(() => checkWorkbookEntry({ ...base, invalidates: '1' })).toThrow('invalidates must be an array of 1 to 4 positive workbook entry ids');
    expect(() => checkWorkbookEntry({ ...base, supersedes: 5, invalidates: [5] })).toThrow('invalidates cannot target entry 5 which is already being superseded by this write');

    const { store, service, note } = fixture();
    const httpRef = EXEC(service);
    const R1 = await note('recon', { slot: 'refuted', text: 'refuted one', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const R2 = await note('recon', { slot: 'refuted', text: 'refuted two', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const R3 = await note('recon', { slot: 'refuted', text: 'refuted three', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const fact = { slot: 'facts', text: 'fact', evidence_refs: [httpRef] };
    for (const bad of [[], [1, 2, 3, 4, 5], [1, 1], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], ['1'], '1'])
      await expect(note('solver-a', { ...fact, invalidates: bad }), JSON.stringify(bad)).rejects.toThrow();
    await expect(note('solver-a', { ...fact, supersedes: R1.id, invalidates: [R1.id] })).rejects.toThrow(`invalidates cannot target entry ${R1.id} which is already being superseded by this write`);
    const sorted = await note('solver-a', { ...fact, invalidates: [R3.id, R1.id, R2.id] });
    expect(store.allRecords('A', 'X').find(r => Number(r.id) === sorted.id)!.note_json.invalidates).toEqual([R1.id, R2.id, R3.id].sort((a, b) => a - b));
    const plain = await note('solver-a', { slot: 'facts', text: 'plain fact' });
    expect(store.allRecords('A', 'X').find(r => Number(r.id) === plain.id)!.note_json).not.toHaveProperty('invalidates');
    await expect(note('solver-a', { slot: 'facts', text: 'ok', colour: 'x' })).rejects.toThrow(/accepted fields: .*premises, invalidates$/);
    store.close();
  });

  it('T03: validates target existence, challenge/run, kind, refutation shape, supersede state, self replay and cross-role sources', async () => {
    const { store, service, note } = fixture();
    const httpRef = EXEC(service), httpY = EXEC(service, 'Y', 'http', '-y');
    const fact = { slot: 'facts', text: 'fact', evidence_refs: [httpRef] };
    const R = await note('solver-a', { slot: 'refuted', text: 'active refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const R2 = await note('solver-a', { slot: 'refuted', text: 'to be superseded', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const maxId = Number((store.db.prepare('SELECT MAX(id) AS id FROM recon_turns').get() as { id: number }).id);
    await expect(note('solver-a', { ...fact, invalidates: [maxId + 1] })).rejects.toThrow(`invalidates target ${maxId + 1} is not a workbook entry of this challenge`);

    const Ry = await note('recon-y', { slot: 'refuted', text: 'other challenge refuted', scope: SCOPE, evidence_refs: [httpY], premises: tested(httpY) });
    await expect(note('solver-a', { ...fact, invalidates: [Ry.id] })).rejects.toThrow(`invalidates target ${Ry.id} is not a workbook entry of this challenge`);
    const runB = store.note({ run: 'B', challenge: 'X', session: 'recon', call: 'run-b-refuted' },
      { slot: 'refuted', text: 'other run refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) }, () => true, { isExecEvidence: () => true }) as { id: number };
    await expect(note('solver-a', { ...fact, invalidates: [runB.id] })).rejects.toThrow(`invalidates target ${runB.id} is not a workbook entry of this challenge`);

    const toolScope = { run: 'A', challenge: 'X', session: 'recon', call: 'tool-target', message: 'tool-message' };
    store.start(toolScope, 'workspace.read', { path: 'work/x' });
    store.finish(toolScope, 'completed', { data: 'x' });
    const toolId = Number((store.db.prepare("SELECT id FROM recon_turns WHERE call_id='tool-target' AND kind='tool'").get() as { id: number }).id);
    await expect(note('solver-a', { ...fact, invalidates: [toolId] })).rejects.toThrow(`invalidates target ${toolId} is not a workbook entry of this challenge`);
    const handoff = await note('recon', { kind: 'handoff', observation: 'handoff' });
    await expect(note('solver-a', { ...fact, invalidates: [handoff.id] })).rejects.toThrow(`invalidates target ${handoff.id} is not a workbook entry of this challenge`);
    const plain = await note('recon', { observation: 'plain decision' });
    await expect(note('solver-a', { ...fact, invalidates: [plain.id] })).rejects.toThrow(`invalidates target ${plain.id} is not a workbook entry of this challenge`);

    const F = await note('solver-a', { slot: 'facts', text: 'non refutation fact', evidence_refs: [httpRef] });
    const Q = await note('recon', { slot: 'questions', text: 'question' });
    const C = await note('solver-a', { slot: 'candidate', text: 'candidate' });
    const Hopen = await note('solver-a', { slot: 'hypotheses', status: 'open', text: 'open hypothesis' });
    const Hsup = await note('solver-a', { slot: 'hypotheses', status: 'supported', text: 'supported hypothesis', evidence_refs: [httpRef] });
    for (const target of [F.id, Q.id, C.id, Hopen.id, Hsup.id])
      await expect(note('solver-a', { ...fact, invalidates: [target] })).rejects.toThrow(`invalidates target ${target} is not a refutation; only refuted entries and hypotheses with status refuted can be invalidated`);

    const Rsup = await note('solver-a', { slot: 'refuted', text: 'superseding refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef), supersedes: R2.id });
    await expect(note('solver-a', { ...fact, invalidates: [R2.id] })).rejects.toThrow(`invalidates target ${R2.id} is already superseded; active entry is ${Rsup.id}`);

    const self = await service.handle('solver-a', 'tool.execute', { tool: 'recon.note', callID: 'self-call', messageID: 'self-m1', args: { slot: 'facts', text: 'self fact', evidence_refs: [httpRef] } }) as { id: number };
    await expect(service.handle('solver-a', 'tool.execute', { tool: 'recon.note', callID: 'self-call', messageID: 'self-m2', args: { slot: 'facts', text: 'self fact', evidence_refs: [httpRef], invalidates: [self.id] } })).rejects.toThrow('invalidates cannot target itself');

    // Cross-role invalidation: a Solver fact invalidates Recon refuted entries and refuted hypotheses.
    await note('recon', OPEN_QUESTION);
    const reconRef = await note('recon', { slot: 'refuted', text: 'recon refuted', scope: SCOPE, premises: ASSUMED });
    const reconHyp = await note('recon', { slot: 'hypotheses', status: 'refuted', text: 'recon hypothesis refuted', scope: SCOPE, premises: ASSUMED });
    const cross = await note('solver-a', { ...fact, invalidates: [reconRef.id, reconHyp.id] });
    expect(cross).toHaveProperty('id');
    const live = liveWorkbookEntries(store.allRecords('A', 'X'));
    expect(live.find(e => e.id === reconRef.id)?.invalidated_by).toEqual([cross.id]);
    expect(live.find(e => e.id === reconHyp.id)?.invalidated_by).toEqual([cross.id]);
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).not.toContain(reconRef.id);
    store.close();
  });

  it('T06: keeps multiple live invalidating sources, restores on last supersede and never inherits invalidates', async () => {
    const { store, service, note } = fixture();
    const httpRef = EXEC(service), jobRef = EXEC(service, 'X', 'job');
    const R = await note('solver-a', { slot: 'refuted', text: 'route refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const F1 = await note('solver-a', { slot: 'facts', text: 'fact one', evidence_refs: [httpRef], invalidates: [R.id] });
    const F2 = await note('solver-a', { slot: 'hypotheses', status: 'supported', text: 'supported two', evidence_refs: [jobRef], invalidates: [R.id] });
    const byId = (id: number) => liveWorkbookEntries(store.allRecords('A', 'X')).find(e => e.id === id);
    expect(byId(R.id)?.invalidated_by).toEqual([F1.id, F2.id]);
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).not.toContain(R.id);

    const F1retire = await note('solver-a', { slot: 'facts', text: 'fact one revised', evidence_refs: [httpRef], supersedes: F1.id });
    expect(byId(R.id)?.invalidated_by).toEqual([F2.id]);
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).not.toContain(R.id);

    const F3 = await note('solver-a', { slot: 'hypotheses', status: 'supported', text: 'supported three handoff', evidence_refs: [httpRef], supersedes: F2.id, invalidates: [R.id] });
    expect(byId(R.id)?.invalidated_by).toEqual([F3.id]);
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).not.toContain(R.id);

    const F3retire = await note('solver-a', { slot: 'hypotheses', status: 'supported', text: 'supported three revised', evidence_refs: [httpRef], supersedes: F3.id });
    expect(byId(R.id)?.invalidated_by).toBeUndefined();
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).toContain(R.id);
    const view = workbookView(store.allRecords('A', 'X'), 'domain-solver', HOST).view as any;
    expect(view.slots.refuted.map((e: any) => e.id)).toContain(R.id);
    expect(byId(F1retire.id)).toBeDefined();
    expect(byId(F3retire.id)).toBeDefined();

    // A superseding entry without invalidates releases the old relation immediately (never inherited).
    const R2 = await note('solver-a', { slot: 'refuted', text: 'second route refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const G1 = await note('solver-a', { slot: 'facts', text: 'source g1', evidence_refs: [httpRef], invalidates: [R2.id] });
    expect(byId(R2.id)?.invalidated_by).toEqual([G1.id]);
    await note('solver-a', { slot: 'facts', text: 'source g2', evidence_refs: [httpRef], supersedes: G1.id });
    expect(byId(R2.id)?.invalidated_by).toBeUndefined();
    expect(activeEntries(store.allRecords('A', 'X')).map(e => e.id)).toContain(R2.id);
    store.close();
  });

  it('T11: hand-seeded invalidates on candidate/questions/refuted sources are ignored and candidate text never enters Critic blocks', () => {
    const { store } = fixture();
    const R = rawEntry(store, 'X', { kind: 'decision', slot: 'refuted', text: 'synthetic refuted route', scope: SCOPE, premises: ASSUMED }, 'domain-solver');
    const Q = rawEntry(store, 'X', { kind: 'decision', slot: 'questions', status: 'open', text: 'question with bad field', invalidates: [R] }, 'recon');
    const C = rawEntry(store, 'X', { kind: 'decision', slot: 'candidate', status: 'proposed', text: 'SYNTH-CANDIDATE-BODY', invalidates: [R] }, 'domain-solver');
    const F = rawEntry(store, 'X', { kind: 'decision', slot: 'facts', text: 'fact source', invalidates: [C, Q, R] }, 'domain-solver');
    const rows = store.allRecords('A', 'X');
    const live = liveWorkbookEntries(rows);
    expect(live.find(e => e.id === R)?.invalidated_by).toEqual([F]);
    expect(live.find(e => e.id === F)?.invalidates).toEqual([R]);
    expect(live.find(e => e.id === C)).not.toHaveProperty('invalidates');
    expect(live.find(e => e.id === Q)).not.toHaveProperty('invalidates');
    expect(invalidatedRefutations(rows).map(e => e.id)).toEqual([R]);
    const solver = workbookView(rows, 'domain-solver', HOST).view as any;
    expect(solver.slots.refuted.map((e: any) => e.id)).not.toContain(R);
    for (const list of Object.values(solver.slots) as any[][]) for (const e of list) {
      expect(e).not.toHaveProperty('invalidates');
      expect(e).not.toHaveProperty('invalidated_by');
    }
    const challenges = [{ id: 'X', rows, host: { submission: null, packages: [], completions: [], executions: {} } as never }];
    const critic = coordinatorProjection(challenges, 30, (t: string) => t, undefined, 'recovery-critic').view as any;
    const block = critic.challenges.find((c: any) => c.challenge === 'X');
    expect(block.invalidated_refutations.map((e: any) => e.id)).toEqual([R]);
    expect(JSON.stringify(block)).not.toContain('SYNTH-CANDIDATE-BODY');
    expect(block.slots.candidate.find((e: any) => e.id === C)).not.toHaveProperty('text');
    const coordinator = coordinatorProjection(challenges, 30, (t: string) => t).view as any;
    expect(coordinator.challenges.find((c: any) => c.challenge === 'X')).not.toHaveProperty('invalidated_refutations');
    expect(JSON.stringify(coordinator)).not.toContain('SYNTH-CANDIDATE-BODY');
    store.close();
  });

  it('T12: workbookDelta removes an invalidated refutation and restores it when its source is superseded for Solver, Recon and Static Analyst', async () => {
    const { store, service, note } = fixture();
    const httpRef = EXEC(service);
    const R = await note('solver-a', { slot: 'refuted', text: 'route refuted for delta', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const hash = (v: unknown) => JSON.stringify(v);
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
    const norm = (view: any) => ({ ...view, slots: Object.fromEntries(Object.entries(view.slots as Record<string, any[]>).map(([k, l]) => [k, [...l].sort((a, b) => a.id - b.id)])) });
    for (const role of ['domain-solver', 'recon', 'static-analyst'] as const) {
      const initial = workbookView(store.allRecords('A', 'X'), role, HOST).view;
      const F = await note('solver-a', { slot: 'facts', text: `source for ${role}`, evidence_refs: [httpRef], invalidates: [R.id] });
      const invalidated = workbookView(store.allRecords('A', 'X'), role, HOST).view;
      const d1: any = workbookDelta(invalidated, workbookBase(invalidated, hash), workbookBase(initial, hash));
      expect(d1.removed).toContain(R.id);
      expect(d1.upserted.map((e: any) => e.id)).toContain(F.id);
      expect(JSON.stringify(d1.upserted)).not.toContain('invalidates');
      expect(norm(merge(initial, d1))).toEqual(norm(invalidated));
      const F2 = await note('solver-a', { slot: 'facts', text: `replacement for ${role}`, evidence_refs: [httpRef], supersedes: F.id });
      const restored = workbookView(store.allRecords('A', 'X'), role, HOST).view;
      const d2: any = workbookDelta(restored, workbookBase(restored, hash), workbookBase(invalidated, hash));
      expect(d2.removed).toContain(F.id);
      expect(d2.upserted.map((e: any) => e.id)).toEqual(expect.arrayContaining([R.id, F2.id]));
      expect(JSON.stringify(d2.upserted)).not.toContain('invalidated_by');
      expect(norm(merge(invalidated, d2))).toEqual(norm(restored));
      const restoredSlots = (restored as any).slots;
      const refuted = (restoredSlots.refuted ?? restoredSlots.hypotheses) as any[];
      expect(refuted.find((e: any) => e.id === R.id)).toBeDefined();
      expect(refuted.find((e: any) => e.id === R.id)).not.toHaveProperty('invalidated_by');
      // Supersede the replacement so later roles start from a clean live view.
      await note('solver-a', { slot: 'facts', text: `cleanup for ${role}`, evidence_refs: [httpRef], supersedes: F2.id });
    }
    store.close();
  });

  it('T13: records() and planReconRead() fold relations from all same-challenge rows for restricted selectors', async () => {
    const { store, service, note } = fixture();
    const httpRef = EXEC(service);
    const R1 = await note('solver-a', { slot: 'refuted', text: 'old refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const R2 = await note('solver-a', { slot: 'refuted', text: 'new refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef), supersedes: R1.id });
    const F1 = await note('solver-a', { slot: 'facts', text: 'fact one', evidence_refs: [httpRef], invalidates: [R2.id] });
    const F2 = await note('solver-a', { slot: 'facts', text: 'fact two', evidence_refs: [httpRef], supersedes: F1.id });
    const F3 = await note('solver-a', { slot: 'facts', text: 'fact three', evidence_refs: [httpRef], invalidates: [R2.id] });
    const rows = store.allRecords('A', 'X');
    const r2row = rows.find(r => Number(r.id) === R2.id)!;
    const selectors: Record<string, unknown>[] = [
      { ids: [R1.id] }, { ids: [R2.id] }, { ids: [F1.id] }, { after_id: R1.id }, { end_sequence: r2row.sequence + 1 }, { step_id: r2row.step_id },
    ];
    const checkRecord = (rec: any) => {
      const id = Number(rec.id);
      if (id === R1.id) { expect(rec.superseded_by).toBe(R2.id); expect(rec).not.toHaveProperty('invalidated_by'); }
      if (id === R2.id) { expect(rec.superseded_by).toBeNull(); expect(rec.invalidated_by).toEqual([F3.id]); }
      if (id === F1.id) { expect(rec.superseded_by).toBe(F2.id); expect(rec).not.toHaveProperty('invalidated_by'); }
      if (id === F3.id) { expect(rec.superseded_by).toBeNull(); expect(rec).not.toHaveProperty('invalidated_by'); }
    };
    const unfiltered = store.records('A', 'X', { limit: 40 });
    for (const rec of unfiltered.records) checkRecord(rec);
    for (const selector of selectors) {
      const page = store.records('A', 'X', selector);
      for (const rec of page.records) checkRecord(rec);
      const planned = store.planReconRead('A', 'X', selector);
      for (const rec of planned.pageWithoutExport.records) checkRecord(rec);
    }
    expect(rows.some(r => 'superseded_by' in r || 'invalidated_by' in r)).toBe(false);

    // Historical rows without invalidates still get the same-challenge superseded_by fix in a restricted read.
    const Rold = await note('solver-a', { slot: 'refuted', text: 'legacy old', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
    const Rnew = await note('solver-a', { slot: 'refuted', text: 'legacy new', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef), supersedes: Rold.id });
    expect(store.records('A', 'X', { ids: [Rold.id] }).records[0]).toMatchObject({ superseded_by: Rnew.id });
    expect(store.records('A', 'X', { ids: [Rold.id] }).records[0]).not.toHaveProperty('invalidated_by');
    store.close();
  });

  it('T16: recon.note description advertises invalidates with the unchanged 935 B text', async () => {
    const { createPluginHarness } = await import('./helpers/v2-plugin-test-harness.js');
    const hooks = createPluginHarness({ controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'bridge-test-token-that-is-long-enough-123', tools: ['recon.note'] });
    const description = hooks.description('recon.note');
    expect(description).toContain('invalidates (1-4 refuted ids): facts/supported hypotheses + http/job evidence_refs');
    expect(Buffer.byteLength(description, 'utf8')).toBe(935);
  });

  it('T17: a legacy unscoped SQLite refutation is invalidated by a new exec fact without crashing while new refutations still require scope', async () => {
    const { store, service, note } = fixture();
    const legacy = rawEntry(store, 'X', { kind: 'decision', slot: 'refuted', text: 'legacy unscoped route' }, 'domain-solver');
    const httpRef = EXEC(service);
    const F = await note('solver-a', { slot: 'facts', text: 'execution disproves legacy route', evidence_refs: [httpRef], invalidates: [legacy] });
    const rows = store.allRecords('A', 'X');
    expect(activeEntries(rows).map(e => e.id)).not.toContain(legacy);
    expect(activeEntries(rows).map(e => e.id)).toContain(F.id);
    expect(store.records('A', 'X', { ids: [legacy] }).records[0].invalidated_by).toEqual([F.id]);
    const planned = store.planReconRead('A', 'X', { ids: [legacy] });
    expect((planned.pageWithoutExport.records[0] as any).invalidated_by).toEqual([F.id]);
    expect(service.stopReadiness('X', Date.now()).ids.unreviewed_refutations ?? []).not.toContain(legacy);
    const view = workbookView(rows, 'domain-solver', HOST).view as any;
    expect(view.slots.refuted.map((e: any) => e.id)).not.toContain(legacy);
    await expect(note('solver-a', { slot: 'refuted', text: 'new unscoped refutation', premises: ASSUMED })).rejects.toThrow('require scope');
    store.close();
  });
});
