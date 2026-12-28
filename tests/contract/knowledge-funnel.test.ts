import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeKnowledgeFunnel, normalizeKnowledgeRefKey, KNOWLEDGE_FUNNEL_SCHEMA, type KnowledgeFunnelAuditRecord } from '../../apps/launcher/src/knowledge-funnel.js';
import { loadInstalledSkills } from '../../apps/launcher/src/method-index.js';
import { createStubService, materialsIn, storeIn } from './helpers/bound-service.js';
import { copyRealSkillsTo } from './helpers/skill-fixtures.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// V18 WP-P3b: pure knowledge-funnel aggregate. Synthetic skill and reference names only.
const cleanup = useTempCleanup();
const INSTALLED = [
  { name: 'alpha-method', references: ['first-card', 'second-card', 'third.card'] },
  { name: 'beta-method', references: ['only-card'] }
];

let seq = 0;
const rec = (op: string, detail: Record<string, unknown>, over: Partial<KnowledgeFunnelAuditRecord> = {}): KnowledgeFunnelAuditRecord =>
  ({ seq: ++seq, op, allow: true, role: 'domain-solver', detail, ...over });
const presented = (detail: Record<string, unknown>, over: Partial<KnowledgeFunnelAuditRecord> = {}) => rec('context.presented', detail, over);
const delivered = (...files: string[]) => presented({ skill_references: { files } });
const readSignal = (path: string) => rec('knowledge.signal', { tool: 'read', path });
const tool = (name: string) => rec('tool.registered', { tool: name, callID: `c${seq + 1}` });
const entry = (slot: string, extra: Record<string, unknown> = {}) => rec('workbook.entry', { slot, ...extra });

describe('V18 knowledge funnel: key normalization and whitelist', () => {
  it('folds skill/ref, skill/ref.md and skill/references/ref.md onto one key', () => {
    expect(normalizeKnowledgeRefKey('alpha-method/first-card')).toBe('alpha-method/first-card');
    expect(normalizeKnowledgeRefKey('alpha-method/first-card.md')).toBe('alpha-method/first-card');
    expect(normalizeKnowledgeRefKey('alpha-method/references/first-card.md')).toBe('alpha-method/first-card');
    expect(normalizeKnowledgeRefKey('alpha-method/third.card.md')).toBe('alpha-method/third.card');
    for (const bad of ['alpha-method/SKILL.md', '../x/y', 'noslash', '', 'a/b/c/d', 7, null, 'alpha-method/x.md.md'])
      expect(normalizeKnowledgeRefKey(bad)).toBeUndefined();
  });

  it('counts each installed reference once whatever spelling and ignores everything not installed', () => {
    seq = 0;
    const f = computeKnowledgeFunnel([
      presented({ offline_knowledge_candidates: { refs: ['alpha-method/first-card', 'ghost-skill/first-card', 'alpha-method/ghost'] } }),
      presented({ web_knowledge_candidates: { refs: ['alpha-method/first-card', 'beta-method/only-card'] } }),
      rec('challenge.assign', { recommended_skill_refs: ['alpha-method/first-card.md', 'alpha-method/second-card.md', 'ghost/x.md'] }),
      delivered('alpha-method/first-card.md', 'alpha-method/first-card.md', 'ghost-skill/first-card.md'),
      readSignal('alpha-method/references/first-card.md'),
      readSignal('alpha-method/references/first-card.md'),
      readSignal('alpha-method/SKILL.md'),
      readSignal('beta-method/references/not-installed.md')
    ], INSTALLED);
    expect(f).toMatchObject({ schema: KNOWLEDGE_FUNNEL_SCHEMA, installedRefs: 4, suggested: 3, delivered: 1, read: 1, suggestedDelivered: 1, suggestedRead: 1 });
    expect(f.rates.delivery).toBeCloseTo(1 / 3);
    expect(f.rates.read).toBeCloseTo(1 / 3);
    expect(JSON.stringify(f)).not.toMatch(/alpha|beta|ghost|card/);
  });
});

