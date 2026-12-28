import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { listSkills, parseFrontmatter, readSkill } from '../../apps/launcher/src/skills.js';
import { allFiles } from '../helpers/run.js';

const PRODUCT = resolve(import.meta.dirname, '../../product'), SKILLS = join(PRODUCT, 'skills');
const LOCAL_CHALLENGE_NAMES = [
  'EspressoCoffee', 'Fileury', 'MHGA', 'RustAction', 'Easy_Login', 'ezoj', 'throwback', 'mfw', 'seizurecipher', 'speed-web', 'wee1'
];
const FLAG = /\b(?:flag|ctf|picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf)\{[^}\r\n]{1,512}\}/i;

it('產品資產不含旗標樣式字串與本機題目名稱', () => {
  for (const path of allFiles(PRODUCT)) {
    const text = readFileSync(path, 'utf8');
    expect(FLAG.test(text), path).toBe(false);
    for (const name of LOCAL_CHALLENGE_NAMES) expect(new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`, 'i').test(text), `${path}: ${name}`).toBe(false);
  }
});

it('每個 Skill 與參考檔都讀得到，提到的產品工具都存在，路徑不能越界', async () => {
  const source = readFileSync(resolve(import.meta.dirname, '../../apps/launcher/src/tools.ts'), 'utf8'), known = new Set(source.match(/(?<=name: ')ctf_\w+/g));
  const skills = await listSkills(SKILLS);
  expect(skills.length).toBeGreaterThan(0);
  for (const skill of skills) for (const file of ['SKILL.md', ...skill.references]) {
    const text = await readSkill(SKILLS, skill.name, file);
    if (file === 'SKILL.md') expect(parseFrontmatter(text)?.fields.name).toBe(skill.name);
    for (const tool of text.match(/\bctf_[a-z_]+\b/g) ?? []) expect([...known].some(name => name === tool || name.startsWith(`${tool}_`)), `${skill.name}/${file}: ${tool}`).toBe(true);
    for (const [, reference] of text.matchAll(/`(references\/[\w.-]+\.md)`/g)) expect(skill.references, `${skill.name}/${file}`).toContain(reference);
  }
  for (const [name, file] of [['../agents', 'SKILL.md'], [skills[0]!.name, '../../AGENTS.md'], [skills[0]!.name, 'references/../../../AGENTS.md']]) await expect(readSkill(SKILLS, name!, file)).rejects.toThrow(/denied/);
});
