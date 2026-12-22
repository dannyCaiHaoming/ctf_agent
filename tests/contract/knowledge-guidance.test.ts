import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { join } from 'node:path';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { HttpRefused } from '../../apps/launcher/src/http-tools.js';
import { formatMethodIndex, loadInstalledSkills, METHOD_INDEX_MAX_BYTES } from '../../apps/launcher/src/method-index.js';
import {
  detectOfflineKnowledgeCandidates, fitOfflineKnowledgeBlock, OFFLINE_GUIDANCE_SKILLS, OFFLINE_KNOWLEDGE_ADVISORY_NOTE,
  OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES, OFFLINE_REASON_CODES, summarizeKnowledgeLifecycle, summarizeOfflineCandidateAudit,
  type OfflineKnowledgeBlock
} from '../../apps/launcher/src/offline-knowledge-guidance.js';
import {
  buildWebKnowledgeBlock, detectWebHttpHeaderReasons, detectWebMaterialReasons, detectWebMaterialSignals, detectWebNameReasons, fitCriticWebKnowledgeBlock,
  fitWebKnowledgeBlock, summarizeWebCandidateAudit, summarizeWebKnowledgeLifecycle, WEB_GUIDANCE_SKILLS, WEB_KNOWLEDGE_ADVISORY_NOTE,
  WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES, WEB_REASON_CODES, WEB_REASON_REFS, zipEntryNames, type WebKnowledgeBlock, type WebKnowledgeCandidate
} from '../../apps/launcher/src/web-knowledge-guidance.js';
import { effectiveContext, loadReleaseProfile, webKnowledgeGuidanceEnabled, type ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import type { PreparedChallenge } from '../../apps/launcher/src/run-prep.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { copyRealSkillsTo, lastPresentedDetail, loadRealInstalledSkills, presentContext, REPO_ROOT } from './helpers/skill-fixtures.js';
import { prepareContext as prepare, parseResult as parseBody, jsonBytes } from './helpers/control-service-harness.js';

// Knowledge guidance (V17-P4): V3-P2 offline knowledge candidates, V5-1 Web knowledge guidance and V9-4 generic Web routing.
// Synthetic, inert sample bytes and offline services only; no model, no container, no target service.
const WEB_SKILLS = ['web-exploitation', 'web-cve-playbook', 'web-session-diagnosis', 'python-runtime-diagnosis', 'recon-investigation'];

// Per-case cleanup registry (V17 §4); spies and fake timers are reset after every case.
const cleanup = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });
const makeTempDir = (prefix: string) => cleanup.tempDir(prefix);
/** Installed view of the real product skills, loaded from a fresh copy on every call (no cross-case cache). */
const installedSkills = () => loadRealInstalledSkills('knowledge-skills-');

type Files = Record<string, Buffer | string>;
const present = (service: ControlService, session: string, res: any, messageID: string, agent = 'domain-solver') => presentContext(service, session, res, messageID, agent);
const presented = lastPresentedDetail;

// ---- V3-P2 offline knowledge guidance (moved from offline-knowledge-guidance in V17-P4) ----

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
  cleanup.register(() => store.close());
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

// ---- V5-1 Web knowledge guidance (moved from v5-web-knowledge-and-closure-critic in V17-P4) ----
const SECRET = 'S3CR3T-V5-COOKIE-VALUE';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2NSJ9.c2lnbmF0dXJlX3Y1';

// ---- Synthetic, inert ZIP layouts (never decompressed; only entry names are read). ----
const local = (name: string) => { const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(name.length, 26); return Buffer.concat([h, Buffer.from(name)]); };
const central = (name: string, length = name.length) => { const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(length, 28); return Buffer.concat([h, Buffer.from(name)]); };
const eocd = () => { const b = Buffer.alloc(22); b.writeUInt32LE(0x06054b50, 0); return b; };
const webZip = (entries: string[]) => Buffer.concat([...entries.map(local), ...entries.map(n => central(n)), eocd()]);
/** First local entry is neutral; the stack markers sit only in the central directory past the 8,192-byte prefix. */
const zipTailOnly = (markers: string[]) => Buffer.concat([local('readme.txt'), Buffer.alloc(20_000), central('readme.txt'), ...markers.map(n => central(n)), eocd()]);

const WEB_HTTP_TARGET = { protocol: 'http', url: 'http://127.0.0.1:8080/', host: '127.0.0.1', port: 8080 } as unknown as PreparedChallenge['target'];
function webChallenge(id: string, files: Files, target: PreparedChallenge['target'] = WEB_HTTP_TARGET): PreparedChallenge {
  const dir = join(makeTempDir(`v5-${id}-`), 'materials');
  mkdirSync(dir, { recursive: true });
  const materials = Object.entries(files).map(([name, content]) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    writeFileSync(join(dir, name), bytes);
    return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  });
  return { id, title: null, target, reachability: null, materials, materialsDir: dir } as PreparedChallenge;
}
const signals = (files: Files, target: PreparedChallenge['target'] = WEB_HTTP_TARGET) => detectWebMaterialSignals(webChallenge('t', files, target));

