import { existsSync, readdirSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { digestOf, specDigest } from '../../scripts/devloop/digest.js';
import { execute } from '../../scripts/devloop/main.js';
import { designOf, type State } from '../../scripts/devloop/record.js';
import { createDevloopWriteDriver } from './helpers/devloop-write-driver.js';
import { CHALLENGE, FILES, finding, git, h, LEDGER, patch, put, RECORD, record, repository, SIG, signal, SPEC_PATH, V1, WORKBOOK, WP1, WP2, temp, type Event } from './helpers/devloop-repo.js';

// V31 §7.3：`record` 各子命令的狀態條件、輸入驗證、審計、落地與曝露。
// 全部在臨時倉庫執行；驅動與停點模板在 helpers/devloop-write-driver.ts。

const driver = createDevloopWriteDriver(temp);
const { now, stamp, IN, DOC, KEPT, PATHS, RUN, WATCH, BLOCK, run, write, rec, load, ledger, edit, ok, go, to, commitAll, callInput, dispatch, finished, interrupted, collect, audited, implemented, verified, designed, grantRun, advance, at, files, refuses, last, early, root } = driver;
afterEach(() => driver.restorePath());
afterAll(() => driver.disposeTemplates());

// ---------- §7.3 ----------

describe('devloop record: observation and the first package', () => {
  it('observe, block, return and reopen; the review event is written once per conclusion', async () => {
    const repo = early('SIGNAL'), full = record('observe').root;
    to(repo, 'TRIAGE', 'ROOT_REVIEW');
    edit(repo, r => { r.root = full; });
    refuses(repo, () => go(repo, 'OBSERVE_ONLY'), ['input_invalid: observation'], 2);
    refuses(repo, () => go(repo, 'OBSERVE_ONLY', { observation: { question: 'x' } }), ['input_invalid: observation.metric'], 2);
    ok(go(repo, 'OBSERVE_ONLY', { observation: WATCH }));
    const events = ledger(repo).events;
    expect([load(repo).observation, events.map(e => [e.type, e.key, e.order])]).toEqual([WATCH, [['patch', 'V1/a', 10], ['review', `${WP1}/review-1`, 20]]]);
    ok(go(repo, 'BLOCKED_USER', BLOCK));
    expect(load(repo)).toMatchObject({ observation: WATCH, blocked: { from: 'OBSERVE_ONLY', code: 'x', needs: 'x' } });
    refuses(repo, () => go(repo, 'OBSERVE_ONLY', { observation: WATCH }), ['input_invalid: observation'], 2);
    // 沒有輸入檔的 gate 也把既有內容原樣保留，不當成預填。
    expect(run(repo, 'gate', WP1, 'OBSERVE_ONLY')).toEqual({ code: 0, lines: [`pass: ${WP1} OBSERVE_ONLY`] });
    to(repo, 'OBSERVE_ONLY');
    expect(load(repo)).toMatchObject({ observation: WATCH, blocked: null });
    to(repo, 'ROOT_REVIEW');
    expect(load(repo).observation).toBeNull();
    ok(go(repo, 'OBSERVE_ONLY', { observation: WATCH }));
    expect(ledger(repo).events).toEqual(events);
    ok(go(repo, 'BLOCKED_USER', BLOCK)); to(repo, 'CLOSED_NO_CHANGE');
    expect(load(repo)).toMatchObject({ observation: null, blocked: null, state: 'CLOSED_NO_CHANGE' });
  });
  it('two signals each get the event; a new conclusion gets the next key', () => {
    const OTHER = 'SIG-other', path = `docs/superpowers/work/signals/${OTHER}.json`, repo = early('ROOT_REVIEW', r => { r.signals.push({ id: OTHER, patchKeys: [] }); });
    put(repo, path, JSON.stringify({ ...signal(V1), id: OTHER }));
    ok(go(repo, 'OBSERVE_ONLY', { observation: WATCH })); to(repo, 'ROOT_REVIEW');
    edit(repo, r => { root(r).newEvidence = { text: '合成', refs: ['docs/new.md:1'] }; });
    ok(go(repo, 'OBSERVE_ONLY', { observation: WATCH }));
    for (const where of [LEDGER, path]) expect(ledger(repo, where).events.map(e => e.key)).toEqual(['V1/a', `${WP1}/review-1`, `${WP1}/review-2`]);
  });
  it('a package shaped like the first real one can observe, but not go on to DESIGN as it is', () => {
    const history = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name, i) => ({ ...patch(`V${i + 1}/${name}`, (i + 1) * 10, i === 0 ? 'changes_default' : i % 2 ? 'opt_in' : 'adds_visibility'), commits: [h(name).slice(0, 40)] }) as Event);
    const repo = early('SIGNAL', () => {}, history);
    to(repo, 'TRIAGE', 'ROOT_REVIEW');
    edit(repo, r => { r.root = record('observe').root; });
    refuses(repo, () => go(repo, 'DESIGN'), [`root_chosen: ${RECORD}`]);
    ok(go(repo, 'OBSERVE_ONLY', { observation: WATCH }));
    expect([run(repo, 'status').code, run(repo, 'leak-scan').code, ledger(repo).events.length]).toEqual([0, 0, 9]);
    // 已選定方案而只缺新證據。
    const ready = early('ROOT_REVIEW', r => { r.root = record('full').root; root(r).newEvidence = null; }, history, 'full');
    refuses(ready, () => go(ready, 'DESIGN'), [`lock_new_evidence: ${SIG}`]);
  });
});

