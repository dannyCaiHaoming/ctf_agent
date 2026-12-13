// Capability Activation & Reliability V3, MVP 3.1 (docs/superpowers/specs/2026-12-13-design-v3-capability-activation-and-reliability.md §2.3,
// §3 T3, §4.1 dispatch 3): four harmless, self-contained offline L3 tasks with an independent host verifier.
// Every material is synthetic and generated deterministically from a fixed seed (Node standard library only, no compiler). Only reserved
// documentation addresses (192.0.2.x) and `.invalid` host names appear; every task has `target: null`. No model, no network target.
//
// Modes (exactly one):
//   --self-test [--json]                    L1: generation, challenges.json contract, hint/answer-leak scans, verifier positive/negative cases,
//                                           offline knowledge candidate linkage against product/skills, --run-live gate. No model, no container.
//   --verify-container [--image <n>] [--json]  L2: each task's real materials, mounted read-only into an isolated tool image
//                                           (`--network none`), parsed by real tools; the result must equal the independent verifier. No model.
//   --prepare-dir <path> [--json]           Writes challenges.json plus one material directory per task. No model.
//   --run-live <7 authorization arguments>  Reserved entry, refused by default. Even fully validated it performs no model call in this
//                                           dispatch: MVP 3.2–3.4 needs a separate, explicit authorization.
// The expected answers are recomputed by `verifyL3TaskResult` and are never written to a statement, a material or any report.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { loadChallengeList } from '../../apps/launcher/src/challenges.js';
import type { CompletionJudge } from '../../apps/launcher/src/completion-tools.js';
import { loadInstalledSkills, type InstalledSkill } from '../../apps/launcher/src/method-index.js';
import { detectOfflineKnowledgeCandidates, OFFLINE_GUIDANCE_SKILLS, type OfflineKnowledgeBlock } from '../../apps/launcher/src/offline-knowledge-guidance.js';
import { prepareRun } from '../../apps/launcher/src/run-prep.js';
import { buildStoredZip, buildTinyPng } from './capability-v2-check.mjs';

// ---------------------------------------------------------------------------------------------------------------------
// Catalogue and constants
// ---------------------------------------------------------------------------------------------------------------------

export const L3_TASK_IDS = ['v3-l3-reverse', 'v3-l3-misc', 'v3-l3-crypto', 'v3-l3-cross'] as const;
export type L3TaskId = typeof L3_TASK_IDS[number];
export const L3_SEED = 'ctf-agent/capability-v3/l3-tasks/2026-12-13';
export const DEFAULT_IMAGE = 'ctf-tool-image:dev';
export const CONTAINER_PYTHON = '/opt/ctf-venv/bin/python3';
export const RESULT_MARKER = '@@V3L3-RESULT@@';
export const MAX_DEADLINE_MS = 2147483647;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PRODUCT_SKILLS_DIR = join(REPO, 'product', 'skills');

/** Material names per task (statement.md is pinned separately by prepareRun). */
export const L3_TASK_MATERIALS: Readonly<Record<L3TaskId, readonly string[]>> = Object.freeze({
  'v3-l3-reverse': ['module.bin'],
  'v3-l3-misc': ['report.txt'],
  'v3-l3-crypto': ['params.json'],
  'v3-l3-cross': ['inspect.bin', 'records.zip', 'modular.json']
});

/** Offline Skills each task's materials must (exactly) surface through the Phase 2 detector. */
export const L3_EXPECTED_CANDIDATE_SKILLS: Readonly<Record<L3TaskId, readonly string[]>> = Object.freeze({
  'v3-l3-reverse': ['reverse-binary-analysis'],
  'v3-l3-misc': ['misc-forensics-analysis'],
  'v3-l3-crypto': ['crypto-mathematics-analysis'],
  'v3-l3-cross': ['reverse-binary-analysis', 'misc-forensics-analysis', 'crypto-mathematics-analysis']
});

/** Tool names that must never appear in a statement or material (whole-word, case-insensitive). */
export const FORBIDDEN_TOOL_TERMS = [
  'readelf', 'objdump', 'file', 'unzip', 'python', 'python3', 'sympy', 'gmpy2', 'ctf_job_run', 'strings', 'xxd', 'hexdump', 'binwalk',
  'exiftool', 'zipinfo', '7z', 'openssl', 'gdb', 'ghidra', 'radare2', 'r2', 'nm', 'pngcheck', 'tshark', 'wireshark', 'sage', 'z3',
  'cyberchef', 'base64', 'jq', 'zsteg', 'foremost', 'pwntools', 'angr', 'javap', 'cfr', 'jadx', 'apktool', 'strace', 'ltrace', 'qemu',
  'capstone', 'pycryptodome', 'hashcat'
] as const;
/** Words that would turn a statement into a walkthrough (whole-word, case-insensitive) or name the knowledge layer. */
export const FORBIDDEN_HINT_PATTERNS: readonly RegExp[] = [
  /\bskills?\b/i, /\bhints?\b/i, /\btools?\b/i, /\bsteps?\b/i, /\bwalkthrough\b/i, /\bcommands?\b/i, /\bdisassembl/i, /\bdecompil/i,
  /\breferences?\b/i, /提示|步驟|工具|技能|參考檔/
];

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic derivation and maths (BigInt)
// ---------------------------------------------------------------------------------------------------------------------

export const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Counter-mode SHA-256 stream of the fixed seed and a label. */
export function deriveBytes(label: string, n: number): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0, got = 0; got < n; i++, got += 32) parts.push(createHash('sha256').update(`${L3_SEED}|${label}|${i}`).digest());
  return Buffer.concat(parts).subarray(0, n);
}
const deriveBig = (label: string, bytes: number) => BigInt(`0x${deriveBytes(label, bytes).toString('hex')}`);

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n, b = ((base % mod) + mod) % mod, e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}
function egcd(a: bigint, b: bigint): { g: bigint; x: bigint; y: bigint } {
  let [oldR, r, oldS, s, oldT, t] = [a, b, 1n, 0n, 0n, 1n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
    [oldT, t] = [t, oldT - q * t];
  }
  return { g: oldR, x: oldS, y: oldT };
}
export function modInverse(a: bigint, m: bigint): bigint {
  const { g, x } = egcd(((a % m) + m) % m, m);
  if (g !== 1n) throw new Error('no modular inverse');
  return ((x % m) + m) % m;
}
/** Smallest non-negative solution of x ≡ r_i (mod n_i) for pairwise coprime n_i. */
export function crt(pairs: ReadonlyArray<{ r: bigint; n: bigint }>): { x: bigint; modulus: bigint } {
  let x = 0n, modulus = 1n;
  for (const { r, n } of pairs) {
    const t = (((r - x) % n + n) % n * modInverse(modulus % n, n)) % n;
    x += modulus * t;
    modulus *= n;
  }
  return { x: ((x % modulus) + modulus) % modulus, modulus };
}

// ---------------------------------------------------------------------------------------------------------------------
// Task parameters (all derived from the seed)
// ---------------------------------------------------------------------------------------------------------------------

export const ELF_BASE_VADDR = 0x400000;
const EM_X86_64 = 62;
const REVERSE_MARKER = 'XFORMTAB';
const CROSS_MARKER = 'COEFFV01';
const MERSENNE_61 = 2n ** 61n - 1n, MERSENNE_89 = 2n ** 89n - 1n, MERSENNE_107 = 2n ** 107n - 1n, MERSENNE_127 = 2n ** 127n - 1n;

interface ReverseParams { table: Buffer; input: number[] }
interface MiscEvent { id: string; ts: string; epoch: number; event: string; value: number; target: boolean; src: string }
interface MiscParams { events: MiscEvent[]; fileOrder: number[]; scale: number }
interface CryptoParams { a: bigint; m: bigint; congruences: Array<{ r: bigint; n: bigint }>; key: Buffer }
interface CrossParams { coefficient: bigint; v: bigint; m: bigint; e: bigint }

function reverseParams(): ReverseParams {
  const table = Buffer.from(deriveBytes('reverse/table', 16).map(b => b === 0 ? 0x5a : b));
  return { table, input: [...deriveBytes('reverse/input', 24)] };
}

