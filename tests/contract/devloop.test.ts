import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { acceptanceDigest, attribute, canonical, digestOf, keepsEveryLine, sha256, specDigest, type AcceptanceEntry } from '../../scripts/devloop/digest.js';
import { fallbackProblems, gate, intersects, ledgerRewrites, type Facts } from '../../scripts/devloop/gate.js';
import type { Ancestry } from '../../scripts/devloop/git.js';
import { execute, metrics, parseArgs } from '../../scripts/devloop/main.js';
import { loadPolicy } from '../../scripts/devloop/policy.js';
import { EDGES, lockOf, openBlockers, Signal, State, WorkRecord, type Audit, type Call } from '../../scripts/devloop/record.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// V29 §6.1：工作包紀錄、摘要、gate 與命令列。需要 Git 的案例都在臨時倉庫；標題、呼叫與路徑全是合成值。
const HERE = dirname(fileURLToPath(import.meta.url)), REPO = resolve(HERE, '../..'), FIXTURES = join(HERE, 'helpers/devloop-fixtures');
const temp = useTempCleanup();
const policy = loadPolicy();
const NOW = new Date('2026-12-28T00:00:00Z');

// ---------- 合成紀錄 ----------

const h = sha256;
type Marks = Record<string, string>;
/** 案例檔中的 `<名稱>` 換成該名稱的 SHA-256，或測試指定的實際值。 */
function part(name: string, marks: Marks = {}): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8').replace(/"<([a-z0-9-]+)>"/g, (_, key: string) => JSON.stringify(marks[key] ?? (key === 'commit' ? h(key).slice(0, 40) : h(key)))));
}
const LAYERS = { initial: ['initial'], brief: ['initial', 'brief'], full: ['initial', 'full'], blocked: ['initial', 'full', 'blocked'], accepted: ['initial', 'full', 'accepted'], observe: ['initial', 'observe'] } as const;
type Case = keyof typeof LAYERS;
/** 每一層整欄取代前一層，不是合併修補：null 在這裡是值。 */
function record(name: Case, marks: Marks = {}): WorkRecord {
  const layers = LAYERS[name], merge = (m: Marks) => Object.assign({}, ...layers.map(layer => part(layer, m))) as WorkRecord;
  const scope = merge(marks).scope;
  return merge({ ...(scope ? { scope: digestOf(scope) } : {}), ...marks });
}
type Edit<T = WorkRecord> = (value: T) => void;
const edited = (name: Case, edit: Edit): WorkRecord => { const value = record(name); edit(value); return value; };
const codesOf = (value: unknown): string[] => { const parsed = WorkRecord.safeParse(value); return parsed.success ? [] : parsed.error.issues.map(issue => issue.message); };
const at = (minute: number) => `2026-12-26T00:${String(minute).padStart(2, '0')}:00Z`;
const moved = (r: WorkRecord, minute: number, ...states: State[]) => { for (const to of states) { r.history.push({ at: at(minute), from: r.state, to, reason: '合成' }); r.state = to; } };
const SPEC = h('spec'), POLICY = h('policy');

type Authorization = WorkRecord['authorizations'][number];
const authorization = (r: WorkRecord, kind: Authorization['kind'], over: Partial<Omit<Authorization, 'binds'>> & { binds?: Partial<Authorization['binds']> } = {}): Authorization => ({
  id: 1, kind, at: at(6), grantedBy: 'user', evidence: '使用者確認', covers: kind === 'fallback' ? ['boundary'] : [], consumedAt: null,
  run: kind === 'real_run' ? { purpose: '驗證', object: '合成對象', environment: '本機', provider: 'synthetic', model: 'synthetic', tokenBudget: 1, maxRuns: 1 } : null, ...over,
  binds: { workPackage: r.id, specDigest: r.spec?.digest ?? null, scopeDigest: digestOf(r.scope), callSeq: kind === 'fallback' ? 2 : null, ...over.binds }
});

describe('devloop record: structure', () => {
  it.each(Object.keys(LAYERS) as Case[])('accepts the %s case', name => expect(codesOf(record(name))).toEqual([]));

  it.each<[string, Case, Edit, string]>([
    ['手改 state', 'initial', r => { r.state = 'READY'; }, 'state_history'],
    ['history 斷裂', 'full', r => { r.history.splice(1, 1); }, 'history_gap'],
    ['history 時間倒退', 'full', r => { r.history[2]!.at = '2026-12-25T00:00:00Z'; }, 'history_gap'],
    ['不從 SIGNAL 開始', 'full', r => { r.history = [{ at: at(0), from: null, to: 'AUDIT', reason: 'x' }]; }, 'history_start'],
    ['B 級略過審計', 'brief', r => { r.level = 'B'; }, 'audit_skipped'],
    ['沒有設計審計', 'accepted', r => { r.audits = []; }, 'need_design_audit'],
    ['沒有完成的實作', 'accepted', r => { r.calls[1]!.outcome = 'incomplete'; r.calls[1]!.outcomeEvidence = 'x'; }, 'need_implement'],
    ['沒有驗收', 'accepted', r => { r.verifications = []; }, 'need_verification'],
    ['阻塞而無理由', 'blocked', r => { r.blocked = null; }, 'blocked'],
    ['阻塞來源不符', 'blocked', r => { r.blocked!.from = 'READY'; }, 'blocked'],
    ['觀察而無計畫', 'observe', r => { r.observation = null; }, 'observation'],
    ['缺少訊號的預期', 'full', r => { r.expectations = []; }, 'need_expectation'],
    ['C 級在 AUDIT 而無規格', 'full', r => { r.level = 'C'; r.spec = null; }, 'need_scope'],
    ['方案少於三類', 'full', r => { if (r.root?.mode === 'full') r.root.options[2]!.kind = 'other'; }, 'root_options'],
    ['選了不存在的方案', 'full', r => { if (r.root?.mode === 'full') r.root.chosen = 'none'; }, 'root_chosen'],
    ['證據不足仍選方案', 'full', r => { if (r.root?.mode === 'full') r.root.class = 'insufficient_evidence'; }, 'root_no_design'],
    ['重複訊號', 'initial', r => { r.signals.push(r.signals[0]!); }, 'duplicate'],
    ['驗收前就填 landed', 'full', r => { r.landed = { commit: 'a'.repeat(40), at: at(9) }; }, 'landed_state'],
    ['從未驗收的 OBSERVE_ONLY 填 landed', 'observe', r => { r.landed = { commit: 'a'.repeat(40), at: at(30) }; }, 'landed_state'],
    ['從未驗收的 EXTERNAL_GAP 填 landed', 'observe', r => { r.history.at(-1)!.to = 'EXTERNAL_GAP'; r.state = 'EXTERNAL_GAP'; r.observation = null; r.landed = { commit: 'a'.repeat(40), at: at(30) }; }, 'landed_state'],
    ['從未驗收的 CLOSED_NO_CHANGE 填 landed', 'initial', r => { moved(r, 1, 'TRIAGE', 'CLOSED_NO_CHANGE'); r.landed = { commit: 'a'.repeat(40), at: at(30) }; }, 'landed_state'],
    ['驗收後退回設計再改為觀察，仍帶 landed', 'accepted', r => { moved(r, 20, 'BLOCKED_USER', 'DESIGN', 'ROOT_REVIEW', 'OBSERVE_ONLY'); r.observation = { question: 'x', metric: 'x', reopenWhen: 'x' }; r.landed = { commit: 'a'.repeat(40), at: at(30) }; }, 'landed_state'],
    ['landed 早於驗收', 'accepted', r => { r.landed = { commit: 'a'.repeat(40), at: at(7) }; }, 'landed_before_accepted'],
    ['pending 帶結束時間', 'accepted', r => { Object.assign(r.calls[1]!, { outcome: 'pending' }); }, 'call_pending'],
    ['非 pending 缺 workspace.after', 'accepted', r => { r.calls[1]!.workspace.after = null; }, 'call_pending'],
    ['拒絕而無理由', 'blocked', r => { r.calls[1]!.outcomeEvidence = null; }, 'call_evidence'],
    ['結束早於開始', 'accepted', r => { r.calls[1]!.endedAt = at(4); }, 'call_time'],
    ['驗收結束早於開始', 'accepted', r => { r.verifications[0]!.endedAt = at(6); }, 'verification_time'],
    ['自審', 'accepted', r => { r.audits[0]!.reviewer = 'gemini-4-neon'; }, 'audit_self'],
    ['自審只差大小寫與空白', 'accepted', r => { r.audits[0]!.authors = [' GPT-6.3-Astra ']; }, 'audit_self'],
    ['設計審計帶驗收摘要', 'accepted', r => { r.audits[0]!.acceptanceDigest = h('x'); }, 'audit_phase'],
    ['呼叫編號跳號', 'accepted', r => { r.calls[1]!.seq = 3; }, 'call_seq'],
    ['審計編號重複', 'accepted', r => { r.audits.push(r.audits[0]!); }, 'id_order'],
    ['審計指向不存在的呼叫', 'accepted', r => { r.audits[0]!.callSeq = 9; }, 'ref_call'],
    ['審計指向實作呼叫', 'accepted', r => { r.audits[0]!.callSeq = 2; }, 'ref_call'],
    ['驗收指向審計呼叫', 'accepted', r => { r.verifications[0]!.implementSeq = 1; }, 'ref_call'],
    ['回退指向審計呼叫', 'accepted', r => { Object.assign(r.calls[1]!, { fallbackOf: 1, priorOutcomeDisclosed: true }); }, 'ref_call'],
    ['回退未註明前次結果', 'accepted', r => { r.calls[1]!.fallbackOf = 1; }, 'call_fallback'],
  ])('rejects %s', (_label, name, edit, code) => expect(codesOf(edited(name, edit))).toContain(code));

  it.each<[string, Case, (r: any) => void]>([
    ['未知欄位', 'initial', r => { r.extra = 1; }],
    ['巢狀未知欄位', 'full', r => { r.scope.facts.extra = 'no'; }],
    ['unavailable 帶計數', 'accepted', r => { r.calls[0].usage.input = 0; }],
    ['時間帶小數秒', 'accepted', r => { r.calls[1].endedAt = '2026-12-26T00:06:00.5Z'; }],
    ['時間帶時區位移', 'accepted', r => { r.calls[1].endedAt = '2026-12-26T00:06:00+08:00'; }],
    ['notChecked 為空', 'accepted', r => { r.audits[0].notChecked = []; }],
    ['非法編號', 'initial', r => { r.id = 'WP-1'; }],
    ['方案少於三個', 'full', r => { r.root.options.pop(); }],
    ...['.', './**', '/**', 'apps/', 'apps//**', 'apps//x', './x', '../x', 'a/../x', '/etc/x', '**', 'apps/*.ts', 'apps\\x'].map((path): [string, Case, (r: any) => void] => [`路徑 ${path}`, 'full', r => { r.scope.write = [path]; }]),
  ])('rejects %s', (_label, name, edit) => expect(codesOf(edited(name, edit))).not.toEqual([]));

  it('accepts exact files and dir/** patterns', () => {
    expect(codesOf(edited('full', r => { r.scope!.write = ['apps/launcher/**', 'docs/a b.md', '..x/y']; }))).toEqual([]);
  });

  describe('authorizations', () => {
    const withAuth = (kind: Authorization['kind'], over: Parameters<typeof authorization>[2] = {}) => edited('blocked', r => { r.authorizations = [authorization(r, kind, over)]; });
    it.each(['boundary_change', 'fallback', 'real_run'] as const)('accepts %s', kind => expect(codesOf(withAuth(kind))).toEqual([]));
    it.each<[string, Authorization['kind'], Parameters<typeof authorization>[2], string]>([
      ['boundary_change 帶 covers', 'boundary_change', { covers: ['boundary'] }, 'authorization_fallback'],
      ['boundary_change 帶 callSeq', 'boundary_change', { binds: { callSeq: 2 } }, 'authorization_fallback'],
      ['real_run 帶 covers', 'real_run', { covers: ['settings'] }, 'authorization_fallback'],
      ['real_run 帶 callSeq', 'real_run', { binds: { callSeq: 2 } }, 'authorization_fallback'],
      ['real_run 缺內容', 'real_run', { run: null }, 'authorization_run'],
      ['fallback 缺 covers', 'fallback', { covers: [] }, 'authorization_fallback'],
      ['fallback 重複 covers', 'fallback', { covers: ['boundary', 'boundary'] }, 'authorization_fallback'],
      ['fallback 缺 callSeq', 'fallback', { binds: { callSeq: null } }, 'authorization_fallback'],
      ['先消耗後授權', 'fallback', { consumedAt: at(1) }, 'authorization_time'],
      ['指向不存在的呼叫', 'fallback', { binds: { callSeq: 9 } }, 'ref_call'],
      ['指向審計呼叫', 'fallback', { binds: { callSeq: 1 } }, 'ref_call'],
      ['綁定其他工作包', 'fallback', { binds: { workPackage: 'WP-20261226-02' } }, 'authorization_target'],
    ])('rejects %s', (_label, kind, over, code) => expect(codesOf(withAuth(kind, over))).toContain(code));
    it('rejects id 0 and callSeq 0', () => {
      expect(codesOf(withAuth('fallback', { id: 0 }))).not.toEqual([]);
      expect(codesOf(withAuth('fallback', { binds: { callSeq: 0 } }))).not.toEqual([]);
    });
  });
});

// ---------- 轉移 ----------

