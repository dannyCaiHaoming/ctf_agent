import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { workFiles } from '../../scripts/devloop/digest.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// 倉庫邊界 lint：不自建 provider 求解循環、Pi 只用公開接口、已移除的 OpenCode 與 effect 不得回來、產品資產不含單題答案、測試資料只用合成值。
// 所有檢查在目錄或檔案不存在時直接略過。

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temp = useTempCleanup();

// 新增本機題目時補上（不分大小寫比對 product/** 的追蹤文字檔）。
const LOCAL_CHALLENGE_NAMES = [
  'EspressoCoffee', 'Fileury', 'MHGA', 'RustAction', 'Easy_Login', 'ezoj', 'throwback', 'mfw', 'seizurecipher', 'speed-web', 'wee1'
];

const PROVIDER_PACKAGES = [
  'openai', '@anthropic-ai/*', '@google/genai', '@google/generative-ai', '@mistralai/*', 'cohere-ai', 'langchain', '@langchain/*',
  'ai', '@ai-sdk/*', 'llamaindex', 'ollama', 'groq-sdk', 'together-ai'
];
const PROVIDER_HOSTS = ['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com'];

// 與 apps/launcher/src/progress/redaction.ts 的 FLAG 同樣式（複製一份）。
const FLAG = /\b(?:flag|ctf|picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf)\{[^}\r\n]{1,512}\}/gi;

// tests/** 與 fixtures/** 的允許清單。
const ALLOWED_PUBLIC_IPS: Record<string, string> = {
  '151.101.1.140': 'dep-prefetch 測試：模擬「公網 DNS 結果」的固定解析值（私網拒絕規則的正向對照）',
  '93.184.216.34': 'dep-prefetch 測試：公網 IPv4 判定的正向樣本'
};
const ALLOWED_HOSTS: Record<string, string> = {
  'repo1.maven.org': '官方 Maven 套件來源（dep-prefetch 白名單測試）',
  'gds.oracle.com': 'JDK 官方下載來源（dep-prefetch 白名單測試）',
  '*.oraclecloud.com': 'Oracle 物件儲存下載來源與其子網域負向案例',
  'static.crates.io': 'crates 官方來源（crate-prefetch 測試）',
  'maven.apache.org': 'Maven 官方站（白名單負向案例）',
  'github.com': '非官方來源負向案例（白名單拒絕）',
  x: '單標籤佔位主機（scope 字串樣本）',
  t: '單標籤佔位主機（target-unreachable 事件樣本 origin）',
  evil: '單標籤佔位主機（scope 越界負向案例）'
};
/** 只在指定測試檔放行的官方端點（固定期望比對 config 範例）；其他 tests/** 與 fixtures/** 一律只能用合成主機。 */
const FILE_ALLOWED_HOSTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'tests/contract/pi-config-and-normalizer.test.ts': {
    'api.deepseek.com': 'config/pi.deepseek.example.json 的官方 API 端點',
    'dashscope.aliyuncs.com': 'config/pi.m1.example.json 的官方相容端點',
    'ark.cn-beijing.volces.com': 'config/pi.volcano-coding.example.json 的官方端點'
  }
};
const ALLOWED_FLAG_PREFIXES = ['synthetic', 'fictional', 'evil', 'right', 'wrong', 'proof', 'private', 'x'];
// 以程式碼字面量拼接旗標或格式化模板時的起始字元（空字串亦允許）。
const ALLOWED_FLAG_TEMPLATE_STARTS = ['{', '$', "'", '"', '`'];

// ---------- 純函式 ----------

export function matchesPackagePattern(name: string, pattern: string): boolean {
  return pattern.endsWith('/*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

export function isForbiddenProvider(name: string): boolean {
  return PROVIDER_PACKAGES.some((p) => matchesPackagePattern(name, p));
}

export function packageNameOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

export function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;
  for (const m of source.matchAll(re)) out.push(m[2]!);
  return out;
}

/** `[子模組目錄, facade]`：目錄是 facade 之下的層。 */
const LAYERED_DIRS: ReadonlyArray<readonly [string, string]> = [
  ['control', 'control-service'], ['dep-prefetch', 'dep-prefetch'], ['callback', 'callback-tools'], ['reliability', 'model-reliability'],
  ['experience', 'experience-store'], ['progress', 'progress-ledger'], ['launch', 'launch']
];

/** A submodule directory is a layer under its facade: any import or re-export of the facade (type-only, `export … from`, dynamic) is a cycle. */
export function importsFacade(source: string, facade: string): boolean {
  const target = new RegExp(`(?:^|/)${facade}(?:\\.[jt]s)?$`);
  return importSpecifiers(source).some((spec) => target.test(spec));
}

/**
 * V23 §2 `control/` 的分層：每個分層模組只能匯入這裡列出的分層模組（型別匯入與轉匯出也算），不在表中的模組不受限。
 * 檔案不存在的名稱也先列入，建立後即受檢。
 */
const CONTROL_BASE = ['audit-log', 'control-settings', 'constructor-options', 'usage-ledger', 'time-reserve'];
const CONTROL_STATES = ['dispatch-state', 'solver-lifecycle', 'resource-ledger'];
const CONTROL_LAYERS: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(CONTROL_BASE.map(name => [name, CONTROL_BASE])),
  'dispatch-state': CONTROL_BASE,
  'solver-lifecycle': [...CONTROL_BASE, 'dispatch-state'],
  'resource-ledger': [...CONTROL_BASE, 'dispatch-state', 'solver-lifecycle'],
  'evidence-facts': [...CONTROL_BASE, ...CONTROL_STATES],
  'control-facts': [...CONTROL_BASE, ...CONTROL_STATES, 'evidence-facts'],
  'process-recorder': [...CONTROL_BASE, ...CONTROL_STATES, 'evidence-facts'],
  'child-flows': [...CONTROL_BASE, ...CONTROL_STATES, 'evidence-facts', 'control-facts'],
  'session-roots': [...CONTROL_BASE, ...CONTROL_STATES, 'evidence-facts'],
  'http-access': [...CONTROL_BASE, ...CONTROL_STATES],
  'candidate-readiness': [...CONTROL_BASE, ...CONTROL_STATES],
  collaborators: CONTROL_BASE,
  // 組裝層：可引用所有模組型別，但沒有任何分層模組可以反過來匯入它。
  'host-bridge': [...CONTROL_BASE, ...CONTROL_STATES, 'evidence-facts', 'control-facts', 'process-recorder', 'session-roots', 'http-access', 'candidate-readiness', 'collaborators']
};

