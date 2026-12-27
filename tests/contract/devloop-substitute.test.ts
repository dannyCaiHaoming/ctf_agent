import { describe, expect, it } from 'vitest';
import { digestOf } from '../../scripts/devloop/digest.js';
import { rankOf } from '../../scripts/devloop/gate.js';
import { execute } from '../../scripts/devloop/main.js';
import type { SubstituteRole } from '../../scripts/devloop/policy.js';
import { openBlockers, type Audit, type Call, type WorkRecord } from '../../scripts/devloop/record.js';
import { append, at, auditCall, audits, authorization, call, check, codesOf, credit, edited, facts, finding, h, NOW, pin, policy, POLICY, REPO, reviewedAs, signal, until, V1, V2, type Authorization, type Edit } from './helpers/devloop-repo.js';

// V33 §2：替代審計。這裡只測結構與 gate；命令的行為在 devloop-write-substitute.test.ts。

const { auditSubstitute: ASTRA, auditLastResort: GEMINI, audit: OPUS, implementAB: SONNET, implementC, implementFallback: DEEPSEEK } = policy.roles;
const actorOf = (role: { provider: string; model: string; options: Readonly<Record<string, string>> }) => structuredClone(role) as Call['actor'];
type Grant = Partial<NonNullable<Authorization['substitute']>>;
/** 加入一筆替代授權。`consumedAt` 預設等於第一筆引用它的呼叫的開始時間。 */
const grant = (r: WorkRecord, role: SubstituteRole, over: Grant = {}, more: Parameters<typeof authorization>[2] = {}): number => {
  const id = r.authorizations.length + 1;
  r.authorizations.push(authorization(r, 'audit_substitute', { id, at: at(3), substitute: { phase: 'design', actor: actorOf(policy.roles[role]), reason: 'quota', after: null, ...over }, ...more }));
  return id;
};
const use = (r: WorkRecord, c: Call, id: number) => { pin(c, { auditAuthorization: id }); r.authorizations[id - 1]!.consumedAt ??= c.startedAt; return c; };
/** 設計審計改由替代者完成，規格作者換成 `author`。 */
const by = (role: SubstituteRole, author = 'synthetic-author', edit: Edit = () => {}): Edit => r => {
  r.calls[0]!.actor = actorOf(policy.roles[role]);
  Object.assign(r.audits[0]!, { reviewer: policy.roles[role].model, authors: [author] });
  edit(r);
  use(r, r.calls[0]!, grant(r, role));
};
/** 範圍改變後，讓既有的呼叫、審計與驗收都對準它。 */
const rescope = (r: WorkRecord) => { for (const x of [...r.calls, ...r.audits, ...r.verifications]) x.scopeDigest = digestOf(r.scope); };
const sensitive: Edit = r => { r.scope!.write.push('AGENTS.md'); r.scope!.boundaryRationale = '只改文字'; rescope(r); };
const levelA: Edit = r => { r.level = 'A'; r.authorizations.push(authorization(r, 'boundary_change')); };
/** 接在最後一筆呼叫之後的實作後審計。 */
const post = (r: WorkRecord, role: SubstituteRole, over: Partial<Audit> = {}) => {
  const c = auditCall(r, { role: 'review', actor: actorOf(policy.roles[role]), startedAt: at(8), endedAt: at(8) });
  use(r, c, grant(r, role, { phase: 'post_implementation' }, { at: at(8) }));
  r.audits.push({ ...r.audits[0]!, id: r.audits.length + 1, phase: 'post_implementation', callSeq: c.seq, confirms: null, reviewer: policy.roles[role].model, acceptanceDigest: h('tree-1'), findings: [], ...over });
  if (!over.authors) credit(r);
};

