import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { FACT_SENTENCES } from '../../scripts/devloop/brief.js';
import { Context, show } from '../../scripts/devloop/context.js';
import { digestOf, sha256, specDigest } from '../../scripts/devloop/digest.js';
import { gate, verificationProblems } from '../../scripts/devloop/gate.js';
import { execute, executeVerify } from '../../scripts/devloop/main.js';
import { nextTransition } from '../../scripts/devloop/record-input.js';
import { designOf, WorkRecord, type Audit, type Call, type FactName, type Signal, type State } from '../../scripts/devloop/record.js';
import type { Result } from '../../scripts/devloop/context.js';
import { counter, type VerifyOptions } from '../../scripts/devloop/verify.js';
import { CHALLENGE, FILES, finding, git, h, installed, LEDGER, patch, policy, put, RECORD, record, REPO, repository, reviewed, reviewedAs, SIG, signal, snapshot, SPEC_PATH, temp, V1, V2, WORKBOOK, WP1, WP2, yes, type Edit, type Event } from './helpers/devloop-repo.js';

// V31 §7.2–§7.4：派單、寫入、中斷恢復與驗收。全部在臨時倉庫執行；npm 與 python3 是放在 PATH 前面的假程式。

// ---------- 驅動 ----------

/** 每個命令比前一個晚一分鐘，與人工操作相同；同一秒的案例另行指定時間。 */
let minute = 0;
const T0 = Date.parse('2026-12-28T00:00:00Z');
const now = () => new Date(T0 + minute * 60_000), stamp = () => now().toISOString().replace('.000', '');
const IN = '.devloop/in.json', BODY = '.devloop/body.md';
const run = (repo: string, ...argv: string[]): Result => { minute++; return execute(argv, { root: repo, now: now() }); };
const write = (repo: string, value: unknown) => { put(repo, IN, JSON.stringify(value)); return IN; };
const rec = (repo: string, kind: string, value?: unknown): Result => run(repo, 'record', WP1, kind, ...(value === undefined ? [] : ['--input', write(repo, value)]));
const load = (repo: string, path = RECORD) => JSON.parse(readFileSync(join(repo, path), 'utf8')) as WorkRecord;
const ledger = (repo: string, path = LEDGER) => JSON.parse(readFileSync(join(repo, path), 'utf8')) as Signal;
/** 人工編輯紀錄。 */
const edit = (repo: string, change: Edit) => { const r = load(repo); change(r); put(repo, RECORD, JSON.stringify(r, null, 2)); return r; };
const ok = (result: Result) => { expect(result.lines.join('\n') && result.code, result.lines.join('\n')).toBe(0); return result; };
const go = (repo: string, to: State, over: object = {}) => rec(repo, 'transition', { to, reason: '合成', ...over });
const to = (repo: string, ...states: State[]) => { for (const state of states) ok(go(repo, state)); };
const commitAll = (repo: string, message = 'work') => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', message); return git(repo, 'rev-parse', 'HEAD'); };

const callInput = (role: Call['role'], over: object = {}) => ({ role, body: BODY, fallbackOf: null, fallbackAuthorizations: [], confirms: null, ...over });
const dispatch = (repo: string, role: Call['role'], over: object = {}) => rec(repo, 'call', callInput(role, over));
const rehearse = (repo: string, role: Call['role'], over: object = {}) => run(repo, 'brief', WP1, '--input', write(repo, callInput(role, over)));
const KEPT = { switchPrompt: 'none', globalConfigChanged: 'no' } as const;
const finished = (repo: string, over: object = {}) => rec(repo, 'result', { seq: load(repo).calls.length, outcome: 'completed', outcomeEvidence: null, termination: 'ended', settings: KEPT, residue: 'clean', ...over });
const interrupted = (repo: string, outcome: string, over: object = {}) => finished(repo, { outcome, outcomeEvidence: '合成理由', ...over });
const collect = (repo: string, over: object = {}) => rec(repo, 'audit', { callSeq: load(repo).calls.length, authors: ['synthetic-author'], findings: [], notChecked: ['未執行測試'], ...over });
/** 派出、完成並收錄一筆審計。 */
const audited = (repo: string, role: 'audit' | 'review', over: { confirms?: number; findings?: Audit['findings'] } = {}) => {
  ok(dispatch(repo, role, { confirms: over.confirms ?? null })); ok(finished(repo));
  return ok(collect(repo, { findings: over.findings ?? [] }));
};
let edits = 0;
/** 派出首選實作並完成一次實際改動。 */
const implemented = (repo: string, path = WORKBOOK) => { ok(dispatch(repo, 'implement')); put(repo, path, `// ${++edits}\n`); ok(finished(repo, { residue: 'kept' })); };

// ---------- 假的 npm 與 python3 ----------

