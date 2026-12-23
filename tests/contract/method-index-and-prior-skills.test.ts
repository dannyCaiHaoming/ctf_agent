import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import {
  COMPACT_HEAD_CHARS, formatCompactMethodIndexLine, formatMethodIndex, formatMethodIndexLine, KNOWN_SKILL_CATEGORIES, loadInstalledSkills,
  MAX_SKILL_REFERENCES, METHOD_INDEX_MAX_BYTES, PRIOR_SKILL_NOTE, SKILL_REFERENCES_MAX_BYTES, skillCategory, type InstalledSkill
} from '../../apps/launcher/src/method-index.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import {
  copyRealSkillsTo, createMethodIndexFixture, createSolverRefsFixture, lastPresentedDetail, nativeSkillLoad, presentContext, PRODUCT_DIR, recordDispatchText, REPO_ROOT, writeSkill
} from './helpers/skill-fixtures.js';
import { prepareContext as prepare, parseResult as parseBody } from './helpers/control-service-harness.js';
import { internalsOf } from './helpers/control-service-internals.js';


const BLOCKED_OAST_HOSTS = [
  'oast.pro', 'oast.live', 'oast.site', 'oast.online', 'oast.fun', 'oast.me',
  'interact.sh', 'interactsh.com', 'burpcollaborator.net', 'dnslog.cn', 'ceye.io',
  'requestbin.com', 'webhook.site', 'pipedream.net'
];
const FORBIDDEN_REPO_CHALLENGES = [
  'EspressoCoffee', 'Bad_Traveling', 'ac5a1bc0', 'ezoj', 'throwback',
  'RustAction', '8a6ac7ff', 'easyCAS', 'mfw', 'seizurecipher'
];

const REVERSE_REFS = ['binary-format-and-static-analysis', 'bytecode-and-firmware-unpacking', 'cross-arch-dynamic-observation'];
const REVERSE_REFS_TOTAL_MAX_BYTES = 22 * 1024;
const MISC_REFS = ['archive-and-metadata-analysis', 'file-format-and-encoding', 'offline-log-and-pcap-analysis'];
const CRYPTO_REFS = ['cryptographic-primitives', 'mathematical-computation-and-validation', 'number-theory-and-modular-arithmetic'];
/** Non-Web domain Skills sharing one reference contract: frontmatter category, exactly 3 named refs, 3,072–8,192 B each, <= 22 KiB total. */
const NON_WEB_SKILLS = [
  { name: 'reverse-binary-analysis', category: 'reverse', refs: REVERSE_REFS },
  { name: 'misc-forensics-analysis', category: 'misc', refs: MISC_REFS },
  { name: 'crypto-mathematics-analysis', category: 'crypto', refs: CRYPTO_REFS }
] as const;
const NON_WEB_REFS_TOTAL_MAX_BYTES = REVERSE_REFS_TOTAL_MAX_BYTES;
/** V18 WP-P3: recon-investigation routes to the clue map plus two generic method cards (exact, sorted). */
const RECON_REFS = ['clue-map', 'discriminating-experiments-and-negative-claims', 'quota-and-channel-strategy'];
const RECON_METHOD_CARDS: Record<string, string> = {
  'discriminating-experiments-and-negative-claims': '多個解釋並存、要寫否定結論，或結論依賴未驗證前提時，設計判別實驗並界定否定範圍',
  'quota-and-channel-strategy': '工作配額偏緊、渠道受限，或要判斷是否還有可用觀察渠道與帶外結果時，規劃配額與渠道使用順序'
};
const SESSION_REFS = ['input-to-observable-effect', 'source-version-and-behavior-comparison'];
/** V18 WP-P3: pre-change size of source-version-and-behavior-comparison.md and the allowed generic increment. */
const SOURCE_VERSION_BASE_BYTES = 8070;
const SOURCE_VERSION_MAX_INCREMENT_BYTES = 1500;
/** V16-3 triage-router cap for every product SKILL.md (UTF-8 bytes, frontmatter included). */
const SKILL_ENTRY_MAX_BYTES = 2500;
/** V16-3 shared cap for every product reference file; stricter group caps still apply. */
const REFERENCE_MAX_BYTES = 10240;
const EXPECTED_SKILLS = [
  'crypto-mathematics-analysis',
  'misc-forensics-analysis',
  'python-runtime-diagnosis',
  'recon-investigation',
  'reverse-binary-analysis',
  'web-cve-playbook',
  'web-exploitation',
  'web-session-diagnosis'
];

// Per-case cleanup registry (V17 §4): temp dirs, stores and services of one case never outlive it.
const cleanup = useTempCleanup();
const makeTempDir = (prefix: string) => cleanup.tempDir(prefix);
const makeFixture = (opts?: { context?: Partial<ContextSettings> }) => createMethodIndexFixture(cleanup, opts);




describe('Suite A: loadInstalledSkills and method_index formatting', () => {
  it('returns empty for missing or empty skillRoot and skips symlinks or invalid directories', async () => {
    const missing = join(makeTempDir('missing-root-'), 'absent');
    await expect(loadInstalledSkills(missing)).resolves.toEqual([]);

    const root = makeTempDir('mixed-skills-');
    mkdirSync(join(root, 'not-a-skill'), { recursive: true });
    mkdirSync(join(root, 'wrong-name'), { recursive: true });
    writeFileSync(join(root, 'wrong-name', 'SKILL.md'), '---\nname: other\ndescription: mismatch\n---\nbody\n');
    mkdirSync(join(root, 'valid-skill', 'references'), { recursive: true });
    writeFileSync(join(root, 'valid-skill', 'SKILL.md'), '---\nname: valid-skill\ndescription: First sentence here. Second sentence omitted.\n---\nbody\n');
    writeFileSync(join(root, 'valid-skill', 'references', 'b-ref.md'), '# B\n');
    writeFileSync(join(root, 'valid-skill', 'references', 'a-ref.md'), '---\ndescription: 用於注入疑點時\n---\n# A\n');
    writeFileSync(join(root, 'valid-skill', 'references', 'ignored.txt'), 'nope');
    const outsideFile = join(root, 'outside.md');
    writeFileSync(outsideFile, '# secret\n');
    symlinkSync(outsideFile, join(root, 'valid-skill', 'references', 'sym.md'));
    mkdirSync(join(root, 'sym-skill'), { recursive: true });
    symlinkSync(join(root, 'valid-skill', 'SKILL.md'), join(root, 'sym-skill', 'SKILL.md'));

    const loaded = await loadInstalledSkills(root);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      name: 'valid-skill',
      references: ['a-ref', 'b-ref'],
      referenceNotes: { 'a-ref': '用於注入疑點時' },
      line: 'valid-skill — First sentence here. [refs: a-ref — 用於注入疑點時; b-ref]'
    });
  });

  it('loads real product skills via collectLayer within the method_index byte cap', async () => {
    const root = makeTempDir('real-skills-');
    const skillRoot = join(root, 'skills');
    await copyRealSkillsTo(skillRoot);

    const installed = await loadInstalledSkills(skillRoot);
    expect(installed.map(s => s.name)).toEqual(EXPECTED_SKILLS);
    const recon = installed.find(s => s.name === 'recon-investigation')!;
    expect(recon.references).toEqual(RECON_REFS);
    expect(Object.keys(recon.referenceNotes).sort()).toEqual(RECON_REFS);
    for (const [ref, note] of Object.entries(RECON_METHOD_CARDS)) {
      expect(recon.referenceNotes[ref]).toBe(note);
      expect(recon.line).toContain(`${ref} — ${note}`);
    }
    expect(installed.find(s => s.name === 'web-cve-playbook')!.references).toEqual([
      'cve-http-proxy-auth',
      'cve-java-jvm',
      'cve-js-node',
      'cve-python-php'
    ]);
    expect(installed.find(s => s.name === 'web-exploitation')!.references).toEqual([
      'auth-jwt-and-access',
      'build-config-and-supply-chain',
      'deserialization-and-chains',
      'file-upload-and-path',
      'injection-sql-nosql-cmd',
      'node-and-client-side',
      'ssrf-and-http-parsing',
      'template-and-expression',
      'xxe-and-xml-parsers'
    ]);
    const reverse = installed.find(s => s.name === 'reverse-binary-analysis')!;
    expect(reverse.category).toBe('reverse');
    expect(reverse.references).toEqual(REVERSE_REFS);
    expect(Object.keys(reverse.referenceNotes).sort()).toEqual(REVERSE_REFS);
    for (const ref of REVERSE_REFS) expect(reverse.line).toContain(`${ref} — ${reverse.referenceNotes[ref]}`);
    for (const { name, category, refs } of NON_WEB_SKILLS) {
      const skill = installed.find(s => s.name === name)!;
      expect(skill.category).toBe(category);
      expect(skill.references).toEqual([...refs]);
      expect(Object.keys(skill.referenceNotes).sort()).toEqual([...refs]);
      for (const ref of refs) expect(skill.line).toContain(`${ref} — ${skill.referenceNotes[ref]}`);
    }
    for (const skill of installed) {
      expect(skill.references.length).toBeLessThanOrEqual(MAX_SKILL_REFERENCES);
    }

    // 方案 B: every product reference carries an authored one-line usage note that reaches the model via method_index.
    const web = installed.find(s => s.name === 'web-exploitation')!;
    expect(Object.keys(web.referenceNotes).sort()).toEqual(web.references.slice().sort());
    expect(web.line).toContain('deserialization-and-chains — 被驗證器拒絕時：反組譯執行檢查的類（拋例外層≠檢查層）');
    expect(web.line).toContain('[refs: ');
    for (const skill of installed) {
      expect(Object.keys(skill.referenceNotes).length).toBe(skill.references.length);
      for (const note of Object.values(skill.referenceNotes)) expect(note.length).toBeGreaterThan(4);
    }

    const serialized = JSON.stringify(installed.map(s => s.line));
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    expect(serialized.length).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
  });
});

