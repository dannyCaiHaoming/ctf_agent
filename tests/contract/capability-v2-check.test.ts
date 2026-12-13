import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCaseScript, CASES, CONTAINER_PYTHON, DEFAULT_IMAGE, expectedRecipeManifest, guardArchiveManifest, INFRA_ERROR_CODES, judgeCase,
  judgeSubcases, MISC_09_SUBCASES, parseCliArgs, REJECTION_CODES, runSelfTest, SAFE_ARCHIVE_LIMITS, validateReport,
  type AnalysisReport, type ContainerObservation
} from '../manual/capability-v2-check.mjs';

// V2-I2 L1 contract for tests/manual/capability-v2-check.mts: catalogue shape, offline self-test, strict judgement and hygiene.
// Nothing here starts a container; the L2 run (`--suite all` against the tool image) is a separate, explicitly authorized step.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(REPO, 'tests', 'manual', 'capability-v2-check.mts');
const SCRIPT_TEXT = readFileSync(SCRIPT_PATH, 'utf8');

/** Reads a `const NAME = [ 'a', 'b' ];` string list out of another test file without importing (and re-registering) it. */
function readStringList(file: string, constName: string): string[] {
  const text = readFileSync(join(REPO, file), 'utf8');
  const m = new RegExp(`const ${constName} = \\[([\\s\\S]*?)\\];`).exec(text);
  if (!m) throw new Error(`${constName} not found in ${file}`);
  return [...m[1]!.matchAll(/'([^']+)'/g)].map(x => x[1]!);
}

const goodReport: AnalysisReport = {
  sampleType: 'synthetic sample', domain: 'misc', confirmed: ['checked'], tools: ['file', 'python3'],
  evidence: [{ label: 'sample.bin', sha256: 'a'.repeat(64) }], unknowns: []
};

describe('capability-v2-check: case catalogue (30 main cases, misc-09 subcases 9a-9f)', () => {
  it('lists exactly 30 main cases: reverse 6, misc 10, crypto 10, cross-domain 4, in the spec order', () => {
    expect(CASES.map(c => c.id)).toEqual([
      'rev-01-c-elf-format', 'rev-02-c-compute-logic', 'rev-03-java-bytecode', 'rev-04-archive-resource', 'rev-05-expected-nonzero-exit', 'rev-06-corrupt-elf-negative',
      'misc-01-mislabeled-format', 'misc-02-multilayer-encoding', 'misc-03-nested-archive', 'misc-04-synthetic-exif-image', 'misc-05-synthetic-log-timeline',
      'misc-06-synthetic-libpcap', 'misc-07-corrupt-archive-image', 'misc-08-invalid-encoding', 'misc-09-safe-archive-guard', 'misc-10-unknown-magic',
      'crypto-01-modexp-dual-engine', 'crypto-02-gcd-bezout', 'crypto-03-modinv-verify', 'crypto-04-nist-sha256-vectors', 'crypto-05-rfc4231-hmac-vectors',
      'crypto-06-aes-gcm-and-rsa-pss', 'crypto-07-sympy-prime-poly', 'crypto-08-no-modinv-negative', 'crypto-09-tampered-gcm-tag-negative', 'crypto-10-invalid-math-param-negative',
      'xdom-01-archive-with-elf', 'xdom-02-encoded-log-timeline', 'xdom-03-compiled-modmath-verify', 'xdom-04-composite-bundle-report'
    ]);
    const bySuite = Object.fromEntries(['reverse', 'misc', 'crypto', 'cross-domain'].map(s => [s, CASES.filter(c => c.suite === s).length]));
    expect(bySuite).toEqual({ reverse: 6, misc: 10, crypto: 10, 'cross-domain': 4 });
  });

  it('negative cases carry their exact rejection codes; positive cases carry none', () => {
    const negatives = Object.fromEntries(CASES.filter(c => c.kind === 'negative').map(c => [c.id, c.expectedErrorCode ?? null]));
    expect(negatives).toEqual({
      'rev-06-corrupt-elf-negative': 'ERR_CORRUPT_INPUT',
      'misc-07-corrupt-archive-image': 'ERR_CORRUPT_INPUT',
      'misc-08-invalid-encoding': 'ERR_INVALID_ENCODING',
      'misc-09-safe-archive-guard': null,
      'misc-10-unknown-magic': 'ERR_UNKNOWN_FORMAT',
      'crypto-08-no-modinv-negative': 'ERR_NO_MOD_INVERSE',
      'crypto-09-tampered-gcm-tag-negative': 'ERR_AUTH_TAG_INVALID',
      'crypto-10-invalid-math-param-negative': 'ERR_INVALID_PARAM'
    });
    for (const c of CASES.filter(x => x.kind === 'positive')) expect(c.expectedErrorCode).toBeUndefined();
    expect(REJECTION_CODES).toHaveLength(14);
  });

  it('misc-09 has six numbered subcases 9a-9f; 9f checks symlink, hardlink and FIFO separately', () => {
    expect(MISC_09_SUBCASES.map(s => [s.id, Object.fromEntries(Object.entries(s.checks).map(([k, v]) => [k, v.expected]))])).toEqual([
      ['9a', { traversal: 'ERR_PATH_TRAVERSAL' }],
      ['9b', { depth: 'ERR_MAX_DEPTH' }],
      ['9c', { members: 'ERR_MAX_MEMBERS' }],
      ['9d', { memberSize: 'ERR_MAX_MEMBER_SIZE' }],
      ['9e', { totalSize: 'ERR_MAX_TOTAL_SIZE' }],
      ['9f', { symlink: 'ERR_SYMLINK', hardlink: 'ERR_HARDLINK', fifo: 'ERR_SPECIAL_FILE' }]
    ]);
    expect(SAFE_ARCHIVE_LIMITS).toEqual({ MAX_ARCHIVE_MEMBERS: 64, MAX_MEMBER_BYTES: 1048576, MAX_TOTAL_EXTRACTED_BYTES: 4194304, MAX_NESTING_DEPTH: 3 });
    // Each subcase recipe, seen by the host guard alone, yields exactly its code.
    for (const sc of MISC_09_SUBCASES) {
      for (const ch of Object.values(sc.checks)) {
        const { manifest, depth } = expectedRecipeManifest(ch.recipe);
        expect(guardArchiveManifest(manifest, depth, 0)).toBe(ch.expected);
      }
    }
    const e = MISC_09_SUBCASES.find(s => s.id === '9e')!.checks.totalSize!.recipe.entries;
    expect(e.every(x => x.size <= SAFE_ARCHIVE_LIMITS.MAX_MEMBER_BYTES)).toBe(true);
    expect(e.reduce((a, x) => a + x.size, 0)).toBeGreaterThan(SAFE_ARCHIVE_LIMITS.MAX_TOTAL_EXTRACTED_BYTES);
  });
});

