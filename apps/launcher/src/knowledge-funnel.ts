import type { InstalledSkill } from './method-index.js';

/**
 * V18 WP-P3b: one run's knowledge funnel as a fixed aggregate (counts, rates and one boolean; never names, paths or text).
 * Pure function over the admitted audit; the host writes the result as the `knowledge.funnel` audit event and the offline
 * replay (`tests/manual/post-fix-verify.py --replay-metrics`) only reads that aggregate.
 *
 * - Keys: `skill/ref`, `skill/ref.md` and the read-signal path `skill/references/ref.md` all normalize to `skill/ref`;
 *   only references of the installed list count (anything else is ignored).
 * - Order: records are taken in `seq` order; a repeated `seq` keeps its first record only.
 * - `delivered` and `read` count only the solving roles (`domain-solver`, `recon`, `reference`, or a record without a role); `suggested` counts every role.
 *   口徑版本（2026-12-28）：此前 `read` 也算入非求解角色，且 `delivered` 只排除 static-analyst，修復前後的值不可直接跨批比較；鍵集合與 schema 版本不變。
 * - Rates use the suggested set as denominator and its intersection as numerator, so they never exceed 1; an empty
 *   suggested set gives `null`, never 0.
 * - `appliedProxyObserved` is a mechanical proxy only (a new tool family or a hypothesis with a test after the first
 *   delivery); it is not evidence that a model used a reference in its reasoning.
 */
export const KNOWLEDGE_FUNNEL_SCHEMA = 'knowledge-funnel/v1' as const;

export interface KnowledgeFunnelAuditRecord { seq: number; op: string; allow: boolean; role?: string | null; detail?: unknown }

export interface KnowledgeFunnel {
  schema: typeof KNOWLEDGE_FUNNEL_SCHEMA;
  installedRefs: number;
  suggested: number;
  delivered: number;
  read: number;
  suggestedDelivered: number;
  suggestedRead: number;
  rates: { delivery: number | null; read: number | null };
  postDeliveryEvents: { newToolFamilies: number; workbookEntries: number; hypothesesWithTest: number };
  appliedProxyObserved: boolean;
}

const KEY = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/(?:references\/)?([A-Za-z0-9][A-Za-z0-9_.-]{0,95}?)(?:\.md)?$/;
/** 不解題的角色：收到投影（static-analyst）或讀得到參考（recovery-critic、verifier）都不算送達與讀取，兩者同口徑。 */
const NON_SOLVING_FUNNEL_ROLES: ReadonlySet<string> = new Set(['coordinator', 'intake', 'strategy', 'engineer', 'verifier', 'recovery-critic', 'static-analyst']);
const countsAsSolving = (role: string | null | undefined): boolean => !role || !NON_SOLVING_FUNNEL_ROLES.has(role);

/** `skill/ref`, `skill/ref.md` or `skill/references/ref.md` -> `skill/ref`; anything else is undefined. */
export function normalizeKnowledgeRefKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = KEY.exec(value.trim());
  if (!m) return undefined;
  const ref = m[2]!;
  if (ref === 'SKILL' || ref.endsWith('.md')) return undefined;
  return `${m[1]}/${ref}`;
}

/** Engine tool IDs (`ctf_http_request`) fold into dotted tool names (`http.request`), as the audit and replay use them. */
const toolFamily = (tool: unknown): string | undefined => {
  if (typeof tool !== 'string' || !tool || tool.length > 64) return undefined;
  return tool.startsWith('ctf_') ? tool.slice(4).replace(/_/g, '.') : tool;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strings = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const ratio = (part: number, whole: number): number | null => whole > 0 ? Math.min(1, part / whole) : null;

/** Admitted records in seq order, the first of each seq only; records without a positive safe-integer seq are dropped. */
function ordered(audit: readonly KnowledgeFunnelAuditRecord[]): KnowledgeFunnelAuditRecord[] {
  const seen = new Set<number>(), out: KnowledgeFunnelAuditRecord[] = [];
  for (const r of audit) {
    if (!r || !Number.isSafeInteger(r.seq) || r.seq < 1 || seen.has(r.seq)) continue;
    seen.add(r.seq);
    if (r.allow === true && typeof r.op === 'string') out.push(r);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function computeKnowledgeFunnel(audit: readonly KnowledgeFunnelAuditRecord[], installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[]): KnowledgeFunnel {
  const installed = new Set<string>();
  for (const s of installedSkills) for (const r of s.references) { const key = normalizeKnowledgeRefKey(`${s.name}/${r}`); if (key) installed.add(key); }
  const accept = (value: unknown): string | undefined => { const key = normalizeKnowledgeRefKey(value); return key && installed.has(key) ? key : undefined; };
  const suggested = new Set<string>(), delivered = new Set<string>(), read = new Set<string>();
  const familiesBefore = new Set<string>(), familiesAfter = new Set<string>();
  let firstDeliverySeq: number | null = null, workbookEntries = 0, hypothesesWithTest = 0;

  for (const r of ordered(audit)) {
    const d = record(r.detail);
    if (!d) continue;
    for (const v of strings(d.recommended_skill_refs)) { const key = accept(v); if (key) suggested.add(key); }
    if (r.op === 'context.presented') {
      for (const field of ['offline_knowledge_candidates', 'web_knowledge_candidates'] as const)
        for (const v of strings(record(d[field])?.refs)) { const key = accept(v); if (key) suggested.add(key); }
      // V14: what a role that does not solve was shown never counts as delivered to the solving roles.
      if (countsAsSolving(r.role)) {
        for (const v of strings(record(d.skill_references)?.files)) {
          const key = accept(v);
          if (!key) continue;
          delivered.add(key);
          firstDeliverySeq ??= r.seq;
        }
      }
    } else if (r.op === 'knowledge.signal') {
      if (countsAsSolving(r.role) && d.tool === 'read' && typeof d.path === 'string' && /\/references\//.test(d.path)) { const key = accept(d.path); if (key) read.add(key); }
    } else if (r.op === 'tool.registered') {
      const family = toolFamily(d.tool);
      if (family) (firstDeliverySeq === null ? familiesBefore : familiesAfter).add(family);
    } else if (r.op === 'workbook.entry' && firstDeliverySeq !== null) {
      workbookEntries++;
      if (d.slot === 'hypotheses' && d.has_test === true) hypothesesWithTest++;
    }
  }

  const suggestedDelivered = [...suggested].filter(k => delivered.has(k)).length;
  const suggestedRead = [...suggested].filter(k => read.has(k)).length;
  const newToolFamilies = [...familiesAfter].filter(f => !familiesBefore.has(f)).length;
  return {
    schema: KNOWLEDGE_FUNNEL_SCHEMA,
    installedRefs: installed.size,
    suggested: suggested.size,
    delivered: delivered.size,
    read: read.size,
    suggestedDelivered,
    suggestedRead,
    rates: { delivery: ratio(suggestedDelivered, suggested.size), read: ratio(suggestedRead, suggested.size) },
    postDeliveryEvents: { newToolFamilies, workbookEntries, hypothesesWithTest },
    appliedProxyObserved: firstDeliverySeq !== null && (newToolFamilies > 0 || hypothesesWithTest > 0)
  };
}
