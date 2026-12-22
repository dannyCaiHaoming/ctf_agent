import {describe, expect, it, vi} from 'vitest';
import {createHash} from 'node:crypto';
import { ExperienceStore, RECON_EXPORT_CHUNK_BYTES, RECON_EXPORT_MAX_BYTES, RECON_IN_FLIGHT_CAP, RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES, RECON_READ_MAX_BYTES, RECON_READ_MIN_BYTES, jsonUtf8Bytes, truncateStringToJsonUtf8Bytes, type ChunkedReconReadExport } from '../../apps/launcher/src/experience-store.js';
import {INDEX_PAGE, RECENT_STEPS, investigationView} from '../../apps/launcher/src/investigation-context.js';
import {MANAGED_TOOL_DESCRIPTIONS} from '../../apps/opencode-plugin/src/index.js';
import {DESCRIBED_TOOLS, DESCRIPTION_BUDGET} from './helpers/contract-expectations.js';
import {useTempCleanup} from './helpers/temp-cleanup.js';
import { asNumber, asRecord, asString, bulkInsert, createReconReadFixture, firstRecord, parseExport, rowIdOf, scopeOf, seedTool, type PublisherAccess } from './helpers/recon-read-fixture.js';

// recon.read empty pages, ids/after_id continuation, publish snapshots, export limits, role visibility and invalidated_by budget.
// Synthetic rows and a local temporary store only; no network, container or model calls.
const cleanup = useTempCleanup();
const fixture = (options?: Parameters<typeof createReconReadFixture>[1]) => createReconReadFixture(cleanup, options);

const seedRunning = (store: ExperienceStore, call: string, options: {run?: string; challenge?: string; session?: string; role?: string; tool?: string; args?: unknown} = {}) => {
  const scope = scopeOf(call, options);
  store.start(scope, options.tool ?? 'job.run', options.args ?? {argv: ['true']});
  return rowIdOf(store, call, scope.run, scope.challenge);
};

const setResultJson = (store: ExperienceStore, id: number, result: unknown) => {
  const raw = JSON.stringify(result);
  const meta = JSON.stringify({sha256: createHash('sha256').update(raw).digest('hex'), size: Buffer.byteLength(raw, 'utf8'), complete: true, storage: 'inline', transformation: 'none'});
  store.db.prepare('UPDATE recon_turns SET result_json=?, result_meta_json=?, result_size=? WHERE id=?').run(raw, meta, Buffer.byteLength(raw, 'utf8'), id);
};

