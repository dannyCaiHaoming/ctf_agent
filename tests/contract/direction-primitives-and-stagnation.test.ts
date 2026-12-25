import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRecord, ControlService } from '../../apps/launcher/src/control-service.js';
import { ProcessRecorder } from '../../apps/launcher/src/control/process-recorder.js';
import { cleanWorkbookNote, HOST_FACTS_MAX_BYTES, scrubRecordMissingPrimitives } from '../../apps/launcher/src/control/projections.js';
import { prepareEpisodeInput } from '../../apps/launcher/src/episode-learning.js';
import { checkWorkbookEntry, NoteRefused, parseStoredWorkbookMissingPrimitives, WORKBOOK_MISSING_PRIMITIVE_CHARS, type Episode, type ExperienceStore, type WorkbookRow, type WorkbookSlot } from '../../apps/launcher/src/experience-store.js';
import { digest, retrievalSignals } from '../../apps/launcher/src/investigation-context.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { projectAudit } from '../../apps/launcher/src/progress/audit-projection.js';
import { renderProgressMarkdown } from '../../apps/launcher/src/progress/markdown.js';
import { stagnation, type StagnationSignal } from '../../apps/launcher/src/progress/stagnation.js';
import { activeEntries, buildDispatchReferences, coordinatorBase, coordinatorDelta, coordinatorView, workbookBase, workbookDelta, workbookView, type CoordinatorChallenge, type WorkbookRole } from '../../apps/launcher/src/workbook.js';
import { bindSession, bindWorking, createStubService, createToolCaller, materialsIn, sharedChallenges, storeIn } from './helpers/bound-service.js';
import { messageOf, parseContext, prepareContext } from './helpers/control-service-harness.js';
import { internalsOf, spyOnInternal } from './helpers/control-service-internals.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { applyViewDelta } from './helpers/view-delta.js';
import { ASSUMED, coordinatorNote, createWorkbookFixture, OPEN_QUESTION, rawEntry, SCOPE, WORKBOOK_RUN_SECRET } from './helpers/workbook-fixtures.js';

// V32：缺原語欄位、宿主方向計數與方向停滯訊號。全為合成資料；不需要模型、容器或外部網路。
const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const LATER = 'LATER_TOK', BOOM = 'BOOM_MARK', LEAK = 'SYNTH_ERR_SECRET';
const identity = (text: string) => text;
const masking = (...secrets: string[]) => (text: string) => secrets.reduce((t, s) => t.split(s).join('<redacted>'), text);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Recovery Critic 與 Static Analyst 不在共用 fixture 內，這裡補綁；後者預設停用，測試直接啟用。 */
function fixture() {
  const f = createWorkbookFixture(temp);
  (internalsOf(f.service).disabledRoles as Set<string>).delete('static-analyst');
  bindWorking(f.service, 'critic', 'recovery-critic');
  bindWorking(f.service, 'analyst', 'static-analyst', 'X');
  const full = async (session: string) => parseContext((await prepareContext(f.service, session, { placement: 'compacting' })).text);
  const exec = (session: string, tool: string, args: Record<string, unknown>, callID = `x${Math.random()}`) =>
    f.service.handle(session, 'tool.execute', { tool, callID, messageID: `m-${callID}`, args }) as Promise<any>;
  const ops = (op: string) => f.service.audit.filter(r => r.op === op);
  return { ...f, full, exec, ops };
}
/** run 去敏清單每次呼叫當下讀取，可在寫入之後才加入。 */
const addRunRedactions = (service: ControlService, ...values: string[]) => {
  const options = internalsOf(service).options as { redactions?: readonly string[] };
  options.redactions = [...options.redactions ?? [], ...values];
};
/** 只在遇到放在新欄位的標記時拋錯，避免既有清洗（如 retrievalSignals）提前失敗。 */
function explodingClean(store: ExperienceStore, marker = BOOM) {
  const original = store.clean.bind(store);
  return vi.spyOn(store, 'clean').mockImplementation(value => {
    if (typeof value === 'string' && value.includes(marker)) throw new Error(`boom ${LEAK} ${value}`);
    return original(value);
  });
}
const rowCount = (store: ExperienceStore) => Number((store.db.prepare('SELECT COUNT(*) AS n FROM recon_turns').get() as { n: number }).n);
const setNote = (store: ExperienceStore, id: number, patch: Record<string, unknown>) => {
  const old = JSON.parse(String((store.db.prepare('SELECT note_json FROM recon_turns WHERE id=?').get(id) as { note_json: string }).note_json));
  store.db.prepare('UPDATE recon_turns SET note_json=? WHERE id=?').run(JSON.stringify({ ...old, ...patch }), id);
};

// ── 純視圖用的合成列 ──
type Note = Record<string, unknown>;
const row = (id: number, sequence: number, note: Note = {}): WorkbookRow =>
  ({ id, sequence, kind: 'decision', role: 'domain-solver', updated_at: 1000, note_json: { slot: 'hypotheses', status: 'open', text: 'h'.repeat(200), evidence_refs: [], related_ids: [], ...note } });
const rowsOf = (n: number, note: (id: number) => Note) => Array.from({ length: n }, (_, i) => row(i + 1, i + 1, note(i + 1)));
const HOST: CoordinatorChallenge['host'] = { submission: null, packages: [], completions: [], executions: {} };
const challenge = (id: string, rows: WorkbookRow[]): CoordinatorChallenge => ({ id, rows, host: HOST });
const roleHost = (materials: string[] = []) => ({ goal: { challenge: 'X', materials, submission: null }, candidate_host: { packages: [], completions: [] } });
const withoutField = (rows: WorkbookRow[]) => rows.map(r => { const { missing_primitives: _m, ...note } = r.note_json!; return { ...r, note_json: note }; });
type Role = 'coordinator' | 'recovery-critic';
const project = (challenges: CoordinatorChallenge[], role: Role, cap?: number, clean = identity) => {
  const out = coordinatorView(challenges, 30, clean, cap, role);
  return { ...out, coverage: out.view.coverage as any, list: out.view.challenges as any[] };
};
const single = (rows: WorkbookRow[], role: Role, clean?: (t: string) => string) => project([challenge('X', rows)], role, undefined, clean);
const solverView = (rows: WorkbookRow[], materials?: string[], role: WorkbookRole = 'domain-solver') => {
  const out = workbookView(rows, role, roleHost(materials));
  return { ...out, coverage: out.view.coverage as any, slots: out.view.slots as Record<string, any[]> };
};
const counted = (entries: any[]) => entries.filter(e => 'missing_primitives_count' in e).map(e => e.id);

// ── V34 §2：以不含新欄位的定案視圖為基準，不鎖定字元數 ──
/** `omitted_ids` 只有角色視圖在外層另給一份；Coordinator 與 Critic 只寫在 coverage。 */
type Presented = { view: { coverage: { omitted_ids: number[] } }; chars: number; included_ids: number[]; short_ids: number[]; omitted_ids?: number[]; capacity_shortfall?: true };
const PRIMITIVE_KEYS = new Set(['missing_primitives', 'missing_primitives_count']);
const withoutPrimitiveFields = (view: unknown) => JSON.parse(JSON.stringify(view, (key, value) => PRIMITIVE_KEYS.has(key) ? undefined : value));
/** 帶新欄位的列：完整列標 body，短列或降級後的列標 count。 */
const primitiveFields = (view: any): Record<number, 'body' | 'count'> => Object.fromEntries([view, ...(view.challenges ?? [])].flatMap((c: any) => Object.values(c.slots ?? {}).flat() as any[])
  .filter(e => 'missing_primitives' in e || 'missing_primitives_count' in e).map(e => [e.id, 'missing_primitives' in e ? 'body' : 'count']));
/** 欄位附加在列尾時佔用的長度，由序列化結果推算。 */
const bodyCost = (items: string[]) => JSON.stringify({ a: 0, missing_primitives: items }).length - JSON.stringify({ a: 0 }).length;
const countCost = (n: number) => JSON.stringify({ a: 0, missing_primitives_count: n }).length - JSON.stringify({ a: 0 }).length;
function expectBaseline(out: Presented, base: Presented, cap: number, label = '') {
  expect(withoutPrimitiveFields(out.view), label).toEqual(base.view);
  expect(JSON.stringify(withoutPrimitiveFields(out.view)), label).toBe(JSON.stringify(base.view));
  expect([out.included_ids, out.short_ids, out.omitted_ids, out.capacity_shortfall], label).toEqual([base.included_ids, base.short_ids, base.omitted_ids, base.capacity_shortfall]);
  if ('omitted_ids' in out) expect(out.omitted_ids, label).toEqual(out.view.coverage.omitted_ids);
  expect(out.chars, label).toBe(JSON.stringify(out.view).length);
  if (base.chars <= cap) expect(out.chars, label).toBeLessThanOrEqual(cap); else expect(out.view, label).toEqual(base.view);
}
/** 可見基底加上條目級 delta 應還原出完整視圖，包括 coverage、remaining_min 與不隨 delta 送出的 guidance。 */
const rebuildCoordinator = (base: any, delta: any) => ({ ...base, remaining_min: 'remaining_min' in delta ? delta.remaining_min : base.remaining_min,
  challenges: applyViewDelta(base, delta), coverage: delta.coverage ?? base.coverage });
const bareChallenges = (challenges: CoordinatorChallenge[]) => challenges.map(c => ({ ...c, rows: withoutField([...c.rows]) }));
/** 上限本身也寫在 coverage 內，位數會改變長度，所以以最終上限重新量測，直到剩餘空間正好是 `room`。 */
function atRoom(challenges: CoordinatorChallenge[], role: Role, room: number, clean = identity) {
  const measure = (cap: number) => project(bareChallenges(challenges), role, cap, clean);
  let cap = 1_000_000, base = measure(cap);
  for (let i = 0; i < 5 && cap - base.chars !== room; i++) { cap = base.chars + room; base = measure(cap); }
  expect(cap - base.chars).toBe(room);
  return { cap, base, out: project(challenges, role, cap, clean) };
}
/** 角色視圖沒有上限參數，改以 goal.materials 的填充字串調整定案長度。 */
function solverAtRoom(rows: WorkbookRow[], room: number, role: WorkbookRole = 'domain-solver') {
  const bare = withoutField(rows), empty = solverView(bare, [''], role), cap = empty.coverage.max_chars as number;
  const fill = ['m'.repeat(cap - empty.chars - room)], base = solverView(bare, fill, role);
  expect(cap - base.chars).toBe(room);
  return { cap, base, out: solverView(rows, fill, role) };
}