describe('devloop record: transitions', () => {
  /** 只看轉移本身；其餘條件由各自的案例檢查。 */
  const edgeRefused = (from: State, to: State, blockedFrom: State = 'DESIGN') => {
    const r = record('initial');
    r.history.push(...(from === 'BLOCKED_USER' ? [{ at: at(1), from: blockedFrom, to: from, reason: 'x' }] : []), { at: at(2), from, to, reason: 'x' });
    // 前段是不合法的捷徑，會在第一個問題停下；所以直接檢查最後一步的定義。
    const previous = r.history.at(-2)!;
    const back = from === 'BLOCKED_USER' && to === previous.from;
    const block = to === 'BLOCKED_USER' && from !== 'BLOCKED_USER' && EDGES[from].length > 0;
    return !(back || block || EDGES[from].includes(to));
  };

  it('the edge table is exactly the state diagram', () => {
    const listed = (from: State) => State.options.filter(to => !edgeRefused(from, to));
    expect(Object.fromEntries(State.options.map(from => [from, listed(from)]))).toEqual({
      SIGNAL: ['TRIAGE', 'BLOCKED_USER'], TRIAGE: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE', 'BLOCKED_USER'],
      ROOT_REVIEW: ['DESIGN', 'OBSERVE_ONLY', 'EXTERNAL_GAP', 'CLOSED_NO_CHANGE', 'BLOCKED_USER'], DESIGN: ['ROOT_REVIEW', 'AUDIT', 'READY', 'BLOCKED_USER'],
      AUDIT: ['DESIGN', 'READY', 'BLOCKED_USER'], READY: ['DESIGN', 'IMPLEMENT', 'BLOCKED_USER'], IMPLEMENT: ['DESIGN', 'VERIFY', 'BLOCKED_USER'],
      VERIFY: ['DESIGN', 'IMPLEMENT', 'POST_AUDIT', 'ACCEPTED_OFFLINE', 'BLOCKED_USER'], POST_AUDIT: ['DESIGN', 'IMPLEMENT', 'ACCEPTED_OFFLINE', 'BLOCKED_USER'],
      ACCEPTED_OFFLINE: ['VERIFY', 'AWAITING_EXPOSURE', 'BLOCKED_USER'], AWAITING_EXPOSURE: ['EXPOSED', 'BLOCKED_USER'], EXPOSED: ['AWAITING_EXPOSURE', 'CONFIRMED', 'RECURRED', 'BLOCKED_USER'],
      CONFIRMED: [], RECURRED: [], OBSERVE_ONLY: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE', 'BLOCKED_USER'], EXTERNAL_GAP: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE', 'BLOCKED_USER'],
      CLOSED_NO_CHANGE: [], BLOCKED_USER: ['DESIGN', 'CLOSED_NO_CHANGE'],
    });
  });

  it.each<[string, Case, State[]]>([
    ['ACCEPTED_OFFLINE 直接到 CONFIRMED', 'accepted', ['CONFIRMED']], ['略過 TRIAGE', 'initial', ['ROOT_REVIEW']],
    ['阻塞後跳到非原狀態', 'full', ['BLOCKED_USER', 'READY']], ['阻塞中再次阻塞', 'full', ['BLOCKED_USER', 'BLOCKED_USER']],
    ['終點之後繼續', 'initial', ['TRIAGE', 'CLOSED_NO_CHANGE', 'BLOCKED_USER']],
  ])('the schema refuses %s', (_label, name, states) => expect(codesOf(edited(name, r => moved(r, 20, ...states)))).toContain('history_edge'));

  it('a blocked package returns to where it was, or to DESIGN', () => {
    for (const to of ['AUDIT', 'DESIGN'] as const) expect(codesOf(edited('full', r => moved(r, 20, 'BLOCKED_USER', to))), to).toEqual([]);
  });

  it('C goes DESIGN→READY without a spec; with a spec it can also pass through AUDIT', () => {
    const viaAudit = edited('brief', r => { r.history.pop(); r.state = 'DESIGN'; r.spec = { path: 'docs/superpowers/specs/example.md', digest: SPEC }; moved(r, 3, 'AUDIT'); });
    expect(codesOf(viaAudit)).toEqual([]);
  });

  it('landed is required for the exposure period, forbids going back, and not_applicable never awaits exposure', () => {
    const landed = { commit: 'a'.repeat(40), at: at(9) };
    expect(codesOf(edited('accepted', r => { r.landed = landed; moved(r, 10, 'AWAITING_EXPOSURE'); }))).toEqual([]);
    expect(codesOf(edited('accepted', r => moved(r, 10, 'AWAITING_EXPOSURE')))).toContain('need_landed');
    expect(codesOf(edited('accepted', r => { r.landed = landed; r.exposure = { mode: 'not_applicable', reason: '工具' }; moved(r, 10, 'AWAITING_EXPOSURE'); }))).toContain('need_landed');
    for (const back of [['VERIFY'], ['VERIFY', 'DESIGN']] as State[][]) expect(codesOf(edited('accepted', r => { r.landed = landed; moved(r, 10, ...back); }))).toContain('landed_state');
  });

  it('a tooling package without expectations may enter AUDIT', () => {
    expect(codesOf(edited('full', r => { r.exposure = { mode: 'not_applicable', reason: '工具' }; r.expectations = []; }))).toEqual([]);
  });
});

// ---------- 審計累計 ----------

const finding = (disposition: Audit['findings'][number]['disposition'], over: Partial<Audit['findings'][number]> = {}): Audit['findings'][number] =>
  ({ id: 'B1', severity: 'blocker', ref: 'scope', claim: '合成', disposition, reason: ['rejected', 'deferred'].includes(disposition) ? '理由' : null, ...over });
const audits = (r: WorkRecord, ...list: Array<Partial<Audit>>) => { r.audits = list.map((over, i) => ({ ...r.audits[0]!, id: i + 1, ...over })); };

describe('devloop record: blockers accumulate over audits', () => {
  it.each<[string, Array<Partial<Audit>>, string[]]>([
    ['同編號標為 fixed', [{ findings: [finding('open')] }, { confirms: 1, findings: [finding('fixed')] }], []],
    ['附理由的 rejected', [{ findings: [finding('open')] }, { confirms: 1, findings: [finding('rejected')] }], []],
    ['只調低嚴重度', [{ findings: [finding('open')] }, { confirms: 1, findings: [finding('open', { severity: 'note' })] }], ['B1']],
    ['全新審計交回空清單', [{ findings: [finding('open')] }, { findings: [] }], ['B1']],
    ['deferred', [{ findings: [finding('deferred')] }], ['B1']],
    ['fixed 之後重開', [{ findings: [finding('fixed')] }, { findings: [finding('open')] }], ['B1']],
  ])('%s', (_label, list, open) => expect(openBlockers(edited('accepted', r => audits(r, ...list)).audits, 'design')).toEqual(open));

  it.each<[string, Array<Partial<Audit>>, string]>([
    ['漏列原 blocker', [{ findings: [finding('open')] }, { confirms: 1 }], 'audit_confirm_cover'],
    ['確認不存在的審計', [{}, { confirms: 7 }], 'audit_confirms'], ['確認自己', [{ confirms: 1 }], 'audit_confirms'],
    ['由不同審計者確認', [{}, { confirms: 1, reviewer: 'other' }], 'audit_confirms'],
    ['rejected 沒有理由', [{ findings: [finding('rejected', { reason: null })] }], 'audit_reason'],
  ])('the schema refuses: %s', (_label, list, code) => expect(codesOf(edited('accepted', r => audits(r, ...list)))).toContain(code));
});

// ---------- 帳本與再現鎖 ----------

type Event = Signal['events'][number];
type Effect = Extract<Event, { type: 'patch' }>['effect'];
const SIG = 'SIG-synthetic-gap', WP1 = 'WP-20261226-01', WP2 = 'WP-20261226-02';
const patch = (key: string, order: number, effect: Effect = 'adds_visibility', workPackage: string | null = null): Event => ({ type: 'patch', key, order, at: '2026-12-24', workPackage, commits: [], effect, summary: '合成' });
const run = (productCommit = 'a'.repeat(40)) => ({ date: '2026-12-25', productCommit, ordinal: 1, configDigest: null, source: 'control-audit.json' as const, fields: ['op'] });
const exposure = (key: string, order: number, patchKeys: string[], eligible: number, recurred: number, commit?: string): Event => ({ type: 'exposure', key, order, at: '2026-12-25', patchKeys, eligible, recurred, runs: eligible ? [run(commit)] : [] });
const review = (key: string, order: number, workPackage: string, refs: string[]): Event => ({ type: 'review', key, order, at: '2026-12-25', workPackage, class: 'design_direction', newEvidence: { text: '合成', refs } });
const signal = (...events: Event[]): Signal => ({ schema: 1, id: SIG, title: '合成', definition: { signal: '合成', denominator: '合成' }, events });
const V1 = patch('V1/a', 10), V2 = patch('V2/b', 20);

describe('devloop signals: ledger and recurrence lock', () => {
  it.each<[string, Event[], boolean, string[]]>([
    ['一次可見性修補', [V1], false, ['V1/a']],
    ['兩次未確認', [V1, V2], true, ['V1/a', 'V2/b']],
    ['none 不計', [V1, patch('V2/b', 20, 'none')], false, ['V1/a']],
    ['changes_default 之後', [V1, V2, patch('V3/c', 30, 'changes_default')], false, []],
    ['eligible 為 0', [V1, V2, exposure('V2/e', 30, ['V2/b'], 0, 0)], true, ['V1/a', 'V2/b']],
    ['確認只涵蓋較舊修補', [V1, V2, exposure('V2/e', 30, ['V1/a'], 2, 0)], false, ['V2/b']],
    ['確認較舊修補後仍有兩個', [V1, V2, patch('V3/c', 25), exposure('V2/e', 30, ['V1/a'], 2, 0)], true, ['V2/b', 'V3/c']],
    ['確認最新修補', [V1, V2, exposure('V2/e', 30, ['V2/b'], 2, 0)], false, []],
    ['已確認後再現', [V1, exposure('V1/e', 20, ['V1/a'], 2, 0), exposure('V1/f', 30, ['V1/a'], 2, 1)], true, []],
    ['再現後只涵蓋舊修補的確認', [V1, exposure('V1/e', 20, ['V1/a'], 1, 1), exposure('V1/f', 30, ['V1/a'], 1, 0)], true, []],
    ['再現後以新修補確認', [V1, exposure('V1/e', 20, ['V1/a'], 1, 1), patch('V3/c', 30, 'changes_default'), exposure('V3/e', 40, ['V3/c'], 1, 0)], false, []],
  ])('%s', (_label, events, locked, pendingPatches) => {
    const parsed = Signal.parse(signal(...events));
    expect(lockOf(parsed)).toMatchObject({ locked, pendingPatches });
  });

  it('a package neither locks nor unlocks itself, but counts for the next one', () => {
    const own = signal(V1, patch('V2/b', 20, 'opt_in', WP1));
    expect([lockOf(own, WP1).locked, lockOf(own, WP2).locked]).toEqual([false, true]);
    expect(lockOf(signal(V1, V2, patch('V3/c', 30, 'changes_default', WP1)), WP1).locked).toBe(true);
  });

  it.each<[string, Event[], string]>([
    ['重複回填同一修補', [V1, patch('V1/a', 20, 'opt_in', WP2)], 'event_duplicate'], ['順序倒退', [V2, V1], 'event_order'],
    ['曝露引用不存在的修補', [V1, exposure('V1/e', 20, ['V9/q'], 1, 0)], 'exposure_patch'], ['再現多於分母', [V1, exposure('V1/e', 20, ['V1/a'], 1, 2)], 'exposure_count'],
    ['有分母而無 run', [V1, { ...exposure('V1/e', 20, ['V1/a'], 1, 0), runs: [] } as Event], 'exposure_count'],
  ])('the schema refuses: %s', (_label, events, code) => {
    const parsed = Signal.safeParse(signal(...events));
    expect(parsed.success ? [] : parsed.error.issues.map(issue => issue.message)).toContain(code);
  });

  it('two patches of one commit keep separate identities', () => {
    const commits = ['b'.repeat(40)];
    expect(Signal.safeParse(signal({ ...V1, commits } as Event, { ...V2, commits } as Event)).success).toBe(true);
  });

  it('a missed event may be inserted later, but a committed one stays as it was', () => {
    expect(ledgerRewrites(SIG, [V1, V2], [V1, patch('V1/m', 15), V2])).toEqual([]);
    for (const after of [[V2], [V2, V1], [{ ...V1, summary: '改寫' } as Event, V2]]) expect(ledgerRewrites(SIG, [V1, V2], after)).toEqual([{ code: 'append_only', at: `${SIG}.events` }]);
  });
});

// ---------- gate（純函式） ----------

function facts(over: Partial<Facts> = {}, ledger: Signal = signal(V1)): Facts {
  return {
    policy, policyDigest: POLICY, specDigest: SPEC, baseAncestry: 'yes', containsLanded: () => 'yes', signals: new Map([[SIG, ledger]]), committedEvents: new Map(), committed: null, others: [],
    workspace: { acceptance: h('tree-1'), own: ['apps/launcher/src/workbook.ts'], baselineChanged: [], testsReduced: [] }, ...over
  };
}
/** 結構必須先通過：gate 只處理有效紀錄，案例若本身無效就沒有測到 gate。 */
function check(r: WorkRecord, f: Facts = facts(), entering = true): string[] {
  expect(codesOf(r), '案例本身不是有效紀錄').toEqual([]);
  return gate(r, f, entering).map(problem => problem.at === undefined ? problem.code : `${problem.code}:${problem.at}`);
}
/** 依需要把驗收完成的案例退回較早的狀態；history 只保留到該狀態。 */
function until(state: State, edit: Edit = () => {}): WorkRecord {
  return edited('accepted', r => {
    r.history = r.history.slice(0, r.history.findIndex(x => x.to === state) + 1);
    r.state = state;
    edit(r);
  });
}
const call = (r: WorkRecord, over: Partial<Call>): Call => { const next = { ...structuredClone(r.calls[1]!), seq: r.calls.length + 1, startedAt: at(6), endedAt: at(7), ...over }; r.calls.push(next); return next; };
const auditCall = (r: WorkRecord, over: Partial<Call> = {}): Call => { const next = { ...structuredClone(r.calls[0]!), seq: r.calls.length + 1, startedAt: at(6), endedAt: at(7), ...over }; r.calls.push(next); return next; };

