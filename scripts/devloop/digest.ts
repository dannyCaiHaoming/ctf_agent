// 摘要、驗收輸入集合與改動歸屬（V29 §3.3–§3.5）。只讀檔；任何無法確定內容的檔案都使命令失敗，不略過。
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { DevloopError, type Git, type TreeEntry } from './git.js';
import type { BaseEntry } from './record.js';

/** 證據本身寫在這裡；若計入，寫下驗收結果就會使該次驗收失效。 */
export const WORK_DIR = 'docs/superpowers/work';
/** 歷史原始證據：依倉庫的讀取邊界不讀內容，只看路徑、檔案類型與可執行位元。 */
export const PATH_ONLY = 'docs/gates/**';
export const pathOnly = (path: string): boolean => path.startsWith(PATH_ONLY.slice(0, -2));
const RESULTS_TITLE = '實作與驗收結果';

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** 以鍵排序、無多餘空白的 JSON，使手寫紀錄的排版與鍵順序不影響摘要。 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
export const digestOf = (value: unknown): string => sha256(canonical(value));

// ---------- 規格 ----------

const STATUS_LINE = /^\**\s*(?:状态|狀態)（\d{4}-\d{2}-\d{2}）：/;

/** 每一行的標題級別（不是標題時為 0）與標題文字；程式碼區塊內的假標題不算。 */
function headings(lines: readonly string[]): Array<{ level: number; title: string }> {
  let fence: string | undefined;
  return lines.map((raw, index) => {
    const line = raw.replace(/\r$/, ''), none = { level: 0, title: '' };
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && mark[2]!.trim() === '') fence = undefined;
      return none;
    }
    if (mark && !(mark[1]![0] === '`' && mark[2]!.includes('`'))) { fence = mark[1]!; return none; }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) return { level: atx[1]!.length, title: atx[2] ?? '' };
    // 底線式標題也會結束上一節；漏認它，結果節之後的規則就不在摘要內。
    const under = /^ {0,3}(=+|-+)[ \t]*\r?$/.exec(lines[index + 1] ?? '');
    if (under && line.trim() !== '' && !/^ {0,3}(?:[>|]|[-*+] |\d+[.)] )/.test(line)) return { level: under[1]![0] === '=' ? 1 : 2, title: line.trim() };
    return none;
  });
}

/** 規格全文，去掉狀態行與「實作與驗收結果」一節：這兩處在驗收後才填寫，不應使先前的審計失效。 */
export function specDigest(content: string): string {
  const lines = content.split('\n'), marks = headings(lines);
  const status = lines.slice(0, 6).findIndex(line => STATUS_LINE.test(line));
  const starts = marks.flatMap((mark, index) => mark.level > 0 && mark.title.replace(/^\d+(?:\.\d+)*\.?[ \t]+/, '').trim() === RESULTS_TITLE ? [index] : []);
  if (starts.length > 1) throw new DevloopError('spec_results_duplicate');
  const start = starts[0] ?? lines.length;
  const next = marks.findIndex((mark, index) => index > start && mark.level > 0 && mark.level <= marks[start]!.level);
  const end = next < 0 ? lines.length : next;
  return sha256(lines.filter((_, index) => index !== status && (index < start || index >= end)).join('\n'));
}

// ---------- 讀檔 ----------

/** 先看大小再讀，而且至多多讀一個位元組：檔案可能在兩者之間變大，回報的大小不能單獨作準。 */
function limited(fd: number, size: number, limit: number, path: string): Buffer {
  if (size > limit) throw new DevloopError('input_too_large', path);
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  for (let n = -1; n !== 0 && length <= limit;) length += n = readSync(fd, buffer, length, limit + 1 - length, null);
  if (length > limit) throw new DevloopError('input_too_large', path);
  return buffer.subarray(0, length);
}

/**
 * 逐層確認不是符號連結後，讀取倉庫內的一般檔案。不存在回 undefined。
 * 連結會讓摘要或紀錄指向倉庫外、或日後可悄悄換掉的內容，所以一律拒絕而不跟隨。
 */
export function readRegular(root: string, path: string, options: { content: boolean; limit?: number } = { content: true }): { executable: boolean; content: Buffer } | undefined {
  const parts = path.split('/');
  try {
    for (let i = 1; i < parts.length; i++) {
      const parent = lstatSync(join(root, ...parts.slice(0, i)));
      if (parent.isSymbolicLink()) throw new DevloopError('file_symlink', path);
      if (!parent.isDirectory()) return undefined;
    }
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) throw new DevloopError('file_symlink', path);
    if (!stat.isFile()) throw new DevloopError('file_special', path);
    if (!options.content) return { executable: (stat.mode & 0o100) !== 0, content: Buffer.alloc(0) };
    // 檢查與開啟之間可能被換掉：開啟時再次拒絕連結與會阻塞的特殊檔案。
    const fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) throw new DevloopError('file_special', path);
      return { executable: (opened.mode & 0o100) !== 0, content: options.limit === undefined ? readFileSync(fd) : limited(fd, opened.size, options.limit, path) };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof DevloopError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new DevloopError('file_unreadable', path);
  }
}