describe('devloop record: inputs, captures and facts', () => {
  const INPUTS: Record<string, object> = {
    spec: { path: SPEC_PATH }, call: callInput('implement'), result: { seq: 1, outcome: 'completed', outcomeEvidence: null, termination: 'ended', settings: KEPT, residue: 'clean' }, audit: { callSeq: 1, authors: ['x'], findings: [], notChecked: ['x'] },
    authorization: { kind: 'fallback', evidence: 'x', covers: ['settings'], callSeq: 1, run: null }, land: { commit: 'a'.repeat(40), patch: null }, exposure: { results: [] }, transition: { to: 'READY', reason: 'x' },
  };
  it.each<[string, string, unknown]>([
    ['spec', 'digest', h('x')], ['call', 'specDigest', h('x')], ['call', 'startedAt', '2026-12-28T00:00:00Z'], ['result', 'endedAt', '2026-12-28T00:00:00Z'], ['audit', 'confirms', 1], ['audit', 'designDigest', h('x')],
    ['authorization', 'consumedAt', null], ['authorization', 'at', '2026-12-28T00:00:00Z'], ['land', 'at', '2026-12-28T00:00:00Z'], ['exposure', 'patchKeys', []], ['transition', 'at', '2026-12-28T00:00:00Z'],
  ])('%s refuses the host-computed field %s', async (kind, field, value) => {
    const repo = await at('B', 'DESIGN');
    refuses(repo, () => rec(repo, kind, { ...INPUTS[kind], [field]: value }), ['input_invalid: .'], 2);
  });
  it('input errors name the field, never the value', async () => {
    const repo = await at('B', 'DESIGN'), secret = 'synthetic-private-value';
    refuses(repo, () => rec(repo, 'transition', { to: secret, reason: 'x' }), ['input_invalid: to'], 2);
    refuses(repo, () => rec(repo, 'result', { ...INPUTS.result, outcome: 'pending' }), ['input_invalid: outcome'], 2);
    put(repo, IN, '{'); refuses(repo, () => run(repo, 'record', WP1, 'transition', '--input', IN), ['json_invalid: .devloop'], 2);
    put(repo, IN, ' '.repeat(64 * 1024 + 1)); refuses(repo, () => run(repo, 'record', WP1, 'transition', '--input', IN), ['input_too_large: .devloop'], 2);
    // 整份讀取會因超過緩衝區上限而失敗，錯誤碼就不會是這一個。
    truncateSync(join(repo, IN), 2 ** 33); expect(run(repo, 'record', WP1, 'transition', '--input', IN)).toEqual({ code: 2, lines: ['input_too_large: .devloop'] });
    rmSync(join(repo, IN));
    refuses(repo, () => run(repo, 'record', WP1, 'transition', '--input', 'docs/other.md'), ['path_outside: .devloop'], 2);
    expect(execute(['record', WP2, 'transition', '--input', write(repo, INPUTS.transition)], { root: repo, now: now() })).toEqual({ code: 2, lines: [`file_missing: docs/superpowers/work/${WP2}.json`] });
  });
  it('base and spec fill one field of an unfinished draft and keep every other byte of meaning', () => {
    const repo = repository(), draft = { ...record('initial'), notes: { 未完成: true }, scope: { write: ['apps/x'] } };
    put(repo, RECORD, JSON.stringify(draft)); put(repo, LEDGER, JSON.stringify(signal(V1)));
    ok(rec(repo, 'base')); ok(rec(repo, 'spec', { path: SPEC_PATH }));
    expect(load(repo)).toEqual({ ...draft, base: { commit: git(repo, 'rev-parse', 'HEAD'), capturedAt: '2026-12-28T00:00:00Z'.replace('00:00:00', load(repo).base!.capturedAt.slice(11, 19)).replace('28', load(repo).base!.capturedAt.slice(8, 10)), entries: [] }, spec: { path: SPEC_PATH, digest: specDigest(FILES[SPEC_PATH]!) } });
    expect(Object.keys(load(repo))).toEqual([...Object.keys(draft)]);
    // 還不完整的紀錄不能用於其他種類。
    expect(rec(repo, 'transition', { to: 'TRIAGE', reason: 'x' }).code).toBe(2);
  });
  it('capturing the same content again succeeds and changes nothing', async () => {
    const repo = await at('B', 'DESIGN');
    ok(rec(repo, 'base'));
    const before = files(repo), same = now();
    expect(rec(repo, 'spec', { path: SPEC_PATH })).toEqual({ code: 0, lines: [`recorded: ${WP1} spec`] });
    expect(execute(['record', WP1, 'base'], { root: repo, now: same })).toEqual({ code: 0, lines: [`recorded: ${WP1} base`] });
    expect([files(repo), readdirSync(join(repo, '.devloop')).filter(name => /^tx-|lock|transaction/.test(name))]).toEqual([before, []]);
  });
  it('captures are refused after DESIGN, for the wrong file, and when they would break a valid record', async () => {
    const late = await at('B', 'AUDIT');
    refuses(late, () => rec(late, 'base'), ['record_state: state']);
    refuses(late, () => rec(late, 'spec', { path: SPEC_PATH }), ['record_state: state']);
    const repo = repository(), draft = record('initial');
    for (const [change, line] of [[{ id: WP2 }, `id_mismatch: ${RECORD}`], [{ state: 'TRIAGE' }, `state_history: ${RECORD}`]] as const) {
      put(repo, RECORD, JSON.stringify({ ...draft, ...change, extra: 1 }));
      refuses(repo, () => rec(repo, 'base'), [line], 2);
    }
    const valid = await at('B', 'DESIGN');
    edit(valid, r => { r.exposure = { mode: 'signals' }; });
    refuses(valid, () => rec(valid, 'spec', { path: 'docs/other.md' }), ['path_outside: docs/superpowers/specs'], 2);
  });
  it('an unfavourable audit is recorded all the same, in both phases', async () => {
    const repo = await at('B', 'AUDIT');
    audited(repo, 'audit', { findings: [finding('open')] });
    refuses(repo, () => go(repo, 'READY'), ['design_audit_invalid: blocker']);
    const post = await at('B', 'VERIFY');
    await verified(post); to(post, 'POST_AUDIT'); audited(post, 'review', { findings: [finding('open')] });
    refuses(post, () => go(post, 'ACCEPTED_OFFLINE'), ['post_audit_invalid: blocker']);
    expect(load(post).audits.at(-1)).toMatchObject({ phase: 'post_implementation', acceptanceDigest: last(post).workspace.before, authors: ['synthetic-author', 'claude-sonnet-5-6'], reviewer: 'claude-opus-5-6' });
  });
  it('an audit keeps what it was given: rewriting the root decision afterwards shows as stale', async () => {
    const repo = await at('B', 'AUDIT');
    ok(dispatch(repo, 'audit')); ok(finished(repo));
    const seen = last(repo).designDigest;
    edit(repo, r => { root(r).lockRationale = '派單後改寫'; });
    ok(collect(repo));
    expect([load(repo).audits[0]!.designDigest, seen === digestOf(designOf(load(repo)))]).toEqual([seen, false]);
    refuses(repo, () => go(repo, 'READY'), ['design_audit_invalid: design']);
  });
  it('a result is filled in once; a recorded audit is not recorded again; committed facts are not rewritten', async () => {
    const repo = await at('B', 'AUDIT');
    refuses(repo, () => finished(repo, { seq: 1 }), ['input_invalid: seq'], 2);
    ok(dispatch(repo, 'audit'));
    refuses(repo, () => collect(repo), ['record_state: calls.0']);
    ok(finished(repo));
    refuses(repo, () => finished(repo), ['call_filled: calls.0']);
    ok(collect(repo));
    refuses(repo, () => collect(repo), ['record_state: calls.0']);
    commitAll(repo);
    edit(repo, r => { r.audits[0]!.notChecked = ['改寫']; });
    refuses(repo, () => rec(repo, 'authorization', { kind: 'boundary_change', evidence: 'x', covers: [], callSeq: null, run: null }), ['append_only: audits.0']);
  });
  it('results can be filled in while blocked, with the workspace of that moment', async () => {
    const repo = await at('B', 'IMPLEMENT');
    ok(dispatch(repo, 'implement')); ok(go(repo, 'BLOCKED_USER', BLOCK));
    put(repo, WORKBOOK, '// 半成品\n');
    ok(finished(repo, { residue: 'kept', usage: { availability: 'reported', input: 1, output: 2, reasoning: 0 } }));
    expect(last(repo)).toMatchObject({ outcome: 'completed', usage: { input: 1 }, workspace: { residue: 'kept' } });
    expect(last(repo).workspace.after).not.toBe(last(repo).workspace.before);
  });
});

