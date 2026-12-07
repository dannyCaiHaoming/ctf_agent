import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 倉庫邊界 lint：不自建 provider 求解循環、OpenCode 只用公開接口、產品資產不含單題答案、測試資料只用合成值。
// 所有檢查在目錄或檔案不存在時直接略過。

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// 新增本機題目時補上（不分大小寫比對 product/** 的追蹤文字檔）。
const LOCAL_CHALLENGE_NAMES = [
  'EspressoCoffee', 'Fileury', 'MHGA', 'RustAction', 'Easy_Login', 'ezoj', 'throwback', 'mfw', 'seizurecipher', 'speed-web', 'wee1'
];

const PROVIDER_PACKAGES = [
  'openai', '@anthropic-ai/*', '@google/genai', '@google/generative-ai', '@mistralai/*', 'cohere-ai', 'langchain', '@langchain/*',
  'ai', '@ai-sdk/*', 'llamaindex', 'ollama', 'groq-sdk', 'together-ai'
];
const PROVIDER_HOSTS = ['api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com'];

// 與 apps/launcher/src/progress-ledger.ts 的 FLAG 同樣式（複製一份）。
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

export function subpathExported(exportsField: Record<string, unknown>, subpath: string): boolean {
  const key = subpath === '' ? '.' : `./${subpath}`;
  return Object.keys(exportsField).some((k) => {
    if (k === key) return true;
    const star = k.indexOf('*');
    return star !== -1 && key.startsWith(k.slice(0, star)) && key.endsWith(k.slice(star + 1));
  });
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

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isReservedIPv4(h) || h in ALLOWED_PUBLIC_IPS;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/\.(test|example|invalid)$/.test(h) || h === 'example' || h === 'test' || h === 'invalid') return true;
  if (/(^|\.)example\.(com|net|org)$/.test(h)) return true;
  return Object.keys(ALLOWED_HOSTS).some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

export function findBadHosts(text: string): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\bhttps?:\/\/(?:[^\s/@'"`<>]*@)?([A-Za-z0-9._-]+)/g)) {
    if (!hostAllowed(m[1]!)) bad.push(m[1]!);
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

  it('@opencode-ai 依賴為精確版本，匯入的 subpath 都在 exports 中', () => {
    const problems: string[] = [];
    for (const m of manifests) {
      const deps = depsOf(JSON.parse(readFileSync(join(REPO, m), 'utf8')) as Record<string, unknown>);
      for (const [name, v] of Object.entries(deps)) {
        if (name.startsWith('@opencode-ai/') && !isExactSemver(v)) problems.push(`${m}: ${name}@${v} 不是精確 semver`);
      }
    }
    const exportsCache = new Map<string, Record<string, unknown> | undefined>();
    for (const f of sourceFiles) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const spec of importSpecifiers(text)) {
        const mm = /^@opencode-ai\/([^/]+)(?:\/(.+))?$/.exec(spec);
        if (!mm) continue;
        const pkgName = mm[1]!;
        const pkgJson = join(REPO, 'node_modules/@opencode-ai', pkgName, 'package.json');
        if (!exportsCache.has(pkgName)) {
          exportsCache.set(pkgName, existsSync(pkgJson)
            ? ((JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: Record<string, unknown> }).exports)
            : undefined);
        }
        const exp = exportsCache.get(pkgName);
        if (exp && !subpathExported(exp, mm[2] ?? '')) problems.push(`${f}: ${spec} 不在 exports 中`);
      }
    }
    expect(problems).toEqual([]);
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

  it('tests/** 與 fixtures/** 只用保留範圍 IP、合成主機與佔位旗標', () => {
    const problems: string[] = [];
    for (const f of ALL.filter((x) => x.startsWith('tests/') || x.startsWith('fixtures/'))) {
      const text = readText(f);
      if (text === undefined) continue;
      for (const ip of findBadIps(text)) problems.push(`${f}: IP ${ip}`);
      for (const h of findBadHosts(text)) problems.push(`${f}: 主機 ${h}`);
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
    expect(isForbiddenProvider('@opencode-ai/sdk')).toBe(false);
    expect(importSpecifiers("import a from 'openai';\nconst b = require('ollama');\nawait import('x/y');\nexport * from './z'"))
      .toEqual(['openai', 'ollama', 'x/y', './z']);
    expect(packageNameOf('@scope/p/sub')).toBe('@scope/p');
    expect(packageNameOf('node:fs')).toBeUndefined();
  });

  it('OpenCode 版本與 exports', () => {
    expect(isExactSemver('1.19.0')).toBe(true);
    for (const v of ['^1.19.0', '~1.19.0', '*', 'git:x', 'github:a/b', 'file:../x', 'link:x', 'http://x']) expect(isExactSemver(v)).toBe(false);
    const exp = { '.': {}, './tool': {}, './v2/*': {} };
    expect(subpathExported(exp, '')).toBe(true);
    expect(subpathExported(exp, 'tool')).toBe(true);
    expect(subpathExported(exp, 'v2/client')).toBe(true);
    expect(subpathExported(exp, 'internal/secret')).toBe(false);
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

  it('旗標內容規則', () => {
    expect(findBadFlags('flag{synthetic-1} flag{} flag{{x}} flag{$' + '{y}')).toEqual([]);
    expect(findBadFlags(['flag', '{a1b2c3}'].join(''))).toEqual([['flag', '{a1b2c3'].join('')]);
    expect(findBadFlags('CTF{' + 'real_looking}')).toHaveLength(1);
  });
});