describe('V33 substitute audits: who may audit', () => {
  it('Astra may audit a sensitive package drafted by Opus and implemented by Sonnet, with one authorization for each phase', () => {
    const r = until('ACCEPTED_OFFLINE', by('auditSubstitute', OPUS.model, x => { sensitive(x); }));
    expect(check(r)).toEqual(['post_audit_invalid:missing']);
    expect(check(until('ACCEPTED_OFFLINE', x => { by('auditSubstitute', OPUS.model, sensitive)(x); post(x, 'auditSubstitute'); }))).toEqual([]);
    // 實作前的授權不能用在實作後。
    expect(codesOf(until('ACCEPTED_OFFLINE', x => { by('auditSubstitute', OPUS.model, sensitive)(x); post(x, 'auditSubstitute'); pin(x.calls.at(-1)!, { auditAuthorization: 1 }); x.authorizations[1]!.consumedAt = null; }))).toContain('ref_dispatch');
  });
  it('Gemini may audit a B package without sensitive paths that Opus drafted and Sonnet implemented', () => {
    for (const state of ['READY', 'ACCEPTED_OFFLINE'] as const) expect(check(until(state, by('auditLastResort', OPUS.model))), state).toEqual([]);
  });
  it.each<[string, Edit]>([['敏感路徑', sensitive], ['A 級', levelA]])('Gemini may not audit: %s; Astra may', (_label, edit) => {
    const seen = (role: SubstituteRole) => check(until('READY', by(role, 'synthetic-author', edit)));
    expect(seen('auditLastResort')).toEqual(['design_audit_invalid:substitute', 'audit_substitute_scope:calls.0']);
    expect(seen('auditSubstitute')).toEqual([]);
  });
  it('level C, locked or voluntary, may be audited by Astra but not by Gemini', () => {
    const levelC = (role: SubstituteRole, locked: boolean) => {
      const r = until('READY', x => {
        x.level = 'C'; x.scope!.write = ['docs/other.md']; rescope(x);
        by(role)(x);
        x.audits[0]!.findings = [finding('fixed', { id: 'L1', severity: 'note', ref: 'root.lock' })];
        if (x.root?.mode === 'full') x.root.newEvidence = { text: '合成', refs: ['docs/new.md:1'] };
        x.calls.pop(); x.verifications = [];
      });
      return check(r, facts({ workspace: { acceptance: h('tree-0'), own: [], baselineChanged: [], testsReduced: [] } }, reviewedAs(r, locked ? signal(V1, V2) : signal(V1))));
    };
    for (const locked of [true, false]) {
      expect(levelC('auditSubstitute', locked), String(locked)).toEqual([]);
      expect(levelC('auditLastResort', locked), String(locked)).toContain('audit_substitute_scope:calls.0');
    }
  });
  it('the ranking comes from the policy: Opus, Sonnet and the controller are not on the list', () => {
    expect([OPUS, SONNET, DEEPSEEK].map(actor => rankOf(policy, actorOf(actor)))).toEqual([undefined, undefined, undefined]);
    expect(rankOf(policy, actorOf(ASTRA))).toEqual({ sensitive: true, higher: [{ role: 'audit', actor: OPUS }] });
    expect(rankOf(policy, actorOf(GEMINI))).toEqual({ sensitive: false, higher: [{ role: 'audit', actor: OPUS }, { role: 'auditSubstitute', actor: ASTRA }] });
    const listed = (actor: Call['actor']) => check(until('READY', r => { by('auditSubstitute')(r); r.calls[0]!.actor = actor; r.authorizations[0]!.substitute!.actor = actor; r.audits[0]!.reviewer = actor.model; }));
    for (const actor of [actorOf(OPUS), actorOf(SONNET), actorOf(DEEPSEEK), { ...actorOf(ASTRA), options: {} }]) expect(listed(actor), actor.model).toEqual(['design_audit_invalid:authorization', 'audit_substitute_unlisted:calls.0']);
  });
});