describe('V5-1 web-knowledge-guidance: static materials', () => {
  it('maps the six material classes by file name, and Python / Node framework imports by bounded source prefix', async () => {
    expect(await signals({ 'app.jar': 'x', 'pom.xml': '<project/>' })).toEqual(['material_jvm_stack']);
    expect(await signals({ 'Main.java': 'class Main {}', 'build.gradle.kts': '' + 'plugins {}' })).toEqual(['material_jvm_stack']);
    expect(await signals({ 'requirements.txt': 'flask==3.0\n' })).toEqual(['material_python_web']);
    expect(await signals({ 'app.py': 'import os\nfrom flask import Flask\napp = Flask(__name__)\n' })).toEqual(['material_python_web']);
    expect(await signals({ 'index.php': '<?php echo 1;', 'composer.json': '{}' })).toEqual(['material_php_web']);
    expect(await signals({ 'package.json': '{"name":"x"}' })).toEqual(['material_js_node_web']);
    expect(await signals({ 'server.js': "const express = require('express');\n" })).toEqual(['material_js_node_web']);
    expect(await signals({ 'page.mjs': "import { createServer } from 'next/dist/server';\n" })).toEqual(['material_js_node_web']);
    expect(await signals({ 'Dockerfile': 'FROM scratch\n', 'application.properties': 'a=b' })).toEqual(['material_build_or_config']);
    expect(await signals({ 'nginx.conf': 'events {}', 'Caddyfile': ':80' })).toEqual(['material_proxy_config']);
    // gunicorn.conf.py is a build/config file only (no framework import in it).
    expect(await signals({ 'gunicorn.conf.py': 'workers = 2\n' })).toEqual(['material_build_or_config']);
    // Negatives: plain sources, unrelated names, statement text.
    expect(await signals({ 'statement.md': 'A Flask service built with express, nginx and a Dockerfile.', 'util.py': 'import os\n', 'lib.js': "const fs = require('fs');\n", 'notes.txt': 'pom.xml' })).toEqual([]);
  });

  it('reads ZIP entry names from the prefix and the bounded tail without decompressing; malformed or truncated ZIPs are skipped quietly', async () => {
    expect(await signals({ 'src.zip': webZip(['app/requirements.txt', 'app/wsgi.py', 'deploy/docker-compose.yml']) })).toEqual(['material_python_web', 'material_build_or_config']);
    expect(await signals({ 'site.war.bin': zipTailOnly(['WEB-INF/lib/x.jar', 'conf/nginx.conf']) })).toEqual(['material_jvm_stack', 'material_proxy_config']);
    // Malformed: a name length running past the buffer, and a truncated tail, never throw and only keep complete names.
    const malformed = Buffer.concat([local('readme.txt'), central('package.json'), central('x', 0xffff)]);
    expect(await signals({ 'bad.zip': malformed })).toEqual(['material_js_node_web']);
    const full = zipTailOnly(['composer.json']);
    expect(await signals({ 'cut.zip': full.subarray(0, full.length - 30) })).toEqual([]);
    expect(zipEntryNames([Buffer.from([0x50, 0x4b, 0x01, 0x02, 0, 0])])).toEqual([]);
    expect(zipEntryNames([Buffer.concat([central('ok.txt'), central('\x01\x02bin')])])).toEqual(['ok.txt']);
  });

  it('fails closed per file: symbolic links (O_NOFOLLOW), escaping names, FIFOs, non-regular files and materials beyond the first 16 are never read', async () => {
    const c = webChallenge('s', { 'statement.md': 'x' });
    const outside = join(makeTempDir('v5-outside-'), 'requirements.txt');
    writeFileSync(outside, 'flask\n');
    symlinkSync(outside, join(c.materialsDir, 'requirements.txt'));
    mkdirSync(join(c.materialsDir, 'package.json'));
    let fifo = false;
    try { execFileSync('mkfifo', [join(c.materialsDir, 'pom.xml')]); fifo = true; } catch { /* platform without mkfifo */ }
    const materials = [...c.materials, { name: 'requirements.txt', sha256: '0', bytes: 6 }, { name: '../outside/requirements.txt', sha256: '0', bytes: 6 },
      { name: 'package.json', sha256: '0', bytes: 0 }, ...(fifo ? [{ name: 'pom.xml', sha256: '0', bytes: 0 }] : [])];
    await expect(detectWebMaterialSignals({ ...c, materials })).resolves.toEqual([]);
    const many = webChallenge('m', Object.fromEntries([...Array.from({ length: 16 }, (_, i) => [`f${i}.txt`, 'x']), ['Dockerfile', 'FROM scratch']]));
    expect(await detectWebMaterialSignals(many)).toEqual([]);
  });

  it('never triggers for an offline challenge (target === null)', async () => {
    expect(await signals({ 'requirements.txt': 'flask', 'nginx.conf': '', 'src.zip': webZip(['pom.xml']) }, null)).toEqual([]);
  });
});