describe('T07 empty pages, cursor past end and exact final-page semantics', () => {
  it('returns empty pages for empty stores, empty ids, unmatched selectors and past-end cursors with remaining 0', async () => {
    const empty = fixture();
    empty.bindRecon();
    const emptyPage = await empty.read({});
    expect(emptyPage.records).toEqual([]);
    expect(emptyPage.index).toEqual([]);
    expect(emptyPage.done).toBe(true);
    expect(emptyPage.next_cursor).toBeNull();
    expect(emptyPage.coverage).toEqual({total: 0, returned: 0, remaining: 0, complete: true, next_cursor: null, included_ids: []});
    expect(jsonUtf8Bytes(emptyPage)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(emptyPage.export).toMatchObject({snapshotFixed: true});

    const f = fixture();
    f.bindRecon();
    bulkInsert(f.store, Array.from({length: 500}, (_, i) => ({id: i + 1, sequence: i + 1, call: `c${i}`, status: 'completed', result_json: JSON.stringify({data: `r${i}`})})));
    for (const cursor of ['500:500', '501:501']) {
      const page = await f.read({cursor});
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      expect(page.records).toEqual([]);
      expect(page.index).toEqual([]);
      expect(page.done).toBe(true);
      expect(page.next_cursor).toBeNull();
      expect(page.coverage).toMatchObject({total: 500, returned: 0, remaining: 0, complete: true, next_cursor: null, included_ids: [], index_truncated: true, index_total: 500, index_returned: 0, index_omitted: 500});
    }
    const emptyIds = await f.read({ids: []});
    expect(emptyIds.records).toEqual([]);
    expect(emptyIds.index).toEqual([]);
    expect(emptyIds.coverage).toEqual({total: 0, returned: 0, remaining: 0, complete: true, next_cursor: null, included_ids: []});
    expect(emptyIds.remaining_ids).toBeUndefined();
    const unmatched = await f.read({kind: 'handoff'});
    expect(unmatched.records).toEqual([]);
    expect(unmatched.index).toEqual([]);
    expect(unmatched.coverage).toMatchObject({total: 0, returned: 0, remaining: 0, complete: true});
    const lastPage = await f.read({start_sequence: 1, end_sequence: 4, limit: 10});
    expect(lastPage.records.map(r => asNumber(asRecord(r).id))).toEqual([1, 2, 3]);
    expect(lastPage.done).toBe(true);
    expect(lastPage.next_cursor).toBeNull();
    expect(lastPage.coverage).toMatchObject({total: 3, returned: 3, remaining: 0, complete: true, next_cursor: null, included_ids: [1, 2, 3]});
    expect(lastPage.remaining_ids).toBeUndefined();
  });

  it('reduces a huge index and in-flight set on a past-end empty page', async () => {
    const f = fixture();
    f.bindRecon();
    const runningCount = 5000;
    bulkInsert(f.store, Array.from({length: runningCount}, (_, i) => ({id: i + 1, sequence: i + 1, call: `r${i}`, status: 'running'})));
    const page = await f.read({cursor: '5001:5001'});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(page.records).toEqual([]);
    expect(page.done).toBe(true);
    expect(page.next_cursor).toBeNull();
    expect(page.coverage).toMatchObject({total: runningCount, returned: 0, remaining: 0, complete: true, index_truncated: true, index_total: runningCount, index_returned: 0, index_omitted: runningCount, in_flight_total: runningCount, in_flight_omitted: runningCount - page.in_flight_ids.length});
    expect(page.in_flight_ids.length).toBeLessThanOrEqual(RECON_IN_FLIGHT_CAP);
  });
});

describe('T08 ids selector contract and remaining_ids continuation', () => {
  it('continues ids pages with remaining_ids strictly decreasing until done', async () => {
    const f = fixture();
    f.bindRecon();
    for (let i = 0; i < 15; i++) seedTool(f.store, `id${i}`, {result: {data: `x${'x'.repeat(4000)}`}});
    const requested = Array.from({length: 15}, (_, i) => i + 1);
    const seen: number[] = [];
    let page = await f.read({ids: requested});
    let previousRemaining = 15;
    for (let guard = 0; guard < 30; guard++) {
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      expect(page.next_cursor).toBeNull();
      const returned = page.records.map(r => asNumber(asRecord(r).id));
      seen.push(...returned);
      expect(returned.length).toBeGreaterThanOrEqual(1);
      if (page.done) {
        expect(page.remaining_ids).toBeUndefined();
        expect(page.coverage).toMatchObject({returned: returned.length, remaining: 0, complete: true, next_cursor: null});
        break;
      }
      expect(page.coverage.complete).toBe(false);
      const remaining = page.remaining_ids;
      expect(Array.isArray(remaining)).toBe(true);
      expect(remaining!.length).toBeGreaterThanOrEqual(1);
      expect(remaining!.length).toBeLessThanOrEqual(39);
      expect(remaining!.length).toBeLessThan(previousRemaining);
      previousRemaining = remaining!.length;
      expect(remaining!.some(id => returned.includes(id))).toBe(false);
      expect(page.coverage.remaining).toBe(remaining!.length);
      page = await f.read({ids: remaining!});
    }
    expect(seen.sort((a, b) => a - b)).toEqual(requested);
  });

  it('supports ids with kind, duplicate/nonexistent/cross-challenge ids, 40 ids with 39 remaining and limit 1', async () => {
    const f = fixture({challenges: ['X', 'Y']});
    f.bindRecon();
    seedTool(f.store, 't1', {args: {path: 'work/t1'}, result: {data: 't1'}});
    const note = f.store.note(scopeOf('n1'), {kind: 'decision', assessment: 'decision row'}, () => true) as {id: number};
    seedTool(f.store, 't2', {args: {path: 'work/t2'}, result: {data: 't2'}});
    const kindPage = await f.read({ids: [1, note.id, 3], kind: 'decision'});
    expect(kindPage.records.map(r => asNumber(asRecord(r).id))).toEqual([note.id]);
    expect(kindPage.done).toBe(true);
    expect(kindPage.coverage.total).toBe(1);
    const duplicatePage = await f.read({ids: [1, 1, 3]});
    expect(duplicatePage.records.map(r => asNumber(asRecord(r).id))).toEqual([1, 3]);
    expect(duplicatePage.coverage.total).toBe(2);
    expect(duplicatePage.coverage.included_ids).toEqual([1, 3]);
    const missingPage = await f.read({ids: [9999, 9998]});
    expect(missingPage.records).toEqual([]);
    expect(missingPage.done).toBe(true);
    expect(missingPage.coverage.total).toBe(0);
    const yId = seedTool(f.store, 'y1', {challenge: 'Y', session: 'recon-y', result: {data: 'y'}});
    const crossPage = await f.read({ids: [1, yId]});
    expect(crossPage.records.map(r => asNumber(asRecord(r).id))).toEqual([1]);
    const onlyY = await f.read({ids: [yId]});
    expect(onlyY.records).toEqual([]);
    expect(onlyY.coverage.total).toBe(0);
    const emptyIds = await f.read({ids: []});
    expect(emptyIds.records).toEqual([]);
    expect(emptyIds.coverage.total).toBe(0);
    expect(emptyIds.remaining_ids).toBeUndefined();
    for (const bad of [
      {ids: [1], after_id: 0}, {ids: [1], cursor: '1:1'}, {ids: [1], start_sequence: 1},
      {ids: [1], end_sequence: 5}, {ids: [1], step_id: 'x'}, {after_id: 0, cursor: '1:1'},
    ]) expect(() => f.store.planReconRead('A', 'X', bad)).toThrow(/exclusive/);
    expect(() => f.store.planReconRead('A', 'X', {ids: Array.from({length: 41}, (_, i) => i + 1)})).toThrow();

    const forty = fixture();
    forty.bindRecon();
    bulkInsert(forty.store, Array.from({length: 40}, (_, i) => ({id: i + 1, sequence: i + 1, call: `f${i}`, status: 'completed', result_json: JSON.stringify({data: 'small'})})));
    const allIds = Array.from({length: 40}, (_, i) => i + 1);
    const seen: number[] = [];
    let page = await forty.read({ids: allIds, limit: 1});
    expect(page.records).toHaveLength(1);
    expect(page.done).toBe(false);
    expect(page.next_cursor).toBeNull();
    expect(page.remaining_ids).toHaveLength(39);
    for (let guard = 0; guard < 45; guard++) {
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      const returned = page.records.map(r => asNumber(asRecord(r).id));
      expect(returned).toHaveLength(1);
      seen.push(...returned);
      if (page.done) {
        expect(page.remaining_ids).toBeUndefined();
        expect(page.coverage).toMatchObject({remaining: 0, complete: true, returned: 1});
        break;
      }
      expect(page.remaining_ids!.length).toBeGreaterThanOrEqual(1);
      expect(page.remaining_ids!.length).toBeLessThanOrEqual(39);
      page = await forty.read({ids: page.remaining_ids!, limit: 1});
    }
    expect(seen).toHaveLength(40);
    expect(new Set(seen).size).toBe(40);
    expect(seen.sort((a, b) => a - b)).toEqual(allIds);
  });
});

describe('T09 after_id continuation semantics and non-monotonic counterexample', () => {
  it('supports cursor and after_id continuation on normal same-order rows and exposes total/fingerprint changes', async () => {
    const f = fixture();
    f.bindRecon();
    bulkInsert(f.store, Array.from({length: 25}, (_, i) => ({id: i + 1, sequence: i + 1, call: `c${i}`, status: 'completed', result_json: JSON.stringify({data: `r${i}`})})));
    const first = await f.read({after_id: 10, kind: 'tool', limit: 3});
    expect(first.records.map(r => asNumber(asRecord(r).id))).toEqual([11, 12, 13]);
    expect(first.coverage).toMatchObject({total: 15, returned: 3, remaining: 12, complete: false, next_cursor: '13:13'});
    expect(first.fingerprint).toBe(f.store.records('A', 'X', {after_id: 10, kind: 'tool', limit: 3}).fingerprint);
    // Cursor continuation changes basis/total/fingerprint honestly.
    const cursorFirst = await f.read({cursor: first.next_cursor!, kind: 'tool', limit: 3});
    expect(cursorFirst.records.map(r => asNumber(asRecord(r).id))).toEqual([14, 15, 16]);
    expect(cursorFirst.coverage).toMatchObject({total: 25, returned: 3, remaining: 9, complete: false});
    expect(cursorFirst.fingerprint).toBe(f.store.records('A', 'X', {limit: 1}).fingerprint);
    expect(cursorFirst.fingerprint).not.toBe(first.fingerprint);
    const cursorIds: number[] = [11, 12, 13];
    let page = cursorFirst;
    for (;;) {
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      cursorIds.push(...page.records.map(r => asNumber(asRecord(r).id)));
      if (page.done) break;
      page = await f.read({cursor: page.next_cursor!, kind: 'tool', limit: 3});
    }
    expect(page.next_cursor).toBeNull();
    expect(page.coverage.remaining).toBe(0);
    expect(cursorIds).toEqual(Array.from({length: 15}, (_, i) => i + 11));
    // after_id continuation keeps a shrinking basis and changes total/fingerprint per page.
    const afterIds: number[] = [11, 12, 13];
    let afterPage = await f.read({after_id: 13, kind: 'tool', limit: 3});
    expect(afterPage.coverage).toMatchObject({total: 12, returned: 3, remaining: 9, complete: false});
    expect(afterPage.fingerprint).toBe(f.store.records('A', 'X', {after_id: 13, kind: 'tool', limit: 3}).fingerprint);
    expect(afterPage.fingerprint).not.toBe(first.fingerprint);
    for (;;) {
      expect(jsonUtf8Bytes(afterPage)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      afterIds.push(...afterPage.records.map(r => asNumber(asRecord(r).id)));
      if (afterPage.done) break;
      afterPage = await f.read({after_id: afterIds.at(-1)!, kind: 'tool', limit: 3});
    }
    expect(afterPage.coverage.remaining).toBe(0);
    expect(afterIds).toEqual(Array.from({length: 15}, (_, i) => i + 11));
    expect(() => f.store.planReconRead('A', 'X', {after_id: 10, cursor: '10:10'})).toThrow(/exclusive/);
  });

  it('keeps step_id and sequence range filters across both continuation styles', async () => {
    const f = fixture();
    f.bindRecon();
    bulkInsert(f.store, Array.from({length: 20}, (_, i) => ({id: i + 1, sequence: i + 1, call: `c${i}`, status: 'completed', result_json: JSON.stringify({data: `r${i}`})})));
    // Interleave a different step_id inside the queried sequence range so a missing step_id filter cannot pass.
    f.store.db.prepare("UPDATE recon_turns SET step_id=CASE WHEN id % 2 = 1 THEN 'shared-step' ELSE 'other-step' END WHERE id BETWEEN 1 AND 20").run();
    const expected = [9, 11, 13, 15, 17];
    const first = await f.read({after_id: 8, step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 2});
    expect(first.records.map(r => asNumber(asRecord(r).id))).toEqual([9, 11]);
    expect(first.coverage).toMatchObject({total: 5, returned: 2, remaining: 3, next_cursor: '11:11'});
    const cursorPage = await f.read({cursor: '11:11', step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 2});
    expect(cursorPage.records.map(r => asNumber(asRecord(r).id))).toEqual([13, 15]);
    expect(cursorPage.coverage).toMatchObject({total: 7, returned: 2, remaining: 1, next_cursor: '15:15'});
    expect(cursorPage.fingerprint).toBe(f.store.records('A', 'X', {step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 1}).fingerprint);
    expect(cursorPage.fingerprint).not.toBe(first.fingerprint);
    const cursorIds: number[] = [9, 11];
    let page = cursorPage;
    for (;;) {
      cursorIds.push(...page.records.map(r => asNumber(asRecord(r).id)));
      if (page.done) break;
      page = await f.read({cursor: page.next_cursor!, step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 2});
      expect(page.fingerprint).toBe(cursorPage.fingerprint);
      expect(page.coverage.total).toBe(7);
    }
    expect(cursorIds).toEqual(expected);
    expect(page.coverage.remaining).toBe(0);
    const afterIds: number[] = [9, 11];
    let afterPage = await f.read({after_id: 11, step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 2});
    expect(afterPage.coverage).toMatchObject({total: 3, returned: 2, remaining: 1, next_cursor: '15:15'});
    expect(afterPage.fingerprint).not.toBe(cursorPage.fingerprint);
    for (;;) {
      afterIds.push(...afterPage.records.map(r => asNumber(asRecord(r).id)));
      if (afterPage.done) break;
      afterPage = await f.read({after_id: afterIds.at(-1)!, step_id: 'shared-step', start_sequence: 5, end_sequence: 18, limit: 2});
    }
    expect(afterIds).toEqual(expected);
  });

  it('reveals the non-monotonic seeded DB limitation of cursor vs after_id continuation', async () => {
    const f = fixture();
    f.bindRecon();
    for (let i = 0; i < 3; i++) seedTool(f.store, `n${i}`, {result: {data: `n${i}`}});
    f.store.db.prepare('UPDATE recon_turns SET sequence=10 WHERE id=1').run();
    f.store.db.prepare('UPDATE recon_turns SET sequence=5 WHERE id=2').run();
    f.store.db.prepare('UPDATE recon_turns SET sequence=1 WHERE id=3').run();
    const first = await f.read({after_id: 1, limit: 1});
    expect(first.records.map(r => asNumber(asRecord(r).id))).toEqual([3]);
    expect(first.coverage).toMatchObject({total: 2, returned: 1, remaining: 1, next_cursor: '1:3'});
    const cursorPage = await f.read({cursor: first.next_cursor!, limit: 1});
    expect(cursorPage.records.map(r => asNumber(asRecord(r).id))).toEqual([2]);
    expect(cursorPage.coverage).toMatchObject({total: 3, returned: 1, remaining: 1});
    expect(cursorPage.fingerprint).not.toBe(first.fingerprint);
    const cursorLast = await f.read({cursor: cursorPage.next_cursor!, limit: 1});
    // Cursor continuation can reach id 1, which the after_id basis excluded.
    expect(cursorLast.records.map(r => asNumber(asRecord(r).id))).toEqual([1]);
    expect(cursorLast.done).toBe(true);
    // after_id continuation after id 3 misses id 2 (id 2 < 3 though sequence 5 > 1).
    const afterPage = await f.read({after_id: 3, limit: 1});
    expect(afterPage.records).toEqual([]);
    expect(afterPage.done).toBe(true);
    expect(afterPage.coverage.remaining).toBe(0);
  });
});

describe('T10 immutable publish snapshot and cross-page append', () => {
  it('does not drift while publish is in flight and returns the real publication shape', async () => {
    const f = fixture();
    f.bindRecon();
    const id1 = seedRunning(f.store, 'live');
    const before = f.store.trajectoryIndex('A', 'X');
    const publisher = f.internals.publications;
    const originalPublish = publisher.publish;
    const realPublish = publisher.publish.bind(publisher);
    let captured: Buffer | undefined;
    let injected = false;
    publisher.publish = async (dir, source, bytes, complete, args, active) => {
      const result = await realPublish(dir, source, bytes, complete, args, active);
      if (!injected && source.resource === 'recon-export') {
        injected = true;
        captured = Buffer.from(bytes);
        seedTool(f.store, 'late', {result: {data: 'late'}});
        f.store.db.prepare("UPDATE recon_turns SET status='completed' WHERE id=?").run(id1);
      }
      return result;
    };
    try {
      const page = await f.read({});
      expect(injected).toBe(true);
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      expect(page.records).toHaveLength(1);
      expect(asNumber(asRecord(page.records[0]).id)).toBe(id1);
      expect(asRecord(page.records[0]).status).toBe('running');
      expect(page.index).toHaveLength(1);
      expect(asRecord(page.index[0]).status).toBe('running');
      expect(page.fingerprint).toBe(before.fingerprint);
      expect(page.coverage).toMatchObject({total: 1, returned: 1, remaining: 0, complete: true, next_cursor: null});
      expect(page.in_flight_ids).toEqual([id1]);
      const exportPub = asRecord(page.export);
      expect(exportPub).toMatchObject({snapshotFixed: true, rangeComplete: true});
      expect(typeof exportPub.ref).toBe('string');
      expect(typeof exportPub.path).toBe('string');
      expect(typeof exportPub.sha256).toBe('string');
      expect(typeof exportPub.size).toBe('number');
      expect(captured).toBeDefined();
      const exported = parseExport(captured!);
      expect(exported.records).toHaveLength(1);
      expect(asRecord(firstRecord(exported.records)).status).toBe('running');
      expect(exported.fingerprint).toBe(before.fingerprint);
      expect(exported.coverage).toMatchObject({total: 1, returned: 1, remaining: 0, complete: true});
      const stored = await f.publisherBytes(asString(exportPub.ref));
      expect(stored.equals(captured!)).toBe(true);
      // The database did change after the snapshot, but the page and export did not.
      expect(f.store.allRecords('A', 'X')).toHaveLength(2);
      expect(asRecord(f.store.allRecords('A', 'X')[0]).status).toBe('completed');
    } finally {
      publisher.publish = originalPublish;
    }
  });

  it('includes rows appended between pages on cursor continuation without duplicates or gaps', async () => {
    const f = fixture();
    f.bindRecon();
    for (let i = 0; i < 5; i++) seedTool(f.store, `c${i}`, {result: {data: `r${i}`}});
    const first = await f.read({limit: 2});
    expect(first.records.map(r => asNumber(asRecord(r).id))).toEqual([1, 2]);
    expect(first.coverage).toMatchObject({total: 5, returned: 2, remaining: 3, next_cursor: '2:2'});
    const fp1 = first.fingerprint;
    seedTool(f.store, 'late1', {result: {data: 'late1'}});
    seedTool(f.store, 'late2', {result: {data: 'late2'}});
    const seen = [1, 2];
    let page = await f.read({cursor: first.next_cursor!, limit: 2});
    expect(page.coverage.total).toBe(7);
    expect(page.fingerprint).not.toBe(fp1);
    expect(page.records.map(r => asNumber(asRecord(r).id))).toEqual([3, 4]);
    while (!page.done) {
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      seen.push(...page.records.map(r => asNumber(asRecord(r).id)));
      page = await f.read({cursor: page.next_cursor!, limit: 2});
    }
    seen.push(...page.records.map(r => asNumber(asRecord(r).id)));
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(page.done).toBe(true);
    expect(page.coverage).toMatchObject({total: 7, remaining: 0, complete: true, next_cursor: null});
  });
});

const worstChunkedExport: ChunkedReconReadExport = {
  ref: 'f'.repeat(36), path: `published/${'f'.repeat(36)}.bin`, sha256: 'f'.repeat(64),
  size: 1_048_576, start: 1_048_576, end: 1_048_576, originalBytes: 1_048_576,
  originalComplete: false, rangeComplete: true, snapshotFixed: true,
  chunked: true, part_count: 999_999, total_bytes: Number.MAX_SAFE_INTEGER, total_sha256: 'f'.repeat(64),
};
const tuneExportPlan = (store: ExperienceStore, id: number, target: number) => {
  let dataLen = Math.max(0, target - 3_000);
  for (let attempt = 0; attempt < 12; attempt++) {
    setResultJson(store, id, {data: 'a'.repeat(dataLen)});
    const plan = store.planReconRead('A', 'X', {ids: [id]});
    const delta = target - plan.exportBytes.length;
    if (delta === 0) return {plan, dataLen};
    dataLen += delta;
    if (dataLen < 0) throw new Error('export tuning underflow');
  }
  throw new Error('export tuning did not converge');
};

describe('T11 export 1 MiB boundary, chunking, UTF-8 split and unavailable', () => {
  it('publishes an exact 1,048,576 byte export as one readable ref', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'exact-single', {result: {data: ''}});
    const {plan, dataLen} = tuneExportPlan(f.store, id, RECON_EXPORT_MAX_BYTES);
    expect(plan.exportMode).toBe('single');
    const page = await f.read({ids: [id]});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const exportPub = asRecord(page.export);
    expect(exportPub).toMatchObject({snapshotFixed: true, rangeComplete: true});
    expect(exportPub.size).toBe(RECON_EXPORT_MAX_BYTES);
    expect(exportPub.chunked).toBeUndefined();
    const bytes = await f.publisherBytes(asString(exportPub.ref));
    expect(bytes.length).toBe(RECON_EXPORT_MAX_BYTES);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(asString(exportPub.sha256));
    const exported = parseExport(bytes);
    expect(asString(asRecord(firstRecord(exported.records).result_json).data)).toBe('a'.repeat(dataLen));
  });

  it('chunks an exact 1,048,577 byte export into readable <=256 KiB parts with a readable manifest', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'exact-chunked', {result: {data: ''}});
    const {plan, dataLen} = tuneExportPlan(f.store, id, RECON_EXPORT_MAX_BYTES + 1);
    expect(plan.exportMode).toBe('chunked');
    const page = await f.read({ids: [id]});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const exportPub = asRecord(page.export);
    expect(exportPub).toMatchObject({chunked: true, snapshotFixed: true, rangeComplete: true});
    expect(exportPub.total_bytes).toBe(RECON_EXPORT_MAX_BYTES + 1);
    expect(exportPub.part_count).toBe(Math.ceil((RECON_EXPORT_MAX_BYTES + 1) / RECON_EXPORT_CHUNK_BYTES));
    expect(asNumber(exportPub.size)).toBeLessThanOrEqual(RECON_EXPORT_MAX_BYTES);
    const manifestBytes = await f.publisherBytes(asString(exportPub.ref));
    expect(manifestBytes.length).toBeLessThanOrEqual(RECON_EXPORT_MAX_BYTES);
    const manifest = asRecord(JSON.parse(manifestBytes.toString('utf8')));
    expect(manifest).toMatchObject({schema: 'recon-export-index-v1', encoding: 'utf8-markdown-json', included_ids: [id], size: RECON_EXPORT_MAX_BYTES + 1, sha256: exportPub.total_sha256});
    const parts = manifest.parts as unknown[];
    expect(parts).toHaveLength(asNumber(exportPub.part_count));
    const chunks: Buffer[] = [];
    for (const part of parts) {
      const partRecord = asRecord(part);
      expect(asNumber(partRecord.size)).toBeLessThanOrEqual(RECON_EXPORT_CHUNK_BYTES);
      const partBytes = await f.publisherBytes(asString(partRecord.ref));
      expect(partBytes.length).toBe(asNumber(partRecord.size));
      chunks.push(partBytes);
    }
    const joined = Buffer.concat(chunks);
    expect(joined.length).toBe(RECON_EXPORT_MAX_BYTES + 1);
    expect(createHash('sha256').update(joined).digest('hex')).toBe(asString(exportPub.total_sha256));
    expect(parseExport(joined).fingerprint).toBe(page.fingerprint);
    expect(asString(asRecord(firstRecord(parseExport(joined).records).result_json).data)).toBe('a'.repeat(dataLen));
    // Real artifact.read tool integration on the small manifest ref.
    const viaTool = await f.artifactRead(asString(exportPub.ref));
    expect(viaTool.equals(manifestBytes)).toBe(true);
  });

  it('splits multi-byte UTF-8 characters across chunk boundaries without corrupting the reassembled export', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'utf8-chunks', {result: {data: ''}});
    let sample = '';
    let plan = f.store.planReconRead('A', 'X', {ids: [id]});
    for (let prefix = 0; prefix < 4; prefix++) {
      sample = 'a'.repeat(prefix) + '😀'.repeat(300_000);
      setResultJson(f.store, id, {data: sample});
      plan = f.store.planReconRead('A', 'X', {ids: [id]});
      const boundaryByte = plan.exportBytes[RECON_EXPORT_CHUNK_BYTES] ?? 0;
      if (plan.exportBytes.length > RECON_EXPORT_MAX_BYTES && (boundaryByte & 0xc0) === 0x80) break;
    }
    expect(plan.exportBytes.length).toBeGreaterThan(RECON_EXPORT_MAX_BYTES);
    expect((plan.exportBytes[RECON_EXPORT_CHUNK_BYTES]! & 0xc0)).toBe(0x80);
    const page = await f.read({ids: [id]});
    const exportPub = asRecord(page.export);
    expect(exportPub.chunked).toBe(true);
    expect(exportPub.total_bytes).toBe(plan.exportBytes.length);
    expect(exportPub.total_sha256).toBe(plan.exportSha256);
    const manifest = asRecord(JSON.parse((await f.publisherBytes(asString(exportPub.ref))).toString('utf8')));
    const chunks: Buffer[] = [];
    for (const part of manifest.parts as unknown[]) chunks.push(await f.publisherBytes(asString(asRecord(part).ref)));
    const joined = Buffer.concat(chunks);
    expect(joined.length).toBe(plan.exportBytes.length);
    expect(createHash('sha256').update(joined).digest('hex')).toBe(plan.exportSha256);
    expect((joined[RECON_EXPORT_CHUNK_BYTES]! & 0xc0)).toBe(0x80);
    expect(asString(asRecord(firstRecord(parseExport(joined).records).result_json).data)).toBe(sample);
  });

  it('returns unavailable without publishing any ref when the export cannot be represented safely', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'unavailable', {result: {data: 'x'.repeat(300)}});
    const plan = f.store.planReconRead('A', 'X', {}, {maxExportBytes: 200});
    expect(plan.exportMode).toBe('unavailable');
    expect(plan.exportOriginalBytes).toBe(plan.exportBytes.length);
    expect(plan.exportBytes.length).toBeGreaterThan(200);
    const originalPlan = f.store.planReconRead.bind(f.store);
    f.store.planReconRead = () => plan;
    const publisher = f.internals.publications;
    const originalPublish = publisher.publish;
    let publishCalls = 0;
    publisher.publish = async (dir, source, bytes, complete, args, active) => { publishCalls++; return originalPublish(dir, source, bytes, complete, args, active); };
    try {
      const page = await f.read({ids: [id]});
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      expect(page.export).toEqual({status: 'unavailable', reason: 'export_exceeds_artifact_limit', originalBytes: plan.exportOriginalBytes, limitBytes: RECON_EXPORT_MAX_BYTES, snapshotFixed: false});
      expect(publishCalls).toBe(0);
      expect(f.service.publicationSnapshot()).toEqual([]);
    } finally {
      publisher.publish = originalPublish;
      f.store.planReconRead = originalPlan;
    }
  });

  it('uses custom maxExportBytes to drop records from multi-record pages and bounds custom chunk sizes', async () => {
    const f = fixture();
    f.bindRecon();
    for (let i = 0; i < 5; i++) seedTool(f.store, `m${i}`, {result: {data: 'x'.repeat(300)}});
    const defaultPlan = f.store.planReconRead('A', 'X', {limit: 20});
    expect(defaultPlan.pageWithoutExport.records).toHaveLength(5);
    const smallPlan = f.store.planReconRead('A', 'X', {limit: 20}, {maxExportBytes: 3_000});
    expect(smallPlan.pageWithoutExport.records).toHaveLength(1);
    expect(smallPlan.exportMode).toBe('single');
    expect(smallPlan.exportBytes.length).toBeLessThanOrEqual(3_000);
    expect(smallPlan.pageWithoutExport.done).toBe(false);
    expect(smallPlan.pageWithoutExport.next_cursor).toBe('1:1');
    expect(smallPlan.pageWithoutExport.coverage).toMatchObject({total: 5, returned: 1, remaining: 4});
    setResultJson(f.store, 1, {data: 'x'.repeat(3_000)});
    const chunkPlan = f.store.planReconRead('A', 'X', {ids: [1]}, {maxExportBytes: 4_000});
    expect(chunkPlan.exportMode).toBe('chunked');
    expect(chunkPlan.exportChunkBytes).toBe(4_000);
    expect(chunkPlan.exportBytes.length).toBeGreaterThan(4_000);
  });

  it('validates custom budgets and proves the worst Tier 4D page fits RECON_READ_MIN_BYTES', () => {
    const f = fixture();
    const store = f.store;
    for (const bad of [{maxBytes: RECON_READ_MIN_BYTES - 1}, {maxBytes: RECON_READ_MAX_BYTES + 1}, {maxBytes: 4_096.5}, {maxExportBytes: 0}, {maxExportBytes: RECON_EXPORT_MAX_BYTES + 1}, {maxExportBytes: 1.5}]) {
      expect(() => store.planReconRead('A', 'X', {}, bad)).toThrow();
    }
    const max = Number.MAX_SAFE_INTEGER;
    const maxJsonString = (cap: number) => truncateStringToJsonUtf8Bytes('x'.repeat(cap), cap);
    const truncatedFields = ['kind', 'status', 'step_id', 'role', 'session_id', 'execution_ref', 'message_id', 'turn_no', 'call_id', 'tool', 'result_sha256', 'result_size', 'original_complete', 'association', 'created_at', 'updated_at', 'finished_at', 'superseded_by', 'args_meta', 'result_meta', 'args_shape', 'args_json', 'result_json', 'note_json', 'visible_intent', 'visible_observation'];
    const syntheticWorstTier4D = {
      records: [{id: max, sequence: max, kind: 'handoff', status: maxJsonString(32), record_truncated: true, truncated_fields: truncatedFields}],
      index: [], next_cursor: null, done: false, fingerprint: 'f'.repeat(64),
      coverage: {total: max, returned: 1, remaining: 39, complete: false, next_cursor: null, included_ids: [max], index_truncated: true, index_total: max, index_returned: 0, index_omitted: max, in_flight_total: max, in_flight_omitted: max, truncated_record_ids: [max]},
      in_flight_ids: [],
      process_storage: {state: 'paused', at: max, callID: maxJsonString(RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES)},
      remaining_ids: Array.from({length: 39}, (_, i) => max - i),
      export: worstChunkedExport,
    };
    expect(jsonUtf8Bytes(syntheticWorstTier4D)).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);

    // Actual fitting at the minimum budget with worst scalar/meta/payload fields, 39 remaining IDs and max callID.
    const baseId = Number.MAX_SAFE_INTEGER - 200;
    const ids = Array.from({length: 40}, (_, i) => baseId + i);
    const huge = 'h'.repeat(30_000);
    bulkInsert(store, ids.map((id, i) => ({
      id, sequence: i + 1, call: `worst-${i}`, status: 'completed', step_id: 's'.repeat(30_000), session: 'session-' + 'q'.repeat(30_000),
      message_id: 'm'.repeat(30_000), args_json: JSON.stringify({a: huge}), result_json: JSON.stringify({d: huge}), note_json: JSON.stringify({slot: 'facts', text: huge}),
      visible_intent: huge, visible_observation: huge, args_shape_json: JSON.stringify({shape: huge}),
      args_meta_json: JSON.stringify({sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({length: 50}, (_, j) => `r${j}${'x'.repeat(20)}`)}),
      result_meta_json: JSON.stringify({sha256: 'b'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({length: 50}, (_, j) => `t${j}${'y'.repeat(20)}`)}),
    })));
    const plan = store.planReconRead('A', 'X', {ids, limit: 1}, {maxBytes: RECON_READ_MIN_BYTES, maxExportBytes: 5_000, processStorage: {state: 'paused', at: max, callID: 'k'.repeat(30_000)}});
    expect(jsonUtf8Bytes({...plan.pageWithoutExport, export: worstChunkedExport})).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);
    expect(plan.pageWithoutExport.remaining_ids).toHaveLength(39);
    expect(asRecord(plan.pageWithoutExport.records[0]).record_truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(asRecord(plan.pageWithoutExport.process_storage).callID), 'utf8')).toBeLessThanOrEqual(RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES);
  });
});

