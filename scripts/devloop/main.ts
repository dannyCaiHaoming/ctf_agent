// devloop 的命令列（V29 §5）。三個命令都唯讀：由人工編輯紀錄，這裡只檢查一致性並回報固定碼。
// 被匯入時不執行任何命令；進入點是 run.mjs。
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ZodError, ZodIssue } from 'zod';
import { attribute, digestOf, keepsEveryLine, landedAcceptance, readInside, readRegular, sha256, specDigest, WORK_DIR, Workspace, type Change } from './digest.js';
import { gate, ledgerRewrites, orphanProblems, periodOf, STALE_CODES, type Facts, type Problem, type WorkspaceFacts } from './gate.js';
import { DevloopError, Git, type TreeEntry } from './git.js';
import { parsePolicy, type Policy } from './policy.js';
import { designOf, DesignDraft, Draft, lockOf, Signal, State, WorkRecord } from './record.js';

const SIGNAL_DIR = `${WORK_DIR}/signals`, SPEC_DIR = 'docs/superpowers/specs', LOCAL_DIR = '.devloop';
const WP = /^WP-\d{8}-\d{2}$/, SIG = /^SIG-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const POLICY_FILE = 'scripts/devloop/policy.json';
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------- 參數 ----------

export type Command =
  | { name: 'status'; json: boolean }
  | { name: 'gate'; id: string; target: State }
  | { name: 'digest'; id?: string; body?: string };

export function parseArgs(argv: readonly string[]): Command {
  const [name, ...rest] = argv, usage = () => new DevloopError('usage');
  if (name === 'status') {
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--json')) throw usage();
    return { name, json: rest.length === 1 };
  }
  if (name === 'gate') {
    const [id, state] = rest, target = State.safeParse(state);
    if (rest.length !== 2 || !WP.test(id!) || !target.success) throw usage();
    return { name, id: id!, target: target.data };
  }
  if (name === 'digest') {
    const out: Command = { name };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--body' && out.body === undefined && rest[i + 1] !== undefined) out.body = rest[++i]!;
      else if (WP.test(arg) && out.id === undefined) out.id = arg;
      else throw usage();
    }
    return out;
  }
  throw usage();
}

// ---------- 結構錯誤 ----------

/** Zod 的訊息會帶出收到的值，所以只用錯誤種類與欄位路徑；自訂訊息本來就是固定碼。 */
function issueCode(issue: ZodIssue): string {
  return issue.code === 'custom' && /^[a-z]+(?:_[a-z]+)*$/.test(issue.message) ? issue.message : `field_${issue.code}`;
}
function structureProblems(error: ZodError, file: string): Problem[] {
  return error.issues.map(issue => {
    // actor.options 的鍵由使用者填寫，也算內容；其他路徑片段都是固定欄位名或索引。
    const path = issue.path.map((part, i) => issue.path[i - 1] === 'options' && typeof part === 'string' ? '?' : part).join('.');
    return { code: issueCode(issue), at: path ? `${file}#${path}` : file };
  });
}

// ---------- 讀取 ----------

interface Loaded<T> { valid: Map<string, T>; raw: Map<string, unknown>; problems: Problem[] }

/** 目錄不存在表示還沒有紀錄。出現不認得的項目時不略過，否則放錯位置的紀錄永遠不會被檢查。 */
function listJson(root: string, dir: string, id: RegExp, allowedDirs: readonly string[]): { ids: string[]; problems: Problem[] } {
  const parts = dir.split('/');
  let entries;
  try {
    for (let i = 1; i <= parts.length; i++) {
      const parent = parts.slice(0, i - 1).join('/');
      const entry = readdirSync(join(root, parent), { withFileTypes: true }).find(e => e.name === parts[i - 1]);
      if (!entry) return { ids: [], problems: [] };
      if (!entry.isDirectory()) throw new DevloopError(entry.isSymbolicLink() ? 'file_symlink' : 'file_special', parts.slice(0, i).join('/'));
    }
    entries = readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1);
  } catch (error) { throw error instanceof DevloopError ? error : new DevloopError('file_unreadable', dir); }
  const ids: string[] = [], problems: Problem[] = [];
  entries.forEach((entry, index) => {
    const name = entry.name.endsWith('.json') ? entry.name.slice(0, -'.json'.length) : '';
    if (id.test(name)) ids.push(name);
    // 不認得的檔名可能本身就帶有不該外流的名稱，只報位置。
    else if (!(allowedDirs.includes(entry.name) && entry.isDirectory())) problems.push({ code: 'work_unexpected', at: `${dir}#${index + 1}` });
  });
  return { ids, problems };
}

