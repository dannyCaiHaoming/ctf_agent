import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { digestOf } from '../../scripts/devloop/digest.js';
import type { Call } from '../../scripts/devloop/record.js';
import { createDevloopWriteDriver } from './helpers/devloop-write-driver.js';
import { FILES, finding, h, policy, put, RECORD, SPEC_PATH, WORKBOOK, WP1, temp } from './helpers/devloop-repo.js';

// V31 §7.2：替代審計的授權、派單、重試與拒絕，全部經由命令。
// 全部在臨時倉庫執行；驅動與停點模板在 helpers/devloop-write-driver.ts。

const driver = createDevloopWriteDriver(temp);
const { stamp, IN, BODY, DOC, BLOCK, run, rec, load, edit, ok, go, to, commitAll, dispatch, rehearse, finished, interrupted, collect, audited, implemented, verified, designed, at, files, refuses, at_, last } = driver;
afterEach(() => driver.restorePath());
afterAll(() => driver.disposeTemplates());

describe('devloop substitute audits, by command', () => {
  const ASTRA = policy.roles.auditSubstitute, GEMINI = policy.roles.auditLastResort;
  const allow = (repo: string, role: 'auditSubstitute' | 'auditLastResort' = 'auditSubstitute', over: object = {}) => rec(repo, 'authorization', { kind: 'audit_substitute', evidence: '使用者確認', role, reason: 'quota', after: null, ...over });
  const cite = (id: number, over: object = {}) => ({ auditAuthorization: id, ...over });
  const again = (repo: string, seq: number) => run(repo, 'brief', WP1, '--call', String(seq), '--body', BODY);
  const both = (repo: string, over: object, lines: string[], role: Call['role'] = 'audit', code: 1 | 2 = 1) => { refuses(repo, () => rehearse(repo, role, over), lines, code); refuses(repo, () => dispatch(repo, role, over), lines, code); };
  const id = 'auditAuthorization', bad = at_('call_authorization', id), reused = at_('authorization_reused', id);

  it('the host fills in the phase, the settings and the digests; both phases go through to acceptance', async () => {
    const repo = await at('A', 'AUDIT');
    ok(allow(repo));
    const { scope, spec, authorizations } = load(repo);
    expect(authorizations[1]).toEqual({ id: 2, kind: 'audit_substitute', at: stamp(), grantedBy: 'user', evidence: '使用者確認', covers: [], run: null, consumedAt: null, substitute: { phase: 'design', actor: ASTRA, reason: 'quota', after: null }, binds: { workPackage: WP1, specDigest: spec!.digest, scopeDigest: digestOf(scope), callSeq: null } });
    const before = files(repo), text = ok(rehearse(repo, 'audit', cite(2))).lines;
    expect(files(repo)).toEqual(before);
    expect(ok(dispatch(repo, 'audit', cite(2))).lines).toEqual(text);
    expect(last(repo)).toMatchObject({ actor: ASTRA, dispatch: { auditAuthorization: 2, level: 'A', scopeSensitive: false } });
    expect(load(repo).authorizations[1]!.consumedAt).toBe(last(repo).startedAt);
    ok(finished(repo)); ok(collect(repo));
    to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
    both(repo, cite(2), [bad, reused], 'review');
    ok(allow(repo)); ok(dispatch(repo, 'review', cite(3))); ok(finished(repo)); ok(collect(repo));
    expect(load(repo).audits.map(a => [a.reviewer, a.authors])).toEqual([[ASTRA.model, ['synthetic-author']], [ASTRA.model, ['synthetic-author', policy.roles.implementAB.model]]]);
    to(repo, 'ACCEPTED_OFFLINE');
    const used = [{ phase: 'design', model: ASTRA.model, reason: 'quota', authorization: 2 }, { phase: 'post_implementation', model: ASTRA.model, reason: 'quota', authorization: 3 }];
    expect((JSON.parse(run(repo, 'status', '--json').lines[0]!) as { records: unknown[] }).records).toMatchObject([{ id: WP1, substituteAudits: used, problems: [] }]);
    expect(run(repo, 'status').lines).toEqual(expect.arrayContaining([`  替代審計（實作前）：${ASTRA.model}，理由 quota，授權 #2`, `  替代審計（實作後）：${ASTRA.model}，理由 quota，授權 #3`]));
  });
  it('a dispatch without a substitute needs no new field, and reports none', async () => {
    const repo = await at('B', 'ACCEPTED_OFFLINE');
    expect((JSON.parse(run(repo, 'status', '--json').lines[0]!) as { records: unknown[] }).records).toMatchObject([{ substituteAudits: [] }]);
    expect(load(repo).calls.map(c => c.dispatch.auditAuthorization)).toEqual([null, null]);
  });
  it('the authorization is refused before it is written when it could never be used', async () => {
    const wrong = await at('B', 'DESIGN'), repo = await at('B', 'AUDIT'), no = (target: string, lines: string[], ...args: ['auditSubstitute' | 'auditLastResort', object?]) => refuses(target, () => allow(target, ...args), lines, lines[0]!.startsWith('input_invalid') || lines[0]!.startsWith('authorization_substitute') ? 2 : 1);
    no(wrong, ['record_state: state'], 'auditSubstitute');
    for (const role of ['audit', 'implementAB', 'implementFallback']) no(repo, ['input_invalid: role'], role as 'auditSubstitute');
    for (const [field, value] of [['covers', []], ['actor', ASTRA], ['phase', 'design'], ['consumedAt', null]] as const) no(repo, ['input_invalid: .'], 'auditSubstitute', { [field]: value });
    refuses(repo, () => rec(repo, 'authorization', { kind: 'fallback', evidence: 'x', covers: ['settings'], callSeq: 1, run: null, role: 'auditSubstitute' }), ['input_invalid: .'], 2);
    refuses(repo, () => allow(repo, 'auditSubstitute', { after: 9 }), [`ref_call: ${RECORD}`]);
    put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '正文！'));
    no(repo, ['record_state: spec'], 'auditSubstitute');

    const drafted = await at('B', 'DESIGN');
    ok(dispatch(drafted, 'design')); ok(finished(drafted)); to(drafted, 'AUDIT');
    no(drafted, ['audit_self: calls.0'], 'auditLastResort'); ok(allow(drafted, 'auditSubstitute'));
    for (const kind of ['A', 'Cs'] as const) no(await at(kind, 'AUDIT'), ['audit_substitute_scope: role'], 'auditLastResort');
    const sensitive = designed('B', r => { r.scope!.write = ['AGENTS.md']; r.scope!.boundaryRationale = '合成'; });
    to(sensitive, 'AUDIT'); no(sensitive, ['audit_substitute_scope: role'], 'auditLastResort'); ok(allow(sensitive));
  });
  it('a package without a spec has nothing to bind the authorization to', async () => {
    // 只有 C 級可以沒有規格，而它也不進 AUDIT，所以只剩實作後審計走得到。
    const repo = await at('C', 'VERIFY');
    await verified(repo); to(repo, 'POST_AUDIT');
    expect(load(repo).spec).toBeNull();
    refuses(repo, () => allow(repo), ['record_state: spec']);
  });
  it.each(['AUDIT', 'POST_AUDIT'] as const)('asking the user from %s keeps the phase, and the dispatch waits for the return', async state => {
    const design = state === 'AUDIT', repo = await at('B', design ? 'AUDIT' : 'VERIFY'), role = design ? 'audit' : 'review';
    if (!design) { await verified(repo); to(repo, 'POST_AUDIT'); }
    ok(go(repo, 'BLOCKED_USER', BLOCK)); ok(allow(repo));
    expect(load(repo).authorizations.at(-1)).toMatchObject({ kind: 'audit_substitute', consumedAt: null, substitute: { phase: design ? 'design' : 'post_implementation' } });
    refuses(repo, () => dispatch(repo, role, cite(1)), ['brief_state: state']);
    to(repo, state); ok(dispatch(repo, role, cite(1)));
  });
  it('a refusal by the first choice, then by Astra, may be followed by Gemini; a lower rank cannot come first', async () => {
    const repo = await at('B', 'AUDIT');
    ok(dispatch(repo, 'audit')); ok(interrupted(repo, 'safety_refusal'));
    refuses(repo, () => allow(repo, 'auditSubstitute', { reason: 'safety_refusal' }), [`authorization_substitute: ${RECORD}#authorizations.0`], 2);
    ok(allow(repo, 'auditSubstitute', { reason: 'safety_refusal', after: 1 }));
    ok(dispatch(repo, 'audit', cite(1))); ok(interrupted(repo, 'safety_refusal'));
    ok(allow(repo, 'auditLastResort', { reason: 'safety_refusal', after: 2 }));
    const info = (over: object) => { rehearse(repo, 'audit', over); return JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { auditor: unknown; text: string; digests: { prompt: string } }; };
    const seen = info(cite(2)), rank = (gemini: boolean) => ({ authorization: 2, higherRanked: [{ role: 'audit', model: policy.roles.audit.model, eligible: true }, { role: 'auditSubstitute', model: ASTRA.model, eligible: gemini }] });
    expect([seen.auditor, seen.text.includes(ASTRA.model), seen.text.includes(GEMINI.model)]).toEqual([rank(true), false, false]);
    ok(dispatch(repo, 'audit', cite(2)));
    expect(ok(again(repo, 3)).lines).toEqual([seen.text]);
    ok(finished(repo)); ok(collect(repo)); to(repo, 'READY');

    const low = await at('B', 'AUDIT');
    ok(allow(low, 'auditLastResort')); ok(dispatch(low, 'audit', cite(1))); ok(interrupted(low, 'service_failure'));
    refuses(low, () => allow(low, 'auditSubstitute', { reason: 'unavailable', after: 1 }), ['audit_substitute_unlisted: role']);
  });
  it('who else could have audited is told to the controller only: the text and its digest stay the same', async () => {
    const info = (repo: string) => { rehearse(repo, 'audit', cite(1)); return JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { auditor: { higherRanked: Array<{ eligible: boolean }> }; text: string; digests: { prompt: string } }; };
    const [free, drafted] = await Promise.all([false, true].map(async byHigher => {
      const repo = await at('B', 'DESIGN');
      ok(dispatch(repo, 'design', { actor: byHigher ? policy.roles.auditSubstitute : { provider: 'x', model: 'designer-2', options: {} } })); ok(finished(repo)); to(repo, 'AUDIT'); ok(allow(repo, 'auditLastResort'));
      return info(repo);
    }));
    expect([free!, drafted!].map(x => x.auditor.higherRanked.map(h => h.eligible))).toEqual([[true, true], [true, false]]);
    expect([drafted!.text, drafted!.digests.prompt]).toEqual([free!.text, free!.digests.prompt]);
  });
  it('one retry after a service failure, then a new authorization; the committed one is never rewritten', async () => {
    const repo = await at('B', 'AUDIT');
    ok(allow(repo)); ok(dispatch(repo, 'audit', cite(1)));
    const consumed = load(repo).authorizations[0]!.consumedAt;
    ok(interrupted(repo, 'service_failure')); commitAll(repo);
    ok(dispatch(repo, 'audit', cite(1)));
    expect(ok(again(repo, 2)).lines[0]).toContain('前次結果：service_failure');
    ok(interrupted(repo, 'service_failure')); commitAll(repo);
    both(repo, cite(1), [reused]);
    ok(allow(repo, 'auditSubstitute', { reason: 'unavailable' })); ok(dispatch(repo, 'audit', cite(2))); ok(finished(repo)); ok(collect(repo));
    expect(load(repo).authorizations.map(a => a.consumedAt === consumed)).toEqual([true, false]);
    expect(run(repo, 'status').code).toBe(0);
    to(repo, 'READY');
  });
  it('confirming audits follow a changed spec under the same authorization, round after round', async () => {
    const repo = await at('B', 'AUDIT'), revise = (text: string) => { to(repo, 'DESIGN'); put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', text)); ok(rec(repo, 'spec', { path: SPEC_PATH })); to(repo, 'AUDIT'); };
    ok(allow(repo)); ok(dispatch(repo, 'audit', cite(1))); ok(finished(repo)); ok(collect(repo, { findings: [finding('open')] })); commitAll(repo);
    const consumed = load(repo).authorizations[0]!.consumedAt;
    for (const round of [1, 2]) {
      revise(`第 ${round} 次修訂。`);
      both(repo, cite(1), [bad, reused]);
      ok(dispatch(repo, 'audit', cite(1, { confirms: round }))); ok(again(repo, round + 1)); ok(finished(repo)); ok(collect(repo, { findings: [finding(round === 2 ? 'fixed' : 'open')] })); commitAll(repo);
    }
    expect([load(repo).authorizations[0]!.consumedAt, run(repo, 'status').code]).toEqual([consumed, 0]);
    // 另一筆授權不能接續這條確認鏈。
    ok(allow(repo)); both(repo, cite(2, { confirms: 3 }), [bad]);
    to(repo, 'READY');
  });
  it('a different auditor starts over, sees whose blockers they are, and cannot confirm or reject them', async () => {
    const repo = await at('B', 'AUDIT');
    audited(repo, 'audit', { findings: [finding('open', { claim: '合成主張甲' })] });
    const own = ok(rehearse(repo, 'audit', { confirms: 1 })).lines[0]!;
    expect(own).toContain('- B1（scope）：合成主張甲\n回覆欄位');
    ok(allow(repo));
    both(repo, cite(1, { confirms: 1 }), [bad, at_('call_confirms', 'confirms')]);
    expect(ok(dispatch(repo, 'audit', cite(1))).lines[0]).toContain('- B1（scope）：合成主張甲（由其他審計者提出，只能標 fixed 或保留）');
    ok(finished(repo)); ok(collect(repo, { findings: [finding('rejected')] }));
    refuses(repo, () => go(repo, 'READY'), ['design_audit_invalid: blocker']);
    // 首選恢復後不需授權，但也要從完整審計開始。
    both(repo, { confirms: 2 }, [at_('call_confirms', 'confirms')]);
    audited(repo, 'audit', { findings: [finding('rejected')] }); to(repo, 'READY');
  });
  it('the author of a hand-written spec is refused in every command', async () => {
    const repo = await at('B', 'AUDIT');
    ok(dispatch(repo, 'audit')); ok(finished(repo)); ok(collect(repo, { authors: [ASTRA.model] }));
    ok(rec(repo, 'authorization', { kind: 'audit_substitute', evidence: 'x', role: 'auditLastResort', reason: 'quota', after: null }));
    refuses(repo, () => allow(repo), ['audit_self: audits.0']);
    to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
    refuses(repo, () => allow(repo), ['audit_self: audits.0']);
    // 即使授權是手寫進去的，派單仍然拒絕。
    edit(repo, r => { r.authorizations.push({ ...r.authorizations[0]!, id: 2, substitute: { phase: 'post_implementation', actor: ASTRA as Call['actor'], reason: 'quota', after: null } }); });
    both(repo, cite(2), [at_('audit_self', 'audits.0')], 'review');
  });
  it('level C work done by Sonnet can be audited by Gemini after it was raised to B', async () => {
    const repo = await at('C', 'IMPLEMENT');
    implemented(repo, DOC); to(repo, 'DESIGN');
    edit(repo, r => { r.level = 'B'; r.scope!.write = [DOC, WORKBOOK]; });
    ok(rec(repo, 'spec', { path: SPEC_PATH })); to(repo, 'AUDIT');
    ok(allow(repo, 'auditLastResort'));
  });
  it('cited wrongly', async () => {
    const repo = await at('B', 'AUDIT');
    both(repo, cite(1), [bad]);
    ok(allow(repo));
    refuses(repo, () => rehearse(repo, 'implement', cite(1)), ['input_invalid: auditAuthorization'], 2);
    const good = load(repo).authorizations[0]!, vary = (change: (a: typeof good) => void) => { edit(repo, r => { r.authorizations[0] = structuredClone(good); change(r.authorizations[0]!); }); both(repo, cite(1), [bad]); };
    vary(a => { a.consumedAt = a.at; }); vary(a => { a.binds.scopeDigest = h('x'); }); vary(a => { a.binds.specDigest = h('x'); }); vary(a => { a.substitute!.phase = 'post_implementation'; });
    edit(repo, r => { r.authorizations[0] = { ...structuredClone(good), substitute: { ...good.substitute!, actor: { ...good.substitute!.actor, options: {} } } }; });
    both(repo, cite(1), [at_('audit_substitute_unlisted', id)]);
  });
  it.each<[string, (repo: string) => void, string[], (1 | 2)?]>([
    ['授權改變', repo => { edit(repo, r => { r.authorizations[0]!.binds.scopeDigest = h('x'); }); }, [`ref_dispatch: ${RECORD}`], 2],
    ['消耗時間改變', repo => { edit(repo, r => { r.authorizations[0]!.consumedAt = null; }); }, [`ref_dispatch: ${RECORD}`], 2],
    ['政策改變', repo => { const path = 'scripts/devloop/policy.json', p = JSON.parse(readFileSync(join(repo, path), 'utf8')) as { version: number }; put(repo, path, JSON.stringify({ ...p, version: p.version + 1 })); }, ['brief_changed: calls.0.policyDigest']],
    ['規格改變', repo => put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '正文！')), ['spec_changed: spec.digest', 'brief_changed: calls.0.specDigest']],
  ])('fetching it again refuses: %s', async (_label, change, lines, code) => {
    const repo = await at('B', 'AUDIT');
    ok(allow(repo)); const text = ok(dispatch(repo, 'audit', cite(1))).lines;
    expect(ok(again(repo, 1)).lines).toEqual(text);
    change(repo);
    const result = again(repo, 1);
    expect([result.code, result.lines]).toEqual([code ?? 1, expect.arrayContaining(lines)]);
  });

  // 政策分流：審計派單直接帶 `auditRoute`，不另外寫授權。
  describe('policy routes', () => {
    const route = (role: 'auditSubstitute' | 'auditLastResort' = 'auditSubstitute', reason = 'quota', over: object = {}) => ({ auditRoute: { role, reason, evidence: '合成水位', ...over } });
    const numbers = (repo: string) => [load(repo).authorizations.length, load(repo).calls.map(c => c.dispatch.auditAuthorization)];

    it('both phases: the rehearsal writes nothing, the dispatch creates and consumes the record, and status names its source', async () => {
      const repo = await at('A', 'AUDIT'), before = files(repo), text = ok(rehearse(repo, 'audit', route())).lines;
      expect(files(repo)).toEqual(before);
      expect(ok(dispatch(repo, 'audit', route())).lines).toEqual(text);
      const { scope, spec, authorizations } = load(repo), { startedAt } = last(repo);
      expect(authorizations[1]).toEqual({ id: 2, kind: 'audit_substitute', at: startedAt, grantedBy: 'policy', evidence: '合成水位', covers: [], run: null, consumedAt: startedAt, substitute: { phase: 'design', actor: ASTRA, reason: 'quota', after: null }, binds: { workPackage: WP1, specDigest: spec!.digest, scopeDigest: digestOf(scope), callSeq: null } });
      expect(last(repo)).toMatchObject({ actor: ASTRA, dispatch: { auditAuthorization: 2 } });
      expect(ok(again(repo, 1)).lines).toEqual(text);
      ok(finished(repo)); ok(collect(repo));
      to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
      ok(dispatch(repo, 'review', route('auditSubstitute', 'unavailable'))); ok(finished(repo)); ok(collect(repo));
      to(repo, 'ACCEPTED_OFFLINE');
      expect((JSON.parse(run(repo, 'status', '--json').lines[0]!) as { records: unknown[] }).records).toMatchObject([{ problems: [], substituteAudits: [
        { phase: 'design', model: ASTRA.model, reason: 'quota', authorization: 2, grantedBy: 'policy' }, { phase: 'post_implementation', model: ASTRA.model, reason: 'unavailable', authorization: 3, grantedBy: 'policy' }] }]);
      expect(run(repo, 'status').lines).toContain(`  替代審計（實作前）：${ASTRA.model}，理由 quota，政策分流 #2`);
    });
    it('only an audit dispatch without a hand-written number may ask for one, and nothing is left behind when it fails', async () => {
      const repo = await at('B', 'AUDIT');
      both(repo, { ...route(), auditAuthorization: 1 }, ['input_invalid: auditRoute'], 'audit', 2);
      for (const role of ['design', 'implement'] as const) both(repo, route(), ['input_invalid: auditRoute'], role, 2);
      for (const [field, value] of [['role', 'audit'], ['reason', 'safety_refusal'], ['evidence', ' ']] as const) both(repo, route('auditSubstitute', 'quota', { [field]: value }), [`input_invalid: auditRoute.${field}`], 'audit', 2);
      both(repo, route('auditSubstitute', 'quota', { evidence: '見 https://example.invalid/x' }), ['record_leak: url_host']);
      expect(load(repo).authorizations).toEqual([]);
    });
    it('the host joins a higher-ranked service failure; a retry keeps the number, so the limit cannot be reset', async () => {
      const repo = await at('B', 'AUDIT'), down = () => ok(interrupted(repo, 'service_failure'));
      ok(dispatch(repo, 'audit')); down();
      ok(dispatch(repo, 'audit', route('auditSubstitute', 'unavailable'))); down();
      expect(load(repo).authorizations).toMatchObject([{ grantedBy: 'policy', substitute: { after: 1 } }]);
      ok(dispatch(repo, 'audit', route('auditSubstitute', 'unavailable'))); down();
      expect(numbers(repo)).toEqual([1, [null, 1, 1]]);
      both(repo, route(), [reused]);
      // 空走一次設計仍是同一工作。
      to(repo, 'DESIGN', 'AUDIT'); both(repo, route(), [reused]);
      ok(dispatch(repo, 'audit', route('auditLastResort', 'unavailable')));
      expect(load(repo).authorizations[1]).toMatchObject({ substitute: { actor: GEMINI, after: 3 } });
    });
    it('a number the user granted is kept too', async () => {
      const repo = await at('B', 'AUDIT');
      ok(allow(repo)); ok(dispatch(repo, 'audit', cite(1))); ok(interrupted(repo, 'service_failure'));
      ok(dispatch(repo, 'audit', route())); ok(interrupted(repo, 'service_failure'));
      expect(numbers(repo)).toEqual([1, [1, 1]]);
      both(repo, route(), [reused]);
    });
    it.each(['safety_refusal', 'unknown'] as const)('after %s only the user can name another auditor', async outcome => {
      const repo = await at('B', 'AUDIT');
      ok(dispatch(repo, 'audit')); ok(interrupted(repo, outcome));
      both(repo, route(), ['audit_route_refused: calls.1']);
      ok(allow(repo, 'auditSubstitute', { reason: outcome === 'unknown' ? 'unavailable' : outcome, after: 1 }));
      ok(dispatch(repo, 'audit', cite(1)));
      // 使用者另行授權後發生服務故障，仍不能讓自動分流借用這筆授權重試。
      ok(interrupted(repo, 'service_failure'));
      both(repo, route(), ['audit_route_refused: calls.2']);
      ok(dispatch(repo, 'audit', cite(1)));
    });
    it('author_conflict needs the record to show that the first choice wrote the content; a routed author is still refused', async () => {
      both(await at('B', 'AUDIT'), route('auditSubstitute', 'author_conflict'), ['audit_route_author: calls.0']);
      const drafted = async (actor: Call['actor']) => { const repo = await at('B', 'DESIGN'); ok(dispatch(repo, 'design', { actor })); ok(finished(repo)); to(repo, 'AUDIT'); return repo; };
      const byFirst = await drafted(policy.roles.audit as Call['actor']);
      both(byFirst, {}, ['audit_self: calls.0']);
      ok(dispatch(byFirst, 'audit', route('auditSubstitute', 'author_conflict')));
      both(await drafted(ASTRA as Call['actor']), route(), ['audit_self: calls.0']);
    });
    it.each<[string, (p: { quotaRouting?: { auditPool: string[] } }) => void]>([
      ['沒有審計池', p => { delete p.quotaRouting; }], ['角色不在池內', p => { p.quotaRouting!.auditPool = ['audit']; }]
    ])('the policy in force decides: %s', async (_label, change) => {
      const repo = await at('B', 'DESIGN'), path = 'scripts/devloop/policy.json', p = JSON.parse(readFileSync(join(repo, path), 'utf8')) as Parameters<typeof change>[0];
      change(p); put(repo, path, JSON.stringify(p)); commitAll(repo); ok(rec(repo, 'base')); to(repo, 'AUDIT');
      both(repo, route(), ['audit_route_pool: calls.0']);
    });
    it('the last resort stays outside sensitive paths', async () => {
      const repo = designed('B', r => { r.scope!.write = ['AGENTS.md']; r.scope!.boundaryRationale = '合成'; });
      to(repo, 'AUDIT');
      both(repo, route('auditLastResort'), [at_('audit_substitute_scope', id)]);
      ok(dispatch(repo, 'audit', route()));
    });
    it('a confirming audit stays on the number of the audit it confirms; a full audit of revised content gets its own', async () => {
      const repo = await at('B', 'AUDIT');
      ok(dispatch(repo, 'audit', route())); ok(finished(repo)); ok(collect(repo, { findings: [finding('open')] })); commitAll(repo);
      to(repo, 'DESIGN'); put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '修訂。')); ok(rec(repo, 'spec', { path: SPEC_PATH })); to(repo, 'AUDIT');
      ok(rehearse(repo, 'audit', route()));
      expect(JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!)).toMatchObject({ auditor: { authorization: 2 } });
      ok(dispatch(repo, 'audit', { confirms: 1, ...route() })); ok(finished(repo)); ok(collect(repo, { findings: [finding('fixed')] }));
      expect(numbers(repo)).toEqual([1, [1, 1]]);
      to(repo, 'READY');
    });
  });
});