describe('V33 substitute audits: the authorization', () => {
  const pending: Partial<Call> = { outcome: 'pending', endedAt: null, termination: null, workspace: { before: h('tree-0'), after: null, residue: null } };
  it.each<[string, Partial<Call>]>([
    ['執行中', pending], ['失敗', { outcome: 'service_failure', outcomeEvidence: 'x' }], ['已完成未收錄', {}],
  ])('every unauthorized audit call is reported, also when it is not recorded: %s', (_label, over) => {
    const seen = (actor: Call['actor']) => check(until('READY', r => { r.calls.pop(); r.verifications = []; auditCall(r, { actor, ...over }); }));
    for (const actor of [actorOf(ASTRA), actorOf(GEMINI), { ...actorOf(OPUS), provider: 'other' }, { ...actorOf(OPUS), options: {} }]) expect(seen(actor), actor.model).toContain('authorization_missing:calls.1');
    expect(seen(actorOf(OPUS))).not.toContain('authorization_missing:calls.1');
  });
  it('a recorded audit by the wrong model keeps its reason and is not reported twice', () => {
    expect(check(until('READY', r => { r.calls[0]!.actor.options = {}; }))).toEqual(['design_audit_invalid:actor']);
  });
  it.each<[string, (a: Authorization) => void, string]>([
    ['階段', a => { a.substitute!.phase = 'post_implementation'; }, 'ref_dispatch'], ['模型', a => { a.substitute!.actor.model = 'other'; }, 'ref_dispatch'], ['provider', a => { a.substitute!.actor.provider = 'other'; }, 'ref_dispatch'],
    ['options', a => { a.substitute!.actor.options = {}; }, 'ref_dispatch'], ['規格', a => { a.binds.specDigest = h('x'); }, 'ref_dispatch'], ['範圍', a => { a.binds.scopeDigest = h('x'); }, 'ref_dispatch'],
    ['工作包', a => { a.binds.workPackage = 'WP-20261226-09'; }, 'ref_dispatch'], ['晚於派單', a => { a.at = at(4); a.consumedAt = at(4); }, 'ref_dispatch'],
    ['沒有消耗', a => { a.consumedAt = null; }, 'ref_dispatch'], ['消耗時間不是第一次派單', a => { a.at = at(2); a.consumedAt = at(2); }, 'ref_dispatch'],
    ['種類', a => { a.kind = 'boundary_change'; a.substitute = null; }, 'ref_dispatch'],
    ['種類與內容不相配', a => { a.kind = 'boundary_change'; }, 'authorization_substitute'], ['缺少內容', a => { a.substitute = null; }, 'authorization_substitute'],
    ['沒有規格', a => { a.binds.specDigest = null; }, 'authorization_substitute'], ['安全拒絕而沒有指明呼叫', a => { a.substitute!.reason = 'safety_refusal'; }, 'authorization_substitute'],
    ['帶有回退項目', a => { a.covers = ['boundary']; }, 'authorization_fallback'],
    ['使用者授權以作者衝突為理由', a => { a.substitute!.reason = 'author_conflict'; }, 'authorization_source'],
    ['政策分流以安全拒絕為理由', a => { a.grantedBy = 'policy'; a.substitute!.reason = 'safety_refusal'; a.substitute!.after = 1; }, 'authorization_source'],
    ['政策分流用在其他種類', a => { a.grantedBy = 'policy'; a.kind = 'boundary_change'; a.substitute = null; }, 'authorization_source'],
    ['政策分流的紀錄不是隨派單建立', a => { a.grantedBy = 'policy'; a.at = at(2); }, 'ref_dispatch'],
  ])('the schema refuses a mismatch: %s', (_label, change, code) => {
    const r = until('READY', by('auditSubstitute'));
    expect(codesOf(r)).toEqual([]);
    change(r.authorizations[0]!);
    expect(codesOf(r)).toContain(code);
  });
  it('one that is not cited, or cited by another kind of call, releases nothing', () => {
    expect(codesOf(until('READY', r => { by('auditSubstitute')(r); pin(r.calls[0]!, { auditAuthorization: 9 }); }))).toContain('ref_dispatch');
    expect(codesOf(until('READY', r => { grant(r, 'auditSubstitute', {}, { consumedAt: at(5) }); pin(r.calls[1]!, { auditAuthorization: 1 }); }))).toContain('ref_dispatch');
    // 沒有派單引用的政策分流紀錄是孤立紀錄；使用者授權可以先取得、之後才用。
    expect(codesOf(until('READY', r => { grant(r, 'auditSubstitute', {}, { grantedBy: 'policy', consumedAt: at(3) }); }))).toContain('ref_dispatch');
    expect(codesOf(until('READY', r => { grant(r, 'auditSubstitute'); }))).toEqual([]);
  });

  /** 首選先中斷，接著由替代者完成設計審計。 */
  const after = (over: Partial<Call>, granted: Grant = {}, edit: Edit = () => {}) => until('READY', r => {
    const [audit, implement] = r.calls as [Call, Call];
    r.calls = [{ ...structuredClone(audit), endedAt: at(3), outcome: 'safety_refusal', outcomeEvidence: 'x', ...over }, { ...audit, seq: 2 }, { ...implement, seq: 3 }];
    r.audits[0]!.callSeq = 2; r.verifications = [];
    r.calls[1]!.actor = actorOf(ASTRA); Object.assign(r.audits[0]!, { reviewer: ASTRA.model, authors: ['synthetic-author'] });
    use(r, r.calls[1]!, grant(r, 'auditSubstitute', { reason: 'safety_refusal', after: 1, ...granted }));
    edit(r);
  });
  it('follows an interruption of the first choice', () => {
    expect(check(after({}))).toEqual([]);
    for (const [reason, outcome] of [['quota', 'service_failure'], ['unavailable', 'unknown'], ['unavailable', 'cancelled']] as const) expect(codesOf(after({ outcome }, { reason })), outcome).toEqual([]);
  });
  it.each<[string, WorkRecord, string]>([
    ['不存在的呼叫', after({}, { after: 9 }), 'ref_call'], ['實作呼叫', after({}, { after: 3 }), 'ref_call'], ['另一階段的審計', after({ role: 'review' }), 'ref_call'],
    ['自己', after({}, { after: 2 }), 'authorization_substitute'], ['已完成', after({ outcome: 'completed', outcomeEvidence: null }, { reason: 'quota' }), 'authorization_substitute'],
    ['仍在執行', after(pending, { reason: 'quota' }), 'authorization_substitute'], ['在授權之後才結束', after({ endedAt: at(4) }), 'authorization_substitute'],
    ['理由與結果不符', after({ outcome: 'service_failure' }), 'authorization_substitute'], ['理由與結果不符（反向）', after({}, { reason: 'quota' }), 'authorization_substitute'],
    ['範圍越界不是理由', after({ outcome: 'scope_violation' }, { reason: 'unavailable' }), 'authorization_substitute'], ['模型與替代者相同', after({ actor: actorOf(ASTRA) }), 'authorization_substitute'],
  ])('the interrupted call must fit: %s', (_label, r, code) => expect(codesOf(r)).toContain(code));
  it('a lower rank cannot stand in for a higher one; a higher one that refused can be followed by the next', () => {
    // 手寫的紀錄：Gemini 的授權接在 Sonnet 的中斷之後。
    expect(check(after({ actor: actorOf(GEMINI) }))).toEqual(expect.arrayContaining(['audit_substitute_unlisted:calls.1', 'design_audit_invalid:authorization']));
    const second = until('READY', r => {
      by('auditLastResort')(r);
      const [audit, implement] = r.calls as [Call, Call];
      r.calls = [{ ...structuredClone(audit), actor: actorOf(ASTRA), endedAt: at(3), outcome: 'safety_refusal', outcomeEvidence: 'x' }, pin({ ...audit, seq: 2 }, { auditAuthorization: 2 }), { ...implement, seq: 3 }];
      r.audits[0]!.callSeq = 2; r.verifications = []; r.authorizations = [];
      use(r, r.calls[0]!, grant(r, 'auditSubstitute'));
      use(r, r.calls[1]!, grant(r, 'auditLastResort', { reason: 'safety_refusal', after: 1 }));
    });
    expect(check(second)).toEqual([]);
  });

  /** 政策分流的紀錄與第一次派單同時建立。 */
  const asRoute = (r: WorkRecord, id: number, c: Call) => Object.assign(r.authorizations[id - 1]!, { grantedBy: 'policy', at: c.startedAt });
  it('gate judges a policy route by the pool of its time, the recorded authors and earlier refusals', () => {
    const routed = (over: Grant = {}) => until('READY', r => { by('auditSubstitute')(r); asRoute(r, 1, r.calls[0]!); Object.assign(r.authorizations[0]!.substitute!, over); });
    expect(check(routed())).toEqual([]);
    expect(check(routed({ reason: 'author_conflict' }))).toEqual(['audit_route_author:calls.0']);
    for (const quotaRouting of [undefined, { ...policy.quotaRouting!, auditPool: ['audit' as const] }]) {
      expect(check(routed(), facts({ policies: new Map([[POLICY, { ...policy, quotaRouting }]]) }))).toEqual(['audit_route_pool:calls.0']);
    }
    const followed = (outcome: Call['outcome']) => check(after({ outcome }, { reason: 'quota', after: null }, r => { asRoute(r, 1, r.calls[1]!); }));
    for (const outcome of ['safety_refusal', 'unknown'] as const) expect(followed(outcome), outcome).toEqual(['audit_route_refused:calls.1']);
    expect(followed('cancelled')).toEqual([]);
  });
  it('gate refuses a route under a second number for the same work, phase and model; a later user grant stays as before', () => {
    const twice = (first: 'user' | 'policy', next: 'user' | 'policy') => check(until('READY', r => {
      by('auditSubstitute')(r);
      if (first === 'policy') asRoute(r, 1, r.calls[0]!);
      const c = auditCall(r);
      use(r, c, grant(r, 'auditSubstitute', {}, { grantedBy: next, at: c.startedAt }));
      r.audits.push({ ...r.audits[0]!, id: 2, callSeq: c.seq }); credit(r);
    }));
    for (const first of ['user', 'policy'] as const) expect(twice(first, 'policy'), first).toEqual(['audit_route_duplicate:calls.2']);
    expect(twice('policy', 'user')).toEqual([]);
  });
});

