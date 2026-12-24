// V3 §2.2: advisory offline-material knowledge candidates. Read-only, bounded prefix probes over pinned materials (Node standard library only):
// nothing is executed, decompressed or followed through a symbolic link. Only the three installed offline-analysis Skills are ever suggested.
import { lstat, open } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { InstalledSkill } from './method-index.js';
import type { PreparedChallenge } from './run-prep.js';

/** UTF-8 bytes of `JSON.stringify(block)`; enforced by `fitOfflineKnowledgeBlock`. */
export const OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES = 1536;
/** Fixed domain order of candidates. Never a Web or remote-exploitation Skill. */
export const OFFLINE_GUIDANCE_SKILLS = ['reverse-binary-analysis', 'misc-forensics-analysis', 'crypto-mathematics-analysis'] as const;
export const OFFLINE_KNOWLEDGE_ADVISORY_NOTE = '僅依離線材料客觀事實整理的建議候選；是否呼叫 skill 或 read 由你自行判斷，可完全忽略。';
export const OFFLINE_MAX_MATERIALS = 16;
export const OFFLINE_MAX_PREFIX_BYTES = 8192;
export const OFFLINE_MAX_ZIP_TAIL_BYTES = 8192;
export const OFFLINE_MAX_FILE_NAME_CHARS = 64;
export const KNOWLEDGE_USED_SIGNAL_NOTE = 'tool_call_signal_only_not_proof_of_reasoning_use';

/** Closed, ordered set of reason codes (the order of `reasons` inside a candidate). */
export const OFFLINE_REASON_CODES = [
  'magic_elf32', 'magic_elf64', 'magic_pe', 'magic_macho', 'magic_ar',
  'magic_java_class', 'magic_pyc', 'zip_jar_or_apk',
  'magic_zip', 'magic_gzip', 'magic_tar', 'magic_7z', 'magic_png', 'magic_jpeg', 'magic_gif',
  'magic_pcap', 'magic_pcapng', 'timestamped_log',
  'encoded_hex', 'encoded_base64', 'encoded_percent', 'encoded_unicode_escape',
  'extension_mismatch',
  'pem_block', 'crypto_primitive_params', 'number_theory_params'
] as const;

export type OfflineGuidanceSkill = typeof OFFLINE_GUIDANCE_SKILLS[number];
export type OfflineReasonCode = typeof OFFLINE_REASON_CODES[number];

export interface OfflineKnowledgeCandidate {
  skill: OfflineGuidanceSkill;
  refs: string[];
  reasons: OfflineReasonCode[];
  files: string[];
}
export interface OfflineKnowledgeBlock {
  advisory: true;
  note: string;
  candidates: OfflineKnowledgeCandidate[];
}
export interface OfflineCandidateAuditSummary {
  count: number;
  skills: string[];
  /** `<skill>/<ref>` keys. */
  refs: string[];
  reasons: string[];
}

/** Explicit extension classes; anything else (`.bin`, `.dat`, no extension, ...) is generic and never a mismatch. */
type FileClass = 'text' | 'image' | 'archive' | 'capture' | 'executable';
const EXTENSION_CLASSES: Readonly<Record<string, FileClass>> = Object.freeze({
  ...Object.fromEntries(['.txt', '.md', '.log', '.csv', '.json', '.xml', '.yaml', '.yml'].map(e => [e, 'text' as const])),
  ...Object.fromEntries(['.png', '.jpg', '.jpeg', '.gif'].map(e => [e, 'image' as const])),
  ...Object.fromEntries(['.zip', '.gz', '.tar', '.tgz', '.7z'].map(e => [e, 'archive' as const])),
  ...Object.fromEntries(['.pcap', '.pcapng'].map(e => [e, 'capture' as const])),
  ...Object.fromEntries(['.elf', '.exe', '.dll', '.so', '.class', '.pyc'].map(e => [e, 'executable' as const]))
});

export function declaredExtensionClass(name: string): FileClass | undefined {
  return EXTENSION_CLASSES[extname(name).toLowerCase()];
}

interface Hit { skill: OfflineGuidanceSkill; ref: string; reason: OfflineReasonCode; file: string }
interface MagicFact { reason: OfflineReasonCode; cls: FileClass; skill: OfflineGuidanceSkill; ref: string }

const REVERSE = 'reverse-binary-analysis', MISC = 'misc-forensics-analysis', CRYPTO = 'crypto-mathematics-analysis';
const startsWith = (b: Buffer, bytes: readonly number[], at = 0) => b.length >= at + bytes.length && bytes.every((v, i) => b[at + i] === v);