function parseJson(bytes: Buffer, file: string): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new DevloopError('json_invalid', file); }
}
const recordFile = (id: string) => `${WORK_DIR}/${id}.json`, signalFile = (id: string) => `${SIGNAL_DIR}/${id}.json`;

class Context {
  readonly git: Git;
  readonly workspace: Workspace;
  readonly head: string;
  readonly policy: Policy;
  readonly policyDigest: string;
  private readonly policyAt = new Map<string, readonly [digest: string, policy: Policy] | undefined>();
  readonly signals: Loaded<Signal>;
  readonly records: Loaded<WorkRecord>;
  private headTree?: Map<string, TreeEntry>;
  private accepted?: string;
  private readonly byBase = new Map<string, { tree: Map<string, TreeEntry>; changes: Change[] }>();

  constructor(readonly root: string) {
    this.git = new Git(root);
    this.head = this.git.head();
    this.workspace = new Workspace(root, this.git);
    const file = POLICY_FILE, bytes = readRegular(root, file);
    if (!bytes) throw new DevloopError('file_missing', file);
    const source = parseJson(bytes.content, file);
    try { this.policy = parsePolicy(JSON.stringify(source)); } catch { throw new DevloopError('policy_invalid', file); }
    this.policyDigest = digestOf(source);
    this.signals = this.load(SIGNAL_DIR, SIG, [], signalFile, Signal);
    this.records = this.load(WORK_DIR, WP, ['signals'], recordFile, WorkRecord);
  }

