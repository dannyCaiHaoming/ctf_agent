import {describe,expect,it,vi} from 'vitest';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { workbookSection as section } from './helpers/workbook-fixtures.js';
import { createReviewFixture, refutation, view } from './helpers/review-fixture.js';
import { internalsOf, spyOnInternalPrototype } from './helpers/control-service-internals.js';

// V19 B2b invalidates: stop blockers, review clearing, restoration, atomicity and replay safety. Synthetic data only; no model,
// no container, no network.
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const fixture = (extra?: Record<string, unknown>, xTarget?: unknown) => createReviewFixture(temp, extra, xTarget);

// ---------------------------------------------------------------- V19 B2b: invalidates review closure, stop readiness and replay safety

describe('V19 B2b: invalidates stop blockers, review clearing, restoration and atomicity', () => {
  const EXEC_REQUIRED = 'invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
  let execCounter = 0;
  const execRef = (service: ControlService, challenge = 'X', kind: 'http' | 'job' = 'http') => {
    const ref = `synthetic-${kind}-ref-${challenge}-${++execCounter}`;
    internalsOf(service).outputSources.set(ref, { source: { kind, run: 'A', challenge, sessionID: 'solver-a', execution: 'ex-solver-a', resource: ref }, settled: true, seq: internalsOf(service).seq, bytes: Buffer.from('synthetic'), complete: true } as never);
    return ref;
  };
  const dbState = (store: ExperienceStore) => {
    const row = store.db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS maxId, COALESCE(MAX(sequence),0) AS maxSeq FROM recon_turns WHERE run_id=? AND challenge_id=?').get('A', 'X') as { n: number; maxId: number; maxSeq: number };
    return { n: Number(row.n), maxId: Number(row.maxId), maxSeq: Number(row.maxSeq) };
  };
  const telemetry = (service: ControlService) => internalsOf(service).executionTelemetry.get('ex-solver-a')?.workbookEntries ?? 0;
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
    const resetSpy = spyOnInternalPrototype('resetSolverStreak');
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
      const provenance = internalsOf(service).auditProvenance('A', 'X', store.allRecords('A', 'X'));
      expect(provenance.unreviewedRefutations).toContain(R.id);
      expect(provenance.allUnreviewedRefutations).toContain(R.id);
      const facts = internalsOf(service).decisionFacts(internalsOf(service).executions.get('ex-solver-a') as never);
      expect(typeof facts.unreviewedRefutations).toBe('number');
      expect(facts.unreviewedRefutations).toBe(1);
      const warned = await f.call('root', 'progress.note', { stage: 'finalize', route: 'stop_and_report', summary: 'synthetic stop', challenge: 'X' });
      expect(warned.warnings.join('\n')).toContain(`unreviewed_refutations [${R.id}]`);
      expect(F).toHaveProperty('id');
      await close(f);
    }
    {
      const f = fixture();
      const { service, note, criticNote } = f;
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
      expect(internalsOf(f.service).auditProvenance('A', 'X', f.store.allRecords('A', 'X')).unreviewedRefutations).toEqual([]);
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
      expect(internalsOf(service).auditProvenance('A', 'X', store.allRecords('A', 'X')).unreviewedRefutations).toContain(R.id);
      await close(f);
    }
  });
});