describe('R3 serialization failures and R4 fixed Phase 1 in-flight set', () => {
  it('R3: targeted serialization failures keep a bounded page, return unavailable with unknown size, and publish nothing', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'fail-export', {args: {path: 'work/f'}, result: {__failPayload: true, data: 'x'.repeat(30_000)}});
    f.store.db.prepare('UPDATE recon_turns SET args_meta_json=?, args_shape_json=? WHERE id=?').run(
      JSON.stringify({sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'none', __failSerialize: true}),
      JSON.stringify({shape: 'x'.repeat(1_000), __failSerialize: true}), id);
    const originalPlan = f.store.planReconRead.bind(f.store);
    const realStringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object') {
        const rec = value as Record<string, unknown>;
        if (rec.__failSerialize === true || rec.__failPayload === true || rec.schema === 'recon-read-export-v1') throw new RangeError('Invalid string length');
      }
      return realStringify(value, ...(rest as []));
    });
    let plan: ReturnType<typeof originalPlan> | undefined;
    try { plan = f.store.planReconRead('A', 'X', {ids: [id]}); } finally { spy.mockRestore(); }
    expect(plan).toBeDefined();
    expect(plan!.exportMode).toBe('unavailable');
    expect(plan!.exportOriginalBytes).toBeNull();
    expect(plan!.exportBytes.length).toBe(0);
    expect(jsonUtf8Bytes(plan!.pageWithoutExport)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const failedRecord = asRecord(plan!.pageWithoutExport.records[0]);
    expect(failedRecord.record_truncated).toBe(true);
    expect(asRecord(failedRecord.result_json).original_bytes).toBeNull();
    expect(JSON.stringify(plan!.pageWithoutExport)).not.toContain(String(Number.MAX_SAFE_INTEGER));
    const original = f.store.planReconRead.bind(f.store);
    f.store.planReconRead = () => plan!;
    const publisher = f.internals.publications;
    const originalPublish = publisher.publish;
    let publishCalls = 0;
    publisher.publish = async (...args: Parameters<PublisherAccess['publish']>) => { publishCalls++; return originalPublish(...args); };
    try {
      const page = await f.read({ids: [id]});
      expect(page.export).toEqual({status: 'unavailable', reason: 'export_exceeds_artifact_limit', originalBytes: null,
        limitBytes: RECON_EXPORT_MAX_BYTES, snapshotFixed: false});
      expect(publishCalls).toBe(0);
      expect(f.service.publicationSnapshot()).toEqual([]);
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    } finally { f.store.planReconRead = original; publisher.publish = originalPublish; }
    // A failure while serializing index rows for the fingerprint falls back without aborting the page.
    const spy2 = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && Object.hasOwn(value, 'args_shape') && Object.hasOwn(value, 'cursor')) throw new RangeError('Invalid string length');
      return realStringify(value, ...(rest as []));
    });
    let plan2: ReturnType<typeof originalPlan> | undefined;
    try { plan2 = f.store.planReconRead('A', 'X', {ids: [id]}); } finally { spy2.mockRestore(); }
    expect(plan2!.pageWithoutExport.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(jsonUtf8Bytes(plan2!.pageWithoutExport)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
  });

  it('R4: Phase 1 keeps the first candidate in-flight set fixed instead of shrinking it to admit a second record', () => {
    const f = fixture();
    const meta = JSON.stringify({sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'none'});
    bulkInsert(f.store, Array.from({length: 35}, (_, i) => ({
      id: i + 1, sequence: i + 1, call: `r${i}`, session: 'recon', role: 'recon', message_id: `m-${i + 1}`, status: 'running',
      args_json: JSON.stringify({path: `work/${i + 1}`}), args_meta_json: meta,
      result_json: JSON.stringify({data: 'r'.repeat(2_000)}), result_meta_json: meta, result_sha256: 'b'.repeat(64), result_size: 2_000,
    })));
    const one = f.store.planReconRead('A', 'X', {limit: 1});
    const two = f.store.planReconRead('A', 'X', {limit: 2});
    expect(one.pageWithoutExport.index).toHaveLength(35);
    expect(two.pageWithoutExport.index).toHaveLength(35);
    expect(one.pageWithoutExport.in_flight_ids).toHaveLength(35);
    expect(two.pageWithoutExport.in_flight_ids).toEqual(one.pageWithoutExport.in_flight_ids);
    expect(one.pageWithoutExport.records).toHaveLength(1);
    expect(two.pageWithoutExport.records).toHaveLength(1);
    expect(jsonUtf8Bytes({...one.pageWithoutExport, export: worstChunkedExport})).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(jsonUtf8Bytes({...two.pageWithoutExport, export: worstChunkedExport})).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
  });
});

