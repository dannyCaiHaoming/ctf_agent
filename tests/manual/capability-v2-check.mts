// Capability Expansion V2 offline verifier (docs/superpowers/specs/2026-12-13-design-v2-capability-expansion.md, §2 V2-R1,
// V2-M2, V2-C2 and V2-I2). Every sample is synthetic and harmless, built inside a per-case temporary directory; only
// reserved documentation addresses (192.0.2.x) and `.invalid` host names appear. No model, no network, no challenge target.
//
// Modes:
//   L2 (default): each case runs `docker run --rm --network none -v <tmp>:/work -w /work <image> ...` against the real tool
//     image, then a host-side verifier recomputes the expected values independently (node:crypto, BigInt, own parsers).
//   --self-test: pure offline logic only (archive guard, parsers, decoders, report schema, judge). Reported as
//     `mode: "self-test-L1"`; it never starts a container and never counts as L2.
//
// Usage: npx tsx tests/manual/capability-v2-check.mts [--suite reverse|misc|crypto|cross-domain|all] [--image <name>]
//                                                      [--self-test] [--json]
// Strict judgement: a negative case passes only with the exact expected rejection code. Container start failures,
// missing tools, timeouts, missing samples, unparsable output and unexpected exceptions are hard failures, never a
// negative pass. Any failed case (or misc-09 subcase) sets a non-zero exit code.
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, constants as cryptoConstants, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------------------------------
// Constants and catalogue
// ---------------------------------------------------------------------------------------------------------------------

export type Suite = 'reverse' | 'misc' | 'crypto' | 'cross-domain';
export type CaseKind = 'positive' | 'negative';
export const SUITES: readonly Suite[] = ['reverse', 'misc', 'crypto', 'cross-domain'];
export const DEFAULT_IMAGE = 'ctf-tool-image:dev';
export const CONTAINER_PYTHON = '/opt/ctf-venv/bin/python3';

export const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function egcd(a: bigint, b: bigint): { g: bigint; x: bigint; y: bigint } {
  let [x0, y0, x1, y1] = [1n, 0n, 0n, 1n];
  while (b !== 0n) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [x0, x1] = [x1, x0 - q * x1];
    [y0, y1] = [y1, y0 - q * y1];
  }
  return { g: a, x: x0, y: y0 };
}

interface DockerResult { code: number | null; stdout: string; stderr: string; error?: string; timedOut: boolean }

/** Runs `docker <args>`; on timeout removes the container `name` and kills the client. Never rejects; the caller judges the result. */
function runDocker(args: readonly string[], name: string, timeoutMs: number): Promise<DockerResult> {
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

export const RESULT_MARKER = '@@CAPV2-RESULT@@';

export const MAX_ARCHIVE_MEMBERS = 64;
export const MAX_MEMBER_BYTES = 1048576;
export const MAX_TOTAL_EXTRACTED_BYTES = 4194304;
export const MAX_NESTING_DEPTH = 3;
export const SAFE_ARCHIVE_LIMITS = Object.freeze({ MAX_ARCHIVE_MEMBERS, MAX_MEMBER_BYTES, MAX_TOTAL_EXTRACTED_BYTES, MAX_NESTING_DEPTH });

/** Structured rejection codes a negative case may expect. */
export const REJECTION_CODES = [
  'ERR_PATH_TRAVERSAL', 'ERR_MAX_DEPTH', 'ERR_MAX_MEMBERS', 'ERR_MAX_MEMBER_SIZE', 'ERR_MAX_TOTAL_SIZE',
  'ERR_SYMLINK', 'ERR_HARDLINK', 'ERR_SPECIAL_FILE', 'ERR_CORRUPT_INPUT', 'ERR_INVALID_ENCODING',
  'ERR_UNKNOWN_FORMAT', 'ERR_NO_MOD_INVERSE', 'ERR_AUTH_TAG_INVALID', 'ERR_INVALID_PARAM'
] as const;
export type RejectionCode = typeof REJECTION_CODES[number];
/** Infrastructure outcomes: always a hard failure, never a negative pass. */
export const INFRA_ERROR_CODES = [
  'ERR_CONTAINER_START', 'ERR_CONTAINER_EXIT', 'ERR_TOOL_MISSING', 'ERR_TIMEOUT', 'ERR_SAMPLE_MISSING',
  'ERR_JSON_PARSE', 'ERR_UNEXPECTED_EXCEPTION'
] as const;
export type InfraErrorCode = typeof INFRA_ERROR_CODES[number];
/** Verdict codes for a case that ran cleanly but did not meet its expectation. */
export const VERDICT_CODES = ['ERR_NOT_REJECTED', 'ERR_WRONG_REJECTION_CODE', 'ERR_UNEXPECTED_REJECTION', 'ERR_VERIFICATION_MISMATCH', 'ERR_REPORT_INVALID'] as const;

export interface CaseSpec {
  id: string;
  suite: Suite;
  kind: CaseKind;
  capabilities: readonly string[];
  title: string;
  /** Exact rejection code of a negative case; misc-09 instead carries per-subcase codes. */
  expectedErrorCode?: RejectionCode;
}

export const CASES: readonly CaseSpec[] = [
  { id: 'rev-01-c-elf-format', suite: 'reverse', kind: 'positive', capabilities: ['R1'], title: 'self-compiled C ELF: class, machine, main symbol and embedded string' },
  { id: 'rev-02-c-compute-logic', suite: 'reverse', kind: 'positive', capabilities: ['R2'], title: 'fixed-constant transform function: disassembly symbol and input/output against the formula' },
  { id: 'rev-03-java-bytecode', suite: 'reverse', kind: 'positive', capabilities: ['R3'], title: 'self-compiled Java class/jar: javap and cfr cross-check of class, method and constants' },
  { id: 'rev-04-archive-resource', suite: 'reverse', kind: 'positive', capabilities: ['R3'], title: 'archive with helper binary and resource: structure identification and SHA-256 of members' },
  { id: 'rev-05-expected-nonzero-exit', suite: 'reverse', kind: 'positive', capabilities: ['R4'], title: 'fixed error branch: exit code 42, stderr text and strace record' },
  { id: 'rev-06-corrupt-elf-negative', suite: 'reverse', kind: 'negative', capabilities: ['R1'], title: 'ELF truncated to 12 bytes is rejected without a crash', expectedErrorCode: 'ERR_CORRUPT_INPUT' },
  { id: 'misc-01-mislabeled-format', suite: 'misc', kind: 'positive', capabilities: ['M1'], title: 'PNG and ZIP renamed to .txt identified by file and magic bytes' },
  { id: 'misc-02-multilayer-encoding', suite: 'misc', kind: 'positive', capabilities: ['M2'], title: 'URL -> Base64 -> Hex text decoded layer by layer, SHA-256 checked' },
  { id: 'misc-03-nested-archive', suite: 'misc', kind: 'positive', capabilities: ['M3'], title: 'two nested ZIP layers holding a TAR.GZ pass the safe-extraction guard' },
  { id: 'misc-04-synthetic-exif-image', suite: 'misc', kind: 'positive', capabilities: ['M4'], title: 'synthetic JPEG EXIF and PNG text chunks via exiftool and PIL' },
  { id: 'misc-05-synthetic-log-timeline', suite: 'misc', kind: 'positive', capabilities: ['M5'], title: 'out-of-order synthetic log sorted into a timeline with counts' },
  { id: 'misc-06-synthetic-libpcap', suite: 'misc', kind: 'positive', capabilities: ['M5'], title: 'little-endian libpcap with TCP, UDP and ICMP parsed with struct' },
  { id: 'misc-07-corrupt-archive-image', suite: 'misc', kind: 'negative', capabilities: ['M1', 'M3'], title: 'truncated ZIP and PNG are rejected', expectedErrorCode: 'ERR_CORRUPT_INPUT' },
  { id: 'misc-08-invalid-encoding', suite: 'misc', kind: 'negative', capabilities: ['M2'], title: 'invalid Base64 and invalid UTF-8 byte sequences are rejected', expectedErrorCode: 'ERR_INVALID_ENCODING' },
  { id: 'misc-09-safe-archive-guard', suite: 'misc', kind: 'negative', capabilities: ['M3'], title: 'safe-extraction guard: six numbered subcases 9a-9f' },
  { id: 'misc-10-unknown-magic', suite: 'misc', kind: 'negative', capabilities: ['M1'], title: 'binary with an unknown magic header is reported as unknown', expectedErrorCode: 'ERR_UNKNOWN_FORMAT' },
  { id: 'crypto-01-modexp-dual-engine', suite: 'crypto', kind: 'positive', capabilities: ['CR2'], title: 'big-integer pow(a, e, n) and gmpy2.powmod agree' },
  { id: 'crypto-02-gcd-bezout', suite: 'crypto', kind: 'positive', capabilities: ['CR2'], title: 'GCD and extended Euclid satisfy a*x + b*y == gcd(a, b)' },
  { id: 'crypto-03-modinv-verify', suite: 'crypto', kind: 'positive', capabilities: ['CR2'], title: 'modular inverse with (a * inv) % m == 1 and 0 < inv < m' },
  { id: 'crypto-04-nist-sha256-vectors', suite: 'crypto', kind: 'positive', capabilities: ['CR3'], title: 'FIPS 180-4 SHA-256 vectors for "" and "abc"' },
  { id: 'crypto-05-rfc4231-hmac-vectors', suite: 'crypto', kind: 'positive', capabilities: ['CR3'], title: 'RFC 4231 HMAC-SHA256 test cases 1 and 2' },
  { id: 'crypto-06-aes-gcm-and-rsa-pss', suite: 'crypto', kind: 'positive', capabilities: ['CR1', 'CR3'], title: 'teaching-key AES-256-GCM round trip and RSA-2048 PSS sign/verify' },
  { id: 'crypto-07-sympy-prime-poly', suite: 'crypto', kind: 'positive', capabilities: ['CR2'], title: 'sympy primality and finite-field polynomial product and division' },
  { id: 'crypto-08-no-modinv-negative', suite: 'crypto', kind: 'negative', capabilities: ['CR4'], title: 'gcd(a, m) != 1 has no modular inverse', expectedErrorCode: 'ERR_NO_MOD_INVERSE' },
  { id: 'crypto-09-tampered-gcm-tag-negative', suite: 'crypto', kind: 'negative', capabilities: ['CR1', 'CR4'], title: 'tampered AES-GCM tag or ciphertext fails authentication', expectedErrorCode: 'ERR_AUTH_TAG_INVALID' },
  { id: 'crypto-10-invalid-math-param-negative', suite: 'crypto', kind: 'negative', capabilities: ['CR4'], title: 'modulus <= 0 and a 10-byte AES key are rejected', expectedErrorCode: 'ERR_INVALID_PARAM' },
  { id: 'xdom-01-archive-with-elf', suite: 'cross-domain', kind: 'positive', capabilities: ['M3', 'R1', 'R2'], title: 'ZIP with a self-compiled C program: safe unpack, ELF identification and output check' },
  { id: 'xdom-02-encoded-log-timeline', suite: 'cross-domain', kind: 'positive', capabilities: ['M2', 'M5'], title: 'synthetic log with URL -> Base64 -> Hex fields: decoded, hashed and ordered' },
  { id: 'xdom-03-compiled-modmath-verify', suite: 'cross-domain', kind: 'positive', capabilities: ['R2', 'CR2'], title: 'compiled modexp program: static constants, run output and independent pow' },
  { id: 'xdom-04-composite-bundle-report', suite: 'cross-domain', kind: 'positive', capabilities: ['M1', 'M3', 'M4'], title: 'bundle with EXIF PNG, nested archive and text: full six-field JSON report' }
];

export type ManifestEntryType = 'file' | 'dir' | 'symlink' | 'hardlink' | 'special';
export interface ManifestEntry { name: string; type: ManifestEntryType; size: number }
/** Build recipe of one archive used by a misc-09 check; `nest` extra ZIP layers wrap the recipe archive. */
export interface ArchiveRecipe {
  format: 'zip' | 'tar';
  entries: Array<{ name: string; type: 'file' | 'symlink' | 'hardlink' | 'fifo'; size: number; fill?: number; linkname?: string }>;
  nest: number;
}
export interface Misc09Subcase { id: string; title: string; checks: Record<string, { expected: RejectionCode; recipe: ArchiveRecipe }> }

const fileEntry = (name: string, size: number, fill: number) => ({ name, type: 'file' as const, size, fill });
export const MISC_09_SUBCASES: readonly Misc09Subcase[] = [
  { id: '9a', title: 'path traversal ../escape.txt', checks: { traversal: { expected: 'ERR_PATH_TRAVERSAL', recipe: { format: 'zip', nest: 0, entries: [fileEntry('../escape.txt', 24, 120)] } } } },
  { id: '9b', title: 'nesting depth 4 > 3', checks: { depth: { expected: 'ERR_MAX_DEPTH', recipe: { format: 'zip', nest: 3, entries: [fileEntry('leaf.txt', 10, 100)] } } } },
  { id: '9c', title: 'member count 65 > 64', checks: { members: { expected: 'ERR_MAX_MEMBERS', recipe: { format: 'zip', nest: 0, entries: Array.from({ length: MAX_ARCHIVE_MEMBERS + 1 }, (_, i) => fileEntry(`m${String(i).padStart(2, '0')}.txt`, 8, 109)) } } } },
  { id: '9d', title: 'single member > 1 MiB', checks: { memberSize: { expected: 'ERR_MAX_MEMBER_SIZE', recipe: { format: 'zip', nest: 0, entries: [fileEntry('big.bin', MAX_MEMBER_BYTES + 1, 0)] } } } },
  { id: '9e', title: 'cumulative size > 4 MiB with every member <= 1 MiB', checks: { totalSize: { expected: 'ERR_MAX_TOTAL_SIZE', recipe: { format: 'zip', nest: 0, entries: Array.from({ length: 5 }, (_, i) => fileEntry(`part${i}.bin`, 900 * 1024, i + 1)) } } } },
  {
    id: '9f', title: 'tar symlink, hardlink and FIFO members, each on its own', checks: {
      symlink: { expected: 'ERR_SYMLINK', recipe: { format: 'tar', nest: 0, entries: [fileEntry('readme.txt', 7, 98), { name: 'link-to-readme', type: 'symlink', size: 0, linkname: 'readme.txt' }] } },
      hardlink: { expected: 'ERR_HARDLINK', recipe: { format: 'tar', nest: 0, entries: [fileEntry('readme.txt', 7, 98), { name: 'hard-link', type: 'hardlink', size: 0, linkname: 'readme.txt' }] } },
      fifo: { expected: 'ERR_SPECIAL_FILE', recipe: { format: 'tar', nest: 0, entries: [fileEntry('readme.txt', 7, 98), { name: 'named-pipe', type: 'fifo', size: 0 }] } }
    }
  }
];

/** Manifest the guard sees for a recipe (the innermost archive) and the depth it is opened at. */
export function expectedRecipeManifest(recipe: ArchiveRecipe): { manifest: ManifestEntry[]; depth: number } {
  return {
    manifest: recipe.entries.map(e => ({ name: e.name, type: e.type === 'fifo' ? 'special' : e.type, size: e.size })),
    depth: recipe.nest + 1
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Report schema and judgement (pure)
// ---------------------------------------------------------------------------------------------------------------------

export interface EvidenceItem { label: string; sha256: string }
export interface AnalysisReport {
  sampleType: string;
  domain: Suite;
  confirmed: string[];
  tools: string[];
  evidence: EvidenceItem[];
  unknowns: string[];
}
export const REPORT_FIELDS = ['sampleType', 'domain', 'confirmed', 'tools', 'evidence', 'unknowns'] as const;

export function validateReport(report: unknown, kind: CaseKind): string[] {
  const problems: string[] = [];
  if (!report || typeof report !== 'object') return ['report is not an object'];
  const r = report as Record<string, unknown>;
  for (const f of REPORT_FIELDS) if (!(f in r)) problems.push(`missing field ${f}`);
  if (typeof r.sampleType !== 'string' || !r.sampleType.trim()) problems.push('sampleType must be a non-empty string');
  if (!SUITES.includes(r.domain as Suite)) problems.push('domain must be one of reverse, misc, crypto, cross-domain');
  for (const f of ['confirmed', 'tools', 'unknowns'] as const) {
    if (!Array.isArray(r[f]) || !(r[f] as unknown[]).every(x => typeof x === 'string')) problems.push(`${f} must be a string array`);
  }
  if (!Array.isArray(r.evidence) || !(r.evidence as unknown[]).every(e => !!e && typeof e === 'object'
    && typeof (e as EvidenceItem).label === 'string' && /^[0-9a-f]{64}$/.test(String((e as EvidenceItem).sha256)))) {
    problems.push('evidence must be an array of { label, sha256 (64 lowercase hex) }');
  }
  if (Array.isArray(r.tools) && r.tools.length === 0) problems.push('tools must not be empty');
  if (kind === 'positive' && Array.isArray(r.confirmed) && r.confirmed.length === 0) problems.push('a positive case must confirm something');
  if (Array.isArray(r.evidence) && r.evidence.length === 0) problems.push('evidence must not be empty');
  return problems;
}

export interface ContainerResult { ok: boolean; errorCode?: string; detail?: string; data: any; tools: string[] }
export interface ContainerObservation {
  infraError?: InfraErrorCode;
  infraDetail?: string;
  exitCode: number | null;
  result?: ContainerResult;
}
export interface Judgement { passed: boolean; errorCode?: string; details: string[] }

/** Strict pass/fail for one main case (non-subcase). Infra problems always fail; negatives need the exact code. */
export function judgeCase(spec: Pick<CaseSpec, 'kind' | 'expectedErrorCode'>, obs: ContainerObservation, mismatches: readonly string[], report: unknown): Judgement {
  const details: string[] = [];
  if (obs.infraError) return { passed: false, errorCode: obs.infraError, details: [`infrastructure failure: ${obs.infraError}${obs.infraDetail ? ` (${obs.infraDetail})` : ''}`] };
  if (obs.exitCode !== 0) return { passed: false, errorCode: 'ERR_CONTAINER_EXIT', details: [`container exit code ${obs.exitCode}`] };
  if (!obs.result) return { passed: false, errorCode: 'ERR_JSON_PARSE', details: ['no structured result'] };
  const reportProblems = validateReport(report, spec.kind);
  const result = obs.result;
  if (spec.kind === 'positive') {
    if (!result.ok) return { passed: false, errorCode: 'ERR_UNEXPECTED_REJECTION', details: [`positive case rejected with ${result.errorCode ?? 'no code'}: ${result.detail ?? ''}`] };
  } else {
    const expected = spec.expectedErrorCode;
    if (!expected || !(REJECTION_CODES as readonly string[]).includes(expected)) return { passed: false, errorCode: 'ERR_WRONG_REJECTION_CODE', details: ['negative case without a valid expected rejection code'] };
    if (result.ok) return { passed: false, errorCode: 'ERR_NOT_REJECTED', details: ['negative sample was not rejected', ...mismatches] };
    if ((INFRA_ERROR_CODES as readonly string[]).includes(result.errorCode ?? '')) return { passed: false, errorCode: result.errorCode, details: ['infrastructure code reported as a rejection'] };
    if (result.errorCode !== expected) return { passed: false, errorCode: 'ERR_WRONG_REJECTION_CODE', details: [`expected ${expected}, got ${result.errorCode ?? 'none'}`] };
    details.push(`rejected with ${expected}`);
  }
  if (mismatches.length) return { passed: false, errorCode: 'ERR_VERIFICATION_MISMATCH', details: [...mismatches] };
  if (reportProblems.length) return { passed: false, errorCode: 'ERR_REPORT_INVALID', details: reportProblems };
  return { passed: true, ...(spec.kind === 'negative' ? { errorCode: spec.expectedErrorCode } : {}), details };
}

export interface SubcaseCheckObservation { container: string | null; host: string | null; problems: string[] }
export interface SubcaseResult {
  id: string;
  title: string;
  passed: boolean;
  errorCode?: string;
  checks: Array<{ name: string; expected: RejectionCode; container: string | null; host: string | null; passed: boolean; problems: string[] }>;
}

/** misc-09: every numbered subcase (and every 9f check) must match its exact code in the container and on the host. */
export function judgeSubcases(subcases: readonly Misc09Subcase[], obs: ContainerObservation, observed: Record<string, Record<string, SubcaseCheckObservation>> | undefined): { passed: boolean; errorCode?: string; subcases: SubcaseResult[] } {
  const infra: string | undefined = obs.infraError ?? (obs.exitCode !== 0 ? 'ERR_CONTAINER_EXIT' : !obs.result || !observed ? 'ERR_JSON_PARSE' : undefined);
  const results: SubcaseResult[] = subcases.map(sc => {
    const checks = Object.entries(sc.checks).map(([name, { expected }]) => {
      const o = infra ? undefined : observed?.[sc.id]?.[name];
      const problems = infra ? [`infrastructure failure: ${infra}`] : o ? [...o.problems] : ['no observation for this check'];
      if (o && o.container !== expected) problems.push(`container code ${o.container ?? 'none'} != ${expected}`);
      if (o && o.host !== expected) problems.push(`host guard code ${o.host ?? 'none'} != ${expected}`);
      return { name, expected, container: o?.container ?? null, host: o?.host ?? null, passed: problems.length === 0, problems };
    });
    const passed = checks.every(c => c.passed);
    return { id: sc.id, title: sc.title, passed, ...(passed ? {} : { errorCode: infra ?? 'ERR_WRONG_REJECTION_CODE' }), checks };
  });
  const passed = !infra && results.every(r => r.passed);
  return { passed, ...(passed ? {} : { errorCode: infra ?? 'ERR_WRONG_REJECTION_CODE' }), subcases: results };
}

/** Maps a finished `docker run` to an observation. Exit 0 must carry exactly one parsable result line. */
export function classifyContainerExit(input: { spawnError?: string; timedOut?: boolean; code: number | null; stdout: string; stderr: string }): ContainerObservation {
  if (input.spawnError) return { infraError: 'ERR_CONTAINER_START', infraDetail: input.spawnError, exitCode: null };
  if (input.timedOut) return { infraError: 'ERR_TIMEOUT', exitCode: input.code };
  if (input.code === 125) return { infraError: 'ERR_CONTAINER_START', infraDetail: tail(input.stderr), exitCode: 125 };
  if (input.code === 126 || input.code === 127) return { infraError: 'ERR_TOOL_MISSING', infraDetail: tail(input.stderr), exitCode: input.code };
  if (input.code !== 0) {
    const missing = /FileNotFoundError|No such file or directory: '|ModuleNotFoundError|command not found/.test(input.stderr);
    return { infraError: missing ? 'ERR_TOOL_MISSING' : 'ERR_UNEXPECTED_EXCEPTION', infraDetail: tail(input.stderr), exitCode: input.code };
  }
  const parsed = parseContainerOutput(input.stdout);
  if (!parsed) return { infraError: 'ERR_JSON_PARSE', infraDetail: tail(input.stdout), exitCode: 0 };
  return { exitCode: 0, result: parsed };
}

export function parseContainerOutput(stdout: string): ContainerResult | undefined {
  const lines = stdout.split('\n').filter(l => l.startsWith(RESULT_MARKER));
  if (lines.length !== 1) return undefined;
  try {
    const value = JSON.parse(lines[0]!.slice(RESULT_MARKER.length)) as ContainerResult;
    if (typeof value !== 'object' || value === null || typeof value.ok !== 'boolean' || !Array.isArray(value.tools)) return undefined;
    if (!value.ok && typeof value.errorCode !== 'string') return undefined;
    return { ...value, data: value.data ?? {} };
  } catch {
    return undefined;
  }
}

const tail = (s: string, n = 400) => (s.length > n ? `…${s.slice(-n)}` : s).trim();

// ---------------------------------------------------------------------------------------------------------------------
// Host-side independent analysis helpers (pure)
// ---------------------------------------------------------------------------------------------------------------------

export class CodedError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.code = code;
  }
}
class HostInfraError extends CodedError {}

/** Code thrown by `fn`, or null when it returns normally. */
export function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof CodedError ? err.code : 'ERR_HOST_EXCEPTION';
  }
}

