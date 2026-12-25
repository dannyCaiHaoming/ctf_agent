// 寫入工作包紀錄的唯一地方（V31 §2.4）：鎖、交易描述、改名與中斷恢復。其他模組都不寫檔。
// 一次操作可能改寫數個帳本與一份紀錄，檔案系統不能同時改名；所以先發布完整的交易描述，再逐一改名。
// 防的是意外（中斷、同時編輯、換掉的目錄），不宣稱抵抗同一使用者刻意替換目錄：Node 沒有相對於目錄描述元的開檔介面。
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readRegular, sha256, WORK_DIR } from './digest.js';
import { DevloopError } from './git.js';
import { wpId } from './record.js';

const LOCAL = '.devloop', JOURNAL = `${LOCAL}/transaction.json`, ORPHAN = /^tx-[0-9a-f]{16}$/;
export const RECORD_LOCK = `${LOCAL}/record.lock`, VERIFY_LOCK = `${LOCAL}/verify.lock`;

/** 只供中斷測試使用：在每個步驟之前或之後呼叫，測試在其中結束程序。 */
export type Probe = (point: string) => void;

// ---------- 路徑 ----------

interface Seen { path: string; dev: number; ino: number }
/** 由倉庫根起逐層確認是一般目錄，並記下身分；任一層是連結就拒絕。 */
function layers(root: string, dir: string): Seen[] {
  const parts = dir.split('/');
  return ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))].map(path => {
    const stat = lstatSync(join(root, path));
    // 根目錄由呼叫端給定，允許它本身經由連結到達。
    if (path !== '' && !stat.isDirectory()) throw new DevloopError(stat.isSymbolicLink() ? 'file_symlink' : 'file_special', path);
    return { path, dev: stat.dev, ino: stat.ino };
  });
}
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
function unchanged(root: string, seen: readonly Seen[]): void {
  for (const { path, dev, ino } of seen) {
    let now;
    try { now = lstatSync(join(root, path)); } catch { throw new DevloopError('path_changed', path); }
    if (now.dev !== dev || now.ino !== ino) throw new DevloopError('path_changed', path);
  }
}
function local(root: string, dir = LOCAL): Seen[] {
  let path = '';
  for (const part of dir.split('/')) {
    path = path ? `${path}/${part}` : part;
    try { mkdirSync(join(root, path), { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new DevloopError('file_unreadable', path); }
  }
  return layers(root, dir);
}
/** 獨占建立；已存在時回 undefined。不跟隨連結，權限只給擁有者。 */
function create(root: string, path: string): number | undefined {
  try { return openSync(join(root, path), constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw new DevloopError('file_unwritable', path);
  }
}
function writeAll(fd: number, data: Buffer): void { for (let done = 0; done < data.length;) done += writeSync(fd, data, done); }
function writeNew(root: string, path: string, data: Buffer): void {
  const fd = create(root, path);
  if (fd === undefined) throw new DevloopError('file_unwritable', path);
  try { writeAll(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}
function syncDir(root: string, dir: string): void { const fd = openSync(join(root, dir), constants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); } }
const digestAt = (root: string, path: string): string | null => { const file = readRegular(root, path); return file ? sha256(file.content) : null; };

// ---------- 鎖 ----------

export interface Lock { path: string; token: string; fd: number }
/** 已被占用時回 undefined。不判斷持有者是否存活，也不清除別人的鎖。 */
export function lock(root: string, path: string): Lock | undefined {
  local(root);
  const fd = create(root, path);
  if (fd === undefined) return undefined;
  const token = randomBytes(16).toString('hex');
  writeAll(fd, Buffer.from(`${JSON.stringify({ token, pid: process.pid })}\n`));
  return { path, token, fd };
}
/** 附加在鎖檔第二行起，供主控在強制終止後判斷哪個程序群組可能仍在執行。 */
export const note = (held: Lock, value: Record<string, number>): void => writeAll(held.fd, Buffer.from(`${JSON.stringify(value)}\n`));
export function holds(root: string, held: Lock): boolean {
  try { return (JSON.parse(readRegular(root, held.path)!.content.toString('utf8').split('\n')[0]!) as { token?: unknown }).token === held.token; } catch { return false; }
}
/** 只刪除仍屬於自己的鎖：主控可能已手動清除，並由另一個程序重新取得。 */
export function unlock(root: string, held: Lock): void {
  closeSync(held.fd);
  if (holds(root, held)) unlinkSync(join(root, held.path));
}

// ---------- 交易 ----------

const TARGET = new RegExp(`^${WORK_DIR}/(?:WP-\\d{8}-\\d{2}|signals/SIG-[a-z0-9]+(?:-[a-z0-9]+)*)\\.json$`), digest = z.string().regex(/^[0-9a-f]{64}$/);
const Journal = z.object({
  schema: z.literal(1), id: z.string().regex(/^[0-9a-f]{16}$/), kind: z.string().regex(/^[a-z]+$/), workPackage: wpId,
  targets: z.array(z.object({ path: z.string().regex(TARGET), before: digest.nullable(), after: digest, temp: z.string().regex(/^\d+\.json$/) }).strict()).min(1)
}).strict();
type Journal = z.infer<typeof Journal>;
export type Pending = { state: 'none' } | { state: 'invalid' } | { state: 'incomplete'; journal: Journal };

/** 改名是原子操作，所以交易描述不是不存在，就是完整；其他情形都是外部改動或磁碟錯誤，不猜測。 */
export function pendingTransaction(root: string): Pending {
  let content: Buffer | undefined;
  try { content = readRegular(root, JOURNAL)?.content; } catch { return { state: 'invalid' }; }
  if (content === undefined) return { state: 'none' };
  try {
    const parsed = Journal.safeParse(JSON.parse(content.toString('utf8')));
    return parsed.success ? { state: 'incomplete', journal: parsed.data } : { state: 'invalid' };
  } catch { return { state: 'invalid' }; }
}
const listLocal = (root: string): string[] => { try { return readdirSync(join(root, LOCAL)); } catch { return []; } };
/** 沒有對應交易描述的暫存目錄：發布之前或收尾時中斷所留下，不影響其他命令。 */
export function orphans(root: string): string[] {
  const pending = pendingTransaction(root), active = pending.state === 'incomplete' ? `tx-${pending.journal.id}` : undefined;
  // 描述損壞時不知道哪個目錄屬於它，全部保留給人工處理。
  return pending.state === 'invalid' ? [] : listLocal(root).filter(name => ORPHAN.test(name) && name !== active).map(name => `${LOCAL}/${name}`);
}
export const heldLocks = (root: string): string[] => [RECORD_LOCK, VERIFY_LOCK].filter(path => listLocal(root).includes(path.slice(LOCAL.length + 1)));

function removeTemp(root: string, dir: string): void {
  try {
    if (!lstatSync(join(root, dir)).isDirectory()) return;
    // 只刪除自己會建立的檔案；有其他內容時 rmdir 會失敗，目錄留給人工檢查。
    for (const name of readdirSync(join(root, dir))) if (/^(?:\d+|transaction)\.json$/.test(name)) unlinkSync(join(root, dir, name));
    rmdirSync(join(root, dir));
  } catch { /* 留下的暫存目錄由 status 列出 */ }
}

export interface Write { path: string; before: string | null; content: string }

/** 改名前再核對一次：暫存檔確實是描述中的內容，目標仍是原版本，父目錄沒有被換掉。 */
function replace(root: string, tx: string, target: Journal['targets'][number], seen: readonly Seen[]): void {
  unchanged(root, seen);
  if (digestAt(root, target.path) !== target.before) throw new DevloopError('record_changed_on_disk', target.path);
  const temp = `${tx}/${target.temp}`, fd = openSync(join(root, temp), constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fchmodSync(fd, 0o644); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(join(root, temp), join(root, target.path));
}
function finish(root: string, tx: string, targets: Journal['targets'], probe: Probe): void {
  for (const dir of new Set(targets.map(target => parentOf(target.path)))) syncDir(root, dir);
  probe('finish');
  unlinkSync(join(root, JOURNAL));
  syncDir(root, LOCAL);
  probe('cleanup');
  removeTemp(root, tx);
}

/**
 * 以一筆交易寫入全部檔案。呼叫端須持有 `record.lock`，並在持鎖期間讀取 `before`。
 * 第一個目標改名之前的任何失敗都完全撤回；之後才失敗時保留描述，由 `recover` 處理。
 */
export function commit(root: string, input: { kind: string; workPackage: string; writes: readonly Write[] }, probe: Probe = () => {}): void {
  const id = randomBytes(8).toString('hex'), tx = `${LOCAL}/tx-${id}`, seen = [...local(root), ...input.writes.flatMap(write => layers(root, parentOf(write.path)))];
  // 改名不能跨檔案系統；`work/` 與 `signals/` 可能各自是掛載點，所以逐一核對。
  const device = seen.find(layer => layer.path === LOCAL)!.dev, elsewhere = input.writes.find(write => seen.find(layer => layer.path === parentOf(write.path))!.dev !== device);
  if (elsewhere) throw new DevloopError('work_filesystem', parentOf(elsewhere.path));
  const journal: Journal = { schema: 1, id, kind: input.kind, workPackage: input.workPackage, targets: input.writes.map(({ path, before, content }, i) => ({ path, before, after: sha256(content), temp: `${i}.json` })) };
  let published = false, renamed = 0;
  try {
    mkdirSync(join(root, tx), { mode: 0o700 });
    input.writes.forEach((write, i) => { probe(`temp:${i}`); writeNew(root, `${tx}/${i}.json`, Buffer.from(write.content)); });
    probe('journal');
    writeNew(root, `${tx}/transaction.json`, Buffer.from(JSON.stringify(Journal.parse(journal))));
    syncDir(root, tx);
    unchanged(root, seen);
    for (const { path, before } of journal.targets) if (digestAt(root, path) !== before) throw new DevloopError('record_changed_on_disk', path);
    probe('publish');
    renameSync(join(root, tx, 'transaction.json'), join(root, JOURNAL));
    published = true;
    syncDir(root, LOCAL);
    probe('published');
    for (const target of journal.targets) { replace(root, tx, target, seen); renamed++; probe(`renamed:${renamed}`); }
  } catch (error) {
    if (renamed === 0) { if (published) unlinkSync(join(root, JOURNAL)); removeTemp(root, tx); }
    if (error instanceof DevloopError) throw error;
    throw new DevloopError('file_unwritable', WORK_DIR);
  }
  finish(root, tx, journal.targets, probe);
}

/** 明示的恢復；可以重複執行，自身中斷後仍依同一張表處理。任何一個目標無法判斷時，不改任何檔案。 */
export function recover(root: string, probe: Probe = () => {}): string[] {
  const pending = pendingTransaction(root), lines: string[] = [];
  if (pending.state === 'invalid') throw new DevloopError('transaction_invalid', JOURNAL);
  if (pending.state === 'incomplete') {
    const { journal } = pending, tx = `${LOCAL}/tx-${journal.id}`;
    const seen = [...local(root), ...journal.targets.flatMap(target => layers(root, parentOf(target.path)))];
    const rest = journal.targets.filter(target => {
      const now = digestAt(root, target.path);
      if (now === target.after) return false;
      let temp: string | null = null;
      try { temp = digestAt(root, `${tx}/${target.temp}`); } catch { /* 不是一般檔案，等於內容不符 */ }
      if (now !== target.before || temp !== target.after) throw new DevloopError('transaction_conflict', target.path);
      return true;
    });
    rest.forEach((target, i) => { replace(root, tx, target, seen); probe(`renamed:${i + 1}`); });
    finish(root, tx, journal.targets, probe);
    lines.push(`recovered: ${journal.workPackage} ${journal.kind}`);
  }
  for (const dir of orphans(root)) { removeTemp(root, dir); if (!existsSync(join(root, dir))) lines.push(`removed: ${dir}`); }
  return lines.length > 0 ? lines : ['nothing_to_recover'];
}

// ---------- 日誌 ----------

export interface Log { path: string; write(data: Buffer | string): void; close(): void }
/** 每次驗收一個新檔。檔名含隨機值：以驗收筆數命名時，沒有寫入紀錄的失敗會被下一次覆寫。 */
export function openLog(root: string, id: string, stamp: string): Log {
  local(root, `${LOCAL}/${id}`);
  const path = `${LOCAL}/${id}/verify-${stamp.replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}.log`, fd = create(root, path);
  if (fd === undefined) throw new DevloopError('file_unwritable', path);
  return { path, write: data => writeAll(fd, Buffer.from(data)), close: () => closeSync(fd) };
}
