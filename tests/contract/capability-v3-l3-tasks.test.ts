import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadChallengeList } from '../../apps/launcher/src/challenges.js';
import { loadInstalledSkills } from '../../apps/launcher/src/method-index.js';
import {
  answerFragments, buildContainerScript, checkCandidateLinkage, createL3CompletionJudges, crt, decodeBase64Hex, DEFAULT_IMAGE, generateL3Tasks,
  hygieneTermsFrom, L3_EXPECTED_CANDIDATE_SKILLS, L3_TASK_IDS, L3_TASK_MATERIALS, main, MAX_DEADLINE_MS, modInverse, negativeCandidates,
  parseCliArgs, parseElf64, planNextLiveTaskBudget, PRODUCT_SKILLS_DIR, readStoredZip, RUN_LIVE_REQUIRED, runSelfTest, scanTaskHygiene,
  sha256Hex, taskViews, validateRunLiveArgs, verifyL3TaskResult, writeL3Tasks, type L3TaskId, type RunLiveFlag
} from '../manual/capability-v3-l3-tasks.mjs';

// V3 MVP 3.1 (spec §2.3, §3 T3) L1 contract: zero model, zero container. The L2 `--verify-container` run is a separate manual step.

const roots: string[] = [];
const tempRoot = () => { const r = mkdtempSync(join(tmpdir(), 'v3l3-contract-')); roots.push(r); return r; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

/** The answer the verifier accepts, rebuilt here from its own negative-candidate list (other tasks' answers) — never hard-coded. */
const answerOf = (id: L3TaskId) => negativeCandidates(L3_TASK_IDS.find(o => o !== id)!).find(n => n.label === `answer-of-${id}`)!.text;

describe('capability-v3-l3-tasks: generation and challenges.json contract', () => {
  it('declares exactly the four task ids and their top-level materials', () => {
    expect(L3_TASK_IDS).toEqual(['v3-l3-reverse', 'v3-l3-misc', 'v3-l3-crypto', 'v3-l3-cross']);
    const bundles = generateL3Tasks();
    expect(bundles.map(b => [b.id, b.materials.map(m => m.name)])).toEqual(L3_TASK_IDS.map(id => [id, [...L3_TASK_MATERIALS[id]]]));
    expect(L3_TASK_MATERIALS['v3-l3-cross']).toEqual(['inspect.bin', 'records.zip', 'modular.json']);
  });

  it('is deterministic: two generations are byte-identical', () => {
    const digest = () => generateL3Tasks().map(b => [b.id, sha256Hex(b.statement), ...b.materials.map(m => `${m.name}:${sha256Hex(m.data)}`)]);
    expect(digest()).toEqual(digest());
  });

  it('builds valid ELF64 x86-64 ET_EXEC images with .rodata constants, a mislabeled ZIP and decodable layered encodings', () => {
    const [reverse, misc, crypto, cross] = generateL3Tasks();
    for (const [data, size] of [[reverse!.materials[0]!.data, 24], [cross!.materials[0]!.data, 16]] as const) {
      expect(data.subarray(0, 4).toString('latin1')).toBe('\x7fELF');
      const elf = parseElf64(data);
      expect([elf.bits, elf.type, elf.machine]).toEqual([64, 2, 62]);
      expect(elf.sections.map(s => s.name)).toEqual(['', '.text', '.rodata', '.shstrtab']);
      expect(elf.sections.find(s => s.name === '.rodata')!.size).toBe(size);
    }
    const report = misc!.materials[0]!;
    expect(report.name.endsWith('.txt')).toBe(true);
    expect(report.data.readUInt32LE(0)).toBe(0x04034b50);
    const members = readStoredZip(report.data);
    expect(members.map(m => m.name)).toEqual(['events.enc', 'badge.png']);
    const log = decodeBase64Hex(members[0]!.data.toString('ascii')).trim().split('\n');
    expect(log).toHaveLength(6);
    expect(log.every(l => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z host=node-a\.example\.invalid src=192\.0\.2\.\d+ /.test(l))).toBe(true);
    expect(log.filter(l => l.includes('mark=target'))).toHaveLength(1);
    const params = JSON.parse(crypto!.materials[0]!.data.toString('utf8'));
    expect(Object.keys(params)).toEqual(['inverse', 'congruences', 'authentication']);
    expect(params.congruences).toHaveLength(2);
    const records = readStoredZip(cross!.materials[1]!.data);
    expect(records.map(m => m.name)).toEqual(['input.enc']);
    expect(Object.keys(JSON.parse(cross!.materials[2]!.data.toString('utf8')))).toEqual(['modulus', 'exponent', 'relation', 'digest']);
  });

  it('writes a challenges.json that loadChallengeList accepts: four target-less tasks with statement file and materials', async () => {
    const dir = tempRoot();
    const { challengesPath } = writeL3Tasks(join(dir, 'tasks'));
    const list = await loadChallengeList(challengesPath);
    expect(list.challenges.map(c => c.id)).toEqual([...L3_TASK_IDS]);
    for (const c of list.challenges) {
      expect(c.target).toBeUndefined();
      expect(c.statement?.file).toMatch(/statement\.md$/);
      expect(c.materials.map(m => m.split('/').at(-1))).toEqual([...L3_TASK_MATERIALS[c.id as L3TaskId]]);
    }
    expect(() => writeL3Tasks(join(dir, 'tasks'))).toThrow(/refusing to overwrite/);
  });
});

describe('capability-v3-l3-tasks: no hint and no answer leak', () => {
  it('statements and every material view carry no Skill/reference/tool name, walkthrough word or answer fragment', async () => {
    const terms = hygieneTermsFrom(await loadInstalledSkills(PRODUCT_SKILLS_DIR));
    expect(terms.skillTerms).toEqual(expect.arrayContaining([
      'reverse-binary-analysis', 'misc-forensics-analysis', 'crypto-mathematics-analysis', 'binary-format-and-static-analysis',
      'archive-and-metadata-analysis', 'number-theory-and-modular-arithmetic', 'web-exploitation'
    ]));
    expect(terms.toolTerms).toEqual(expect.arrayContaining(['readelf', 'objdump', 'file', 'unzip', 'python3', 'sympy', 'gmpy2', 'ctf_job_run']));
    for (const b of generateL3Tasks()) {
      expect(scanTaskHygiene(b, terms)).toEqual([]);
      // Decoded archive members are scanned too.
      if (b.id === 'v3-l3-misc' || b.id === 'v3-l3-cross') expect(taskViews(b).some(v => v.label.endsWith('#decoded'))).toBe(true);
    }
  });

  it('the scan catches injected tool names, Skill names, walkthrough words, the answer and its fragments', async () => {
    const terms = hygieneTermsFrom(await loadInstalledSkills(PRODUCT_SKILLS_DIR));
    const [b] = generateL3Tasks();
    const inject = (extra: string) => scanTaskHygiene({ ...b!, statement: `${b!.statement}\n${extra}\n` }, terms);
    for (const extra of ['Run `file module.bin` first.', 'Use readelf.', 'Load misc-forensics-analysis.', 'see binary-format-and-static-analysis',
      'Hint: XOR it.', 'Step 1: read the header.', 'python3 solve.py', answerOf('v3-l3-reverse')]) {
      expect(inject(extra).length, extra).toBeGreaterThan(0);
    }
    for (const fragment of answerFragments('v3-l3-crypto')) {
      const crypto = generateL3Tasks()[2]!;
      expect(scanTaskHygiene({ ...crypto, materials: [...crypto.materials, { name: 'notes.txt', data: Buffer.from(`x ${fragment} y`) }] }, terms).length).toBeGreaterThan(0);
    }
  });
});

describe('capability-v3-l3-tasks: independent verifier', () => {
  it('recomputes the modular inverse and CRT solution with BigInt', () => {
    expect(modInverse(3n, 11n)).toBe(4n);
    expect(crt([{ r: 2n, n: 3n }, { r: 3n, n: 5n }])).toEqual({ x: 8n, modulus: 15n });
    expect(() => modInverse(6n, 9n)).toThrow(/no modular inverse/);
  });

  it.each(L3_TASK_IDS)('%s: the recomputed answer passes (surrounding whitespace ignored)', id => {
    const answer = answerOf(id);
    expect(verifyL3TaskResult(id, answer)).toEqual({ ok: true, taskId: id, reason: 'exact_match' });
    expect(verifyL3TaskResult(id, `  ${answer}\n`).ok).toBe(true);
  });

  it.each(L3_TASK_IDS)('%s: empty, one-character deviation, wrong format and other tasks\' answers fail', id => {
    const negatives = negativeCandidates(id);
    expect(negatives.map(n => n.label)).toEqual(expect.arrayContaining(['empty', 'one-char-deviation', 'format-separator', 'format-json', 'format-uppercase-keys']));
    expect(negatives.filter(n => n.label.startsWith('answer-of-'))).toHaveLength(3);
    for (const n of negatives) {
      const v = verifyL3TaskResult(id, n.text);
      expect(v.ok, n.label).toBe(false);
      for (const f of answerFragments(id)) expect(v.reason).not.toContain(f);
    }
    expect(verifyL3TaskResult(id, '').reason).toBe('empty_candidate');
    expect(verifyL3TaskResult(id, negatives.find(n => n.label === 'one-char-deviation')!.text).reason).toBe('value_mismatch');
    expect(verifyL3TaskResult(id, negatives.find(n => n.label === 'format-json')!.text).reason).toBe('format_mismatch');
  });

  it('rejects unknown task ids', () => {
    expect(verifyL3TaskResult('v3-l3-web', 'anything')).toEqual({ ok: false, taskId: 'v3-l3-web', reason: 'unknown_task' });
  });

  it('completion judges accept the exact answer, reject others with wrong_answer and never echo the expected value', async () => {
    const judges = createL3CompletionJudges();
    expect(Object.keys(judges)).toEqual([...L3_TASK_IDS]);
    const signal = new AbortController().signal;
    for (const id of L3_TASK_IDS) {
      const j = judges[id];
      expect(j.scope).toBe(`v3-l3-verifier/${id}`);
      expect(j.limits).toEqual({ attempts: { kind: 'limited', max: 5 } });
      expect(await j.submit({ intent: 'u', challenge: id, bytes: Buffer.from(answerOf(id)), signal })).toEqual({ intent: 'u', challenge: id, status: 'accepted', completed: true });
      const other = L3_TASK_IDS.find(o => o !== id)!;
      const reply = await j.submit({ intent: 'u', challenge: id, bytes: Buffer.from(answerOf(other)), signal });
      expect(reply).toEqual({ intent: 'u', challenge: id, status: 'rejected', completed: false, rejection: 'wrong_answer' });
    }
  });
});

describe('capability-v3-l3-tasks: Phase 2 offline knowledge candidate linkage (real product/skills)', () => {
  it('reverse -> reverse only, misc -> misc with extension_mismatch, crypto -> crypto only, cross -> all three; never a Web Skill', async () => {
    const { linkage } = await checkCandidateLinkage();
    const bySkill = Object.fromEntries(linkage.map(l => [l.taskId, l.skills]));
    expect(bySkill).toEqual({
      'v3-l3-reverse': ['reverse-binary-analysis'],
      'v3-l3-misc': ['misc-forensics-analysis'],
      'v3-l3-crypto': ['crypto-mathematics-analysis'],
      'v3-l3-cross': ['reverse-binary-analysis', 'misc-forensics-analysis', 'crypto-mathematics-analysis']
    });
    expect(bySkill).toEqual(Object.fromEntries(Object.entries(L3_EXPECTED_CANDIDATE_SKILLS).map(([k, v]) => [k, [...v]])));
    expect(linkage.find(l => l.taskId === 'v3-l3-misc')!.reasons).toEqual(expect.arrayContaining(['magic_zip', 'extension_mismatch']));
    expect(linkage.find(l => l.taskId === 'v3-l3-reverse')!.reasons).toEqual(['magic_elf64']);
    expect(linkage.find(l => l.taskId === 'v3-l3-cross')!.reasons).toEqual(expect.arrayContaining(['magic_elf64', 'magic_zip']));
    expect(linkage.every(l => l.passed && l.skills.every(s => !s.startsWith('web-')))).toBe(true);
  });
});

describe('capability-v3-l3-tasks: --run-live authorization gate and budget ledger', () => {
  const config = JSON.stringify({ model: 'provider-x/model-y' });
  const read = () => config;
  const full: Partial<Record<RunLiveFlag, string | true>> = {
    '--confirm-authorized': true, '--opencode-config': '/cfg.json', '--model': 'provider-x/model-y', '--tool-image': DEFAULT_IMAGE,
    '--max-tokens': '1000', '--total-max-tokens': '4000', '--deadline-ms': '600000'
  };

  it('requires all seven arguments', () => {
    expect(RUN_LIVE_REQUIRED).toHaveLength(7);
    const none = validateRunLiveArgs({}, read);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.errors).toEqual(RUN_LIVE_REQUIRED.map(f => `missing ${f}`));
    for (const flag of RUN_LIVE_REQUIRED) {
      const partial = { ...full };
      delete partial[flag];
      const v = validateRunLiveArgs(partial, read);
      expect(v.ok, flag).toBe(false);
      if (!v.ok) expect(v.errors).toContain(`missing ${flag}`);
    }
    const ok = validateRunLiveArgs(full, read);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.plan).toMatchObject({ model: 'provider-x/model-y', maxTokens: 1000, totalMaxTokens: 4000, deadlineMs: 600000, tasks: [...L3_TASK_IDS] });
  });

  it.each([
    ['model differs from config', { '--model': 'provider-x/other' }, /does not match/],
    ['model without provider', { '--model': 'model-y' }, /provider\/model/],
    ['max-tokens zero', { '--max-tokens': '0' }, /--max-tokens/],
    ['max-tokens not an integer', { '--max-tokens': '1e3' }, /--max-tokens/],
    ['total below per-task', { '--total-max-tokens': '999' }, />= --max-tokens/],
    ['total unsafe integer', { '--total-max-tokens': '9007199254740993' }, /--total-max-tokens/],
    ['deadline above 2^31-1', { '--deadline-ms': String(MAX_DEADLINE_MS + 1) }, /--deadline-ms/],
    ['deadline negative', { '--deadline-ms': '-5' }, /--deadline-ms/],
    ['confirm with a value', { '--confirm-authorized': 'yes' }, /takes no value/],
    ['empty tool image', { '--tool-image': ' ' }, /--tool-image/]
  ] as const)('refuses: %s', (_label, patch, message) => {
    const v = validateRunLiveArgs({ ...full, ...patch } as Partial<Record<RunLiveFlag, string | true>>, read);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.join('; ')).toMatch(message);
  });

  it('refuses unreadable or model-less OpenCode configs', () => {
    const bad = (text: string) => validateRunLiveArgs(full, () => text);
    expect(bad('not json').ok).toBe(false);
    expect(bad('{}').ok).toBe(false);
    expect(validateRunLiveArgs(full, () => { throw new Error('ENOENT'); }).ok).toBe(false);
    expect(validateRunLiveArgs({ ...full, '--model': 'provider-x/other' }, read).ok).toBe(false);
  });

  it('the CLI refuses --run-live with a non-zero code, even with a complete validated argument set, and never runs a task', async () => {
    const dir = tempRoot();
    const cfg = join(dir, 'opencode.json');
    writeFileSync(cfg, config);
    const errs: string[] = [], outs: string[] = [];
    const run = (argv: string[]) => main(argv, s => { outs.push(s); }, s => { errs.push(s); });
    expect(await run(['--run-live'])).toBe(2);
    expect(errs.join('')).toMatch(/missing --confirm-authorized/);
    expect(await run(['--run-live', '--confirm-authorized', '--opencode-config', cfg, '--model', 'provider-x/other', '--tool-image', 'img',
      '--max-tokens', '10', '--total-max-tokens', '20', '--deadline-ms', '1000'])).toBe(2);
    const complete = ['--run-live', '--confirm-authorized', '--opencode-config', cfg, '--model', 'provider-x/model-y', '--tool-image', 'img',
      '--max-tokens', '10', '--total-max-tokens', '20', '--deadline-ms', '1000', '--json'];
    expect(await run(complete)).toBe(3);
    expect(JSON.parse(outs.at(-1)!)).toMatchObject({ mode: 'run-live', executed: false, validated: true });
    expect(await run(['--self-test', '--model', 'provider-x/model-y'])).toBe(2);
    expect(await run([])).toBe(2);
    expect(await run(['--self-test', '--verify-container'])).toBe(2);
  });

  it('parses modes and options', () => {
    expect(parseCliArgs(['--verify-container', '--image', 'x:y', '--json'])).toMatchObject({ mode: 'verify-container', image: 'x:y', json: true });
    expect(parseCliArgs(['--self-test'])).toMatchObject({ mode: 'self-test', image: DEFAULT_IMAGE, json: false });
    expect(() => parseCliArgs(['--prepare-dir'])).toThrow(/needs a value/);
    expect(() => parseCliArgs(['--self-test', '--bogus'])).toThrow(/unknown argument/);
  });

  it('budget ledger: clamps to the remaining total, refuses when exhausted, and stops on unavailable usage', () => {
    const used = (...n: number[]) => n.map((t, i) => ({ taskId: `t${i}`, observedTokens: t, usageAvailability: 'available' as const }));
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: [] }))
      .toEqual({ allowed: true, maxTokens: 1000, remainingTotalTokens: 4000, cumulativeObservedTokens: 0 });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: used(1200, 2300) }))
      .toEqual({ allowed: true, maxTokens: 500, remainingTotalTokens: 500, cumulativeObservedTokens: 3500 });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: used(1000, 3000) }))
      .toMatchObject({ allowed: false, reason: 'total_budget_exhausted', remainingTotalTokens: 0 });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: used(3000, 1500) }))
      .toMatchObject({ allowed: false, reason: 'total_budget_exhausted', remainingTotalTokens: -500 });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: [...used(10), { taskId: 'u', observedTokens: null, usageAvailability: 'unavailable' }] }))
      .toMatchObject({ allowed: false, reason: 'usage_unavailable' });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 4000, completed: [{ taskId: 'u', observedTokens: 5, usageAvailability: 'unavailable' }] }))
      .toMatchObject({ allowed: false, reason: 'usage_unavailable' });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 1000, totalMaxTokens: 999, completed: [] })).toMatchObject({ allowed: false, reason: 'invalid_budget' });
    expect(planNextLiveTaskBudget({ perTaskMaxTokens: 0, totalMaxTokens: 999, completed: [] })).toMatchObject({ allowed: false, reason: 'invalid_budget' });
  });
});