describe('V32 §2.1：寫入契約', () => {
  const check = (over: Record<string, unknown>) => checkWorkbookEntry({ kind: 'decision', text: 'synthetic', ...over } as never);
  const hypothesis = (missing_primitives: unknown, over = {}) => check({ slot: 'hypotheses', status: 'open', missing_primitives, ...over });
  const refusal = (fn: () => unknown) => { try { fn(); } catch (e) { expect(e).toBeInstanceOf(NoteRefused); return (e as Error).message; } return 'accepted'; };
  const SLOT = 'missing_primitives is only accepted on hypotheses and questions entries';

  it('hypotheses 與 questions 的每種狀態都接受；兩條 return 路徑都帶正規化結果', () => {
    for (const status of ['open', 'supported']) expect(hypothesis(['a'], { status })).toEqual({ slot: 'hypotheses', status, missing_primitives: ['a'] });
    expect(hypothesis(['a'], { status: 'refuted', scope: SCOPE, premises: ASSUMED })).toEqual({ slot: 'hypotheses', status: 'refuted', premises: ASSUMED, missing_primitives: ['a'] });
    for (const status of ['open', 'answered', 'dropped']) expect(check({ slot: 'questions', status, missing_primitives: ['a'] })).toEqual({ slot: 'questions', status, missing_primitives: ['a'] });
    expect(check({ slot: 'questions', missing_primitives: ['a'] })).toEqual({ slot: 'questions', status: 'open', missing_primitives: ['a'] });
    expect(refusal(() => hypothesis(['a'], { status: undefined }))).toContain('hypotheses entries require status');
  });

  it('80 個 UTF-16 單位為界；換行折成單一空白、trim、保序去重且區分大小寫', () => {
    expect(hypothesis(['a'.repeat(80), '😀'.repeat(40)])!.missing_primitives).toEqual(['a'.repeat(80), '😀'.repeat(40)]);
    expect(hypothesis([' b\r\n\u2028\u2029c ', 'b c', 'B c', 'a'])!.missing_primitives).toEqual(['b c', 'B c', 'a']);
  });

  it('直接檢查：槽位、形狀、筆數與長度各有固定拒絕訊息', () => {
    for (const over of [{ slot: undefined, text: undefined }, { slot: 'facts' }, { slot: 'candidate' }, { slot: 'refuted', scope: SCOPE, premises: ASSUMED }])
      expect(refusal(() => check({ ...over, missing_primitives: ['a'] }))).toBe(SLOT);
    expect(refusal(() => hypothesis('a'))).toBe('missing_primitives must be an array of 1 to 4 non-empty strings');
    expect(refusal(() => hypothesis([]))).toBe('missing_primitives cannot be empty; omit it or list 1 to 4 missing primitives');
    // 去重前先檢原始筆數：五個相同項仍被拒。
    expect(refusal(() => hypothesis(Array(5).fill('a')))).toBe('missing_primitives accepts at most 4 items (missing_primitives: 5 items, limit 4)');
    for (const bad of [1, null, {}]) expect(refusal(() => hypothesis(['a', bad]))).toBe('missing_primitives[1] must be a string');
    for (const blank of ['', '   ', '\n\t']) expect(refusal(() => hypothesis([blank]))).toBe('missing_primitives[0] cannot be empty; omit it or state the missing primitive');
    // trim 之前量長度，且以 UTF-16 單位計。
    for (const [text, n] of [['a'.repeat(81), 81], [` ${'a'.repeat(80)}`, 81], ['😀'.repeat(41), 82]] as const)
      expect(refusal(() => hypothesis([text]))).toBe(`missing_primitives item exceeds 80 characters (missing_primitives[0]: ${n} characters, limit 80)`);
  });

  it('缺省時任何槽位都不受影響；同時有多個錯誤時既有優先序不變', () => {
    for (const over of [{ slot: undefined, text: undefined }, { slot: 'facts' }, { slot: 'candidate' }, { slot: 'questions' }, { slot: 'hypotheses', status: 'open' }, { slot: 'refuted', scope: SCOPE, premises: ASSUMED }])
      expect(check(over) ?? {}).not.toHaveProperty('missing_primitives');
    expect(refusal(() => check({ slot: 'refuted', scope: 's'.repeat(161), missing_primitives: ['a'] }))).toContain('workbook scope exceeds 160');
    expect(refusal(() => check({ slot: 'refuted' }))).toContain('require premises');
    expect(refusal(() => hypothesis([], { status: 'nope' }))).toContain('missing_primitives cannot be empty');
  });

  it('store 外層：大小錯誤帶筆數或長度與上限，型別錯誤只帶路徑與型別，未知鍵列出可用欄位；都不回顯內容', () => {
    const { store } = createWorkbookFixture(temp);
    const write = (over: Record<string, unknown>) => refusal(() => store.note({ run: 'A', challenge: 'X', session: 's', call: 'z' }, { slot: 'hypotheses', status: 'open', text: 'synthetic', ...over }, () => true));
    const secret = 'CONTENT_ECHO';
    expect(write({ missing_primitives: Array(5).fill(secret) })).toBe('recon.note arguments rejected: missing_primitives too long (missing_primitives: 5 items, limit 4)');
    expect(write({ missing_primitives: [secret.repeat(400)] })).toBe('recon.note arguments rejected: missing_primitives[0] too long (missing_primitives[0]: 4800 characters, limit 4000)');
    expect(write({ missing_primitives: secret })).toBe('recon.note arguments rejected: missing_primitives must be array, received string');
    expect(write({ missing_primitives: ['a', 1] })).toBe('recon.note arguments rejected: missing_primitives[1] must be string, received number');
    const unknown = write({ colour: secret });
    expect(unknown).toMatch(/accepted fields: .*supersedes, missing_primitives, premises, invalidates$/);
    expect(unknown).not.toContain(secret);
    expect(rowCount(store)).toBe(0);
  });
});

describe('V32 §2.1.3：落盤、重播與計數口徑', () => {
  it('store.note：缺省不寫鍵；正規化或當下清洗後相同即重播，事後新增密鑰不重洗舊列', () => {
    const { store } = createWorkbookFixture(temp);
    store.addRedactions(['SECRET_A', 'SECRET_B']);
    const write = (call: string, missing_primitives?: string[]) => store.note({ run: 'A', challenge: 'X', session: 's', call }, { slot: 'questions', text: 'synthetic', ...(missing_primitives ? { missing_primitives } : {}) }, () => true) as any;
    write('none');
    expect(store.allRecords('A', 'X')[0].note_json).not.toHaveProperty('missing_primitives');
    const first = write('a', ['one', 'two']);
    expect(write('a', [' one ', 'two\n', 'one'])).toMatchObject({ id: first.id, replayed: true });
    expect(() => write('a', ['one'])).toThrow('recon.note call_id was already used with different arguments');
    write('b', ['need SECRET_A']);
    expect(store.allRecords('A', 'X').at(-1).note_json.missing_primitives).toEqual(['need <redacted>']);
    expect(write('b', ['need SECRET_B'])).toMatchObject({ replayed: true });
    write('c', [LATER]);
    store.addRedactions([LATER]);
    expect(() => write('c', [LATER])).toThrow('recon.note call_id was already used with different arguments');
  });

  it('工具層重播：同一 id、無 replayed 鍵、不重複審計也不再重置 streak；Coordinator 寫 questions 亦然', async () => {
    const f = fixture();
    const reset = spyOnInternal(f.service, 'resetSolverStreak');
    const args = { slot: 'hypotheses', status: 'open', text: 'synthetic', test: 't', missing_primitives: ['one', 'two'] };
    const first = await f.exec('solver-a', 'recon.note', args, 'same'), again = await f.exec('solver-a', 'recon.note', { ...args, missing_primitives: [' one', 'two', 'two'] }, 'same');
    expect(again.id).toBe(first.id);
    expect(again).not.toHaveProperty('replayed');
    expect(f.ops('workbook.entry')).toHaveLength(1);
    expect(f.ops('workbook.entry')[0]!.detail).toMatchObject({ missing_primitives_count: 2 });
    expect(reset).toHaveBeenCalledTimes(1);
    const question = { challenge: 'X', slot: 'questions', text: 'synthetic', missing_primitives: ['one'] };
    const asked = await coordinatorNote(f.service, question, 'q');
    expect(await coordinatorNote(f.service, question, 'q')).toEqual(asked);
    expect(f.ops('workbook.entry')).toHaveLength(2);
    await f.note('solver-a', { slot: 'facts', text: 'synthetic' });
    expect(f.ops('workbook.entry').at(-1)!.detail).not.toHaveProperty('missing_primitives_count');
  });

  it('同一列兩項：審計記去敏前筆數，視圖短列記去敏碰撞後的筆數；正文不進審計', async () => {
    const f = fixture();
    const { id } = await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'synthetic', missing_primitives: [LATER, WORKBOOK_RUN_SECRET] });
    f.store.addRedactions([LATER]);
    for (let i = 0; i < 8; i++) await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: `newer ${i}` });
    expect(f.ops('workbook.entry')[0]!.detail).toMatchObject({ id, missing_primitives_count: 2 });
    for (const session of ['root', 'critic']) {
      const { workbook } = await f.full(session);
      const short = workbook.challenges.find((c: any) => c.challenge === 'X').slots.hypotheses.find((e: any) => e.id === id);
      expect(short.missing_primitives_count).toBe(1);
      expect(short).not.toHaveProperty('missing_primitives');
    }
    expect((await f.full('solver-a')).workbook.slots.hypotheses.find((e: any) => e.id === id).missing_primitives_count).toBe(1);
    expect(JSON.stringify(f.service.audit)).not.toContain(LATER);
  });
});

describe('V32 §2.2.1：儲存值的共享讀取', () => {
  const parse = (missing_primitives: unknown, clean?: (t: string) => string, slot = 'hypotheses') => parseStoredWorkbookMissingPrimitives({ slot, missing_primitives }, clean);

  it('槽位或形狀不符、全空白都回 undefined；混合異常過濾後按 code point 裁切並取前 4', () => {
    for (const slot of ['facts', 'refuted', 'candidate', 'other']) expect(parse(['a'], undefined, slot)).toBeUndefined();
    for (const bad of [undefined, null, 'a', {}, [], [' ', '\n'], [1, null, {}]]) expect(parse(bad)).toBeUndefined();
    expect(parse(['a'], undefined, 'questions')).toEqual(['a']);
    expect(parse([123, '  ', 'a'.repeat(100), '😀'.repeat(81), 'valid', 'valid', 'p3', 'p4', 'p5'])).toEqual(['a'.repeat(80), '😀'.repeat(80), 'valid', 'p3']);
    expect(parse(['\uD800foo\uDC00'])).toEqual(['\uFFFDfoo\uFFFD']);
  });

  it('先清洗未裁切原值：跨第 80 字元的敏感值不留前綴；清洗後變長再裁切、碰撞再合併；例外原樣外拋', () => {
    const [clipped] = parse(['a'.repeat(75) + 'LATER_SECRET_TOKEN'], masking('LATER_SECRET_TOKEN'))!;
    expect(clipped).toBe('a'.repeat(75) + '<reda');
    const grown = parse(['K1'.repeat(40)], masking('K1'))!;
    expect(Array.from(grown[0]!)).toHaveLength(WORKBOOK_MISSING_PRIMITIVE_CHARS);
    expect(parse(['need S1', 'need S2', 'other'], masking('S1', 'S2'))).toEqual(['need <redacted>', 'other']);
    expect(() => parse(['a'], () => { throw new Error('x'); })).toThrow('x');
  });

  it('正規化改變字串時裁切前再清洗一次：折行組出的清單值不殘留；沒改變就不重洗；第二次清洗的例外同樣外拋', () => {
    const list = masking('DEMO ALPHA');
    for (const raw of ['DEMO\nALPHA', 'DEMO\r\n\u2028ALPHA']) {
      expect(list(raw)).toBe(raw); // 原始字串沒有連續匹配，只洗一次會漏。
      expect(parse([`need ${raw}`], list)).toEqual(['need <redacted>']);
    }
    // 組出的值跨第 80 字元：第二次清洗也必須在裁切之前。
    expect(parse(['a'.repeat(75) + 'DEMO\nALPHA'], list)).toEqual(['a'.repeat(75) + '<reda']);
    // 清單值本身含換行：只有對未裁切、未正規化的原值清洗才命中。
    expect(parse(['a'.repeat(75) + 'DEMO\nALPHA'], masking('DEMO\nALPHA'))).toEqual(['a'.repeat(75) + '<reda']);
    const seen: string[] = [], recording = (text: string) => { seen.push(text); return text; };
    expect(parse(['plain', 'two\nlines'], recording)).toEqual(['plain', 'two lines']);
    expect(seen).toEqual(['plain', 'two\nlines', 'two lines']);
    expect(() => parse(['DEMO\nALPHA'], t => { if (t === 'DEMO ALPHA') throw new Error('second'); return t; })).toThrow('second');
  });

  it('cleanWorkbookNote：無鍵者不增鍵，無效值移除該鍵，其他欄位不變', () => {
    expect(cleanWorkbookNote({ slot: 'facts', text: 'a' }, identity)).toEqual({ slot: 'facts', text: 'a' });
    expect(cleanWorkbookNote({ slot: 'facts', text: 'a', missing_primitives: ['x'] }, identity)).toEqual({ slot: 'facts', text: 'a' });
    expect(cleanWorkbookNote({ slot: 'questions', text: 'a', missing_primitives: ['S1', 'S2'] }, masking('S1', 'S2'))).toEqual({ slot: 'questions', text: 'a', missing_primitives: ['<redacted>'] });
  });

  it('scrubRecordMissingPrimitives：無關的列原參照返回；原始列表語義保留；base64 物件先解碼再清洗', () => {
    for (const other of [null, 'x', { kind: 'tool', note_json: { missing_primitives: ['S1'] } }, { kind: 'handoff', note_json: { missing_primitives: ['S1'] } },
      { kind: 'decision', note_json: null }, { kind: 'decision', note_json: ['S1'] }, { kind: 'decision', note_json: { text: 'S1' } }]) expect(scrubRecordMissingPrimitives(other, masking('S1'), 'fixed')).toBe(other);
    const refs = ['r'], before = { id: 7, kind: 'decision', args_json: refs, note_json: { slot: 'facts', text: 'S1', missing_primitives: ['S1', 'S1', 3, null, 'a'.repeat(100), { S1: ['S1'] }] } };
    const after = scrubRecordMissingPrimitives(before, masking('S1'), 'fixed');
    expect(after).toEqual({ id: 7, kind: 'decision', args_json: refs, note_json: { slot: 'facts', text: 'S1', missing_primitives: ['<redacted>', '<redacted>', 3, null, 'a'.repeat(100), { '<redacted>': ['<redacted>'] }] } });
    expect(after.args_json).toBe(refs);
    expect(before.note_json.missing_primitives[0]).toBe('S1');
    const data = Buffer.from('need S1').toString('base64');
    const encoded = { kind: 'decision', note_json: { missing_primitives: { encoding: 'base64', data, content: data, note: 'S1' } } };
    expect(scrubRecordMissingPrimitives(encoded, masking('S1'), 'fixed').note_json.missing_primitives).toEqual({ encoding: 'utf8', data: 'need <redacted>', content: 'need <redacted>', note: '<redacted>' });
    expect(() => scrubRecordMissingPrimitives(encoded, t => { if (t === 'need S1') throw new Error(LEAK); return t; }, 'fixed')).toThrow(/^fixed$/);
  });

  it('scrubRecordMissingPrimitives：物件清洗先收到整個欄位值，結果再逐字串清洗；物件清洗拋錯也只給固定訊息', () => {
    const value = [{ password: 'P1', note: 'S1' }], before = { kind: 'decision', note_json: { text: 'S1', missing_primitives: value } };
    const cleanObject = vi.fn((_: unknown): unknown => [{ password: '<masked>', note: 'S1' }]);
    expect(scrubRecordMissingPrimitives(before, masking('S1'), 'fixed', cleanObject).note_json).toEqual({ text: 'S1', missing_primitives: [{ password: '<masked>', note: '<redacted>' }] });
    expect(cleanObject.mock.calls).toEqual([[value]]);
    expect(() => scrubRecordMissingPrimitives(before, identity, 'fixed', () => { throw new Error(LEAK); })).toThrow(/^fixed$/);
    const other = { kind: 'tool', note_json: { missing_primitives: value } };
    expect(scrubRecordMissingPrimitives(other, identity, 'fixed', cleanObject)).toBe(other);
    expect(cleanObject).toHaveBeenCalledTimes(1);
  });
});

