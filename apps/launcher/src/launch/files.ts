// 雜湊、路徑包含判斷、git 查詢與產品資產列舉：啟動流程各段共用的檔案系統工具。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { Blocked } from '../blocked.js';
import { parseFrontmatter } from '../method-index.js';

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

export async function listFiles(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Blocked(`product asset contains a symbolic link: ${path}`);
    if (entry.isDirectory()) out.push(...await listFiles(path)); else out.push(path);
  }
  return out;
}

/** Whitelisted assets of one layer: AGENTS.md, agents/*.md and skills/<name>/**. Targets are relative to the config directory. */
export async function collectLayer(layer: string): Promise<Array<{ source: string; target: string }>> {
  const items: Array<{ source: string; target: string }> = [];
  for (const forbidden of ['plugin', 'plugins', 'tool', 'tools', 'command', 'commands']) {
    if (existsSync(join(layer, forbidden))) throw new Blocked(`product layer must not contain ${forbidden}/`);
  }
  if (existsSync(join(layer, 'AGENTS.md'))) items.push({ source: join(layer, 'AGENTS.md'), target: 'AGENTS.md' });
  const agents = join(layer, 'agents');
  if (existsSync(agents)) {
    for (const name of (await readdir(agents)).filter(n => n.endsWith('.md')).sort()) {
      const fields = parseFrontmatter(await readFile(join(agents, name), 'utf8'));
      if (!fields?.description || !fields.mode) throw new Blocked(`agent ${name} needs description and mode frontmatter`);
      items.push({ source: join(agents, name), target: `agents/${name}` });
    }
  }
  const skills = join(layer, 'skills');
  if (existsSync(skills)) {
    for (const entry of (await readdir(skills, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const skillFile = join(skills, entry.name, 'SKILL.md');
      const fields = existsSync(skillFile) ? parseFrontmatter(await readFile(skillFile, 'utf8')) : undefined;
      if (!fields?.name || !fields.description) throw new Blocked(`skill ${entry.name} lacks name/description frontmatter`);
      if (fields.name !== entry.name) throw new Blocked(`skill ${entry.name} frontmatter name "${fields.name}" does not match its directory`);
      for (const file of await listFiles(join(skills, entry.name))) {
        items.push({ source: file, target: join('skills', entry.name, file.slice(join(skills, entry.name).length + 1)) });
      }
    }
  }
  return items;
}


export async function nearest(path: string): Promise<string> {
  let current = path;
  while (!existsSync(current)) current = dirname(current);
  return current;
}
