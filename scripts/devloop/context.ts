// 一次命令看到的倉庫：政策、紀錄、帳本、HEAD 與工作區（V29 §5）。只讀；每個 Context 內的內容只讀一次，
// 所以同一次檢查的各項摘要描述同一份內容。要重新判斷時建立新的 Context，不沿用舊的。
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ZodError, ZodIssue } from 'zod';
import { attribute, digestOf, keepsEveryLine, landedAcceptance, readInside, readRegular, sha256, specDigest, WORK_DIR, Workspace, type Change } from './digest.js';
import { periodOf, type Facts, type Problem, type WorkspaceFacts } from './gate.js';
import { DevloopError, Git, type TreeEntry } from './git.js';
import { challengeNames, type Names } from './leak.js';
import { parsePolicy, ruleForFile, type Policy } from './policy.js';
import { Signal, WorkRecord } from './record.js';

export const SIGNAL_DIR = `${WORK_DIR}/signals`, SPEC_DIR = 'docs/superpowers/specs', LOCAL_DIR = '.devloop';
export const WP = /^WP-\d{8}-\d{2}$/, SIG = /^SIG-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const POLICY_FILE = 'scripts/devloop/policy.json';

export const show = (problem: Problem) => problem.at === undefined ? problem.code : `${problem.code}: ${problem.at}`;
export const utcSeconds = (now: Date) => `${now.toISOString().slice(0, 19)}Z`;
/** `report` 表示內容是完整報告而非錯誤訊息：即使結束碼為 2，也寫到標準輸出，讓 `--json` 的讀者拿得到。 */
export interface Result { code: 0 | 1 | 2; lines: string[]; report?: true }

// ---------- 結構錯誤 ----------

/** Zod 的訊息會帶出收到的值，所以只用錯誤種類與欄位路徑；自訂訊息本來就是固定碼。 */
function issueCode(issue: ZodIssue): string {
  return issue.code === 'custom' && /^[a-z]+(?:_[a-z]+)*$/.test(issue.message) ? issue.message : `field_${issue.code}`;
}
export function structureProblems(error: Pick<ZodError, 'issues'>, file: string): Problem[] {
  return error.issues.map(issue => {
    // actor.options 的鍵由使用者填寫，也算內容；其他路徑片段都是固定欄位名或索引。
    const path = issue.path.map((part, i) => issue.path[i - 1] === 'options' && typeof part === 'string' ? '?' : part).join('.');
    return { code: issueCode(issue), at: path ? `${file}#${path}` : file };
  });
}

// ---------- 讀取 ----------

interface Loaded<T> { valid: Map<string, T>; raw: Map<string, unknown>; problems: Problem[] }
/** 欄位本身的錯誤是結構錯誤；整份紀錄層級的固定碼則表示目標狀態的條件尚未滿足。 */
export const structureCode = (error: ZodError): 1 | 2 => error.issues.some(issue => issue.path.length > 0 || issue.code !== 'custom') ? 2 : 1;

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

export function parseJson(bytes: Buffer, file: string): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new DevloopError('json_invalid', file); }
}
export const recordFile = (id: string) => `${WORK_DIR}/${id}.json`, signalFile = (id: string) => `${SIGNAL_DIR}/${id}.json`;

export class Context {
  readonly git: Git;
  readonly workspace: Workspace;
  readonly head: string;
  readonly policy: Policy;
  readonly policyDigest: string;
  private readonly policyAt = new Map<string, readonly [digest: string, policy: Policy] | undefined>();
  readonly signals: Loaded<Signal>;
  readonly records: Loaded<WorkRecord>;
  /** 每個載入檔案的原始位元組摘要，供寫入前比對；以解析後的值比較，會看不見只改排版的人工編輯。 */
  readonly bytes = new Map<string, string>();
  private known?: Names;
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
      try { const bytes = readInside(this.root, dir, file(name)); this.bytes.set(file(name), sha256(bytes)); raw = parseJson(bytes, file(name)); } catch (error) {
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

  /** 題名來源只在需要洩漏檢查時讀取；無法辨識時失敗，不略過檢查。 */
  names(): Names { return this.known ??= challengeNames(this.root); }
  /** 其他檔案的結構問題。`except` 是正在處理的紀錄，它自己可能還不完整。 */
  broken(except?: string): Problem[] { return [...this.signals.problems, ...this.records.problems.filter(p => except === undefined || p.at?.split('#')[0] !== except)]; }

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
    const testsReduced: string[] = [];
    let rewriteCandidate: string | undefined;
    if (record.level === 'C') for (const change of own) {
      const { path } = change, before = path.startsWith('tests/') ? tree.get(path) : undefined;
      if (!before) continue;
      const now = change.kind === 'file' ? this.workspace.content(path) : undefined;
      const pilot = ruleForFile(this.policy, path)?.equivalentRewrite;
      if (pilot && change.executable !== (before.mode === '100755')) {
        testsReduced.push(path);
        continue;
      }
      if (now && keepsEveryLine(this.git.blob(before.oid), now)) continue;
      testsReduced.push(path);
      // 基準可能已含未提交的政策修改，不能讓工作區自行給這次改寫放行。
      if (pilot && own.length === 1 && now?.toString('utf8').trim()
        && this.committedPolicy(record.base!.commit)?.[0] === this.policyDigest
        && this.committedPolicy(this.head)?.[0] === this.policyDigest) rewriteCandidate = path;
    }
    return { acceptance: this.acceptance(), own: own.map(c => c.path), baselineChanged, testsReduced, rewriteCandidate };
  }

  /** `signals` 可換成候選帳本：轉移與它寫入的事件要一起判斷。 */
  facts(record: WorkRecord, signals: ReadonlyMap<string, Signal> = this.signals.valid): Facts {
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
      signals, committedEvents: new Map(record.signals.map(s => [s.id, this.committedEvents(s.id)])),
      committed, others: [...this.records.valid.values()].filter(other => other.id !== record.id)
    };
  }
}