describe('T12 investigationView, saveDraft and records() compatibility', () => {
  it('keeps full store records, view.all vs 200-entry view.index, recent six rows and saveDraft source_range', () => {
    const f = fixture();
    f.bindRecon();
    for (let i = 0; i < 258; i++) seedTool(f.store, `h${i}`, {result: {data: `r${i}`}});
    seedRunning(f.store, 'still-running');
    const bigId = seedTool(f.store, 'big-tail', {result: {data: 'z'.repeat(27_000)}});
    const trajectory = f.store.trajectoryIndex('A', 'X');
    const view = investigationView(f.store, 'A', 'X');
    expect(view.fingerprint).toBe(trajectory.fingerprint);
    expect(view.all).toHaveLength(260);
    expect(view.index).toHaveLength(INDEX_PAGE);
    expect(view.coverage).toMatchObject({total: 260, returned: INDEX_PAGE, remaining: 60, complete: false});
    expect(view.index.map(e => e.id)).toEqual(view.all.slice(0, INDEX_PAGE).map(e => e.id));
    const terminalIds = view.all.filter(e => e.status !== 'running').slice(-RECENT_STEPS).map(e => e.id);
    expect(view.recent.map(s => asNumber(s.id))).toEqual(terminalIds);
    expect(view.recent).toHaveLength(6);
    const recentBig = view.recent.find(s => asNumber(s.id) === bigId)!;
    expect(asRecord(recentBig.result)).toEqual({data: 'z'.repeat(27_000)});
    expect(() => investigationView(f.store, 'A', 'X', {cursor: 'not-a-cursor'})).toThrow();
    const emptyCursorView = investigationView(f.store, 'A', 'X', {cursor: ''});
    expect(emptyCursorView.index.map(e => e.id)).toEqual(view.index.map(e => e.id));
    const tailView = investigationView(f.store, 'A', 'X', {tail: true, session: 'recon'});
    expect(tailView.index.map(e => e.id)).toEqual(view.all.slice(-INDEX_PAGE).map(e => e.id));
    // records() keeps its default untruncated shape and complete index.
    const selected = f.store.records('A', 'X', {ids: [bigId]});
    expect(asRecord(selected.records[0]).result_json).toEqual({data: 'z'.repeat(27_000)});
    expect(asRecord(selected.records[0]).record_truncated).toBeUndefined();
    expect(f.store.records('A', 'X', {limit: 40}).index).toHaveLength(260);
    const draft = f.store.saveDraft({run_id: 'A', challenge_id: 'X', outcome: 'unknown', outcome_ref: [], end_reason: 'completed',
      input: {sources: [{ref: 'artifact:art-1', content: 'x'}], source_manifest: [{ref: 'artifact:art-1'}]}});
    expect(draft.input.source_range).toMatchObject({first_sequence: 1, last_sequence: 260, total: 260, fingerprint: trajectory.fingerprint, artifact_refs: ['artifact:art-1'], running: 1, unknown: 0});
  });
});