describe('V18 knowledge funnel: rates, order and post-delivery proxy', () => {
  it('rates take the suggested set as denominator, never exceed 1 and are null without suggestions', () => {
    seq = 0;
    const none = computeKnowledgeFunnel([delivered('alpha-method/first-card.md'), readSignal('alpha-method/references/second-card.md')], INSTALLED);
    expect(none).toMatchObject({ suggested: 0, delivered: 1, read: 1, suggestedDelivered: 0, suggestedRead: 0, rates: { delivery: null, read: null } });
    seq = 0;
    const all = computeKnowledgeFunnel([
      presented({ offline_knowledge_candidates: { refs: ['alpha-method/first-card'] } }),
      delivered('alpha-method/first-card.md', 'alpha-method/second-card.md', 'beta-method/only-card.md'),
      readSignal('alpha-method/references/first-card.md'), readSignal('beta-method/references/only-card.md')
    ], INSTALLED);
    expect(all.rates).toEqual({ delivery: 1, read: 1 });
    expect(all).toMatchObject({ delivered: 3, read: 2, suggestedDelivered: 1, suggestedRead: 1 });
    expect(computeKnowledgeFunnel([], INSTALLED)).toEqual({ schema: KNOWLEDGE_FUNNEL_SCHEMA, installedRefs: 4, suggested: 0, delivered: 0, read: 0,
      suggestedDelivered: 0, suggestedRead: 0, rates: { delivery: null, read: null },
      postDeliveryEvents: { newToolFamilies: 0, workbookEntries: 0, hypothesesWithTest: 0 }, appliedProxyObserved: false });
  });

  it('takes records in seq order, keeps the first of a repeated seq and ignores denied or malformed records', () => {
    const records: KnowledgeFunnelAuditRecord[] = [
      { seq: 5, op: 'tool.registered', allow: true, detail: { tool: 'job.run' } },
      { seq: 2, op: 'context.presented', allow: true, role: 'domain-solver', detail: { skill_references: { files: ['alpha-method/first-card.md'] } } },
      { seq: 1, op: 'tool.registered', allow: true, detail: { tool: 'ctf_http_request' } },
      // A repeated seq: the first one wins, the conflicting copy is ignored.
      { seq: 2, op: 'context.presented', allow: true, role: 'domain-solver', detail: { skill_references: { files: ['beta-method/only-card.md'] } } },
      { seq: 3, op: 'tool.registered', allow: true, detail: { tool: 'http.request' } },
      { seq: 4, op: 'context.presented', allow: false, detail: { skill_references: { files: ['alpha-method/second-card.md'] } } },
      { seq: 0, op: 'context.presented', allow: true, detail: { skill_references: { files: ['alpha-method/third.card.md'] } } },
      { seq: 1.5, op: 'context.presented', allow: true, detail: { skill_references: { files: ['alpha-method/third.card.md'] } } },
      { seq: 6, op: 'workbook.entry', allow: true, detail: { slot: 'hypotheses', has_test: true } },
      { seq: 7, op: 'workbook.entry', allow: true, detail: { slot: 'facts' } },
      { seq: 8, op: 'workbook.entry', allow: true, detail: { slot: 'hypotheses' } }
    ];
    const f = computeKnowledgeFunnel(records, INSTALLED);
    expect(f.delivered).toBe(1);
    // `ctf_http_request` before the delivery and `http.request` after it are one family; `job.run` is new.
    expect(f.postDeliveryEvents).toEqual({ newToolFamilies: 1, workbookEntries: 3, hypothesesWithTest: 1 });
    expect(f.appliedProxyObserved).toBe(true);
  });

  it('reports no post-delivery activity before any delivery and never counts a static-analyst projection as delivered', () => {
    seq = 0;
    const f = computeKnowledgeFunnel([
      tool('job.run'), entry('hypotheses', { has_test: true }),
      presented({ skill_references: { files: ['alpha-method/first-card.md'] } }, { role: 'static-analyst' }),
      tool('http.request'), entry('facts')
    ], INSTALLED);
    expect(f.delivered).toBe(0);
    expect(f.postDeliveryEvents).toEqual({ newToolFamilies: 0, workbookEntries: 0, hypothesesWithTest: 0 });
    expect(f.appliedProxyObserved).toBe(false);
    seq = 0;
    const onlyEntries = computeKnowledgeFunnel([tool('job.run'), delivered('alpha-method/first-card.md'), tool('job.run'), entry('facts')], INSTALLED);
    expect(onlyEntries.postDeliveryEvents).toEqual({ newToolFamilies: 0, workbookEntries: 1, hypothesesWithTest: 0 });
    expect(onlyEntries.appliedProxyObserved).toBe(false);
  });

  it('is a fixed-key aggregate with no names, paths or free text', () => {
    seq = 0;
    const f = computeKnowledgeFunnel([
      presented({ offline_knowledge_candidates: { refs: ['alpha-method/first-card'] }, note: 'synthetic-funnel-marker' }),
      delivered('alpha-method/first-card.md'), tool('synthetic-funnel-marker-tool')
    ], INSTALLED);
    expect(Object.keys(f)).toEqual(['schema', 'installedRefs', 'suggested', 'delivered', 'read', 'suggestedDelivered', 'suggestedRead', 'rates', 'postDeliveryEvents', 'appliedProxyObserved']);
    expect(JSON.stringify(f)).not.toContain('synthetic-funnel-marker');
  });
});