describe('devloop gate: development period', () => {
  it.each(['AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'ACCEPTED_OFFLINE'] as const)('the complete case may enter %s', state => expect(check(until(state))).toEqual([]));
  it('the C case may enter READY without a spec or an audit', () => {
    expect(check(record('brief'), facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [] } }))).toEqual([]);
  });

  it.each<[string, State, Edit, Partial<Facts>, string]>([
    ['範圍與禁止範圍相交', 'AUDIT', r => { r.scope!.forbidden = ['apps/**']; }, {}, 'scope_invalid:scope.write.0'],
    ['未分類的寫入範圍', 'AUDIT', r => { r.scope!.write.push('newdir/**'); }, {}, 'path_unclassified:scope.write.2'],
    ['未分類的實際改動', 'AUDIT', () => {}, { workspace: { acceptance: h('tree-1'), own: ['newdir/x'], baselineChanged: [], testsReduced: [] } }, 'path_unclassified:newdir/x'],
    ['facts 為 unknown', 'AUDIT', r => { r.scope!.facts.network = 'unknown'; }, {}, 'boundary_unknown:scope.facts.network'],
    ['讀取題目材料', 'AUDIT', r => { r.scope!.facts.challengeMaterials = 'yes'; }, {}, 'boundary_unsupported:scope.facts.challengeMaterials'],
    ['讀取憑證', 'AUDIT', r => { r.scope!.facts.credentials = 'yes'; }, {}, 'boundary_unsupported:scope.facts.credentials'],
    ['A 級事實標成 B 級', 'AUDIT', r => { r.scope!.facts.containers = 'yes'; }, {}, 'level_too_low:level'],
    ['A 級沒有授權', 'AUDIT', r => { r.level = 'A'; r.scope!.facts.network = 'yes'; }, {}, 'authorization_missing:authorizations'],
    ['A 級授權綁定其他範圍', 'AUDIT', r => { r.level = 'A'; r.scope!.facts.network = 'yes'; r.authorizations = [authorization(r, 'boundary_change', { binds: { scopeDigest: h('x') } })]; }, {}, 'authorization_missing:authorizations'],
    ['A 級規格檔不存在，授權也綁定空規格', 'AUDIT', r => { r.level = 'A'; r.scope!.facts.network = 'yes'; r.authorizations = [authorization(r, 'boundary_change', { binds: { specDigest: null } })]; }, { specDigest: null }, 'authorization_missing:authorizations'],
    ['敏感路徑沒有理由', 'AUDIT', r => { r.scope!.write.push('docker/**'); }, {}, 'sensitive_rationale:scope.boundaryRationale'],
    ['審計後實際改到敏感路徑', 'READY', () => {}, { workspace: { acceptance: h('tree-1'), own: ['AGENTS.md'], baselineChanged: [], testsReduced: [] } }, 'sensitive_rationale:scope.boundaryRationale'],
    ['規格檔已改', 'AUDIT', () => {}, { specDigest: h('spec-2') }, 'spec_changed:spec.digest'],
    ['規格檔不存在', 'AUDIT', () => {}, { specDigest: null }, 'spec_changed:spec.digest'],
    ['基準不是祖先', 'AUDIT', () => {}, { baseAncestry: 'no' }, 'base_invalid:base.commit'],
    ['查不到基準', 'AUDIT', () => {}, { baseAncestry: 'unavailable' }, 'history_unavailable:base.commit'],
    ['基準檔案又變了', 'AUDIT', () => {}, { workspace: { acceptance: h('tree-1'), own: [], baselineChanged: ['docs/other.md'], testsReduced: [] } }, 'baseline_changed:docs/other.md'],
    ['基準與範圍重疊', 'IMPLEMENT', r => { r.base!.entries[0]!.path = 'apps/launcher/src/workbook.ts'; }, {}, 'baseline_overlap:apps/launcher/src/workbook.ts'],
    ['帳本不存在', 'AUDIT', () => {}, { signals: new Map() }, `signal_missing:${SIG}`],
    ['引用帳本沒有的修補', 'AUDIT', r => { r.signals[0]!.patchKeys = ['V9/q']; }, {}, `patch_key_missing:${SIG}`],
    ['實作只是派出', 'VERIFY', r => { call(r, { outcome: 'incomplete', outcomeEvidence: 'x' }); }, {}, 'implement_incomplete:calls'],
    ['實作模型不是政策的首選', 'VERIFY', r => { r.calls[1]!.actor.model = 'claude-sonnet-5-6'; }, {}, 'implement_actor:calls.1'],
    ['實作設定不同', 'VERIFY', r => { r.calls[1]!.actor.options = { effort: 'low' }; }, {}, 'implement_actor:calls.1'],
    ['改動超出範圍', 'VERIFY', () => {}, { workspace: { acceptance: h('tree-1'), own: ['docs/x.md'], baselineChanged: [], testsReduced: [] } }, 'scope_changed:docs/x.md'],
    ['驗收失敗', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.exitCode = 1; }, {}, 'verification_invalid:exitCode'],
    ['驗收命令不同', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.command = 'npm test'; }, {}, 'verification_invalid:command'],
    ['宣稱由工具執行', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.capture = 'runner'; }, {}, 'verification_invalid:capture'],
    ['執行中修改', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.digestBefore = h('tree-0'); }, {}, 'verification_invalid:changed_while_running'],
    ['收錄後修改', 'ACCEPTED_OFFLINE', () => {}, { workspace: { acceptance: h('tree-2'), own: [], baselineChanged: [], testsReduced: [] } }, 'acceptance_stale:verifications.0'],
    ['驗收後改範圍', 'ACCEPTED_OFFLINE', r => { r.scope!.read = ['docs/**']; }, {}, 'verification_invalid:digest'],
    ['驗收後又有新的實作', 'ACCEPTED_OFFLINE', r => { call(r, {}); }, {}, 'verification_invalid:implementSeq'],
  ])('refuses: %s', (_label, state, edit, over, code) => expect(check(until(state, edit), facts(over))).toContain(code));

  it('A with a bound authorization passes AUDIT, and productMethodAssets alone stays B', () => {
    expect(check(until('AUDIT', r => { r.level = 'A'; r.scope!.facts.network = 'yes'; r.authorizations = [authorization(r, 'boundary_change')]; }))).toEqual([]);
    expect(check(until('AUDIT', r => { r.scope!.facts.productMethodAssets = 'yes'; }))).toEqual([]);
  });

  it('level C never reaches READY with B paths, mixed scopes, wide test patterns or reduced tests', () => {
    const ready = (write: string[], over: Partial<NonNullable<Facts['workspace']>> = {}) => check(edited('brief', r => { r.scope!.write = write; }), facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [], ...over } }));
    for (const write of [['apps/launcher/src/workbook.ts'], ['docs/a.md', 'scripts/x.sh'], ['tests/contract/**'], ['docs/**']]) expect(ready(write), write.join()).toContain('level_too_low:level');
    expect(ready(['docs/a.md'], { own: ['config/x.json'] })).toContain('level_too_low:level');
    expect(ready(['tests/contract/a.test.ts'], { testsReduced: ['tests/contract/a.test.ts'] })).toContain('test_removal_needs_b:tests/contract/a.test.ts');
  });

  it('asking the user is always possible, even when the invariants fail', () => {
    const r = until('IMPLEMENT', x => { x.scope!.facts.credentials = 'yes'; x.blocked = { from: 'IMPLEMENT', code: 'boundary', needs: '確認' }; moved(x, 9, 'BLOCKED_USER'); });
    expect(check(r, facts({ baseAncestry: 'no', workspace: null }))).toEqual([]);
  });
});

describe('devloop gate: audits', () => {
  const design = (code: string) => `design_audit_invalid:${code}`;
  it.each<[string, Edit, Partial<Facts>, string]>([
    ['規格在審計後改變', r => { r.spec!.digest = h('spec-2'); }, { specDigest: h('spec-2') }, design('digest')],
    ['範圍在審計後改變', r => { r.scope!.read = ['docs/**']; }, {}, design('digest')],
    ['政策在審計後改變', () => {}, { policyDigest: h('policy-2') }, design('digest')],
    ['審計者不是政策指定的模型', r => { r.audits[0]!.reviewer = 'other'; }, {}, design('reviewer')],
    ['審計呼叫由別的模型執行', r => { r.calls[0]!.actor.model = 'other'; }, {}, design('reviewer')],
    ['漏列設計者', r => { auditCall(r, { role: 'design', actor: { provider: 'x', model: 'designer-2', options: {} } }); }, {}, design('authors')],
    ['審計呼叫沒有完成', r => { Object.assign(r.calls[0]!, { outcome: 'incomplete', outcomeEvidence: 'x' }); }, {}, design('call')],
    ['審計呼叫看的是其他內容', r => { r.calls[0]!.specDigest = h('spec-0'); }, {}, design('call')],
    ['仍有 open blocker', r => audits(r, { findings: [finding('open')] }), {}, design('blocker')],
    ['deferred blocker', r => audits(r, { findings: [finding('deferred')] }), {}, design('blocker')],
    ['全新的空審計', r => audits(r, { findings: [finding('open')] }, { findings: [] }), {}, design('blocker')],
  ])('refuses READY: %s', (_label, edit, over, code) => expect(check(until('READY', edit), facts(over))).toContain(code));

  it('an open major or note does not block', () => expect(check(until('READY', r => audits(r, { findings: [finding('open', { severity: 'major' }), finding('deferred', { id: 'N1', severity: 'note' })] })))).toEqual([]));

  /** 規格由 S1 改成 S2 後，重做實作與驗收，使它們都帶 S2。 */
  const S2 = h('spec-2'), P2 = h('policy-2');
  const redone = (r: WorkRecord, digests: { specDigest?: string; policyDigest?: string }) => {
    if (digests.specDigest) r.spec!.digest = digests.specDigest;
    const seq = call(r, digests).seq;
    r.verifications.push({ ...r.verifications[0]!, id: 2, implementSeq: seq, ...digests });
  };
  it.each<[string, { specDigest?: string; policyDigest?: string }]>([['規格', { specDigest: S2 }], ['政策', { policyDigest: P2 }]])('redoing implementation and acceptance does not replace the audit after changing: %s', (_label, digests) => {
    for (const state of ['VERIFY', 'ACCEPTED_OFFLINE'] as const) expect(check(until(state, r => redone(r, digests)), facts(digests)), state).toContain(design('digest'));
  });
  const confirm = (r: WorkRecord) => { const seq = auditCall(r, { specDigest: S2 }).seq; r.audits.push({ ...r.audits[0]!, id: 2, callSeq: seq, confirms: 1, specDigest: S2 }); };
  it('a confirming audit, then implementation, then acceptance passes; the other order does not', () => {
    const f = facts({ specDigest: S2 });
    for (const state of ['VERIFY', 'ACCEPTED_OFFLINE'] as const) {
      expect(check(until(state, r => { confirm(r); redone(r, { specDigest: S2 }); }), f), state).toEqual([]);
      expect(check(until(state, r => { redone(r, { specDigest: S2 }); confirm(r); }), f), state).toContain('implement_before_audit:calls.2');
    }
  });

  describe('post-implementation audit', () => {
    const sensitive: Edit = r => {
      r.scope!.write.push('AGENTS.md'); r.scope!.boundaryRationale = '只改文字';
      const scopeDigest = digestOf(r.scope);
      for (const x of [...r.calls, ...r.audits, ...r.verifications]) x.scopeDigest = scopeDigest;
    };
    const post = (r: WorkRecord, over: Partial<Audit> = {}, callOver: Partial<Call> = {}) => {
      const c = auditCall(r, { role: 'review', startedAt: at(8), endedAt: at(8), ...callOver });
      r.audits.push({ ...r.audits[0]!, id: 2, phase: 'post_implementation', callSeq: c.seq, authors: ['gemini-4-neon', 'claude-opus-5-6'], acceptanceDigest: h('tree-1'), ...over });
    };
    const accept = (edit: Edit) => check(until('ACCEPTED_OFFLINE', r => { sensitive(r); edit(r); }));
    it('is required for sensitive paths and for A, and accepts an independent one', () => {
      expect(accept(() => {})).toEqual(['post_audit_invalid:missing']);
      expect(accept(r => post(r))).toEqual([]);
      expect(check(until('ACCEPTED_OFFLINE', r => { r.level = 'A'; r.authorizations = [authorization(r, 'boundary_change')]; }))).toEqual(['post_audit_invalid:missing']);
      expect(check(until('POST_AUDIT' as State, r => { r.history = record('accepted').history.slice(0, -1); r.state = 'VERIFY'; moved(r, 8, 'POST_AUDIT'); sensitive(r); }))).toEqual([]);
    });
    it.each<[string, Edit, string]>([
      ['沒有列出實作模型', r => post(r, { authors: ['gemini-4-neon'] }), 'authors'], ['驗收摘要不同', r => post(r, { acceptanceDigest: h('tree-0') }), 'acceptance'],
      ['審計之後又有新的實作', r => { post(r); r.verifications.push({ ...r.verifications[0]!, id: 2, implementSeq: call(r, {}).seq }); }, 'order'],
      ['仍有 blocker', r => post(r, { findings: [finding('open')] }), 'blocker'], ['審計者不符', r => post(r, { reviewer: 'other' }), 'reviewer'],
    ])('refuses: %s', (_label, edit, code) => expect(accept(edit)).toContain(`post_audit_invalid:${code}`));
    it('cannot be written by the implementing model, or carry the design phase', () => {
      expect(codesOf(until('ACCEPTED_OFFLINE', r => post(r, { reviewer: 'claude-opus-5-6' })))).toContain('audit_self');
      expect(codesOf(until('ACCEPTED_OFFLINE', r => post(r, { phase: 'design', acceptanceDigest: null })))).toContain('ref_call');
    });
  });
});

