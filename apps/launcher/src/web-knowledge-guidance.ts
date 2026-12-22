// V5 §2.1: advisory online-Web knowledge candidates. Read-only, bounded probes over pinned materials plus closed-set facts of managed HTTP
// final response headers and transport resets (Node standard library only). Nothing is executed or decompressed, no symbolic link is followed,
// and no header, cookie, token or file text is retained: only closed reason codes leave this module.
import { constants, type BigIntStats, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstalledSkill } from './method-index.js';
import type { PreparedChallenge } from './run-prep.js';

/** UTF-8 bytes of `JSON.stringify(block)`; enforced by `fitWebKnowledgeBlock` and `fitCriticWebKnowledgeBlock`. */
export const WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES = 1536;
/** Fixed domain order of candidates. */
export const WEB_GUIDANCE_SKILLS = ['web-cve-playbook', 'web-exploitation', 'python-runtime-diagnosis', 'web-session-diagnosis'] as const;
export const WEB_KNOWLEDGE_ADVISORY_NOTE = '僅依唯讀材料與受管 HTTP 回應客觀事實整理的建議候選；是否呼叫 skill 或 read 由你自行判斷，可完全忽略。';
export const WEB_MAX_MATERIALS = 16;
export const WEB_MAX_PREFIX_BYTES = 8192;
export const WEB_MAX_ZIP_TAIL_BYTES = 8192;
/** Upper bound of ZIP entry names inspected per file (prefix and tail together). */
export const WEB_MAX_ZIP_NAMES = 512;
/** Managed HTTP `connection reset` refusals of one challenge before `http_connection_reset` is raised. */
export const WEB_CONNECTION_RESET_THRESHOLD = 2;

/** Closed, ordered set of reason codes (the order of `reasons` inside a candidate). */
export const WEB_REASON_CODES = [
  'material_jvm_stack', 'material_python_web', 'material_php_web', 'material_js_node_web', 'material_build_or_config', 'material_proxy_config',
  'http_header_jvm_web', 'http_header_python_web', 'http_header_php_web', 'http_header_js_node_web', 'http_header_proxy', 'http_header_jwt_auth', 'http_header_xml',
  'http_connection_reset'
] as const;
export const WEB_SOURCES = ['material', 'http_header', 'http_transport'] as const;

export type WebGuidanceSkill = typeof WEB_GUIDANCE_SKILLS[number];
export type WebReasonCode = typeof WEB_REASON_CODES[number];
export type WebSource = typeof WEB_SOURCES[number];

export interface WebKnowledgeCandidate {
  skill: WebGuidanceSkill;
  refs: string[];
  reasons: WebReasonCode[];
  sources: WebSource[];
}
export interface WebKnowledgeBlock {
  advisory: true;
  note: string;
  candidates: WebKnowledgeCandidate[];
}
export interface CriticWebKnowledgeBlock {
  advisory: true;
  note: string;
  challenges: Array<{ challenge: string; candidates: WebKnowledgeCandidate[] }>;
}
export interface WebCandidateAuditSummary {
  count: number;
  skills: string[];
  /** `<skill>/<ref>` keys. */
  refs: string[];
  reasons: string[];
}

