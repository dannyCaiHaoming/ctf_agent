import { describe, expect, it } from 'vitest';
import { acceptanceDigest, attribute, canonical, digestOf, keepsEveryLine, specDigest, type AcceptanceEntry } from '../../scripts/devloop/digest.js';
import { fallbackProblems, gate, intersects, ledgerRewrites, orphanProblems, type Facts } from '../../scripts/devloop/gate.js';
import type { Ancestry } from '../../scripts/devloop/git.js';
import { designOf, EDGES, lockOf, openBlockers, Signal, State, WorkRecord, type Audit, type Call } from '../../scripts/devloop/record.js';
import { append, at, auditCall, audits, authorization, call, check, codesOf, credit, edited, exposure, facts, finding, h, LAYERS, moved, patch, pin, POLICY, policy, RECORD, record, review, reviewed, reviewedAs, run, SIG, signal, SPEC, sync, until, V1, V2, WP1, WP2, yes, type Authorization, type Case, type Edit, type Event } from './helpers/devloop-repo.js';

// V29 §6.1：工作包紀錄、摘要與 gate 的純函式案例；需要 Git 的案例在 devloop-repo-checks.test.ts，命令列與子程序在 devloop-cli-and-process.test.ts。
// 共用的合成紀錄在 helpers/devloop-repo.ts。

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
    ['驗收前就填 landed', 'full', r => { r.landed = { commit: 'a'.repeat(40), at: at(9), verification: 1 }; }, 'landed_state'],
    ['從未驗收的 OBSERVE_ONLY 填 landed', 'observe', r => { r.landed = { commit: 'a'.repeat(40), at: at(30), verification: 1 }; }, 'landed_state'],
    ['從未驗收的 EXTERNAL_GAP 填 landed', 'observe', r => { r.history.at(-1)!.to = 'EXTERNAL_GAP'; r.state = 'EXTERNAL_GAP'; r.observation = null; r.landed = { commit: 'a'.repeat(40), at: at(30), verification: 1 }; }, 'landed_state'],
    ['從未驗收的 CLOSED_NO_CHANGE 填 landed', 'initial', r => { moved(r, 1, 'TRIAGE', 'CLOSED_NO_CHANGE'); r.landed = { commit: 'a'.repeat(40), at: at(30), verification: 1 }; }, 'landed_state'],
    ['驗收後退回設計再改為觀察，仍帶 landed', 'accepted', r => { moved(r, 20, 'BLOCKED_USER', 'DESIGN', 'ROOT_REVIEW', 'OBSERVE_ONLY'); r.observation = { question: 'x', metric: 'x', reopenWhen: 'x' }; r.landed = { commit: 'a'.repeat(40), at: at(30), verification: 1 }; }, 'landed_state'],
    ['landed 早於驗收', 'accepted', r => { r.landed = { commit: 'a'.repeat(40), at: at(7), verification: 1 }; }, 'landed_before_accepted'],
    ['pending 帶結束時間', 'accepted', r => { Object.assign(r.calls[1]!, { outcome: 'pending' }); }, 'call_pending'],
    ['非 pending 缺 workspace.after', 'accepted', r => { r.calls[1]!.workspace.after = null; }, 'call_pending'],
    ['拒絕而無理由', 'blocked', r => { Object.assign(r.calls[1]!, { endedAt: at(6), outcome: 'safety_refusal', termination: 'cancel_confirmed', workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } }); }, 'call_evidence'],
    ['結束早於開始', 'accepted', r => { r.calls[1]!.endedAt = at(4); }, 'call_time'],
    ['驗收結束早於開始', 'accepted', r => { r.verifications[0]!.endedAt = at(6); }, 'verification_time'],
    ['自審', 'accepted', r => { r.audits[0]!.reviewer = 'gemini-4-neon'; }, 'audit_self'],
    ['自審只差大小寫與空白', 'accepted', r => { r.audits[0]!.authors = [' Claude-Opus-5-6 ']; }, 'audit_self'],
    ['設計審計帶驗收摘要', 'accepted', r => { r.audits[0]!.acceptanceDigest = h('x'); }, 'audit_phase'],
    ['呼叫編號跳號', 'accepted', r => { r.calls[1]!.seq = 3; }, 'call_seq'],
    ['審計編號重複', 'accepted', r => { r.audits.push(r.audits[0]!); }, 'id_order'],
    ['審計指向不存在的呼叫', 'accepted', r => { r.audits[0]!.callSeq = 9; }, 'ref_call'],
    ['審計指向實作呼叫', 'accepted', r => { r.audits[0]!.callSeq = 2; }, 'ref_call'],
    ['驗收指向審計呼叫', 'accepted', r => { r.verifications[0]!.implementSeq = 1; }, 'ref_call'],
    ['回退指向審計呼叫', 'accepted', r => { Object.assign(r.calls[1]!, { fallbackOf: 1, priorOutcomeDisclosed: true }); }, 'ref_call'],
    ['手寫的驗收來源', 'accepted', r => { Object.assign(r.verifications[0]!, { capture: 'manual' }); }, 'Invalid literal value, expected "runner"'],
    ['回退未註明前次結果', 'accepted', r => { r.calls[1]!.fallbackOf = 1; }, 'call_fallback'],
    ['同一審計以同編號先 open 再 fixed', 'accepted', r => { r.audits[0]!.findings = [finding('open'), finding('fixed')]; }, 'audit_finding_duplicate'],
    ['確認審計重用原呼叫', 'accepted', r => { r.audits.push({ ...r.audits[0]!, id: 2, confirms: 1 }); }, 'audit_call_order'],
    ['確認審計引用較早的呼叫', 'accepted', r => { const { seq } = auditCall(r); r.audits[0]!.callSeq = seq; r.audits.push({ ...r.audits[0]!, id: 2, callSeq: 1, confirms: 1 }); }, 'audit_call_order'],
    ['呼叫開始時間倒退', 'accepted', r => { auditCall(r, { startedAt: at(4) }); }, 'call_order'],
    ['兩筆實作重疊', 'accepted', r => { r.calls[1]!.endedAt = at(8); call(r, { startedAt: at(7), endedAt: at(9) }); }, 'call_overlap'],
    ['前一筆仍為 pending 就再派實作', 'blocked', r => { call(r, { startedAt: at(7) }); }, 'call_overlap'],
    ['未確認停止就再派實作', 'accepted', r => { r.calls[1]!.termination = 'cancel_unconfirmed'; call(r, { termination: 'ended' }); }, 'call_overlap'],
    ['沒有改變行為卻要等曝露', 'brief', r => { r.exposure = { mode: 'signals' }; }, 'exposure_effect'],
    ['選了不改變行為的方案卻要等曝露', 'full', r => { if (r.root?.mode === 'full') for (const option of r.root.options) option.effect = 'none'; }, 'exposure_effect'],
    ['landed 引用不存在的驗收', 'accepted', r => { r.landed = { commit: 'a'.repeat(40), at: at(9), verification: 2 }; }, 'ref_verification'],
  ])('rejects %s', (_label, name, edit, code) => expect(codesOf(edited(name, edit))).toContain(code));

  it.each<[string, Case, (r: any) => void]>([
    ['未知欄位', 'initial', r => { r.extra = 1; }],
    ['巢狀未知欄位', 'full', r => { r.scope.facts.extra = 'no'; }],
    ['unavailable 帶計數', 'accepted', r => { r.calls[0].usage.input = 0; }],
    ['時間帶小數秒', 'accepted', r => { r.calls[1].endedAt = '2026-12-26T00:06:00.5Z'; }],
    ['時間帶時區位移', 'accepted', r => { r.calls[1].endedAt = '2026-12-26T00:06:00+08:00'; }],
    ['手填工作區的舊格式', 'full', r => { r.base.workspace = 'worktree'; }],
    ['以空的 refs 表示沒有新證據', 'full', r => { r.root.newEvidence = { text: '合成', refs: [] }; }],
    ['簡查沒有說明效果', 'brief', r => { delete r.root.effect; }],
    ['只計路徑的項目帶物件編號', 'full', r => { r.base.entries[0].kind = 'listed'; }],
    ['檔案項目沒有物件編號', 'full', r => { r.base.entries[0].oid = null; }],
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
      ACCEPTED_OFFLINE: ['DESIGN', 'IMPLEMENT', 'VERIFY', 'AWAITING_EXPOSURE', 'BLOCKED_USER'], AWAITING_EXPOSURE: ['EXPOSED', 'BLOCKED_USER'], EXPOSED: ['AWAITING_EXPOSURE', 'CONFIRMED', 'RECURRED', 'BLOCKED_USER'],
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
    const landed = { commit: 'a'.repeat(40), at: at(9), verification: 1 };
    expect(codesOf(edited('accepted', r => { r.landed = landed; moved(r, 10, 'AWAITING_EXPOSURE'); }))).toEqual([]);
    expect(codesOf(edited('accepted', r => moved(r, 10, 'AWAITING_EXPOSURE')))).toContain('need_landed');
    expect(codesOf(edited('accepted', r => { r.landed = landed; r.exposure = { mode: 'not_applicable', reason: '工具' }; moved(r, 10, 'AWAITING_EXPOSURE'); }))).toContain('need_landed');
    for (const back of [['VERIFY'], ['VERIFY', 'DESIGN'], ['IMPLEMENT'], ['DESIGN']] as State[][]) expect(codesOf(edited('accepted', r => { r.landed = landed; moved(r, 10, ...back); }))).toContain('landed_state');
  });

  it('a tooling package without expectations may enter AUDIT', () => {
    expect(codesOf(edited('full', r => { r.exposure = { mode: 'not_applicable', reason: '工具' }; r.expectations = []; }))).toEqual([]);
  });
});

// ---------- 審計累計 ----------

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
  it('a confirmation of only its own patch does not release someone else’s, but a recurrence still counts', () => {
    const own = patch('V3/c', 30, 'changes_default', WP1), more = patch('V4/d', 40, 'opt_in'), seen = (keys: string[], recurred = 0) => exposure('V3/e', 50, keys, 2, recurred);
    const locked = (...events: Event[]) => lockOf(signal(...events), WP1);
    // 自己的修補排在別人的之後，只證明自己有效；若以它的先後清除，等於自行解鎖。
    expect(locked(V1, V2, own, seen(['V3/c']))).toMatchObject({ locked: true, pendingPatches: ['V1/a', 'V2/b'] });
    expect(lockOf(signal(V1, V2, own, seen(['V3/c']))).locked).toBe(false);
    expect(locked(V1, V2, own, seen(['V2/b', 'V3/c'])).locked).toBe(false);
    expect(locked(V1, V2, own, more, seen(['V3/c', 'V2/b']))).toMatchObject({ locked: false, pendingPatches: ['V4/d'] });
    expect(locked(V1, own, seen(['V3/c'], 1))).toMatchObject({ locked: true, recurredAt: 50 });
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
    ['讀取題目材料', 'AUDIT', r => { yes(r, 'challengeMaterials'); }, {}, 'boundary_unsupported:scope.facts.challengeMaterials'],
    ['讀取憑證', 'AUDIT', r => { yes(r, 'credentials'); }, {}, 'boundary_unsupported:scope.facts.credentials'],
    ['A 級事實標成 B 級', 'AUDIT', r => { yes(r, 'containers'); }, {}, 'level_too_low:level'],
    ['A 級沒有授權', 'AUDIT', r => { r.level = 'A'; yes(r, 'network'); }, {}, 'authorization_missing:authorizations'],
    ['A 級授權綁定其他範圍', 'AUDIT', r => { r.level = 'A'; yes(r, 'network'); r.authorizations = [authorization(r, 'boundary_change', { binds: { scopeDigest: h('x') } })]; }, {}, 'authorization_missing:authorizations'],
    ['A 級規格檔不存在，授權也綁定空規格', 'AUDIT', r => { r.level = 'A'; yes(r, 'network'); r.authorizations = [authorization(r, 'boundary_change', { binds: { specDigest: null } })]; }, { specDigest: null }, 'authorization_missing:authorizations'],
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
    ['實作模型不是政策的首選', 'VERIFY', r => { r.calls[1]!.actor.model = 'claude-opus-5-6'; }, {}, 'implement_actor:calls.1'],
    ['實作設定不同', 'VERIFY', r => { r.calls[1]!.actor.options = { effort: 'low' }; }, {}, 'implement_actor:calls.1'],
    ['改動超出範圍', 'VERIFY', () => {}, { workspace: { acceptance: h('tree-1'), own: ['docs/x.md'], baselineChanged: [], testsReduced: [] } }, 'scope_changed:docs/x.md'],
    ['驗收失敗', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.exitCode = 1; }, {}, 'verification_invalid:exitCode'],
    ['驗收命令不同', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.command = 'npm test'; }, {}, 'verification_invalid:command'],
    ['執行中修改', 'ACCEPTED_OFFLINE', r => { r.verifications[0]!.digestBefore = h('tree-0'); }, {}, 'verification_invalid:changed_while_running'],
    ['收錄後修改', 'ACCEPTED_OFFLINE', () => {}, { workspace: { acceptance: h('tree-2'), own: [], baselineChanged: [], testsReduced: [] } }, 'acceptance_stale:verifications.0'],
    ['驗收後改範圍', 'ACCEPTED_OFFLINE', r => { r.scope!.read = ['docs/**']; }, {}, 'verification_invalid:digest'],
    ['驗收後又有新的實作', 'ACCEPTED_OFFLINE', r => { call(r, {}); }, {}, 'verification_invalid:implementSeq'],
    ...(['targetContact', 'realModelCalls', 'realRun'] as const).map((name): [string, State, Edit, Partial<Facts>, string] =>
      [`${name} 即使已授權邊界改動`, 'AUDIT', r => { r.level = 'A'; yes(r, name); r.authorizations = [authorization(r, 'boundary_change')]; }, {}, `boundary_unsupported:scope.facts.${name}`]),
    ['寫入不讀內容的目錄', 'AUDIT', r => { r.scope!.write.push('docs/gates/old/**'); }, {}, 'scope_unsupported:scope.write.2'],
    ['寫入範圍包含不讀內容的目錄', 'AUDIT', r => { r.scope!.write.push('docs/**'); }, {}, 'scope_unsupported:scope.write.2'],
    ...(['IMPLEMENT', 'VERIFY', 'POST_AUDIT', 'ACCEPTED_OFFLINE'] as const).map((state): [string, State, Edit, Partial<Facts>, string] =>
      [`${state} 期間基準與範圍重疊`, state === 'POST_AUDIT' ? 'VERIFY' : state, r => { if (state === 'POST_AUDIT') moved(r, 8, 'POST_AUDIT'); r.scope!.write.push('docs/other.md'); }, {}, 'baseline_overlap:docs/other.md']),
  ])('refuses: %s', (_label, state, edit, over, code) => expect(check(until(state, edit), facts(over))).toContain(code));

  it('A with a bound authorization passes AUDIT, and productMethodAssets alone stays B', () => {
    expect(check(until('AUDIT', r => { r.level = 'A'; yes(r, 'network'); r.authorizations = [authorization(r, 'boundary_change')]; }))).toEqual([]);
    expect(check(until('AUDIT', r => { yes(r, 'productMethodAssets'); }))).toEqual([]);
  });

  it('level C never reaches READY with B paths, mixed scopes, wide test patterns or reduced tests', () => {
    const ready = (write: string[], over: Partial<NonNullable<Facts['workspace']>> = {}) => check(edited('brief', r => { r.scope!.write = write; }), facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [], ...over } }));
    for (const write of [['apps/launcher/src/workbook.ts'], ['docs/a.md', 'scripts/x.sh'], ['tests/contract/**'], ['docs/**']]) expect(ready(write), write.join()).toContain('level_too_low:level');
    expect(ready(['docs/a.md'], { own: ['config/x.json'] })).toContain('level_too_low:level');
    expect(ready(['tests/contract/a.test.ts'], { testsReduced: ['tests/contract/a.test.ts'] })).toContain('test_removal_needs_b:tests/contract/a.test.ts');
  });

  it('asking the user is always possible, even when the invariants fail', () => {
    const r = until('IMPLEMENT', x => { yes(x, 'credentials'); x.blocked = { from: 'IMPLEMENT', code: 'boundary', needs: '確認' }; moved(x, 9, 'BLOCKED_USER'); });
    expect(check(r, facts({ baseAncestry: 'no', workspace: null }))).toEqual([]);
  });
});