describe('devloop gate: parallel packages and flakes', () => {
  const other = (state: State, edit: Edit = () => {}) => until(state, r => { r.id = WP2; r.scope!.write = ['docs/a.md']; edit(r); });
  it('disjoint IMPLEMENT holders are fine; overlap, VERIFY and blocked holders conflict', () => {
    const enter = (state: State, x: WorkRecord) => check(until(state), facts({ others: [x] }));
    expect(enter('IMPLEMENT', other('IMPLEMENT'))).toEqual([]);
    expect(enter('IMPLEMENT', other('IMPLEMENT', r => { r.scope!.write = ['apps/**']; }))).toEqual([`scope_conflict:${WP2}`]);
    expect(enter('VERIFY', other('IMPLEMENT'))).toContain(`scope_conflict:${WP2}`);
    expect(enter('IMPLEMENT', other('VERIFY'))).toEqual([`scope_conflict:${WP2}`]);
    expect(enter('VERIFY', other('IMPLEMENT', r => { r.blocked = { from: 'IMPLEMENT', code: 'x', needs: 'x' }; moved(r, 9, 'BLOCKED_USER'); }))).toContain(`scope_conflict:${WP2}`);
    for (const x of [other('READY'), other('ACCEPTED_OFFLINE'), other('VERIFY', r => { r.base!.workspace = 'worktree'; })]) expect(enter('VERIFY', x), x.state).toEqual([]);
  });
  it('pattern intersection is by directory, not by string prefix', () => {
    for (const [a, b, hit] of [['apps/**', 'apps/x', true], ['apps/a/**', 'apps/**', true], ['apps/**', 'apps2/x', false], ['apps/a', 'apps/a', true], ['apps/a', 'apps/ab', false], ['apps/a/**', 'apps/b/**', false]] as const) {
      expect([intersects(a, b), intersects(b, a)], `${a} ${b}`).toEqual([hit, hit]);
    }
  });
  it('a flake seen in an earlier package needs an owner', () => {
    const flake = { test: 'synthetic', failures: 1, reruns: 1, workPackage: null };
    const earlier = other('ACCEPTED_OFFLINE', r => { Object.assign(r.verifications[0]!, { startedAt: at(1), flakes: [flake] }); });
    const later = other('ACCEPTED_OFFLINE', r => { Object.assign(r.verifications[0]!, { startedAt: at(20), endedAt: at(21), flakes: [flake] }); });
    const mine = (workPackage: string | null, seenIn = earlier) => check(until('ACCEPTED_OFFLINE', r => { r.verifications[0]!.flakes = [{ ...flake, workPackage }]; }), facts({ others: [seenIn] }));
    expect(mine(null, later)).toEqual([]);
    expect(mine(null)).toEqual(['flake_unowned:verifications.0.flakes.0']);
    expect(mine(WP2)).toEqual([]);
  });
});

describe('devloop gate: recurrence lock', () => {
  const locked = signal(V1, V2, review(`${WP2}/review-1`, 30, WP2, ['old-evidence']));
  const root = (over: Partial<Extract<NonNullable<WorkRecord['root']>, { mode: 'full' }>>): Edit => r => { Object.assign(r.root!, over); };
  const fresh = { newEvidence: { text: '合成', refs: ['old-evidence', 'new-evidence'] } };
  const design = (edit: Edit) => check(until('DESIGN', edit), facts({}, locked));
  it('DESIGN needs a full review with evidence no other package used, and a rationale for the same kind of patch', () => {
    expect(design(root(fresh))).toEqual([]);
    expect(design(() => {})).toEqual([`lock_new_evidence:${SIG}`]);
    expect(design(root({ newEvidence: { text: '合成', refs: ['old-evidence'] } }))).toEqual([`lock_new_evidence:${SIG}`]);
    const optIn: Edit = r => { root(fresh)(r); if (r.root?.mode === 'full') r.root.options[1]!.effect = 'opt_in'; };
    expect(design(optIn)).toEqual(['lock_rationale:root.lockRationale']);
    expect(design(r => { optIn(r); root({ lockRationale: '這次有不同證據' })(r); })).toEqual([]);
    expect(check(edited('brief', r => { r.history.pop(); r.state = 'DESIGN'; }), facts({}, locked))).toEqual(['lock_full_review:root.mode']);
  });
  it('evidence already used by the same package is not old', () => {
    expect(check(until('DESIGN', root({ newEvidence: { text: '合成', refs: ['mine'] } })), facts({}, signal(V1, V2, review(`${WP1}/review-1`, 30, WP1, ['mine']))))).toEqual([]);
  });
  it('READY needs a settled audit opinion on root.lock', () => {
    const ready = (...list: Array<Partial<Audit>>) => check(until('READY', r => { root(fresh)(r); audits(r, ...list); }), facts({}, locked));
    const opinion = (disposition: Audit['findings'][number]['disposition']) => finding(disposition, { id: 'L1', severity: 'note', ref: 'root.lock' });
    expect(ready({})).toEqual(['lock_audit_opinion:audits']);
    expect(ready({ findings: [opinion('open')] })).toEqual(['lock_audit_opinion:audits']);
    expect(ready({ findings: [opinion('fixed')] })).toEqual([]);
    expect(ready({ findings: [opinion('rejected')] }, { confirms: 1 })).toEqual([]);
    expect(ready({ findings: [opinion('fixed')] }, {})).toEqual(['lock_audit_opinion:audits']);
  });
  it.each(['IMPLEMENT', 'VERIFY', 'POST_AUDIT', 'ACCEPTED_OFFLINE'] as const)('a lock that appears after READY is checked again in %s', state => {
    const settled: Partial<Audit> = { findings: [finding('fixed', { id: 'L1', severity: 'note', ref: 'root.lock' })] };
    const at_ = (edit: Edit) => state === 'POST_AUDIT' ? until('VERIFY', r => { moved(r, 8, 'POST_AUDIT'); edit(r); }) : until(state, edit);
    const both = (edit: Edit, ledger = locked) => { const r = at_(edit), [enter, stay] = [true, false].map(entering => check(r, facts({}, ledger), entering)); expect(stay).toEqual(enter); return enter; };
    expect(both(() => {}, signal(V1))).toEqual([]);
    expect(both(() => {})).toEqual([`lock_new_evidence:${SIG}`, 'lock_audit_opinion:audits']);
    expect(both(root(fresh))).toEqual(['lock_audit_opinion:audits']);
    expect(both(r => audits(r, settled))).toEqual([`lock_new_evidence:${SIG}`]);
    expect(both(r => { root(fresh)(r); audits(r, settled); if (r.root?.mode === 'full') r.root.options[1]!.effect = 'opt_in'; })).toEqual(['lock_rationale:root.lockRationale']);
    expect(both(r => { root(fresh)(r); audits(r, settled); })).toEqual([]);
  });
  it('AUDIT checks the review but not yet the audit opinion', () => {
    expect(check(until('AUDIT'), facts({}, locked))).toEqual([`lock_new_evidence:${SIG}`]);
    expect(check(until('AUDIT', root(fresh)), facts({}, locked))).toEqual([]);
  });
  it('a locked C package has no shortcut, also when the lock appears after READY', () => {
    const f = facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [] } }, locked);
    expect(check(record('brief'), f)).toEqual(expect.arrayContaining(['lock_audit_required:history', 'design_audit_invalid:missing']));
    expect(check(edited('brief', r => { r.spec = { path: 'docs/superpowers/specs/example.md', digest: SPEC }; }), facts({ workspace: f.workspace }, locked))).toContain('lock_audit_required:history');
    expect(check(edited('brief', r => moved(r, 5, 'IMPLEMENT')), f)).toContain('lock_audit_required:history');
    expect(check(until('READY', r => { r.level = 'C'; r.scope!.write = ['docs/a.md']; }), facts({ workspace: f.workspace }, locked))).not.toContain('lock_audit_required:history');
  });
});

// ---------- 回退 ----------

describe('devloop gate: fallback F1–F11', () => {
  const FALLBACK = policy.roles.implementFallback;
  /** 首選實作中斷（呼叫 2），回退完成（呼叫 3），進入 VERIFY。 */
  function fallback(edit: Edit = () => {}): WorkRecord {
    return until('VERIFY', r => {
      Object.assign(r.calls[1]!, { outcome: 'safety_refusal', outcomeEvidence: '供應商政策拒答', termination: 'cancel_confirmed', workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } });
      call(r, { actor: structuredClone(FALLBACK), fallbackOf: 2, priorOutcomeDisclosed: true, outcome: 'completed', outcomeEvidence: null, termination: 'ended', workspace: { before: h('tree-0'), after: h('tree-1'), residue: 'kept' } });
      edit(r);
    });
  }
  const failed = (r: WorkRecord) => check(r).filter(code => code.startsWith('fallback_invalid')).map(code => code.split(':')[1]);

  it.each(['safety_refusal', 'service_failure', 'unknown'] as const)('%s with every condition met needs no authorization', outcome => {
    expect(check(fallback(r => { r.calls[1]!.outcome = outcome; }))).toEqual([]);
  });

  it.each<[string, Edit, string]>([
    ['中斷的不是首選模型', r => { r.calls[1]!.actor.options = {}; }, 'F1'], ['範圍越界不回退', r => { r.calls[1]!.outcome = 'scope_violation'; }, 'F2'],
    ['未完成不回退', r => { r.calls[1]!.outcome = 'incomplete'; }, 'F2'], ['取消未確認', r => { r.calls[1]!.termination = 'cancel_unconfirmed'; }, 'F3'],
    ['接受了模型切換', r => { r.calls[1]!.settings.switchPrompt = 'accepted'; }, 'F4'], ['設定是否改變不明', r => { r.calls[1]!.settings.globalConfigChanged = 'unknown'; }, 'F4'],
    ['有殘留', r => { r.calls[1]!.workspace.residue = 'kept'; }, 'F5'], ['聲稱乾淨但摘要不同', r => { r.calls[1]!.workspace.after = h('tree-9'); }, 'F5'],
    ['規格不同', r => { r.calls[1]!.specDigest = h('x'); }, 'F7'], ['範圍不同', r => { r.calls[1]!.scopeDigest = h('x'); }, 'F7'],
    ['政策不同', r => { r.calls[1]!.policyDigest = h('x'); }, 'F7'], ['正文不同', r => { r.calls[2]!.bodyDigest = h('x'); }, 'F7'],
    ['模型不符', r => { r.calls[2]!.actor.model = 'other'; }, 'F10'], ['provider 不符', r => { r.calls[2]!.actor.provider = 'other'; }, 'F10'], ['options 不符', r => { r.calls[2]!.actor.options = { variant: 'high' }; }, 'F10'],
    ['設計審計失效', r => audits(r, { findings: [finding('open')] }), 'F6'],
  ])('refuses: %s', (_label, edit, code) => expect(failed(fallback(edit))).toEqual([code]));

  it('one interruption allows one fallback, also when the other one is still pending', () => {
    const pending: Partial<Call> = { outcome: 'pending', endedAt: null, termination: null, workspace: { before: h('tree-0'), after: null, residue: null } };
    for (const over of [{}, pending]) {
      const r = fallback(x => { const first = x.calls.pop()!; x.calls.push({ ...structuredClone(first), ...over }, { ...first, seq: 4 }); });
      expect(failed(r)).toEqual(['F8']);
    }
  });

  it.each<[Call['outcome'], string[]]>([['service_failure', []], ['safety_refusal', ['F9']], ['scope_violation', ['F9']], ['unknown', ['F9']]])('an earlier %s of the fallback model', (outcome, codes) => {
    const r = fallback(x => { const last = x.calls.pop()!; x.calls.push({ ...structuredClone(last), fallbackOf: null, priorOutcomeDisclosed: false, outcome, outcomeEvidence: 'x' }, { ...last, seq: 4 }); });
    expect(failed(r)).toEqual(codes);
  });

  it('C, design and audit calls have no fallback, and the prior outcome must be disclosed', () => {
    const r = fallback(), input = { policy, sensitive: false, designAuditValid: true }, last = r.calls[2]!;
    expect(fallbackProblems({ ...r, level: 'C' }, last, input)).toContain('F1');
    expect(fallbackProblems({ ...r, calls: [r.calls[0]!, { ...r.calls[1]!, role: 'design' }, last] }, last, input)).toContain('F1');
    expect(fallbackProblems(r, { ...last, priorOutcomeDisclosed: false }, input)).toEqual(['F11']);
  });

  describe('user authorization', () => {
    const sign = (over: Parameters<typeof authorization>[2] = {}): Edit => r => { r.authorizations.push(authorization(r, 'fallback', { id: r.authorizations.length + 1, consumedAt: at(6), ...over })); };
    const LEVELS: Array<[string, Edit]> = [
      ['A 級', r => { r.level = 'A'; r.scope!.facts.network = 'yes'; }],
      ['productMethodAssets 為 yes 的 B 級', r => { r.scope!.facts.productMethodAssets = 'yes'; }],
      ['敏感路徑沒有理由', r => { r.scope!.write.push('AGENTS.md'); }],
    ];
    /** 改了範圍，所有證據都要跟著綁到新的範圍，案例才只剩一個變因。 */
    const rebind = (edit: Edit): Edit => r => {
      edit(r);
      for (const x of [...r.calls, ...r.audits]) x.scopeDigest = digestOf(r.scope);
      if (r.level === 'A') r.authorizations.push(authorization(r, 'boundary_change'));
    };
    it.each(LEVELS)('%s needs a consumed boundary authorization', (_label, edit) => {
      const attempt = (over?: Parameters<typeof authorization>[2] | null) => failed(fallback(r => { rebind(edit)(r); if (over !== null) sign(over)(r); }));
      expect(attempt(null)).toEqual(['F6']);
      expect(attempt()).toEqual([]);
      expect(attempt({ consumedAt: null })).toEqual(['F6']);
      expect(attempt({ consumedAt: at(8) })).toEqual(['F6']);
      expect(attempt({ covers: ['settings'] })).toEqual(['F6']);
      expect(attempt({ binds: { callSeq: 3 } })).toEqual(['F6']);
      expect(attempt({ binds: { scopeDigest: h('x') } })).toEqual(['F6']);
      expect(attempt({ binds: { specDigest: h('x') } })).toEqual(['F6']);
    });
    it('releases only F4 and F6, never the audit, the A boundary change or the other conditions', () => {
      const both: Edit = sign({ covers: ['boundary', 'settings'] });
      expect(failed(fallback(r => { r.calls[1]!.settings.switchPrompt = 'accepted'; both(r); }))).toEqual([]);
      expect(failed(fallback(r => { audits(r, { findings: [finding('open')] }); both(r); }))).toEqual(['F6']);
      expect(failed(fallback(r => { r.calls[1]!.termination = 'cancel_unconfirmed'; r.calls[1]!.workspace.residue = 'kept'; both(r); }))).toEqual(['F3', 'F5']);
      const noBoundaryChange = fallback(r => { rebind(LEVELS[0]![1])(r); r.authorizations = []; both(r); });
      expect(check(noBoundaryChange)).toContain('authorization_missing:authorizations');
    });
  });

  it('an accepted fallback always needs a post-implementation audit', () => {
    const r = fallback(x => { x.verifications[0]!.implementSeq = 3; moved(x, 9, 'ACCEPTED_OFFLINE'); });
    expect(check(r)).toEqual(['post_audit_invalid:missing']);
  });
});