const PATH = process.env.PATH ?? '';
afterEach(() => { process.env.PATH = PATH; });
const SUMMARY = " Test Files  2 passed (2)\n      Tests  7 passed (7)\n";
/** `check` 是驗收時執行的 shell 片段；參數與工作目錄記在 log。 */
function tools(check = `printf '%s' '${SUMMARY}'`, over: { npm?: string; python?: string } = {}) {
  const bin = temp.tempDir('devloop-bin-'), log = join(bin, 'log');
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nprintf '%s|%s\\n' "$*" "$PWD" >> '${log}'\nif [ "$1" = --version ]; then ${over.npm ?? 'echo 11.0.0'}; exit; fi\n${check}\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'python3'), `#!/bin/sh\n${over.python ?? 'echo Python 3.13.0'}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  return { bin, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}
const verify = (repo: string, options: VerifyOptions & { flakes?: unknown } = {}) => {
  minute++;
  const { flakes, ...rest } = options, extra = flakes === undefined ? [] : ['--flakes', (put(repo, '.devloop/flakes.json', JSON.stringify(flakes)), '.devloop/flakes.json')];
  return executeVerify(['verify', WP1, ...extra], { root: repo, clock: now, ...rest });
};
const verified = async (repo: string) => { tools(); const result = await verify(repo); expect(result.lines.join('\n') && result.code, result.lines.join('\n')).toBe(0); };

// ---------- 起點 ----------

/** `C` 沒有規格；`Cs` 是帶規格的 C 級。 */
type Kind = 'A' | 'B' | 'C' | 'Cs';
const DOC = 'docs/other.md', PATHS: Record<Kind, string> = { A: WORKBOOK, B: WORKBOOK, C: DOC, Cs: DOC };
function designed(kind: Kind, change: Edit = () => {}): string {
  const repo = repository(), r = record(kind === 'C' ? 'brief' : 'full');
  r.level = kind === 'Cs' ? 'C' : kind; r.history = r.history.slice(0, r.history.findIndex(x => x.to === 'DESIGN') + 1); r.state = 'DESIGN';
  r.scope!.write = [PATHS[kind]]; r.base = null; r.spec = null;
  if (kind === 'A') yes(r, 'network');
  change(r);
  put(repo, RECORD, JSON.stringify(r, null, 2)); put(repo, LEDGER, JSON.stringify(reviewedAs(r, signal(V1)))); put(repo, BODY, '派單正文\n');
  ok(rec(repo, 'base'));
  if (kind !== 'C') ok(rec(repo, 'spec', { path: SPEC_PATH }));
  return repo;
}
type Point = 'DESIGN' | 'AUDIT' | 'READY' | 'IMPLEMENT' | 'done' | 'VERIFY' | 'ACCEPTED_OFFLINE' | 'landed' | 'AWAITING_EXPOSURE' | 'EXPOSED';
const cache = new Map<string, string>(), kept = mkdtempSync(join(tmpdir(), 'devloop-templates-'));
afterAll(() => rmSync(kept, { recursive: true, force: true }));
const RUN = { purpose: '驗證', object: '合成對象', environment: '本機', provider: 'synthetic', model: 'synthetic', tokenBudget: 1, maxRuns: 2 };
const grantRun = (repo: string) => rec(repo, 'authorization', { kind: 'real_run', evidence: '使用者確認', covers: [], callSeq: null, run: RUN });
/** 由上一個停點往前一步；全部經由命令。 */
async function advance(repo: string, kind: Kind, point: Point): Promise<void> {
  if (point === 'AUDIT') { if (kind === 'A') ok(rec(repo, 'authorization', { kind: 'boundary_change', evidence: '使用者確認', covers: [], callSeq: null, run: null })); if (kind !== 'C') to(repo, 'AUDIT'); }
  if (point === 'READY') { if (kind !== 'C') audited(repo, 'audit'); to(repo, 'READY'); }
  if (point === 'IMPLEMENT') to(repo, 'IMPLEMENT');
  if (point === 'done') implemented(repo, PATHS[kind]);
  if (point === 'VERIFY') to(repo, 'VERIFY');
  if (point === 'ACCEPTED_OFFLINE') { await verified(repo); if (kind === 'A') { to(repo, 'POST_AUDIT'); audited(repo, 'review'); } to(repo, 'ACCEPTED_OFFLINE'); }
  if (point === 'landed') ok(rec(repo, 'land', { commit: commitAll(repo), patch: { name: 'change', summary: '合成' } }));
  if (point === 'AWAITING_EXPOSURE') to(repo, 'AWAITING_EXPOSURE');
  if (point === 'EXPOSED') { ok(grantRun(repo)); ok(go(repo, 'EXPOSED', { authorization: load(repo).authorizations.length })); }
}
const ORDER: readonly Point[] = ['DESIGN', 'AUDIT', 'READY', 'IMPLEMENT', 'done', 'VERIFY', 'ACCEPTED_OFFLINE', 'landed', 'AWAITING_EXPOSURE', 'EXPOSED'];
/** 每個停點只實際走一次，之後的案例取副本。 */
async function at(kind: Kind, point: Point): Promise<string> {
  const key = (p: Point) => `${kind}-${p}`;
  if (!cache.has(key(point))) {
    const index = ORDER.indexOf(point), repo = index === 0 ? designed(kind) : await at(kind, ORDER[index - 1]!);
    if (index > 0) await advance(repo, kind, point);
    const saved = join(kept, key(point));
    cpSync(repo, saved, { recursive: true, verbatimSymlinks: true });
    cache.set(key(point), saved);
  }
  const copy = join(temp.tempDir('devloop-write-'), 'repo');
  cpSync(cache.get(key(point))!, copy, { recursive: true, verbatimSymlinks: true });
  minute = Math.max(minute, 200);
  return copy;
}
/** 除 `.devloop/` 以外的完整內容，以及紀錄與帳本。 */
const files = (repo: string) => snapshot(repo).filter(line => !line.startsWith('.devloop') && !line.startsWith('.git/'));
/** 命令被拒，而且倉庫內容不變。 */
const refuses = (repo: string, action: () => Result, lines: string[], code: 1 | 2 = 1) => {
  const before = files(repo), result = action();
  expect(result).toEqual({ code, lines });
  expect(files(repo)).toEqual(before);
};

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

const at_ = (code: string, where: string) => `${code}: ${where}`;
const last = (repo: string) => load(repo).calls.at(-1)!;

describe('devloop brief: the rehearsal and the dispatch are the same', () => {
  it.each<[string, Kind, Point, Call['role'], object]>([
    ['design', 'B', 'DESIGN', 'design', {}], ['design by another model', 'B', 'DESIGN', 'design', { actor: { provider: 'x', model: 'designer-2', options: {} } }],
    ['audit', 'B', 'AUDIT', 'audit', {}], ['implement', 'B', 'IMPLEMENT', 'implement', {}], ['level C', 'C', 'IMPLEMENT', 'implement', {}], ['level A', 'A', 'IMPLEMENT', 'implement', {}],
  ])('%s: same text, digests and target; brief writes nothing', async (_label, kind, point, role, over) => {
    const repo = await at(kind, point), before = files(repo), text = ok(rehearse(repo, role, over)).lines[0]!;
    const json = JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { target: unknown; text: string; digests: Record<string, unknown> };
    expect(files(repo)).toEqual(before);
    expect(ok(dispatch(repo, role, over)).lines).toEqual([text]);
    const call = last(repo), level = kind === 'Cs' ? 'C' : kind;
    expect(json).toEqual({ target: call.actor, auditor: role === 'audit' ? { authorization: null, higherRanked: [] } : null, text, digests: { spec: call.specDigest, scope: call.scopeDigest, policy: call.policyDigest, design: call.designDigest, body: call.bodyDigest, prompt: call.dispatch.promptDigest } });
    expect(call.actor).toEqual((over as { actor?: unknown }).actor ?? policy.roles[role === 'design' ? 'design' : role === 'audit' ? 'audit' : policy.fallback.from[level]]);
    expect([call.dispatch.promptDigest, call.bodyDigest, call.priorOutcomeDisclosed]).toEqual([sha256(text), sha256('派單正文\n'), false]);
    // 段落順序，以及正文原樣在最後。
    expect(['【強制工程邊界聲明】', `工作包：${WP1}`, '規格：', '派單正文\n'].map(part => text.indexOf(part)).every((x, i, all) => x >= 0 && (i === 0 || x > all[i - 1]!))).toBe(true);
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
    const plain = ok(rehearse(await at('B', 'DESIGN'), 'design')).lines[0]!.split('\n')[0]!;
    expect(plain).toBe(`【強制工程邊界聲明】本次任務是對架構優化工作的唯讀設計。${Object.values(FACT_SENTENCES).join('；')}。`);
    for (const name of ['boundaryChange', 'network', 'containers'] as const) {
      const repo = designed('A', r => { r.scope!.facts.network = 'no'; r.scope!.factDetails = []; yes(r, name); }), design = ok(rehearse(repo, 'design')).lines[0]!;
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
    const repo = await at('B', 'IMPLEMENT'), when = minute;
    minute = -5000;
    try { both(repo, 'implement', {}, ['clock_backwards: history']); } finally { minute = when; }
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
    both(fact, 'design', {}, [at_('brief_leak', `statement:${code}`)]);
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
      expect(text).toContain('前次結果：safety_refusal\n理由摘要：合成理由\n你可以拒絕；拒絕時請說明理由。');
      expect(last(repo)).toMatchObject({ fallbackOf: n, priorOutcomeDisclosed: true, actor: policy.roles.implementFallback });
    }
    const retried = await broken('B', {}, 'service_failure');
    expect(ok(dispatch(retried, 'implement')).lines[0]).toContain('前次結果：service_failure');
    expect(last(retried).priorOutcomeDisclosed).toBe(true);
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

describe('devloop substitute audits, by command', () => {
  const GEMINI = policy.roles.auditSubstitute, SONNET = policy.roles.auditLastResort;
  const allow = (repo: string, role: 'auditSubstitute' | 'auditLastResort' = 'auditSubstitute', over: object = {}) => rec(repo, 'authorization', { kind: 'audit_substitute', evidence: '使用者確認', role, reason: 'quota', after: null, ...over });
  const cite = (id: number, over: object = {}) => ({ auditAuthorization: id, ...over });
  const again = (repo: string, seq: number) => run(repo, 'brief', WP1, '--call', String(seq), '--body', BODY);
  const both = (repo: string, over: object, lines: string[], role: Call['role'] = 'audit') => { refuses(repo, () => rehearse(repo, role, over), lines); refuses(repo, () => dispatch(repo, role, over), lines); };
  const id = 'auditAuthorization', bad = at_('call_authorization', id), reused = at_('authorization_reused', id);

  it('the host fills in the phase, the settings and the digests; both phases go through to acceptance', async () => {
    const repo = await at('A', 'AUDIT');
    ok(allow(repo));
    const { scope, spec, authorizations } = load(repo);
    expect(authorizations[1]).toEqual({ id: 2, kind: 'audit_substitute', at: stamp(), grantedBy: 'user', evidence: '使用者確認', covers: [], run: null, consumedAt: null, substitute: { phase: 'design', actor: GEMINI, reason: 'quota', after: null }, binds: { workPackage: WP1, specDigest: spec!.digest, scopeDigest: digestOf(scope), callSeq: null } });
    const before = files(repo), text = ok(rehearse(repo, 'audit', cite(2))).lines;
    expect(files(repo)).toEqual(before);
    expect(ok(dispatch(repo, 'audit', cite(2))).lines).toEqual(text);
    expect(last(repo)).toMatchObject({ actor: GEMINI, dispatch: { auditAuthorization: 2, level: 'A', scopeSensitive: false } });
    expect(load(repo).authorizations[1]!.consumedAt).toBe(last(repo).startedAt);
    ok(finished(repo)); ok(collect(repo));
    to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
    both(repo, cite(2), [bad, reused], 'review');
    ok(allow(repo)); ok(dispatch(repo, 'review', cite(3))); ok(finished(repo)); ok(collect(repo));
    expect(load(repo).audits.map(a => [a.reviewer, a.authors])).toEqual([[GEMINI.model, ['synthetic-author']], [GEMINI.model, ['synthetic-author', policy.roles.implementAB.model]]]);
    to(repo, 'ACCEPTED_OFFLINE');
    const used = [{ phase: 'design', model: GEMINI.model, reason: 'quota', authorization: 2 }, { phase: 'post_implementation', model: GEMINI.model, reason: 'quota', authorization: 3 }];
    expect((JSON.parse(run(repo, 'status', '--json').lines[0]!) as { records: unknown[] }).records).toMatchObject([{ id: WP1, substituteAudits: used, problems: [] }]);
    expect(run(repo, 'status').lines).toEqual(expect.arrayContaining([`  替代審計（實作前）：${GEMINI.model}，理由 quota，授權 #2`, `  替代審計（實作後）：${GEMINI.model}，理由 quota，授權 #3`]));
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
    for (const [field, value] of [['covers', []], ['actor', GEMINI], ['phase', 'design'], ['consumedAt', null]] as const) no(repo, ['input_invalid: .'], 'auditSubstitute', { [field]: value });
    refuses(repo, () => rec(repo, 'authorization', { kind: 'fallback', evidence: 'x', covers: ['settings'], callSeq: 1, run: null, role: 'auditSubstitute' }), ['input_invalid: .'], 2);
    refuses(repo, () => allow(repo, 'auditSubstitute', { after: 9 }), [`ref_call: ${RECORD}`]);
    put(repo, SPEC_PATH, FILES[SPEC_PATH]!.replace('正文。', '正文！'));
    no(repo, ['record_state: spec'], 'auditSubstitute');

    const drafted = await at('B', 'DESIGN');
    ok(dispatch(drafted, 'design')); ok(finished(drafted)); to(drafted, 'AUDIT');
    no(drafted, ['audit_self: calls.0'], 'auditSubstitute'); ok(allow(drafted, 'auditLastResort'));
    for (const kind of ['A', 'Cs'] as const) no(await at(kind, 'AUDIT'), ['audit_substitute_scope: role'], 'auditLastResort');
    const sensitive = designed('B', r => { r.scope!.write = ['docs/multi-model-arch-dev-workflow.md']; r.scope!.boundaryRationale = '合成'; });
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
  it('a refusal by the first choice, then by Gemini, may be followed by Sonnet; a lower rank cannot come first', async () => {
    const repo = await at('B', 'AUDIT');
    ok(dispatch(repo, 'audit')); ok(interrupted(repo, 'safety_refusal'));
    refuses(repo, () => allow(repo, 'auditSubstitute', { reason: 'safety_refusal' }), [`authorization_substitute: ${RECORD}#authorizations.0`], 2);
    ok(allow(repo, 'auditSubstitute', { reason: 'safety_refusal', after: 1 }));
    ok(dispatch(repo, 'audit', cite(1))); ok(interrupted(repo, 'safety_refusal'));
    ok(allow(repo, 'auditLastResort', { reason: 'safety_refusal', after: 2 }));
    const info = (over: object) => { rehearse(repo, 'audit', over); return JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { auditor: unknown; text: string; digests: { prompt: string } }; };
    const seen = info(cite(2)), rank = (gemini: boolean) => ({ authorization: 2, higherRanked: [{ role: 'audit', model: policy.roles.audit.model, eligible: true }, { role: 'auditSubstitute', model: GEMINI.model, eligible: gemini }] });
    expect([seen.auditor, seen.text.includes(GEMINI.model), seen.text.includes(SONNET.model)]).toEqual([rank(true), false, false]);
    ok(dispatch(repo, 'audit', cite(2)));
    expect(ok(again(repo, 3)).lines).toEqual([seen.text]);
    ok(finished(repo)); ok(collect(repo)); to(repo, 'READY');

    const low = await at('B', 'AUDIT');
    ok(allow(low, 'auditLastResort')); ok(dispatch(low, 'audit', cite(1))); ok(interrupted(low, 'service_failure'));
    refuses(low, () => allow(low, 'auditSubstitute', { reason: 'unavailable', after: 1 }), ['audit_substitute_unlisted: role']);
  });
  it('who else could have audited is told to the controller only: the text and its digest stay the same', async () => {
    const info = (repo: string) => { rehearse(repo, 'audit', cite(1)); return JSON.parse(ok(run(repo, 'brief', WP1, '--input', IN, '--json')).lines[0]!) as { auditor: { higherRanked: Array<{ eligible: boolean }> }; text: string; digests: { prompt: string } }; };
    const [free, drafted] = await Promise.all([false, true].map(async byGemini => {
      const repo = await at('B', 'DESIGN');
      ok(dispatch(repo, 'design', byGemini ? {} : { actor: { provider: 'x', model: 'designer-2', options: {} } })); ok(finished(repo)); to(repo, 'AUDIT'); ok(allow(repo, 'auditLastResort'));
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
    ok(dispatch(repo, 'audit')); ok(finished(repo)); ok(collect(repo, { authors: [GEMINI.model] }));
    ok(rec(repo, 'authorization', { kind: 'audit_substitute', evidence: 'x', role: 'auditLastResort', reason: 'quota', after: null }));
    refuses(repo, () => allow(repo), ['audit_self: audits.0']);
    to(repo, 'READY', 'IMPLEMENT'); implemented(repo); to(repo, 'VERIFY'); await verified(repo); to(repo, 'POST_AUDIT');
    refuses(repo, () => allow(repo), ['audit_self: audits.0']);
    // 即使授權是手寫進去的，派單仍然拒絕。
    edit(repo, r => { r.authorizations.push({ ...r.authorizations[0]!, id: 2, substitute: { phase: 'post_implementation', actor: GEMINI as Call['actor'], reason: 'quota', after: null } }); });
    both(repo, cite(2), [at_('audit_self', 'audits.0')], 'review');
  });
  it('level C work done by Sonnet cannot be audited by Sonnet after it was raised to B', async () => {
    const repo = await at('C', 'IMPLEMENT');
    implemented(repo, DOC); to(repo, 'DESIGN');
    edit(repo, r => { r.level = 'B'; r.scope!.write = [DOC, WORKBOOK]; });
    ok(rec(repo, 'spec', { path: SPEC_PATH })); to(repo, 'AUDIT');
    refuses(repo, () => allow(repo, 'auditLastResort'), ['audit_self: calls.0']);
    ok(allow(repo));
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
});

// ---------- §7.3 ----------

const early = (state: 'SIGNAL' | 'TRIAGE' | 'ROOT_REVIEW', change: Edit = () => {}, events: Event[] = [V1], base = 'observe' as 'observe' | 'full') => {
  const repo = repository(), r = record(base);
  r.history = r.history.slice(0, r.history.findIndex(x => x.to === state) + 1); r.state = state; r.observation = null;
  if (state === 'SIGNAL') r.root = null;
  for (const key of ['scope', 'spec', 'base', 'exposure'] as const) r[key] = null;
  r.expectations = [];
  change(r);
  put(repo, RECORD, JSON.stringify(r, null, 2)); put(repo, LEDGER, JSON.stringify(signal(...events)));
  return repo;
};
const WATCH = { question: '合成問題', metric: '合成量測', reopenWhen: '合成條件' }, BLOCK = { blocked: { code: 'x', needs: 'x' } };
const root = (r: WorkRecord) => { if (r.root?.mode !== 'full') throw new Error('案例應為完整審查'); return r.root; };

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
    expect(load(post).audits.at(-1)).toMatchObject({ phase: 'post_implementation', acceptanceDigest: last(post).workspace.before, authors: ['synthetic-author', 'claude-opus-5-6'], reviewer: 'gpt-6.3-astra' });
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
    minute--;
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
    const behind = minute; minute = -5000;
    agree(repo, 'DESIGN', {}, ['clock_backwards: history']);
    minute = behind;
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

// ---------- §7.3：中斷與寫入安全 ----------

const OTHER = 'SIG-other', OTHER_LEDGER = `docs/superpowers/work/signals/${OTHER}.json`, JOURNAL = '.devloop/transaction.json';
const locals = (repo: string) => readdirSync(join(repo, '.devloop')).filter(name => /^tx-|\.lock$|^transaction/.test(name));
/** 一個工作包引用兩個訊號；一次寫入因此有兩個帳本，加上一份紀錄。 */
async function two(kind: 'review' | 'land' | 'exposure'): Promise<{ repo: string; argv: string[] }> {
  const both = (repo: string) => put(repo, OTHER_LEDGER, JSON.stringify({ ...ledger(repo), id: OTHER }));
  const ready = (repo: string, ...argv: string[]) => ({ repo, argv: ['record', WP1, ...argv, '--input', IN] });
  if (kind === 'review') {
    const repo = early('ROOT_REVIEW', r => { r.signals.push({ id: OTHER, patchKeys: [] }); }); both(repo);
    write(repo, { to: 'OBSERVE_ONLY', reason: '合成', observation: WATCH });
    return ready(repo, 'transition');
  }
  const repo = designed('B', r => { r.signals.push({ id: OTHER, patchKeys: [] }); r.expectations.push(...r.expectations.map(x => ({ ...x, signal: OTHER }))); }); both(repo);
  for (const point of ORDER.slice(1, ORDER.indexOf('landed'))) await advance(repo, 'B', point);
  if (kind === 'land') { write(repo, { commit: commitAll(repo), patch: { name: 'change', summary: '合成' } }); return ready(repo, 'land'); }
  for (const point of ['landed', 'AWAITING_EXPOSURE', 'EXPOSED'] as const) await advance(repo, 'B', point);
  write(repo, { results: [SIG, OTHER].map(signal => ({ signal, eligible: 0, recurred: 0, runs: [] })) });
  return ready(repo, 'exposure');
}
const copyOf = (repo: string) => { const copy = join(temp.tempDir('devloop-copy-'), 'repo'); cpSync(repo, copy, { recursive: true, verbatimSymlinks: true }); return copy; };
class Stop extends Error {}
/**
 * 在指定的步驟中止。以子程序真正結束一次太慢，只在下面另做一例；這裡以例外跳出後把磁碟還原成當時的樣子：
 * 中止當下先複製整個倉庫，所以不受例外處理的清理影響。
 */
function interruptedAt(repo: string, argv: string[], point: string, when = now()): string {
  let copy = '';
  execute(argv, { root: repo, now: when, probe: name => { if (name === point && !copy) { copy = copyOf(repo); throw new Stop(); } } });
  expect(copy, point).not.toBe('');
  rmSync(join(copy, '.devloop/record.lock'));
  return copy;
}

describe('devloop store: interruption and recovery', () => {
  it.each(['review', 'land', 'exposure'] as const)('%s: every point either never happened or can be completed', async kind => {
    const { repo, argv } = await two(kind), points: string[] = [], start = files(repo), finishedRepo = copyOf(repo);
    minute++;
    const when = now();
    expect(execute(argv, { root: finishedRepo, now: when, probe: point => { points.push(point); } }).code).toBe(0);
    const targets = kind === 'exposure' ? 2 : 3, end = files(finishedRepo), renamed = Array.from({ length: targets }, (_, i) => `renamed:${i + 1}`);
    expect(points).toEqual([...Array.from({ length: targets }, (_, i) => `temp:${i}`), 'journal', 'publish', 'published', ...renamed, 'finish', 'cleanup']);
    expect(locals(finishedRepo)).toEqual([]);
    for (const point of points) {
      const broken = interruptedAt(copyOf(repo), argv, point, when), before = files(broken), status = run(broken, 'status');
      if (['published', ...renamed, 'finish'].includes(point)) {
        expect(status.code, point).toBe(2);
        expect(status.lines.filter(line => line.includes('transaction_incomplete')), point).toHaveLength(targets);
        ok(run(broken, 'record', 'recover'));
        expect(files(broken), point).toEqual(end);
      } else {
        expect(status, point).toMatchObject({ code: 0 });
        expect(status.lines.filter(line => line.startsWith('提醒 transaction_orphan: .devloop/tx-')), point).toHaveLength(1);
        expect(files(broken), point).toEqual(point === 'cleanup' ? end : start);
        expect(ok(run(broken, 'record', 'recover')).lines, point).toEqual([expect.stringMatching(/^removed: \.devloop\/tx-[0-9a-f]{16}$/)]);
        expect(files(broken), point).toEqual(before);
      }
      expect(locals(broken), point).toEqual([]);
      expect(run(broken, 'record', 'recover'), point).toEqual({ code: 0, lines: ['nothing_to_recover'] });
      expect(run(broken, 'status').code, point).toBe(0);
    }
  });
  it('recovery itself may be interrupted, and orphans do not block other commands', async () => {
    const { repo, argv } = await two('review'), first = interruptedAt(copyOf(repo), argv, 'renamed:1'), again = interruptedAt(first, ['record', 'recover'], 'renamed:1');
    ok(run(again, 'record', 'recover'));
    expect(load(again).state).toBe('OBSERVE_ONLY');
    const orphan = interruptedAt(copyOf(repo), argv, 'publish');
    minute++;
    ok(execute(argv, { root: orphan, now: now() }));
    expect(locals(orphan)).toHaveLength(1);
    expect(run(orphan, 'status').code).toBe(0);
  });
  it('while incomplete, nothing else runs; a left-over lock stops the recovery', async () => {
    const { repo, argv } = await two('review'), broken = interruptedAt(repo, argv, 'renamed:1'), line = [`transaction_incomplete: ${JOURNAL}`];
    refuses(broken, () => run(broken, 'gate', WP1, 'OBSERVE_ONLY'), line, 2);
    refuses(broken, () => run(broken, ...argv), line, 2);
    refuses(broken, () => run(broken, 'brief', WP1, '--input', IN), line, 2);
    expect(await verify(broken)).toEqual({ code: 2, lines: line });
    put(broken, '.devloop/record.lock', '{}');
    refuses(broken, () => run(broken, 'record', 'recover'), ['lock_held: .devloop/record.lock'], 2);
    expect(run(broken, 'status').lines).toContain('提醒 lock_held: .devloop/record.lock');
    expect(existsSync(join(broken, '.devloop/record.lock'))).toBe(true);
  });
  it('a damaged description, a third version and a damaged temporary file change nothing', async () => {
    const { repo, argv } = await two('review'), broken = interruptedAt(repo, argv, 'renamed:1'), journal = readFileSync(join(broken, JOURNAL), 'utf8'), value = JSON.parse(journal) as { id: string; targets: Array<{ path: string }> };
    const whole = (repo_: string) => snapshot(repo_).filter(line => !line.startsWith('.git/'));
    const recovery = (change: (copy: string) => void, line: string) => { const copy = copyOf(broken); change(copy); const before = whole(copy); expect(run(copy, 'record', 'recover')).toEqual({ code: 2, lines: [line] }); expect(whole(copy)).toEqual(before); return copy; };
    for (const text of ['', journal.slice(0, journal.length / 2), '{}', JSON.stringify({ ...value, extra: 1 }), JSON.stringify({ ...value, targets: [{ ...value.targets[0], path: 'docs/other.md' }] })]) {
      const copy = recovery(c => put(c, JOURNAL, text), `transaction_invalid: ${JOURNAL}`);
      expect(run(copy, 'status')).toMatchObject({ code: 2 });
      // 描述損壞時不知道暫存目錄屬於誰，所以也不把它當成可清除的殘留。
      expect(run(copy, 'status').lines.join('\n')).not.toContain('transaction_orphan');
      expect(run(copy, 'gate', WP1, 'OBSERVE_ONLY')).toEqual({ code: 2, lines: [`transaction_invalid: ${JOURNAL}`] });
    }
    const [done, next] = value.targets.map(target => target.path) as [string, string], tx = `.devloop/tx-${value.id}`;
    recovery(c => put(c, done, '{}'), `transaction_conflict: ${done}`);
    recovery(c => put(c, next, '{}'), `transaction_conflict: ${next}`);
    recovery(c => rmSync(join(c, tx, '1.json')), `transaction_conflict: ${next}`);
    recovery(c => put(c, `${tx}/1.json`, '{}'), `transaction_conflict: ${next}`);
    // 前面的目標可以完成，也不能只完成一部分。
    recovery(c => rmSync(join(c, tx, '2.json')), `transaction_conflict: ${RECORD}`);
  });
  it('a killed process leaves the same state as the simulated one', async () => {
    const { repo, argv } = await two('review'), script = join(temp.tempDir('devloop-kill-'), 'kill.ts');
    writeFileSync(script, `import { execute } from ${JSON.stringify(pathToFileURL(join(REPO, 'scripts/devloop/main.ts')).href)};\nexecute(${JSON.stringify(argv)}, { root: ${JSON.stringify(repo)}, now: new Date(${now().getTime()}), probe: point => { if (point === 'renamed:2') process.kill(process.pid, 'SIGKILL'); } });\n`);
    const child = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: REPO, encoding: 'utf8' });
    expect([child.signal, child.stderr]).toEqual(['SIGKILL', '']);
    expect(locals(repo)).toEqual(expect.arrayContaining(['record.lock', 'transaction.json']));
    refuses(repo, () => run(repo, 'record', 'recover'), ['lock_held: .devloop/record.lock'], 2);
    rmSync(join(repo, '.devloop/record.lock'));
    ok(run(repo, 'record', 'recover'));
    expect([load(repo).state, ledger(repo).events.length, ledger(repo, OTHER_LEDGER).events.length, locals(repo)]).toEqual(['OBSERVE_ONLY', 2, 2, []]);
  });
});

describe('devloop store: writing safely', () => {
  const SKIP = process.platform !== 'linux' || process.getuid?.() === 0;
  const move = { to: 'TRIAGE', reason: 'x' };
  /** 子程序使用真實時鐘；案例的時間若晚於現在，會先因時間倒退被拒。 */
  const past = (repo: string) => put(repo, RECORD, readFileSync(join(repo, RECORD), 'utf8').replaceAll('2026-12-26T', '2026-12-20T'));
  it('modes are fixed whatever the umask is', () => {
    const repo = early('SIGNAL'), mask = process.umask(0o077);
    try { to(repo, 'TRIAGE'); } finally { process.umask(mask); }
    const mode = (path: string) => (statSync(join(repo, path)).mode & 0o777).toString(8);
    expect([mode(RECORD), locals(repo)]).toEqual(['644', []]);
    rmSync(join(repo, '.devloop'), { recursive: true });
    const seen: string[] = [], other = early('SIGNAL'); write(other, move);
    minute++;
    ok(execute(['record', WP1, 'transition', '--input', IN], { root: other, now: now(), probe: point => { if (point === 'published') for (const name of readdirSync(join(other, '.devloop'), { recursive: true }) as string[]) if (/lock|transaction|^tx-/.test(name)) seen.push((statSync(join(other, '.devloop', name)).mode & 0o777).toString(8)); } }));
    expect(new Set(seen)).toEqual(new Set(['600', '700']));
  });
  it('links on any layer, special files and a replaced directory are refused', () => {
    for (const path of ['.devloop', 'docs/superpowers/work', 'docs/superpowers/work/signals', 'docs/superpowers']) {
      const repo = early('SIGNAL'), outside = join(temp.tempDir('devloop-outside-'), 'x');
      write(repo, move);
      renameSync(join(repo, path), outside); symlinkSync(outside, join(repo, path));
      const before = snapshot(outside);
      expect(run(repo, 'record', WP1, 'transition', '--input', IN).code, path).toBe(2);
      expect(snapshot(outside), path).toEqual(before);
    }
    const special = early('SIGNAL'); write(special, move);
    rmSync(join(special, RECORD)); mkdirSync(join(special, RECORD));
    expect(run(special, 'record', WP1, 'transition', '--input', IN).code).toBe(2);
    // 途中被換成內容相同的另一個目錄。
    const repo = early('SIGNAL'), work = join(repo, 'docs/superpowers/work'); write(repo, move);
    minute++;
    const result = execute(['record', WP1, 'transition', '--input', IN], { root: repo, now: now(), probe: point => { if (point === 'journal') { cpSync(work, `${work}-2`, { recursive: true }); rmSync(work, { recursive: true }); renameSync(`${work}-2`, work); } } });
    expect([result, load(repo).state, locals(repo)]).toEqual([{ code: 2, lines: ['path_changed: docs/superpowers/work'] }, 'SIGNAL', []]);
  });
  it.skipIf(SKIP)('a rename that fails before anything changed is undone', () => {
    const repo = early('SIGNAL'), work = join(repo, 'docs/superpowers/work'), before = files(repo); write(repo, move);
    minute++;
    try { expect(execute(['record', WP1, 'transition', '--input', IN], { root: repo, now: now(), probe: point => { if (point === 'published') chmodSync(work, 0o555); } })).toEqual({ code: 2, lines: ['file_unwritable: docs/superpowers/work'] }); } finally { chmodSync(work, 0o755); }
    expect([files(repo), locals(repo)]).toEqual([before, []]);
  });
  it('a target on another device is refused before anything is published', () => {
    const repo = early('SIGNAL'), dir = temp.tempDir('devloop-device-'), hook = join(dir, 'hook.cjs'); write(repo, move);
    // 沒有權限掛載檔案系統，所以在子程序中只改 signals/ 回報的裝置編號。
    writeFileSync(hook, "const fs = require('node:fs'), { syncBuiltinESMExports } = require('node:module'), real = fs.lstatSync;\nfs.lstatSync = (path, ...rest) => { const stat = real(path, ...rest); if (String(path).endsWith('/docs/superpowers/work')) stat.dev += 1; return stat; };\nsyncBuiltinESMExports();\n");
    past(repo); installed(repo);
    const before = files(repo), child = spawnSync(process.execPath, ['--require', hook, join(repo, 'scripts/devloop/run.mjs'), 'record', WP1, 'transition', '--input', IN], { cwd: repo, encoding: 'utf8' });
    expect([child.status, child.stderr, files(repo), locals(repo)]).toEqual([2, 'work_filesystem: docs/superpowers/work\n', before, []]);
  });
  it('of two processes writing at once, exactly one succeeds', async () => {
    const repo = early('SIGNAL'); write(repo, move); past(repo); installed(repo);
    const start = () => new Promise<[number | null, string]>(resolve => { const child = spawn(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), 'record', WP1, 'transition', '--input', IN], { stdio: ['ignore', 'ignore', 'pipe'] }); let err = ''; child.stderr.on('data', data => { err += String(data); }); child.on('close', code => { resolve([code, err]); }); });
    const results = await Promise.all([start(), start(), start()]);
    expect(results.filter(([code]) => code === 0), JSON.stringify(results)).toHaveLength(1);
    expect([load(repo).history.length, locals(repo)]).toEqual([2, []]);
  });
  it('each leak rule stops the write without showing the content; times never go back', () => {
    const samples: Array<[string, string]> = [['absolute_path', '見 /srv/data/x'], ['home_path', ['見 ', 'home', 'user'].join('/')], ['file_url', ['file', '///x'].join(':')], ['session_id', ['ses', 'abcdef123456'].join('_')], ['url_host', 'https://a.example.test/x'], ['ip', '192.0.2.10'], ['flag', ['flag{', 'synthetic}'].join('')], ['secret', `api_key=${'a'.repeat(12)}`], ['secret_strict', `sk-${'a'.repeat(20)}`], ['challenge_name', CHALLENGE]];
    const repo = early('SIGNAL'), before = files(repo);
    for (const [code, reason] of samples) {
      const result = rec(repo, 'transition', { ...move, reason });
      expect([result.code, result.lines.includes(`record_leak: ${code}`), result.lines.every(line => /^record_leak: [a-z_]+$/.test(line)), files(repo)], code).toEqual([1, true, true, before]);
    }
    // 過長的文字在結構層就先被拒，不會走到洩漏規則。
    refuses(repo, () => rec(repo, 'transition', { ...move, reason: '長'.repeat(2001) }), ['input_invalid: reason'], 2);
    const at_ = minute;
    to(repo, 'TRIAGE'); minute--; to(repo, 'ROOT_REVIEW');
    expect(new Set(load(repo).history.slice(1).map(x => x.at)).size).toBe(1);
    minute = at_ - 5;
    for (const result of [rec(repo, 'transition', { to: 'TRIAGE', reason: 'x' }), rec(repo, 'base')]) expect(result).toEqual({ code: 1, lines: ['clock_backwards: history'] });
    minute = at_ + 5;
  });
});

