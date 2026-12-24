// Root agent instructions stay small and point only at things that exist.
// Recurring failure this guards: rules restated as prose grew AGENTS.md/CLAUDE.md to 16 KB/7.5 KB, and a
// rule pointed at a /tmp script that no longer existed. Mechanical rules belong in tests (docs-lint,
// repo-boundaries); the root files keep only judgement the tests cannot check.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BUDGET_BYTES: Record<string, number> = { 'AGENTS.md': 4096, 'CLAUDE.md': 1024 };
const HANDOFF = /<!-- handoff:learnings:begin -->[\s\S]*?<!-- handoff:learnings:end -->\n?/g;
const REPO_PATH = /`((?:apps|packages|tests|docs|product|config|scripts|fixtures|\.claude|\.github)\/[\w./-]+\.(?:ts|mts|md|json|sh|py|yml))`/g;

export function withoutHandoff(text: string): string {
  return text.replace(HANDOFF, '');
}
/** 標記區塊之間的內容；沒有恰好一組標記時回 undefined。 */
export function handoffContent(text: string): string | undefined {
  const blocks = text.match(HANDOFF) ?? [];
  if (blocks.length !== 1 || text.split('handoff:learnings:').length !== 3) return undefined;
  return blocks[0]!.replace(/<!-- handoff:learnings:(?:begin|end) -->/g, '').trim();
}
export function staleReferences(text: string, exists: (p: string) => boolean): string[] {
  const local = [...text.matchAll(/(?:^|[\s`(])((?:\/tmp|\/private\/tmp|\/Users|\/home)\/[^\s`)]+)/gm)].map(m => `absolute path ${m[1]}`);
  const missing = [...text.matchAll(REPO_PATH)].map(m => m[1]!).filter(p => !exists(p)).map(p => `missing ${p}`);
  return [...local, ...missing];
}

const files = Object.keys(BUDGET_BYTES).filter(f => existsSync(join(REPO, f)));
const read = (f: string) => readFileSync(join(REPO, f), 'utf8');

describe('root instructions', () => {
  it.each(files)('%s stays within its byte budget (handoff block excluded)', f => {
    const size = Buffer.byteLength(withoutHandoff(read(f)), 'utf8');
    expect(size, `${f} is ${size} bytes; move mechanical rules into tests instead of raising the budget`).toBeLessThanOrEqual(BUDGET_BYTES[f]!);
  });

  it.each(files)('%s references no absolute local paths and no missing repo files', f => {
    expect(staleReferences(read(f), p => existsSync(join(REPO, p)))).toEqual([]);
  });

  // 交接工具會把單次派單的限制寫進這個區塊，之後變成每次都載入的常駐規則。交接後在這裡失敗是預期行為：
  // 提交前把仍然有用的內容移到正文、規格或手冊，再清空區塊。
  it.each(files)('%s keeps its handoff block present and empty', f => {
    expect(handoffContent(read(f)), `${f}: 把區塊內容移到正確位置後清空，保留起訖標記`).toBe('');
  });

  it('CLAUDE.md imports AGENTS.md instead of restating it', () => {
    if (!existsSync(join(REPO, 'CLAUDE.md')) || !existsSync(join(REPO, 'AGENTS.md'))) return;
    expect(read('CLAUDE.md')).toMatch(/^@AGENTS\.md$/m);
  });
});

describe('root instructions: self-check', () => {
  it('sees any content in the handoff block, and a missing or duplicated block', () => {
    const block = (inner: string) => `a\n<!-- handoff:learnings:begin -->\n${inner}<!-- handoff:learnings:end -->\n`;
    expect(handoffContent(block(''))).toBe('');
    expect(handoffContent(block('- one rule\n'))).toBe('- one rule');
    expect(handoffContent(block('## Session Learnings\n'))).toBe('## Session Learnings');
    for (const text of ['a\n', block('') + block(''), 'a\n<!-- handoff:learnings:begin -->\n']) expect(handoffContent(text), text).toBeUndefined();
  });

  it('strips the handoff block and flags stale references', () => {
    const block = '<!-- handoff:learnings:begin -->\nx\n<!-- handoff:learnings:end -->\n';
    expect(withoutHandoff(`a\n${block}b`)).toBe('a\nb');
    expect(staleReferences('run `python3 /tmp/x/check.py` and `tests/contract/nope.test.ts`', () => false))
      .toEqual(['absolute path /tmp/x/check.py', 'missing tests/contract/nope.test.ts']);
    expect(staleReferences('see `tests/contract/docs-lint.test.ts`', () => true)).toEqual([]);
  });
});