describe('Suite B: method_index role coverage, delta dedup, compaction and config switch', () => {
  it('injects method_index on full and compacting for recon, domain-solver, coordinator and reference; omits on delta and excluded roles', async () => {
    const { skillRoot, service, store } = makeFixture();
    await copyRealSkillsTo(skillRoot);
    const expectedLines = (await loadInstalledSkills(skillRoot)).map(s => s.line);

    // 1. recon: full -> delta -> compacting
    const reconFull = await prepare(service, 'recon-1', { messageID: 'rm1', placement: 'chat.message' });
    expect(parseBody(reconFull)).toMatchObject({ mode: 'full', method_index: expectedLines });
    await service.handle('recon-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'rm1',
      contextDeliveries: [{ version: reconFull.version, placement: 'chat.message', messageID: 'rm1' }]
    });
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'recon-1').at(-1)!.detail).toMatchObject({
      method_index_count: 8
    });

    store.note({ run: 'A', challenge: 'X', session: 'recon-1', role: 'recon', call: 'f2', message: 'm2' }, { slot: 'facts', text: 'second fact' }, () => true);
    const reconDelta = parseBody(await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'rc1', visibleVersion: reconFull.version }));
    expect(reconDelta.mode).toBe('delta');
    expect(reconDelta.method_index).toBeUndefined();

    const reconCompact = parseBody(await prepare(service, 'recon-1', { placement: 'compacting' }));
    expect(reconCompact).toMatchObject({ mode: 'full', method_index: expectedLines });

    // 2. domain-solver: full -> delta -> compacting
    const solverFull = await prepare(service, 'solver-1', { messageID: 'sm1', placement: 'chat.message' });
    expect(parseBody(solverFull)).toMatchObject({ mode: 'full', method_index: expectedLines });
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'f3', message: 'm3' }, { slot: 'facts', text: 'third fact' }, () => true);
    const solverDelta = parseBody(await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'sc1', visibleVersion: solverFull.version }));
    expect(solverDelta.mode).toBe('delta');
    expect(solverDelta.method_index).toBeUndefined();
    const solverCompact = parseBody(await prepare(service, 'solver-1', { placement: 'compacting' }));
    expect(solverCompact).toMatchObject({ mode: 'full', method_index: expectedLines });

    // 3. coordinator: full -> delta -> compacting
    const coordFull = await prepare(service, 'root', { messageID: 'cm1', placement: 'chat.message' });
    expect(parseBody(coordFull)).toMatchObject({ mode: 'full', method_index: expectedLines });
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'q1', message: 'm4' }, { slot: 'questions', text: 'open question' }, () => true);
    const coordDelta = parseBody(await prepare(service, 'root', { placement: 'tool.execute.after', callID: 'cc1', visibleVersion: coordFull.version }));
    expect(coordDelta.mode).toBe('delta');
    expect(coordDelta.method_index).toBeUndefined();
    const coordCompact = parseBody(await prepare(service, 'root', { placement: 'compacting' }));
    expect(coordCompact).toMatchObject({ mode: 'full', method_index: expectedLines });
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'root').at(-1)!.detail).toMatchObject({
      delivery: 'compaction_context',
      method_index_count: 8
    });

    // 4. reference: full -> unchanged on same visibleVersion -> compacting
    const refFull = await prepare(service, 'ref-1', { messageID: 'rf1', placement: 'chat.message' });
    expect(parseBody(refFull)).toMatchObject({ mode: 'full', method_index: expectedLines });
    await expect(prepare(service, 'ref-1', { placement: 'tool.execute.after', callID: 'rfc1', visibleVersion: refFull.version })).resolves.toEqual({
      version: refFull.version, unchanged: true
    });
    const refCompact = parseBody(await prepare(service, 'ref-1', { placement: 'compacting' }));
    expect(refCompact).toMatchObject({ mode: 'full', method_index: expectedLines });
    await service.handle('ref-1', 'model.call', {
      agent: 'reference', provider: 'stub', model: 'scripted', messageID: 'rf1',
      contextDeliveries: [{ version: refFull.version, placement: 'chat.message', messageID: 'rf1' }]
    });
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'ref-1').at(-1)!.detail).toMatchObject({
      method_index_count: 8
    });

    // 5. Excluded roles never receive method_index
    const engFull = parseBody(await prepare(service, 'engineer-1', { messageID: 'em1', placement: 'chat.message' }));
    expect(engFull.method_index).toBeUndefined();
    // Role-review design §2.2 (C2): the Recovery Critic's first full workbook view carries the same method_index as the Coordinator, and no delta repeats it.
    const criticFullProjection = await prepare(service, 'critic-1', { messageID: 'crm1', placement: 'chat.message' });
    const criticFull = parseBody(criticFullProjection);
    expect(criticFull).toMatchObject({ mode: 'full', method_index: expectedLines });
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'q-critic', message: 'm-critic' }, { slot: 'questions', text: 'critic delta question' }, () => true);
    const criticDelta = parseBody(await prepare(service, 'critic-1', { placement: 'tool.execute.after', callID: 'crc1', visibleVersion: criticFullProjection.version }));
    expect(criticDelta.mode).toBe('delta');
    expect(criticDelta.method_index).toBeUndefined();
    expect(parseBody(await prepare(service, 'critic-1', { placement: 'compacting' }))).toMatchObject({ mode: 'full', method_index: expectedLines });
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'critic-1').at(-1)!.detail).toMatchObject({ delivery: 'compaction_context', method_index_count: 8 });
    await expect(prepare(service, 'verifier-1', { messageID: 'vm1', placement: 'chat.message' })).resolves.toEqual({});
    await expect(prepare(service, 'intake-1', { messageID: 'im1', placement: 'chat.message' })).resolves.toEqual({});
    await expect(prepare(service, 'strategy-1', { messageID: 'stm1', placement: 'chat.message' })).resolves.toEqual({});
  });

  it('omits method_index when context.methodIndex is false and keeps coordinator active when workbook is false', async () => {
    const fOff = makeFixture({ context: { methodIndex: false } });
    await copyRealSkillsTo(fOff.skillRoot);
    expect(parseBody(await prepare(fOff.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' })).method_index).toBeUndefined();
    expect(parseBody(await prepare(fOff.service, 'solver-1', { messageID: 'm2', placement: 'chat.message' })).method_index).toBeUndefined();
    expect(parseBody(await prepare(fOff.service, 'root', { messageID: 'm3', placement: 'chat.message' })).method_index).toBeUndefined();
    await expect(prepare(fOff.service, 'ref-1', { messageID: 'm4', placement: 'chat.message' })).resolves.toEqual({});

    const fNoWb = makeFixture({ context: { workbook: false, methodIndex: true } });
    await copyRealSkillsTo(fNoWb.skillRoot);
    const coord = parseBody(await prepare(fNoWb.service, 'root', { messageID: 'm5', placement: 'chat.message' }));
    expect(coord.method_index).toHaveLength(8);
    await expect(prepare(fNoWb.service, 'critic-1', { messageID: 'm6', placement: 'chat.message' })).resolves.toEqual({});
  });
});

describe('Suite C: prior_skills tracking, deduplication and negative boundaries', () => {
  it('delivers prior_skills on initial full for same (challenge, role) across both event paths and deduplicates cleanly', async () => {
    const { skillRoot, service } = makeFixture();
    await copyRealSkillsTo(skillRoot);
    const weSha = createHash('sha256').update(readFileSync(join(skillRoot, 'web-exploitation', 'SKILL.md'))).digest('hex').slice(0, 12);
    const wsSha = createHash('sha256').update(readFileSync(join(skillRoot, 'web-session-diagnosis', 'SKILL.md'))).digest('hex').slice(0, 12);

    // Path 1: tool.before + tool.after + duplicate process.event on recon-1
    await service.handle('recon-1', 'tool.before', { tool: 'skill', callID: 'sk1', args: { name: 'web-exploitation' } });
    await service.handle('recon-1', 'tool.after', { tool: 'skill', callID: 'sk1', metadata: {}, output: 'loaded' });
    await service.handle('recon-1', 'process.event', {
      part: { type: 'tool', sessionID: 'recon-1', messageID: 'm1', callID: 'sk1', tool: 'skill', state: { status: 'completed', input: { name: 'web-exploitation' }, output: 'loaded' } }
    });
    // Path 2: process.event only on recon-1
    await service.handle('recon-1', 'process.event', {
      part: { type: 'tool', sessionID: 'recon-1', messageID: 'm2', callID: 'sk2', tool: 'skill', state: { status: 'completed', input: { name: 'web-session-diagnosis' }, output: 'loaded' } }
    });

    const recon2Full = await prepare(service, 'recon-2', { messageID: 'r2-m1', placement: 'chat.message' });
    const payload = parseBody(recon2Full);
    expect(payload.prior_skills).toEqual({
      note: PRIOR_SKILL_NOTE,
      records: [
        { name: 'web-exploitation', version: `sha256:${weSha}`, source: 'product' },
        { name: 'web-session-diagnosis', version: `sha256:${wsSha}`, source: 'product' }
      ]
    });
    await service.handle('recon-2', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'r2-m1',
      contextDeliveries: [{ version: recon2Full.version, placement: 'chat.message', messageID: 'r2-m1' }]
    });
    expect(service.audit.filter(a => a.op === 'context.presented' && a.sessionID === 'recon-2').at(-1)!.detail).toMatchObject({
      prior_skills_names: ['web-exploitation', 'web-session-diagnosis']
    });

    // Also verify reference role when bound to challenge X receives prior_skills for (X, reference).
    await service.handle('ref-x1', 'process.event', {
      part: { type: 'tool', sessionID: 'ref-x1', messageID: 'rxm1', callID: 'rxsk1', tool: 'skill', state: { status: 'completed', input: { name: 'web-exploitation' }, output: 'loaded' } }
    });
    const ref2Full = parseBody(await prepare(service, 'ref-x2', { messageID: 'rxm2', placement: 'chat.message' }));
    expect(ref2Full.prior_skills).toEqual({
      note: PRIOR_SKILL_NOTE,
      records: [{ name: 'web-exploitation', version: `sha256:${weSha}`, source: 'product' }]
    });
  });

  it('omits prior_skills across all 6 negative cases', async () => {
    const { skillRoot, service, bindRole } = makeFixture();
    await copyRealSkillsTo(skillRoot);

    await service.handle('recon-1', 'tool.before', { tool: 'skill', callID: 'sk-ok', args: { name: 'web-exploitation' } });
    await service.handle('recon-1', 'tool.after', { tool: 'skill', callID: 'sk-ok', metadata: {}, output: 'loaded' });

    // Negative 1: same-session continuation (second turn after model.call, and with visibleVersion)
    const r2First = await prepare(service, 'recon-2', { messageID: 'r2-1', placement: 'chat.message' });
    expect(parseBody(r2First).prior_skills).toBeDefined();
    await service.handle('recon-2', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'r2-1',
      contextDeliveries: [{ version: r2First.version, placement: 'chat.message', messageID: 'r2-1' }]
    });
    const r2SecondNoVis = parseBody(await prepare(service, 'recon-2', { messageID: 'r2-2', placement: 'chat.message' }));
    expect(r2SecondNoVis.prior_skills).toBeUndefined();
    const r2WithVis = await prepare(service, 'recon-2', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: r2First.version });
    expect(parseBody(r2WithVis).mode).toBe('delta');
    expect(parseBody(r2WithVis).prior_skills).toBeUndefined();
    await expect(prepare(service, 'recon-2', { placement: 'tool.execute.after', callID: 'c3', visibleVersion: r2WithVis.version })).resolves.toEqual({
      version: r2WithVis.version, unchanged: true
    });

    // Negative 2: placement === 'compacting' on a fresh session
    bindRole('recon-3', 'recon', 'X');
    const r3Compact = parseBody(await prepare(service, 'recon-3', { placement: 'compacting' }));
    expect(r3Compact.prior_skills).toBeUndefined();

    // Negative 3: different challenge (Y vs X)
    const ryFull = parseBody(await prepare(service, 'recon-y', { messageID: 'ry-1', placement: 'chat.message' }));
    expect(ryFull.prior_skills).toBeUndefined();

    // Negative 4: different role (domain-solver vs recon on same challenge X)
    const solverFull = parseBody(await prepare(service, 'solver-1', { messageID: 's1-1', placement: 'chat.message' }));
    expect(solverFull.prior_skills).toBeUndefined();

    // Negative 5: failed (status: 'error') or unknown non-installed skill load
    await service.handle('solver-1', 'tool.before', { tool: 'skill', callID: 'sk-err', args: { name: 'web-exploitation' } });
    await service.handle('solver-1', 'process.event', {
      part: { type: 'tool', sessionID: 'solver-1', messageID: 'sm1', callID: 'sk-err', tool: 'skill', state: { status: 'error', input: { name: 'web-exploitation' }, error: 'denied' } }
    });
    await service.handle('solver-1', 'tool.after', { tool: 'skill', callID: 'sk-err', metadata: {}, output: '' });
    await service.handle('solver-1', 'process.event', {
      part: { type: 'tool', sessionID: 'solver-1', messageID: 'sm2', callID: 'sk-unk', tool: 'skill', state: { status: 'completed', input: { name: 'nonexistent-skill' }, output: 'ok' } }
    });
    const solver2Full = parseBody(await prepare(service, 'solver-2', { messageID: 's2-1', placement: 'chat.message' }));
    expect(solver2Full.prior_skills).toBeUndefined();

    // Negative 6: context.priorSkills: false
    const fDisabled = makeFixture({ context: { priorSkills: false } });
    await copyRealSkillsTo(fDisabled.skillRoot);
    await fDisabled.service.handle('recon-1', 'process.event', {
      part: { type: 'tool', sessionID: 'recon-1', messageID: 'm1', callID: 'sk1', tool: 'skill', state: { status: 'completed', input: { name: 'web-exploitation' }, output: 'loaded' } }
    });
    const r2Disabled = parseBody(await prepare(fDisabled.service, 'recon-2', { messageID: 'r2-1', placement: 'chat.message' }));
    expect(r2Disabled.prior_skills).toBeUndefined();
  });
});

