import { describe, expect, it } from 'vitest';
import { coordinatorBase, coordinatorDelta, coordinatorView, type CoordinatorChallenge, type DirectionRevision } from '../../apps/launcher/src/workbook.js';
import type { WorkbookRow } from '../../apps/launcher/src/experience-store.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { applyViewDelta } from './helpers/view-delta.js';
import { coordinatorView as projectCoordinator, createWorkbookFixture, rawEntry, workbookSection, WORKBOOK_RUN_SECRET, WORKBOOK_SECRET } from './helpers/workbook-fixtures.js';

// V25 §3.2：Coordinator／Recovery Critic 的有界方向修訂史。全為合成列，不需要模型、容器或網路。
const temp = useTempCleanup();
type Role = 'coordinator' | 'recovery-critic';
const ROLES: readonly Role[] = ['coordinator', 'recovery-critic'];
type Note = NonNullable<WorkbookRow['note_json']>;
const HOST: CoordinatorChallenge['host'] = { submission: null, packages: [], completions: [], executions: {} };

const row = (id: number, sequence: number, slot: string, note: Note = {}, over: Partial<WorkbookRow> = {}): WorkbookRow =>
  ({ id, sequence, kind: 'decision', role: 'domain-solver', updated_at: 1000, note_json: { slot, text: `text ${id}`, evidence_refs: [], related_ids: [], ...note }, ...over });
const challenge = (id: string, rows: WorkbookRow[]): CoordinatorChallenge => ({ id, rows, host: HOST });
interface Header { challenge: string; collapsed?: boolean; direction_revisions?: DirectionRevision[]; direction_revisions_omitted?: number }
const project = (challenges: CoordinatorChallenge[], role: Role, cap?: number, clean = (t: string) => t) => {
  const out = coordinatorView(challenges, 30, clean, cap, role);
  return { ...out, headers: out.view.challenges as Header[] };
};
const single = (rows: WorkbookRow[], role: Role, clean?: (t: string) => string) => project([challenge('X', rows)], role, undefined, clean).headers[0]!;
const ids = (header: Header) => (header.direction_revisions ?? []).map(r => r.id);
/** 移除兩個新鍵後的序列化結果；必須等於同輸入的基準。 */
const stripped = (view: object) => {
  const copy = structuredClone(view) as { challenges: Header[] };
  for (const c of copy.challenges) { delete c.direction_revisions; delete c.direction_revisions_omitted; }
  return JSON.stringify(copy);
};
/** 獨立得到的基準：被取代的列本來就不進現行視圖，拿掉它們只會讓修訂史消失（缺端），其餘位元組不變。 */
const baseline = (challenges: CoordinatorChallenge[], role: Role, cap?: number) => project(challenges.map(c => {
  const gone = new Set(c.rows.map(r => r.note_json?.supersedes));
  return { ...c, rows: c.rows.filter(r => !gone.has(r.id)) };
}), role, cap);