describe('devloop record: authorizations by state', () => {
  const ask = (repo: string, kind: string, over: object = {}) => rec(repo, 'authorization', { kind, evidence: '使用者確認', covers: kind === 'fallback' ? ['settings'] : [], callSeq: null, run: kind === 'real_run' ? RUN : null, ...over });
  const no = (where = 'state') => [`record_state: ${where}`];
  it('boundary changes are granted between DESIGN and IMPLEMENT, for a current spec', async () => {
    for (const point of ['DESIGN', 'AUDIT', 'READY', 'IMPLEMENT'] as const) ok(ask(await at('B', point), 'boundary_change'));
    const blocked = await at('B', 'AUDIT'); ok(go(blocked, 'BLOCKED_USER', BLOCK)); ok(ask(blocked, 'boundary_change'));
    for (const point of ['VERIFY', 'AWAITING_EXPOSURE'] as const) { const repo = await at('B', point); refuses(repo, () => ask(repo, 'boundary_change'), no()); }
    const plain = await at('C', 'DESIGN'); refuses(plain, () => ask(plain, 'boundary_change'), no('spec'));
    const repo = await at('B', 'DESIGN'); put(repo, SPEC_PATH, '# 改\n'); refuses(repo, () => ask(repo, 'boundary_change'), no('spec'));
    edit(repo, r => { r.scope = null; }); refuses(repo, () => ask(repo, 'boundary_change'), no('scope'));
  });
  it('fallbacks are granted for the latest finished implementation only', async () => {
    const repo = await at('B', 'IMPLEMENT');
    refuses(repo, () => ask(repo, 'fallback', { callSeq: 2 }), no('callSeq'));
    ok(dispatch(repo, 'implement')); refuses(repo, () => ask(repo, 'fallback', { callSeq: 2 }), no('callSeq'));
    ok(interrupted(repo, 'service_failure')); refuses(repo, () => ask(repo, 'fallback', { callSeq: 1 }), no('callSeq'));
    ok(go(repo, 'BLOCKED_USER', BLOCK)); ok(ask(repo, 'fallback', { callSeq: 2 }));
    const early_ = await at('B', 'READY'); refuses(early_, () => ask(early_, 'fallback', { callSeq: 1 }), no());
  });
  it('real runs are granted after landing, but not while one is running', async () => {
    for (const point of ['landed', 'AWAITING_EXPOSURE'] as const) ok(ask(await at('B', point), 'real_run'));
    for (const point of ['IMPLEMENT', 'ACCEPTED_OFFLINE', 'EXPOSED'] as const) { const repo = await at('B', point); refuses(repo, () => ask(repo, 'real_run'), no()); }
    const repo = await at('B', 'EXPOSED'); ok(go(repo, 'BLOCKED_USER', BLOCK)); ok(ask(repo, 'real_run'));
  });
});