describe('Suite D: real product/skills static, link, size, hygiene and checkReadPath contract', () => {
  it('collectLayer + checkReadPath allow every copied skill/reference inside skillRoot and reject outside paths', async () => {
    const { workdir, skillRoot, service } = makeFixture();
    const skillItems = await copyRealSkillsTo(skillRoot);
    expect(skillItems.length).toBeGreaterThanOrEqual(20);

    for (const item of skillItems) {
      const copied = join(skillRoot, item.target.slice('skills/'.length));
      await expect(service.handle('solver-1', 'tool.before', { tool: 'read', callID: `ok-${item.target}`, args: { filePath: copied } }))
        .resolves.toMatchObject({ allowed: true });
    }

    const outside = join(workdir, 'outside.md');
    writeFileSync(outside, 'nope');
    await expect(service.handle('solver-1', 'tool.before', { tool: 'read', callID: 'bad-outside', args: { filePath: outside } }))
      .rejects.toThrow(/denied: read path/);
  });

  it('validates bidirectional reference links, <=10 refs/Skill OpenCode cap, size caps, hygiene and required structures', () => {
    const skillsDir = join(PRODUCT_DIR, 'skills');
    const skillDirs = readdirSync(skillsDir).sort();
    expect(skillDirs).toEqual(EXPECTED_SKILLS);

    for (const skill of skillDirs) {
      const dir = join(skillsDir, skill);
      const skillText = readFileSync(join(dir, 'SKILL.md'), 'utf8');
      const refsDir = join(dir, 'references');
      const actualRefs = readdirSync(refsDir).filter(n => n.endsWith('.md')).sort();
      // Guard against OpenCode 1.19.3 `<skill_files>` 10-file sampling truncation (observed in r7).
      expect(actualRefs.length).toBeLessThanOrEqual(MAX_SKILL_REFERENCES);
      const linkedRefs = [...new Set([...skillText.matchAll(/references\/([a-z0-9-]+\.md)/g)].map(m => m[1]!))].sort();
      expect(linkedRefs).toEqual(actualRefs);
    }

    for (const newSkill of ['web-exploitation', 'web-cve-playbook', 'reverse-binary-analysis', 'misc-forensics-analysis', 'crypto-mathematics-analysis']) {
      const text = readFileSync(join(skillsDir, newSkill, 'SKILL.md'), 'utf8');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(6144);
      expect(text.split(/\r?\n/).length).toBeLessThanOrEqual(120);
      expect(text).toContain('read');
    }

    // V16-3: every SKILL.md is a triage router of at most 2,500 UTF-8 bytes (frontmatter and newlines included),
    // keeps name/description frontmatter, and every slimmed router still tells the agent to `read` its references.
    for (const skill of skillDirs) {
      const text = readFileSync(join(skillsDir, skill, 'SKILL.md'), 'utf8');
      const bytes = Buffer.byteLength(text, 'utf8');
      expect(bytes, skill).toBeGreaterThan(0);
      expect(bytes, skill).toBeLessThanOrEqual(SKILL_ENTRY_MAX_BYTES);
      expect(text, skill).toMatch(new RegExp(`^---\\nname: ${skill}\\n(?:category: [a-z]+\\n)?description: \\S[^\\n]*\\n---\\n`));
      if (skill !== 'python-runtime-diagnosis') expect(text, skill).toContain('read');
    }

    // V16-3: shared cap for every existing reference file; stricter per-group caps below still apply.
    for (const skill of skillDirs) {
      const refsDir = join(skillsDir, skill, 'references');
      for (const file of readdirSync(refsDir).filter(n => n.endsWith('.md'))) {
        const content = readFileSync(join(refsDir, file), 'utf8');
        const bytes = Buffer.byteLength(content, 'utf8');
        expect(bytes, `${skill}/${file}`).toBeGreaterThan(0);
        expect(bytes, `${skill}/${file}`).toBeLessThanOrEqual(REFERENCE_MAX_BYTES);
        expect(content, `${skill}/${file}`).toMatch(/^---\ndescription: \S[^\n]*\n---\n# \S/);
      }
    }
    const allRefCount = skillDirs.reduce((n, skill) => n + readdirSync(join(skillsDir, skill, 'references')).filter(f => f.endsWith('.md')).length, 0);
    expect(allRefCount).toBe(28);

    const clueMap = readFileSync(join(skillsDir, 'recon-investigation', 'references', 'clue-map.md'), 'utf8');
    expect(Buffer.byteLength(clueMap, 'utf8')).toBeLessThanOrEqual(5120);

    const techHeadings = [
      '## 1. 適用症狀與排除條件',
      '## 2. 維度拆解與判別表',
      '## 3. 核心利用原語與繞過形態',
      '## 4. 失敗觀察 → 診斷 → 改法範例',
      '## 5. 常見誤判與反例'
    ];
    const cveLabels = ['指紋與版本', '觸發前提', '最小判別信號', '核心利用原語', '限制與反例'];

    const webRefsDir = join(skillsDir, 'web-exploitation', 'references');
    const webRefs = readdirSync(webRefsDir).filter(n => n.endsWith('.md')).sort();
    expect(webRefs).toHaveLength(9);
    for (const file of webRefs) {
      const content = readFileSync(join(webRefsDir, file), 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      expect(bytes).toBeGreaterThanOrEqual(3072);
      expect(bytes).toBeLessThanOrEqual(10240);
      for (const heading of techHeadings) expect(content).toContain(heading);
    }

    const cveRefsDir = join(skillsDir, 'web-cve-playbook', 'references');
    const cveRefs = readdirSync(cveRefsDir).filter(n => n.endsWith('.md')).sort();
    expect(cveRefs).toHaveLength(4);
    for (const file of cveRefs) {
      const content = readFileSync(join(cveRefsDir, file), 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      expect(bytes).toBeGreaterThanOrEqual(3072);
      expect(bytes).toBeLessThanOrEqual(10240);
      for (const label of cveLabels) expect(content).toContain(label);
    }

    const reverseHeadings = [
      '## 1. 技術特徵與適用條件',
      '## 2. 核心原理與工具能力邊界',
      '## 3. 常見誤判與反例',
      '## 4. 結果解釋與無害本地功能驗證',
      '## 5. 可複用分析工件與證據綁定'
    ];
    // Same non-Web domain reference contract for reverse, misc and crypto.
    for (const { name, category, refs } of NON_WEB_SKILLS) {
      const skillMd = readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8');
      expect(skillMd).toMatch(new RegExp(`^---\\nname: ${name}\\ncategory: ${category}\\ndescription: \\S`));
      const refsDir = join(skillsDir, name, 'references');
      const domainRefs = readdirSync(refsDir).filter(n => n.endsWith('.md')).sort();
      expect(domainRefs).toEqual(refs.map(r => `${r}.md`));
      let total = 0;
      for (const file of domainRefs) {
        const content = readFileSync(join(refsDir, file), 'utf8');
        const bytes = Buffer.byteLength(content, 'utf8');
        expect(bytes).toBeGreaterThanOrEqual(3072);
        expect(bytes).toBeLessThanOrEqual(8192);
        total += bytes;
        expect(content).toMatch(/^---\ndescription: \S[^\n]*\n---\n/);
        for (const heading of reverseHeadings) expect(content).toContain(heading);
      }
      expect(total).toBeLessThanOrEqual(NON_WEB_REFS_TOTAL_MAX_BYTES);
      expect(total).toBeLessThan(SKILL_REFERENCES_MAX_BYTES);
    }

    // Hygiene scan across all product/skills/** files
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = join(dir, e.name);
      return e.isDirectory() ? walk(full) : [full];
    });
    for (const file of walk(skillsDir)) {
      const lower = readFileSync(file, 'utf8').toLowerCase();
      for (const host of BLOCKED_OAST_HOSTS) expect(lower).not.toContain(host);
      for (const cmd of ['apt install', 'apt-get install', 'pip install', 'git clone', 'tavily']) expect(lower).not.toContain(cmd);
      for (const name of FORBIDDEN_REPO_CHALLENGES) expect(lower).not.toContain(name.toLowerCase());
    }
  });
});

describe('Suite D2: non-Web domain Skills (reverse, misc, crypto) index expansion, native load delivery, dispatch naming and shared cap (real product skills)', () => {
  const jsonBytes = (lines: readonly string[]) => Buffer.byteLength(JSON.stringify(lines), 'utf8');
  const presentedDetail = lastPresentedDetail;
  const present = (service: ControlService, session: string, res: any, messageID: string) => presentContext(service, session, res, messageID, 'domain-solver');
  const nativeLoad = (service: ControlService, session: string, name: string, callID: string) => nativeSkillLoad(service, session, name, callID);
  const diskRef = (skill: string, file: string) => readFileSync(join(PRODUCT_DIR, 'skills', skill, 'references', file), 'utf8');

  for (const { name, category, refs } of NON_WEB_SKILLS) {
    it(`expandedCategories ['${category}'] keeps the full ${name} line and compacts other non-general categories under a narrowed maxBytes`, async () => {
      const root = makeTempDir(`${category}-index-`);
      const skillRoot = join(root, 'skills');
      await copyRealSkillsTo(skillRoot);
      const installed = await loadInstalledSkills(skillRoot);
      expect(installed).toHaveLength(8);
      const target = installed.find(s => s.name === name)!;
      expect(target.category).toBe(category);

      // Narrowed below the full (layer 1) size so the expanded layer is the one that decides.
      const maxBytes = jsonBytes(installed.map(s => s.line)) - 1;
      const out = formatMethodIndex(installed, { maxBytes, expandedCategories: new Set([category]) });
      expect(jsonBytes(out)).toBeLessThanOrEqual(maxBytes);
      expect(out).toHaveLength(8);
      expect(out).toContain(target.line);
      for (const ref of refs) expect(target.line).toContain(`${ref} — ${target.referenceNotes[ref]}`);
      for (const skill of installed) {
        if (skill.category === category || skill.category === 'general') expect(out).toContain(skill.line);
        else {
          expect(out).toContain(skill.compactLine);
          expect(out).not.toContain(skill.line);
        }
      }

      // Contrast: the same cap without expansion compacts the target line too.
      const plain = formatMethodIndex(installed, { maxBytes });
      expect(plain).toContain(target.compactLine);
      expect(plain).not.toContain(target.line);
    });

    it(`a native skill load delivers all 3 ${name} references whole on the first context.prepare and audits skill_references`, async () => {
      const { skillRoot, service } = makeFixture();
      await copyRealSkillsTo(skillRoot);
      await nativeLoad(service, 'solver-1', name, `sk-${category}`);
      const res = await prepare(service, 'solver-1', { messageID: 'sm1', placement: 'chat.message' });
      const block = parseBody(res).skill_references;
      expect(block.files.map((f: any) => `${f.name}/${f.file}`)).toEqual(refs.map(r => `${name}/${r}.md`));
      expect(block.remaining).toBeUndefined();
      expect(block.preamble).toBeUndefined();
      let total = 0;
      for (const f of block.files) {
        const disk = diskRef(name, f.file);
        expect(f.content).toBe(disk);
        expect(f.bytes).toBe(Buffer.byteLength(disk, 'utf8'));
        total += f.bytes;
      }
      expect(total).toBeLessThanOrEqual(SKILL_REFERENCES_MAX_BYTES);

      await present(service, 'solver-1', res, 'sm1');
      expect(presentedDetail(service, 'solver-1').skill_references).toEqual({
        count: 3, bytes: total, targeted: false,
        files: refs.map(r => `${name}/${r}.md`),
        triggers: ['load', 'load', 'load']
      });
    });

    it(`a dispatch naming one ${name} reference delivers only that file (trigger dispatch) without a load and without prior_skills`, async () => {
      const { skillRoot, service } = makeFixture();
      await copyRealSkillsTo(skillRoot);
      const [named, ...rest] = refs;
      internalsOf(service).skills.recordDispatchText('solver-1', `Check the inputs first; see ${named}.md before choosing tools.`);
      const res = await prepare(service, 'solver-1', { messageID: 'sm1', placement: 'chat.message' });
      const block = parseBody(res).skill_references;
      expect(block.files.map((f: any) => `${f.name}/${f.file}`)).toEqual([`${name}/${named}.md`]);
      expect(block.files[0].content).toBe(diskRef(name, `${named}.md`));
      expect(block.preamble).toContain('SKILL.md');
      expect(block.remaining).toBe(`remaining: ${rest.map(r => `${name}/${r}.md`).join(', ')}`);

      await present(service, 'solver-1', res, 'sm1');
      expect(presentedDetail(service, 'solver-1').skill_references).toMatchObject({
        count: 1, targeted: true, files: [`${name}/${named}.md`], triggers: ['dispatch']
      });
      expect(internalsOf(service).skills['sessionSkillLoads'].size).toBe(0);
      expect(parseBody(await prepare(service, 'solver-2', { messageID: 's2m1', placement: 'chat.message' })).prior_skills).toBeUndefined();
    });
  }

  it('misc + crypto loaded in one session share the 24 KiB cap: whole files in load order up to the cap, the overflow listed in remaining (never dropped)', async () => {
    const { skillRoot, service } = makeFixture();
    await copyRealSkillsTo(skillRoot);
    const misc = MISC_REFS.map(r => ({ key: `misc-forensics-analysis/${r}.md`, bytes: Buffer.byteLength(diskRef('misc-forensics-analysis', `${r}.md`), 'utf8') }));
    const crypto = CRYPTO_REFS.map(r => ({ key: `crypto-mathematics-analysis/${r}.md`, bytes: Buffer.byteLength(diskRef('crypto-mathematics-analysis', `${r}.md`), 'utf8') }));
    const sum = (xs: Array<{ bytes: number }>) => xs.reduce((a, x) => a + x.bytes, 0);
    // Each Skill fits the cap alone; together they do not.
    expect(sum(misc)).toBeLessThan(SKILL_REFERENCES_MAX_BYTES);
    expect(sum(crypto)).toBeLessThan(SKILL_REFERENCES_MAX_BYTES);
    expect(sum(misc) + sum(crypto)).toBeGreaterThan(SKILL_REFERENCES_MAX_BYTES);

    // Independent expectation: whole files in load order (misc, then crypto), stop at the first file that would exceed the cap.
    const expectedFiles: string[] = [];
    const expectedRemaining: string[] = [];
    let expectedBytes = 0, full = false;
    for (const f of [...misc, ...crypto]) {
      if (!full && expectedBytes + f.bytes <= SKILL_REFERENCES_MAX_BYTES) { expectedFiles.push(f.key); expectedBytes += f.bytes; }
      else { full = true; expectedRemaining.push(f.key); }
    }
    expect(expectedRemaining.length).toBeGreaterThan(0);

    await nativeLoad(service, 'solver-1', 'misc-forensics-analysis', 'sk-misc');
    await nativeLoad(service, 'solver-1', 'crypto-mathematics-analysis', 'sk-crypto');
    const res = await prepare(service, 'solver-1', { messageID: 'sm1', placement: 'chat.message' });
    const block = parseBody(res).skill_references;
    const delivered = block.files.map((f: any) => `${f.name}/${f.file}`);
    expect(delivered).toEqual(expectedFiles);
    const deliveredBytes = block.files.reduce((a: number, f: any) => a + f.bytes, 0);
    expect(deliveredBytes).toBe(expectedBytes);
    expect(deliveredBytes).toBeLessThanOrEqual(SKILL_REFERENCES_MAX_BYTES);
    for (const f of block.files) expect(f.content).toBe(diskRef(f.name, f.file));
    expect(block.remaining).toBe(`remaining: ${expectedRemaining.join(', ')}`);
    // Every one of the 6 files is either delivered whole or listed; none is lost or duplicated.
    expect([...delivered, ...expectedRemaining].sort()).toEqual([...misc, ...crypto].map(f => f.key).sort());
    expect(new Set(delivered).size).toBe(delivered.length);

    await present(service, 'solver-1', res, 'sm1');
    expect(presentedDetail(service, 'solver-1').skill_references).toEqual({
      count: expectedFiles.length, bytes: expectedBytes, targeted: false, files: expectedFiles,
      triggers: expectedFiles.map(() => 'load')
    });
  });

  it('peer trigger is unchanged by the new Skills: a same-challenge recon load of misc reaches the solver whole as trigger peer; other challenges and non-working roles do not relay', async () => {
    const { skillRoot, service, bindRole } = makeFixture();
    await copyRealSkillsTo(skillRoot);
    bindRole('ref-y1', 'reference', 'Y');
    const solverFull = await prepare(service, 'solver-1', { messageID: 'sm1', placement: 'chat.message' });
    expect(parseBody(solverFull).skill_references).toBeUndefined();
    await nativeLoad(service, 'ref-y1', 'crypto-mathematics-analysis', 'sk-y');
    await nativeLoad(service, 'engineer-1', 'crypto-mathematics-analysis', 'sk-eng');
    await nativeLoad(service, 'critic-1', 'crypto-mathematics-analysis', 'sk-critic');
    const quiet = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c0', visibleVersion: solverFull.version });
    expect(quiet.text === undefined ? undefined : parseBody(quiet).skill_references).toBeUndefined();

    await nativeLoad(service, 'recon-2', 'misc-forensics-analysis', 'sk-peer');
    const res = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: solverFull.version });
    const block = parseBody(res).skill_references;
    expect(block.files.map((f: any) => `${f.name}/${f.file}`)).toEqual(MISC_REFS.map(r => `misc-forensics-analysis/${r}.md`));
    expect(block.preamble).toContain('SKILL.md');
    expect(block.remaining).toBeUndefined();
    await service.handle('solver-1', 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'sm2',
      contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }]
    });
    expect(presentedDetail(service, 'solver-1').skill_references).toMatchObject({
      count: 3, targeted: false, triggers: ['peer', 'peer', 'peer']
    });
    // The peer load never enters the receiving session's own load history.
    expect(internalsOf(service).skills['sessionSkillLoads'].get('solver-1')).toBeUndefined();
  });
});

