import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { Context, show, type Result } from '../../../scripts/devloop/context.js';
import { gate, verificationProblems } from '../../../scripts/devloop/gate.js';
import { execute, executeVerify } from '../../../scripts/devloop/main.js';
import type { Audit, Call, Signal, State, WorkRecord } from '../../../scripts/devloop/record.js';
import type { VerifyOptions } from '../../../scripts/devloop/verify.js';
import { git, LEDGER, put, RECORD, record, repository, reviewedAs, SIG, signal, snapshot, SPEC_PATH, V1, WORKBOOK, WP1, yes, type Edit, type Event } from './devloop-repo.js';
import type { TempCleanup } from '../../helpers/temp-cleanup.js';

// V31 §7.2–§7.4：派單、寫入、中斷恢復與驗收測試的共用驅動。全部在臨時倉庫執行；npm 與 python3 是放在 PATH 前面的假程式。
// 本模組不在模組層級註冊任何 hook：每個測試檔各建一個實例，並自行掛上 `restorePath` 與 `disposeTemplates`。
// 時鐘、改動序號與停點快取都留在實例內，所以各檔互不影響，單跑任一檔與整套執行的結果相同。

/** `C` 沒有規格；`Cs` 是帶規格的 C 級。 */
export type Kind = 'A' | 'B' | 'C' | 'Cs';
export type Point = 'DESIGN' | 'AUDIT' | 'READY' | 'IMPLEMENT' | 'done' | 'VERIFY' | 'ACCEPTED_OFFLINE' | 'landed' | 'AWAITING_EXPOSURE' | 'EXPOSED';
export type DevloopWriteDriver = ReturnType<typeof createDevloopWriteDriver>;

const T0 = Date.parse('2026-12-28T00:00:00Z');
const IN = '.devloop/in.json', BODY = '.devloop/body.md', DOC = 'docs/other.md';
const PATHS: Record<Kind, string> = { A: WORKBOOK, B: WORKBOOK, C: DOC, Cs: DOC };
const KEPT = { switchPrompt: 'none', globalConfigChanged: 'no' } as const;
const RUN = { purpose: '驗證', object: '合成對象', environment: '本機', provider: 'synthetic', model: 'synthetic', tokenBudget: 1, maxRuns: 2 };
const SUMMARY = " Test Files  2 passed (2)\n      Tests  7 passed (7)\n";
const PASS = `printf '%s' '${SUMMARY}'`;
const ORDER: readonly Point[] = ['DESIGN', 'AUDIT', 'READY', 'IMPLEMENT', 'done', 'VERIFY', 'ACCEPTED_OFFLINE', 'landed', 'AWAITING_EXPOSURE', 'EXPOSED'];
const WATCH = { question: '合成問題', metric: '合成量測', reopenWhen: '合成條件' }, BLOCK = { blocked: { code: 'x', needs: 'x' } };
const OTHER = 'SIG-other', OTHER_LEDGER = `docs/superpowers/work/signals/${OTHER}.json`, JOURNAL = '.devloop/transaction.json';
const LOG = expect.stringMatching(/^log: \.devloop\/WP-20261226-01\/verify-\d{8}T\d{6}Z-[0-9a-f]{8}\.log$/) as string;
class Stop extends Error {}

/**
 * `temp` 由呼叫端傳入目前案例的清理登記（`helpers/devloop-repo.js` 匯出的那一個），本模組不另建。
 * 回傳的函式一律不依賴 `this`，測試檔可以解構成同名綁定，讓案例主體與原寫法一致。
 */
export function createDevloopWriteDriver(temp: TempCleanup) {
  /** 每個命令比前一個晚一分鐘，與人工操作相同；同一秒或倒退的時間由案例透過 `setMinute` 指定。 */
  let minute = 0;
  const getMinute = () => minute;
  const setMinute = (value: number) => { minute = value; };
  const bumpMinute = (delta = 1) => minute += delta;
  const now = () => new Date(T0 + minute * 60_000), stamp = () => now().toISOString().replace('.000', '');

  // ---------- 驅動 ----------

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
  const restorePath = () => { process.env.PATH = PATH; };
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
  const cache = new Map<string, string>();
  /** 停點模板的暫存目錄；第一次用到 `at()` 才建立，只被收集、未執行任何案例的檔案不留空目錄。 */
  let kept: string | undefined;
  const disposeTemplates = () => { if (kept !== undefined) rmSync(kept, { recursive: true, force: true }); };
  /** 每個停點只實際走一次，之後的案例取副本。 */
  async function at(kind: Kind, point: Point): Promise<string> {
    const key = (p: Point) => `${kind}-${p}`;
    if (!cache.has(key(point))) {
      const index = ORDER.indexOf(point), repo = index === 0 ? designed(kind) : await at(kind, ORDER[index - 1]!);
      if (index > 0) await advance(repo, kind, point);
      const saved = join(kept ??= mkdtempSync(join(tmpdir(), 'devloop-templates-')), key(point));
      cpSync(repo, saved, { recursive: true, verbatimSymlinks: true });
      cache.set(key(point), saved);
    }
    const copy = join(temp.tempDir('devloop-write-'), 'repo');
    cpSync(cache.get(key(point))!, copy, { recursive: true, verbatimSymlinks: true });
    // 副本的紀錄時間停在建立停點的時刻；時鐘不能比它早，否則下一個命令會因時間倒退被拒。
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

  const at_ = (code: string, where: string) => `${code}: ${where}`;
  const last = (repo: string) => load(repo).calls.at(-1)!;

  // ---------- §7.3 的起點 ----------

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
  const root = (r: WorkRecord) => { if (r.root?.mode !== 'full') throw new Error('案例應為完整審查'); return r.root; };

  // ---------- 中斷與寫入安全 ----------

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

  // ---------- §7.4：驗收 ----------

  /** 寫入之後，同一份紀錄的 `gate` 與 `verificationProblems()` 的聯集。 */
  const union = (repo: string) => { const ctx = new Context(repo), r = ctx.records.valid.get(WP1)!, facts = ctx.facts(r); return [...new Set([...gate(r, facts, false), ...verificationProblems(r, facts)].map(show))]; };
  const logs = (repo: string) => { try { return readdirSync(join(repo, '.devloop', WP1)); } catch { return []; } };
  const logText = (repo: string, result: Result) => readFileSync(join(repo, result.lines.at(-1)!.slice(5)), 'utf8');
  /** 驗收命令執行中把檔案換成指定內容的 shell 片段。 */
  const during = (...changes: Array<readonly [path: string, text: string]>) => changes.map(([path, text]) => { const from = join(temp.tempDir('devloop-during-'), 'x'); writeFileSync(from, text); return `cat '${from}' > '${path}'`; }).join('\n');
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

  return {
    getMinute, setMinute, bumpMinute, now, stamp, restorePath, disposeTemplates,
    IN, BODY, DOC, KEPT, PATH, PATHS, RUN, SUMMARY, PASS, WATCH, BLOCK, OTHER, OTHER_LEDGER, JOURNAL, LOG,
    run, write, rec, load, ledger, edit, ok, go, to, commitAll,
    callInput, dispatch, rehearse, finished, interrupted, collect, audited, implemented, tools, verify, verified,
    designed, grantRun, advance, at, files, refuses, at_, last, early, root,
    locals, two, copyOf, interruptedAt, union, logs, logText, during, recorded, nothing
  };
}