describe('capability-v2-check: offline self-test (L1) and strict judgement', () => {
  it('runSelfTest passes every check and labels itself self-test-L1 (never L2)', () => {
    const report = runSelfTest();
    expect(report.mode).toBe('self-test-L1');
    expect(report.checks.filter(c => !c.passed)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.failed).toBe(0);
    expect(report.total).toBeGreaterThanOrEqual(40);
    const names = report.checks.map(c => c.name).join('\n');
    for (const topic of ['guard:', 'judge:', 'judge subcases:', 'classify:', 'report:', 'decode:', 'pcap:', 'crypto:']) expect(names).toContain(topic);
  });

  it('infrastructure failures, wrong codes and non-rejections never count as a negative pass', () => {
    const neg = { kind: 'negative' as const, expectedErrorCode: 'ERR_CORRUPT_INPUT' as const };
    const rejected = (code: string): ContainerObservation => ({ exitCode: 0, result: { ok: false, errorCode: code, data: {}, tools: ['file'] } });
    expect(judgeCase(neg, rejected('ERR_CORRUPT_INPUT'), [], goodReport)).toMatchObject({ passed: true, errorCode: 'ERR_CORRUPT_INPUT' });
    for (const code of INFRA_ERROR_CODES) {
      // Even when a stale result with the right code is present, an infrastructure failure is a hard fail.
      expect(judgeCase(neg, { ...rejected('ERR_CORRUPT_INPUT'), infraError: code }, [], goodReport)).toMatchObject({ passed: false, errorCode: code });
      expect(judgeCase(neg, rejected(code), [], goodReport).passed).toBe(false);
    }
    expect(judgeCase(neg, rejected('ERR_UNKNOWN_FORMAT'), [], goodReport)).toMatchObject({ passed: false, errorCode: 'ERR_WRONG_REJECTION_CODE' });
    expect(judgeCase(neg, { exitCode: 0, result: { ok: true, data: {}, tools: [] } }, [], goodReport)).toMatchObject({ passed: false, errorCode: 'ERR_NOT_REJECTED' });
    expect(judgeCase(neg, { exitCode: 3 }, [], goodReport)).toMatchObject({ passed: false, errorCode: 'ERR_CONTAINER_EXIT' });
    expect(judgeCase(neg, { exitCode: 0 }, [], goodReport)).toMatchObject({ passed: false, errorCode: 'ERR_JSON_PARSE' });
    expect(judgeCase(neg, rejected('ERR_CORRUPT_INPUT'), ['host code differs'], goodReport)).toMatchObject({ passed: false, errorCode: 'ERR_VERIFICATION_MISMATCH' });
    expect(judgeCase({ kind: 'positive' }, { exitCode: 0, result: { ok: true, data: {}, tools: ['file'] } }, [], goodReport).passed).toBe(true);
    expect(judgeCase({ kind: 'positive' }, { exitCode: 0, result: { ok: true, data: {}, tools: ['file'] } }, ['mismatch'], goodReport).passed).toBe(false);
  });

  it('misc-09 subcases fail individually on a wrong code and all together on an infrastructure failure', () => {
    const observed = (wrong?: [string, string]) => Object.fromEntries(MISC_09_SUBCASES.map(sc => [sc.id, Object.fromEntries(Object.entries(sc.checks).map(([name, ch]) => [
      name, { container: wrong && wrong[0] === sc.id && wrong[1] === name ? 'ERR_SPECIAL_FILE' : ch.expected, host: ch.expected, problems: [] }
    ]))]));
    const ok: ContainerObservation = { exitCode: 0, result: { ok: true, data: {}, tools: [] } };
    expect(judgeSubcases(MISC_09_SUBCASES, ok, observed()).passed).toBe(true);
    const oneWrong = judgeSubcases(MISC_09_SUBCASES, ok, observed(['9f', 'symlink']));
    expect(oneWrong.passed).toBe(false);
    expect(oneWrong.subcases.map(s => s.passed)).toEqual([true, true, true, true, true, false]);
    for (const code of INFRA_ERROR_CODES) {
      const j = judgeSubcases(MISC_09_SUBCASES, { infraError: code, exitCode: null }, observed());
      expect(j).toMatchObject({ passed: false, errorCode: code });
      expect(j.subcases.every(s => !s.passed)).toBe(true);
    }
  });

  it('validates the six report fields', () => {
    expect(validateReport(goodReport, 'positive')).toEqual([]);
    for (const field of ['sampleType', 'domain', 'confirmed', 'tools', 'evidence', 'unknowns']) {
      const r: Record<string, unknown> = { ...goodReport };
      delete r[field];
      expect(validateReport(r, 'positive').join(' ')).toContain(field);
    }
  });

  it('CLI: defaults to all suites on ctf-tool-image:dev; rejects unknown suites and arguments', () => {
    expect(parseCliArgs([])).toEqual({ suite: 'all', image: DEFAULT_IMAGE, selfTest: false, json: false });
    expect(DEFAULT_IMAGE).toBe('ctf-tool-image:dev');
    expect(parseCliArgs(['--suite', 'cross-domain', '--image', 'x', '--self-test', '--json'])).toEqual({ suite: 'cross-domain', image: 'x', selfTest: true, json: true });
    expect(() => parseCliArgs(['--suite', 'web'])).toThrow(/unknown suite/);
    expect(() => parseCliArgs(['--network'])).toThrow(/unknown argument/);
  });
});