// V18 WP-P3: generic recon method cards, the recon triage router and their competition for the shared 24 KiB projection cap.
describe('V18 WP-P3: recon method cards, triage routing and 24 KiB projection competition (real product skills)', () => {
  const skillsDir = join(PRODUCT_DIR, 'skills');
  const diskRef = (skill: string, file: string) => readFileSync(join(skillsDir, skill, 'references', file), 'utf8');
  const refBytes = (skill: string, ref: string) => Buffer.byteLength(diskRef(skill, `${ref}.md`), 'utf8');
  const level2 = (text: string) => text.split(/\r?\n/).filter(l => /^## /.test(l));

  it('method cards: exact frontmatter note, 3,072–10,240 B, one H1, generic-only text; recon refs fit the cap together', () => {
    const reconRefsDir = join(skillsDir, 'recon-investigation', 'references');
    expect(readdirSync(reconRefsDir).filter(n => n.endsWith('.md')).sort()).toEqual(RECON_REFS.map(r => `${r}.md`));
    for (const [ref, note] of Object.entries(RECON_METHOD_CARDS)) {
      const content = diskRef('recon-investigation', `${ref}.md`);
      const bytes = Buffer.byteLength(content, 'utf8');
      expect(bytes, ref).toBeGreaterThanOrEqual(3072);
      expect(bytes, ref).toBeLessThanOrEqual(REFERENCE_MAX_BYTES);
      expect(content.startsWith(`---\ndescription: ${note}\n---\n# `), ref).toBe(true);
      expect(content.split(/\r?\n/).filter(l => /^# /.test(l)), ref).toHaveLength(1);
      expect(level2(content).length, ref).toBeGreaterThanOrEqual(4);
      // Generic only: no URLs or paths (endpoints), addresses, code blocks (payloads), flag-shaped strings or package tooling.
      expect(content, ref).not.toMatch(/https?:\/\/|```|\b\d{1,3}(?:\.\d{1,3}){3}\b|\/[A-Za-z_.]/);
      expect(content, ref).not.toMatch(/[A-Za-z0-9_]+\{[^}\n]*\}/);
      const lower = content.toLowerCase();
      for (const word of ['npm ', 'pip', 'maven', 'composer', 'cargo ', 'gem install', 'go get', 'writeup']) expect(lower, `${ref}: ${word}`).not.toContain(word);
    }
    // Discriminating-experiment card covers its five required topics; the quota card its channel and callback rules.
    const disc = diskRef('recon-investigation', 'discriminating-experiments-and-negative-claims.md');
    for (const phrase of ['判別預測矩陣', 'tested', 'assumed', 'scope', 'filter', '單一負向不等於整類排除', 'Artifact-first', '陽性對照']) expect(disc).toContain(phrase);
    const quota = diskRef('recon-investigation', 'quota-and-channel-strategy.md');
    for (const phrase of ['workspace', '合併多步', '保留驗證配額', 'job 歸零', 'HTTP', 'callback', '陽性對照', '未判定']) expect(quota).toContain(phrase);
    // Unnamed native load never falls into listing-only mode: the three recon refs together stay under the shared cap.
    const reconTotal = RECON_REFS.reduce((n, r) => n + refBytes('recon-investigation', r), 0);
    expect(reconTotal).toBeLessThan(SKILL_REFERENCES_MAX_BYTES);
  });

  it('recon SKILL.md is a <=2,500 B triage table routing each reference exactly once and keeps the note/handoff contract', () => {
    const text = readFileSync(join(skillsDir, 'recon-investigation', 'SKILL.md'), 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(SKILL_ENTRY_MAX_BYTES);
    expect(text.startsWith('---\nname: recon-investigation\ndescription: Recon 需要在題目材料或授權觀察中區分互相競爭的解釋、評估基線調查是否還值得繼續，或續接已記錄的問題，再把有證據的路線交給 Domain Solver 時使用。\n---\n')).toBe(true);
    expect(level2(text)).toEqual(['## 分診', '## 共用守則']);
    const rows = text.split(/\r?\n/).filter(l => /^\| .*\]\(references\/[a-z0-9-]+\.md\) \|$/.test(l));
    expect(rows.map(l => l.match(/\]\(references\/([a-z0-9-]+)\.md\)/)![1])).toEqual(RECON_REFS);
    for (const ref of RECON_REFS) expect(text.split(`references/${ref}.md`).length - 1, ref).toBe(1);
    for (const phrase of ['`read`', '<skill_files>', 'ctf_recon_read', 'ctf_recon_note', 'decision', 'related_ids', 'evidence_refs', 'kind:"handoff"', 'snapshot.export.ref', 'ctf_artifact_publish'])
      expect(text, phrase).toContain(phrase);
  });

  it('source-version reference gains one generic source/runtime divergence section within +1,500 B and keeps the evidence-limits tail', () => {
    const content = diskRef('web-session-diagnosis', 'source-version-and-behavior-comparison.md');
    const bytes = Buffer.byteLength(content, 'utf8');
    expect(bytes).toBeGreaterThan(SOURCE_VERSION_BASE_BYTES);
    expect(bytes - SOURCE_VERSION_BASE_BYTES).toBeLessThanOrEqual(SOURCE_VERSION_MAX_INCREMENT_BYTES);
    expect(bytes).toBeLessThanOrEqual(REFERENCE_MAX_BYTES);
    expect(content.startsWith('---\ndescription: 附件源碼、版本或歷史需與實際服務行為逐點比對時\n---\n# 源碼版本與行為比對\n')).toBe(true);
    const headings = level2(content);
    expect(headings.slice(-2)).toEqual(['## 7. 源碼／執行期分歧與設定生效時機', '## 證據限制']);
    const section = content.slice(content.indexOf('## 7. '), content.indexOf('## 證據限制'));
    for (const phrase of ['設定來源與優先序', '讀取時機', '執行模式分支', '建置產物', '依賴解析']) expect(section).toContain(phrase);
    expect(section).not.toMatch(/https?:\/\/|```/);
  });

  it('a recon-investigation native load alone delivers all 3 references whole on the first projection', async () => {
    const { skillRoot, service } = makeFixture();
    await copyRealSkillsTo(skillRoot);
    await nativeSkillLoad(service, 'recon-1', 'recon-investigation', 'sk-recon');
    const res = await prepare(service, 'recon-1', { messageID: 'rm1', placement: 'chat.message' });
    const block = parseBody(res).skill_references;
    expect(block.files.map((f: any) => `${f.name}/${f.file}`)).toEqual(RECON_REFS.map(r => `recon-investigation/${r}.md`));
    for (const f of block.files) expect(f.content).toBe(diskRef(f.name, f.file));
    expect(block.remaining).toBeUndefined();
    await presentContext(service, 'recon-1', res, 'rm1', 'recon');
    expect(lastPresentedDetail(service, 'recon-1').skill_references).toMatchObject({
      count: 3, bytes: RECON_REFS.reduce((n, r) => n + refBytes('recon-investigation', r), 0), targeted: false, triggers: ['load', 'load', 'load']
    });
  });

  for (const order of [['recon-investigation', 'web-session-diagnosis'], ['web-session-diagnosis', 'recon-investigation']] as const) {
    it(`${order.join(' then ')} in one session compete for 24 KiB: whole files in load order, overflow listed, a later naming re-delivers exactly that file`, async () => {
      const { skillRoot, service } = makeFixture();
      await copyRealSkillsTo(skillRoot);
      const refsOf: Record<string, string[]> = { 'recon-investigation': RECON_REFS, 'web-session-diagnosis': SESSION_REFS };
      const all = order.flatMap(skill => refsOf[skill]!.map(r => ({ skill, ref: r, key: `${skill}/${r}.md`, bytes: refBytes(skill, r) })));
      const sum = (xs: Array<{ bytes: number }>) => xs.reduce((a, x) => a + x.bytes, 0);
      // Each Skill fits the cap alone; together they do not.
      for (const skill of order) expect(sum(all.filter(f => f.skill === skill))).toBeLessThan(SKILL_REFERENCES_MAX_BYTES);
      expect(sum(all)).toBeGreaterThan(SKILL_REFERENCES_MAX_BYTES);

      // Independent expectation: whole files in load order, stop at the first file that would exceed the cap.
      const expectedFiles: string[] = [];
      const overflow: typeof all = [];
      let expectedBytes = 0, full = false;
      for (const f of all) {
        if (!full && expectedBytes + f.bytes <= SKILL_REFERENCES_MAX_BYTES) { expectedFiles.push(f.key); expectedBytes += f.bytes; }
        else { full = true; overflow.push(f); }
      }
      expect(overflow.length).toBeGreaterThan(0);

      for (const [i, skill] of order.entries()) await nativeSkillLoad(service, 'recon-1', skill, `sk-${i}`);
      const res = await prepare(service, 'recon-1', { messageID: 'rm1', placement: 'chat.message' });
      const block = parseBody(res).skill_references;
      const delivered = block.files.map((f: any) => `${f.name}/${f.file}`);
      expect(delivered).toEqual(expectedFiles);
      expect(block.files.reduce((a: number, f: any) => a + f.bytes, 0)).toBe(expectedBytes);
      for (const f of block.files) expect(f.content).toBe(diskRef(f.name, f.file));
      expect(block.remaining).toBe(`remaining: ${overflow.map(f => f.key).join(', ')}`);
      expect([...delivered, ...overflow.map(f => f.key)].sort()).toEqual(all.map(f => f.key).sort());
      await presentContext(service, 'recon-1', res, 'rm1', 'recon');
      expect(lastPresentedDetail(service, 'recon-1').skill_references).toEqual({
        count: expectedFiles.length, bytes: expectedBytes, targeted: false, files: expectedFiles, triggers: expectedFiles.map(() => 'load')
      });

      // Re-delivery: a later dispatch naming one overflowed file supplements exactly that file, once.
      const named = overflow[0]!;
      recordDispatchText(service, 'recon-1', `continue; read ${named.ref} first`);
      const again = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: res.version });
      const supplement = parseBody(again).skill_references;
      expect(supplement.files.map((f: any) => `${f.name}/${f.file}`)).toEqual([named.key]);
      expect(supplement.files[0].content).toBe(diskRef(named.skill, `${named.ref}.md`));
      await service.handle('recon-1', 'model.call', {
        agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'rm2',
        contextDeliveries: [{ version: again.version, placement: 'tool.execute.after', callID: 'c1' }]
      });
      expect(lastPresentedDetail(service, 'recon-1').skill_references).toMatchObject({ count: 1, bytes: named.bytes, targeted: true, files: [named.key] });
      const quiet = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: again.version });
      expect(quiet.text === undefined ? undefined : parseBody(quiet).skill_references).toBeUndefined();
    });
  }
});

