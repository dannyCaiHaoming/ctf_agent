import {describe, expect, it} from 'vitest';
import {createHash} from 'node:crypto';
import { RECON_CURSOR_RE, RECON_IN_FLIGHT_CAP, RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES, RECON_READ_MAX_BYTES, RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES, jsonUtf8Bytes, truncateStringToJsonUtf8Bytes, type ReconReadPageBody } from '../../apps/launcher/src/experience-store.js';
import {useTempCleanup} from './helpers/temp-cleanup.js';
import { asNumber, asRecord, asString, bulkInsert, createReconReadFixture, firstRecord, parseExport, scopeOf, seedTool } from './helpers/recon-read-fixture.js';

// V19 Batch 2c (A2): recon.read byte ceiling, oversized and artifact-backed rows, full pagination and presentation redaction.
// Synthetic rows and a local temporary store only; no network, container or model calls.

const cleanup = useTempCleanup();
const fixture = (options?: Parameters<typeof createReconReadFixture>[1]) => createReconReadFixture(cleanup, options);

const isWellFormed = (value: string): boolean => {
  const method = (value as unknown as {isWellFormed?: () => boolean}).isWellFormed;
  if (typeof method === 'function') return method.call(value);
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
};
const toWellFormed = (value: string): string => {
  const method = (value as unknown as {toWellFormed?: () => string}).toWellFormed;
  return typeof method === 'function' ? method.call(value) : value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\ufffd');
};
const collectStrings = (value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] => {
  if (typeof value === 'string') { out.push(value); return out; }
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, out, seen); return out; }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) { out.push(key); collectStrings(item, out, seen); }
  return out;
};
describe('T01 oversized inline row summary and full export', () => {
  it('summarizes the first record under 24 KB, advances the cursor, and keeps the full 45 KB row in the export', async () => {
    const f = fixture();
    f.bindRecon();
    const bigResult = {data: 'x'.repeat(45_000)};
    const id1 = seedTool(f.store, 'big', {args: {path: 'work/big.txt'}, result: bigResult});
    const id2 = seedTool(f.store, 'small', {args: {path: 'work/small.txt'}, result: {data: 'second'}});
    const first = await f.read({});
    expect(jsonUtf8Bytes(first)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(first.records).toHaveLength(1);
    expect(first.done).toBe(false);
    expect(first.next_cursor).toBe('1:1');
    const record = asRecord(first.records[0]);
    expect(record.id).toBe(id1);
    expect(record.record_truncated).toBe(true);
    expect(Array.isArray(record.truncated_fields) && record.truncated_fields.includes('result_json')).toBe(true);
    expect(record.args_json).toEqual({path: 'work/big.txt'});
    expect(first.coverage).toMatchObject({total: 2, returned: 1, remaining: 1, complete: false, next_cursor: '1:1', included_ids: [id1], truncated_record_ids: [id1]});
    expect(first.export).toMatchObject({snapshotFixed: true, rangeComplete: true});
    // Fixed pagination assertions finish before any artifact.read call adds new trace rows.
    const second = await f.read({cursor: first.next_cursor!});
    expect(second.records.map(r => asNumber(asRecord(r).id))).toEqual([id2]);
    expect(second.done).toBe(true);
    expect(second.next_cursor).toBeNull();
    expect(second.coverage).toMatchObject({total: 2, returned: 1, remaining: 0, complete: true, next_cursor: null});
    expect(jsonUtf8Bytes(second)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    // Real ControlService artifact.read integration after pagination assertions.
    const exportBytes = await f.artifactRead(asString(asRecord(first.export).ref));
    const exported = parseExport(exportBytes);
    const exportedRecord = firstRecord(exported.records);
    expect(asNumber(exportedRecord.id)).toBe(id1);
    expect(asRecord(exportedRecord.result_json)).toEqual(bigResult);
    expect(exported.index).toHaveLength(1);
    expect(exported.fingerprint).toBe(first.fingerprint);
    expect(createHash('sha256').update(exportBytes).digest('hex')).toBe(asString(asRecord(first.export).sha256));
  });
});

describe('T02 artifact-backed rows and dual process.event artifacts', () => {
  it('records process.event input/output as artifacts and reads back page, export and inner refs with matching hashes', async () => {
    const f = fixture();
    f.bindRecon();
    const input = {command: 'echo synthetic', payload: 'a'.repeat(40_000)};
    const output = {stdout: 'b'.repeat(40_000)};
    await f.service.handle('recon', 'process.event', {part: {type: 'tool', sessionID: 'recon', messageID: 'm-dual', callID: 'dual', tool: 'bash', state: {status: 'completed', input, output}}});
    const page = await f.read({});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const record = asRecord(page.records[0]);
    const argsPub = asRecord(record.args_json);
    const resultPub = asRecord(record.result_json);
    expect(asString(argsPub.ref)).toMatch(/^[0-9a-f-]{36}$/);
    expect(asString(resultPub.ref)).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.args_meta).toMatchObject({storage: 'artifact'});
    expect(record.result_meta).toMatchObject({storage: 'artifact'});
    expect(page.export).toMatchObject({snapshotFixed: true});
    const exportedBytes = await f.publisherBytes(asString(asRecord(page.export).ref));
    const exported = parseExport(exportedBytes);
    const exportedRecord = firstRecord(exported.records);
    expect(asRecord(exportedRecord.args_json).ref).toBe(argsPub.ref);
    expect(asRecord(exportedRecord.result_json).ref).toBe(resultPub.ref);
    // Real artifact.read for the outer export and both inner artifact refs.
    const outer = await f.artifactRead(asString(asRecord(page.export).ref));
    expect(outer.equals(exportedBytes)).toBe(true);
    const argsBytes = await f.artifactRead(asString(argsPub.ref));
    expect(JSON.parse(argsBytes.toString('utf8'))).toEqual(input);
    expect(createHash('sha256').update(argsBytes).digest('hex')).toBe(asString(argsPub.sha256));
    const resultBytes = await f.artifactRead(asString(resultPub.ref));
    expect(JSON.parse(resultBytes.toString('utf8'))).toEqual(output);
    expect(createHash('sha256').update(resultBytes).digest('hex')).toBe(asString(resultPub.sha256));
  });
});

describe('T03 50 medium rows and full pagination with index branches', () => {
  it('pages all 50 rows under 24 KB with strict cursor progress, exact coverage and a stable fingerprint', async () => {
    const f = fixture();
    f.bindRecon();
    const longSession = `session-${'s'.repeat(150)}`;
    for (let i = 0; i < 50; i++) {
      seedTool(f.store, `c${i}`, {session: longSession, message: `msg-${i}-${'m'.repeat(150)}`, args: {path: `work/f${i}`}, result: {data: `r${i}:${'x'.repeat(1400)}`}});
    }
    const trajectory = f.store.trajectoryIndex('A', 'X');
    expect(trajectory.fingerprint).toBe(createHash('sha256').update(JSON.stringify(trajectory.index)).digest('hex'));
    const seen: number[] = [];
    let cursor: string | undefined;
    let previousCursor: [number, number] | undefined;
    let pages = 0;
    let truncatedPage: ReconReadPageBody | undefined;
    let pageIndexPage: ReconReadPageBody | undefined;
    for (;;) {
      const page = await f.read(cursor ? {cursor, limit: 20} : {limit: 20});
      pages++;
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      expect(page.records.length).toBeGreaterThanOrEqual(1);
      expect(page.fingerprint).toBe(trajectory.fingerprint);
      expect(page.coverage.total).toBe(50);
      expect(page.coverage.returned).toBe(page.records.length);
      expect(page.coverage.complete).toBe(page.done);
      const ids = page.records.map(r => asNumber(asRecord(r).id));
      expect(page.coverage.included_ids).toEqual(ids);
      expect(page.coverage.remaining).toBe(50 - seen.length - ids.length);
      if (page.coverage.index_truncated) {
        truncatedPage = page;
        expect(page.coverage.index_total).toBe(50);
        expect(page.coverage.index_returned).toBe(page.index.length);
        expect(page.coverage.index_omitted).toBe(50 - page.index.length);
        expect(page.coverage.index_omitted).toBeGreaterThan(0);
        if (page.index.length > 0) {
          pageIndexPage = page;
          expect(page.index.map(row => row.id)).toEqual(ids);
        }
      } else {
        expect(page.index).toHaveLength(50);
      }
      seen.push(...ids);
      if (!page.done) {
        expect(page.next_cursor).toMatch(RECON_CURSOR_RE);
        const [seq, id] = page.next_cursor!.split(':').map(Number) as [number, number];
        const last = page.records.at(-1)!;
        expect([asNumber(asRecord(last).sequence), asNumber(asRecord(last).id)]).toEqual([seq, id]);
        if (previousCursor) expect(seq > previousCursor[0] || (seq === previousCursor[0] && id > previousCursor[1])).toBe(true);
        previousCursor = [seq, id];
        cursor = page.next_cursor!;
      } else {
        expect(page.next_cursor).toBeNull();
        expect(page.coverage.remaining).toBe(0);
        expect(page.coverage.complete).toBe(true);
        break;
      }
    }
    expect(pages).toBeGreaterThan(1);
    expect(truncatedPage).toBeDefined();
    expect(pageIndexPage).toBeDefined();
    expect(pageIndexPage!.index.map(row => row.id)).toEqual(pageIndexPage!.records.map(r => asNumber(asRecord(r).id)));
    expect(pageIndexPage!.coverage).toMatchObject({index_truncated: true, index_returned: pageIndexPage!.index.length});
    expect(seen).toHaveLength(50);
    expect(new Set(seen).size).toBe(50);
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({length: 50}, (_, i) => i + 1));
    // Verify an export page via the publisher read path after all pagination assertions.
    const finalPage = await f.read({cursor: `${49}:${49}`, limit: 20});
    const exportBytes = await f.publisherBytes(asString(asRecord(finalPage.export).ref));
    const exported = parseExport(exportBytes);
    expect(asRecord(firstRecord(exported.records)).id).toBe(50);
    expect(exported.fingerprint).toBe(trajectory.fingerprint);
  });

  it('falls back to the empty index branch when a single index row is too large for an untruncated record', async () => {
    const f = fixture();
    f.bindRecon();
    const id = seedTool(f.store, 'wide', {session: 's'.repeat(8000), message: 'm'.repeat(100), args: {path: 'work/w'}, result: {data: 'r'.repeat(13_000)}});
    const page = await f.read({});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(page.records).toHaveLength(1);
    expect(asNumber(asRecord(page.records[0]).id)).toBe(id);
    expect(asRecord(page.records[0]).record_truncated).toBeUndefined();
    expect(page.index).toEqual([]);
    expect(page.coverage).toMatchObject({index_truncated: true, index_total: 1, index_returned: 0, index_omitted: 1});
    expect(page.done).toBe(true);
  });
});