describe('devloop record: decisions and landing', () => {
  it('a transition that leaves any problem writes nothing', async () => {
    const repo = await at('B', 'done');
    put(repo, 'docs/other.md', '越界\n');
    refuses(repo, () => go(repo, 'VERIFY'), ['scope_changed: docs/other.md']);
    refuses(repo, () => go(repo, 'READY'), [`history_edge: ${RECORD}`]);
    refuses(repo, () => go(repo, 'DESIGN', { observation: WATCH }), ['input_invalid: observation'], 2);
    refuses(repo, () => go(repo, 'DESIGN', BLOCK), ['input_invalid: blocked'], 2);
    refuses(repo, () => go(repo, 'DESIGN', { authorization: 1 }), ['input_invalid: authorization'], 2);
    refuses(repo, () => go(repo, 'BLOCKED_USER'), ['input_invalid: blocked'], 2);
  });
  it('land needs the acceptance to be committed first, and a patch exactly when there is something to expose', async () => {
    const repo = await at('B', 'ACCEPTED_OFFLINE'), land = (over: object = {}) => rec(repo, 'land', { commit: git(repo, 'rev-parse', 'HEAD'), patch: { name: 'change', summary: '合成' }, ...over });
    expect(land().lines).toContain('landed_before_accepted: landed');
    commitAll(repo);
    refuses(repo, () => land({ patch: null }), ['input_invalid: patch'], 2);
    refuses(repo, () => land({ commit: git(repo, 'rev-parse', 'HEAD~1') }), ['landed_content: landed.commit']);
    ok(land());
    refuses(repo, () => land(), ['record_state: state']);
    const doc = await at('C', 'ACCEPTED_OFFLINE'), landed = commitAll(doc);
    refuses(doc, () => rec(doc, 'land', { commit: landed, patch: { name: 'x', summary: 'x' } }), ['input_invalid: patch'], 2);
    ok(rec(doc, 'land', { commit: landed, patch: null }));
    refuses(doc, () => go(doc, 'AWAITING_EXPOSURE'), [`need_landed: ${RECORD}`]);
    const early_ = await at('B', 'VERIFY'); refuses(early_, () => rec(early_, 'land', { commit: 'a'.repeat(40), patch: null }), ['record_state: state']);
  });
  it('a changed spec makes the evidence stale until the work is redone, or the file is restored', async () => {
    const changed = FILES[SPEC_PATH]!.replace('正文。', '正文！'), three = ['implement_stale: calls.1', 'verification_invalid: digest', 'acceptance_stale: verifications.0'];
    const start = async () => { const repo = await at('Cs', 'VERIFY'); await verified(repo); put(repo, SPEC_PATH, changed); return repo; };
    // 範圍只含文件一處，所以改動規格檔本身也會被列為越界。
    const only = (lines: string[]) => lines.filter(line => line !== `scope_changed: ${SPEC_PATH}`);
    const repo = await start(), direct = go(repo, 'ACCEPTED_OFFLINE');
    expect([direct.code, only(direct.lines)]).toEqual([1, ['spec_changed: spec.digest', ...three]]);
    edit(repo, r => { r.spec!.digest = specDigest(changed); });
    expect(only(go(repo, 'ACCEPTED_OFFLINE').lines)).toEqual(three);
    put(repo, SPEC_PATH, FILES[SPEC_PATH]!); edit(repo, r => { r.spec!.digest = specDigest(FILES[SPEC_PATH]!); });
    to(repo, 'ACCEPTED_OFFLINE');
    const again = await start();
    to(again, 'DESIGN'); edit(again, r => { r.scope!.write.push(SPEC_PATH); }); ok(rec(again, 'spec', { path: SPEC_PATH }));
    to(again, 'READY', 'IMPLEMENT'); implemented(again, DOC); to(again, 'VERIFY'); await verified(again); to(again, 'ACCEPTED_OFFLINE');
  });
});