describe('V32 §2.2：投影、recent 與 recon.read 的雙清單去敏', () => {
  const SESSIONS = ['root', 'critic', 'solver-a', 'recon', 'analyst'];
  const clean = (text: string) => { for (const secret of [LATER, WORKBOOK_RUN_SECRET, 'LATER']) expect(text).not.toContain(secret); };

  it('後註冊與 run-only 密鑰在全部角色、同 session recent 與 delta 都被遮罩', async () => {
    const f = fixture();
    const visible = Object.fromEntries(await Promise.all(SESSIONS.map(async s => [s, (await prepareContext(f.service, s, { placement: 'chat.message', messageID: `v-${s}` })).version])));
    for (const slot of [{ slot: 'hypotheses', status: 'open' }, { slot: 'questions' }]) for (const session of ['solver-a', 'recon'])
      await f.note(session, { ...slot, text: 'synthetic', missing_primitives: [`need ${LATER}`, `need ${WORKBOOK_RUN_SECRET}`, 'plain'] });
    f.store.addRedactions([LATER]);
    for (const session of SESSIONS) {
      const delta = (await prepareContext(f.service, session, { placement: 'chat.message', messageID: `d-${session}`, visibleVersion: visible[session] })).text;
      expect(parseContext(delta).mode, session).toBe('delta');
      const all = (await prepareContext(f.service, session, { placement: 'compacting' })).text;
      for (const text of [delta, all]) { clean(text); expect(text, session).toContain('"missing_primitives":["need <redacted>","plain"]'); }
    }
    const { recent } = await f.full('solver-a');
    expect(recent.map((r: any) => r.note.missing_primitives)).toEqual([['need <redacted>', 'plain'], ['need <redacted>', 'plain']]);
    // 之後壓成短列、修改底層文字、取代並清掉欄位，跨 session 的 delta 同樣不外洩。
    const base = Object.fromEntries(await Promise.all(SESSIONS.map(async s => [s, (await prepareContext(f.service, s, { placement: 'chat.message', messageID: `b-${s}` })).version])));
    const ids = f.store.allRecords('A', 'X').filter(r => r.kind === 'decision').map(r => r.id);
    setNote(f.store, ids[1], { missing_primitives: [`other ${LATER}`] });
    await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'replacement', supersedes: ids[0] });
    for (let i = 0; i < 8; i++) await f.note('solver-b', { slot: 'questions', text: `newer ${i}` });
    for (const session of SESSIONS) {
      const { text } = await prepareContext(f.service, session, { placement: 'chat.message', messageID: `e-${session}`, visibleVersion: base[session] });
      const { mode, workbook } = parseContext(text);
      clean(text);
      expect(mode, session).toBe('delta');
      expect(workbook.removed, session).toContain(ids[0]);
      expect(workbook.upserted.find((e: any) => e.id === ids[1]).missing_primitives, session).toEqual(['other <redacted>']);
      expect(workbook.upserted.find((e: any) => e.id === ids[2]).missing_primitives_count, session).toBe(2);
    }
    // Engineer 從不帶出。
    const engineer = (await prepareContext(f.service, 'engineer', { placement: 'compacting' })).text;
    expect(JSON.stringify(parseContext(engineer).workbook)).not.toContain('missing_primitives');
  });

  it('跨第 80 字元：合法短值落盤膨脹與歷史注入，兩種清單都不留前綴', async () => {
    for (const register of ['store', 'run'] as const) {
      const f = fixture();
      f.store.addRedactions(['K1']);
      await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'synthetic', missing_primitives: ['K1K1' + 'a'.repeat(55) + LATER] });
      expect(f.store.allRecords('A', 'X')[0].note_json.missing_primitives[0]).toHaveLength(84);
      rawEntry(f.store, 'X', { slot: 'questions', status: 'open', text: 'raw', missing_primitives: ['a'.repeat(75) + 'LATER_SECRET_TOKEN'] });
      const secrets = [LATER, 'LATER_SECRET_TOKEN'];
      if (register === 'store') f.store.addRedactions(secrets); else addRunRedactions(f.service, ...secrets);
      for (const session of SESSIONS) clean((await prepareContext(f.service, session, { placement: 'compacting' })).text);
    }
  });

  it('recent：工作簿壓短或歷史禁止槽位時仍有界；清洗例外只在 full 投影中止', async () => {
    const f = fixture();
    const { id } = await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'synthetic', missing_primitives: ['x'] });
    setNote(f.store, id, { missing_primitives: [LATER, 'b'.repeat(200), 3] });
    const fact = await f.note('solver-a', { slot: 'facts', text: 'synthetic' });
    setNote(f.store, fact.id, { missing_primitives: ['forbidden'] });
    f.store.addRedactions([LATER]);
    const notes = (await f.full('solver-a')).recent.map((r: any) => r.note);
    expect(notes[0].missing_primitives).toEqual(['<redacted>', 'b'.repeat(80)]);
    expect(notes[1]).not.toHaveProperty('missing_primitives');
  });

  it('清洗拋錯：Coordinator／Critic 只隔離該列', async () => {
    const f = fixture();
    const bad = rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'bad', missing_primitives: [BOOM] });
    const good = rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'good', missing_primitives: ['x'] });
    explodingClean(f.store);
    for (const session of ['root', 'critic']) {
      const { workbook } = await f.full(session);
      expect(workbook.coverage).toMatchObject({ failed_ids: [bad], failed_reasons: { [bad]: 'assembly_failed' } });
      expect(workbook.challenges[0].slots.hypotheses.map((e: any) => e.id)).toEqual([good]);
      expect(JSON.stringify(workbook)).not.toMatch(new RegExp(`${LEAK}|${BOOM}`));
    }
  });

  /** 固定拒絕的四個觀測點，以及「不新增進程列、動態訊息不外流」。 */
  async function expectFixedRefusal(f: ReturnType<typeof fixture>, session: string, op: string, act: () => Promise<unknown>) {
    const record = vi.spyOn(ProcessRecorder.prototype, 'recordProcess'), rows = rowCount(f.store);
    expect(await messageOf(act())).toBe('denied: control error');
    expect(rowCount(f.store)).toBe(rows);
    expect(record.mock.calls.at(-1)!.at(-1)).toEqual({ error: 'Error: denied: control error' });
    expect(f.ops(op).at(-1)).toMatchObject({ allow: false, reason: 'denied: control error', detail: { error: 'redaction failed' } });
    expect(internalsOf(f.service).context.state.projectionFailures.has(session)).toBe(op === 'context.prepare');
    expect(JSON.stringify([f.service.audit, record.mock.calls])).not.toMatch(new RegExp(`${LEAK}|${BOOM}`));
  }

  it.each(['solver-a', 'recon', 'analyst'])('清洗拋錯：%s 的 context.prepare 以固定拒絕中止', async session => {
    const f = fixture();
    rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'bad', missing_primitives: [BOOM] });
    explodingClean(f.store);
    await expectFixedRefusal(f, session, 'context.prepare', () => prepareContext(f.service, session, { placement: 'compacting' }));
  });

  it('清洗拋錯：只剩 recent 帶標記（活躍列已取代）時同樣中止', async () => {
    const f = fixture();
    const { id } = await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'old', missing_primitives: [BOOM] });
    await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'new', supersedes: id });
    explodingClean(f.store);
    await expect(prepareContext(f.service, 'solver-b', { placement: 'compacting' })).resolves.toHaveProperty('text');
    await expectFixedRefusal(f, 'solver-a', 'context.prepare', () => prepareContext(f.service, 'solver-a', { placement: 'compacting' }));
  });

  it('清洗拋錯：recon.read 的紀錄與故障 callID 都走固定拒絕，不標記 projectionFailures；參數錯誤維持原樣', async () => {
    const inRecord = fixture();
    rawEntry(inRecord.store, 'X', { slot: 'hypotheses', status: 'open', text: 'bad', missing_primitives: [BOOM] });
    explodingClean(inRecord.store);
    await expectFixedRefusal(inRecord, 'recon', 'tool.execute', () => inRecord.exec('recon', 'recon.read', {}));
    const inCall = fixture();
    internalsOf(inCall.service).processFailures.set('X', { at: 1, callID: BOOM } as never);
    explodingClean(inCall.store);
    await expectFixedRefusal(inCall, 'recon', 'tool.execute', () => inCall.exec('recon', 'recon.read', {}));
    const badArgs = fixture();
    await badArgs.exec('recon', 'recon.read', { limit: 99 }).catch(() => undefined);
    expect(badArgs.ops('tool.execute').at(-1)!.detail).not.toMatchObject({ error: 'redaction failed' });
  });

  it('recon.read：一般頁、Phase 4 預覽與匯出全文都套用兩份清單；原始紀錄不做工作簿裁切', async () => {
    const f = fixture();
    const read = async () => {
      const page = await f.exec('recon', 'recon.read', {});
      const { bytes: file } = await internalsOf(f.service).publications.bytes('A', 'X', page.export.ref);
      clean(JSON.stringify(page)); clean(file.toString('utf8'));
      return { page, text: file.toString('utf8') };
    };
    rawEntry(f.store, 'X', { slot: 'facts', text: 'raw', missing_primitives: [LATER, LATER, WORKBOOK_RUN_SECRET, 'c'.repeat(100)] });
    f.store.addRedactions([LATER]);
    const small = await read();
    expect(small.page.records[0].note_json.missing_primitives).toEqual(['<redacted>', '<redacted>', '<redacted>', 'c'.repeat(100)]);
    expect(small.text).toContain('c'.repeat(100));
    rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'raw', missing_primitives: [`${WORKBOOK_RUN_SECRET} ${LATER} `.repeat(2000)] });
    f.store.db.prepare('DELETE FROM recon_turns WHERE sequence=1').run();
    const large = await read();
    expect(large.page.coverage.truncated_record_ids).toHaveLength(1);
    expect(JSON.stringify(large.page)).toContain('<redacted>');
  });

  it('planReconRead：匯出計長在附加清洗之後；未給 extraClean 時只用 store 清單', () => {
    const { store } = createWorkbookFixture(temp);
    rawEntry(store, 'X', { slot: 'hypotheses', status: 'open', text: 'raw', missing_primitives: ['XY9', LATER] });
    store.addRedactions([LATER]);
    const plain = store.planReconRead('A', 'X', {});
    expect(plain.exportBytes.toString('utf8')).toContain('XY9');
    expect(plain.exportBytes.toString('utf8')).not.toContain(LATER);
    const maxExportBytes = plain.exportBytes.length, extraClean = masking('XY9');
    expect(store.planReconRead('A', 'X', {}, { maxExportBytes }).exportMode).toBe('single');
    const grown = store.planReconRead('A', 'X', {}, { extraClean });
    expect(grown.exportBytes.length).toBeGreaterThan(maxExportBytes);
    expect(grown.exportSha256).toBe(createHash('sha256').update(grown.exportBytes).digest('hex'));
    expect(store.planReconRead('A', 'X', {}, { maxExportBytes, extraClean }).exportMode).not.toBe('single');
  });
});