// ---------- 曝露期 ----------

const developing = facts;
describe('devloop gate: exposure period', () => {
  const landed = { commit: 'b'.repeat(40), at: at(9) };
  const MINE = patch('V3/mine', 30, 'changes_default', WP1), ledger = (...more: Event[]) => signal(V1, MINE, ...more);
  const at_ = (state: 'AWAITING_EXPOSURE' | 'EXPOSED' | 'CONFIRMED' | 'RECURRED', edit: Edit = () => {}) => edited('accepted', r => {
    r.landed = landed; r.signals[0]!.patchKeys = ['V3/mine'];
    moved(r, 10, 'AWAITING_EXPOSURE', ...(state === 'AWAITING_EXPOSURE' ? [] : ['EXPOSED' as const]), ...(state === 'CONFIRMED' || state === 'RECURRED' ? [state] : []));
    edit(r);
  });
  /** 工作區資料刻意給成全部失效：曝露期不得讀它。 */
  const noisy: Partial<Facts> = { workspace: { acceptance: h('later'), own: ['AGENTS.md', 'newdir/x'], baselineChanged: ['docs/other.md'], testsReduced: [] }, specDigest: h('later'), policyDigest: h('later'), baseAncestry: 'no',
    others: [until('VERIFY', r => { r.id = WP2; })] };
  const signed = (...list: Array<Parameters<typeof authorization>[2]>): Edit => r => { r.authorizations = (list.length ? list : [{}]).map((over, i) => authorization(r, 'real_run', { id: i + 1, ...over })); };
  /** 驗收已提交、尚未填 landed：這是進入曝露期之前 HEAD 應有的樣子。 */
  const facts = (over: Partial<Facts>, ledger: Signal) => developing({ committed: until('ACCEPTED_OFFLINE'), ...over }, ledger);

  it('later work in the repository does not matter once the package has landed', () => {
    expect(check(at_('AWAITING_EXPOSURE'), facts(noisy, ledger()))).toEqual([]);
    expect(check(at_('EXPOSED', signed()), facts(noisy, ledger()))).toEqual([]);
  });
  it.each<[string, Ancestry, string]>([['不是祖先', 'no', 'landed_missing:landed.commit'], ['查不到', 'unavailable', 'history_unavailable:landed.commit']])('landed commit: %s', (_label, result, code) => {
    expect(check(at_('AWAITING_EXPOSURE'), facts({ containsLanded: () => result }, ledger()))).toEqual([code]);
  });
  it('scope, spec, level and root are frozen against HEAD', () => {
    const now = at_('AWAITING_EXPOSURE');
    const changed = (edit: Edit) => { const committed = structuredClone(now); edit(committed); return check(now, facts({ committed }, ledger())); };
    expect(changed(() => {})).toEqual([]);
    expect(changed(r => { r.scope!.read = ['docs/**']; })).toEqual(['record_changed:scope']);
    expect(changed(r => { r.spec!.digest = h('x'); })).toEqual(['record_changed:spec']);
    expect(changed(r => { r.level = 'C'; })).toEqual(['record_changed:level']);
    expect(changed(r => { if (r.root?.mode === 'full') r.root.lockRationale = 'x'; })).toEqual(['record_changed:root']);
  });
  it('AWAITING_EXPOSURE needs the package’s own patch in the ledger and in patchKeys', () => {
    expect(check(at_('AWAITING_EXPOSURE', r => { r.signals[0]!.patchKeys = ['V1/a']; }), facts({}, ledger()))).toEqual([`patch_event_missing:${SIG}`]);
    expect(check(at_('AWAITING_EXPOSURE', r => { r.signals[0]!.patchKeys = ['V1/a']; }), facts({}, signal(V1)))).toEqual([`patch_event_missing:${SIG}`]);
  });
  it('EXPOSED needs one unused run authorization for exactly this content', () => {
    const missing = ['authorization_missing:authorizations'], enter = (edit?: Edit, entering = true) => check(at_('EXPOSED', edit), facts({}, ledger()), entering);
    expect(enter()).toEqual(missing);
    expect(enter(signed({ consumedAt: at(11) }))).toEqual(missing);
    expect(enter(signed({ binds: { specDigest: h('x') } }))).toEqual(missing);
    expect(enter(signed({ binds: { scopeDigest: h('x') } }))).toEqual(missing);
    expect(enter(r => { r.authorizations = [authorization(r, 'boundary_change')]; })).toEqual(missing);
    expect(enter(signed({ consumedAt: at(11) }), false)).toEqual([]);
    expect(enter(signed(), false)).toEqual(missing);
  });
  describe('each exposure uses up its own authorization', () => {
    const used = { consumedAt: at(11) }, missing = ['authorization_missing:authorizations'];
    const again = (edit: Edit, entering: boolean) => check(at_('EXPOSED', r => { moved(r, 12, 'AWAITING_EXPOSURE', 'EXPOSED'); edit(r); }), facts({}, ledger()), entering);
    it.each<[string, Edit, string[], string[]]>([
      ['沒有新授權', signed(used), missing, missing], ['新授權尚未消耗', signed(used, {}), [], missing], ['新授權已消耗', signed(used, used), missing, []],
      ['第一次的授權也未消耗', signed({}, {}), missing, missing], ['已消耗兩筆，另有一筆備用', signed(used, used, {}), [], []],
      ['新授權綁定其他範圍', signed(used, { binds: { scopeDigest: h('x') } }), missing, missing], ['已消耗的授權綁定其他規格', signed(used, { ...used, binds: { specDigest: h('x') } }), missing, missing],
    ])('second time: %s', (_label, edit, enter, stay) => expect([again(edit, true), again(edit, false)]).toEqual([enter, stay]));
    it('returning to EXPOSED from a block counts as another exposure', () => {
      const back = (edit: Edit, entering: boolean) => check(at_('EXPOSED', r => { moved(r, 12, 'BLOCKED_USER', 'EXPOSED'); edit(r); }), facts({}, ledger()), entering);
      expect([back(signed(used), true), back(signed(used), false)]).toEqual([missing, missing]);
      expect([back(signed(used, {}), true), back(signed(used, {}), false)]).toEqual([[], missing]);
      expect(back(signed(used, used), false)).toEqual([]);
    });
    it('leaving EXPOSED does not hide a missing authorization', () => {
      for (const next of ['AWAITING_EXPOSURE', 'CONFIRMED', 'RECURRED'] as const) {
        const left = (edit: Edit) => check(at_('EXPOSED', r => { moved(r, 12, next); edit(r); }), facts({}, ledger(exposure('V3/e', 40, ['V3/mine'], 2, next === 'RECURRED' ? 1 : 0))));
        expect(left(signed()), next).toEqual(missing);
        expect(left(signed(used)), next).toEqual([]);
      }
    });
  });
  it('the outcome counts only exposures of this package’s patch, with a denominator, on a product that contains it', () => {
    const end = (state: 'CONFIRMED' | 'RECURRED', event: Event, contains: Facts['containsLanded'] = () => 'yes') => check(at_(state, signed({ consumedAt: at(11) })), facts({ containsLanded: contains }, ledger(event)));
    const no = [`exposure_unconfirmed:${SIG}`];
    expect(end('CONFIRMED', exposure('V3/e', 40, ['V3/mine'], 2, 0))).toEqual([]);
    expect(end('CONFIRMED', exposure('V3/e', 40, ['V3/mine'], 0, 0))).toEqual(no);
    expect(end('CONFIRMED', exposure('V3/e', 40, ['V3/mine'], 2, 1))).toEqual(no);
    expect(end('CONFIRMED', exposure('V3/e', 40, ['V1/a'], 2, 0))).toEqual(no);
    expect(end('RECURRED', exposure('V3/e', 40, ['V3/mine'], 2, 1))).toEqual([]);
    expect(end('RECURRED', exposure('V3/e', 40, ['V1/a'], 2, 1))).toEqual(['exposure_not_recurred:signals']);
    const old = (commit: string): Ancestry => commit === 'HEAD' ? 'yes' : 'no';
    expect(end('CONFIRMED', exposure('V3/e', 40, ['V3/mine'], 2, 0), old)).toEqual([`exposure_commit:${SIG}:V3/e`]);
    expect(end('RECURRED', exposure('V3/e', 40, ['V1/a'], 2, 1), old)).toEqual(['exposure_not_recurred:signals']);
  });
});

describe('devloop gate: landed cannot replace the acceptance', () => {
  const landed = { commit: 'b'.repeat(40), at: at(20) }, early = 'landed_before_accepted:landed';
  const landing = (edit: Edit = () => {}) => until('ACCEPTED_OFFLINE', r => { r.landed = landed; edit(r); });
  it.each<[string, Edit, Partial<Facts>, string]>([
    ['驗收失敗', r => { r.verifications[0]!.exitCode = 1; }, {}, 'verification_invalid:exitCode'],
    ['缺實作後審計', r => { r.level = 'A'; r.authorizations = [authorization(r, 'boundary_change')]; }, {}, 'post_audit_invalid:missing'],
    ['改動越界', () => {}, { workspace: { acceptance: h('tree-1'), own: ['docs/x.md'], baselineChanged: [], testsReduced: [] } }, 'scope_changed:docs/x.md'],
    ['審計後改規格', () => {}, { specDigest: h('spec-2') }, 'spec_changed:spec.digest'],
  ])('filling it before the acceptance is committed keeps every development check: %s', (_label, edit, over, code) => {
    for (const committed of [null, until('VERIFY')]) for (const entering of [true, false]) {
      const found = check(landing(edit), facts({ ...over, committed }), entering);
      expect(found).toContain(early);
      expect(found).toContain(code);
    }
  });
  it('is refused even when the acceptance itself is fine, and accepted once that is committed', () => {
    for (const committed of [null, until('VERIFY')]) expect(check(landing(), facts({ committed }))).toEqual([early]);
    const stale = { acceptance: h('later'), own: ['newdir/x'], baselineChanged: [], testsReduced: [] };
    expect(check(landing(), facts({ committed: until('ACCEPTED_OFFLINE'), workspace: stale }), false)).toEqual([]);
  });
  it('an older committed acceptance does not cover a new one', () => {
    const redo = landing(r => moved(r, 9, 'VERIFY', 'ACCEPTED_OFFLINE'));
    for (const committed of [until('ACCEPTED_OFFLINE'), landing()]) expect(check(redo, facts({ committed }))).toContain(early);
  });
  it('once committed it is neither cleared nor rewritten, in any state', () => {
    const changed = 'record_changed:landed', other = { commit: 'c'.repeat(40), at: at(20) }, states: Edit[] = [() => {}, r => moved(r, 21, 'AWAITING_EXPOSURE'), r => { r.blocked = { from: 'ACCEPTED_OFFLINE', code: 'x', needs: 'x' }; moved(r, 21, 'BLOCKED_USER'); }];
    for (const move of states) {
      const against = (edit: Edit) => check(landing(r => { move(r); edit(r); }), facts({ committed: landing() }));
      expect(against(r => { r.landed = other; })).toContain(changed);
      expect(against(r => { r.landed = { ...landed, at: at(21) }; })).toContain(changed);
      expect(against(() => {})).not.toContain(changed);
    }
    for (const back of [[], ['VERIFY']] as State[][]) expect(check(landing(r => { r.landed = null; moved(r, 21, ...back); }), facts({ committed: landing() }))).toContain(changed);
    expect(check(landing(), facts({ committed: until('ACCEPTED_OFFLINE') }))).toEqual([]);
  });
  it('a landed package that is closed while blocked stays valid', () => {
    const closed = landing(r => moved(r, 21, 'BLOCKED_USER', 'CLOSED_NO_CHANGE'));
    expect(check(closed, facts({ committed: landing() }))).toEqual([]);
  });
  it('the gate does not rely on the structure check for order and time', () => {
    const codes = (r: WorkRecord) => gate(r, facts({ committed: landing() }), false).map(p => p.code);
    expect(codes(landing(r => { r.landed = { ...landed, at: at(1) }; }))).toContain('landed_before_accepted');
    expect(codes(edited('observe', r => { r.landed = landed; }))).toContain('landed_before_accepted');
  });
  it('later states do not hide it', () => {
    const waiting = landing(r => moved(r, 21, 'AWAITING_EXPOSURE'));
    for (const committed of [null, until('VERIFY')]) expect(check(waiting, facts({ committed }))).toContain(early);
  });
  it('a blocked package cannot be used to skip the checks, but one that had landed may return', () => {
    const block: Edit = r => { r.blocked = { from: 'ACCEPTED_OFFLINE', code: 'x', needs: 'x' }; moved(r, 21, 'BLOCKED_USER'); };
    const back: Edit = r => { block(r); r.blocked = null; moved(r, 22, 'ACCEPTED_OFFLINE'); };
    expect(check(landing(block), facts({ committed: until('VERIFY') }))).toEqual([early]);
    expect(check(until('ACCEPTED_OFFLINE', block), facts({ committed: until('VERIFY') }))).toEqual([]);
    expect(check(landing(back), facts({ committed: until('ACCEPTED_OFFLINE', block) }))).toEqual([early]);
    expect(check(landing(back), facts({ committed: landing(block) }))).toEqual([]);
  });
});