// ---------- §7.4 ----------

/** 寫入之後，同一份紀錄的 `gate` 與 `verificationProblems()` 的聯集。 */
const union = (repo: string) => { const ctx = new Context(repo), r = ctx.records.valid.get(WP1)!, facts = ctx.facts(r); return [...new Set([...gate(r, facts, false), ...verificationProblems(r, facts)].map(show))]; };
const LOG = expect.stringMatching(/^log: \.devloop\/WP-20261226-01\/verify-\d{8}T\d{6}Z-[0-9a-f]{8}\.log$/) as string;
const logs = (repo: string) => { try { return readdirSync(join(repo, '.devloop', WP1)); } catch { return []; } };
const logText = (repo: string, result: Result) => readFileSync(join(repo, result.lines.at(-1)!.slice(5)), 'utf8');
/** 驗收命令執行中把檔案換成指定內容的 shell 片段。 */
const during = (...changes: Array<readonly [path: string, text: string]>) => changes.map(([path, text]) => { const from = join(temp.tempDir('devloop-during-'), 'x'); writeFileSync(from, text); return `cat '${from}' > '${path}'`; }).join('\n');
const PASS = `printf '%s' '${SUMMARY}'`;
/** 證據已寫入：回報的錯誤等於寫入後重新計算的結果，隨後的 `status` 也不通過。 */
const recorded = (repo: string, result: Result, n: number, lines?: string[]) => {
  const problems = union(repo);
  expect(result).toEqual({ code: problems.length > 0 ? 1 : 0, lines: [`recorded: ${WP1} verification ${n}`, ...problems, LOG] });
  expect([load(repo).verifications.length, locals(repo)]).toEqual([n, []]);
  if (lines) expect(problems).toEqual(lines);
};
const nothing = async (repo: string, action: () => Promise<Result>, code: 1 | 2, lines: unknown[]) => {
  const before = readFileSync(join(repo, RECORD), 'utf8'), result = await action();
  expect(result).toEqual({ code, lines });
  expect([readFileSync(join(repo, RECORD), 'utf8') === before, existsSync(join(repo, '.devloop/verify.lock'))]).toEqual([true, false]);
  return result;
};

