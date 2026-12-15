import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { HttpRefused } from '../../apps/launcher/src/http-tools.js';
import { collectLayer } from '../../apps/launcher/src/launch.js';
import { loadInstalledSkills, type InstalledSkill } from '../../apps/launcher/src/method-index.js';
import {
  buildWebKnowledgeBlock, detectWebHttpHeaderReasons, detectWebMaterialSignals, fitCriticWebKnowledgeBlock, fitWebKnowledgeBlock,
  summarizeWebCandidateAudit, summarizeWebKnowledgeLifecycle, WEB_GUIDANCE_SKILLS, WEB_KNOWLEDGE_ADVISORY_NOTE, WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES,
  WEB_REASON_CODES, WEB_REASON_REFS, zipEntryNames, type WebKnowledgeBlock, type WebKnowledgeCandidate
} from '../../apps/launcher/src/web-knowledge-guidance.js';
import { effectiveContext, loadReleaseProfile, webKnowledgeGuidanceEnabled, type ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';
import type { PreparedChallenge } from '../../apps/launcher/src/run-prep.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRODUCT_DIR = join(REPO_ROOT, 'product');
const HEADER = '[CTF investigation context]\n';
const SECRET = 'S3CR3T-V5-COOKIE-VALUE';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2NSJ9.c2lnbmF0dXJlX3Y1';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); vi.useRealTimers(); });
const makeTempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

async function copyRealSkillsTo(skillRoot: string): Promise<void> {
  for (const item of (await collectLayer(PRODUCT_DIR)).filter(i => i.target.startsWith('skills/'))) {
    const dest = join(skillRoot, item.target.slice('skills/'.length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(item.source, dest);
  }
}
let realSkills: InstalledSkill[] | undefined;
async function installedSkills(): Promise<InstalledSkill[]> {
  if (realSkills) return realSkills;
  const root = mkdtempSync(join(tmpdir(), 'v5-skills-'));
  try { await copyRealSkillsTo(join(root, 'skills')); realSkills = await loadInstalledSkills(join(root, 'skills')); } finally { rmSync(root, { recursive: true, force: true }); }
  return realSkills;
}

// ---- Synthetic, inert ZIP layouts (never decompressed; only entry names are read). ----
const local = (name: string) => { const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(name.length, 26); return Buffer.concat([h, Buffer.from(name)]); };
const central = (name: string, length = name.length) => { const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(length, 28); return Buffer.concat([h, Buffer.from(name)]); };
const eocd = () => { const b = Buffer.alloc(22); b.writeUInt32LE(0x06054b50, 0); return b; };
const zip = (entries: string[]) => Buffer.concat([...entries.map(local), ...entries.map(n => central(n)), eocd()]);
/** First local entry is neutral; the stack markers sit only in the central directory past the 8,192-byte prefix. */
const zipTailOnly = (markers: string[]) => Buffer.concat([local('readme.txt'), Buffer.alloc(20_000), central('readme.txt'), ...markers.map(n => central(n)), eocd()]);

const WEB_TARGET = { protocol: 'http', url: 'http://127.0.0.1:8080/', host: '127.0.0.1', port: 8080 } as unknown as PreparedChallenge['target'];
type Files = Record<string, Buffer | string>;
function makeChallenge(id: string, files: Files, target: PreparedChallenge['target'] = WEB_TARGET): PreparedChallenge {
  const dir = join(makeTempDir(`v5-${id}-`), 'materials');
  mkdirSync(dir, { recursive: true });
  const materials = Object.entries(files).map(([name, content]) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    writeFileSync(join(dir, name), bytes);
    return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  });
  return { id, title: null, target, reachability: null, materials, materialsDir: dir } as PreparedChallenge;
}
const signals = (files: Files, target: PreparedChallenge['target'] = WEB_TARGET) => detectWebMaterialSignals(makeChallenge('t', files, target));
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

describe('V5-1 web-knowledge-guidance: static materials', () => {
  it('maps the six material classes by file name, and Python / Node framework imports by bounded source prefix', async () => {
    expect(await signals({ 'app.jar': 'x', 'pom.xml': '<project/>' })).toEqual(['material_jvm_stack']);
    expect(await signals({ 'Main.java': 'class Main {}', 'build.gradle.kts': '' + 'plugins {}' })).toEqual(['material_jvm_stack']);
    expect(await signals({ 'requirements.txt': 'flask==3.0\n' })).toEqual(['material_python_web']);
    expect(await signals({ 'app.py': 'import os\nfrom flask import Flask\napp = Flask(__name__)\n' })).toEqual(['material_python_web']);
    expect(await signals({ 'index.php': '<?php echo 1;', 'composer.json': '{}' })).toEqual(['material_php_web']);
    expect(await signals({ 'package.json': '{"name":"x"}' })).toEqual(['material_js_node_web']);
    expect(await signals({ 'server.js': "const express = require('express');\n" })).toEqual(['material_js_node_web']);
    expect(await signals({ 'page.mjs': "import { createServer } from 'next/dist/server';\n" })).toEqual(['material_js_node_web']);
    expect(await signals({ 'Dockerfile': 'FROM scratch\n', 'application.properties': 'a=b' })).toEqual(['material_build_or_config']);
    expect(await signals({ 'nginx.conf': 'events {}', 'Caddyfile': ':80' })).toEqual(['material_proxy_config']);
    // gunicorn.conf.py is a build/config file only (no framework import in it).
    expect(await signals({ 'gunicorn.conf.py': 'workers = 2\n' })).toEqual(['material_build_or_config']);
    // Negatives: plain sources, unrelated names, statement text.
    expect(await signals({ 'statement.md': 'A Flask service built with express, nginx and a Dockerfile.', 'util.py': 'import os\n', 'lib.js': "const fs = require('fs');\n", 'notes.txt': 'pom.xml' })).toEqual([]);
  });

  it('reads ZIP entry names from the prefix and the bounded tail without decompressing; malformed or truncated ZIPs are skipped quietly', async () => {
    expect(await signals({ 'src.zip': zip(['app/requirements.txt', 'app/wsgi.py', 'deploy/docker-compose.yml']) })).toEqual(['material_python_web', 'material_build_or_config']);
    expect(await signals({ 'site.war.bin': zipTailOnly(['WEB-INF/lib/x.jar', 'conf/nginx.conf']) })).toEqual(['material_jvm_stack', 'material_proxy_config']);
    // Malformed: a name length running past the buffer, and a truncated tail, never throw and only keep complete names.
    const malformed = Buffer.concat([local('readme.txt'), central('package.json'), central('x', 0xffff)]);
    expect(await signals({ 'bad.zip': malformed })).toEqual(['material_js_node_web']);
    const full = zipTailOnly(['composer.json']);
    expect(await signals({ 'cut.zip': full.subarray(0, full.length - 30) })).toEqual([]);
    expect(zipEntryNames([Buffer.from([0x50, 0x4b, 0x01, 0x02, 0, 0])])).toEqual([]);
    expect(zipEntryNames([Buffer.concat([central('ok.txt'), central('\x01\x02bin')])])).toEqual(['ok.txt']);
  });

  it('fails closed per file: symbolic links (O_NOFOLLOW), escaping names, FIFOs, non-regular files and materials beyond the first 16 are never read', async () => {
    const c = makeChallenge('s', { 'statement.md': 'x' });
    const outside = join(makeTempDir('v5-outside-'), 'requirements.txt');
    writeFileSync(outside, 'flask\n');
    symlinkSync(outside, join(c.materialsDir, 'requirements.txt'));
    mkdirSync(join(c.materialsDir, 'package.json'));
    let fifo = false;
    try { execFileSync('mkfifo', [join(c.materialsDir, 'pom.xml')]); fifo = true; } catch { /* platform without mkfifo */ }
    const materials = [...c.materials, { name: 'requirements.txt', sha256: '0', bytes: 6 }, { name: '../outside/requirements.txt', sha256: '0', bytes: 6 },
      { name: 'package.json', sha256: '0', bytes: 0 }, ...(fifo ? [{ name: 'pom.xml', sha256: '0', bytes: 0 }] : [])];
    await expect(detectWebMaterialSignals({ ...c, materials })).resolves.toEqual([]);
    const many = makeChallenge('m', Object.fromEntries([...Array.from({ length: 16 }, (_, i) => [`f${i}.txt`, 'x']), ['Dockerfile', 'FROM scratch']]));
    expect(await detectWebMaterialSignals(many)).toEqual([]);
  });

  it('never triggers for an offline challenge (target === null)', async () => {
    expect(await signals({ 'requirements.txt': 'flask', 'nginx.conf': '', 'src.zip': zip(['pom.xml']) }, null)).toEqual([]);
  });
});

describe('V5-1 web-knowledge-guidance: managed HTTP final response headers', () => {
  it('detects the seven header classes from closed rules only', () => {
    expect(detectWebHttpHeaderReasons({ server: 'Apache-Coyote/1.1' })).toEqual(['http_header_jvm_web', 'http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Servlet/4.0 JSP/2.3' })).toEqual(['http_header_jvm_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['JSESSIONID=abc; Path=/'] })).toEqual(['http_header_jvm_web']);
    expect(detectWebHttpHeaderReasons({ server: 'Werkzeug/3.0.1 Python/3.12.1' })).toEqual(['http_header_python_web']);
    expect(detectWebHttpHeaderReasons({ server: 'gunicorn' })).toEqual(['http_header_python_web']);
    expect(detectWebHttpHeaderReasons({ 'X-Powered-By': 'PHP/8.2.1' })).toEqual(['http_header_php_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': 'PHPSESSID=1; path=/' })).toEqual(['http_header_php_web']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Express' })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Next.js' })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['connect.sid=s%3Aabc; Path=/; HttpOnly'] })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ server: 'nginx/1.25.3' })).toEqual(['http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ via: '1.1 cache' })).toEqual(['http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ 'www-authenticate': 'Bearer realm="api"' })).toEqual(['http_header_jwt_auth']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': [`token=${JWT}; Path=/`] })).toEqual(['http_header_jwt_auth']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'application/xml; charset=utf-8' })).toEqual(['http_header_xml']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'text/xml' })).toEqual(['http_header_xml']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'application/atom+xml' })).toEqual(['http_header_xml']);
  });

  it('negatives: svg, plain cookies, a framework word only in a cookie value, basic auth and non-object input', () => {
    expect(detectWebHttpHeaderReasons({ 'content-type': 'image/svg+xml' })).toEqual([]);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'text/html', 'set-cookie': [`session=jsessionid-phpsessid-${SECRET}`], 'www-authenticate': 'Basic realm="x"' })).toEqual([]);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['t=eyJhbGciOiJIUzI1NiJ9.notjwt'] })).toEqual([]);
    for (const input of [undefined, null, 'server: nginx', ['nginx'], 7]) expect(detectWebHttpHeaderReasons(input)).toEqual([]);
  });

  it('returns closed reason codes only: no header, cookie or JWT text survives', () => {
    const reasons = detectWebHttpHeaderReasons({ server: `nginx/${SECRET}`, 'set-cookie': [`token=${JWT}; Path=/`, `PHPSESSID=${SECRET}`], 'x-powered-by': `PHP/${SECRET}` });
    expect(reasons.every(r => (WEB_REASON_CODES as readonly string[]).includes(r))).toBe(true);
    const text = JSON.stringify(reasons);
    for (const leaked of [SECRET, 'eyJ', 'nginx', 'PHPSESSID', 'token']) expect(text).not.toContain(leaked);
  });
});