describe('capability-v2-check: isolation and hygiene', () => {
  it('runs containers with --network none and the venv python; every case script has the shared entry point', () => {
    expect(SCRIPT_TEXT).toContain("'--network', 'none'");
    expect(SCRIPT_TEXT).toContain("'--cap-drop', 'ALL'");
    expect(CONTAINER_PYTHON).toBe('/opt/ctf-venv/bin/python3');
    for (const c of CASES) {
      const script = buildCaseScript(c.id);
      expect(script).toMatch(/\ndef main\(\):\n/);
      expect(script.trimEnd().endsWith('run_case(main)')).toBe(true);
      expect(script).not.toMatch(/\b(?:socket|urllib\.request|requests|http\.client|urlopen)\b/);
    }
  });

  it('contains no local challenge name (explicit list from repo-boundaries and method-index tests)', () => {
    const names = [
      ...readStringList('tests/contract/repo-boundaries.test.ts', 'LOCAL_CHALLENGE_NAMES'),
      ...readStringList('tests/contract/method-index-and-prior-skills.test.ts', 'FORBIDDEN_REPO_CHALLENGES')
    ];
    expect(names).toContain('MHGA');
    expect(names.length).toBeGreaterThanOrEqual(10);
    const lower = SCRIPT_TEXT.toLowerCase();
    expect(names.filter(n => lower.includes(n.toLowerCase()))).toEqual([]);
  });

  it('uses only reserved 192.0.2.x addresses, no URLs and no flag-shaped strings', () => {
    const ips = [...SCRIPT_TEXT.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g)].map(m => m[0]);
    expect(ips.length).toBeGreaterThan(0);
    expect(ips.filter(ip => !ip.startsWith('192.0.2.'))).toEqual([]);
    expect(SCRIPT_TEXT).not.toMatch(/\bhttps?:\/\//);
    expect(SCRIPT_TEXT).not.toMatch(/\b(?:flag|ctf)\{/i);
  });
});