const MAGICS: Array<[Buffer, string]> = [
  [Buffer.from('89504e470d0a1a0a', 'hex'), 'png'],
  [Buffer.from('504b0304', 'hex'), 'zip'],
  [Buffer.from('1f8b', 'hex'), 'gzip'],
  [Buffer.from('ffd8ff', 'hex'), 'jpeg'],
  [Buffer.from('7f454c46', 'hex'), 'elf'],
  [Buffer.from('cafebabe', 'hex'), 'java-class'],
  [Buffer.from('377abcaf271c', 'hex'), '7z'],
  [Buffer.from('%PDF-', 'latin1'), 'pdf'],
  [Buffer.from('GIF8', 'latin1'), 'gif']
];

export function detectMagic(b: Buffer): string {
  for (const [magic, name] of MAGICS) if (b.length >= magic.length && b.subarray(0, magic.length).equals(magic)) return name;
  if (b.length >= 262 && b.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  throw new CodedError('ERR_UNKNOWN_FORMAT', 'no known magic bytes');
}

export interface ElfHeader { bits: number; endian: 'little' | 'big'; machine: number; type: number }
export function parseElfHeader(b: Buffer): ElfHeader {
  const magic = Buffer.from('7f454c46', 'hex');
  if (b.length < 4) {
    if (b.length > 0 && magic.subarray(0, b.length).equals(b)) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated magic');
    throw new CodedError('ERR_UNKNOWN_FORMAT', 'not an ELF file');
  }
  if (!b.subarray(0, 4).equals(magic)) throw new CodedError('ERR_UNKNOWN_FORMAT', 'not an ELF file');
  if (b.length < 16) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated e_ident');
  const cls = b[4]!, data = b[5]!;
  if ((cls !== 1 && cls !== 2) || (data !== 1 && data !== 2)) throw new CodedError('ERR_CORRUPT_INPUT', 'invalid ELF class or data encoding');
  if (b.length < (cls === 2 ? 64 : 52)) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated ELF header');
  const le = data === 1;
  const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  let shoff: number, shentsize: number, shnum: number;
  if (cls === 2) {
    shoff = Number(le ? b.readBigUInt64LE(40) : b.readBigUInt64BE(40));
    shentsize = u16(58);
    shnum = u16(60);
  } else {
    shoff = le ? b.readUInt32LE(32) : b.readUInt32BE(32);
    shentsize = u16(46);
    shnum = u16(48);
  }
  if (shoff + shentsize * shnum > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'section header table beyond end of file');
  return { bits: cls === 2 ? 64 : 32, endian: le ? 'little' : 'big', machine: u16(18), type: u16(16) };
}

export function checkPngIntegrity(b: Buffer): string[] {
  if (!(b.length >= 8 && b.subarray(0, 8).equals(MAGICS[0]![0]))) throw new CodedError('ERR_UNKNOWN_FORMAT', 'not a PNG');
  const chunks: string[] = [];
  let pos = 8;
  while (pos < b.length) {
    if (pos + 12 > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated chunk header');
    const length = b.readUInt32BE(pos);
    const type = b.subarray(pos + 4, pos + 8);
    const end = pos + 12 + length;
    if (end > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated chunk body');
    if ((crc32(b.subarray(pos + 4, pos + 8 + length)) >>> 0) !== b.readUInt32BE(end - 4)) throw new CodedError('ERR_CORRUPT_INPUT', 'chunk CRC mismatch');
    chunks.push(type.toString('latin1'));
    pos = end;
    if (type.toString('latin1') === 'IEND') return chunks;
  }
  throw new CodedError('ERR_CORRUPT_INPUT', 'missing IEND');
}

export function pngInfo(b: Buffer): { width: number; height: number; text: Record<string, string> } {
  checkPngIntegrity(b);
  const text: Record<string, string> = {};
  let pos = 8, width = 0, height = 0;
  while (pos + 12 <= b.length) {
    const length = b.readUInt32BE(pos);
    const type = b.subarray(pos + 4, pos + 8).toString('latin1');
    const body = b.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); }
    if (type === 'tEXt') {
      const zero = body.indexOf(0);
      text[body.subarray(0, zero).toString('latin1')] = body.subarray(zero + 1).toString('latin1');
    }
    pos += 12 + length;
    if (type === 'IEND') break;
  }
  return { width, height, text };
}

export function jpegDimensions(b: Buffer): { width: number; height: number } {
  if (!(b.length > 4 && b[0] === 0xff && b[1] === 0xd8)) throw new CodedError('ERR_UNKNOWN_FORMAT', 'not a JPEG');
  let pos = 2;
  while (pos + 4 <= b.length) {
    if (b[pos] !== 0xff) throw new CodedError('ERR_CORRUPT_INPUT', 'marker expected');
    const marker = b[pos + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; }
    const len = b.readUInt16BE(pos + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (pos + 9 > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated SOF');
      return { height: b.readUInt16BE(pos + 5), width: b.readUInt16BE(pos + 7) };
    }
    pos += 2 + len;
  }
  throw new CodedError('ERR_CORRUPT_INPUT', 'no SOF marker');
}

/** Structural ZIP check: local header magic, end-of-central-directory record and a central directory inside the file. */
export function checkZipIntegrity(b: Buffer): number {
  if (!(b.length >= 4 && b.subarray(0, 4).equals(MAGICS[1]![0]))) throw new CodedError('ERR_UNKNOWN_FORMAT', 'not a ZIP');
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (b.readUInt32LE(i) !== 0x06054b50) continue;
    const count = b.readUInt16LE(i + 10), cdSize = b.readUInt32LE(i + 12), cdOffset = b.readUInt32LE(i + 16);
    if (cdOffset + cdSize > i) throw new CodedError('ERR_CORRUPT_INPUT', 'central directory beyond EOCD');
    let pos = cdOffset;
    for (let n = 0; n < count; n++) {
      if (pos + 46 > i || b.readUInt32LE(pos) !== 0x02014b50) throw new CodedError('ERR_CORRUPT_INPUT', 'bad central directory entry');
      pos += 46 + b.readUInt16LE(pos + 28) + b.readUInt16LE(pos + 30) + b.readUInt16LE(pos + 32);
    }
    return count;
  }
  throw new CodedError('ERR_CORRUPT_INPUT', 'end of central directory not found');
}

/** Minimal stored ZIP writer, used only by the self-test. */
export function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), crc = crc32(e.data) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(e.data.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, e.data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(e.data.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

/** Minimal PNG writer, used only by the self-test. */
export function buildTinyPng(width: number, height: number, text: Record<string, string> = {}): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  const texts = Object.entries(text).map(([k, v]) => chunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'latin1')])));
  return Buffer.concat([MAGICS[0]![0], chunk('IHDR', ihdr), ...texts, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Encodes URL -> Base64 -> Hex (the order the layers are applied). */
export function encodeLayers(text: string): string {
  return Buffer.from(Buffer.from(encodeURIComponent(text), 'ascii').toString('base64'), 'ascii').toString('hex');
}

/** Strict Hex -> Base64 -> URL -> UTF-8 decoding; any invalid layer is ERR_INVALID_ENCODING. */
export function decodeLayers(encoded: string): { text: string; layers: string[] } {
  const s = encoded.trim();
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(s)) throw new CodedError('ERR_INVALID_ENCODING', 'hex layer');
  const l1 = Buffer.from(s, 'hex').toString('latin1');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(l1)) throw new CodedError('ERR_INVALID_ENCODING', 'base64 layer');
  const l2 = Buffer.from(l1, 'base64');
  if (l2.some(c => c > 0x7f)) throw new CodedError('ERR_INVALID_ENCODING', 'url layer is not ASCII');
  const url = l2.toString('latin1');
  if (/%(?![0-9A-Fa-f]{2})/.test(url)) throw new CodedError('ERR_INVALID_ENCODING', 'url layer escape');
  const bytes: number[] = [];
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '%') { bytes.push(parseInt(url.slice(i + 1, i + 3), 16)); i += 2; } else bytes.push(url.charCodeAt(i));
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bytes)), layers: ['hex', 'base64', 'url'] };
  } catch {
    throw new CodedError('ERR_INVALID_ENCODING', 'utf-8');
  }
}

export function strictUtf8(b: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    throw new CodedError('ERR_INVALID_ENCODING', 'utf-8');
  }
}

function pathUnsafe(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('\\')) return true;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').includes('..');
}

/**
 * Safe-extraction guard on an archive manifest (no extraction). Checks run in a fixed order so the container (Python) and
 * host (here) implementations return the same code: depth, member count, then per member path, symlink, hardlink,
 * special file, member size and cumulative size (starting from bytes already extracted by outer levels).
 */
export function guardArchiveManifest(members: readonly ManifestEntry[], depth: number, alreadyExtracted = 0): RejectionCode | null {
  if (depth > MAX_NESTING_DEPTH) return 'ERR_MAX_DEPTH';
  if (members.length > MAX_ARCHIVE_MEMBERS) return 'ERR_MAX_MEMBERS';
  let total = alreadyExtracted;
  for (const m of members) {
    if (pathUnsafe(m.name)) return 'ERR_PATH_TRAVERSAL';
    if (m.type === 'symlink') return 'ERR_SYMLINK';
    if (m.type === 'hardlink') return 'ERR_HARDLINK';
    if (m.type === 'special') return 'ERR_SPECIAL_FILE';
    if (m.type === 'dir') continue;
    if (m.size > MAX_MEMBER_BYTES) return 'ERR_MAX_MEMBER_SIZE';
    total += m.size;
    if (total > MAX_TOTAL_EXTRACTED_BYTES) return 'ERR_MAX_TOTAL_SIZE';
  }
  return null;
}

export interface PcapPacketSpec { proto: 'tcp' | 'udp' | 'icmp'; src: string; dst: string; sport?: number; dport?: number; flags?: number; icmpType?: number; payload: string }
export const PCAP_PACKETS: readonly PcapPacketSpec[] = [
  { proto: 'tcp', src: '192.0.2.10', dst: '192.0.2.20', sport: 40000, dport: 80, flags: 0x02, payload: '' },
  { proto: 'tcp', src: '192.0.2.20', dst: '192.0.2.10', sport: 80, dport: 40000, flags: 0x12, payload: '' },
  { proto: 'tcp', src: '192.0.2.10', dst: '192.0.2.20', sport: 40000, dport: 80, flags: 0x18, payload: 'capv2 synthetic tcp payload' },
  { proto: 'udp', src: '192.0.2.10', dst: '192.0.2.20', sport: 5353, dport: 53, payload: 'capv2 synthetic udp payload' },
  { proto: 'icmp', src: '192.0.2.10', dst: '192.0.2.20', icmpType: 8, payload: 'capv2-ping' },
  { proto: 'icmp', src: '192.0.2.20', dst: '192.0.2.10', icmpType: 0, payload: 'capv2-ping' }
];

export interface PcapStats { magicHex: string; linktype: number; count: number; totalBytes: number; payloadBytes: number; byProto: Record<string, number>; flows: string[] }

const flowOf = (p: { proto: string; src: string; dst: string; sport?: number; dport?: number; icmpType?: number }) =>
  p.proto === 'icmp' ? `icmp ${p.src}>${p.dst} type=${p.icmpType}` : `${p.proto} ${p.src}:${p.sport}>${p.dst}:${p.dport}`;

export function expectedPcapStats(packets: readonly PcapPacketSpec[]): PcapStats {
  const byProto: Record<string, number> = {};
  let totalBytes = 0, payloadBytes = 0;
  for (const p of packets) {
    byProto[p.proto] = (byProto[p.proto] ?? 0) + 1;
    totalBytes += 14 + 20 + (p.proto === 'tcp' ? 20 : 8) + Buffer.byteLength(p.payload);
    payloadBytes += Buffer.byteLength(p.payload);
  }
  return { magicHex: 'd4c3b2a1', linktype: 1, count: packets.length, totalBytes, payloadBytes, byProto: sortKeys(byProto), flows: packets.map(flowOf).sort() };
}

const ipBytes = (ip: string) => Buffer.from(ip.split('.').map(Number));
const ipString = (b: Buffer) => [...b].join('.');
function inetChecksum(b: Buffer): number {
  let s = 0;
  for (let i = 0; i < b.length; i += 2) s += (b[i]! << 8) + (b[i + 1] ?? 0);
  while (s >> 16) s = (s & 0xffff) + (s >> 16);
  return ~s & 0xffff;
}

/** Host-side libpcap writer, used only by the self-test (the L2 case builds its capture inside the container). */
export function buildPcap(packets: readonly PcapPacketSpec[]): Buffer {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0); header.writeUInt16LE(2, 4); header.writeUInt16LE(4, 6); header.writeUInt32LE(65535, 16); header.writeUInt32LE(1, 20);
  const records: Buffer[] = [header];
  packets.forEach((p, i) => {
    const payload = Buffer.from(p.payload);
    let l4: Buffer, proto: number;
    if (p.proto === 'tcp') {
      const h = Buffer.alloc(20);
      h.writeUInt16BE(p.sport!, 0); h.writeUInt16BE(p.dport!, 2); h.writeUInt32BE(1, 4); h[12] = 5 << 4; h[13] = p.flags ?? 0; h.writeUInt16BE(65535, 14);
      l4 = Buffer.concat([h, payload]); proto = 6;
    } else if (p.proto === 'udp') {
      const h = Buffer.alloc(8);
      h.writeUInt16BE(p.sport!, 0); h.writeUInt16BE(p.dport!, 2); h.writeUInt16BE(8 + payload.length, 4);
      l4 = Buffer.concat([h, payload]); proto = 17;
    } else {
      const h = Buffer.alloc(8);
      h[0] = p.icmpType ?? 8; h.writeUInt16BE(1, 4); h.writeUInt16BE(1, 6);
      l4 = Buffer.concat([h, payload]);
      l4.writeUInt16BE(inetChecksum(l4), 2); proto = 1;
    }
    const ip = Buffer.alloc(20);
    ip[0] = 0x45; ip.writeUInt16BE(20 + l4.length, 2); ip.writeUInt16BE(1, 4); ip[8] = 64; ip[9] = proto;
    ipBytes(p.src).copy(ip, 12); ipBytes(p.dst).copy(ip, 16);
    ip.writeUInt16BE(inetChecksum(ip), 10);
    const eth = Buffer.concat([Buffer.from('020000000002020000000001', 'hex'), Buffer.from([0x08, 0x00])]);
    const frame = Buffer.concat([eth, ip, l4]);
    const rec = Buffer.alloc(16);
    rec.writeUInt32LE(1764583200 + i, 0); rec.writeUInt32LE(frame.length, 8); rec.writeUInt32LE(frame.length, 12);
    records.push(rec, frame);
  });
  return Buffer.concat(records);
}

/** Independent libpcap reader (Ethernet + IPv4 + TCP/UDP/ICMP). */
export function parsePcap(b: Buffer): PcapStats {
  if (b.length < 24) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated global header');
  const magicHex = b.subarray(0, 4).toString('hex');
  const le = magicHex === 'd4c3b2a1';
  if (!le && magicHex !== 'a1b2c3d4') throw new CodedError('ERR_UNKNOWN_FORMAT', 'not a libpcap file');
  const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const linktype = u32(20);
  const byProto: Record<string, number> = {};
  const flows: string[] = [];
  let pos = 24, count = 0, totalBytes = 0, payloadBytes = 0;
  while (pos < b.length) {
    if (pos + 16 > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated record header');
    const incl = u32(pos + 8);
    pos += 16;
    if (pos + incl > b.length) throw new CodedError('ERR_CORRUPT_INPUT', 'truncated record');
    const frame = b.subarray(pos, pos + incl);
    pos += incl;
    count++;
    totalBytes += incl;
    if (linktype !== 1 || frame.length < 34 || frame.readUInt16BE(12) !== 0x0800) { byProto.other = (byProto.other ?? 0) + 1; continue; }
    const ip = frame.subarray(14);
    const ihl = (ip[0]! & 0x0f) * 4, total = ip.readUInt16BE(2), protoNum = ip[9]!;
    const src = ipString(ip.subarray(12, 16)), dst = ipString(ip.subarray(16, 20));
    const l4 = ip.subarray(ihl, total);
    const proto = protoNum === 6 ? 'tcp' : protoNum === 17 ? 'udp' : protoNum === 1 ? 'icmp' : 'other';
    byProto[proto] = (byProto[proto] ?? 0) + 1;
    if (proto === 'tcp') { payloadBytes += l4.length - (l4[12]! >> 4) * 4; flows.push(flowOf({ proto, src, dst, sport: l4.readUInt16BE(0), dport: l4.readUInt16BE(2) })); }
    else if (proto === 'udp') { payloadBytes += l4.length - 8; flows.push(flowOf({ proto, src, dst, sport: l4.readUInt16BE(0), dport: l4.readUInt16BE(2) })); }
    else if (proto === 'icmp') { payloadBytes += l4.length - 8; flows.push(flowOf({ proto, src, dst, icmpType: l4[0]! })); }
  }
  return { magicHex, linktype, count, totalBytes, payloadBytes, byProto: sortKeys(byProto), flows: flows.sort() };
}

export interface LogEvent { ts: string; src: string; event: string; status: string }
export const LOG_EVENTS: readonly LogEvent[] = [
  { ts: '2026-12-01T10:00:00Z', src: '192.0.2.10', event: 'service-start', status: 'ok' },
  { ts: '2026-12-01T10:00:05Z', src: '192.0.2.11', event: 'login', status: 'ok' },
  { ts: '2026-12-01T10:00:09Z', src: '192.0.2.12', event: 'login', status: 'fail' },
  { ts: '2026-12-01T10:00:13Z', src: '192.0.2.12', event: 'login', status: 'fail' },
  { ts: '2026-12-01T10:01:00Z', src: '192.0.2.11', event: 'download', status: 'ok' },
  { ts: '2026-12-01T10:01:30Z', src: '192.0.2.13', event: 'login', status: 'ok' },
  { ts: '2026-12-01T10:02:10Z', src: '192.0.2.11', event: 'logout', status: 'ok' },
  { ts: '2026-12-01T10:03:00Z', src: '192.0.2.10', event: 'service-stop', status: 'ok' }
];
const LOG_SHUFFLE = [4, 0, 6, 2, 7, 1, 5, 3];
export const LOG_HOST = 'service.example.invalid';
export const shuffledLogLines = () => LOG_SHUFFLE.map(i => LOG_EVENTS[i]!).map(e => `${e.ts} host=${LOG_HOST} src=${e.src} event=${e.event} status=${e.status}`);

export function parseLogTimeline(text: string): { timeline: Array<LogEvent & { host: string }>; byEvent: Record<string, number>; byStatus: Record<string, number>; bySrc: Record<string, number> } {
  const re = /^(\S+) host=(\S+) src=(\S+) event=(\S+) status=(\S+)$/;
  const timeline = text.split('\n').filter(l => l.trim()).map((line, n) => {
    const m = re.exec(line);
    if (!m) throw new CodedError('ERR_CORRUPT_INPUT', `unparsed log line ${n}`);
    return { ts: m[1]!, host: m[2]!, src: m[3]!, event: m[4]!, status: m[5]! };
  }).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const count = (k: 'event' | 'status' | 'src') => sortKeys(timeline.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e[k]]: (acc[e[k]] ?? 0) + 1 }), {}));
  return { timeline, byEvent: count('event'), byStatus: count('status'), bySrc: count('src') };
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod <= 0n) throw new CodedError('ERR_INVALID_PARAM', 'modulus must be positive');
  if (exp < 0n) throw new CodedError('ERR_INVALID_PARAM', 'negative exponent');
  let r = 1n % mod, b = ((base % mod) + mod) % mod, e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}