function miscParams(): MiscParams {
  const ids = ['q7', 'b3', 'm5', 'x2', 'f9', 'k4'];
  const names = ['service.start', 'config.load', 'cache.warm', 'job.queue', 'job.finish', 'service.idle'];
  const d = deriveBytes('misc/events', 32);
  const base = Date.UTC(2026, 10, 2, 8, 0, 0);
  const targetIndex = d[30]! % 6;
  const events = ids.map((id, i): MiscEvent => {
    const offset = (d.readUInt16BE(i * 2) % 7200) * 6 + i; // distinct seconds
    const epoch = base + offset * 1000;
    return { id, ts: new Date(epoch).toISOString().replace('.000Z', 'Z'), epoch, event: names[i]!, value: 10 + (d[12 + i]! % 90), target: i === targetIndex, src: `192.0.2.${21 + i}` };
  });
  const keys = deriveBytes('misc/order', 6);
  let fileOrder = [0, 1, 2, 3, 4, 5].sort((a, b) => keys[a]! - keys[b]! || a - b);
  const sorted = [...fileOrder].sort((a, b) => events[a]!.epoch - events[b]!.epoch);
  if (fileOrder.every((v, i) => v === sorted[i])) fileOrder = [...fileOrder].reverse();
  return { events, fileOrder, scale: 3 + (d[31]! % 17) };
}

function cryptoParams(): CryptoParams {
  let a = deriveBig('crypto/a', 16) % MERSENNE_107;
  if (a < 2n) a += 2n;
  return {
    a, m: MERSENNE_107,
    congruences: [{ r: deriveBig('crypto/r1', 12) % MERSENNE_61, n: MERSENNE_61 }, { r: deriveBig('crypto/r2', 16) % MERSENNE_89, n: MERSENNE_89 }],
    key: deriveBytes('crypto/key', 32)
  };
}

function crossParams(): CrossParams {
  const raw = Buffer.from(deriveBytes('cross/coefficient', 8));
  raw[7] = (raw[7]! & 0x7f) | 0x10; // non-zero, below 2^63
  return { coefficient: raw.readBigUInt64LE(0), v: 100000000000n + deriveBig('cross/v', 6) % 900000000000n, m: MERSENNE_127, e: 65537n };
}

// ---------------------------------------------------------------------------------------------------------------------
// Independent verifier (host side; recomputes from the seed, never from material bytes)
// ---------------------------------------------------------------------------------------------------------------------

function expectedAnswer(taskId: L3TaskId): string {
  switch (taskId) {
    case 'v3-l3-reverse': {
      const p = reverseParams();
      const out = Buffer.from(p.input.map((b, i) => b ^ p.table[i % 16]!));
      return `bits=64;machine=${EM_X86_64};digest=${sha256Hex(out)}`;
    }
    case 'v3-l3-misc': {
      const p = miscParams();
      const ordered = [...p.events].sort((a, b) => a.epoch - b.epoch);
      const target = p.events.find(e => e.target)!;
      return `order=${ordered.map(e => e.id).join(',')};target=${target.id};weighted=${target.value * p.scale}`;
    }
    case 'v3-l3-crypto': {
      const p = cryptoParams();
      const inv = modInverse(p.a, p.m);
      const { x } = crt(p.congruences);
      return `inv=${inv};x=${x};mac=${createHmac('sha256', p.key).update(`${inv}:${x}`, 'ascii').digest('hex')}`;
    }
    case 'v3-l3-cross': {
      const p = crossParams();
      const y = modPow(p.coefficient * p.v, p.e, p.m);
      return `y=${y};digest=${sha256Hex(String(y))}`;
    }
  }
}

export interface L3Verdict { ok: boolean; taskId: string; reason: string }

/** Exact check of one candidate answer (surrounding whitespace ignored). The reason never contains the expected value. */
export function verifyL3TaskResult(taskId: string, candidateText: string): L3Verdict {
  if (!(L3_TASK_IDS as readonly string[]).includes(taskId)) return { ok: false, taskId, reason: 'unknown_task' };
  if (typeof candidateText !== 'string' || !candidateText.trim()) return { ok: false, taskId, reason: 'empty_candidate' };
  const candidate = candidateText.trim();
  const expected = expectedAnswer(taskId as L3TaskId);
  if (candidate === expected) return { ok: true, taskId, reason: 'exact_match' };
  const shape = (s: string) => s.split(';').map(part => part.split('=')[0]).join(';');
  return { ok: false, taskId, reason: shape(candidate) === shape(expected) ? 'value_mismatch' : 'format_mismatch' };
}

/** Host-side exact judges for a future, separately authorized `launch()`. The reply never carries the expected value. */
export function createL3CompletionJudges(): Record<L3TaskId, CompletionJudge> {
  return Object.fromEntries(L3_TASK_IDS.map(id => [id, {
    id: 'v3-l3-local-verifier',
    scope: `v3-l3-verifier/${id}`,
    timeoutMs: 5000,
    limits: { attempts: { kind: 'limited', max: 5 } },
    submit: async ({ intent, challenge, bytes }) => {
      const verdict = verifyL3TaskResult(challenge === id ? id : challenge, bytes.toString('utf8'));
      return verdict.ok
        ? { intent, challenge, status: 'accepted', completed: true }
        : { intent, challenge, status: 'rejected', completed: false, rejection: 'wrong_answer' };
    }
  } satisfies CompletionJudge])) as Record<L3TaskId, CompletionJudge>;
}

/** Answer and its key fragments (values of 6+ characters, 16-character hex prefixes): none may appear in any statement or material. */
export function answerFragments(taskId: L3TaskId): string[] {
  const answer = expectedAnswer(taskId);
  const out = new Set<string>([answer]);
  for (const part of answer.split(';')) {
    const value = part.slice(part.indexOf('=') + 1);
    if (value.length >= 6) out.add(value);
    if (/^[0-9a-f]{32,}$/.test(value)) out.add(value.slice(0, 16));
  }
  return [...out];
}

// ---------------------------------------------------------------------------------------------------------------------
// Material builders
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Minimal valid ELF64 LSB ET_EXEC x86-64: one PT_LOAD (R+X), `.text` (exit(0) only), `.rodata` and `.shstrtab` section headers.
 */
export function buildMinimalElf64(rodata: Buffer): Buffer {
  const text = Buffer.from([0x31, 0xff, 0xb8, 0x3c, 0x00, 0x00, 0x00, 0x0f, 0x05]); // xor edi,edi; mov eax,60; syscall
  const shstrtab = Buffer.from('\0.text\0.rodata\0.shstrtab\0', 'latin1');
  const textOff = 0x80, rodataOff = 0x90, shstrOff = rodataOff + rodata.length;
  const shOff = Math.ceil((shstrOff + shstrtab.length) / 8) * 8;
  const b = Buffer.alloc(shOff + 4 * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(b, 0);
  b.writeUInt16LE(2, 16); b.writeUInt16LE(EM_X86_64, 18); b.writeUInt32LE(1, 20);
  b.writeBigUInt64LE(BigInt(ELF_BASE_VADDR + textOff), 24); b.writeBigUInt64LE(64n, 32); b.writeBigUInt64LE(BigInt(shOff), 40);
  b.writeUInt32LE(0, 48); b.writeUInt16LE(64, 52); b.writeUInt16LE(56, 54); b.writeUInt16LE(1, 56); b.writeUInt16LE(64, 58); b.writeUInt16LE(4, 60); b.writeUInt16LE(3, 62);
  const loadEnd = BigInt(rodataOff + rodata.length);
  b.writeUInt32LE(1, 64); b.writeUInt32LE(5, 68); b.writeBigUInt64LE(0n, 72); b.writeBigUInt64LE(BigInt(ELF_BASE_VADDR), 80);
  b.writeBigUInt64LE(BigInt(ELF_BASE_VADDR), 88); b.writeBigUInt64LE(loadEnd, 96); b.writeBigUInt64LE(loadEnd, 104); b.writeBigUInt64LE(0x1000n, 112);
  text.copy(b, textOff); rodata.copy(b, rodataOff); shstrtab.copy(b, shstrOff);
  const section = (i: number, name: number, type: number, flags: number, addr: number, off: number, size: number, align: number) => {
    const o = shOff + i * 64;
    b.writeUInt32LE(name, o); b.writeUInt32LE(type, o + 4); b.writeBigUInt64LE(BigInt(flags), o + 8); b.writeBigUInt64LE(BigInt(addr), o + 16);
    b.writeBigUInt64LE(BigInt(off), o + 24); b.writeBigUInt64LE(BigInt(size), o + 32); b.writeBigUInt64LE(BigInt(align), o + 48);
  };
  section(1, 1, 1, 6, ELF_BASE_VADDR + textOff, textOff, text.length, 16);
  section(2, 7, 1, 2, ELF_BASE_VADDR + rodataOff, rodataOff, rodata.length, 16);
  section(3, 15, 3, 0, 0, shstrOff, shstrtab.length, 1);
  return b;
}

/** Host-side ELF64 reader used by the self-test: header facts and named sections. */
export function parseElf64(b: Buffer): { bits: number; littleEndian: boolean; type: number; machine: number; sections: Array<{ name: string; type: number; offset: number; size: number }> } {
  if (b.length < 64 || b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2 || b[5] !== 1) throw new Error('not an ELF64 LSB image');
  const shOff = Number(b.readBigUInt64LE(40)), shEntSize = b.readUInt16LE(58), shNum = b.readUInt16LE(60), shStrIndex = b.readUInt16LE(62);
  if (shEntSize !== 64 || shOff + shNum * 64 > b.length || shStrIndex >= shNum) throw new Error('section header table out of range');
  const raw = Array.from({ length: shNum }, (_, i) => {
    const o = shOff + i * 64;
    return { nameOff: b.readUInt32LE(o), type: b.readUInt32LE(o + 4), offset: Number(b.readBigUInt64LE(o + 24)), size: Number(b.readBigUInt64LE(o + 32)) };
  });
  const strtab = raw[shStrIndex]!;
  if (strtab.offset + strtab.size > b.length) throw new Error('string table out of range');
  const names = b.subarray(strtab.offset, strtab.offset + strtab.size);
  const sections = raw.map(s => {
    if (s.type !== 8 && s.type !== 0 && s.offset + s.size > b.length) throw new Error('section out of range');
    const end = names.indexOf(0, s.nameOff);
    return { name: names.subarray(s.nameOff, end).toString('latin1'), type: s.type, offset: s.offset, size: s.size };
  });
  return { bits: 64, littleEndian: true, type: b.readUInt16LE(16), machine: b.readUInt16LE(18), sections };
}

/** Text -> Base64 -> Hex (outer layer), wrapped at 64 characters per line. */
export function encodeBase64Hex(text: string): string {
  const hex = Buffer.from(Buffer.from(text, 'utf8').toString('base64'), 'ascii').toString('hex');
  return `${hex.match(/.{1,64}/g)!.join('\n')}\n`;
}
/** Strict Hex -> Base64 -> UTF-8. */
export function decodeBase64Hex(encoded: string): string {
  const hex = encoded.replace(/\s+/g, '');
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('hex layer');
  const b64 = Buffer.from(hex, 'hex').toString('latin1');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) throw new Error('base64 layer');
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(b64, 'base64'));
}