describe('V33 substitute audits: how often one authorization counts', () => {
  const failure: Partial<Call> = { outcome: 'service_failure', outcomeEvidence: 'x' };
  /** 一筆授權之下依序的審計呼叫；`confirms` 沒有給時是完整審計。已完成的都收錄。 */
  const series = (...list: Array<Partial<Call> & { confirms?: number; first?: true }>) => until('READY', r => {
    const like = r.calls[0]!; like.actor = actorOf(ASTRA);
    r.calls = []; r.audits = []; r.verifications = [];
    const id = grant(r, 'auditSubstitute');
    list.forEach(({ confirms, first, ...over }, i) => {
      const c: Call = { ...structuredClone(like), seq: i + 1, startedAt: at(3), endedAt: at(3), ...over };
      r.calls.push(c); pin(c, { confirms: confirms ?? null });
      // `first` 是期間改派的首選審計，不引用授權。
      if (first) c.actor = actorOf(OPUS); else use(r, c, id);
      if (c.outcome === 'completed') r.audits.push({ id: r.audits.length + 1, callSeq: c.seq, phase: 'design', confirms: confirms ?? null, specDigest: c.specDigest!, scopeDigest: c.scopeDigest, policyDigest: POLICY, designDigest: c.designDigest, acceptanceDigest: null, authors: ['synthetic-author'], reviewer: c.actor.model, findings: [], notChecked: ['x'] });
    });
    if (r.audits.length === 0) { r.history.pop(); r.state = 'AUDIT'; }
  });
  const done: Partial<Call> = {}, bad = (outcome: Call['outcome']): Partial<Call> => ({ outcome, outcomeEvidence: 'x' });
  it.each<[string, WorkRecord, boolean]>([
    ['一次完整審計', series(done), true], ['完整審計兩次', series(done, done), false],
    ['服務故障後重試一次', series(failure, done), true], ['重試兩次', series(failure, failure, done), false],
    ['拒絕後重試', series(bad('safety_refusal'), done), false], ['取消後重試', series(bad('cancelled'), done), false], ['結果不明後重試', series(bad('unknown'), done), false],
    ['三輪確認', series(done, { confirms: 1 }, { confirms: 2 }, { confirms: 3 }), true], ['同一筆確認兩次', series(done, { confirms: 1 }, { confirms: 1 }), false],
    ['確認時服務故障後重試', series(done, { ...failure, confirms: 1 }, { confirms: 1 }), true], ['確認被拒後重試', series(done, { ...bad('safety_refusal'), confirms: 1 }, { confirms: 1 }), false],
    ['故障後首選已有結果，不能再回頭重試', series(failure, { ...bad('safety_refusal'), first: true }, done), false], ['故障後首選也故障', series(failure, { ...failure, first: true }, done), true],
  ])('%s', (_label, r, allowed) => { if (allowed) expect(codesOf(r)).toEqual([]); else expect(codesOf(r)).toContain('authorization_reused'); });
  it('a retry repeats the same content; a confirming audit may follow a changed spec but not a changed scope', () => {
    expect(codesOf(series({ ...failure, specDigest: h('spec-0') }, done))).toEqual(expect.arrayContaining(['ref_dispatch', 'authorization_reused']));
    expect(codesOf(series(done, { ...failure, specDigest: h('spec-2'), confirms: 1 }, { confirms: 1 }))).toEqual(['authorization_reused']);
    expect(codesOf(series(done, { specDigest: h('spec-2'), confirms: 1 }))).toEqual([]);
    expect(codesOf(series(done, { scopeDigest: h('x'), confirms: 1 }))).toEqual(['ref_dispatch']);
    // 不是確認審計時，規格必須與授權相同。
    expect(codesOf(series({ specDigest: h('spec-2') }))).toEqual(['ref_dispatch']);
  });
  it('a chain stays with its own authorization', () => {
    const crossed = until('READY', r => {
      by('auditSubstitute')(r);
      const c = auditCall(r, { specDigest: h('spec-2') });
      use(r, pin(c, { confirms: 1 }), grant(r, 'auditSubstitute', {}, { at: at(6) }));
      r.audits.push({ ...r.audits[0]!, id: 2, callSeq: c.seq, confirms: 1, specDigest: h('spec-2') }); credit(r);
    });
    expect(codesOf(crossed)).toEqual(['ref_dispatch']);
    // 首選不能確認替代者的審計，反過來也不行：審計者不同，授權也不同。
    expect(codesOf(until('READY', r => { by('auditSubstitute')(r); audits(r, {}, { confirms: 1, reviewer: OPUS.model }); r.calls.at(-1)!.actor = actorOf(OPUS); }))).toEqual(expect.arrayContaining(['ref_dispatch', 'audit_confirms']));
  });
});