/** 在既有審計之前插入一筆設計呼叫，其餘引用跟著後移。 */
function designedBefore(r: WorkRecord, endedAt: string): void {
  const [audit, ...rest] = r.calls as [Call, ...Call[]];
  const design: Call = { ...structuredClone(audit), role: 'design', actor: { provider: 'x', model: 'gemini-4-neon', options: {} }, startedAt: at(2), endedAt };
  r.calls = [design, audit, ...rest].map((c, i) => ({ ...c, seq: i + 1, fallbackOf: c.fallbackOf === null ? null : c.fallbackOf + 1 }));
  for (const x of r.audits) x.callSeq++;
  for (const x of r.verifications) x.implementSeq++;
}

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
    ['審計的 provider 不同', r => { r.calls[0]!.actor.provider = 'other'; }, {}, design('actor')],
    ['審計的 options 不同', r => { r.calls[0]!.actor.options = {}; }, {}, design('actor')],
    ['設計呼叫在審計開始後才結束', r => { designedBefore(r, at(4)); }, {}, design('order')],
  ])('refuses READY: %s', (_label, edit, over, code) => expect(check(until('READY', edit), facts(over))).toContain(code));

  it('an open major or note does not block', () => expect(check(until('READY', r => audits(r, { findings: [finding('open', { severity: 'major' }), finding('deferred', { id: 'N1', severity: 'note' })] })))).toEqual([]));

  it('handing over within the same second is fine; overlapping by a second is not', () => {
    const timed = (edit: Edit) => check(until('ACCEPTED_OFFLINE', edit));
    expect(timed(r => { designedBefore(r, at(3)); r.calls[1]!.endedAt = at(5); r.verifications[0]!.startedAt = at(6); })).toEqual([]);
    expect(timed(r => { r.calls[0]!.endedAt = '2026-12-26T00:05:01Z'; })).toEqual(['implement_before_audit:calls.1']);
    expect(timed(r => { r.verifications[0]!.startedAt = '2026-12-26T00:05:59Z'; })).toEqual(['verification_invalid:order']);
  });

  describe('the audit covers the root decision, not only the spec', () => {
    const OTHER = 'SIG-other', full = (r: WorkRecord) => { if (r.root?.mode !== 'full') throw new Error('案例應為完整審查'); return r.root; };
    /** 審計之後才改；其餘條件照樣成立。 */
    const later = (edit: Edit, again: Edit = () => {}) => {
      const r = until('READY');
      edit(r); again(r);
      return check(r, facts({ signals: new Map(r.signals.map(({ id }) => [id, { ...reviewedAs(r, signal(V1)), id }])) }));
    };
    const CHANGES: Array<[string, Edit]> = [
      ['換成未上鎖的訊號', r => { r.signals = [{ id: OTHER, patchKeys: [] }]; r.expectations[0]!.signal = OTHER; }],
      ['改選方案', r => { full(r).chosen = full(r).options.find(o => o.id !== full(r).chosen && o.effect !== 'none')!.id; }],
      ['newEvidence', r => { full(r).newEvidence = { text: '合成', refs: ['docs/new.md:1'] }; }], ['lockRationale', r => { full(r).lockRationale = '改寫'; }],
      ['expectations', r => { r.expectations[0]!.falsifier = '改寫'; }], ['exposure', r => { r.exposure = { mode: 'not_applicable', reason: '改寫' }; }],
    ];
    it.each(CHANGES)('refuses READY after changing: %s', (_label, edit) => expect(later(edit)).toEqual([design('design')]));
    it.each(CHANGES)('a confirming audit restores it: %s', (_label, edit) => {
      const confirmed: Edit = r => { const designDigest = digestOf(designOf(r)), { seq } = auditCall(r, { designDigest }); r.audits.push({ ...r.audits[0]!, id: 2, callSeq: seq, confirms: 1, designDigest }); credit(r); sync(r); };
      expect(later(edit, confirmed).filter(code => code.startsWith('design_audit_invalid'))).toEqual([]);
    });
    it('the level is covered too; patchKeys are not, because they are filled in on landing', () => {
      expect(later(r => { r.level = 'A'; r.authorizations = [authorization(r, 'boundary_change')]; for (const c of r.calls) c.dispatch.boundaryAuthorization = 1; })).toEqual([design('design')]);
      expect(later(r => { r.signals[0]!.patchKeys = ['V1/a']; })).toEqual([]);
    });
  });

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
  const confirm = (r: WorkRecord) => { const seq = auditCall(r, { specDigest: S2 }).seq; r.audits.push({ ...r.audits[0]!, id: 2, callSeq: seq, confirms: 1, specDigest: S2 }); credit(r); };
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
      r.audits.push({ ...r.audits[0]!, id: 2, phase: 'post_implementation', callSeq: c.seq, authors: ['gemini-4-neon', 'claude-sonnet-5-6'], acceptanceDigest: h('tree-1'), ...over });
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
      ['provider 不同', r => post(r, {}, { actor: { ...r.calls[0]!.actor, provider: 'other' } }), 'actor'], ['options 不同', r => post(r, {}, { actor: { ...r.calls[0]!.actor, options: {} } }), 'actor'],
      ['早於驗收結束', r => post(r, {}, { startedAt: at(7) }), 'order'], ['根源結論在審計後改變', r => post(r, { designDigest: h('x') }), 'design'],
    ])('refuses: %s', (_label, edit, code) => expect(accept(edit)).toContain(`post_audit_invalid:${code}`));
    it('cannot be written by the implementing model, or carry the design phase', () => {
      expect(codesOf(until('ACCEPTED_OFFLINE', r => post(r, { reviewer: 'claude-sonnet-5-6' })))).toContain('audit_self');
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
    for (const x of [other('READY'), other('ACCEPTED_OFFLINE'), other('VERIFY', r => { r.landed = { commit: 'a'.repeat(40), at: at(9), verification: 1 }; })]) expect(enter('VERIFY', x), x.state).toEqual([]);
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
  const against = (r: WorkRecord, ledger = locked, over: Partial<Facts> = {}, entering = true) => check(r, facts(over, reviewedAs(r, ledger)), entering);
  const design = (edit: Edit) => against(until('DESIGN', edit));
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
    const ready = (...list: Array<Partial<Audit>>) => against(until('READY', r => { root(fresh)(r); audits(r, ...list); }));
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
    const both = (edit: Edit, ledger = locked) => { const r = at_(edit), [enter, stay] = [true, false].map(entering => against(r, ledger, {}, entering)); expect(stay).toEqual(enter); return enter; };
    expect(both(() => {}, signal(V1))).toEqual([]);
    expect(both(() => {})).toEqual([`lock_new_evidence:${SIG}`, 'lock_audit_opinion:audits']);
    expect(both(root(fresh))).toEqual(['lock_audit_opinion:audits']);
    expect(both(r => audits(r, settled))).toEqual([`lock_new_evidence:${SIG}`]);
    expect(both(r => { root(fresh)(r); audits(r, settled); if (r.root?.mode === 'full') r.root.options[1]!.effect = 'opt_in'; })).toEqual(['lock_rationale:root.lockRationale']);
    expect(both(r => { root(fresh)(r); audits(r, settled); })).toEqual([]);
  });
  it('AUDIT checks the review but not yet the audit opinion', () => {
    expect(against(until('AUDIT'))).toEqual([`lock_new_evidence:${SIG}`]);
    expect(against(until('AUDIT', root(fresh)))).toEqual([]);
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

describe('devloop gate: ledger and record refer to each other', () => {
  const both = (r: WorkRecord) => { r.signals.push({ id: 'SIG-other', patchKeys: [] }); r.expectations.push({ ...r.expectations[0]!, signal: 'SIG-other' }); };
  it('a full review leaves its conclusion in every cited ledger once ROOT_REVIEW is over', () => {
    const inState = (r: WorkRecord, ledger: Signal) => check(r, facts({}, ledger));
    for (const r of [until('DESIGN'), until('READY'), until('ACCEPTED_OFFLINE'), record('observe')]) {
      const own = reviewedAs(r, signal(V1));
      expect(inState(r, own), r.state).toEqual([]);
      expect(inState(r, signal(V1)), r.state).toEqual([`review_event_missing:${SIG}`]);
      expect(inState(r, { ...own, events: own.events.map(e => e.type === 'review' ? { ...e, newEvidence: { text: '合成', refs: ['docs/x.md:1'] } } : e) }), r.state).toEqual([`review_event_mismatch:${SIG}`]);
      expect(inState(r, { ...own, events: own.events.map(e => e.type === 'review' ? { ...e, class: 'premise_expired' as const } : e) }), r.state).toEqual([`review_event_mismatch:${SIG}`]);
    }
    expect(inState(until('ROOT_REVIEW'), signal(V1))).toEqual([]);
    expect(inState(until('READY', r => { r.blocked = { from: 'READY', code: 'x', needs: 'x' }; moved(r, 9, 'BLOCKED_USER'); }), signal(V1))).toEqual([]);
  });
  it('two signals need two events, and the last one of each ledger counts', () => {
    const r = until('READY', both), with_ = (ledger: Signal) => check(r, facts({ signals: new Map([[SIG, reviewed(V1)], ['SIG-other', { ...ledger, id: 'SIG-other' }]]) }));
    expect(with_(reviewed())).toEqual([]);
    expect(with_(signal())).toEqual(['review_event_missing:SIG-other']);
    expect(with_(reviewed(review(`${WP1}/review-2`, 9, WP1, ['docs/x.md:1'])))).toEqual(['review_event_mismatch:SIG-other']);
  });
  it.each(['review-0', 'review-01', 'review-1x', 'note'])('a review keyed %s does not count', key => {
    expect(check(until('READY'), facts({}, signal(review(`${WP1}/${key}`, 1, WP1, null), V1)))).toContain(`review_event_missing:${SIG}`);
  });
  it('a ledger event naming this package has to be cited by it', () => {
    const orphan = (r: WorkRecord, signals: Array<[string, Signal]>) => check(r, facts({ signals: new Map(signals) })).filter(code => code.startsWith('ledger_orphan'));
    const mine = patch('V3/mine', 30, 'changes_default', WP1), seen = (key: string) => exposure(key, 40, ['V1/a'], 0, 0);
    expect(orphan(until('READY'), [[SIG, reviewed(V1, mine)]])).toEqual([`ledger_orphan:${SIG}:V3/mine`]);
    expect(orphan(until('READY', r => { r.signals[0]!.patchKeys = ['V3/mine']; }), [[SIG, reviewed(V1, mine)]])).toEqual([]);
    expect(orphan(until('READY'), [[SIG, reviewed(V1)], ['SIG-other', { ...reviewed(), id: 'SIG-other' }]])).toEqual([`ledger_orphan:SIG-other:${WP1}/review-1`]);
    for (const n of ['0', '01', '1x', '1', '1/2']) expect(orphan(until('READY'), [[SIG, reviewed(V1, seen(`${WP1}/exposure-${n}`))]]), n).toEqual([`ledger_orphan:${SIG}:${WP1}/exposure-${n}`]);
    // 沒有工作包編號的歷史事件，以及別的工作包的事件，都不是這一個的問題。
    expect(orphan(until('READY'), [[SIG, reviewed(V1, V2, seen('V1/e'), exposure(`${WP2}/exposure-9`, 50, ['V1/a'], 0, 0))]])).toEqual([]);
  });
  it('status checks every ledger against every record', () => {
    const r = until('READY'), all = (...events: Event[]) => orphanProblems([signal(V1, ...events)], new Map([[r.id, r]])).map(p => p.at);
    expect(all(review(`${WP1}/review-1`, 11, WP1, null))).toEqual([]);
    expect(all(review(`${WP2}/review-1`, 11, WP2, null), patch('V4/d', 40, 'opt_in', WP2), exposure(`${WP2}/exposure-1`, 50, ['V1/a'], 0, 0))).toEqual([`${SIG}:${WP2}/review-1`, `${SIG}:V4/d`, `${SIG}:${WP2}/exposure-1`]);
  });
  it('cited signals and patches are never dropped, not even while blocked or without an audit', () => {
    const drop = (committed: WorkRecord, over: Partial<Facts> = {}) => (edit: Edit) => { const now = structuredClone(committed); edit(now); return check(now, facts({ committed, ...over, signals: new Map(now.signals.map(({ id }) => [id, { ...reviewedAs(now, signal(V1)), id }])) })); };
    const lost: Edit = r => { r.signals.pop(); if (r.expectations.length > 1) r.expectations.pop(); };
    const C = edited('brief', r => { r.signals.push({ id: 'SIG-other', patchKeys: [] }); });
    expect(drop(C, { specDigest: null, workspace: null })(lost)).toEqual(['record_changed:signals']);
    const cBlocked = edited('brief', r => { r.signals.push({ id: 'SIG-other', patchKeys: [] }); r.blocked = { from: 'READY', code: 'x', needs: 'x' }; moved(r, 9, 'BLOCKED_USER'); });
    expect(drop(cBlocked)(lost)).toEqual(['record_changed:signals']);
    expect(drop(until('READY', r => { r.signals[0]!.patchKeys = ['V1/a']; }))(r => { r.signals[0]!.patchKeys = []; })).toEqual(['record_changed:signals']);
    expect(drop(until('READY'))(r => { r.signals[0]!.patchKeys = ['V1/a']; })).toEqual([]);
  });
});

describe('devloop gate: every dispatch is checked, not only the last one', () => {
  const { implementAB, implementC, implementFallback } = policy.roles;
  const good: Partial<Call> = { actor: structuredClone(implementAB) as Call['actor'], outcome: 'completed', outcomeEvidence: null, termination: 'ended' };
  const retry = (r: WorkRecord, over: Partial<Call> = {}) => { r.verifications[0]!.implementSeq = call(r, { ...good, ...over }).seq; };
  const dispatched = (edit: Edit, over: Partial<Facts> = {}, state: State = 'VERIFY') => check(until(state, edit), facts(over));

  it('a service failure may be followed by the same model', () => {
    expect(dispatched(r => { Object.assign(r.calls[1]!, { outcome: 'service_failure', outcomeEvidence: 'x' }); retry(r); })).toEqual([]);
  });
  it.each<[string, Call['actor']]>([['回退模型', implementFallback as Call['actor']], ['其他模型', { provider: 'x', model: 'other', options: {} }], ['相同模型、不同 options', { ...implementAB, options: {} } as Call['actor']]])('an unmarked dispatch to %s is not repaired by a later one', (_label, actor) => {
    expect(dispatched(r => { r.calls[1]!.actor = structuredClone(actor); retry(r); })).toEqual(['implement_actor:calls.1']);
    const A = (r: WorkRecord) => { r.level = 'A'; r.authorizations = [authorization(r, 'boundary_change')]; r.calls[1]!.actor = structuredClone(actor); retry(r); };
    expect(dispatched(A)).toEqual(['implement_actor:calls.1']);
    const C = edited('brief', r => {
      const from = until('VERIFY').calls[1]!, scopeDigest = digestOf(r.scope), one = { ...from, specDigest: null, scopeDigest, designDigest: digestOf(designOf(r)) };
      r.calls = [{ ...one, seq: 1, actor: structuredClone(actor) }, { ...one, seq: 2, startedAt: at(6), actor: structuredClone(implementC) as Call['actor'] }];
      moved(r, 5, 'IMPLEMENT', 'VERIFY');
    });
    expect(check(C, facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [] } }))).toEqual(['implement_actor:calls.0']);
  });

  describe('level C raised to B', () => {
    const raised = (edit: Edit = () => {}): Edit => r => {
      const [audit, implement] = r.calls as [Call, Call];
      r.calls = [{ ...structuredClone(implement), seq: 1, specDigest: null, actor: structuredClone(implementC) as Call['actor'], startedAt: at(2), endedAt: at(3) }, { ...audit, seq: 2 }, { ...implement, seq: 3 }];
      r.audits[0]!.callSeq = 2; r.verifications[0]!.implementSeq = 3; credit(r);
      edit(r);
    };
    it('keeps the earlier call as history once the first choice has done the work again', () => {
      expect(dispatched(raised())).toEqual([]);
      const waiting = raised(r => { r.calls.pop(); r.verifications = []; });
      expect(dispatched(waiting, {}, 'IMPLEMENT')).toEqual([]);
      expect(dispatched(waiting)).toContain('implement_actor:calls.0');
    });
    it('covers neither a call that had a spec nor level A', () => {
      const other = { provider: 'x', model: 'other', options: {} }, useOther: Edit = r => { r.calls[0]!.actor = structuredClone(other); r.audits[0]!.authors.push('other'); };
      expect(dispatched(raised(r => { useOther(r); r.calls[0]!.specDigest = SPEC; }))).toEqual(['implement_actor:calls.0']);
      expect(dispatched(raised(r => { useOther(r); r.level = 'A'; r.authorizations = [authorization(r, 'boundary_change', { at: at(1) })]; }))).toEqual(expect.arrayContaining(['implement_actor:calls.0']));
    });
  });

  it('each call is judged by the policy it was made under, and an unknown one is refused', () => {
    const older = structuredClone(policy); older.roles.implementFallback.model = 'older-fallback';
    const P = h('policy-0'), stale = (r: WorkRecord) => {
      Object.assign(r.calls[0]!, { policyDigest: P }); r.audits[0]!.policyDigest = P;
      Object.assign(r.calls[1]!, { policyDigest: P, outcome: 'service_failure', outcomeEvidence: 'x', workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } });
      call(r, { policyDigest: P, actor: structuredClone(older.roles.implementFallback) as Call['actor'], fallbackOf: 2, priorOutcomeDisclosed: true, outcome: 'completed', outcomeEvidence: null, workspace: { before: h('tree-0'), after: h('tree-1'), residue: 'kept' } });
      const { seq } = auditCall(r, { policyDigest: POLICY });
      r.audits.push({ ...r.audits[0]!, id: 2, callSeq: seq, confirms: 1, policyDigest: POLICY }); credit(r);
      retry(r, { policyDigest: POLICY });
    };
    expect(dispatched(stale, { policies: new Map([[POLICY, policy], [P, older]]) })).toEqual([]);
    expect(dispatched(stale, { policies: new Map([[POLICY, policy], [P, policy]]) })).toEqual(['fallback_invalid:calls.2:F10']);
    expect(dispatched(stale, { policies: new Map([[POLICY, policy]]) })).toEqual(['call_policy_unknown:calls.0', 'call_policy_unknown:calls.1', 'call_policy_unknown:calls.2']);
  });

  it('level A needs its boundary authorization before the dispatch, also when the level was set by hand', () => {
    const A = (over: Parameters<typeof authorization>[2] | null, edit: Edit = () => {}): Edit => r => { r.level = 'A'; edit(r); if (over) r.authorizations = [authorization(r, 'boundary_change', over)]; };
    // 審計在第 3 分鐘派出，它與實作的快照都引用同一筆授權。
    const cited = until('VERIFY', A({ at: at(3) }));
    expect([cited.calls.map(c => c.dispatch.boundaryAuthorization), check(cited)]).toEqual([[1, 1], []]);
    expect(dispatched(A({ at: at(3) }, r => { pin(r.calls[1]!, { boundaryAuthorization: null }); }))).toEqual(['authorization_late:calls.1']);
    expect(dispatched(A(null))).toEqual(['authorization_missing:authorizations', 'authorization_late:calls.1']);
    // 引用了錯誤的授權，由結構層拒絕。
    const wrong = (over: Parameters<typeof authorization>[2], edit: Edit = () => {}) => codesOf(until('VERIFY', A(over, r => { edit(r); pin(r.calls[1]!, { boundaryAuthorization: 1 }); })));
    expect(wrong({ at: at(5) })).toEqual([]);
    for (const over of [{ at: at(6) }, { binds: { scopeDigest: h('x') } }, { binds: { specDigest: h('x') } }]) expect(wrong(over)).toEqual(['ref_dispatch']);
    // 兩邊都沒有規格不算相符。
    expect(wrong({ binds: { specDigest: null } }, r => { r.calls[1]!.specDigest = null; })).toEqual(['ref_dispatch']);
  });
});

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
  const clean = { policy, designAuditValid: true };
  const failed = (r: WorkRecord) => check(r).filter(code => code.startsWith('fallback_invalid')).map(code => code.slice('fallback_invalid:'.length));
  const serviceFailure: Edit = r => { r.calls[1]!.outcome = 'service_failure'; };
  const followed: Edit = r => { r.verifications[0]!.implementSeq = call(r, { actor: structuredClone(policy.roles.implementAB) as Call['actor'], fallbackOf: null, priorOutcomeDisclosed: false, specDigest: SPEC, scopeDigest: digestOf(r.scope), policyDigest: POLICY, outcome: 'completed', outcomeEvidence: null, termination: 'ended', settings: { switchPrompt: 'none', globalConfigChanged: 'no' }, workspace: { before: h('tree-1'), after: h('tree-1'), residue: 'kept' } }).seq; };

  it.each(['safety_refusal', 'service_failure', 'unknown'] as const)('%s with every condition met needs no authorization', outcome => {
    expect(check(fallback(r => { r.calls[1]!.outcome = outcome; }))).toEqual([]);
  });

  it.each<[string, Edit, string]>([
    ['中斷的不是首選模型', r => { r.calls[1]!.actor.options = {}; }, 'F1'], ['範圍越界不回退', r => { r.calls[1]!.outcome = 'scope_violation'; }, 'F2'],
    ['未完成不回退', r => { r.calls[1]!.outcome = 'incomplete'; }, 'F2'],
    ['接受了模型切換', r => { r.calls[1]!.settings.switchPrompt = 'accepted'; }, 'F4'], ['設定是否改變不明', r => { r.calls[1]!.settings.globalConfigChanged = 'unknown'; }, 'F4'],
    ['有殘留', r => { r.calls[1]!.workspace.residue = 'kept'; }, 'F5'], ['聲稱乾淨但摘要不同', r => { r.calls[1]!.workspace.after = h('tree-9'); }, 'F5'],
    ['規格不同', r => { r.calls[1]!.specDigest = h('x'); }, 'F7'], ['範圍不同', r => { r.calls[1]!.scopeDigest = h('x'); }, 'F7'],
    ['政策不同', r => { r.calls[1]!.policyDigest = h('x'); }, 'F7'], ['正文不同', r => { r.calls[2]!.bodyDigest = h('x'); }, 'F7'],
    ['模型不符', r => { r.calls[2]!.actor.model = 'other'; }, 'F10'], ['provider 不符', r => { r.calls[2]!.actor.provider = 'other'; }, 'F10'], ['options 不符', r => { r.calls[2]!.actor.options = { variant: 'high' }; }, 'F10'],
    ['設計審計失效', r => audits(r, { findings: [finding('open')] }), 'F6'],
    ['中斷結束後、回退開始前工作區改變', r => { r.calls[2]!.workspace.before = h('tree-9'); }, 'F5'],
  ])('refuses: %s', (_label, edit, code) => {
    expect(failed(fallback(edit))).toEqual([`calls.2:${code}`]);
    // 後面再有一筆普通而完成的實作，也不能蓋掉已經發生的派單。
    expect(failed(fallback(r => { edit(r); followed(r); }))).toEqual([`calls.2:${code}`]);
  });

  it('a compliant fallback stays compliant after an ordinary implementation, but a refusal is not asked again', () => {
    expect(check(fallback(r => { serviceFailure(r); followed(r); }))).toEqual([]);
    expect(check(fallback(followed))).toEqual(['retry_refused:calls.3']);
  });

  describe('the audit has to be valid when the fallback is dispatched', () => {
    /** 先回退，之後才補上完整有效的審計與普通實作。 */
    const late = (vary: Edit, renewed: Partial<Audit> = {}) => check(fallback(r => {
      const valid = structuredClone(r.audits[0]!), clean = structuredClone(r.calls[0]!);
      serviceFailure(r);
      vary(r);
      const { seq } = append(r, clean, {});
      r.audits.push({ ...valid, id: 2, callSeq: seq, ...renewed }); credit(r);
      followed(r);
    }));
    it.each<[string, Edit, Partial<Audit>?]>([
      ['審計者不符政策', r => { r.audits[0]!.reviewer = 'other'; r.calls[0]!.actor.model = 'other'; }], ['審計呼叫未完成', r => { Object.assign(r.calls[0]!, { outcome: 'incomplete', outcomeEvidence: 'x' }); }],
      ['provider 不同', r => { r.calls[0]!.actor.provider = 'other'; }], ['options 不同', r => { r.calls[0]!.actor.options = {}; }],
      ['仍有未解決的 blocker', r => { r.audits[0]!.findings = [finding('open')]; }, { confirms: 1, findings: [finding('fixed')] }],
      ['審計結束晚於回退開始', r => { r.calls[0]!.endedAt = '2026-12-26T00:06:01Z'; }], ['審計的是其他內容', r => { r.audits[0]!.specDigest = h('x'); r.calls[0]!.specDigest = h('x'); }],
    ])('refuses: %s', (_label, vary, renewed) => expect(late(vary, renewed)).toEqual(['fallback_invalid:calls.2:F6']));
    it('refuses: 漏列設計者', () => {
      const r = fallback(x => { serviceFailure(x); designedBefore(x, at(3)); x.audits[0]!.authors = ['someone-else']; const { seq } = auditCall(x); x.audits.push({ ...x.audits[0]!, id: 2, callSeq: seq, authors: ['gemini-4-neon'] }); credit(x); followed(x); });
      expect(check(r)).toEqual(['fallback_invalid:calls.3:F6']);
    });
    it('a valid one passes', () => expect(late(() => {})).toEqual([]));
  });

  it('one interruption allows one fallback, also when the other one is still pending', () => {
    const pending: Partial<Call> = { outcome: 'pending', endedAt: null, termination: null, workspace: { before: h('tree-0'), after: null, residue: null } };
    const twice = (over: Partial<Call>) => fallback(x => { const first = x.calls.pop()!; x.calls.push({ ...structuredClone(first), ...over }, { ...first, seq: 4, startedAt: at(7) }); });
    // 第二筆跳過了較晚的第一筆回退，所以另有 F1；第一筆引用的是最近一筆，單獨證明 F8。
    expect(failed(twice({}))).toEqual(['calls.2:F8', 'calls.3:F1', 'calls.3:F8']);
    // 整份紀錄中，兩個寫入者重疊會先被結構拒絕；條件本身仍在函式層核對。
    const overlapping = twice(pending);
    expect(codesOf(overlapping)).toEqual(['call_overlap']);
    expect([2, 3].map(i => fallbackProblems(overlapping, overlapping.calls[i]!, clean))).toEqual([['F8'], ['F1', 'F8']]);
  });

  it('an interruption that never confirmed it stopped blocks every later writer', () => {
    const r = fallback(x => { x.calls[1]!.termination = 'cancel_unconfirmed'; });
    expect(codesOf(r)).toEqual(['call_overlap']);
    expect(fallbackProblems(r, r.calls[2]!, clean)).toEqual(['F3']);
    const late = fallback(x => { x.calls[1]!.endedAt = at(7); });
    expect(codesOf(late)).toEqual(['call_overlap']);
    expect(fallbackProblems(late, late.calls[2]!, clean)).toEqual(['F3']);
  });

  it.each<[Call['outcome'], string[]]>([['service_failure', []], ['safety_refusal', ['calls.4:F9']], ['scope_violation', ['calls.4:F9']], ['unknown', ['calls.4:F9']]])('an earlier %s of the fallback model', (outcome, codes) => {
    // 兩者之間再有一筆首選中斷作為來源，回退條件才只剩 F9。
    const r = fallback(x => {
      const last = x.calls.pop()!, origin = structuredClone(x.calls[1]!);
      x.calls.push({ ...structuredClone(last), fallbackOf: null, priorOutcomeDisclosed: false, outcome, outcomeEvidence: 'x', workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } }, { ...origin, seq: 4, startedAt: at(7), endedAt: at(7) }, { ...last, seq: 5, startedAt: at(7), fallbackOf: 4 });
    });
    expect(failed(r)).toEqual(codes);
  });

  it('a later refusal of the fallback model does not undo an earlier compliant fallback', () => {
    expect(failed(fallback(r => { call(r, { actor: structuredClone(FALLBACK) as Call['actor'], outcome: 'safety_refusal', outcomeEvidence: 'x' }); followed(r); }))).toEqual([]);
  });

  it('design calls have no fallback, a fallback starts from the level first choice, and the prior outcome must be disclosed', () => {
    const r = fallback(), input = clean, last = r.calls[2]!;
    const other = { ...r.calls[1]!, actor: structuredClone(policy.roles.audit) as Call['actor'] };
    expect(fallbackProblems({ ...r, calls: [r.calls[0]!, other, last] }, last, input)).toEqual(['F1']);
    expect(fallbackProblems({ ...r, calls: [r.calls[0]!, { ...r.calls[1]!, role: 'design' }, last] }, last, input)).toEqual(['F1']);
    expect(fallbackProblems(r, { ...last, priorOutcomeDisclosed: false }, input)).toEqual(['F11']);
  });

  describe('user authorization', () => {
    const sign = (over: Parameters<typeof authorization>[2] = {}): Edit => r => {
      const id = r.authorizations.length + 1, call_ = r.calls[2]!;
      r.authorizations.push(authorization(r, 'fallback', { id, consumedAt: at(6), ...over }));
      pin(call_, { fallbackAuthorizations: r.authorizations.flatMap(a => a.kind === 'fallback' ? [a.id] : []) });
    };
    const LEVELS: Array<[string, Edit]> = [
      ['A 級', r => { r.level = 'A'; yes(r, 'network'); }],
      ['productMethodAssets 為 yes 的 B 級', r => { yes(r, 'productMethodAssets'); }],
      ['敏感路徑沒有理由', r => { r.scope!.write.push('AGENTS.md'); }],
    ];
    /** 改了範圍，所有證據都要跟著綁到新的範圍，案例才只剩一個變因。 */
    const rebind = (edit: Edit): Edit => r => {
      edit(r);
      for (const x of [...r.calls, ...r.audits]) x.scopeDigest = digestOf(r.scope);
      // 派單快照的事實判斷與授權由 sync 依新的範圍推算。
      if (r.level === 'A') r.authorizations.push(authorization(r, 'boundary_change'));
    };
    it.each(LEVELS)('%s needs a consumed boundary authorization', (_label, edit) => {
      const attempt = (over?: Parameters<typeof authorization>[2] | null) => failed(fallback(r => { rebind(edit)(r); if (over !== null) sign(over)(r); }));
      const F6 = ['calls.2:F6'];
      expect(attempt(null)).toEqual(F6);
      expect(attempt()).toEqual([]);
      expect(attempt({ consumedAt: null })).toEqual(F6);
      // 派單後、回退結束前才消耗；以及中斷之前就取得。
      expect(attempt({ consumedAt: '2026-12-26T00:06:30Z' })).toEqual(F6);
      expect(attempt({ consumedAt: at(8) })).toEqual(F6);
      expect(attempt({ at: at(5) })).toEqual(F6);
      expect(attempt({ covers: ['settings'] })).toEqual(F6);
      expect(attempt({ binds: { callSeq: 3 } })).toEqual(F6);
      expect(attempt({ binds: { scopeDigest: h('x') } })).toEqual(F6);
      expect(attempt({ binds: { specDigest: h('x') } })).toEqual(F6);
    });
    it('releases only F4 and F6, never the audit, the A boundary change or the other conditions', () => {
      const both: Edit = sign({ covers: ['boundary', 'settings'] });
      expect(failed(fallback(r => { r.calls[1]!.settings.switchPrompt = 'accepted'; both(r); }))).toEqual([]);
      expect(failed(fallback(r => { audits(r, { findings: [finding('open')] }); both(r); }))).toEqual(['calls.2:F6']);
      expect(failed(fallback(r => { r.calls[1]!.outcome = 'scope_violation'; r.calls[1]!.workspace.residue = 'kept'; both(r); }))).toEqual(['calls.2:F2', 'calls.2:F5']);
      const noBoundaryChange = fallback(r => { rebind(LEVELS[0]![1])(r); r.authorizations = []; both(r); });
      expect(check(noBoundaryChange)).toContain('authorization_missing:authorizations');
    });
  });

  it('an accepted fallback always needs a post-implementation audit', () => {
    const r = fallback(x => { x.verifications[0]!.implementSeq = 3; moved(x, 9, 'ACCEPTED_OFFLINE'); });
    expect(check(r)).toEqual(['post_audit_invalid:missing']);
  });
});