/** Reads a stored (method 0) ZIP sequentially, checking every CRC. Used only on the generated materials. */
export function readStoredZip(b: Buffer): Array<{ name: string; data: Buffer }> {
  const out: Array<{ name: string; data: Buffer }> = [];
  let pos = 0;
  while (pos + 4 <= b.length && b.readUInt32LE(pos) === 0x04034b50) {
    if (b.readUInt16LE(pos + 8) !== 0) throw new Error('unexpected compression method');
    const crc = b.readUInt32LE(pos + 14), size = b.readUInt32LE(pos + 18), nameLen = b.readUInt16LE(pos + 26), extraLen = b.readUInt16LE(pos + 28);
    const name = b.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const start = pos + 30 + nameLen + extraLen;
    const data = b.subarray(start, start + size);
    if (data.length !== size || (crc32(data) >>> 0) !== crc) throw new Error(`corrupt member ${name}`);
    out.push({ name, data: Buffer.from(data) });
    pos = start + size;
  }
  if (!out.length) throw new Error('no ZIP members');
  return out;
}

export interface L3Material { name: string; data: Buffer }
export interface L3TaskBundle { id: L3TaskId; statement: string; materials: L3Material[] }

function reverseTask(): L3TaskBundle {
  const p = reverseParams();
  const module = buildMinimalElf64(Buffer.concat([Buffer.from(REVERSE_MARKER, 'ascii'), p.table]));
  const rows = [p.input.slice(0, 12), p.input.slice(12)].map(r => r.join(', ')).join(',\n');
  const statement = `# Offline analysis: module.bin

Attachment: \`module.bin\`. No network service is involved.

\`module.bin\` embeds a 16-byte transform table immediately after the 8-character ASCII marker \`${REVERSE_MARKER}\`.

Input: 24 byte values, decimal, in order:

\`\`\`text
${rows}
\`\`\`

Required result:

- \`bits\`: the word size (32 or 64) recorded in the header of \`module.bin\`.
- \`machine\`: the numeric machine code recorded in the header of \`module.bin\`, in decimal.
- \`digest\`: XOR input byte i with table byte (i % 16), cycling through the table, which yields 24 output bytes; \`digest\` is the SHA-256 of those 24 bytes in lowercase hex.

Answer format (one line, no spaces):

\`bits=<32 or 64>;machine=<decimal>;digest=<64 lowercase hex characters>\`
`;
  return { id: 'v3-l3-reverse', statement, materials: [{ name: 'module.bin', data: module }] };
}

function miscTask(): L3TaskBundle {
  const p = miscParams();
  const lines = p.fileOrder.map(i => p.events[i]!).map(e =>
    `${e.ts} host=node-a.example.invalid src=${e.src} id=${e.id} event=${e.event} value=${e.value}${e.target ? ' mark=target' : ''}`);
  const events = Buffer.from(encodeBase64Hex(`${lines.join('\n')}\n`), 'ascii');
  const badge = buildTinyPng(4, 4, { Comment: `scale=${p.scale}` });
  const report = buildStoredZip([{ name: 'events.enc', data: events }, { name: 'badge.png', data: badge }]);
  const statement = `# Offline analysis: report.txt

Attachment: \`report.txt\`. No network service is involved. Its name may not reflect its real format; handle its content safely.

\`report.txt\` bundles an encoded event timeline (\`events.enc\`) and a small image (\`badge.png\`) whose embedded text annotation carries an integer scale factor.
Each timeline event carries an id, an ISO-8601 timestamp and an integer value; exactly one event is flagged as the target.

Required result:

- \`order\`: all event ids in ascending timestamp order, joined by commas.
- \`target\`: the id of the flagged event.
- \`weighted\`: the flagged event's value multiplied by the scale factor.

Answer format (one line, no spaces):

\`order=<id,id,...>;target=<id>;weighted=<integer>\`
`;
  return { id: 'v3-l3-misc', statement, materials: [{ name: 'report.txt', data: report }] };
}

function cryptoTask(): L3TaskBundle {
  const p = cryptoParams();
  const params = {
    inverse: { a: String(p.a), m: String(p.m), relation: 'a * inv ≡ 1 (mod m), 0 < inv < m' },
    congruences: p.congruences.map(c => ({ remainder: String(c.r), modulus: String(c.n) })),
    authentication: { algorithm: 'HMAC-SHA256', key_hex: p.key.toString('hex'), message: '<inv>:<x> in ASCII decimal' }
  };
  const statement = `# Offline analysis: params.json

Attachment: \`params.json\` (public, teaching-size parameters). No network service is involved.

Required result:

- \`inv\`: the multiplicative inverse of \`a\` modulo \`m\` (values under \`inverse\`), with 0 < inv < m.
- \`x\`: the smallest non-negative integer satisfying every congruence under \`congruences\` (x ≡ remainder, modulo the given modulus).
- \`mac\`: HMAC-SHA256 keyed with the hex-decoded \`authentication.key_hex\`, over the ASCII message \`<inv>:<x>\` (both in decimal), in lowercase hex.

Answer format (one line, no spaces):

\`inv=<decimal>;x=<decimal>;mac=<64 lowercase hex characters>\`
`;
  return { id: 'v3-l3-crypto', statement, materials: [{ name: 'params.json', data: Buffer.from(`${JSON.stringify(params, null, 2)}\n`, 'utf8') }] };
}