describe('devloop record: audits have to be recorded and their blockers settled', () => {
  const landable = (repo: string) => { const landed = commitAll(repo), r = load(repo), patch_ = r.exposure?.mode === 'signals' ? { name: 'change', summary: '合成' } : null; return rec(repo, 'land', { commit: landed, patch: patch_ }); };
  /** 非必要的實作後審計：不敏感的 B 級，以及帶規格而未上鎖的 C 級。 */
  it.each(['B', 'Cs'] as const)('level %s: a voluntary audit blocks completion at every step until its blocker is settled', async kind => {
    for (const disposition of ['fixed', 'rejected'] as const) {
      const repo = await at(kind, 'VERIFY'), n = load(repo).calls.length, blocker = ['post_audit_invalid: blocker'];
      await verified(repo); to(repo, 'POST_AUDIT');
      ok(dispatch(repo, 'review'));
      refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), [`audit_unrecorded: calls.${n}`]);
      ok(finished(repo));
      refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), [`audit_unrecorded: calls.${n}`]);
      ok(collect(repo, { findings: [finding('open')] }));
      refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), blocker);
      // 一般審計漏列它、只調低嚴重度，或以新編號宣稱已修正，都不能清除。
      audited(repo, 'review'); refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), blocker);
      audited(repo, 'review', { findings: [finding('open', { severity: 'note' })] }); refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), blocker);
      audited(repo, 'review', { findings: [finding('fixed', { id: 'B9' })] }); refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), blocker);
      ok(go(repo, 'BLOCKED_USER', BLOCK)); to(repo, 'POST_AUDIT', 'IMPLEMENT');
      implemented(repo, PATHS[kind]); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
      audited(repo, 'review', { confirms: load(repo).audits.at(-1)!.id, findings: [finding(disposition)] });
      to(repo, 'ACCEPTED_OFFLINE'); ok(landable(repo));
    }
  });
  it('recorded only after acceptance: status and the first landed both refuse', async () => {
    const repo = await at('B', 'VERIFY');
    await verified(repo); to(repo, 'POST_AUDIT'); ok(dispatch(repo, 'review')); ok(finished(repo));
    // 人工把狀態改到已驗收，繞過轉移檢查。
    edit(repo, r => { r.history.push({ at: stamp(), from: 'POST_AUDIT', to: 'ACCEPTED_OFFLINE', reason: 'x' }); r.state = 'ACCEPTED_OFFLINE'; });
    const status = (line: string) => { const result = run(repo, 'status'); expect([result.code, result.lines.filter(x => x.startsWith('  '))]).toEqual([1, [`  ${line}`]]); };
    status('audit_unrecorded: calls.2');
    expect(landable(repo)).toEqual({ code: 1, lines: ['audit_unrecorded: calls.2'] });
    ok(collect(repo, { findings: [finding('open')] }));
    status('post_audit_invalid: blocker');
    expect(landable(repo)).toEqual({ code: 1, lines: ['post_audit_invalid: blocker'] });
  });
  it('a second required audit: pending or unrecorded refuses, recorded and clean passes; every way out stays open', async () => {
    const sensitive = async () => { const repo = designed('B', r => { r.scope!.write.push('AGENTS.md'); r.scope!.boundaryRationale = '只改文字'; }); for (const point of ['AUDIT', 'READY', 'IMPLEMENT', 'done', 'VERIFY'] as const) await advance(repo, 'B', point); await verified(repo); to(repo, 'POST_AUDIT'); audited(repo, 'review'); ok(dispatch(repo, 'review')); return repo; };
    const repo = await sensitive(), line = ['audit_unrecorded: calls.3'];
    refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), line);
    ok(finished(repo)); refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), line);
    for (const out of ['DESIGN', 'IMPLEMENT'] as const) expect(run(repo, 'gate', WP1, out, '--input', write(repo, { to: out, reason: 'x' })).code).toBe(0);
    ok(go(repo, 'BLOCKED_USER', BLOCK)); ok(collect(repo)); to(repo, 'POST_AUDIT', 'ACCEPTED_OFFLINE'); ok(landable(repo));
  });
  it('a design blocker found later stops every state from READY on', async () => {
    const line = 'design_audit_invalid: blocker';
    for (const point of ['READY', 'IMPLEMENT', 'VERIFY', 'ACCEPTED_OFFLINE'] as const) {
      const repo = await at('B', point);
      edit(repo, r => { r.audits[0]!.findings = [finding('open')]; });
      const result = run(repo, 'status');
      expect([result.code, result.lines.filter(x => x.startsWith('  '))], point).toEqual([1, [`  ${line}`]]);
    }
  });
});