// ---------- V31 §2.1–§2.2 ----------

describe('devloop gate: interruptions, retries and fallback at every level', () => {
  type Actor = Call['actor'];
  const ROLES = policy.roles, clone = <T,>(value: T): T => structuredClone(value);
  type Step = [who: 'first' | 'fallback', outcome: Call['outcome'], over?: Partial<Call>];
  /** `C` 沒有規格與審計；`Cs` 是帶規格、經過審計而未上鎖的 C 級。 */
  type Kind = 'B' | 'C' | 'Cs';
  const own: Partial<Facts> = { workspace: { acceptance: h('tree-1'), own: [], baselineChanged: [], testsReduced: [] } };
  const factsOf = (kind: Kind, over: Partial<Facts> = {}) => ({ ...own, ...(kind === 'C' ? { specDigest: null } : {}), ...over });
  /** 同一秒內依序派出的實作，內容全部相同；回退預設引用前一筆。最後進入 VERIFY。 */
  function sequence(kind: Kind, steps: Step[], edit: Edit = () => {}): WorkRecord {
    const template = until('VERIFY').calls[1]!;
    const fill: Edit = r => {
      if (kind !== 'B') { r.level = 'C'; r.scope!.write = ['docs/a.md']; }
      const scopeDigest = digestOf(r.scope), designDigest = digestOf(designOf(r)), first = clone(kind === 'B' ? ROLES.implementAB : ROLES.implementC) as Actor;
      r.calls = r.calls.filter(c => c.role !== 'implement');
      for (const x of [...r.calls, ...r.audits]) x.scopeDigest = scopeDigest;
      for (const [who, outcome, over] of steps) {
        const done = outcome === 'completed', seq = r.calls.length + 1;
        r.calls.push({ ...clone(template), seq, startedAt: at(5), endedAt: at(5), scopeDigest, designDigest, specDigest: kind === 'C' ? null : SPEC, actor: who === 'first' ? first : clone(ROLES.implementFallback) as Actor,
          fallbackOf: who === 'first' ? null : seq - 1, priorOutcomeDisclosed: who === 'fallback', outcome, outcomeEvidence: done ? null : '合成理由',
          workspace: { before: h('tree-0'), after: h(done ? 'tree-1' : 'tree-0'), residue: done ? 'kept' : 'clean' }, ...over });
      }
      edit(r);
      for (const c of r.calls) if (c.designDigest === designDigest) c.designDigest = digestOf(designOf(r));
    };
    return kind === 'C' ? edited('brief', r => { moved(r, 5, 'IMPLEMENT'); moved(r, 6, 'VERIFY'); fill(r); }) : until('VERIFY', r => { r.verifications = []; fill(r); });
  }
  const codes = (kind: Kind, steps: Step[], edit?: Edit, over?: Partial<Facts>) => check(sequence(kind, steps, edit), facts(factsOf(kind, over)));
  const implementOf = (r: WorkRecord, n: number) => r.calls.filter(c => c.role === 'implement')[n - 1]!;
  /** 案例中第 n 筆實作的位置；B 級與帶規格的 C 級前面有一筆審計。 */
  const place = (kind: Kind, n: number) => `calls.${n - (kind === 'C' ? 1 : 0)}`;
  const accept: Edit = r => {
    const last = r.calls.at(-1)!;
    r.verifications = [{ ...record('accepted').verifications[0]!, implementSeq: last.seq, specDigest: last.specDigest, scopeDigest: last.scopeDigest }];
    moved(r, 8, 'ACCEPTED_OFFLINE');
  };

  describe.each(['B', 'C', 'Cs'] as const)('level %s', kind => {
    it.each(['safety_refusal', 'service_failure', 'unknown'] as const)('%s, then the fallback, needs no authorization', outcome => {
      expect(codes(kind, [['first', outcome], ['fallback', 'completed']])).toEqual([]);
    });
    it.each<[string, Step[], Array<[n: number, code: string]>]>([
      ['首選故障 → 首選完成', [['first', 'service_failure'], ['first', 'completed']], []],
      ['首選故障 → 首選故障 → 首選', [['first', 'service_failure'], ['first', 'service_failure'], ['first', 'completed']], [[3, 'retry_exhausted']]],
      ['首選故障 → 首選故障 → 回退完成', [['first', 'service_failure'], ['first', 'service_failure'], ['fallback', 'completed']], []],
      ['首選故障 → 回退故障 → 首選', [['first', 'service_failure'], ['fallback', 'service_failure'], ['first', 'completed']], []],
      ['首選故障 → 首選故障 → 回退故障 → 首選', [['first', 'service_failure'], ['first', 'service_failure'], ['fallback', 'service_failure'], ['first', 'completed']], [[4, 'retry_exhausted']]],
      ['首選故障 → 首選完成 → 首選故障 → 首選', [['first', 'service_failure'], ['first', 'completed'], ['first', 'service_failure'], ['first', 'completed']], []],
      ['首選故障 → 首選未完成 → 首選故障 → 首選', [['first', 'service_failure'], ['first', 'incomplete'], ['first', 'service_failure'], ['first', 'completed']], []],
      ['首選故障 → 回退安全拒絕 → 首選', [['first', 'service_failure'], ['fallback', 'safety_refusal'], ['first', 'completed']], [[3, 'fallback_refused']]],
      ['首選故障 → 回退結果不明 → 首選', [['first', 'service_failure'], ['fallback', 'unknown'], ['first', 'completed']], [[3, 'fallback_refused']]],
      ['首選拒絕 → 首選', [['first', 'safety_refusal'], ['first', 'completed']], [[2, 'retry_refused']]],
      ['首選結果不明 → 首選', [['first', 'unknown'], ['first', 'completed']], [[2, 'retry_refused']]],
      ['首選拒絕 → 回退完成 → 首選', [['first', 'safety_refusal'], ['fallback', 'completed'], ['first', 'completed']], [[3, 'retry_refused']]],
      ['首選越界 → 首選', [['first', 'scope_violation'], ['first', 'completed']], [[2, 'scope_refused']]],
    ])('%s', (_label, steps, expected) => expect(codes(kind, steps)).toEqual(expected.map(([n, code]) => `${code}:${place(kind, n)}`)));
    it('首選故障 → 首選越界 → 回退：引用哪一筆都不成立', () => {
      const steps = (fallbackOf: number): Step[] => [['first', 'service_failure'], ['first', 'scope_violation'], ['fallback', 'completed', { fallbackOf }]], last = place(kind, 3), base = kind === 'C' ? 0 : 1;
      expect(codes(kind, steps(base + 1))).toEqual([`fallback_invalid:${last}:F1`, `scope_refused:${last}`]);
      expect(codes(kind, steps(base + 2))).toEqual([`fallback_invalid:${last}:F2`, `scope_refused:${last}`]);
    });

    const at_ = place(kind, 2), F = (code: string) => `fallback_invalid:${at_}:${code}`;
    it.each<[string, Edit, () => string[]]>([
      ['來源的 options 不同', r => { implementOf(r, 1).actor.options = { effort: 'x' }; }, () => [`implement_actor:${place(kind, 1)}`, F('F1')]],
      ['未完成不回退', r => { implementOf(r, 1).outcome = 'incomplete'; }, () => [F('F2')]],
      ['越界不回退', r => { implementOf(r, 1).outcome = 'scope_violation'; }, () => [F('F2'), `scope_refused:${at_}`]],
      ['接受了模型切換', r => { implementOf(r, 1).settings.switchPrompt = 'accepted'; }, () => [F('F4')]],
      ['有殘留', r => { implementOf(r, 1).workspace.residue = 'kept'; }, () => [F('F5')]],
      ['事實快照不清楚', r => { pin(implementOf(r, 2), { boundaryClear: false }); }, () => [`dispatch_mismatch:${at_}`, F('F6')]],
      ['正文不同', r => { implementOf(r, 1).bodyDigest = h('x'); }, () => [F('F7')]],
      ['根源結論不同', r => { implementOf(r, 1).designDigest = h('x'); }, () => [F('F7')]],
      ['回退到 A、B 級的首選', r => { implementOf(r, 2).actor = clone(ROLES.implementAB) as Actor; }, () => [F('F10')]],
      ['回退到 C 級的首選', r => { implementOf(r, 2).actor = clone(ROLES.implementC) as Actor; }, () => [F('F10')]],
      ['回退的 options 不同', r => { implementOf(r, 2).actor.options = { variant: 'low' }; }, () => [F('F10')]],
    ])('refuses a fallback: %s', (_label, edit, expected) => expect(codes(kind, [['first', 'service_failure'], ['fallback', 'completed']], edit)).toEqual(expected()));
    it('refuses the rest at the function level, where the structure would stop first', () => {
      const r = sequence(kind, [['first', 'service_failure'], ['fallback', 'completed']]), last = implementOf(r, 2), input = { policy, designAuditValid: true };
      expect(fallbackProblems(r, last, input)).toEqual([]);
      expect(fallbackProblems(r, last, { ...input, designAuditValid: false })).toEqual(['F6']);
      expect(fallbackProblems(r, { ...last, priorOutcomeDisclosed: false }, input)).toEqual(['F11']);
      const running = clone(r); implementOf(running, 1).termination = 'cancel_unconfirmed';
      expect(fallbackProblems(running, implementOf(running, 2), input)).toEqual(['F3']);
      const twice = clone(r); twice.calls.push({ ...clone(last), seq: twice.calls.length + 1 });
      expect([2, 3].map(n => fallbackProblems(twice, implementOf(twice, n), input))).toEqual([['F8'], ['F1', 'F8']]);
      const refused = sequence(kind, [['first', 'service_failure'], ['fallback', 'safety_refusal'], ['first', 'service_failure'], ['fallback', 'completed']]);
      expect(fallbackProblems(refused, implementOf(refused, 4), input)).toEqual(['F9']);
    });
  });

  it('a C fallback starts from the C model only', () => {
    expect(codes('C', [['first', 'safety_refusal', { actor: clone(ROLES.audit) as Actor }], ['fallback', 'completed']])).toEqual(['implement_actor:calls.0', 'fallback_invalid:calls.1:F1']);
  });

  describe('models and settings', () => {
    const older = clone(policy); older.roles.implementC.options = { effort: 'low' };
    const P0 = h('policy-0'), was = { policyDigest: P0, actor: clone(older.roles.implementC) as Actor };
    const both: Partial<Facts> = { policies: new Map([[POLICY, policy], [P0, older]]) };
    it('a service failure is not retried with other settings, even if each call matches its own policy', () => {
      expect(codes('C', [['first', 'service_failure', was], ['first', 'completed']], undefined, both)).toEqual(['retry_settings:calls.1']);
      expect(codes('C', [['first', 'service_failure', was], ['first', 'completed', was], ['first', 'completed']], undefined, both)).toEqual([]);
    });
    it('a refusal belongs to the model, whatever its options, policy, wording or spelling', () => {
      const again = (first: Partial<Call>, second: Partial<Call> = {}, over: Partial<Facts> = both) => codes('C', [['first', 'safety_refusal', first], ['first', 'completed', second]], undefined, over);
      expect(again(was)).toEqual(['retry_refused:calls.1']);
      expect(again({}, { bodyDigest: h('body-2') })).toEqual(['retry_refused:calls.1']);
      const spelled = { ...clone(ROLES.implementC), provider: ' ClaudeAgent ', model: 'CLAUDE-sonnet-5-6' } as Actor;
      expect(again({ actor: spelled })).toEqual(['implement_actor:calls.0', 'retry_refused:calls.1']);
    });
  });

  describe('what counts as the same work', () => {
    const S2 = h('spec-2');
    /** 首選被拒之後的歷史；全部發生在同一秒，只能以筆數分辨先後。 */
    const later = (path: State[], length: number, spec: string) => {
      const r = sequence('Cs', [['first', 'safety_refusal'], ['first', 'completed', { specDigest: spec }]], x => {
        x.history = x.history.slice(0, -1); x.state = 'IMPLEMENT';
        moved(x, 5, ...path); moved(x, 5, 'VERIFY');
        pin(implementOf(x, 1), { historyLength: 7 }); pin(implementOf(x, 2), { historyLength: length });
        x.spec!.digest = spec;
      });
      return check(r, facts(factsOf('Cs', { specDigest: spec })));
    };
    const redesign: State[] = ['DESIGN', 'AUDIT', 'READY', 'IMPLEMENT'];
    it('new content after passing DESIGN is new work, also within one second', () => expect(later(redesign, 11, S2)).toEqual([]));
    it.each<[string, State[], number, string]>([
      ['改了規格而沒有回到 DESIGN', [], 7, S2], ['回到 DESIGN 而內容沒有改變', redesign, 11, SPEC],
      ['兩筆都在回到設計之前派出', redesign, 7, S2],
    ])('%s: still the same work', (_label, path, length, spec) => expect(later(path, length, spec)).toEqual(['retry_refused:calls.2']));
    it('finishing other work in between does not clear a refusal', () => {
      const r = sequence('Cs', [['first', 'safety_refusal'], ['first', 'completed', { specDigest: S2 }], ['first', 'completed']], x => {
        x.history = x.history.slice(0, -1); x.state = 'IMPLEMENT';
        moved(x, 5, ...redesign, ...redesign); moved(x, 5, 'VERIFY');
        [7, 11, 15].forEach((historyLength, i) => pin(implementOf(x, i + 1), { historyLength }));
      });
      expect(check(r, facts(factsOf('Cs')))).toEqual(['retry_refused:calls.3']);
    });
  });

  describe('locks, upgrades and what follows a C fallback', () => {
    const steps: Step[] = [['first', 'safety_refusal'], ['fallback', 'completed']];
    const lockedNow = signal(V1, V2), settled = [finding('fixed', { id: 'L1', severity: 'note', ref: 'root.lock' })];
    const fresh: Edit = r => { if (r.root?.mode === 'full') r.root.newEvidence = { text: '合成', refs: ['docs/new.md:1'] }; };
    const locked = (r: WorkRecord) => facts(factsOf(r.spec ? 'Cs' : 'C'), reviewedAs(r, lockedNow));
    it('a locked C package may fall back once its audit is valid', () => {
      const r = sequence('Cs', steps, x => { fresh(x); x.audits[0]!.findings = settled; for (const n of [1, 2]) pin(implementOf(x, n), { auditRequired: true }); });
      expect(check(r, locked(r))).toEqual([]);
    });
    it('locking afterwards does not turn an earlier fallback into a violation; unlocking does not repair one', () => {
      const plain = sequence('C', steps);
      expect(check(plain, locked(plain))).toEqual(['design_audit_invalid:missing', 'lock_audit_required:history', 'lock_full_review:root.mode', 'lock_audit_opinion:audits', 'implement_before_audit:calls.1']);
      expect(codes('C', steps, r => { pin(implementOf(r, 2), { auditRequired: true }); })).toEqual(['fallback_invalid:calls.1:F6']);
    });
    it('an audit that exists has to be valid even when it was not required', () => {
      expect(codes('Cs', steps, r => { r.audits[0]!.findings = [finding('open')]; })).toEqual(['fallback_invalid:calls.2:F6', 'design_audit_invalid:blocker']);
    });
    it('a C fallback is accepted without a post-implementation audit, until the root decision changes', () => {
      const done = () => sequence('C', steps, accept), f = facts(factsOf('C'));
      expect(check(done(), f)).toEqual([]);
      const rewrites: Edit[] = [r => { if (r.root?.mode === 'brief') r.root.premise.text = '改寫'; }, r => { r.expectations.push({ signal: SIG, denominator: 'x', expectedChange: 'x', noRegression: 'x', falsifier: 'x' }); }];
      for (const rewrite of rewrites) { const r = done(); rewrite(r); expect(check(r, f)).toEqual(['implement_stale:calls.1']); }
    });
    it('filling in a pending result cannot touch what was known at dispatch', () => {
      const now = sequence('C', steps), before = clone(now);
      Object.assign(implementOf(before, 2), { outcome: 'pending', endedAt: null, termination: null, workspace: { before: h('tree-0'), after: null, residue: null } });
      before.history.pop(); before.state = 'IMPLEMENT';
      const against = (edit: Edit) => { const r = clone(now); edit(r); return check(r, facts(factsOf('C', { committed: before }))); };
      expect(against(() => {})).toEqual([]);
      expect(against(r => { implementOf(r, 2).dispatch.promptDigest = h('x'); })).toEqual(['append_only:calls.1']);
      expect(against(r => { for (const n of [1, 2]) implementOf(r, n).designDigest = h('x'); })).toEqual(['append_only:calls.0', 'append_only:calls.1', 'implement_stale:calls.1']);
    });

    /** 沒有規格的 C 級先回退完成，再回 DESIGN 升為 B 級、補規格與審計，由 B 級首選重做。 */
    const raised = (level: 'A' | 'B', spec: string | null, redo = true) => {
      const early = sequence('C', steps).calls, late = until('VERIFY').calls;
      return edited('accepted', r => {
        const scopeDigest = digestOf(r.scope), S = (states: State[], minute: number) => moved(r, minute, ...states);
        r.level = level; r.history = r.history.slice(0, 4); r.state = 'DESIGN'; r.verifications = [];
        S(['READY', 'IMPLEMENT'], 2); S(['DESIGN', 'AUDIT'], 3); S(['READY'], 4); S(['IMPLEMENT'], 5); S(['VERIFY'], 6);
        r.calls = [...early.map(c => ({ ...clone(c), startedAt: at(2), endedAt: at(2), specDigest: spec, scopeDigest: h('scope-0') })), { ...clone(late[0]!), seq: 3, scopeDigest }, ...(redo ? [{ ...clone(late[1]!), seq: 4, scopeDigest }] : [])];
        for (const c of r.calls.slice(0, 2)) pin(c, { historyLength: 6, auditRequired: spec !== null });
        r.audits[0]!.callSeq = 3; credit(r);
        if (level === 'A') { r.authorizations = [authorization(r, 'boundary_change')]; }
      });
    };
    it('C without a spec may be raised to B: the old fallback stays history, and still calls for a post-implementation audit', () => {
      const r = raised('B', null);
      expect(check(r)).toEqual([]);
      const done = clone(r); accept(done);
      expect(check(done)).toEqual(['post_audit_invalid:missing']);
    });
    it('the old fallback is no result for the raised package', () => {
      expect(check(raised('B', null, false))).toEqual(['implement_actor:calls.1', 'implement_stale:calls.1', 'implement_before_audit:calls.1']);
    });
    it('C with a spec still needs its audit, and raising to A leaves the old dispatch snapshots', () => {
      expect(check(raised('B', SPEC))).toEqual(['implement_actor:calls.0', 'fallback_invalid:calls.1:F1', 'fallback_invalid:calls.1:F6']);
      expect(check(raised('A', SPEC))).toEqual(['implement_actor:calls.0', 'fallback_invalid:calls.1:F1', 'fallback_invalid:calls.1:F6']);
      expect(check(raised('A', null))).toEqual(['dispatch_mismatch:calls.0', 'implement_actor:calls.0', 'dispatch_mismatch:calls.1', 'fallback_invalid:calls.1:F1']);
    });
  });

  describe('which authorization releases what', () => {
    const steps: Step[] = [['first', 'service_failure'], ['fallback', 'completed']];
    /** 依序加入回退授權，並由回退呼叫選取 `cite`（預設全部）。 */
    const grant = (list: Array<Parameters<typeof authorization>[2]>, cite?: number[]): Edit => r => {
      const callSeq = implementOf(r, 1).seq;
      list.forEach((over, i) => r.authorizations.push(authorization(r, 'fallback', { id: i + 1, at: at(5), consumedAt: at(5), ...over, binds: { callSeq, ...over?.binds } })));
      pin(implementOf(r, 2), { fallbackAuthorizations: cite ?? list.map((_, i) => i + 1) });
    };
    const switched: Edit = r => { implementOf(r, 1).settings.globalConfigChanged = 'yes'; };
    const assets: Edit = r => { yes(r, 'productMethodAssets'); for (const x of [...r.calls, ...r.audits]) x.scopeDigest = digestOf(r.scope); };
    const all = (...edits: Edit[]): Edit => r => { for (const edit of edits) edit(r); };
    it('C without a spec: a settings authorization bound to “no spec”', () => {
      expect(codes('C', steps, switched)).toEqual(['fallback_invalid:calls.1:F4']);
      expect(codes('C', steps, all(switched, grant([{ covers: ['settings'] }])))).toEqual([]);
      expect(codes('C', steps, all(switched, grant([{ covers: ['settings'], binds: { specDigest: SPEC } }])))).toEqual(['fallback_invalid:calls.1:F4']);
    });
    it('B: one authorization for both items, or two for one each', () => {
      const need = all(assets, switched);
      expect(codes('B', steps, need)).toEqual(['fallback_invalid:calls.2:F4', 'fallback_invalid:calls.2:F6']);
      expect(codes('B', steps, all(need, grant([{ covers: ['boundary', 'settings'] }])))).toEqual([]);
      expect(codes('B', steps, all(need, grant([{ covers: ['boundary'] }, { covers: ['settings'] }])))).toEqual([]);
      expect(codes('B', steps, all(need, grant([{ covers: ['boundary'] }, { covers: ['settings'] }], [1])))).toEqual(['fallback_invalid:calls.2:F4']);
      expect(codes('B', steps, all(need, grant([{ covers: ['boundary', 'settings'] }], [])))).toEqual(['fallback_invalid:calls.2:F4', 'fallback_invalid:calls.2:F6']);
      expect(codes('B', steps, all(assets, grant([{ covers: ['boundary'], binds: { specDigest: null } }])))).toEqual(['fallback_invalid:calls.2:F6']);
    });
    it('the structure refuses reuse, duplicates, other kinds and citations outside a fallback', () => {
      const refused = (steps_: Step[], edit: Edit) => codesOf(sequence('B', steps_, edit)), one = grant([{ covers: ['settings'] }]);
      expect(refused(steps, one)).toEqual([]);
      expect(refused([...steps, ['fallback', 'completed']], r => { one(r); pin(implementOf(r, 3), { fallbackAuthorizations: [1] }); })).toEqual(['authorization_reused']);
      expect(refused(steps, r => { one(r); pin(implementOf(r, 2), { fallbackAuthorizations: [1, 1] }); })).toEqual(['ref_dispatch']);
      expect(refused(steps, r => { one(r); pin(implementOf(r, 2), { fallbackAuthorizations: [2] }); })).toEqual(['ref_dispatch']);
      expect(refused(steps, r => { r.authorizations = [authorization(r, 'boundary_change')]; pin(implementOf(r, 2), { fallbackAuthorizations: [1] }); })).toEqual(['ref_dispatch']);
      expect(refused(steps, r => { one(r); pin(implementOf(r, 1), { fallbackAuthorizations: [1] }); pin(implementOf(r, 2), { fallbackAuthorizations: [] }); })).toEqual(['ref_dispatch']);
    });
    it('changing method assets is never level C', () => {
      const r = edited('brief', x => { yes(x, 'productMethodAssets'); });
      expect(check(r, facts(factsOf('C')))).toEqual(['level_too_low:level']);
    });
  });

  describe('what was known at dispatch is kept apart from what is current', () => {
    const steps: Step[] = [['first', 'service_failure'], ['fallback', 'completed']];
    const mismatch = (list: string[]) => list.filter(code => code.startsWith('dispatch_mismatch'));
    it('later changes of scope, path levels or the workspace leave earlier calls alone', () => {
      // 範圍已改變：舊呼叫的事實無法重算，只採用快照。
      expect(mismatch(codes('C', steps, r => { for (const c of r.calls) { c.scopeDigest = h('scope-0'); pin(c, { boundaryClear: false }); } }))).toEqual([]);
      // 政策日後把這個檔案改為敏感；呼叫依它當時的政策判斷。
      const newer = clone(policy); newer.paths.push({ path: 'docs/a.md', level: 'B', sensitive: true });
      const P2 = h('policy-9'), f: Partial<Facts> = { policy: newer, policyDigest: P2, policies: new Map([[POLICY, policy], [P2, newer]]) };
      expect(codes('C', steps, undefined, f)).toEqual(['level_too_low:level', 'sensitive_rationale:scope.boundaryRationale', 'implement_stale:calls.1']);
      expect(mismatch(codes('C', steps, r => { for (const c of r.calls) c.policyDigest = P2; }, f))).toEqual(['dispatch_mismatch:calls.0', 'dispatch_mismatch:calls.1']);
      expect(codes('B', steps, undefined, { workspace: { acceptance: h('tree-1'), own: ['AGENTS.md'], baselineChanged: [], testsReduced: [] } })).toEqual(['sensitive_rationale:scope.boundaryRationale', 'scope_changed:AGENTS.md']);
    });
    it('refuses a snapshot that differs from what can be recomputed', () => {
      expect(codes('B', [['first', 'completed']], r => { pin(implementOf(r, 1), { boundaryClear: false }); })).toEqual(['dispatch_mismatch:calls.1']);
      expect(codes('B', [['first', 'completed']], r => { pin(implementOf(r, 1), { auditRequired: false }); })).toEqual(['dispatch_mismatch:calls.1']);
      expect(codes('B', [['first', 'completed']], r => { pin(implementOf(r, 1), { audit: null }); })).toEqual(['dispatch_mismatch:calls.1']);
      expect(codes('B', [['first', 'completed']], r => { pin(r.calls[0]!, { boundaryClear: false }); })).toEqual(['dispatch_mismatch:calls.0']);
      const twice = until('VERIFY', r => { const implement = r.calls.pop()!; r.verifications = []; audits(r, {}, { confirms: 1 }); append(r, implement, {}); pin(r.calls[2]!, { audit: 1 }); });
      expect(check(twice)).toEqual(['dispatch_mismatch:calls.2']);
    });
    it.each<[string, Edit]>([
      ['有規格摘要而沒有路徑', r => { pin(implementOf(r, 1), { specPath: null }); }], ['沒有規格摘要而有路徑', r => { implementOf(r, 1).specDigest = null; pin(implementOf(r, 1), { specPath: 'docs/a.md' }); }],
      ['筆數遞減', r => { pin(implementOf(r, 1), { historyLength: 7 }); pin(implementOf(r, 2), { historyLength: 6 }); }], ['筆數超出', r => { pin(implementOf(r, 2), { historyLength: 9 }); }],
      ['筆數指向較晚的轉移', r => { pin(implementOf(r, 2), { historyLength: 8 }); }], ['筆數早於已發生的轉移', r => { pin(implementOf(r, 1), { historyLength: 5 }); pin(implementOf(r, 2), { historyLength: 5 }); }],
      ['審計呼叫帶實作的欄位', r => { pin(r.calls[0]!, { auditRequired: true }); }], ['審計呼叫引用審計', r => { pin(r.calls[0]!, { audit: 1 }); }], ['實作帶確認對象', r => { pin(implementOf(r, 1), { confirms: 1 }); }],
      ['引用不存在的審計', r => { pin(implementOf(r, 1), { audit: 2 }); }], ['確認不存在的審計', r => { pin(r.calls[0]!, { confirms: 2 }); r.audits[0]!.confirms = 2; }],
    ])('the structure refuses: %s', (_label, edit) => expect(codesOf(sequence('B', steps, edit))).toContain('ref_dispatch'));
    it('a spec that only moved is another file: F7, and no current evidence', () => {
      const moved_ = 'docs/superpowers/specs/moved.md';
      expect(codes('B', steps, r => { pin(implementOf(r, 1), { specPath: moved_ }); })).toEqual(['fallback_invalid:calls.2:F7']);
      const r = sequence('B', steps); r.spec!.path = moved_;
      expect(check(r, facts(factsOf('B')))).toEqual(['design_audit_invalid:path', 'implement_stale:calls.2']);
    });
    it('the confirmed audit is fixed when the audit is dispatched', () => {
      const r = until('READY', x => audits(x, {}, { confirms: 1 }));
      expect(codesOf(r)).toEqual([]);
      r.audits[1]!.confirms = null;
      expect(codesOf(r)).toEqual(['audit_confirms']);
    });
  });
});