/** 唯讀判斷模組：與狀態機一樣全部同步，且類別不得有可變欄位。 */
const CONTROL_FACTS = ['evidence-facts', 'control-facts'];

/** The relative imports of `module` that point against the layer order. */
export function layerViolations(module: string, source: string): string[] {
  const allowed = CONTROL_LAYERS[module];
  if (!allowed) return [];
  return importSpecifiers(source).filter((spec) => {
    const target = spec.startsWith('.') ? spec.slice(spec.lastIndexOf('/') + 1).replace(/\.[jt]s$/, '') : '';
    return target !== module && Object.hasOwn(CONTROL_LAYERS, target) && !allowed.includes(target);
  });
}

/** V23 §4：狀態機沒有自己的佇列，全部同步；回傳這份原始碼裡違反的寫法（註解不算）。 */
export function asyncConstructs(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  return code.match(/\bawait\b|\basync\b|\.serial\(/g) ?? [];
}

/**
 * V23 §4：控制層只有 facade 的一條序列佇列。回傳以空的 `Promise.resolve()` 起頭、存成欄位或變數的串接點名稱。
 * （context 投影原有的逐 session 佇列寫在 `??` 之後，不屬於這個形狀。）
 */
export function queueSeeds(source: string): string[] {
  const found: string[] = [];
  const file = ts.createSourceFile('sample.ts', source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.initializer && /^Promise\.resolve\((undefined)?\)$/.test(node.initializer.getText(file)))
      found.push(node.name.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** 指定類別的私有欄位數，含 `private` 建構參數屬性。 */
export function privateFieldCount(source: string, className: string): number {
  const file = ts.createSourceFile('sample.ts', source, ts.ScriptTarget.Latest, true);
  const isPrivate = (node: ts.Declaration) => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) !== 0;
  const found = file.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === className);
  return (found?.members ?? []).reduce((count, member) => count +
    (ts.isPropertyDeclaration(member) && isPrivate(member) ? 1 : ts.isConstructorDeclaration(member) ? member.parameters.filter(isPrivate).length : 0), 0);
}

/** 類別上的欄位宣告與可改寫的建構參數屬性；唯讀判斷類別只能有 `private readonly` 依賴。 */
export function mutableClassState(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) for (const member of node.members) {
      if (ts.isPropertyDeclaration(member)) found.push(member.name.getText(file));
      if (ts.isConstructorDeclaration(member)) for (const p of member.parameters) {
        const flags = ts.getCombinedModifierFlags(p);
        if (flags & ts.ModifierFlags.ParameterPropertyModifier && !(flags & ts.ModifierFlags.Readonly)) found.push(p.name.getText(file));
      }
    }
    ts.forEachChild(node, visit);
  };
  const file = ts.createSourceFile('sample.ts', source, ts.ScriptTarget.Latest, true);
  visit(file);
  return found;
}

export function importsControlService(source: string): boolean {
  return importsFacade(source, 'control-service');
}

/** Top-level statements of a types-only module that would emit runtime code; comments are ignored, `import type`/`export type`/interfaces are allowed. */
export function runtimeDeclarations(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const runtime = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var|function|class|enum|abstract|async)\b|^export\s+default\b|^export\s*[{*]|^import\s+(?!type\b)/;
  return code.split('\n').filter((line) => runtime.test(line)).map((line) => line.trim());
}

export function depsOf(pkg: Record<string, unknown>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    Object.assign(merged, (pkg[key] ?? {}) as Record<string, string>);
  }
  return merged;
}

export function isExactSemver(v: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
}

/** Node exports resolution: an exact key wins, else the most specific `*` pattern; a `null` target excludes the subpath. */
export function subpathExported(exportsField: Record<string, unknown>, subpath: string): boolean {
  const key = subpath === '' ? '.' : `./${subpath}`;
  if (Object.hasOwn(exportsField, key)) return exportsField[key] !== null;
  const patterns = Object.keys(exportsField).filter((k) => {
    const star = k.indexOf('*');
    return star !== -1 && key.length >= k.length - 1 && key.startsWith(k.slice(0, star)) && key.endsWith(k.slice(star + 1));
  }).sort((x, y) => y.indexOf('*') - x.indexOf('*') || y.length - x.length);
  return patterns.length > 0 && exportsField[patterns[0]!] !== null;
}

