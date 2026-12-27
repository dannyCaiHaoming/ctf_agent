import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const INDEX_HEAD_CHARS = 72;
/** UTF-8 bytes of the JSON-serialized `method_index` array (one per installed library); enforced by `formatMethodIndex`. */
export const METHOD_INDEX_MAX_BYTES = 6144;
/** Categories inferred from a Skill name prefix (`web-*` -> `web`); anything else without a frontmatter `category` is `general`. */
export const KNOWN_SKILL_CATEGORIES = ['web', 'reverse', 'pwn', 'crypto', 'misc', 'mobile', 'general'] as const;
/** Head length (characters) of a compact `method_index` line. */
export const COMPACT_HEAD_CHARS = 48;
/** 每個 Skill 的參考檔上限。舊引擎的 `skill` 工具只抽樣列出 10 個檔案時訂下；Pi 的 `skill` 工具會全部列出，上限保留以限制清單大小。 */
export const MAX_SKILL_REFERENCES = 10;
export const PRIOR_SKILL_NOTE = '上一輪同題同角色曾載入；是否重新載入由你判斷。';
/**
 * Fixed preamble for blocks that carry non-self-load-triggered files (dispatch or peer): the SKILL.md routing table and
 * shared rules were never presented by this session's own native `skill` load, so the body must not arrive bare.
 */
export const DISPATCH_DELIVERY_PREAMBLE =
  '宿主送達的參考檔正文（由 skill 載入〔本 session 或同題工作角色〕或派單閉集指名觸發）。所屬 Skill 的症狀路由表與共用執行守則在其 SKILL.md，用 skill({name}) 載入；remaining 的檔案用 skill({name, file}) 讀取：file 寫 references/<檔名>.md（或 <skill_files> 清單中的絕對路徑），remaining 列的 <skill>/<ref>.md 不可直接當 file。';

export interface InstalledSkill {
  name: string;
  description: string;
  sha256: string;
  references: string[];
  /** Reference basename -> authored one-line usage note (from each `references/*.md` frontmatter `description`). */
  referenceNotes: Record<string, string>;
  /** Frontmatter `category` (lower-cased) or the name-prefix category, else `general`. */
  category: string;
  line: string;
  /** `[<category>] <head> [refs: ...]` without per-reference usage notes; used when full lines exceed the index cap. */
  compactLine: string;
}

export interface PriorSkillsPayload {
  note: string;
  records: Array<{ name: string; version: string; source: 'product' }>;
}

export function parseFrontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

function indexHead(name: string, description: string, maxChars: number): string {
  const normalized = description.trim().replace(/\s+/g, ' ');
  const firstSentence = normalized.match(/^.*?(?:[。！？]|[.!?](?= |$)|$)/u)?.[0] ?? normalized;
  return Array.from(`${name} — ${firstSentence}`).slice(0, maxChars).join('');
}

/** Formats one compact `method_index` entry (first sentence capped, plus per-reference usage notes, `; `-separated). */
export function formatMethodIndexLine(name: string, description: string, references: readonly string[], notes?: Readonly<Record<string, string>>): string {
  const head = indexHead(name, description, INDEX_HEAD_CHARS);
  if (references.length === 0) return head;
  const refs = references.map(r => (notes?.[r] ? `${r} — ${notes[r]}` : r)).join('; ');
  return `${head} [refs: ${refs}]`;
}

/** Compact entry: `[<category>] <head(<=48 chars)> [refs: r1, r2]`, no per-reference usage notes. */
export function formatCompactMethodIndexLine(category: string, name: string, description: string, references: readonly string[]): string {
  const head = `[${category}] ${indexHead(name, description, COMPACT_HEAD_CHARS)}`;
  return references.length === 0 ? head : `${head} [refs: ${references.join(', ')}]`;
}

/** Frontmatter `category` (lower-cased, simple token) wins; otherwise a known `<category>-` name prefix; otherwise `general`. */
export function skillCategory(name: string, frontmatterCategory?: string): string {
  const declared = frontmatterCategory?.trim().toLowerCase();
  if (declared && /^[a-z][a-z0-9_-]{0,31}$/.test(declared)) return declared;
  const prefix = KNOWN_SKILL_CATEGORIES.find(c => c !== 'general' && name.toLowerCase().startsWith(`${c}-`));
  return prefix ?? 'general';
}

