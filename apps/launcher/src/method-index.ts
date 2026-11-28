import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const INDEX_HEAD_CHARS = 72;
export const METHOD_INDEX_MAX_BYTES = 1536;
/** OpenCode 1.19.3 native `skill` samples `<skill_files>` at 10 entries; keep every Skill at or below this cap. */
export const MAX_SKILL_REFERENCES = 10;
export const PRIOR_SKILL_NOTE = '上一輪同題同角色曾載入；是否重新載入由你判斷。';

export interface InstalledSkill {
  name: string;
  description: string;
  sha256: string;
  references: string[];
  line: string;
}

export interface PriorSkillsPayload {
  note: string;
  records: Array<{ name: string; version: string; source: 'product' }>;
}

function parseFrontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

/** Formats one compact `method_index` entry (first sentence capped, plus sorted reference basenames). */
export function formatMethodIndexLine(name: string, description: string, references: readonly string[]): string {
  const normalized = description.trim().replace(/\s+/g, ' ');
  const firstSentence = normalized.match(/^.*?(?:[。！？]|[.!?](?= |$)|$)/u)?.[0] ?? normalized;
  const head = Array.from(`${name} — ${firstSentence}`).slice(0, INDEX_HEAD_CHARS).join('');
  return references.length > 0 ? `${head} [refs: ${references.join(', ')}]` : head;
}

function isMissingOrNotDir(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Reads installed product skills and `references/*.md` basenames mechanically from `skillRoot`. */
export async function loadInstalledSkills(skillRoot: string): Promise<InstalledSkill[]> {
  let entries;
  try {
    entries = await readdir(skillRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissingOrNotDir(error)) return [];
    throw error;
  }

  const skills: InstalledSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const skillDir = join(skillRoot, entry.name);
    const skillFile = join(skillDir, 'SKILL.md');

    let skillStat;
    try {
      skillStat = await lstat(skillFile);
    } catch (error) {
      if (isMissingOrNotDir(error)) continue;
      throw error;
    }
    if (skillStat.isSymbolicLink() || !skillStat.isFile()) continue;

    const bytes = await readFile(skillFile);
    const fields = parseFrontmatter(bytes.toString('utf8'));
    if (!fields?.name || !fields.description || fields.name !== entry.name) continue;

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const references = await loadReferenceNames(join(skillDir, 'references'));
    skills.push({
      name: fields.name,
      description: fields.description,
      sha256,
      references,
      line: formatMethodIndexLine(fields.name, fields.description, references)
    });
  }
  return skills;
}

async function loadReferenceNames(refsDir: string): Promise<string[]> {
  let refsStat;
  try {
    refsStat = await lstat(refsDir);
  } catch (error) {
    if (isMissingOrNotDir(error)) return [];
    throw error;
  }
  if (refsStat.isSymbolicLink() || !refsStat.isDirectory()) return [];

  const files = await readdir(refsDir, { withFileTypes: true });
  return files
    .filter(e => !e.isSymbolicLink() && e.isFile() && e.name.endsWith('.md'))
    .map(e => e.name.slice(0, -3))
    .sort((a, b) => a.localeCompare(b));
}
