import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { collectLayer } from '../../apps/launcher/src/launch.js';
import { loadInstalledSkills, MAX_SKILL_REFERENCES, METHOD_INDEX_MAX_BYTES, PRIOR_SKILL_NOTE } from '../../apps/launcher/src/method-index.js';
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
    writeFileSync(join(root, 'valid-skill', 'references', 'a-ref.md'), '# A\n');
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
      line: 'valid-skill — First sentence here. [refs: a-ref, b-ref]'
    });
  });

  it('loads real product skills via collectLayer within the method_index byte cap', async () => {
    const root = makeTempDir('real-skills-');
    const skillRoot = join(root, 'skills');
    await copyRealSkillsTo(skillRoot);

    const installed = await loadInstalledSkills(skillRoot);
    expect(installed.map(s => s.name)).toEqual([
      'python-runtime-diagnosis',
      'recon-investigation',
      'web-cve-playbook',
      'web-exploitation',
      'web-session-diagnosis'
    ]);
    expect(installed.find(s => s.name === 'recon-investigation')!.references).toEqual(['clue-map']);
    expect(installed.find(s => s.name === 'web-cve-playbook')!.references).toEqual([
      'cve-http-proxy-auth',
      'cve-java-jvm',
      'cve-js-node',
      'cve-python-php'
    ]);
    expect(installed.find(s => s.name === 'web-exploitation')!.references).toEqual([
      'auth-jwt-and-access',
      'deserialization-and-chains',
      'file-upload-and-path',
      'injection-sql-nosql-cmd',
      'node-and-client-side',
      'ssrf-and-http-parsing',
      'template-and-expression',
      'xxe-and-xml-parsers'
    ]);
    for (const skill of installed) {
      expect(skill.references.length).toBeLessThanOrEqual(MAX_SKILL_REFERENCES);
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
      method_index_count: 5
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
      method_index_count: 5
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
      method_index_count: 5
    });

    // 5. Excluded roles never receive method_index
    const engFull = parseBody(await prepare(service, 'engineer-1', { messageID: 'em1', placement: 'chat.message' }));
    expect(engFull.method_index).toBeUndefined();
    const criticFull = parseBody(await prepare(service, 'critic-1', { messageID: 'crm1', placement: 'chat.message' }));
    expect(criticFull.method_index).toBeUndefined();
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
    expect(coord.method_index).toHaveLength(5);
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
    expect(skillDirs).toEqual([
      'python-runtime-diagnosis',
      'recon-investigation',
      'web-cve-playbook',
      'web-exploitation',
      'web-session-diagnosis'
    ]);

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

    for (const newSkill of ['web-exploitation', 'web-cve-playbook']) {
      const text = readFileSync(join(skillsDir, newSkill, 'SKILL.md'), 'utf8');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(6144);
      expect(text.split(/\r?\n/).length).toBeLessThanOrEqual(120);
      expect(text).toContain('read');
    }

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
    expect(webRefs).toHaveLength(8);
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