/** Magic-byte facts of one file prefix (and, for ZIP, its tail). Several facts may hold (a JAR is both bytecode container and archive). */
export function detectMagicFacts(name: string, head: Buffer, tail?: Buffer): MagicFact[] {
  const facts: MagicFact[] = [];
  const bin = (reason: OfflineReasonCode) => facts.push({ reason, cls: 'executable', skill: REVERSE, ref: 'binary-format-and-static-analysis' });
  const bytecode = (reason: OfflineReasonCode) => facts.push({ reason, cls: 'executable', skill: REVERSE, ref: 'bytecode-and-firmware-unpacking' });
  const archive = (reason: OfflineReasonCode, cls: FileClass = 'archive') => facts.push({ reason, cls, skill: MISC, ref: 'archive-and-metadata-analysis' });
  const capture = (reason: OfflineReasonCode) => facts.push({ reason, cls: 'capture', skill: MISC, ref: 'offline-log-and-pcap-analysis' });

  if (startsWith(head, [0x7f, 0x45, 0x4c, 0x46])) {
    if (head[4] === 1) bin('magic_elf32');
    else if (head[4] === 2) bin('magic_elf64');
  } else if (startsWith(head, [0x4d, 0x5a]) && head.length >= 0x40) {
    const lfanew = head.readUInt32LE(0x3c);
    if (lfanew >= 0x40 && lfanew + 4 <= head.length && startsWith(head, [0x50, 0x45, 0, 0], lfanew)) bin('magic_pe');
  } else if ([[0xcf, 0xfa, 0xed, 0xfe], [0xce, 0xfa, 0xed, 0xfe], [0xfe, 0xed, 0xfa, 0xcf], [0xfe, 0xed, 0xfa, 0xce]].some(m => startsWith(head, m))) {
    bin('magic_macho');
  } else if (startsWith(head, [0x21, 0x3c, 0x61, 0x72, 0x63, 0x68, 0x3e, 0x0a])) {
    bin('magic_ar');
  } else if (startsWith(head, [0xca, 0xfe, 0xba, 0xbe]) && head.length >= 8) {
    const major = head.readUInt16BE(6);
    if (major >= 45 && major <= 70) bytecode('magic_java_class');
  } else if (startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])) {
    const marker = (b: Buffer | undefined) => !!b && (b.includes('META-INF/') || b.includes('classes.dex'));
    if (marker(head) || marker(tail)) bytecode('zip_jar_or_apk');
    archive('magic_zip');
  } else if (startsWith(head, [0x1f, 0x8b, 0x08])) {
    archive('magic_gzip');
  } else if (startsWith(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    archive('magic_7z');
  } else if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    archive('magic_png', 'image');
  } else if (startsWith(head, [0xff, 0xd8, 0xff])) {
    archive('magic_jpeg', 'image');
  } else if (startsWith(head, [0x47, 0x49, 0x46, 0x38])) {
    archive('magic_gif', 'image');
  } else if ([[0xd4, 0xc3, 0xb2, 0xa1], [0xa1, 0xb2, 0xc3, 0xd4], [0x4d, 0x3c, 0xb2, 0xa1], [0xa1, 0xb2, 0x3c, 0x4d]].some(m => startsWith(head, m))) {
    capture('magic_pcap');
  } else if (startsWith(head, [0x0a, 0x0d, 0x0d, 0x0a]) && (startsWith(head, [0x1a, 0x2b, 0x3c, 0x4d], 8) || startsWith(head, [0x4d, 0x3c, 0x2b, 0x1a], 8))) {
    capture('magic_pcapng');
  }
  if (!facts.length && head.length >= 16 && head[2] === 0x0d && head[3] === 0x0a) {
    // Python 3.x: 16-byte header (magic, flags, date|hash, size), then a marshal code object (0xE3 / 0x63) — or the `.pyc` extension.
    const magic = head.readUInt16LE(0), flags = head.readUInt32LE(4);
    const codeObject = head.length > 16 && (head[16] === 0xe3 || head[16] === 0x63);
    if (magic >= 3000 && magic < 4000 && flags <= 3 && (extname(name).toLowerCase() === '.pyc' || codeObject)) bytecode('magic_pyc');
  }
  if (!facts.length && head.length >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') archive('magic_tar');
  return facts;
}