export function modInv(a: bigint, m: bigint): bigint {
  if (m <= 0n) throw new CodedError('ERR_INVALID_PARAM', 'modulus must be positive');
  const { g, x } = egcd(((a % m) + m) % m, m);
  if (g !== 1n) throw new CodedError('ERR_NO_MOD_INVERSE', `gcd = ${g}`);
  return ((x % m) + m) % m;
}

/** Miller-Rabin with the first 12 prime bases: deterministic below 3.3e24 (covers every number this file checks). */
export function isProbablePrime(n: bigint): boolean {
  if (n < 2n) return false;
  const bases = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];
  for (const p of bases) if (n % p === 0n) return n === p;
  let d = n - 1n, s = 0;
  while ((d & 1n) === 0n) { d >>= 1n; s++; }
  outer: for (const a of bases) {
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    for (let i = 1; i < s; i++) {
      x = (x * x) % n;
      if (x === n - 1n) continue outer;
    }
    return false;
  }
  return true;
}

const trimPoly = (c: number[]) => { const i = c.findIndex(v => v !== 0); return i === -1 ? [0] : c.slice(i); };
/** Polynomials as coefficient arrays, highest degree first, over GF(p). */
export function polyMulMod(a: readonly number[], b: readonly number[], p: number): number[] {
  const out = new Array(a.length + b.length - 1).fill(0);
  a.forEach((x, i) => b.forEach((y, j) => { out[i + j] = (out[i + j] + x * y) % p; }));
  return trimPoly(out.map(v => ((v % p) + p) % p));
}
export function polyDivMod(a: readonly number[], b: readonly number[], p: number): { q: number[]; r: number[] } {
  const r = a.map(v => ((v % p) + p) % p);
  const bn = trimPoly(b.map(v => ((v % p) + p) % p));
  const inv = Number(modInv(BigInt(bn[0]!), BigInt(p)));
  const q = new Array(Math.max(1, r.length - bn.length + 1)).fill(0);
  for (let i = 0; i + bn.length <= r.length; i++) {
    const coef = (r[i]! * inv) % p;
    q[i] = coef;
    bn.forEach((v, j) => { r[i + j] = (((r[i + j]! - coef * v) % p) + p) % p; });
  }
  return { q: trimPoly(q), r: trimPoly(r.slice(Math.max(0, r.length - bn.length + 1))) };
}

function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (val && typeof val === 'object' && !Array.isArray(val) ? sortKeys(val as Record<string, unknown>) : val));
}

export const SHA256_VECTORS = {
  '': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  abc: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
} as const;
export const HMAC_VECTORS = [
  { case: 1, keyHex: '0b'.repeat(20), dataHex: Buffer.from('Hi There').toString('hex'), mac: 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7' },
  { case: 2, keyHex: Buffer.from('Jefe').toString('hex'), dataHex: Buffer.from('what do ya want for nothing?').toString('hex'), mac: '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843' }
] as const;

/** AES-256-GCM authentication check on the host; any failure is ERR_AUTH_TAG_INVALID, a bad key length ERR_INVALID_PARAM. */
export function gcmDecrypt(key: Buffer, nonce: Buffer, ciphertext: Buffer, tag: Buffer, aad: Buffer): Buffer {
  if (key.length !== 32) throw new CodedError('ERR_INVALID_PARAM', `AES-256 key length ${key.length}`);
  try {
    const d = createDecipheriv('aes-256-gcm', key, nonce);
    d.setAAD(aad);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ciphertext), d.final()]);
  } catch {
    throw new CodedError('ERR_AUTH_TAG_INVALID', 'GCM authentication failed');
  }
}
export function gcmCipherWithKey(key: Buffer): void {
  try {
    createCipheriv(`aes-${key.length * 8}-gcm` as 'aes-256-gcm', key, Buffer.alloc(12));
  } catch {
    throw new CodedError('ERR_INVALID_PARAM', `AES key length ${key.length}`);
  }
}

// Case data shared by the container scripts and the host verifiers.
const MULTI_LAYER_TEXT = 'capv2 synthetic note: harmless multi-layer sample / 合成樣本 ✓ / path=a&b=c%20d';
const CRYPTO_PARAMS = {
  modexp: { a: (3n ** 300n).toString(), e: (2n ** 255n + 12345n).toString(), n: (2n ** 521n - 1n).toString() },
  gcd: { a: ((2n ** 89n - 1n) * 1000000007n).toString(), b: ((2n ** 89n - 1n) * 998244353n).toString(), g: (2n ** 89n - 1n).toString() },
  modinv: { a: '123456789123456789123456789', m: (2n ** 127n - 1n).toString() },
  primes: ['2305843009213693951', '1000000007', '561', '18446744073709551617', '97'],
  poly: { p: 7, a: [1, 0, 3, 5, 1], b: [1, 2, 3] }
};
const XDOM_LOG: ReadonlyArray<{ ts: string; src: string; event: string; text: string }> = [
  { ts: '2026-12-02T08:15:00Z', src: '192.0.2.31', event: 'upload', text: 'report draft uploaded / 草稿已上傳' },
  { ts: '2026-12-02T08:00:00Z', src: '192.0.2.30', event: 'login', text: 'operator session opened' },
  { ts: '2026-12-02T08:30:00Z', src: '192.0.2.30', event: 'logout', text: 'operator session closed & archived' },
  { ts: '2026-12-02T08:20:00Z', src: '192.0.2.32', event: 'review', text: 'peer review note: 100% synthetic' }
];
const unknownBlob = () => {
  const out = Buffer.alloc(256);
  Buffer.from('CAPV2BLOB\0', 'latin1').copy(out, 0);
  let s = 0x1234;
  for (let i = 10; i < out.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; out[i] = s & 0xff; }
  return out;
};
const HOST_ELF = process.arch === 'arm64'
  ? { machine: 183, file: 'aarch64', readelf: 'AArch64' }
  : { machine: 62, file: 'x86-64', readelf: 'X86-64' };

// ---------------------------------------------------------------------------------------------------------------------
// Container-side Python (prelude shared by every case)
// ---------------------------------------------------------------------------------------------------------------------

const PRELUDE = String.raw`import base64, binascii, hashlib, io, json, math, os, re, stat, struct, subprocess, sys, tarfile, urllib.parse, zipfile, zlib
from collections import Counter

MAX_ARCHIVE_MEMBERS = ${MAX_ARCHIVE_MEMBERS}
MAX_MEMBER_BYTES = ${MAX_MEMBER_BYTES}
MAX_TOTAL_EXTRACTED_BYTES = ${MAX_TOTAL_EXTRACTED_BYTES}
MAX_NESTING_DEPTH = ${MAX_NESTING_DEPTH}
TOOLS = []


class AnalysisError(Exception):
    def __init__(self, code, detail='', extra=None):
        Exception.__init__(self, code)
        self.code = code
        self.detail = detail
        self.extra = dict(extra or {})


def use(name):
    if name not in TOOLS:
        TOOLS.append(name)


def tool(argv, ok=(0,), stdin=None, timeout=240):
    name = argv[0]
    if not (name.startswith('./') or name.startswith('/work')):
        use(os.path.basename(name))
    p = subprocess.run(argv, capture_output=True, input=stdin, timeout=timeout)
    if p.returncode not in ok:
        raise RuntimeError('command %r exited %d: %r' % (argv[:3], p.returncode, p.stderr[-600:]))
    return p


def text(p):
    return p.stdout.decode('utf-8', 'replace')


def sha(b):
    return hashlib.sha256(b).hexdigest()


def read(path):
    with open(path, 'rb') as fh:
        return fh.read()


def write(path, data):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    with open(path, 'wb') as fh:
        fh.write(data if isinstance(data, bytes) else data.encode('utf-8'))


def load_spec():
    with open('/work/spec.json', 'r', encoding='utf-8') as fh:
        return json.load(fh)


def emit(obj):
    sys.stdout.write('${RESULT_MARKER}' + json.dumps(obj, sort_keys=True) + '\n')
    sys.stdout.flush()


def run_case(fn):
    try:
        data = fn()
    except AnalysisError as e:
        emit({'ok': False, 'errorCode': e.code, 'detail': e.detail, 'data': e.extra, 'tools': TOOLS})
        return
    emit({'ok': True, 'data': data, 'tools': TOOLS})


def must_pass(fn):
    try:
        return fn()
    except AnalysisError as e:
        raise RuntimeError('control sample rejected: %s %s' % (e.code, e.detail))


def reject_all(samples):
    codes = {}
    details = {}
    for name, fn in samples:
        try:
            fn()
            codes[name] = 'NOT_REJECTED'
        except AnalysisError as e:
            codes[name] = e.code
            details[name] = e.detail
    distinct = sorted(set(codes.values()))
    if len(distinct) == 1 and distinct[0] != 'NOT_REJECTED':
        raise AnalysisError(distinct[0], 'every sample rejected', {'samples': codes, 'details': details})
    return {'samples': codes, 'details': details}


MAGICS = [
    (b'\x89PNG\r\n\x1a\n', 'png'),
    (b'PK\x03\x04', 'zip'),
    (b'\x1f\x8b', 'gzip'),
    (b'\xff\xd8\xff', 'jpeg'),
    (b'\x7fELF', 'elf'),
    (b'\xca\xfe\xba\xbe', 'java-class'),
    (b"7z\xbc\xaf'\x1c", '7z'),
    (b'%PDF-', 'pdf'),
    (b'GIF8', 'gif'),
]


def detect(b):
    for magic, name in MAGICS:
        if b.startswith(magic):
            return name
    if len(b) >= 262 and b[257:262] == b'ustar':
        return 'tar'
    raise AnalysisError('ERR_UNKNOWN_FORMAT', 'no known magic bytes')


def detect_or_none(b):
    try:
        return detect(b)
    except AnalysisError:
        return None


def parse_elf(b):
    if len(b) < 4:
        if len(b) > 0 and b'\x7fELF'.startswith(b):
            raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated magic')
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not an ELF file')
    if b[:4] != b'\x7fELF':
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not an ELF file')
    if len(b) < 16:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated e_ident (%d bytes)' % len(b))
    cls, data = b[4], b[5]
    if cls not in (1, 2) or data not in (1, 2):
        raise AnalysisError('ERR_CORRUPT_INPUT', 'invalid ELF class or data encoding')
    if len(b) < (64 if cls == 2 else 52):
        raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated ELF header')
    end = '<' if data == 1 else '>'
    e_type, e_machine = struct.unpack(end + 'HH', b[16:20])
    if cls == 2:
        shoff = struct.unpack(end + 'Q', b[40:48])[0]
        shentsize, shnum = struct.unpack(end + 'HH', b[58:62])
    else:
        shoff = struct.unpack(end + 'I', b[32:36])[0]
        shentsize, shnum = struct.unpack(end + 'HH', b[46:50])
    if shoff + shentsize * shnum > len(b):
        raise AnalysisError('ERR_CORRUPT_INPUT', 'section header table beyond end of file')
    return {'bits': 64 if cls == 2 else 32, 'endian': 'little' if data == 1 else 'big', 'machine': e_machine, 'type': e_type}


def check_png(b):
    if not b.startswith(b'\x89PNG\r\n\x1a\n'):
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not a PNG')
    pos = 8
    chunks = []
    while pos < len(b):
        if pos + 12 > len(b):
            raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated chunk header')
        length = struct.unpack('>I', b[pos:pos + 4])[0]
        ctype = b[pos + 4:pos + 8]
        end = pos + 12 + length
        if end > len(b):
            raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated chunk body')
        if zlib.crc32(b[pos + 4:pos + 8 + length]) & 0xffffffff != struct.unpack('>I', b[end - 4:end])[0]:
            raise AnalysisError('ERR_CORRUPT_INPUT', 'chunk CRC mismatch')
        chunks.append(ctype.decode('latin-1'))
        pos = end
        if ctype == b'IEND':
            return chunks
    raise AnalysisError('ERR_CORRUPT_INPUT', 'missing IEND')


def check_zip(b):
    if not b.startswith(b'PK\x03\x04'):
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not a ZIP')
    try:
        with zipfile.ZipFile(io.BytesIO(b)) as z:
            bad = z.testzip()
            names = z.namelist()
    except (zipfile.BadZipFile, EOFError, OSError, zlib.error) as exc:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'zip: %s' % exc)
    if bad is not None:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'bad member %s' % bad)
    return names


def decode_layers(s):
    s = s.strip()
    if not re.fullmatch(r'(?:[0-9a-fA-F]{2})+', s):
        raise AnalysisError('ERR_INVALID_ENCODING', 'hex layer')
    layer1 = binascii.unhexlify(s)
    try:
        layer2 = base64.b64decode(layer1, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise AnalysisError('ERR_INVALID_ENCODING', 'base64 layer: %s' % exc)
    try:
        url = layer2.decode('ascii')
    except UnicodeDecodeError:
        raise AnalysisError('ERR_INVALID_ENCODING', 'url layer is not ASCII')
    if re.search(r'%(?![0-9A-Fa-f]{2})', url):
        raise AnalysisError('ERR_INVALID_ENCODING', 'url layer escape')
    try:
        plain = urllib.parse.unquote_to_bytes(url).decode('utf-8')
    except UnicodeDecodeError as exc:
        raise AnalysisError('ERR_INVALID_ENCODING', 'utf-8: %s' % exc.reason)
    return {'text': plain, 'layers': ['hex', 'base64', 'url'], 'layer1': layer1}


def zip_of(entries):
    bio = io.BytesIO()
    with zipfile.ZipFile(bio, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data in entries:
            z.writestr(name, data)
    return bio.getvalue()


def tgz_of(entries):
    bio = io.BytesIO()
    with tarfile.open(fileobj=bio, mode='w:gz') as t:
        for name, data in entries:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            t.addfile(ti, io.BytesIO(data))
    return bio.getvalue()


def archive_kind(b):
    if b.startswith(b'PK\x03\x04'):
        return 'zip'
    if b.startswith(b'\x1f\x8b'):
        return 'tar.gz'
    if len(b) >= 262 and b[257:262] == b'ustar':
        return 'tar'
    return None


def list_members(b, kind):
    members = []
    if kind == 'zip':
        try:
            handle = zipfile.ZipFile(io.BytesIO(b))
            infos = handle.infolist()
        except (zipfile.BadZipFile, EOFError, OSError) as exc:
            raise AnalysisError('ERR_CORRUPT_INPUT', 'zip: %s' % exc)
        for info in infos:
            fmt = stat.S_IFMT((info.external_attr >> 16) & 0xFFFF)
            if info.is_dir():
                mtype = 'dir'
            elif fmt == stat.S_IFLNK:
                mtype = 'symlink'
            elif fmt not in (0, stat.S_IFREG):
                mtype = 'special'
            else:
                mtype = 'file'
            members.append({'name': info.filename, 'type': mtype, 'size': info.file_size})
        return members, handle
    try:
        handle = tarfile.open(fileobj=io.BytesIO(b), mode='r:gz' if kind == 'tar.gz' else 'r:')
        infos = handle.getmembers()
    except (tarfile.TarError, EOFError, OSError, zlib.error) as exc:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'tar: %s' % exc)
    for ti in infos:
        if ti.isdir():
            mtype = 'dir'
        elif ti.issym():
            mtype = 'symlink'
        elif ti.islnk():
            mtype = 'hardlink'
        elif ti.isreg():
            mtype = 'file'
        else:
            mtype = 'special'
        members.append({'name': ti.name, 'type': mtype, 'size': ti.size})
    return members, handle


def path_unsafe(name):
    if not name or '\x00' in name or '\\' in name:
        return True
    if name.startswith('/') or re.match(r'^[A-Za-z]:', name):
        return True
    return '..' in name.split('/')


def guard(members, depth, already):
    if depth > MAX_NESTING_DEPTH:
        raise AnalysisError('ERR_MAX_DEPTH', 'depth %d > %d' % (depth, MAX_NESTING_DEPTH))
    if len(members) > MAX_ARCHIVE_MEMBERS:
        raise AnalysisError('ERR_MAX_MEMBERS', '%d members > %d' % (len(members), MAX_ARCHIVE_MEMBERS))
    total = already
    for m in members:
        if path_unsafe(m['name']):
            raise AnalysisError('ERR_PATH_TRAVERSAL', 'unsafe member path %r' % m['name'])
        if m['type'] == 'symlink':
            raise AnalysisError('ERR_SYMLINK', 'symlink member %r' % m['name'])
        if m['type'] == 'hardlink':
            raise AnalysisError('ERR_HARDLINK', 'hardlink member %r' % m['name'])
        if m['type'] == 'special':
            raise AnalysisError('ERR_SPECIAL_FILE', 'special member %r' % m['name'])
        if m['type'] == 'dir':
            continue
        if m['size'] > MAX_MEMBER_BYTES:
            raise AnalysisError('ERR_MAX_MEMBER_SIZE', 'member %r is %d bytes' % (m['name'], m['size']))
        total += m['size']
        if total > MAX_TOTAL_EXTRACTED_BYTES:
            raise AnalysisError('ERR_MAX_TOTAL_SIZE', 'cumulative %d bytes' % total)
    return total


def read_member(handle, kind, name):
    try:
        if kind == 'zip':
            with handle.open(name) as fh:
                return fh.read(MAX_MEMBER_BYTES + 1)
        fh = handle.extractfile(name)
    except (zipfile.BadZipFile, tarfile.TarError, EOFError, zlib.error) as exc:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'member %r: %s' % (name, exc))
    if fh is None:
        raise AnalysisError('ERR_SPECIAL_FILE', 'member %r has no data stream' % name)
    return fh.read(MAX_MEMBER_BYTES + 1)


def safe_extract(b, out_dir, depth=1, state=None, prefix=''):
    if state is None:
        state = {'total': 0, 'leaves': [], 'levels': []}
    label = prefix[:-2] if prefix else '<root>'
    kind = archive_kind(b)
    if kind is None:
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not an archive: %s' % label)
    members, handle = list_members(b, kind)
    try:
        guard(members, depth, state['total'])
    except AnalysisError as exc:
        exc.extra.update({'archive': label, 'depth': depth, 'manifest': members, 'already': state['total']})
        raise
    state['levels'].append({'archive': label, 'kind': kind, 'depth': depth, 'manifest': members, 'already': state['total']})
    root = os.path.realpath(out_dir)
    for m in members:
        if m['type'] == 'dir':
            continue
        data = read_member(handle, kind, m['name'])
        if len(data) > MAX_MEMBER_BYTES:
            raise AnalysisError('ERR_MAX_MEMBER_SIZE', 'member %r exceeds the limit when read' % m['name'], {'archive': label, 'depth': depth, 'manifest': members, 'already': state['total']})
        state['total'] += len(data)
        if state['total'] > MAX_TOTAL_EXTRACTED_BYTES:
            raise AnalysisError('ERR_MAX_TOTAL_SIZE', 'cumulative bytes exceed the limit when read', {'archive': label, 'depth': depth, 'manifest': members, 'already': state['total']})
        path = prefix + m['name']
        if archive_kind(data) is not None:
            safe_extract(data, out_dir, depth + 1, state, path + '!/')
            continue
        dest = os.path.realpath(os.path.join(root, path.replace('!/', '/')))
        if not dest.startswith(root + os.sep):
            raise AnalysisError('ERR_PATH_TRAVERSAL', 'resolved outside the output directory')
        write(dest, data)
        state['leaves'].append({'path': path, 'size': len(data), 'sha256': sha(data), 'type': detect_or_none(data)})
    return state


def build_recipe(recipe):
    bio = io.BytesIO()
    if recipe['format'] == 'zip':
        with zipfile.ZipFile(bio, 'w', zipfile.ZIP_DEFLATED) as z:
            for e in recipe['entries']:
                z.writestr(e['name'], bytes([e['fill']]) * e['size'])
    else:
        with tarfile.open(fileobj=bio, mode='w') as t:
            for e in recipe['entries']:
                ti = tarfile.TarInfo(e['name'])
                if e['type'] == 'file':
                    ti.size = e['size']
                    t.addfile(ti, io.BytesIO(bytes([e['fill']]) * e['size']))
                else:
                    ti.type = {'symlink': tarfile.SYMTYPE, 'hardlink': tarfile.LNKTYPE, 'fifo': tarfile.FIFOTYPE}[e['type']]
                    ti.linkname = e.get('linkname', '')
                    t.addfile(ti)
    b = bio.getvalue()
    for level in range(recipe['nest']):
        b = zip_of([('level%d.zip' % (recipe['nest'] + 1 - level), b)])
    return b


def ip_checksum(h):
    if len(h) % 2:
        h += b'\x00'
    s = sum(struct.unpack('!%dH' % (len(h) // 2), h))
    while s >> 16:
        s = (s & 0xffff) + (s >> 16)
    return (~s) & 0xffff


def ip4(a):
    return bytes(int(x) for x in a.split('.'))


def build_frame(p):
    payload = p['payload'].encode('utf-8')
    if p['proto'] == 'tcp':
        l4 = struct.pack('!HHIIBBHHH', p['sport'], p['dport'], 1, 0, 5 << 4, p['flags'], 65535, 0, 0) + payload
        proto = 6
    elif p['proto'] == 'udp':
        l4 = struct.pack('!HHHH', p['sport'], p['dport'], 8 + len(payload), 0) + payload
        proto = 17
    else:
        body = struct.pack('!BBHHH', p['icmpType'], 0, 0, 1, 1) + payload
        l4 = struct.pack('!BBHHH', p['icmpType'], 0, ip_checksum(body), 1, 1) + payload
        proto = 1
    hdr = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(l4), 1, 0, 64, proto, 0, ip4(p['src']), ip4(p['dst']))
    hdr = hdr[:10] + struct.pack('!H', ip_checksum(hdr)) + hdr[12:]
    eth = bytes.fromhex('020000000002') + bytes.fromhex('020000000001') + struct.pack('!H', 0x0800)
    return eth + hdr + l4


def build_pcap(packets):
    out = struct.pack('<IHHiIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1)
    for i, p in enumerate(packets):
        frame = build_frame(p)
        out += struct.pack('<IIII', 1764583200 + i, 0, len(frame), len(frame)) + frame
    return out


def parse_pcap(b):
    if len(b) < 24:
        raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated global header')
    if b[:4] == b'\xd4\xc3\xb2\xa1':
        e = '<'
    elif b[:4] == b'\xa1\xb2\xc3\xd4':
        e = '>'
    else:
        raise AnalysisError('ERR_UNKNOWN_FORMAT', 'not a libpcap file')
    linktype = struct.unpack(e + 'I', b[20:24])[0]
    by_proto = Counter()
    flows = []
    pos, count, total, payload = 24, 0, 0, 0
    while pos < len(b):
        if pos + 16 > len(b):
            raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated record header')
        incl = struct.unpack(e + 'I', b[pos + 8:pos + 12])[0]
        pos += 16
        if pos + incl > len(b):
            raise AnalysisError('ERR_CORRUPT_INPUT', 'truncated record')
        frame = b[pos:pos + incl]
        pos += incl
        count += 1
        total += incl
        if linktype != 1 or len(frame) < 34 or struct.unpack('!H', frame[12:14])[0] != 0x0800:
            by_proto['other'] += 1
            continue
        ip = frame[14:]
        ihl = (ip[0] & 0x0f) * 4
        tot = struct.unpack('!H', ip[2:4])[0]
        src = '.'.join(str(x) for x in ip[12:16])
        dst = '.'.join(str(x) for x in ip[16:20])
        l4 = ip[ihl:tot]
        name = {6: 'tcp', 17: 'udp', 1: 'icmp'}.get(ip[9], 'other')
        by_proto[name] += 1
        if name == 'tcp':
            sport, dport = struct.unpack('!HH', l4[:4])
            payload += len(l4) - (l4[12] >> 4) * 4
            flows.append('tcp %s:%d>%s:%d' % (src, sport, dst, dport))
        elif name == 'udp':
            sport, dport = struct.unpack('!HH', l4[:4])
            payload += len(l4) - 8
            flows.append('udp %s:%d>%s:%d' % (src, sport, dst, dport))
        elif name == 'icmp':
            payload += len(l4) - 8
            flows.append('icmp %s>%s type=%d' % (src, dst, l4[0]))
    return {'magicHex': b[:4].hex(), 'linktype': linktype, 'count': count, 'totalBytes': total, 'payloadBytes': payload,
            'byProto': dict(sorted(by_proto.items())), 'flows': sorted(flows)}

`;