describe('knowledge funnel reads the host assign recommendation', () => {
  it('counts the references of a real challenge.assign (assign.recommended) as suggested, without any funnel change', async () => {
    const root = cleanup.tempDir('funnel-assign-');
    const skillRoot = join(root, 'skills');
    await copyRealSkillsTo(skillRoot);
    const materialsDir = materialsIn(root);
    writeFileSync(join(materialsDir, 'requirements.txt'), 'flask');
    const target = { protocol: 'http', url: 'http://127.0.0.1:8080/' } as never;
    const service = createStubService(root, {
      experienceStore: storeIn(cleanup, root), skillRoot, expiresAt: Date.now() + 60_000,
      budget: { maxModelCalls: 50, maxObservableTokens: 10_000, maxToolJobs: 3 },
      challenges: [{ id: 'W', title: null, target, reachability: null, materials: [{ name: 'requirements.txt', size: 5, sha256: 'a'.repeat(64) }] as never, materialsDir }]
    });
    cleanup.register(() => service.stopAll('test'));
    service.bindRoot('root');

    const reply = await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'W' } }) as { recommended_skill_refs?: string[] };
    expect(reply.recommended_skill_refs?.length).toBeGreaterThan(0);
    const funnel = computeKnowledgeFunnel(service.audit, await loadInstalledSkills(skillRoot));
    expect(funnel).toMatchObject({ suggested: reply.recommended_skill_refs!.length, delivered: 0, read: 0, rates: { delivery: 0, read: 0 } });
  });
});

describe('knowledge funnel counts delivery and reads of the solving roles only', () => {
  const card = 'alpha-method/references/first-card.md';
  const one = (role: string | null | undefined) => {
    seq = 0;
    return computeKnowledgeFunnel([
      presented({ offline_knowledge_candidates: { refs: ['alpha-method/first-card'] } }, { role }),
      presented({ skill_references: { files: ['alpha-method/first-card.md'] } }, { role }),
      rec('knowledge.signal', { tool: 'read', path: card }, { role })
    ], INSTALLED);
  };

  it.each(['coordinator', 'intake', 'strategy', 'engineer', 'verifier', 'recovery-critic', 'static-analyst'])('%s: no delivery and no read counts, its recommendation still does', role => {
    expect(one(role)).toMatchObject({ suggested: 1, delivered: 0, read: 0, suggestedDelivered: 0, suggestedRead: 0, rates: { delivery: 0, read: 0 }, appliedProxyObserved: false });
  });

  it.each(['domain-solver', 'recon', 'reference', null, undefined])('%s: delivery and read count', role => {
    expect(one(role)).toMatchObject({ suggested: 1, delivered: 1, read: 1, suggestedDelivered: 1, suggestedRead: 1, rates: { delivery: 1, read: 1 } });
  });

  it('in a mixed run the read rate reflects the solving roles only', () => {
    seq = 0;
    const f = computeKnowledgeFunnel([
      presented({ offline_knowledge_candidates: { refs: ['alpha-method/first-card', 'alpha-method/second-card'] } }, { role: 'coordinator' }),
      rec('knowledge.signal', { tool: 'read', path: card }, { role: 'static-analyst' }),
      rec('knowledge.signal', { tool: 'read', path: 'alpha-method/references/second-card.md' })
    ], INSTALLED);
    expect(f).toMatchObject({ suggested: 2, read: 1, suggestedRead: 1, rates: { read: 0.5 } });
  });
});