describe('T13 role visibility, fail-closed execution and tool budget', () => {
  it('denies recon.read to verifier/coordinator/recovery-critic and enabled static-analyst, and hides export refs', async () => {
    const f = fixture({budget: {allowParallelStaticAnalysis: true}});
    f.bindRecon();
    expect(f.internals.disabledRoles.has('static-analyst')).toBe(false);
    f.bind('domain-solver', 'domain-solver', 'X'); f.execution('domain-solver', 'domain-solver');
    f.bind('engineer', 'engineer', 'X'); f.execution('engineer', 'engineer');
    f.bind('verifier', 'verifier', 'X'); f.execution('verifier', 'verifier');
    f.bind('coordinator', 'coordinator', 'X');
    f.bind('recovery-critic', 'recovery-critic', 'X');
    f.bind('static-analyst', 'static-analyst', 'X');
    await expect(f.service.handle('static-analyst', 'tool.before', {tool: 'ctf_workspace_list', callID: 'sa-check', args: {}})).resolves.toMatchObject({allowed: true});
    seedTool(f.store, 'visible', {result: {data: 'ok'}});
    const page = await f.read({});
    const exportRef = asString(asRecord(page.export).ref);
    for (const role of ['verifier', 'coordinator', 'recovery-critic', 'static-analyst']) {
      await expect(f.service.handle(role, 'tool.execute', {tool: 'recon.read', callID: `deny-${role}`, messageID: `deny-m-${role}`, args: {}})).rejects.toThrow(/tool not permitted/);
    }
    await expect(f.service.handle('static-analyst', 'tool.execute', {tool: 'artifact.read', callID: 'sa-read-export', args: {ref: exportRef}})).rejects.toThrow(/artifact source/);
    const listed = asRecord(await f.service.handle('static-analyst', 'tool.execute', {tool: 'workspace.list', callID: 'sa-list', args: {path: 'published'}}));
    expect(JSON.stringify(listed)).not.toContain(exportRef);
    // Chunked export refs are also invisible to static-analyst.
    const hugeId = seedTool(f.store, 'huge-for-chunks', {result: {data: 'q'.repeat(1_200_000)}});
    const chunkedPage = await f.read({ids: [hugeId]});
    const chunkedPub = asRecord(chunkedPage.export);
    expect(chunkedPub.chunked).toBe(true);
    const manifest = asRecord(JSON.parse((await f.publisherBytes(asString(chunkedPub.ref))).toString('utf8')));
    const partRefs = (manifest.parts as unknown[]).map(p => asString(asRecord(p).ref));
    for (const ref of [asString(chunkedPub.ref), ...partRefs]) {
      await expect(f.service.handle('static-analyst', 'tool.execute', {tool: 'artifact.read', callID: `sa-ref-${ref.slice(0, 8)}`, args: {ref}})).rejects.toThrow(/artifact source/);
    }
    // No running execution fails closed.
    f.bind('recon-noexec', 'recon', 'X');
    await expect(f.service.handle('recon-noexec', 'tool.execute', {tool: 'recon.read', callID: 'noexec', messageID: 'noexec-m', args: {}})).rejects.toThrow(/artifact execution/);
    // Tool descriptions and the 29-tool budget stay unchanged.
    expect(DESCRIBED_TOOLS).toHaveLength(29);
    expect(Object.keys(MANAGED_TOOL_DESCRIPTIONS)).toHaveLength(29);
    const total = DESCRIBED_TOOLS.reduce((sum, name) => sum + Buffer.byteLength(MANAGED_TOOL_DESCRIPTIONS[name] ?? '', 'utf8'), 0);
    expect(total).toBeGreaterThanOrEqual(DESCRIPTION_BUDGET.describedTotalMinBytes);
    expect(total).toBeLessThanOrEqual(DESCRIPTION_BUDGET.describedTotalMaxBytes);
    expect(MANAGED_TOOL_DESCRIPTIONS['recon.read']).toContain('next_cursor');
    expect(MANAGED_TOOL_DESCRIPTIONS['recon.read']).toContain('not Verifier');
  });
});

