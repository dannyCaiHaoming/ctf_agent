/**
 * Web 題型能力覆蓋率（唯讀）：以外部題型分類為分母，核對知識深度、工具與路由三層，並輸出題目加權缺口。
 *
 *   npx tsx scripts/coverage.ts [web-coverage|web-coverage-patt|ctf-technique-coverage|cve-component-coverage] [--json]
 *
 * 矩陣在 tests/manual/web-coverage.json（開發資產，不進 product/）。這裡只證明「知識有段落、路由規則存在、
 * 工具在 inventory」，不證明真實模型會用或解題率會提升。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_ROUTE_RULES } from '../apps/launcher/src/skill-routing.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export interface Topic { id: string; source: string; group?: string; knowledge: 0 | 1 | 2; tool: 0 | 1; routing: string[]; files?: string[]; note?: string }
export interface Matrix { topics: Topic[]; challengeHints: Record<string, string[]> }

export function loadMatrix(path = resolve(root, 'tests/manual/web-coverage.json')): Matrix {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Matrix | null;
  if (!raw || !Array.isArray(raw.topics) || !raw.challengeHints || typeof raw.challengeHints !== 'object' || Array.isArray(raw.challengeHints)) throw new Error(`${path} is not a coverage matrix`);
  const known = new Set(raw.topics.map(t => t.id));
  for (const [challenge, topics] of Object.entries(raw.challengeHints)) for (const id of topics) if (!known.has(id)) throw new Error(`challengeHints.${challenge} references unknown topic ${id}`);
  return raw;
}

/** 矩陣引用的段落檔與路由規則是否仍然存在、規則目標檔是否就是該主題的段落；回傳找不到或不一致的項目。 */
export function dangling(matrix: Matrix, productDir = resolve(root, 'product/skills')): string[] {
  const missing: string[] = [];
  for (const topic of matrix.topics) {
    for (const file of topic.files ?? []) try { readFileSync(resolve(productDir, file)); } catch { missing.push(`${topic.id}: ${file}`); }
    for (const id of topic.routing) {
      const rule = SKILL_ROUTE_RULES.find(r => r.id === id);
      if (!rule) { missing.push(`${topic.id}: rule ${id}`); continue; }
      // 路由會把該規則的目標檔送進上下文；目標檔不是這個主題的段落時，路由對這個主題沒有幫助。
      const target = `${rule.skill}/${rule.file}`;
      if (!topic.files?.includes(target)) missing.push(`${topic.id}: rule ${id} loads ${target}, not a topic file`);
    }
  }
  return missing;
}

export function coverage(matrix: Matrix) {
  const n = matrix.topics.length;
  const actionable = matrix.topics.filter(t => t.knowledge === 2), mentioned = matrix.topics.filter(t => t.knowledge >= 1);
  const routed = matrix.topics.filter(t => t.routing.length > 0);
  const tooled = matrix.topics.filter(t => t.tool === 1);
  const full = matrix.topics.filter(t => t.knowledge === 2 && t.tool === 1 && t.routing.length > 0);
  const weight = new Map<string, number>();
  for (const topics of Object.values(matrix.challengeHints)) for (const id of topics) weight.set(id, (weight.get(id) ?? 0) + 1);
  const weighted = [...weight].map(([id, count]) => ({ topic: matrix.topics.find(t => t.id === id)!, challenges: count }));
  const hintChallenges = Object.entries(matrix.challengeHints).filter(([, t]) => t.length > 0);
  const challengeCovered = { knowledge: 0, full: 0 };
  for (const [, topics] of hintChallenges) {
    if (topics.every(id => matrix.topics.find(t => t.id === id)!.knowledge === 2)) challengeCovered.knowledge++;
    if (topics.every(id => { const t = matrix.topics.find(x => x.id === id)!; return t.knowledge === 2 && t.tool === 1 && t.routing.length > 0; })) challengeCovered.full++;
  }
  const byWeight = (a: { challenges: number }, b: { challenges: number }) => b.challenges - a.challenges;
  const gaps = {
    knowledge: matrix.topics.filter(t => t.knowledge < 2).map(t => ({ id: t.id, knowledge: t.knowledge, challenges: weight.get(t.id) ?? 0 })).sort(byWeight),
    routing: matrix.topics.filter(t => t.routing.length === 0).map(t => ({ id: t.id, challenges: weight.get(t.id) ?? 0 })).sort(byWeight),
    tool: matrix.topics.filter(t => t.tool === 0).map(t => ({ id: t.id, challenges: weight.get(t.id) ?? 0 })).sort(byWeight)
  };
  return {
    topics: n,
    knowledgeActionable: actionable.length, knowledgeMentioned: mentioned.length, routed: routed.length, tooled: tooled.length, fullyCovered: full.length,
    challengeWeighted: { total: Object.keys(matrix.challengeHints).length, withHints: hintChallenges.length, ...challengeCovered },
    gaps,
    weights: weighted.sort((a, b) => b.challenges - a.challenges)
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), name = args.find(a => !a.startsWith('--')) ?? 'web-coverage';
  const matrix = loadMatrix(resolve(root, 'tests/manual', `${name}.json`)), report = coverage(matrix), missing = dangling(matrix);
  if (missing.length) process.exitCode = 1;
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ ...report, dangling: missing }, null, 2)); }
  else {
    const pct = (a: number, b: number) => `${a}/${b} (${b ? Math.round(a / b * 100) : 0}%)`;
    console.log(`${name} 覆蓋（${report.topics} 個主題）`);
    console.log(`  知識可操作 ${pct(report.knowledgeActionable, report.topics)}｜知識有提及 ${pct(report.knowledgeMentioned, report.topics)}｜有路由 ${pct(report.routed, report.topics)}｜工具足夠 ${pct(report.tooled, report.topics)}｜三層齊全 ${pct(report.fullyCovered, report.topics)}`);
    if (report.challengeWeighted.total > 0) console.log(`  題目加權：${report.challengeWeighted.withHints}/${report.challengeWeighted.total} 道落入本分類的題目中，所需知識全部可操作 ${report.challengeWeighted.knowledge} 道，三層齊全 ${report.challengeWeighted.full} 道`);
    for (const [name, gap] of Object.entries(report.gaps)) {
      if (gap.length) console.log(`  ${name} 缺口（依題目權重）：${gap.map(g => `${g.id}${g.challenges ? `×${g.challenges}` : ''}${'knowledge' in g ? `(k${g.knowledge})` : ''}`).join('、')}`);
    }
    if (missing.length) console.error(`矩陣引用失效：\n  ${missing.join('\n  ')}`);
  }
}