describe('V33 substitute audits: independence', () => {
  const self = (r: WorkRecord) => check(r).filter(code => code.startsWith('audit_self'));
  /** 尚未收錄的審計呼叫；`authors` 還不存在，只有逐筆核對看得到。 */
  const unrecorded = (role: SubstituteRole, phase: 'design' | 'post_implementation' = 'design'): Edit => r => {
    const c = auditCall(r, { role: phase === 'design' ? 'audit' : 'review', actor: actorOf(policy.roles[role]), startedAt: at(8), endedAt: at(8) });
    use(r, c, grant(r, role, { phase }, { at: at(8) }));
  };
  it('a model that made a design call cannot audit, whatever the spelling', () => {
    for (const model of ['gemini-4-neon', ' Gemini-4-Neon ']) {
      expect(self(until('READY', r => { auditCall(r, { role: 'design', actor: { provider: 'x', model, options: {} } }); unrecorded('auditLastResort')(r); })), model).toEqual(['audit_self:calls.3']);
    }
  });
  it('an interrupted implementer counts, because its code may have stayed', () => {
    const r = until('READY', r => {
      call(r, { actor: actorOf(implementC), outcome: 'incomplete', outcomeEvidence: 'x' });
      auditCall(r, { actor: actorOf(implementC), startedAt: at(8), endedAt: at(8) });
    });
    expect(self(r)).toEqual(['audit_self:calls.3']);
  });
  it('the author of a spec written by hand stays excluded after the implementation', () => {
    const r = (author: string) => until('ACCEPTED_OFFLINE', x => { x.audits[0]!.authors = [author]; sensitive(x); unrecorded('auditSubstitute', 'post_implementation')(x); });
    expect(self(r(ASTRA.model))).toEqual(['audit_self:calls.2']);
    expect(self(r('synthetic-author'))).toEqual([]);
    // 收錄時漏列作者，也不能使它成立。
    const recorded = until('ACCEPTED_OFFLINE', x => { x.audits[0]!.authors = [ASTRA.model]; sensitive(x); post(x, 'auditSubstitute', { authors: [SONNET.model] }); });
    expect(check(recorded)).toEqual(expect.arrayContaining(['audit_self:calls.2', 'post_audit_invalid:authors']));
  });
  it('a level C implementer cannot audit the design after the package is raised to B', () => {
    const r = until('READY', x => {
      const [audit, implement] = x.calls as [Call, Call];
      x.calls = [{ ...structuredClone(implement), seq: 1, specDigest: null, actor: actorOf(implementC), startedAt: at(2), endedAt: at(2) }, { ...audit, seq: 2, actor: actorOf(implementC) }];
      x.audits = []; x.verifications = []; x.history.pop(); x.state = 'AUDIT';
    });
    expect(check(r)).toEqual(expect.arrayContaining(['audit_self:calls.1']));
  });
});