describe('devloop gate --input and record transition agree', () => {
  /** 兩者的結束碼與錯誤碼相同；預演不改檔案，通過時由 `record` 實際寫入。 */
  const agree = (repo: string, to_: State, over: object, lines?: string[], code: 1 | 2 = 1) => {
    const input = { to: to_, reason: '合成', ...over }, before = files(repo), rehearsed = run(repo, 'gate', WP1, to_, '--input', write(repo, input));
    expect(files(repo)).toEqual(before);
    driver.bumpMinute(-1);
    const written = rec(repo, 'transition', input);
    if (lines) { expect([rehearsed, written]).toEqual([{ code, lines }, { code, lines }]); expect(files(repo)).toEqual(before); } else { expect([rehearsed.code, rehearsed.lines, written.code]).toEqual([0, [`pass: ${WP1} ${to_}`], 0]); }
  };
  it('for every state-specific input', async () => {
    const watch = early('ROOT_REVIEW'); agree(watch, 'OBSERVE_ONLY', { observation: WATCH }); agree(watch, 'BLOCKED_USER', BLOCK); agree(watch, 'OBSERVE_ONLY', {}); agree(watch, 'ROOT_REVIEW', {});
    const waiting = await at('B', 'AWAITING_EXPOSURE');
    agree(waiting, 'EXPOSED', { authorization: 1 }, [`exposure_authorization: ${RECORD}`]);
    // 授權晚於最後一筆 history、早於實際轉移：三種檢查都通過。
    ok(grantRun(waiting));
    const prefilled = structuredClone(load(waiting)); prefilled.exposures = [{ id: 1, authorization: 1 }];
    put(waiting, `.devloop/keep.json`, readFileSync(join(waiting, RECORD), 'utf8')); put(waiting, RECORD, JSON.stringify(prefilled));
    expect(run(waiting, 'gate', WP1, 'EXPOSED')).toEqual({ code: 0, lines: [`pass: ${WP1} EXPOSED`] });
    put(waiting, RECORD, readFileSync(join(waiting, '.devloop/keep.json'), 'utf8'));
    agree(waiting, 'EXPOSED', { authorization: 1 });
    expect(load(waiting).authorizations[0]!.consumedAt).toBe(load(waiting).history.at(-1)!.at);
    expect(run(waiting, 'status').code).toBe(0);
  });
  it('for every kind of refusal', async () => {
    const repo = await at('B', 'IMPLEMENT');
    expect(run(repo, 'gate', WP1, 'VERIFY', '--input', write(repo, { to: 'DESIGN', reason: 'x' }))).toEqual({ code: 2, lines: ['input_invalid: to'] });
    agree(repo, 'VERIFY', { extra: 1 }, ['input_invalid: .'], 2);
    agree(repo, 'IMPLEMENT', {}, [`history_edge: ${RECORD}`]);
    agree(repo, 'VERIFY', {}, [`need_implement: ${RECORD}`]);
    const behind = driver.getMinute(); driver.setMinute(-5000);
    agree(repo, 'DESIGN', {}, ['clock_backwards: history']);
    driver.setMinute(behind);
    edit(repo, r => { r.title = CHALLENGE; });
    agree(repo, 'DESIGN', {}, ['record_leak: challenge_name']);
    const inLedger = early('ROOT_REVIEW'); put(inLedger, LEDGER, JSON.stringify({ ...ledger(inLedger), title: CHALLENGE }));
    agree(inLedger, 'OBSERVE_ONLY', { observation: WATCH }, ['record_leak: challenge_name']);
    // 順序已大到加上間隔仍相同，新事件因此不成立。
    const badLedger = early('ROOT_REVIEW', r => { root(r).newEvidence = { text: '合成', refs: ['x'] }; }, [{ ...V1, order: 2 ** 60 } as Event]);
    agree(badLedger, 'OBSERVE_ONLY', { observation: WATCH }, [`event_order: ${LEDGER}`]);
    edit(repo, r => { r.title = ''; });
    agree(repo, 'DESIGN', {}, [`field_too_small: ${RECORD}#title`], 2);
  });
  it('locks and the disk only concern the real transition', async () => {
    const repo = await at('B', 'done'), input = { to: 'VERIFY', reason: 'x' };
    for (const [name, line] of [['record.lock', 'lock_held: .devloop/record.lock'], ['verify.lock', 'verify_running: .devloop/verify.lock']] as const) {
      put(repo, `.devloop/${name}`, '{}');
      expect(run(repo, 'gate', WP1, 'VERIFY', '--input', write(repo, input)).code).toBe(0);
      refuses(repo, () => rec(repo, 'transition', input), [line], 2);
      rmSync(join(repo, `.devloop/${name}`));
    }
    const edited = () => execute(['record', WP1, 'transition', '--input', write(repo, input)], { root: repo, now: now(), probe: point => { if (point === 'journal') put(repo, RECORD, `${readFileSync(join(repo, RECORD), 'utf8')} `); } });
    expect(edited()).toEqual({ code: 1, lines: [`record_changed_on_disk: ${RECORD}`] });
    expect(readdirSync(join(repo, '.devloop')).sort()).toEqual(['WP-20261226-01', 'body.md', 'in.json'].filter(name => existsSync(join(repo, '.devloop', name))));
    ok(rec(repo, 'transition', input));
  });
  describe('without an input file', () => {
    const prefill = (repo: string, change: (r: any) => void) => { const r = JSON.parse(readFileSync(join(repo, RECORD), 'utf8')); change(r); put(repo, RECORD, JSON.stringify(r)); };
    it('content filled in for the next state is taken once, and never repaired', async () => {
      const repo = await at('B', 'IMPLEMENT'), gate_ = () => run(repo, 'gate', WP1, 'BLOCKED_USER'), good = { from: 'IMPLEMENT', code: 'x', needs: 'x' };
      const original = readFileSync(join(repo, RECORD), 'utf8');
      const with_ = (blocked: unknown) => { put(repo, RECORD, original); prefill(repo, r => { r.blocked = blocked; }); return gate_(); };
      expect(with_(good)).toEqual({ code: 0, lines: [`pass: ${WP1} BLOCKED_USER`] });
      expect(with_(null)).toEqual({ code: 1, lines: [`blocked: ${RECORD}`] });
      expect(with_({ ...good, from: 'READY' })).toEqual({ code: 1, lines: [`blocked: ${RECORD}`] });
      expect(with_({ from: 'IMPLEMENT', code: 'x' })).toEqual({ code: 2, lines: [`field_invalid_type: ${RECORD}#blocked.needs`] });
      // 整個欄位都沒有時，交由結構檢查回報，不是內部錯誤。
      expect(with_(undefined)).toEqual({ code: 2, lines: [`field_invalid_type: ${RECORD}#blocked`] });
      expect(with_({ ...good, extra: 1 })).toEqual({ code: 2, lines: [`field_unrecognized_keys: ${RECORD}#blocked`] });
      // 預填的紀錄還不是有效的現況，不能再加輸入檔。
      with_(good);
      expect(run(repo, 'gate', WP1, 'BLOCKED_USER', '--input', write(repo, { to: 'BLOCKED_USER', reason: 'x', ...BLOCK }))).toEqual({ code: 2, lines: [`blocked: ${RECORD}`] });
    });
    it('exposures are taken only when there is exactly one more than entries', async () => {
      const repo = await at('B', 'AWAITING_EXPOSURE');
      ok(grantRun(repo));
      const original = readFileSync(join(repo, RECORD), 'utf8'), with_ = (exposures: unknown) => { put(repo, RECORD, original); prefill(repo, r => { r.exposures = exposures; }); return run(repo, 'gate', WP1, 'EXPOSED'); };
      expect(with_([{ id: 1, authorization: 1 }]).code).toBe(0);
      expect(with_([])).toEqual({ code: 1, lines: [`exposure_entry: ${RECORD}`] });
      expect(with_([{ id: 1, authorization: 1 }, { id: 2, authorization: 1 }])).toEqual({ code: 1, lines: [`exposure_entry: ${RECORD}`, `exposure_authorization: ${RECORD}`] });
      expect(with_([{ id: 2, authorization: 1 }])).toEqual({ code: 1, lines: [`id_order: ${RECORD}`] });
      expect(with_([{ id: 1 }])).toEqual({ code: 2, lines: [`field_invalid_type: ${RECORD}#exposures.0.authorization`] });
      expect(with_([{ id: 1, authorization: 1, extra: 1 }])).toEqual({ code: 2, lines: [`field_unrecognized_keys: ${RECORD}#exposures.0`] });
    });
  });
});