describe('V5-1 web-knowledge-guidance: managed HTTP final response headers', () => {
  it('detects the seven header classes from closed rules only', () => {
    expect(detectWebHttpHeaderReasons({ server: 'Apache-Coyote/1.1' })).toEqual(['http_header_jvm_web', 'http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Servlet/4.0 JSP/2.3' })).toEqual(['http_header_jvm_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['JSESSIONID=abc; Path=/'] })).toEqual(['http_header_jvm_web']);
    expect(detectWebHttpHeaderReasons({ server: 'Werkzeug/3.0.1 Python/3.12.1' })).toEqual(['http_header_python_web']);
    expect(detectWebHttpHeaderReasons({ server: 'gunicorn' })).toEqual(['http_header_python_web']);
    expect(detectWebHttpHeaderReasons({ 'X-Powered-By': 'PHP/8.2.1' })).toEqual(['http_header_php_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': 'PHPSESSID=1; path=/' })).toEqual(['http_header_php_web']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Express' })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ 'x-powered-by': 'Next.js' })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['connect.sid=s%3Aabc; Path=/; HttpOnly'] })).toEqual(['http_header_js_node_web']);
    expect(detectWebHttpHeaderReasons({ server: 'nginx/1.25.3' })).toEqual(['http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ via: '1.1 cache' })).toEqual(['http_header_proxy']);
    expect(detectWebHttpHeaderReasons({ 'www-authenticate': 'Bearer realm="api"' })).toEqual(['http_header_jwt_auth']);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': [`token=${JWT}; Path=/`] })).toEqual(['http_header_jwt_auth']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'application/xml; charset=utf-8' })).toEqual(['http_header_xml']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'text/xml' })).toEqual(['http_header_xml']);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'application/atom+xml' })).toEqual(['http_header_xml']);
  });

  it('negatives: svg, plain cookies, a framework word only in a cookie value, basic auth and non-object input', () => {
    expect(detectWebHttpHeaderReasons({ 'content-type': 'image/svg+xml' })).toEqual([]);
    expect(detectWebHttpHeaderReasons({ 'content-type': 'text/html', 'set-cookie': [`session=jsessionid-phpsessid-${SECRET}`], 'www-authenticate': 'Basic realm="x"' })).toEqual([]);
    expect(detectWebHttpHeaderReasons({ 'set-cookie': ['t=eyJhbGciOiJIUzI1NiJ9.notjwt'] })).toEqual([]);
    for (const input of [undefined, null, 'server: nginx', ['nginx'], 7]) expect(detectWebHttpHeaderReasons(input)).toEqual([]);
  });

  it('returns closed reason codes only: no header, cookie or JWT text survives', () => {
    const reasons = detectWebHttpHeaderReasons({ server: `nginx/${SECRET}`, 'set-cookie': [`token=${JWT}; Path=/`, `PHPSESSID=${SECRET}`], 'x-powered-by': `PHP/${SECRET}` });
    expect(reasons.every(r => (WEB_REASON_CODES as readonly string[]).includes(r))).toBe(true);
    const text = JSON.stringify(reasons);
    for (const leaked of [SECRET, 'eyJ', 'nginx', 'PHPSESSID', 'token']) expect(text).not.toContain(leaked);
  });
});

describe('V5-1 candidates, installed filter and byte bounds', () => {
  it('groups reasons into the fixed Skill order and keeps only installed Skills and their existing references', async () => {
    const installed = await installedSkills();
    const block = buildWebKnowledgeBlock(['material_python_web', 'http_header_jwt_auth', 'http_connection_reset'], installed)!;
    expect(block).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: [
      { skill: 'web-cve-playbook', refs: ['cve-python-php'], reasons: ['material_python_web'], sources: ['material'] },
      { skill: 'web-exploitation', refs: ['auth-jwt-and-access', 'file-upload-and-path'], reasons: ['material_python_web', 'http_header_jwt_auth'], sources: ['material', 'http_header'] },
      { skill: 'python-runtime-diagnosis', refs: ['runtime-boundaries'], reasons: ['material_python_web'], sources: ['material'] },
      { skill: 'web-session-diagnosis', refs: ['input-to-observable-effect', 'source-version-and-behavior-comparison'], reasons: ['http_connection_reset'], sources: ['http_transport'] }
    ] });
    // Every mapped reference really exists in the installed product Skills.
    const refsOf = new Map(installed.map(s => [s.name, new Set(s.references)]));
    for (const refs of Object.values(WEB_REASON_REFS)) for (const [skill, ref] of refs) expect(refsOf.get(skill)?.has(ref)).toBe(true);
    // Missing Skills or references are filtered out; nothing installed -> undefined.
    const partial = installed.filter(s => s.name === 'web-exploitation').map(s => ({ name: s.name, references: s.references.filter(r => r !== 'auth-jwt-and-access') }));
    expect(buildWebKnowledgeBlock(['material_python_web', 'http_header_jwt_auth'], partial)!.candidates).toEqual([
      { skill: 'web-exploitation', refs: ['file-upload-and-path'], reasons: ['material_python_web'], sources: ['material'] }]);
    expect(buildWebKnowledgeBlock(['http_header_jwt_auth'], partial)).toBeUndefined();
    expect(buildWebKnowledgeBlock(['material_jvm_stack'], [])).toBeUndefined();
    // All fourteen reasons at once stay within the bound.
    const all = buildWebKnowledgeBlock(WEB_REASON_CODES, installed)!;
    expect(jsonBytes(all)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(all.candidates.map(c => c.skill)).toEqual([...WEB_GUIDANCE_SKILLS]);
  });

  it(`fitWebKnowledgeBlock <= ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B: sources, then reasons, then refs, then tail candidates; undefined when emptied`, () => {
    const many = (prefix: string, n: number, pad = 24) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}-${'q'.repeat(pad)}`);
    const cand = (skill: string, n: number, sourcePad = 24) => ({ skill, refs: many(`${skill}-ref`, n), reasons: many(`${skill}-reason`, n), sources: many(`${skill}-source`, n, sourcePad) }) as unknown as WebKnowledgeCandidate;
    const block = (n: number, sourcePad = 24): WebKnowledgeBlock => ({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: WEB_GUIDANCE_SKILLS.map(s => cand(s, n, sourcePad)) });
    // Only sources needed (long sources, short refs and reasons): refs and reasons untouched.
    const sourcesOnly: WebKnowledgeBlock = { advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: WEB_GUIDANCE_SKILLS.map(skill => ({ skill, refs: ['a', 'b', 'c', 'd'], reasons: ['r1', 'r2', 'r3', 'r4'], sources: many('src', 4, 60) }) as unknown as WebKnowledgeCandidate) };
    const extra = jsonBytes(sourcesOnly) - WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES;
    expect(extra).toBeGreaterThan(0);
    const a = fitWebKnowledgeBlock(sourcesOnly)!;
    expect(jsonBytes(a)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(a.candidates.map(c => [c.refs.length, c.reasons.length])).toEqual(WEB_GUIDANCE_SKILLS.map(() => [4, 4]));
    expect(a.candidates.at(-1)!.sources.length).toBeLessThanOrEqual(a.candidates[0]!.sources.length);
    // Large: every list ends at >= 1 per surviving candidate, deterministic, never mutates the input.
    const big = block(40), snapshot = JSON.stringify(big);
    const b = fitWebKnowledgeBlock(big)!;
    expect(JSON.stringify(big)).toBe(snapshot);
    expect(jsonBytes(b)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    for (const c of b.candidates) { expect(c.sources).toHaveLength(1); expect(c.refs.length).toBeGreaterThanOrEqual(1); expect(c.reasons.length).toBeGreaterThanOrEqual(1); }
    expect(fitWebKnowledgeBlock(big)).toEqual(b);
    // Extreme: no candidate fits -> undefined. Invalid candidates (no refs / no reasons) are dropped.
    expect(fitWebKnowledgeBlock(big, 60)).toBeUndefined();
    expect(fitWebKnowledgeBlock({ advisory: true, note: 'n', candidates: [{ skill: 'web-exploitation', refs: [], reasons: ['http_header_xml'], sources: ['http_header'] }] })).toBeUndefined();
    const huge = { advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, candidates: [{ skill: 'web-exploitation', refs: ['r'.repeat(4000)], reasons: ['http_header_xml'], sources: ['http_header'] }] } as WebKnowledgeBlock;
    expect(fitWebKnowledgeBlock(huge)).toBeUndefined();
  });

  it(`fitCriticWebKnowledgeBlock shares one wrapper, stays <= ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B across challenges and drops over-long challenge ids`, async () => {
    const installed = await installedSkills();
    const full = buildWebKnowledgeBlock(WEB_REASON_CODES, installed)!;
    const entries = Array.from({ length: 6 }, (_, i) => ({ challenge: `ch-${i}`, candidates: full.candidates }));
    const critic = fitCriticWebKnowledgeBlock(entries)!;
    expect(jsonBytes(critic)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(Object.keys(critic)).toEqual(['advisory', 'note', 'challenges']);
    expect(JSON.stringify(critic).split(WEB_KNOWLEDGE_ADVISORY_NOTE)).toHaveLength(2);
    expect(critic.challenges[0]!.challenge).toBe('ch-0');
    for (const e of critic.challenges) for (const c of e.candidates) { expect(c.refs.length).toBeGreaterThanOrEqual(1); expect(c.reasons.length).toBeGreaterThanOrEqual(1); }
    expect(fitCriticWebKnowledgeBlock(entries)).toEqual(critic);
    // Small inputs pass through unchanged.
    expect(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: full.candidates.slice(0, 1) }])).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges: [{ challenge: 'W', candidates: full.candidates.slice(0, 1) }] });
    // Extreme challenge id: alone -> undefined; next to a normal one only the normal one survives; empty -> undefined.
    const longId = 'x'.repeat(3000);
    expect(fitCriticWebKnowledgeBlock([{ challenge: longId, candidates: full.candidates }])).toBeUndefined();
    expect(fitCriticWebKnowledgeBlock([{ challenge: longId, candidates: full.candidates }, { challenge: 'W', candidates: full.candidates }])!.challenges.map(e => e.challenge)).toEqual(['W']);
    expect(fitCriticWebKnowledgeBlock([])).toBeUndefined();
    expect(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: [] }])).toBeUndefined();
  });

  it('audit summary and lifecycle statistics keep whitelisted keys only', async () => {
    const installed = await installedSkills();
    const a = buildWebKnowledgeBlock(['http_header_jwt_auth'], installed)!, b = buildWebKnowledgeBlock(['http_header_xml', 'http_connection_reset'], installed)!;
    const summary = summarizeWebCandidateAudit([a, b]);
    expect(summary).toEqual({ count: 3, skills: ['web-exploitation', 'web-session-diagnosis'],
      refs: ['web-exploitation/auth-jwt-and-access', 'web-exploitation/xxe-and-xml-parsers', 'web-session-diagnosis/input-to-observable-effect', 'web-session-diagnosis/source-version-and-behavior-comparison'],
      reasons: ['http_connection_reset', 'http_header_jwt_auth', 'http_header_xml'] });
    expect(summarizeWebCandidateAudit(fitCriticWebKnowledgeBlock([{ challenge: 'W', candidates: a.candidates }])!)).toEqual(summarizeWebCandidateAudit(a));
    const forged = { advisory: true, note: 'n', candidates: [{ skill: 'evil', refs: ['x'], reasons: ['y'], sources: [] }, { skill: 'web-exploitation', refs: ['../x', 'ok-ref'], reasons: ['nope', 'http_header_xml'], sources: [] }] } as unknown as WebKnowledgeBlock;
    expect(summarizeWebCandidateAudit(forged)).toEqual({ count: 1, skills: ['web-exploitation'], refs: ['web-exploitation/ok-ref'], reasons: ['http_header_xml'] });
    const life = summarizeWebKnowledgeLifecycle([
      { op: 'context.presented', allow: true, detail: { web_knowledge_candidates: summary } },
      { op: 'context.presented', allow: true, detail: { skill_references: { files: ['web-exploitation/xxe-and-xml-parsers.md'] } } },
      { op: 'context.presented', allow: false, detail: { web_knowledge_candidates: { skills: ['web-cve-playbook'], refs: ['web-cve-playbook/cve-js-node'], reasons: ['http_header_proxy'] } } },
      { op: 'context.presented', allow: true, detail: { web_knowledge_candidates: { skills: ['evil'], refs: ['web-exploitation/not-installed', 'reverse-binary-analysis/binary-format-and-static-analysis'], reasons: ['bad'] } } }
    ], installed);
    expect(life).toEqual({ presentations: 2, candidateSkills: ['web-exploitation', 'web-session-diagnosis'], candidateRefs: summary.refs, reasons: summary.reasons,
      deliveredCandidateFiles: ['web-exploitation/xxe-and-xml-parsers.md'], undeliveredCandidateRefs: ['web-exploitation/auth-jwt-and-access', 'web-session-diagnosis/input-to-observable-effect', 'web-session-diagnosis/source-version-and-behavior-comparison'] });
  });
});

describe('V5-1 release profile: context.webKnowledgeGuidance', () => {
  it('is an optional boolean that defaults to on without changing the effective context shape', async () => {
    const dir = makeTempDir('v5-profile-');
    writeFileSync(join(dir, 'oc.json'), '{}');
    const load = async (extra: Record<string, unknown>) => {
      const path = join(dir, `p-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ profileId: 'p', opencode: { configPath: 'oc.json' }, reference: { enabled: false }, os: { platform: 'linux' },
        budget: { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 }, ...extra }));
      return loadReleaseProfile(path);
    };
    expect(webKnowledgeGuidanceEnabled((await load({})).context)).toBe(true);
    expect(webKnowledgeGuidanceEnabled((await load({ context: { webKnowledgeGuidance: true } })).context)).toBe(true);
    expect(webKnowledgeGuidanceEnabled((await load({ context: { webKnowledgeGuidance: false } })).context)).toBe(false);
    expect(effectiveContext(undefined)).not.toHaveProperty('webKnowledgeGuidance');
    await expect(load({ context: { webKnowledgeGuidance: 'yes' } })).rejects.toThrow('invalid context settings');
  });
});

