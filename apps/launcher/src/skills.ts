/** 產品 Skill 的索引與唯讀讀取。路徑一律以 realpath 前綴檢查，只能讀 `SKILL.md` 與 `references/*.md`。 */
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FILE = /^(?:SKILL\.md|references\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\.md)$/;
const MAX_BYTES = 256 * 1024;

export interface SkillEntry { name: string; description: string; references: string[]; /** 已讀取檔案的位元組數，供路由規則啟動時檢查大小上限。 */ fileBytes?: Record<string, number> }

export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return { fields, body: text.slice(match[0].length) };
}

export async function listSkills(root: string): Promise<SkillEntry[]> {
  if (!existsSync(root)) return [];
  const out: SkillEntry[] = [];
  for (const entry of (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const skillText = await readFile(join(root, entry.name, 'SKILL.md'), 'utf8');
    const fields = parseFrontmatter(skillText)?.fields;
    // 讀取時以目錄名稱定位，所以索引只收名稱與目錄一致的 Skill。
    if (fields?.name !== entry.name || !fields.description) throw new Error(`skill ${entry.name}: SKILL.md needs a description and a name equal to its directory`);
    const references = (await readdir(join(root, entry.name, 'references')).catch(() => [] as string[])).map(f => `references/${f}`).filter(f => FILE.test(f)).sort();
    const fileBytes: Record<string, number> = { 'SKILL.md': Buffer.byteLength(skillText) };
    for (const file of references) {
      const info = await stat(join(root, entry.name, file)).catch(() => undefined);
      if (info?.isFile()) fileBytes[file] = info.size;
    }
    out.push({ name: fields.name, description: fields.description, references, fileBytes });
  }
  return out;
}

export async function readSkill(root: string, name: string, file = 'SKILL.md'): Promise<string> {
  const denied = () => new Error('denied: skill path');
  if (!NAME.test(name) || !FILE.test(file)) throw denied();
  try {
    const base = await realpath(root), dir = await realpath(join(base, name)), path = await realpath(join(dir, file)), info = await stat(path);
    if (!dir.startsWith(base + sep) || !path.startsWith(dir + sep) || !info.isFile() || info.size > MAX_BYTES) throw denied();
    return await readFile(path, 'utf8');
  } catch { throw denied(); }
}

export const skillIndex = (skills: readonly SkillEntry[]): string => skills.map(s => `- ${s.name}：${s.description}${s.references.length ? `（參考檔：${s.references.join('、')}）` : ''}`).join('\n');
