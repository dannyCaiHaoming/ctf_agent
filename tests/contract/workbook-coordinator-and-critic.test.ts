import {describe,expect,it} from 'vitest';
import {join} from 'node:path';
import {coordinatorView as coordinatorProjection} from '../../apps/launcher/src/workbook.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createWorkbookFixture, openWorkbookStore, WORKBOOK_RUN_SECRET, coordinatorView, workbookSection as section, ASSUMED, SCOPE, bridgePlugin, coordinatorNote, merge, rawEntry } from './helpers/workbook-fixtures.js';
import { parseContext as body, prepareContext as prepare } from './helpers/control-service-harness.js';
import { bindSession, bindWorking, createStubService, materialsIn } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Coordinator workbook writes, view, injection and entry-level deltas, the workbook entry-level delta and the Recovery Critic
// read-only view (team-decision design §6.1). The entry, fold and injection rules are in workbook.test.ts. Synthetic data only.
const RUN_SECRET = WORKBOOK_RUN_SECRET;
// Per-case cleanup: each case gets its own registry and its own fixture (helpers/workbook-fixtures).
const cleanup = useTempCleanup();
const openStore = (path: string) => openWorkbookStore(cleanup, path);
const fixture = () => createWorkbookFixture(cleanup);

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
    const {store, service} = fixture();
    const {mocked, plugin} = bridgePlugin(service);
    try {
      const h = plugin();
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
    const materials = materialsIn(root);
    const store = openStore(join(root, 'experience.sqlite'));
    let clock = 1_700_000_000_000;
    const service = createStubService(root, {
      experienceStore: store,
      expiresAt: Date.now() + 30 * 60000 + 30000,
      budget: {maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 3, targetUnreachableRefusals: 2, targetUnreachableSpanMs: 1},
      redactions: [RUN_SECRET],
      targetClock: () => clock,
      targetProbe: async () => ({reachable: false, error: 'ECONNREFUSED'}),
      challenges: [{id: 'X', title: null, target: {protocol: 'http', url: 'http://127.0.0.1:9', host: '127.0.0.1', port: 9}, reachability: null, materials: [], materialsDir: materials}]
    });
    service.bindRoot('root');
    for (const [id, role] of Object.entries({recon: 'recon', 'solver-a': 'domain-solver'})) bindWorking(service, id, role, 'X');
    bindWorking(service, 'critic', 'recovery-critic');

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
    internalsOf(service).reachability.refused('X', {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-a'});
    clock += 10;
    internalsOf(service).reachability.refused('X', {origin: 'http://127.0.0.1:9', address: '127.0.0.1', port: 9, probeTimeoutMs: 100, source: 'solver-a'});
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
    const noWbService = createStubService(root, {
      runId: 'B', experienceStore: noWbStore, workdir: join(root, 'opencode-nowb'),
      expiresAt: Date.now() + 60000, budget: {maxModelCalls: 10, maxObservableTokens: 1000}, context: {index: 'summary', workbook: false},
      challenges: [{id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materials}]
    });
    noWbService.bindRoot('root');
    bindSession(noWbService, 'critic', 'recovery-critic');
    expect(await prepare(noWbService, 'critic', {messageID: 'cu-off', placement: 'chat.message'})).toEqual({});

    noWbStore.close();
    store.close();
  });
});