describe('T04 process storage paused, late redactions and presentation cleaning', () => {
  it('cleans the whole page, index, preview and export after late addRedactions and bounds a 20 KB secret callID', async () => {
    const f = fixture();
    f.bindRecon();
    const marker = 'synthetic-late-secret-marker-9876543210';
    const hash = 'a'.repeat(64);
    const id1 = seedTool(f.store, 'clean-me', {args: {path: 'work/a'}, result: {preview: marker + 'p'.repeat(100)}});
    const id2 = seedTool(f.store, 'huge-preview', {args: {path: 'work/b'}, result: {data: marker + 'x'.repeat(30_000)}});
    f.store.db.prepare(`UPDATE recon_turns SET session_id=?, message_id=?, call_id=?, status=?, visible_intent=?, visible_observation=?, args_shape_json=?, args_meta_json=?, result_meta_json=?, note_json=? WHERE id=?`)
      .run(`session-${marker}`, `msg-${marker}`, `call-${marker}`, `status-${marker}`, `intent-${marker}`, `obs-${marker}`,
        JSON.stringify({shape: marker}), JSON.stringify({sha256: hash, size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: [`k-${marker}`], extra: marker}),
        JSON.stringify({sha256: hash, size: 2, complete: true, storage: 'inline', transformation: 'none', extra: marker}),
        JSON.stringify({slot: 'facts', text: `note-${marker}`}), id1);
    f.store.addRedactions([marker]);
    // Paused state with a normal callID and then a 20 KB secret callID.
    f.internals.processFailures.set('X', {at: 1_700_000_000_000, callID: 'normal-call'});
    const normalPage = await f.read({});
    expect(normalPage.process_storage).toEqual({state: 'paused', at: 1_700_000_000_000, callID: 'normal-call'});
    expect(jsonUtf8Bytes(normalPage)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    f.internals.processFailures.set('X', {at: 1_700_000_000_001, callID: `${marker}-${'k'.repeat(20_000)}`});
    const page1 = await f.read({limit: 1});
    expect(jsonUtf8Bytes(page1)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(page1.records).toHaveLength(1);
    expect(asNumber(asRecord(page1.records[0]).id)).toBe(id1);
    expect(asRecord(page1.records[0]).record_truncated).toBeUndefined();
    expect(page1.index).toHaveLength(2);
    expect(JSON.stringify(page1)).not.toContain(marker);
    expect(JSON.stringify(page1.index)).not.toContain(marker);
    expect(JSON.stringify(page1.coverage)).not.toContain(marker);
    const storage = asRecord(page1.process_storage);
    expect(storage.state).toBe('paused');
    expect(asString(storage.callID)).not.toContain(marker);
    expect(Buffer.byteLength(JSON.stringify(storage.callID), 'utf8')).toBeLessThanOrEqual(RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES);
    expect(page1.export).toMatchObject({snapshotFixed: true});
    const export1 = await f.publisherBytes(asString(asRecord(page1.export).ref));
    expect(export1.toString('utf8')).not.toContain(marker);
    const exported1 = parseExport(export1);
    const exportedMeta = asRecord(firstRecord(exported1.records).args_meta);
    expect(exportedMeta.sha256).toBe(hash);
    // Second page is the oversized preview record.
    const page2 = await f.read({limit: 1, cursor: page1.next_cursor!});
    expect(jsonUtf8Bytes(page2)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const rec2 = asRecord(page2.records[0]);
    expect(rec2.id).toBe(id2);
    expect(rec2.record_truncated).toBe(true);
    expect(JSON.stringify(page2)).not.toContain(marker);
    const resultPreview = asRecord(rec2.result_json);
    expect(asString(resultPreview.preview)).not.toContain(marker);
    const export2 = await f.publisherBytes(asString(asRecord(page2.export).ref));
    expect(export2.toString('utf8')).not.toContain(marker);
  });

  it('R1/R2: provenance-aware cleaning preserves genuine refs and special JSON keys while redacting late secrets in payloads, keys, tools and previews', async () => {
    const f = fixture();
    f.bindRecon();
    const marker = 'synthetic-r1-secret-marker-12345';
    const pubRef = '11111111-1111-4111-8111-111111111111';
    const evidenceRef = '22222222-2222-4222-8222-222222222222';
    const publication = {ref: pubRef, path: `published/${pubRef}.bin`, sha256: 'c'.repeat(64), size: 10, start: 0, end: 10,
      originalBytes: 10, originalComplete: true, rangeComplete: true, snapshotFixed: true};
    const payloadJson = `{"ref":"artifact:${marker}","sha256":"${marker}","${marker}-key":"${marker}","secretA":"one","secretB":"two","__proto__":{"x":"${marker}"}}`;
    bulkInsert(f.store, [{
      id: 1, sequence: 1, call: 'payload', status: 'completed', tool: `tool-${marker}`,
      args_json: payloadJson, args_shape_json: JSON.stringify({shape: marker}),
      result_json: JSON.stringify({nested: {ref: `artifact:${marker}`, sha256: marker}}),
      note_json: JSON.stringify({slot: 'facts', text: `note-${marker}`, evidence_refs: [evidenceRef, `artifact:${marker}`, `job:${marker}`, `http:${marker}`]}),
    }, {
      id: 2, sequence: 2, call: 'publication', status: 'completed',
      args_json: JSON.stringify(publication),
      args_meta_json: JSON.stringify({sha256: publication.sha256, size: 10, complete: true, transformation: 'none', storage: 'artifact'}),
      result_json: JSON.stringify({nested: `artifact:${marker}`}),
    }, {
      id: 3, sequence: 3, call: 'huge', status: 'completed',
      args_json: JSON.stringify({path: 'work/huge'}),
      result_json: JSON.stringify({ref: `artifact:${marker}`, data: `${marker}${'x'.repeat(30_000)}`}),
    }]);
    f.store.db.prepare('UPDATE recon_turns SET step_id=?, execution_ref=? WHERE id=1').run(`artifact:${marker}`, `execution:${marker}`);
    f.store.note(scopeOf('note-evidence'), {slot: 'facts', text: 'verified evidence', evidence_refs: [evidenceRef]}, () => true);
    f.store.addRedactions([marker, 'secretA', 'secretB', pubRef, evidenceRef]);
    const page1 = await f.read({limit: 1});
    const page2 = await f.read({limit: 1, cursor: page1.next_cursor!});
    const page3 = await f.read({limit: 1, cursor: page2.next_cursor!});
    const page4 = await f.read({limit: 1, cursor: page3.next_cursor!});
    const pages = [page1, page2, page3, page4];
    for (const page of pages) {
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      const text = JSON.stringify(page);
      expect(text).not.toContain(marker);
      expect(text).not.toContain('secretA');
      expect(text).not.toContain('secretB');
    }
    const rec1 = asRecord(page1.records[0]);
    const args1 = asRecord(rec1.args_json);
    expect(Object.hasOwn(args1, '__proto__')).toBe(true);
    expect(asRecord(args1['__proto__']).x).toBe('<redacted>');
    expect(args1['<redacted>']).toBe('one');
    expect(args1['<redacted>#2']).toBe('two');
    expect(asString(rec1.tool)).not.toContain(marker);
    expect(asString(rec1.step_id)).not.toContain(marker);
    expect(rec1.execution_ref).toBe(`execution:<redacted>`);
    expect(page1.index[0]!.step_id).not.toContain(marker);
    expect(JSON.stringify(page1.index)).not.toContain(marker);
    expect(page1.index[0]!.args_ref).toBeNull();
    expect(page1.index[0]!.result_ref).toBeNull();
    expect(asRecord(page1.index[0]!.args_shape).shape).toBe('<redacted>');
    const note1 = asRecord(rec1.note_json);
    expect(note1.evidence_refs).toEqual([evidenceRef, 'artifact:<redacted>', 'job:<redacted>', 'http:<redacted>']);
    const rec2 = asRecord(page2.records[0]);
    expect(page2.index.find(row => row.id === 2)!.args_ref).toBe(pubRef);
    expect(asRecord(rec2.args_json).ref).toBe(pubRef);
    expect(JSON.stringify(rec2)).not.toContain(marker);
    const rec3 = asRecord(page3.records[0]);
    expect(rec3.record_truncated).toBe(true);
    expect(JSON.stringify(rec3)).not.toContain(marker);
    const notePage = page4;
    const noteRecord = asRecord(notePage.records[0]);
    expect(asRecord(noteRecord.note_json).evidence_refs).toEqual([evidenceRef]);
    for (const page of pages) {
      const exported = parseExport(await f.publisherBytes(asString(asRecord(page.export).ref)));
      const exportedText = JSON.stringify(exported);
      expect(exportedText).not.toContain(marker);
      expect(exportedText).not.toContain('secretA');
      expect(exportedText).not.toContain('secretB');
      if (page === page1) expect(exportedText).toContain('"__proto__"');
      if (page === page2) expect(exportedText).toContain(pubRef);
      if (page === notePage) expect(exportedText).toContain(evidenceRef);
    }
  });

  it('N1: premise refs preserve only trusted evidence refs of the same workbook entry', async () => {
    const f = fixture();
    f.bindRecon();
    const marker = 'synthetic-n1-marker-54321';
    const evidenceRef = '33333333-3333-4333-8333-333333333333';
    const written = f.store.note(scopeOf('refuted-with-premise'), {slot: 'refuted', text: 'tested premise', scope: 'synthetic tested scope', evidence_refs: [evidenceRef],
      premises: [{statement: 'tested premise', status: 'tested', refs: [evidenceRef]}]}, () => true) as {id: number};
    const seeded = seedTool(f.store, 'premise-negative', {args: {path: 'work/p'}, result: {ok: true}});
    f.store.db.prepare('UPDATE recon_turns SET note_json=? WHERE id=?').run(JSON.stringify({slot: 'facts', text: 'seed',
      evidence_refs: [evidenceRef], premises: [{statement: 's', status: 'tested', refs: [evidenceRef, `artifact:${marker}`]}]}), seeded);
    f.store.addRedactions([evidenceRef, marker]);
    const page = await f.read({ids: [written.id, seeded]});
    const records = page.records.map(asRecord);
    const refuted = records.find(r => Number(r.id) === written.id)!;
    const refutedNote = asRecord(refuted.note_json);
    expect(refutedNote.evidence_refs).toEqual([evidenceRef]);
    expect(asRecord((refutedNote.premises as unknown[])[0]).refs).toEqual([evidenceRef]);
    const seededNote = asRecord(records.find(r => Number(r.id) === seeded)!.note_json);
    expect(asRecord((seededNote.premises as unknown[])[0]).refs).toEqual([evidenceRef, 'artifact:<redacted>']);
    const exported = parseExport(await f.publisherBytes(asString(asRecord(page.export).ref)));
    const exportedText = JSON.stringify(exported);
    expect(exportedText).toContain(evidenceRef);
    expect(exportedText).not.toContain(marker);
  });

  it('N2: deep nested JSON projection is iterative and remains bounded', async () => {
    const f = fixture();
    f.bindRecon();
    let nested: unknown = 'leaf';
    for (let i = 0; i < 1_800; i++) nested = [nested];
    const id = seedTool(f.store, 'deep', {args: {path: 'work/deep'}, result: {nested}});
    const page = await f.read({ids: [id]});
    expect(page.records).toHaveLength(1);
    expect(page.done).toBe(true);
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    const exported = parseExport(await f.publisherBytes(asString(asRecord(page.export).ref)));
    expect(exported.records).toHaveLength(1);
  });
});

describe('T05 Unicode, JSON escape expansion, lone surrogates and well-formed output', () => {
  it('bounds pages and previews on code-point boundaries and keeps full export strings well-formed', async () => {
    const f = fixture();
    f.bindRecon();
    const cases: Array<{name: string; sample: string; expectReplacement: boolean}> = [
      {name: 'chinese', sample: '中'.repeat(10_000), expectReplacement: false},
      {name: 'emoji', sample: '😀'.repeat(8_000), expectReplacement: false},
      {name: 'quotes', sample: '"'.repeat(30_000), expectReplacement: false},
      {name: 'nul', sample: '\u0000'.repeat(30_000), expectReplacement: false},
      {name: 'backslash-newline', sample: '\\\n'.repeat(15_000), expectReplacement: false},
      {name: 'lone-surrogate', sample: '\uD800' + 'x'.repeat(30_000) + '\uDC00', expectReplacement: true},
    ];
    for (const entry of cases) {
      const id = seedTool(f.store, entry.name, {args: {path: `work/${entry.name}`}, result: {data: entry.sample}});
      const page = await f.read({ids: [id]});
      expect(jsonUtf8Bytes(page), entry.name).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
      const pageText = JSON.stringify(page);
      const roundTripped = JSON.parse(pageText) as unknown;
      for (const text of collectStrings(roundTripped)) expect(isWellFormed(text), `${entry.name} page string`).toBe(true);
      if (!entry.expectReplacement) {
        for (const text of collectStrings(roundTripped)) expect(text, entry.name).not.toContain('\uFFFD');
      }
      const record = asRecord(page.records[0]);
      expect(record.record_truncated, entry.name).toBe(true);
      expect(Array.isArray(record.truncated_fields) && record.truncated_fields.includes('result_json'), entry.name).toBe(true);
      const preview = asString(asRecord(record.result_json).preview);
      expect(isWellFormed(preview), `${entry.name} preview`).toBe(true);
      const exportBytes = await f.publisherBytes(asString(asRecord(page.export).ref));
      const exported = parseExport(exportBytes);
      for (const text of collectStrings(exported)) expect(isWellFormed(text), `${entry.name} export string`).toBe(true);
      const exportedData = asString(asRecord(asRecord(firstRecord(exported.records).result_json)).data);
      expect(exportedData, entry.name).toBe(entry.expectReplacement ? toWellFormed(entry.sample) : entry.sample);
      if (!entry.expectReplacement) expect(exportedData).not.toContain('\uFFFD');
    }
  });

  it('truncates code points and JSON escapes without splitting surrogate pairs or multi-byte UTF-8', () => {
    const emoji = truncateStringToJsonUtf8Bytes('😀'.repeat(1000), 130);
    expect(Buffer.byteLength(JSON.stringify(emoji), 'utf8')).toBeLessThanOrEqual(130);
    expect(emoji).toBe('😀'.repeat(32));
    expect(isWellFormed(emoji)).toBe(true);
    for (const sample of ['中'.repeat(1000), '"'.repeat(1000), '\\'.repeat(1000), '\n'.repeat(1000), '\u0000'.repeat(1000)]) {
      const cut = truncateStringToJsonUtf8Bytes(sample, 130);
      expect(Buffer.byteLength(JSON.stringify(cut), 'utf8')).toBeLessThanOrEqual(130);
      expect(isWellFormed(cut)).toBe(true);
      expect(cut).toBe(sample.slice(0, cut.length));
    }
    const lone = truncateStringToJsonUtf8Bytes('\uD800abc\uDC00', 130);
    expect(isWellFormed(lone)).toBe(true);
    expect(lone).toBe('\uFFFDabc\uFFFD');
    expect(truncateStringToJsonUtf8Bytes('abc', 1)).toBe('');
    expect(jsonUtf8Bytes(undefined)).toBe(4);
    expect(jsonUtf8Bytes('😀')).toBe(6);
    expect(RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES).toBe(4096);
  });
});

describe('T06 non-result_json oversized fields, visible fields and large in-flight sets', () => {
  it('bounds scalar/meta/shape/visible payload fields and huge in-flight IDs in Phase 4', async () => {
    const f = fixture();
    f.bindRecon();
    const runningCount = 5000;
    const huge = 'h'.repeat(30_000);
    bulkInsert(f.store, [
      {id: 1, sequence: 1, call: 'first', status: 'completed', tool: 'workspace.read', args_json: JSON.stringify({a: huge}),
        result_json: JSON.stringify({data: huge}), note_json: JSON.stringify({slot: 'facts', text: huge}), visible_intent: huge, visible_observation: huge,
        args_meta_json: JSON.stringify({sha256: 'a'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({length: 200}, (_, i) => `r${i}${'x'.repeat(40)}`)}),
        result_meta_json: JSON.stringify({sha256: 'b'.repeat(64), size: 1, complete: true, storage: 'inline', transformation: 'redacted', redactions: Array.from({length: 200}, (_, i) => `t${i}${'y'.repeat(40)}`)}),
        args_shape_json: JSON.stringify({shape: huge})},
      ...Array.from({length: runningCount}, (_, i) => ({id: i + 2, sequence: i + 2, call: `run-${i}`, status: 'running'})),
    ]);
    f.store.db.prepare('UPDATE recon_turns SET call_id=?, session_id=? WHERE id=1').run(`call-${huge}`, `session-${huge}`);
    const page = await f.read({limit: 20});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(page.records).toHaveLength(1);
    expect(asNumber(asRecord(page.records[0]).id)).toBe(1);
    expect(asRecord(page.records[0]).record_truncated).toBe(true);
    expect(page.in_flight_ids.length).toBeLessThan(runningCount);
    expect(page.in_flight_ids.length).toBeLessThanOrEqual(RECON_IN_FLIGHT_CAP);
    expect(page.coverage).toMatchObject({in_flight_total: runningCount, in_flight_omitted: runningCount - page.in_flight_ids.length});
    expect(page.next_cursor).toBe('1:1');
    expect(page.done).toBe(false);
    const truncated = asRecord(page.records[0]).truncated_fields as string[];
    for (const field of ['call_id', 'session_id', 'args_meta', 'result_meta', 'args_shape', 'args_json', 'result_json', 'note_json', 'visible_intent', 'visible_observation']) {
      expect(truncated, field).toContain(field);
    }
    const exportBytes = await f.publisherBytes(asString(asRecord(page.export).ref));
    const exported = parseExport(exportBytes);
    expect(exported.in_flight_total).toBe(runningCount);
    expect(asRecord(exported.coverage).in_flight_total).toBe(runningCount);
  });

  it('reduces in-flight IDs in a non-Phase 4 page while retaining an untruncated record', async () => {
    const f = fixture();
    f.bindRecon();
    const runningCount = 5000;
    bulkInsert(f.store, [
      {id: 1, sequence: 1, call: 'small', status: 'completed', result_json: JSON.stringify({data: 'small'})},
      ...Array.from({length: runningCount}, (_, i) => ({id: i + 2, sequence: i + 2, call: `run-${i}`, status: 'running'})),
    ]);
    const page = await f.read({limit: 1});
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(RECON_READ_MAX_BYTES);
    expect(page.records).toHaveLength(1);
    expect(asRecord(page.records[0]).record_truncated).toBeUndefined();
    expect(page.in_flight_ids.length).toBeLessThan(runningCount);
    expect(page.in_flight_ids.length).toBeLessThanOrEqual(RECON_IN_FLIGHT_CAP);
    expect(page.coverage).toMatchObject({in_flight_total: runningCount, in_flight_omitted: runningCount - page.in_flight_ids.length});
    expect(page.next_cursor).toBe('1:1');
  });
});