function decodeText(head: Buffer): string | undefined {
  if (head.includes(0)) return undefined;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(head); } catch {
    // A prefix cut inside a multi-byte sequence: retry without the last (incomplete) up to 3 bytes.
    for (let cut = 1; cut <= 3; cut++) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - cut)); } catch { /* keep trying */ }
    }
    return undefined;
  }
}
const isPureAscii = (text: string) => /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text);

const ISO_LINE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/;
const SYSLOG_LINE = /^(?:<\d{1,3}>)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2}\b/;
export function countTimestampLines(text: string): number {
  return text.split(/\r?\n/).filter(line => ISO_LINE.test(line) || SYSLOG_LINE.test(line)).length;
}

/** Explicit encodings of a pure-ASCII text body (whitespace-stripped length >= 24). */
export function detectEncodings(text: string): OfflineReasonCode[] {
  if (!isPureAscii(text)) return [];
  const stripped = text.replace(/\s+/g, '');
  if (stripped.length < 24) return [];
  const out: OfflineReasonCode[] = [];
  if (/^[0-9a-fA-F]+$/.test(stripped) && stripped.length >= 32 && stripped.length % 2 === 0 && /[0-9]/.test(stripped) && /[a-fA-F]/.test(stripped)) out.push('encoded_hex');
  else if (/^[A-Za-z0-9+/]+={0,2}$/.test(stripped) && (stripped.length % 4 === 0 || stripped.includes('='))
    // Excludes prose: base64 lines carry no inner spaces, and mix case with a digit or a `+`/`/`/`=` symbol.
    && !/[ \t]/.test(text.trim()) && /[A-Z]/.test(stripped) && /[a-z]/.test(stripped) && /[0-9+/=]/.test(stripped)) out.push('encoded_base64');
  if ((text.match(/%[0-9A-Fa-f]{2}/g) ?? []).length >= 6) out.push('encoded_percent');
  if ((text.match(/\\u[0-9A-Fa-f]{4}/g) ?? []).length >= 4) out.push('encoded_unicode_escape');
  return out;
}