// ---- Control-service wiring ----
function webService(challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const root = makeTempDir('v5-svc-');
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'opencode', 'skills');
  mkdirSync(workdir, { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'));
  cleanup.register(() => store.close());
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root' } }), messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = new ControlService({
    ...(context ? { context } : {}), client: client as never, runId: 'A', experienceStore: store, workdir, skillRoot,
    expiresAt: Date.now() + 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 }, challenges
  });
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  const bindRole = (sessionID: string, role: any, challengeId?: string) => {
    service.bindings.set(sessionID, { sessionID, role, parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), ...(challengeId ? { challengeId } : {}) });
    if (challengeId) (service as any).executions.set(`ex-${sessionID}`, { ref: `ex-${sessionID}`, childID: sessionID, role, state: 'running', run: 'A', parent: 'root', challengeId, delivered: true, source: { status: 'conflict' } });
  };
  for (const c of challenges) bindRole(`solver-${c.id}`, 'domain-solver', c.id);
  // Assign tests: a completed solver execution keeps its challenge history without occupying the solver slot.
  const idle = () => { for (const c of challenges) (service as any).executions.get(`ex-solver-${c.id}`).state = 'completed'; };
  bindRole('critic', 'recovery-critic');
  store.note({ run: 'A', challenge: challenges[0]!.id, session: `solver-${challenges[0]!.id}`, role: 'domain-solver', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  const observe = (challenge: string, headers: unknown) => (service as any).knowledge.observeWebHttpHeaders(challenge, headers);
  return { service, store, skillRoot, observe, idle };
}
const tool = (service: ControlService, session: string, name: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.execute', { tool: name, args }) as Promise<any>;
/** A fresh declaration each time: clear the previous one of the same role first. */
const assignTo = async (service: ControlService, role: string, challenge: string) => { await tool(service, 'root', 'challenge.unassign', { role }); return tool(service, 'root', 'challenge.assign', { role, challenge }); };

describe('V5-1 control-service: Coordinator intake', () => {
  it('workbook path: per-challenge candidates in the intake digest; a new HTTP reason yields an intake delta against a visible base, full without one', async () => {
    const W = webChallenge('W', { 'requirements.txt': 'flask\n' }), X = webChallenge('X', { 'notes.txt': 'hello' }), O = webChallenge('O', { 'requirements.txt': 'flask\n' }, null);
    const { service, skillRoot, observe } = webService([W, X, O]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'root', { messageID: 'c1', placement: 'chat.message' });
    const body = parseBody(full);
    const byId = Object.fromEntries(body.intake.challenges.map((c: any) => [c.id, c]));
    expect(byId.W.web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['material_python_web'], installed));
    expect(byId.X).not.toHaveProperty('web_knowledge_candidates');
    expect(byId.O).not.toHaveProperty('web_knowledge_candidates');
    expect(jsonBytes(byId.W.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    await present(service, 'root', full, 'c1', 'coordinator');
    expect(presented(service, 'root').web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(byId.W.web_knowledge_candidates));
    await expect(prepare(service, 'root', { placement: 'tool.execute.after', callID: 'u0', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    observe('X', { server: `nginx/${SECRET}`, 'set-cookie': [`sid=${SECRET}`] });
    const delta = await prepare(service, 'root', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    expect(d.workbook).toBeUndefined();
    expect(d.intake.challenges.find((c: any) => c.id === 'X').web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['http_header_proxy'], installed));
    // Rebuild: base + delta intake equals the latest full projection.
    const latest = parseBody(await prepare(service, 'root', { placement: 'compacting' }));
    expect({ ...body, intake: d.intake, version: delta.version }).toEqual({ ...latest, version: delta.version });
    // No visible base: full projection with the latest intake.
    const fresh = parseBody(await prepare(service, 'root', { messageID: 'c2', placement: 'chat.message' }));
    expect(fresh.mode).toBe('full');
    expect(fresh.intake).toEqual(d.intake);
    for (const text of [delta.text, JSON.stringify(service.audit)]) expect(text).not.toContain(SECRET);
  });

  it('no-workbook reference path: the intake digest is in the version and a change always yields a full projection', async () => {
    const W = webChallenge('W', { 'index.php': '<?php' });
    const { service, skillRoot, observe } = webService([W], { workbook: false });
    await copyRealSkillsTo(skillRoot);
    const first = await prepare(service, 'root', { messageID: 'c1', placement: 'chat.message' });
    const a = parseBody(first);
    expect(a.intake.challenges[0].web_knowledge_candidates.candidates.flatMap((c: any) => c.reasons)).toContain('material_php_web');
    await present(service, 'root', first, 'c1', 'coordinator');
    expect(presented(service, 'root').web_knowledge_candidates).toMatchObject({ reasons: ['material_php_web'] });
    observe('W', { 'content-type': 'application/xml' });
    const next = await prepare(service, 'root', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: first.version });
    expect(next.version).not.toBe(first.version);
    const b = parseBody(next);
    expect(b.mode).toBe('full');
    expect(b.intake.challenges[0].web_knowledge_candidates.candidates.flatMap((c: any) => c.reasons)).toEqual(expect.arrayContaining(['material_php_web', 'http_header_xml']));
  });
});

describe('V5-1 control-service: Recovery Critic and Domain Solver projections', () => {
  it('Critic: one bounded block of active challenges, versioned; delta carries it when changed and rebuilds the full state; vanished block -> full', async () => {
    const W = webChallenge('W', {}), V = webChallenge('V', { 'package.json': '{}' });
    const { service, skillRoot, observe } = webService([W, V]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'critic', { messageID: 'k1', placement: 'chat.message' });
    const a = parseBody(full);
    expect(a.web_knowledge_candidates).toEqual({ advisory: true, note: WEB_KNOWLEDGE_ADVISORY_NOTE, challenges: [{ challenge: 'V', candidates: buildWebKnowledgeBlock(['material_js_node_web'], installed)!.candidates }] });
    expect(a.intake).toBeUndefined();
    await present(service, 'critic', full, 'k1', 'recovery-critic');
    const detail = presented(service, 'critic');
    expect(detail.workbook.chars).toBeLessThanOrEqual(12000);
    expect(jsonBytes(a.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);
    expect(detail.web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(a.web_knowledge_candidates));
    await expect(prepare(service, 'critic', { placement: 'tool.execute.after', callID: 'u', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });

    observe('W', { 'www-authenticate': 'Bearer' });
    const delta = await prepare(service, 'critic', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    const latest = parseBody(await prepare(service, 'critic', { placement: 'compacting' }));
    expect(d.web_knowledge_candidates).toEqual(latest.web_knowledge_candidates);
    expect(latest.web_knowledge_candidates.challenges.map((e: any) => e.challenge)).toEqual(['W', 'V']);
    expect({ ...a, web_knowledge_candidates: d.web_knowledge_candidates, version: delta.version }).toEqual({ ...latest, version: delta.version });
    expect(jsonBytes(latest.web_knowledge_candidates)).toBeLessThanOrEqual(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES);

    // Defensive non-monotonic case: the block disappears against a base that had one -> full without the field.
    const W2 = webChallenge('W', {});
    const only = webService([W2]);
    await copyRealSkillsTo(only.skillRoot);
    only.observe('W', { via: '1.1 proxy' });
    const k = await prepare(only.service, 'critic', { messageID: 'k1', placement: 'chat.message' });
    expect(parseBody(k).web_knowledge_candidates).toBeDefined();
    (only.service as any).knowledge.webHttpSignals.clear();
    const gone = parseBody(await prepare(only.service, 'critic', { placement: 'tool.execute.after', callID: 'g', visibleVersion: k.version }));
    expect(gone.mode).toBe('full');
    expect(gone).not.toHaveProperty('web_knowledge_candidates');
  });

  it('Domain Solver: full, delta on change and compacting carry the block consistently; a vanished block forces full', async () => {
    const W = webChallenge('W', { 'pom.xml': '<project/>' });
    const { service, skillRoot, observe } = webService([W]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const full = await prepare(service, 'solver-W', { messageID: 's1', placement: 'chat.message' });
    const a = parseBody(full);
    expect(a.mode).toBe('full');
    expect(a.web_knowledge_candidates).toEqual(buildWebKnowledgeBlock(['material_jvm_stack'], installed));
    expect(a.skill_references).toBeUndefined();
    await expect(prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'u', visibleVersion: full.version })).resolves.toEqual({ version: full.version, unchanged: true });
    await present(service, 'solver-W', full, 's1', 'domain-solver');
    expect(presented(service, 'solver-W').web_knowledge_candidates).toEqual(summarizeWebCandidateAudit(a.web_knowledge_candidates));

    observe('W', { server: 'Apache Tomcat', 'content-type': 'text/xml' });
    const delta = await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'd1', visibleVersion: full.version });
    const d = parseBody(delta);
    expect(d).toMatchObject({ mode: 'delta', base_version: full.version });
    const expected = buildWebKnowledgeBlock(['material_jvm_stack', 'http_header_jvm_web', 'http_header_proxy', 'http_header_xml'], installed);
    expect(d.web_knowledge_candidates).toEqual(expected);
    const compact = parseBody(await prepare(service, 'solver-W', { placement: 'compacting' }));
    expect(compact.mode).toBe('full');
    expect(compact.web_knowledge_candidates).toEqual(expected);
    expect(presented(service, 'solver-W')).toMatchObject({ delivery: 'compaction_context', web_knowledge_candidates: summarizeWebCandidateAudit(expected!) });
    // A delta whose base already saw the block never resends it.
    const visible = await prepare(service, 'solver-W', { messageID: 's2', placement: 'chat.message' });
    const store = (service as any).options.experienceStore as ExperienceStore;
    store.note({ run: 'A', challenge: 'W', session: 'solver-W', role: 'domain-solver', call: 'f2', message: 'mf2' }, { slot: 'facts', text: 'another fact' }, () => true);
    const plain = parseBody(await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'd2', visibleVersion: visible.version }));
    expect(plain.mode).toBe('delta');
    expect(plain).not.toHaveProperty('web_knowledge_candidates');

    // Vanished block against a base that had one -> full without the field.
    (service as any).knowledge.webHttpSignals.clear();
    (service as any).knowledge.webMaterialSignalCache.set('W', Promise.resolve([]));
    const gone = parseBody(await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'g', visibleVersion: visible.version }));
    expect(gone.mode).toBe('full');
    expect(gone).not.toHaveProperty('web_knowledge_candidates');
  });
});

describe('V5-1 control-service: challenge.assign, progress.read and switches', () => {
  it('assign lists undelivered candidate references (<= 8), excludes delivered files until a later redirect, and omits them with skillReferences off', async () => {
    const W = webChallenge('W', { 'requirements.txt': 'flask', 'package.json': '{}', 'nginx.conf': '', 'Dockerfile': 'FROM x' });
    const { service, skillRoot, observe, idle } = webService([W]);
    await copyRealSkillsTo(skillRoot);
    idle();
    observe('W', { 'www-authenticate': 'Bearer', 'content-type': 'text/xml', server: 'Tomcat' });
    const first = await assignTo(service, 'domain-solver', 'W');
    expect(first.recommended_skill_refs).toHaveLength(8);
    for (const f of first.recommended_skill_refs) expect(f).toMatch(/^(web-cve-playbook|web-exploitation|python-runtime-diagnosis|web-session-diagnosis)\/[a-z0-9-]+\.md$/);
    expect(first.recommended_skill_refs[0]).toBe('web-cve-playbook/cve-http-proxy-auth.md');
    // A delivered file is excluded.
    (service as any).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-http-proxy-auth.md'] } });
    const second = await assignTo(service, 'domain-solver', 'W');
    expect(second.recommended_skill_refs).not.toContain('web-cve-playbook/cve-http-proxy-auth.md');
    // A later applicable Coordinator redirect resets the delivered set.
    await tool(service, 'root', 'progress.note', { stage: 'recovery', route: 'redirect', summary: 'switch route', challenge: 'W', skip_review_reason: 'synthetic' });
    expect((await assignTo(service, 'domain-solver', 'W')).recommended_skill_refs[0]).toBe('web-cve-playbook/cve-http-proxy-auth.md');
    // Non-solver roles never get it.
    expect(await assignTo(service, 'recon', 'W')).not.toHaveProperty('recommended_skill_refs');

    const off = webService([webChallenge('W', { 'requirements.txt': 'flask' })], { skillReferences: false });
    await copyRealSkillsTo(off.skillRoot); off.idle();
    expect(await tool(off.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).toEqual({ challenge: 'W' });
    // Everything delivered -> omitted.
    const all = webService([webChallenge('W', { 'composer.json': '{}' })]);
    await copyRealSkillsTo(all.skillRoot); all.idle();
    (all.service as any).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-python-php.md', 'web-exploitation/file-upload-and-path.md'] } });
    expect(await tool(all.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).toEqual({ challenge: 'W' });
  });

  it('progress.read adds webKnowledgeCandidates per online challenge with candidates, and omits the key otherwise', async () => {
    const W = webChallenge('W', { 'pom.xml': '' }), X = webChallenge('X', {}), O = webChallenge('O', { 'pom.xml': '' }, null);
    const { service, skillRoot, observe } = webService([W, X, O]);
    await copyRealSkillsTo(skillRoot);
    const installed = await installedSkills();
    const read = await tool(service, 'root', 'progress.read');
    expect(read.webKnowledgeCandidates).toEqual({ W: buildWebKnowledgeBlock(['material_jvm_stack'], installed) });
    observe('X', { 'set-cookie': [`connect.sid=${SECRET}`] });
    const again = await tool(service, 'root', 'progress.read');
    expect(Object.keys(again.webKnowledgeCandidates)).toEqual(['W', 'X']);
    expect(JSON.stringify(again)).not.toContain(SECRET);
    const none = webService([webChallenge('X', {})]);
    await copyRealSkillsTo(none.skillRoot);
    expect(await tool(none.service, 'root', 'progress.read')).not.toHaveProperty('webKnowledgeCandidates');
  });

  it('webKnowledgeGuidance:false and methodIndex:false present nothing; empty candidates change neither payload shape nor version', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
    for (const context of [{ webKnowledgeGuidance: false }, { methodIndex: false }] as Array<Partial<ContextSettings>>) {
      const svc = webService([webChallenge('W', { 'requirements.txt': 'flask' })], context);
      await copyRealSkillsTo(svc.skillRoot);
      svc.observe('W', { server: 'nginx' });
      expect(parseBody(await prepare(svc.service, 'solver-W', { messageID: 's', placement: 'chat.message' }))).not.toHaveProperty('web_knowledge_candidates');
      expect(parseBody(await prepare(svc.service, 'root', { messageID: 'c', placement: 'chat.message' })).intake.challenges[0]).not.toHaveProperty('web_knowledge_candidates');
      expect(parseBody(await prepare(svc.service, 'critic', { messageID: 'k', placement: 'chat.message' }))).not.toHaveProperty('web_knowledge_candidates');
      expect(await tool(svc.service, 'root', 'progress.read')).not.toHaveProperty('webKnowledgeCandidates');
      svc.idle();
      expect(await tool(svc.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).not.toHaveProperty('recommended_skill_refs');
      expect((svc.service as any).knowledge.webHttpSignals.size).toBe(0);
    }
    const plain = { 'notes.txt': 'hello' };
    const on = webService([webChallenge('W', plain)]), off = webService([webChallenge('W', plain)], { webKnowledgeGuidance: false });
    await copyRealSkillsTo(on.skillRoot); await copyRealSkillsTo(off.skillRoot);
    for (const [session, id] of [['solver-W', 's1'], ['root', 'c1'], ['critic', 'k1']] as const) {
      const a = await prepare(on.service, session, { messageID: id, placement: 'chat.message' }), b = await prepare(off.service, session, { messageID: id, placement: 'chat.message' });
      expect(a.version).toBe(b.version);
      expect(Object.keys(parseBody(a))).toEqual(Object.keys(parseBody(b)));
    }
  });
});

// ---- Managed HTTP hooks through the real tool path ----
async function server(handler: RequestListener) {
  const s = createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  cleanup.register(() => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
async function httpFixture(target: string) {
  const dir = makeTempDir('v5-http-');
  const materialsDir = join(dir, 'W', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  const challenges = [{ id: 'W', title: null, reachability: null, materials: [], materialsDir, target: { protocol: 'http' as const, url: target, host: '127.0.0.1', port: Number(new URL(target).port) } }];
  const client = {
    session: {
      get: async () => ({ data: { parentID: 'root', agent: 'domain-solver' } }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root'
        ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit.filter(r => r.op === 'dispatch.register').map(r => {
            const callID = (r.detail as { callID: string }).callID;
            return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } };
          }) }]
        : [] }),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const c = new ControlService({ client: client as never, runId: 'run-v5', budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, allowHttpBatch: true },
    expiresAt: Date.now() + 60000, workdir: join(dir, 'opencode'), skillRoot: dir, challenges } as never);
  c.bindRoot('root');
  cleanup.register(() => c.stopAll('cleanup'));
  await c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'W' } });
  await c.handle('root', 'tool.before', { tool: 'task', callID: 'dispatch-a', args: { subagent_type: 'domain-solver', background: false } });
  await c.handle('a', 'chat.message', { agent: 'domain-solver' });
  let n = 0;
  const request = async (args: Record<string, unknown>) => { const callID = `r${++n}`; await c.handle('a', 'tool.before', { tool: 'ctf_http_request', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.request', args, callID }) as Promise<any>; };
  const batch = async (requests: object[]) => { const callID = `b${++n}`, args = { requests, timeout_ms: 5000 }; await c.handle('a', 'tool.before', { tool: 'ctf_http_batch', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.batch', args, callID }) as Promise<any>; };
  const state = () => (c as any).knowledge.webHttpSignals.get('W') as { reasons: Set<string>; connectionResets: number } | undefined;
  return { c, request, batch, state };
}

describe('V5-1 managed HTTP observation', () => {
  it('http.request and http.batch observe final response headers only (never redirect hops) and keep reason codes only', async () => {
    const target = await server((req, res) => {
      if (req.url === '/hop') { res.writeHead(302, { location: '/final', 'x-powered-by': 'PHP/8', 'set-cookie': `PHPSESSID=${SECRET}` }); res.end(); return; }
      if (req.url === '/final') { res.writeHead(200, { server: 'gunicorn', 'set-cookie': `token=${JWT}; Path=/` }); res.end('ok'); return; }
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<a/>');
    });
    const { c, request, batch, state } = await httpFixture(target);
    expect(await request({ url: `${target}/hop`, follow_redirects: true })).toMatchObject({ status: 200 });
    expect([...state()!.reasons]).toEqual(['http_header_python_web', 'http_header_jwt_auth']);
    const result = await batch([{ url: `${target}/x` }, { url: `${target}/y` }]);
    expect(result.results.map((r: any) => r.ok)).toEqual([true, true]);
    expect([...state()!.reasons].sort()).toEqual(['http_header_jwt_auth', 'http_header_python_web', 'http_header_xml']);
    expect(state()!.connectionResets).toBe(0);
    const kept = JSON.stringify({ reasons: [...state()!.reasons], resets: state()!.connectionResets });
    for (const leaked of [SECRET, 'eyJ', 'gunicorn']) expect(kept).not.toContain(leaked);
    expect(JSON.stringify(c.audit.filter(a => a.op !== 'tool.settled' && a.op !== 'tool.execute'))).not.toContain(SECRET);
  });

  it('counts managed connection resets (request and batch items); one is not enough, two raise http_connection_reset; aborts never count', async () => {
    const target = await server(q => { q.socket.destroy(); });
    const { request, batch, state } = await httpFixture(target);
    await expect(request({ url: `${target}/r1` })).rejects.toThrow('connection reset');
    expect(state()).toMatchObject({ connectionResets: 1 });
    expect(state()!.reasons.has('http_connection_reset')).toBe(false);
    const result = await batch([{ url: `${target}/b1` }, { url: `${target}/b2` }]);
    // V8 §2.2: each reset item also carries the closed transport diagnostics of its hop (accepted, then destroyed before any response).
    const reset = { ok: false, error: 'connection reset', transport: { phase: 'response_head', durationMs: expect.any(Number), bytesReceived: 0 } };
    expect(result.results).toEqual([reset, reset]);
    expect(state()).toMatchObject({ connectionResets: 3 });
    expect([...state()!.reasons]).toEqual(['http_connection_reset']);
  });

  it('a connection reset raised after the operation was aborted (timeout / cancel / cleanup) is never counted', async () => {
    const target = await server((_q, res) => { res.writeHead(200); res.end('ok'); });
    const { c, request, batch, state } = await httpFixture(target);
    const real = (c as any).httpAdapter.bind(c);
    (c as any).httpAdapter = (...args: unknown[]) => {
      const out = real(...args);
      return { ...out, adapter: { request: async (_a: unknown, op: { controller: AbortController }) => { op.controller.abort('cancelled'); throw new HttpRefused('connection reset'); } } };
    };
    await expect(request({ url: `${target}/x` })).rejects.toThrow();
    const result = await batch([{ url: `${target}/a` }, { url: `${target}/b` }]);
    expect(result.results.every((r: any) => r.ok === false && r.error !== 'connection reset')).toBe(true);
    expect(state()?.connectionResets ?? 0).toBe(0);
    // A plain timeout never counts either.
    const slow = await server(() => { /* never answers */ });
    const s = await httpFixture(slow);
    await expect(s.request({ url: `${slow}/t`, timeout_ms: 100 })).rejects.toThrow();
    expect(s.state()?.connectionResets ?? 0).toBe(0);
  });
});

// ---- V9-4 generic Web knowledge routing (moved from v9-reliability-critic-and-guidance in V17-P4) ----
describe('V9-4 generic Web knowledge routing', () => {
  const ADDED = ['config.ini', 'config.yml', 'config.yaml', 'config.toml', 'settings.ini', 'cargo.toml', 'makefile'];
  const installed = async () => loadInstalledSkills(join(REPO_ROOT, 'product', 'skills'));
  const SESSION_REFS = ['input-to-observable-effect', 'source-version-and-behavior-comparison'];

  it('connection resets route to both session references, which are installed', async () => {
    expect(WEB_REASON_REFS.http_connection_reset).toEqual(SESSION_REFS.map(r => ['web-session-diagnosis', r]));
    const block = buildWebKnowledgeBlock(['http_connection_reset'], await installed())!;
    expect(block.candidates).toEqual([{ skill: 'web-session-diagnosis', refs: SESSION_REFS, reasons: ['http_connection_reset'], sources: ['http_transport'] }]);
  });

  it('standard config and build file names raise material_build_or_config only, in any directory and letter case', async () => {
    for (const name of ADDED) for (const form of [name, name.toUpperCase(), `app/src/${name}`, `app\\${name}`]) expect(detectWebNameReasons(form), form).toEqual(['material_build_or_config']);
    expect(buildWebKnowledgeBlock(['material_build_or_config'], await installed())!.candidates).toEqual([
      { skill: 'web-exploitation', refs: ['build-config-and-supply-chain'], reasons: ['material_build_or_config'], sources: ['material'] }]);
  });

  it('matches whole base names only', () => {
    for (const name of ['config', 'config.txt', 'config.ini.txt', 'myconfig.ini', 'config.ini/readme.txt', 'app.config.yml', 'settings.txt', 'settings.ini.md', 'cargo.lock', 'cargo.toml.orig', 'makefile.txt', 'makefile.am', 'notmakefile', 'data.ini', 'notes.yaml', 'table.toml', 'readme.md', ''])
      expect(detectWebNameReasons(name), name).toEqual([]);
  });

  it('works for pinned material files and ZIP entries of online challenges, never for an offline one', async () => {
    const materialsDir = makeTempDir('v9-');
    mkdirSync(join(materialsDir, 'app'));
    writeFileSync(join(materialsDir, 'app', 'config.ini'), '[server]\nport = 8080\n');
    writeFileSync(join(materialsDir, 'notes.ini'), 'x = 1\n');
    const signals = (target: string | null, names: string[]) => detectWebMaterialSignals({ target, materialsDir, materials: names.map(name => ({ name })) } as never);
    expect(await signals('http://127.0.0.1:1', ['app/config.ini'])).toEqual(['material_build_or_config']);
    expect(await signals('http://127.0.0.1:1', ['notes.ini'])).toEqual([]);
    expect(await signals(null, ['app/config.ini'])).toEqual([]);
    const name = Buffer.from('src/Makefile'), head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(name.length, 26);
    expect(detectWebMaterialReasons('bundle.zip', Buffer.concat([head, name]))).toEqual(['material_build_or_config']);
  });

  it(`stays within ${WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES} B with every reason at once, for one and for several challenges`, async () => {
    const skills = await installed();
    const all = buildWebKnowledgeBlock(WEB_REASON_CODES, skills)!;
    expect(WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES).toBe(1536);
    expect(jsonBytes(all)).toBeLessThanOrEqual(1536);
    const both = buildWebKnowledgeBlock(['material_build_or_config', 'http_connection_reset'], skills)!;
    expect(both.candidates.map(c => [c.skill, c.refs])).toEqual([['web-exploitation', ['build-config-and-supply-chain']], ['web-session-diagnosis', SESSION_REFS]]);
    expect(jsonBytes(fitCriticWebKnowledgeBlock(['X', 'Y', 'Z'].map(challenge => ({ challenge, candidates: all.candidates })))!)).toBeLessThanOrEqual(1536);
  });
});
