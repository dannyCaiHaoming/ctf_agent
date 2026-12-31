/**
 * 覆蓋矩陣的守門（四份，皆為開發資產）：引用的段落檔與路由規則必須存在且指向該主題，矩陣結構不可取巧，
 * 覆蓋比例不得低於基準（棘輪）。補齊 Skill／工具時，先更新對應矩陣的評分，再把基準往上調。
 *   web-coverage            Web 題型（分母：PortSwigger）
 *   web-coverage-patt       Web 題型（分母：PayloadsAllTheThings 類別）
 *   ctf-technique-coverage  CTF 技法（依語言／生態系；分母：策展清單）
 *   cve-component-coverage  CVE／元件（分母：Vulhub 元件）
 */
import { expect, it } from 'vitest';
import { coverage, dangling, loadMatrix } from '../../scripts/coverage.js';

/** 2026-12-30 首次評分、2026-12-31 第二批缺口補齊（認證流程、業務邏輯、資訊洩露與競態對帳）後上調的結果；只允許往上調。 */
const BASELINE = {
  'web-coverage': { topics: 31, challenges: 25, knowledgeActionable: 21, knowledgeMentioned: 28, routed: 17, tooled: 28, fullyCovered: 13, challengeKnowledge: 21, challengeFull: 6 },
  'web-coverage-patt': { topics: 59, challenges: 25, knowledgeActionable: 30, knowledgeMentioned: 44, routed: 20, tooled: 55, fullyCovered: 17, challengeKnowledge: 21, challengeFull: 7 },
  'ctf-technique-coverage': { topics: 34, challenges: 25, knowledgeActionable: 21, knowledgeMentioned: 29, routed: 19, tooled: 27, fullyCovered: 12, challengeKnowledge: 17, challengeFull: 5 },
  'cve-component-coverage': { topics: 145, challenges: 0, knowledgeActionable: 26, knowledgeMentioned: 27, routed: 12, tooled: 145, fullyCovered: 12, challengeKnowledge: 0, challengeFull: 0 }
};
const SOURCES: Record<string, string[]> = { 'web-coverage': ['portswigger', 'extra'], 'web-coverage-patt': ['payloadsallthethings'], 'ctf-technique-coverage': ['curated'], 'cve-component-coverage': ['vulhub'] };

for (const [name, base] of Object.entries(BASELINE)) {
  it(`${name}：引用有效、結構不可取巧、覆蓋不低於基準`, () => {
    const matrix = loadMatrix(`tests/manual/${name}.json`), report = coverage(matrix);
    expect(dangling(matrix)).toEqual([]);
    expect(report.topics).toBe(base.topics);
    if (base.challenges > 0) expect(report.challengeWeighted.total).toBeGreaterThanOrEqual(base.challenges);
    expect(report.knowledgeActionable).toBeGreaterThanOrEqual(base.knowledgeActionable);
    expect(report.knowledgeMentioned).toBeGreaterThanOrEqual(base.knowledgeMentioned);
    expect(report.routed).toBeGreaterThanOrEqual(base.routed);
    expect(report.tooled).toBeGreaterThanOrEqual(base.tooled);
    expect(report.fullyCovered).toBeGreaterThanOrEqual(base.fullyCovered);
    if (base.challenges > 0) {
      expect(report.challengeWeighted.knowledge).toBeGreaterThanOrEqual(base.challengeKnowledge);
      expect(report.challengeWeighted.full).toBeGreaterThanOrEqual(base.challengeFull);
    }

    const ids = matrix.topics.map(t => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const topic of matrix.topics) {
      expect(topic.id).toMatch(/^[a-z0-9-]+$/);
      expect([0, 1, 2]).toContain(topic.knowledge);
      expect([0, 1]).toContain(topic.tool);
      // 分母只能來自登記的外部分類（策展清單亦須標明）；新增主題要附來源，避免分母被換成自己的目錄。
      expect(SOURCES[name]).toContain(topic.source);
      if (topic.knowledge === 2) expect(topic.files?.length ?? 0).toBeGreaterThan(0);
    }
    // 題目加權只以匿名鍵記錄，不在倉內保存題名。
    for (const [key, topics] of Object.entries(matrix.challengeHints)) {
      expect(key).toMatch(/^c\d{2,}$/);
      expect(new Set(topics).size).toBe(topics.length);
    }
  });
}