  private load<T extends { id: string }>(dir: string, id: RegExp, dirs: readonly string[], file: (id: string) => string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: ZodError } }): Loaded<T> {
    const listed = listJson(this.root, dir, id, dirs), out: Loaded<T> = { valid: new Map(), raw: new Map(), problems: listed.problems };
    for (const name of listed.ids) {
      let raw: unknown;
      try { raw = parseJson(readInside(this.root, dir, file(name)), file(name)); } catch (error) {
        if (!(error instanceof DevloopError)) throw error;
        out.problems.push({ code: error.code, ...(error.at === undefined ? {} : { at: error.at }) });
        continue;
      }
      out.raw.set(name, raw);
      const parsed = schema.safeParse(raw);
      if (!parsed.success) out.problems.push(...structureProblems(parsed.error, file(name)));
      else if (parsed.data.id !== name) out.problems.push({ code: 'id_mismatch', at: file(name) });
      else out.valid.set(name, parsed.data);
    }
    return out;
  }

  acceptance(): string { return this.accepted ??= this.workspace.acceptance(); }
  tree(): Map<string, TreeEntry> { return this.headTree ??= this.git.tree(this.head); }
  changesFrom(commit: string) {
    const known = this.byBase.get(commit);
    if (known) return known;
    const tree = commit === this.head ? this.tree() : this.git.tree(commit), out = { tree, changes: this.workspace.changes(tree) };
    this.byBase.set(commit, out);
    return out;
  }
  /** HEAD 上的版本，由物件讀取，不經過工作區或過濾器。 */
  committed(file: string): unknown {
    const entry = this.tree().get(file);
    return entry && parseJson(this.git.blob(entry.oid), file);
  }
  committedRecord(id: string): WorkRecord | null {
    const raw = this.committed(recordFile(id));
    if (raw === undefined) return null;
    const parsed = WorkRecord.safeParse(raw);
    // 無法與已提交的版本比對，就不能宣稱沒有改寫歷史。
    if (!parsed.success) throw new DevloopError('committed_invalid', recordFile(id));
    return parsed.data;
  }
  committedEvents(id: string): readonly unknown[] {
    const raw = this.committed(signalFile(id));
    if (raw === undefined) return [];
    const parsed = Signal.safeParse(raw);
    // 當成沒有事件，就會略過改寫檢查。
    if (!parsed.success) throw new DevloopError('committed_invalid', signalFile(id));
    return parsed.data.events;
  }

  /** 某個提交上的政策。查不到或不符合現行結構時不列為候選：相關呼叫會因政策不明而被拒，不猜測。 */
  private committedPolicy(commit: string) {
    if (!this.policyAt.has(commit)) {
      const tree = commit === this.head ? this.tree() : this.git.resolve(commit) === undefined ? undefined : this.git.tree(commit), entry = tree?.get(POLICY_FILE);
      let found: readonly [string, Policy] | undefined;
      if (entry) try { const source = parseJson(this.git.blob(entry.oid), POLICY_FILE); found = [digestOf(source), parsePolicy(JSON.stringify(source))]; } catch { /* 不是有效政策 */ }
      this.policyAt.set(commit, found);
    }
    return this.policyAt.get(commit);
  }
  private policies(record: WorkRecord): Map<string, Policy> {
    const committed = [this.head, ...(record.base ? [record.base.commit] : [])].flatMap(commit => { const found = this.committedPolicy(commit); return found ? [found] : []; });
    return new Map([...committed, [this.policyDigest, this.policy]]);
  }
  private landedContent({ landed, base }: WorkRecord): ReturnType<Facts['landedContent']> {
    if (!landed || !base || this.git.resolve(landed.commit) === undefined) return null;
    const earlier = base.entries.length > 0;
    if (earlier && this.git.resolve(base.commit) === undefined) return { problem: { code: 'history_unavailable', at: 'base.commit' } };
    const found = landedAcceptance(this.git.tree(landed.commit), earlier ? this.git.tree(base.commit) : new Map(), base.entries);
    return 'conflict' in found ? { problem: { code: 'landed_content', at: found.conflict } } : found;
  }

  spec(path: string): string { return specDigest(readInside(this.root, SPEC_DIR, path).toString('utf8')); }

  private workspaceFacts(record: WorkRecord): WorkspaceFacts {
    const { tree, changes } = this.changesFrom(record.base!.commit), { own, baselineChanged } = attribute(record.base!.entries, changes);
    const reduced = record.level !== 'C' ? [] : own.filter(change => {
      const before = change.path.startsWith('tests/') ? tree.get(change.path) : undefined;
      if (!before) return false;
      const now = change.kind === 'file' ? this.workspace.content(change.path) : undefined;
      return !now || !keepsEveryLine(this.git.blob(before.oid), now);
    });
    return { acceptance: this.acceptance(), own: own.map(c => c.path), baselineChanged, testsReduced: reduced.map(c => c.path) };
  }

  facts(record: WorkRecord): Facts {
    const committed = this.committedRecord(record.id), development = periodOf(record, committed) === 'development', { base, spec, landed } = record;
    const baseAncestry = development && base ? this.git.ancestry(base.commit, this.head) : null;
    let current: string | null = null;
    if (development && spec) {
      try { current = this.spec(spec.path); } catch (error) { if (!(error instanceof DevloopError) || error.code !== 'file_missing') throw error; }
    }
    return {
      policy: this.policy, policyDigest: this.policyDigest, policies: this.policies(record), specDigest: current, baseAncestry, landedContent: () => this.landedContent(record),
      workspace: baseAncestry === 'yes' ? this.workspaceFacts(record) : null,
      containsLanded: commit => landed ? this.git.ancestry(landed.commit, commit === 'HEAD' ? this.head : commit) : 'unavailable',
      signals: this.signals.valid, committedEvents: new Map(record.signals.map(s => [s.id, this.committedEvents(s.id)])),
      committed, others: [...this.records.valid.values()].filter(other => other.id !== record.id)
    };
  }
}

// ---------- 命令 ----------

/** `report` 表示內容是完整報告而非錯誤訊息：即使結束碼為 2，也寫到標準輸出，讓 `--json` 的讀者拿得到。 */
export interface Result { code: 0 | 1 | 2; lines: string[]; report?: true }
const show = (problem: Problem) => problem.at === undefined ? problem.code : `${problem.code}: ${problem.at}`;

function runGate(ctx: Context, id: string, target: State): Result {
  const file = recordFile(id), raw = ctx.records.raw.get(id);
  if (raw === undefined && !ctx.records.problems.some(p => p.at === file)) return { code: 2, lines: [`file_missing: ${file}`] };
  // 這一份可能正為下一個狀態填寫內容，尚不符合目前狀態的結構，所以只看轉移後的樣子；其他檔案則必須有效，否則無法判斷並行與鎖定。
  const broken = [...ctx.signals.problems, ...ctx.records.problems.filter(p => raw === undefined || p.at?.split('#')[0] !== file)];
  if (broken.length > 0) return { code: 2, lines: broken.map(show) };
  const source = raw as { state?: unknown; blocked?: unknown; history?: unknown } | null | undefined;
  if (typeof source !== 'object' || source === null || source === undefined || !Array.isArray(source.history)) return { code: 2, lines: [`field_invalid_type: ${file}`] };
  const entering = source.state !== target, last = source.history.at(-1) as { at?: unknown } | undefined;
  const parsed = WorkRecord.safeParse(entering ? {
    ...source, state: target, blocked: target === 'BLOCKED_USER' ? source.blocked : null,
    history: [...source.history, { at: last?.at, from: source.state, to: target, reason: 'gate' }]
  } : source);
  if (!parsed.success) {
    // 欄位本身的錯誤是結構錯誤；整份紀錄層級的固定碼則表示目標狀態的條件尚未滿足。
    const structural = parsed.error.issues.some(issue => issue.path.length > 0 || issue.code !== 'custom');
    return { code: structural ? 2 : 1, lines: structureProblems(parsed.error, file).map(show) };
  }
  if (parsed.data.id !== id) return { code: 2, lines: [`id_mismatch: ${file}`] };
  const problems = gate(parsed.data, ctx.facts(parsed.data), entering);
  return problems.length > 0 ? { code: 1, lines: problems.map(show) } : { code: 0, lines: [`pass: ${id} ${target}`] };
}