describe('V33 substitute audits: history keeps the eligibility of its own time', () => {
  /** Sonnet 審過設計，首選實作中斷，回退完成。 */
  const fellBack = (later: Edit = () => {}): WorkRecord => until('VERIFY', r => {
    by('auditLastResort')(r);
    Object.assign(r.calls[1]!, { outcome: 'service_failure', outcomeEvidence: 'x', workspace: { before: h('tree-0'), after: h('tree-0'), residue: 'clean' } });
    append(r, r.calls[1]!, { actor: actorOf(DEEPSEEK), fallbackOf: 2, priorOutcomeDisclosed: true, outcome: 'completed', outcomeEvidence: null, workspace: { before: h('tree-0'), after: h('tree-1'), residue: 'kept' } });
    r.verifications = [];
    later(r);
  });
  const about = (r: WorkRecord) => check(r).filter(code => /^(fallback_invalid|audit_substitute|dispatch_mismatch)/.test(code));
  it('a legal substitute audit supports the fallback; one without an authorization does not', () => {
    expect(check(fellBack())).toEqual([]);
    const without = fellBack(); without.authorizations = []; for (const c of without.calls) c.dispatch.auditAuthorization = null;
    expect(check(without)).toEqual(expect.arrayContaining(['fallback_invalid:calls.2:F6', 'design_audit_invalid:reviewer']));
  });
  it('making the scope sensitive or raising the level afterwards does not reach back', () => {
    const changed = (edit: Edit) => { const r = fellBack(); edit(r); return r; };
    const wider = changed(r => { r.scope!.write.push('AGENTS.md'); r.scope!.boundaryRationale = '只改文字'; });
    expect([about(wider), check(wider)]).toEqual([[], expect.arrayContaining(['design_audit_invalid:digest', 'design_audit_invalid:substitute'])]);
    const raised = changed(r => { r.level = 'A'; r.authorizations.push(authorization(r, 'boundary_change', { id: 2 })); for (const c of r.calls) c.dispatch.boundaryAuthorization = 2; });
    expect([about(raised), check(raised)]).toEqual([[], expect.arrayContaining(['design_audit_invalid:design', 'design_audit_invalid:substitute'])]);
  });
  it('a design call made later does not undo the fallback, only the current audit', () => {
    const r = fellBack(x => { auditCall(x, { role: 'design', actor: { provider: 'x', model: 'designer-2', options: {} } }); });
    expect([about(r), check(r)]).toEqual([[], expect.arrayContaining(['design_audit_invalid:authors'])]);
  });
  it('the snapshot itself cannot be rewritten', () => {
    for (const change of [{ level: 'C' }, { scopeSensitive: true }] as const) expect(about(fellBack(r => { pin(r.calls[1]!, change); })), JSON.stringify(change)).toContain('dispatch_mismatch:calls.1');
  });
});