describe('V5-1 candidates, installed filter and byte bounds', () => {
  it('groups reasons into the fixed Skill order and keeps only installed Skills and their existing references', async () => {
    const installed = await installedSkills();
    const block = buildWebKnowledgeBlock(['material_python_web', 'http_header_jwt_auth', 'http_connection_reset'], installed)!;
    expect(block).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: [
      { skill: 'web-cve-playbook', refs: ['cve-python-php'], reasons: ['material_python_web'], sources: ['material'] },
      { skill: 'web-exploitation', refs: ['auth-jwt-and-access', 'file-upload-and-path'], reasons: ['material_python_web', 'http_header_jwt_auth'], sources: ['material', 'http_header'] },
      { skill: 'python-runtime-diagnosis', refs: ['runtime-boundaries'], reasons: ['material_python_web'], sources: ['material'] },
      { skill: 'web-session-diagnosis', refs: ['input-to-observable-effect', 'source-version-and-behavior-comparison'], reasons: ['http_connection_reset'], sources: ['http_transport'] }
    ] });
    // Every mapped reference really exists in the installed product Skills.
    const refsOf = new Map(installed.map(s => [s.name, new Set(s.references)]));
    for (const refs of Object.values(WEB_REASON_REFS)) for (const [skill, ref] of refs) expect(refsOf.get(skill)?.has(ref)).toBe(true);
    // Missing Skills or references are filtered out; nothing installed -> undefined.
    const partial = installed.filter(s => s.name === 'web-exploitation').map(s => ({ name: s.name, references: s.references.filter(r => r !== 'auth-jwt-and-access') }));
    expect(buildWebKnowledgeBlock(['material_python_web', 'http_header_jwt_auth'], partial)!.candidates).toEqual([
      { skill: 'web-exploitation', refs: ['file-upload-and-path'], reasons: ['material_python_web'], sources: ['material'] }]);
    expect(buildWebKnowledgeBlock(['http_header_jwt_auth'], partial)).toBeUndefined();
    expect(buildWebKnowledgeBlock(['material_jvm_stack'], [])).toBeUndefined();
    // All fourteen reasons at once stay within the bound.
    const all = buildWebKnowledgeBlock(WEB_REASON_CODES, installed)!;
    expect(jsonBytes(all)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(all.candidates.map(c => c.skill)).toEqual([...WEB_GUIDANCE_SKILLS]);
  });

  it(`fitWebKnowledgeBlock <= ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B: sources, then reasons, then refs, then tail candidates; undefined when emptied`, () => {
    const many = (prefix: string, n: number, pad = 24) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}-${'q'.repeat(pad)}`);
    const cand = (skill: string, n: number, sourcePad = 24) => ({ skill, refs: many(`${skill}-ref`, n), reasons: many(`${skill}-reason`, n), sources: many(`${skill}-source`, n, sourcePad) }) as unknown as WebKnowledgeCandidate;
    const block = (n: number, sourcePad = 24): WebKnowledgeBlock => ({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: WEB_GUIDANCE_SKILLS.map(s => cand(s, n, sourcePad)) });
    // Only sources needed (long sources, short refs and reasons): refs and reasons untouched.
    const sourcesOnly: WebKnowledgeBlock = { advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: WEB_GUIDANCE_SKILLS.map(skill => ({ skill, refs: ['a', 'b', 'c', 'd'], reasons: ['r1', 'r2', 'r3', 'r4'], sources: many('src', 4, 60) }) as unknown as WebKnowledgeCandidate) };
    const extra = jsonBytes(sourcesOnly) - WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES;
    expect(extra).toBeGreaterThan(0);
    const a = fitWebKnowledgeBlock(sourcesOnly)!;
    expect(jsonBytes(a)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(a.candidates.map(c => [c.refs.length, c.reasons.length])).toEqual(WEB_GUIDANCE_SKILLS.map(() => [4, 4]));
    expect(a.candidates.at(-1)!.sources.length).toBeLessThanOrEqual(a.candidates[0]!.sources.length);
    // Large: every list ends at >= 1 per surviving candidate, deterministic, never mutates the input.
    const big = block(40), snapshot = JSON.stringify(big);
    const b = fitWebKnowledgeBlock(big)!;
    expect(JSON.stringify(big)).toBe(snapshot);
    expect(jsonBytes(b)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    for (const c of b.candidates) { expect(c.sources).toHaveLength(1); expect(c.refs.length).toBeGreaterThanOrEqual(1); expect(c.reasons.length).toBeGreaterThanOrEqual(1); }
    expect(fitWebKnowledgeBlock(big)).toEqual(b);
    // Extreme: no candidate fits -> undefined. Invalid candidates (no refs / no reasons) are dropped.
    expect(fitWebKnowledgeBlock(big, 60)).toBeUndefined();
    expect(fitWebKnowledgeBlock({ advisory: true, note: 'n', candidates: [{ skill: 'web-exploitation', refs: [], reasons: ['http_header_xml'], sources: ['http_header'] }] })).toBeUndefined();
    const huge = { advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: [{ skill: 'web-exploitation', refs: ['r'.repeat(4000)], reasons: ['http_header_xml'], sources: ['http_header'] }] } as WebKnowledgeBlock;
    expect(fitWebKnowledgeBlock(huge)).toBeUndefined();
  });

  it(`fitCriticWebKnowledgeBlock shares one wrapper, stays <= ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B across challenges and drops over-long challenge ids`, async () => {
    const installed = await installedSkills();
    const full = buildWebKnowledgeBlock(WEB_REASON_CODES, installed)!;
    const entries = Array.from({ length: 6 }, (_, i) => ({ challenge: `ch-${i}`, candidates: full.candidates }));
    const critic = fitCriticWebKnowledgeBlock(entries)!;
    expect(jsonBytes(critic)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(Object.keys(critic)).toEqual(['advisory', 'note', 'challenges']);
    expect(JSON.stringify(critic).split(WEB_KNOWLEDGE_ADVISORY_NOTE)).toHaveLength(2);
    expect(critic.challenges[0]!.challenge).toBe('ch-0');
    for (const e of critic.challenges) for (const c of e.candidates) { expect(c.refs.length).toBeGreaterThanOrEqual(1); expect(c.reasons.length).toBeGreaterThanOrEqual(1); }
    expect(fitCriticWebKnowledgeBlock(entries)).toEqual(critic);
    // Small inputs pass through unchanged.
    expect(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: full.candidates.slice(0, 1) }])).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges: [{ challenge: 'W', candidates: full.candidates.slice(0, 1) }] });
    // Extreme challenge id: alone -> undefined; next to a normal one only the normal one survives; empty -> undefined.
    const longId = 'x'.repeat(3000);
    expect(fitCriticWebKnowledgeBlock([{ challenge: longId, candidates: full.candidates }])).toBeUndefined();
    expect(fitCriticWebKnowledgeBlock([{ challenge: longId, candidates: full.candidates }, { challenge: 'W', candidates: full.candidates }])!.challenges.map(e => e.challenge)).toEqual(['W']);
    expect(fitCriticWebKnowledgeBlock([])).toBeUndefined();
    expect(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: [] }])).toBeUndefined();
  });

  it('audit summary and lifecycle statistics keep whitelisted keys only', async () => {
    const installed = await installedSkills();
    const a = buildWebKnowledgeBlock(['http_header_jwt_auth'], installed)!, b = buildWebKnowledgeBlock(['http_header_xml', 'http_connection_reset'], installed)!;
    const summary = summarizeWebCandidateAudit([a, b]);
    expect(summary).toEqual({ count: 3, skills: ['web-exploitation', 'web-session-diagnosis'],
      refs: ['web-exploitation/auth-jwt-and-access', 'web-exploitation/xxe-and-xml-parsers', 'web-session-diagnosis/input-to-observable-effect', 'web-session-diagnosis/source-version-and-behavior-comparison'],
      reasons: ['http_connection_reset', 'http_header_jwt_auth', 'http_header_xml'] });
    expect(summarizeWebCandidateAudit(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: a.candidates }])!)).toEqual(summarizeWebCandidateAudit(a));
    const forged = { advisory: true, note: 'n', candidates: [{ skill: 'evil', refs: ['x'], reasons: ['y'], sources: [] }, { skill: 'web-exploitation', refs: ['../x', 'ok-ref'], reasons: ['nope', 'http_header_xml'], sources: [] }] } as unknown as WebKnowledgeBlock;
    expect(summarizeWebCandidateAudit(forged)).toEqual({ count: 1, skills: ['web-exploitation'], refs: ['web-exploitation/ok-ref'], reasons: ['http_header_xml'] });
    const life = summarizeWebKnowledgeLifecycle([
      { op: 'context.presented', allow: true, detail: { web_knowledge_candidates: summary } },
      { op: 'context.presented', allow: true, detail: { skill_references: { files: ['web-exploitation/xxe-and-xml-parsers.md'] } } },
      { op: 'context.presented', allow: false, detail: { web_knowledge_candidates: { skills: ['web-cve-playbook'], refs: ['web-cve-playbook/cve-js-node'], reasons: ['http_header_proxy'] } } },
      { op: 'context.presented', allow: true, detail: { web_knowledge_candidates: { skills: ['evil'], refs: ['web-exploitation/not-installed', 'reverse-binary-analysis/binary-format-and-static-analysis'], reasons: ['bad'] } } }
    ], installed);
    expect(life).toEqual({ presentations: 2, candidateSkills: ['web-exploitation', 'web-session-diagnosis'], candidateRefs: summary.refs, reasons: summary.reasons,
      deliveredCandidateFiles: ['web-exploitation/xxe-and-xml-parsers.md'], undeliveredCandidateRefs: ['web-exploitation/auth-jwt-and-access', 'web-session-diagnosis/input-to-observable-effect', 'web-session-diagnosis/source-version-and-behavior-comparison'] });
  });
});

describe('V5-1 release profile: context.webKnowledgeGuidance', () => {
  it('is an optional boolean that defaults to on without changing the effective context shape', async () => {
    const dir = makeTempDir('v5-profile-');
    writeFileSync(join(dir, 'oc.json'), '{}');
    const load = async (extra: Record<string, unknown>) => {
      const path = join(dir, `p-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ profileId: 'p', opencode: { configPath: 'oc.json' }, reference: { enabled: false }, os: { platform: 'linux' },
        budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 }, ...extra }));
      return loadReleaseProfile(path);
    };
    expect(webKnowledgeGuidanceEnabled((await load({})).context)).toBe(true);
    expect(webKnowledgeGuidanceEnabled((await load({ context: { webKnowledgeGuidance: true } })).context)).toBe(true);
    expect(webKnowledgeGuidanceEnabled((await load({ context: { webKnowledgeGuidance: false } })).context)).toBe(false);
    expect(effectiveContext(undefined)).not.toHaveProperty('webKnowledgeGuidance');
    await expect(load({ context: { webKnowledgeGuidance: 'yes' } })).rejects.toThrow('invalid context settings');
  });
});