type SkillRef = readonly [WebGuidanceSkill, string];
const CVE = 'web-cve-playbook', WEB = 'web-exploitation', PY = 'python-runtime-diagnosis', SESSION = 'web-session-diagnosis';
const JVM_REFS: readonly SkillRef[] = [[CVE, 'cve-java-jvm'], [WEB, 'deserialization-and-chains']];
const PYTHON_REFS: readonly SkillRef[] = [[CVE, 'cve-python-php'], [PY, 'runtime-boundaries'], [WEB, 'file-upload-and-path']];
const PHP_REFS: readonly SkillRef[] = [[CVE, 'cve-python-php'], [WEB, 'file-upload-and-path']];
const NODE_REFS: readonly SkillRef[] = [[CVE, 'cve-js-node'], [WEB, 'node-and-client-side'], [WEB, 'build-config-and-supply-chain']];
const PROXY_REFS: readonly SkillRef[] = [[CVE, 'cve-http-proxy-auth'], [WEB, 'ssrf-and-http-parsing']];
/** Generic reason -> reference mapping (§2.1.1 table); no challenge name or single-challenge feature. */
export const WEB_REASON_REFS: Readonly<Record<WebReasonCode, readonly SkillRef[]>> = Object.freeze({
  material_jvm_stack: JVM_REFS,
  material_python_web: PYTHON_REFS,
  material_php_web: PHP_REFS,
  material_js_node_web: NODE_REFS,
  material_build_or_config: [[WEB, 'build-config-and-supply-chain']],
  material_proxy_config: PROXY_REFS,
  http_header_jvm_web: JVM_REFS,
  http_header_python_web: PYTHON_REFS,
  http_header_php_web: PHP_REFS,
  http_header_js_node_web: NODE_REFS,
  http_header_proxy: PROXY_REFS,
  http_header_jwt_auth: [[WEB, 'auth-jwt-and-access']],
  http_header_xml: [[WEB, 'xxe-and-xml-parsers']],
  http_connection_reset: [[SESSION, 'input-to-observable-effect'], [SESSION, 'source-version-and-behavior-comparison']]
});
const sourceOf = (reason: WebReasonCode): WebSource => reason.startsWith('material_') ? 'material' : reason === 'http_connection_reset' ? 'http_transport' : 'http_header';
const REASON_SET = new Set<string>(WEB_REASON_CODES);
const SKILL_SET = new Set<string>(WEB_GUIDANCE_SKILLS);
export const isWebReasonCode = (value: unknown): value is WebReasonCode => typeof value === 'string' && REASON_SET.has(value);
const ordered = (reasons: Iterable<WebReasonCode>): WebReasonCode[] => { const set = new Set(reasons); return WEB_REASON_CODES.filter(r => set.has(r)); };

// ---- Static materials: names (file names and ZIP entry names) and bounded source prefixes. ----
const JVM_EXTENSIONS = ['.jar', '.war', '.java'];
const JVM_NAMES = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
const PYTHON_NAMES = ['requirements.txt', 'pyproject.toml', 'pipfile', 'wsgi.py', 'asgi.py', 'manage.py'];
const PHP_NAMES = ['composer.json'];
const NODE_NAMES = ['package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];
const BUILD_NAMES = ['dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'gunicorn.conf.py', 'uwsgi.ini', 'supervisord.conf',
  'settings.py', 'config.json', 'application.yml', 'application.yaml', 'application.properties',
  'config.ini', 'config.yml', 'config.yaml', 'config.toml', 'settings.ini', 'cargo.toml', 'makefile'];
const PROXY_NAMES = ['nginx.conf', 'httpd.conf', 'haproxy.cfg', 'caddyfile', 'traefik.yml'];

/** Closed reasons of one file or ZIP entry name (its last path segment, case-insensitive). Pure. */
export function detectWebNameReasons(name: string): WebReasonCode[] {
  const base = (name.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (!base) return [];
  const out: WebReasonCode[] = [];
  const ext = (list: readonly string[]) => list.some(e => base.endsWith(e) && base.length > e.length);
  if (ext(JVM_EXTENSIONS) || JVM_NAMES.includes(base)) out.push('material_jvm_stack');
  if (PYTHON_NAMES.includes(base)) out.push('material_python_web');
  if (ext(['.php']) || PHP_NAMES.includes(base)) out.push('material_php_web');
  if (NODE_NAMES.includes(base)) out.push('material_js_node_web');
  if (BUILD_NAMES.includes(base)) out.push('material_build_or_config');
  if (PROXY_NAMES.includes(base)) out.push('material_proxy_config');
  return ordered(out);
}

const PY_FRAMEWORK_IMPORT = /^[ \t]*(?:from|import)[ \t]+(?:flask|django|fastapi|werkzeug|gunicorn|uvicorn|tornado|aiohttp|bottle|sanic)\b/m;
const NODE_FRAMEWORK = '(?:express|koa|fastify|next|nuxt|ejs|pug|handlebars)(?:/[^\'"`\\s]*)?';
const NODE_FRAMEWORK_IMPORT = new RegExp(`\\brequire\\(\\s*['"\`]${NODE_FRAMEWORK}['"\`]\\s*\\)|\\bfrom\\s+['"]${NODE_FRAMEWORK}['"]|\\bimport\\s*\\(?\\s*['"]${NODE_FRAMEWORK}['"]`);

/** Closed reasons of a source-file prefix (`.py` WSGI/ASGI imports, `.js`/`.mjs`/`.cjs`/`.ts` Node Web framework imports). Pure. */
export function detectWebSourceReasons(name: string, head: Buffer): WebReasonCode[] {
  const base = (name.split(/[\\/]/).pop() ?? '').toLowerCase();
  const isPy = base.endsWith('.py'), isJs = ['.js', '.mjs', '.cjs', '.ts'].some(e => base.endsWith(e));
  if ((!isPy && !isJs) || head.includes(0)) return [];
  const text = head.toString('latin1');
  if (isPy && PY_FRAMEWORK_IMPORT.test(text)) return ['material_python_web'];
  if (isJs && NODE_FRAMEWORK_IMPORT.test(text)) return ['material_js_node_web'];
  return [];
}

const startsWith = (b: Buffer, bytes: readonly number[], at = 0) => b.length >= at + bytes.length && bytes.every((v, i) => b[at + i] === v);
const isZipPrefix = (b: Buffer) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06]);
const ZIP_LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]), ZIP_CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
const ZIP_NAME = /^[\x20-\x7e]{1,255}$/;