function runDigest(ctx: Context, command: Extract<Command, { name: 'digest' }>, now: Date): Result {
  const out: Record<string, unknown> = {
    acceptance: ctx.acceptance(), policy: ctx.policyDigest,
    base: { commit: ctx.head, capturedAt: utcSeconds(now), entries: ctx.changesFrom(ctx.head).changes }
  };
  if (command.id !== undefined) {
    const file = recordFile(command.id), raw = ctx.records.raw.get(command.id);
    if (raw === undefined) throw new DevloopError('file_missing', file);
    const draft = Draft.safeParse(raw);
    if (!draft.success) return { code: 2, lines: structureProblems(draft.error, file).map(show) };
    out.spec = draft.data.spec ? ctx.spec(draft.data.spec.path) : null;
    out.scope = draft.data.scope ? digestOf(draft.data.scope) : null;
    const design = DesignDraft.safeParse(raw);
    out.design = design.success ? digestOf(designOf(design.data)) : null;
  }
  if (command.body !== undefined) {
    // 檔名由使用者給定，讀取失敗時不回顯。
    try { out.body = sha256(readInside(ctx.root, LOCAL_DIR, command.body)); } catch (error) { throw new DevloopError(error instanceof DevloopError ? error.code : 'file_unreadable', LOCAL_DIR); }
  }
  return { code: 0, lines: [JSON.stringify(out, null, 2)] };
}
const utcSeconds = (now: Date) => `${now.toISOString().slice(0, 19)}Z`;

const count = <T>(items: readonly T[], test: (item: T) => boolean) => items.filter(test).length;
/** 分母為 0 時沒有比率可言；寫 0 會被誤讀成沒有再現或審計全部不成立。 */
const ratio = (part: number, whole: number) => whole === 0 ? null : { part, whole };

export function metrics(records: readonly WorkRecord[], signals: readonly Signal[], now: Date) {
  const exposures = signals.flatMap(s => s.events).flatMap(e => e.type === 'exposure' && e.eligible > 0 ? [e] : []);
  const waiting = records.filter(r => r.state === 'AWAITING_EXPOSURE').map(r => {
    const since = r.history.at(-1)!.at;
    return { id: r.id, since, days: Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / 86_400_000)) };
  });
  // 同一編號在後續審計再次出現，是同一個 blocker 的進展，不是新的一筆。
  const blockers = records.flatMap(r => (['design', 'post_implementation'] as const).flatMap(phase => {
    const findings = r.audits.filter(a => a.phase === phase).flatMap(a => a.findings), ids = new Set(findings.filter(f => f.severity === 'blocker').map(f => f.id));
    return [...ids].map(id => findings.filter(f => f.id === id).at(-1)!.disposition);
  }));
  const calls = records.flatMap(r => r.calls), outcomes: Record<string, number> = {};
  for (const call of calls) outcomes[call.outcome] = (outcomes[call.outcome] ?? 0) + 1;
  const history = records.flatMap(r => r.history);
  return {
    recurrence: ratio(count(exposures, e => e.recurred > 0), exposures.length), awaitingExposure: waiting,
    pendingPatches: Object.fromEntries(signals.map(s => [s.id, lockOf(s).pendingPatches.length])),
    auditFixed: ratio(count(blockers, d => d === 'fixed'), blockers.length), outcomes, fallbacks: count(calls, c => c.fallbackOf !== null),
    rework: count(history, h => (h.from === 'VERIFY' || h.from === 'POST_AUDIT' || h.from === 'ACCEPTED_OFFLINE') && (h.to === 'IMPLEMENT' || h.to === 'DESIGN'))
  };
}