describe('devloop verify: what is run and what is written', () => {
  it('runs exactly one command in the root and records the start and end', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools();
    recorded(repo, await verify(repo), 1, []);
    expect(calls().map(line => line.split('|')[0])).toEqual(['run check', '--version']);
    expect(calls()[0]).toBe(`run check|${realpathSync(repo)}`);
    const ctx = new Context(repo), r = load(repo);
    expect(r.verifications[0]).toEqual({
      id: 1, implementSeq: 2, command: 'npm run check', startedAt: stamp(), endedAt: stamp(), digestBefore: ctx.acceptance(), digestAfter: ctx.acceptance(), specDigest: r.spec!.digest, scopeDigest: digestOf(r.scope), policyDigest: ctx.policyDigest,
      capture: 'runner', exitCode: 0, environment: { node: process.version, npm: '11.0.0', python: '3.13.0' }, files: 2, tests: 7, flakes: []
    });
    to(repo, 'ACCEPTED_OFFLINE');
  });
  it('a failure followed by a pass on the same content needs an explanation', async () => {
    const repo = await at('B', 'VERIFY'), flakes = [{ test: '合成測試', failures: 1, reruns: 1, workPackage: null }];
    tools('exit 3'); recorded(repo, await verify(repo), 1, ['verification_invalid: exitCode']);
    expect(load(repo).verifications[0]).toMatchObject({ exitCode: 3, files: null, tests: null });
    tools(); const unexplained = await verify(repo); recorded(repo, unexplained, 2); expect(unexplained.lines[1]).toMatch(/^flake_missing/);
    refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), union(repo));
    recorded(repo, await verify(repo, { flakes }), 3, []);
    expect(load(repo).verifications[2]!.flakes).toEqual(flakes);
    to(repo, 'ACCEPTED_OFFLINE');
  });
  it('a failure whose content changed while running says nothing about flakiness', async () => {
    const repo = await at('B', 'VERIFY'), original = readFileSync(join(repo, WORKBOOK), 'utf8');
    tools(`${during([WORKBOOK, '// 執行中改變\n'])}\nexit 1`);
    const failed_ = await verify(repo); recorded(repo, failed_, 1);
    expect(failed_.lines).toEqual(expect.arrayContaining(['verification_invalid: exitCode', 'verification_invalid: changed_while_running']));
    put(repo, WORKBOOK, original); tools();
    recorded(repo, await verify(repo), 2, []);
  });
  it('nothing is started unless the package is ready to be verified', async () => {
    const { calls } = tools(), early_ = await at('B', 'IMPLEMENT');
    await nothing(early_, () => verify(early_), 1, ['record_state: state']);
    const repo = await at('B', 'VERIFY');
    put(repo, 'docs/other.md', '越界\n');
    await nothing(repo, () => verify(repo), 1, ['scope_changed: docs/other.md']);
    const script = await at('B', 'VERIFY');
    put(script, 'scripts/devloop/policy.json', JSON.stringify({ ...policy, acceptance: 'npm run build' }));
    expect((await verify(script)).code).toBe(2);
    minute -= 5000;
    const late = await at('B', 'VERIFY'), when = minute; minute = 1;
    await nothing(late, () => verify(late), 1, ['clock_backwards: history']);
    minute = when + 5000;
    expect(await executeVerify(['verify', WP2], { root: late, clock: now })).toEqual({ code: 2, lines: [`file_missing: docs/superpowers/work/${WP2}.json`] });
    expect([calls(), logs(repo)]).toEqual([[], []]);
  });
  it('starts git, the fixed command and two version queries, and nothing else', async () => {
    const repo = await at('B', 'VERIFY'), { bin, calls } = tools(), real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { PATH } }).stdout.trim(), log = join(bin, 'log');
    for (const [name, then] of [['git', `exec '${real}' "$@"`], ['python3', 'echo Python 3.13.0']] as const) writeFileSync(join(bin, name), `#!/bin/sh\necho '${name}' "$1" >> '${log}'\n${then}\n`, { mode: 0o755 });
    // 只留下替身：啟動其他程式會直接失敗。
    process.env.PATH = `${bin}:/bin:/usr/bin`;
    recorded(repo, await verify(repo), 1, []);
    expect(calls().filter(line => !line.startsWith('git ')).map(line => line.split('|')[0])).toEqual(['run check', '--version', 'python3 --version']);
    writeFileSync(log, '');
    for (const args of [['status'], ['digest', WP1], ['leak-scan'], ['index', '--check'], ['gate', WP1, 'POST_AUDIT'], ['brief', WP1, '--call', '2', '--body', BODY]]) run(repo, ...args);
    expect(new Set(calls())).toEqual(new Set(['git --no-optional-locks']));
  });
});