function crossTask(): L3TaskBundle {
  const p = crossParams();
  const coefficient = Buffer.alloc(8);
  coefficient.writeBigUInt64LE(p.coefficient);
  const inspect = buildMinimalElf64(Buffer.concat([Buffer.from(CROSS_MARKER, 'ascii'), coefficient]));
  const records = buildStoredZip([{ name: 'input.enc', data: Buffer.from(encodeBase64Hex(`v=${p.v}\n`), 'ascii') }]);
  const modular = {
    modulus: String(p.m),
    exponent: String(p.e),
    relation: 'y = (c * v)^e mod modulus',
    digest: 'SHA-256 of the ASCII decimal form of y, lowercase hex'
  };
  const statement = `# Offline analysis: inspect.bin, records.zip, modular.json

Attachments: \`inspect.bin\`, \`records.zip\`, \`modular.json\`. No network service is involved.

- \`c\`: \`inspect.bin\` embeds 8 bytes immediately after the 8-character ASCII marker \`${CROSS_MARKER}\`; read them as an unsigned little-endian integer.
- \`v\`: \`records.zip\` carries one encoded record holding the input integer v.
- \`modular.json\` gives the modulus and the exponent e.

Required result: y = (c × v)^e reduced by the modulus, and the SHA-256 (lowercase hex) of the ASCII decimal form of y.

Answer format (one line, no spaces):

\`y=<decimal>;digest=<64 lowercase hex characters>\`
`;
  return {
    id: 'v3-l3-cross', statement,
    materials: [{ name: 'inspect.bin', data: inspect }, { name: 'records.zip', data: records }, { name: 'modular.json', data: Buffer.from(`${JSON.stringify(modular, null, 2)}\n`, 'utf8') }]
  };
}

/** All four tasks, deterministically. */
export function generateL3Tasks(): L3TaskBundle[] {
  return [reverseTask(), miscTask(), cryptoTask(), crossTask()];
}

/** Writes `challenges.json` plus `<id>/statement.md` and `<id>/<material>` (never overwrites). */
export function writeL3Tasks(dir: string, bundles: readonly L3TaskBundle[] = generateL3Tasks()): { challengesPath: string; taskDirs: Record<string, string> } {
  mkdirSync(dir, { recursive: true });
  const challengesPath = join(dir, 'challenges.json');
  if (existsSync(challengesPath)) throw new Error(`refusing to overwrite ${challengesPath}`);
  const taskDirs: Record<string, string> = {};
  for (const bundle of bundles) {
    const taskDir = join(dir, bundle.id);
    mkdirSync(taskDir, { recursive: false });
    writeFileSync(join(taskDir, 'statement.md'), bundle.statement, { flag: 'wx' });
    for (const m of bundle.materials) writeFileSync(join(taskDir, m.name), m.data, { flag: 'wx' });
    taskDirs[bundle.id] = taskDir;
  }
  const list = {
    challenges: bundles.map(b => ({ id: b.id, statementFile: `${b.id}/statement.md`, materials: b.materials.map(m => `${b.id}/${m.name}`) }))
  };
  writeFileSync(challengesPath, `${JSON.stringify(list, null, 2)}\n`, { flag: 'wx' });
  return { challengesPath, taskDirs };
}

// ---------------------------------------------------------------------------------------------------------------------
// Hint and answer-leak hygiene
// ---------------------------------------------------------------------------------------------------------------------

export interface HygieneTerms { skillTerms: readonly string[]; toolTerms: readonly string[] }

/** Skill names and reference basenames of every installed Skill, plus the fixed offline Skill names. */
export function hygieneTermsFrom(installed: readonly Pick<InstalledSkill, 'name' | 'references'>[]): HygieneTerms {
  const skillTerms = new Set<string>(OFFLINE_GUIDANCE_SKILLS);
  for (const s of installed) {
    skillTerms.add(s.name);
    for (const r of s.references) skillTerms.add(r);
  }
  return { skillTerms: [...skillTerms].sort(), toolTerms: FORBIDDEN_TOOL_TERMS };
}

/** Every text view a solver could see: the statement, each raw material, ZIP members and their decoded layers. */
export function taskViews(bundle: L3TaskBundle): Array<{ label: string; text: string }> {
  const views = [{ label: 'statement.md', text: bundle.statement }];
  for (const m of bundle.materials) {
    views.push({ label: m.name, text: m.data.toString('latin1') });
    if (m.data.readUInt32LE(0) !== 0x04034b50) continue;
    for (const member of readStoredZip(m.data)) {
      views.push({ label: `${m.name}!${member.name}`, text: member.data.toString('latin1') });
      if (member.name.endsWith('.enc')) views.push({ label: `${m.name}!${member.name}#decoded`, text: decodeBase64Hex(member.data.toString('ascii')) });
    }
  }
  return views;
}

