import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { collectLayer } from '../../apps/launcher/src/launch.js';
import { assembleSkillReferences, formatMethodIndex, loadInstalledSkills, matchDispatchReferenceNames, MAX_SKILL_REFERENCES, METHOD_INDEX_MAX_BYTES, PRIOR_SKILL_NOTE, SKILL_REFERENCES_MAX_BYTES } from '../../apps/launcher/src/method-index.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRODUCT_DIR = join(REPO_ROOT, 'product');
const HEADER = '[CTF investigation context]\n';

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

const tempDirs: string[] = [];
const stores: ExperienceStore[] = [];

afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function copyRealSkillsTo(skillRoot: string): Promise<Array<{ source: string; target: string }>> {
  const items = await collectLayer(PRODUCT_DIR);
  const skillItems = items.filter(item => item.target.startsWith('skills/'));
  for (const item of skillItems) {
    const dest = join(skillRoot, item.target.slice('skills/'.length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(item.source, dest);
  }
  return skillItems;
}

function makeFixture(opts?: { context?: Partial<ContextSettings>; withSkills?: boolean }) {
  const root = makeTempDir('method-index-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  const materialsX = join(root, 'workspace', 'X', 'materials');
  const materialsY = join(root, 'workspace', 'Y', 'materials');
  mkdirSync(workdir, { recursive: true });
  mkdirSync(materialsX, { recursive: true });
  mkdirSync(materialsY, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  stores.push(store);

  const client = {
    session: {
      get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }),
      messages: async () => ({ data: [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const service = new ControlService({
    ...(opts?.context ? { context: opts.context } : {}),
    client: client as never,
    runId: 'A',
    experienceStore: store,
    workdir,
    skillRoot,
    expiresAt: Date.now() + 60_000,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 },
    challenges: [
      { id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: materialsX },
      { id: 'Y', title: null, target: null, reachability: null, materials: [], materialsDir: materialsY }
    ]
  });

  service.bindRoot('root');
  const bindRole = (sessionID: string, role: any, challengeId?: string) => {
    service.bindings.set(sessionID, {
      sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run',
      expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(),
      ...(challengeId ? { challengeId } : {})
    });
    if (challengeId) {
      (service as any).executions.set(`ex-${sessionID}`, {
        ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A',
        parent: 'root', challengeId, delivered: true, source: { status: 'conflict' }
      });
    }
  };

  bindRole('recon-1', 'recon', 'X');
  bindRole('recon-2', 'recon', 'X');
  bindRole('recon-y', 'recon', 'Y');
  bindRole('solver-1', 'domain-solver', 'X');
  bindRole('solver-2', 'domain-solver', 'X');
  bindRole('engineer-1', 'engineer', 'X');
  bindRole('verifier-1', 'verifier', 'X');
  bindRole('critic-1', 'recovery-critic');
  bindRole('intake-1', 'intake');
  bindRole('strategy-1', 'strategy');
  bindRole('ref-1', 'reference');
  bindRole('ref-x1', 'reference', 'X');
  bindRole('ref-x2', 'reference', 'X');

  // Seed one active challenge row so Coordinator view renders full/delta views cleanly.
  store.note({ run: 'A', challenge: 'X', session: 'recon-1', role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);

  return { root, workdir, skillRoot, store, service, bindRole };
}

const prepare = (service: ControlService, session: string, input: Record<string, unknown>) =>
  service.handle(session, 'context.prepare', input) as Promise<any>;

const parseBody = (res: any) => {
  expect(typeof res?.text).toBe('string');
  expect(res.text.startsWith(HEADER)).toBe(true);
  return JSON.parse(res.text.slice(HEADER.length));
};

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
    expect(installed.find(s => s.name === 'recon-investigation')!.references).toEqual(['clue-map']);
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
    expect(allRefCount).toBe(26);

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
  const presentedDetail = (service: ControlService, session: string) =>
    service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session).at(-1)!.detail as any;
  const present = (service: ControlService, session: string, res: any, messageID: string) =>
    service.handle(session, 'model.call', {
      agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID,
      contextDeliveries: [{ version: res.version, placement: 'chat.message', messageID }]
    });
  const nativeLoad = (service: ControlService, session: string, name: string, callID: string) =>
    service.handle(session, 'process.event', {
      part: { type: 'tool', sessionID: session, messageID: `m-${callID}`, callID, tool: 'skill', state: { status: 'completed', input: { name }, output: 'loaded' } }
    });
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
      (service as any).recordDispatchText('solver-1', `Check the inputs first; see ${named}.md before choosing tools.`);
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
      expect((service as any).sessionSkillLoads.size).toBe(0);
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
    expect((service as any).sessionSkillLoads.get('solver-1')).toBeUndefined();
  });
});

describe('Suite E: skill_references delivery after a successful skill load', () => {
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Synthetic skill ${name}. Second sentence.\n---\nbody\n`;
  function writeSkill(skillRoot: string, name: string, refs?: Record<string, string>) {
    mkdirSync(join(skillRoot, name), { recursive: true });
    writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name));
    if (refs) {
      mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
      for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
    }
  }
  const small = { 'b-second.md': '# Second\nbeta body\n', 'a-first.md': '# First\nalpha body\n' };
  const load = (service: ControlService, session: string, name: string, callID = `sk-${session}-${name}`) =>
    service.handle(session, 'process.event', {
      part: { type: 'tool', sessionID: session, messageID: `m-${callID}`, callID, tool: 'skill', state: { status: 'completed', input: { name }, output: 'loaded' } }
    });
  // Records the load without touching the experience store, so the projection version stays exactly the visible one.
  const loadQuiet = (service: ControlService, session: string, name: string) =>
    (service as any).recordCompletedSkill((service as any).bindings.get(session), name);
  const present = (service: ControlService, session: string, res: any, messageID: string) =>
    service.handle(session, 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID,
      contextDeliveries: [{ version: res.version, placement: 'chat.message', messageID }]
    });
  const presentedDetail = (service: ControlService, session: string) =>
    service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session).at(-1)!.detail as any;

  it('attaches the block to the next projection (whole files, alphabetical, bytes) on delta and on an otherwise unchanged version, without changing the version', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();

    loadQuiet(service, 'recon-1', 'synth-small');
    // Version unchanged and no workbook change: the one-shot block still rides (supplement), the version stays the visible one.
    const res = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(res.version).toBe(full.version);
    expect(res.supplement).toBe(true);
    const body = parseBody(res);
    expect(body.mode).toBe('delta');
    expect(body.skill_references).toEqual({
      files: [
        { name: 'synth-small', file: 'a-first.md', bytes: Buffer.byteLength(small['a-first.md']), content: small['a-first.md'] },
        { name: 'synth-small', file: 'b-second.md', bytes: Buffer.byteLength(small['b-second.md']), content: small['b-second.md'] }
      ]
    });

    // Audit: fixed fields, mechanical values.
    await service.handle('recon-1', 'model.call', {
      agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }]
    });
    expect(presentedDetail(service, 'recon-1').skill_references).toEqual({
      count: 2, bytes: Buffer.byteLength(small['a-first.md']) + Buffer.byteLength(small['b-second.md']),
      targeted: false, files: ['synth-small/a-first.md', 'synth-small/b-second.md'], triggers: ['load', 'load']
    });
  });

  it('sends the block only once per session and Skill; a later Skill sends only itself', async () => {
    const { skillRoot, service, store } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    writeSkill(skillRoot, 'synth-other', { 'z.md': 'zeta\n' });
    const full = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    await load(service, 'solver-1', 'synth-small');
    const first = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(parseBody(first).skill_references.files).toHaveLength(2);

    // Same version again: nothing left to send -> unchanged. A state change: delta without the block.
    await expect(prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: first.version })).resolves.toEqual({ version: first.version, unchanged: true });
    store.note({ run: 'A', challenge: 'X', session: 'solver-1', role: 'domain-solver', call: 'f9', message: 'm9' }, { slot: 'facts', text: 'later fact' }, () => true);
    const delta = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c3', visibleVersion: first.version });
    expect(parseBody(delta).mode).toBe('delta');
    expect(parseBody(delta).skill_references).toBeUndefined();

    // Duplicate load event of the same Skill does not resend; a new Skill sends only its own files.
    await load(service, 'solver-1', 'synth-small', 'sk-dup');
    await load(service, 'solver-1', 'synth-other');
    const next = await prepare(service, 'solver-1', { placement: 'tool.execute.after', callID: 'c4', visibleVersion: delta.version });
    expect(parseBody(next).skill_references.files.map((f: any) => `${f.name}/${f.file}`)).toEqual(['synth-other/z.md']);
  });

  it('does not send for failed or unknown loads (own or peer) anywhere in the challenge', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();
    expect(parseBody(await prepare(service, 'recon-2', { messageID: 'm2', placement: 'chat.message' })).skill_references).toBeUndefined();
    expect(parseBody(await prepare(service, 'solver-1', { messageID: 'm3', placement: 'chat.message' })).skill_references).toBeUndefined();

    await service.handle('solver-2', 'process.event', {
      part: { type: 'tool', sessionID: 'solver-2', messageID: 'm4', callID: 'sk-err', tool: 'skill', state: { status: 'error', input: { name: 'synth-small' }, error: 'denied' } }
    });
    await load(service, 'solver-2', 'does-not-exist');
    await load(service, 'solver-2', '../../etc');
    const res = parseBody(await prepare(service, 'solver-2', { messageID: 'm5', placement: 'chat.message' }));
    expect(res.skill_references).toBeUndefined();
    // Cross-session isolation moved to Suite H (same-challenge working roles now share load force by design).
  });

  it('never sends to coordinator, engineer or recovery-critic even if a load were recorded for them', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    for (const id of ['root', 'engineer-1', 'critic-1']) await load(service, id, 'synth-small');
    for (const id of ['root', 'engineer-1', 'critic-1'])
      (service as any).sessionSkillLoads.set(id, { sessionID: id, challengeId: 'X', role: 'recon', skills: ['synth-small'], order: 99 });
    for (const id of ['root', 'engineer-1', 'critic-1']) {
      const full = await prepare(service, id, { messageID: `m-${id}`, placement: 'chat.message' });
      expect(parseBody(full).skill_references).toBeUndefined();
      const again = await prepare(service, id, { placement: 'tool.execute.after', callID: `c-${id}`, visibleVersion: full.version });
      expect(again.unchanged === true || parseBody(again).skill_references === undefined).toBe(true);
    }
  });

  it('resends after compaction (compaction text itself carries no block) and resets delivery state', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    await load(service, 'recon-1', 'synth-small');
    const first = await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(parseBody(first).skill_references.files).toHaveLength(2);

    const compact = parseBody(await prepare(service, 'recon-1', { placement: 'compacting' }));
    expect(compact.mode).toBe('full');
    expect(compact.skill_references).toBeUndefined();

    // History was replaced: no visible version; the next projection is full and carries the block again, once.
    const after = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(after)).toMatchObject({ mode: 'full' });
    expect(parseBody(after).skill_references.files.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    await expect(prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: after.version })).resolves.toEqual({ version: after.version, unchanged: true });
  });

  it('keeps the block within 24 KB by whole files in alphabetical order and lists the rest', async () => {
    const { skillRoot, service } = makeFixture();
    const big = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
    writeSkill(skillRoot, 'synth-big', { 'c-third.md': big('c', 10_000), 'a-first.md': big('a', 10_000), 'b-second.md': big('b', 10_000), 'd-fourth.md': big('d', 100) });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    // r36: a Skill over 24 KB is never blind-filled without a naming (every file is only listed); a multi-file naming keeps the cap rules.
    (service as any).recordDispatchText('recon-1', 'read a-first, b-second, c-third and d-fourth');
    await load(service, 'recon-1', 'synth-big');
    const body = parseBody(await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version }));
    const sent = body.skill_references.files;
    expect(sent.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    for (const f of sent) { expect(f.bytes).toBe(10_000); expect(Buffer.byteLength(f.content, 'utf8')).toBe(10_000); expect(f.content.endsWith('x')).toBe(true); }
    expect(sent.reduce((n: number, f: any) => n + f.bytes, 0)).toBeLessThanOrEqual(24 * 1024);
    // Whole-file prefix rule: once a file does not fit, it and every later file are listed (read path unchanged), never truncated.
    expect(body.skill_references.remaining).toBe('remaining: synth-big/c-third.md, synth-big/d-fourth.md');
  });

  it('counts UTF-8 bytes (not characters) against the cap', async () => {
    const { skillRoot, service } = makeFixture();
    const cjk = (n: number) => '測'.repeat(n);
    writeSkill(skillRoot, 'synth-cjk', { 'a.md': cjk(5000), 'b.md': cjk(3200), 'c.md': 'tail' });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    // 24,604 UTF-8 bytes (8,204 characters) is over the cap: named explicitly so the whole-file cap rule (not the r36 listing) applies.
    (service as any).recordDispatchText('recon-1', 'read a.md, b.md and c.md');
    await load(service, 'recon-1', 'synth-cjk');
    const body = parseBody(await prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version }));
    expect(body.skill_references.files.map((f: any) => [f.file, f.bytes])).toEqual([['a.md', 15000]]);
    expect(body.skill_references.remaining).toBe('remaining: synth-cjk/b.md, synth-cjk/c.md');
  });

  it('handles missing, empty and unreadable references without a block or a failure', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-norefs');
    writeSkill(skillRoot, 'synth-empty', { 'empty.md': '', 'blank.md': ' \n' });
    mkdirSync(join(skillRoot, 'synth-empty', 'references', 'dir.md'));
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(service, 'recon-1', 'synth-norefs');
    loadQuiet(service, 'recon-1', 'synth-empty');
    await expect(prepare(service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
  });

  it('is fully off with context.skillReferences:false and leaves versions untouched', async () => {
    const off = makeFixture({ context: { skillReferences: false } });
    const on = makeFixture();
    for (const f of [off, on]) writeSkill(f.skillRoot, 'synth-small', small);
    const fullOff = await prepare(off.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const fullOn = await prepare(on.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(off.service, 'recon-1', 'synth-small');
    loadQuiet(on.service, 'recon-1', 'synth-small');
    await expect(prepare(off.service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: fullOff.version })).resolves.toEqual({ version: fullOff.version, unchanged: true });
    const withBlock = await prepare(on.service, 'recon-1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: fullOn.version });
    expect(withBlock.version).toBe(fullOn.version);
    expect(parseBody(withBlock).skill_references.files).toHaveLength(2);
    // The compaction / full path of the disabled run never carries it either.
    expect(parseBody(await prepare(off.service, 'recon-1', { messageID: 'm2', placement: 'chat.message' })).skill_references).toBeUndefined();
    expect(off.service.audit.filter(a => a.op === 'context.presented').every(a => (a.detail as any).skill_references === undefined)).toBe(true);
  });

  it('presence of the block never changes the projection version (same state, with and without)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    await load(service, 'recon-1', 'synth-small');
    const withBlock = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const without = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(withBlock).skill_references).toBeDefined();
    expect(parseBody(without).skill_references).toBeUndefined();
    expect(withBlock.version).toBe(without.version);
  });

  it('reference role: block after load, supplement on an unchanged version, once, never in compaction text', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    const full = await prepare(service, 'ref-x1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(full).skill_references).toBeUndefined();
    await load(service, 'ref-x1', 'synth-small');
    const res = await prepare(service, 'ref-x1', { placement: 'tool.execute.after', callID: 'c1', visibleVersion: full.version });
    expect(res.version).toBe(full.version);
    expect(res.supplement).toBe(true);
    expect(parseBody(res)).toMatchObject({ mode: 'delta', base_version: full.version });
    expect(parseBody(res).method_index).toBeUndefined();
    expect(parseBody(res).skill_references.files.map((f: any) => f.file)).toEqual(['a-first.md', 'b-second.md']);
    await service.handle('ref-x1', 'model.call', {
      agent: 'reference', provider: 'stub', model: 'scripted', messageID: 'm2',
      contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }]
    });
    expect(presentedDetail(service, 'ref-x1').skill_references).toMatchObject({ count: 2 });
    await expect(prepare(service, 'ref-x1', { placement: 'tool.execute.after', callID: 'c2', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    const compact = parseBody(await prepare(service, 'ref-x1', { placement: 'compacting' }));
    expect(compact.skill_references).toBeUndefined();
    const after = parseBody(await prepare(service, 'ref-x1', { messageID: 'm3', placement: 'chat.message' }));
    expect(after.skill_references.files).toHaveLength(2);
  });

  it('reads reference bodies once per run (cached at load; later file edits are not picked up)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-small', small);
    await load(service, 'recon-1', 'synth-small');
    await (service as any).skillReferenceFiles('synth-small');
    writeFileSync(join(skillRoot, 'synth-small', 'references', 'a-first.md'), 'changed after load\n');
    const body = parseBody(await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' }));
    expect(body.skill_references.files[0].content).toBe(small['a-first.md']);
  });
});

describe('Suite F: dispatch-named skill_references (closed-set file names, per-file delivery)', () => {
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Synthetic skill ${name}. Second sentence.\n---\nbody\n`;
  function writeSkill(skillRoot: string, name: string, refs: Record<string, string>) {
    mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
    writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name));
    for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
  }
  const body = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
  // Mirrors the shape that motivated the change: 8 files, 7 KB each (56 KB > 24 KB); the first three alone nearly fill the cap.
  const eight = () => Object.fromEntries(['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => [`${n}.md`, body(n, 7000)]));
  const loadQuiet = (service: ControlService, session: string, name: string) =>
    (service as any).recordCompletedSkill((service as any).bindings.get(session), name);
  const dispatchText = (service: ControlService, session: string, text: string) => (service as any).recordDispatchText(session, text);
  const files = (res: any) => parseBody(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`);
  const next = (service: ControlService, session: string, visible: string, n: string) =>
    prepare(service, session, { placement: 'tool.execute.after', callID: n, visibleVersion: visible });

  it('matchDispatchReferenceNames is a strict closed-set, boundary-checked match in order of first appearance', () => {
    const refs = ['auth', 'auth-jwt', 'template-and-expression', 'xxe-and-xml-parsers', 'a.b'];
    expect(matchDispatchReferenceNames('see xxe-and-xml-parsers then template-and-expression.md', refs)).toEqual(['xxe-and-xml-parsers', 'template-and-expression']);
    // Part-of-a-longer-name never matches.
    expect(matchDispatchReferenceNames('auth-jwt-extra, myauth, auth_x, 2template-and-expression', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('use auth-jwt, not auth.', refs)).toEqual(['auth-jwt', 'auth']);
    // `.md` suffix, path prefix and sentence punctuation are fine; unknown names and traversal strings are ignored; repeats de-duplicated.
    expect(matchDispatchReferenceNames('read references/auth-jwt.md, (auth-jwt) and `auth-jwt`', refs)).toEqual(['auth-jwt']);
    expect(matchDispatchReferenceNames('../../etc/passwd references/../secret.md nothing-here', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('a.b', refs)).toEqual(['a.b']);
    expect(matchDispatchReferenceNames('axb', refs)).toEqual([]);
    expect(matchDispatchReferenceNames('', refs)).toEqual([]);
  });

  it('assembleSkillReferences reports delivered files and lists the unnamed rest after the targeted files', () => {
    const f = (file: string, bytes: number) => ({ file, bytes, content: 'x'.repeat(bytes) });
    const out = assembleSkillReferences([{ name: 's', files: [f('b.md', 10)], listed: [f('a.md', 5), f('c.md', 5)], targeted: true }])!;
    expect(out.block.files.map(x => x.file)).toEqual(['b.md']);
    expect(out.block.preamble).toBeUndefined();
    expect(out.block.remaining).toBe('remaining: s/a.md, s/c.md');
    expect(out).toMatchObject({ count: 1, bytes: 10, targeted: true, delivered: [{ name: 's', file: 'b.md', trigger: 'load' }] });
    expect(assembleSkillReferences([{ name: 's', files: [f('a.md', 5)] }])!.targeted).toBe(false);
    // A dispatch-triggered group adds the fixed preamble and marks its delivered files.
    const dispatch = assembleSkillReferences([{ name: 's', files: [f('n.md', 5)], targeted: true, trigger: 'dispatch' }])!;
    expect(dispatch.block.preamble).toContain('SKILL.md');
    expect(dispatch.delivered).toEqual([{ name: 's', file: 'n.md', trigger: 'dispatch' }]);
  });

  it('delivers only the named file when it sits beyond the alphabetical 24 KB prefix; the other 7 are listed', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'Please check the template-and-expression reference for this question.');
    loadQuiet(service, 'recon-1', 'synth-web');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(res.supplement).toBe(true);
    expect(res.version).toBe(full.version);
    expect(files(res)).toEqual(['synth-web/template-and-expression.md']);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references)
      .toEqual({ count: 1, bytes: 7000, targeted: true, files: ['synth-web/template-and-expression.md'], triggers: ['load'] });
    // Nothing more once delivered, and no new naming means no re-send (model admission may move the version; the block never reappears).
    expect(parseBody(await next(service, 'recon-1', res.version, 'c2')).skill_references).toBeUndefined();
  });

  it('delivers several named files in order of appearance up to 24 KB and lists the overflow and the rest', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'solver-1', 'compare xxe-and-xml-parsers, ssrf-http.md, template-and-expression and injection');
    loadQuiet(service, 'solver-1', 'synth-web');
    const res = await next(service, 'solver-1', full.version, 'c1');
    const sent = parseBody(res).skill_references;
    expect(sent.files.map((f: any) => f.file)).toEqual(['xxe-and-xml-parsers.md', 'ssrf-http.md', 'template-and-expression.md']);
    expect(sent.files.reduce((n: number, f: any) => n + f.bytes, 0)).toBeLessThanOrEqual(24 * 1024);
    expect(sent.remaining).toBe('remaining: ' + ['injection', 'auth-jwt', 'deser', 'file-upload', 'node-client'].map(n => `synth-web/${n}.md`).join(', '));
    // The overflowed named file is not re-sent by itself on the next projection (no new dispatch naming it).
    await expect(next(service, 'solver-1', full.version, 'c2')).resolves.toEqual({ version: full.version, unchanged: true });
  });

  it('delivers dispatch-named files of a Skill the session never loaded (trigger dispatch, preamble, no fallback)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-small', { 'a-first.md': 'alpha\n', 'b-second.md': 'beta\n' });
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'read template-and-expression and a-first');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(res.supplement).toBe(true);
    // Dispatch groups follow loaded ones and run in installed (alphabetical) order; named files only, the unnamed rest listed.
    expect(files(res)).toEqual(['synth-small/a-first.md', 'synth-web/template-and-expression.md']);
    expect(parseBody(res).skill_references.preamble).toContain('SKILL.md');
    expect(parseBody(res).skill_references.remaining).toBe('remaining: synth-small/b-second.md, ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references)
      .toEqual({ count: 2, bytes: Buffer.byteLength('alpha\n') + 7000, targeted: true, files: ['synth-small/a-first.md', 'synth-web/template-and-expression.md'], triggers: ['dispatch', 'dispatch'] });
    // No new naming: nothing more to send (the model call moves the version; the block never reappears).
    expect(parseBody(await next(service, 'recon-1', full.version, 'c2')).skill_references).toBeUndefined();
    // A Skill already dispatch-delivered never falls back to the alphabetical prefix when loaded afterwards: only fresh namings.
    loadQuiet(service, 'recon-1', 'synth-small');
    expect(parseBody(await next(service, 'recon-1', full.version, 'c3')).skill_references).toBeUndefined();
  });

  it('lists every file of a Skill over 24 KB (no alphabetical blind fill) when the dispatch names no reference file (r36)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'investigate the login flow; mention of auth, jwt and templates alone must not match');
    loadQuiet(service, 'recon-1', 'synth-web');
    const res = await next(service, 'recon-1', full.version, 'c1');
    expect(files(res)).toEqual([]);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await service.handle('recon-1', 'model.call', { agent: 'recon', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references).toEqual({ count: 0, bytes: 0, targeted: false, files: [], triggers: [] });
  });

  it('supplements a later-named file once after a resume dispatch, for both an alphabetical-prefix and a targeted first delivery', async () => {
    for (const first of ['', 'template-and-expression']) {
      const { skillRoot, service } = makeFixture();
      writeSkill(skillRoot, 'synth-web', eight());
      const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
      if (first) dispatchText(service, 'recon-1', `use ${first}`);
      loadQuiet(service, 'recon-1', 'synth-web');
      const a = await next(service, 'recon-1', full.version, 'c1');
      expect(files(a)).toEqual(first ? ['synth-web/template-and-expression.md'] : []);
      await expect(next(service, 'recon-1', full.version, 'c2')).resolves.toEqual({ version: full.version, unchanged: true });

      // A resume dispatch names a file that fell into `remaining` (and one already delivered): only the new file is sent, once, as a supplement.
      dispatchText(service, 'recon-1', `now also read ${first || 'auth-jwt'} and xxe-and-xml-parsers.md`);
      const b = await next(service, 'recon-1', full.version, 'c3');
      expect(b.supplement).toBe(true);
      expect(b.version).toBe(full.version);
      expect(parseBody(b).mode).toBe('delta');
      // r36: after an unnamed listing-only first delivery both named files are new; after a targeted one only the new file is.
      expect(files(b)).toEqual(first ? ['synth-web/xxe-and-xml-parsers.md'] : ['synth-web/auth-jwt.md', 'synth-web/xxe-and-xml-parsers.md']);
      await expect(next(service, 'recon-1', full.version, 'c4')).resolves.toEqual({ version: full.version, unchanged: true });
      // A resume that names nothing new sends nothing.
      dispatchText(service, 'recon-1', 'continue with the same files');
      await expect(next(service, 'recon-1', full.version, 'c5')).resolves.toEqual({ version: full.version, unchanged: true });
    }
  });

  it('re-sends after compaction from the accumulated namings, or the fallback when none exist', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'recon-1', 'synth-web');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    dispatchText(service, 'recon-1', 'and template-and-expression');
    expect(files(await next(service, 'recon-1', full.version, 'c2'))).toEqual(['synth-web/template-and-expression.md']);

    expect(parseBody(await prepare(service, 'recon-1', { placement: 'compacting' })).skill_references).toBeUndefined();
    const after = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(parseBody(after).mode).toBe('full');
    expect(files(after)).toEqual(['synth-web/xxe-and-xml-parsers.md', 'synth-web/template-and-expression.md']);
    await expect(next(service, 'recon-1', after.version, 'c3')).resolves.toEqual({ version: after.version, unchanged: true });

    const nameless = makeFixture();
    writeSkill(nameless.skillRoot, 'synth-web', eight());
    const f2 = await prepare(nameless.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(nameless.service, 'recon-1', 'synth-web');
    const listed = await next(nameless.service, 'recon-1', f2.version, 'c1');
    expect(files(listed)).toEqual([]);
    expect(parseBody(listed).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    await prepare(nameless.service, 'recon-1', { placement: 'compacting' });
    const relisted = await prepare(nameless.service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(files(relisted)).toEqual([]);
    expect(parseBody(relisted).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
  });

  it('keeps dispatch namings per session and never delivers to coordinator, engineer or recovery-critic', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    const full2 = await prepare(service, 'recon-2', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'recon-1', 'synth-web');
    loadQuiet(service, 'recon-2', 'synth-web');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    // The other session loaded the same Skill but was never told about that file: the r36 listing, not recon-1's naming.
    const other = await next(service, 'recon-2', full2.version, 'c1');
    expect(files(other)).toEqual([]);
    expect(parseBody(other).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    for (const id of ['root', 'engineer-1', 'critic-1']) {
      dispatchText(service, id, 'use xxe-and-xml-parsers');
      (service as any).sessionSkillLoads.set(id, { sessionID: id, challengeId: 'X', role: 'recon', skills: ['synth-web'], order: 99 });
      const f = await prepare(service, id, { messageID: `m-${id}`, placement: 'chat.message' });
      expect(parseBody(f).skill_references).toBeUndefined();
    }
  });

  it('collects dispatch text from the creating task call and from a task_id resume (real dispatch path)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const sessions: Record<string, { parentID: string; agent: string }> = { 'recon-new': { parentID: 'root', agent: 'recon' } };
    const client = (service as any).options.client;
    client.session.get = async ({ sessionID }: any) => ({ data: { id: sessionID, ...sessions[sessionID] } });
    client.session.messages = async ({ sessionID }: any) => ({ data: sessionID === 'root'
      ? [{ info: { id: 'd', sessionID: 'root', role: 'user' }, parts: service.audit.filter(r => r.op === 'dispatch.register').map(r => ({ type: 'tool', tool: 'task', callID: (r.detail as any).callID, state: { metadata: { sessionId: 'recon-new' } } })) }]
      : [] });
    await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { challenge: 'X', role: 'recon' } });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'create-1', args: { subagent_type: 'recon', description: 'dispatch', prompt: 'Start with references/template-and-expression.md' } });
    await service.handle('root', 'tool.after', { tool: 'task', callID: 'create-1', metadata: { sessionId: 'recon-new' } });
    await service.handle('recon-new', 'chat.message', { agent: 'recon' });
    expect((service as any).dispatchTexts.get('recon-new').map((t: any) => t.text).join('\n')).toContain('template-and-expression.md');

    const first = await prepare(service, 'recon-new', { messageID: 'm1', placement: 'chat.message' });
    // The creating task already named the file: the first projection delivers it without any skill load (trigger dispatch).
    expect(files(first)).toEqual(['synth-web/template-and-expression.md']);
    expect(parseBody(first).skill_references.preamble).toContain('SKILL.md');
    // A real skill load of the same Skill afterwards adds nothing: the dispatch delivery already covered its named file
    // (the load tool event moves the version; the delta carries no block).
    await service.handle('recon-new', 'process.event', { part: { type: 'tool', sessionID: 'recon-new', messageID: 'mm', callID: 'sk1', tool: 'skill', state: { status: 'completed', input: { name: 'synth-web' }, output: 'loaded' } } });
    expect(parseBody(await next(service, 'recon-new', first.version, 'c1')).skill_references).toBeUndefined();

    await service.handle('root', 'tool.after', { tool: 'task', callID: 'create-1', metadata: { parentSessionId: 'root', sessionId: 'recon-new' } });
    for (const e of (service as any).executions.values()) if (e.childID === 'recon-new') e.state = 'completed';
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'resume-1', args: { subagent_type: 'recon', task_id: 'recon-new', prompt: 'Next, xxe-and-xml-parsers' } });
    const b = await next(service, 'recon-new', first.version, 'c2');
    expect(files(b)).toEqual(['synth-web/xxe-and-xml-parsers.md']);
  });
});

describe('Suite G: dispatch-triggered delivery without a skill load (r10 discretionary-gate fix)', () => {
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Synthetic skill ${name}. Second sentence.\n---\nbody\n`;
  function writeSkill(skillRoot: string, name: string, refs: Record<string, string>) {
    mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
    writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name));
    for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
  }
  const body = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
  const eight = () => Object.fromEntries(['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => [`${n}.md`, body(n, 7000)]));
  const loadQuiet = (service: ControlService, session: string, name: string) =>
    (service as any).recordCompletedSkill((service as any).bindings.get(session), name);
  const dispatchText = (service: ControlService, session: string, text: string) => (service as any).recordDispatchText(session, text);
  const files = (res: any) => parseBody(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`);
  const next = (service: ControlService, session: string, visible: string, n: string) =>
    prepare(service, session, { placement: 'tool.execute.after', callID: n, visibleVersion: visible });

  it('delivers nothing when no reference is named; a later load of a Skill over 24 KB lists every file (r36)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'investigate the login flow; no reference file names here');
    await expect(next(service, 'recon-1', full.version, 'c1')).resolves.toEqual({ version: full.version, unchanged: true });
    loadQuiet(service, 'recon-1', 'synth-web');
    const res = await next(service, 'recon-1', full.version, 'c2');
    expect(files(res)).toEqual([]);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    expect(parseBody(res).skill_references.preamble).toBeUndefined();
  });

  it('mixed block: loaded fallback files first, dispatch-named files of an unloaded Skill after, with triggers and preamble', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-small', { 'a-first.md': 'alpha\n', 'b-second.md': 'beta\n' });
    const full = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    loadQuiet(service, 'solver-1', 'synth-small');
    dispatchText(service, 'solver-1', 'also see template-and-expression');
    const res = await next(service, 'solver-1', full.version, 'c1');
    expect(files(res)).toEqual(['synth-small/a-first.md', 'synth-small/b-second.md', 'synth-web/template-and-expression.md']);
    expect(parseBody(res).skill_references.preamble).toContain('SKILL.md');
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references.triggers)
      .toEqual(['load', 'load', 'dispatch']);
  });

  it('compaction resets dispatch deliveries and re-sends the accumulated namings', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    dispatchText(service, 'recon-1', 'and template-and-expression');
    expect(files(await next(service, 'recon-1', full.version, 'c2'))).toEqual(['synth-web/template-and-expression.md']);
    expect(parseBody(await prepare(service, 'recon-1', { placement: 'compacting' })).skill_references).toBeUndefined();
    const after = await prepare(service, 'recon-1', { messageID: 'm2', placement: 'chat.message' });
    expect(files(after)).toEqual(['synth-web/xxe-and-xml-parsers.md', 'synth-web/template-and-expression.md']);
    await expect(next(service, 'recon-1', after.version, 'c3')).resolves.toEqual({ version: after.version, unchanged: true });
  });

  it('dispatch deliveries never enter sessionSkillLoads or prior_skills', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const full = await prepare(service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'recon-1', 'use xxe-and-xml-parsers');
    expect(files(await next(service, 'recon-1', full.version, 'c1'))).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    expect((service as any).sessionSkillLoads.size).toBe(0);
    // A later same-challenge same-role session still gets no prior_skills: nothing was ever loaded.
    const first2 = await prepare(service, 'recon-2', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(first2).prior_skills).toBeUndefined();
  });

  it('is fully off with context.skillReferences:false', async () => {
    const off = makeFixture({ context: { skillReferences: false } });
    writeSkill(off.skillRoot, 'synth-web', eight());
    const full = await prepare(off.service, 'recon-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(off.service, 'recon-1', 'use xxe-and-xml-parsers');
    await expect(next(off.service, 'recon-1', full.version, 'c1')).resolves.toEqual({ version: full.version, unchanged: true });
    expect(off.service.audit.filter(a => a.op === 'context.presented').every(a => (a.detail as any).skill_references === undefined)).toBe(true);
  });
});

describe('Suite H: peer-triggered delivery from a same-challenge working-role load (r12 relay fix)', () => {
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Synthetic skill ${name}. Second sentence.\n---\nbody\n`;
  function writeSkill(skillRoot: string, name: string, refs: Record<string, string>) {
    mkdirSync(join(skillRoot, name, 'references'), { recursive: true });
    writeFileSync(join(skillRoot, name, 'SKILL.md'), skillMd(name));
    for (const [file, content] of Object.entries(refs)) writeFileSync(join(skillRoot, name, 'references', file), content);
  }
  const body = (tag: string, bytes: number) => `# ${tag}\n` + 'x'.repeat(bytes - tag.length - 3);
  const eight = () => Object.fromEntries(['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => [`${n}.md`, body(n, 7000)]));
  const loadQuiet = (service: ControlService, session: string, name: string) =>
    (service as any).recordCompletedSkill((service as any).bindings.get(session), name);
  const dispatchText = (service: ControlService, session: string, text: string) => (service as any).recordDispatchText(session, text);
  const files = (res: any) => parseBody(res).skill_references?.files?.map((f: any) => `${f.name}/${f.file}`);
  const next = (service: ControlService, session: string, visible: string, n: string) =>
    prepare(service, session, { placement: 'tool.execute.after', callID: n, visibleVersion: visible });

  it('a reference-role load of the same challenge reaches the solver as trigger peer; a Skill over 24 KB is only listed (r36)', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const solverFull = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    expect(parseBody(solverFull).skill_references).toBeUndefined();
    // The coordinator delegates knowledge to the reference role (r12 shape): the load happens in ref-x1, not solver-1.
    loadQuiet(service, 'ref-x1', 'synth-web');
    const res = await next(service, 'solver-1', solverFull.version, 'c1');
    expect(res.supplement).toBe(true);
    expect(files(res)).toEqual([]);
    expect(parseBody(res).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
    expect(parseBody(res).skill_references.preamble).toContain('SKILL.md');
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references)
      .toEqual({ count: 0, bytes: 0, targeted: false, files: [], triggers: [] });
    // One-shot for the receiving session; the peer load never enters its own load history.
    // (The model.call above moves the version, so the next projection is a delta; assert no block, not unchanged.)
    expect((service as any).sessionSkillLoads.get('solver-1')).toBeUndefined();
    expect(parseBody(await next(service, 'solver-1', solverFull.version, 'c2')).skill_references).toBeUndefined();
  });

  it('peer load plus the receiving session naming a file stays targeted (load-path rules); a self-load keeps trigger load', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    writeSkill(skillRoot, 'synth-other', { 'z.md': 'zeta\n' });
    const solverFull = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    dispatchText(service, 'solver-1', 'use xxe-and-xml-parsers');
    loadQuiet(service, 'ref-x1', 'synth-web');
    const res = await next(service, 'solver-1', solverFull.version, 'c1');
    expect(files(res)).toEqual(['synth-web/xxe-and-xml-parsers.md']);
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm2', contextDeliveries: [{ version: res.version, placement: 'tool.execute.after', callID: 'c1' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references).toMatchObject({ targeted: true, triggers: ['peer'] });
    // The session itself loads the same Skill afterwards: nothing new arrives (supplement path, no fallback re-delivery).
    loadQuiet(service, 'solver-1', 'synth-web');
    expect(parseBody(await next(service, 'solver-1', solverFull.version, 'c2')).skill_references).toBeUndefined();
    // A different Skill loaded by the session itself still arrives with trigger load.
    loadQuiet(service, 'solver-1', 'synth-other');
    const res2 = await next(service, 'solver-1', solverFull.version, 'c3');
    expect(files(res2)).toEqual(['synth-other/z.md']);
    await service.handle('solver-1', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 'm3', contextDeliveries: [{ version: res2.version, placement: 'tool.execute.after', callID: 'c3' }] });
    expect((service.audit.filter(a => a.op === 'context.presented').at(-1)!.detail as any).skill_references.triggers).toEqual(['load']);
  });

  it('peer loads stay per challenge and never reach coordinator, engineer or critic sessions', async () => {
    const { skillRoot, service } = makeFixture();
    writeSkill(skillRoot, 'synth-web', eight());
    const solverFull = await prepare(service, 'solver-1', { messageID: 'm1', placement: 'chat.message' });
    // Y-challenge and non-working-role loads must not deliver to solver-1 (challenge X).
    loadQuiet(service, 'ref-y1', 'synth-web');
    loadQuiet(service, 'root', 'synth-web');
    loadQuiet(service, 'engineer-1', 'synth-web');
    loadQuiet(service, 'critic-1', 'synth-web');
    await expect(next(service, 'solver-1', solverFull.version, 'c1')).resolves.toEqual({ version: solverFull.version, unchanged: true });
    // The same challenge's recon load does.
    loadQuiet(service, 'recon-2', 'synth-web');
    const relayed = await next(service, 'solver-1', solverFull.version, 'c2');
    expect(files(relayed)).toEqual([]);
    expect(parseBody(relayed).skill_references.remaining).toBe('remaining: ' + ['auth-jwt', 'deser', 'file-upload', 'injection', 'node-client', 'ssrf-http', 'template-and-expression', 'xxe-and-xml-parsers'].map(n => `synth-web/${n}.md`).join(', '));
  });
});
