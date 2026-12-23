import {describe,expect,it} from 'vitest';
import {checkWorkbookEntry} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {workbookView, workbookBase, workbookDelta, activeEntries, liveWorkbookEntries, invalidatedRefutations, coordinatorView as coordinatorProjection} from '../../apps/launcher/src/workbook.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createWorkbookFixture, ASSUMED, OPEN_QUESTION, SCOPE, merge, rawEntry } from './helpers/workbook-fixtures.js';
import { internalsOf } from './helpers/control-service-internals.js';

// V19 B2b cross-slot invalidates: workbook writes, fold and full-challenge projections. Synthetic data only.
// Per-case cleanup: each case gets its own registry and its own fixture (helpers/workbook-fixtures).
const cleanup = useTempCleanup();
const fixture = () => createWorkbookFixture(cleanup);

// ---------------------------------------------------------------- V19 B2b: cross-slot invalidates, workbook fold and full-challenge reads

describe('V19 B2b: cross-slot invalidates writes, fold and full-challenge projections', () => {
  const SLOT_REFUSAL = 'invalidates is only accepted on facts entries and hypotheses with status supported';
  const EXEC = (service: ControlService, challenge = 'X', kind: 'http' | 'job' = 'http', suffix = '') => {
    const ref = `synthetic-${kind}-ref-${challenge}${suffix}`;
    internalsOf(service).outputSources.set(ref, { source: { kind, run: 'A', challenge, sessionID: 'solver-a', execution: 'ex-solver-a', resource: ref }, settled: true, seq: internalsOf(service).seq, bytes: Buffer.from('synthetic'), complete: true } as never);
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
    await note('solver-a', { slot: 'refuted', text: 'active refuted', scope: SCOPE, evidence_refs: [httpRef], premises: tested(httpRef) });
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
