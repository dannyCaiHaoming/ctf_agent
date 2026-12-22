import { describe, expect, it, vi } from 'vitest';
import { DISPATCH_FOCUS_IDS_MAX, DISPATCH_REFERENCES_GUIDANCE, DISPATCH_REFERENCES_MAX_BYTES, type DispatchReferencesBlock } from '../../apps/launcher/src/workbook.js';
import { progressDigest, summarizeToolArgs } from '../../apps/launcher/src/progress-ledger.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { presentedRecords, recordSkillLoad, writeSkill } from './helpers/skill-fixtures.js';
import { RUN, buildPure, createB3cFixture, entryById, pureRow } from './helpers/dispatch-reference-fixture.js';

// V19 Batch 3c (B1) dispatch_references: byte bound, delta rebuild, unchanged shapes without focus_ids and the audit projection.
// Synthetic data only; no model, no container, no network.
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); } });
const makeB3cFixture = (opts?: Parameters<typeof createB3cFixture>[1]) => createB3cFixture(temp, opts);

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

function whitelistKeys(audit: Record<string, unknown>): string[] {
  return Object.keys(audit).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// T14: 3,072 B pressure, UTF-8, control characters, determinism and M3 assertions
// ---------------------------------------------------------------------------------------------------------------

describe('V19 B3c T14: deterministic 3,072 B bound, UTF-8 safety and M3 union rules', () => {
  const blockBytes = (block: DispatchReferencesBlock) => Buffer.byteLength(JSON.stringify(block), 'utf8');
  const assertPressure = (block: DispatchReferencesBlock, requested: number[]) => {
    expect(blockBytes(block)).toBeLessThanOrEqual(DISPATCH_REFERENCES_MAX_BYTES);
    expect(blockBytes(block)).toBeLessThanOrEqual(3_072);
    expect(hasLoneSurrogate(JSON.stringify(block))).toBe(false);
    const entryIds = block.entries.map(e => e.id), omitted = block.omitted_ids ?? [];
    expect(entryIds.filter(id => omitted.includes(id))).toEqual([]);
    for (const id of [...entryIds, ...omitted]) expect(requested).toContain(id);
    if (block.omitted_ids) expect(block.omitted_ids).toEqual([...block.omitted_ids].sort((a, b) => a - b));
    for (const entry of block.entries) {
      if (entry.truncated_fields) {
        expect(entry.truncated).toBe(true);
        expect(entry.truncated_fields).toEqual(['text', 'scope', 'evidence_refs', 'invalidated_by'].filter(f => entry.truncated_fields!.includes(f as any)));
      }
    }
  };

  it('keeps 12 loaded ASCII, 12 CJK, emoji, control characters and invalidated_by stress under the cap deterministically', () => {
    const loaded = (text: string, scope: string, refs: string[]) => Array.from({ length: 12 }, (_, i) =>
      pureRow(i + 1, 'facts', { text, scope, evidence_refs: refs }));
    const cases: Array<{ name: string; rows: any[]; requested: number[] }> = [
      { name: 'ascii', rows: loaded('a'.repeat(300), 's'.repeat(160), ['http:ref-1', 'job:ref-2', 'artifact:ref-3']), requested: Array.from({ length: 12 }, (_, i) => i + 1) },
      { name: 'cjk', rows: loaded('中'.repeat(300), '文'.repeat(160), ['http:ref-1', 'job:ref-2']), requested: Array.from({ length: 12 }, (_, i) => i + 1) },
      { name: 'emoji', rows: loaded('😀'.repeat(300), '🧪'.repeat(160), ['http:ref-1', 'job:ref-2']), requested: Array.from({ length: 12 }, (_, i) => i + 1) },
      { name: 'controls', rows: loaded(Array.from({ length: 300 }, (_, i) => String.fromCharCode(i % 32)).join(''), '\u0000\u0001\u001f'.repeat(50), ['http:ref-1']), requested: Array.from({ length: 12 }, (_, i) => i + 1) }
    ];
    for (const c of cases) {
      const first = buildPure(c.rows, c.requested)!;
      const second = buildPure(c.rows, c.requested)!;
      expect(JSON.stringify(first.block), c.name).toBe(JSON.stringify(second.block));
      assertPressure(first.block, c.requested);
      expect(first.block.truncated, c.name).toBe(true);
      const union = [...first.block.entries.map(e => e.id), ...(first.block.omitted_ids ?? [])].sort((a, b) => a - b);
      expect(union, `${c.name} host-resolvable union`).toEqual([...c.requested].sort((a, b) => a - b));
      expect(first.audit.bytes).toBe(blockBytes(first.block));
    }
    // Emoji truncation must clip at code point boundaries.
    const emoji = buildPure(cases[2]!.rows, cases[2]!.requested)!;
    for (const entry of emoji.block.entries) if (entry.text !== undefined) expect(Array.from(entry.text).length).toBeLessThanOrEqual(80);

    // Large invalidated_by list (>20 sources) on a tail entry shrinks in Stage 2 while active:false stays.
    const sources = Array.from({ length: 25 }, (_, i) => pureRow(101 + i, 'facts', { text: 'source', invalidates: [100] }));
    const many = [
      ...Array.from({ length: 11 }, (_, i) => pureRow(i + 1, 'facts', { text: 't'.repeat(300), scope: 's'.repeat(160), evidence_refs: ['http:r1', 'job:r2'] })),
      pureRow(100, 'refuted', { text: 'r'.repeat(300), scope: 's'.repeat(160), evidence_refs: ['http:r1', 'job:r2'] }),
      ...sources
    ];
    const manyResult = buildPure(many, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 100])!;
    assertPressure(manyResult.block, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 100]);
    const target = entryById(manyResult.block, 100);
    if (target) {
      expect(target.active).toBe(false);
      expect(target.invalidated_by?.length ?? 0).toBeLessThanOrEqual(4);
      if (target.truncated_fields) expect(target.truncated_fields).toContain('invalidated_by');
    } else {
      expect(manyResult.block.omitted_ids).toContain(100);
    }

    // Extreme single entry with a long challenge id, all 8 ref kinds, 4-byte emoji and 11 huge omitted ids.
    const refs = ['http:r', 'job:j', 'artifact:f', 'package:p', 'recon:r', 'episode:e@1', 'lesson:l@1', 'unknown:u'];
    const refKinds = new Map([['http:r', 'http'], ['job:j', 'job'], ['artifact:f', 'file'], ['package:p', 'package'], ['recon:r', 'recon']]);
    const hugeIds = Array.from({ length: 12 }, (_, i) => Number.MAX_SAFE_INTEGER - i);
    const extremeRows = hugeIds.map((id, i) => pureRow(id, 'facts', {
      text: '😀'.repeat(300), scope: '🧪'.repeat(160), evidence_refs: refs,
      ...(i === 0 ? {} : {})
    }));
    const extreme = buildPure(extremeRows, hugeIds, 'domain-solver', { challenge: 'c'.repeat(126), refKinds })!;
    assertPressure(extreme.block, hugeIds);
    expect(blockBytes(extreme.block)).toBeLessThanOrEqual(DISPATCH_REFERENCES_MAX_BYTES);
    expect(extreme.block.guidance).toBe(DISPATCH_REFERENCES_GUIDANCE);
    // Worst-case empty entries fallback with 12 huge omitted ids remains well under the cap.
    const giantRoleRows = hugeIds.map(id => ({ ...pureRow(id, 'facts', { text: 'x', scope: 's' }), role: 'r'.repeat(4000) }));
    const emptied = buildPure(giantRoleRows, hugeIds)!;
    assertPressure(emptied.block, hugeIds);
    expect(emptied.block.entries).toEqual([]);
    expect(emptied.block.omitted_ids).toEqual([...hugeIds].sort((a, b) => a - b));
    expect(blockBytes(emptied.block)).toBeLessThanOrEqual(600);
  });

  it('M3: unresolved and invisible ids are dropped from entries and omitted_ids; host-resolvable union equals requested', () => {
    const rows = [
      pureRow(1, 'facts', { text: 'synthetic visible fact' }),
      pureRow(987654321, 'candidate', { status: 'proposed', text: 'synthetic hidden candidate body' })
    ];
    const unresolved = buildPure(rows, [1, 999999], 'domain-solver')!;
    expect(unresolved.block.entries.map(e => e.id)).toEqual([1]);
    expect(unresolved.block).not.toHaveProperty('omitted_ids');
    expect(unresolved.audit.requested_ids).toEqual([1, 999999]);
    expect(unresolved.audit.resolved_ids).toEqual([1]);
    expect(unresolved.audit.stale_ids).toEqual([]);
    expect(unresolved.audit.omitted_ids).toBeUndefined();
    expect(JSON.stringify(unresolved.block)).not.toContain('999999');

    const invisible = buildPure(rows, [1, 987654321], 'recon')!;
    expect(invisible.block.entries.map(e => e.id)).toEqual([1]);
    expect(invisible.block).not.toHaveProperty('omitted_ids');
    expect(invisible.audit.requested_ids).toEqual([1, 987654321]);
    expect(invisible.audit.resolved_ids).toEqual([1]);
    expect(invisible.audit.omitted_ids).toBeUndefined();
    expect(JSON.stringify(invisible.block)).not.toContain('987654321');
    expect(JSON.stringify(invisible.block)).not.toContain('synthetic hidden candidate body');

    // Defensive clamp: more than 12 requested ids never yields more than 12 requested/resolved/omitted.
    const many = buildPure(Array.from({ length: 20 }, (_, i) => pureRow(i + 1, 'facts')), Array.from({ length: 20 }, (_, i) => i + 1))!;
    expect(many.audit.requested_ids.length).toBeLessThanOrEqual(DISPATCH_FOCUS_IDS_MAX);
    expect(many.audit.requested_ids.length).toBe(12);
    assertPressure(many.block, many.audit.requested_ids);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T15: delta rebuild, updates, compaction and skill_references coexistence
// ---------------------------------------------------------------------------------------------------------------

function rebuildDispatchView(base: any, delta: any) {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(delta)) {
    if (key === 'mode' || key === 'version' || key === 'base_version') continue;
    if (key === 'workbook' || key === 'state' || key === 'index' || key === 'experience') continue;
    out[key] = structuredClone(value);
  }
  return out;
}

describe('V19 B3c T15: delta rebuild, dynamic updates, compaction and skill_references coexistence', () => {
  it('supports full/delta rebuild in summary and full index modes, compaction audit, and one-shot skill_references', async () => {
    for (const mode of ['summary', 'full'] as const) {
      const f = makeB3cFixture({ context: { index: mode } });
      writeSkill(f.skillRoot, 'synth-one', { 'a.md': 'synthetic alpha\n' });
      writeSkill(f.skillRoot, 'synth-two', { 'b.md': 'synthetic beta\n' });
      const fact1 = f.insert({ slot: 'facts', text: 'synthetic fact one', scope: 'synthetic fact scope' });
      const refuted = f.insert({ slot: 'refuted', text: 'synthetic refuted route', scope: 'synthetic refuted scope' });
      await f.dispatch('solver-t15', { role: 'domain-solver', challenge: 'X', focus_ids: [fact1, refuted] });
      const first = await f.prepare('solver-t15', { placement: 'chat.message', messageID: 't15-m0', callID: 't15-c0' });
      expect(first.payload.mode).toBe('full');
      expect(first.payload.dispatch_references.entries.map((e: any) => e.id)).toEqual([fact1, refuted]);
      let visible = first.res.version;
      let latestBlock = first.payload.dispatch_references;
      let rebuilt = first.payload;
      expect(await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible })).toMatchObject({ res: { version: visible, unchanged: true } });

      f.insert({ slot: 'facts', text: 'synthetic unrelated fact' });
      const d1 = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(d1.payload.mode).toBe('delta');
      expect(d1.payload).not.toHaveProperty('dispatch_references');
      expect(d1.payload.workbook).toBeDefined();
      rebuilt = rebuildDispatchView(rebuilt, d1.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);
      visible = d1.res.version;

      f.insert({ slot: 'facts', text: 'synthetic fact one revised', supersedes: fact1 });
      const d2 = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(d2.payload.mode).toBe('delta');
      expect(d2.payload.dispatch_references.entries.find((e: any) => e.id === fact1)).toMatchObject({ active: false, superseded_by: expect.any(Number), active_id: expect.any(Number) });
      latestBlock = d2.payload.dispatch_references;
      rebuilt = rebuildDispatchView(rebuilt, d2.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);
      visible = d2.res.version;

      const invalidator = f.insert({ slot: 'facts', text: 'synthetic invalidating fact', invalidates: [refuted] });
      const d3 = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(d3.payload.mode).toBe('delta');
      expect(d3.payload.dispatch_references.entries.find((e: any) => e.id === refuted)).toMatchObject({ active: false, invalidated_by: [invalidator] });
      latestBlock = d3.payload.dispatch_references;
      rebuilt = rebuildDispatchView(rebuilt, d3.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);
      visible = d3.res.version;

      f.insert({ slot: 'facts', text: 'synthetic retired invalidator', supersedes: invalidator });
      const d4 = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(d4.payload.mode).toBe('delta');
      const restoredEntry = d4.payload.dispatch_references.entries.find((e: any) => e.id === refuted);
      expect(restoredEntry).toMatchObject({ active: true });
      expect(restoredEntry).not.toHaveProperty('invalidated_by');
      latestBlock = d4.payload.dispatch_references;
      rebuilt = rebuildDispatchView(rebuilt, d4.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);
      visible = d4.res.version;

      // One-shot skill_references alone: supplement delta, no repeated dispatch_references.
      recordSkillLoad(f.c, 'solver-t15', 'synth-one');
      const supplement = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(supplement.res.supplement).toBe(true);
      expect(supplement.payload.mode).toBe('delta');
      expect(supplement.payload.skill_references).toBeDefined();
      expect(supplement.payload).not.toHaveProperty('dispatch_references');
      await f.present('solver-t15', supplement, 'domain-solver');
      rebuilt = rebuildDispatchView(rebuilt, supplement.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);

      // Same round: new skill_references plus a changed dispatch reference both ride the delta.
      recordSkillLoad(f.c, 'solver-t15', 'synth-two');
      f.insert({ slot: 'facts', text: 'synthetic fact one again', supersedes: f.store!.workbookRecords(RUN, 'X').find(r => r.note_json.supersedes === fact1)!.id });
      const coexist = await f.prepare('solver-t15', { placement: 'chat.message', visibleVersion: visible });
      expect(coexist.payload.mode).toBe('delta');
      expect(coexist.payload.skill_references).toBeDefined();
      expect(coexist.payload.dispatch_references).toBeDefined();
      latestBlock = coexist.payload.dispatch_references;
      rebuilt = rebuildDispatchView(rebuilt, coexist.payload);
      expect(rebuilt.dispatch_references).toEqual(latestBlock);

      const compact = await f.prepare('solver-t15', { placement: 'compacting' });
      expect(compact.payload.mode).toBe('full');
      expect(compact.payload.dispatch_references).toEqual(latestBlock);
      expect(compact.res.version).toBe(coexist.res.version);
      const presented = presentedRecords(f.c, 'solver-t15').at(-1)!.detail as any;
      expect(presented.delivery).toBe('compaction_context');
      expect(presented.dispatch_references.requested_ids).toEqual([fact1, refuted]);
      expect(presented.dispatch_references.bytes).toBe(Buffer.byteLength(JSON.stringify(latestBlock), 'utf8'));
    }
  });

  it('static-analyst full/delta/compaction carries and rebuilds the same dispatch_references contract', async () => {
    const f = makeB3cFixture();
    const fact = f.insert({ slot: 'facts', text: 'synthetic analyst delta fact' });
    await f.dispatch('analyst-t15', { role: 'static-analyst', challenge: 'X', focus_ids: [fact] });
    const full = await f.prepare('analyst-t15', { placement: 'chat.message' });
    expect(full.payload.mode).toBe('full');
    expect(full.payload.dispatch_references.entries.map((e: any) => e.id)).toEqual([fact]);
    expect(await f.prepare('analyst-t15', { placement: 'chat.message', visibleVersion: full.res.version })).toMatchObject({ res: { version: full.res.version, unchanged: true } });
    f.insert({ slot: 'facts', text: 'synthetic analyst unrelated' });
    const unrelated = await f.prepare('analyst-t15', { placement: 'tool.execute.after', callID: 't15-sa-1', visibleVersion: full.res.version });
    expect(unrelated.payload.mode).toBe('delta');
    expect(unrelated.payload).not.toHaveProperty('dispatch_references');
    f.insert({ slot: 'facts', text: 'synthetic analyst fact revised', supersedes: fact });
    const changed = await f.prepare('analyst-t15', { placement: 'tool.execute.after', callID: 't15-sa-2', visibleVersion: unrelated.res.version });
    expect(changed.payload.mode).toBe('delta');
    expect(changed.payload.dispatch_references.entries[0]).toMatchObject({ id: fact, active: false });
    const compact = await f.prepare('analyst-t15', { placement: 'compacting' });
    expect(compact.payload.mode).toBe('full');
    expect(compact.payload.dispatch_references).toEqual(changed.payload.dispatch_references);
    expect((presentedRecords(f.c, 'analyst-t15').at(-1)!.detail as any).delivery).toBe('compaction_context');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T16: no focus_ids zero shape/hash changes and free-text #id non-trigger
// ---------------------------------------------------------------------------------------------------------------

describe('V19 B3c T16: no focus_ids leaves shapes and versions unchanged; free-text #id never triggers', () => {
  it('keeps no dispatch_references and no focus_ids in return/audit/execution across roles and free-text prompts', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const buildFixture = (prompt: string) => {
      const f = makeB3cFixture();
      const fact1 = f.insert({ slot: 'facts', text: 'synthetic fact one' });
      const fact2 = f.insert({ slot: 'facts', text: 'synthetic fact two' });
      const candidate = f.insert({ slot: 'candidate', status: 'proposed', text: 'synthetic candidate' }, { role: 'domain-solver' });
      return { f, fact1, fact2, candidate, prompt };
    };
    const a = buildFixture('inspect #1 and #2');
    const b = buildFixture('inspect the workbook normally');
    const solverVersions: string[] = [];
    for (const x of [a, b]) {
      const result = await x.f.assign('domain-solver', 'X');
      expect(result).not.toHaveProperty('focus_ids');
      expect(result).toMatchObject({ challenge: 'X' });
      const assignAudit = x.f.c.audit.filter(r => r.op === 'assign' && r.allow).at(-1)!;
      expect(assignAudit.detail).not.toHaveProperty('focus_ids');
      await x.f.dispatch('solver-t16', { role: 'domain-solver', challenge: 'X', prompt: x.prompt, assignFirst: false });
      const solver = await x.f.prepare('solver-t16', { placement: 'chat.message' });
      expect(solver.payload).not.toHaveProperty('dispatch_references');
      expect(solver.res.text).not.toContain('dispatch_references');
      expect(x.f.execution('solver-t16')).not.toHaveProperty('focusIds');
      expect(x.f.c.audit.filter(r => r.op === 'dispatch.register' && r.allow).at(-1)!.detail).not.toHaveProperty('focus_ids');
      solverVersions.push(solver.res.version);
    }
    expect(solverVersions[0]).toBe(solverVersions[1]);

    const f = a.f;
    await f.dispatch('recon-t16', { role: 'recon', challenge: 'X', prompt: `#${a.fact1} #${a.fact2}` });
    expect((await f.prepare('recon-t16', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
    await f.dispatch('engineer-t16', { role: 'engineer', challenge: 'X', prompt: `#${a.candidate}` });
    expect((await f.prepare('engineer-t16', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
    await f.dispatch('analyst-t16', { role: 'static-analyst', challenge: 'X', prompt: `#${a.fact1}` });
    expect((await f.prepare('analyst-t16', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
    await f.dispatch('critic-t16', { role: 'recovery-critic', assignFirst: false, prompt: `#${a.candidate}` });
    expect((await f.prepare('critic-t16', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
    expect((await f.prepare('root', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
    const version = await f.publishPackage();
    await f.dispatch('verifier-t16', { role: 'verifier', challenge: 'X', version });
    expect((await f.prepare('verifier-t16', { placement: 'chat.message' })).payload).not.toHaveProperty('dispatch_references');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T17: context.presented audit whitelist and progress-ledger safe projection
// ---------------------------------------------------------------------------------------------------------------

describe('V19 B3c T17: audit whitelist and progress-ledger focus_ids projection', () => {
  it('records only whitelist keys in context.presented and rejects secrets or free text', async () => {
    const f = makeB3cFixture();
    const secret = 'synthetic-audit-secret-12345';
    const id = f.insert({ slot: 'facts', text: `fact ${secret}`, scope: `scope ${secret}` }, { role: 'domain-solver' });
    await f.dispatch('audit-child', { role: 'domain-solver', challenge: 'X', focus_ids: [id] });
    const p = await f.prepare('audit-child', { placement: 'chat.message', messageID: 'audit-m1', callID: 'audit-c1' });
    expect(presentedRecords(f.c, 'audit-child')).toHaveLength(0);
    await f.present('audit-child', p, 'domain-solver');
    const detail = presentedRecords(f.c, 'audit-child').at(-1)!.detail as any;
    expect(whitelistKeys(detail.dispatch_references)).toEqual(['bytes', 'requested_ids', 'resolved_ids', 'stale_ids']);
    expect(detail.dispatch_references).toMatchObject({ requested_ids: [id], resolved_ids: [id], stale_ids: [] });
    expect(detail.dispatch_references.bytes).toBeLessThanOrEqual(DISPATCH_REFERENCES_MAX_BYTES);
    expect(JSON.stringify(detail)).not.toContain(secret);
  });

  it('summarizes focusIdsCount and whitelists valid unique focus_ids in assign/dispatch ledger facts', () => {
    expect(summarizeToolArgs('challenge.assign', { role: 'domain-solver', challenge: 'X' }).summary).not.toHaveProperty('focusIdsCount');
    expect(summarizeToolArgs('challenge.assign', { role: 'domain-solver', challenge: 'X', focus_ids: [3, 1, 2] }).summary)
      .toMatchObject({ focusIdsCount: 3 });
    expect(summarizeToolArgs('challenge.assign', { role: 'domain-solver', challenge: 'X', focus_ids: [] }).summary)
      .toMatchObject({ focusIdsCount: 0 });
    const base = { seq: 1, t: 1, at: 1_700_000_000_000, sessionID: 'root', role: 'coordinator', op: 'assign', allow: true };
    const recent = (records: any[]) => (progressDigest(records, { runId: 'run' }).recent as Array<{ facts: Record<string, unknown> }>);
    const valid = recent([{ ...base, detail: { role: 'domain-solver', challenge: 'X', focus_ids: [2, 5] } }]);
    expect(valid[0]!.facts.focus_ids).toEqual([2, 5]);
    const absent = recent([{ ...base, detail: { role: 'domain-solver', challenge: 'X' } }]);
    expect(absent[0]!.facts).not.toHaveProperty('focus_ids');
    for (const op of ['dispatch.register', 'dispatch.resume']) {
      const ok = recent([{ ...base, seq: 2, op, detail: { role: 'domain-solver', callID: 'c', challengeId: 'X', focus_ids: [7] } }]);
      expect(ok[0]!.facts.focus_ids).toEqual([7]);
      const missing = recent([{ ...base, seq: 3, op, detail: { role: 'domain-solver', callID: 'c', challengeId: 'X' } }]);
      expect(missing[0]!.facts).not.toHaveProperty('focus_ids');
    }
    const illegal = [
      [1, 'evil'], [1, 1], [], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1],
      Array.from({ length: 13 }, (_, i) => i + 1), 'not-an-array', null
    ];
    const records = illegal.map((focus_ids, i) => ({ ...base, seq: 10 + i, detail: { role: 'domain-solver', challenge: 'X', focus_ids } }));
    const projected = recent(records);
    for (const row of projected) expect(row.facts).not.toHaveProperty('focus_ids');
    expect(JSON.stringify(projected)).not.toContain('evil');
  });
});