/** 逐頁解碼 base64、合併位元組後才解析：一頁的結尾可能切在字元中間。 */
function readEpisode(store: ExperienceStore, episode: Episode): string {
  store.saveEpisode({ ...episode, episode_status: 'completed' });
  const pages: Buffer[] = [];
  for (let cursor: string | undefined; ;) {
    const page = store.read({ kind: 'episode', id: episode.episode_id, version: episode.version, ...(cursor ? { cursor } : {}) });
    pages.push(Buffer.from(page.data, 'base64'));
    if (page.next_cursor === null) break;
    cursor = page.next_cursor;
  }
  const text = Buffer.concat(pages).toString('utf8');
  JSON.parse(text);
  return text;
}
const intentFiles = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(p => p.includes('.recon-handoff-')).map(p => readFileSync(join(root, p), 'utf8'));

describe('V32 §2.2.3：handoff 快照與 Episode 草稿', () => {
  const base64 = (text: string) => ({ encoding: 'base64', data: Buffer.from(text).toString('base64'), content: Buffer.from(text).toString('base64') });
  /** 兩個標記分屬 run 清單與寫入後才註冊的 store 清單；歷史形狀直接寫進 DB。 */
  const SHAPES: Array<[string, unknown]> = [
    ['字串陣列', [WORKBOOK_RUN_SECRET, LATER, LATER]],
    ['base64 物件混在陣列', [base64(WORKBOOK_RUN_SECRET), LATER]],
    ['整欄是 base64 物件', base64(`${WORKBOOK_RUN_SECRET} ${LATER}`)]
  ];
  const seed = (f: ReturnType<typeof fixture>, missing_primitives: unknown) => {
    const id = rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'kept text', test: 'kept test', missing_primitives });
    f.store.addRedactions([LATER]);
    return id;
  };
  // base64 形態也不得殘留：只比對明文會漏掉未解碼就寫出的情形。
  const expectNoMarkers = (text: string) => { for (const marker of [WORKBOOK_RUN_SECRET, LATER, base64(WORKBOOK_RUN_SECRET).data, base64(`${WORKBOOK_RUN_SECRET} ${LATER}`).data]) expect(text).not.toContain(marker); };
  const handoff = (f: ReturnType<typeof fixture>, call = 'handoff') => f.exec('recon', 'recon.note', { kind: 'handoff', next_reason: 'ready' }, call);
  /** 讀回 handoff 索引並組回全部分塊。 */
  const readSnapshot = async (f: ReturnType<typeof fixture>, result: any) => {
    const publications = internalsOf(f.service).publications;
    const index = JSON.parse((await publications.bytes('A', 'X', result.snapshot.export.ref)).bytes.toString('utf8'));
    const parts = Buffer.concat(await Promise.all(index.parts.map(async (p: { ref: string }) => (await publications.bytes('A', 'X', p.ref)).bytes)));
    return { index, parts };
  };

  it.each(SHAPES)('handoff：意圖檔與分塊來自同一份去敏副本（%s）', async (_, shape) => {
    const f = fixture(), id = seed(f, shape);
    const result = await handoff(f);
    expect(result.snapshot.status).toBe('complete');
    const { index, parts } = await readSnapshot(f, result);
    expect(createHash('sha256').update(parts).digest('hex')).toBe(index.sha256);
    const fixed = JSON.parse(parts.toString('utf8')), intents = intentFiles(f.root);
    expect(intents).toHaveLength(1);
    expect(JSON.parse(intents[0]!).fixed).toEqual(fixed);
    for (const text of [intents[0]!, parts.toString('utf8')]) expectNoMarkers(text);
    expect(fixed.coverage.version).toBe(digest(fixed.records));
    const stored = f.store.allRecords('A', 'X')[0], frozen = fixed.records[0];
    expect(frozen.id).toBe(id);
    expect({ ...frozen, note_json: { ...frozen.note_json, missing_primitives: 0 } }).toEqual(JSON.parse(JSON.stringify({ ...stored, note_json: { ...stored.note_json, missing_primitives: 0 } })));
    // 同 call_id 重播回傳已凍結結果，不重發分塊。
    const published = f.service.publicationSnapshot().length;
    expect(await handoff(f)).toEqual(result);
    expect(f.service.publicationSnapshot()).toHaveLength(published);
  });

  it.each([['明文', [BOOM]], ['base64 解碼後才命中', [base64(BOOM)]]])('handoff 清洗拋錯：回 partial，不寫意圖檔也不發布，審計只有固定訊息（%s）', async (_, shape) => {
    const f = fixture();
    seed(f, shape);
    explodingClean(f.store);
    const result = await handoff(f);
    expect(result.snapshot).toMatchObject({ status: 'partial', parts: [] });
    expect(intentFiles(f.root)).toEqual([]);
    expect(f.service.publicationSnapshot()).toEqual([]);
    expect(f.ops('recon.snapshot')).toEqual([expect.objectContaining({ allow: false, detail: { handoff_id: result.id, error: 'handoff snapshot redaction failed', parts: [] } })]);
    expect(JSON.stringify([f.service.audit, result])).not.toMatch(new RegExp(`${LEAK}|${BOOM}`));
  });

  it('handoff 其他匯出錯誤仍落審計，但經兩份清單清洗；清洗也失敗時用固定訊息', async () => {
    const f = fixture();
    vi.spyOn(f.store, 'allRecords').mockImplementation(() => { throw new Error(`read failed ${WORKBOOK_RUN_SECRET}`); });
    await handoff(f);
    expect(f.ops('recon.snapshot').at(-1)!.detail).toMatchObject({ error: 'Error: read failed <redacted>' });
    explodingClean(f.store, 'read failed');
    await handoff(f, 'second');
    expect(f.ops('recon.snapshot').at(-1)!.detail).toMatchObject({ error: 'handoff snapshot export failed' });
  });

  it.each(SHAPES)('Episode：草稿、學習輸入與已完成內容三處都不含標記（%s）', async (_, shape) => {
    const f = fixture(), id = seed(f, shape);
    const [episode] = await f.service.learningInputs() as [Episode];
    const persisted = f.store.getEpisode(episode.episode_id, episode.version)!;
    for (const text of [JSON.stringify(persisted), JSON.stringify(prepareEpisodeInput(episode)), readEpisode(f.store, episode)]) { expectNoMarkers(text); expect(text).toContain('kept text'); }
    const source = persisted.input.sources.find((s: { ref: string }) => s.ref === `recon:${id}`);
    expect(source.content.note_json).toMatchObject({ slot: 'hypotheses', status: 'open', text: 'kept text', test: 'kept test' });
    const kept = source.content.note_json.missing_primitives;
    if (Array.isArray(shape)) expect(kept).toHaveLength(shape.length); // 原始列表語義：不去重。
    if (!Array.isArray(shape)) expect(kept).toEqual({ encoding: 'utf8', data: '<redacted> <redacted>', content: '<redacted> <redacted>' });
    // input_hash 就是落盤的去敏內容的雜湊。
    const { episode_id: _e, version: _v, input_hash, content: _c, episode_status: _s, lesson_status: _l, lesson_ids: _i, usage: _u, requests: _r, created_at: _t, ...fixed } = episode;
    expect(createHash('sha256').update(JSON.stringify(fixed)).digest('hex')).toBe(input_hash);
  });

  it('敏感鍵下的 base64 物件：先 handoff 再產生 Episode，意圖檔、分塊與兩類來源都沿用 store 的結構化遮罩', async () => {
    // 密碼值刻意不登記在任何清單：只有依鍵名遮罩才擋得住，且必須在解碼後的明文寫進成品之前。
    const PASSWORD = 'SYNTH_ALPHA_ZZ', REASON = 'SYNTH_REASON_ZZ', f = fixture();
    const expectClean = (text: string) => {
      expectNoMarkers(text);
      for (const marker of [PASSWORD, REASON, base64(PASSWORD).data, base64(LATER).data, 'reasoning_content']) expect(text).not.toContain(marker);
      expect(text).toContain('ordinary value'); // 一般 base64 物件仍解碼保留，證明欄位不是整個被丟掉。
    };
    const id = rawEntry(f.store, 'X', { slot: 'questions', status: 'open', text: 'kept text',
      missing_primitives: [{ password: base64(PASSWORD), reasoning_content: REASON }, base64(WORKBOOK_RUN_SECRET), base64(LATER), base64('ordinary value')] });
    f.store.addRedactions([LATER]);
    const decoded = (text: string) => ({ encoding: 'utf8', data: text, content: text });
    const expected = [{ password: '<redacted>' }, decoded('<redacted>'), decoded('<redacted>'), decoded('ordinary value')];

    // publishing 版意圖檔隨後會被 complete 版覆寫，只能在第一次發布當下讀取。
    const publications = internalsOf(f.service).publications, publish = publications.publish.bind(publications), intents: string[] = [];
    const spy = vi.spyOn(publications, 'publish').mockImplementation((...args) => { intents.push(...intentFiles(f.root)); return publish(...args); });
    const result = await handoff(f);
    spy.mockRestore();
    expect(result.snapshot.status).toBe('complete');
    intents.push(...intentFiles(f.root));
    expect([...new Set(intents.map(text => JSON.parse(text).state))]).toEqual(['publishing', 'complete']);
    const { index, parts } = await readSnapshot(f, result);
    for (const text of [...intents, parts.toString('utf8')]) expectClean(text);
    expect(JSON.parse(parts.toString('utf8')).records.find((r: { id: number }) => r.id === id).note_json.missing_primitives).toEqual(expected);

    const [episode] = await f.service.learningInputs() as [Episode];
    const persisted = f.store.getEpisode(episode.episode_id, episode.version)!;
    const source = (ref: string) => persisted.input.sources.find((s: { ref: string }) => s.ref === ref);
    expect(source(`recon:${id}`).content.note_json.missing_primitives).toEqual(expected);
    expectClean(JSON.stringify(source(`recon:${id}`)));
    expect(index.parts).toHaveLength(1);
    expectClean(JSON.stringify(source(`artifact:${index.parts[0].ref}`)));
    for (const text of [JSON.stringify(persisted), JSON.stringify(prepareEpisodeInput(episode)), readEpisode(f.store, episode)]) expectClean(text);

    const page = await f.exec('recon', 'recon.read', {});
    const shown = page.records.find((r: { id: number }) => r.id === id);
    expect(shown.note_json.missing_primitives[0]).toEqual({ password: '<redacted>' });
    for (const marker of [PASSWORD, REASON, base64(PASSWORD).data, 'reasoning_content']) expect(JSON.stringify(page)).not.toContain(marker);
  });

  it('物件清洗拋錯：handoff 不寫意圖檔也不發布，Episode 不落草稿，兩邊都只有固定訊息', async () => {
    const f = fixture();
    seed(f, [{ note: BOOM }]);
    const original = f.store.clean.bind(f.store);
    vi.spyOn(f.store, 'clean').mockImplementation(value => {
      if (Array.isArray(value) && JSON.stringify(value).includes(BOOM)) throw new Error(`boom ${LEAK}`);
      return original(value);
    });
    const result = await handoff(f);
    expect(result.snapshot).toMatchObject({ status: 'partial', parts: [] });
    expect(intentFiles(f.root)).toEqual([]);
    expect(f.service.publicationSnapshot()).toEqual([]);
    expect(f.ops('recon.snapshot').at(-1)!.detail).toMatchObject({ error: 'handoff snapshot redaction failed' });
    await expect(f.service.learningInputs()).rejects.toThrow(/^learning input redaction failed$/);
    expect(Number((f.store.db.prepare('SELECT COUNT(*) AS n FROM episodes').get() as { n: number }).n)).toBe(0);
    expect(JSON.stringify([f.service.audit, result])).not.toMatch(new RegExp(`${LEAK}|${BOOM}`));
  });

  it.each([['明文', [BOOM]], ['base64 解碼後才命中', base64(BOOM)]])('Episode 清洗拋錯：固定錯誤中止，不寫草稿也不快取（%s）', async (_, shape) => {
    const f = fixture();
    seed(f, shape);
    const spy = explodingClean(f.store), audited = f.service.audit.length;
    const episodes = () => Number((f.store.db.prepare('SELECT COUNT(*) AS n FROM episodes').get() as { n: number }).n);
    await expect(f.service.learningInputs()).rejects.toThrow(/^learning input redaction failed$/);
    expect(episodes()).toBe(0);
    expect(f.service.audit).toHaveLength(audited);
    // 若中止前已快取，下面會直接回傳而不落盤。
    spy.mockRestore();
    expect(await f.service.learningInputs()).toHaveLength(1);
    expect(episodes()).toBe(1);
  });

  it('1 MiB 選取按去敏後長度計：原本剛好 1,048,576 B 的來源因 run 標記膨脹 7 B 而排除', async () => {
    const LIMIT = 1_048_576;
    const setup = async (runSecrets: string[]) => {
      const f = fixture();
      addRunRedactions(f.service, ...runSecrets);
      const id = rawEntry(f.store, 'X', { slot: 'hypotheses', status: 'open', text: 'raw', missing_primitives: ['XY9'], observation: '' });
      const size = () => bytes(f.store.clean({ ref: `recon:${id}`, content: f.store.allRecords('A', 'X')[0] }));
      setNote(f.store, id, { observation: 'a'.repeat(LIMIT - size()) });
      expect(size()).toBe(LIMIT);
      const [episode] = await f.service.learningInputs() as [Episode];
      return { provided: episode.input.sources.some((s: { ref: string }) => s.ref === `recon:${id}`), gap: episode.input.gaps.includes(`source recon:${id} omitted: input size bound`) };
    };
    expect(await setup([])).toEqual({ provided: true, gap: false });
    expect(await setup(['XY9'])).toEqual({ provided: false, gap: true });
  });
});