const jsonBytes = (lines: readonly string[]): number => Buffer.byteLength(JSON.stringify(lines), 'utf8');
const byCategoryName = (a: InstalledSkill, b: InstalledSkill): number => a.category.localeCompare(b.category) || a.name.localeCompare(b.name);

/**
 * Bounded `method_index`: the serialized array (`JSON.stringify`, UTF-8 bytes) never exceeds `maxBytes`.
 * Layer 1: every full line in installed order (no `expandedCategories`). Layer 2: `(category, name)` order, full lines for the expanded
 * categories and `general`, compact lines for the rest. Layer 3: compact lines for all. Layer 4: minimal `[<category>] <name> (N refs)`
 * lines, whole lines only, with a `... (+K more skills)` tail when it fits (earlier lines are dropped to make room for it, never the cap).
 */
export function formatMethodIndex(skills: readonly InstalledSkill[], options?: { maxBytes?: number; expandedCategories?: ReadonlySet<string> }): string[] {
  const maxBytes = options?.maxBytes ?? METHOD_INDEX_MAX_BYTES;
  if (skills.length === 0 || !(maxBytes >= 2)) return [];
  const expanded = options?.expandedCategories;
  if (!expanded) {
    const full = skills.map(s => s.line);
    if (jsonBytes(full) <= maxBytes) return full;
  }
  const sorted = [...skills].sort(byCategoryName);
  if (expanded) {
    const mixed = sorted.map(s => (expanded.has(s.category) || s.category === 'general' ? s.line : s.compactLine));
    if (jsonBytes(mixed) <= maxBytes) return mixed;
  }
  const compact = sorted.map(s => s.compactLine);
  if (jsonBytes(compact) <= maxBytes) return compact;
  const minimal = sorted.map(s => (s.references.length ? `[${s.category}] ${s.name} (${s.references.length} refs)` : `[${s.category}] ${s.name}`));
  const out: string[] = [];
  for (const line of minimal) {
    if (jsonBytes([...out, line]) > maxBytes) break;
    out.push(line);
  }
  if (out.length === minimal.length) return out;
  for (let n = out.length; n >= 0; n--) {
    const withTail = [...out.slice(0, n), `... (+${minimal.length - n} more skills)`];
    if (jsonBytes(withTail) <= maxBytes) return withTail;
  }
  return out;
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
    const referenceNotes = await loadReferenceNotes(join(skillDir, 'references'), references);
    const category = skillCategory(fields.name, fields.category);
    skills.push({
      name: fields.name,
      description: fields.description,
      sha256,
      references,
      referenceNotes,
      category,
      line: formatMethodIndexLine(fields.name, fields.description, references, referenceNotes),
      compactLine: formatCompactMethodIndexLine(category, fields.name, fields.description, references)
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

/** Reads the authored one-line usage note (`description` frontmatter) of each reference; unreadable or missing notes are skipped. */
async function loadReferenceNotes(refsDir: string, references: readonly string[]): Promise<Record<string, string>> {
  const notes: Record<string, string> = {};
  for (const base of references) {
    try {
      const fields = parseFrontmatter(await readFile(join(refsDir, `${base}.md`), 'utf8'));
      const note = fields?.description?.trim();
      if (note) notes[base] = note;
    } catch {
      // No note for this reference; the index falls back to the bare name.
    }
  }
  return notes;
}

/** Upper bound (UTF-8 bytes of file bodies) of one `skill_references` block. */
export const SKILL_REFERENCES_MAX_BYTES = 24 * 1024;

export interface SkillReferenceFile {
  file: string;
  bytes: number;
  content: string;
}

export interface SkillReferencesBlock {
  /** Present only when the block carries dispatch-triggered files: the SKILL.md rules were never presented by a load. */
  preamble?: string;
  files: Array<{ name: string; file: string; bytes: number; content: string }>;
  /** Read-path listing of whole files that did not fit the cap: `<skill>/<file>, ...`. */
  remaining?: string;
}

/** Reads the whole `references/*.md` bodies of one installed Skill (alphabetical, regular files only; empty files skipped). */
export async function loadSkillReferenceFiles(skillRoot: string, skill: Pick<InstalledSkill, 'name' | 'references'>): Promise<SkillReferenceFile[]> {
  const files: SkillReferenceFile[] = [];
  for (const base of skill.references) {
    const path = join(skillRoot, skill.name, 'references', `${base}.md`);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const content = await readFile(path, 'utf8');
      if (!content.trim()) continue;
      files.push({ file: `${base}.md`, bytes: Buffer.byteLength(content, 'utf8'), content });
    } catch {
      continue;
    }
  }
  return files;
}

/**
 * Strict closed-set match of a dispatch text against the reference basenames of installed Skills: `<base>` or `<base>.md`, not part of a
 * longer name (neighbours must not be `[A-Za-z0-9_-]`). No scoring, synonyms or disk access; unknown names are ignored. Returns the
 * matched basenames de-duplicated in order of first appearance in the text.
 */
export function matchDispatchReferenceNames(text: string, refNames: readonly string[]): string[] {
  if (!text) return [];
  const hits: Array<{ name: string; at: number }> = [];
  for (const name of new Set(refNames)) {
    if (!name) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.md)?(?![A-Za-z0-9_-])`);
    const at = re.exec(text)?.index;
    if (at !== undefined) hits.push({ name, at });
  }
  return hits.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name)).map(h => h.name);
}

export interface SkillReferenceGroup {
  name: string;
  /** Files to deliver, in delivery order (whole files, until the cap). */
  files: readonly SkillReferenceFile[];
  /** Files only listed in `remaining` (never delivered by this block), e.g. the unnamed rest of a targeted Skill. */
  listed?: readonly SkillReferenceFile[];
  /** True when `files` were chosen by a dispatch naming rather than the alphabetical fallback. */
  targeted?: boolean;
  /** `load` (default): this session loaded the Skill. `peer`: a same-challenge working-role session loaded it. `dispatch`: named-only delivery without any load. */
  trigger?: 'load' | 'dispatch' | 'peer';
}

export interface AssembledSkillReferences {
  block: SkillReferencesBlock;
  count: number;
  bytes: number;
  /** Whether any group was chosen by a dispatch naming. */
  targeted: boolean;
  /** Files actually carried in the block, each with its trigger, for delivery tracking and audit. */
  delivered: Array<{ name: string; file: string; trigger: 'load' | 'dispatch' | 'peer' }>;
}

/**
 * Assembles one bounded block from per-Skill file lists (already in delivery order): whole files only, in order, until the next
 * whole file would exceed the cap; everything after that point is listed (not truncated) so `skill({name, file})` stays the fallback.
 * A block carrying any non-`load`-triggered group (dispatch or peer) gets the fixed preamble.
 */
export function assembleSkillReferences(groups: readonly SkillReferenceGroup[], maxBytes = SKILL_REFERENCES_MAX_BYTES): AssembledSkillReferences | undefined {
  const files: SkillReferencesBlock['files'] = [];
  const remaining: string[] = [];
  let bytes = 0, full = false;
  for (const group of groups) {
    for (const f of group.files) {
      if (!full && bytes + f.bytes <= maxBytes) {
        files.push({ name: group.name, file: f.file, bytes: f.bytes, content: f.content });
        bytes += f.bytes;
      } else {
        full = true;
        remaining.push(`${group.name}/${f.file}`);
      }
    }
    for (const f of group.listed ?? []) remaining.push(`${group.name}/${f.file}`);
  }
  if (files.length === 0 && remaining.length === 0) return undefined;
  const byName = new Map(groups.map(g => [g.name, g.trigger ?? 'load'] as const));
  return {
    block: {
      ...(groups.some(g => g.trigger && g.trigger !== 'load') ? { preamble: DISPATCH_DELIVERY_PREAMBLE } : {}),
      files,
      ...(remaining.length ? { remaining: `remaining: ${remaining.join(', ')}` } : {})
    },
    count: files.length, bytes,
    targeted: groups.some(g => g.targeted === true),
    delivered: files.map(f => ({ name: f.name, file: f.file, trigger: byName.get(f.name) ?? 'load' }))
  };
}