// ---------- 只附加 ----------

describe('devloop gate: committed content is append-only', () => {
  const against = (committed: WorkRecord, now: WorkRecord) => check(now, facts({ committed }));
  it('appending passes; rewriting or removing any committed entry does not', () => {
    const now = until('ACCEPTED_OFFLINE');
    expect(against(until('VERIFY'), now)).toEqual([]);
    for (const [name, edit] of Object.entries<Edit>({
      'history.8': r => { r.history[8]!.reason = '改寫'; }, 'calls.0': r => { r.calls[0]!.usage = { availability: 'reported', input: 1, output: 1, reasoning: 0 }; }, 'audits.0': r => { r.audits[0]!.notChecked = ['其他']; }, 'verifications.0': r => { r.verifications[0]!.tests = 2; },
      'authorizations.0': r => { r.authorizations = [authorization(r, 'boundary_change')]; }
    })) {
      const committed = structuredClone(now);
      edit(committed);
      expect(against(committed, now), name).toEqual([`append_only:${name}`]);
    }
  });
  it('a pending call takes its result and an authorization its consumption, once', () => {
    const now = until('VERIFY', r => { r.authorizations = [authorization(r, 'boundary_change', { consumedAt: at(6) })]; });
    const pending = until('IMPLEMENT', r => {
      Object.assign(r.calls[1]!, { outcome: 'pending', endedAt: null, termination: null, usage: { availability: 'unavailable' }, workspace: { before: h('tree-0'), after: null, residue: null } });
      r.authorizations = [authorization(r, 'boundary_change')];
    });
    expect(against(pending, now)).toEqual([]);
    expect(against(pending, until('VERIFY', r => { r.calls[1]!.bodyDigest = h('x'); r.authorizations = [authorization(r, 'boundary_change', { consumedAt: at(6), evidence: '改寫' })]; }))).toEqual(['append_only:calls.1', 'append_only:authorizations.0']);
    expect(against(now, until('VERIFY', r => { r.authorizations = [authorization(r, 'boundary_change')]; }))).toEqual(['append_only:authorizations.0']);
  });
  it('the level is never lowered, and the base is only recaptured through DESIGN', () => {
    expect(against(until('READY', r => { r.level = 'A'; }), until('READY'))).toContain('level_lowered:level');
    const recapture: Edit = r => { r.base!.capturedAt = at(3); };
    expect(against(until('AUDIT'), until('READY', recapture))).toEqual([]);
    expect(against(until('READY'), until('IMPLEMENT', recapture))).toEqual(['base_changed:base']);
    const again = until('READY', r => { moved(r, 5, 'DESIGN', 'AUDIT'); recapture(r); });
    expect(against(until('READY'), again)).toEqual([]);
  });
});

// ---------- 摘要 ----------

describe('devloop digests', () => {
  const doc = (over: { status?: string; body?: string; results?: string; after?: string } = {}) =>
    ['# 題目', '', over.status ?? '**狀態（2026-12-26）：初稿。**', '', '## 1. 規則', '', over.body ?? '正文。', '', '## 13. 實作與驗收結果', '', over.results ?? '尚未實作。', '', over.after ?? ''].join('\n');
  it('ignores the status line and the results section, including its subsections', () => {
    for (const same of [doc({ status: '**狀態（2026-12-27）：已完成。**' }), doc({ results: '### 細節\n\n全部通過。\n\n```\n## 2. 假標題\n```' })]) expect(specDigest(same)).toBe(specDigest(doc()));
  });
  it.each<[string, string]>([
    ['正文一字', doc({ body: '正文！' })], ['結果節之後的新規則', doc({ after: '## 14. 新規則\n\n放行。' })], ['結果節之後的底線式標題', doc({ after: '新規則\n---\n\n放行。' })], ['結果節之後的更高級標題', doc({ after: '# 附錄' })],
    ['開頭六行以外的狀態行', doc({ body: '正文。\n**狀態（2026-12-26）：x**' })], ['程式碼區塊內的假結果節', doc({ body: '正文。\n```\n## 實作與驗收結果\n放行\n```' })],
  ])('covers: %s', (_label, changed) => expect(specDigest(changed)).not.toBe(specDigest(doc())));
  it('refuses two results sections', () => expect(() => specDigest(doc({ after: '## 實作與驗收結果' }))).toThrow('spec_results_duplicate'));

  it('normalizes key order but not values or list order', () => {
    expect(canonical({ b: [1, { d: null, c: 'x' }], a: true })).toBe('{"a":true,"b":[1,{"c":"x","d":null}]}');
    expect(digestOf({ a: 1, b: 2 })).toBe(digestOf({ b: 2, a: 1 }));
    expect(digestOf(['a', 'b'])).not.toBe(digestOf(['b', 'a']));
  });
  it('the acceptance digest is independent of listing order', () => {
    const list: AcceptanceEntry[] = [['a', 'file', false, h('1')], ['b', 'deleted']];
    expect(acceptanceDigest(list)).toBe(acceptanceDigest([...list].reverse()));
    expect(acceptanceDigest(list)).not.toBe(acceptanceDigest([['a', 'file', true, h('1')], ['b', 'deleted']]));
  });
  it('kept lines are compared in order', () => {
    const keeps = (a: string, b: string) => keepsEveryLine(Buffer.from(a), Buffer.from(b));
    expect([keeps('a\nb\n', 'x\na\ny\nb'), keeps('', 'x'), keeps('a\na\n', 'a\n'), keeps('a\nb\n', 'b\na\n'), keeps('a\n', 'ab\n')]).toEqual([true, true, false, false, false]);
  });
  it('separates own changes from earlier ones', () => {
    const e = (path: string, digest: string | null = h('1'), executable = false) => ({ path, tracked: true, kind: digest === null ? 'deleted' as const : 'file' as const, executable, digest });
    expect(attribute([e('a'), e('b'), e('c'), e('d')], [{ ...e('a'), tracked: false }, e('b', h('1'), true), e('c', null), e('x')])).toEqual({ own: [e('x')], baselineChanged: ['b', 'c', 'd'] });
  });
});

// ---------- 臨時倉庫 ----------

const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=synthetic', '-c', 'user.email=synthetic@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', env: GIT_ENV }).trim();
const put = (repo: string, path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const SPEC_PATH = 'docs/superpowers/specs/example.md', WORKBOOK = 'apps/launcher/src/workbook.ts', RECORD = `docs/superpowers/work/${WP1}.json`, LEDGER = `docs/superpowers/work/signals/${SIG}.json`;
const FILES: Record<string, string> = {
  '.gitignore': 'node_modules\n.devloop/\n', 'package.json': '{ "type": "module" }\n', [SPEC_PATH]: '# 合成\n\n**狀態（2026-12-26）：定稿。**\n\n## 1. 規則\n\n正文。\n\n## 2. 實作與驗收結果\n\n無。\n', [WORKBOOK]: 'export const a = 1;\n',
  'tests/contract/workbook.test.ts': 'one\ntwo\n', 'tests/contract/helpers/data.json': '{\n}\n', 'tests/eval/x.test.ts': 'one\ntwo\n', 'docs/other.md': '其他\n', 'docs/gates/old/evidence.txt': 'old\n',
  'vitest.config.ts': 'export default {};\n', 'tsconfig.build.json': '{}\n', 'fixtures/data.txt': 'x\n'
};
function repository(): string {
  const repo = temp.tempDir('devloop-');
  for (const [path, text] of Object.entries(FILES)) put(repo, path, text);
  cpSync(join(REPO, 'scripts/devloop'), join(repo, 'scripts/devloop'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}
const devloop = (repo: string, ...argv: string[]) => execute(argv, { root: repo, now: NOW });
interface Digests { acceptance: string; policy: string; base: NonNullable<WorkRecord['base']>; spec?: string | null; scope?: string | null; body?: string }
function digest(repo: string, ...argv: string[]): Digests {
  const result = devloop(repo, 'digest', ...argv);
  expect(result.code, result.lines.join('\n')).toBe(0);
  return JSON.parse(result.lines[0]!) as Digests;
}
const save = (repo: string, r: WorkRecord) => put(repo, RECORD, JSON.stringify(r, null, 2));
/** 以倉庫實際內容組成紀錄：先擷取基準，再改範圍內的檔案，最後收錄驗收。 */
function accepted(repo: string, options: { base?: Digests['base']; edit?: Edit; change?: boolean } = {}): WorkRecord {
  const base = options.base ?? digest(repo).base;
  if (options.change !== false) put(repo, WORKBOOK, 'export const a = 2;\n');
  const now = digest(repo), r = record('accepted', { spec: specDigest(readFileSync(join(repo, SPEC_PATH), 'utf8')), policy: now.policy, 'tree-1': now.acceptance });
  r.base = base;
  options.edit?.(r);
  put(repo, LEDGER, JSON.stringify(signal(V1)));
  save(repo, r);
  return r;
}
const enter = (repo: string, state: State) => devloop(repo, 'gate', WP1, state);

describe('devloop in a repository: acceptance binding', () => {
  it('accepted content stays valid when it is only committed', () => {
    const repo = repository(), r = accepted(repo);
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 0, lines: [`pass: ${WP1} ACCEPTED_OFFLINE`] });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'work');
    expect(devloop(repo, 'status').code).toBe(0);
    expect(digest(repo).acceptance).toBe(r.verifications[0]!.digestAfter);
  });

  it.each<[string, (repo: string) => void, string[]]>([
    ['範圍內的檔案', repo => put(repo, WORKBOOK, 'export const a = 3;\n'), []], ['測試設定', repo => put(repo, 'vitest.config.ts', '//\n'), ['scope_changed: vitest.config.ts']],
    ['建置設定', repo => put(repo, 'tsconfig.build.json', '{ }\n'), ['scope_changed: tsconfig.build.json']], ['fixtures', repo => put(repo, 'fixtures/data.txt', 'y\n'), ['scope_changed: fixtures/data.txt']],
    ['文件', repo => put(repo, 'docs/other.md', '改\n'), ['scope_changed: docs/other.md']], ['新增未追蹤測試', repo => put(repo, 'tests/contract/new.test.ts', 'x\n'), ['scope_changed: tests/contract/new.test.ts']],
    ['只改可執行位元', repo => chmodSync(join(repo, WORKBOOK), 0o755), []], ['刪除檔案', repo => rmSync(join(repo, 'docs/other.md')), ['scope_changed: docs/other.md']],
  ])('a later change invalidates it: %s', (_label, change, extra) => {
    const repo = repository();
    accepted(repo);
    change(repo);
    const result = enter(repo, 'ACCEPTED_OFFLINE');
    expect(result.code).toBe(1);
    expect(result.lines).toEqual(expect.arrayContaining([...extra, 'acceptance_stale: verifications.0']));
    expect(devloop(repo, 'status').code).toBe(1);
  });

  it('a staged deletion stays valid after the commit; an unstaged one is recorded as deleted and does not', () => {
    const repo = repository(), full = digest(repo).acceptance;
    rmSync(join(repo, 'docs/other.md'));
    const unstaged = digest(repo).acceptance;
    git(repo, 'rm', '-q', 'docs/other.md');
    const staged = digest(repo).acceptance;
    git(repo, 'commit', '-qm', 'remove');
    expect(digest(repo).acceptance).toBe(staged);
    expect(new Set([full, unstaged, staged]).size).toBe(3);
  });

  it('docs/gates counts by path only, work records and ignored files not at all', () => {
    const repo = repository(), before = digest(repo).acceptance;
    put(repo, 'docs/gates/old/evidence.txt', 'other\n'); put(repo, LEDGER, JSON.stringify(signal())); put(repo, '.devloop/x', 'x');
    expect(digest(repo).acceptance).toBe(before);
    put(repo, 'docs/gates/new.txt', 'x\n');
    expect(digest(repo).acceptance).not.toBe(before);
    rmSync(join(repo, 'docs/gates/new.txt'));
    expect(digest(repo).acceptance).toBe(before);
    rmSync(join(repo, 'docs/gates/old/evidence.txt'));
    expect(digest(repo).acceptance).not.toBe(before);
  });

  it('editing the status line or results keeps the audit; editing the rules does not', () => {
    const repo = repository();
    accepted(repo);
    const text = readFileSync(join(repo, SPEC_PATH), 'utf8');
    put(repo, SPEC_PATH, text.replace('定稿。', '已完成。').replace('無。', '通過。'));
    const ready = enter(repo, 'ACCEPTED_OFFLINE').lines.join('\n');
    expect(ready).not.toMatch(/design_audit_invalid|spec_changed/);
    put(repo, SPEC_PATH, text.replace('正文。', '正文！'));
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(expect.arrayContaining(['spec_changed: spec.digest', 'design_audit_invalid: digest']));
  });

  it('digest prints the values a record needs, also while the record is half written', () => {
    const repo = repository(), r = record('initial');
    put(repo, RECORD, JSON.stringify({ ...r, scope: record('full').scope, spec: { path: SPEC_PATH } }));
    put(repo, '.devloop/WP/body.md', '派單正文');
    const out = digest(repo, WP1, '--body', '.devloop/WP/body.md');
    expect(out).toMatchObject({ spec: specDigest(FILES[SPEC_PATH]!), scope: digestOf(record('full').scope), body: h('派單正文'), policy: digestOf(JSON.parse(readFileSync(join(REPO, 'scripts/devloop/policy.json'), 'utf8'))) });
    expect(out.base).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), capturedAt: '2026-12-28T00:00:00Z', workspace: 'main', entries: [] });
  });
});