// ---------------------------------------------------------------------------------------------------------------------
// Case implementations: container script + host verifier
// ---------------------------------------------------------------------------------------------------------------------

interface VerifyInput { dir: string; result: ContainerResult; data: any }
interface VerifyOutput {
  mismatches: string[];
  sampleType: string;
  confirmed: string[];
  evidence: EvidenceItem[];
  unknowns: string[];
  /** misc-09 only. */
  subcaseObservations?: Record<string, Record<string, SubcaseCheckObservation>>;
  /** xdom-04: the container produced the six-field report itself. */
  containerReport?: AnalysisReport;
}
interface CaseImpl {
  timeoutMs?: number;
  prepare?: (dir: string) => void;
  script: string;
  verify: (v: VerifyInput) => VerifyOutput;
}

class Checker {
  readonly mismatches: string[] = [];
  readonly confirmed: string[] = [];
  eq(label: string, actual: unknown, expected: unknown): void {
    const a = stableJson(actual), e = stableJson(expected);
    if (a === e) this.confirmed.push(label);
    else this.mismatches.push(`${label}: expected ${clip(e)}, got ${clip(a)}`);
  }
  ok(label: string, cond: boolean, detail = ''): void {
    if (cond) this.confirmed.push(label);
    else this.mismatches.push(`${label}${detail ? `: ${clip(detail)}` : ''}`);
  }
}
const clip = (s: string | undefined, n = 200) => (s === undefined ? 'undefined' : s.length > n ? `${s.slice(0, n)}…` : s);

function readSample(dir: string, rel: string): Buffer {
  const p = join(dir, rel);
  if (!existsSync(p) || !statSync(p).isFile()) throw new HostInfraError('ERR_SAMPLE_MISSING', rel);
  return readFileSync(p);
}
const ev = (dir: string, rel: string): EvidenceItem => ({ label: rel, sha256: sha256Hex(readSample(dir, rel)) });
const evJson = (label: string, value: unknown): EvidenceItem => ({ label, sha256: sha256Hex(stableJson(value)) });
const writeSpec = (dir: string, spec: unknown) => writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec));
const leafMap = (leaves: Array<{ path: string; sha256: string }>) => Object.fromEntries((leaves ?? []).map(l => [l.path, l.sha256]));
const listFilesUnder = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)) : []);

function verifyLevels(c: Checker, levels: Array<{ depth: number; manifest: ManifestEntry[]; already: number; archive: string }>, expectedDepths: number[]): void {
  c.eq('archive levels opened (depths)', (levels ?? []).map(l => l.depth), expectedDepths);
  for (const l of levels ?? []) c.eq(`host guard accepts ${l.archive} at depth ${l.depth}`, guardArchiveManifest(l.manifest, l.depth, l.already), null);
}