/** OpenCode 的 npm scope；名稱拼接組成，本檔與測試資料才不會出現字面值。 */
const OPENCODE_SCOPE = ['@open', 'code'].join('');
/** WP-6B：OpenCode 執行期與 `effect` 已整個移除，任何依賴、匯入或 node_modules 路徑都不得再出現。 */
export function isRemovedRuntimePackage(name: string): boolean {
  return name.startsWith(`${OPENCODE_SCOPE}/`) || name.startsWith(`${OPENCODE_SCOPE}-ai/`) || name === 'opencode' || name === 'opencode-ai' || name === 'effect' || name.startsWith('@effect/');
}
/** `node_modules/<已移除套件>` written as a path (assembled from parts so this file never matches itself). */
const REMOVED_MODULE_PATH = new RegExp(['node_modules', `(?:${OPENCODE_SCOPE}(?:-ai)?/|@effect/|(?:opencode|opencode-ai|effect)(?![\\w-]))`].join('/'), 'g');
/** WP-6B 退役的路徑：目錄、設定檔與舊契約測試都不得重建（空目錄或未追蹤檔案也算）。回傳仍然存在的相對路徑。 */
export function retiredPathsPresent(root: string): string[] {
  const name = ['open', 'code'].join('');
  const entries = (dir: string, retired: (entry: string) => boolean) => existsSync(join(root, dir))
    ? readdirSync(join(root, dir)).filter(retired).map(entry => `${dir}/${entry}`) : [];
  return [
    ...[`apps/${name}-plugin`, `packages/${name}-bridge`, `product/${name}`].filter(path => existsSync(join(root, path))),
    ...entries('config', entry => entry.startsWith(`${name}.`)),
    ...entries('tests/contract', entry => entry.startsWith(name) && /\.(test|gate)\.ts$/.test(entry))
  ];
}
/** 鎖檔裡實際安裝的套件名稱（含巢狀安裝）；專案本身的 `""` 條目不算。 */
export function lockedPackageNames(lock: { packages?: Record<string, unknown> }): string[] {
  const marker = 'node_modules/';
  return Object.keys(lock.packages ?? {}).flatMap(key => { const at = key.lastIndexOf(marker); return at === -1 ? [] : [key.slice(at + marker.length)]; });
}
/** Pi SDK 與 typebox 一律精確版本：SDK 的小版本就可能改變事件與持久化語義。 */
export function isPinnedPiPackage(name: string): boolean {
  return name.startsWith('@earendil-works/pi-') || name === 'typebox';
}
/** `@earendil-works/pi-<pkg>[/<subpath>]` -> full package name and subpath. */
export function piImport(specifier: string): { packageName: string; subpath: string } | undefined {
  const m = /^(@earendil-works\/pi-[^/]+)(?:\/(.+))?$/.exec(specifier);
  return m ? { packageName: m[1]!, subpath: m[2] ?? '' } : undefined;
}
/** 直接引用 Pi 套件內部檔案的路徑（拼接組成，避免本檔命中）。 */
const PI_MODULE_PATH = new RegExp(['node_modules', '@earendil-works', ''].join('/'), 'g');
const PI_SDK_PACKAGES = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-ai', '@earendil-works/pi-agent-core'];
/** 受限目錄與它允許匯入的套件（另允許 `node:` 內建與不離開該目錄的相對路徑）。 */
const CONFINED_ROOTS: ReadonlyArray<readonly [root: string, packages: readonly string[]]> = [
  ['apps/pi-extension', [...PI_SDK_PACKAGES, 'typebox']],
  ['packages/pi-bridge', [...PI_SDK_PACKAGES, '@ctf/policy']]
];
/** 受限目錄裡只有指定檔案可以多匯入的套件：Worker 入口以 undici 公開的 dispatcher 掛在 provider 請求上。 */
const CONFINED_FILE_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  'packages/pi-bridge/src/worker-entry.ts': ['undici']
};
/** 受限目錄裡違反依賴邊界的匯入（型別匯入與轉匯出也算）。 */
export function confinedImportViolations(file: string, source: string, root: string, packages: readonly string[]): string[] {
  return importSpecifiers(source).filter((spec) => {
    if (spec.startsWith('node:')) return false;
    if (spec.startsWith('.')) return !posix.join(posix.dirname(file), spec).startsWith(`${root}/`);
    const name = packageNameOf(spec);
    return name === undefined || !packages.includes(name);
  });
}

/** A package's `exports`, or the reason it cannot be checked (missing package.json, missing or non-object exports). */
export function readExports(packageName: string, root = REPO): Record<string, unknown> | string {
  const pkgJson = join(root, 'node_modules', ...packageName.split('/'), 'package.json');
  if (!existsSync(pkgJson)) return `${packageName} 缺 package.json`;
  const exp = (JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: unknown }).exports;
  if (!exp || typeof exp !== 'object' || Array.isArray(exp)) return `${packageName} 缺 exports`;
  return exp as Record<string, unknown>;
}

export function isReservedIPv4(ip: string): boolean {
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true; // 非 IPv4（如版本號）
  const [a, b, c] = o as [number, number, number, number];
  return a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 2) || (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) ||
    a >= 224;
}

export function findBadIps(text: string): string[] {
  return [...text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g)]
    .map((m) => m[0])
    .filter((ip) => !isReservedIPv4(ip) && !(ip in ALLOWED_PUBLIC_IPS));
}

function hostAllowed(host: string, file: string): boolean {
  const h = host.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isReservedIPv4(h) || h in ALLOWED_PUBLIC_IPS;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/\.(test|example|invalid)$/.test(h) || h === 'example' || h === 'test' || h === 'invalid') return true;
  if (/(^|\.)example\.(com|net|org)$/.test(h)) return true;
  if (Object.hasOwn(FILE_ALLOWED_HOSTS[file] ?? {}, h)) return true;
  return Object.keys(ALLOWED_HOSTS).some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

/** `file` 是倉庫相對路徑；只有它對應的例外清單才生效，省略就只用全域清單。 */
export function findBadHosts(text: string, file = ''): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\bhttps?:\/\/(?:[^\s/@'"`<>]*@)?([A-Za-z0-9._-]+)/g)) {
    if (!hostAllowed(m[1]!, file)) bad.push(m[1]!);
  }
  return bad;
}

export function findBadFlags(text: string): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\b(?:flag|ctf)\{([^}\r\n]*)/gi)) {
    const body = m[1] ?? '';
    const ok = body === '' || ALLOWED_FLAG_TEMPLATE_STARTS.some((s) => body.startsWith(s)) ||
      ALLOWED_FLAG_PREFIXES.some((p) => body.startsWith(p));
    if (!ok) bad.push(m[0]);
  }
  return bad;
}

export function findFlagsOrChallengeNames(text: string): string[] {
  const hits = [...text.matchAll(FLAG)].map((m) => m[0]);
  const lower = text.toLowerCase();
  for (const n of LOCAL_CHALLENGE_NAMES) if (lower.includes(n.toLowerCase())) hits.push(n);
  return hits;
}

/**
 * 工作包紀錄的檔名與逐行內容。回傳只有檔案序號、行號（檔名為 0）與規則碼：命中的名稱不能再由測試日誌外流。
 * JSON 的 `\\uXXXX` 先還原，否則跳脫寫法可以避開比對。
 */
export function workRecordHits(files: ReadonlyArray<readonly [name: string, text: string | undefined]>): string[] {
  const unescape = (text: string) => text.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return files.flatMap(([name, text], index) => {
    const at = name === '' ? '#0' : `#${index + 1}`, hits = [name, ...text?.split('\n') ?? []].flatMap((line, i) => findFlagsOrChallengeNames(unescape(line)).length > 0 ? [`${at}:${i} name_or_flag`] : []);
    return text === undefined ? [...hits, `${at}:0 not_a_file`] : hits;
  });
}
/** 連結、特殊檔案與不可讀的項目沒有內容；不經過會跟隨連結的 `walk()`。 */
const workRecords = (root: string) => workFiles(root).map(({ name, content }) => [name, content?.toString('utf8')] as const);

// ---------- 檔案列舉 ----------