describe('V25 §3.2：哪些列進入方向修訂史', () => {
  it.each(ROLES)('%s：沒有被取代的方向時兩個鍵都省略；facts／refuted／candidate 永不列入', role => {
    const marker = 'neutral-candidate-body';
    const rows = [row(1, 1, 'questions'), row(2, 2, 'hypotheses', { status: 'open' }),
      row(3, 3, 'facts'), row(4, 4, 'facts', { supersedes: 3 }), row(5, 5, 'refuted'), row(6, 6, 'refuted', { supersedes: 5 }),
      row(7, 7, 'candidate', { text: marker }), row(8, 8, 'candidate', { text: marker, supersedes: 7 }),
      row(9, 9, 'refuted'), row(10, 10, 'facts', { invalidates: [9] })];
    const out = project([challenge('X', rows)], role);
    expect(out.headers[0]).not.toHaveProperty('direction_revisions');
    expect(out.headers[0]).not.toHaveProperty('direction_revisions_omitted');
    expect(JSON.stringify(out.view)).not.toContain(marker);
  });

  it('修訂鏈指向直接取代者；假設被 refuted 取代仍列入；role 缺省為 recon，status 只在字串時出現', () => {
    const rows = [row(1, 1, 'hypotheses', { status: 'open' }, { role: null }), row(2, 2, 'hypotheses', { status: 'supported', supersedes: 1 }), row(3, 3, 'refuted', { supersedes: 2 }),
      row(4, 4, 'questions'), row(5, 5, 'questions', { supersedes: 4 })];
    for (const role of ROLES) {
      const out = project([challenge('X', [...rows].reverse())], role);
      expect(out.headers[0]!.direction_revisions).toEqual([
        { id: 1, slot: 'hypotheses', role: 'recon', status: 'open', text: 'text 1', superseded_by: 2 },
        { id: 2, slot: 'hypotheses', role: 'domain-solver', status: 'supported', text: 'text 2', superseded_by: 3 },
        { id: 4, slot: 'questions', role: 'domain-solver', text: 'text 4', superseded_by: 5 }]);
      expect(out.headers[0]).not.toHaveProperty('direction_revisions_omitted');
      expect(out.included_ids).toEqual([3, 5]); // 歷史 id 不混進現行槽位的 id 清單。
      expect(out.view.coverage.full_ids).toEqual([3, 5]);
    }
  });

  it('open→answered→reopened：Coordinator 看不到帶結案理由的舊列，Critic 保留', () => {
    const rows = [row(1, 1, 'questions', { status: 'open' }), row(2, 2, 'questions', { status: 'answered', text: 'closing reason', supersedes: 1 }), row(3, 3, 'questions', { status: 'open', supersedes: 2 }),
      row(4, 4, 'questions', { status: 'dropped', text: 'closing reason' }), row(5, 5, 'questions', { status: 'open', supersedes: 4 })];
    const coordinator = single(rows, 'coordinator');
    expect(ids(coordinator)).toEqual([1]);
    expect(JSON.stringify(coordinator)).not.toContain('closing reason');
    expect(ids(single(rows, 'recovery-critic'))).toEqual([1, 2, 4]);
  });

  it.each<[string, WorkbookRow[], number[]]>([
    ['自指', [row(1, 1, 'questions', { supersedes: 1 })], []],
    ['指向未來 id', [row(1, 1, 'questions', { supersedes: 2 }), row(2, 2, 'questions')], []],
    ['id 較大但 sequence 較早', [row(9, 1, 'questions'), row(2, 2, 'questions', { supersedes: 9 })], []],
    ['缺舊列', [row(2, 2, 'questions', { supersedes: 1 })], []],
    ['取代列不是合法條目', [row(1, 1, 'questions'), row(2, 2, 'nonsense', { supersedes: 1 })], []],
    ['取代列不是 decision', [row(1, 1, 'questions'), row(2, 2, 'questions', { supersedes: 1 }, { kind: 'handoff' })], []],
    ['非法 id', [row(0, 1, 'questions'), row(2, 2, 'questions', { supersedes: 0 })], []],
    ['非法 sequence', [row(1, Number.NaN, 'questions'), row(2, 2, 'questions', { supersedes: 1 })], []],
    ['槽位不相容', [row(1, 1, 'questions'), row(2, 2, 'facts', { supersedes: 1 }), row(3, 3, 'questions'), row(4, 4, 'refuted', { supersedes: 3 })], []],
    ['缺正文', [row(1, 1, 'questions', { text: undefined }), row(2, 2, 'questions', { supersedes: 1 })], []],
    ['同一舊列的兩條邊只取第一條', [row(1, 1, 'questions'), row(2, 2, 'questions', { supersedes: 1 }), row(3, 3, 'questions', { supersedes: 1 })], [1]],
    ['取代列的 id 重複且後者改指別處', [row(1, 1, 'questions'), row(2, 2, 'questions'), row(3, 3, 'questions', { supersedes: 1 }), row(3, 4, 'questions', { supersedes: 2 })], [2]],
    ['舊列的 id 重複且後者跨到別的槽位', [row(1, 1, 'questions'), row(1, 2, 'facts'), row(3, 3, 'questions', { supersedes: 1 })], []],
    ['舊列的 id 在取代之後又出現', [row(1, 1, 'questions'), row(2, 2, 'questions', { supersedes: 1 }), row(1, 3, 'questions')], []],
  ])('關係不一致就略過：%s', (_name, rows, expected) => {
    for (const role of ROLES) {
      const out = project([challenge('X', rows)], role);
      expect(ids(out.headers[0]!)).toEqual(expected);
      expect(out.view.coverage.failed_ids).toEqual([]);
    }
  });

  it('關係不跨題', () => {
    const headers = project([challenge('X', [row(1, 1, 'questions'), row(2, 2, 'questions')]), challenge('Y', [row(3, 1, 'questions', { supersedes: 1 })])], 'recovery-critic').headers;
    expect(headers.map(ids)).toEqual([[], []]);
  });
});

