// 雜湊、路徑包含判斷與 git 查詢：啟動檢查共用的小工具。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);

/** realpath of the deepest existing ancestor plus the not-yet-existing tail. */
export async function resolveReal(path: string): Promise<string> {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  while (!existsSync(current)) { tail.unshift(basename(current)); current = dirname(current); }
  return join(await realpath(current), ...tail);
}

export function git(cwd: string, ...args: string[]): string | undefined {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; }
}


export async function nearest(path: string): Promise<string> {
  let current = path;
  while (!existsSync(current)) current = dirname(current);
  return current;
}
