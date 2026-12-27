// 開發流程政策的讀取與驗證。policy.json 是型號、命令與路徑分級的唯一來源；文件只引用它，由 workflow-policy.test.ts 核對。
// 只讀檔，不連線、不呼叫模型，也不進入產品運行上下文。
import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const POLICY_PATH = join(dirname(fileURLToPath(import.meta.url)), 'policy.json');

const text = z.string().trim().min(1);
const actor = z.object({ provider: text, model: text, options: z.record(z.string(), z.string()) }).strict();

// 週額度分流的名單與門檻：名單限於審計角色，門檻維持軟 < 硬；文件與交接依這份水位切換。
const quotaRouting = z.object({
  weeklyWeights: z.object({ gemini: z.number().positive(), claude: z.number().positive(), codex: z.number().positive() }).strict(),
  softThresholdPct: z.number().int().min(1).max(100),
  hardThresholdPct: z.number().int().min(1).max(100),
  auditPool: z.array(z.enum(['audit', 'auditSubstitute', 'auditLastResort'])).min(1)
    .refine(pool => new Set(pool).size === pool.length, 'quota_audit_pool'),
  docsEditFallback: z.literal('audit')
}).strict()
  .refine(value => value.softThresholdPct < value.hardThresholdPct, 'quota_thresholds');

/** 去掉供應商前綴的型號。只比 provider 或完整型號，主控換一個供應商名稱就能進入審計名單。 */
const bareModel = ({ model }: z.infer<typeof actor>): string => model.split('/').at(-1)!.trim().toLowerCase();

// 結尾斜線表示整個目錄，否則是精確檔案。normalize('.') 等於自身，所以要另外拒絕。
const isRulePath = (path: string): boolean => {
  const bare = path.endsWith('/') ? path.slice(0, -1) : path;
  return bare !== '' && bare !== '.' && !bare.startsWith('/') && !/[\\*?\0]/.test(bare)
    && posix.normalize(bare) === bare && !bare.endsWith('/') && bare.split('/')[0] !== '..';
};
// 敏感路徑必須是 B 級：C 級免除實作前審計，兩者並存會讓紅線檔案略過審計。
const pathRule = z.object({
  path: z.string().refine(isRulePath, 'rule_path'), level: z.enum(['B', 'C']), sensitive: z.boolean(),
  equivalentRewrite: z.literal(true).optional()
}).strict()
  .refine(rule => !rule.sensitive || rule.level === 'B', 'sensitive_level')
  // D2 只核准這一檔。政策可撤回試點，不能只靠新增路徑規則擴大到混有紅線的檔案。
  .refine(rule => !rule.equivalentRewrite || (rule.level === 'C' && rule.path === 'tests/contract/stagnation-http-interval.test.ts'), 'rewrite_pilot');

export const Policy = z.object({
  schema: z.literal(3), version: z.number().int().positive(),
  // 驗收命令固定：verify 會執行它，只改資料不能換成別的腳本。
  install: text, acceptance: z.literal('npm run check'),
  roles: z.object({ design: actor, docsEdit: actor.optional(), audit: actor, auditSubstitute: actor, auditLastResort: actor, implementAB: actor, implementC: actor, implementFallback: actor }).strict()
    .refine(roles => new Set([roles.audit, roles.auditSubstitute, roles.auditLastResort, roles.implementFallback].map(bareModel)).size === 4, 'audit_models'),
  quotaRouting: quotaRouting.optional(),
  // 政策分流與使用者授權共用順位與敏感路徑限制。
  auditSubstitutes: z.tuple([
    z.object({ role: z.literal('auditSubstitute'), sensitive: z.literal(true) }).strict(),
    z.object({ role: z.literal('auditLastResort'), sensitive: z.literal(false) }).strict()
  ]),
  // 使用者已授權三個級別的首選實作模型回退到同一個設定。值都是 literal：再擴大或換對象是使用者的決定，不能只靠改資料達成。
  fallback: z.object({
    from: z.object({ A: z.literal('implementAB'), B: z.literal('implementAB'), C: z.literal('implementC') }).strict(),
    to: z.literal('implementFallback')
  }).strict(),
  codexCli: z.object({ think: text, impl: text }).strict(),
  // 路徑不重複，最長前綴因此必定唯一：能涵蓋同一檔案的不同前綴，長度必不相同。
  paths: z.array(pathRule).min(1).refine(rules => new Set(rules.map(rule => rule.path)).size === rules.length, 'rule_duplicate')
}).strict()
  // 歷史 v4 派單按原始政策核對，不能補造當時不存在的角色或預授權。
  .refine(p => p.roles.docsEdit !== undefined || (p.version === 4 && !p.quotaRouting), { path: ['roles', 'docsEdit'] });
export type Policy = z.infer<typeof Policy>;
export type PathRule = Policy['paths'][number];
export type Level = keyof Policy['fallback']['from'];
export type SubstituteRole = Policy['auditSubstitutes'][number]['role'];
/** 某級別的首選實作設定：非回退呼叫、F1 與派單都由此取得，不分處判斷「哪一級用哪個模型」。 */
export const firstChoice = (policy: Policy, level: Level): Policy['roles']['implementAB'] => policy.roles[policy.fallback.from[level]];

export function parsePolicy(source: string): Policy {
  return Policy.parse(JSON.parse(source));
}
export function loadPolicy(path: string = POLICY_PATH): Policy {
  return parsePolicy(readFileSync(path, 'utf8'));
}

const covers = (rule: PathRule, file: string): boolean => rule.path.endsWith('/') ? file.startsWith(rule.path) : file === rule.path;

/** 單一檔案的最長規則。未分類時回 undefined，呼叫端不得把它當成 C 級。 */
export function ruleForFile(policy: Policy, file: string): PathRule | undefined {
  return policy.paths.filter(rule => covers(rule, file)).sort((a, b) => b.path.length - a.path.length)[0];
}

export interface Classification { level: 'B' | 'C'; sensitive: boolean }

/**
 * 精確檔案或 `dir/**` 的分級。目錄樣式取所有相交規則中的最高級別，否則以寬樣式就能把紅線檔案當成 C 級。
 * 目錄本身沒有規則涵蓋時視為未分類，因為其中可能出現沒有分級的檔案。
 */
export function classifyPattern(policy: Policy, pattern: string): Classification | undefined {
  if (!pattern.endsWith('/**')) {
    const rule = ruleForFile(policy, pattern);
    return rule && { level: rule.level, sensitive: rule.sensitive };
  }
  const dir = pattern.slice(0, -2);
  const own = policy.paths.filter(rule => rule.path.endsWith('/') && dir.startsWith(rule.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!own) return undefined;
  const touched = [own, ...policy.paths.filter(rule => rule.path.startsWith(dir))];
  return { level: touched.some(rule => rule.level === 'B') ? 'B' : 'C', sensitive: touched.some(rule => rule.sensitive) };
}