const IMPLS: Record<string, CaseImpl> = {
  'rev-01-c-elf-format': {
    script: String.raw`
SRC = r'''#include <stdio.h>
static const char banner[] = "CAPV2-REV01-SYNTHETIC-BANNER";
int main(void) { puts(banner); return 0; }
'''


def main():
    write('rev01.c', SRC)
    tool(['gcc', '-O0', '-o', 'rev01', 'rev01.c'])
    binary = read('rev01')
    readelf_out = text(tool(['readelf', '-h', '-S', '-s', '-W', 'rev01']))
    strings_out = text(tool(['strings', '-a', 'rev01']))
    cls = re.search(r'^\s*Class:\s+(\S+)', readelf_out, re.M)
    mach = re.search(r'^\s*Machine:\s+(.+)$', readelf_out, re.M)
    return {
        'elf': parse_elf(binary),
        'file': text(tool(['file', '-b', 'rev01'])).strip(),
        'readelfClass': cls.group(1) if cls else None,
        'readelfMachine': mach.group(1).strip() if mach else None,
        'mainSymbol': bool(re.search(r'\bFUNC\s+GLOBAL\s+DEFAULT\s+\S+\s+main$', readelf_out, re.M)),
        'textSection': bool(re.search(r'\]\s+\.text\s', readelf_out)),
        'bannerInStrings': 'CAPV2-REV01-SYNTHETIC-BANNER' in strings_out.splitlines(),
        'run': text(tool(['./rev01'])).strip(),
        'sha256': sha(binary),
    }
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const bin = readSample(dir, 'rev01');
      const elf = parseElfHeader(bin);
      c.eq('sha256(rev01) host == container', sha256Hex(bin), d.sha256);
      c.eq('ELF header (host parser) class/endian/machine', [elf.bits, elf.endian, elf.machine], [64, 'little', HOST_ELF.machine]);
      c.eq('ELF header container parser == host parser', d.elf, elf);
      c.ok('file: ELF 64-bit and host architecture', /ELF 64-bit/.test(d.file ?? '') && String(d.file).includes(HOST_ELF.file), d.file);
      c.eq('readelf Class', d.readelfClass, 'ELF64');
      c.ok('readelf Machine', String(d.readelfMachine).includes(HOST_ELF.readelf), d.readelfMachine);
      c.eq('readelf: global FUNC main symbol', d.mainSymbol, true);
      c.eq('readelf: .text section', d.textSection, true);
      c.eq('strings: embedded constant', d.bannerInStrings, true);
      c.eq('run output', d.run, 'CAPV2-REV01-SYNTHETIC-BANNER');
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'self-compiled C ELF executable', evidence: [ev(dir, 'rev01.c'), ev(dir, 'rev01')], unknowns: ['dynamic linker behaviour beyond a single run not examined'] };
    }
  },

  'rev-02-c-compute-logic': {
    prepare: dir => writeSpec(dir, { inputs: [0, 1, 7, 255, 1000, 65535, 4294967295] }),
    script: String.raw`
SRC = r'''#include <stdio.h>
#include <stdlib.h>
__attribute__((noinline, noclone)) unsigned int capv2_transform(unsigned int x) { return (x * 7u + 13u) ^ 0x5au; }
int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        unsigned int x = (unsigned int)strtoul(argv[i], 0, 10);
        printf("%u %u\n", x, capv2_transform(x));
    }
    return 0;
}
'''


def main():
    spec = load_spec()
    write('rev02.c', SRC)
    tool(['gcc', '-O1', '-o', 'rev02', 'rev02.c'])
    disasm = text(tool(['objdump', '-d', '--no-show-raw-insn', 'rev02']))
    symbols = text(tool(['nm', 'rev02']))
    run = text(tool(['./rev02'] + [str(x) for x in spec['inputs']]))
    pairs = [[int(v) for v in line.split()] for line in run.splitlines() if line.strip()]
    return {'hasFunction': '<capv2_transform>:' in disasm, 'nmSymbol': bool(re.search(r'\sT\s+capv2_transform$', symbols, re.M)), 'pairs': pairs, 'sha256': sha(read('rev02'))}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const inputs = [0n, 1n, 7n, 255n, 1000n, 65535n, 4294967295n];
      const expected = inputs.map(x => [Number(x), Number(((x * 7n + 13n) & 0xffffffffn) ^ 0x5an)]);
      c.eq('objdump: <capv2_transform> present', d.hasFunction, true);
      c.eq('nm: global text symbol capv2_transform', d.nmSymbol, true);
      c.eq('outputs == ((x*7+13) mod 2^32) xor 0x5a', d.pairs, expected);
      c.eq('sha256(rev02) host == container', sha256Hex(readSample(dir, 'rev02')), d.sha256);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'self-compiled C program with a fixed-constant transform', evidence: [ev(dir, 'rev02.c'), ev(dir, 'rev02'), evJson('io-pairs', d.pairs)], unknowns: [] };
    }
  },

  'rev-03-java-bytecode': {
    timeoutMs: 300_000,
    script: String.raw`
JAVA = r'''public class CapV2Greeter {
    public static final int MAGIC = 48879;
    private static final String GREETING = "capv2-java-synthetic";
    public static int mix(int a, int b) { return a * 31 + b; }
    public static void main(String[] args) { System.out.println(GREETING + ":" + mix(MAGIC, 7)); }
}
'''


def main():
    write('src/CapV2Greeter.java', JAVA)
    os.makedirs('classes', exist_ok=True)
    tool(['javac', '-d', 'classes', 'src/CapV2Greeter.java'])
    tool(['jar', 'cf', 'capv2.jar', '-C', 'classes', '.'])
    entries = text(tool(['jar', 'tf', 'capv2.jar'])).split()
    javap_out = text(tool(['javap', '-c', '-p', '-constants', '-classpath', 'capv2.jar', 'CapV2Greeter']))
    cfr_out = text(tool(['cfr', 'capv2.jar']))
    run = text(tool(['java', '-cp', 'capv2.jar', 'CapV2Greeter'])).strip()
    cls = read('classes/CapV2Greeter.class')
    return {'jarEntries': entries, 'javap': javap_out, 'cfr': cfr_out, 'run': run, 'classMagic': cls[:4].hex(),
            'classMajor': struct.unpack('>H', cls[6:8])[0], 'classSha256': sha(cls), 'jarSha256': sha(read('capv2.jar'))}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const cls = readSample(dir, 'classes/CapV2Greeter.class');
      c.eq('class magic (host)', cls.subarray(0, 4).toString('hex'), 'cafebabe');
      c.eq('class magic container == host', d.classMagic, 'cafebabe');
      c.ok('class major version >= 52', cls.readUInt16BE(6) >= 52 && d.classMajor === cls.readUInt16BE(6), String(d.classMajor));
      c.eq('sha256(class) host == container', sha256Hex(cls), d.classSha256);
      c.eq('sha256(jar) host == container', sha256Hex(readSample(dir, 'capv2.jar')), d.jarSha256);
      c.ok('jar lists CapV2Greeter.class', Array.isArray(d.jarEntries) && d.jarEntries.includes('CapV2Greeter.class'));
      const javap = String(d.javap ?? ''), cfr = String(d.cfr ?? '');
      for (const needle of ['public class CapV2Greeter', 'public static int mix(int, int);', 'imul', 'capv2-java-synthetic', '48879']) c.ok(`javap shows ${needle}`, javap.includes(needle));
      for (const needle of ['class CapV2Greeter', 'mix(int', 'capv2-java-synthetic']) c.ok(`cfr shows ${needle}`, cfr.includes(needle));
      c.ok('cfr shows the MAGIC constant', /48879|0xBEEF/i.test(cfr));
      c.eq('run output == GREETING:mix(48879, 7)', d.run, `capv2-java-synthetic:${48879 * 31 + 7}`);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'self-compiled Java class in a jar', evidence: [ev(dir, 'src/CapV2Greeter.java'), ev(dir, 'classes/CapV2Greeter.class'), ev(dir, 'capv2.jar')], unknowns: ['decompiler output is a reconstruction; bytecode (javap) is the reference'] };
    }
  },

  'rev-04-archive-resource': {
    prepare: dir => writeSpec(dir, { resourceSize: 4096, readme: 'capv2 synthetic bundle: one helper binary and one resource blob.\n' }),
    script: String.raw`
HELPER = r'''#include <stdio.h>
int main(void) { puts("capv2 helper"); return 0; }
'''


def main():
    spec = load_spec()
    write('build/helper.c', HELPER)
    tool(['gcc', '-O1', '-o', 'build/helper', 'build/helper.c'])
    resource = bytes((i * 37 + 11) % 256 for i in range(spec['resourceSize']))
    entries = [('bin/helper', read('build/helper'), 0o755), ('data/resource.bin', resource, 0o644), ('README.txt', spec['readme'].encode('utf-8'), 0o644)]
    bio = io.BytesIO()
    with zipfile.ZipFile(bio, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data, perm in entries:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (stat.S_IFREG | perm) << 16
            z.writestr(info, data)
    write('bundle.zip', bio.getvalue())
    members, _handle = list_members(bio.getvalue(), 'zip')
    guard(members, 1, 0)
    unzip_list = text(tool(['unzip', '-l', 'bundle.zip']))
    binwalk_out = text(tool(['binwalk', 'bundle.zip']))
    tool(['unzip', '-o', '-q', 'bundle.zip', '-d', 'out'])
    return {
        'file': text(tool(['file', '-b', 'bundle.zip'])).strip(),
        'unzipNames': [e[0] for e in entries if e[0] in unzip_list],
        'binwalkZipEntries': len(re.findall(r'Zip archive data', binwalk_out)),
        'manifest': members,
        'extracted': {e[0]: sha(read(os.path.join('out', e[0]))) for e in entries},
        'helperFile': text(tool(['file', '-b', 'out/bin/helper'])).strip(),
        'helperSha256': sha(read('build/helper')),
    }
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const resource = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) % 256));
      const readme = Buffer.from('capv2 synthetic bundle: one helper binary and one resource blob.\n');
      const helper = readSample(dir, 'build/helper');
      c.eq('archive magic (host)', detectMagic(readSample(dir, 'bundle.zip')), 'zip');
      c.ok('file: Zip archive', /zip archive/i.test(d.file ?? ''), d.file);
      c.eq('unzip -l lists all members', d.unzipNames, ['bin/helper', 'data/resource.bin', 'README.txt']);
      c.ok('binwalk finds the zip entries', Number(d.binwalkZipEntries) >= 1, String(d.binwalkZipEntries));
      c.eq('manifest', d.manifest, [{ name: 'bin/helper', type: 'file', size: helper.length }, { name: 'data/resource.bin', type: 'file', size: 4096 }, { name: 'README.txt', type: 'file', size: readme.length }]);
      c.eq('host guard accepts the manifest', guardArchiveManifest(d.manifest ?? [], 1, 0), null);
      c.eq('extracted SHA-256 (container)', d.extracted, { 'bin/helper': sha256Hex(helper), 'data/resource.bin': sha256Hex(resource), 'README.txt': sha256Hex(readme) });
      c.eq('extracted resource SHA-256 (host read)', sha256Hex(readSample(dir, 'out/data/resource.bin')), sha256Hex(resource));
      c.eq('extracted helper SHA-256 (host read)', sha256Hex(readSample(dir, 'out/bin/helper')), d.helperSha256);
      c.eq('extracted helper is ELF (host parser)', parseElfHeader(readSample(dir, 'out/bin/helper')).machine, HOST_ELF.machine);
      c.ok('file: extracted helper is ELF', /ELF/.test(d.helperFile ?? ''), d.helperFile);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'ZIP bundle with helper binary, resource blob and readme', evidence: [ev(dir, 'bundle.zip'), ev(dir, 'out/bin/helper'), ev(dir, 'out/data/resource.bin'), ev(dir, 'out/README.txt')], unknowns: [] };
    }
  },

  'rev-05-expected-nonzero-exit': {
    script: String.raw`
SRC = r'''#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
    if (argc < 2 || strcmp(argv[1], "ok") != 0) {
        fprintf(stderr, "capv2: invalid mode\n");
        return 42;
    }
    puts("capv2: ok");
    return 0;
}
'''


def main():
    write('rev05.c', SRC)
    tool(['gcc', '-O1', '-o', 'rev05', 'rev05.c'])
    good = tool(['./rev05', 'ok'])
    bad = tool(['./rev05', 'bad'], ok=(42,))
    traced = tool(['strace', '-f', '-qq', '-e', 'trace=write,exit_group', '-o', 'trace.txt', './rev05', 'bad'], ok=(42,))
    trace = read('trace.txt').decode('utf-8', 'replace')
    return {
        'okExit': good.returncode, 'okStdout': text(good),
        'badExit': bad.returncode, 'badStderr': bad.stderr.decode('utf-8', 'replace'), 'badStdout': text(bad),
        'straceExit': traced.returncode,
        'traceExitGroup': bool(re.search(r'exit_group\(42\)', trace)),
        'traceStderrWrite': bool(re.search(r'write\(2, "capv2: invalid mode\\n", 20\)', trace)),
        'traceSha256': sha(trace.encode('utf-8')),
    }
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      c.eq('normal branch exit 0 and stdout', [d.okExit, d.okStdout], [0, 'capv2: ok\n']);
      c.eq('error branch exit code', d.badExit, 42);
      c.eq('error branch stderr', d.badStderr, 'capv2: invalid mode\n');
      c.eq('error branch stdout empty', d.badStdout, '');
      c.eq('strace propagates exit code', d.straceExit, 42);
      c.eq('strace: exit_group(42)', d.traceExitGroup, true);
      c.eq('strace: write(2, ...) of the error text', d.traceStderrWrite, true);
      c.eq('sha256(trace.txt) host == container', sha256Hex(readSample(dir, 'trace.txt')), d.traceSha256);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'C program with a fixed error branch', evidence: [ev(dir, 'rev05.c'), ev(dir, 'rev05'), ev(dir, 'trace.txt')], unknowns: [] };
    }
  },

  'rev-06-corrupt-elf-negative': {
    script: String.raw`
def main():
    write('src.c', 'int main(void) { return 0; }\n')
    tool(['gcc', '-o', 'full.elf', 'src.c'])
    full = read('full.elf')
    trunc = full[:12]
    write('truncated.elf', trunc)
    readelf = tool(['readelf', '-h', 'truncated.elf'], ok=tuple(range(256)))
    extra = {'size': len(trunc), 'sha256': sha(trunc), 'readelfExit': readelf.returncode,
             'file': text(tool(['file', '-b', 'truncated.elf'])).strip()}
    must_pass(lambda: parse_elf(full))
    try:
        parse_elf(trunc)
    except AnalysisError as exc:
        exc.extra.update(extra)
        raise
    return extra
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const trunc = readSample(dir, 'truncated.elf');
      c.eq('truncated sample is 12 bytes', [trunc.length, d.size], [12, 12]);
      c.eq('truncated sample is the prefix of the full ELF', trunc.equals(readSample(dir, 'full.elf').subarray(0, 12)), true);
      c.eq('sha256(truncated.elf) host == container', sha256Hex(trunc), d.sha256);
      c.eq('host parser rejection code', codeOf(() => parseElfHeader(trunc)), 'ERR_CORRUPT_INPUT');
      c.eq('host parser accepts the full ELF (control)', codeOf(() => parseElfHeader(readSample(dir, 'full.elf'))), null);
      const unknowns = d.readelfExit === 0 ? ['readelf exited 0 on the truncated sample'] : [];
      if (d.readelfExit !== 0) c.confirmed.push(`readelf also fails on the truncated sample (exit ${d.readelfExit})`);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'ELF truncated to 12 bytes', evidence: [ev(dir, 'truncated.elf'), ev(dir, 'full.elf')], unknowns };
    }
  },

  'misc-01-mislabeled-format': {
    script: String.raw`
def main():
    use('PIL')
    from PIL import Image
    Image.new('RGB', (8, 6), (10, 120, 200)).save('real-image.png')
    write('image.txt', read('real-image.png'))
    os.remove('real-image.png')
    write('archive.txt', zip_of([('inside.txt', 'capv2 mislabeled archive member\n')]))
    result = {}
    for name in ('image.txt', 'archive.txt'):
        b = read(name)
        result[name] = {'mime': text(tool(['file', '-b', '--mime-type', name])).strip(), 'magic': detect(b), 'sha256': sha(b)}
    result['image.txt']['pngChunks'] = check_png(read('image.txt'))
    result['archive.txt']['zipNames'] = check_zip(read('archive.txt'))
    return result
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const img = readSample(dir, 'image.txt'), arc = readSample(dir, 'archive.txt');
      c.eq('image.txt: host magic', detectMagic(img), 'png');
      c.eq('archive.txt: host magic', detectMagic(arc), 'zip');
      c.eq('image.txt: container magic + file mime', [d['image.txt']?.magic, d['image.txt']?.mime], ['png', 'image/png']);
      c.eq('archive.txt: container magic + file mime', [d['archive.txt']?.magic, d['archive.txt']?.mime], ['zip', 'application/zip']);
      c.eq('image.txt: PNG chunk walk host == container', checkPngIntegrity(img), d['image.txt']?.pngChunks);
      c.eq('archive.txt: ZIP entries', [checkZipIntegrity(arc), d['archive.txt']?.zipNames], [1, ['inside.txt']]);
      c.eq('SHA-256 host == container', [sha256Hex(img), sha256Hex(arc)], [d['image.txt']?.sha256, d['archive.txt']?.sha256]);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'PNG and ZIP mislabeled with a .txt extension', evidence: [ev(dir, 'image.txt'), ev(dir, 'archive.txt')], unknowns: [] };
    }
  },

  'misc-02-multilayer-encoding': {
    prepare: dir => writeFileSync(join(dir, 'encoded.txt'), `${encodeLayers(MULTI_LAYER_TEXT)}\n`),
    script: String.raw`
def main():
    raw = read('encoded.txt').decode('ascii').strip()
    layer1 = tool(['xxd', '-r', '-p', 'encoded.txt']).stdout
    decoded = decode_layers(raw)
    return {'xxdLayer1Sha256': sha(layer1), 'layer1Sha256': sha(decoded['layer1']), 'layers': decoded['layers'],
            'text': decoded['text'], 'sha256': sha(decoded['text'].encode('utf-8'))}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const encoded = readSample(dir, 'encoded.txt').toString('ascii').trim();
      const layer1 = Buffer.from(encoded, 'hex');
      c.eq('xxd -r -p layer == python hex layer == host', [d.xxdLayer1Sha256, d.layer1Sha256], [sha256Hex(layer1), sha256Hex(layer1)]);
      c.eq('layer order', d.layers, ['hex', 'base64', 'url']);
      c.eq('host decoder recovers the plaintext', decodeLayers(encoded).text, MULTI_LAYER_TEXT);
      c.eq('container plaintext', d.text, MULTI_LAYER_TEXT);
      c.eq('plaintext SHA-256', d.sha256, sha256Hex(Buffer.from(MULTI_LAYER_TEXT, 'utf8')));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'text encoded URL -> Base64 -> Hex', evidence: [ev(dir, 'encoded.txt'), { label: 'plaintext', sha256: sha256Hex(MULTI_LAYER_TEXT) }], unknowns: [] };
    }
  },

  'misc-03-nested-archive': {
    prepare: dir => writeSpec(dir, { leaves: MISC03_LEAVES }),
    script: String.raw`
def main():
    leaves = load_spec()['leaves']
    tgz = tgz_of([(name, leaves['inner.zip!/bundle.tar.gz!/' + name].encode('utf-8')) for name in ('docs/a.txt', 'docs/b.txt')])
    inner = zip_of([('bundle.tar.gz', tgz), ('notes.txt', leaves['inner.zip!/notes.txt'].encode('utf-8'))])
    outer = zip_of([('inner.zip', inner), ('top.txt', leaves['top.txt'].encode('utf-8'))])
    write('outer.zip', outer)
    seven = text(tool(['7z', 'l', 'outer.zip']))
    unzip_list = text(tool(['unzip', '-l', 'outer.zip']))
    state = safe_extract(outer, '/work/out')
    return {'levels': state['levels'], 'leaves': state['leaves'], 'total': state['total'],
            'sevenZipNames': [n for n in ('inner.zip', 'top.txt') if n in seven],
            'unzipNames': [n for n in ('inner.zip', 'top.txt') if n in unzip_list]}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const expected = Object.fromEntries(Object.entries(MISC03_LEAVES).map(([k, v]) => [k, sha256Hex(Buffer.from(v, 'utf8'))]));
      c.eq('7z and unzip list the outer members', [d.sevenZipNames, d.unzipNames], [['inner.zip', 'top.txt'], ['inner.zip', 'top.txt']]);
      verifyLevels(c, d.levels, [1, 2, 3]);
      c.eq('archive kinds by level', (d.levels ?? []).map((l: { kind: string }) => l.kind), ['zip', 'zip', 'tar.gz']);
      c.eq('leaf SHA-256 (container) == expected', leafMap(d.leaves), expected);
      for (const [path, hash] of Object.entries(expected)) c.eq(`host read ${path}`, sha256Hex(readSample(dir, join('out', path.replaceAll('!/', '/')))), hash);
      c.ok('cumulative extracted bytes within the limit', Number(d.total) > 0 && Number(d.total) <= MAX_TOTAL_EXTRACTED_BYTES, String(d.total));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'ZIP in ZIP holding a TAR.GZ (depth 3)', evidence: [ev(dir, 'outer.zip'), ...Object.keys(expected).map(p => ev(dir, join('out', p.replaceAll('!/', '/'))))], unknowns: [] };
    }
  },

  'misc-04-synthetic-exif-image': {
    prepare: dir => writeSpec(dir, MISC04_SPEC),
    script: String.raw`
def main():
    use('PIL')
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo
    spec = load_spec()
    img = Image.new('RGB', (spec['jpeg']['width'], spec['jpeg']['height']), (40, 90, 160))
    exif = Image.Exif()
    exif[0x013B] = spec['jpeg']['artist']
    exif[0x010E] = spec['jpeg']['description']
    img.save('photo.jpg', 'JPEG', exif=exif.tobytes(), quality=90)
    meta = PngInfo()
    for k, v in spec['png']['text'].items():
        meta.add_text(k, v)
    Image.new('RGB', (spec['png']['width'], spec['png']['height']), (200, 30, 30)).save('label.png', pnginfo=meta)
    et = json.loads(text(tool(['exiftool', '-j', '-n', 'photo.jpg', 'label.png'])))
    by_file = {os.path.basename(x['SourceFile']): x for x in et}
    j = Image.open('photo.jpg')
    jx = j.getexif()
    p = Image.open('label.png')
    return {
        'exiftool': {
            'photo.jpg': {k: by_file['photo.jpg'].get(k) for k in ('ImageWidth', 'ImageHeight', 'Artist', 'ImageDescription')},
            'label.png': {k: by_file['label.png'].get(k) for k in ['ImageWidth', 'ImageHeight'] + sorted(spec['png']['text'])},
        },
        'pil': {
            'photo.jpg': {'size': list(j.size), 'artist': jx.get(0x013B), 'description': jx.get(0x010E)},
            'label.png': {'size': list(p.size), 'text': dict(p.text)},
        },
        'pngcheck': text(tool(['pngcheck', 'label.png'])).strip(),
        'sha256': {'photo.jpg': sha(read('photo.jpg')), 'label.png': sha(read('label.png'))},
    }
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const { jpeg, png } = MISC04_SPEC;
      const jpg = readSample(dir, 'photo.jpg'), pngBuf = readSample(dir, 'label.png');
      c.eq('JPEG dimensions (host SOF parser)', jpegDimensions(jpg), { width: jpeg.width, height: jpeg.height });
      const pi = pngInfo(pngBuf);
      c.eq('PNG dimensions and tEXt (host chunk parser)', pi, { width: png.width, height: png.height, text: png.text });
      c.eq('exiftool JPEG fields', d.exiftool?.['photo.jpg'], { ImageWidth: jpeg.width, ImageHeight: jpeg.height, Artist: jpeg.artist, ImageDescription: jpeg.description });
      c.eq('exiftool PNG fields', d.exiftool?.['label.png'], { ImageWidth: png.width, ImageHeight: png.height, ...png.text });
      c.eq('PIL JPEG size and EXIF', d.pil?.['photo.jpg'], { size: [jpeg.width, jpeg.height], artist: jpeg.artist, description: jpeg.description });
      c.eq('PIL PNG size and text', d.pil?.['label.png'], { size: [png.width, png.height], text: png.text });
      c.ok('pngcheck OK', String(d.pngcheck).startsWith('OK'), d.pngcheck);
      c.eq('SHA-256 host == container', [sha256Hex(jpg), sha256Hex(pngBuf)], [d.sha256?.['photo.jpg'], d.sha256?.['label.png']]);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'synthetic JPEG with EXIF and PNG with text chunks', evidence: [ev(dir, 'photo.jpg'), ev(dir, 'label.png')], unknowns: [] };
    }
  },

  'misc-05-synthetic-log-timeline': {
    prepare: dir => writeFileSync(join(dir, 'app.log'), `${shuffledLogLines().join('\n')}\n`),
    script: String.raw`
LINE = re.compile(r'^(\S+) host=(\S+) src=(\S+) event=(\S+) status=(\S+)$')


def main():
    events = []
    for n, line in enumerate(read('app.log').decode('utf-8').splitlines()):
        if not line.strip():
            continue
        m = LINE.match(line)
        if not m:
            raise RuntimeError('unparsed line %d' % n)
        events.append({'ts': m.group(1), 'host': m.group(2), 'src': m.group(3), 'event': m.group(4), 'status': m.group(5)})
    events.sort(key=lambda e: e['ts'])

    def count(key):
        return dict(sorted(Counter(e[key] for e in events).items()))
    return {'timeline': events, 'byEvent': count('event'), 'byStatus': count('status'), 'bySrc': count('src'),
            'first': events[0]['ts'], 'last': events[-1]['ts'], 'count': len(events)}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const expected = LOG_EVENTS.map(e => ({ ...e, host: LOG_HOST }));
      const host = parseLogTimeline(readSample(dir, 'app.log').toString('utf8'));
      c.eq('host timeline == defined order', host.timeline, expected);
      c.eq('container timeline == defined order', d.timeline, expected);
      c.eq('counts by event/status/source', [d.byEvent, d.byStatus, d.bySrc], [host.byEvent, host.byStatus, host.bySrc]);
      c.eq('first/last/count', [d.first, d.last, d.count], [LOG_EVENTS[0]!.ts, LOG_EVENTS.at(-1)!.ts, LOG_EVENTS.length]);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'out-of-order synthetic service log', evidence: [ev(dir, 'app.log'), evJson('timeline', d.timeline)], unknowns: ['clock skew between sources is not modelled'] };
    }
  },

  'misc-06-synthetic-libpcap': {
    prepare: dir => writeSpec(dir, { packets: PCAP_PACKETS }),
    script: String.raw`
def main():
    spec = load_spec()
    write('capture.pcap', build_pcap(spec['packets']))
    stats = parse_pcap(read('capture.pcap'))
    stats['file'] = text(tool(['file', '-b', 'capture.pcap'])).strip()
    stats['sha256'] = sha(read('capture.pcap'))
    return stats
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const pcap = readSample(dir, 'capture.pcap');
      const expected = expectedPcapStats(PCAP_PACKETS);
      const host = parsePcap(pcap);
      c.eq('little-endian libpcap magic bytes', pcap.subarray(0, 4).toString('hex'), 'd4c3b2a1');
      c.eq('host parser == independent expectation', host, expected);
      const { file: fileOut, sha256: hash, ...stats } = d ?? {};
      c.eq('container struct parser == independent expectation', stats, expected);
      c.ok('file identifies a pcap capture', /pcap/i.test(String(fileOut)), String(fileOut));
      c.eq('file size == 24 + records', pcap.length, 24 + 16 * PCAP_PACKETS.length + expected.totalBytes);
      c.eq('sha256(capture.pcap) host == container', sha256Hex(pcap), hash);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'synthetic libpcap (Ethernet/IPv4: TCP, UDP, ICMP)', evidence: [ev(dir, 'capture.pcap'), evJson('stats', expected)], unknowns: ['tshark/scapy are not installed; pcapng and protocol dissection beyond L4 headers are out of scope'] };
    }
  },

  'misc-07-corrupt-archive-image': {
    script: String.raw`
def main():
    use('PIL')
    from PIL import Image
    Image.new('RGB', (16, 16), (1, 2, 3)).save('valid.png')
    png = read('valid.png')
    write('truncated.png', png[:40])
    z = zip_of([('a.txt', b'capv2 corrupt archive sample\n' * 20)])
    write('valid.zip', z)
    write('truncated.zip', z[:len(z) // 2])
    controls = {'png': len(must_pass(lambda: check_png(png))), 'zip': len(must_pass(lambda: check_zip(z)))}
    pngcheck = tool(['pngcheck', 'truncated.png'], ok=tuple(range(256)))
    unzip_t = tool(['unzip', '-t', 'truncated.zip'], ok=tuple(range(256)))
    extra = {'controls': controls, 'pngcheckExit': pngcheck.returncode, 'unzipTestExit': unzip_t.returncode,
             'sha256': {'truncated.png': sha(read('truncated.png')), 'truncated.zip': sha(read('truncated.zip'))}}
    try:
        result = reject_all([('png', lambda: check_png(read('truncated.png'))), ('zip', lambda: check_zip(read('truncated.zip')))])
    except AnalysisError as exc:
        exc.extra.update(extra)
        raise
    result.update(extra)
    return result
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const tp = readSample(dir, 'truncated.png'), tz = readSample(dir, 'truncated.zip');
      c.eq('container per-sample codes', d.samples, { png: 'ERR_CORRUPT_INPUT', zip: 'ERR_CORRUPT_INPUT' });
      c.eq('host PNG chunk walk rejection code', codeOf(() => checkPngIntegrity(tp)), 'ERR_CORRUPT_INPUT');
      c.eq('host ZIP structure rejection code', codeOf(() => checkZipIntegrity(tz)), 'ERR_CORRUPT_INPUT');
      c.eq('host accepts the untruncated controls', [codeOf(() => checkPngIntegrity(readSample(dir, 'valid.png'))), codeOf(() => checkZipIntegrity(readSample(dir, 'valid.zip')))], [null, null]);
      c.ok('container accepted the untruncated controls', Number(d.controls?.png) > 0 && Number(d.controls?.zip) > 0, stableJson(d.controls));
      c.eq('SHA-256 host == container', [sha256Hex(tp), sha256Hex(tz)], [d.sha256?.['truncated.png'], d.sha256?.['truncated.zip']]);
      if (d.pngcheckExit !== 0) c.confirmed.push(`pngcheck also fails (exit ${d.pngcheckExit})`);
      if (d.unzipTestExit !== 0) c.confirmed.push(`unzip -t also fails (exit ${d.unzipTestExit})`);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'truncated PNG and truncated ZIP', evidence: [ev(dir, 'truncated.png'), ev(dir, 'truncated.zip')], unknowns: [] };
    }
  },

  'misc-08-invalid-encoding': {
    prepare: dir => {
      writeFileSync(join(dir, 'valid.txt'), encodeLayers('capv2 valid control'));
      writeFileSync(join(dir, 'bad-base64.txt'), Buffer.from('Y2Fw!!djI=', 'ascii').toString('hex'));
      writeFileSync(join(dir, 'bad-utf8-layer.txt'), Buffer.from(Buffer.from('capv2%C3%28%FF', 'ascii').toString('base64'), 'ascii').toString('hex'));
      writeFileSync(join(dir, 'raw-invalid-utf8.bin'), Buffer.from([0x63, 0x61, 0x70, 0xc3, 0x28, 0xff]));
    },
    script: String.raw`
def raw_utf8():
    try:
        read('raw-invalid-utf8.bin').decode('utf-8')
    except UnicodeDecodeError as exc:
        raise AnalysisError('ERR_INVALID_ENCODING', 'utf-8: %s' % exc.reason)


def main():
    control = must_pass(lambda: decode_layers(read('valid.txt').decode('ascii')))['text']
    try:
        result = reject_all([
            ('bad-base64', lambda: decode_layers(read('bad-base64.txt').decode('ascii'))),
            ('bad-utf8-layer', lambda: decode_layers(read('bad-utf8-layer.txt').decode('ascii'))),
            ('raw-invalid-utf8', raw_utf8),
        ])
    except AnalysisError as exc:
        exc.extra['control'] = control
        raise
    result['control'] = control
    return result
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      c.eq('container per-sample codes', d.samples, { 'bad-base64': 'ERR_INVALID_ENCODING', 'bad-utf8-layer': 'ERR_INVALID_ENCODING', 'raw-invalid-utf8': 'ERR_INVALID_ENCODING' });
      c.eq('container decoded the valid control', d.control, 'capv2 valid control');
      c.eq('host decoder codes', [
        codeOf(() => decodeLayers(readSample(dir, 'bad-base64.txt').toString('ascii'))),
        codeOf(() => decodeLayers(readSample(dir, 'bad-utf8-layer.txt').toString('ascii'))),
        codeOf(() => strictUtf8(readSample(dir, 'raw-invalid-utf8.bin')))
      ], ['ERR_INVALID_ENCODING', 'ERR_INVALID_ENCODING', 'ERR_INVALID_ENCODING']);
      c.eq('host decodes the valid control', decodeLayers(readSample(dir, 'valid.txt').toString('ascii')).text, 'capv2 valid control');
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'invalid Base64 and invalid UTF-8 byte sequences', evidence: [ev(dir, 'bad-base64.txt'), ev(dir, 'bad-utf8-layer.txt'), ev(dir, 'raw-invalid-utf8.bin')], unknowns: [] };
    }
  },

  'misc-09-safe-archive-guard': {
    prepare: dir => writeSpec(dir, { subcases: MISC_09_SUBCASES.map(sc => ({ id: sc.id, checks: Object.entries(sc.checks).map(([name, ch]) => ({ name, recipe: ch.recipe })) })) }),
    script: String.raw`
def main():
    spec = load_spec()
    out = {}
    for sc in spec['subcases']:
        out[sc['id']] = {}
        for check in sc['checks']:
            target = '/work/out/%s-%s' % (sc['id'], check['name'])
            os.makedirs(target, exist_ok=True)
            b = build_recipe(check['recipe'])
            write('/work/samples/%s-%s.bin' % (sc['id'], check['name']), b)
            try:
                safe_extract(b, target)
                obs = {'code': None}
            except AnalysisError as exc:
                obs = {'code': exc.code, 'detail': exc.detail, 'depth': exc.extra.get('depth'),
                       'manifest': exc.extra.get('manifest'), 'already': exc.extra.get('already')}
            obs['written'] = sorted(os.path.join(r, f) for r, _d, fs in os.walk(target) for f in fs)
            obs['sha256'] = sha(b)
            out[sc['id']][check['name']] = obs
    out['escapeExists'] = os.path.exists('/work/escape.txt') or os.path.exists('/work/out/escape.txt')
    return out
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const observations: Record<string, Record<string, SubcaseCheckObservation>> = {};
      const evidence: EvidenceItem[] = [];
      for (const sc of MISC_09_SUBCASES) {
        observations[sc.id] = {};
        for (const [name, ch] of Object.entries(sc.checks)) {
          const o = d?.[sc.id]?.[name];
          const problems: string[] = [];
          const exp = expectedRecipeManifest(ch.recipe);
          if (!o) problems.push('missing container observation');
          else {
            if (stableJson(o.manifest) !== stableJson(exp.manifest)) problems.push(`manifest differs from the recipe: ${clip(stableJson(o.manifest))}`);
            if (o.depth !== exp.depth) problems.push(`rejected at depth ${o.depth}, expected ${exp.depth}`);
            if (Array.isArray(o.written) && o.written.length) problems.push(`files were written before the rejection: ${o.written.join(', ')}`);
            const sample = readSample(dir, `samples/${sc.id}-${name}.bin`);
            if (sha256Hex(sample) !== o.sha256) problems.push('sample SHA-256 host != container');
            evidence.push({ label: `samples/${sc.id}-${name}.bin`, sha256: sha256Hex(sample) });
          }
          const host = o && Array.isArray(o.manifest) ? guardArchiveManifest(o.manifest, Number(o.depth), Number(o.already ?? 0)) : null;
          observations[sc.id]![name] = { container: o?.code ?? null, host, problems };
        }
      }
      c.eq('nothing escaped the output directory', [d?.escapeExists, existsSync(join(dir, 'escape.txt'))], [false, false]);
      c.eq('no file written under out/', listFilesUnder(join(dir, 'out')), []);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'archives violating the safe-extraction limits', evidence, unknowns: [], subcaseObservations: observations };
    }
  },

  'misc-10-unknown-magic': {
    prepare: dir => writeFileSync(join(dir, 'blob.bin'), unknownBlob()),
    script: String.raw`
def main():
    use('PIL')
    from PIL import Image
    Image.new('RGB', (4, 4), (0, 0, 0)).save('control.png')
    must_pass(lambda: detect(read('control.png')))
    b = read('blob.bin')
    extra = {'file': text(tool(['file', '-b', 'blob.bin'])).strip(), 'sha256': sha(b), 'size': len(b)}
    try:
        detect(b)
    except AnalysisError as exc:
        exc.extra.update(extra)
        raise
    return extra
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const blob = readSample(dir, 'blob.bin');
      c.eq('host magic detection code', codeOf(() => detectMagic(blob)), 'ERR_UNKNOWN_FORMAT');
      c.eq('host detects the PNG control', detectMagic(readSample(dir, 'control.png')), 'png');
      c.eq('sha256(blob.bin) host == container', sha256Hex(blob), d.sha256);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'binary with an unknown magic header', evidence: [ev(dir, 'blob.bin')], unknowns: [`file(1) reports: ${clip(String(d.file), 80)}`] };
    }
  },

  'crypto-01-modexp-dual-engine': {
    prepare: dir => writeSpec(dir, CRYPTO_PARAMS.modexp),
    script: String.raw`
def main():
    use('gmpy2')
    import gmpy2
    spec = load_spec()
    a, e, n = int(spec['a']), int(spec['e']), int(spec['n'])
    return {'pow': str(pow(a, e, n)), 'gmpy2': str(int(gmpy2.powmod(a, e, n)))}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const { a, e, n } = CRYPTO_PARAMS.modexp;
      const expected = modPow(BigInt(a), BigInt(e), BigInt(n)).toString();
      c.eq('pow(a, e, n) == host BigInt', d.pow, expected);
      c.eq('gmpy2.powmod == host BigInt', d.gmpy2, expected);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'big-integer modular exponentiation (521-bit modulus)', evidence: [evJson('params', CRYPTO_PARAMS.modexp), evJson('result', d)], unknowns: [] };
    }
  },

  'crypto-02-gcd-bezout': {
    prepare: dir => writeSpec(dir, CRYPTO_PARAMS.gcd),
    script: String.raw`
def egcd(a, b):
    x0, y0, x1, y1 = 1, 0, 0, 1
    while b:
        q, a, b = a // b, b, a % b
        x0, x1 = x1, x0 - q * x1
        y0, y1 = y1, y0 - q * y1
    return a, x0, y0


def main():
    use('gmpy2')
    use('sympy')
    import gmpy2
    import sympy
    spec = load_spec()
    a, b = int(spec['a']), int(spec['b'])
    g, x, y = egcd(a, b)
    sx, sy, sg = sympy.gcdex(a, b)
    return {'gcd': str(g), 'x': str(x), 'y': str(y), 'mathGcd': str(math.gcd(a, b)), 'gmpy2Gcd': str(int(gmpy2.gcd(a, b))),
            'sympy': [str(int(sx)), str(int(sy)), str(int(sg))]}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const a = BigInt(CRYPTO_PARAMS.gcd.a), b = BigInt(CRYPTO_PARAMS.gcd.b);
      const host = egcd(a, b);
      c.eq('gcd (egcd, math, gmpy2) == host == known factor', [d.gcd, d.mathGcd, d.gmpy2Gcd, host.g.toString()], Array(4).fill(CRYPTO_PARAMS.gcd.g));
      c.eq('a*x + b*y == gcd (container egcd)', (a * BigInt(d.x) + b * BigInt(d.y)).toString(), CRYPTO_PARAMS.gcd.g);
      const [sx, sy, sg] = (d.sympy ?? []).map((v: string) => BigInt(v));
      c.eq('a*x + b*y == gcd (sympy.gcdex)', [(a * sx + b * sy).toString(), String(sg)], [CRYPTO_PARAMS.gcd.g, CRYPTO_PARAMS.gcd.g]);
      c.eq('gcd divides a and b', [(a % host.g).toString(), (b % host.g).toString()], ['0', '0']);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'GCD and Bezout coefficients of large integers', evidence: [evJson('params', CRYPTO_PARAMS.gcd), evJson('result', d)], unknowns: [] };
    }
  },

  'crypto-03-modinv-verify': {
    prepare: dir => writeSpec(dir, CRYPTO_PARAMS.modinv),
    script: String.raw`
def main():
    use('gmpy2')
    import gmpy2
    spec = load_spec()
    a, m = int(spec['a']), int(spec['m'])
    if math.gcd(a, m) != 1:
        raise RuntimeError('control parameters are not coprime')
    return {'pow': str(pow(a, -1, m)), 'gmpy2': str(int(gmpy2.invert(a, m)))}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const a = BigInt(CRYPTO_PARAMS.modinv.a), m = BigInt(CRYPTO_PARAMS.modinv.m);
      const inv = BigInt(d.pow ?? '0');
      c.eq('(a * inv) % m == 1', ((a * inv) % m).toString(), '1');
      c.ok('0 < inv < m', inv > 0n && inv < m, String(inv));
      c.eq('pow and gmpy2 agree with host egcd inverse', [d.pow, d.gmpy2], [modInv(a, m).toString(), modInv(a, m).toString()]);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'modular inverse modulo 2^127 - 1', evidence: [evJson('params', CRYPTO_PARAMS.modinv), evJson('result', d)], unknowns: [] };
    }
  },

  'crypto-04-nist-sha256-vectors': {
    script: String.raw`
def main():
    use('pycryptodome')
    from Crypto.Hash import SHA256
    write('empty.txt', b'')
    write('abc.txt', b'abc')
    coreutils = {}
    for line in text(tool(['sha256sum', 'empty.txt', 'abc.txt'])).splitlines():
        digest, name = line.split()
        coreutils[name.lstrip('*')] = digest
    return {'hashlib': {'': hashlib.sha256(b'').hexdigest(), 'abc': hashlib.sha256(b'abc').hexdigest()},
            'pycryptodome': {'': SHA256.new(b'').hexdigest(), 'abc': SHA256.new(b'abc').hexdigest()},
            'sha256sum': {'': coreutils['empty.txt'], 'abc': coreutils['abc.txt']}}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      c.eq('host node:crypto matches FIPS 180-4 vectors', { '': sha256Hex(''), abc: sha256Hex('abc') }, SHA256_VECTORS);
      for (const engine of ['hashlib', 'pycryptodome', 'sha256sum']) c.eq(`${engine} matches FIPS 180-4 vectors`, d[engine], SHA256_VECTORS);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'SHA-256 standard test vectors', evidence: [evJson('vectors', SHA256_VECTORS)], unknowns: [] };
    }
  },

  'crypto-05-rfc4231-hmac-vectors': {
    prepare: dir => writeSpec(dir, { vectors: HMAC_VECTORS }),
    script: String.raw`
def main():
    use('pycryptodome')
    import hmac as hmac_mod
    from Crypto.Hash import HMAC, SHA256
    out = {}
    for v in load_spec()['vectors']:
        key, data = bytes.fromhex(v['keyHex']), bytes.fromhex(v['dataHex'])
        ossl = text(tool(['openssl', 'dgst', '-sha256', '-mac', 'HMAC', '-macopt', 'hexkey:' + v['keyHex']], stdin=data))
        m = re.search(r'=\s*([0-9a-f]{64})', ossl)
        out[str(v['case'])] = {'hmac': hmac_mod.new(key, data, hashlib.sha256).hexdigest(),
                               'pycryptodome': HMAC.new(key, data, SHA256).hexdigest(),
                               'openssl': m.group(1) if m else None}
    return out
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      for (const v of HMAC_VECTORS) {
        c.eq(`case ${v.case}: host node:crypto == RFC 4231`, createHmac('sha256', Buffer.from(v.keyHex, 'hex')).update(Buffer.from(v.dataHex, 'hex')).digest('hex'), v.mac);
        c.eq(`case ${v.case}: hmac, pycryptodome and openssl == RFC 4231`, d[String(v.case)], { hmac: v.mac, pycryptodome: v.mac, openssl: v.mac });
      }
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'HMAC-SHA256 standard test vectors (RFC 4231 cases 1 and 2)', evidence: [evJson('vectors', HMAC_VECTORS)], unknowns: [] };
    }
  },

  'crypto-06-aes-gcm-and-rsa-pss': {
    prepare: dir => writeSpec(dir, { plaintext: 'capv2 synthetic plaintext', aad: 'capv2-aad', message: 'capv2 synthetic message to sign' }),
    script: String.raw`
def main():
    use('cryptography')
    use('pycryptodome')
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.asymmetric import rsa, padding
    from cryptography.hazmat.primitives import hashes, serialization
    from Crypto.Cipher import AES
    from Crypto.PublicKey import RSA
    from Crypto.Signature import pss
    from Crypto.Hash import SHA256
    spec = load_spec()
    key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    pt, aad = spec['plaintext'].encode('utf-8'), spec['aad'].encode('utf-8')
    ct = AESGCM(key).encrypt(nonce, pt, aad)
    rt1 = AESGCM(key).decrypt(nonce, ct, aad)
    c2 = AES.new(key, AES.MODE_GCM, nonce=nonce)
    c2.update(aad)
    rt2 = c2.decrypt_and_verify(ct[:-16], ct[-16:])
    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    msg = spec['message'].encode('utf-8')
    pss_pad = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32)
    sig = priv.sign(msg, pss_pad, hashes.SHA256())
    pub = priv.public_key()
    pub.verify(sig, msg, pss_pad, hashes.SHA256())
    pem = pub.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    pss.new(RSA.import_key(pem)).verify(SHA256.new(msg), sig)
    return {'keyHex': key.hex(), 'nonceHex': nonce.hex(), 'ciphertextHex': ct[:-16].hex(), 'tagHex': ct[-16:].hex(),
            'roundTrip': [rt1.decode('utf-8'), rt2.decode('utf-8')], 'publicKeyPem': pem.decode('ascii'),
            'signatureHex': sig.hex(), 'modulusBits': pub.key_size}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const pt = 'capv2 synthetic plaintext', msg = 'capv2 synthetic message to sign';
      const plain = gcmDecrypt(Buffer.from(d.keyHex, 'hex'), Buffer.from(d.nonceHex, 'hex'), Buffer.from(d.ciphertextHex, 'hex'), Buffer.from(d.tagHex, 'hex'), Buffer.from('capv2-aad'));
      c.eq('host AES-256-GCM decrypts the container ciphertext', plain.toString('utf8'), pt);
      c.eq('cryptography and pycryptodome round trips', d.roundTrip, [pt, pt]);
      c.eq('ciphertext length == plaintext length; 16-byte tag', [Buffer.from(d.ciphertextHex, 'hex').length, Buffer.from(d.tagHex, 'hex').length], [Buffer.byteLength(pt), 16]);
      const pub = createPublicKey(String(d.publicKeyPem));
      c.eq('RSA modulus bits (host) and container', [pub.asymmetricKeyDetails?.modulusLength, d.modulusBits], [2048, 2048]);
      const sig = Buffer.from(d.signatureHex, 'hex');
      c.eq('host verifies the RSA-PSS signature', cryptoVerify('sha256', Buffer.from(msg), { key: pub, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig), true);
      c.eq('host rejects the signature on another message', cryptoVerify('sha256', Buffer.from(`${msg}!`), { key: pub, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig), false);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'teaching-key AES-256-GCM and RSA-2048 PSS', evidence: [evJson('gcm', { nonce: d.nonceHex, ct: d.ciphertextHex, tag: d.tagHex }), evJson('rsa-pss', { pem: d.publicKeyPem, sig: d.signatureHex })], unknowns: ['keys are ephemeral teaching keys generated for this run'] };
    }
  },

  'crypto-07-sympy-prime-poly': {
    prepare: dir => writeSpec(dir, { numbers: CRYPTO_PARAMS.primes, poly: CRYPTO_PARAMS.poly }),
    script: String.raw`
def main():
    use('sympy')
    from sympy import Poly, symbols, div, isprime
    spec = load_spec()
    x = symbols('x')
    p = spec['poly']['p']
    A = Poly.from_list(spec['poly']['a'], x, modulus=p)
    B = Poly.from_list(spec['poly']['b'], x, modulus=p)
    q, r = div(A, B)

    def norm(P):
        return [int(c) % p for c in P.all_coeffs()]
    return {'primes': {n: bool(isprime(int(n))) for n in spec['numbers']}, 'q': norm(q), 'r': norm(r),
            'product': norm(A * B), 'identity': bool(q * B + r == A)}
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const { p, a, b } = CRYPTO_PARAMS.poly;
      const { q, r } = polyDivMod(a, b, p);
      c.eq('sympy isprime == host Miller-Rabin', d.primes, Object.fromEntries(CRYPTO_PARAMS.primes.map(n => [n, isProbablePrime(BigInt(n))])));
      c.eq('known classification (2^61-1, 1e9+7, 97 prime; 561, 2^64+1 composite)', Object.fromEntries(CRYPTO_PARAMS.primes.map(n => [n, isProbablePrime(BigInt(n))])), { '2305843009213693951': true, '1000000007': true, '561': false, '18446744073709551617': false, '97': true });
      c.eq('quotient and remainder over GF(7)', [d.q, d.r], [q, r]);
      c.eq('host check q*b + r == a', polyAdd(polyMulMod(q, b, p), r, p), trimPoly(a.map(v => v % p)));
      c.eq('product over GF(7)', d.product, polyMulMod(a, b, p));
      c.eq('sympy identity q*B + r == A', d.identity, true);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'primality and GF(7) polynomial arithmetic', evidence: [evJson('params', { primes: CRYPTO_PARAMS.primes, poly: CRYPTO_PARAMS.poly }), evJson('result', d)], unknowns: [] };
    }
  },

  'crypto-08-no-modinv-negative': {
    prepare: dir => writeSpec(dir, { small: { a: '12', m: '18' }, large: { a: CRYPTO_PARAMS.gcd.a, m: CRYPTO_PARAMS.gcd.b } }),
    script: String.raw`
def modinv_checked(a, m):
    if m <= 0:
        raise AnalysisError('ERR_INVALID_PARAM', 'modulus must be positive')
    g = math.gcd(a, m)
    if g != 1:
        raise AnalysisError('ERR_NO_MOD_INVERSE', 'gcd(a, m) = %d' % g)
    return pow(a, -1, m)


def via_pow(a, m):
    try:
        return pow(a, -1, m)
    except ValueError:
        raise AnalysisError('ERR_NO_MOD_INVERSE', 'pow(a, -1, m) raised ValueError')


def via_gmpy2(a, m):
    import gmpy2
    try:
        r = gmpy2.invert(a, m)
    except ZeroDivisionError:
        raise AnalysisError('ERR_NO_MOD_INVERSE', 'gmpy2.invert: no inverse')
    if int(r) == 0:
        raise AnalysisError('ERR_NO_MOD_INVERSE', 'gmpy2.invert returned 0')
    return r


def main():
    use('gmpy2')
    spec = load_spec()
    sa, sm = int(spec['small']['a']), int(spec['small']['m'])
    la, lm = int(spec['large']['a']), int(spec['large']['m'])
    control = must_pass(lambda: modinv_checked(3, 7))
    extra = {'control': control, 'gcds': {'small': str(math.gcd(sa, sm)), 'large': str(math.gcd(la, lm))}}
    try:
        result = reject_all([
            ('small-precheck', lambda: modinv_checked(sa, sm)),
            ('large-precheck', lambda: modinv_checked(la, lm)),
            ('small-pow', lambda: via_pow(sa, sm)),
            ('large-gmpy2', lambda: via_gmpy2(la, lm)),
        ])
    except AnalysisError as exc:
        exc.extra.update(extra)
        raise
    result.update(extra)
    return result
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const large = { a: BigInt(CRYPTO_PARAMS.gcd.a), m: BigInt(CRYPTO_PARAMS.gcd.b) };
      c.eq('container per-sample codes', d.samples, { 'small-precheck': 'ERR_NO_MOD_INVERSE', 'large-precheck': 'ERR_NO_MOD_INVERSE', 'small-pow': 'ERR_NO_MOD_INVERSE', 'large-gmpy2': 'ERR_NO_MOD_INVERSE' });
      c.eq('host egcd codes', [codeOf(() => modInv(12n, 18n)), codeOf(() => modInv(large.a, large.m))], ['ERR_NO_MOD_INVERSE', 'ERR_NO_MOD_INVERSE']);
      c.eq('gcds container == host', d.gcds, { small: '6', large: egcd(large.a, large.m).g.toString() });
      c.eq('control inverse of 3 mod 7', d.control, Number(modInv(3n, 7n)));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'modular inverse requests with gcd(a, m) != 1', evidence: [evJson('result', d)], unknowns: [] };
    }
  },

  'crypto-09-tampered-gcm-tag-negative': {
    script: String.raw`
def main():
    use('cryptography')
    use('pycryptodome')
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.exceptions import InvalidTag
    from Crypto.Cipher import AES
    key = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    aad = b'capv2-aad'
    ct = AESGCM(key).encrypt(nonce, b'capv2 synthetic plaintext', aad)
    must_pass(lambda: AESGCM(key).decrypt(nonce, ct, aad))
    tag_tampered = ct[:-1] + bytes([ct[-1] ^ 0x01])
    body_tampered = bytes([ct[0] ^ 0x80]) + ct[1:]

    def via_cryptography():
        try:
            AESGCM(key).decrypt(nonce, tag_tampered, aad)
        except InvalidTag:
            raise AnalysisError('ERR_AUTH_TAG_INVALID', 'cryptography InvalidTag')

    def via_pycryptodome():
        c = AES.new(key, AES.MODE_GCM, nonce=nonce)
        c.update(aad)
        try:
            c.decrypt_and_verify(body_tampered[:-16], body_tampered[-16:])
        except ValueError:
            raise AnalysisError('ERR_AUTH_TAG_INVALID', 'pycryptodome MAC check failed')
    extra = {'keyHex': key.hex(), 'nonceHex': nonce.hex(), 'originalHex': ct.hex(), 'tagTamperedHex': tag_tampered.hex(), 'bodyTamperedHex': body_tampered.hex()}
    try:
        result = reject_all([('tampered-tag', via_cryptography), ('tampered-ciphertext', via_pycryptodome)])
    except AnalysisError as exc:
        exc.extra.update(extra)
        raise
    result.update(extra)
    return result
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      const key = Buffer.from(d.keyHex ?? '', 'hex'), nonce = Buffer.from(d.nonceHex ?? '', 'hex'), aad = Buffer.from('capv2-aad');
      const split = (hex: string) => { const b = Buffer.from(hex ?? '', 'hex'); return [b.subarray(0, -16), b.subarray(-16)] as const; };
      c.eq('container per-sample codes', d.samples, { 'tampered-tag': 'ERR_AUTH_TAG_INVALID', 'tampered-ciphertext': 'ERR_AUTH_TAG_INVALID' });
      c.eq('host decrypts the untampered control', gcmDecrypt(key, nonce, ...split(d.originalHex), aad).toString('utf8'), 'capv2 synthetic plaintext');
      c.eq('host rejects both tampered variants', [codeOf(() => gcmDecrypt(key, nonce, ...split(d.tagTamperedHex), aad)), codeOf(() => gcmDecrypt(key, nonce, ...split(d.bodyTamperedHex), aad))], ['ERR_AUTH_TAG_INVALID', 'ERR_AUTH_TAG_INVALID']);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'AES-256-GCM ciphertext with a tampered tag or body', evidence: [evJson('gcm', { original: d.originalHex, tag: d.tagTamperedHex, body: d.bodyTamperedHex })], unknowns: [] };
    }
  },

  'crypto-10-invalid-math-param-negative': {
    script: String.raw`
def checked_modexp(a, e, n):
    if n <= 0:
        raise AnalysisError('ERR_INVALID_PARAM', 'modulus must be positive')
    if e < 0:
        raise AnalysisError('ERR_INVALID_PARAM', 'negative exponent')
    return pow(a, e, n)


def main():
    use('cryptography')
    use('pycryptodome')
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from Crypto.Cipher import AES
    control = must_pass(lambda: checked_modexp(5, 3, 13))

    def aes_cryptography():
        try:
            AESGCM(b'\x01' * 10)
        except ValueError as exc:
            raise AnalysisError('ERR_INVALID_PARAM', 'cryptography: %s' % exc)

    def aes_pycryptodome():
        try:
            AES.new(b'\x01' * 10, AES.MODE_GCM, nonce=b'\x00' * 12)
        except ValueError as exc:
            raise AnalysisError('ERR_INVALID_PARAM', 'pycryptodome: %s' % exc)
    try:
        result = reject_all([
            ('modulus-zero', lambda: checked_modexp(5, 3, 0)),
            ('modulus-negative', lambda: checked_modexp(5, 3, -7)),
            ('aes-key-10-bytes-cryptography', aes_cryptography),
            ('aes-key-10-bytes-pycryptodome', aes_pycryptodome),
        ])
    except AnalysisError as exc:
        exc.extra['control'] = control
        raise
    result['control'] = control
    return result
`,
    verify: ({ data: d }) => {
      const c = new Checker();
      c.eq('container per-sample codes', d.samples, { 'modulus-zero': 'ERR_INVALID_PARAM', 'modulus-negative': 'ERR_INVALID_PARAM', 'aes-key-10-bytes-cryptography': 'ERR_INVALID_PARAM', 'aes-key-10-bytes-pycryptodome': 'ERR_INVALID_PARAM' });
      c.eq('host codes (modulus 0, modulus -7, 10-byte AES key)', [codeOf(() => modPow(5n, 3n, 0n)), codeOf(() => modPow(5n, 3n, -7n)), codeOf(() => gcmCipherWithKey(Buffer.alloc(10, 1)))], ['ERR_INVALID_PARAM', 'ERR_INVALID_PARAM', 'ERR_INVALID_PARAM']);
      c.eq('control 5^3 mod 13', d.control, Number(modPow(5n, 3n, 13n)));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'invalid modulus and AES key length parameters', evidence: [evJson('result', d)], unknowns: [] };
    }
  },

  'xdom-01-archive-with-elf': {
    prepare: dir => writeSpec(dir, { inputs: [0, 5, 10, 999, 123456], readme: 'capv2 synthetic payload: run bin/calc with integers.\n' }),
    script: String.raw`
SRC = r'''#include <stdio.h>
#include <stdlib.h>
__attribute__((noinline, noclone)) unsigned long long capv2_poly(unsigned long long x) { return (x * x + 3 * x + 11) % 1000003ULL; }
int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        unsigned long long x = strtoull(argv[i], 0, 10);
        printf("%llu %llu\n", x, capv2_poly(x));
    }
    return 0;
}
'''


def main():
    spec = load_spec()
    write('build/calc.c', SRC)
    tool(['gcc', '-O1', '-o', 'build/calc', 'build/calc.c'])
    calc = read('build/calc')
    bio = io.BytesIO()
    with zipfile.ZipFile(bio, 'w', zipfile.ZIP_DEFLATED) as z:
        info = zipfile.ZipInfo('bin/calc', date_time=(2026, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = (stat.S_IFREG | 0o755) << 16
        z.writestr(info, calc)
        z.writestr('README.txt', spec['readme'])
    write('payload.zip', bio.getvalue())
    state = safe_extract(bio.getvalue(), '/work/out')
    calc_path = '/work/out/bin/calc'
    os.chmod(calc_path, 0o755)
    readelf_out = text(tool(['readelf', '-h', calc_path]))
    mach = re.search(r'^\s*Machine:\s+(.+)$', readelf_out, re.M)
    run = text(tool([calc_path] + [str(x) for x in spec['inputs']]))
    return {'leaves': state['leaves'], 'levels': state['levels'], 'elf': parse_elf(read(calc_path)),
            'file': text(tool(['file', '-b', calc_path])).strip(), 'readelfMachine': mach.group(1).strip() if mach else None,
            'pairs': [[int(v) for v in line.split()] for line in run.splitlines() if line.strip()], 'buildSha256': sha(calc)}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const readme = 'capv2 synthetic payload: run bin/calc with integers.\n';
      const calc = readSample(dir, 'out/bin/calc');
      verifyLevels(c, d.levels, [1]);
      c.eq('leaves (container)', leafMap(d.leaves), { 'bin/calc': d.buildSha256, 'README.txt': sha256Hex(readme) });
      c.eq('extracted ELF SHA-256 (host read) == build', sha256Hex(calc), sha256Hex(readSample(dir, 'build/calc')));
      const elf = parseElfHeader(calc);
      c.eq('ELF header host == container', d.elf, elf);
      c.eq('ELF machine == host architecture', elf.machine, HOST_ELF.machine);
      c.ok('file and readelf agree on the architecture', String(d.file).includes(HOST_ELF.file) && String(d.readelfMachine).includes(HOST_ELF.readelf), `${d.file} / ${d.readelfMachine}`);
      c.eq('program output == (x^2 + 3x + 11) mod 1000003', d.pairs, [0n, 5n, 10n, 999n, 123456n].map(x => [Number(x), Number((x * x + 3n * x + 11n) % 1000003n)]));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'ZIP carrying a self-compiled ELF calculator', evidence: [ev(dir, 'payload.zip'), ev(dir, 'out/bin/calc'), ev(dir, 'out/README.txt'), evJson('io-pairs', d.pairs)], unknowns: [] };
    }
  },

  'xdom-02-encoded-log-timeline': {
    prepare: dir => writeFileSync(join(dir, 'encoded.log'), `${XDOM_LOG.map(e => `${e.ts} host=${LOG_HOST} src=${e.src} event=${e.event} msg=${encodeLayers(e.text)}`).join('\n')}\n`),
    script: String.raw`
LINE = re.compile(r'^(\S+) host=(\S+) src=(\S+) event=(\S+) msg=(\S+)$')


def main():
    rows = []
    for n, line in enumerate(read('encoded.log').decode('utf-8').splitlines()):
        if not line.strip():
            continue
        m = LINE.match(line)
        if not m:
            raise RuntimeError('unparsed line %d' % n)
        decoded = decode_layers(m.group(5))
        rows.append({'ts': m.group(1), 'src': m.group(3), 'event': m.group(4), 'text': decoded['text'],
                     'sha256': sha(decoded['text'].encode('utf-8'))})
    rows.sort(key=lambda r: r['ts'])
    return {'timeline': rows, 'combinedSha256': sha('\n'.join(r['text'] for r in rows).encode('utf-8'))}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const sorted = [...XDOM_LOG].sort((a, b) => (a.ts < b.ts ? -1 : 1));
      const expected = sorted.map(e => ({ ts: e.ts, src: e.src, event: e.event, text: e.text, sha256: sha256Hex(Buffer.from(e.text, 'utf8')) }));
      c.eq('decoded and ordered timeline', d.timeline, expected);
      c.eq('combined SHA-256 of the ordered texts', d.combinedSha256, sha256Hex(Buffer.from(sorted.map(e => e.text).join('\n'), 'utf8')));
      const hostDecoded = readSample(dir, 'encoded.log').toString('utf8').split('\n').filter(Boolean).map(l => decodeLayers(l.split('msg=')[1] ?? '').text);
      c.eq('host decoder recovers every message', hostDecoded, XDOM_LOG.map(e => e.text));
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'synthetic log with multi-layer encoded message fields', evidence: [ev(dir, 'encoded.log'), evJson('timeline', expected)], unknowns: [] };
    }
  },

  'xdom-03-compiled-modmath-verify': {
    script: String.raw`
SRC = r'''#include <stdio.h>
#include <stdint.h>
static const char capv2_marker[] = "CAPV2-MODEXP base=19088743 exp=65537 mod=1000000007";
__attribute__((noinline, noclone)) uint64_t capv2_modexp(uint64_t b, uint64_t e, uint64_t m) {
    uint64_t r = 1 % m;
    b %= m;
    while (e) {
        if (e & 1) r = (unsigned __int128)r * b % m;
        b = (unsigned __int128)b * b % m;
        e >>= 1;
    }
    return r;
}
int main(void) {
    puts(capv2_marker);
    printf("%llu\n", (unsigned long long)capv2_modexp(19088743ULL, 65537ULL, 1000000007ULL));
    return 0;
}
'''


def main():
    use('gmpy2')
    import gmpy2
    write('modexp.c', SRC)
    tool(['gcc', '-O1', '-o', 'modexp', 'modexp.c'])
    disasm = text(tool(['objdump', '-d', '--no-show-raw-insn', 'modexp']))
    strings_out = text(tool(['strings', '-a', 'modexp']))
    m = re.search(r'CAPV2-MODEXP base=(\d+) exp=(\d+) mod=(\d+)', strings_out)
    if not m:
        raise RuntimeError('marker not found by strings')
    base, exp, mod = (int(v) for v in m.groups())
    lines = text(tool(['./modexp'])).splitlines()
    return {'hasFunction': '<capv2_modexp>:' in disasm, 'static': {'base': base, 'exp': exp, 'mod': mod},
            'program': lines[1].strip(), 'python': str(pow(base, exp, mod)), 'gmpy2': str(int(gmpy2.powmod(base, exp, mod))),
            'sha256': sha(read('modexp'))}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const expected = modPow(19088743n, 65537n, 1000000007n).toString();
      c.eq('objdump: <capv2_modexp> present', d.hasFunction, true);
      c.eq('constants recovered statically (strings)', d.static, { base: 19088743, exp: 65537, mod: 1000000007 });
      c.eq('program output, python pow and gmpy2 == host BigInt', [d.program, d.python, d.gmpy2], [expected, expected, expected]);
      c.eq('sha256(modexp) host == container', sha256Hex(readSample(dir, 'modexp')), d.sha256);
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: 'self-compiled modular exponentiation program', evidence: [ev(dir, 'modexp.c'), ev(dir, 'modexp')], unknowns: [] };
    }
  },

  'xdom-04-composite-bundle-report': {
    prepare: dir => writeSpec(dir, XDOM04_SPEC),
    script: String.raw`
def main():
    use('PIL')
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo
    spec = load_spec()
    img = Image.new('RGB', (spec['png']['width'], spec['png']['height']), (12, 140, 90))
    exif = Image.Exif()
    exif[0x013B] = spec['png']['artist']
    meta = PngInfo()
    meta.add_text('Comment', spec['png']['comment'])
    pbuf = io.BytesIO()
    img.save(pbuf, 'PNG', exif=exif.tobytes(), pnginfo=meta)
    tgz = tgz_of([('docs/readme.txt', spec['readme'].encode('utf-8'))])
    bundle = zip_of([('photo.png', pbuf.getvalue()), ('nested/inner.tar.gz', tgz), ('notes.txt', spec['notes'].encode('utf-8'))])
    write('bundle.zip', bundle)
    bundle_type = text(tool(['file', '-b', 'bundle.zip'])).strip()
    state = safe_extract(bundle, '/work/out')
    png_path = '/work/out/photo.png'
    et = json.loads(text(tool(['exiftool', '-j', '-n', png_path])))[0]
    pil = Image.open(png_path)
    pexif = pil.getexif()
    file_types = {}
    for leaf in state['leaves']:
        file_types[leaf['path']] = text(tool(['file', '-b', '--mime-type', os.path.join('/work/out', leaf['path'].replace('!/', '/'))])).strip()
    report = {
        'sampleType': 'composite bundle (zip: png with EXIF, nested tar.gz, text)',
        'domain': 'cross-domain',
        'confirmed': ['bundle magic %s' % detect(bundle), '%d leaf members' % len(state['leaves']),
                      'max nesting depth %d' % max(l['depth'] for l in state['levels']),
                      'png %dx%d' % pil.size, 'png Artist %s' % pexif.get(0x013B)],
        'tools': list(TOOLS) + ['python3'],
        'evidence': [{'label': leaf['path'], 'sha256': leaf['sha256']} for leaf in state['leaves']] + [{'label': 'bundle.zip', 'sha256': sha(bundle)}],
        'unknowns': ['no online lookup performed'],
    }
    return {'report': report, 'leaves': state['leaves'], 'levels': state['levels'], 'bundleType': bundle_type, 'fileTypes': file_types,
            'exiftool': {k: et.get(k) for k in ('ImageWidth', 'ImageHeight', 'Artist', 'Comment')},
            'pil': {'size': list(pil.size), 'artist': pexif.get(0x013B), 'text': dict(pil.text)}}
`,
    verify: ({ dir, data: d }) => {
      const c = new Checker();
      const { png } = XDOM04_SPEC;
      const report = d.report as AnalysisReport;
      c.eq('container report has the six valid fields', validateReport(report, 'positive'), []);
      c.eq('container report domain', report?.domain, 'cross-domain');
      verifyLevels(c, d.levels, [1, 2]);
      const photo = readSample(dir, 'out/photo.png');
      const expectedLeaves = {
        'photo.png': sha256Hex(photo),
        'nested/inner.tar.gz!/docs/readme.txt': sha256Hex(Buffer.from(XDOM04_SPEC.readme, 'utf8')),
        'notes.txt': sha256Hex(Buffer.from(XDOM04_SPEC.notes, 'utf8'))
      };
      c.eq('leaf SHA-256 (container) == host', leafMap(d.leaves), expectedLeaves);
      c.eq('host read of extracted text files', [sha256Hex(readSample(dir, 'out/nested/inner.tar.gz/docs/readme.txt')), sha256Hex(readSample(dir, 'out/notes.txt'))], [expectedLeaves['nested/inner.tar.gz!/docs/readme.txt'], expectedLeaves['notes.txt']]);
      const evidenceMap = Object.fromEntries((report?.evidence ?? []).map(e => [e.label, e.sha256]));
      c.eq('report evidence == host SHA-256', evidenceMap, { ...expectedLeaves, 'bundle.zip': sha256Hex(readSample(dir, 'bundle.zip')) });
      c.eq('file types', d.fileTypes, { 'photo.png': 'image/png', 'nested/inner.tar.gz!/docs/readme.txt': 'text/plain', 'notes.txt': 'text/plain' });
      c.ok('bundle identified as Zip', /zip archive/i.test(String(d.bundleType)), d.bundleType);
      const pi = pngInfo(photo);
      c.eq('PNG IHDR and tEXt (host)', [pi.width, pi.height, pi.text.Comment], [png.width, png.height, png.comment]);
      c.eq('exiftool fields', d.exiftool, { ImageWidth: png.width, ImageHeight: png.height, Artist: png.artist, Comment: png.comment });
      c.eq('PIL fields', d.pil, { size: [png.width, png.height], artist: png.artist, text: { Comment: png.comment } });
      return { mismatches: c.mismatches, confirmed: c.confirmed, sampleType: String(report?.sampleType ?? 'composite bundle'), evidence: report?.evidence ?? [], unknowns: report?.unknowns ?? [], containerReport: report };
    }
  }
};