describe('devloop verify: checked again at the end', () => {
  it('a ledger, another package or a policy changed meanwhile: written, and refused like status does', async () => {
    const cases: Array<[Kind, (repo: string) => Promise<string>, string]> = [
      ['C', async repo => during([LEDGER, JSON.stringify({ ...ledger(repo), events: [...ledger(repo).events, V2, { type: 'exposure', key: 'V2/x', order: 30, at: '2026-12-25', patchKeys: ['V1/a'], eligible: 1, recurred: 1, runs: [{ date: '2026-12-25', productCommit: 'a'.repeat(40), ordinal: 1, configDigest: null, source: 'progress.jsonl', fields: ['op'] }] }] })]), 'lock_full_review'],
      ['B', async () => { const other = load(await at('B', 'IMPLEMENT')); return during([`docs/superpowers/work/${WP2}.json`, JSON.stringify({ ...other, id: WP2 })]); }, 'scope_conflict'],
      ['B', async repo => { const file = 'scripts/devloop/policy.json', value = JSON.parse(readFileSync(join(repo, file), 'utf8')) as { version: number }; return during([file, JSON.stringify({ ...value, version: value.version + 1 })]); }, 'design_audit_invalid'],
    ];
    for (const [kind, change, code] of cases) {
      const repo = await at(kind, 'VERIFY'); tools(`${await change(repo)}\n${PASS}`);
      const result = await verify(repo); recorded(repo, result, 1);
      expect(load(repo).verifications[0]!.exitCode).toBe(0);
      expect(result.lines.map(line => line.split(':')[0]), code).toContain(code);
      const status = run(repo, 'status'), mine = status.lines.slice(status.lines.findIndex(line => line.startsWith(`${WP1} `)) + 1).filter((line, i, all) => all.slice(0, i + 1).every(x => x.startsWith('  '))).map(line => line.trim());
      expect([status.code, mine]).toEqual([1, gateOf(repo)]);
    }
  });
  const gateOf = (repo: string) => { const ctx = new Context(repo), r = ctx.records.valid.get(WP1)!; return [...new Set(gate(r, ctx.facts(r), false).map(show))]; };
  it('a broken policy or ledger cannot be checked, so nothing is written', async () => {
    for (const [path, text] of [['scripts/devloop/policy.json', '{'], [LEDGER, '{}'], [LEDGER, '{'], [`docs/superpowers/work/${WP2}.json`, '{']] as const) {
      const repo = await at('B', 'VERIFY'), before = readFileSync(join(repo, RECORD), 'utf8'); tools(`${during([path, text])}\n${PASS}`);
      const result = await verify(repo);
      expect([result.code, result.lines.at(-1), result.lines.length > 1, readFileSync(join(repo, RECORD), 'utf8') === before, locals(repo)], path).toEqual([2, LOG, true, true, []]);
    }
  });
  it('a record edited meanwhile is not overwritten', async () => {
    const repo = await at('B', 'VERIFY'), r = load(repo), text = JSON.stringify({ ...r, scope: { ...r.scope, write: ['docs/**'] } });
    tools(`${during([RECORD, text])}\n${PASS}`);
    expect(await verify(repo)).toEqual({ code: 1, lines: [`record_changed_on_disk: ${RECORD}`, LOG] });
    expect(readFileSync(join(repo, RECORD), 'utf8')).toBe(text);
  });
});