// r36 A3 / B (moved from r36-refs-evidence-method-index in V17-P4): bounded two-layer method_index and the deserialization reference contract.
describe('r36 A3: bounded two-layer method_index', () => {
  const synth = (name: string, category: string, refs: string[] = [], description = `Synthetic skill ${name}. Second sentence.`): InstalledSkill => {
    const referenceNotes = Object.fromEntries(refs.map(r => [r, `usage note for ${r} with enough words to cost bytes`]));
    return { name, description, sha256: '0'.repeat(64), references: refs, referenceNotes, category,
      line: formatMethodIndexLine(name, description, refs, referenceNotes), compactLine: formatCompactMethodIndexLine(category, name, description, refs) };
  };
  const bytes = (lines: readonly string[]) => Buffer.byteLength(JSON.stringify(lines), 'utf8');

  it('constants and category inference', () => {
    expect(METHOD_INDEX_MAX_BYTES).toBe(6144);
    expect(COMPACT_HEAD_CHARS).toBe(48);
    expect([...KNOWN_SKILL_CATEGORIES]).toEqual(['web', 'reverse', 'pwn', 'crypto', 'misc', 'mobile', 'general']);
    expect(skillCategory('web-exploitation')).toBe('web');
    expect(skillCategory('reverse-elf')).toBe('reverse');
    expect(skillCategory('pwn-heap')).toBe('pwn');
    expect(skillCategory('crypto-rsa')).toBe('crypto');
    expect(skillCategory('misc-forensics')).toBe('misc');
    expect(skillCategory('mobile-apk')).toBe('mobile');
    expect(skillCategory('recon-investigation')).toBe('general');
    expect(skillCategory('webby')).toBe('general');
    expect(skillCategory('python-runtime-diagnosis', 'Crypto')).toBe('crypto');
    expect(skillCategory('web-x', '  ')).toBe('web');
  });

  it('compact lines: [category] head (<=48 chars) [refs: names], no usage notes', () => {
    const s = synth('web-sample', 'web', ['a-ref', 'b-ref']);
    expect(s.compactLine).toBe('[web] web-sample — Synthetic skill web-sample. [refs: a-ref, b-ref]');
    expect(synth('plain', 'general').compactLine).toBe('[general] plain — Synthetic skill plain.');
    const long = synth('long-skill', 'general', [], 'A very long first sentence that keeps going well past the compact head limit. Next.');
    const head = long.compactLine.slice('[general] '.length);
    expect(Array.from(head)).toHaveLength(COMPACT_HEAD_CHARS);
    expect(s.compactLine).not.toContain('usage note');
  });

  it('real product skills: layer 1 is byte-for-byte the full lines (zero regression) within 6 KiB, with categories and compact lines loaded', async () => {
    const skillRoot = join(makeTempDir('r36-real-'), 'skills');
    await copyRealSkillsTo(skillRoot);
    const installed = await loadInstalledSkills(skillRoot);
    expect(formatMethodIndex(installed)).toEqual(installed.map(s => s.line));
    expect(bytes(formatMethodIndex(installed))).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    const nonWebCategories: Record<string, string> = {
      'reverse-binary-analysis': 'reverse',
      'misc-forensics-analysis': 'misc',
      'crypto-mathematics-analysis': 'crypto'
    };
    expect(installed.map(s => s.name).filter(n => n in nonWebCategories).sort()).toEqual(Object.keys(nonWebCategories).sort());
    for (const s of installed) {
      expect(s.category).toBe(s.name.startsWith('web-') ? 'web' : nonWebCategories[s.name] ?? 'general');
      expect(s.compactLine).toBe(formatCompactMethodIndexLine(s.category, s.name, s.description, s.references));
    }
  });

  it('frontmatter category is read (lower-cased) by loadInstalledSkills', async () => {
    const { skillRoot } = createSolverRefsFixture(cleanup);
    writeSkill(skillRoot, 'synth-crypto', { 'r.md': 'r\n' }, { extra: 'category: Crypto\n' });
    writeSkill(skillRoot, 'pwn-synth', {});
    writeSkill(skillRoot, 'synth-plain', {});
    const installed = await loadInstalledSkills(skillRoot);
    expect(Object.fromEntries(installed.map(s => [s.name, s.category]))).toEqual({ 'pwn-synth': 'pwn', 'synth-crypto': 'crypto', 'synth-plain': 'general' });
    expect(installed.find(s => s.name === 'synth-crypto')!.compactLine).toBe('[crypto] synth-crypto — Synthetic skill synth-crypto. [refs: r]');
  });

  it('layers 2 and 3: expanded categories and general keep full lines, the rest compact, sorted by (category, name)', () => {
    const refs = ['one', 'two', 'three', 'four'];
    const skills = [synth('web-b', 'web', refs), synth('pwn-a', 'pwn', refs), synth('helper', 'general', refs), synth('web-a', 'web', refs), synth('crypto-a', 'crypto', refs)];
    const fullBytes = bytes(skills.map(s => s.line));
    const sorted = [...skills].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    const layer2 = sorted.map(s => (s.category === 'web' || s.category === 'general' ? s.line : s.compactLine));
    const layer3 = sorted.map(s => s.compactLine);
    expect(bytes(layer2)).toBeLessThan(fullBytes);
    expect(bytes(layer3)).toBeLessThan(bytes(layer2));
    // Layer 1 when it fits and nothing is expanded.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes })).toEqual(skills.map(s => s.line));
    // Layer 3 when the full lines do not fit and no category is expanded.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes - 1 })).toEqual(layer3);
    // Layer 2 with an expanded category, even when the full lines would fit.
    expect(formatMethodIndex(skills, { maxBytes: fullBytes, expandedCategories: new Set(['web']) })).toEqual(layer2);
    expect(formatMethodIndex(skills, { maxBytes: bytes(layer2), expandedCategories: new Set(['web']) })).toEqual(layer2);
    // Layer 2 over the cap folds to layer 3.
    expect(formatMethodIndex(skills, { maxBytes: bytes(layer2) - 1, expandedCategories: new Set(['web']) })).toEqual(layer3);
  });

  it('layer 4: 120 synthetic skills stay within 6 KiB with minimal lines and a "+K more skills" tail', () => {
    const cats = ['web', 'reverse', 'pwn', 'crypto', 'misc', 'mobile', 'general'];
    const skills = Array.from({ length: 120 }, (_, i) => synth(`synthetic-skill-with-a-long-library-name-${String(i).padStart(3, '0')}`, cats[i % cats.length]!,
      Array.from({ length: i % 10 }, (_, j) => `reference-file-${j}`), `第 ${i} 個合成方法庫，描述刻意寫得很長以耗用位元組。Second sentence.`));
    const out = formatMethodIndex(skills);
    expect(bytes(out)).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    const tail = out.at(-1)!;
    expect(tail).toMatch(/^\.\.\. \(\+\d+ more skills\)$/);
    expect(out.length - 1 + Number(/\+(\d+)/.exec(tail)![1])).toBe(120);
    for (const line of out.slice(0, -1)) expect(line).toMatch(/^\[[a-z]+\] synthetic-skill-with-a-long-library-name-\d{3}( \(\d+ refs\))?$/);
    expect(out[0]).toBe('[crypto] synthetic-skill-with-a-long-library-name-003 (3 refs)');
    // The tail took the place of dropped lines only as far as needed: one more line would not fit with it.
    const k = out.length - 1;
    const minimal = (s: InstalledSkill) => (s.references.length ? `[${s.category}] ${s.name} (${s.references.length} refs)` : `[${s.category}] ${s.name}`);
    const sorted = [...skills].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    expect(out.slice(0, -1)).toEqual(sorted.slice(0, k).map(minimal));
    expect(bytes([...sorted.slice(0, k + 1).map(minimal), `... (+${120 - k - 1} more skills)`])).toBeGreaterThan(METHOD_INDEX_MAX_BYTES);
    // All fit with enough room: no tail.
    const roomy = formatMethodIndex(skills.slice(0, 5).map(s => ({ ...s, line: s.line + 'x'.repeat(2000), compactLine: s.compactLine + 'y'.repeat(2000) })), { maxBytes: 400 });
    expect(roomy.some(l => l.startsWith('...'))).toBe(false);
    expect(roomy).toHaveLength(5);
  });

  it('never exceeds maxBytes for any cap, including tiny ones and empty input', () => {
    const skills = Array.from({ length: 105 }, (_, i) => synth(`edge-${i}-${'名'.repeat(i % 7)}`, i % 2 ? 'web' : 'general', i % 3 ? ['r'] : []));
    expect(formatMethodIndex([], { maxBytes: 10_000 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: 0 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: 1 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: -5 })).toEqual([]);
    expect(formatMethodIndex(skills, { maxBytes: Number.NaN })).toEqual([]);
    for (let max = 2; max <= 700; max += 1) {
      const out = formatMethodIndex(skills, { maxBytes: max });
      expect(bytes(out), String(max)).toBeLessThanOrEqual(max);
      const outExpanded = formatMethodIndex(skills, { maxBytes: max, expandedCategories: new Set(['web']) });
      expect(bytes(outExpanded), `expanded ${max}`).toBeLessThanOrEqual(max);
    }
    for (const max of [1024, 4096, 6144, 20_000]) expect(bytes(formatMethodIndex(skills, { maxBytes: max }))).toBeLessThanOrEqual(max);
  });

  it('ControlService projections use the bounded index (coordinator and working roles, 110 installed skills)', async () => {
    const { skillRoot, service } = createSolverRefsFixture(cleanup);
    for (let i = 0; i < 110; i++) writeSkill(skillRoot, `${['web', 'pwn', 'misc'][i % 3]}-synthetic-${String(i).padStart(3, '0')}`,
      Object.fromEntries(Array.from({ length: 3 }, (_, j) => [`ref-${j}.md`, `---\ndescription: synthetic usage note ${j} for skill ${i}\n---\n# r\n`])));
    const installed = await loadInstalledSkills(skillRoot);
    expect(installed).toHaveLength(110);
    expect(bytes(installed.map(s => s.line))).toBeGreaterThan(METHOD_INDEX_MAX_BYTES);
    const expected = formatMethodIndex(installed);
    for (const session of ['root', 'recon-1', 'solver-1', 'ref-x1']) {
      const index = parseBody(await prepare(service, session, { messageID: `m-${session}`, placement: 'chat.message' })).method_index as string[];
      expect(index, session).toEqual(expected);
      expect(bytes(index), session).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
    }
  });
});