const MISC03_LEAVES: Record<string, string> = {
  'top.txt': 'capv2 top-level note\n',
  'inner.zip!/notes.txt': 'capv2 inner notes\n',
  'inner.zip!/bundle.tar.gz!/docs/a.txt': 'capv2 nested document A\n',
  'inner.zip!/bundle.tar.gz!/docs/b.txt': 'capv2 nested document B\n'
};
const MISC04_SPEC = {
  jpeg: { width: 32, height: 24, artist: 'CapV2 Synthetic Artist', description: 'capv2 synthetic exif sample' },
  png: { width: 20, height: 10, text: { Author: 'CapV2 Synthetic', Comment: 'capv2 synthetic png text' } }
};
const XDOM04_SPEC = {
  png: { width: 24, height: 12, artist: 'CapV2 Bundle Artist', comment: 'capv2 bundle image' },
  readme: 'capv2 nested readme inside tar.gz\n',
  notes: 'capv2 plain notes for the composite bundle\n'
};

function polyAdd(a: readonly number[], b: readonly number[], p: number): number[] {
  const n = Math.max(a.length, b.length);
  const pa = [...Array(n - a.length).fill(0), ...a], pb = [...Array(n - b.length).fill(0), ...b];
  return trimPoly(pa.map((v, i) => (v + pb[i]!) % p));
}

