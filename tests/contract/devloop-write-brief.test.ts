import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { FACT_SENTENCES } from '../../scripts/devloop/brief.js';
import { sha256 } from '../../scripts/devloop/digest.js';
import type { Call, FactName } from '../../scripts/devloop/record.js';
import { createDevloopWriteDriver, type Kind, type Point } from './helpers/devloop-write-driver.js';
import { CHALLENGE, FILES, finding, h, LEDGER, policy, put, RECORD, SIG, SPEC_PATH, V2, WORKBOOK, WP1, yes, temp, type Edit } from './helpers/devloop-repo.js';

// V31 §7.2：派單預演與實際派單（`brief`、`record call`）的一致性、拒絕條件、回退與重新取得。
// 全部在臨時倉庫執行；驅動與停點模板在 helpers/devloop-write-driver.ts。

const driver = createDevloopWriteDriver(temp);
const { IN, BODY, run, write, rec, load, ledger, edit, ok, go, to, callInput, dispatch, rehearse, finished, interrupted, collect, audited, implemented, verified, designed, advance, at, files, refuses, at_, last } = driver;
afterEach(() => driver.restorePath());
afterAll(() => driver.disposeTemplates());

describe('devloop record: the whole flow', () => {
  it('goes from DESIGN to CONFIRMED with commands only, apart from the commit', async () => {
    const repo = await at('B', 'EXPOSED');
    ok(rec(repo, 'exposure', { results: [{ signal: SIG, eligible: 1, recurred: 0, runs: [{ date: '2026-12-28', productCommit: load(repo).landed!.commit, ordinal: 1, configDigest: null, source: 'progress.jsonl', fields: ['op'] }] }] }));
    to(repo, 'CONFIRMED');
    const r = load(repo);
    expect(r.history.map(x => x.to)).toEqual(['SIGNAL', 'TRIAGE', 'ROOT_REVIEW', 'DESIGN', 'AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'ACCEPTED_OFFLINE', 'AWAITING_EXPOSURE', 'EXPOSED', 'CONFIRMED']);
    expect(r.verifications).toMatchObject([{ capture: 'runner', files: 2, tests: 7, exitCode: 0, environment: { npm: '11.0.0', python: '3.13.0' } }]);
    expect(r.signals).toEqual([{ id: SIG, patchKeys: [`${WP1}/change`] }]);
    expect(ledger(repo).events.map(e => [e.key, e.order])).toEqual([[`${WP1}/review-1`, 1], ['V1/a', 10], [`${WP1}/change`, 20], [`${WP1}/exposure-1`, 30]]);
    expect(run(repo, 'status').code).toBe(0);
    expect(run(repo, 'leak-scan').lines).not.toContain('structure_invalid');
  });
  it('level A and both kinds of level C reach acceptance too', async () => {
    for (const kind of ['A', 'C', 'Cs'] as const) { const repo = await at(kind, 'ACCEPTED_OFFLINE'); expect(run(repo, 'status'), kind).toMatchObject({ code: 0 }); }
    expect(load(await at('A', 'ACCEPTED_OFFLINE')).calls.map(c => [c.role, c.dispatch.boundaryAuthorization])).toEqual([['audit', 1], ['implement', 1], ['review', 1]]);
  });
});

// ---------- §7.2 ----------

// 只核對命令的責任歸屬，不鎖定整段派單的措辭或版面。
function expectImplementationChecks(text: string) {
  expect(text).toContain('npm run typecheck');
  expect(text).toMatch(/主控[^\n]*npm run check/);
  expect(text).not.toContain('完成前執行驗收命令');
}

/** 沒有聲明段的回退派單，操作邊界只能寫在「限制」行。 */
function expectNeutralLimits(text: string) {
  expect(text).not.toContain('【強制工程邊界聲明】');
  const limits = text.split('\n').find(line => line.startsWith('限制：'));
  for (const item of ['不連線目標', '不讀取憑證或 `.env`', '不讀取題目材料', '不呼叫真實求解模型', '不啟動真實求解 run', '不修改產品的角色、Skill 或方法文字', '不建立對外網路連線', '不啟動容器', '不新增或放寬工具、網路、沙箱、權限或預算']) expect(limits).toContain(item);
}

const CODEX = { provider: 'codex', model: 'gpt-6.3-astra', options: {} };

describe('devloop brief: the rehearsal and the dispatch are the same', () => {
  // `expectsStatement` 逐列手寫，不由程式中的常數推導，否則常數寫錯時期望會跟著錯。
  it.each<[string, Kind, Point, Call['role'], object, boolean]>([
    ['design', 'B', 'DESIGN', 'design', {}, false], ['design by another model', 'B', 'DESIGN', 'design', { actor: { provider: 'x', model: 'designer-2', options: {} } }, false],
    ['design by codex', 'B', 'DESIGN', 'design', { actor: CODEX }, true],
    ['audit', 'B', 'AUDIT', 'audit', {}, true], ['implement', 'B', 'IMPLEMENT', 'implement', {}, true], ['level C', 'C', 'IMPLEMENT', 'implement', {}, true], ['level A', 'A', 'IMPLEMENT', 'implement', {}, true],
  ])('%s: same text, digests and target; brief writes nothing', async (_label, kind, point, role, over, expectsStatement) => {
    const repo = await at(kind, point), before = files(repo), text = ok(rehearse(repo, role, over)).lines[0]!;
    const json = JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { target: unknown; text: string; digests: Record<string, unknown> };
    expect(files(repo)).toEqual(before);
    expect(ok(dispatch(repo, role, over)).lines).toEqual([text]);
    const call = last(repo), level = kind === 'Cs' ? 'C' : kind;
    expect(json).toEqual({ target: call.actor, auditor: role === 'audit' ? { authorization: null, higherRanked: [] } : null, text, digests: { spec: call.specDigest, scope: call.scopeDigest, policy: call.policyDigest, design: call.designDigest, body: call.bodyDigest, prompt: call.dispatch.promptDigest } });
    expect(call.actor).toEqual((over as { actor?: unknown }).actor ?? policy.roles[role === 'design' ? 'design' : role === 'audit' ? 'audit' : policy.fallback.from[level]]);
    expect([call.dispatch.promptDigest, call.bodyDigest, call.priorOutcomeDisclosed]).toEqual([sha256(text), sha256('派單正文\n'), false]);
    // 段落順序，以及正文原樣在最後。沒有聲明段時，派單直接由角色標頭開始。
    const parts = [...(expectsStatement ? ['【強制工程邊界聲明】'] : []), `工作包：${WP1}`, '規格：', '派單正文\n'];
    expect(text.startsWith(parts[0]!)).toBe(true);
    expect(parts.map(part => text.indexOf(part)).every((x, i, all) => x >= 0 && (i === 0 || x > all[i - 1]!))).toBe(true);
    if (!expectsStatement) expect(text).not.toContain('【強制工程邊界聲明】');
    // 附聲明的實作派單，值為 `yes` 的內容只寫在聲明裡，不重複列例外。
    if (role === 'implement') { expectImplementationChecks(text); expect(text).not.toContain('邊界例外：'); }
    else expect(text).not.toContain('npm run typecheck');
    expect(text.endsWith('派單正文\n')).toBe(true);
    // 之後可重新取得同一份。
    const saved = readFileSync(join(repo, RECORD), 'utf8');
    expect(ok(run(repo, 'brief', WP1, '--call', String(call.seq), '--body', BODY)).lines).toEqual([text]);
    expect(readFileSync(join(repo, RECORD), 'utf8')).toBe(saved);
  });
  it('review lists the open blockers and the audit it confirms', async () => {
    const repo = await at('B', 'VERIFY');
    await verified(repo); to(repo, 'POST_AUDIT');
    audited(repo, 'review', { findings: [finding('open', { claim: '合成主張甲' })] });
    const text = ok(dispatch(repo, 'review', { confirms: 2 })).lines[0]!;
    expect(text).toContain('審計階段：實作後\n確認對象：第 2 筆審計\n未解決的 blocker，須以同一編號逐項回覆：\n- B1（scope）：合成主張甲');
    ok(finished(repo)); ok(collect(repo, { findings: [finding('fixed')] }));
    expect(load(repo).audits.map(a => [a.phase, a.confirms])).toEqual([['design', null], ['post_implementation', null], ['post_implementation', 2]]);
    ok(go(repo, 'ACCEPTED_OFFLINE'));
  });
  it('only blockers that `gate` still counts are listed: fixed once, a later note under the same id does not reopen it', async () => {
    const repo = await at('B', 'AUDIT'), text = () => ok(rehearse(repo, 'audit')).lines[0]!;
    audited(repo, 'audit', { findings: [finding('open')] });
    // 只調低嚴重度不算解決，仍列出，並附最後一次的主張。
    audited(repo, 'audit', { findings: [finding('open', { severity: 'note', claim: '合成主張乙' })] });
    expect(text()).toContain('- B1（scope）：合成主張乙');
    audited(repo, 'audit', { confirms: 2, findings: [finding('fixed')] });
    expect(text()).toContain('未解決的 blocker：無');
    audited(repo, 'audit', { findings: [finding('open', { severity: 'note' })] });
    expect(text()).toContain('未解決的 blocker：無');
    to(repo, 'READY');
  });
  it('the statement says what is true: every “no” sentence, the details of every “yes”, and never an authorization during DESIGN', async () => {
    // 預設的方案設計模型不附聲明，所以設計階段的聲明內容以會附聲明的 provider 驗證。
    const firstLine = (repo: string, role: Call['role'], over: object = {}) => ok(rehearse(repo, role, over)).lines[0]!.split('\n')[0]!;
    const fresh = await at('B', 'DESIGN'), sentences = Object.values(FACT_SENTENCES).join('；');
    expect(firstLine(fresh, 'design', { actor: CODEX })).toBe(`【強制工程邊界聲明】本次任務是對架構優化工作的唯讀設計。${sentences}。`);
    expect(ok(rehearse(fresh, 'design')).lines[0]).not.toContain('【強制工程邊界聲明】');
    expect(firstLine(await at('B', 'AUDIT'), 'audit')).toBe(`【強制工程邊界聲明】本次任務是對架構優化工作的唯讀審計。${sentences}。`);
    for (const name of ['boundaryChange', 'network', 'containers'] as const) {
      const repo = designed('A', r => { r.scope!.facts.network = 'no'; r.scope!.factDetails = []; yes(r, name); }), design = ok(rehearse(repo, 'design', { actor: CODEX })).lines[0]!;
      expect(design).toContain('所屬工作預計涉及合成內容，尚待使用者授權；本派單只做唯讀設計，不執行上述操作');
      expect(design).not.toContain('依使用者授權');
      await advance(repo, 'A', 'AUDIT');
      expect(ok(rehearse(repo, 'audit')).lines[0]).toContain('所屬工作涉及合成內容，依使用者授權 #1；該授權只放行修改程式，不是真實執行授權。本派單為唯讀，不執行上述操作');
      expect(ok(rehearse(repo, 'audit')).lines[0]!.split('\n')[0]).not.toContain(FACT_SENTENCES[name]);
    }
    const assets = designed('B', r => yes(r, 'productMethodAssets'));
    to(assets, 'AUDIT');
    const text = ok(rehearse(assets, 'audit')).lines[0]!;
    expect(text).toContain('所屬工作會修改產品的角色、Skill 或方法文字：合成內容');
    expect(text).not.toContain('使用者授權');
  });
});

describe('devloop brief: refusals', () => {
  /** `brief` 與 `record call` 對同一輸入回報相同的錯誤碼，都不輸出派單文字，也不改檔案。 */
  const both = (repo: string, role: Call['role'], over: object, lines: string[], code: 1 | 2 = 1) => {
    refuses(repo, () => rehearse(repo, role, over), lines, code);
    refuses(repo, () => dispatch(repo, role, over), lines, code);
  };
  it('each role has its own state', async () => {
    const wrong = at_('brief_state', 'state');
    for (const [point, roles] of [['DESIGN', ['audit', 'implement', 'review']], ['AUDIT', ['design', 'implement', 'review']], ['IMPLEMENT', ['design', 'audit', 'review']]] as const) {
      const repo = await at('B', point);
      for (const role of roles) both(repo, role, {}, [wrong]);
    }
  });
  it.each(['design', 'audit', 'implement', 'review'] as const)('facts that cannot be stated stop a %s dispatch', async role => {
    const point: Record<Call['role'], Point> = { design: 'DESIGN', audit: 'AUDIT', implement: 'IMPLEMENT', review: 'VERIFY' }, repo = await at('B', point[role]);
    if (role === 'review') { await verified(repo); to(repo, 'POST_AUDIT'); }
    const original = load(repo), codes = (change: Edit) => { put(repo, RECORD, JSON.stringify(original)); edit(repo, change); const result = rehearse(repo, role); expect(result.code).toBe(1); expect(dispatch(repo, role)).toEqual(result); return result.lines; };
    const fact = (name: FactName) => `scope.facts.${name}`;
    expect(codes(r => { r.scope!.facts.network = 'unknown'; })).toEqual([at_('boundary_unknown', fact('network'))]);
    for (const name of ['challengeMaterials', 'credentials', 'targetContact', 'realModelCalls', 'realRun'] as const) expect(codes(r => yes(r, name))).toEqual([at_('boundary_unsupported', fact(name))]);
    expect(codes(r => { r.scope!.facts.productMethodAssets = 'yes'; })).toEqual([at_('fact_detail', fact('productMethodAssets'))]);
    if (role !== 'design') expect(codes(r => yes(r, 'network'))).toEqual([at_('authorization_missing', 'authorizations')]);
  });
  it.each(['design', 'implement'] as const)('level C with method assets stops a %s dispatch', async role => {
    const repo = await at('C', role === 'design' ? 'DESIGN' : 'IMPLEMENT');
    edit(repo, r => yes(r, 'productMethodAssets'));
    both(repo, role, {}, [at_('level_too_low', 'level')]);
  });
  it('only design may name its model; only audits confirm; only implement falls back', async () => {
    const repo = await at('B', 'IMPLEMENT'), actor = { provider: 'x', model: 'other', options: {} };
    both(repo, 'implement', { actor }, [at_('call_actor', 'actor')]);
    both(repo, 'implement', { confirms: 1 }, [at_('call_confirms', 'confirms')]);
    for (const [role, point] of [['design', 'DESIGN'], ['audit', 'AUDIT']] as const) both(await at('B', point), role, { fallbackOf: 1 }, [at_('input_invalid', 'fallbackOf')], 2);
    both(repo, 'implement', { fallbackAuthorizations: [1] }, [at_('call_authorization', 'fallbackAuthorizations.0')]);
  });
  it('an audit has to be recordable: a spec, no authorship, and the last audit of its phase', async () => {
    const plain = await at('C', 'VERIFY');
    await verified(plain); to(plain, 'POST_AUDIT');
    both(plain, 'review', {}, [at_('audit_spec_missing', 'spec')]);
    expect(load(plain).calls).toHaveLength(1);
    to(plain, 'ACCEPTED_OFFLINE');
    const specced = await at('Cs', 'VERIFY');
    await verified(specced); to(specced, 'POST_AUDIT');
    ok(rehearse(specced, 'review'));
    put(specced, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '正文！'));
    both(specced, 'review', {}, [at_('spec_changed', 'spec.digest')]);

    const own = await at('B', 'DESIGN'), auditor = policy.roles.audit;
    ok(dispatch(own, 'design', { actor: auditor })); ok(finished(own)); to(own, 'AUDIT');
    both(own, 'audit', {}, [at_('audit_self', 'calls.0')]);

    const repo = await at('B', 'AUDIT');
    both(repo, 'audit', { confirms: 1 }, [at_('call_confirms', 'confirms')]);
    audited(repo, 'audit'); audited(repo, 'audit', { confirms: 1 });
    both(repo, 'audit', { confirms: 1 }, [at_('call_confirms', 'confirms')]);
    ok(rehearse(repo, 'audit', { confirms: 2 }));
    to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
    both(repo, 'review', { confirms: 2 }, [at_('call_confirms', 'confirms')]);
  });
  it('an audit that is pending or not recorded comes first', async () => {
    const repo = await at('B', 'AUDIT'), first = at_('audit_unrecorded', 'calls.0');
    ok(dispatch(repo, 'audit'));
    both(repo, 'audit', {}, [first]);
    // 重新取得時，它自己仍為 pending，不能成為拒絕自己的理由。
    ok(run(repo, 'brief', WP1, '--call', '1', '--body', BODY));
    ok(finished(repo));
    both(repo, 'audit', {}, [first]);
    refuses(repo, () => go(repo, 'READY'), [`need_design_audit: ${RECORD}`]);
    const later = await at('B', 'ACCEPTED_OFFLINE');
    to(later, 'VERIFY', 'POST_AUDIT'); ok(dispatch(later, 'review')); ok(finished(later));
    both(later, 'review', {}, [at_('audit_unrecorded', 'calls.2')]);
    to(later, 'IMPLEMENT');
    both(later, 'implement', {}, [at_('audit_unrecorded', 'calls.2')]);
  });
  it('a clock behind the record stops the rehearsal as well as the dispatch', async () => {
    const repo = await at('B', 'IMPLEMENT'), when = driver.getMinute();
    driver.setMinute(-5000);
    try { both(repo, 'implement', {}, ['clock_backwards: history']); } finally { driver.setMinute(when); }
    ok(rehearse(repo, 'implement'));
  });
  it('leaks in any part of the text stop everything, and nothing is echoed', async () => {
    const SECRETS: Array<[string, string]> = [['challenge_name', CHALLENGE.replace('-', '_').toUpperCase()], ['flag', ['flag{', 'synthetic}'].join('')], ['secret_strict', `sk-${'a'.repeat(20)}`], ['home_path', ['', 'home', 'someone', 'x'].join('/')]];
    for (const [code, value] of SECRETS) {
      const repo = await at('B', 'IMPLEMENT');
      put(repo, BODY, `正文 ${value}`);
      both(repo, 'implement', {}, [at_('brief_leak', `body:${code}`)]);
    }
    const [code, value] = SECRETS[0]!, repo = await at('B', 'IMPLEMENT');
    ok(dispatch(repo, 'implement')); ok(interrupted(repo, 'service_failure'));
    edit(repo, r => { r.calls[1]!.outcomeEvidence = value; });
    both(repo, 'implement', {}, [at_('brief_leak', `prior:${code}`)]);
    const audit = await at('B', 'AUDIT');
    audited(audit, 'audit', { findings: [finding('open')] });
    edit(audit, r => { r.audits[0]!.findings[0]!.claim = value; });
    both(audit, 'audit', { confirms: 1 }, [at_('brief_leak', `record:${code}`)]);
    const fact = await at('B', 'DESIGN');
    edit(fact, r => { yes(r, 'productMethodAssets'); r.scope!.factDetails[0]!.detail = value; });
    both(fact, 'design', { actor: CODEX }, [at_('brief_leak', `statement:${code}`)]);
    // 不附聲明的派單文字裡沒有這段明細，改由紀錄本身的洩漏檢查攔下；同樣不輸出任何派單文字。
    both(fact, 'design', {}, [at_('record_leak', code)]);
    // 不入庫的正文可以有一般絕對路徑與 URL。
    const usual = await at('B', 'IMPLEMENT');
    put(usual, BODY, '見 /srv/data/x 與 https://a.example.test/x');
    ok(rehearse(usual, 'implement'));
  });
  it('the body is a small UTF-8 file inside .devloop, compared byte by byte', async () => {
    const repo = await at('B', 'IMPLEMENT'), body = (path: string, lines: string[], code: 1 | 2 = 2) => both(repo, 'implement', { body: path }, lines, code);
    put(repo, '.devloop/big', 'x'.repeat(64 * 1024 + 1)); put(repo, '.devloop/full', 'x'.repeat(64 * 1024)); writeFileSync(join(repo, '.devloop/bytes'), Buffer.from([0xff, 0xfe])); symlinkSync('body.md', join(repo, '.devloop/link'));
    body('docs/other.md', ['input_invalid: body']); body('.devloop/../docs/other.md', ['path_outside: .devloop']); body('.devloop/link', ['file_symlink: .devloop']); body('.devloop/none', ['file_missing: .devloop']);
    body('.devloop/big', ['input_too_large: .devloop']); body('.devloop/bytes', ['input_invalid: body']);
    ok(rehearse(repo, 'implement', { body: '.devloop/full' }));
    const digests = ['x', 'x ', 'x\n', 'x\r\n', '\ufeffx'].map(text => { put(repo, BODY, text); run(repo, 'brief', WP1, '--input', write(repo, callInput('implement')), '--json'); return (JSON.parse(run(repo, 'brief', WP1, '--input', IN, '--json').lines[0]!) as { digests: { body: string } }).digests.body; });
    expect(digests).toEqual(['x', 'x ', 'x\n', 'x\r\n', '\ufeffx'].map(text => sha256(Buffer.from(text))));
  });
});

describe('devloop brief: fallbacks and their authorizations', () => {
  const broken = async (kind: Kind, over: object = {}, outcome = 'safety_refusal') => { const repo = await at(kind, 'IMPLEMENT'); ok(dispatch(repo, 'implement')); ok(interrupted(repo, outcome, over)); return repo; };
  const origin = (repo: string) => load(repo).calls.length;
  const allow = (repo: string, covers: string[]) => ok(rec(repo, 'authorization', { kind: 'fallback', evidence: '使用者確認', covers, callSeq: origin(repo), run: null }));
  const CHANGED = { settings: { switchPrompt: 'none', globalConfigChanged: 'yes' } };
  it('a refusal is followed by the fallback at every level, with the earlier result in the text', async () => {
    for (const kind of ['B', 'C', 'Cs'] as const) {
      const repo = await broken(kind), n = origin(repo), text = ok(dispatch(repo, 'implement', { fallbackOf: n })).lines[0]!;
      expectImplementationChecks(text);
      expectNeutralLimits(text);
      // 九項事實全為 `no`：沒有例外可列。
      expect(text).not.toContain('邊界例外：');
      expect(text).toContain('前次結果：safety_refusal\n理由摘要：合成理由\n你可以拒絕；拒絕時請說明理由。');
      expect(last(repo)).toMatchObject({ fallbackOf: n, priorOutcomeDisclosed: true, actor: policy.roles.implementFallback });
    }
    const retried = await broken('B', {}, 'service_failure');
    expect(ok(dispatch(retried, 'implement')).lines[0]).toContain('前次結果：service_failure');
    expect(last(retried).priorOutcomeDisclosed).toBe(true);
  });
  it('without the statement the fallback still says what the work touches, and that the authorization is not for execution', async () => {
    // B 級只有方法資產為 `yes`：列出實際明細，但不虛構授權句。
    const assets = designed('B', r => yes(r, 'productMethodAssets'));
    to(assets, 'AUDIT'); audited(assets, 'audit'); to(assets, 'READY', 'IMPLEMENT'); ok(dispatch(assets, 'implement')); ok(interrupted(assets, 'service_failure'));
    allow(assets, ['boundary']);
    const methods = ok(dispatch(assets, 'implement', { fallbackOf: 2, fallbackAuthorizations: [1] })).lines[0]!;
    // A 級：保留授權依據，以及「只放行修改程式」的界線。授權 #1 是邊界變更，#2 是回退。
    const network = await at('A', 'IMPLEMENT');
    ok(dispatch(network, 'implement')); ok(interrupted(network, 'service_failure'));
    allow(network, ['boundary']);
    const boundary = ok(dispatch(network, 'implement', { fallbackOf: 2, fallbackAuthorizations: [2] })).lines[0]!;

    for (const [repo, text] of [[assets, methods], [network, boundary]] as const) {
      expect(last(repo).actor).toEqual(policy.roles.implementFallback);
      expectNeutralLimits(text);
      // 例外行是派單文字的一部分，重新取得須逐字相同。
      expect(ok(run(repo, 'brief', WP1, '--call', String(last(repo).seq), '--body', BODY)).lines).toEqual([text]);
    }
    expect(methods).toContain('邊界例外：所屬工作會修改產品的角色、Skill 或方法文字：合成內容。');
    expect(methods).not.toContain('使用者授權');
    expect(boundary).toContain('邊界例外：所屬工作涉及合成內容，依使用者授權 #1；該授權只放行修改程式，不是真實執行授權。');
  });
  it('the conditions are checked before the dispatch', async () => {
    const repo = await broken('B'), F = (code: string) => at_('fallback_invalid', `calls.2:${code}`);
    refuses(repo, () => rehearse(repo, 'implement'), [at_('retry_refused', 'calls.2')]);
    put(repo, BODY, '改寫的正文');
    refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2 }), [F('F7')]);
    put(repo, BODY, '派單正文\n'); put(repo, WORKBOOK, '// 之後又改動\n');
    refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2 }), [F('F5')]);
    const over = await broken('B', {}, 'scope_violation');
    refuses(over, () => rehearse(over, 'implement', { fallbackOf: 2 }), [F('F2'), at_('scope_refused', 'calls.2')]);
  });
  it('one interruption gives one fallback', async () => {
    const repo = await broken('B', {}, 'service_failure');
    ok(dispatch(repo, 'implement', { fallbackOf: 2 }));
    refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2 }), [`call_overlap: ${RECORD}`]);
    ok(interrupted(repo, 'service_failure'));
    refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2 }), ['fallback_invalid: calls.2:F8', 'fallback_invalid: calls.3:F1', 'fallback_invalid: calls.3:F8']);
  });
  it('an authorization is chosen explicitly, rehearsed without being used up, and consumed by the dispatch', async () => {
    const repo = await broken('B', CHANGED), choose = (ids: number[]) => ({ fallbackOf: 2, fallbackAuthorizations: ids });
    allow(repo, ['settings']);
    refuses(repo, () => rehearse(repo, 'implement', choose([])), ['fallback_invalid: calls.2:F4']);
    const before = files(repo), text = ok(rehearse(repo, 'implement', choose([1]))).lines;
    expect(files(repo)).toEqual(before);
    expect(ok(dispatch(repo, 'implement', choose([1]))).lines).toEqual(text);
    const r = load(repo);
    expect([r.authorizations[0]!.consumedAt, last(repo).dispatch.fallbackAuthorizations]).toEqual([last(repo).startedAt, [1]]);
    // 重新取得只核對，不再次消耗。
    expect(ok(run(repo, 'brief', WP1, '--call', '3', '--body', BODY)).lines).toEqual(text);
    expect(load(repo)).toEqual(r);
  });
  it('level C without a spec uses an authorization bound to “no spec”', async () => {
    const repo = await broken('C', CHANGED);
    allow(repo, ['settings']);
    expect(load(repo).authorizations[0]!.binds.specDigest).toBeNull();
    ok(dispatch(repo, 'implement', { fallbackOf: 1, fallbackAuthorizations: [1] }));
  });
  it('refuses every authorization that is wrong, spent, early or not needed', async () => {
    const bad = (i: number) => at_('call_authorization', `fallbackAuthorizations.${i}`), repo = await broken('B', CHANGED), before = (ids: number[], lines: string[]) => refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2, fallbackAuthorizations: ids }), lines);
    allow(repo, ['settings']); allow(repo, ['boundary']); allow(repo, ['boundary', 'settings']);
    before([9], [bad(0)]);
    before([2], [bad(0)]);
    // 兩筆涵蓋同一項：任何一筆都不是不可缺少。
    before([1, 3], [bad(0), bad(1)]); before([1, 1], [bad(0), bad(1)]);
    before([1, 2], [bad(1)]);
    refuses(repo, () => rehearse(repo, 'implement', { fallbackOf: 2, fallbackAuthorizations: [1, 2, 3] }), ['input_invalid: fallbackAuthorizations'], 2);
    const good = load(repo).authorizations[0]!, vary = (change: (a: typeof good) => void) => { edit(repo, r => { r.authorizations[0] = structuredClone(good); change(r.authorizations[0]!); }); };
    vary(a => { a.consumedAt = a.at; }); before([1], [bad(0)]);
    vary(a => { a.binds.scopeDigest = h('x'); }); before([1], [bad(0)]);
    vary(a => { a.binds.specDigest = null; }); before([1], [bad(0)]);
    vary(a => { a.at = load(repo).calls[1]!.startedAt; }); before([1], [bad(0)]);
    vary(() => {}); ok(rehearse(repo, 'implement', { fallbackOf: 2, fallbackAuthorizations: [1] }));
  });
  it('one authorization for both items, or one each', async () => {
    for (const covers of [[['boundary', 'settings']], [['boundary'], ['settings']]]) {
      const repo = designed('B', r => yes(r, 'productMethodAssets'));
      to(repo, 'AUDIT'); audited(repo, 'audit'); to(repo, 'READY', 'IMPLEMENT'); ok(dispatch(repo, 'implement')); ok(interrupted(repo, 'service_failure', CHANGED));
      for (const one of covers) allow(repo, one);
      ok(dispatch(repo, 'implement', { fallbackOf: 2, fallbackAuthorizations: covers.map((_, i) => i + 1) }));
    }
  });
});

