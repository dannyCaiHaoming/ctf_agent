import {describe,expect,it} from 'vitest';
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ExperienceStore, NoteRefused, checkWorkbookEntry} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {progressDigest} from '../../apps/launcher/src/progress-ledger.js';
import {workbookView, workbookBase, workbookDelta, activeEntries, coordinatorView as coordinatorProjection} from '../../apps/launcher/src/workbook.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createWorkbookFixture, WORKBOOK_RUN_SECRET, WORKBOOK_SECRET, coordinatorView, workbookSection as section, ASSUMED, OPEN_QUESTION, SCOPE, bridgePlugin, coordinatorNote, rawEntry } from './helpers/workbook-fixtures.js';
import { parseContext as body, prepareContext as prepare } from './helpers/control-service-harness.js';

// Team-decision design §6.1: workbook entries, supersede rules, fold, caps and injection. Synthetic data only.
// Critic closed_questions and the claim escalation / provenance / review closure suites live in workbook-provenance-and-evidence.
const SECRET = WORKBOOK_SECRET;
const RUN_SECRET = WORKBOOK_RUN_SECRET;
// Per-case cleanup: each case gets its own registry and its own fixture (helpers/workbook-fixtures).
const cleanup = useTempCleanup();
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
    const {store, service} = fixture();
    const {mocked, plugin} = bridgePlugin(service);
    try {
      const h = plugin();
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