function runStatus(ctx: Context, json: boolean, now: Date): Result {
  const errors: Problem[] = [...ctx.signals.problems, ...ctx.records.problems];
  // 刪除已提交的紀錄或帳本，也是改寫歷史。
  for (const file of ctx.tree().keys()) if (file.startsWith(`${WORK_DIR}/`) && !readRegular(ctx.root, file, { content: false })) errors.push({ code: 'append_only', at: file });
  const signals = [...ctx.signals.valid.values()], records = [...ctx.records.valid.values()];
  /** 一份紀錄或帳本無法判斷時記為錯誤，其餘照常列出；多個工作包引用同一份損壞的帳本時只報一次。 */
  const attempt = (id: string, run: () => Problem[]): Problem[] => {
    try { return run(); } catch (error) {
      if (!(error instanceof DevloopError)) throw error;
      const { code, at = id } = error;
      if (!errors.some(known => known.code === code && known.at === at)) errors.push({ code, at });
      return [];
    }
  };
  const ledgers = signals.flatMap(s => attempt(s.id, () => ledgerRewrites(s.id, ctx.committedEvents(s.id), s.events)));
  const rows = records.map(record => {
    const problems = attempt(record.id, () => gate(record, ctx.facts(record), false));
    return { id: record.id, state: record.state, level: record.level, blockedFrom: record.blocked?.from ?? null, stale: [...new Set(problems.map(p => p.code).filter(code => STALE_CODES.includes(code)))], problems };
  });
  // 本身有錯誤的紀錄已在上面列出，不再把它的事件當成找不到主人；紀錄自己報過的也不重複。
  const seen = new Set(rows.flatMap(row => row.problems.map(show)));
  ledgers.push(...orphanProblems(signals, ctx.records.valid, owner => !ctx.records.problems.some(p => p.at?.split('#')[0] === recordFile(owner))).filter(problem => !seen.has(show(problem))));
  const locks = signals.map(s => ({ id: s.id, ...lockOf(s) })), measured = metrics(records, signals, now);
  const code = errors.length > 0 ? 2 : ledgers.length > 0 || rows.some(row => row.problems.length > 0) ? 1 : 0;
  if (json) return { code, report: true, lines: [JSON.stringify({ errors, ledgers, records: rows, signals: locks, metrics: measured }, null, 2)] };
  const rate = (value: { part: number; whole: number } | null) => value ? `${value.part}/${value.whole}` : '無樣本';
  const waiting = measured.awaitingExposure;
  return { code, report: true, lines: [
    `工作包 ${records.length}，訊號 ${signals.length}`,
    ...[...errors, ...ledgers].map(problem => `錯誤 ${show(problem)}`),
    ...rows.flatMap(row => [`${row.id} ${row.state}${row.blockedFrom ? `（自 ${row.blockedFrom}）` : ''} ${row.level}${row.stale.length ? ` 證據失效：${row.stale.join('、')}` : ''}`, ...row.problems.map(problem => `  ${show(problem)}`)]),
    ...locks.map(lock => `${lock.id} ${lock.locked ? '上鎖' : '未上鎖'}，未確認修補 ${lock.pendingPatches.length}`),
    ...waiting.map(item => `未曝露 ${item.id}：${item.days} 天`),
    `已曝露再現率 ${rate(measured.recurrence)}；未曝露存量 ${waiting.length}${waiting.length ? `，最長 ${Math.max(...waiting.map(item => item.days))} 天` : ''}；審計成立率 ${rate(measured.auditFixed)}`,
    `中斷與結果 ${Object.entries(measured.outcomes).sort().map(([name, n]) => `${name}=${n}`).join('、') || '無樣本'}；回退 ${measured.fallbacks}；返工 ${measured.rework}`
  ] };
}

export function execute(argv: readonly string[], options: { root?: string; now?: Date } = {}): Result {
  const now = options.now ?? new Date();
  try {
    const command = parseArgs(argv), ctx = new Context(options.root ?? REPO);
    if (command.name === 'gate') return runGate(ctx, command.id, command.target);
    return command.name === 'digest' ? runDigest(ctx, command, now) : runStatus(ctx, command.json, now);
  } catch (error) {
    // 其他例外的訊息可能含檔案內容或本機路徑，不輸出。
    return { code: 2, lines: [error instanceof DevloopError ? error.message : 'internal_error'] };
  }
}

export function main(argv: readonly string[]): number {
  const { code, lines, report } = execute(argv);
  (code === 2 && !report ? process.stderr : process.stdout).write(`${lines.join('\n')}\n`);
  return code;
}