describe('V32 §2.4：呈現與容量保護', () => {
  const one = () => ({ missing_primitives: ['x'] });
  const lastOnly = (n: number, missing_primitives: string[]) => rowsOf(n, id => ({ text: 'h', ...(id === n ? { missing_primitives } : {}) }));

  it('完整列帶正文；短列只帶筆數；Coordinator 短列沒有自由文字', () => {
    const rows = rowsOf(9, id => ({ text: `text ${id}`, missing_primitives: [`a${id}`, 'b'] }));
    for (const role of ['coordinator', 'recovery-critic'] as const) {
      const [short, full] = single(rows, role).list[0].slots.hypotheses;
      expect(short).toEqual({ id: 1, role: 'domain-solver', status: 'open', missing_primitives_count: 2, evidence_refs: [], ...(role === 'coordinator' ? {} : { text: 'text 1', truncated: true }) });
      expect(full).toMatchObject({ id: 2, missing_primitives: ['a2', 'b'] });
    }
    for (const role of ['domain-solver', 'recon', 'static-analyst'] as const) {
      const [short, full] = solverView(rows, undefined, role).slots.hypotheses!;
      expect(short).toMatchObject({ id: 1, truncated: true, missing_primitives_count: 2 });
      expect(short).not.toHaveProperty('missing_primitives');
      expect(full).toMatchObject({ id: 2, missing_primitives: ['a2', 'b'] });
    }
  });

  // ── V34 §2：先定案、後附加 ──
  const long = (id: number) => Array.from({ length: 4 }, (_, k) => `${id}-${k}-`.padEnd(80, 'p'));
  const facts = (n: number, chars: number) => rowsOf(n, () => ({ slot: 'facts', status: undefined, text: 'f'.repeat(chars) }));
  const questions = (from: number, n: number, chars: number) => Array.from({ length: n }, (_, i) => row(from + i, from + i, { slot: 'questions', text: 'q'.repeat(chars), missing_primitives: long(from + i) }));
  const ROLE_VIEWS = ['domain-solver', 'recon', 'static-analyst'] as const, CHALLENGE_VIEWS = ['coordinator', 'recovery-critic'] as const;

  it('反例：基準沒有短列時，長原語不得壓短任何既有列，只部分放入', () => {
    const solverRows = [...facts(13, 300), ...questions(14, 8, 300)], coordinatorRows = [...facts(10, 200), ...questions(11, 8, 200)];
    const cases = [
      ...ROLE_VIEWS.map(role => { const out = solverView(solverRows, undefined, role), base = solverView(withoutField(solverRows), undefined, role); return { role, out, base, cap: base.coverage.max_chars as number }; }),
      ...CHALLENGE_VIEWS.map(role => ({ role, ...atRoom([challenge('X', coordinatorRows)], role, 100) })),
    ];
    for (const { role, out, base, cap } of cases) {
      expect(base.short_ids, role).toEqual([]);
      expectBaseline(out, base, cap, role);
      const kinds = Object.values(primitiveFields(out.view));
      expect(kinds.length, role).toBeGreaterThan(0);
      expect(kinds.filter(k => k === 'body').length, role).toBeLessThan(8);
    }
  });

  it('同一筆 open hypothesis 只差 4 項長原語：facts 與 refuted 接近上限時都不壓短', () => {
    const rows = [...facts(8, 200), ...Array.from({ length: 6 }, (_, i) => row(20 + i, 20 + i, { slot: 'refuted', status: undefined, text: 'r'.repeat(200), scope: 's'.repeat(80), premises: [] })),
      row(30, 30, { missing_primitives: long(30) })];
    const room = countCost(4);
    for (const { out, base, cap } of [solverAtRoom(rows, room), ...CHALLENGE_VIEWS.map(role => atRoom([challenge('X', rows)], role, room))]) {
      expect(base.short_ids).toEqual([]);
      expectBaseline(out, base, cap);
      expect(primitiveFields(out.view)).toEqual({ 30: 'count' });
    }
  });

  it('剩餘空間 0、1、差 1、剛好與足夠：依序不放、放筆數、放正文；基準已超限時原樣回傳', () => {
    const items = ['x'.repeat(40)], rows = [...facts(2, 50), row(3, 3, { missing_primitives: items })];
    const [body, count] = [bodyCost(items), countCost(1)];
    for (const [room, kind] of [[0], [1], [count - 1], [count, 'count'], [body - 1, 'count'], [body, 'body'], [5_000, 'body']] as const)
      for (const { out, base, cap } of [...ROLE_VIEWS.map(role => solverAtRoom(rows, room, role)), ...CHALLENGE_VIEWS.map(role => atRoom([challenge('X', rows)], role, room))]) {
        expectBaseline(out, base, cap, `room ${room}`);
        expect(primitiveFields(out.view), `room ${room}`).toEqual(kind ? { 3: kind } : {});
      }
    for (const role of CHALLENGE_VIEWS) {
      const out = project([challenge('X', rows)], role, 100), base = project([challenge('X', withoutField(rows))], role, 100);
      expect(base.chars).toBeGreaterThan(100);
      expectBaseline(out, base, 100, role);
    }
    const over = ['m'.repeat(13_000)], base = solverView(withoutField(rows), over);
    expect(base.chars).toBeGreaterThan(base.coverage.max_chars);
    expect(solverView(rows, over)).toEqual(base);
  });

  it('減少順序：先全部換成筆數再移除；非保護列先於保護列，同組先比 sequence，相同才以 id 決勝', () => {
    const items = ['a'.repeat(40), 'b'.repeat(40)], field = { missing_primitives: items };
    const both = (from: number) => [row(from, 1, field), row(from + 1, 2, { status: 'supported', ...field })];
    const pair = [challenge('A', both(20)), challenge('B', both(10))];
    // 同為保護列、跨題且 id 與 sequence 順序相反：sequence 較小的 20 先處理。
    const crossed = [challenge('A', [row(20, 1, field)]), challenge('B', [row(10, 2, field)])];
    const [body, count] = [bodyCost(items), countCost(2)];
    for (const [challenges, order] of [[pair, [11, 21, 10, 20]], [crossed, [20, 10]]] as const) for (const role of CHALLENGE_VIEWS) for (let k = 0; k <= order.length; k++) {
      const swapped = atRoom([...challenges], role, order.length * body - k * (body - count)), removed = atRoom([...challenges], role, (order.length - k) * count);
      for (const { out, base, cap } of [swapped, removed]) expectBaseline(out, base, cap, `${role} ${k}`);
      expect(primitiveFields(swapped.out.view)).toEqual(Object.fromEntries(order.map((id, i) => [id, i < k ? 'count' : 'body'])));
      expect(primitiveFields(removed.out.view)).toEqual(Object.fromEntries(order.slice(k).map(id => [id, 'count'])));
    }
    const mixed = pair[0]!.rows as WorkbookRow[];
    expect(primitiveFields(solverAtRoom(mixed, body + count).out.view)).toEqual({ 20: 'body', 21: 'count' });
    expect(primitiveFields(solverAtRoom(mixed, count).out.view)).toEqual({ 20: 'count' });
  });

  it('單項短原語：筆數反而較長，不替換，空間不足時由舊到新直接移除', () => {
    const rows = [1, 2].map(id => row(id, id, { missing_primitives: ['x'] })), body = bodyCost(['x']);
    expect(countCost(1)).toBeGreaterThan(body);
    for (const [room, kept] of [[2 * body, [1, 2]], [2 * body - 1, [2]], [body, [2]], [body - 1, []]] as const)
      for (const { out, base, cap } of [solverAtRoom(rows, room), ...CHALLENGE_VIEWS.map(role => atRoom([challenge('X', rows)], role, room))]) {
        expectBaseline(out, base, cap, `room ${room}`);
        expect(primitiveFields(out.view), `room ${room}`).toEqual(Object.fromEntries(kept.map(id => [id, 'body'])));
      }
  });

  it('長文多列：基準仍有完整列而剩餘空間很小時，coverage 與基準完全相同', () => {
    const views = [
      ...CHALLENGE_VIEWS.map(role => (rows: WorkbookRow[]) => single(rows, role)),
      (rows: WorkbookRow[]) => solverView(rows),
    ];
    for (const view of views) {
      // 由基準搜尋最後一個仍保有完整列、但已因總上限壓短的列數。
      let n = 9, base = view(withoutField(rowsOf(n, one)));
      for (;;) { const next = view(withoutField(rowsOf(n + 1, one))); if (!next.coverage.full_ids.length) break; n++; base = next; }
      const rows = rowsOf(n, one), out = view(rows), cap = base.coverage.max_chars;
      expect(base.included_ids).toHaveLength(n);
      expect(base.coverage.full_ids.length).toBeGreaterThan(0);
      expect(base.coverage.short_ids.length).toBeGreaterThan(n - 8);
      expectBaseline(out, base, cap);
      expect(out.coverage).toEqual(base.coverage);
      expect(Object.keys(primitiveFields(out.view)).length).toBeLessThan(n);
    }
  });

  it('短文多列：剩餘空間容不下任何一筆時輸出等於基準，並保留 8 筆完整列', () => {
    // 由基準搜尋列數：未受總上限壓縮（8 筆完整列），並為填充字串保留固定餘裕，文案或列形狀微調時不必改數字。
    const items = ['x', 'y', 'z', 'w'], room = countCost(4) - 1, FILL = 200;
    const fits = (n: number) => { const base = solverView(withoutField(lastOnly(n, items)), ['']); return base.coverage.full_ids.length === 8 && base.chars + room + FILL <= base.coverage.max_chars; };
    let n = 9;
    expect(fits(n)).toBe(true);
    while (fits(n + 1)) n++;
    expect(n).toBeGreaterThan(40); // 仍是多列情境
    const critic = atRoom([challenge('X', lastOnly(n, ['x']))], 'recovery-critic', bodyCost(['x']) - 1), solver = solverAtRoom(lastOnly(n, items), room);
    for (const { out, base } of [critic, solver]) {
      expect(out).toEqual(base);
      expect(out.included_ids).toHaveLength(n);
      expect(out.coverage.full_ids).toHaveLength(8);
      expect([out.coverage.omitted_ids, out.coverage.protected_omitted_ids, out.capacity_shortfall]).toEqual([[], undefined, undefined]);
    }
  });

  it('跨題同 sequence：短列筆數以 id 決勝，既有壓縮維持穩定題序，折疊與基準相同', () => {
    const nine = (from: number) => Array.from({ length: 9 }, (_, i) => row(from + i, i + 1, i === 0 ? { missing_primitives: ['x'] } : {}));
    const pair = [challenge('A', nine(20)), challenge('B', nine(10))];
    const tight = atRoom(pair, 'coordinator', countCost(1));
    expect(tight.base.short_ids).toEqual([10, 20]);
    expect(primitiveFields(tight.out.view)).toEqual({ 20: 'count' });
    // 由基準往下搜尋第一個多壓短一列，以及第一個折疊的上限。
    const search = (from: number, step: number, stop: (base: ReturnType<typeof project>) => boolean) => {
      for (let cap = from; cap > 1_000; cap -= step) { const base = project(bareChallenges(pair), 'coordinator', cap); if (stop(base)) return { cap, base, out: project(pair, 'coordinator', cap) }; }
      throw new Error('no such cap');
    };
    const pressed = search(tight.cap, 5, base => base.short_ids.length > 2), folded = search(pressed.cap, 20, base => base.coverage.collapsed.length > 0);
    expect(pressed.base.short_ids).toEqual([10, 20, 21]);
    expect(folded.base.coverage.collapsed).toEqual(['A']);
    for (const { out, base, cap } of [tight, pressed, folded]) expectBaseline(out, base, cap, `cap ${cap}`);
  });

  it('任何上限下移除新欄位後都等於基準；一次清洗的失敗決策兩邊共用', () => {
    const ids = (from: number, n: number, note: (i: number) => Note) => Array.from({ length: n }, (_, i) => row(from + i, i + 1, note(i)));
    const invalidated = [row(60, 20, { slot: 'refuted', status: undefined, text: 'r'.repeat(250), scope: 's'.repeat(150), premises: [] }), row(61, 21, { slot: 'facts', status: undefined, text: 'f', invalidates: [60] })];
    const pair = (field: boolean) => [
      challenge('A', ids(1, 12, i => ({ text: 't'.repeat(i * 20 + 1), ...(field && i % 2 ? { missing_primitives: ['x'.repeat(40), 'y'] } : {}) }))),
      challenge('B', [...ids(30, 12, i => ({ slot: 'questions', text: 'q', ...(i === 5 ? { text: field ? 'q' : BOOM } : {}), ...(field ? { missing_primitives: [i === 5 ? BOOM : 'z'] } : {}) })), ...invalidated])];
    const clean = (t: string) => { if (t === BOOM) throw new Error(LEAK); return t; };
    const seen = { all: 0, partial: 0, none: 0 }, total = 6 + 11;
    for (const role of CHALLENGE_VIEWS) for (let cap = 2_000; cap <= 9_000; cap += 250) {
      const out = project(pair(true), role, cap, clean), base = project(pair(false), role, cap, clean);
      expect(out.coverage.failed_ids).toEqual([35]);
      expect(out.included_ids).not.toContain(35);
      expectBaseline(out, base, cap, `${role} ${cap}`);
      const n = Object.keys(primitiveFields(out.view)).length;
      seen[n === total ? 'all' : n > 0 ? 'partial' : 'none']++;
    }
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(0);
  });

  describe('同一份 Critic 輸入：修訂史、失效區、可折疊題目與原語競爭', () => {
    const input = (): CoordinatorChallenge[] => ['A', 'B'].map((id, c) => {
      const from = c * 100;
      return challenge(id, [
        row(from + 1, 1, { text: 'old '.repeat(40) }), row(from + 2, 2, { text: 'new '.repeat(40), supersedes: from + 1, missing_primitives: long(2) }),
        ...Array.from({ length: 4 }, (_, i) => row(from + 3 + i, 3 + i, { slot: 'questions', text: 'q'.repeat(150), missing_primitives: long(i) })),
        row(from + 10, 10, { slot: 'refuted', status: undefined, text: 'r'.repeat(250), scope: 's'.repeat(150), premises: [] }),
        row(from + 11, 11, { slot: 'facts', status: undefined, text: 'f'.repeat(100), invalidates: [from + 10] }),
      ]);
    });
    /** 上限由大到小掃描；現行流程先縮減失效區、再跨題折疊，兩種狀態不會在同一上限出現。 */
    const search = (accept: (base: ReturnType<typeof project>, out: ReturnType<typeof project>) => boolean) => {
      const start = atRoom(input(), 'recovery-critic', 400).cap;
      for (let cap = start; cap > 1_500; cap -= 10) {
        const base = project(bareChallenges(input()), 'recovery-critic', cap), out = project(input(), 'recovery-critic', cap);
        if (accept(base, out)) return { cap, base, out };
      }
      throw new Error('no such cap');
    };

    it('上限 A：失效區與修訂史仍在且沒有折疊，原語只用剩餘空間', () => {
      const { cap, base, out } = search((b, o) => !b.coverage.collapsed.length && b.list.every(c => c.invalidated_refutations?.length && c.direction_revisions?.length)
        && Object.values(primitiveFields(o.view)).includes('count'));
      expectBaseline(out, base, cap);
      expect(out.list.map(c => [c.invalidated_refutations, c.direction_revisions])).toEqual(base.list.map(c => [c.invalidated_refutations, c.direction_revisions]));
      expect(Object.keys(primitiveFields(out.view)).length).toBeGreaterThan(0);
    });

    it('修訂史先於原語：空間只夠修訂史時，修訂史完整保留而原語不出現', () => {
      const { out, base, cap } = atRoom(input(), 'recovery-critic', 0);
      expect(base.list.map(c => c.direction_revisions.map((r: any) => [r.id, r.truncated]))).toEqual([[[1, undefined]], [[101, undefined]]]);
      expectBaseline(out, base, cap);
      expect(primitiveFields(out.view)).toEqual({});
    });

    it('上限 B：較舊的題目已折疊，折疊與省略清單不變，折疊題目不帶新欄位', () => {
      const { cap, base, out } = search((b, o) => b.coverage.collapsed.length > 0 && Object.keys(primitiveFields(o.view)).length > 0);
      expect(base.coverage.collapsed).toEqual(['A']);
      expectBaseline(out, base, cap);
      expect(out.list[0]).toEqual({ challenge: 'A', collapsed: true, active: base.list[0].active });
      expect(Object.keys(primitiveFields(out.view)).every(id => Number(id) > 100)).toBe(true);
    });
  });

  it('真短缺：300 條 open hypotheses 的短缺與省略清單不因新欄位改變', () => {
    const rows = rowsOf(300, one), bare = withoutField(rows);
    for (const [out, base] of [...CHALLENGE_VIEWS.map(role => [single(rows, role), single(bare, role)] as const), [solverView(rows), solverView(bare)] as const]) {
      expect(out.capacity_shortfall).toBe(true);
      expect(out.coverage.protected_omitted_ids.length).toBeGreaterThan(0);
      expectBaseline(out, base, base.coverage.max_chars);
    }
  });

  it('Engineer：候選列即使存有新欄位，任何剩餘空間下輸出都與基準相同', () => {
    const rows = [1, 2].map(id => row(id, id, { slot: 'candidate', status: 'proposed', text: 'c'.repeat(100), missing_primitives: ['ISOLATED'] }));
    const view = (input: WorkbookRow[], fill: number) => {
      const out = workbookView(input, 'engineer', { goal: { challenge: 'X', materials: [], submission: null }, candidate_host: { packages: ['p'.repeat(fill)], completions: [] } });
      return { ...out, max: (out.view.coverage as any).max_chars as number };
    };
    const empty = view(withoutField(rows), 0);
    for (const room of [-1_000, 0, 1, bodyCost(['ISOLATED']), 1_000]) {
      const fill = empty.max - empty.chars - room, base = view(withoutField(rows), fill), out = view(rows, fill);
      if (room >= 0) expect(empty.max - base.chars).toBe(room);
      expect(out).toEqual(base);
      expect(JSON.stringify(out.view)).not.toMatch(/ISOLATED|missing_primitives/);
    }
  });

  it('清洗後才計長：項目變長、合併後以清洗結果的長度與筆數為準', () => {
    const rows = [row(1, 1, { missing_primitives: ['S1', 'S2', 'keep'] })], clean = masking('S1', 'S2'), items = ['<redacted>', 'keep'];
    for (const role of CHALLENGE_VIEWS) for (const [room, expected] of [
      [bodyCost(items), { missing_primitives: items }], [bodyCost(items) - 1, { missing_primitives_count: 2 }], [countCost(2) - 1, {}],
    ] as const) {
      const { out, base, cap } = atRoom([challenge('X', rows)], role, room, clean);
      expectBaseline(out, base, cap, `${role} ${room}`);
      const entry = out.list[0].slots.hypotheses[0];
      expect(Object.fromEntries(Object.entries(entry).filter(([k]) => PRIMITIVE_KEYS.has(k)))).toEqual(expected);
    }
  });

  it('附加時不修改輸入，也不改寫 __proto__、已存在的 #2 與深層巢狀的宿主欄位', () => {
    const freeze = <T>(value: T): T => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); } return value; };
    const nested = JSON.parse('{"a":'.repeat(200) + '1' + '}'.repeat(200));
    const odd = JSON.parse('{"__proto__":{"polluted":true},"x":1,"x#2":2}');
    const items = ['__proto__', 'x', 'x#2'], rows = freeze([row(1, 1, { missing_primitives: items }), row(2, 2)]);
    const host = freeze({ ...HOST, channels: { odd, nested } });
    for (const role of CHALLENGE_VIEWS) {
      const { out, base, cap } = atRoom([{ id: '__proto__', rows, host }], role, 1_000);
      expectBaseline(out, base, cap, role);
      const [first, second] = out.list[0].slots.hypotheses;
      expect(first.missing_primitives).toEqual(items);
      expect(Object.getPrototypeOf(first)).toBe(Object.prototype);
      expect([first.polluted, out.list[0].polluted]).toEqual([undefined, undefined]);
      expect(second).toEqual(base.list[0].slots.hypotheses[1]);
      expect(JSON.stringify(out.list[0].channels)).toBe(JSON.stringify({ odd, nested }));
    }
    const { out, base, cap } = solverAtRoom(rows, 1_000);
    expectBaseline(out, base, cap);
    expect(out.slots.hypotheses![0].missing_primitives).toEqual(items);
  });

  it('delta：欄位因壓力消失會進 upserted；同筆數只改底層文字不會；套用後等於 full', () => {
    // 由輸出搜尋「全部放入」與「部分放入」的邊界；兩邊都不丟列。
    const view = (n: number) => single(rowsOf(n, one), 'coordinator'), placed = (n: number) => Object.keys(primitiveFields(view(n).view)).length;
    let n = 9;
    while (placed(n + 1) === n + 1) n++;
    // 剩餘分鐘同時改變，位數相同所以不影響容量。
    const roomy = view(n).view as any, tight = coordinatorView([challenge('X', rowsOf(n + 1, one))], 29, identity).view as any;
    expect([roomy.remaining_min, tight.remaining_min]).toEqual([30, 29]);
    expect([roomy.coverage.omitted_ids, tight.coverage.omitted_ids]).toEqual([[], []]);
    expect(placed(n + 1)).toBeGreaterThan(0);
    const delta = coordinatorDelta(tight, coordinatorBase(tight, digest), coordinatorBase(roomy, digest))!;
    expect(counted(roomy.challenges[0].slots.hypotheses)).toContain(1);
    expect(delta.upserted.find((e: any) => e.id === 1)).toEqual({ challenge: 'X', slot: 'hypotheses', id: 1, role: 'domain-solver', status: 'open', evidence_refs: [] });
    expect(rebuildCoordinator(roomy, delta)).toEqual(tight);

    // 欄位出現、換成筆數、消失：每一步該列都進 upserted。
    const items = ['a'.repeat(40), 'b'], steps = [0, bodyCost(items), countCost(2), 0].map(room => atRoom([challenge('X', [row(1, 1, { missing_primitives: items })])], 'coordinator', room).out.view as any);
    expect(steps.map(v => primitiveFields(v)[1])).toEqual([undefined, 'body', 'count', undefined]);
    for (const [before, after] of steps.slice(1).map((v, i) => [steps[i], v])) {
      const step = coordinatorDelta(after, coordinatorBase(after, digest), coordinatorBase(before, digest))!;
      expect(step.upserted.map(e => e.id)).toEqual([1]);
      expect(rebuildCoordinator(before, step)).toEqual(after);
    }

    const swap = (text: string) => solverView(rowsOf(9, id => ({ text: `t${id}`, ...(id === 1 || id === 9 ? { missing_primitives: [text] } : {}) }))).view as any;
    const [before, after] = [swap('need a'), swap('need b')];
    expect(workbookDelta(after, workbookBase(after, digest), workbookBase(before, digest))!.upserted.map((e: any) => e.id)).toEqual([9]);
    // 完整列壓成短列、以及取代後清掉原欄位。
    const [oldRow, newRow] = [row(1, 1, { text: 'a', missing_primitives: ['x'] }), row(2, 2, { text: 'b', supersedes: 1 })];
    const [first, second] = [solverView([oldRow]).view as any, solverView([oldRow, newRow]).view as any];
    const replaced = workbookDelta(second, workbookBase(second, digest), workbookBase(first, digest))!;
    expect(replaced).toMatchObject({ removed: [1], upserted: [{ id: 2 }] });
    expect(JSON.stringify(replaced)).not.toContain('missing_primitives');
  });

  it('隔離：禁止槽位、Engineer、修訂史、結案問題、失效區與派發引用都不帶正文或筆數', () => {
    const field = { missing_primitives: ['ISOLATED'] };
    const rows = [row(1, 1, field), row(2, 2, { supersedes: 1 }), row(3, 3, { slot: 'questions', status: 'answered', ...field }),
      row(4, 4, { status: 'refuted', premises: [], ...field }), row(5, 5, { slot: 'facts', status: undefined, invalidates: [4], ...field }),
      row(6, 6, { slot: 'refuted', status: undefined, premises: [], ...field }), row(7, 7, { slot: 'candidate', status: 'proposed', ...field })];
    const critic = single(rows, 'recovery-critic');
    expect(critic.list[0]).toMatchObject({ closed_questions: [{ id: 3 }], invalidated_refutations: [{ id: 4 }], direction_revisions: [{ id: 1 }] });
    for (const view of [critic.view, single(rows, 'coordinator').view, ...(['domain-solver', 'recon', 'static-analyst', 'engineer'] as const).map(r => solverView(rows, undefined, r).view)])
      expect(JSON.stringify(view)).not.toMatch(/ISOLATED|missing_primitives/);
    for (const role of ['domain-solver', 'coordinator', 'recovery-critic', 'engineer', 'static-analyst', 'recon'] as const) {
      const refs = buildDispatchReferences({ role, challenge: 'X', focusIds: [1, 2, 3, 4], rows, clean: identity });
      expect(JSON.stringify(refs) ?? '').not.toMatch(/ISOLATED|missing_primitives/);
    }
    const { store } = createWorkbookFixture(temp);
    expect(JSON.stringify(retrievalSignals(store, 'statement', [], rows))).not.toMatch(/ISOLATED|missing_primitives/);
  });
});