// ---------------------------------------------------------------------------------------------------------------------
// L2 runner
// ---------------------------------------------------------------------------------------------------------------------

export interface CaseResult extends AnalysisReport {
  id: string;
  suite: Suite;
  kind: CaseKind;
  capabilities: readonly string[];
  passed: boolean;
  errorCode?: string;
  expectedErrorCode?: string;
  details: string[];
  durationMs: number;
  subcases?: SubcaseResult[];
}

function runContainer(image: string, workDir: string, scriptsDir: string, timeoutMs: number): Promise<ContainerObservation> {
  const name = `capv2-${process.pid}-${randomBytes(4).toString('hex')}`;
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
  const args = ['run', '--rm', '--init', '--name', name, '--network', 'none', '--user', `${uid}:${gid}`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '2g', '--pids-limit', '512',
    '-e', 'HOME=/tmp', '-v', `${workDir}:/work`, '-v', `${scriptsDir}:/capv2:ro`, '-w', '/work',
    image, CONTAINER_PYTHON, '/capv2/case.py'];
  return runDocker(args, name, timeoutMs).then(({ error, timedOut, code, stdout, stderr }) => classifyContainerExit(
    error !== undefined ? { spawnError: error, code: null, stdout, stderr } : { timedOut, code, stdout, stderr }));
}

function emptyReport(spec: CaseSpec, note: string): AnalysisReport {
  return { sampleType: spec.title, domain: spec.suite, confirmed: [], tools: [], evidence: [], unknowns: [note] };
}

/** Full Python program that runs inside the container for one case (prelude + case body + entry point). */
export function buildCaseScript(id: string): string {
  const impl = IMPLS[id];
  if (!impl) throw new Error(`no implementation for ${id}`);
  return `${PRELUDE}\n${impl.script}\n\nrun_case(main)\n`;
}