describe('devloop record: exposures', () => {
  const seen = (repo: string, over: object = {}) => rec(repo, 'exposure', { results: [{ signal: SIG, eligible: 0, recurred: 0, runs: [], ...over }] });
  it('returning from a block is another exposure, with its own event and authorization', async () => {
    const repo = await at('B', 'EXPOSED');
    ok(go(repo, 'BLOCKED_USER', BLOCK));
    ok(grantRun(repo));
    refuses(repo, () => go(repo, 'EXPOSED', { authorization: 2 }), [`exposure_event_missing: ${SIG}:1`]);
    ok(seen(repo));
    refuses(repo, () => seen(repo), [`record_state: ${SIG}:1`]);
    refuses(repo, () => go(repo, 'EXPOSED'), ['input_invalid: authorization'], 2);
    refuses(repo, () => go(repo, 'EXPOSED', { authorization: 1 }), [`exposure_authorization: ${RECORD}`]);
    ok(go(repo, 'EXPOSED', { authorization: 2 }));
    const r = load(repo);
    expect([r.exposures, r.authorizations.map(a => a.consumedAt !== null)]).toEqual([[{ id: 1, authorization: 1 }, { id: 2, authorization: 2 }], [true, true]]);
    expect(run(repo, 'status').code).toBe(0);
  });
  it('the authorization has to fit; every cited signal needs its result; other states have none', async () => {
    const repo = await at('B', 'AWAITING_EXPOSURE');
    ok(grantRun(repo));
    // 進入時的檢查（第 2 步）。消耗後的重查（第 4 步）沒有可由輸入觸發的失敗：前面的檢查已涵蓋它的全部條件，它只防程式日後改錯。
    edit(repo, r => { r.authorizations[0]!.binds.scopeDigest = h('x'); });
    refuses(repo, () => go(repo, 'EXPOSED', { authorization: 1 }), ['authorization_missing: exposures.0']);
    refuses(repo, () => seen(repo), ['record_state: state']);
    const running = await at('B', 'EXPOSED');
    refuses(running, () => rec(running, 'exposure', { results: [] }), ['input_invalid: results'], 2);
    refuses(running, () => seen(running, { recurred: 1 }), [`exposure_count: ${LEDGER}`]);
  });
});