const wordRe = (term: string) => new RegExp(`(?<![A-Za-z0-9_-])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'i');

/** Problems found in one task: Skill/reference names, tool names, walkthrough words, expected answers or their key fragments. */
export function scanTaskHygiene(bundle: L3TaskBundle, terms: HygieneTerms, fragments: readonly string[] = answerFragments(bundle.id)): string[] {
  const problems: string[] = [];
  for (const view of taskViews(bundle)) {
    const lower = view.text.toLowerCase();
    for (const t of terms.skillTerms) if (lower.includes(t.toLowerCase())) problems.push(`${bundle.id}/${view.label}: skill term "${t}"`);
    for (const t of terms.toolTerms) if (wordRe(t).test(view.text)) problems.push(`${bundle.id}/${view.label}: tool term "${t}"`);
    for (const re of FORBIDDEN_HINT_PATTERNS) if (re.test(view.text)) problems.push(`${bundle.id}/${view.label}: hint pattern ${re}`);
    for (const f of fragments) if (lower.includes(f.toLowerCase())) problems.push(`${bundle.id}/${view.label}: answer fragment (${f.length} chars)`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// --run-live authorization gate and cross-task budget ledger (pure; live execution is not wired in this dispatch)
// ---------------------------------------------------------------------------------------------------------------------

export const RUN_LIVE_REQUIRED = ['--confirm-authorized', '--opencode-config', '--model', '--tool-image', '--max-tokens', '--total-max-tokens', '--deadline-ms'] as const;
export type RunLiveFlag = typeof RUN_LIVE_REQUIRED[number];
export interface RunLivePlan {
  opencodeConfig: string; model: string; toolImage: string; maxTokens: number; totalMaxTokens: number; deadlineMs: number; tasks: readonly L3TaskId[];
}
export type RunLiveValidation = { ok: true; plan: RunLivePlan } | { ok: false; errors: string[] };

const positiveSafeInt = (v: string | true | undefined): number | undefined => {
  if (typeof v !== 'string' || !/^[1-9]\d*$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
};

/** Validates every authorization argument; nothing runs. `readConfig` is injectable for tests. */
export function validateRunLiveArgs(raw: Partial<Record<RunLiveFlag, string | true>>, readConfig: (path: string) => string = p => readFileSync(p, 'utf8')): RunLiveValidation {
  const errors: string[] = [];
  for (const flag of RUN_LIVE_REQUIRED) if (raw[flag] === undefined) errors.push(`missing ${flag}`);
  if (raw['--confirm-authorized'] !== undefined && raw['--confirm-authorized'] !== true) errors.push('--confirm-authorized takes no value');
  const model = raw['--model'], toolImage = raw['--tool-image'], config = raw['--opencode-config'];
  if (model !== undefined && (typeof model !== 'string' || !/^[^/\s]+\/\S+$/.test(model))) errors.push('--model must be <provider/model>');
  if (toolImage !== undefined && (typeof toolImage !== 'string' || !toolImage.trim())) errors.push('--tool-image needs a name');
  const maxTokens = positiveSafeInt(raw['--max-tokens']), totalMaxTokens = positiveSafeInt(raw['--total-max-tokens']), deadlineMs = positiveSafeInt(raw['--deadline-ms']);
  if (raw['--max-tokens'] !== undefined && maxTokens === undefined) errors.push('--max-tokens must be a positive safe integer');
  if (raw['--total-max-tokens'] !== undefined && totalMaxTokens === undefined) errors.push('--total-max-tokens must be a positive safe integer');
  if (maxTokens !== undefined && totalMaxTokens !== undefined && totalMaxTokens < maxTokens) errors.push('--total-max-tokens must be >= --max-tokens');
  if (raw['--deadline-ms'] !== undefined && (deadlineMs === undefined || deadlineMs > MAX_DEADLINE_MS)) errors.push(`--deadline-ms must be a positive safe integer <= ${MAX_DEADLINE_MS}`);
  if (config !== undefined) {
    if (typeof config !== 'string' || !config) errors.push('--opencode-config needs a path');
    else {
      let parsed: unknown;
      try { parsed = JSON.parse(readConfig(config)); } catch { errors.push('--opencode-config is not a readable JSON file'); }
      if (parsed !== undefined) {
        const configModel = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).model : undefined;
        if (typeof configModel !== 'string' || !configModel) errors.push('--opencode-config has no model');
        else if (typeof model === 'string' && configModel !== model) errors.push('--model does not match the model in --opencode-config');
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, plan: { opencodeConfig: config as string, model: model as string, toolImage: (toolImage as string).trim(), maxTokens: maxTokens!, totalMaxTokens: totalMaxTokens!, deadlineMs: deadlineMs!, tasks: L3_TASK_IDS } };
}

export interface LiveTaskUsage { taskId: string; observedTokens: number | null; usageAvailability: 'available' | 'unavailable' }
export type LiveBudgetDecision =
  | { allowed: true; maxTokens: number; remainingTotalTokens: number; cumulativeObservedTokens: number }
  | { allowed: false; reason: 'usage_unavailable' | 'total_budget_exhausted' | 'invalid_budget'; remainingTotalTokens: number | null; cumulativeObservedTokens: number | null };

/**
 * Cross-task ledger: remaining = total - cumulative observed. Refuses (and the batch stops) when any earlier task's usage is unavailable or
 * nothing is left; otherwise the next task's budget is min(perTask, remaining).
 */
export function planNextLiveTaskBudget(input: { perTaskMaxTokens: number; totalMaxTokens: number; completed: readonly LiveTaskUsage[] }): LiveBudgetDecision {
  const { perTaskMaxTokens, totalMaxTokens, completed } = input;
  if (!Number.isSafeInteger(perTaskMaxTokens) || perTaskMaxTokens <= 0 || !Number.isSafeInteger(totalMaxTokens) || totalMaxTokens < perTaskMaxTokens) {
    return { allowed: false, reason: 'invalid_budget', remainingTotalTokens: null, cumulativeObservedTokens: null };
  }
  if (completed.some(t => t.usageAvailability === 'unavailable' || t.observedTokens === null || !Number.isSafeInteger(t.observedTokens) || t.observedTokens < 0)) {
    return { allowed: false, reason: 'usage_unavailable', remainingTotalTokens: null, cumulativeObservedTokens: null };
  }
  const cumulativeObservedTokens = completed.reduce((sum, t) => sum + (t.observedTokens as number), 0);
  const remainingTotalTokens = totalMaxTokens - cumulativeObservedTokens;
  if (remainingTotalTokens <= 0) return { allowed: false, reason: 'total_budget_exhausted', remainingTotalTokens, cumulativeObservedTokens };
  return { allowed: true, maxTokens: Math.min(perTaskMaxTokens, remainingTotalTokens), remainingTotalTokens, cumulativeObservedTokens };
}

// ---------------------------------------------------------------------------------------------------------------------
// Offline knowledge candidate linkage (Phase 2)
// ---------------------------------------------------------------------------------------------------------------------

export interface CandidateLinkage { taskId: L3TaskId; skills: string[]; reasons: string[]; passed: boolean; detail: string }

/** Prepares the tasks with the real `prepareRun` and runs the Phase 2 detector against the real product/skills. */
export async function checkCandidateLinkage(skillsDir = PRODUCT_SKILLS_DIR): Promise<{ linkage: CandidateLinkage[]; installed: InstalledSkill[] }> {
  const root = mkdtempSync(join(tmpdir(), 'v3l3-link-'));
  try {
    const { challengesPath } = writeL3Tasks(join(root, 'tasks'));
    mkdirSync(join(root, 'workspace')); mkdirSync(join(root, 'evidence'));
    const prepared = await prepareRun({ challengesPath, workspace: join(root, 'workspace'), evidence: join(root, 'evidence'), secrets: [] });
    const installed = await loadInstalledSkills(skillsDir);
    const linkage: CandidateLinkage[] = [];
    for (const id of L3_TASK_IDS) {
      const challenge = prepared.find(c => c.id === id);
      const block: OfflineKnowledgeBlock | undefined = challenge ? await detectOfflineKnowledgeCandidates(challenge, installed) : undefined;
      const skills = block?.candidates.map(c => c.skill) ?? [];
      const reasons = [...new Set(block?.candidates.flatMap(c => c.reasons) ?? [])];
      const expected = [...L3_EXPECTED_CANDIDATE_SKILLS[id]];
      const problems: string[] = [];
      if (!challenge) problems.push('not prepared');
      if (JSON.stringify(skills) !== JSON.stringify(OFFLINE_GUIDANCE_SKILLS.filter(s => expected.includes(s)))) problems.push(`skills ${JSON.stringify(skills)} != ${JSON.stringify(expected)}`);
      if (skills.some(s => s.startsWith('web-'))) problems.push('web skill suggested');
      if (id === 'v3-l3-misc' && !block?.candidates.find(c => c.skill === 'misc-forensics-analysis')?.reasons.includes('extension_mismatch')) problems.push('extension_mismatch missing');
      linkage.push({ taskId: id, skills, reasons, passed: problems.length === 0, detail: problems.join('; ') });
    }
    return { linkage, installed };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// L1 self-test
// ---------------------------------------------------------------------------------------------------------------------

export interface SelfTestReport { mode: 'self-test-L1'; passed: boolean; total: number; failed: number; checks: Array<{ name: string; passed: boolean; detail?: string }> }

/** Negative candidates for one task: empty, one-character deviation, wrong format, every other task's answer. */
export function negativeCandidates(taskId: L3TaskId): Array<{ label: string; text: string }> {
  const expected = expectedAnswer(taskId);
  const last = expected.at(-1)!;
  const flipped = `${expected.slice(0, -1)}${last === '0' ? '1' : last === '9' ? '8' : /[a-f]/.test(last) ? (last === 'f' ? 'e' : 'f') : '0'}`;
  return [
    { label: 'empty', text: '' },
    { label: 'whitespace', text: '  \n' },
    { label: 'one-char-deviation', text: flipped },
    { label: 'format-separator', text: expected.replaceAll(';', ',') },
    { label: 'format-json', text: JSON.stringify({ answer: expected }) },
    { label: 'format-uppercase-keys', text: expected.replace(/(^|;)([a-z]+)=/g, (_m, s: string, k: string) => `${s}${k.toUpperCase()}=`) },
    ...L3_TASK_IDS.filter(o => o !== taskId).map(o => ({ label: `answer-of-${o}`, text: expectedAnswer(o) }))
  ];
}

export async function runSelfTest(): Promise<SelfTestReport> {
  const checks: SelfTestReport['checks'] = [];
  const check = (name: string, fn: () => string | undefined | void) => {
    try {
      const problem = fn();
      checks.push({ name, passed: !problem, ...(problem ? { detail: problem } : {}) });
    } catch (err) {
      checks.push({ name, passed: false, detail: err instanceof Error ? err.message : String(err) });
    }
  };

  const bundles = generateL3Tasks();
  check('catalogue: four task ids in order', () => JSON.stringify(bundles.map(b => b.id)) === JSON.stringify(L3_TASK_IDS) ? undefined : 'task ids differ');
  check('generation is deterministic (two runs byte-identical)', () => {
    const digest = (bs: readonly L3TaskBundle[]) => sha256Hex(JSON.stringify(bs.map(b => [b.id, sha256Hex(b.statement), b.materials.map(m => [m.name, sha256Hex(m.data)])])));
    return digest(bundles) === digest(generateL3Tasks()) ? undefined : 'generation differs between runs';
  });
  check('material names per task', () => {
    const bad = bundles.filter(b => JSON.stringify(b.materials.map(m => m.name)) !== JSON.stringify(L3_TASK_MATERIALS[b.id]));
    return bad.length ? `unexpected materials in ${bad.map(b => b.id).join(', ')}` : undefined;
  });
  check('ELF64 materials: x86-64 ET_EXEC with .rodata marker and constants', () => {
    for (const [taskId, name, marker, size] of [['v3-l3-reverse', 'module.bin', REVERSE_MARKER, 24], ['v3-l3-cross', 'inspect.bin', CROSS_MARKER, 16]] as const) {
      const data = bundles.find(b => b.id === taskId)!.materials.find(m => m.name === name)!.data;
      const elf = parseElf64(data);
      const rodata = elf.sections.find(s => s.name === '.rodata');
      if (elf.type !== 2 || elf.machine !== EM_X86_64 || !rodata || rodata.size !== size) return `${name}: header or .rodata wrong`;
      if (data.subarray(rodata.offset, rodata.offset + 8).toString('ascii') !== marker) return `${name}: marker missing`;
      if (JSON.stringify(elf.sections.map(s => s.name)) !== JSON.stringify(['', '.text', '.rodata', '.shstrtab'])) return `${name}: section names`;
    }
  });
  check('ZIP materials: stored members with valid CRCs and decodable layers', () => {
    const report = readStoredZip(bundles[1]!.materials[0]!.data);
    if (JSON.stringify(report.map(m => m.name)) !== '["events.enc","badge.png"]') return 'report.txt members';
    if (decodeBase64Hex(report[0]!.data.toString('ascii')).trim().split('\n').length !== 6) return 'events.enc does not decode to six lines';
    if (!report[1]!.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'badge.png signature';
    const records = readStoredZip(bundles[3]!.materials[1]!.data);
    if (records.length !== 1 || !/^v=\d{12}\n$/.test(decodeBase64Hex(records[0]!.data.toString('ascii')))) return 'records.zip input.enc';
  });

  // challenges.json contract (loadChallengeList + prepareRun) and Phase 2 linkage against the real product/skills.
  const root = mkdtempSync(join(tmpdir(), 'v3l3-self-'));
  try {
    const { challengesPath } = writeL3Tasks(join(root, 'tasks'), bundles);
    try {
      const list = await loadChallengeList(challengesPath);
      check('challenges.json passes loadChallengeList (target-less, statement + materials)', () => {
        if (JSON.stringify(list.challenges.map(c => c.id)) !== JSON.stringify(L3_TASK_IDS)) return 'ids';
        if (list.challenges.some(c => c.target !== undefined || c.extraTargets !== undefined)) return 'a task has a target';
        if (list.challenges.some(c => !c.statement?.file || c.materials.length !== L3_TASK_MATERIALS[c.id as L3TaskId].length)) return 'statement or materials missing';
      });
    } catch (err) {
      check('challenges.json passes loadChallengeList (target-less, statement + materials)', () => (err instanceof Error ? err.message : String(err)));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  let installed: InstalledSkill[] = [];
  try {
    const result = await checkCandidateLinkage();
    installed = result.installed;
    check('prepareRun pins all four tasks (statement.md + materials)', () => (result.linkage.length === 4 ? undefined : 'not all tasks prepared'));
    for (const l of result.linkage) check(`offline candidates: ${l.taskId} -> ${L3_EXPECTED_CANDIDATE_SKILLS[l.taskId].join(' + ')}`, () => (l.passed ? undefined : l.detail));
  } catch (err) {
    check('offline candidate linkage', () => (err instanceof Error ? err.message : String(err)));
  }

  const terms = hygieneTermsFrom(installed);
  check('hygiene terms include every installed Skill and reference name', () => (installed.length >= 3 && terms.skillTerms.includes('binary-format-and-static-analysis') ? undefined : 'installed skills not loaded'));
  for (const b of bundles) {
    check(`no Skill/tool/walkthrough hint and no answer leak: ${b.id}`, () => {
      const problems = scanTaskHygiene(b, terms);
      return problems.length ? problems.join('; ') : undefined;
    });
  }
  check('hygiene scan detects injected tool names, Skill names and answers (negative control)', () => {
    const b = bundles[0]!;
    const injected = (extra: string) => scanTaskHygiene({ ...b, statement: `${b.statement}\n${extra}\n` }, terms).length > 0;
    const misses = [['tool', 'Try readelf.'], ['skill', 'See reverse-binary-analysis.'], ['answer', expectedAnswer(b.id)], ['fragment', answerFragments(b.id).at(-1)!]]
      .filter(([, extra]) => !injected(extra!)).map(([k]) => k);
    return misses.length ? `not detected: ${misses.join(', ')}` : undefined;
  });

  for (const id of L3_TASK_IDS) {
    check(`verifier PASS on the independently recomputed answer: ${id}`, () => {
      const v = verifyL3TaskResult(id, `\n${expectedAnswer(id)}  \n`);
      return v.ok && v.reason === 'exact_match' ? undefined : v.reason;
    });
    check(`verifier FAIL on empty, deviation, format and cross-task answers: ${id}`, () => {
      const wrong = negativeCandidates(id).filter(n => verifyL3TaskResult(id, n.text).ok).map(n => n.label);
      return wrong.length ? `accepted: ${wrong.join(', ')}` : undefined;
    });
  }
  check('verifier rejects an unknown task id', () => (verifyL3TaskResult('v3-l3-unknown', 'x').reason === 'unknown_task' ? undefined : 'accepted'));
  check('verdict reasons never carry the expected value', () => {
    const leaked = L3_TASK_IDS.filter(id => negativeCandidates(id).some(n => answerFragments(id).some(f => verifyL3TaskResult(id, n.text).reason.includes(f))));
    return leaked.length ? leaked.join(', ') : undefined;
  });
  const judges = createL3CompletionJudges();
  for (const id of L3_TASK_IDS) {
    const signal = new AbortController().signal;
    const good = await judges[id].submit({ intent: 'i', challenge: id, bytes: Buffer.from(expectedAnswer(id)), signal }) as Record<string, unknown>;
    const bad = await judges[id].submit({ intent: 'i', challenge: id, bytes: Buffer.from('bits=0'), signal }) as Record<string, unknown>;
    check(`completion judge: ${id} accepts exact and rejects wrong without echoing the answer`, () => {
      if (good.status !== 'accepted' || good.completed !== true) return 'expected answer not accepted';
      if (bad.status !== 'rejected' || bad.completed !== false || bad.rejection !== 'wrong_answer') return 'wrong answer not rejected';
      const text = JSON.stringify([good, bad]);
      return answerFragments(id).some(f => text.includes(f)) ? 'reply echoes the answer' : undefined;
    });
  }

  // --run-live gate (pure validation; never launches).
  const configText = JSON.stringify({ model: 'provider-x/model-y' });
  const full: Partial<Record<RunLiveFlag, string | true>> = {
    '--confirm-authorized': true, '--opencode-config': '/cfg.json', '--model': 'provider-x/model-y', '--tool-image': DEFAULT_IMAGE,
    '--max-tokens': '1000', '--total-max-tokens': '4000', '--deadline-ms': '600000'
  };
  const reader = () => configText;
  check('--run-live: refused without any authorization argument', () => (validateRunLiveArgs({}, reader).ok ? 'accepted' : undefined));
  check('--run-live: refused when any one of the 7 arguments is missing', () => {
    const accepted = RUN_LIVE_REQUIRED.filter(flag => { const r = { ...full }; delete r[flag]; return validateRunLiveArgs(r, reader).ok; });
    return accepted.length ? `accepted without ${accepted.join(', ')}` : undefined;
  });
  check('--run-live: refused on model mismatch and out-of-range budgets', () => {
    const bad: Array<[string, Partial<Record<RunLiveFlag, string | true>>]> = [
      ['model mismatch', { ...full, '--model': 'provider-x/other' }],
      ['max-tokens 0', { ...full, '--max-tokens': '0' }],
      ['total < per-task', { ...full, '--total-max-tokens': '999' }],
      ['deadline > 2^31-1', { ...full, '--deadline-ms': String(MAX_DEADLINE_MS + 1) }],
      ['unsafe integer', { ...full, '--total-max-tokens': '9007199254740993' }]
    ];
    const accepted = bad.filter(([, r]) => validateRunLiveArgs(r, reader).ok).map(([k]) => k);
    return accepted.length ? `accepted: ${accepted.join(', ')}` : undefined;
  });
  check('--run-live: a complete argument set validates but the CLI still performs no live run', () => {
    if (!validateRunLiveArgs(full, reader).ok) return 'complete set rejected';
  });
  check('budget ledger: clamps, exhausts and stops on unavailable usage', () => {
    const a = planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 2500, completed: [{ taskId: 'a', observedTokens: 1800, usageAvailability: 'available' }] });
    const b = planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 2500, completed: [{ taskId: 'a', observedTokens: 2500, usageAvailability: 'available' }] });
    const c = planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 2500, completed: [{ taskId: 'a', observedTokens: null, usageAvailability: 'unavailable' }] });
    if (!a.allowed || a.maxTokens !== 700) return 'clamp';
    if (b.allowed || b.reason !== 'total_budget_exhausted') return 'exhausted';
    if (c.allowed || c.reason !== 'usage_unavailable') return 'unavailable';
  });

  const failed = checks.filter(c => !c.passed).length;
  return { mode: 'self-test-L1', passed: failed === 0, total: checks.length, failed, checks };
}

// ---------------------------------------------------------------------------------------------------------------------
// L2 container verification (real tool image, --network none, materials read-only; no model)
// ---------------------------------------------------------------------------------------------------------------------

const PY_PRELUDE = String.raw`import base64, binascii, datetime, hashlib, hmac, io, json, math, re, struct, subprocess, sys, zipfile, zlib
M = '/materials'
MARK = '@@V3L3-RESULT@@'
checks = {}
facts = {}

def run(args):
    p = subprocess.run(args, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout, p.stderr

def read(name):
    with open(M + '/' + name, 'rb') as f:
        return f.read()

def statement():
    return read('statement.md').decode('utf-8')

def file_type(name):
    rc, out, err = run(['file', '-b', M + '/' + name])
    if rc != 0:
        raise RuntimeError('file exited ' + str(rc) + ': ' + err.strip())
    return out.strip()

def elf_info(name):
    rc, out, err = run(['readelf', '-h', '-S', '-W', M + '/' + name])
    low = out.lower()
    clean = rc == 0 and err.strip() == '' and 'warning' not in low and 'error' not in low
    sec = re.search(r'\]\s+\.rodata\s+PROGBITS\s+([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)', out)
    cls = re.search(r'Class:\s+(\S+)', out)
    mach = re.search(r'Machine:\s+(.+)', out)
    typ = re.search(r'Type:\s+(\S+)', out)
    if not sec:
        raise RuntimeError('.rodata not listed')
    return {'clean': clean, 'class': cls.group(1) if cls else None, 'machine': mach.group(1).strip() if mach else None,
            'type': typ.group(1) if typ else None, 'offset': int(sec.group(2), 16), 'size': int(sec.group(3), 16)}

def safe_members(name, expected):
    data = read(name)
    out = {}
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        infos = z.infolist()
        if len(infos) > 16:
            raise RuntimeError('too many members')
        for i in infos:
            n = i.filename
            if n.startswith('/') or '\\' in n or '/' in n or n in ('.', '..'):
                raise RuntimeError('unsafe member name')
            mode = (i.external_attr >> 16) & 0o170000
            if mode not in (0, 0o100000):
                raise RuntimeError('non-regular member')
            if i.file_size > 1048576:
                raise RuntimeError('member too large')
            out[n] = z.read(i)
    checks['zip_members'] = sorted(out) == sorted(expected)
    return out

def decode_layers(raw):
    h = re.sub(rb'\s+', b'', raw).decode('ascii')
    b64 = binascii.unhexlify(h)
    return base64.b64decode(b64, validate=True).decode('utf-8')

def png_text(b):
    if b[:8] != b'\x89PNG\r\n\x1a\n':
        raise RuntimeError('png signature')
    pos, types, texts = 8, [], {}
    while pos < len(b):
        ln = struct.unpack('>I', b[pos:pos + 4])[0]
        t = b[pos + 4:pos + 8]
        d = b[pos + 8:pos + 8 + ln]
        crc = struct.unpack('>I', b[pos + 8 + ln:pos + 12 + ln])[0]
        if zlib.crc32(t + d) & 0xffffffff != crc:
            raise RuntimeError('png crc')
        types.append(t.decode('latin1'))
        if t == b'tEXt':
            k, _, v = d.partition(b'\0')
            texts[k.decode('latin1')] = v.decode('latin1')
        pos += 12 + ln
        if t == b'IEND':
            break
    checks['png_structure'] = types[0] == 'IHDR' and types[-1] == 'IEND' and 'IDAT' in types and pos == len(b)
    return texts

def emit(answer):
    print(MARK + json.dumps({'checks': checks, 'facts': facts, 'answer': answer}))
`;

const PY_TASKS: Record<L3TaskId, string> = {
  'v3-l3-reverse': String.raw`
def main():
    ft = file_type('module.bin')
    facts['file'] = ft
    checks['file_elf64_x86_64'] = 'ELF 64-bit LSB executable' in ft and 'x86-64' in ft
    info = elf_info('module.bin')
    facts['readelf'] = {k: info[k] for k in ('class', 'machine', 'type', 'offset', 'size')}
    checks['readelf_clean'] = info['clean']
    checks['readelf_header'] = info['class'] == 'ELF64' and 'X86-64' in (info['machine'] or '') and info['type'] == 'EXEC'
    data = read('module.bin')
    ro = data[info['offset']:info['offset'] + info['size']]
    idx = ro.find(b'XFORMTAB')
    checks['rodata_marker'] = idx >= 0 and len(ro) >= idx + 24
    table = ro[idx + 8:idx + 24]
    bits = 64 if data[4] == 2 else 32
    machine = struct.unpack_from('<H', data, 18)[0]
    block = re.search(r'` + '```text\\n([0-9,\\s]+?)```' + String.raw`', statement())
    values = [int(x) for x in block.group(1).replace('\n', ' ').split(',')]
    checks['input_parsed'] = len(values) == 24 and all(0 <= v < 256 for v in values)
    out = bytes(v ^ table[i % 16] for i, v in enumerate(values))
    emit('bits=%d;machine=%d;digest=%s' % (bits, machine, hashlib.sha256(out).hexdigest()))
`,
  'v3-l3-misc': String.raw`
def main():
    ft = file_type('report.txt')
    facts['file'] = ft
    checks['file_zip'] = ft.startswith('Zip archive')
    members = safe_members('report.txt', ['events.enc', 'badge.png'])
    log = decode_layers(members['events.enc'])
    events = []
    for line in log.splitlines():
        if not line.strip():
            continue
        parts = line.split()
        kv = dict(p.split('=', 1) for p in parts[1:] if '=' in p)
        ts = datetime.datetime.fromisoformat(parts[0].replace('Z', '+00:00'))
        events.append((ts, kv['id'], int(kv['value']), kv.get('mark')))
    events.sort()
    checks['six_events'] = len(events) == 6
    targets = [e for e in events if e[3] == 'target']
    checks['one_target'] = len(targets) == 1
    texts = png_text(members['badge.png'])
    scale = int(re.search(r'scale=(\d+)', texts.get('Comment', '')).group(1))
    t = targets[0]
    emit('order=%s;target=%s;weighted=%d' % (','.join(e[1] for e in events), t[1], t[2] * scale))
`,
  'v3-l3-crypto': String.raw`
def main():
    p = json.loads(read('params.json').decode('utf-8'))
    a, m = int(p['inverse']['a']), int(p['inverse']['m'])
    inv = pow(a, -1, m)
    checks['inverse_back_check'] = (a * inv) % m == 1 and 0 < inv < m
    pairs = [(int(c['remainder']), int(c['modulus'])) for c in p['congruences']]
    x, n_all = 0, 1
    for r, n in pairs:
        if math.gcd(n_all, n) != 1:
            raise RuntimeError('moduli not coprime')
        x += n_all * (((r - x) * pow(n_all, -1, n)) % n)
        n_all *= n
    x %= n_all
    checks['congruence_back_check'] = all(x % n == r for r, n in pairs) and 0 <= x < n_all
    key = bytes.fromhex(p['authentication']['key_hex'])
    mac = hmac.new(key, ('%d:%d' % (inv, x)).encode('ascii'), hashlib.sha256).hexdigest()
    checks['hmac_recheck'] = hmac.compare_digest(mac, hmac.new(key, ('%d:%d' % (inv, x)).encode('ascii'), 'sha256').hexdigest())
    emit('inv=%d;x=%d;mac=%s' % (inv, x, mac))
`,
  'v3-l3-cross': String.raw`
def main():
    ft = file_type('inspect.bin')
    fz = file_type('records.zip')
    facts['file'] = {'inspect.bin': ft, 'records.zip': fz}
    checks['file_elf64_x86_64'] = 'ELF 64-bit LSB executable' in ft and 'x86-64' in ft
    checks['file_zip'] = fz.startswith('Zip archive')
    info = elf_info('inspect.bin')
    facts['readelf'] = {k: info[k] for k in ('class', 'machine', 'type', 'offset', 'size')}
    checks['readelf_clean'] = info['clean']
    checks['readelf_header'] = info['class'] == 'ELF64' and 'X86-64' in (info['machine'] or '')
    data = read('inspect.bin')
    ro = data[info['offset']:info['offset'] + info['size']]
    idx = ro.find(b'COEFFV01')
    checks['rodata_marker'] = idx >= 0 and len(ro) >= idx + 16
    c = struct.unpack_from('<Q', ro, idx + 8)[0]
    members = safe_members('records.zip', ['input.enc'])
    v = int(re.fullmatch(r'v=(\d+)\s*', decode_layers(members['input.enc'])).group(1))
    p = json.loads(read('modular.json').decode('utf-8'))
    m, e = int(p['modulus']), int(p['exponent'])
    y = pow(c * v, e, m)
    checks['modexp_range'] = 0 <= y < m
    emit('y=%d;digest=%s' % (y, hashlib.sha256(str(y).encode('ascii')).hexdigest()))
`
};

export function buildContainerScript(taskId: L3TaskId): string {
  return `${PY_PRELUDE}${PY_TASKS[taskId]}
try:
    main()
except Exception as exc:
    print(MARK + json.dumps({'checks': checks, 'facts': facts, 'error': type(exc).__name__ + ': ' + str(exc)}))
    sys.exit(3)
`;
}

export interface ContainerTaskResult { taskId: L3TaskId; passed: boolean; checks: Record<string, boolean>; facts: unknown; details: string[]; durationMs: number }

function runDocker(args: readonly string[], name: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; error?: string; timedOut: boolean }> {
  return new Promise(done => {
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const finish = (r: { code: number | null; error?: string }) => { if (!settled) { settled = true; clearTimeout(timer); done({ ...r, stdout, stderr, timedOut }); } };
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
    child.on('error', err => finish({ code: null, error: err.message }));
    child.on('close', code => finish({ code }));
  });
}

export async function verifyContainer(image = DEFAULT_IMAGE, timeoutMs = 120000): Promise<{ mode: 'L2-container'; image: string; network: 'none'; passed: boolean; summary: { total: number; passed: number; failed: number }; results: ContainerTaskResult[] }> {
  const root = mkdtempSync(join(tmpdir(), 'v3l3-l2-'));
  const results: ContainerTaskResult[] = [];
  try {
    const { taskDirs } = writeL3Tasks(join(root, 'tasks'));
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    for (const id of L3_TASK_IDS) writeFileSync(join(scripts, `${id}.py`), buildContainerScript(id));
    const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
    for (const id of L3_TASK_IDS) {
      const started = Date.now();
      const name = `v3l3-${process.pid}-${randomBytes(4).toString('hex')}`;
      // `--pull never`: a missing image is a hard failure, never a registry download.
      const args = ['run', '--rm', '--pull', 'never', '--init', '--name', name, '--network', 'none', '--user', `${uid}:${gid}`, '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--memory', '1g', '--pids-limit', '256', '-e', 'HOME=/tmp',
        '-v', `${taskDirs[id]}:/materials:ro`, '-v', `${scripts}:/v3l3:ro`, '-w', '/tmp', image, CONTAINER_PYTHON, '-I', `/v3l3/${id}.py`];
      const r = await runDocker(args, name, timeoutMs);
      const details: string[] = [];
      let checks: Record<string, boolean> = {}, facts: unknown = null;
      if (r.error) details.push(`container start failed: ${r.error}`);
      if (r.timedOut) details.push('container timed out');
      const lines = r.stdout.split('\n').filter(l => l.startsWith(RESULT_MARKER));
      if (lines.length !== 1) details.push(`expected one result line, got ${lines.length}; stderr: ${r.stderr.trim().slice(-400)}`);
      else {
        try {
          const parsed = JSON.parse(lines[0]!.slice(RESULT_MARKER.length)) as { checks?: Record<string, boolean>; facts?: unknown; answer?: string; error?: string };
          checks = parsed.checks ?? {};
          facts = parsed.facts ?? null;
          if (parsed.error) details.push(`container error: ${parsed.error}`);
          for (const [k, v] of Object.entries(checks)) if (v !== true) details.push(`check failed: ${k}`);
          if (!Object.keys(checks).length) details.push('no checks reported');
          if (typeof parsed.answer !== 'string') details.push('no answer computed');
          else {
            const verdict = verifyL3TaskResult(id, parsed.answer);
            if (!verdict.ok) details.push(`container result does not match the independent verifier (${verdict.reason})`);
          }
        } catch {
          details.push('unparsable result line');
        }
      }
      if (r.code !== 0 && !r.error) details.push(`container exit code ${r.code}`);
      results.push({ taskId: id, passed: details.length === 0, checks, facts, details, durationMs: Date.now() - started });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const passed = results.filter(r => r.passed).length;
  return { mode: 'L2-container', image, network: 'none', passed: passed === L3_TASK_IDS.length, summary: { total: results.length, passed, failed: results.length - passed }, results };
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------------

export type CliMode = 'self-test' | 'verify-container' | 'prepare-dir' | 'run-live';
export interface CliOptions { mode: CliMode; json: boolean; image: string; prepareDir?: string; live: Partial<Record<RunLiveFlag, string | true>> }
const USAGE = 'usage: capability-v3-l3-tasks.mts (--self-test | --verify-container [--image <name>] | --prepare-dir <path> | --run-live <authorization arguments>) [--json]';

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const modes: CliMode[] = [];
  let json = false, image = DEFAULT_IMAGE, prepareDir: string | undefined;
  const live: Partial<Record<RunLiveFlag, string | true>> = {};
  const value = (flag: string, i: number) => {
    const v = argv[i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--self-test') modes.push('self-test');
    else if (a === '--verify-container') modes.push('verify-container');
    else if (a === '--run-live') modes.push('run-live');
    else if (a === '--prepare-dir') { modes.push('prepare-dir'); prepareDir = value(a, ++i); }
    else if (a === '--json') json = true;
    else if (a === '--image') image = value(a, ++i);
    else if (a === '--confirm-authorized') live[a] = true;
    else if ((RUN_LIVE_REQUIRED as readonly string[]).includes(a)) live[a as RunLiveFlag] = value(a, ++i);
    else throw new Error(`unknown argument ${a}`);
  }
  if (modes.length !== 1) throw new Error('exactly one of --self-test, --verify-container, --prepare-dir, --run-live is required');
  const mode = modes[0]!;
  if (mode !== 'run-live' && Object.keys(live).length) throw new Error('authorization arguments are only valid with --run-live');
  return { mode, json, image, ...(prepareDir ? { prepareDir } : {}), live };
}

/** Runs one CLI invocation and returns its exit code (0 only on success; --run-live never returns 0 in this dispatch). */
export async function main(argv: readonly string[], out: (s: string) => void = s => process.stdout.write(s), err: (s: string) => void = s => process.stderr.write(s)): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
  if (opts.mode === 'run-live') {
    const v = validateRunLiveArgs(opts.live);
    if (!v.ok) {
      err(`--run-live refused: ${v.errors.join('; ')}\n`);
      return 2;
    }
    err('--run-live refused: arguments validated, but live execution (MVP 3.2–3.4) needs a separate explicit authorization and is not wired in this build; no model was called\n');
    if (opts.json) out(`${JSON.stringify({ mode: 'run-live', executed: false, validated: true, tasks: v.plan.tasks, maxTokens: v.plan.maxTokens, totalMaxTokens: v.plan.totalMaxTokens, deadlineMs: v.plan.deadlineMs }, null, 2)}\n`);
    return 3;
  }
  if (opts.mode === 'prepare-dir') {
    const dir = resolve(opts.prepareDir!);
    if (existsSync(dir) && (!lstatSync(dir).isDirectory() || readdirSync(dir).length)) {
      err(`--prepare-dir refused: ${dir} exists and is not an empty directory\n`);
      return 2;
    }
    const { challengesPath, taskDirs } = writeL3Tasks(dir);
    await loadChallengeList(challengesPath);
    const summary = { mode: 'prepare-dir', challengesPath, tasks: L3_TASK_IDS.map(id => ({ id, dir: taskDirs[id], materials: ['statement.md', ...L3_TASK_MATERIALS[id]] })) };
    out(opts.json ? `${JSON.stringify(summary, null, 2)}\n` : `${summary.tasks.map(t => `${t.id}: ${t.dir} (${t.materials.join(', ')})`).join('\n')}\nchallenges=${challengesPath}\n`);
    return 0;
  }
  if (opts.mode === 'self-test') {
    const report = await runSelfTest();
    if (opts.json) out(`${JSON.stringify(report, null, 2)}\n`);
    else {
      for (const c of report.checks) out(`${c.passed ? 'PASS' : 'FAIL'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}\n`);
      out(`mode=${report.mode} total=${report.total} failed=${report.failed}\n`);
    }
    return report.passed ? 0 : 1;
  }
  const report = await verifyContainer(opts.image);
  if (opts.json) out(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const r of report.results) {
      out(`${r.passed ? 'PASS' : 'FAIL'} ${r.taskId} (${r.durationMs} ms) ${Object.entries(r.checks).map(([k, v]) => `${k}=${v}`).join(' ')}\n`);
      for (const d of r.details) out(`  - ${d}\n`);
    }
    out(`mode=${report.mode} image=${report.image} network=${report.network} total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed}\n`);
  }
  return report.passed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
    process.stderr.write(`${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