describe('devloop in a repository: baseline and ownership', () => {
  /** 開工前已有的別人改動：修改、刪除、只改權限、未追蹤，以及特殊檔名。 */
  function dirty(repo: string): Digests['base'] {
    put(repo, 'docs/other.md', '別人的\n');
    rmSync(join(repo, 'fixtures/data.txt'));
    chmodSync(join(repo, 'vitest.config.ts'), 0o755);
    put(repo, 'docs/新 檔\n案.md', 'x\n');
    return digest(repo).base;
  }
  it('records every earlier change, and leaves them out while they stay the same', () => {
    const repo = repository(), base = dirty(repo);
    expect(base.entries.map(e => [e.path, e.tracked, e.kind, e.executable])).toEqual([['docs/other.md', true, 'file', false], ['docs/新 檔\n案.md', false, 'file', false], ['fixtures/data.txt', true, 'deleted', false], ['vitest.config.ts', true, 'file', true]]);
    accepted(repo, { base });
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toMatchObject({ code: 0 });
    git(repo, 'add', 'docs/新 檔\n案.md');
    expect(enter(repo, 'VERIFY').lines).toEqual([`pass: ${WP1} VERIFY`]);
  });
  it.each<[string, (repo: string) => void, string]>([
    ['同檔再改', repo => put(repo, 'docs/other.md', '又改\n'), 'docs/other.md'], ['還原', repo => put(repo, 'docs/other.md', FILES['docs/other.md']!), 'docs/other.md'],
    ['刪除', repo => rmSync(join(repo, 'docs/other.md')), 'docs/other.md'], ['權限再改', repo => chmodSync(join(repo, 'vitest.config.ts'), 0o644), 'vitest.config.ts'], ['恢復被刪的檔案', repo => put(repo, 'fixtures/data.txt', 'z\n'), 'fixtures/data.txt'],
  ])('an earlier change that moves again has no owner: %s', (_label, change, path) => {
    const repo = repository(), base = dirty(repo);
    accepted(repo, { base });
    change(repo);
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain(`baseline_changed: ${path}`);
  });
  it('a rename is a deletion plus an addition, and index flags hide nothing', () => {
    const repo = repository();
    accepted(repo);
    renameSync(join(repo, 'docs/other.md'), join(repo, 'docs/renamed.md'));
    git(repo, 'update-index', '--assume-unchanged', 'vitest.config.ts');
    put(repo, 'vitest.config.ts', '//\n');
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toEqual(expect.arrayContaining(['scope_changed: docs/other.md', 'scope_changed: docs/renamed.md', 'scope_changed: vitest.config.ts']));
  });
  it('filters and line-ending settings do not change what is compared', () => {
    const repo = repository();
    put(repo, '.gitattributes', '* text eol=crlf\n');
    expect(digest(repo).base.entries.map(e => e.path)).toEqual(['.gitattributes']);
  });

  it('content that cannot be pinned fails the command instead of being skipped', () => {
    const fails = (prepare: (repo: string) => void) => { const repo = repository(); prepare(repo); return devloop(repo, 'digest'); };
    expect(fails(repo => symlinkSync('other.md', join(repo, 'docs/link.md')))).toEqual({ code: 2, lines: ['file_symlink: docs/link.md'] });
    expect(fails(repo => symlinkSync('other.md', join(repo, 'docs/gates/link')))).toEqual({ code: 2, lines: ['file_symlink: docs/gates/link'] });
    expect(fails(repo => { renameSync(join(repo, 'fixtures'), join(repo, '.devloop')); symlinkSync('.devloop', join(repo, 'fixtures')); put(repo, '.git/info/exclude', 'fixtures\n'); })).toEqual({ code: 2, lines: ['file_symlink: fixtures/data.txt'] });
    expect(fails(repo => { symlinkSync('other.md', join(repo, 'docs/link.md')); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'link'); rmSync(join(repo, 'docs/link.md')); })).toEqual({ code: 2, lines: ['tree_unsupported: docs/link.md'] });
    expect(fails(repo => { mkdirSync(join(repo, 'nested')); git(join(repo, 'nested'), 'init', '-q'); put(repo, 'nested/a', 'x'); })).toMatchObject({ code: 2, lines: [expect.stringMatching(/^file_special: nested/)] });
  });
  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('unreadable files and names that are not UTF-8 fail too', () => {
    const repo = repository();
    chmodSync(join(repo, 'docs/other.md'), 0);
    expect(devloop(repo, 'digest')).toEqual({ code: 2, lines: ['file_unreadable: docs/other.md'] });
    chmodSync(join(repo, 'docs/other.md'), 0o644);
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/docs/`), Buffer.from([0xff, 0xfe])]), 'x');
    expect(devloop(repo, 'digest')).toEqual({ code: 2, lines: ['path_encoding'] });
  });

  it('a base outside the history, or missing from a shallow clone, never passes', () => {
    const repo = repository();
    git(repo, 'checkout', '-qb', 'side'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'side');
    const side = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'next');
    const good = digest(repo).base;
    accepted(repo, { base: { ...good, commit: side } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain('base_invalid: base.commit');
    accepted(repo, { base: { ...good, commit: 'c'.repeat(40) } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').lines).toContain('history_unavailable: base.commit');

    accepted(repo, { base: { ...good, commit: git(repo, 'rev-parse', 'HEAD~1') } });
    expect(enter(repo, 'ACCEPTED_OFFLINE').code).toBe(0);
    git(repo, 'branch', 'at-base', 'HEAD~1');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    // 第二份副本查得到基準提交，但中間的歷史被截斷：「不是祖先」在這裡不是確定的答案。
    for (const branches of ['--single-branch', '--no-single-branch']) {
      const clone = join(temp.tempDir('devloop-shallow-'), 'clone');
      git(repo, 'clone', '-q', '--depth', '1', branches, `file://${repo}`, clone);
      expect(enter(clone, 'ACCEPTED_OFFLINE').lines, branches).toContain('history_unavailable: base.commit');
    }
  });

  it.each<[string, (repo: string) => void, string[]]>([
    ['附加一行', repo => put(repo, 'tests/contract/workbook.test.ts', 'zero\none\nhalf\ntwo\nthree\n'), []],
    ['刪除一行', repo => put(repo, 'tests/contract/workbook.test.ts', 'one\n'), ['tests/contract/workbook.test.ts']], ['改寫一行', repo => put(repo, 'tests/eval/x.test.ts', 'one\n2\n'), ['tests/eval/x.test.ts']],
    ['刪除輔助檔', repo => rmSync(join(repo, 'tests/contract/helpers/data.json')), ['tests/contract/helpers/data.json']],
    ['改名', repo => renameSync(join(repo, 'tests/eval/x.test.ts'), join(repo, 'tests/eval/y.test.ts')), ['tests/eval/x.test.ts']],
  ])('level C may add to existing tests but not reduce them: %s', (_label, change, reduced) => {
    const repo = repository(), { base } = digest(repo), r = record('brief');
    change(repo);
    r.base = base;
    r.scope!.write = ['tests/contract/workbook.test.ts', 'tests/contract/helpers/data.json', 'tests/eval/x.test.ts', 'tests/eval/y.test.ts'];
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    save(repo, r);
    expect(enter(repo, 'READY')).toEqual(reduced.length ? { code: 1, lines: reduced.map(path => `test_removal_needs_b: ${path}`) } : { code: 0, lines: [`pass: ${WP1} READY`] });
  });
});

describe('devloop in a repository: exposure and committed history', () => {
  it('a landed package ignores later work, and refuses rewriting what was committed', () => {
    const repo = repository(), r = accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    r.landed = { commit: git(repo, 'rev-parse', 'HEAD'), at: at(9) };
    r.signals[0]!.patchKeys = ['V3/mine'];
    save(repo, r);
    put(repo, LEDGER, JSON.stringify(signal(V1, patch('V3/mine', 30, 'changes_default', WP1))));
    put(repo, WORKBOOK, 'export const a = 9;\n'); put(repo, 'newdir/x', 'x\n');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'later');
    expect(enter(repo, 'AWAITING_EXPOSURE')).toEqual({ code: 0, lines: [`pass: ${WP1} AWAITING_EXPOSURE`] });
    expect(enter(repo, 'VERIFY')).toEqual({ code: 1, lines: [`landed_state: ${RECORD}`] });

    save(repo, { ...r, history: r.history.map((x, i) => i === 1 ? { ...x, reason: '改寫' } : x) });
    expect(enter(repo, 'AWAITING_EXPOSURE').lines).toEqual(['append_only: history.1']);
    save(repo, r);
    put(repo, LEDGER, JSON.stringify(signal(patch('V3/mine', 30, 'changes_default', WP1))));
    expect(devloop(repo, 'status').lines).toContain(`錯誤 append_only: ${SIG}.events`);
    rmSync(join(repo, LEDGER));
    expect(devloop(repo, 'status')).toMatchObject({ code: 2 });
  });
});

describe('devloop in a repository: checks that used to be skipped', () => {
  const commit = (repo: string) => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work'); return git(repo, 'rev-parse', 'HEAD'); };
  const MINE = patch('V3/mine', 30, 'changes_default', WP1);

  it('landed filled in before the acceptance is committed fails gate and status', () => {
    const repo = repository(), r = accepted(repo, { edit: x => { x.history.pop(); x.state = 'VERIFY'; x.verifications[0]!.exitCode = 1; } });
    const head = commit(repo);
    save(repo, { ...r, landed: { commit: head, at: at(20) } });
    const both = ['landed_before_accepted: landed', 'verification_invalid: exitCode'];
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 1, lines: both });
    moved(r, 8, 'ACCEPTED_OFFLINE');
    save(repo, { ...r, landed: { commit: head, at: at(20) } });
    const status = devloop(repo, 'status');
    expect(status.code).toBe(1);
    expect(status.lines).toEqual(expect.arrayContaining(both.map(line => `  ${line}`)));
  });

  it('a second exposure needs a second authorization in gate and status', () => {
    const repo = repository(), r = accepted(repo);
    r.landed = { commit: commit(repo), at: at(9) };
    r.signals[0]!.patchKeys = ['V3/mine'];
    r.authorizations = [authorization(r, 'real_run', { consumedAt: at(11) })];
    put(repo, LEDGER, JSON.stringify(signal(V1, MINE)));
    moved(r, 10, 'AWAITING_EXPOSURE', 'EXPOSED', 'AWAITING_EXPOSURE');
    save(repo, r);
    expect(devloop(repo, 'status').code).toBe(0);
    const missing = 'authorization_missing: authorizations';
    expect(enter(repo, 'EXPOSED')).toEqual({ code: 1, lines: [missing] });
    const status = (...more: Authorization[]) => { const next = structuredClone(r); next.authorizations.push(...more); moved(next, 12, 'EXPOSED'); save(repo, next); return devloop(repo, 'status'); };
    const second = authorization(r, 'real_run', { id: 2 });
    for (const result of [status(), status(second)]) { expect(result.code).toBe(1); expect(result.lines).toContain(`  ${missing}`); }
    expect(status({ ...second, consumedAt: at(12) }).code).toBe(0);
    save(repo, { ...r, authorizations: [...r.authorizations, second] });
    expect(enter(repo, 'EXPOSED')).toEqual({ code: 0, lines: [`pass: ${WP1} EXPOSED`] });
  });

  it.each<[string, unknown]>([['缺 events', { ...signal(V1), events: undefined }], ['events 不是陣列', { ...signal(V1), events: {} }], ['不是物件', null]])('a committed ledger that cannot be compared is an error, not an empty one: %s', (_label, broken) => {
    const repo = repository();
    accepted(repo);
    put(repo, LEDGER, JSON.stringify(broken));
    commit(repo);
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 2, lines: [`committed_invalid: ${LEDGER}`] });
    const status = devloop(repo, 'status');
    expect(status.code).toBe(2);
    expect(status.lines.filter(line => line.includes('committed_invalid'))).toEqual([`錯誤 committed_invalid: ${LEDGER}`]);
    expect(status.lines).toContain(`${WP1} ACCEPTED_OFFLINE B`);
  });
});

