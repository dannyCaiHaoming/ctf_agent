import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 文檔結構 lint。所有檢查在目錄或檔案不存在時直接略過（消融實驗會在刪掉 docs/ 的副本上跑同一套測試）。
// 棘輪基線在 docs-lint-baseline.json：只能往下調，超過基線就失敗。改內容，不要調高基線。

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = join(REPO, 'tests/contract/docs-lint-baseline.json');
const SPECS_DIR = 'docs/superpowers/specs';
const NEW_FILE_STATUS_LIMIT = 160;
const STATUS_LINE = /^\**\s*(状态|狀態)（\d{4}-\d{2}-\d{2}）：/;
const JARGON = ['收口', '认账', '認賬', '门控', '門控', '切片', '装配', '裝配', '回补', '回補'];

// ---------- 純函式 ----------

export function stripCode(content: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of content.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = undefined;
      out.push('');
      continue;
    }
    if (m) {
      fence = m[1];
      out.push('');
      continue;
    }
    out.push(line.replace(/`+[^`]*`+/g, ''));
  }
  return out.join('\n');
}

export function slugify(heading: string): string {
  const text = heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase();
  let out = '';
  for (const ch of text) {
    if (ch === ' ') out += '-';
    else if (ch === '-' || ch === '_' || /[\p{L}\p{M}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}

export function collectAnchors(content: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  let fence: string | undefined;
  for (const line of content.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = undefined;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slugify(m[1] ?? '');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

export function extractLinkTargets(content: string): string[] {
  const targets: string[] = [];
  const re = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  for (const m of stripCode(content).matchAll(re)) targets.push(m[1]!);
  return targets;
}

export interface LinkContext {
  exists(path: string): boolean;
  read(path: string): string;
}

/** WP-6B 退役的引擎資產路徑；歷史 specs／analysis 保留原文連結，不因刪除目標而失效。 */
const RETIRED_ENGINE_DIR = ['open', 'code'].join('');
const RETIRED_TARGET_PREFIXES = Object.freeze([
  `apps/${RETIRED_ENGINE_DIR}-plugin/`,
  `packages/${RETIRED_ENGINE_DIR}-bridge/`,
  `product/${RETIRED_ENGINE_DIR}/`,
  `config/${RETIRED_ENGINE_DIR}.`,
  `tests/contract/${RETIRED_ENGINE_DIR}`
]);
const isRetiredTarget = (target: string) => RETIRED_TARGET_PREFIXES.some(prefix => target.startsWith(prefix));

/** file 為倉庫相對路徑（posix）。回傳失效連結的描述。 */
export function findBrokenLinks(file: string, content: string, ctx: LinkContext): string[] {
  const broken: string[] = [];
  for (const raw of extractLinkTargets(content)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) continue;
    const hash = raw.indexOf('#');
    const pathPart = safeDecode(hash === -1 ? raw : raw.slice(0, hash));
    const anchor = hash === -1 ? undefined : safeDecode(raw.slice(hash + 1));
    const target = pathPart === ''
      ? file
      : pathPart.startsWith('/') ? pathPart.slice(1) : posix.normalize(posix.join(posix.dirname(file), pathPart));
    if (!ctx.exists(target)) {
      if (!(file.startsWith('docs/superpowers/') && isRetiredTarget(target))) broken.push(`${file}: 目標檔不存在 -> ${raw}`);
      continue;
    }
    if (anchor && target.endsWith('.md')) {
      const anchors = collectAnchors(target === file ? content : ctx.read(target));
      if (!anchors.has(anchor.toLowerCase()) && !anchors.has(anchor)) broken.push(`${file}: 錨點不存在 -> ${raw}`);
    }
  }
  return broken;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function findStatusLine(content: string): string | undefined {
  return content.split('\n').slice(0, 6).find((l) => STATUS_LINE.test(l));
}

export interface SpecMetrics {
  statusLineChars: number;
  datedHeadings: number;
  internalJargon: number;
  localPathsAndSessionIds: number;
}

export function computeMetrics(content: string): SpecMetrics {
  const status = findStatusLine(content);
  const headings = content.split('\n').filter((l) => /^#{1,6} /.test(l));
  const dated = headings.filter((l) => /\d{4}-\d{2}-\d{2}|\d{4}-\d{2}|（\d{1,2}-\d{1,2}/.test(l)).length;
  let jargon = 0;
  for (const w of JARGON) jargon += content.split(w).length - 1;
  const paths = (content.match(/\/Users\/|\/home\/|\/private\/|\/tmp\//g) ?? []).length
    + (content.match(/\bses_[0-9A-Za-z]{6,}/g) ?? []).length
    + (content.match(/\bmsg_[0-9A-Za-z]{6,}/g) ?? []).length;
  return {
    statusLineChars: status === undefined ? 0 : [...status].length,
    datedHeadings: dated,
    internalJargon: jargon,
    localPathsAndSessionIds: paths
  };
}

export type Baseline = Record<string, Partial<SpecMetrics>>;

export function checkRatchet(file: string, current: SpecMetrics, baseline: Baseline): string[] {
  const entry = baseline[file];
  const failures: string[] = [];
  for (const key of Object.keys(current) as (keyof SpecMetrics)[]) {
    const limit = entry?.[key] ?? (key === 'statusLineChars' ? NEW_FILE_STATUS_LIMIT : 0);
    if (current[key] > limit) {
      failures.push(`${file}: ${key} 目前 ${current[key]} 超過基線 ${limit}。改內容，不要調高基線。`);
    }
  }
  return failures;
}

/** 更新基線：只允許往下調；基線檔不存在時以目前值建立。 */
export function lowerBaseline(
  specs: Record<string, SpecMetrics>,
  existing: Baseline | undefined
): Baseline {
  const next: Baseline = {};
  for (const file of Object.keys(specs).sort()) {
    const cur = specs[file]!;
    if (existing === undefined) { next[file] = { ...cur }; continue; }
    const old = existing[file];
    if (!old) continue;
    const entry: Partial<SpecMetrics> = {};
    for (const key of Object.keys(cur) as (keyof SpecMetrics)[]) {
      entry[key] = old[key] === undefined ? cur[key] : Math.min(old[key] as number, cur[key]);
    }
    next[file] = entry;
  }
  return next;
}

export function specLinksPlan(content: string): boolean {
  return /superpowers\/plans\/|\.\.\/plans\//.test(content);
}

export function planLinksSpec(content: string): boolean {
  return content.split('\n').slice(0, 15).some((l) => /\]\([^)]*\.\.\/specs\/[^)]+\)/.test(l));
}

export function indexMentions(readme: string, specName: string): boolean {
  return new RegExp(`\\]\\([^)]*${specName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(readme);
}