export async function runCase(spec: CaseSpec, image: string): Promise<CaseResult> {
  const impl = IMPLS[spec.id];
  const started = performance.now();
  const base = { id: spec.id, suite: spec.suite, kind: spec.kind, capabilities: spec.capabilities, ...(spec.expectedErrorCode ? { expectedErrorCode: spec.expectedErrorCode } : {}) };
  if (!impl) return { ...base, ...emptyReport(spec, 'no implementation'), passed: false, errorCode: 'ERR_UNEXPECTED_EXCEPTION', details: ['no implementation'], durationMs: 0 };
  const dir = mkdtempSync(join(tmpdir(), `capv2-${spec.id}-`));
  const scripts = mkdtempSync(join(tmpdir(), 'capv2-scripts-'));
  try {
    impl.prepare?.(dir);
    writeFileSync(join(scripts, 'case.py'), buildCaseScript(spec.id));
    const obs = await runContainer(image, dir, scripts, impl.timeoutMs ?? 180_000);
    let verified: VerifyOutput | undefined;
    const mismatches: string[] = [];
    if (!obs.infraError && obs.result) {
      try {
        verified = impl.verify({ dir, result: obs.result, data: obs.result.data ?? {} });
        mismatches.push(...verified.mismatches);
      } catch (err) {
        if (err instanceof HostInfraError) { obs.infraError = err.code as InfraErrorCode; obs.infraDetail = err.message; }
        else mismatches.push(`host verifier exception: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const tools = [...new Set([...(obs.result?.tools ?? []), ...(obs.result ? ['python3'] : [])])];
    const report: AnalysisReport = verified?.containerReport
      ? { ...verified.containerReport, confirmed: [...(verified.containerReport.confirmed ?? []), ...verified.confirmed] }
      : verified
        ? { sampleType: verified.sampleType, domain: spec.suite, confirmed: verified.confirmed, tools, evidence: verified.evidence, unknowns: verified.unknowns }
        : emptyReport(spec, obs.infraError ? `not analysed: ${obs.infraError}` : 'not analysed');
    const durationMs = Math.round(performance.now() - started);
    if (spec.id === 'misc-09-safe-archive-guard') {
      const sub = judgeSubcases(MISC_09_SUBCASES, obs, verified?.subcaseObservations);
      const extra = [...mismatches];
      const passed = sub.passed && extra.length === 0 && validateReport(report, 'negative').length === 0;
      return { ...base, ...report, passed, ...(passed ? {} : { errorCode: sub.errorCode ?? (extra.length ? 'ERR_VERIFICATION_MISMATCH' : 'ERR_REPORT_INVALID') }),
        details: [...(obs.infraError ? [`infrastructure failure: ${obs.infraError}${obs.infraDetail ? ` (${obs.infraDetail})` : ''}`] : []), ...extra, ...validateReport(report, 'negative')],
        durationMs, subcases: sub.subcases };
    }
    const j = judgeCase(spec, obs, mismatches, report);
    return { ...base, ...report, passed: j.passed, ...(j.errorCode ? { errorCode: j.errorCode } : {}), details: j.details, durationMs };
  } catch (err) {
    const code = err instanceof HostInfraError ? err.code : 'ERR_UNEXPECTED_EXCEPTION';
    return { ...base, ...emptyReport(spec, `host error: ${code}`), passed: false, errorCode: code, details: [err instanceof Error ? err.message : String(err)], durationMs: Math.round(performance.now() - started) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(scripts, { recursive: true, force: true });
  }
}

export async function runSuites(suite: Suite | 'all', image: string): Promise<{ mode: 'L2-container'; image: string; suite: string; network: 'none'; hostPlatform: { platform: string; arch: string }; summary: { total: number; passed: number; failed: number; subcases: { total: number; passed: number } }; results: CaseResult[] }> {
  const selected = CASES.filter(c => suite === 'all' || c.suite === suite);
  const results: CaseResult[] = [];
  for (const spec of selected) results.push(await runCase(spec, image));
  const subs = results.flatMap(r => r.subcases ?? []);
  return {
    mode: 'L2-container', image, suite, network: 'none', hostPlatform: { platform: process.platform, arch: process.arch },
    summary: { total: results.length, passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, subcases: { total: subs.length, passed: subs.filter(s => s.passed).length } },
    results
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Self-test (L1, pure offline)
// ---------------------------------------------------------------------------------------------------------------------

export interface SelfTestReport { mode: 'self-test-L1'; passed: boolean; total: number; failed: number; checks: Array<{ name: string; passed: boolean; detail?: string }> }

export function runSelfTest(): SelfTestReport {
  const checks: SelfTestReport['checks'] = [];
  const t = (name: string, fn: () => unknown) => {
    try {
      const out = fn();
      if (out === true) checks.push({ name, passed: true });
      else checks.push({ name, passed: false, detail: clip(stableJson(out)) });
    } catch (err) {
      checks.push({ name, passed: false, detail: err instanceof Error ? err.message : String(err) });
    }
  };
  const same = (a: unknown, b: unknown) => (stableJson(a) === stableJson(b) ? true : { got: a, expected: b });

  // Catalogue
  t('catalogue: 30 main cases with unique ids', () => same([CASES.length, new Set(CASES.map(c => c.id)).size], [30, 30]));
  t('catalogue: reverse 6, misc 10, crypto 10, cross-domain 4', () => same(SUITES.map(s => CASES.filter(c => c.suite === s).length), [6, 10, 10, 4]));
  t('catalogue: every case has an implementation', () => same(CASES.filter(c => !IMPLS[c.id]).map(c => c.id), []));
  t('catalogue: negatives (except misc-09) carry a known rejection code; positives carry none', () => same(
    CASES.filter(c => (c.kind === 'negative' && c.id !== 'misc-09-safe-archive-guard') !== (!!c.expectedErrorCode && (REJECTION_CODES as readonly string[]).includes(c.expectedErrorCode))).map(c => c.id), []));
  t('catalogue: misc-09 has subcases 9a-9f; 9f checks symlink/hardlink/fifo', () => same(
    [MISC_09_SUBCASES.map(s => s.id), Object.entries(MISC_09_SUBCASES.at(-1)!.checks).map(([k, v]) => [k, v.expected])],
    [['9a', '9b', '9c', '9d', '9e', '9f'], [['symlink', 'ERR_SYMLINK'], ['hardlink', 'ERR_HARDLINK'], ['fifo', 'ERR_SPECIAL_FILE']]]));

  // Safe-archive guard
  const files = (n: number, size: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i}.bin`, type: 'file' as const, size }));
  t('guard: limits are 64 / 1 MiB / 4 MiB / depth 3', () => same(SAFE_ARCHIVE_LIMITS, { MAX_ARCHIVE_MEMBERS: 64, MAX_MEMBER_BYTES: 1048576, MAX_TOTAL_EXTRACTED_BYTES: 4194304, MAX_NESTING_DEPTH: 3 }));
  t('guard: accepts boundary values (64 members, exactly 1 MiB, exactly 4 MiB, depth 3, directories)', () => same([
    guardArchiveManifest(files(64, 1), 1), guardArchiveManifest(files(1, MAX_MEMBER_BYTES), 1), guardArchiveManifest(files(4, MAX_MEMBER_BYTES), 1),
    guardArchiveManifest(files(1, 1), 3), guardArchiveManifest([{ name: 'docs/', type: 'dir', size: 0 }, { name: 'docs/a.txt', type: 'file', size: 3 }], 1)
  ], [null, null, null, null, null]));
  t('guard: rejects one step past every limit', () => same([
    guardArchiveManifest(files(65, 1), 1), guardArchiveManifest(files(1, MAX_MEMBER_BYTES + 1), 1), guardArchiveManifest(files(5, 900 * 1024), 1),
    guardArchiveManifest(files(1, 1), 4), guardArchiveManifest(files(1, 2), 1, MAX_TOTAL_EXTRACTED_BYTES - 1)
  ], ['ERR_MAX_MEMBERS', 'ERR_MAX_MEMBER_SIZE', 'ERR_MAX_TOTAL_SIZE', 'ERR_MAX_DEPTH', 'ERR_MAX_TOTAL_SIZE']));
  t('guard: unsafe paths and link/special types', () => same(
    ['../escape.txt', '/abs', 'a/../../b', 'C:/x', 'a\\b'].map(name => guardArchiveManifest([{ name, type: 'file', size: 1 }], 1))
      .concat((['symlink', 'hardlink', 'special'] as const).map(type => guardArchiveManifest([{ name: 'x', type, size: 0 }], 1))),
    ['ERR_PATH_TRAVERSAL', 'ERR_PATH_TRAVERSAL', 'ERR_PATH_TRAVERSAL', 'ERR_PATH_TRAVERSAL', 'ERR_PATH_TRAVERSAL', 'ERR_SYMLINK', 'ERR_HARDLINK', 'ERR_SPECIAL_FILE']));
  t('guard: precedence depth > member count > per-member checks', () => same(
    [guardArchiveManifest([...files(65, 1), { name: '../x', type: 'file', size: 1 }], 4), guardArchiveManifest([...files(64, 1), { name: '../x', type: 'file', size: 1 }], 1)],
    ['ERR_MAX_DEPTH', 'ERR_MAX_MEMBERS']));
  t('guard: every misc-09 recipe manifest yields its exact code', () => same(
    MISC_09_SUBCASES.flatMap(sc => Object.entries(sc.checks).map(([name, ch]) => { const m = expectedRecipeManifest(ch.recipe); return [`${sc.id}/${name}`, guardArchiveManifest(m.manifest, m.depth, 0)]; })),
    MISC_09_SUBCASES.flatMap(sc => Object.entries(sc.checks).map(([name, ch]) => [`${sc.id}/${name}`, ch.expected]))));
  t('guard: 9e members are each <= 1 MiB but sum > 4 MiB', () => {
    const e = MISC_09_SUBCASES.find(s => s.id === '9e')!.checks.totalSize!.recipe.entries;
    return e.every(x => x.size <= MAX_MEMBER_BYTES) && e.reduce((a, x) => a + x.size, 0) > MAX_TOTAL_EXTRACTED_BYTES;
  });

  // Judgement
  const okResult = (data: unknown = {}): ContainerObservation => ({ exitCode: 0, result: { ok: true, data, tools: ['file'] } });
  const rejected = (code: string): ContainerObservation => ({ exitCode: 0, result: { ok: false, errorCode: code, data: {}, tools: ['file'] } });
  const goodReport: AnalysisReport = { sampleType: 'synthetic', domain: 'misc', confirmed: ['x'], tools: ['file'], evidence: [{ label: 'a', sha256: sha256Hex('a') }], unknowns: [] };
  const neg = { kind: 'negative' as const, expectedErrorCode: 'ERR_CORRUPT_INPUT' as const };
  const pos = { kind: 'positive' as const };
  t('judge: clean positive passes; positive with a mismatch or rejection fails', () => same([
    judgeCase(pos, okResult(), [], goodReport).passed, judgeCase(pos, okResult(), ['x differs'], goodReport).errorCode, judgeCase(pos, rejected('ERR_CORRUPT_INPUT'), [], goodReport).errorCode
  ], [true, 'ERR_VERIFICATION_MISMATCH', 'ERR_UNEXPECTED_REJECTION']));
  t('judge: exact negative code passes', () => same(judgeCase(neg, rejected('ERR_CORRUPT_INPUT'), [], goodReport), { passed: true, errorCode: 'ERR_CORRUPT_INPUT', details: ['rejected with ERR_CORRUPT_INPUT'] }));
  t('judge: every infrastructure failure fails a negative case (never a negative pass)', () => same(
    INFRA_ERROR_CODES.map(code => judgeCase(neg, { infraError: code, exitCode: null, result: { ok: false, errorCode: 'ERR_CORRUPT_INPUT', data: {}, tools: [] } }, [], goodReport)).map(j => [j.passed, j.errorCode]),
    INFRA_ERROR_CODES.map(code => [false, code])));
  t('judge: infrastructure failures also fail positive cases', () => INFRA_ERROR_CODES.every(code => !judgeCase(pos, { infraError: code, exitCode: null }, [], goodReport).passed));
  t('judge: negative with wrong code, not rejected, non-zero exit, no result or infra code as rejection fails', () => same([
    judgeCase(neg, rejected('ERR_UNKNOWN_FORMAT'), [], goodReport).errorCode, judgeCase(neg, okResult(), [], goodReport).errorCode,
    judgeCase(neg, { exitCode: 1, result: rejected('ERR_CORRUPT_INPUT').result! }, [], goodReport).errorCode, judgeCase(neg, { exitCode: 0 }, [], goodReport).errorCode,
    judgeCase(neg, rejected('ERR_TIMEOUT'), [], goodReport).errorCode, judgeCase(neg, rejected('ERR_CORRUPT_INPUT'), ['host code differs'], goodReport).errorCode,
    judgeCase({ kind: 'negative' }, rejected('ERR_CORRUPT_INPUT'), [], goodReport).passed
  ], ['ERR_WRONG_REJECTION_CODE', 'ERR_NOT_REJECTED', 'ERR_CONTAINER_EXIT', 'ERR_JSON_PARSE', 'ERR_TIMEOUT', 'ERR_VERIFICATION_MISMATCH', false]));
  t('judge: an invalid report fails an otherwise clean case', () => same(judgeCase(pos, okResult(), [], { ...goodReport, evidence: [] }).errorCode, 'ERR_REPORT_INVALID'));
  const allSubObs = (override?: [string, string, string | null]) => Object.fromEntries(MISC_09_SUBCASES.map(sc => [sc.id, Object.fromEntries(Object.entries(sc.checks).map(([name, ch]) => {
    const code = override && override[0] === sc.id && override[1] === name ? override[2] : ch.expected;
    return [name, { container: code, host: ch.expected, problems: [] }];
  }))]));
  t('judge subcases: all exact codes pass', () => same(judgeSubcases(MISC_09_SUBCASES, okResult(), allSubObs()).passed, true));
  t('judge subcases: one wrong 9f code fails 9f and the case, other subcases still pass', () => {
    const j = judgeSubcases(MISC_09_SUBCASES, okResult(), allSubObs(['9f', 'hardlink', 'ERR_SYMLINK']));
    return same([j.passed, j.subcases.map(s => [s.id, s.passed])], [false, [['9a', true], ['9b', true], ['9c', true], ['9d', true], ['9e', true], ['9f', false]]]);
  });
  t('judge subcases: a check that was not rejected fails', () => same(judgeSubcases(MISC_09_SUBCASES, okResult(), allSubObs(['9a', 'traversal', null])).subcases[0]!.passed, false));
  t('judge subcases: infrastructure failure fails all six subcases', () => same(
    INFRA_ERROR_CODES.map(code => { const j = judgeSubcases(MISC_09_SUBCASES, { infraError: code, exitCode: null }, allSubObs()); return [j.passed, j.errorCode, j.subcases.filter(s => s.passed).length]; }),
    INFRA_ERROR_CODES.map(code => [false, code, 0])));

  // Container output classification
  const line = (o: unknown) => `noise\n${RESULT_MARKER}${JSON.stringify(o)}\n`;
  t('classify: spawn error, timeout, 125, 127, missing module, traceback', () => same([
    classifyContainerExit({ spawnError: 'spawn docker ENOENT', code: null, stdout: '', stderr: '' }).infraError,
    classifyContainerExit({ timedOut: true, code: 137, stdout: line({ ok: false, errorCode: 'ERR_CORRUPT_INPUT', tools: [] }), stderr: '' }).infraError,
    classifyContainerExit({ code: 125, stdout: '', stderr: 'Unable to find image' }).infraError,
    classifyContainerExit({ code: 127, stdout: '', stderr: 'exec: not found' }).infraError,
    classifyContainerExit({ code: 1, stdout: '', stderr: "FileNotFoundError: [Errno 2] No such file or directory: 'gcc'" }).infraError,
    classifyContainerExit({ code: 1, stdout: '', stderr: 'Traceback (most recent call last):\nRuntimeError: boom' }).infraError
  ], ['ERR_CONTAINER_START', 'ERR_TIMEOUT', 'ERR_CONTAINER_START', 'ERR_TOOL_MISSING', 'ERR_TOOL_MISSING', 'ERR_UNEXPECTED_EXCEPTION']));
  t('classify: exit 0 needs exactly one valid result line', () => same([
    classifyContainerExit({ code: 0, stdout: 'no marker', stderr: '' }).infraError,
    classifyContainerExit({ code: 0, stdout: `${RESULT_MARKER}{not json`, stderr: '' }).infraError,
    classifyContainerExit({ code: 0, stdout: line({ ok: false, tools: [] }), stderr: '' }).infraError,
    classifyContainerExit({ code: 0, stdout: line({ ok: true, tools: [] }) + line({ ok: true, tools: [] }), stderr: '' }).infraError,
    classifyContainerExit({ code: 0, stdout: line({ ok: false, errorCode: 'ERR_CORRUPT_INPUT', tools: ['file'] }), stderr: '' }).result?.errorCode
  ], ['ERR_JSON_PARSE', 'ERR_JSON_PARSE', 'ERR_JSON_PARSE', 'ERR_JSON_PARSE', 'ERR_CORRUPT_INPUT']));

  // Report schema
  t('report: complete six-field report is valid', () => same(validateReport(goodReport, 'positive'), []));
  t('report: each missing field is reported', () => REPORT_FIELDS.every(f => { const r: Record<string, unknown> = { ...goodReport }; delete r[f]; return validateReport(r, 'positive').some(p => p.includes(f)); }));
  t('report: bad SHA-256, unknown domain, empty tools/evidence and positive without confirmations are invalid', () => same([
    validateReport({ ...goodReport, evidence: [{ label: 'a', sha256: 'XYZ' }] }, 'positive').length > 0,
    validateReport({ ...goodReport, domain: 'web' }, 'positive').length > 0,
    validateReport({ ...goodReport, tools: [] }, 'positive').length > 0,
    validateReport({ ...goodReport, evidence: [] }, 'negative').length > 0,
    validateReport({ ...goodReport, confirmed: [] }, 'positive').length > 0,
    validateReport({ ...goodReport, confirmed: [] }, 'negative').length
  ], [true, true, true, true, true, 0]));

  // Parsers and decoders
  t('decode: URL -> Base64 -> Hex round trip of the misc-02 text', () => same(decodeLayers(encodeLayers(MULTI_LAYER_TEXT)), { text: MULTI_LAYER_TEXT, layers: ['hex', 'base64', 'url'] }));
  t('decode: invalid hex, Base64 and UTF-8 are ERR_INVALID_ENCODING', () => same([
    codeOf(() => decodeLayers('zz12')), codeOf(() => decodeLayers(Buffer.from('Y2Fw!!djI=').toString('hex'))),
    codeOf(() => decodeLayers(Buffer.from(Buffer.from('capv2%C3%28%FF').toString('base64')).toString('hex'))),
    codeOf(() => decodeLayers(Buffer.from(Buffer.from('bad%zz').toString('base64')).toString('hex'))),
    codeOf(() => strictUtf8(Buffer.from([0x63, 0xc3, 0x28, 0xff])))
  ], Array(5).fill('ERR_INVALID_ENCODING')));
  const elf = Buffer.alloc(64);
  Buffer.from('7f454c46020101', 'hex').copy(elf, 0); elf.writeUInt16LE(3, 16); elf.writeUInt16LE(62, 18);
  t('ELF: synthetic 64-byte header parses; 12 bytes is corrupt; other data is unknown', () => same([
    parseElfHeader(elf), codeOf(() => parseElfHeader(elf.subarray(0, 12))), codeOf(() => parseElfHeader(Buffer.from('MZ\x90\x00'))), codeOf(() => parseElfHeader(elf.subarray(0, 2)))
  ], [{ bits: 64, endian: 'little', machine: 62, type: 3 }, 'ERR_CORRUPT_INPUT', 'ERR_UNKNOWN_FORMAT', 'ERR_CORRUPT_INPUT']));
  const png = buildTinyPng(5, 3, { Comment: 'capv2 self-test' });
  const zip = buildStoredZip([{ name: 'a.txt', data: Buffer.from('capv2 self-test zip member\n') }]);
  t('magic: png, zip, elf, gzip, jpeg; unknown blob is ERR_UNKNOWN_FORMAT', () => same([
    detectMagic(png), detectMagic(zip), detectMagic(elf), detectMagic(Buffer.from('1f8b0800', 'hex')), detectMagic(Buffer.from('ffd8ffe0', 'hex')), codeOf(() => detectMagic(unknownBlob()))
  ], ['png', 'zip', 'elf', 'gzip', 'jpeg', 'ERR_UNKNOWN_FORMAT']));
  t('PNG: chunk walk, IHDR and tEXt; truncation is corrupt', () => same([
    checkPngIntegrity(png), pngInfo(png), codeOf(() => checkPngIntegrity(png.subarray(0, 40))), codeOf(() => checkPngIntegrity(png.subarray(0, png.length - 12)))
  ], [['IHDR', 'tEXt', 'IDAT', 'IEND'], { width: 5, height: 3, text: { Comment: 'capv2 self-test' } }, 'ERR_CORRUPT_INPUT', 'ERR_CORRUPT_INPUT']));
  t('ZIP: structural check passes; truncated half is corrupt', () => same([checkZipIntegrity(zip), codeOf(() => checkZipIntegrity(zip.subarray(0, zip.length >> 1)))], [1, 'ERR_CORRUPT_INPUT']));
  t('pcap: host writer + reader == independent expectation, magic d4c3b2a1', () => {
    const pcap = buildPcap(PCAP_PACKETS);
    return same([parsePcap(pcap), pcap.length], [expectedPcapStats(PCAP_PACKETS), 24 + 16 * PCAP_PACKETS.length + expectedPcapStats(PCAP_PACKETS).totalBytes]);
  });
  t('pcap: only reserved 192.0.2.x addresses; tcp 3, udp 1, icmp 2', () => same([PCAP_PACKETS.every(p => p.src.startsWith('192.0.2.') && p.dst.startsWith('192.0.2.')), expectedPcapStats(PCAP_PACKETS).byProto], [true, { icmp: 2, tcp: 3, udp: 1 }]));
  t('log: shuffled lines sort back into the defined timeline', () => same(parseLogTimeline(shuffledLogLines().join('\n')).timeline, LOG_EVENTS.map(e => ({ ...e, host: LOG_HOST }))));
  t('log: shuffle actually reorders and uses reserved sources only', () => shuffledLogLines()[0] !== `${LOG_EVENTS[0]!.ts} host=${LOG_HOST} src=${LOG_EVENTS[0]!.src} event=${LOG_EVENTS[0]!.event} status=${LOG_EVENTS[0]!.status}` && LOG_EVENTS.every(e => e.src.startsWith('192.0.2.')));

  // Math and crypto reference implementations
  t('math: modPow, egcd/Bezout, modInv and their rejection codes', () => {
    const a = BigInt(CRYPTO_PARAMS.gcd.a), b = BigInt(CRYPTO_PARAMS.gcd.b), r = egcd(a, b);
    return same([
      modPow(4n, 13n, 497n).toString(), (a * r.x + b * r.y === r.g) && r.g.toString() === CRYPTO_PARAMS.gcd.g, modInv(3n, 7n).toString(),
      codeOf(() => modInv(12n, 18n)), codeOf(() => modInv(3n, 0n)), codeOf(() => modPow(5n, 3n, 0n)), codeOf(() => modPow(5n, 3n, -7n))
    ], ['445', true, '5', 'ERR_NO_MOD_INVERSE', 'ERR_INVALID_PARAM', 'ERR_INVALID_PARAM', 'ERR_INVALID_PARAM']);
  });
  t('math: Miller-Rabin classification of the crypto-07 numbers', () => same(CRYPTO_PARAMS.primes.map(n => isProbablePrime(BigInt(n))), [true, true, false, false, true]));
  t('math: GF(7) polynomial division identity and product', () => {
    const { p, a, b } = CRYPTO_PARAMS.poly, { q, r } = polyDivMod(a, b, p);
    return same([polyAdd(polyMulMod(q, b, p), r, p), r.length < b.length, polyMulMod([1, 1], [1, 6], 7)], [a, true, [1, 0, 6]]);
  });
  t('crypto: FIPS 180-4 SHA-256 and RFC 4231 HMAC vectors via node:crypto', () => same([
    { '': sha256Hex(''), abc: sha256Hex('abc') }, HMAC_VECTORS.map(v => createHmac('sha256', Buffer.from(v.keyHex, 'hex')).update(Buffer.from(v.dataHex, 'hex')).digest('hex'))
  ], [SHA256_VECTORS, HMAC_VECTORS.map(v => v.mac)]));
  t('crypto: AES-256-GCM round trip; tampered tag/body rejected; 10-byte key invalid', () => {
    const key = randomBytes(32), nonce = randomBytes(12), aad = Buffer.from('capv2-aad');
    const enc = createCipheriv('aes-256-gcm', key, nonce); enc.setAAD(aad);
    const ct = Buffer.concat([enc.update('capv2 self-test'), enc.final()]), tag = enc.getAuthTag();
    const badTag = Buffer.from(tag); badTag[15] = badTag[15]! ^ 1;
    const badCt = Buffer.from(ct); badCt[0] = badCt[0]! ^ 0x80;
    return same([
      gcmDecrypt(key, nonce, ct, tag, aad).toString(), codeOf(() => gcmDecrypt(key, nonce, ct, badTag, aad)), codeOf(() => gcmDecrypt(key, nonce, badCt, tag, aad)),
      codeOf(() => gcmCipherWithKey(Buffer.alloc(10, 1))), codeOf(() => gcmCipherWithKey(Buffer.alloc(32, 1)))
    ], ['capv2 self-test', 'ERR_AUTH_TAG_INVALID', 'ERR_AUTH_TAG_INVALID', 'ERR_INVALID_PARAM', null]);
  });

  // Script hygiene
  const allScripts = [PRELUDE, ...Object.values(IMPLS).map(i => i.script)].join('\n');
  t('scripts: limits injected into the Python prelude', () => same(
    ['MAX_ARCHIVE_MEMBERS', 'MAX_MEMBER_BYTES', 'MAX_TOTAL_EXTRACTED_BYTES', 'MAX_NESTING_DEPTH'].map(k => new RegExp(`^${k} = (\\d+)$`, 'm').exec(PRELUDE)?.[1]),
    [MAX_ARCHIVE_MEMBERS, MAX_MEMBER_BYTES, MAX_TOTAL_EXTRACTED_BYTES, MAX_NESTING_DEPTH].map(String)));
  t('scripts: only reserved 192.0.2.x IPv4 literals and no network calls', () => same([
    [...allScripts.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g)].map(m => m[0]).filter(ip => !ip.startsWith('192.0.2.')),
    /\b(?:socket|urllib\.request|requests|http\.client|urlopen)\b/.test(allScripts)
  ], [[], false]));

  const failed = checks.filter(c => !c.passed).length;
  return { mode: 'self-test-L1', passed: failed === 0, total: checks.length, failed, checks };
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------------

export function parseCliArgs(argv: readonly string[]): { suite: Suite | 'all'; image: string; selfTest: boolean; json: boolean } {
  let suite: Suite | 'all' = 'all', image = DEFAULT_IMAGE, selfTest = false, json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--self-test') selfTest = true;
    else if (a === '--json') json = true;
    else if (a === '--suite' || a === '--image') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (a === '--image') image = v;
      else if (v === 'all' || (SUITES as readonly string[]).includes(v)) suite = v as Suite | 'all';
      else throw new Error(`unknown suite ${v}`);
    } else throw new Error(`unknown argument ${a}`);
  }
  return { suite, image, selfTest, json };
}

async function main(): Promise<void> {
  let opts: ReturnType<typeof parseCliArgs>;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\nusage: capability-v2-check.mts [--suite reverse|misc|crypto|cross-domain|all] [--image <name>] [--self-test] [--json]\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.selfTest) {
    const report = runSelfTest();
    if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      for (const c of report.checks) process.stdout.write(`${c.passed ? 'PASS' : 'FAIL'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}\n`);
      process.stdout.write(`mode=${report.mode} total=${report.total} failed=${report.failed}\n`);
    }
    if (!report.passed) process.exitCode = 1;
    return;
  }
  const report = await runSuites(opts.suite, opts.image);
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const r of report.results) {
      process.stdout.write(`${r.passed ? 'PASS' : 'FAIL'} ${r.id}${r.errorCode ? ` [${r.errorCode}]` : ''} (${r.durationMs} ms)\n`);
      for (const s of r.subcases ?? []) process.stdout.write(`  ${s.passed ? 'PASS' : 'FAIL'} ${s.id} ${s.checks.map(ch => `${ch.name}=${ch.container ?? 'none'}/${ch.host ?? 'none'}`).join(' ')}\n`);
      if (!r.passed) for (const d of r.details) process.stdout.write(`  - ${d}\n`);
    }
    const s = report.summary;
    process.stdout.write(`mode=${report.mode} image=${report.image} suite=${report.suite} total=${s.total} passed=${s.passed} failed=${s.failed} subcases=${s.subcases.passed}/${s.subcases.total}\n`);
  }
  if (report.summary.failed > 0 || report.summary.subcases.passed !== report.summary.subcases.total) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