/**
 * 讀取必須位於 `dir` 之內的檔案；實際路徑也要留在該目錄。`limit` 用於大小由使用者決定的輸入檔。
 * 路徑須在碰到檔案系統之前就確認：`dir/../x` 也以 `dir/` 開頭，先讀再查會讀到目錄外的檔案，並以錯誤碼透露它是否存在。
 * 開頭符合且等於正規化結果的路徑不含 `..`、`.`、重複或開頭的斜線；結尾斜線、反斜線與 NUL 不受正規化影響，另外拒絕。
 */
export function readInside(root: string, dir: string, path: string, limit?: number): Buffer {
  if (!path.startsWith(`${dir}/`) || posix.normalize(path) !== path || path.endsWith('/') || /[\\\0]/.test(path)) throw new DevloopError('path_outside', dir);
  const file = readRegular(root, path, { content: true, ...(limit === undefined ? {} : { limit }) });
  if (!file) throw new DevloopError('file_missing', path);
  if (!realpathSync(join(root, path)).startsWith(join(realpathSync(root), ...dir.split('/')) + sep)) throw new DevloopError('path_outside', dir);
  return file.content;
}

/** `name` 相對於工作包目錄；空字串表示目錄本身。`content` 為 undefined 表示不是可安全讀取的一般檔案。 */
export interface WorkFile { name: string; content: Buffer | undefined }
/**
 * 工作包目錄下的每個項目，供洩漏檢查使用。逐層 `lstat`，連結與特殊檔案只回報、不進入也不讀取：
 * 跟隨連結會把倉庫外的檔名與內容帶進測試輸出。無法判斷的項目一律列出，不略過。
 */
export function workFiles(root: string): WorkFile[] {
  const kindOf = (path: string) => { try { const stat = lstatSync(join(root, path)); return stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'other'; } };
  const out: WorkFile[] = [], refuse = (name: string) => { out.push({ name, content: undefined }); };
  const walk = (name: string) => {
    let children: string[];
    try { children = readdirSync(join(root, WORK_DIR, name)); } catch { return refuse(name); }
    for (const child of children) {
      const path = name ? `${name}/${child}` : child, kind = kindOf(`${WORK_DIR}/${path}`);
      if (kind === 'directory') { walk(path); continue; }
      if (kind !== 'file') { refuse(path); continue; }
      try { out.push({ name: path, content: readRegular(root, `${WORK_DIR}/${path}`)?.content }); } catch { refuse(path); }
    }
  };
  const parts = WORK_DIR.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const kind = kindOf(parts.slice(0, i).join('/'));
    if (kind === 'missing') return [];
    if (kind !== 'directory') return [{ name: '', content: undefined }];
  }
  walk('');
  return out.sort((a, b) => a.name < b.name ? -1 : 1);
}

// ---------- 驗收輸入集合與改動 ----------

const inWork = (path: string) => path.startsWith(`${WORK_DIR}/`);

/** 某個檔案在某個時間點的樣子。`listed` 只有路徑進入驗收摘要；可執行位元仍供改動判斷使用。 */
type Content = { kind: 'file'; executable: boolean; oid: string } | { kind: 'listed'; executable: boolean };
export type AcceptanceEntry = readonly [path: string, kind: 'file', executable: boolean, oid: string] | readonly [path: string, kind: 'listed'];
/**
 * 只含目前存在的檔案，只看路徑、可執行位元與內容，不看是否追蹤或 HEAD，所以把同樣內容提交後仍相同。
 * 刪除不另記一筆：提交之後沒有任何來源還知道那個路徑，補記就會使摘要在提交時改變。路徑消失本身已使摘要不同。
 */
