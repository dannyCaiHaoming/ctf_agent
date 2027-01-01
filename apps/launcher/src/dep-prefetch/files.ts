// 雜湊、檔案存在性、受限讀取、唯讀預熱來源與快取鎖。
// Cargo、下載、Maven 與 runtime 路徑共用，故放在它們之下。

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import { access, link, mkdir, open, readFile, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inside, resolveReal } from '../files.js';
import { DepPrefetchFailed, type ByteMeter, type DepPrefetchOptions } from './types.js';

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha1Hex(data: Uint8Array): string {
  return createHash('sha1').update(data).digest('hex');
}

export async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(buf);
    bytes += buf.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

export async function fileExists(path: string): Promise<boolean> {
  try { await access(path, fsConstants.R_OK); return true; } catch { return false; }
}

/**
 * 唯讀預熱來源的實際根目錄。不存在或不是目錄就當沒有（不代為建立）；與本次可寫目錄重疊時拒絕，
 * 否則寫入可寫目錄會改到來源。
 */
export async function openSeed(seedDir: string | undefined, writableDir: string): Promise<string | undefined> {
  if (!seedDir) return undefined;
  let root: string;
  try {
    root = await realpath(seedDir);
    if (!(await stat(root)).isDirectory()) return undefined;
  } catch { return undefined; }
  const writable = await resolveReal(writableDir);
  if (inside(root, writable) || inside(writable, root)) throw new DepPrefetchFailed('seed_overlap');
  return root;
}

/** 開啟來源內的一般檔案；路徑上有任何符號連結、越出根目錄或不是一般檔案都當作沒有。只讀，不建立任何東西。 */
export async function openSeedFile(root: string, relative: string): Promise<{ handle: FileHandle; size: number } | undefined> {
  const path = join(root, relative);
  if (!inside(path, root)) return undefined;
  let handle: FileHandle;
  try {
    // 根目錄已是實際路徑，所以任何中途的符號連結都會讓 realpath 不同。
    if (await realpath(path) !== path) return undefined;
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch { return undefined; }
  const info = await handle.stat().catch(() => undefined);
  if (!info?.isFile()) {
    await handle.close();
    return undefined;
  }
  return { handle, size: info.size };
}

/** 讀來源檔案最多 `maxBytes`；超過回 `too_large`（呼叫端必須拒絕，不可改走下載），沒有回 undefined。 */
export async function readSeed(root: string, relative: string, maxBytes: number): Promise<Buffer | 'too_large' | undefined> {
  const file = await openSeedFile(root, relative);
  if (!file) return undefined;
  try {
    if (file.size > maxBytes) return 'too_large';
    const chunks: Buffer[] = [], buffer = Buffer.alloc(64 * 1024);
    for (let total = 0; ;) {
      const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return Buffer.concat(chunks);
      total += bytesRead;
      if (total > maxBytes) return 'too_large';
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
  } finally { await file.handle.close(); }
}

/**
 * 呼叫 `fetch` 並把接受的內容計入本題額度。逐段計數的傳輸已計入的部分不重複；沒逐段回報的實作在回傳後補計。
 * 超過剩餘額度拋 `overReason`。
 */
export async function meteredFetch(
  fetch: NonNullable<DepPrefetchOptions['fetch']>, url: string, options: Omit<Parameters<NonNullable<DepPrefetchOptions['fetch']>>[1], 'accept'>,
  meter: ByteMeter, overReason: string
): Promise<Uint8Array> {
  let counted = 0;
  const accept = (bytes: number) => {
    if (!meter.take(bytes)) throw new DepPrefetchFailed(overReason);
    counted += bytes;
  };
  const data = await fetch(url, { ...options, accept });
  if (data.length > counted) accept(data.length - counted);
  return data;
}

/** 讀可寫快取中的檔案，先看大小再讀；不存在回 undefined。 */
export async function readCacheFile(path: string, maxBytes: number): Promise<Buffer | 'too_large' | undefined> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  if (info.size > maxBytes) return 'too_large';
  const data = await readFile(path).catch(() => undefined);
  return data && data.length > maxBytes ? 'too_large' : data;
}

const LOCK_STALE_MS = 2 * 3600 * 1000;
/** 鎖檔以硬連結建立、一出現就有完整內容；讀不懂的內容（外來或損壞）放這麼久才視為遺留。 */
const UNREADABLE_LOCK_GRACE_MS = 30_000;

async function isStaleLock(path: string, text: string): Promise<boolean> {
  let info: { pid?: number; startedAt?: number } | undefined;
  try { info = JSON.parse(text) as { pid?: number; startedAt?: number }; } catch { info = undefined; }
  if (typeof info?.startedAt !== 'number') {
    const written = await stat(path).then(s => s.mtimeMs, () => Date.now());
    return Date.now() - written > UNREADABLE_LOCK_GRACE_MS;
  }
  if (Date.now() - info.startedAt > LOCK_STALE_MS) return true;
  if (typeof info.pid === 'number' && info.pid > 0) {
    try { process.kill(info.pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  return false;
}

export async function withCacheLock<T>(lockPath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_STALE_MS;
  const owner = JSON.stringify({ pid: process.pid, startedAt: Date.now(), owner: randomUUID() });
  const temp = `${lockPath}.${randomUUID()}.tmp`;
  const read = () => readFile(lockPath, 'utf8').catch(() => undefined);
  await writeFile(temp, owner, { flag: 'wx' });
  try {
    for (;;) {
      if (signal?.aborted) throw new DepPrefetchFailed('cancelled');
      try { await link(temp, lockPath); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // 不支援硬連結的檔案系統退回排他建立。
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
          try { await writeFile(lockPath, owner, { flag: 'wx' }); break; }
          catch (writeError) { if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError; }
        } else if (code !== 'EEXIST') throw error;
      }
      const held = await read();
      // 只移除剛才判定為遺留的同一份內容；期間被別人重建的鎖不動。
      if (held !== undefined && await isStaleLock(lockPath, held) && await read() === held) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new DepPrefetchFailed('cache_lock_timeout');
      await new Promise<void>(r => setTimeout(r, held === undefined ? 10 : 500));
    }
  } finally { await rm(temp, { force: true }); }
  try {
    return await fn();
  } finally {
    // 只刪自己的鎖。
    if (await read() === owner) await rm(lockPath, { force: true });
  }
}