const PEM_HEADER = /-----BEGIN (?:(?:RSA |EC )?PUBLIC KEY|CERTIFICATE)-----/;
const CRYPTO_WORDS = /\b(?:RSA|AES|HMAC|SHA-?256|GCM|CBC|ECDSA)\b|\b(?:ciphertext|nonce|modulus)\b/i;
const BIG_PARAM = /\b0x[0-9a-fA-F]{8,}\b|\b(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{16,}\b|\b\d{8,}\b/;
const NUMBER_THEORY_WORDS = /\b(?:mod|modulo|gcd|lcm|prime|CRT|Euler)\b|modular inverse|finite field|pow\(|模逆|同餘|質數|有限域/i;
const INTEGER_PARAM = /\b\d{3,}\b|\d+\s*(?:\*\*|\^|%|≡)\s*\d+|≡\s*\d|pow\(\s*\d/;

/** Crypto/number-theory facts of a text body (a parameter file, or `statement.md` of a target-less challenge). */
export function detectCryptoFacts(text: string): Array<{ ref: string; reason: OfflineReasonCode }> {
  const out: Array<{ ref: string; reason: OfflineReasonCode }> = [];
  if (PEM_HEADER.test(text)) out.push({ ref: 'cryptographic-primitives', reason: 'pem_block' });
  if (CRYPTO_WORDS.test(text) && BIG_PARAM.test(text)) out.push({ ref: 'cryptographic-primitives', reason: 'crypto_primitive_params' });
  if (NUMBER_THEORY_WORDS.test(text) && INTEGER_PARAM.test(text)) {
    out.push({ ref: 'number-theory-and-modular-arithmetic', reason: 'number_theory_params' });
    out.push({ ref: 'mathematical-computation-and-validation', reason: 'number_theory_params' });
  }
  return out;
}

/** Facts of one material, from its bounded prefix (and ZIP tail). Pure: no I/O. */
export function detectMaterialHits(name: string, head: Buffer, options: { tail?: Buffer; offlineStatement: boolean }): Hit[] {
  const hits: Hit[] = [];
  if (name === 'statement.md') {
    const text = decodeText(head);
    if (options.offlineStatement && text !== undefined) for (const f of detectCryptoFacts(text)) hits.push({ skill: CRYPTO, ref: f.ref, reason: f.reason, file: name });
    return hits;
  }
  const facts = detectMagicFacts(name, head, options.tail);
  if (facts.length) {
    const declared = declaredExtensionClass(name);
    const mismatch = declared !== undefined && !facts.some(f => f.cls === declared);
    for (const f of facts) {
      hits.push({ skill: f.skill, ref: f.ref, reason: f.reason, file: name });
      if (mismatch) hits.push({ skill: f.skill, ref: f.ref, reason: 'extension_mismatch', file: name });
    }
    if (mismatch) hits.push({ skill: MISC, ref: 'file-format-and-encoding', reason: 'extension_mismatch', file: name });
    return hits;
  }
  const text = decodeText(head);
  if (text === undefined) return hits;
  if (countTimestampLines(text) >= 3) hits.push({ skill: MISC, ref: 'offline-log-and-pcap-analysis', reason: 'timestamped_log', file: name });
  for (const reason of detectEncodings(text)) hits.push({ skill: MISC, ref: 'file-format-and-encoding', reason, file: name });
  for (const f of detectCryptoFacts(text)) hits.push({ skill: CRYPTO, ref: f.ref, reason: f.reason, file: name });
  return hits;
}

/** Groups hits into candidates (fixed domain order), keeping only installed Skills and their existing references. */
export function buildOfflineKnowledgeBlock(hits: readonly Hit[], installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[]): OfflineKnowledgeBlock | undefined {
  const installed = new Map(installedSkills.map(s => [s.name, new Set(s.references)]));
  const candidates: OfflineKnowledgeCandidate[] = [];
  for (const skill of OFFLINE_GUIDANCE_SKILLS) {
    const refsOf = installed.get(skill);
    if (!refsOf) continue;
    const mine = hits.filter(h => h.skill === skill && refsOf.has(h.ref));
    if (!mine.length) continue;
    const files: string[] = [];
    for (const h of mine) if (!files.includes(h.file)) files.push(h.file);
    candidates.push({
      skill,
      refs: [...new Set(mine.map(h => h.ref))].sort((a, b) => a.localeCompare(b)),
      reasons: OFFLINE_REASON_CODES.filter(r => mine.some(h => h.reason === r)),
      files
    });
  }
  return candidates.length ? fitOfflineKnowledgeBlock({ advisory: true, note: OFFLINE_KNOWLEDGE_ADVISORY_NOTE, candidates }) : undefined;
}

const blockBytes = (block: OfflineKnowledgeBlock) => Buffer.byteLength(JSON.stringify(block), 'utf8');
const clampName = (name: string) => Array.from(name).slice(0, OFFLINE_MAX_FILE_NAME_CHARS).join('');

/**
 * Deterministic §2.2.2 bound: (1) clamp names to 64 characters, then drop `files` from the tail (round-robin from the last candidate, each
 * keeps >= 1); (2) drop `reasons` the same way (each keeps >= 1); (3) drop whole candidates from the tail. Returns undefined when none is left.
 */
export function fitOfflineKnowledgeBlock(input: OfflineKnowledgeBlock, maxBytes = OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES): OfflineKnowledgeBlock | undefined {
  const block: OfflineKnowledgeBlock = { advisory: true, note: input.note, candidates: input.candidates.map(c => ({ ...c, refs: [...c.refs], reasons: [...c.reasons], files: [...c.files] })) };
  if (!block.candidates.length) return undefined;
  if (blockBytes(block) <= maxBytes) return block;
  for (const c of block.candidates) c.files = c.files.map(clampName);
  const shrink = (key: 'files' | 'reasons') => {
    while (blockBytes(block) > maxBytes) {
      let changed = false;
      for (let i = block.candidates.length - 1; i >= 0 && blockBytes(block) > maxBytes; i--) {
        const list = block.candidates[i]![key] as unknown[];
        if (list.length > 1) { list.pop(); changed = true; }
      }
      if (!changed) return;
    }
  };
  shrink('files');
  shrink('reasons');
  while (block.candidates.length && blockBytes(block) > maxBytes) block.candidates.pop();
  return block.candidates.length ? block : undefined;
}

/** Re-presents a cached block with names passed through `cleanName` (redaction), re-applying the byte bound. */
export function presentOfflineKnowledgeBlock(block: OfflineKnowledgeBlock | undefined, cleanName: (name: string) => string): OfflineKnowledgeBlock | undefined {
  if (!block) return undefined;
  return fitOfflineKnowledgeBlock({ ...block, candidates: block.candidates.map(c => ({ ...c, files: c.files.map(f => cleanName(f)) })) });
}

async function readBounded(path: string, size: number, zipTail: boolean): Promise<{ head: Buffer; tail?: Buffer }> {
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(Math.min(size, OFFLINE_MAX_PREFIX_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const prefix = head.subarray(0, bytesRead);
    if (!zipTail || size <= prefix.length) return { head: prefix };
    const isZip = startsWith(prefix, [0x50, 0x4b, 0x03, 0x04]) || startsWith(prefix, [0x50, 0x4b, 0x05, 0x06]);
    if (!isZip) return { head: prefix };
    const tailLen = Math.min(size - prefix.length, OFFLINE_MAX_ZIP_TAIL_BYTES);
    const tail = Buffer.alloc(tailLen);
    const read = await handle.read(tail, 0, tailLen, size - tailLen);
    return { head: prefix, tail: tail.subarray(0, read.bytesRead) };
  } finally {
    await handle.close();
  }
}

/**
 * V26.3：該檔命中是否只有普通 ZIP 的一般封存建議。線上題常附源碼 ZIP，單一 ZIP 魔術字節不是取證證據；帶 `zip_jar_or_apk` 或
 * `extension_mismatch` 的檔案另有獨立事實，不算弱命中。空命中回 false。
 */
function isWeakOnlineZipOnly(fileHits: readonly Hit[]): boolean {
  return fileHits.length > 0 && fileHits.every(h => h.skill === MISC && h.ref === 'archive-and-metadata-analysis' && h.reason === 'magic_zip');
}

/**
 * Advisory candidates for one prepared challenge: at most the first 16 pinned materials, 8,192 prefix bytes each (plus at most 8,192 ZIP tail
 * bytes), regular files only. Unreadable materials are skipped. Undefined when nothing offline-analysable is found (no field is presented).
 */
export async function detectOfflineKnowledgeCandidates(
  challenge: Pick<PreparedChallenge, 'id' | 'target' | 'materials' | 'materialsDir'>,
  installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[],
  options?: { enabled?: boolean }
): Promise<OfflineKnowledgeBlock | undefined> {
  if (options?.enabled === false) return undefined;
  if (!installedSkills.some(s => (OFFLINE_GUIDANCE_SKILLS as readonly string[]).includes(s.name))) return undefined;
  const hits: Hit[] = [];
  for (const material of challenge.materials.slice(0, OFFLINE_MAX_MATERIALS)) {
    const name = material.name;
    if (!name || name !== basename(name) || name === '.' || name === '..') continue;
    const path = join(challenge.materialsDir, name);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) continue;
      const { head, tail } = await readBounded(path, stat.size, name !== 'statement.md');
      const fileHits = detectMaterialHits(name, head, { ...(tail ? { tail } : {}), offlineStatement: challenge.target === null });
      // 逐檔判斷，多個普通 ZIP 不互相佐證；只有嚴格 `null` 算離線題，與 statement 規則及 Web 分類一致。
      if (challenge.target !== null && isWeakOnlineZipOnly(fileHits)) continue;
      hits.push(...fileHits);
    } catch {
      continue;
    }
  }
  return buildOfflineKnowledgeBlock(hits, installedSkills);
}

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b));
const REASON_SET = new Set<string>(OFFLINE_REASON_CODES);
const SKILL_SET = new Set<string>(OFFLINE_GUIDANCE_SKILLS);