export const acceptanceDigest = (entries: readonly AcceptanceEntry[]): string => digestOf([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const acceptanceOf = (files: Iterable<readonly [path: string, content: Content]>): string =>
  acceptanceDigest([...files].map(([path, c]): AcceptanceEntry => c.kind === 'file' ? [path, 'file', c.executable, c.oid] : [path, 'listed']));

export type Change = BaseEntry;

/** 提交中的檔案，套用與工作區相同的集合規則。物件編號取自 `ls-tree`，不讀內容。 */
function committedFiles(tree: ReadonlyMap<string, TreeEntry>): Map<string, Content> {
  const out = new Map<string, Content>();
  for (const [path, { mode, oid }] of tree) {
    if (mode !== '100644' && mode !== '100755') throw new DevloopError('tree_unsupported', path);
    if (!inWork(path)) out.set(path, pathOnly(path) ? { kind: 'listed', executable: mode === '100755' } : { kind: 'file', executable: mode === '100755', oid });
  }
  return out;
}

/** 目前工作區的內容。每個檔案在一次命令內只看一次，讓各項摘要描述同一份內容。 */
export class Workspace {
  private readonly cache = new Map<string, Content | undefined>();
  private listed?: string[];
  private index?: Set<string>;
  constructor(private readonly root: string, private readonly git: Git) {}

  private files(): string[] { return this.listed ??= this.git.files().filter(path => !inWork(path)); }
  private look(path: string): Content | undefined {
    if (!this.cache.has(path)) this.cache.set(path, pathOnly(path) ? this.name(path) : this.read(path));
    return this.cache.get(path);
  }
  private name(path: string): Content | undefined {
    const file = readRegular(this.root, path, { content: false });
    return file && { kind: 'listed', executable: file.executable };
  }
  private read(path: string): Content | undefined {
    const file = this.open(path);
    return file && { kind: 'file', executable: file.executable, oid: createHash('sha1').update(`blob ${file.content.length}\0`).update(file.content).digest('hex') };
  }
  /** 唯一讀取內容的地方。呼叫端應已先分流；這裡再擋一次，日後新增的呼叫端漏掉時會失敗而不是讀到。 */
  private open(path: string) {
    if (pathOnly(path)) throw new DevloopError('path_only', path);
    return readRegular(this.root, path);
  }

  acceptance(): string {
    return acceptanceOf(this.files().flatMap(path => { const now = this.look(path); return now ? [[path, now] as const] : []; }));
  }

  /** 相對某個提交已改動的每一個檔案。以實際位元組計算物件編號，不依賴索引或 diff；只計路徑的檔案不比較內容。 */
  changes(tree: ReadonlyMap<string, TreeEntry>): Change[] {
    const tracked = this.index ??= this.git.tracked(), present = new Set(this.files()), committed = committedFiles(tree), out: Change[] = [];
    for (const path of [...new Set([...committed.keys(), ...present])].sort()) {
      const before = committed.get(path), now = present.has(path) ? this.look(path) : undefined;
      if (canonical(before) === canonical(now)) continue;
      const kind = now?.kind ?? 'deleted';
      out.push({ path, tracked: tracked.has(path), kind, executable: now?.executable ?? false, oid: now?.kind === 'file' ? now.oid : null });
    }
    return out;
  }

  /** 目前內容；不存在回 undefined。 */
  content(path: string): Buffer | undefined { return this.open(path)?.content; }
}

/**
 * 由提交重算驗收摘要。驗收當時的工作區可能含有別人尚未提交的改動，所以要疊上 `base.entries` 才能重現。
 * 疊上之前先核對：提交中該路徑必須是原本的內容（別人沒提交）或基準記錄的內容（別人原樣提交）。
 * 直接覆寫會蓋掉提交中未經驗收的第三種內容，使摘要看似相符。
 */
export function landedAcceptance(landed: ReadonlyMap<string, TreeEntry>, base: ReadonlyMap<string, TreeEntry>, entries: readonly BaseEntry[]): { digest: string } | { conflict: string } {
  const files = committedFiles(landed), before = committedFiles(base);
  // 只計路徑的檔案不比較可執行位元：它不在驗收摘要內。
  const same = (a: Content | undefined, b: Content | undefined) => a?.kind === b?.kind && (a?.kind !== 'file' || canonical(a) === canonical(b));
  for (const { path, kind, executable, oid } of entries) {
    const recorded: Content | undefined = kind === 'deleted' ? undefined : kind === 'listed' ? { kind, executable } : { kind, executable, oid: oid! };
    if (!same(files.get(path), before.get(path)) && !same(files.get(path), recorded)) return { conflict: path };
    if (recorded) files.set(path, recorded); else files.delete(path);
  }
  return { digest: acceptanceOf(files) };
}

/** 把目前的改動分成本工作包的，與基準中已有、但內容又變了因而無法歸屬的。是否追蹤不計：暫存別人的檔案不改變內容。 */
export function attribute(base: readonly BaseEntry[], current: readonly Change[]): { own: Change[]; baselineChanged: string[] } {
  const same = (a: Change, b: Change) => a.kind === b.kind && a.executable === b.executable && a.oid === b.oid;
  const now = new Map(current.map(change => [change.path, change])), known = new Set(base.map(entry => entry.path));
  return {
    own: current.filter(change => !known.has(change.path)),
    baselineChanged: base.filter(entry => { const change = now.get(entry.path); return !change || !same(entry, change); }).map(entry => entry.path)
  };
}

/** 基準的每一行都依原順序留在新內容中。以位元組對應的 latin1 比較，二進位檔與無效編碼也不會誤判相同。 */
export function keepsEveryLine(before: Buffer, after: Buffer): boolean {
  const lines = (data: Buffer) => { const all = data.toString('latin1').split('\n'); if (all.at(-1) === '') all.pop(); return all; };
  const old = lines(before);
  let next = 0;
  for (const line of lines(after)) if (next < old.length && line === old[next]) next++;
  return next === old.length;
}