describe('devloop gate: audits that were dispatched or recorded, required or not', () => {
  const PENDING: Partial<Call> = { outcome: 'pending', endedAt: null, termination: null, workspace: { before: h('tree-1'), after: null, residue: null } };
  const review_ = (r: WorkRecord, over: Partial<Call> = {}) => auditCall(r, { role: 'review', startedAt: at(8), endedAt: at(8), ...over });
  const post = (r: WorkRecord, findings: Audit['findings'] = [], over: Partial<Audit> = {}) => {
    const { seq } = review_(r);
    r.audits.push({ ...r.audits[0]!, id: r.audits.length + 1, phase: 'post_implementation', callSeq: seq, authors: ['gemini-4-neon', 'claude-sonnet-5-6'], acceptanceDigest: h('tree-1'), findings, ...over });
  };
  const sensitive: Edit = r => { r.scope!.write.push('AGENTS.md'); r.scope!.boundaryRationale = '只改文字'; for (const x of [...r.calls, ...r.audits, ...r.verifications]) x.scopeDigest = digestOf(r.scope); };
  const land = (edit: Edit) => check(until('ACCEPTED_OFFLINE', r => { edit(r); r.landed = { commit: 'a'.repeat(40), at: at(9), verification: 1 }; }), facts({ committed: until('ACCEPTED_OFFLINE', edit) }));
  const both = (edit: Edit) => { const r = until('ACCEPTED_OFFLINE', edit), [enter, stay] = [true, false].map(entering => check(r, facts(), entering)); expect(stay).toEqual(enter); return [enter, land(edit)]; };

  it.each<[string, Edit]>([['必要', sensitive], ['非必要', () => {}]])('a second post-implementation audit cannot be left out (%s)', (_label, base) => {
    const code = ['audit_unrecorded:calls.3'];
    expect(both(r => { base(r); post(r); })).toEqual([[], []]);
    expect(both(r => { base(r); post(r); review_(r, PENDING); })).toEqual([code, code]);
    expect(both(r => { base(r); post(r); review_(r); })).toEqual([code, code]);
    // 沒有完成的審計沒有意見可以收錄。
    expect(both(r => { base(r); post(r); review_(r, { outcome: 'service_failure', outcomeEvidence: 'x' }); })).toEqual([[], []]);
    expect(both(r => { base(r); post(r); post(r); })).toEqual([[], []]);
    expect(both(r => { base(r); post(r); post(r, [finding('open')]); })).toEqual([['post_audit_invalid:blocker'], ['post_audit_invalid:blocker']]);
  });
  it('an unrecorded design audit blocks every state from READY on, but neither asking nor going back', () => {
    for (const state of ['READY', 'IMPLEMENT', 'VERIFY', 'ACCEPTED_OFFLINE'] as const) for (const over of [{}, PENDING]) {
      const r = until(state, x => { x.calls = x.calls.slice(0, 1); auditCall(x, { startedAt: at(4), endedAt: at(4), ...over }); if (state !== 'READY') { const c = append(x, until('VERIFY').calls[1]!, { startedAt: at(5), endedAt: at(6) }); x.verifications[0]!.implementSeq = c.seq; } else x.verifications = []; });
      expect(check(r), state).toEqual(['audit_unrecorded:calls.1']);
      for (const to of state === 'READY' ? ['BLOCKED_USER', 'DESIGN'] as const : ['BLOCKED_USER'] as const) {
        const next = structuredClone(r); if (to === 'BLOCKED_USER') next.blocked = { from: state, code: 'x', needs: 'x' };
        moved(next, 20, to);
        expect(check(next), `${state} ${to}`).toEqual([]);
      }
    }
  });
  it('a blocker of a voluntary audit stays until the same id is settled; a stale voluntary audit without one does not matter', () => {
    const open = ['post_audit_invalid:blocker'], settle = (disposition: 'fixed' | 'rejected') => (r: WorkRecord) => { post(r, [finding('open')]); post(r, [finding(disposition)], { confirms: 2 }); };
    expect(both(r => post(r, [finding('open')]))).toEqual([open, open]);
    expect(both(r => { post(r, [finding('open')]); post(r); })).toEqual([open, open]);
    expect(both(r => { post(r, [finding('open')]); post(r, [finding('open', { severity: 'note' })]); })).toEqual([open, open]);
    expect(both(r => { post(r, [finding('open')]); post(r, [finding('fixed', { id: 'B2' })]); })).toEqual([open, open]);
    for (const disposition of ['fixed', 'rejected'] as const) expect(both(settle(disposition))).toEqual([[], []]);
    expect(both(r => post(r, [], { acceptanceDigest: h('tree-0') }))).toEqual([[], []]);
  });
  it('the same content that failed first needs an explanation', () => {
    const verified = (first: Partial<WorkRecord['verifications'][number]>, last: Partial<WorkRecord['verifications'][number]> = {}) => check(until('ACCEPTED_OFFLINE', r => { const v = r.verifications[0]!; r.verifications = [{ ...v, exitCode: 1, ...first }, { ...v, id: 2, ...last }]; }));
    expect(verified({})).toEqual(['flake_missing:verifications.1']);
    expect(verified({}, { flakes: [{ test: 'synthetic', failures: 1, reruns: 1, workPackage: null }] })).toEqual([]);
    for (const other of [{ exitCode: 0 }, { digestBefore: h('tree-0') }, { digestBefore: h('tree-0'), digestAfter: h('tree-0') }, { specDigest: h('x') }, { scopeDigest: h('x') }, { policyDigest: h('x') }]) expect(verified(other), JSON.stringify(other)).toEqual([]);
    expect(verified({}, { exitCode: 2 })).toEqual(['verification_invalid:exitCode']);
  });
  it('the package directory is never a write target', () => {
    for (const write of ['docs/superpowers/work/**', RECORD, 'docs/superpowers/**']) {
      expect(check(edited('brief', r => { r.scope!.write = [write]; }), facts({ specDigest: null, workspace: { acceptance: h('x'), own: [], baselineChanged: [], testsReduced: [] } })), write).toEqual(['scope_unsupported:scope.write.0']);
    }
  });
  it('every fact that is yes says what it involves, exactly once, and no other fact does', () => {
    const detail = (edit: Edit) => check(until('AUDIT', edit)), missing = ['fact_detail:scope.facts.productMethodAssets'];
    expect(detail(r => { r.scope!.facts.productMethodAssets = 'yes'; })).toEqual(missing);
    expect(detail(r => { yes(r, 'productMethodAssets'); r.scope!.factDetails.push({ fact: 'productMethodAssets', detail: '另一筆' }); })).toEqual(missing);
    expect(detail(r => { r.scope!.factDetails = [{ fact: 'productMethodAssets', detail: '多出' }]; })).toEqual(missing);
  });
});

