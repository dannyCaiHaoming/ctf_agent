import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { collectLayer } from '../../apps/launcher/src/launch.js';
import { formatMethodIndex, loadInstalledSkills, METHOD_INDEX_MAX_BYTES, type InstalledSkill } from '../../apps/launcher/src/method-index.js';
import {
  detectOfflineKnowledgeCandidates, fitOfflineKnowledgeBlock, OFFLINE_GUIDANCE_SKILLS, OFFLINE_KNOWLEDGE_ADVISORY_NOTE,
  OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES, OFFLINE_REASON_CODES, summarizeKnowledgeLifecycle, summarizeOfflineCandidateAudit,
  type OfflineKnowledgeBlock
} from '../../apps/launcher/src/offline-knowledge-guidance.js';
import type { ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import type { PreparedChallenge } from '../../apps/launcher/src/run-prep.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRODUCT_DIR = join(REPO_ROOT, 'product');
const HEADER = '[CTF investigation context]\n';
const WEB_SKILLS = ['web-exploitation', 'web-cve-playbook', 'web-session-diagnosis', 'python-runtime-diagnosis', 'recon-investigation'];

const tempDirs: string[] = [];
const stores: ExperienceStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const makeTempDir = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir; };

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
  const root = mkdtempSync(join(tmpdir(), 'okg-skills-'));
  try {
    await copyRealSkillsTo(join(root, 'skills'));
    realSkills = await loadInstalledSkills(join(root, 'skills'));
  } finally { rmSync(root, { recursive: true, force: true }); }
  return realSkills;
}

// ---- Synthetic, inert sample bytes (never executed; only prefixes are probed). ----
function elf(cls: 1 | 2 = 2): Buffer { const b = Buffer.alloc(cls === 2 ? 64 : 52); b.set([0x7f, 0x45, 0x4c, 0x46, cls, 1, 1]); return b; }
function zip(entries: string[], pad = 0): Buffer {
  const local = Buffer.concat(entries.map(name => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(22), Buffer.from(name)])));
  const central = Buffer.concat(entries.map(name => Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02]), Buffer.alloc(42), Buffer.from(name)])));
  return Buffer.concat([local, Buffer.alloc(pad), central, Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
}
/** ZIP whose first local entry is plain, while the JAR/APK marker sits only in the tail (central directory) past the 8,192-byte prefix. */
function zipMarkerOnlyInTail(marker: string): Buffer {
  const head = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(22), Buffer.from('a.txt')]);
  const central = Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02]), Buffer.alloc(42), Buffer.from(marker)]);
  return Buffer.concat([head, Buffer.alloc(20_000), central, Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
}
function tar(): Buffer { const b = Buffer.alloc(1024); b.write('data.txt', 0); b.write('ustar', 257, 'latin1'); return b; }
const gzip = () => Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 3, 1, 2, 3, 4]);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const pcap = () => Buffer.concat([Buffer.from([0xd4, 0xc3, 0xb2, 0xa1]), Buffer.alloc(20)]);
function randomBytes(seed: string, n: number): Buffer {
  const out: Buffer[] = []; let h = Buffer.from(seed);
  while (Buffer.concat(out).length < n) { h = createHash('sha256').update(h).digest(); out.push(h); }
  return Buffer.concat(out).subarray(0, n);
}

type Files = Record<string, Buffer | string>;
function makeChallenge(id: string, files: Files, target: PreparedChallenge['target'] = null): PreparedChallenge {
  const dir = join(makeTempDir(`okg-${id}-`), 'materials');
  mkdirSync(dir, { recursive: true });
  const materials = Object.entries(files).map(([name, content]) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    writeFileSync(join(dir, name), bytes);
    return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  });
  return { id, title: null, target, reachability: null, materials, materialsDir: dir };
}
const detect = async (files: Files, target: PreparedChallenge['target'] = null) => detectOfflineKnowledgeCandidates(makeChallenge('t', files, target), await installedSkills());
const bySkill = (block: OfflineKnowledgeBlock | undefined, skill: string) => block?.candidates.find(c => c.skill === skill);
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const WEB_TARGET = { protocol: 'http', url: 'http://127.0.0.1:8080/' } as unknown as PreparedChallenge['target'];

