/**
 * 以真實 product/skills 與 fixtures/skill-routing-cases.json 驗證 Skill 路由規則。
 * 每回合最多 drain 一份 reference；比對 expectedRefs 全中、forbiddenRefs 全不中且無多餘注入。
 * 任一失敗回傳 exit code 1。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSkills, readSkill } from '../apps/launcher/src/skills.js';
import {
  extractScanObservations, MAX_SKILL_REFERENCE_BYTES, readRouteReference, SkillRouter,
  validateSkillRouteRules, type ScanObservation, type ToolScanRecord
} from '../apps/launcher/src/skill-routing.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const PRODUCT = join(ROOT, 'product');
const SKILLS = join(PRODUCT, 'skills');
const FIXTURE = join(ROOT, 'fixtures', 'skill-routing-cases.json');

interface FixtureCase {
  id: string;
  description?: string;
  observations?: ScanObservation[];
  scanRecords?: ToolScanRecord[];
  writtenPaths?: string[];
  expectedRefs: string[];
  forbiddenRefs: string[];
}

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { version: number; cases: FixtureCase[] };
const skills = await listSkills(SKILLS);
const sizes = new Map<string, number>();
for (const skill of skills) for (const file of ['SKILL.md', ...skill.references]) {
  sizes.set(`${skill.name}/${file}`, Buffer.byteLength(await readSkill(SKILLS, skill.name, file)));
}
try { validateSkillRouteRules(skills, sizes); }
catch (error) {
  console.error(`FAIL rules: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const knownRefs = new Set(skills.flatMap(skill => skill.references.map(file => `${skill.name}/${file}`)));
for (const testCase of fixture.cases) for (const ref of [...testCase.expectedRefs, ...testCase.forbiddenRefs]) {
  if (!knownRefs.has(ref)) {
    console.error(`FAIL ${testCase.id}: unknown fixture ref ${ref}`);
    process.exit(1);
  }
}

let failed = 0;
for (const testCase of fixture.cases) {
  const errors: string[] = [];
  const observations = testCase.scanRecords
    ? extractScanObservations(testCase.scanRecords, new Set(testCase.writtenPaths ?? []))
    : (testCase.observations ?? []);
  const router = new SkillRouter(new Set());
  router.observe(observations);
  const hits: string[] = [];
  const hitBytes: number[] = [];
  for (let turn = 0; turn < 10; turn++) {
    const match = router.drainPending();
    if (!match) break;
    const read = await readRouteReference(SKILLS, match);
    if (!read.ok) {
      errors.push(`read ${match.key}: ${read.reason}`);
      break;
    }
    if (read.bytes > MAX_SKILL_REFERENCE_BYTES) errors.push(`${match.key} exceeds ${MAX_SKILL_REFERENCE_BYTES} bytes`);
    router.markInjected(match.key, read.bytes, `fixture-turn-${turn + 1}`);
    hits.push(match.key);
    hitBytes.push(read.bytes);
  }
  const expected = new Set(testCase.expectedRefs), forbidden = new Set(testCase.forbiddenRefs);
  const hitSet = new Set(hits);
  for (const ref of expected) if (!hitSet.has(ref)) errors.push(`missing ${ref}`);
  for (const ref of hits) if (!expected.has(ref)) errors.push(`extra ${ref}`);
  for (const ref of hits) if (forbidden.has(ref)) errors.push(`forbidden ${ref}`);
  const status = errors.length ? 'FAIL' : 'PASS';
  if (errors.length) failed++;
  const bytesText = hitBytes.length ? hitBytes.join(',') : '-';
  console.log(`${status} ${testCase.id} hits=[${hits.join(', ')}] bytes=[${bytesText}]${errors.length ? ` ${errors.join('; ')}` : ''}`);
}
if (failed) {
  console.error(`${failed} case(s) failed`);
  process.exit(1);
}
console.log(`all ${fixture.cases.length} cases passed`);