const SKIP_DIRS = new Set(['node_modules', 'dist', 'runs', 'external_labs', '.git', '__pycache__']);

function walk(rel: string, out: string[]): void {
  for (const name of readdirSync(join(REPO, rel))) {
    if (SKIP_DIRS.has(name)) continue;
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(join(REPO, r)).isDirectory()) walk(r, out);
    else out.push(r);
  }
}

function listFiles(): string[] {
  try {
    // Untracked (not ignored) files too: new test data must be checked before it is added.
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    const files = out.split('\0').filter(Boolean);
    if (files.length > 0) return files.filter((f) => existsSync(join(REPO, f)));
  } catch { /* 非 git 倉庫 */ }
  const files: string[] = [];
  walk('', files);
  return files;
}

function readText(rel: string): string | undefined {
  if (rel.split('/').includes('__pycache__')) return undefined;
  const buf = readFileSync(join(REPO, rel));
  if (buf.subarray(0, 8000).includes(0)) return undefined;
  return buf.toString('utf8');
}

const ALL = listFiles();
const sourceFiles = ALL.filter((f) => /^(apps|packages)\/.+\/src\/.+\.(ts|mts|js|mjs)$/.test(f));
const manifests = ALL.filter((f) => f === 'package.json' || /^(apps|packages)\/[^/]+\/package\.json$/.test(f));

// ---------- 對真實倉庫的檢查 ----------