// ---------- 命令列 ----------

describe('devloop command line', () => {
  it('parses exactly the three commands of this round', () => {
    expect(parseArgs(['status'])).toEqual({ name: 'status', json: false });
    expect(parseArgs(['status', '--json'])).toEqual({ name: 'status', json: true });
    expect(parseArgs(['gate', WP1, 'READY'])).toEqual({ name: 'gate', id: WP1, target: 'READY' });
    expect(parseArgs(['digest', '--body', '.devloop/x', WP1])).toEqual({ name: 'digest', id: WP1, body: '.devloop/x' });
    for (const argv of [[], ['record'], ['brief', WP1], ['verify', WP1], ['status', 'x'], ['gate', WP1], ['gate', '../x', 'READY'], ['gate', WP1, 'DONE'], ['gate', WP1, 'READY', 'x'], ['digest', 'x'], ['digest', WP1, WP1], ['digest', '--body']]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow('usage');
    }
  });

  it('structure errors give the field path but never the value', () => {
    const repo = repository(), secret = 'synthetic-private-value';
    put(repo, RECORD, JSON.stringify({ ...record('initial'), level: secret, [secret]: 1, signals: [{ id: secret, patchKeys: [] }] }));
    const status = devloop(repo, 'status'), text = [...status.lines, ...devloop(repo, 'gate', WP1, 'TRIAGE').lines].join('\n');
    expect(status.code).toBe(2);
    expect(text).toContain(`${RECORD}#level`);
    expect(text).toContain(`${RECORD}#signals.0.id`);
    expect(text).not.toContain(secret);
    const key = edited('blocked', () => {}) as any;
    key.calls[0].actor.options = { privatekey: 1 };
    put(repo, RECORD, JSON.stringify(key));
    expect(devloop(repo, 'gate', WP1, 'DESIGN')).toEqual({ code: 2, lines: [`field_invalid_type: ${RECORD}#calls.0.actor.options.?`] });
  });

  it('misplaced, mismatched, broken or linked records are errors', () => {
    const status = (prepare: (repo: string) => void) => { const repo = repository(); prepare(repo); const result = devloop(repo, 'status'); expect(result.code).toBe(2); return result.lines.join('\n'); };
    const text = JSON.stringify(record('initial'));
    expect(status(repo => put(repo, 'docs/superpowers/work/synthetic-name.json', text))).toMatch(/work_unexpected: docs\/superpowers\/work#1$/m);
    expect(status(repo => put(repo, `docs/superpowers/work/${WP2}.json`, text))).toContain('id_mismatch');
    expect(status(repo => put(repo, RECORD, '{'))).toContain(`json_invalid: ${RECORD}`);
    expect(status(repo => { put(repo, '.devloop/r.json', text); mkdirSync(join(repo, 'docs/superpowers/work')); symlinkSync('../../../.devloop/r.json', join(repo, RECORD)); })).toContain(`file_symlink: ${RECORD}`);
    expect(status(repo => { put(repo, `.devloop/work/${WP1}.json`, text); symlinkSync('../../.devloop/work', join(repo, 'docs/superpowers/work')); })).toBe('file_symlink: docs/superpowers/work');
  });

  it('--body and spec paths stay inside their directories', () => {
    const repo = repository();
    put(repo, '.devloop/ok', 'x'); symlinkSync('../docs/other.md', join(repo, '.devloop/link'));
    for (const [path, code] of [['docs/other.md', 'path_outside'], ['.devloop/../docs/other.md', 'path_outside'], ['/etc/hostname', 'path_outside'], ['.devloop/link', 'file_symlink'], ['.devloop/none', 'file_missing'], ['.devloop', 'path_outside'],
      ['.devloop/../nonexistent', 'path_outside'], ['.devloop/../../nonexistent', 'path_outside'], ['.devloop/a/../ok', 'path_outside'], ['.devloop/./ok', 'path_outside'], ['.devloop//ok', 'path_outside'], ['.devloop/ok/', 'path_outside'], ['.devloop/', 'path_outside'],
      ['.devloop/..\\ok', 'path_outside'], ['.devloop/ok\0', 'path_outside'], ['/.devloop/ok', 'path_outside']] as const) {
      expect(devloop(repo, 'digest', '--body', path), path).toEqual({ code: 2, lines: [`${code}: .devloop`] });
    }
    put(repo, '.devloop/a..b/..c', 'y');
    for (const [path, text] of [['.devloop/ok', 'x'], ['.devloop/a..b/..c', 'y']] as const) expect(digest(repo, '--body', path).body, path).toBe(h(text));
    accepted(repo, { edit: r => { r.spec!.path = 'docs/other.md'; } });
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 2, lines: ['path_outside: docs/superpowers/specs'] });
  });

  it('gate looks at the record as it will be, so content for the next state may already be filled in', () => {
    const repo = repository(), r = record('observe');
    r.history.pop(); r.state = 'ROOT_REVIEW';
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    save(repo, r);
    expect(enter(repo, 'OBSERVE_ONLY').code).toBe(0);
    expect(enter(repo, 'DESIGN')).toMatchObject({ code: 1, lines: expect.arrayContaining([`root_chosen: ${RECORD}`]) });
    expect(enter(repo, 'READY')).toMatchObject({ code: 1, lines: expect.arrayContaining([`history_edge: ${RECORD}`]) });
    expect(devloop(repo, 'gate', WP2, 'READY')).toEqual({ code: 2, lines: [`file_missing: docs/superpowers/work/${WP2}.json`] });
  });

  it('metrics report “no sample” instead of zero, and count each blocker once', () => {
    expect(metrics([], [], NOW)).toMatchObject({ recurrence: null, auditFixed: null, awaitingExposure: [], fallbacks: 0, rework: 0 });
    const waiting = edited('accepted', r => { r.landed = { commit: 'a'.repeat(40), at: at(9) }; moved(r, 10, 'AWAITING_EXPOSURE'); audits(r, { findings: [finding('open'), finding('open', { id: 'B2' })] }, { confirms: 1, findings: [finding('fixed'), finding('open', { id: 'B2' })] }); });
    const reworked = until('VERIFY', r => moved(r, 9, 'DESIGN'));
    const ledger = signal(V1, exposure('V1/e', 20, ['V1/a'], 0, 0), exposure('V1/f', 30, ['V1/a'], 2, 1), V2 && patch('V4/d', 40));
    expect(metrics([waiting, reworked], [ledger], NOW)).toMatchObject({ recurrence: { part: 1, whole: 1 }, auditFixed: { part: 1, whole: 2 }, awaitingExposure: [{ id: WP1, days: 1 }], pendingPatches: { [SIG]: 2 }, rework: 1, outcomes: { completed: 4 } });
  });
});

describe('devloop process: offline and read-only', () => {
  /** 檔案內容、權限與 index 的完整快照；`.git` 內只看會被唯讀命令意外更新的部分。 */
  function snapshot(dir: string, at = ''): string[] {
    return readdirSync(join(dir, at), { withFileTypes: true }).flatMap(entry => {
      const path = at ? `${at}/${entry.name}` : entry.name, full = join(dir, path);
      if (entry.isSymbolicLink()) return [`${path} -> ${readlinkSync(full)}`];
      return entry.isDirectory() ? [path, ...snapshot(dir, path)] : [`${path} ${lstatSync(full).mode} ${h(readFileSync(full))}`];
    }).sort();
  }
  function installed(repo: string, packages: string[] = ['tsx', 'zod', 'esbuild', '@esbuild', 'get-tsconfig', 'resolve-pkg-maps']): string {
    mkdirSync(join(repo, 'node_modules'));
    for (const name of packages) if (existsSync(join(REPO, 'node_modules', name))) symlinkSync(join(REPO, 'node_modules', name), join(repo, 'node_modules', name));
    return repo;
  }
  const cli = (repo: string, args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), ...args], { encoding: 'utf8', cwd: temp.tempDir('devloop-cwd-'), env: { PATH: process.env.PATH ?? '', HOME: temp.tempDir('devloop-home-'), ...env } });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const COMMANDS = [['status'], ['status', '--json'], ['digest', WP1], ['gate', WP1, 'ACCEPTED_OFFLINE']];

  it('runs in full and shallow repositories without changing a byte or the index', () => {
    const repo = repository();
    accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    const clone = join(temp.tempDir('devloop-shallow-'), 'clone');
    git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, clone);
    for (const [target, codes] of [[repo, [0, 0, 0, 0]], [clone, [1, 1, 0, 1]]] as const) {
      installed(target);
      const before = snapshot(target);
      expect(COMMANDS.map(args => cli(target, args).code)).toEqual(codes);
      expect(snapshot(target)).toEqual(before);
    }
  });

  it('needs its two packages inside the repository and says so without looking elsewhere', () => {
    for (const packages of [[], ['zod'], ['tsx', 'esbuild', '@esbuild', 'get-tsconfig', 'resolve-pkg-maps']]) {
      expect(cli(installed(repository(), packages), ['status'])).toEqual({ code: 2, out: '', err: 'tool_dependency_missing\n' });
    }
  });

  it('errors go to stderr with exit 2; a full report stays on stdout', () => {
    const repo = installed(repository());
    expect(cli(repo, ['gate', '../../x', 'READY'])).toEqual({ code: 2, out: '', err: 'usage\n' });
    put(repo, RECORD, '{');
    const report = cli(repo, ['status', '--json']);
    expect([report.code, report.err]).toEqual([2, '']);
    expect(JSON.parse(report.out)).toMatchObject({ errors: [{ code: 'json_invalid', at: RECORD }] });
  });

  it('runs git only with the listed read-only arguments, and never triggers configured programs', () => {
    const repo = installed(repository());
    accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    const bin = temp.tempDir('devloop-bin-'), log = join(bin, 'log'), marker = join(bin, 'triggered'), trap = join(bin, 'trap');
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n{ printf '%s\\037' "$@"; env | grep '^GIT_' | sort | tr '\\n' ' '; printf '\\n'; } >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    writeFileSync(trap, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    put(repo, '.git/info/attributes', '* filter=trap diff=trap\n');
    for (const [key, value] of [['core.fsmonitor', trap], ['filter.trap.clean', trap], ['filter.trap.smudge', trap], ['filter.trap.process', trap], ['filter.trap.required', 'true'], ['diff.external', trap], ['diff.trap.textconv', trap], ['alias.ls-files', `!${trap}`], ['core.pager', trap]] as const) git(repo, 'config', key, value);
    // 讓 index 的時間戳過期：會更新 index 的命令此時才會動作。
    put(repo, 'docs/other.md', FILES['docs/other.md']!);
    const before = snapshot(repo);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, GIT_DIR: '/nonexistent', GIT_EXTERNAL_DIFF: trap };
    expect(COMMANDS.map(args => cli(repo, args, env).code)).toEqual([0, 0, 0, 0]);
    expect(snapshot(repo)).toEqual(before);
    expect(existsSync(marker)).toBe(false);

    const oid = '[0-9a-f]{40}', shapes = [`rev-parse --verify --end-of-options (?:HEAD|${oid})\\^\\{commit\\}`, 'rev-parse --is-shallow-repository', `merge-base --is-ancestor ${oid} ${oid}`, `ls-tree -r -z ${oid}`, 'ls-files -z --cached(?: --others --exclude-standard)?', `cat-file blob ${oid}`];
    const allowed = new RegExp(`^--no-optional-locks -c core\\.fsmonitor=false -c core\\.quotePath=false (?:${shapes.join('|')})$`);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => { const parts = line.split('\x1f'); return { args: parts.slice(0, -1).join(' '), env: parts.at(-1)!.trim() }; });
    expect(calls.length).toBeGreaterThan(10);
    for (const one of calls) { expect(one.args).toMatch(allowed); expect(one.env).toBe('GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0'); }
  });

  it('imports only the listed built-ins, zod and files of its own directory', () => {
    const dir = join(REPO, 'scripts/devloop'), builtins = ['node:fs', 'node:path', 'node:crypto', 'node:url', 'node:child_process', 'zod'], problems: string[] = [];
    let relatives = 0;
    for (const name of readdirSync(dir).filter(file => /\.(?:ts|mjs)$/.test(file))) {
      const file = ts.createSourceFile(name, readFileSync(join(dir, name), 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        const isImport = ts.isImportDeclaration(node) || ts.isExportDeclaration(node), dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const target = isImport ? node.moduleSpecifier : dynamic ? node.arguments[0] : undefined;
        if (target && ts.isStringLiteralLike(target)) {
          if (target.text.startsWith('.')) {
            relatives++;
            const path = relative(dir, resolve(dir, target.text.replace(/\.js$/, '.ts')));
            if (path.startsWith('..') || path.includes(sep) || !existsSync(join(dir, path))) problems.push(`${name}: ${target.text}`);
          } else if (!builtins.includes(target.text)) problems.push(`${name}: ${target.text}`);
        } else if (dynamic && name !== 'run.mjs') problems.push(`${name}: 動態匯入`);
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    expect(problems).toEqual([]);
    expect(relatives).toBeGreaterThan(5);
  });

  it('the npm script points at the entry', () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts.devloop).toBe('node scripts/devloop/run.mjs');
    expect(readFileSync(join(REPO, '.gitignore'), 'utf8').split('\n')).toContain('.devloop/');
  });
});