/**
 * Entry names of local (`PK\3\4`) and central-directory (`PK\1\2`) headers inside bounded buffers. A header whose length field runs past the
 * buffer (truncated or malformed) is skipped; only printable-ASCII names are kept; never decompresses, never allocates beyond the inputs, never throws.
 */
export function zipEntryNames(buffers: readonly Buffer[], limit = WEB_MAX_ZIP_NAMES): string[] {
  const names: string[] = [];
  const scan = (b: Buffer, signature: Buffer, lengthAt: number, nameAt: number) => {
    let at = b.indexOf(signature);
    while (at >= 0 && names.length < limit) {
      if (at + nameAt <= b.length) {
        const length = b.readUInt16LE(at + lengthAt);
        if (length > 0 && at + nameAt + length <= b.length) {
          const name = b.toString('latin1', at + nameAt, at + nameAt + length);
          if (ZIP_NAME.test(name)) names.push(name);
        }
      }
      at = b.indexOf(signature, at + 4);
    }
  };
  try {
    for (const b of buffers) { scan(b, ZIP_LOCAL, 26, 30); scan(b, ZIP_CENTRAL, 28, 46); }
  } catch { /* bounded best effort */ }
  return names;
}

/** Closed reasons of one material from its name, bounded prefix and (for ZIP) tail. Pure: no I/O. */
export function detectWebMaterialReasons(name: string, head: Buffer, tail?: Buffer): WebReasonCode[] {
  const out = [...detectWebNameReasons(name), ...detectWebSourceReasons(name, head)];
  if (isZipPrefix(head)) for (const entry of zipEntryNames(tail ? [head, tail] : [head])) out.push(...detectWebNameReasons(entry));
  return ordered(out);
}

const O_NONBLOCK = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
/** Relative material path segments, or undefined when any segment could escape the pinned materials directory. */
function safeSegments(name: string): string[] | undefined {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/')) return undefined;
  const segments = name.split('/');
  return segments.every(s => s !== '' && s !== '.' && s !== '..') ? segments : undefined;
}