describe('repo-boundaries: 真實倉庫', () => {
  it('不依賴也不匯入 provider SDK，不內嵌 provider 主機', () => {
    const problems: string[] = [];
    for (const m of manifests) {
      const deps = depsOf(JSON.parse(readFileSync(join(REPO, m), 'utf8')) as Record<string, unknown>);
      for (const name of Object.keys(deps)) if (isForbiddenProvider(name)) problems.push(`${m}: 依賴 ${name}`);
    }
    for (const f of sourceFiles) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const spec of importSpecifiers(text)) {
        const name = packageNameOf(spec);
        if (name && isForbiddenProvider(name)) problems.push(`${f}: 匯入 ${spec}`);
      }
      for (const h of PROVIDER_HOSTS) if (text.includes(h)) problems.push(`${f}: 內嵌主機 ${h}`);
    }
    expect(problems).toEqual([]);
  });

  it('退役的目錄、設定檔與舊契約測試沒有重建', () => {
    expect(retiredPathsPresent(REPO)).toEqual([]);
  });

  it('套件清單與 lockfile 沒有 OpenCode 與 effect', () => {
    const problems: string[] = [];
    for (const m of manifests) {
      const deps = depsOf(JSON.parse(readFileSync(join(REPO, m), 'utf8')) as Record<string, unknown>);
      for (const name of Object.keys(deps)) if (isRemovedRuntimePackage(name)) problems.push(`${m}: 依賴 ${name}`);
    }
    const locked = lockedPackageNames(JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')) as { packages?: Record<string, unknown> });
    expect(locked).toContain('typebox'); // 鎖檔解析不得落空
    for (const name of locked) if (isRemovedRuntimePackage(name)) problems.push(`package-lock.json: ${name}`);
    expect(problems).toEqual([]);
  });

  it('apps/、packages/ 與 tests/ 不匯入 OpenCode 與 effect，也不引用它們的 node_modules 路徑', () => {
    const problems: string[] = [];
    let checked = 0;
    for (const f of ALL.filter((x) => /^(apps|packages|tests)\/.+\.(ts|mts|cts|js|mjs|cjs)$/.test(x))) {
      const text = readText(f);
      if (text === undefined) continue;
      checked++;
      for (const spec of importSpecifiers(text)) {
        const name = packageNameOf(spec);
        if (name && isRemovedRuntimePackage(name)) problems.push(`${f}: 匯入 ${spec}`);
      }
      // Generated imports (`resolve('node_modules/<pkg>/...')`) are dependencies too.
      for (const m of text.matchAll(REMOVED_MODULE_PATH)) problems.push(`${f}: 路徑 ${m[0]}`);
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(100);
  });

  it('Pi SDK 與 typebox 依賴為精確版本，Pi 套件版本一致', () => {
    const problems: string[] = [];
    const piVersions = new Set<string>();
    let pinned = 0;
    for (const m of manifests) {
      const deps = depsOf(JSON.parse(readFileSync(join(REPO, m), 'utf8')) as Record<string, unknown>);
      for (const [name, v] of Object.entries(deps)) {
        if (!isPinnedPiPackage(name)) continue;
        pinned++;
        if (!isExactSemver(v)) problems.push(`${m}: ${name}@${v} 不是精確 semver`);
        if (piImport(name)) piVersions.add(v);
      }
    }
    expect(problems).toEqual([]);
    expect(pinned).toBeGreaterThanOrEqual(4); // pi-coding-agent、pi-ai、pi-agent-core、typebox
    expect([...piVersions]).toHaveLength(1);
  });

  it('undici 是精確版本的直接依賴', () => {
    const root = depsOf(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as Record<string, unknown>);
    expect(isExactSemver(root.undici ?? '')).toBe(true);
  });

  it('apps/、packages/、tests/ 匯入的 @earendil-works/pi-* subpath 都在套件 exports 中，且不引用套件內部路徑', () => {
    const problems: string[] = [];
    const exportsCache = new Map<string, Record<string, unknown> | string>();
    let checked = 0;
    for (const f of ALL.filter((x) => /^(apps|packages|tests)\/.+\.(ts|mts|cts|js|mjs|cjs)$/.test(x))) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const spec of importSpecifiers(text)) {
        const target = piImport(spec);
        if (!target) continue;
        checked++;
        if (!exportsCache.has(target.packageName)) exportsCache.set(target.packageName, readExports(target.packageName));
        const exp = exportsCache.get(target.packageName)!;
        if (typeof exp === 'string') problems.push(`${f}: ${spec}: ${exp}`);
        else if (!subpathExported(exp, target.subpath)) problems.push(`${f}: ${spec} 不在 ${target.packageName} 的 exports 中`);
      }
      for (const m of text.matchAll(PI_MODULE_PATH)) problems.push(`${f}: 路徑 ${m[0]}`);
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(0);
  });

  it('apps/pi-extension/ 與 packages/pi-bridge/ 只匯入允許的套件與目錄內檔案，contracts.ts 只含型別', () => {
    const problems: string[] = [];
    for (const [root, packages] of CONFINED_ROOTS) {
      for (const f of sourceFiles.filter((x) => x.startsWith(`${root}/src/`))) {
        const text = readText(f);
        if (text === undefined) continue;
        for (const spec of confinedImportViolations(f, text, root, [...packages, ...CONFINED_FILE_PACKAGES[f] ?? []])) problems.push(`${f}: 匯入 ${spec}`);
        if (root === 'apps/pi-extension' && !f.endsWith('/entry.ts') && importsFacade(text, 'index')) problems.push(`${f}: 匯入 index`);
      }
    }
    const contracts = 'packages/pi-bridge/src/contracts.ts';
    expect(sourceFiles).toContain(contracts);
    for (const line of runtimeDeclarations(readText(contracts) ?? '')) problems.push(`${contracts}: runtime 宣告 ${line}`);
    expect(problems).toEqual([]);
  });

  it('apps/launcher/src/control/** 不匯入 control-service（含 type-only 與轉匯出），types.ts 只含型別宣告', () => {
    expect(ALL).toContain('apps/launcher/src/control/types.ts');
    const problems: string[] = [];
    for (const [dir, facade] of LAYERED_DIRS) {
      const files = ALL.filter((f) => f.startsWith(`apps/launcher/src/${dir}/`) && f.endsWith('.ts'));
      expect(files.length, dir).toBeGreaterThan(0);
      for (const f of files) {
        const text = readText(f);
        if (text === undefined) continue;
        if (importsFacade(text, facade)) problems.push(`${f}: 匯入 ${facade}`);
        if (dir === 'control' && f.endsWith('/types.ts')) for (const line of runtimeDeclarations(text)) problems.push(`${f}: runtime 宣告 ${line}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('apps/launcher/src/control/** 的分層模組不往上匯入', () => {
    const problems: string[] = [];
    let checked = 0;
    for (const f of ALL.filter((x) => x.startsWith('apps/launcher/src/control/') && x.endsWith('.ts'))) {
      const module = f.slice(f.lastIndexOf('/') + 1, -'.ts'.length);
      const text = CONTROL_LAYERS[module] ? readText(f) : undefined;
      if (text === undefined) continue;
      checked++;
      for (const spec of layerViolations(module, text)) problems.push(`${f}: 匯入 ${spec}`);
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThanOrEqual(CONTROL_BASE.length);
  });

  it('product/** 不含旗標樣式字串與本機題目名稱', () => {
    const problems: string[] = [];
    for (const f of ALL.filter((x) => x.startsWith('product/'))) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const h of findFlagsOrChallengeNames(text)) problems.push(`${f}: ${h}`);
    }
    expect(problems).toEqual([]);
  });

  it('docs/superpowers/work/** 的檔名與內容不含旗標樣式字串與本機題目名稱', () => {
    expect(workRecordHits(workRecords(REPO))).toEqual([]);
  });

  it('tests/** 與 fixtures/** 只用保留範圍 IP、合成主機與佔位旗標', () => {
    const problems: string[] = [];
    for (const f of ALL.filter((x) => x.startsWith('tests/') || x.startsWith('fixtures/'))) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const ip of findBadIps(text)) problems.push(`${f}: IP ${ip}`);
      for (const h of findBadHosts(text, f)) problems.push(`${f}: 主機 ${h}`);
      for (const fl of findBadFlags(text)) problems.push(`${f}: 旗標 ${fl}`);
    }
    expect(problems).toEqual([]);
  });
});

// ---------- 負向自檢（純函式；違規樣本以拼接構成，避免自身被掃描命中） ----------

describe('repo-boundaries: 純函式自檢', () => {
  const dot = (...n: number[]) => n.join('.');

  it('provider 套件與匯入', () => {
    expect(isForbiddenProvider('openai')).toBe(true);
    expect(isForbiddenProvider('@anthropic-ai/sdk')).toBe(true);
    expect(isForbiddenProvider('ai')).toBe(true);
    expect(isForbiddenProvider('aixyz')).toBe(false);
    expect(isForbiddenProvider(`${OPENCODE_SCOPE}-ai/sdk`)).toBe(false);
    expect(isForbiddenProvider(`${OPENCODE_SCOPE}/client`)).toBe(false);
    expect(importSpecifiers("import a from 'openai';\nconst b = require('ollama');\nawait import('x/y');\nexport * from './z'"))
      .toEqual(['openai', 'ollama', 'x/y', './z']);
    expect(packageNameOf('@scope/p/sub')).toBe('@scope/p');
    expect(packageNameOf('node:fs')).toBeUndefined();
  });

  it('已移除套件的名稱、匯入、路徑與鎖檔判定', () => {
    for (const name of [`${OPENCODE_SCOPE}/client`, `${OPENCODE_SCOPE}/plugin`, `${OPENCODE_SCOPE}/sdk`, `${OPENCODE_SCOPE}/core`, `${OPENCODE_SCOPE}-ai/sdk`, `${OPENCODE_SCOPE}-ai/plugin`, 'opencode', 'opencode-ai', 'effect', '@effect/platform-node'])
      expect(isRemovedRuntimePackage(name), name).toBe(true);
    for (const name of ['effect-ts', 'effects', 'zod', `${OPENCODE_SCOPE}x/x`, 'opencode-extra', '@ctf/pi-bridge']) expect(isRemovedRuntimePackage(name), name).toBe(false);
    const sample = ['import a from ', "'", `${OPENCODE_SCOPE}-ai/plugin`, "';"].join('');
    expect(importSpecifiers(sample).map(packageNameOf).filter((n): n is string => !!n).some(isRemovedRuntimePackage)).toBe(true);
    const mod = (pkg: string) => ['node_modules', pkg].join('/');
    const paths = [`${OPENCODE_SCOPE}/core/x`, `${OPENCODE_SCOPE}-ai/plugin`, `${OPENCODE_SCOPE}/client/dist/x.js`, 'effect', 'effect/dist/x.js', '@effect/platform-node', 'opencode-ai/bin', 'effect-ts', 'typebox', 'effects'].map(mod).join(' ');
    expect([...paths.matchAll(REMOVED_MODULE_PATH)]).toHaveLength(7);
    expect(lockedPackageNames({ packages: { '': {}, [mod('effect')]: {}, [`${mod('a')}/${mod('@b/c')}`]: {} } })).toEqual(['effect', '@b/c']);
  });

  it('版本與 exports 解析', () => {
    expect(isExactSemver('1.19.0')).toBe(true);
    expect(isExactSemver('2.5.1')).toBe(true);
    for (const v of ['^1.19.0', '~1.19.0', '*', 'git:x', 'github:a/b', 'file:../x', 'link:x', 'http://x']) expect(isExactSemver(v)).toBe(false);
    expect(readExports('@earendil-works/does-not-exist')).toBe('@earendil-works/does-not-exist 缺 package.json');
    expect(typeof readExports('@earendil-works/pi-ai')).toBe('object');
    expect(subpathExported(readExports('@earendil-works/pi-ai') as Record<string, unknown>, 'compat')).toBe(true);
    expect(subpathExported({ '.': {}, './x/*': {}, './x/private/*': null }, 'x/private/a')).toBe(false);
    expect(subpathExported({ '.': {}, './x/*': {}, './x/private/*': null }, 'x/public/a')).toBe(true);
    const exp = { '.': {}, './tool': {}, './v2/*': {} };
    expect(subpathExported(exp, '')).toBe(true);
    expect(subpathExported(exp, 'tool')).toBe(true);
    expect(subpathExported(exp, 'v2/client')).toBe(true);
    expect(subpathExported(exp, 'internal/secret')).toBe(false);
  });

  it('Pi 版本、exports 與依賴邊界', () => {
    for (const name of ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', 'typebox']) expect(isPinnedPiPackage(name), name).toBe(true);
    for (const name of ['@earendil-works/other', 'typebox-extra', 'effect']) expect(isPinnedPiPackage(name), name).toBe(false);
    expect(piImport('@earendil-works/pi-ai/compat')).toEqual({ packageName: '@earendil-works/pi-ai', subpath: 'compat' });
    expect(piImport('typebox')).toBeUndefined();
    const exp = readExports('@earendil-works/pi-coding-agent') as Record<string, unknown>;
    expect(subpathExported(exp, '')).toBe(true);
    expect(subpathExported(exp, 'dist/core/agent-session.js')).toBe(false);
    expect([...`resolve('node_modules/${'@earendil-works'}/pi-ai/dist/index.js')`.matchAll(PI_MODULE_PATH)]).toHaveLength(1);
    const [, bridge] = CONFINED_ROOTS[1]!, [, extension] = CONFINED_ROOTS[0]!;
    const violations = (source: string, packages: readonly string[] = bridge) => confinedImportViolations('packages/pi-bridge/src/a.ts', source, 'packages/pi-bridge', packages);
    for (const sample of ["import { a } from './contracts.js';", "import { b } from 'node:fs';", "import type { C } from '@earendil-works/pi-ai/compat';", "import { d } from '@ctf/policy';"])
      expect(violations(sample), sample).toEqual([]);
    for (const sample of ["import { a } from 'fs';", "import { z } from 'zod';", "import { x } from '../../../apps/launcher/src/x.js';", "export * from '@ctf/local-target';",
      "const m = await import('../../policy/src/index.js');", "import { t } from 'typebox';", "import { r } from '/abs/x.js';",
      "import { Agent } from 'undici';", "import { Agent } from 'undici/lib/dispatcher/agent.js';"])
      expect(violations(sample), sample).toHaveLength(1);
    expect(violations("import { d } from '@ctf/policy';", extension)).toHaveLength(1);
    expect(violations("import { T } from 'typebox';", extension)).toEqual([]);
  });

  it('control/ 分層：control-service 匯入與 types.ts runtime 宣告', () => {
    for (const sample of ["import { ControlService } from '../control-service.js';", "import type { Role } from '../control-service.js';", "export type { Role } from '../control-service';",
      "export * from '../control-service.js';", "const m = await import('../control-service.js');"])
      expect(importsControlService(sample), sample).toBe(true);
    for (const sample of ["import type { Role } from './policy.js';", "import { x } from '../control-service-extra.js';", "import { y } from '../workbook.js';"])
      expect(importsControlService(sample), sample).toBe(false);
    for (const [, facade] of LAYERED_DIRS) {
      for (const sample of [`import { a } from '../${facade}.js';`, `import type { A } from '../${facade}.js';`, `export * from '../${facade}';`, `await import('../${facade}.js');`])
        expect(importsFacade(sample, facade), sample).toBe(true);
    }
    for (const [sample, facade] of [["import { a } from '../dep-prefetch/types.js';", 'dep-prefetch'], ["import { a } from './requests.js';", 'callback-tools'],
      ["import { a } from '../model-reliability-extra.js';", 'model-reliability']] as const)
      expect(importsFacade(sample, facade), sample).toBe(false);
    for (const sample of ['export const X = 1;', 'const y = 2;', 'export function f() {}', 'export class C {}', 'export enum E { A }', 'export default 1;', 'export { a };', "export * from './a.js';",
      "import { a } from './a.js';", 'export const enum K { A }', 'export async function g() {}', 'let z = 1;'])
      expect(runtimeDeclarations(sample), sample).toHaveLength(1);
    const typesOnly = ["import type { A } from './a.js';", "export type { A } from './a.js';", 'export type B = { x: number };', 'export interface C {', '  const inner: number;', '}',
      '/** const doc */', '// const note', '/*', 'const block', '*/'].join('\n');
    expect(runtimeDeclarations(typesOnly)).toEqual([]);
  });

  it('control/ 分層：匯入方向', () => {
    for (const [module, sample] of [['audit-log', "import type { A } from './dispatch-state.js';"], ['time-reserve', "import type { A } from './solver-lifecycle.js';"], ['control-settings', "export * from './control-facts';"],
      ['dispatch-state', "import { a } from './solver-lifecycle.js';"], ['solver-lifecycle', "const m = await import('./resource-ledger.js');"],
      ['resource-ledger', "type A = import('./control-facts.js').A;"], ['control-facts', "import { a } from './child-flows.js';"],
      ['process-recorder', "import type { A } from './control-facts.js';"], ['child-flows', "export type { A } from './process-recorder.js';"],
      ['evidence-facts', "import type { A } from './control-facts.js';"], ['resource-ledger', "import { a } from './evidence-facts.js';"]] as const)
      expect(layerViolations(module, sample), `${module}: ${sample}`).toHaveLength(1);
    for (const [module, sample] of [['dispatch-state', "import { AuditLog } from './audit-log.js';"], ['solver-lifecycle', "import type { A } from './dispatch-state.js';"],
      ['resource-ledger', "import { a } from './solver-lifecycle.js';"], ['control-facts', "import { a } from './resource-ledger.js';"],
      ['child-flows', "import { a } from './control-facts.js';"], ['audit-log', "import type { Binding } from './types.js';"],
      ['control-facts', "import type { A } from './evidence-facts.js';"], ['process-recorder', "import type { A } from './evidence-facts.js';"],
      ['audit-log', "import { a } from 'dispatch-state';"], ['solver-tools', "import { a } from '../child-flows.js';"]] as const)
      expect(layerViolations(module, sample), `${module}: ${sample}`).toEqual([]);
  });

  it('control/ 分層：狀態機全部同步', () => {
    for (const name of CONTROL_STATES) {
      const path = join(REPO, `apps/launcher/src/control/${name}.ts`);
      if (existsSync(path)) expect(asyncConstructs(readFileSync(path, 'utf8')), name).toEqual([]);
    }
    for (const sample of ['await x();', 'const f = async () => 1;', 'this.host.serial(() => 1);']) expect(asyncConstructs(sample), sample).toHaveLength(1);
    expect(asyncConstructs('// await\n/* async .serial( */\nconst serialNo = 1; // await')).toEqual([]);
  });

  it('control/ 分層：唯讀判斷類別全部同步、沒有可變欄位', () => {
    for (const name of CONTROL_FACTS) {
      const source = readFileSync(join(REPO, `apps/launcher/src/control/${name}.ts`), 'utf8');
      expect(asyncConstructs(source), name).toEqual([]);
      expect(mutableClassState(source), name).toEqual([]);
    }
    for (const sample of ['class A { private x = 1; }', 'class A { private readonly m = new Map(); }', 'class A { constructor(private deps: D) {} }'])
      expect(mutableClassState(sample), sample).toHaveLength(1);
    expect(mutableClassState('class A { constructor(private readonly deps: D) {} private get options() { return this.deps.options(); } }')).toEqual([]);
  });

  it('control/ 分層：ProcessRecorder 沒有自己的佇列', () => {
    const source = readFileSync(join(REPO, 'apps/launcher/src/control/process-recorder.ts'), 'utf8');
    expect(source).not.toContain('serial(');
  });

  it('control/ 分層：只有 control-service 建立序列佇列', () => {
    for (const f of ALL.filter((x) => x.startsWith('apps/launcher/src/control/') && x.endsWith('.ts'))) {
      const text = readText(f);
      if (text !== undefined) expect(queueSeeds(text), f).toEqual([]);
    }
    expect(queueSeeds(readFileSync(join(REPO, 'apps/launcher/src/control-service.ts'), 'utf8'))).toEqual(['tail']);
    expect(queueSeeds('class A { private q: Promise<unknown> = Promise.resolve(); }')).toEqual(['q']);
  });

  it('control-service 維持精簡：行數與私有欄位上限', () => {
    const source = readFileSync(join(REPO, 'apps/launcher/src/control-service.ts'), 'utf8');
    expect(source.split('\n').length - 1).toBeLessThanOrEqual(1000);
    const fields = privateFieldCount(source, 'ControlService');
    expect(fields).toBeGreaterThan(0);
    expect(fields).toBeLessThan(20);
    expect(privateFieldCount('class A { private a = 1; b = 2; constructor(private readonly c: C, d: D) {} }', 'A')).toBe(2);
  });

  it('產品資產：旗標樣式與題目名稱', () => {
    expect(findFlagsOrChallengeNames(`see ${'flag'}{abc}`)).toHaveLength(1);
    expect(findFlagsOrChallengeNames('Solved EspressoCoffee')).toEqual(['EspressoCoffee']);
    expect(findFlagsOrChallengeNames('plain text about flags')).toEqual([]);
  });

  it('IP 規則', () => {
    expect(findBadIps(`a ${dot(127, 0, 0, 1)} ${dot(192, 0, 2, 10)} ${dot(198, 18, 0, 1)} ${dot(151, 101, 1, 140)}`)).toEqual([]);
    expect(findBadIps(`x ${dot(8, 8, 8, 8)} y`)).toEqual([dot(8, 8, 8, 8)]);
    expect(findBadIps('version 1.2.3.4.5')).toEqual([]);
  });

  it('主機規則', () => {
    expect(findBadHosts('http://localhost:1 https://a.example.test/x https://sub.example.com http://user:pw@127.0.0.1:80/ https://repo1.maven.org/a')).toEqual([]);
    expect(findBadHosts(`https://${['real', 'target', 'io'].join('.')}/x`)).toEqual(['real.target.io']);
    expect(findBadHosts(`http://${dot(8, 8, 8, 8)}/`)).toEqual([dot(8, 8, 8, 8)]);
    const lookalike = ['notoracle', 'cloud.com'].join(''); // built at runtime so this file's own scan stays clean
    expect(findBadHosts(`https://${lookalike}`)).toEqual([lookalike]);
  });

  it('主機規則：官方端點只在指定的固定期望測試檔放行', () => {
    const allowedIn = 'tests/contract/pi-config-and-normalizer.test.ts';
    // 主機名以陣列拼接，本檔自身的掃描才不會命中。
    const official = [['api', 'deepseek', 'com'], ['dashscope', 'aliyuncs', 'com'], ['ark', 'cn-beijing', 'volces', 'com']].map(parts => parts.join('.'));
    for (const host of official) {
      expect(findBadHosts(`https://${host}/v1`, allowedIn), host).toEqual([]);
      for (const other of ['tests/contract/pi-launch.test.ts', 'fixtures/synthetic.json', ''])
        expect(findBadHosts(`https://${host}/v1`, other), `${host} in ${other}`).toEqual([host]);
      // 例外只認完整主機名，不擴及子網域。
      const sub = ['sub', host].join('.');
      expect(findBadHosts(`https://${sub}`, allowedIn), host).toEqual([sub]);
    }
  });

  it('退役路徑：目錄、設定檔與舊契約測試任一重建都檢出，其他檔案不算', () => {
    const root = temp.tempDir('retired-paths-'), name = ['open', 'code'].join('');
    const write = (path: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), ''); };
    for (const path of ['config/pi.m1.example.json', 'tests/contract/pi-launch.test.ts', `tests/contract/${name}-notes.md`, `apps/pi-extension/src/${name}.ts`]) write(path);
    expect(retiredPathsPresent(root)).toEqual([]);
    const retired = [`apps/${name}-plugin`, `packages/${name}-bridge`, `product/${name}`];
    for (const path of retired) mkdirSync(join(root, path), { recursive: true });
    const files = [`config/${name}.m1.example.json`, `tests/contract/${name}-v2-plugin.test.ts`, `tests/contract/${name}.test.ts`];
    for (const path of files) write(path);
    expect(retiredPathsPresent(root).sort()).toEqual([...retired, ...files].sort());
  });

  it('工作包紀錄：命中檔名、內容與跳脫寫法，訊息不含命中的名稱', () => {
    const name = LOCAL_CHALLENGE_NAMES[0]!, escaped = `\\u${name.charCodeAt(0).toString(16).padStart(4, '0')}${name.slice(1)}`;
    const hits = workRecordHits([['WP-20261226-01.json', '{\n"title": "合成"\n}'], [`${name}.json`, `a\n${name.toUpperCase()}\n${escaped}`], ['x', 'flag{synthetic-1}']]);
    expect(hits).toEqual(['#2:0 name_or_flag', '#2:2 name_or_flag', '#2:3 name_or_flag', '#3:1 name_or_flag']);
  });

  it('工作包紀錄：連到倉庫外的檔案與目錄只回報，不讀內容、不列檔名', () => {
    const name = LOCAL_CHALLENGE_NAMES[0]!, base = temp.tempDir('work-links-'), outside = join(base, 'outside'), work = join(base, 'repo/docs/superpowers/work');
    mkdirSync(outside); mkdirSync(work, { recursive: true });
    writeFileSync(join(outside, `${name}.json`), name);
    writeFileSync(join(work, 'WP-20261226-01.json'), '{}');
    symlinkSync(join(outside, `${name}.json`), join(work, 'WP-20261226-02.json'));
    symlinkSync(outside, join(work, 'signals'));
    expect(workRecordHits(workRecords(join(base, 'repo')))).toEqual(['#2:0 not_a_file', '#3:0 not_a_file']);
  });

  it('旗標內容規則', () => {
    expect(findBadFlags('flag{synthetic-1} flag{} flag{{x}} flag{$' + '{y}')).toEqual([]);
    expect(findBadFlags(['flag', '{a1b2c3}'].join(''))).toEqual([['flag', '{a1b2c3'].join('')]);
    expect(findBadFlags('CTF{' + 'real_looking}')).toHaveLength(1);
  });
});

