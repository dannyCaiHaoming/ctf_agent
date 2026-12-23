// 雜湊、檔案存在性與快取鎖。
// 下載、Maven 與 runtime 三條路徑共用，故放在它們之下。

import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DepPrefetchFailed } from './types.js';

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

export async function withCacheLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 2 * 3600 * 1000;
  for (;;) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: 'wx' });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const info = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: number; startedAt?: number };
        if (typeof info.startedAt !== 'number' || Date.now() - info.startedAt > 2 * 3600 * 1000) stale = true;
        else if (typeof info.pid === 'number' && info.pid > 0) {
          try { process.kill(info.pid, 0); } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') stale = true;
          }
        }
      } catch { stale = true; }
      if (stale) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new DepPrefetchFailed('cache_lock_timeout');
      await new Promise<void>(r => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}