// ---------- 曝露期 ----------

const developing = facts;
describe('devloop gate: accepted but not landed', () => {
  const S2 = h('spec-2'), f = (over: Partial<Facts> = {}) => facts({ specDigest: S2, ...over });
  const back = (to: State, edit: Edit = () => {}) => until('ACCEPTED_OFFLINE', r => { moved(r, 9, to); edit(r); });
  it('may return as far as the change requires, and is judged there', () => {
    expect(check(back('DESIGN'), f())).toEqual([]);
    expect(check(back('IMPLEMENT'), f())).toEqual(expect.arrayContaining(['design_audit_invalid:digest', 'spec_changed:spec.digest']));
    for (const to of ['IMPLEMENT', 'VERIFY'] as const) expect(check(back(to)), to).toEqual([]);
  });
  it('a changed spec goes through the audit again and reaches acceptance', () => {
    const r = back('DESIGN', x => {
      x.spec!.digest = S2;
      const { seq } = auditCall(x, { specDigest: S2, startedAt: at(10), endedAt: at(11) });
      x.audits.push({ ...x.audits[0]!, id: 2, callSeq: seq, confirms: 1, specDigest: S2 }); credit(x);
      const again = call(x, { specDigest: S2, startedAt: at(12), endedAt: at(13) }).seq;
      x.verifications.push({ ...x.verifications[0]!, id: 2, implementSeq: again, specDigest: S2, startedAt: at(14), endedAt: at(15) });
      moved(x, 16, 'AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'ACCEPTED_OFFLINE');
    });
    expect(check(r, f())).toEqual([]);
  });
  it('is closed once it has landed', () => {
    for (const to of ['DESIGN', 'IMPLEMENT', 'VERIFY'] as const) expect(codesOf(back(to, r => { r.landed = { commit: 'a'.repeat(40), at: at(8), verification: 1 }; })), to).toContain('landed_state');
  });
  it('landed names the last committed acceptance', () => {
    const twice = (landed: WorkRecord['landed']) => until('ACCEPTED_OFFLINE', r => { r.verifications.push({ ...r.verifications[0]!, id: 2, digestBefore: h('tree-2'), digestAfter: h('tree-2') }); r.landed = landed; });
    const land = (verification: number, digest: string, committed = twice(null)) => check(twice({ commit: 'a'.repeat(40), at: at(9), verification }), facts({ committed, landedContent: () => ({ digest }) }));
    expect(land(2, h('tree-2'))).toEqual([]);
    expect(land(1, h('tree-1'))).toEqual(['landed_verification:landed.verification']);
    // 填寫時才加上的驗收從未被檢查過。
    expect(land(2, h('tree-2'), until('ACCEPTED_OFFLINE'))).toEqual(['landed_verification:landed.verification']);
  });
});

describe('devloop gate: exposure period', () => {
  const landed = { commit: 'b'.repeat(40), at: at(9), verification: 1 };
  const MINE = { ...patch('V3/mine', 30, 'changes_default', WP1), commits: [landed.commit] } as Event, ledger = (...more: Event[]) => reviewed(V1, MINE, ...more);
  /** 第 n 次曝露的事件；預設沒有分母。 */
  const seen = (n: number, eligible = 0, recurred = 0, patchKeys = ['V3/mine']): Event => exposure(`${WP1}/exposure-${n}`, 30 + n * 10, patchKeys, eligible, recurred);
  type Grant = NonNullable<Parameters<typeof authorization>[2]>;
  const used: Grant = { consumedAt: at(10) };
  /** 每筆授權依序對應一次曝露；多出的授權是備用。 */
  const signed = (...list: Grant[]): Edit => r => {
    r.authorizations = list.map((over, i) => authorization(r, 'real_run', { id: i + 1, ...over }));
    r.exposures = r.history.filter(x => x.to === 'EXPOSED').map((_, i) => ({ id: i + 1, authorization: i + 1 }));
  };
  const at_ = (state: 'AWAITING_EXPOSURE' | 'EXPOSED' | 'CONFIRMED' | 'RECURRED', edit: Edit = signed(used)) => edited('accepted', r => {
    r.landed = landed; r.signals[0]!.patchKeys = ['V3/mine'];
    moved(r, 10, 'AWAITING_EXPOSURE', ...(state === 'AWAITING_EXPOSURE' ? [] : ['EXPOSED' as const]), ...(state === 'CONFIRMED' || state === 'RECURRED' ? [state] : []));
    edit(r);
  });
  /** 工作區資料刻意給成全部失效：曝露期不得讀它。 */
  const noisy: Partial<Facts> = { workspace: { acceptance: h('later'), own: ['AGENTS.md', 'newdir/x'], baselineChanged: ['docs/other.md'], testsReduced: [] }, specDigest: h('later'), policyDigest: h('later'), policies: new Map(), baseAncestry: 'no',
    others: [until('VERIFY', r => { r.id = WP2; })] };
  /** 驗收已提交、尚未填 landed：這是進入曝露期之前 HEAD 應有的樣子。 */
  const facts = (over: Partial<Facts>, ledger: Signal) => developing({ committed: until('ACCEPTED_OFFLINE'), ...over }, ledger);

  it('later work in the repository does not matter once the package has landed', () => {
    expect(check(at_('AWAITING_EXPOSURE'), facts(noisy, ledger()))).toEqual([]);
    expect(check(at_('EXPOSED', signed({})), facts(noisy, ledger()))).toEqual([]);
  });
  it.each<[string, Ancestry, string]>([['不是祖先', 'no', 'landed_missing:landed.commit'], ['查不到', 'unavailable', 'history_unavailable:landed.commit']])('landed commit: %s', (_label, result, code) => {
    expect(check(at_('AWAITING_EXPOSURE'), facts({ containsLanded: () => result }, ledger()))).toEqual([code]);
  });
  it('the landed commit has to reproduce the accepted content, whatever its ancestry', () => {
    const land = (landedContent: Facts['landedContent']) => check(at_('AWAITING_EXPOSURE'), facts({ landedContent }, ledger()));
    expect(land(() => ({ digest: h('tree-0') }))).toEqual(['landed_content:landed.commit']);
    expect(land(() => ({ problem: { code: 'landed_content', at: 'docs/other.md' } }))).toEqual(['landed_content:docs/other.md']);
    expect(land(() => ({ problem: { code: 'history_unavailable', at: 'base.commit' } }))).toEqual(['history_unavailable:base.commit']);
  });
  it('what the audit saw is frozen against HEAD, and cited signals and patches only grow', () => {
    const now = at_('AWAITING_EXPOSURE');
    const changed = (edit: Edit) => { const committed = structuredClone(now); edit(committed); return check(now, facts({ committed }, ledger())); };
    expect(changed(() => {})).toEqual([]);
    expect(changed(r => { r.scope!.read = ['docs/**']; })).toEqual(['record_changed:scope']);
    expect(changed(r => { r.spec!.digest = h('x'); })).toEqual(['record_changed:spec']);
    expect(changed(r => { r.level = 'C'; })).toEqual(['record_changed:level']);
    expect(changed(r => { if (r.root?.mode === 'full') r.root.lockRationale = 'x'; })).toEqual(['record_changed:root']);
    expect(changed(r => { r.expectations[0]!.falsifier = 'x'; })).toEqual(['record_changed:expectations']);
    expect(changed(r => { r.exposure = { mode: 'not_applicable', reason: 'x' }; })).toEqual(['record_changed:exposure']);
    expect(changed(r => { r.signals[0]!.patchKeys.push('V1/a'); })).toEqual(['record_changed:signals']);
    expect(changed(r => { r.signals.push({ id: 'SIG-other', patchKeys: [] }); })).toEqual(['record_changed:signals']);
  });
  it('AWAITING_EXPOSURE needs the package’s own patch in the ledger and in patchKeys, telling the same story as the record', () => {
    const cites: Edit = r => { r.signals[0]!.patchKeys = ['V1/a']; };
    expect(check(at_('AWAITING_EXPOSURE', cites), facts({}, ledger()))).toEqual([`ledger_orphan:${SIG}:V3/mine`, `patch_event_missing:${SIG}`]);
    expect(check(at_('AWAITING_EXPOSURE', cites), facts({}, reviewed(V1)))).toEqual([`patch_event_missing:${SIG}`]);
    const told = (over: Partial<Extract<Event, { type: 'patch' }>>) => check(at_('AWAITING_EXPOSURE'), facts({}, reviewed(V1, { ...MINE, ...over } as Event)));
    expect(told({})).toEqual([]);
    for (const over of [{ effect: 'opt_in' as const }, { commits: [] }, { commits: ['c'.repeat(40)] }]) expect(told(over)).toEqual([`patch_event_mismatch:${SIG}`]);
    expect(told({ commits: ['c'.repeat(40), landed.commit] })).toEqual([]);
  });

  const missing = (n: number) => `authorization_missing:exposures.${n - 1}`;
  it('EXPOSED needs one unused run authorization for exactly this content', () => {
    const enter = (grant: Grant, entering = true) => check(at_('EXPOSED', signed(grant)), facts({}, ledger()), entering);
    expect([enter({}), enter(used, false)]).toEqual([[], []]);
    expect([enter(used), enter({}, false)]).toEqual([[missing(1)], [missing(1)]]);
    for (const binds of [{ specDigest: h('x') }, { scopeDigest: h('x') }]) expect([enter({ binds }), enter({ ...used, binds }, false)]).toEqual([[missing(1)], [missing(1)]]);
  });
  it('the structure pairs every entry with its own run authorization, consumed no later than the entry', () => {
    const codes = (edit: Edit) => codesOf(at_('EXPOSED', r => { signed(used, used)(r); edit(r); }));
    expect(codes(() => {})).toEqual([]);
    expect(codes(r => { r.exposures = []; })).toEqual(['exposure_entry']);
    expect(codes(r => { r.exposures.push({ id: 2, authorization: 2 }); })).toEqual(['exposure_entry']);
    expect(codes(r => { r.exposures[0]!.id = 2; })).toEqual(['id_order']);
    expect(codes(r => { r.exposures[0]!.authorization = 9; })).toEqual(['exposure_authorization']);
    expect(codes(r => { r.authorizations[0] = authorization(r, 'boundary_change'); })).toEqual(['exposure_authorization']);
    expect(codes(r => { r.authorizations[0]!.consumedAt = at(11); })).toEqual(['exposure_authorization']);
    expect(codes(r => { moved(r, 12, 'AWAITING_EXPOSURE', 'EXPOSED'); r.exposures.push({ id: 2, authorization: 1 }); })).toEqual(['exposure_authorization']);
  });

  it('an event written together with the entry is judged against the record as it will be', () => {
    expect(check(at_('EXPOSED', signed({})), facts({}, ledger(seen(1))))).toEqual([]);
    expect(check(at_('EXPOSED', signed({})), facts({}, ledger(seen(2))))).toEqual([`ledger_orphan:${SIG}:${WP1}/exposure-2`]);
  });
  it('a brief review with an effect may be confirmed by exposure', () => {
    const brief = (edit: Edit = () => {}) => at_('CONFIRMED', r => { signed(used)(r); r.root = { ...record('brief').root as Extract<WorkRecord['root'], { mode: 'brief' }>, effect: 'changes_default' }; edit(r); });
    const f = (r: WorkRecord, event: Event = MINE) => check(r, facts({ committed: { ...until('ACCEPTED_OFFLINE'), root: r.root, audits: r.audits, calls: r.calls } }, signal(V1, event, seen(1, 2))));
    expect(f(brief())).toEqual([]);
    expect(f(brief(), { ...MINE, effect: 'opt_in' } as Event)).toEqual([`patch_event_mismatch:${SIG}`]);
  });
  describe('each exposure uses up its own authorization', () => {
    const later: Grant = { at: at(11) }, second: Grant = { ...later, consumedAt: at(12) };
    const again = (edit: Edit, entering: boolean, events: Event[] = [seen(1)]) => check(at_('EXPOSED', r => { moved(r, 12, 'AWAITING_EXPOSURE', 'EXPOSED'); edit(r); }), facts({}, ledger(...events)), entering);
    it.each<[string, Edit, string[], string[]]>([
      ['新授權尚未消耗', signed(used, later), [], [missing(2)]], ['新授權已消耗', signed(used, second), [missing(2)], []],
      ['第一次的授權也未消耗', signed({}, {}), [missing(1)], [missing(1), missing(2)]], ['已消耗兩筆，另有一筆備用', signed(used, second, {}), [missing(2)], []],
      ['新授權綁定其他範圍', signed(used, { ...later, binds: { scopeDigest: h('x') } }), [missing(2)], [missing(2)]], ['已消耗的授權綁定其他規格', signed(used, { ...second, binds: { specDigest: h('x') } }), [missing(2)], [missing(2)]],
      ['第一次的授權綁定其他範圍', signed({ ...used, binds: { scopeDigest: h('x') } }, second), [missing(1), missing(2)], [missing(1)]],
    ])('second time: %s', (_label, edit, enter, stay) => expect([again(edit, true), again(edit, false)]).toEqual([enter, stay]));
    it('returning to EXPOSED from a block counts as another exposure', () => {
      const back = (edit: Edit, entering: boolean, events: Event[] = [seen(1)]) => check(at_('EXPOSED', r => { moved(r, 12, 'BLOCKED_USER', 'EXPOSED'); edit(r); }), facts({}, ledger(...events)), entering);
      expect(codesOf(at_('EXPOSED', r => { signed(used)(r); moved(r, 12, 'BLOCKED_USER', 'EXPOSED'); }))).toEqual(['exposure_entry']);
      expect([back(signed(used, later), true), back(signed(used, later), false)]).toEqual([[], [missing(2)]]);
      expect(back(signed(used, second), false)).toEqual([]);
      expect(back(signed(used, second), false, [])).toEqual([`exposure_event_missing:${SIG}:1`]);
    });
    it('leaving EXPOSED does not hide a missing or misbound authorization', () => {
      for (const next of ['AWAITING_EXPOSURE', 'CONFIRMED', 'RECURRED'] as const) {
        const left = (grant: Grant) => check(at_('EXPOSED', r => { moved(r, 12, next); signed(grant)(r); }), facts({}, ledger(seen(1, 2, next === 'RECURRED' ? 1 : 0))));
        expect(left({}), next).toEqual([missing(1)]);
        expect(left({ ...used, binds: { specDigest: h('x') } }), next).toEqual([missing(1)]);
        expect(left(used), next).toEqual([]);
      }
    });
    it('every finished exposure has an event in each cited ledger that covers this package’s patch', () => {
      const done = (...events: Event[]) => check(at_('EXPOSED', r => { moved(r, 12, 'AWAITING_EXPOSURE', 'EXPOSED', 'AWAITING_EXPOSURE'); signed(used, second)(r); }), facts({}, ledger(...events)));
      expect(done(seen(1), seen(2))).toEqual([]);
      expect(done(seen(2))).toEqual([`exposure_event_missing:${SIG}:1`]);
      expect(done(seen(1))).toEqual([`exposure_event_missing:${SIG}:2`]);
      expect(done(seen(1, 0, 0, ['V1/a']), seen(2))).toEqual([`exposure_event_missing:${SIG}:1`]);
    });
    it('the runs of one exposure, counted once over all ledgers, stay within its authorization', () => {
      const other = 'SIG-other', runs = (...ordinals: number[]) => ({ ...seen(1, 2), runs: ordinals.map(ordinal => ({ ...run(), ordinal })) }) as Event;
      const spend = (maxRuns: number, mine: Event, theirs: Event) => {
        const r = at_('EXPOSED', x => { moved(x, 12, 'AWAITING_EXPOSURE'); x.signals.push({ id: other, patchKeys: ['V3/mine'] }); x.expectations.push({ ...x.expectations[0]!, signal: other }); signed(used)(x); x.authorizations[0]!.run!.maxRuns = maxRuns; });
        // 第二個訊號在驗收前就已引用，所以 HEAD 上的紀錄也有它。
        const committed = structuredClone(until('ACCEPTED_OFFLINE'));
        Object.assign(committed, { signals: [...committed.signals, { id: other, patchKeys: [] }], expectations: r.expectations, audits: r.audits, calls: r.calls });
        return check(r, facts({ committed, signals: new Map([[SIG, ledger(mine)], [other, { ...ledger(theirs), id: other }]]) }, ledger()));
      };
      expect(spend(1, runs(1), runs(1))).toEqual([]);
      expect(spend(1, runs(1), runs(2))).toEqual(['exposure_over_runs:1']);
      expect(spend(2, runs(1), runs(1, 2))).toEqual([]);
      expect(spend(1, runs(1, 2), runs(1))).toEqual(['exposure_over_runs:1']);
    });
  });
  it('the outcome counts only exposures of this package’s patch, with a denominator, on a product that contains it', () => {
    const end = (state: 'CONFIRMED' | 'RECURRED', event: Event, contains: Facts['containsLanded'] = () => 'yes') => check(at_(state), facts({ containsLanded: contains }, ledger(event)));
    const no = `exposure_unconfirmed:${SIG}`, uncovered = `exposure_event_missing:${SIG}:1`;
    expect(end('CONFIRMED', seen(1, 2))).toEqual([]);
    expect(end('CONFIRMED', seen(1, 0))).toEqual([no]);
    expect(end('CONFIRMED', seen(1, 2, 1))).toEqual([no]);
    expect(end('CONFIRMED', seen(1, 2, 0, ['V1/a']))).toEqual([uncovered, no]);
    expect(end('RECURRED', seen(1, 2, 1))).toEqual([]);
    expect(end('RECURRED', seen(1, 2, 1, ['V1/a']))).toEqual([uncovered, 'exposure_not_recurred:signals']);
    const old = (commit: string): Ancestry => commit === 'HEAD' ? 'yes' : 'no';
    expect(end('CONFIRMED', seen(1, 2), old)).toEqual([`exposure_commit:${SIG}:${WP1}/exposure-1`]);
    expect(end('RECURRED', seen(1, 2, 1, ['V1/a']), old)).toEqual([uncovered, 'exposure_not_recurred:signals']);
  });
});

describe('devloop gate: landed cannot replace the acceptance', () => {
  const landed = { commit: 'b'.repeat(40), at: at(20), verification: 1 }, early = 'landed_before_accepted:landed';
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
    const changed = 'record_changed:landed', other = { commit: 'c'.repeat(40), at: at(20), verification: 1 }, states: Edit[] = [() => {}, r => moved(r, 21, 'AWAITING_EXPOSURE'), r => { r.blocked = { from: 'ACCEPTED_OFFLINE', code: 'x', needs: 'x' }; moved(r, 21, 'BLOCKED_USER'); }];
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
    // 這些狀態還沒有派出實作；案例留著的後來呼叫會使 history 筆數不一致。
    const at_ = (state: State, edit: Edit = () => {}) => until(state, r => { r.calls = r.calls.filter(c => c.role !== 'implement'); r.verifications = []; edit(r); });
    expect(against(at_('AUDIT'), at_('READY', recapture))).toEqual([]);
    expect(against(at_('READY'), at_('IMPLEMENT', recapture))).toEqual(['base_changed:base']);
    expect(against(at_('READY'), at_('READY', r => { moved(r, 5, 'DESIGN', 'AUDIT'); recapture(r); }))).toEqual([]);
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
    const list: AcceptanceEntry[] = [['a', 'file', false, h('1')], ['b', 'listed']];
    expect(acceptanceDigest(list)).toBe(acceptanceDigest([...list].reverse()));
    expect(acceptanceDigest(list)).not.toBe(acceptanceDigest([['a', 'file', true, h('1')], ['b', 'listed']]));
  });
  it('kept lines are compared in order', () => {
    const keeps = (a: string, b: string) => keepsEveryLine(Buffer.from(a), Buffer.from(b));
    expect([keeps('a\nb\n', 'x\na\ny\nb'), keeps('', 'x'), keeps('a\na\n', 'a\n'), keeps('a\nb\n', 'b\na\n'), keeps('a\n', 'ab\n')]).toEqual([true, true, false, false, false]);
  });
  it('separates own changes from earlier ones', () => {
    const e = (path: string, oid: string | null = h('1'), executable = false) => ({ path, tracked: true, kind: oid === null ? 'deleted' as const : 'file' as const, executable, oid });
    expect(attribute([e('a'), e('b'), e('c'), e('d')], [{ ...e('a'), tracked: false }, e('b', h('1'), true), e('c', null), e('x')])).toEqual({ own: [e('x')], baselineChanged: ['b', 'c', 'd'] });
  });
});
