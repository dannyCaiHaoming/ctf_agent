/**
 * 唯讀 `skill` 工具：只讀 `skillRoot` 內某個 skill 的 `SKILL.md` 或 `references/*.md`，一律以 realpath 前綴檢查，
 * 拒絕路徑穿越與指向外部的 symlink。讀取前仍須控制面審批：`SKILL.md` 記為載入 skill，參考檔走 `read` 的路徑檢查。
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { isPlainObject } from './facts.js';
import { obj, opt, pattern, strLen } from './rules.js';
import { strictArguments } from './schemas.js';

export const SKILL_TOOL_NAME = 'skill';
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REFERENCE = /^references\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\.md$/;
/** 產品 skill 檔案都很小；超過上限代表內容不是預期資產，拒絕而不截斷。 */
export const MAX_SKILL_FILE_BYTES = 256 * 1024;

export const skillRule = obj({ name: pattern(SKILL_NAME, 'must be a skill name'), file: opt(strLen(1, 4096)) });
export interface SkillTarget { name: string; file: string; dir: string; path: string }

const within = (parent: string, target: string) => target.startsWith(parent + sep);
/** 相對寫法只收 `SKILL.md` 或 `references/<name>.md`；絕對路徑必須指到這個 skill 目錄的同一組檔案。 */
const relativeFile = (dirs: readonly string[], file: string | undefined): string | undefined => {
  if (file === undefined) return 'SKILL.md';
  const candidates = isAbsolute(file) ? dirs.map(dir => relative(dir, file).split(sep).join('/')) : [file];
  return candidates.find(candidate => candidate === 'SKILL.md' || REFERENCE.test(candidate));
};

/** 解析到實際檔案；任何不合規（含不存在）都回同一個固定拒絕，不回顯輸入。 */
export async function resolveSkillFile(skillRoot: string, args: { name: string; file?: string }): Promise<SkillTarget> {
  const denied = () => new Error('denied: skill path');
  if (!SKILL_NAME.test(args.name)) throw denied();
  try {
    const root = await realpath(skillRoot);
    const dir = await realpath(join(root, args.name));
    if (!within(root, dir)) throw denied();
    const file = relativeFile([dir, join(root, args.name), join(skillRoot, args.name)], args.file);
    if (!file) throw denied();
    const path = await realpath(join(dir, file));
    const info = await stat(path);
    if (!within(dir, path) || !info.isFile() || info.size > MAX_SKILL_FILE_BYTES) throw denied();
    return { name: args.name, file, dir, path };
  } catch { throw denied(); }
}

/** 審批用的原生工具與參數：載入 skill 記為 `skill`，讀參考檔沿用 `read` 的宿主路徑檢查與知識訊號。 */
export const skillApproval = (target: SkillTarget) => target.file === 'SKILL.md'
  ? { tool: 'skill', args: { name: target.name } }
  : { tool: 'read', args: { filePath: target.path } };

/** 過程記錄用的同一分類，只看參數字面（`tool_execution_start` 早於審批與路徑解析）。 */
export const skillProcessView = (skillRoot: string, args: unknown): { tool: string; input: unknown } => {
  if (!isPlainObject(args) || typeof args.name !== 'string') return { tool: SKILL_TOOL_NAME, input: args };
  const file = typeof args.file === 'string' ? args.file : undefined;
  if (file === undefined || file === 'SKILL.md' || file.endsWith('/SKILL.md')) return { tool: 'skill', input: { name: args.name } };
  return { tool: 'read', input: { filePath: isAbsolute(file) ? file : join(skillRoot, args.name, file) } };
};

const listReferences = async (dir: string): Promise<string[]> => {
  const names = await readdir(join(dir, 'references')).catch(() => [] as string[]);
  const listed: string[] = [];
  for (const name of names.filter(n => REFERENCE.test(`references/${n}`)).sort()) {
    const path = join(dir, 'references', name);
    const real = await realpath(path).catch(() => undefined);
    if (real && within(dir, real) && (await stat(real)).isFile()) listed.push(path);
  }
  return listed;
};

export async function renderSkill(target: SkillTarget): Promise<string> {
  const content = await readFile(target.path, 'utf8');
  const lines = [`<skill_content name="${target.name}" file="${target.file}">`, content, '</skill_content>'];
  if (target.file === 'SKILL.md') {
    const references = await listReferences(target.dir);
    lines.push(`Base directory for this skill: ${target.dir}`, ...(references.length ? ['<skill_files>', ...references, '</skill_files>'] : []));
  }
  return lines.join('\n');
}

export const skillToolDefinition = (execute: ToolDefinition['execute']): ToolDefinition => ({
  name: SKILL_TOOL_NAME,
  label: SKILL_TOOL_NAME,
  description: 'Load a product skill (read-only). Omit file to get SKILL.md and the list of its reference files; pass file (references/<name>.md or a listed path) to read one of them.',
  parameters: skillRule.schema,
  prepareArguments: strictArguments(skillRule),
  execute
});