// ---- Control-service wiring ----
function makeService(challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const root = makeTempDir('v5-svc-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  mkdirSync(workdir, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanups.push(() => store.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    ...(context ? { context } : {}), client: client as never, runId: 'A', experienceStore: store, workdir, skillRoot,
    expiresAt: Date.now() + 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 }, challenges
  });
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  const bindRole = (sessionID: string, role: any, challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    if (challengeId) (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A', parent: 'root', challengeId, delivered: true, source: { status: 'conflict' } });
  };
  for (const c of challenges) bindRole(`solver-${c.id}`, 'domain-solver', c.id);
  // Assign tests: a completed solver execution keeps its challenge history without occupying the solver slot.
  const idle = () => { for (const c of challenges) (service as any).executions.get(`ex-solver-${c.id}`).state = 'completed'; };
  bindRole('critic', 'recovery-critic');
  store.note({ run: 'A', challenge: challenges[0]!.id, session: `solver-${challenges[0]!.id}`, role: 'domain-solver', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  const observe = (challenge: string, headers: unknown) => (service as any).observeWebHttpHeaders(challenge, headers);
  return { service, store, skillRoot, observe, idle };
}
const prepare = (service: ControlService, session: string, input: Record<string, unknown>) => service.handle(session, 'context.prepare', input) as Promise<any>;
const parseBody = (res: any) => { expect(res.text.startsWith(HEADER)).toBe(true); return JSON.parse(res.text.slice(HEADER.length)); };
const present = (service: ControlService, session: string, res: any, messageID: string, agent: string) =>
  service.handle(session, 'model.call', { agent, provider: 'stub', model: 'scripted', messageID, contextDeliveries: [{ version: res.version, placement: 'chat.message', messageID }] });
const presented = (service: ControlService, session: string) => service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session).at(-1)!.detail as any;
const tool = (service: ControlService, session: string, name: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.execute', { tool: name, args }) as Promise<any>;
/** A fresh declaration each time: clear the previous one of the same role first. */
const assignTo = async (service: ControlService, role: string, challenge: string) => { await tool(service, 'root', 'challenge.unassign', { role }); return tool(service, 'root', 'challenge.assign', { role, challenge }); };

describe('V5-1 control-service: Coordinator intake', () => {
  it('workbook path: per-challenge candidates in the intake digest; a new HTTP reason yields an intake delta against a visible base, full without one', async () => {
    const W = makeChallenge('W', { 'requirements.txt': 'flask\n' }), X = makeChallenge('X', { 'notes.txt': 'hello' }), O = makeChallenge('O', { 'requirements.txt': 'flask\n' }, null);
    const { service, skillRoot, observe } = makeService([W, X, O]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'root', { messageID: 'c1', placement: 'chat.message' });
    const body = parseBody(full);
    const byId = Object.fromEntries(body.intake.challenges.map((c: any) => [c.id, c]));
    expect(byId.W.web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['material_python_web'], installed));
    expect(byId.X).not.toHaveProperty('web_knowledge_candidates');
    expect(byId.O).not.toHaveProperty('web_knowledge_candidates');
    expect(jsonBytes(byId.W.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    await present(service, 'root', full, 'c1', 'coordinator');
    expect(presented(service, 'root').web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(byId.W.web_knowledge_candidates));
    await expect(prepare(service, 'root', { placement: 'tool.execute.after', callID: 'u0', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    observe('X', { server: `nginx/${SECRET}`, 'set-cookie': [`sid=${SECRET}`] });
    const delta = await prepare(service, 'root', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    expect(d.workbook).toBeUndefined();
    expect(d.intake.challenges.find((c: any) => c.id === 'X').web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['http_header_proxy'], installed));
    // Rebuild: base + delta intake equals the latest full projection.
    const latest = parseBody(await prepare(service, 'root', { placement: 'compacting' }));
    expect({ ...body, intake: d.intake, version: delta.version }).toEqual({ ...latest, version: delta.version });
    // No visible base: full projection with the latest intake.
    const fresh = parseBody(await prepare(service, 'root', { messageID: 'c2', placement: 'chat.message' }));
    expect(fresh.mode).toBe('full');
    expect(fresh.intake).toEqual(d.intake);
    for (const text of [delta.text, JSON.stringify(service.audit)]) expect(text).not.toContain(SECRET);
  });

  it('no-workbook reference path: the intake digest is in the version and a change always yields a full projection', async () => {
    const W = makeChallenge('W', { 'index.php': '<?php' });
    const { service, skillRoot, observe } = makeService([W], { workbook: false });
    await copyRealSkillsTo(skillRoot);
    const first = await prepare(service, 'root', { messageID: 'c1', placement: 'chat.message' });
    const a = parseBody(first);
    expect(a.intake.challenges[0].web_knowledge_candidates.candidates.flatMap((c: any) => c.reasons)).toContain('material_php_web');
    await present(service, 'root', first, 'c1', 'coordinator');
    expect(presented(service, 'root').web_knowledge_candidates).toMatchObject({ reasons: ['material_php_web'] });
    observe('W', { 'content-type': 'application/xml' });
    const next = await prepare(service, 'root', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: first.version });
    expect(next.version).not.toBe(first.version);
    const b = parseBody(next);
    expect(b.mode).toBe('full');
    expect(b.intake.challenges[0].web_knowledge_candidates.candidates.flatMap((c: any) => c.reasons)).toEqual(expect.arrayContaining(['material_php_web', 'http_header_xml']));
  });
});

describe('V5-1 control-service: Recovery Critic and Domain Solver projections', () => {
  it('Critic: one bounded block of active challenges, versioned; delta carries it when changed and rebuilds the full state; vanished block -> full', async () => {
    const W = makeChallenge('W', {}), V = makeChallenge('V', { 'package.json': '{}' });
    const { service, skillRoot, observe } = makeService([W, V]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'critic', { messageID: 'k1', placement: 'chat.message' });
    const a = parseBody(full);
    expect(a.web_knowledge_candidates).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges: [{ challenge: 'V', candidates: buildWebKnowledgeBlock(['material_js_node_web'], installed)!.candidates }] });
    expect(a.intake).toBeUndefined();
    await present(service, 'critic', full, 'k1', 'recovery-critic');
    const detail = presented(service, 'critic');
    expect(detail.workbook.chars).toBeLessThanOrEqual(12000);
    expect(jsonBytes(a.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(detail.web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(a.web_knowledge_candidates));
    await expect(prepare(service, 'critic', { placement: 'tool.execute.after', callID: 'u', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    observe('W', { 'www-authenticate': 'Bearer' });
    const delta = await prepare(service, 'critic', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    const latest = parseBody(await prepare(service, 'critic', { placement: 'compacting' }));
    expect(d.web_knowledge_candidates).toEqual(latest.web_knowledge_candidates);
    expect(latest.web_knowledge_candidates.challenges.map((e: any) => e.challenge)).toEqual(['W', 'V']);
    expect({ ...a, web_knowledge_candidates: d.web_knowledge_candidates, version: delta.version }).toEqual({ ...latest, version: delta.version });
    expect(jsonBytes(latest.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);

    // Defensive non-monotonic case: the block disappears against a base that had one -> full without the field.
    const W2 = makeChallenge('W', {});
    const only = makeService([W2]);
    await copyRealSkillsTo(only.skillRoot);
    only.observe('W', { via: '1.1 proxy' });
    const k = await prepare(only.service, 'critic', { messageID: 'k1', placement: 'chat.message' });
    expect(parseBody(k).web_knowledge_candidates).toBeDefined();
    (only.service as any).webHttpSignals.clear();
    const gone = parseBody(await prepare(only.service, 'critic', { placement: 'tool.execute.after', callID: 'g', visibleVersion: k.version }));
    expect(gone.mode).toBe('full');
    expect(gone).not.toHaveProperty('web_knowledge_candidates');
  });

  it('Domain Solver: full, delta on change and compacting carry the block consistently; a vanished block forces full', async () => {
    const W = makeChallenge('W', { 'pom.xml': '<project/>' });
    const { service, skillRoot, observe } = makeService([W]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'solver-W', { messageID: 's1', placement: 'chat.message' });
    const a = parseBody(full);
    expect(a.mode).toBe('full');
    expect(a.web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['material_jvm_stack'], installed));
    expect(a.skill_references).toBeUndefined();
    await expect(prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'u', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
    await present(service, 'solver-W', full, 's1', 'domain-solver');
    expect(presented(service, 'solver-W').web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(a.web_knowledge_candidates));

    observe('W', { server: 'Apache Tomcat', 'content-type': 'text/xml' });
    const delta = await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    const expected = buildWebKnowledgeBlock(['material_jvm_stack', 'http_header_jvm_web', 'http_header_proxy', 'http_header_xml'], installed);
    expect(d.web_knowledge_candidates).toEqual(expected);
    const compact = parseBody(await prepare(service, 'solver-W', { placement: 'compacting' }));
    expect(compact.mode).toBe('full');
    expect(compact.web_knowledge_candidates).toEqual(expected);
    expect(presented(service, 'solver-W')).toMatchObject({ delivery: 'compaction_context', web_knowledge_candidates: summarizeWebCandidateAudit(expected!) });
    // A delta whose base already saw the block never resends it.
    const visible = await prepare(service, 'solver-W', { messageID: 's2', placement: 'chat.message' });
    const store = (service as any).options.experienceStore as ExperienceStore;
    store.note({ run: 'A', challenge: 'W', session: 'solver-W', role: 'domain-solver', call: 'f2', message: 'mf2' }, { slot: 'facts', text: 'another fact' }, () => true);
    const plain = parseBody(await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'd2', visibleVersion: visible.version }));
    expect(plain.mode).toBe('delta');
    expect(plain).not.toHaveProperty('web_knowledge_candidates');

    // Vanished block against a base that had one -> full without the field.
    (service as any).webHttpSignals.clear();
    (service as any).webMaterialSignalCache.set('W', Promise.resolve([]));
    const gone = parseBody(await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'g', visibleVersion: visible.version }));
    expect(gone.mode).toBe('full');
    expect(gone).not.toHaveProperty('web_knowledge_candidates');
  });
});

describe('V5-1 control-service: challenge.assign, progress.read and switches', () => {
  it('assign lists undelivered candidate references (<= 8), excludes delivered files until a later redirect, and omits them with skillReferences off', async () => {
    const W = makeChallenge('W', { 'requirements.txt': 'flask', 'package.json': '{}', 'nginx.conf': '', 'Dockerfile': 'FROM x' });
    const { service, skillRoot, observe, idle } = makeService([W]);
    await copyRealSkillsTo(skillRoot);
    idle();
    observe('W', { 'www-authenticate': 'Bearer', 'content-type': 'text/xml', server: 'Tomcat' });
    const first = await assignTo(service, 'domain-solver', 'W');
    expect(first.recommended_skill_refs).toHaveLength(8);
    for (const f of first.recommended_skill_refs) expect(f).toMatch(/^(web-cve-playbook|web-exploitation|python-runtime-diagnosis|web-session-diagnosis)\/[a-z0-9-]+\.md$/);
    expect(first.recommended_skill_refs[0]).toBe('web-cve-playbook/cve-http-proxy-auth.md');
    // A delivered file is excluded.
    (service as any).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-http-proxy-auth.md'] } });
    const second = await assignTo(service, 'domain-solver', 'W');
    expect(second.recommended_skill_refs).not.toContain('web-cve-playbook/cve-http-proxy-auth.md');
    // A later applicable Coordinator redirect resets the delivered set.
    await tool(service, 'root', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'switch route', challenge: 'W', skip_review_reason: 'synthetic' });
    expect((await assignTo(service, 'domain-solver', 'W')).recommended_skill_refs[0]).toBe('web-cve-playbook/cve-http-proxy-auth.md');
    // Non-solver roles never get it.
    expect(await assignTo(service, 'recon', 'W')).not.toHaveProperty('recommended_skill_refs');

    const off = makeService([makeChallenge('W', { 'requirements.txt': 'flask' })], { skillReferences: false });
    await copyRealSkillsTo(off.skillRoot); off.idle();
    expect(await tool(off.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).toEqual({ challenge: 'W' });
    // Everything delivered -> omitted.
    const all = makeService([makeChallenge('W', { 'composer.json': '{}' })]);
    await copyRealSkillsTo(all.skillRoot); all.idle();
    (all.service as any).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-python-php.md', 'web-exploitation/file-upload-and-path.md'] } });
    expect(await tool(all.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).toEqual({ challenge: 'W' });
  });

  it('progress.read adds webKnowledgeCandidates per online challenge with candidates, and omits the key otherwise', async () => {
    const W = makeChallenge('W', { 'pom.xml': '' }), X = makeChallenge('X', {}), O = makeChallenge('O', { 'pom.xml': '' }, null);
    const { service, skillRoot, observe } = makeService([W, X, O]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const read = await tool(service, 'root', 'progress.read');
    expect(read.webKnowledgeCandidates).toEqual({ W: buildWebKnowledgeBlock(['material_jvm_stack'], installed) });
    observe('X', { 'set-cookie': [`connect.sid=${SECRET}`] });
    const again = await tool(service, 'root', 'progress.read');
    expect(Object.keys(again.webKnowledgeCandidates)).toEqual(['W', 'X']);
    expect(JSON.stringify(again)).not.toContain(SECRET);
    const none = makeService([makeChallenge('X', {})]);
    await copyRealSkillsTo(none.skillRoot);
    expect(await tool(none.service, 'root', 'progress.read')).not.toHaveProperty('webKnowledgeCandidates');
  });

  it('webKnowledgeGuidance:false and methodIndex:false present nothing; empty candidates change neither payload shape nor version', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
    for (const context of [{ webKnowledgeGuidance: false }, { methodIndex: false }] as Array<Partial<ContextSettings>>) {
      const svc = makeService([makeChallenge('W', { 'requirements.txt': 'flask' })], context);
      await copyRealSkillsTo(svc.skillRoot);
      svc.observe('W', { server: 'nginx' });
      expect(parseBody(await prepare(svc.service, 'solver-W', { messageID: 's', placement: 'chat.message' }))).not.toHaveProperty('web_knowledge_candidates');
      expect(parseBody(await prepare(svc.service, 'root', { messageID: 'c', placement: 'chat.message' })).intake.challenges[0]).not.toHaveProperty('web_knowledge_candidates');
      expect(parseBody(await prepare(svc.service, 'critic', { messageID: 'k', placement: 'chat.message' }))).not.toHaveProperty('web_knowledge_candidates');
      expect(await tool(svc.service, 'root', 'progress.read')).not.toHaveProperty('webKnowledgeCandidates');
      svc.idle();
      expect(await tool(svc.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).not.toHaveProperty('recommended_skill_refs');
      expect((svc.service as any).webHttpSignals.size).toBe(0);
    }
    const plain = { 'notes.txt': 'hello' };
    const on = makeService([makeChallenge('W', plain)]), off = makeService([makeChallenge('W', plain)], { webKnowledgeGuidance: false });
    await copyRealSkillsTo(on.skillRoot); await copyRealSkillsTo(off.skillRoot);
    for (const [session, id] of [['solver-W', 's1'], ['root', 'c1'], ['critic', 'k1']] as const) {
      const a = await prepare(on.service, session, { messageID: id, placement: 'chat.message' }), b = await prepare(off.service, session, { messageID: id, placement: 'chat.message' });
      expect(a.version).toBe(b.version);
      expect(Object.keys(parseBody(a))).toEqual(Object.keys(parseBody(b)));
    }
  });
});

// ---- Managed HTTP hooks through the real tool path ----
async function server(handler: RequestListener) {
  const s = createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
async function httpFixture(target: string) {
  const dir = makeTempDir('v5-http-');
  const materialsDir = join(dir, 'W', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  const challenges = [{ id: 'W', title: null, reachability: null, materials: [], materialsDir, target: { protocol: 'http' as const, url: target, host: '127.0.0.1', port: Number(new URL(target).port) } }];
  const client = {
    session: {
      get: async () => ({ data: { parentID: 'root', agent: 'domain-solver' } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root'
        ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register').map(r => {
            const callID = (r.detail as { callID: string }).callID;
            return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } };
          }) }]
        : [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const c = new ControlService({ client: client as never, runId: 'run-v5', budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, allowHttpBatch: true },
    expiresAt: Date.now() + 60000, workdir: join(dir, 'opencode'), skillRoot: dir, challenges } as never);
  c.bindRoot('root');
  cleanups.push(() => c.stopAll('cleanup'));
  await c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'W' } });
  await c.handle('root', 'tool.before', { tool: 'task', callID: 'dispatch-a', args: { subagent_type: 'domain-solver', background: false } });
  await c.handle('a', 'chat.message', { agent: 'domain-solver' });
  let n = 0;
  const request = async (args: Record<string, unknown>) => { const callID = `r${++n}`; await c.handle('a', 'tool.before', { tool: 'ctf_http_request', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.request', args, callID }) as Promise<any>; };
  const batch = async (requests: object[]) => { const callID = `b${++n}`, args = { requests, timeout_ms: 5000 }; await c.handle('a', 'tool.before', { tool: 'ctf_http_batch', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.batch', args, callID }) as Promise<any>; };
  const state = () => (c as any).webHttpSignals.get('W') as { reasons: Set<string>; connectionResets: number } | undefined;
  return { c, request, batch, state };
}

describe('V5-1 managed HTTP observation', () => {
  it('http.request and http.batch observe final response headers only (never redirect hops) and keep reason codes only', async () => {
    const target = await server((req, res) => {
      if (req.url === '/hop') { res.writeHead(302, { location: '/final', 'x-powered-by': 'PHP/8', 'set-cookie': `PHPSESSID=${SECRET}` }); res.end(); return; }
      if (req.url === '/final') { res.writeHead(200, { server: 'gunicorn', 'set-cookie': `token=${JWT}; Path=/` }); res.end('ok'); return; }
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<a/>');
    });
    const { c, request, batch, state } = await httpFixture(target);
    expect(await request({ url: `${target}/hop`, follow_redirects: true })).toMatchObject({ status: 200 });
    expect([...state()!.reasons]).toEqual(['http_header_python_web', 'http_header_jwt_auth']);
    const result = await batch([{ url: `${target}/x` }, { url: `${target}/y` }]);
    expect(result.results.map((r: any) => r.ok)).toEqual([true, true]);
    expect([...state()!.reasons].sort()).toEqual(['http_header_jwt_auth', 'http_header_python_web', 'http_header_xml']);
    expect(state()!.connectionResets).toBe(0);
    const kept = JSON.stringify({ reasons: [...state()!.reasons], resets: state()!.connectionResets });
    for (const leaked of [SECRET, 'eyJ', 'gunicorn']) expect(kept).not.toContain(leaked);
    expect(JSON.stringify(c.audit.filter(a => a.op !== 'tool.settled' && a.op !== 'tool.execute'))).not.toContain(SECRET);
  });

  it('counts managed connection resets (request and batch items); one is not enough, two raise http_connection_reset; aborts never count', async () => {
    const target = await server(q => { q.socket.destroy(); });
    const { request, batch, state } = await httpFixture(target);
    await expect(request({ url: `${target}/r1` })).rejects.toThrow('connection reset');
    expect(state()).toMatchObject({ connectionResets: 1 });
    expect(state()!.reasons.has('http_connection_reset')).toBe(false);
    const result = await batch([{ url: `${target}/b1` }, { url: `${target}/b2` }]);
    // V8 §2.2: each reset item also carries the closed transport diagnostics of its hop (accepted, then destroyed before any response).
    const reset = { ok: false, error: 'connection reset', transport: { phase: 'response_head', durationMs: expect.any(Number), bytesReceived: 0 } };
    expect(result.results).toEqual([reset, reset]);
    expect(state()).toMatchObject({ connectionResets: 3 });
    expect([...state()!.reasons]).toEqual(['http_connection_reset']);
  });

  it('a connection reset raised after the operation was aborted (timeout / cancel / cleanup) is never counted', async () => {
    const target = await server((_q, res) => { res.writeHead(200); res.end('ok'); });
    const { c, request, batch, state } = await httpFixture(target);
    const real = (c as any).httpAdapter.bind(c);
    (c as any).httpAdapter = (...args: unknown[]) => {
      const out = real(...args);
      return { ...out, adapter: { request: async (_a: unknown, op: { controller: AbortController }) => { op.controller.abort('cancelled'); throw new HttpRefused('connection reset'); } } };
    };
    await expect(request({ url: `${target}/x` })).rejects.toThrow();
    const result = await batch([{ url: `${target}/a` }, { url: `${target}/b` }]);
    expect(result.results.every((r: any) => r.ok === false && r.error !== 'connection reset')).toBe(true);
    expect(state()?.connectionResets ?? 0).toBe(0);
    // A plain timeout never counts either.
    const slow = await server(() => { /* never answers */ });
    const s = await httpFixture(slow);
    await expect(s.request({ url: `${slow}/t`, timeout_ms: 100 })).rejects.toThrow();
    expect(s.state()?.connectionResets ?? 0).toBe(0);
  });
});

// ---- V5-2 Closure-to-Critic ----
function closureFixture({ workbook = true, store = true, budget = {} as Record<string, unknown>, ids = ['X', 'Y'] as readonly string[] } = {}) {
  const root = makeTempDir('v5-cc-');
  const materials = join(root, 'workspace/materials'); mkdirSync(materials, { recursive: true });
  const experienceStore = store ? new ExperienceStore(join(root, 'experience.sqlite')) : undefined;
  if (experienceStore) cleanups.push(() => experienceStore.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    client: client as never, runId: 'A', ...(experienceStore ? { experienceStore } : {}), workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    context: { workbook } as never, expiresAt: Date.now() + 30 * 60000,
    budget: { maxModelCalls: 50, maxObservableTokens: 10000, ...budget },
    challenges: ids.map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: materials }))
  });
  cleanups.push(() => service.stopAll('test'));
  service.bindRoot('root');
  service.bindings.set('critic', { sessionID: 'critic', role: 'recovery-critic', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now() });
  for (const id of ids) {
    const solver = `solver-${id}`;
    service.bindings.set(solver, { sessionID: solver, role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60000, state: 'active', boundAt: Date.now(), challengeId: id });
    (service as any).executions.set(`ex-${solver}`, { ref: `ex-${solver}`, childID: solver, role: 'domain-solver', state: 'running', run: 'A', parent: 'root', challengeId: id, delivered: true, source: { status: 'conflict' } });
  }
  let n = 0;
  const call = (session: string, name: string, args: Record<string, unknown>) => service.handle(session, 'tool.execute', { tool: name, callID: `c${++n}`, messageID: `m${n}`, args }) as Promise<any>;
  const recordClosure = (challenge: string, trigger: 'turn_model_calls' | 'stagnation' | 'time_reserve') =>
    (service as any).record(`solver-${challenge}`, 'solver.closure', true, undefined, { challengeId: challenge, execution: `ex-solver-${challenge}`, trigger });
  const facts = (challenge = 'X') => (service as any).decisionFacts((service as any).executions.get(`ex-solver-${challenge}`));
  const recommended = (challenge = 'X') => (service as any).criticReviewRecommended(challenge, Date.now()) as boolean;
  const assign = async (challenge = 'X', role = 'domain-solver') => {
    for (const e of (service as any).executions.values()) e.state = 'completed';
    await call('root', 'challenge.unassign', { role });
    return call('root', 'challenge.assign', { role, challenge });
  };
  return { service, call, recordClosure, facts, recommended, assign };
}
const WARNING = (n: number, ch = 'X') => `${ch}: closures_since_review=${n} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`;

describe('V5-2 Closure-to-Critic signal', () => {
  it('a first turn_model_calls or stagnation closure without a candidate recommends review: decisionFacts flag and non-blocking assign warnings (audited)', async () => {
    for (const trigger of ['turn_model_calls', 'stagnation'] as const) {
      const f = closureFixture();
      expect(f.facts('X')).not.toHaveProperty('criticReviewRecommended');
      expect(await f.assign('X')).toEqual({ challenge: 'X' });
      f.recordClosure('X', trigger);
      expect(f.facts('X')).toMatchObject({ closuresSinceReview: 1, criticReviewRecommended: true });
      expect(f.facts('Y')).not.toHaveProperty('criticReviewRecommended');
      const reply = await f.assign('X');
      expect(reply).toEqual({ challenge: 'X', warnings: [WARNING(1)] });
      expect(f.service.audit.filter(a => a.op === 'assign').at(-1)!.detail).toMatchObject({ role: 'domain-solver', challenge: 'X', warnings: [WARNING(1)] });
      // Never blocks: the declaration is committed.
      expect((f.service as any).declarations.get('root').get('domain-solver')).toBe('X');
      // Other roles never get warnings.
      expect(await f.assign('X', 'recon')).toEqual({ challenge: 'X' });
      f.recordClosure('X', 'stagnation');
      expect((await f.assign('X')).warnings).toEqual([WARNING(2)]);
    }
  });

  it('seven negatives: no store, workbook off, proposed candidate, package, time reserve, unreachable target, newer Critic note', async () => {
    const check = async (f: ReturnType<typeof closureFixture>) => {
      expect(f.recommended('X')).toBe(false);
      expect(f.facts('X')).not.toHaveProperty('criticReviewRecommended');
      expect(await f.assign('X')).not.toHaveProperty('warnings');
    };
    // 1. no experience store
    { const f = closureFixture({ store: false }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 2. workbook off
    { const f = closureFixture({ workbook: false }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 3. an active proposed candidate (recorded before the closure, so the closure still counts)
    { const f = closureFixture(); await f.call('solver-X', 'recon.note', { slot: 'candidate', text: 'synthetic candidate', status: 'proposed' }); f.recordClosure('X', 'stagnation');
      expect(f.facts('X')).toMatchObject({ closuresSinceReview: 1 }); await check(f); }
    // 4. a published package
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls');
      const snapshot = f.service.publicationSnapshot();
      vi.spyOn(f.service, 'publicationSnapshot').mockReturnValue([...snapshot, { ref: 'p', sha256: '0', size: 1, source: { run: 'A', challenge: 'X', kind: 'package' } } as never]);
      await check(f); vi.restoreAllMocks(); }
    // 5. time reserve active
    { const f = closureFixture({ budget: { solverClosureReserveMs: 60 * 60000 } }); f.recordClosure('X', 'turn_model_calls'); await check(f); }
    // 6. target marked unreachable
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls');
      vi.spyOn((f.service as any).reachability, 'fact').mockReturnValue({ origin: 'tcp://x', firstSeenAt: 1, count: 10, confirmedAt: 2 });
      await check(f); vi.restoreAllMocks(); }
    // 7. a newer applicable Critic note
    { const f = closureFixture(); f.recordClosure('X', 'turn_model_calls'); expect(f.recommended('X')).toBe(true);
      await f.call('critic', 'progress.note', { stage: 'recovery', route: 'continue', summary: 'reviewed X', challenge: 'X' });
      await check(f); }
    // time_reserve closures alone never count.
    { const f = closureFixture(); f.recordClosure('X', 'time_reserve'); await check(f); }
  });

  it('plugin decisionLine renders critic_review_recommended=true only when the host flag is true; other text unchanged', async () => {
    const fact = { role: 'domain-solver', completeness: 'complete', reason: 'stop', finish: 'stop', textChars: 4, source: 'associated' };
    const base = { remainingMs: 760000, turnMs: 785000, dispatches: { 'domain-solver': 1 }, packaged: false };
    const line = 'decision facts: remaining=12m40s, turn=13m05s, dispatches=domain-solver×1, packaged=no';
    const cases = [
      [{ ...base, closuresSinceReview: 1, criticReviewRecommended: true }, `${line}, closures_since_review=1, critic_review_recommended=true`],
      [{ ...base, closuresSinceReview: 1, criticReviewRecommended: false }, `${line}, closures_since_review=1`],
      [{ ...base, criticReviewRecommended: 'true' }, line],
      [base, line]
    ] as const;
    for (const [decisionFacts, expected] of cases) {
      const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ result: body.operation === 'chat.message' ? { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] } : { syncDisplay: { callID: 'call', ...fact, decisionFacts } } }), { status: 200 });
      });
      try {
        const h = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: [] });
        const output: any = { message: { id: 'notice' }, parts: [] };
        await h['chat.message']!({ sessionID: 'root', messageID: 'notice' } as never, output);
        expect(output.parts[0].text.endsWith('\n' + expected)).toBe(true);
        const after = { title: 'native', output: 'native', metadata: {} };
        await h['tool.execute.after']!({ tool: 'task', sessionID: 'root', callID: 'call', args: {} } as never, after);
        expect(after.output.endsWith('\n' + expected)).toBe(true);
      } finally { mocked.mockRestore(); }
    }
  });
});