describe('V33 substitute audits: a blocker belongs to whoever raised it', () => {
  type Step = [reviewer: string, ...findings: Audit['findings']];
  const open = (...steps: Step[]) => openBlockers(steps.map(([reviewer, ...findings], i) => ({ ...edited('accepted', () => {}).audits[0]!, id: i + 1, reviewer, findings })), 'design');
  const C = OPUS.model, G = ASTRA.model;
  it.each<[string, Step[], string[]]>([
    ['另一位重列後再否決', [[C, finding('open')], [G, finding('open')], [G, finding('rejected')]], ['B1']], ['另一位先延後再否決', [[C, finding('open')], [G, finding('deferred')], [G, finding('rejected')]], ['B1']],
    ['另一位直接否決', [[C, finding('open')], [G, finding('rejected')]], ['B1']], ['另一位漏列', [[C, finding('open')], [G]], ['B1']], ['另一位調低嚴重度', [[C, finding('open')], [G, finding('open', { severity: 'note' })]], ['B1']],
    ['另一位核對後標為已修', [[C, finding('open')], [G, finding('fixed')]], []], ['提出者自己否決', [[C, finding('open')], [G, finding('open')], [C, finding('rejected')]], []], ['大小寫不同仍是同一位', [[C, finding('open')], [` ${C.toUpperCase()} `, finding('rejected')]], []],
    ['解決後由另一位重新提出，就屬於後者', [[C, finding('open')], [G, finding('fixed')], [G, finding('open')], [G, finding('rejected')]], []],
  ])('%s', (_label, steps, left) => expect(open(...steps)).toEqual(left));

  it('changing auditors does not settle anything in the gate either', () => {
    const swapped = (disposition: 'rejected' | 'fixed') => until('READY', r => {
      r.verifications = []; const implement = r.calls.pop()!;
      r.audits[0]!.findings = [finding('open')];
      const c = auditCall(r, { actor: actorOf(ASTRA), startedAt: at(4), endedAt: at(4) });
      use(r, c, grant(r, 'auditSubstitute', {}, { at: at(4) }));
      r.audits.push({ ...r.audits[0]!, id: 2, callSeq: c.seq, authors: ['synthetic-author'], reviewer: ASTRA.model, findings: [finding(disposition)] });
      r.audits[0]!.authors = ['synthetic-author'];
      append(r, implement, {});
    });
    expect(check(swapped('rejected'))).toEqual(['design_audit_invalid:blocker']);
    expect(check(swapped('fixed'))).toEqual([]);
  });
  it('an opinion on root.lock cannot be rejected by another auditor', () => {
    const locked = (raised: 'open' | null, disposition: 'rejected' | 'fixed') => {
      const r = until('READY', x => {
        const opinion = (d: 'open' | 'rejected' | 'fixed') => finding(d, { id: 'L1', severity: 'major', ref: 'root.lock' });
        if (x.root?.mode === 'full') x.root.newEvidence = { text: '合成', refs: ['docs/new.md:1'] };
        x.calls.pop(); x.verifications = [];
        x.audits[0]!.authors = ['synthetic-author']; x.audits[0]!.findings = raised ? [opinion(raised)] : [];
        const c = auditCall(x, { actor: actorOf(ASTRA), startedAt: at(4), endedAt: at(4) });
        use(x, c, grant(x, 'auditSubstitute', {}, { at: at(4) }));
        x.audits.push({ ...x.audits[0]!, id: 2, callSeq: c.seq, reviewer: ASTRA.model, findings: [opinion(disposition)] });
      });
      return check(r, facts({}, reviewedAs(r, signal(V1, V2))));
    };
    expect(locked('open', 'rejected')).toEqual(['lock_audit_opinion:audits']);
    expect(locked('open', 'fixed')).toEqual([]);
    expect(locked(null, 'rejected')).toEqual([]);
  });
  it.each<[string, SubstituteRole | 'audit', SubstituteRole | 'audit', 'open' | 'fixed', string[]]>([
    ['Opus 在中間提出，Astra 確認自己較早的審計', 'auditSubstitute', 'audit', 'open', ['lock_audit_opinion:audits']],
    ['Astra 在中間提出，Opus 確認自己較早的審計', 'audit', 'auditSubstitute', 'open', ['lock_audit_opinion:audits']],
    ['中間的意見已修', 'auditSubstitute', 'audit', 'fixed', []]
  ])('a confirming audit cannot step over an open root.lock opinion of another auditor: %s', (_label, own, other, disposition, expected) => {
    const r = until('READY', x => {
      if (x.root?.mode === 'full') x.root.newEvidence = { text: '合成', refs: ['docs/new.md:1'] };
      const first = x.calls[0]!;
      x.calls = []; x.audits = []; x.verifications = [];
      const id = grant(x, 'auditSubstitute', {}, { at: at(1) });
      const add = (role: SubstituteRole | 'audit', minute: number, confirms: number | null, findings: Audit['findings']) => {
        const c: Call = { ...structuredClone(first), seq: x.calls.length + 1, actor: actorOf(policy.roles[role]), startedAt: at(minute), endedAt: at(minute) };
        x.calls.push(pin(c, { confirms })); if (role !== 'audit') use(x, c, id);
        x.audits.push({ id: x.audits.length + 1, callSeq: c.seq, phase: 'design', confirms, specDigest: c.specDigest!, scopeDigest: c.scopeDigest, policyDigest: POLICY, designDigest: c.designDigest, acceptanceDigest: null, authors: ['synthetic-author'], reviewer: c.actor.model, findings, notChecked: ['x'] });
      };
      const opinion = (finding_: string, d: 'open' | 'fixed') => finding(d, { id: finding_, severity: 'major', ref: 'root.lock' });
      add(own, 2, null, [opinion('L1', 'fixed')]); add(other, 3, null, [opinion('L2', disposition)]); add(own, 4, 1, []);
    });
    expect(check(r, facts({}, reviewedAs(r, signal(V1, V2))))).toEqual(expected);
  });
});

describe('V33 substitute audits: the existing record', () => {
  it('the packages in this repository are read under the new policy, and none of them used a substitute', () => {
    const result = execute(['status', '--json'], { root: REPO, now: NOW });
    const { errors, records } = JSON.parse(result.lines[0]!) as { errors: unknown[]; records: Array<{ id: string; substituteAudits: unknown[]; problems: unknown[] }> };
    expect([result.code, errors]).toEqual([0, []]);
    expect(records.find(r => r.id === 'WP-20261225-01')).toMatchObject({ substituteAudits: [], problems: [] });
  });
});