// V23：測試只能經 helpers/control-service-internals.ts 取得 ControlService 私有成員，狀態搬移時才只需改那一檔。
// 判斷靠型別檢查器，只抓「由 ControlService 型別出發」的逃逸寫法，以免同名的一般屬性誤報；
// 已經宣告成 any 的值（例如回傳 any 的 fixture）追蹤不到，這是刻意接受的漏報。
function findPrivateAccessBypasses(): { problems: string[]; privateNames: number; scanned: number } {
  const servicePath = join(REPO, 'apps/launcher/src/control-service.ts');
  const helperPath = join(REPO, 'tests/contract/helpers/control-service-internals.ts');
  const config = ts.getParsedCommandLineOfConfigFile(join(REPO, 'tsconfig.json'), { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, ' ')); } })!;
  const files = config.fileNames.filter(f => f.startsWith(join(REPO, 'tests/contract/')) && f !== helperPath);
  const program = ts.createProgram(files, config.options);
  const checker = program.getTypeChecker();
  const serviceClass = program.getSourceFile(servicePath)!.statements
    .find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === 'ControlService')!;
  const privateNames = new Set([...checker.getTypeAtLocation(serviceClass.name!).getProperties()]
    .filter(p => p.declarations?.some(d => ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Private)).map(p => p.name));
  const isService = (e: ts.Expression) => checker.getTypeAtLocation(e).symbol?.declarations?.includes(serviceClass) === true;
  const literal = (e: ts.Expression | undefined) => e && ts.isStringLiteralLike(e) ? e.text : undefined;
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) ? unwrap(e.expression) : e;
  /** 轉型後立刻取公開成員不算逃逸。 */
  const readsPublicMember = (cast: ts.Node): boolean => {
    let node = cast;
    while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression.getText() === 'vi.spyOn' && parent.arguments[0] === node) {
      const name = literal(parent.arguments[1]);
      return name !== undefined && !privateNames.has(name);
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return !privateNames.has(parent.name.text);
    const key = ts.isElementAccessExpression(parent) && parent.expression === node ? literal(parent.argumentExpression) : undefined;
    return key !== undefined && !privateNames.has(key);
  };
  const problems: string[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const report = (node: ts.Node) => problems.push(
      `${file.slice(REPO.length + 1)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText().slice(0, 80)}`);
    const visit = (node: ts.Node): void => {
      if (ts.isAsExpression(node) && isService(unwrap(node)) && !(ts.isAsExpression(node.parent))) {
        const type = checker.getTypeAtLocation(node);
        const erased = (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 && !readsPublicMember(node);
        const reshaped = !isService(node) && type.getProperties().some(p => privateNames.has(p.name));
        if (erased || reshaped) report(node);
      }
      if (ts.isElementAccessExpression(node) && isService(node.expression) && privateNames.has(literal(node.argumentExpression) ?? '')) report(node);
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText();
        const [target, key] = node.arguments;
        if (target && isService(target)) {
          if (callee === 'Object.getPrototypeOf') report(node);
          if ((callee === 'Reflect.get' || callee === 'Reflect.set') && privateNames.has(literal(key) ?? '')) report(node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { problems, privateNames: privateNames.size, scanned: files.length };
}

describe('repo-boundaries: ControlService 私有成員存取', () => {
  // 建立型別檢查器需數秒，負載下會超過預設 timeout。
  it('tests/contract 只有 internals helper 能取得私有成員', { timeout: 60_000 }, () => {
    const { problems, privateNames, scanned } = findPrivateAccessBypasses();
    expect(privateNames).toBeGreaterThan(0);
    expect(scanned).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});