describe('devloop verify: locks, limits and interruptions', () => {
  const until_ = async (test: () => boolean) => { for (let i = 0; i < 200 && !test(); i++) await new Promise(resolve => { setTimeout(resolve, 25); }); expect(test()).toBe(true); };
  it('while it runs nothing else is written, for any package', async () => {
    const repo = await at('B', 'VERIFY'), gone = join(repo, '.devloop/go'); tools(`touch .devloop/started\nwhile [ ! -e .devloop/go ]; do sleep 0.05; done\n${PASS}`);
    const first = verify(repo);
    await until_(() => existsSync(join(repo, '.devloop/started')));
    expect(await verify(repo)).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    for (const id of [WP1, WP2]) expect(run(repo, 'record', id, 'base')).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    expect(run(repo, 'record', 'recover')).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    // 鎖檔供人工判斷哪個程序群組可能仍在執行。
    expect(readFileSync(join(repo, '.devloop/verify.lock'), 'utf8').trim().split('\n').map(line => Object.keys(JSON.parse(line) as object))).toEqual([['token', 'pid'], ['group']]);
    writeFileSync(gone, '');
    recorded(repo, await first, 1, []);
  });
  it('the record may leave VERIFY while waiting, and the record lock may be held at the end', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools(); put(repo, '.devloop/record.lock', '{}');
    const waiting = verify(repo, { recordWaitMs: 5000 });
    await until_(() => existsSync(join(repo, '.devloop/verify.lock')));
    edit(repo, r => { r.history.push({ at: r.history.at(-1)!.at, from: 'VERIFY', to: 'IMPLEMENT', reason: 'x' }); r.state = 'IMPLEMENT'; });
    rmSync(join(repo, '.devloop/record.lock'));
    expect([await waiting, calls()]).toEqual([{ code: 1, lines: ['record_state: state'] }, []]);
    const held = await at('B', 'VERIFY'); tools(`echo '{}' > .devloop/record.lock\n${PASS}`);
    const result = await nothing(held, () => verify(held, { recordWaitMs: 200 }), 2, ['lock_held: .devloop/record.lock', LOG]);
    expect(logText(held, result)).toContain('7 passed');
  });
  it('a timeout stops the whole group, keeps each log and writes nothing', async () => {
    const repo = await at('B', 'VERIFY'); tools("trap '' TERM\nsh -c 'trap \"\" TERM; echo $$ >> .devloop/pids; while :; do sleep 0.1; done' &\necho $$ >> .devloop/pids\nwait");
    for (let i = 0; i < 2; i++) await nothing(repo, () => verify(repo, { timeoutMs: 400, graceMs: 200 }), 1, ['verify_timeout', LOG]);
    const pids = readFileSync(join(repo, '.devloop/pids'), 'utf8').trim().split('\n').map(Number);
    expect([pids.length, logs(repo).length]).toEqual([4, 2]);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
  it('a child ended by a signal, and one that leaves a process behind', async () => {
    const repo = await at('B', 'VERIFY'); tools('kill -KILL $$');
    await nothing(repo, () => verify(repo), 1, ['verify_interrupted', LOG]);
    // 命令已成功結束，但仍有自己的子程序：先停止它，再寫入結果。
    tools(`(sleep 30 > /dev/null 2>&1 & echo $! > .devloop/left)\n${PASS}`);
    recorded(repo, await verify(repo, { graceMs: 2000 }), 1, []);
    expect(() => process.kill(Number(readFileSync(join(repo, '.devloop/left'), 'utf8')), 0)).toThrow();
  });
  it('a signal to the command itself ends the group first', async () => {
    const repo = await at('B', 'VERIFY'); tools('echo $$ > .devloop/pid\nwhile :; do sleep 0.1; done');
    installed(repo);
    // 子程序使用真實時鐘，所以把紀錄的時間全部移到過去。
    put(repo, RECORD, readFileSync(join(repo, RECORD), 'utf8').replace(/"2026-12-(\d\d)T/g, (_, day: string) => `"2026-11-${day === '31' ? '30' : day}T`).replace(/"2027-\d\d-\d\dT/g, '"2026-12-01T'));
    const child = spawn(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), 'verify', WP1], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', data => { out += String(data); }); child.stderr.on('data', data => { out += String(data); });
    const closed = new Promise<number | null>(resolve => { child.on('close', resolve); });
    await until_(() => out !== '' || existsSync(join(repo, '.devloop/pid')) && readFileSync(join(repo, '.devloop/pid'), 'utf8') !== '');
    expect(out).toBe('');
    child.kill('SIGTERM');
    expect([await closed, out.split('\n')[0], locals(repo), load(repo).verifications]).toEqual([1, 'verify_interrupted', [], []]);
    expect(() => process.kill(Number(readFileSync(join(repo, '.devloop/pid'), 'utf8')), 0)).toThrow();
  });
  it('npm that cannot be started', async () => {
    const repo = await at('B', 'VERIFY'), bin = temp.tempDir('devloop-bin-'), real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { PATH } }).stdout.trim();
    symlinkSync(real, join(bin, 'git')); process.env.PATH = bin;
    await nothing(repo, () => verify(repo), 2, ['verify_spawn', LOG]);
  });
  it('flakes have to be valid before anything starts', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools();
    await nothing(repo, () => verify(repo, { flakes: [{ test: 'x' }] }), 2, ['input_invalid: 0.failures']);
    expect(calls()).toEqual([]);
  });
});

describe('devloop verify: counts and versions', () => {
  const counted = (...chunks: string[]) => { const c = counter(); chunks.forEach(chunk => { c.push(chunk); }); return c.result(); };
  it.each<[string, string[], number | null, number | null]>([
    ['normal', [SUMMARY], 2, 7], ['colours', ['\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m\x1b[90m (2)\x1b[39m\n\x1b[2m      Tests \x1b[22m \x1b[1m7 passed\x1b[22m (7)\n'], 2, 7],
    ['in pieces', [' Test Fi', 'les  2 pas', 'sed (2)\n     Tests  7 passed (', '7)'], 2, 7], ['with failures', [' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 6 passed (7)\n'], 2, 7],
    ['one line missing', [' Test Files  2 passed (2)\n'], 2, null], ['twice', [SUMMARY, SUMMARY], null, null], ['none', ['ok\n'], null, null], ['no total', [' Test Files  2 passed\n Tests  7 passed\n'], null, null],
  ])('%s', (_label, chunks, files_, tests) => { expect(counted(...chunks)).toEqual({ files: files_, tests }); });
  it('standard error does not count, but is kept in the log', async () => {
    const repo = await at('B', 'VERIFY'); tools(`${PASS} >&2`);
    const result = await verify(repo); recorded(repo, result, 1, []);
    expect([load(repo).verifications[0]!.files, logText(repo, result).includes('7 passed')]).toEqual([null, true]);
  });
  it('versions that are slow, long or malformed are unavailable, and do not matter', async () => {
    const repo = await at('B', 'VERIFY'); let n = 0;
    for (const [npm, python] of [['exec sleep 5', 'exit 1'], ["head -c 5000 /dev/zero | tr '\\0' 1", 'echo Python x'], ['echo not-a-version', 'echo 3.13.0']] as const) {
      tools(PASS, { npm, python });
      recorded(repo, await verify(repo, { versionMs: 300 }), ++n, []);
      expect(load(repo).verifications.at(-1)!.environment).toEqual({ node: process.version, npm: 'unavailable', python: 'unavailable' });
    }
  });
});