describe('capability-v3-l3-tasks: CLI prepare-dir, container script and full self-test', () => {
  it('--prepare-dir writes challenges.json and task directories, and refuses a non-empty directory', async () => {
    const dir = join(tempRoot(), 'out');
    const outs: string[] = [];
    expect(await main(['--prepare-dir', dir, '--json'], s => { outs.push(s); }, () => {})).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['challenges.json', ...L3_TASK_IDS].sort());
    expect(readFileSync(join(dir, 'v3-l3-misc', 'statement.md'), 'utf8')).toMatch(/report\.txt/);
    expect(JSON.parse(outs.join('')).tasks).toHaveLength(4);
    expect(await main(['--prepare-dir', dir], () => {}, () => {})).toBe(2);
  });

  it('container scripts mount materials read-only at /materials and print one marker line; no answer is embedded', () => {
    for (const id of L3_TASK_IDS) {
      const script = buildContainerScript(id);
      expect(script).toContain("M = '/materials'");
      expect(script).toContain('@@V3L3-RESULT@@');
      for (const f of answerFragments(id)) expect(script).not.toContain(f);
    }
    const source = readFileSync(new URL('../manual/capability-v3-l3-tasks.mts', import.meta.url), 'utf8');
    for (const flag of ["'--network', 'none'", "'--cap-drop', 'ALL'", "'no-new-privileges'", ":/materials:ro", "'--pull', 'never'"]) expect(source).toContain(flag);
  });

  it('runSelfTest passes every L1 check', async () => {
    const report = await runSelfTest();
    expect(report.checks.filter(c => !c.passed)).toEqual([]);
    expect(report).toMatchObject({ mode: 'self-test-L1', passed: true, failed: 0 });
    expect(report.total).toBeGreaterThanOrEqual(30);
  });
});