// ---------------------------------------------------------------- V19 B2b T13: Phase 4 invalidated_by budget

describe('V19 B2b T13: planReconRead Phase 4 bounds invalidated_by and keeps the 24 KB / 4,096 B contracts', () => {
  const huge = 'h'.repeat(30_000);
  const invalidatedTarget = (id: number, sequence: number, text = huge) => ({
    id, sequence, call: `target-${id}`, kind: 'decision', status: 'completed',
    note_json: JSON.stringify({ slot: 'refuted', text }),
  });
  const source = (id: number, sequence: number, targetId: number) => ({
    id, sequence, call: `source-${id}`, kind: 'decision', status: 'completed',
    note_json: JSON.stringify({ slot: 'facts', text: `source ${id}`, invalidates: [targetId] }),
  });

  it('keeps a small invalidated_by array, compresses >512 B to a truncated count and omits it in Tier 4C/4D with truncated_fields', () => {
    const f = fixture();
    f.bindRecon();
    // Small source list with a huge note_json forcing Phase 4: meta.invalidated_by stays the id array.
    bulkInsert(f.store, [invalidatedTarget(1, 1), source(2, 2, 1), source(3, 3, 1)]);
    const small = f.store.planReconRead('A', 'X', { ids: [1] }, { maxBytes: RECON_READ_MIN_BYTES, maxExportBytes: 5_000 });
    const smallRec = asRecord(small.pageWithoutExport.records[0]);
    expect(smallRec.record_truncated).toBe(true);
    expect(smallRec.invalidated_by).toEqual([2, 3]);
    expect(smallRec.truncated_fields).not.toContain('invalidated_by');
    expect(jsonUtf8Bytes({ ...small.pageWithoutExport, export: worstChunkedExport })).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);

    // 200 sources exceed 512 B: compressed summary {truncated:true,count} and truncated_fields marks the field.
    const many = fixture();
    many.bindRecon();
    bulkInsert(many.store, [invalidatedTarget(1, 1), ...Array.from({ length: 200 }, (_, i) => source(i + 2, i + 2, 1))]);
    const compressed = many.store.planReconRead('A', 'X', { ids: [1] }, { maxBytes: RECON_READ_MIN_BYTES, maxExportBytes: 5_000 });
    const compressedRec = asRecord(compressed.pageWithoutExport.records[0]);
    expect(compressedRec.record_truncated).toBe(true);
    expect(compressedRec.invalidated_by).toEqual({ truncated: true, count: 200 });
    expect(compressedRec.truncated_fields).toContain('invalidated_by');
    expect(jsonUtf8Bytes({ ...compressed.pageWithoutExport, export: worstChunkedExport })).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);
    expect(jsonUtf8Bytes(compressed.pageWithoutExport)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);

    // Huge scalar/meta/shape fields still fit Tier 4A/4B with the bounded id array retained.
    const deep = fixture();
    deep.bindRecon();
    bulkInsert(deep.store, [
      { ...invalidatedTarget(1, 1, 'r'.repeat(200)), step_id: 's'.repeat(30_000), session: 'session-' + 'q'.repeat(30_000), message_id: 'm'.repeat(30_000),
        args_json: JSON.stringify({ a: huge }), result_json: JSON.stringify({ d: huge }), visible_intent: huge, visible_observation: huge, args_shape_json: JSON.stringify({ shape: huge }),
        args_meta_json: JSON.stringify({ sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({ length: 200 }, (_, i) => `r${i}${'x'.repeat(40)}`) }),
        result_meta_json: JSON.stringify({ sha256: 'b'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({ length: 200 }, (_, i) => `t${i}${'y'.repeat(40)}`) }) },
      source(2, 2, 1), source(3, 3, 1),
    ]);
    const tiered = deep.store.planReconRead('A', 'X', { ids: [1] }, { maxBytes: RECON_READ_MIN_BYTES, maxExportBytes: 5_000 });
    const tieredRec = asRecord(tiered.pageWithoutExport.records[0]);
    expect(tieredRec.record_truncated).toBe(true);
    expect(tieredRec.invalidated_by).toEqual([2, 3]);
    expect(tieredRec.truncated_fields).not.toContain('invalidated_by');
    expect(jsonUtf8Bytes({ ...tiered.pageWithoutExport, export: worstChunkedExport })).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);

    // Tier 4C/4D omits every meta field, so invalidated_by is absent and only named in truncated_fields (only when present on the row).
    const allRows = deep.store.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all('A', 'X') as any[];
    const maps = (deep.store as any).workbookRelationMaps(allRows);
    const presentFor = (r: any) => (deep.store as any).presentReconRecord(r, maps.supersededBy, maps.invalidatedBy);
    const row = allRows.find((r: any) => Number(r.id) === 1)!;
    let captured4C: Record<string, unknown> | undefined;
    const fitInFlight = (selected: any[], pageRecords: any[], indexShown: any[], truncatedIds?: number[]) => {
      const rec = pageRecords[0] as Record<string, unknown> | undefined;
      if (rec && !('args_meta' in rec) && !('result_meta' in rec)) {
        captured4C = rec;
        return { inFlight: [], page: { records: pageRecords, index: indexShown, next_cursor: null, done: false, fingerprint: 'f'.repeat(64),
          coverage: { total: selected.length, returned: pageRecords.length, remaining: 0, complete: true, next_cursor: null, included_ids: selected.map(r => Number(r.id)), ...(truncatedIds ? { truncated_record_ids: truncatedIds } : {}) },
          in_flight_ids: [], process_storage: { state: 'available' } } };
      }
      return null;
    };
    const finishEvaluation = (selected: any[], _fullRecords: any[], fitted: any) => ({
      pageWithoutExport: fitted.page, exportMode: 'single' as const, exportBytes: Buffer.alloc(0), exportSha256: '', includedIds: selected.map(r => Number(r.id)), exportOriginalBytes: 0,
    });
    const tier4C = (deep.store as any).evaluateReconPhase4(row, presentFor, fitInFlight, finishEvaluation, RECON_READ_MIN_BYTES);
    expect(tier4C).not.toBeNull();
    expect(captured4C).toBeDefined();
    expect(captured4C).not.toHaveProperty('invalidated_by');
    expect(captured4C).not.toHaveProperty('args_meta');
    expect(captured4C!.truncated_fields).toContain('invalidated_by');
    expect(captured4C!.truncated_fields).toContain('args_meta');

    // Independent Tier 4D: reject the 4C summary (scalar/meta present) and accept only the 4D summary (core fields only).
    let captured4D: Record<string, unknown> | undefined;
    const fit4DOnly = (selected: any[], pageRecords: any[], indexShown: any[], truncatedIds?: number[]) => {
      const rec = pageRecords[0] as Record<string, unknown> | undefined;
      if (rec && !('args_meta' in rec) && !('result_meta' in rec) && !('session_id' in rec) && !('step_id' in rec)) {
        captured4D = rec;
        return { inFlight: [], page: { records: pageRecords, index: indexShown, next_cursor: null, done: false, fingerprint: 'f'.repeat(64),
          coverage: { total: selected.length, returned: pageRecords.length, remaining: 0, complete: true, next_cursor: null, included_ids: selected.map(r => Number(r.id)), ...(truncatedIds ? { truncated_record_ids: truncatedIds } : {}) },
          in_flight_ids: [], process_storage: { state: 'available' } } };
      }
      return null;
    };
    const tier4D = (deep.store as any).evaluateReconPhase4(row, presentFor, fit4DOnly, finishEvaluation, RECON_READ_MIN_BYTES);
    expect(tier4D).not.toBeNull();
    expect(captured4D).toBeDefined();
    expect(captured4D).not.toHaveProperty('invalidated_by');
    expect(captured4D).not.toHaveProperty('session_id');
    expect(captured4D).not.toHaveProperty('step_id');
    expect(captured4D).not.toHaveProperty('args_meta');
    expect(captured4D).not.toHaveProperty('result_meta');
    expect(captured4D!.truncated_fields).toContain('invalidated_by');
    expect(captured4D!.truncated_fields).toContain('session_id');
    expect(captured4D!.truncated_fields).toContain('step_id');
    expect(captured4D!.truncated_fields).toContain('args_meta');
    expect(jsonUtf8Bytes({ ...tier4D.pageWithoutExport, export: worstChunkedExport })).toBeLessThanOrEqual(RECON_READ_MIN_BYTES);

    // A row without invalidated_by never names it in truncated_fields.
    const noInvalidated = deep.store.db.prepare("UPDATE recon_turns SET note_json=? WHERE id=1").run(JSON.stringify({ slot: 'facts', text: 'plain' }));
    expect(noInvalidated.changes).toBe(1);
    const row2 = deep.store.db.prepare('SELECT * FROM recon_turns WHERE id=1').get() as any;
    let capturedNoInv: Record<string, unknown> | undefined;
    const fitNoInv = (selected: any[], pageRecords: any[], indexShown: any[], truncatedIds?: number[]) => {
      const rec = pageRecords[0] as Record<string, unknown> | undefined;
      if (rec && !('args_meta' in rec)) {
        capturedNoInv = rec;
        return { inFlight: [], page: { records: pageRecords, index: indexShown, next_cursor: null, done: false, fingerprint: 'f'.repeat(64),
          coverage: { total: selected.length, returned: pageRecords.length, remaining: 0, complete: true, next_cursor: null, included_ids: selected.map(r => Number(r.id)), ...(truncatedIds ? { truncated_record_ids: truncatedIds } : {}) },
          in_flight_ids: [], process_storage: { state: 'available' } } };
      }
      return null;
    };
    const presentPlain = (r: any) => (deep.store as any).presentReconRecord(r, new Map(), new Map());
    const tier4CPlain = (deep.store as any).evaluateReconPhase4(row2, presentPlain, fitNoInv, finishEvaluation, RECON_READ_MIN_BYTES);
    expect(tier4CPlain).not.toBeNull();
    expect(capturedNoInv).toBeDefined();
    expect(capturedNoInv).not.toHaveProperty('invalidated_by');
    expect(capturedNoInv!.truncated_fields).not.toContain('invalidated_by');
  });
});