/** Whitelisted audit summary (no file names, no material text). Several blocks (one per challenge) are folded into one summary. */
export function summarizeOfflineCandidateAudit(input: OfflineKnowledgeBlock | readonly OfflineKnowledgeBlock[]): OfflineCandidateAuditSummary {
  const blocks = Array.isArray(input) ? input as readonly OfflineKnowledgeBlock[] : [input as OfflineKnowledgeBlock];
  const candidates = blocks.flatMap(b => b.candidates).filter(c => SKILL_SET.has(c.skill));
  return {
    count: candidates.length,
    skills: sortedUnique(candidates.map(c => c.skill)),
    refs: sortedUnique(candidates.flatMap(c => c.refs.filter(r => /^[a-z0-9][a-z0-9-]{0,63}$/.test(r)).map(r => `${c.skill}/${r}`))),
    reasons: sortedUnique(candidates.flatMap(c => c.reasons.filter(r => REASON_SET.has(r))))
  };
}

/** Path (relative to the skill root) of a native read that may count as a reference-read signal; anything else is not recorded. */
export function knowledgeReadSignalPath(relative: string): string | undefined {
  const normalized = relative.split(/[\\/]+/).join('/');
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/(?:references\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\.md|SKILL\.md)$/.test(normalized) ? normalized : undefined;
}
export function knowledgeSkillSignalName(name: string): string | undefined {
  const trimmed = name.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(trimmed) ? trimmed : undefined;
}