describe('devloop brief: fetching a saved dispatch again', () => {
  const saved = async (kind: Kind = 'B') => { const repo = await at(kind, 'IMPLEMENT'), text = ok(dispatch(repo, 'implement')).lines; return { repo, text, seq: load(repo).calls.length }; };
  const again = (repo: string, seq: number, body = BODY) => run(repo, 'brief', WP1, '--call', String(seq), '--body', body);
  it('works again after a block, but not while blocked', async () => {
    const { repo, text, seq } = await saved();
    ok(go(repo, 'BLOCKED_USER', { blocked: { code: 'x', needs: 'x' } }));
    refuses(repo, () => again(repo, seq), ['brief_state: state']);
    to(repo, 'IMPLEMENT');
    expect(ok(again(repo, seq)).lines).toEqual(text);
  });
  it.each<[string, (repo: string) => void, string[]]>([
    ['工作區已改變', repo => put(repo, WORKBOOK, '// 改\n'), ['brief_changed: calls.1.workspace']],
    ['正文改變', repo => put(repo, BODY, '派單正文'), ['brief_changed: calls.1.bodyDigest']],
    ['規格改變', repo => put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '正文！')), ['spec_changed: spec.digest', 'design_audit_invalid: digest', 'brief_changed: calls.1.specDigest', 'brief_changed: calls.1.workspace']],
    ['根源結論改變', repo => { edit(repo, r => { if (r.root?.mode === 'full') r.root.lockRationale = '改寫'; }); }, ['design_audit_invalid: design', 'brief_changed: calls.1.designDigest']],
    ['政策改變', repo => { const path = 'scripts/devloop/policy.json', p = JSON.parse(readFileSync(join(repo, path), 'utf8')) as { version: number }; put(repo, path, JSON.stringify({ ...p, version: p.version + 1 })); }, ['sensitive_rationale: scope.boundaryRationale', 'design_audit_invalid: digest', 'brief_changed: calls.1.policyDigest', 'brief_changed: calls.1.workspace']],
    ['已有結果', repo => { ok(finished(repo)); }, ['brief_changed: calls.1.outcome']],
    ['帳本使工作上鎖', repo => { const x = ledger(repo); x.events.push(V2); put(repo, LEDGER, JSON.stringify(x)); }, [`lock_new_evidence: ${SIG}`, 'lock_audit_opinion: audits']],
  ])('refuses: %s', async (_label, change, lines) => {
    const { repo, seq } = await saved();
    change(repo);
    refuses(repo, () => again(repo, seq), lines);
  });
  it('refuses when the authorization it was bound to has changed, or the call does not exist', async () => {
    const { repo, seq } = await saved('A');
    refuses(repo, () => again(repo, 9), ['brief_changed: calls.8']);
    edit(repo, r => { r.authorizations[0]!.binds.scopeDigest = h('x'); });
    refuses(repo, () => again(repo, seq), [`ref_dispatch: ${RECORD}`], 2);
  });
  it('refuses an audit whose settings are not those of the policy', async () => {
    const design = await at('B', 'AUDIT'), post = await at('B', 'VERIFY');
    await verified(post); to(post, 'POST_AUDIT');
    for (const [repo, role] of [[design, 'audit'], [post, 'review']] as const) {
      ok(dispatch(repo, role));
      const n = load(repo).calls.length, original = readFileSync(join(repo, RECORD), 'utf8');
      ok(again(repo, n));
      for (const change of [(a: Call['actor']) => { a.model = 'other'; }, (a: Call['actor']) => { a.options = {}; }]) {
        put(repo, RECORD, original); edit(repo, r => { change(r.calls[n - 1]!.actor); });
        refuses(repo, () => again(repo, n), [`brief_changed: calls.${n - 1}.actor`]);
      }
    }
  });
  it('refuses once the work has gone back and come again', async () => {
    const repo = await at('B', 'DESIGN');
    ok(dispatch(repo, 'design')); to(repo, 'ROOT_REVIEW', 'DESIGN');
    refuses(repo, () => again(repo, 1), ['brief_changed: calls.0.history']);
  });
});