describe('V32 §2.5：host_facts 方向計數', () => {
  /** `direction` 整個欄位（含鍵名與分隔逗號）在 host_facts 內佔的位元組。 */
  const fieldBytes = (direction: unknown) => bytes({ a: 0, direction }) - bytes({ a: 0 });
  const counts = (f: { service: ControlService }, ids: string[], id = ids[0]!) =>
    ((internalsOf(f.service).hostFacts(ids, Date.now()) as any).challenges as any[]).find(c => c.challenge === id).direction;
  const add = (store: ExperienceStore, slot: WorkbookSlot, missing?: unknown, id = 'X', over: Note = {}) =>
    rawEntry(store, id, { slot, status: 'open', text: 'synthetic', ...(missing === undefined ? {} : { missing_primitives: missing }), ...over });

  it('為 0 時省略；四種單題大小；與缺 test／prediction 計數互不影響', () => {
    const sizes = [[false, false, 100], [true, false, 144], [false, true, 143], [true, true, 187]] as const;
    for (const [hypotheses, questions, size] of sizes) {
      const f = createWorkbookFixture(temp);
      add(f.store, 'hypotheses', hypotheses ? ['x'] : undefined, 'X', { test: 't', prediction: 'p' });
      add(f.store, 'questions', questions ? ['x'] : undefined);
      const direction = counts(f, ['X']);
      expect(direction).toEqual({ open_hypotheses: 1, open_questions: 1, open_hypotheses_missing_test_or_prediction: 0,
        ...(hypotheses ? { open_hypotheses_with_missing_primitives: 1 } : {}), ...(questions ? { open_questions_with_missing_primitives: 1 } : {}) });
      expect(fieldBytes(direction)).toBe(size);
    }
  });

  it('在視圖裁切前計數；已結案、被取代、非適用槽位與無效歷史值都不計；非 ASCII 題號以 UTF-8 計', () => {
    const f = createWorkbookFixture(temp), id = '題目甲';
    for (let i = 0; i < 12; i++) add(f.store, 'hypotheses', ['x'], id, i ? {} : { status: undefined });
    expect(counts(f, [id])).toMatchObject({ open_hypotheses: 12, open_hypotheses_with_missing_primitives: 12 });
    const old = add(f.store, 'questions', ['x'], id);
    add(f.store, 'questions', undefined, id, { supersedes: old });
    for (const status of ['answered', 'dropped']) add(f.store, 'questions', ['x'], id, { status });
    for (const status of ['supported', 'refuted']) add(f.store, 'hypotheses', ['x'], id, { status, premises: [] });
    for (const slot of ['facts', 'refuted', 'candidate'] as const) add(f.store, slot, ['x'], id, { status: undefined });
    for (const bad of [[], ' ', [' '], [1]]) add(f.store, 'hypotheses', bad, id);
    const direction = counts(f, [id]);
    expect(direction).toMatchObject({ open_hypotheses: 16, open_questions: 1, open_hypotheses_with_missing_primitives: 12 });
    expect(direction).not.toHaveProperty('open_questions_with_missing_primitives');
    expect(bytes(internalsOf(f.service).hostFacts([id], Date.now()))).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
  });

  it('1,024 B：新鍵放不下時由尾端整塊略去；再放不下就退回既有基準；工作簿關閉時不計略去', () => {
    const f = createWorkbookFixture(temp);
    const block = (ids: string[]) => internalsOf(f.service).hostFacts(ids, Date.now()) as any;
    const options = internalsOf(f.service).options as { context?: unknown; challenges?: unknown };
    let dropped = 0, reverted = 0, both = 0;
    for (let pad = 0; pad < 600; pad += 6) {
      const ids = ['A', 'B', `C${'x'.repeat(pad)}`];
      for (const id of ids) if (!f.store.allRecords('A', id).length) { add(f.store, 'hypotheses', ['x'], id); add(f.store, 'questions', ['x'], id); }
      // 題目必須屬於本 run 才有 channels，才測得到「已有 omitted.channels」的情形。
      options.challenges = sharedChallenges(f.root, ids);
      const out = block(ids), shown = out.challenges.filter((c: any) => c.direction).length;
      expect(bytes(out)).toBeLessThanOrEqual(HOST_FACTS_MAX_BYTES);
      expect(out.challenges.slice(0, shown).every((c: any) => fieldBytes(c.direction) === 187)).toBe(true);
      options.context = { workbook: false };
      expect(block(ids).omitted ?? {}).not.toHaveProperty('direction');
      options.context = undefined;
      if (out.omitted?.direction) { dropped++; if (out.omitted.channels) both++; expect(out.omitted.direction).toBe(out.challenges.length - shown); } else if (shown === 0) reverted++;
    }
    expect(Math.min(dropped, reverted, both)).toBeGreaterThan(0);
  });

  it.each(['root', 'critic'])('%s：可見計數 0→1→2→0 才推送 host_facts，審計只記題數與位元組', async session => {
    const f = fixture();
    const ids = [add(f.store, 'hypotheses'), add(f.store, 'hypotheses')];
    let visible = (await prepareContext(f.service, session, { placement: 'chat.message', messageID: 'm0' })).version, n = 0;
    const step = async () => { const out = await prepareContext(f.service, session, { placement: 'chat.message', messageID: `m${++n}`, visibleVersion: visible }); visible = out.version; return parseContext(out.text); };
    for (const [patches, expected] of [[[['x'], undefined], 1], [[['x'], ['y']], 2], [[undefined, undefined], undefined]] as const) {
      ids.forEach((id, i) => setNote(f.store, id, { missing_primitives: patches[i] }));
      const payload = await step();
      expect(payload.mode).toBe('delta');
      expect(payload.host_facts.challenges[0].direction.open_hypotheses_with_missing_primitives).toBe(expected);
    }
    // 只改正文：計數不變就沒有 host_facts。
    setNote(f.store, ids[0]!, { missing_primitives: ['x'] }); await step();
    setNote(f.store, ids[0]!, { missing_primitives: ['changed'] });
    expect(await step()).not.toHaveProperty('host_facts');
  });

  it.each([['root', 'coordinator'], ['critic', 'recovery-critic']])('%s：被上限略去的尾題計數改變時 delta 不送 host_facts，full 仍帶整塊', async (session, role) => {
    const root = temp.tempDir('host-facts-'), ids = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(24));
    const store = storeIn(temp, root), service = createStubService(root, { experienceStore: store, expiresAt: Date.now() + 30 * 60_000 + 30_000,
      budget: { maxModelCalls: 5, maxObservableTokens: 100 }, challenges: sharedChallenges(materialsIn(root), ids) });
    service.bindRoot('root');
    if (role === 'recovery-critic') bindSession(service, 'critic', role);
    const rows = ids.map(id => add(store, 'hypotheses', undefined, id));
    const first = await prepareContext(service, session, { placement: 'chat.message', messageID: 'm1' }), facts = parseContext(first.text).host_facts;
    expect(facts.omitted.direction).toBeGreaterThan(0);
    expect(facts.challenges.at(-1)).not.toHaveProperty('direction');
    setNote(store, rows.at(-1)!, { missing_primitives: ['x'] });
    const next = parseContext((await prepareContext(service, session, { placement: 'chat.message', messageID: 'm2', visibleVersion: first.version })).text);
    expect(next).toMatchObject({ mode: 'delta', workbook: { upserted: [{ id: rows.at(-1), missing_primitives: ['x'] }] } });
    expect(next).not.toHaveProperty('host_facts');
    expect(parseContext((await prepareContext(service, session, { placement: 'compacting' })).text).host_facts).toEqual(facts);
    const audited = service.audit.filter(r => r.op === 'context.presented').map(r => (r.detail as any).host_facts).filter(Boolean);
    expect(audited.length).toBeGreaterThan(0); // 空集合會讓下一行的逐項檢查恆真。
    for (const summary of audited) expect(Object.keys(summary).every(k => ['challenges', 'bytes', 'omitted'].includes(k))).toBe(true);
    expect(activeEntries(store.workbookRecords('A', ids.at(-1)!))[0]!.missing_primitives).toEqual(['x']);
  });
});