export interface KnowledgeLifecycleAuditRecord { op: string; allow: boolean; detail?: unknown }
export interface KnowledgeLifecycleSummary {
  installed: { skills: number; references: number; names: string[] };
  discovered: { methodIndexPresented: boolean; candidateSkills: string[]; candidateRefs: string[] };
  delivered: { files: string[]; bytes: number; triggers: { load: number; dispatch: number; peer: number } };
  usedSignals: { note: typeof KNOWLEDGE_USED_SIGNAL_NOTE; skillCalls: { count: number; names: string[] }; referenceReads: { count: number; files: string[] } };
}

/**
 * V3 §2.2.3: four separate layers of one run's knowledge lifecycle. A candidate shown is not a delivery, a delivery is not a use, and a
 * use signal is only a successful native `skill` call or a native `read` of an installed reference path — never proof of reasoning use.
 */
export function summarizeKnowledgeLifecycle(audit: readonly KnowledgeLifecycleAuditRecord[], installedSkills: readonly Pick<InstalledSkill, 'name' | 'references'>[]): KnowledgeLifecycleSummary {
  const installed = new Map(installedSkills.map(s => [s.name, new Set(s.references)]));
  const refKeys = new Set(installedSkills.flatMap(s => s.references.map(r => `${s.name}/${r}`)));
  const fileKeys = new Set(installedSkills.flatMap(s => s.references.map(r => `${s.name}/${r}.md`)));
  let methodIndexPresented = false, bytes = 0;
  const candidateSkills = new Set<string>(), candidateRefs = new Set<string>(), delivered = new Set<string>();
  const triggers = { load: 0, dispatch: 0, peer: 0 };
  let skillCalls = 0, referenceReads = 0;
  const skillNames = new Set<string>(), readFiles = new Set<string>();
  for (const record of audit) {
    if (!record.allow || !record.detail || typeof record.detail !== 'object') continue;
    const d = record.detail as Record<string, unknown>;
    if (record.op === 'context.presented') {
      if (typeof d.method_index_count === 'number' && d.method_index_count > 0) methodIndexPresented = true;
      const offline = d.offline_knowledge_candidates as { skills?: unknown; refs?: unknown } | undefined;
      if (offline && typeof offline === 'object') {
        for (const s of Array.isArray(offline.skills) ? offline.skills : []) if (typeof s === 'string' && installed.has(s)) candidateSkills.add(s);
        for (const r of Array.isArray(offline.refs) ? offline.refs : []) if (typeof r === 'string' && refKeys.has(r)) candidateRefs.add(r);
      }
      const sr = d.skill_references as { files?: unknown; bytes?: unknown; triggers?: unknown } | undefined;
      if (sr && typeof sr === 'object') {
        for (const f of Array.isArray(sr.files) ? sr.files : []) if (typeof f === 'string' && fileKeys.has(f)) delivered.add(f);
        if (typeof sr.bytes === 'number' && Number.isFinite(sr.bytes) && sr.bytes > 0) bytes += sr.bytes;
        for (const t of Array.isArray(sr.triggers) ? sr.triggers : []) if (t === 'load' || t === 'dispatch' || t === 'peer') triggers[t as keyof typeof triggers]++;
      }
    } else if (record.op === 'knowledge.signal') {
      if (d.tool === 'skill' && typeof d.name === 'string' && installed.has(d.name)) { skillCalls++; skillNames.add(d.name); }
      if (d.tool === 'read' && typeof d.path === 'string') {
        const m = /^([^/]+)\/references\/([^/]+)\.md$/.exec(d.path);
        if (m && installed.get(m[1]!)?.has(m[2]!)) { referenceReads++; readFiles.add(`${m[1]}/${m[2]}.md`); }
      }
    }
  }
  return {
    installed: { skills: installedSkills.length, references: installedSkills.reduce((n, s) => n + s.references.length, 0), names: installedSkills.map(s => s.name) },
    discovered: { methodIndexPresented, candidateSkills: sortedUnique(candidateSkills), candidateRefs: sortedUnique(candidateRefs) },
    delivered: { files: sortedUnique(delivered), bytes, triggers },
    usedSignals: { note: KNOWLEDGE_USED_SIGNAL_NOTE, skillCalls: { count: skillCalls, names: sortedUnique(skillNames) }, referenceReads: { count: referenceReads, files: sortedUnique(readFiles) } }
  };
}