describe('V3-P2 detector: seven synthetic material classes', () => {
  it('1. compiled binary (ELF64) -> reverse-binary-analysis / binary-format-and-static-analysis', async () => {
    const block = await detect({ 'statement.md': 'Describe what the provided module does.', 'module': elf(2) });
    expect(block).toEqual({ advisory: true, note: OFFLINE_KNOWLEDGE_ADVISORY_NOTE, candidates: [
      { skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis'], reasons: ['magic_elf64'], files: ['module'] }
    ] });
    expect(bySkill(await detect({ 'lib32': elf(1) }), 'reverse-binary-analysis')!.reasons).toEqual(['magic_elf32']);
  });

  it('2. archives (ZIP / TAR / GZIP) -> misc-forensics-analysis / archive-and-metadata-analysis', async () => {
    const block = await detect({ 'bundle.zip': zip(['a.txt']), 'pack.tar': tar(), 'logs.gz': gzip() });
    expect(block!.candidates).toEqual([
      { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis'], reasons: ['magic_zip', 'magic_gzip', 'magic_tar'], files: ['bundle.zip', 'pack.tar', 'logs.gz'] }
    ]);
  });

  it('3. explicit offline crypto / number-theory task (target === null) -> crypto-mathematics-analysis refs', async () => {
    const crypto = await detect({ 'statement.md': 'An RSA modulus n = 0xC0FFEE1234567890ABCDEF01 and ciphertext c = 123456789012345 are given in the text. Recover the plaintext integer.' });
    expect(crypto!.candidates).toEqual([{ skill: 'crypto-mathematics-analysis', refs: ['cryptographic-primitives'], reasons: ['crypto_primitive_params'], files: ['statement.md'] }]);
    const math = await detect({ 'statement.md': '題目：求 17 的模逆 mod 3120，並用 CRT 解 x ≡ 2 (mod 3), x ≡ 3 (mod 5)。' });
    expect(math!.candidates).toEqual([{ skill: 'crypto-mathematics-analysis', refs: ['mathematical-computation-and-validation', 'number-theory-and-modular-arithmetic'], reasons: ['number_theory_params'], files: ['statement.md'] }]);
    const pem = await detect({ 'key.pem': '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----\n' });
    expect(bySkill(pem, 'crypto-mathematics-analysis')!.reasons).toContain('pem_block');
    // A statement of a challenge with a target is never scanned for crypto words (parameter files still are).
    expect(await detect({ 'statement.md': 'An RSA modulus n = 0xC0FFEE1234567890ABCDEF01 is used by the service.' }, WEB_TARGET)).toBeUndefined();
    expect(bySkill(await detect({ 'statement.md': 'see params', 'params.json': '{"modulus":"0xC0FFEE1234567890ABCDEF01","alg":"RSA"}' }, WEB_TARGET), 'crypto-mathematics-analysis')).toBeDefined();
  });

  it('4. mislabeled extensions (.txt that is ELF / ZIP) keep the true domain and add misc file-format-and-encoding with extension_mismatch', async () => {
    const block = await detect({ 'notes.txt': elf(2), 'report.txt': zip(['a.csv']) });
    expect(block!.candidates).toEqual([
      { skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis'], reasons: ['magic_elf64', 'extension_mismatch'], files: ['notes.txt'] },
      { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis', 'file-format-and-encoding'], reasons: ['magic_zip', 'extension_mismatch'], files: ['notes.txt', 'report.txt'] }
    ]);
    const pngIsElf = await detect({ 'photo.png': elf(2) });
    expect(bySkill(pngIsElf, 'misc-forensics-analysis')).toEqual({ skill: 'misc-forensics-analysis', refs: ['file-format-and-encoding'], reasons: ['extension_mismatch'], files: ['photo.png'] });
  });

  it('5. a multi-material bundle keeps all three domains in the fixed order reverse -> misc -> crypto', async () => {
    const block = await detect({ 'inspect.bin': elf(2), 'records.zip': zip(['input.b64']), 'modular.json': '{"p": 1000003, "q": 1000033, "task": "compute pow(7, 65537) mod p*q and the modular inverse"}' });
    expect(block!.candidates.map(c => c.skill)).toEqual([...OFFLINE_GUIDANCE_SKILLS]);
    expect(block!.candidates.flatMap(c => c.reasons)).not.toContain('extension_mismatch');
  });

  it('6. unrecognizable random bytes -> undefined (no field)', async () => {
    expect(await detect({ 'blob': randomBytes('okg-random-1', 4096), 'blob2.dat': randomBytes('okg-random-2', 300) })).toBeUndefined();
  });

  it('7. a simple offline text task -> undefined (no field)', async () => {
    expect(await detect({
      'statement.md': 'Read notes.txt and count how many lines mention apples. Reply with the number only.',
      'notes.txt': 'I like apples.\nBananas are yellow.\nApples and pears.\nThe weather is nice today.\n'
    })).toBeUndefined();
  });
});

describe('V3-P2 detector: boundaries', () => {
  it('.dat / .bin / no extension are generic: true magic hits without extension_mismatch', async () => {
    const block = await detect({ 'a.dat': elf(2), 'b.bin': zip(['x']), 'c': tar() });
    expect(block!.candidates.flatMap(c => c.reasons)).not.toContain('extension_mismatch');
    expect(block!.candidates.map(c => c.skill)).toEqual(['reverse-binary-analysis', 'misc-forensics-analysis']);
    expect(bySkill(block, 'misc-forensics-analysis')!.refs).toEqual(['archive-and-metadata-analysis']);
  });

  it('JAR / APK (META-INF/ or classes.dex, also only in the ZIP tail) keep both reverse bytecode and misc archive candidates', async () => {
    for (const files of <Files[]>[{ 'app.jar': zip(['META-INF/MANIFEST.MF', 'A.class']) }, { 'app.apk': zipMarkerOnlyInTail('classes.dex') }, { 'lib.zip': zipMarkerOnlyInTail('META-INF/MANIFEST.MF') }]) {
      const block = await detect(files);
      expect(block!.candidates).toEqual([
        { skill: 'reverse-binary-analysis', refs: ['bytecode-and-firmware-unpacking'], reasons: ['zip_jar_or_apk'], files: Object.keys(files) },
        { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis'], reasons: ['magic_zip'], files: Object.keys(files) }
      ]);
    }
    // A plain ZIP whose names are only beyond both bounded windows is not a JAR.
    expect(bySkill(await detect({ 'plain.zip': zipMarkerOnlyInTail('docs/readme.txt') }), 'reverse-binary-analysis')).toBeUndefined();
  });

  it('bytecode, PE, pcap, timestamped logs and explicit encodings map to their references; symlinks and files beyond the first 16 are never read', async () => {
    const cls = Buffer.alloc(16); cls.set([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61]);
    const pyc = Buffer.alloc(32); pyc.writeUInt16LE(3531, 0); pyc.set([0x0d, 0x0a], 2); pyc[16] = 0xe3;
    const pe = Buffer.alloc(256); pe.write('MZ', 0, 'latin1'); pe.writeUInt32LE(0x80, 0x3c); pe.write('PE\0\0', 0x80, 'latin1');
    const block = await detect({
      'Main.class': cls, 'mod.pyc': pyc, 'tool.exe': pe, 'cap.pcap': pcap(), 'pic.png': png(),
      'events.log': '2026-01-02T03:04:05Z start\n2026-01-02T03:04:06Z step\n2026-01-02T03:04:07Z stop\n',
      'hex.txt': '4f6666c96e655f68657821212121deadbeef00', 'b64.txt': 'U29tZSBzeW50aGV0aWMgdGV4dCBmb3IgdGVzdHM=\n',
      'pct.txt': '%41%42%43%44%45%46 then more', 'uni.txt': '\\u0041\\u0042\\u0043\\u0044 synthetic sample text'
    });
    expect(bySkill(block, 'reverse-binary-analysis')).toEqual({ skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis', 'bytecode-and-firmware-unpacking'],
      reasons: ['magic_pe', 'magic_java_class', 'magic_pyc'], files: ['Main.class', 'mod.pyc', 'tool.exe'] });
    expect(bySkill(block, 'misc-forensics-analysis')!.refs).toEqual(['archive-and-metadata-analysis', 'file-format-and-encoding', 'offline-log-and-pcap-analysis']);
    expect(bySkill(block, 'misc-forensics-analysis')!.reasons).toEqual(['magic_png', 'magic_pcap', 'timestamped_log', 'encoded_hex', 'encoded_base64', 'encoded_percent', 'encoded_unicode_escape']);

    const files: Files = {};
    for (let i = 0; i < 16; i++) files[`plain-${String(i).padStart(2, '0')}.md`] = 'nothing here';
    files['late.bin'] = elf(2);
    expect(await detect(files)).toBeUndefined();
    const linked = makeChallenge('sym', { 'real.md': 'x' });
    symlinkSync('/bin/sh', join(linked.materialsDir, 'link'));
    linked.materials.push({ name: 'link', sha256: '0', bytes: 1 });
    expect(await detectOfflineKnowledgeCandidates(linked, await installedSkills())).toBeUndefined();
  });

  it('never suggests a Web / remote Skill and only intersects installed Skills and their existing references', async () => {
    const installed = await installedSkills();
    const block = await detect({ 'statement.md': 'An RSA modulus n = 0xC0FFEE1234567890ABCDEF01 and gcd(1234, 5678).', 'a.txt': elf(2), 'b.zip': zip(['META-INF/x']), 'c.log': 'Jan  1 00:00:01 h a\nJan  1 00:00:02 h b\nJan  1 00:00:03 h c\n' });
    for (const c of block!.candidates) {
      expect(OFFLINE_GUIDANCE_SKILLS as readonly string[]).toContain(c.skill);
      expect(WEB_SKILLS).not.toContain(c.skill);
      for (const r of c.refs) expect(installed.find(s => s.name === c.skill)!.references).toContain(r);
    }
    const onlyReverse = installed.filter(s => s.name === 'reverse-binary-analysis').map(s => ({ ...s, references: ['binary-format-and-static-analysis'] }));
    const partial = await detectOfflineKnowledgeCandidates(makeChallenge('p', { 'a.bin': elf(2), 'b.zip': zip(['META-INF/x']) }), onlyReverse);
    expect(partial!.candidates).toEqual([{ skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis'], reasons: ['magic_elf64'], files: ['a.bin'] }]);
    expect(await detectOfflineKnowledgeCandidates(makeChallenge('w', { 'a.bin': elf(2) }), installed.filter(s => WEB_SKILLS.includes(s.name)))).toBeUndefined();
  });

  it(`deterministic ${OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES} B bound: clamp names, trim files, then reasons, then whole candidates from the tail`, async () => {
    const files: Files = {};
    for (let i = 0; i < 16; i++) files[`${String(i).padStart(2, '0')}-${'x'.repeat(90)}.txt`] = i % 2 ? zip(['META-INF/MANIFEST.MF']) : elf(2);
    const a = await detect(files), b = await detect(files);
    expect(a).toEqual(b);
    expect(jsonBytes(a)).toBeLessThanOrEqual(OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(a!.candidates.map(c => c.skill)).toEqual(['reverse-binary-analysis', 'misc-forensics-analysis']);
    for (const c of a!.candidates) {
      expect(c.files.length).toBeGreaterThanOrEqual(1);
      expect(c.reasons.length).toBeGreaterThanOrEqual(1);
      for (const f of c.files) expect(Array.from(f).length).toBeLessThanOrEqual(64);
    }
    expect(a!.candidates[0]!.files[0]).toBe(`00-${'x'.repeat(61)}`);

    const long = (n: number) => Array.from({ length: n }, (_, i) => `${i}-${'y'.repeat(60)}`);
    const big: OfflineKnowledgeBlock = { advisory: true, note: OFFLINE_KNOWLEDGE_ADVISORY_NOTE, candidates: OFFLINE_GUIDANCE_SKILLS.map(skill => ({ skill, refs: ['r1', 'r2', 'r3'], reasons: [...OFFLINE_REASON_CODES], files: long(16) })) };
    const fitted = fitOfflineKnowledgeBlock(big)!;
    expect(jsonBytes(fitted)).toBeLessThanOrEqual(OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(fitted.candidates.map(c => c.skill)).toEqual([...OFFLINE_GUIDANCE_SKILLS]);
    expect(fitted.candidates.every(c => c.files.length === 1)).toBe(true);
    // Reasons are trimmed from the tail, so earlier reason codes survive.
    for (const c of fitted.candidates) expect(c.reasons).toEqual(OFFLINE_REASON_CODES.slice(0, c.reasons.length));
    // A tighter cap drops whole candidates from the tail (crypto first), never breaking JSON.
    const tight = fitOfflineKnowledgeBlock(big, 500)!;
    expect(tight.candidates.map(c => c.skill)).toEqual(['reverse-binary-analysis', 'misc-forensics-analysis'].slice(0, tight.candidates.length));
    expect(jsonBytes(tight)).toBeLessThanOrEqual(500);
    expect(fitOfflineKnowledgeBlock(big, 50)).toBeUndefined();
    expect(fitOfflineKnowledgeBlock(big)).toEqual(fitted);
  });
});

// ---- Control-service wiring ----
function makeService(challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const root = makeTempDir('okg-svc-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  mkdirSync(workdir, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  stores.push(store);
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    ...(context ? { context } : {}), client: client as never, runId: 'A', experienceStore: store, workdir, skillRoot,
    expiresAt: Date.now() + 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 }, challenges
  });
  service.bindRoot('root');
  const bindRole = (sessionID: string, role: any, challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    if (challengeId) (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A', parent: 'root', challengeId, delivered: true, source: { status: 'conflict' } });
  };
  for (const c of challenges) { bindRole(`solver-${c.id}`, 'domain-solver', c.id); bindRole(`recon-${c.id}`, 'recon', c.id); bindRole(`engineer-${c.id}`, 'engineer', c.id); }
  store.note({ run: 'A', challenge: challenges[0]!.id, session: `recon-${challenges[0]!.id}`, role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  return { service, store, skillRoot };
}
const prepare = (service: ControlService, session: string, input: Record<string, unknown>) => service.handle(session, 'context.prepare', input) as Promise<any>;
const parseBody = (res: any) => { expect(res.text.startsWith(HEADER)).toBe(true); return JSON.parse(res.text.slice(HEADER.length)); };
const present = (service: ControlService, session: string, res: any, messageID: string, agent = 'domain-solver') =>
  service.handle(session, 'model.call', { agent, provider: 'stub', model: 'scripted', messageID, contextDeliveries: [{ version: res.version, placement: 'chat.message', messageID }] });
const presented = (service: ControlService, session: string) => service.audit.filter(a => a.op === 'context.presented' && a.sessionID === session).at(-1)!.detail as any;
const SECRET_NAME = 'zz-private-material-name.txt';

describe('V3-P2 control-service: projection, versioning and audit', () => {
  it('Coordinator intake carries candidates only for challenges that have them; the summary audit has no file names', async () => {
    const X = makeChallenge('X', { [SECRET_NAME]: elf(2) }), Y = makeChallenge('Y', {}), W = makeChallenge('W', { 'statement.md': 'Find the admin panel.' }, WEB_TARGET);
    const { service, skillRoot } = makeService([X, Y, W]);
    await copyRealSkillsTo(skillRoot);
    const full = await prepare(service, 'root', { messageID: 'c1', placement: 'chat.message' });
    const body = parseBody(full);
    const byId = Object.fromEntries(body.intake.challenges.map((c: any) => [c.id, c]));
    expect(byId.X.offline_knowledge_candidates).toEqual({ advisory: true, note: OFFLINE_KNOWLEDGE_ADVISORY_NOTE, candidates: [
      { skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis'], reasons: ['magic_elf64', 'extension_mismatch'], files: [SECRET_NAME] },
      { skill: 'misc-forensics-analysis', refs: ['file-format-and-encoding'], reasons: ['extension_mismatch'], files: [SECRET_NAME] }
    ] });
    expect('offline_knowledge_candidates' in byId.Y).toBe(false);
    expect('offline_knowledge_candidates' in byId.W).toBe(false);
    expect(body.skill_references).toBeUndefined();
    await present(service, 'root', full, 'c1', 'coordinator');
    const detail = presented(service, 'root');
    expect(detail.offline_knowledge_candidates).toEqual({ count: 2, skills: ['misc-forensics-analysis', 'reverse-binary-analysis'],
      refs: ['misc-forensics-analysis/file-format-and-encoding', 'reverse-binary-analysis/binary-format-and-static-analysis'], reasons: ['extension_mismatch', 'magic_elf64'] });
    expect(JSON.stringify(detail.offline_knowledge_candidates)).not.toContain('zz-private');
    expect(JSON.stringify(service.audit.filter(a => a.op === 'knowledge.signal'))).toBe('[]');
    // Unchanged intake: same version stays unchanged; a workbook-only delta never resends the intake (or the candidates).
    await expect(prepare(service, 'root', { placement: 'tool.execute.after', callID: 'cc0', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
  });

  it('domain-solver / recon: first full and compacting carry the field (in the version); delta never resends it; no skill_references body is auto-delivered', async () => {
    const X = makeChallenge('X', { 'module.bin': elf(2), 'records.zip': zip(['a']) });
    const { service, store, skillRoot } = makeService([X]);
    await copyRealSkillsTo(skillRoot);
    for (const session of ['solver-X', 'recon-X']) {
      const full = await prepare(service, session, { messageID: `${session}-1`, placement: 'chat.message' });
      const body = parseBody(full);
      expect(body.mode).toBe('full');
      expect(body.offline_knowledge_candidates.candidates.map((c: any) => c.skill)).toEqual(['reverse-binary-analysis', 'misc-forensics-analysis']);
      expect(body.skill_references).toBeUndefined();
      await expect(prepare(service, session, { placement: 'tool.execute.after', callID: `${session}-u`, visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
      expect(body.method_index).toEqual(formatMethodIndex(await installedSkills()));
      expect(jsonBytes(body.method_index)).toBeLessThanOrEqual(METHOD_INDEX_MAX_BYTES);
      await present(service, session, full, `${session}-1`, session.startsWith('solver') ? 'domain-solver' : 'recon');
      expect(presented(service, session).offline_knowledge_candidates).toEqual({ count: 2, skills: ['misc-forensics-analysis', 'reverse-binary-analysis'],
        refs: ['misc-forensics-analysis/archive-and-metadata-analysis', 'reverse-binary-analysis/binary-format-and-static-analysis'], reasons: ['magic_elf64', 'magic_zip'] });
      expect(presented(service, session).skill_references).toBeUndefined();
      store.note({ run: 'A', challenge: 'X', session, role: session.startsWith('solver') ? 'domain-solver' : 'recon', call: `${session}-f`, message: `${session}-m` }, { slot: 'facts', text: `fact ${session}` }, () => true);
      const delta = await prepare(service, session, { placement: 'tool.execute.after', callID: `${session}-d`, visibleVersion: full.version });
      expect(parseBody(delta).mode).toBe('delta');
      expect(parseBody(delta).offline_knowledge_candidates).toBeUndefined();
      const compact = parseBody(await prepare(service, session, { placement: 'compacting' }));
      expect(compact.mode).toBe('full');
      expect(compact.offline_knowledge_candidates).toEqual(body.offline_knowledge_candidates);
      expect(presented(service, session)).toMatchObject({ delivery: 'compaction_context', offline_knowledge_candidates: { count: 2 } });
    }
    // Engineer never receives candidates.
    expect(parseBody(await prepare(service, 'engineer-X', { messageID: 'e1', placement: 'chat.message' })).offline_knowledge_candidates).toBeUndefined();
  });

  it('empty candidates and the context switch change neither the payload shape nor the version', async () => {
    // Both services share one clock so budget/expiry state is identical; only the guidance switch differs.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    try { await emptyAndSwitch(); } finally { vi.useRealTimers(); }
  });
});

async function emptyAndSwitch(): Promise<void> {
  {
    const plainFiles = { 'statement.md': 'Read notes.txt and count lines.', 'notes.txt': 'one\ntwo\n' };
    const on = makeService([makeChallenge('X', plainFiles)]), off = makeService([makeChallenge('X', plainFiles)], { offlineKnowledgeGuidance: false });
    await copyRealSkillsTo(on.skillRoot); await copyRealSkillsTo(off.skillRoot);
    const a = await prepare(on.service, 'solver-X', { messageID: 's1', placement: 'chat.message' });
    const b = await prepare(off.service, 'solver-X', { messageID: 's1', placement: 'chat.message' });
    expect('offline_knowledge_candidates' in parseBody(a)).toBe(false);
    expect(Object.keys(parseBody(a))).toEqual(Object.keys(parseBody(b)));
    expect(a.version).toBe(b.version);
    const ca = parseBody(await prepare(on.service, 'root', { messageID: 'c1', placement: 'chat.message' })), cb = parseBody(await prepare(off.service, 'root', { messageID: 'c1', placement: 'chat.message' }));
    expect(ca.intake.challenges[0]).not.toHaveProperty('offline_knowledge_candidates');
    expect(Object.keys(ca.intake.challenges[0])).toEqual(Object.keys(cb.intake.challenges[0]));

    // Switch off with real candidates present: nothing is presented; methodIndex off also disables it.
    for (const context of [{ offlineKnowledgeGuidance: false }, { methodIndex: false }] as Array<Partial<ContextSettings>>) {
      const svc = makeService([makeChallenge('X', { 'm.bin': elf(2) })], context);
      await copyRealSkillsTo(svc.skillRoot);
      const res = await prepare(svc.service, 'solver-X', { messageID: 's2', placement: 'chat.message' });
      expect(parseBody(res).offline_knowledge_candidates).toBeUndefined();
      const coord = parseBody(await prepare(svc.service, 'root', { messageID: 'c2', placement: 'chat.message' }));
      expect(coord.intake.challenges[0].offline_knowledge_candidates).toBeUndefined();
    }
    // With candidates present the version differs from the switched-off run (candidates are part of the digest).
    const withC = makeService([makeChallenge('X', { 'm.bin': elf(2) })]), withoutC = makeService([makeChallenge('X', { 'm.bin': elf(2) })], { offlineKnowledgeGuidance: false });
    await copyRealSkillsTo(withC.skillRoot); await copyRealSkillsTo(withoutC.skillRoot);
    expect((await prepare(withC.service, 'solver-X', { messageID: 's3', placement: 'chat.message' })).version)
      .not.toBe((await prepare(withoutC.service, 'solver-X', { messageID: 's3', placement: 'chat.message' })).version);
  }
}

describe('V3-P2 summarizeKnowledgeLifecycle: candidate shown != delivered != used', () => {
  it('keeps installed / discovered / delivered / usedSignals strictly separate across a run', async () => {
    const X = makeChallenge('X', { 'module.bin': elf(2) });
    const { service, skillRoot } = makeService([X]);
    await copyRealSkillsTo(skillRoot);
    const installed = await loadInstalledSkills(skillRoot);

    const full = await prepare(service, 'solver-X', { messageID: 's1', placement: 'chat.message' });
    await present(service, 'solver-X', full, 's1');
    const shown = summarizeKnowledgeLifecycle(service.audit, installed);
    expect(shown.installed).toEqual({ skills: installed.length, references: installed.reduce((n, s) => n + s.references.length, 0), names: installed.map(s => s.name) });
    expect(shown.discovered).toEqual({ methodIndexPresented: true, candidateSkills: ['reverse-binary-analysis'], candidateRefs: ['reverse-binary-analysis/binary-format-and-static-analysis'] });
    expect(shown.delivered).toEqual({ files: [], bytes: 0, triggers: { load: 0, dispatch: 0, peer: 0 } });
    expect(shown.usedSignals).toEqual({ note: 'tool_call_signal_only_not_proof_of_reasoning_use', skillCalls: { count: 0, names: [] }, referenceReads: { count: 0, files: [] } });

    // A native skill load: the next projection delivers the bodies (delivered), and the call itself is a use signal.
    await service.handle('solver-X', 'process.event', { part: { type: 'tool', sessionID: 'solver-X', messageID: 'm-sk', callID: 'sk1', tool: 'skill', state: { status: 'completed', input: { name: 'reverse-binary-analysis' }, output: 'loaded' } } });
    const afterLoad = summarizeKnowledgeLifecycle(service.audit, installed);
    expect(afterLoad.delivered.files).toEqual([]);
    expect(afterLoad.usedSignals.skillCalls).toEqual({ count: 1, names: ['reverse-binary-analysis'] });
    const next = await prepare(service, 'solver-X', { messageID: 's2', placement: 'chat.message', visibleVersion: full.version });
    expect(parseBody(next).skill_references).toBeDefined();
    await service.handle('solver-X', 'model.call', { agent: 'domain-solver', provider: 'stub', model: 'scripted', messageID: 's2', contextDeliveries: [{ version: next.version, placement: 'chat.message', messageID: 's2' }] });
    const delivered = summarizeKnowledgeLifecycle(service.audit, installed);
    expect(delivered.delivered.files).toEqual(installed.find(s => s.name === 'reverse-binary-analysis')!.references.map(r => `reverse-binary-analysis/${r}.md`));
    expect(delivered.delivered.bytes).toBeGreaterThan(0);
    expect(delivered.delivered.triggers.load).toBe(3);
    expect(delivered.usedSignals.referenceReads.count).toBe(0);

    // A native read of an installed reference path is a read signal; a SKILL.md read is not a reference read.
    await service.handle('solver-X', 'tool.before', { tool: 'read', callID: 'r1', args: { filePath: join(skillRoot, 'misc-forensics-analysis', 'references', 'file-format-and-encoding.md') } });
    await service.handle('solver-X', 'tool.before', { tool: 'read', callID: 'r2', args: { filePath: join(skillRoot, 'misc-forensics-analysis', 'SKILL.md') } });
    const read = summarizeKnowledgeLifecycle(service.audit, installed);
    expect(read.usedSignals.referenceReads).toEqual({ count: 1, files: ['misc-forensics-analysis/file-format-and-encoding.md'] });
    // The candidate list is unchanged by delivery or use: layers never merge.
    expect(read.discovered.candidateSkills).toEqual(['reverse-binary-analysis']);
    expect(read.delivered.files.some(f => f.startsWith('misc-'))).toBe(false);
  });

  it('ignores unknown skills, unknown refs, denied records and non-whitelisted triggers', () => {
    const installed = [{ name: 'reverse-binary-analysis', references: ['binary-format-and-static-analysis'] }];
    const out = summarizeKnowledgeLifecycle([
      { op: 'context.presented', allow: true, detail: { method_index_count: 0, offline_knowledge_candidates: { skills: ['web-exploitation', 'reverse-binary-analysis'], refs: ['web-exploitation/x', 'reverse-binary-analysis/binary-format-and-static-analysis'] },
        skill_references: { files: ['web-exploitation/x.md', 'reverse-binary-analysis/binary-format-and-static-analysis.md'], bytes: 10, triggers: ['load', 'other'] } } },
      { op: 'knowledge.signal', allow: true, detail: { tool: 'skill', name: 'web-exploitation' } },
      { op: 'knowledge.signal', allow: false, detail: { tool: 'skill', name: 'reverse-binary-analysis' } },
      { op: 'knowledge.signal', allow: true, detail: { tool: 'read', path: '../etc/passwd' } }
    ], installed);
    expect(out.discovered).toEqual({ methodIndexPresented: false, candidateSkills: ['reverse-binary-analysis'], candidateRefs: ['reverse-binary-analysis/binary-format-and-static-analysis'] });
    expect(out.delivered).toEqual({ files: ['reverse-binary-analysis/binary-format-and-static-analysis.md'], bytes: 10, triggers: { load: 1, dispatch: 0, peer: 0 } });
    expect(out.usedSignals.skillCalls.count).toBe(0);
    expect(out.usedSignals.referenceReads.count).toBe(0);
  });

  it('summarizeOfflineCandidateAudit folds several blocks into whitelisted keys only', () => {
    const block = (files: string[]): OfflineKnowledgeBlock => ({ advisory: true, note: OFFLINE_KNOWLEDGE_ADVISORY_NOTE, candidates: [{ skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis'], reasons: ['magic_zip'], files }] });
    const summary = summarizeOfflineCandidateAudit([block(['secret-a.zip']), block(['secret-b.zip'])]);
    expect(summary).toEqual({ count: 2, skills: ['misc-forensics-analysis'], refs: ['misc-forensics-analysis/archive-and-metadata-analysis'], reasons: ['magic_zip'] });
    expect(Object.keys(summary)).toEqual(['count', 'skills', 'refs', 'reasons']);
    expect(JSON.stringify(summary)).not.toContain('secret');
  });
});