type Entry = [op: string, detail: Record<string, unknown>, over?: Partial<AuditRecord>];
const auditOf = (entries: Entry[]): AuditRecord[] => entries.map(([op, detail, over], i) =>
  ({ seq: i + 1, t: i, at: 1_900_000_000_000 + i, sessionID: 's1', op, allow: true, role: 'domain-solver', challengeId: 'X', detail, ...over }));
const stagnationOf = (audit: readonly AuditRecord[], limit?: number) => progressDigest(audit, { runId: 'A', ...(limit === undefined ? {} : { limit }) }).stagnation as StagnationSignal[];
const markdownOf = (audit: readonly AuditRecord[]) => renderProgressMarkdown(projectAudit(audit, 'A'), { status: 'completed', model: 'fake/model',
  budget: { maxModelCalls: 1, maxObservableTokens: 1 }, usage: { availability: 'reported', observableTokens: 0, lowerBound: false } });

describe('V32 §2.6：方向停滯訊號', () => {
  let calls = 0;
  const settled = (tool: string, result: string, detail: Record<string, unknown> = {}, over: Partial<AuditRecord> = {}): Entry =>
    ['tool.settled', { callID: `c${++calls}`, tool, result, outcomeFingerprint: 'ab12', ...detail }, over];
  const http = (result = 'completed', over = {}) => settled('http.request', result, {}, over);
  const batch = (result = 'completed') => settled('http.batch', result);
  const job = (result = 'exited', detail: Record<string, unknown> = { exitCode: 0 }, over = {}) => settled('job.run', result, detail, over);
  const closure: Entry = ['solver.closure', { challengeId: 'X', trigger: 'turn_model_calls' }];
  const entry = (slot: string, detail: Record<string, unknown> = {}, over: Partial<AuditRecord> = {}): Entry => ['workbook.entry', { challenge: 'X', slot, id: ++calls, sequence: calls, ...detail }, over];
  const signals = (entries: Entry[]) => stagnation(projectAudit(auditOf(entries), 'A'));
  const direction = (entries: Entry[]) => { const [s] = signals([...entries, closure]); return [s!.callsSinceLastHypothesis, s!.hypothesisWritten]; };
  const line = (entries: Entry[]) => markdownOf(auditOf(entries)).split('\n').find(l => l.startsWith('- `X`: ') && !l.includes('最後事件'));

  it('寫入前也累加：HTTP 完成或逾時、job 結束或逾時，沒有 HTTP 歷史與非零退出同樣計入', () => {
    expect(direction([job(), job('exited', { exitCode: 9 }), job('timed_out', {})])).toEqual([3, false]);
    expect(direction([http(), http('timeout'), batch(), batch('timeout'), job()])).toEqual([5, false]);
    const bare = { outcomeFingerprint: undefined };
    expect(direction([settled('http.request', 'completed', bare), settled('job.run', 'exited', bare)])).toEqual([2, false]);
    // 遲到的終態依事件各計一次。
    const lost = job('cleanup_unknown', {}, { allow: false });
    expect(direction([lost, job(), lost, job('timed_out', {})])).toEqual([2, false]);
  });

  it('不計：連線失敗、取消、啟動失敗、失敗結果、其他工具、denied 與 unknown', () => {
    const none = [...['connection_refused', 'connection_reset', 'cancelled', 'failed'].map(r => http(r)), ...['failed_to_start', 'cancelled', 'cleanup_unknown', 'failed'].map(r => job(r, {})),
      settled('job.wait', 'exited'), settled('workspace.write', 'completed'), http('completed', { allow: false }), job('exited', {}, { allow: false, reason: 'cleanup_unknown' })];
    expect(direction(none)).toEqual([0, false]);
  });

  it('hypotheses 任一狀態或 supersedes 都歸零並標記已寫入', () => {
    for (const detail of [{ status: 'open' }, { status: 'supported' }, { status: 'refuted' }, {}, { status: 'open', supersedes: 1 }]) {
      expect(direction([http(), job(), entry('hypotheses', detail)])).toEqual([0, true]);
      expect(direction([entry('hypotheses', detail), http(), batch()])).toEqual([2, true]);
    }
  });

  it('不歸零：其他槽位、產物、note、closure、被拒寫入與偽造的 Critic 條目；Critic 條目的既有規則不變', () => {
    const written = [entry('hypotheses'), http(), job()];
    const forged = entry('hypotheses', {}, { role: 'recovery-critic' });
    for (const other of [entry('facts'), entry('refuted', { supersedes: 1 }), entry('questions'), entry('candidate'), closure, forged, entry('hypotheses', {}, { allow: false }),
      ['artifact.published', { ref: 'r', sha256: 'f'.repeat(64) }] as Entry, ['progress.note', { challenge: 'X', stage: 'solve', route: 'continue', summary: 's' }] as Entry]) expect(direction([...written, other])).toEqual([2, true]);
    expect(direction([http(), forged])).toEqual([1, false]);
    expect(signals([http(), http(), forged])[0]).toMatchObject({ toolsSinceWorkbookChange: 0, callsSinceLastHypothesis: 2 });
  });

  it('批次與無指紋呼叫不單獨成列；各題獨立且不改既有列序', () => {
    expect(signals([batch(), entry('hypotheses')])).toEqual([]);
    const y = { challengeId: 'Y' };
    expect(signals([settled('http.batch', 'completed'), http('completed', y), entry('hypotheses', {}, y), job()]).map(s => [s.challenge, s.callsSinceLastHypothesis, s.hypothesisWritten])).toEqual([['Y', 0, true], ['X', 2, false]]);
  });

  it('progress.md：兩個分支都附文案；寫過但 0 次仍保留，從未寫也沒有呼叫才省略', () => {
    const NEVER = (n: number) => `；尚未寫入 hypotheses（已完成或逾時的 HTTP／job 呼叫共 ${n} 次）`, SINCE = (n: number) => `；距上次 hypotheses 寫入以來，完成或逾時的 HTTP／job 呼叫共 ${n} 次`;
    expect(line([job()])!.endsWith(NEVER(1))).toBe(true);
    expect(line([job(), entry('hypotheses')])!.endsWith(SINCE(0))).toBe(true);
    const bare = '- `X`: 無工具結果指紋；自上次 Critic／候選後觸發探索 closure 1 次';
    expect(line([closure])).toBe(bare);
    expect(line([entry('hypotheses'), closure])).toBe(bare + SINCE(0));
    expect(line([entry('hypotheses'), batch(), closure])).toBe(`${bare}；距上次 HTTP 呼叫完成或逾時以來，結束或逾時的 job.run 共 0 次${SINCE(1)}`);
  });

  it('唯讀：20 次合格呼叫後讀取統計不改 audit、closure 或停止狀態；progress.read 小 limit 不截短', async () => {
    const f = createWorkbookFixture(temp), { call } = createToolCaller(f.service);
    for (let i = 0; i < 20; i++) internalsOf(f.service).record('solver-a', ...(([op, detail]) => [op, true, undefined, detail] as const)(i % 2 ? http() : job()));
    const before = JSON.stringify(f.service.audit);
    expect(stagnationOf(f.service.audit, 1)).toEqual([expect.objectContaining({ challenge: 'X', callsSinceLastHypothesis: 20, hypothesisWritten: false })]);
    expect(JSON.stringify(f.service.audit)).toBe(before);
    const reply = await call('root', 'progress.read', { limit: 1 });
    expect(reply.recent).toHaveLength(1);
    expect(reply.stagnation).toEqual([expect.objectContaining({ callsSinceLastHypothesis: 20, hypothesisWritten: false })]);
    expect(f.service.audit.filter(r => /^solver\.(closure|checkpoint)|^stop_/.test(r.op))).toEqual([]);
    expect(f.service.stopReason).toBeUndefined();
    expect([...internalsOf(f.service).executions.values()].every(e => e.state === 'running')).toBe(true);
    // 真實寫入經同一條審計路徑歸零。
    await f.note('solver-a', { slot: 'hypotheses', status: 'open', text: 'synthetic' });
    expect(stagnationOf(f.service.audit)[0]).toMatchObject({ callsSinceLastHypothesis: 0, hypothesisWritten: true });
  });

  it('既有 opt-in 停滯門檻照常觸發，與新統計無關', async () => {
    const root = temp.tempDir('opt-in-'), service = createStubService(root, { experienceStore: storeIn(temp, root), expiresAt: Date.now() + 30 * 60_000,
      budget: { maxModelCalls: 50, maxObservableTokens: 1000, maxToolJobs: 5, solverStagnationThreshold: 2 }, challenges: sharedChallenges(materialsIn(root)) });
    temp.register(() => service.stopAll('cleanup'));
    service.bindRoot('root');
    bindWorking(service, 'sx', 'domain-solver', 'X', Date.now() + 30 * 60_000);
    const { call } = createToolCaller(service), closures = () => service.audit.filter(r => r.op === 'solver.closure');
    await call('sx', 'workspace.write', { path: 'work/a.js', content: 'process.stdout.write("same")' });
    await call('sx', 'job.run', { argv: [process.execPath, 'a.js'] });
    progressDigest(service.audit, { runId: 'A' });
    expect(closures()).toEqual([]);
    await call('sx', 'job.run', { argv: [process.execPath, 'a.js'] });
    expect(closures()).toEqual([expect.objectContaining({ detail: expect.objectContaining({ trigger: 'stagnation' }) })]);
    expect(stagnationOf(service.audit)[0]).toMatchObject({ callsSinceLastHypothesis: 2, hypothesisWritten: false, closuresSinceReview: 1 });
  });
});