// ---------- 檔案列舉 ----------

const SKIP_DIRS = new Set(['node_modules', 'dist', 'runs', 'external_labs', '.git']);

function walk(dir: string, rel: string, out: string[]): void {
  for (const name of readdirSync(join(dir, rel))) {
    if (SKIP_DIRS.has(name)) continue;
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(join(dir, r)).isDirectory()) walk(dir, r, out);
    else out.push(r);
  }
}

function listFiles(): string[] {
  try {
    // Untracked (not ignored) files too: a new spec must be linted before it is added.
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    const files = out.split('\0').filter(Boolean);
    if (files.length > 0) return files.filter((f) => existsSync(join(REPO, f)));
  } catch { /* 非 git 倉庫 */ }
  const files: string[] = [];
  walk(REPO, '', files);
  return files;
}

const ALL = listFiles();
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');
// A link target must be a repo file (or a directory holding one), not something that only exists on this machine
// (e.g. ignored run output): CI and fresh clones do not have those.
const REPO_FILES = new Set(ALL);
const REPO_DIRS = new Set(ALL.flatMap((f) => f.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
const ctx: LinkContext = { exists: (p) => { const n = p.replace(/\/+$/, ''); return REPO_FILES.has(n) || REPO_DIRS.has(n); }, read };
const specs = ALL.filter((f) => f.startsWith(`${SPECS_DIR}/`) && f.endsWith('.md') && !f.slice(SPECS_DIR.length + 1).includes('/'));
const linkScope = ALL.filter((f) =>
  f.endsWith('.md') &&
  ((!f.includes('/')) || f === 'config/README.md' || (f.startsWith('docs/') && !f.startsWith('docs/gates/'))));

// ---------- 對真實文檔的檢查 ----------

describe('docs-lint: 真實文檔', () => {
  it('相對連結與錨點全部有效', () => {
    const broken = linkScope.flatMap((f) => findBrokenLinks(f, read(f), ctx));
    expect(broken).toEqual([]);
  });

  it('每份 spec 前 6 行有狀態行', () => {
    const missing = specs.filter((f) => findStatusLine(read(f)) === undefined);
    expect(missing).toEqual([]);
  });

  it('spec 檔名都出現在 docs/superpowers/README.md 的連結中', () => {
    if (!ctx.exists('docs/superpowers/README.md')) return;
    const readme = read('docs/superpowers/README.md');
    const missing = specs.filter((f) => !indexMentions(readme, f.split('/').pop()!));
    expect(missing).toEqual([]);
  });

  it('design 不引用 plan，plan 前 15 行連到 spec', () => {
    const bad = specs.filter((f) => specLinksPlan(read(f)));
    expect(bad).toEqual([]);
    const plans = ALL.filter((f) => f.startsWith('docs/superpowers/plans/') && f.endsWith('.md'));
    const orphan = plans.filter((f) => !planLinksSpec(read(f)));
    expect(orphan).toEqual([]);
  });

  it('棘輪：spec 的狀態行長度、日期標題、內部黑話、本機路徑不超過基線', () => {
    const current: Record<string, SpecMetrics> = {};
    for (const f of specs) current[f] = computeMetrics(read(f));
    const existing: Baseline | undefined = existsSync(BASELINE_PATH)
      ? (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline)
      : undefined;
    if (process.env.UPDATE_DOCS_LINT_BASELINE === '1' && specs.length > 0) {
      writeFileSync(BASELINE_PATH, `${JSON.stringify(lowerBaseline(current, existing), null, 2)}\n`);
      return;
    }
    if (existing === undefined) return;
    const failures = specs.flatMap((f) => checkRatchet(f, current[f]!, existing));
    expect(failures).toEqual([]);
  });
});

// ---------- 負向自檢（純函式） ----------

describe('docs-lint: 純函式自檢', () => {
  const files: Record<string, string> = {
    'docs/a.md': '# 標題 A\n\n## 重複\n\n## 重複\n\n```\n# 程式碼標題\n```\n',
    'docs/b.md': '[x](a.md#標題-a) [y](a.md#重複-1) [z](a.md#程式碼標題) [w](missing.md) [v](a.md#nope) [u](https://example.test/#x) `[c](nope.md)`\n'
  };
  const mem: LinkContext = { exists: (p) => p in files, read: (p) => files[p] ?? '' };

  it('slug 與重複標題後綴', () => {
    expect(slugify('Hello, World_1 (x)')).toBe('hello-world_1-x');
    expect([...collectAnchors(files['docs/a.md']!)].sort()).toEqual(['重複', '重複-1', '標題-a'].sort());
  });

  it('失效連結被抓到，程式碼內與 URL 被略過', () => {
    const broken = findBrokenLinks('docs/b.md', files['docs/b.md']!, mem);
    expect(broken).toHaveLength(3);
    expect(broken.join('\n')).toContain('missing.md');
    expect(broken.join('\n')).toContain('#nope');
    expect(broken.join('\n')).toContain('#程式碼標題');
  });

  it('退役引擎資產的失效連結只豁免 docs/superpowers/ 下的歷史文件', () => {
    const retired = (path: string) => `[x](../../../${path})`;
    const spec = 'docs/superpowers/specs/x.md';
    expect(findBrokenLinks(spec, retired('apps/opencode-plugin/src/index.ts'), mem)).toEqual([]);
    expect(findBrokenLinks(spec, retired('product/opencode/opencode.json'), mem)).toEqual([]);
    expect(findBrokenLinks('docs/other.md', retired('apps/opencode-plugin/src/index.ts'), mem)).not.toEqual([]);
    expect(findBrokenLinks('README.md', '[x](apps/opencode-plugin/src/index.ts)', mem)).not.toEqual([]);
    expect(findBrokenLinks(spec, retired('apps/launcher/src/removed.ts'), mem)).not.toEqual([]);
  });

  it('狀態行與 plan/spec 規則', () => {
    expect(findStatusLine('# t\n\n狀態（2026-12-01）：x')).toBeDefined();
    expect(findStatusLine('# t\n\n\n\n\n\n\n狀態（2026-12-01）：x')).toBeUndefined();
    expect(specLinksPlan('see ../plans/x.md')).toBe(true);
    expect(planLinksSpec('# p\n[s](../specs/a.md)')).toBe(true);
    expect(planLinksSpec('# p\nnone')).toBe(false);
    expect(indexMentions('[a](specs/x-1.md)', 'x-1.md')).toBe(true);
    expect(indexMentions('x-1.md plain', 'x-1.md')).toBe(false);
  });

  it('棘輪：超過基線失敗、新檔以 0／160 為限、更新只往下', () => {
    const cur = computeMetrics('狀態（2026-12-01）：x\n## 標題 2026-12-01\n收口 切片 /tmp/a ses_abcdef12\n');
    expect(cur).toMatchObject({ datedHeadings: 1, internalJargon: 2, localPathsAndSessionIds: 2 });
    expect(checkRatchet('f.md', cur, { 'f.md': { ...cur } })).toEqual([]);
    expect(checkRatchet('f.md', cur, { 'f.md': { ...cur, internalJargon: 1 } })[0]).toContain('不要調高基線');
    expect(checkRatchet('new.md', cur, {})).toHaveLength(3);
    expect(checkRatchet('new.md', { ...cur, statusLineChars: 161 }, {}).join()).toContain('statusLineChars');
    const lowered = lowerBaseline({ 'f.md': { ...cur, internalJargon: 0 } }, { 'f.md': { ...cur, datedHeadings: 0 } });
    expect(lowered['f.md']).toMatchObject({ internalJargon: 0, datedHeadings: 0 });
  });
});