describe('V25 §3.2：上限、裁切與清洗', () => {
  it('只留最新 8 筆（依取代列的順序），其餘計數；輸入亂序不影響', () => {
    // 舊列 1..10 由 20 往回取代，所以最舊的修訂是 id 10。
    const rows = Array.from({ length: 10 }, (_, i) => [row(i + 1, i + 1, 'questions'), row(20 - i, 20 - i, 'questions', { supersedes: i + 1 })]).flat();
    for (const role of ROLES) {
      const header = single(rows, role);
      expect(ids(header)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
      expect(header.direction_revisions_omitted).toBe(2);
    }
  });

  it.each<[Role, number]>([['coordinator', 120], ['recovery-critic', 200]])('%s 以 %i 個 code point 裁切，初裁不標 truncated', (role, line) => {
    for (const unit of ['😀', '"', '\\', '\n']) {
      const rows = [row(1, 1, 'questions', { text: unit.repeat(line) }), row(2, 2, 'questions', { text: unit.repeat(line + 1), supersedes: 1 }), row(3, 3, 'questions', { supersedes: 2 })];
      const out = project([challenge('X', rows)], role), [exact, cut] = out.headers[0]!.direction_revisions!;
      expect(exact!.text).toBe(unit.repeat(line));
      expect(cut!.text).toBe(`${unit.repeat(line - 1)}…`);
      expect(cut).not.toHaveProperty('truncated');
      expect(out.view.coverage.truncated_ids).toEqual([]);
    }
  });

  it('先清洗再裁切；清洗拋錯的列直接略過，不改變 coverage', () => {
    const rows = [row(1, 1, 'questions', { text: `${'a'.repeat(118)}NEUTRALWORD` }), row(2, 2, 'questions', { text: 'BROKEN', supersedes: 1 }), row(3, 3, 'questions', { supersedes: 2 })];
    const clean = (text: string) => { if (text === 'BROKEN') throw new Error('synthetic'); return text.replaceAll('NEUTRALWORD', '#'); };
    for (const role of ROLES) {
      const out = project([challenge('X', rows)], role, undefined, clean);
      expect(out.headers[0]!.direction_revisions).toEqual([expect.objectContaining({ id: 1, text: `${'a'.repeat(118)}#` })]);
      expect(stripped(out.view)).toBe(JSON.stringify(baseline([challenge('X', rows)], role).view));
    }
  });

  it('宿主投影：歷史正文同樣套用 store 與本 run 的遮蔽', async () => {
    const f = createWorkbookFixture(temp);
    const old = rawEntry(f.store, 'X', { slot: 'questions', text: `asked ${WORKBOOK_SECRET} and ${WORKBOOK_RUN_SECRET}`, status: 'open' });
    rawEntry(f.store, 'X', { slot: 'questions', text: 'asked again', status: 'open', supersedes: old });
    const { projection, payload } = await projectCoordinator(f.service);
    expect(ids(workbookSection(payload, 'X'))).toEqual([old]);
    expect(projection.text).not.toContain(WORKBOOK_SECRET);
    expect(projection.text).not.toContain(WORKBOOK_RUN_SECRET);
  });
});

describe('V25 §3.2：空間壓力只用基準剩下的空間', () => {
  /** X 的取代列 id 較大但 sequence 較小，Y 相反：跨題只有比 id 才得到正確的最舊者。 */
  const pair = (length = 118) => [
    challenge('X', [row(1, 1, 'questions', { text: 'x'.repeat(length) }), row(2, 2, 'questions', { text: 'x'.repeat(length) }), row(21, 3, 'questions', { supersedes: 1 }), row(23, 4, 'questions', { supersedes: 2 })]),
    challenge('Y', [row(3, 51, 'questions', { text: 'y'.repeat(length) }), row(4, 52, 'questions', { text: 'y'.repeat(length) }), row(20, 53, 'questions', { supersedes: 3 }), row(22, 54, 'questions', { supersedes: 4 })])];

  it.each(ROLES)('%s：逐步收緊時依序縮短、移除最舊、移除計數、退回基準', role => {
    const challenges = pair(), full = project(challenges, role), floor = baseline(challenges, role).chars;
    expect(full.headers.map(ids)).toEqual([[1, 2], [3, 4]]); // 有餘裕時確實給出完整歷史。
    const states: string[] = [];
    for (let cap = full.chars; cap >= floor; cap--) {
      const out = project(challenges, role, cap), all = out.headers.flatMap(h => h.direction_revisions ?? []).sort((a, b) => a.superseded_by - b.superseded_by);
      expect(out.chars).toBeLessThanOrEqual(cap);
      expect(out.chars).toBe(JSON.stringify(out.view).length);
      expect(stripped(out.view)).toBe(JSON.stringify(baseline(challenges, role, cap).view));
      const state = `${all.map(r => `${r.id}${r.truncated ? 't' : ''}`).join(',')}|${out.headers.map(h => h.direction_revisions_omitted ?? 0).join(',')}`;
      if (states.at(-1) !== state) states.push(state);
    }
    expect(states).toEqual(['3,1,4,2|0,0', '3t,1,4,2|0,0', '3t,1t,4,2|0,0', '3t,1t,4t,2|0,0', '3t,1t,4t,2t|0,0', '1t,4t,2t|0,1', '4t,2t|1,1', '2t|1,2', '|2,2', '|0,0']);
  });

  it('再縮短會壓成單行；正文沒有變動就不標 truncated', () => {
    const challenges = [challenge('X', [row(1, 1, 'questions', { text: 'short' }), row(2, 2, 'questions', { text: `${'l'.repeat(60)}\r\n\u2028${'l'.repeat(50)}`, supersedes: 1 }), row(3, 3, 'questions', { supersedes: 2 })])];
    const full = project(challenges, 'coordinator');
    expect(project(challenges, 'coordinator', full.chars - 1).headers[0]!.direction_revisions).toEqual([
      { id: 1, slot: 'questions', role: 'domain-solver', text: 'short', superseded_by: 2 },
      { id: 2, slot: 'questions', role: 'domain-solver', text: `${'l'.repeat(79)}…`, superseded_by: 3, truncated: true }]);
  });

  it.each(ROLES)('%s：基準恰滿或自身超限時原樣回傳', role => {
    const challenges = pair(), exact = baseline(challenges, role).chars;
    for (const cap of [exact, 0]) expect(JSON.stringify(project(challenges, role, cap).view)).toBe(JSON.stringify(baseline(challenges, role, cap).view));
    expect(project(challenges, role, 0).capacity_shortfall).toBe(true);
  });

  /** 長的開放方向、互相取代的方向與失效的否證同時存在。 */
  const dense = (id: string, start: number, updated: number) => {
    const rows: WorkbookRow[] = [];
    const add = (slot: string, note: Note = {}) => { rows.push(row(start + rows.length, rows.length + 1, slot, { text: `${slot} `.padEnd(280, id), ...note }, { updated_at: updated })); return start + rows.length - 1; };
    for (let i = 0; i < 12; i++) { const old = add('questions', { status: 'open' }); add('questions', { status: 'open', supersedes: old }); }
    for (let i = 0; i < 10; i++) { const refuted = add('refuted', { scope: 's'.repeat(100) }); add('facts', { invalidates: [refuted] }); }
    for (let i = 0; i < 6; i++) add('hypotheses', { status: 'open' });
    return challenge(id, rows);
  };
  it.each(ROLES)('%s：多題折疊、短缺與 invalidated_refutations 並存時，移除新鍵後與基準逐位元組相同', role => {
    const challenges = [dense('X', 1, 1000), dense('Y', 101, 2000), dense('Z', 201, 3000)];
    const seen = { collapsed: false, shortfall: false, history: false, invalidated: false };
    for (const cap of [undefined, 40_000, 30_000, 20_000, 16_000, 10_000, 6_000, 4_000, 3_000, 2_000]) {
      const out = project(challenges, role, cap), base = baseline(challenges, role, cap);
      expect(stripped(out.view)).toBe(JSON.stringify(base.view));
      expect([out.included_ids, out.short_ids, out.capacity_shortfall]).toEqual([base.included_ids, base.short_ids, base.capacity_shortfall]);
      for (const h of out.headers) if (h.collapsed) { seen.collapsed = true; expect(Object.keys(h)).toEqual(['challenge', 'collapsed', 'active']); }
      seen.shortfall ||= out.capacity_shortfall === true;
      seen.history ||= out.headers.some(h => ids(h).length > 0);
      seen.invalidated ||= JSON.stringify(out.view).includes('"invalidated_refutations":');
    }
    expect(seen).toEqual({ collapsed: true, shortfall: true, history: true, invalidated: role === 'recovery-critic' });
  });

  it('delta 重建等價：新增、只剩計數、計數消失、折疊再展開', () => {
    const rows = pair(), before = rows.map(c => challenge(c.id, c.rows.slice(0, 2))), full = project(rows, 'recovery-critic'), floor = baseline(rows, 'recovery-critic').chars;
    const views = [project(before, 'recovery-critic'), full, project(rows, 'recovery-critic', floor + 70), project(rows, 'recovery-critic', floor), full,
      project([dense('X', 1, 1000), dense('Y', 101, 2000)], 'recovery-critic', 6_000), project([dense('X', 1, 1000), dense('Y', 101, 2000)], 'recovery-critic', 60_000)];
    expect(views[2]!.headers.map(h => [ids(h).length, h.direction_revisions_omitted])).toEqual([[0, 2], [0, 2]]);
    expect(views[5]!.headers.map(h => h.collapsed)).toEqual([true, undefined]);
    const hash = (v: unknown) => JSON.stringify(v);
    const sorted = (list: any[]) => list.map(c => c.slots ? { ...c, slots: Object.fromEntries(Object.entries<any[]>(c.slots).map(([k, l]) => [k, [...l].sort((a, b) => a.id - b.id)])) } : c);
    for (let i = 1; i < views.length; i++) {
      const from = views[i - 1]!.view, to = views[i]!.view;
      const delta = coordinatorDelta(to, coordinatorBase(to, hash), coordinatorBase(from, hash));
      expect(delta).not.toBeNull();
      expect(sorted(applyViewDelta(from, delta))).toEqual(sorted(to.challenges));
    }
  });
});