async function readMaterial(path: string): Promise<{ head: Buffer; tail?: Buffer } | undefined> {
  // O_NOFOLLOW: a final-component symbolic link fails with ELOOP; O_NONBLOCK: a FIFO or device never blocks before the regular-file check.
  const handle = await open(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat: Stats | BigIntStats = await handle.stat();
    if (!stat.isFile()) return undefined;
    const size = Number(stat.size);
    // An empty regular file still carries its name (e.g. an empty `pom.xml`).
    if (!(size > 0)) return { head: Buffer.alloc(0) };
    const head = Buffer.alloc(Math.min(size, WEB_MAX_PREFIX_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const prefix = head.subarray(0, bytesRead);
    if (size <= prefix.length || !isZipPrefix(prefix)) return { head: prefix };
    const tailLen = Math.min(size - prefix.length, WEB_MAX_ZIP_TAIL_BYTES);
    const tail = Buffer.alloc(tailLen);
    const read = await handle.read(tail, 0, tailLen, size - tailLen);
    return { head: prefix, tail: tail.subarray(0, read.bytesRead) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Closed material reasons of one online challenge: at most the first 16 pinned materials, 8,192 prefix bytes each (plus at most 8,192 ZIP tail
 * bytes), regular files only. A material that cannot be opened safely (escape, symbolic link, non-regular, read error) is skipped without an
 * error. An offline challenge (`target === null`) yields none.
 */
export async function detectWebMaterialSignals(challenge: Pick<PreparedChallenge, 'target' | 'materials' | 'materialsDir'>): Promise<WebReasonCode[]> {
  if (challenge.target === null) return [];
  const out: WebReasonCode[] = [];
  for (const material of challenge.materials.slice(0, WEB_MAX_MATERIALS)) {
    const segments = safeSegments(material.name);
    if (!segments) continue;
    try {
      const read = await readMaterial(join(challenge.materialsDir, ...segments));
      if (read) out.push(...detectWebMaterialReasons(material.name, read.head, read.tail));
    } catch {
      continue;
    }
  }
  return ordered(out);
}

// ---- Managed HTTP final response headers. ----
const JVM_SERVERS = ['tomcat', 'jetty', 'undertow', 'wildfly', 'jboss', 'glassfish', 'netty', 'coyote'];
const PYTHON_SERVERS = ['werkzeug', 'gunicorn', 'uvicorn', 'hypercorn', 'daphne', 'tornado', 'waitress', 'twisted', 'python/'];
const PROXY_SERVERS = ['nginx', 'openresty', 'envoy', 'haproxy', 'caddy', 'apache', 'varnish', 'traefik'];
const JWT_SHAPE = /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/;
const headerValues = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : typeof value === 'string' ? [value] : [];

/**
 * Closed reasons of one managed HTTP final response's headers (§2.1.1). Pure: only reason codes are returned; no header, cookie name or
 * value, or token is kept.
 */
export function detectWebHttpHeaderReasons(headers: unknown): WebReasonCode[] {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return [];
  const h = new Map<string, string[]>();
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    const key = name.toLowerCase();
    h.set(key, [...(h.get(key) ?? []), ...headerValues(value)]);
  }
  const lower = (name: string) => (h.get(name) ?? []).map(v => v.toLowerCase());
  const anyIncludes = (values: readonly string[], needles: readonly string[]) => values.some(v => needles.some(n => v.includes(n)));
  const server = lower('server'), powered = lower('x-powered-by'), auth = lower('www-authenticate'), contentType = lower('content-type');
  const cookies = h.get('set-cookie') ?? [];
  const cookieNames = cookies.map(c => { const eq = c.indexOf('='); return (eq >= 0 ? c.slice(0, eq) : c).trim().toLowerCase(); });
  const out: WebReasonCode[] = [];
  if (anyIncludes(server, JVM_SERVERS) || anyIncludes(powered, ['servlet', 'jsp', 'jsf']) || cookieNames.some(n => n.includes('jsessionid'))) out.push('http_header_jvm_web');
  if (anyIncludes(server, PYTHON_SERVERS)) out.push('http_header_python_web');
  if (anyIncludes(powered, ['php']) || cookieNames.some(n => n.includes('phpsessid'))) out.push('http_header_php_web');
  if (anyIncludes(powered, ['express', 'next.js', 'nuxt', 'koa', 'fastify']) || cookieNames.some(n => n.includes('connect.sid'))) out.push('http_header_js_node_web');
  if (anyIncludes(server, PROXY_SERVERS) || h.has('via')) out.push('http_header_proxy');
  if (anyIncludes(auth, ['bearer']) || cookies.some(c => JWT_SHAPE.test(c))) out.push('http_header_jwt_auth');
  if (contentType.some(v => { const t = v.split(';')[0]!.trim(); return t !== 'image/svg+xml' && (t === 'application/xml' || t === 'text/xml' || t.endsWith('+xml')); })) out.push('http_header_xml');
  return ordered(out);
}

// ---- Candidates, byte bound and audit. ----
/** Groups reasons into candidates (fixed domain order), keeping only installed Skills and their existing references, then bounds the block. */
export function buildWebKnowledgeBlock(reasons: Iterable<WebReasonCode>, installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[]): WebKnowledgeBlock | undefined {
  const installed = new Map(installedSkills.map(s => [s.name, new Set(s.references)]));
  const present = ordered([...reasons].filter(isWebReasonCode));
  const candidates: WebKnowledgeCandidate[] = [];
  for (const skill of WEB_GUIDANCE_SKILLS) {
    const refsOf = installed.get(skill);
    if (!refsOf) continue;
    const refs = new Set<string>(), mine: WebReasonCode[] = [];
    for (const reason of present) {
      const hits = WEB_REASON_REFS[reason].filter(([s, r]) => s === skill && refsOf.has(r));
      if (!hits.length) continue;
      mine.push(reason);
      for (const [, r] of hits) refs.add(r);
    }
    if (!mine.length) continue;
    const sources = new Set(mine.map(sourceOf));
    candidates.push({ skill, refs: [...refs].sort((a, b) => a.localeCompare(b)), reasons: mine, sources: WEB_SOURCES.filter(s => sources.has(s)) });
  }
  return candidates.length ? fitWebKnowledgeBlock({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates }) : undefined;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const validCandidate = (c: WebKnowledgeCandidate) => Array.isArray(c.refs) && Array.isArray(c.reasons) && c.refs.length >= 1 && c.reasons.length >= 1;
const cloneCandidate = (c: WebKnowledgeCandidate): WebKnowledgeCandidate => ({ skill: c.skill, refs: [...c.refs], reasons: [...c.reasons], sources: [...(c.sources ?? [])] });

/** Shrinks `key` lists round-robin from the last candidate backward (each keeps >= 1) until `fits()`; returns when nothing more can go. */
function shrinkRoundRobin(candidates: readonly WebKnowledgeCandidate[], key: 'sources' | 'reasons' | 'refs', fits: () => boolean): void {
  while (!fits()) {
    let changed = false;
    for (let i = candidates.length - 1; i >= 0 && !fits(); i--) {
      const list = candidates[i]![key] as unknown[];
      if (list.length > 1) { list.pop(); changed = true; }
    }
    if (!changed) return;
  }
}

/**
 * Deterministic §2.1.1 single-challenge bound: drop extra `sources`, then `reasons`, then `refs` round-robin from the tail candidate backward
 * (each keeps >= 1), then whole tail candidates. Undefined when no candidate is left (the field is omitted).
 */
export function fitWebKnowledgeBlock(input: WebKnowledgeBlock, maxBytes = WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES): WebKnowledgeBlock | undefined {
  const block: WebKnowledgeBlock = { advisory: true, note: input.note, candidates: input.candidates.filter(validCandidate).map(cloneCandidate) };
  if (!block.candidates.length) return undefined;
  const fits = () => bytesOf(block) <= maxBytes;
  if (fits()) return block;
  for (const key of ['sources', 'reasons', 'refs'] as const) shrinkRoundRobin(block.candidates, key, fits);
  while (block.candidates.length && !fits()) block.candidates.pop();
  return block.candidates.length ? block : undefined;
}

/**
 * Deterministic §2.1.1 multi-challenge bound for the Recovery Critic: one shared `advisory`/`note` wrapper. Entries that cannot fit even in
 * minimal form (e.g. an extreme challenge id) are dropped first; then `sources`, `reasons` and `refs` are dropped round-robin across all
 * challenges from the tail backward (each keeps >= 1), then tail candidates, then emptied tail challenge entries. Undefined when none is left.
 */
export function fitCriticWebKnowledgeBlock(entries: ReadonlyArray<{ challenge: string; candidates: readonly WebKnowledgeCandidate[] }>, maxBytes = WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES): CriticWebKnowledgeBlock | undefined {
  const wrap = (challenges: CriticWebKnowledgeBlock['challenges']): CriticWebKnowledgeBlock => ({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges });
  const minimal = (c: WebKnowledgeCandidate): WebKnowledgeCandidate => ({ skill: c.skill, refs: c.refs.slice(0, 1), reasons: c.reasons.slice(0, 1), sources: (c.sources ?? []).slice(0, 1) });
  const challenges = entries
    .map(e => ({ challenge: e.challenge, candidates: e.candidates.filter(validCandidate).map(cloneCandidate) }))
    .filter(e => typeof e.challenge === 'string' && e.candidates.length > 0)
    .filter(e => bytesOf(wrap([{ challenge: e.challenge, candidates: [minimal(e.candidates[0]!)] }])) <= maxBytes);
  if (!challenges.length) return undefined;
  const block = wrap(challenges);
  const fits = () => bytesOf(block) <= maxBytes;
  if (fits()) return block;
  const all = () => block.challenges.flatMap(e => e.candidates);
  for (const key of ['sources', 'reasons', 'refs'] as const) shrinkRoundRobin(all(), key, fits);
  while (block.challenges.length && !fits()) {
    const last = block.challenges[block.challenges.length - 1]!;
    last.candidates.pop();
    if (!last.candidates.length) block.challenges.pop();
  }
  return block.challenges.length ? block : undefined;
}

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b));
const REF_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Whitelisted audit summary (closed skills, `<skill>/<ref>` keys and reason codes only). Several blocks (one per challenge) fold into one. */
export function summarizeWebCandidateAudit(input: WebKnowledgeBlock | CriticWebKnowledgeBlock | ReadonlyArray<WebKnowledgeBlock | CriticWebKnowledgeBlock>): WebCandidateAuditSummary {
  const blocks = (Array.isArray(input) ? input : [input]) as ReadonlyArray<WebKnowledgeBlock | CriticWebKnowledgeBlock>;
  const candidates = blocks.flatMap(b => 'challenges' in b ? b.challenges.flatMap(e => e.candidates) : b.candidates).filter(c => SKILL_SET.has(c.skill));
  return {
    count: candidates.length,
    skills: sortedUnique(candidates.map(c => c.skill)),
    refs: sortedUnique(candidates.flatMap(c => c.refs.filter(r => REF_NAME.test(r)).map(r => `${c.skill}/${r}`))),
    reasons: sortedUnique(candidates.flatMap(c => c.reasons.filter(r => REASON_SET.has(r))))
  };
}

/** `<skill>/<ref>.md` keys of a block, in candidate order (for `recommended_skill_refs`). */
export function webCandidateFiles(block: WebKnowledgeBlock | undefined): string[] {
  if (!block) return [];
  const out: string[] = [];
  for (const c of block.candidates) for (const r of c.refs) { const key = `${c.skill}/${r}.md`; if (!out.includes(key)) out.push(key); }
  return out;
}

export interface WebKnowledgeLifecycleAuditRecord { op: string; allow: boolean; detail?: unknown }
export interface WebKnowledgeLifecycleSummary {
  /** Admitted `context.presented` records that carried a Web candidate summary. */
  presentations: number;
  candidateSkills: string[];
  candidateRefs: string[];
  reasons: string[];
  /** Candidate `<skill>/<ref>.md` files later delivered by a `skill_references` block of any presented projection. */
  deliveredCandidateFiles: string[];
  /** Candidate `<skill>/<ref>` keys never delivered. */
  undeliveredCandidateRefs: string[];
}

/**
 * Derived batch statistics of one run's Web knowledge candidates (independent of the offline lifecycle summary). Only installed Skills,
 * installed references and closed reason codes are counted; unknown values in the audit are ignored.
 */
export function summarizeWebKnowledgeLifecycle(audit: readonly WebKnowledgeLifecycleAuditRecord[], installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[]): WebKnowledgeLifecycleSummary {
  const installed = new Set(installedSkills.map(s => s.name));
  const refKeys = new Set(installedSkills.flatMap(s => s.references.map(r => `${s.name}/${r}`)));
  let presentations = 0;
  const skills = new Set<string>(), refs = new Set<string>(), reasons = new Set<string>(), delivered = new Set<string>();
  for (const record of audit) {
    if (!record.allow || record.op !== 'context.presented' || !record.detail || typeof record.detail !== 'object') continue;
    const d = record.detail as Record<string, unknown>;
    const web = d.web_knowledge_candidates as { skills?: unknown; refs?: unknown; reasons?: unknown } | undefined;
    if (web && typeof web === 'object') {
      presentations++;
      for (const s of Array.isArray(web.skills) ? web.skills : []) if (typeof s === 'string' && SKILL_SET.has(s) && installed.has(s)) skills.add(s);
      for (const r of Array.isArray(web.refs) ? web.refs : []) if (typeof r === 'string' && refKeys.has(r) && SKILL_SET.has(r.split('/')[0]!)) refs.add(r);
      for (const r of Array.isArray(web.reasons) ? web.reasons : []) if (isWebReasonCode(r)) reasons.add(r);
    }
    const sr = d.skill_references as { files?: unknown } | undefined;
    if (sr && typeof sr === 'object') for (const f of Array.isArray(sr.files) ? sr.files : []) if (typeof f === 'string' && f.endsWith('.md')) delivered.add(f.slice(0, -3));
  }
  return {
    presentations,
    candidateSkills: sortedUnique(skills),
    candidateRefs: sortedUnique(refs),
    reasons: sortedUnique(reasons),
    deliveredCandidateFiles: sortedUnique([...refs].filter(r => delivered.has(r)).map(r => `${r}.md`)),
    undeliveredCandidateRefs: sortedUnique([...refs].filter(r => !delivered.has(r)))
  };
}