describe('r36 B: deserialization reference contract', () => {
  it('keeps exact frontmatter description, byte cap, ordered five level-2 headings, generic dual-track section, and none of the listed local challenge names', () => {
    const file = join(REPO_ROOT, 'product', 'skills', 'web-exploitation', 'references', 'deserialization-and-chains.md');
    const content = readFileSync(file, 'utf8');
    const utf8Bytes = Buffer.byteLength(content, 'utf8');
    expect(utf8Bytes).toBeGreaterThanOrEqual(3072);
    expect(utf8Bytes).toBeLessThanOrEqual(10240);
    expect(content.startsWith('---\ndescription: 被驗證器拒絕時：反組譯執行檢查的類（拋例外層≠檢查層），依 bytecode 判別\n---\n')).toBe(true);
    const level2Headings = content.split(/\r?\n/).filter(l => /^## /.test(l));
    expect(level2Headings).toEqual([
      '## 1. 適用症狀與排除條件',
      '## 2. 維度拆解與判別表',
      '## 3. 核心利用原語與繞過形態',
      '## 4. 失敗觀察 → 診斷 → 改法範例',
      '## 5. 常見誤判與反例'
    ]);
    const level3Headings = content.split(/\r?\n/).filter(l => /^### /.test(l));
    expect(level3Headings).toContain('### 非標準二進位序列化器與過濾清單／無回顯排查');
    for (const phrase of ['軌道 A', '軌道 B', '次生原語', '無回顯／非 OOB 可觀測驗證']) expect(content).toContain(phrase);
    const lower = content.toLowerCase();
    for (const forbidden of ['fileury', 'fury', 'undertow', 'janino', 'guava', 'espressocoffee', 'mhga', 'ezbean', 'bad_traveling', 'ac5a1bc0']) {
      expect(lower).not.toContain(forbidden);
    }
  });
});