describe('V32 §2.7：審計白名單', () => {
  const facts = (detail: Record<string, unknown>) => projectAudit(auditOf([['workbook.entry', { challenge: 'X', id: 1, sequence: 1, text: 'kept', ...detail }]]), 'A')[0]!.facts as Record<string, unknown>;

  it('只在 hypotheses／questions 放行 1..4 的整數；正文鍵一律丟棄而 text 保留', () => {
    for (const slot of ['hypotheses', 'questions']) {
      for (const n of [1, 2, 3, 4]) expect(facts({ slot, missing_primitives_count: n }).missing_primitives_count).toBe(n);
      for (const bad of [0, -1, 5, 1.5, NaN, Infinity, true, false, '2', null, ['a']]) expect(facts({ slot, missing_primitives_count: bad })).toEqual(facts({ slot }));
    }
    for (const slot of ['facts', 'refuted', 'candidate', undefined]) expect(facts({ slot, missing_primitives_count: 2 })).toEqual(facts({ slot }));
    const leaked = facts({ slot: 'hypotheses', missing_primitives: ['BODY_MARK'], missing_primitives_count: 1 });
    expect(leaked).toMatchObject({ text: 'kept', missing_primitives_count: 1 });
    expect(JSON.stringify(leaked)).not.toContain('BODY_MARK');
  });

  it('真實寫入：progressDigest 與 progress.read 只見筆數，不見正文', async () => {
    const f = createWorkbookFixture(temp), { call } = createToolCaller(f.service);
    await f.note('solver-a', { ...OPEN_QUESTION, missing_primitives: ['BODY_MARK one', 'BODY_MARK two'] });
    for (const out of [progressDigest(f.service.audit, { runId: 'A' }), await call('root', 'progress.read', { limit: 20 })]) {
      expect(JSON.stringify(out)).toContain('"missing_primitives_count":2');
      expect(JSON.stringify(out)).not.toContain('BODY_MARK');
    }
    expect(JSON.stringify(f.service.audit) + markdownOf(f.service.audit)).not.toContain('BODY_MARK');
  });
});
