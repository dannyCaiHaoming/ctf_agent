import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { type ControlOptions, type ControlService } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { HttpRefused } from '../../apps/launcher/src/http-tools.js';
import { formatMethodIndex, loadInstalledSkills, METHOD_INDEX_MAX_BYTES } from '../../apps/launcher/src/method-index.js';
import {
  detectMagicFacts, detectOfflineKnowledgeCandidates, fitOfflineKnowledgeBlock, OFFLINE_GUIDANCE_SKILLS, OFFLINE_KNOWLEDGE_ADVISORY_NOTE,
  OFFLINE_KNOWLEDGE_CANDIDATES_MAX_BYTES, OFFLINE_REASON_CODES, summarizeKnowledgeLifecycle, summarizeOfflineCandidateAudit,
  type OfflineKnowledgeBlock
} from '../../apps/launcher/src/offline-knowledge-guidance.js';
import {
  buildWebKnowledgeBlock, detectWebHttpHeaderReasons, detectWebMaterialReasons, detectWebMaterialSignals, detectWebNameReasons, fitCriticWebKnowledgeBlock,
  fitWebKnowledgeBlock, summarizeWebCandidateAudit, summarizeWebKnowledgeLifecycle, WEB_GUIDANCE_SKILLS, WEB_KNOWLEDGE_ADVISORY_NOTE,
  WEB_KNOWLEDGE_CANDIDATES_MAX_BYTES, WEB_REASON_CODES, WEB_REASON_REFS, zipEntryNames, type WebKnowledgeBlock, type WebKnowledgeCandidate
} from '../../apps/launcher/src/web-knowledge-guidance.js';
import { effectiveContext, loadReleaseProfile, webKnowledgeGuidanceEnabled, type ContextSettings } from '../../apps/cli/src/composition/releaseProfile.js';
import { computeKnowledgeFunnel } from '../../apps/launcher/src/knowledge-funnel.js';
import { prepareRun, type PreparedChallenge } from '../../apps/launcher/src/run-prep.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { copyRealSkillsTo, lastPresentedDetail, loadRealInstalledSkills, presentContext, REPO_ROOT } from './helpers/skill-fixtures.js';
import { prepareContext as prepare, parseResult as parseBody, jsonBytes, buildControlService } from './helpers/control-service-harness.js';
import { bindWorking, createStubService, dispatchTranscript, storeIn } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';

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

function materialChallenge(prefix: string, id: string, files: Files, target: PreparedChallenge['target']): PreparedChallenge {
  const dir = join(makeTempDir(`${prefix}-${id}-`), 'materials');
  mkdirSync(dir, { recursive: true });
  const materials = Object.entries(files).map(([name, content]) => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    writeFileSync(join(dir, name), bytes);
    return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  });
  return { id, title: null, target, reachability: null, materials, materialsDir: dir };
}
const makeChallenge = (id: string, files: Files, target: PreparedChallenge['target'] = null) => materialChallenge('okg', id, files, target);
const detect = async (files: Files, target: PreparedChallenge['target'] = null) => detectOfflineKnowledgeCandidates(makeChallenge('t', files, target), await installedSkills());
const bySkill = (block: OfflineKnowledgeBlock | undefined, skill: string) => block?.candidates.find(c => c.skill === skill);
const WEB_TARGET = { protocol: 'http', url: 'http://127.0.0.1:8080/' } as unknown as PreparedChallenge['target'];

describe('V3-P2 detector: seven synthetic material classes', () => {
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

  it('6. unrecognizable random bytes -> undefined (no field)', async () => {
    expect(await detect({ 'blob': randomBytes('okg-random-1', 4096), 'blob2.dat': randomBytes('okg-random-2', 300) })).toBeUndefined();
  });

  it('7. a simple offline text task -> undefined (no field)', async () => {
    expect(await detect({
      'statement.md': 'Read notes.txt and count how many lines mention apples. Reply with the number only.',
      'notes.txt': 'I like apples.\nBananas are yellow.\nApples and pears.\nThe weather is nice today.\n'
    })).toBeUndefined();
    // 含非 ASCII 字元的文字不判為編碼，即使其餘字元都是十六進位。
    expect(await detect({ 'notes.txt': `é${'4f6666c96e655f68'.repeat(3)}\n` })).toBeUndefined();
  });
});

describe('V3-P2 detector: boundaries', () => {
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
/** Stub service over a fresh store and product skill root; the caller binds the sessions. */
function unboundService(prefix: string, challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const root = makeTempDir(prefix);
  const workdir = join(root, 'opencode');
  const skillRoot = join(workdir, 'config', 'pi', 'skills');
  mkdirSync(workdir, { recursive: true });
  const store = storeIn(cleanup, root);
  const service = createStubService(root, {
    ...(context ? { context } : {}), experienceStore: store, workdir, skillRoot,
    expiresAt: Date.now() + 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3 }, challenges
  });
  return { service, store, skillRoot };
}
function makeService(challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const { service, store, skillRoot } = unboundService('okg-svc-', challenges, context);
  service.bindRoot('root');
  const bindRole = (sessionID: string, role: string, challengeId?: string) => bindWorking(service, sessionID, role, challengeId);
  for (const c of challenges) { bindRole(`solver-${c.id}`, 'domain-solver', c.id); bindRole(`recon-${c.id}`, 'recon', c.id); bindRole(`engineer-${c.id}`, 'engineer', c.id); }
  store.note({ run: 'A', challenge: challenges[0]!.id, session: `recon-${challenges[0]!.id}`, role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  return { service, store, skillRoot };
}

describe('V3-P2 control-service: projection, versioning and audit', () => {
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
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ2NSJ9', 'c2lnbmF0dXJlX3Y1'].join('.'); // 拼接構成，避免洩漏掃描把合成樣本當成金鑰

// ---- Synthetic, inert ZIP layouts (never decompressed; only entry names are read). ----
const local = (name: string) => { const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(name.length, 26); return Buffer.concat([h, Buffer.from(name)]); };
const central = (name: string, length = name.length) => { const h = Buffer.alloc(46); h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(length, 28); return Buffer.concat([h, Buffer.from(name)]); };
const eocd = () => { const b = Buffer.alloc(22); b.writeUInt32LE(0x06054b50, 0); return b; };
const webZip = (entries: string[]) => Buffer.concat([...entries.map(local), ...entries.map(n => central(n)), eocd()]);
/** First local entry is neutral; the stack markers sit only in the central directory past the 8,192-byte prefix. */
const zipTailOnly = (markers: string[]) => Buffer.concat([local('readme.txt'), Buffer.alloc(20_000), central('readme.txt'), ...markers.map(n => central(n)), eocd()]);

const WEB_HTTP_TARGET = { protocol: 'http', url: 'http://127.0.0.1:8080/', host: '127.0.0.1', port: 8080 } as unknown as PreparedChallenge['target'];
const webChallenge = (id: string, files: Files, target: PreparedChallenge['target'] = WEB_HTTP_TARGET) => materialChallenge('v5', id, files, target);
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
    const load = async (extra: Record<string, unknown>) => {
      const path = join(dir, `p-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(path, JSON.stringify({ profileId: 'p', pi: { configPath: 'pi.json' }, reference: { enabled: false }, os: { platform: 'linux' },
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
  const { service, store, skillRoot } = unboundService('v5-svc-', challenges, context);
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  const bindRole = (sessionID: string, role: string, challengeId?: string) => bindWorking(service, sessionID, role, challengeId);
  for (const c of challenges) bindRole(`solver-${c.id}`, 'domain-solver', c.id);
  // Assign tests: a completed solver execution keeps its challenge history without occupying the solver slot.
  const idle = () => { for (const c of challenges) internalsOf(service).executions.get(`ex-solver-${c.id}`)!.state = 'completed'; };
  bindRole('critic', 'recovery-critic');
  store.note({ run: 'A', challenge: challenges[0]!.id, session: `solver-${challenges[0]!.id}`, role: 'domain-solver', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  const observe = (challenge: string, headers: unknown) => internalsOf(service).knowledge.observeWebHttpHeaders(challenge, headers);
  return { service, store, skillRoot, observe, idle };
}
const tool = (service: ControlService, session: string, name: string, args: Record<string, unknown> = {}) => service.handle(session, 'tool.execute', { tool: name, args }) as Promise<any>;
/** A fresh declaration each time: clear the previous one of the same role first. */
const assignTo = async (service: ControlService, role: string, challenge: string) => { await tool(service, 'root', 'challenge.unassign', { role }); return tool(service, 'root', 'challenge.assign', { role, challenge }); };

describe('V5-1 control-service: Coordinator intake', () => {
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
    internalsOf(only.service).knowledge['webHttpSignals'].clear();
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
    const store = internalsOf(service).options.experienceStore as ExperienceStore;
    store.note({ run: 'A', challenge: 'W', session: 'solver-W', role: 'domain-solver', call: 'f2', message: 'mf2' }, { slot: 'facts', text: 'another fact' }, () => true);
    const plain = parseBody(await prepare(service, 'solver-W', { placement: 'tool.execute.after', callID: 'd2', visibleVersion: visible.version }));
    expect(plain.mode).toBe('delta');
    expect(plain).not.toHaveProperty('web_knowledge_candidates');

    // Vanished block against a base that had one -> full without the field.
    internalsOf(service).knowledge['webHttpSignals'].clear();
    internalsOf(service).knowledge['webMaterialSignalCache'].set('W', Promise.resolve([]));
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
    internalsOf(service).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-http-proxy-auth.md'] } });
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
    internalsOf(all.service).record('solver-W', 'context.presented', true, undefined, { challenge: 'W', skill_references: { files: ['web-cve-playbook/cve-python-php.md', 'web-exploitation/file-upload-and-path.md'] } });
    expect(await tool(all.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).toEqual({ challenge: 'W' });
  });

  it('assign.recommended records exactly the returned references before the reply, nothing when there are none, and leaves the assign record as it was', async () => {
    const W = webChallenge('W', { 'requirements.txt': 'flask' });
    const { service, skillRoot, idle } = webService([W]);
    await copyRealSkillsTo(skillRoot); idle();
    const reply = await tool(service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' });
    expect(reply.recommended_skill_refs.length).toBeGreaterThan(0);
    const records = service.audit.filter(a => a.op.startsWith('assign'));
    expect(records.map(a => a.op)).toEqual(['assign', 'assign.recommended']);
    expect(records[0]!.detail).toEqual({ role: 'domain-solver', challenge: 'W', version: undefined });
    // The prose-carrying undelivered hint never enters the audit; the reference keys are those of the reply.
    expect(records[1]!.detail).toEqual({ role: 'domain-solver', challenge: 'W', recommended_skill_refs: reply.recommended_skill_refs });

    const none = webService([webChallenge('W', {})]);
    await copyRealSkillsTo(none.skillRoot); none.idle();
    expect(await tool(none.service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).not.toHaveProperty('recommended_skill_refs');
    expect(none.service.audit.filter(a => a.op === 'assign.recommended')).toEqual([]);
  });

  it('an unassign racing the pending recommendation keeps the committed assign semantics and leaves no declaration behind', async () => {
    const W = webChallenge('W', { 'requirements.txt': 'flask' });
    const { service, skillRoot, idle } = webService([W]);
    await copyRealSkillsTo(skillRoot); idle();
    const knowledge = internalsOf(service).knowledge;
    const read = knowledge.recommendedSkillRefs.bind(knowledge);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(knowledge, 'recommendedSkillRefs').mockImplementation(async (...args) => { await gate; return read(...args); });

    const assigning = tool(service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' });
    expect(await tool(service, 'root', 'challenge.unassign', { role: 'domain-solver' })).toEqual({ cleared: true });
    release();
    expect((await assigning).recommended_skill_refs.length).toBeGreaterThan(0);
    // The trailing record only describes what the reply recommended; it does not revive the cleared declaration.
    expect(service.audit.filter(a => a.op.startsWith('assign')).map(a => a.op)).toEqual(['assign', 'assign.clear', 'assign.recommended']);
    await expect(tool(service, 'root', 'challenge.assign', { role: 'domain-solver', challenge: 'W' })).resolves.toMatchObject({ challenge: 'W' });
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
});

// ---- Managed HTTP hooks through the real tool path ----
async function server(handler: RequestListener) {
  const s = createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  cleanup.register(() => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); }));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}
async function httpFixture(target: string, createHttpTools?: ControlOptions['createHttpTools']) {
  const dir = makeTempDir('v5-http-');
  const materialsDir = join(dir, 'W', 'materials');
  mkdirSync(materialsDir, { recursive: true });
  const challenges = [{ id: 'W', title: null, reachability: null, materials: [], materialsDir, target: { protocol: 'http' as const, url: target, host: '127.0.0.1', port: Number(new URL(target).port) } }];
  const client = {
    session: {
      get: async () => ({ data: { parentID: 'root', agent: 'domain-solver' } }),
      messages: dispatchTranscript(() => c),
      children: async () => ({ data: [] }),
      abort: async () => ({ data: true })
    }
  };
  const c: ControlService = buildControlService({ client: client as never, runId: 'run-v5', budget: { maxModelCalls: 50, maxObservableTokens: 10000, maxToolJobs: 20, allowHttpBatch: true },
    expiresAt: Date.now() + 60000, workdir: join(dir, 'opencode'), skillRoot: dir, challenges, createHttpTools } as never);
  c.bindRoot('root');
  cleanup.register(() => c.stopAll('cleanup'));
  await c.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'W' } });
  await c.handle('root', 'tool.before', { tool: 'task', callID: 'dispatch-a', args: { subagent_type: 'domain-solver', background: false } });
  await c.handle('a', 'chat.message', { agent: 'domain-solver' });
  let n = 0;
  const request = async (args: Record<string, unknown>) => { const callID = `r${++n}`; await c.handle('a', 'tool.before', { tool: 'ctf_http_request', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.request', args, callID }) as Promise<any>; };
  const batch = async (requests: object[]) => { const callID = `b${++n}`, args = { requests, timeout_ms: 5000 }; await c.handle('a', 'tool.before', { tool: 'ctf_http_batch', callID, args }); return c.handle('a', 'tool.execute', { tool: 'http.batch', args, callID }) as Promise<any>; };
  const state = () => internalsOf(c).knowledge['webHttpSignals'].get('W') as { reasons: Set<string>; connectionResets: number } | undefined;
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
    const { request, batch, state } = await httpFixture(target, () => ({ request: async (_a: unknown, op: { controller: AbortController }) => {
      op.controller.abort('cancelled'); throw new HttpRefused('connection reset');
    } }) as never);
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
  const installed = async () => loadInstalledSkills(join(REPO_ROOT, 'product', 'skills'));
  const SESSION_REFS = ['input-to-observable-effect', 'source-version-and-behavior-comparison'];

  it('connection resets route to both session references, which are installed', async () => {
    expect(WEB_REASON_REFS.http_connection_reset).toEqual(SESSION_REFS.map(r => ['web-session-diagnosis', r]));
    const block = buildWebKnowledgeBlock(['http_connection_reset'], await installed())!;
    expect(block.candidates).toEqual([{ skill: 'web-session-diagnosis', refs: SESSION_REFS, reasons: ['http_connection_reset'], sources: ['http_transport'] }]);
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

// ---- V26.3 online targets: a plain ZIP alone is not an archive-forensics signal ----
const ARCHIVE_CANDIDATE = (files: string[]) => ({ skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis'], reasons: ['magic_zip'], files });
const JAR_CANDIDATE = (files: string[]) => ({ skill: 'reverse-binary-analysis', refs: ['bytecode-and-firmware-unpacking'], reasons: ['zip_jar_or_apk'], files });
const ONLINE_TARGETS = {
  http: { protocol: 'http', url: 'http://127.0.0.1:8080/', host: '127.0.0.1', port: 8080 },
  https: { protocol: 'https', url: 'https://127.0.0.1:8443/', host: '127.0.0.1', port: 8443 },
  tcp: { protocol: 'tcp', host: '127.0.0.1', port: 9000 }
} satisfies Record<string, NonNullable<PreparedChallenge['target']>>;
/** A caller that skips `prepareRun` can still pass `undefined`; the type excludes it, and `detect()` would turn it into `null`. */
const NO_TARGET_FIELD = undefined as unknown as PreparedChallenge['target'];
const RSA_STATEMENT = 'An RSA modulus n = 0xC0FFEE1234567890ABCDEF01 and ciphertext c = 123456789012345 are given in the text.';

/** A well-formed stored (uncompressed) ZIP: real CRC, sizes, name lengths, local offsets and EOCD counts. */
function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const body = Buffer.from(content), nameBytes = Buffer.from(name), crc = crc32(body);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt32LE(crc, 14); l.writeUInt32LE(body.length, 18); l.writeUInt32LE(body.length, 22); l.writeUInt16LE(nameBytes.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(body.length, 24);
    c.writeUInt16LE(nameBytes.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(l, nameBytes, body); centrals.push(c, nameBytes);
    offset += l.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals), end = eocd(), count = Object.keys(entries).length;
  end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
const plainZip = () => storedZip({ 'src/readme.txt': 'synthetic text\n', 'src/data.txt': 'more text\n' });

const detectAt = async (files: Files, target: PreparedChallenge['target'], skills?: Awaited<ReturnType<typeof installedSkills>>) =>
  detectOfflineKnowledgeCandidates(materialChallenge('v263', 't', files, target), skills ?? await installedSkills());

describe('V26.3 detector: plain ZIP attachments of an online challenge', () => {
  const PLAIN: Record<string, Files> = {
    'legacy fixture without name lengths': { 'bundle.zip': zip(['a.txt']) },
    'well-formed headers': { 'bundle.zip': plainZip() },
    'generic .bin extension': { 'bundle.bin': plainZip() },
    'no extension': { 'bundle': plainZip() },
    'empty ZIP (EOCD only)': { 'empty.zip': eocd() },
    'neutral names in both bounded windows': { 'large.zip': zipMarkerOnlyInTail('docs/readme.txt') }
  };

  it.each(Object.entries(PLAIN))('%s: suppressed for HTTP / HTTPS / TCP and a directly passed undefined target, kept for target null', async (_label, files) => {
    const skills = await installedSkills();
    for (const [protocol, target] of Object.entries(ONLINE_TARGETS)) expect(await detectAt(files, target, skills), protocol).toBeUndefined();
    expect(await detectAt(files, NO_TARGET_FIELD, skills)).toBeUndefined();
    expect((await detectAt(files, null, skills))?.candidates).toEqual([ARCHIVE_CANDIDATE(Object.keys(files))]);
    // The pure magic-byte facts know no target and stay as they were.
    for (const [name, bytes] of Object.entries(files)) expect(detectMagicFacts(name, bytes as Buffer))
      .toEqual([{ reason: 'magic_zip', cls: 'archive', skill: 'misc-forensics-analysis', ref: 'archive-and-metadata-analysis' }]);
  });

  it('a challenge list entry without target is normalised to null by prepareRun and keeps its candidate', async () => {
    const dir = makeTempDir('v263-prep-'), workspace = join(dir, 'workspace'), evidence = join(dir, 'evidence');
    mkdirSync(workspace); mkdirSync(evidence);
    writeFileSync(join(dir, 'bundle.zip'), plainZip());
    writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', materials: ['bundle.zip'] }] }));
    const [prepared] = await prepareRun({ challengesPath: join(dir, 'challenges.json'), workspace, evidence, secrets: [] });
    expect(prepared!.target).toBeNull();
    expect((await detectOfflineKnowledgeCandidates(prepared!, await installedSkills()))?.candidates).toEqual([ARCHIVE_CANDIDATE(['bundle.zip'])]);
  });

  it('plain ZIP plus a crypto statement: both kept for target null; neither for a target object or a directly passed undefined', async () => {
    const files: Files = { 'statement.md': RSA_STATEMENT, 'bundle.zip': plainZip() };
    expect((await detectAt(files, null))?.candidates).toEqual([
      ARCHIVE_CANDIDATE(['bundle.zip']),
      { skill: 'crypto-mathematics-analysis', refs: ['cryptographic-primitives'], reasons: ['crypto_primitive_params'], files: ['statement.md'] }
    ]);
    expect(await detectAt(files, ONLINE_TARGETS.http)).toBeUndefined();
    expect(await detectAt(files, NO_TARGET_FIELD)).toBeUndefined();
  });

  it('several plain ZIPs never corroborate each other', async () => {
    const files: Files = { 'a.zip': plainZip(), 'b.zip': zip(['b.txt']), 'c.bin': plainZip(), 'd.zip': eocd() };
    expect(await detectAt(files, ONLINE_TARGETS.http)).toBeUndefined();
    expect((await detectAt(files, null))?.candidates).toEqual([ARCHIVE_CANDIDATE(Object.keys(files))]);
  });

  it('a plain ZIP beside other evidence drops out alone and is never attached to the surviving candidates', async () => {
    const params = '{"modulus":"0xC0FFEE1234567890ABCDEF01","alg":"RSA"}';
    expect((await detectAt({ 'first.zip': plainZip(), 'pack.tar': tar(), 'tool.bin': elf(2), 'params.json': params, 'last.zip': plainZip() }, ONLINE_TARGETS.http))?.candidates).toEqual([
      { skill: 'reverse-binary-analysis', refs: ['binary-format-and-static-analysis'], reasons: ['magic_elf64'], files: ['tool.bin'] },
      { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis'], reasons: ['magic_tar'], files: ['pack.tar'] },
      { skill: 'crypto-mathematics-analysis', refs: ['cryptographic-primitives'], reasons: ['crypto_primitive_params'], files: ['params.json'] }
    ]);
    for (const [name, bytes] of [['app.jar', zip(['META-INF/MANIFEST.MF'])], ['app.apk', zipMarkerOnlyInTail('classes.dex')]] as const)
      expect((await detectAt({ 'src.zip': plainZip(), [name]: bytes }, ONLINE_TARGETS.http))?.candidates).toEqual([JAR_CANDIDATE([name]), ARCHIVE_CANDIDATE([name])]);
    expect((await detectAt({ 'src.zip': plainZip(), 'notes.txt': plainZip() }, ONLINE_TARGETS.http))?.candidates).toEqual([
      { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis', 'file-format-and-encoding'], reasons: ['magic_zip', 'extension_mismatch'], files: ['notes.txt'] }
    ]);
  });
});

describe('V26.3 detector: ZIP files with an independent fact keep every hit online', () => {
  it.each(['notes.txt', 'picture.png', 'Main.class'])('a ZIP named %s keeps its extension mismatch', async name => {
    const online = await detectAt({ [name]: plainZip() }, ONLINE_TARGETS.http);
    expect(online?.candidates).toEqual([
      { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis', 'file-format-and-encoding'], reasons: ['magic_zip', 'extension_mismatch'], files: [name] }
    ]);
    expect(online).toEqual(await detectAt({ [name]: plainZip() }, null));
  });

  it('JAR / APK markers in the first or the tail window keep both candidates, and a marker ZIP named .txt keeps all hits', async () => {
    for (const marker of ['META-INF/MANIFEST.MF', 'classes.dex']) for (const bytes of [zip([marker]), storedZip({ [marker]: 'x' }), zipMarkerOnlyInTail(marker)]) {
      expect((await detectAt({ 'pkg.zip': bytes }, ONLINE_TARGETS.http))?.candidates).toEqual([JAR_CANDIDATE(['pkg.zip']), ARCHIVE_CANDIDATE(['pkg.zip'])]);
      expect((await detectAt({ 'pkg.txt': bytes }, ONLINE_TARGETS.http))?.candidates).toEqual([
        { skill: 'reverse-binary-analysis', refs: ['bytecode-and-firmware-unpacking'], reasons: ['zip_jar_or_apk', 'extension_mismatch'], files: ['pkg.txt'] },
        { skill: 'misc-forensics-analysis', refs: ['archive-and-metadata-analysis', 'file-format-and-encoding'], reasons: ['magic_zip', 'extension_mismatch'], files: ['pkg.txt'] }
      ]);
    }
  });

  it('with only misc-forensics-analysis installed, a marker ZIP keeps that candidate while a plain ZIP stays suppressed', async () => {
    const onlyMisc = (await installedSkills()).filter(s => s.name === 'misc-forensics-analysis');
    expect(onlyMisc).toHaveLength(1);
    expect((await detectAt({ 'app.jar': zip(['META-INF/MANIFEST.MF']) }, ONLINE_TARGETS.http, onlyMisc))?.candidates).toEqual([ARCHIVE_CANDIDATE(['app.jar'])]);
    expect(await detectAt({ 'src.zip': plainZip() }, ONLINE_TARGETS.http, onlyMisc)).toBeUndefined();
  });

  it('a suppressed ZIP never falls through to the text heuristics: NUL-free prefix followed by three timestamp lines', async () => {
    const lines = '\n2026-01-02T03:04:05Z start\n2026-01-02T03:04:06Z step\n2026-01-02T03:04:07Z stop\n';
    const disguised = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(lines)]);
    expect(disguised.includes(0)).toBe(false);
    // The same lines without the ZIP prefix are a log hit online, so only the magic branch keeps the heuristic away.
    expect((await detectAt({ 'events.bin': lines }, ONLINE_TARGETS.http))?.candidates[0]?.reasons).toEqual(['timestamped_log']);
    for (const name of ['events.bin', 'events.zip']) {
      expect(await detectAt({ [name]: disguised }, ONLINE_TARGETS.http)).toBeUndefined();
      expect((await detectAt({ [name]: disguised }, null))?.candidates).toEqual([ARCHIVE_CANDIDATE([name])]);
    }
  });
});

describe('V26.3 parser controls: entry-name parser and raw marker scan are unchanged', () => {
  it('well-formed headers: names are readable; online suppressed, offline kept', async () => {
    expect(zipEntryNames([plainZip()])).toEqual(['src/readme.txt', 'src/data.txt', 'src/readme.txt', 'src/data.txt']);
    expect(await detectAt({ 'src.zip': plainZip() }, ONLINE_TARGETS.http)).toBeUndefined();
    expect((await detectAt({ 'src.zip': plainZip() }, null))?.candidates).toEqual([ARCHIVE_CANDIDATE(['src.zip'])]);
  });

  it('truncated headers (shorter than a local header, or a name length past the end) parse to [] and stay a plain ZIP', async () => {
    const overrun = local('a.txt');
    overrun.writeUInt16LE(0xffff, 26);
    for (const bytes of [plainZip().subarray(0, 20), overrun]) {
      expect(zipEntryNames([bytes])).toEqual([]);
      expect(detectMagicFacts('cut.zip', bytes).map(f => f.reason)).toEqual(['magic_zip']);
      expect(await detectAt({ 'cut.zip': bytes }, ONLINE_TARGETS.http)).toBeUndefined();
      expect((await detectAt({ 'cut.zip': bytes }, null))?.candidates).toEqual([ARCHIVE_CANDIDATE(['cut.zip'])]);
    }
  });

  it('a marker only inside a member body: the parser reads neutral names, the raw scan still reports a JAR / APK', async () => {
    const bytes = storedZip({ 'readme.txt': 'mentions META-INF/ and classes.dex\n' });
    expect(zipEntryNames([bytes])).toEqual(['readme.txt', 'readme.txt']);
    expect(detectMagicFacts('src.zip', bytes).map(f => f.reason)).toEqual(['zip_jar_or_apk', 'magic_zip']);
    expect((await detectAt({ 'src.zip': bytes }, ONLINE_TARGETS.http))?.candidates).toEqual([JAR_CANDIDATE(['src.zip']), ARCHIVE_CANDIDATE(['src.zip'])]);
  });
});

/** Coordinator plus Domain Solver, Recon and an enabled Static Analyst per challenge; a fixed clock makes versions comparable between arms. */
async function zipService(challenges: PreparedChallenge[], context?: Partial<ContextSettings>) {
  const root = makeTempDir('v263-svc-'), workdir = join(root, 'opencode'), skillRoot = join(workdir, 'config', 'pi', 'skills');
  mkdirSync(workdir, { recursive: true });
  await copyRealSkillsTo(skillRoot);
  const store = storeIn(cleanup, root);
  const service = createStubService(root, { ...(context ? { context } : {}), experienceStore: store, workdir, skillRoot, expiresAt: Date.now() + 60_000,
    budget: { maxModelCalls: 100, maxObservableTokens: 100_000, maxToolJobs: 3, allowParallelStaticAnalysis: true }, challenges });
  cleanup.register(() => service.stopAll('test'));
  service.bindRoot('root');
  for (const c of challenges) for (const [prefix, role] of [['solver', 'domain-solver'], ['recon', 'recon'], ['analyst', 'static-analyst']] as const) bindWorking(service, `${prefix}-${c.id}`, role, c.id);
  // Written by a session that is never projected: a role's own steps carry random step ids, which would differ between arms.
  store.note({ run: 'A', challenge: challenges[0]!.id, session: 'seed', role: 'recon', call: 'seed', message: 'm0' }, { slot: 'facts', text: 'seed fact' }, () => true);
  const installed = await loadInstalledSkills(skillRoot);
  /** Presents one full projection per placement; the funnel and lifecycle cover this session's audit only. */
  const project = async (session: string, agent: string) => {
    const full = await prepare(service, session, { messageID: `${session}-1`, placement: 'chat.message' });
    await present(service, session, full, `${session}-1`, agent);
    const fullDetail = presented(service, session);
    const compact = await prepare(service, session, { placement: 'compacting' });
    const audit = service.audit.filter(a => a.sessionID === session);
    return {
      views: [{ version: full.version, body: parseBody(full), detail: fullDetail }, { version: compact.version, body: parseBody(compact), detail: presented(service, session) }],
      funnel: computeKnowledgeFunnel(audit, installed), discovered: summarizeKnowledgeLifecycle(audit, installed).discovered
    };
  };
  return { service, store, project };
}
const fixClock = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-24T00:00:00Z')); };
/** The same materials and role with only `offlineKnowledgeGuidance` switched. */
async function guidanceArms(files: Files, target: PreparedChallenge['target'], session: string, agent: string, context: Partial<ContextSettings> = {}) {
  const arm = async (extra: Partial<ContextSettings>) => (await zipService([materialChallenge('v263', 'X', files, target)], { ...context, ...extra })).project(session, agent);
  return { on: await arm({}), off: await arm({ offlineKnowledgeGuidance: false }) };
}

describe('V26.3 control-service: arms that differ only in offlineKnowledgeGuidance', () => {
  // `web`: whether the role's projection carries Web candidates at all (Recon never does).
  const ROLES: Array<{ label: string; session: string; agent: string; context?: Partial<ContextSettings>; web: boolean }> = [
    { label: 'Coordinator (workbook on)', session: 'root', agent: 'coordinator', web: true },
    { label: 'Coordinator (workbook off)', session: 'root', agent: 'coordinator', context: { workbook: false }, web: true },
    { label: 'Domain Solver', session: 'solver-X', agent: 'domain-solver', web: true },
    { label: 'Recon', session: 'recon-X', agent: 'recon', web: false },
    { label: 'Static Analyst', session: 'analyst-X', agent: 'static-analyst', web: true }
  ];
  /** The object that carries the candidate fields: the challenge entry of the Coordinator intake, or the projection itself. */
  const carrier = (body: any, session: string) => session === 'root' ? body.intake.challenges[0] : body;

  it.each(ROLES)('$label: a plain ZIP without Web signals gives equal versions and fields, no candidate and suggested 0', async ({ session, agent, context }) => {
    fixClock();
    const { on, off } = await guidanceArms({ 'source.zip': plainZip() }, ONLINE_TARGETS.http, session, agent, context);
    for (const [i, view] of on.views.entries()) {
      expect(view.version).toBe(off.views[i]!.version);
      expect(view.body).toEqual(off.views[i]!.body);
      expect(view.body.mode).toBe('full');
      expect(carrier(view.body, session)).not.toHaveProperty('offline_knowledge_candidates');
      expect(carrier(view.body, session)).not.toHaveProperty('web_knowledge_candidates');
      expect(view.detail).not.toHaveProperty('offline_knowledge_candidates');
      expect(view.detail).not.toHaveProperty('web_knowledge_candidates');
    }
    for (const arm of [on, off]) {
      expect(arm.funnel.suggested).toBe(0);
      expect(arm.discovered).toEqual({ methodIndexPresented: true, candidateSkills: [], candidateRefs: [] });
    }
    // Control: the comparison does see a difference once the same ZIP belongs to an offline challenge.
    const offline = await guidanceArms({ 'source.zip': plainZip() }, null, session, agent, context);
    expect(offline.on.views[0]!.version).not.toBe(offline.off.views[0]!.version);
    expect(carrier(offline.on.views[0]!.body, session).offline_knowledge_candidates.candidates).toEqual([ARCHIVE_CANDIDATE(['source.zip'])]);
    expect([offline.on.funnel.suggested, offline.off.funnel.suggested]).toEqual([1, 0]);
  });

  it.each(ROLES)('$label: a source ZIP with Web signals has no offline summary while the Web summary and suggested count stay', async ({ session, agent, context, web }) => {
    fixClock();
    const { on, off } = await guidanceArms({ 'source.zip': storedZip({ 'app/requirements.txt': 'flask\n', 'app/Dockerfile': 'FROM scratch\n' }) }, ONLINE_TARGETS.http, session, agent, context);
    const expected = buildWebKnowledgeBlock(['material_python_web', 'material_build_or_config'], await installedSkills());
    for (const [i, view] of on.views.entries()) {
      const other = off.views[i]!;
      expect(view.version).toBe(other.version);
      for (const { body, detail } of [view, other]) {
        expect(carrier(body, session)).not.toHaveProperty('offline_knowledge_candidates');
        expect(detail).not.toHaveProperty('offline_knowledge_candidates');
        expect(carrier(body, session).web_knowledge_candidates).toEqual(web ? expected : undefined);
        expect(detail.web_knowledge_candidates).toEqual(web ? summarizeWebCandidateAudit(expected!) : undefined);
        expect(JSON.stringify(detail.web_knowledge_candidates ?? null)).not.toContain('source.zip');
      }
    }
    for (const arm of [on, off]) expect(arm.discovered).toMatchObject({ candidateSkills: [], candidateRefs: [] });
    expect(on.funnel.suggested).toBe(off.funnel.suggested);
    if (web) expect(on.funnel.suggested).toBeGreaterThan(0);
    else expect(on.funnel.suggested).toBe(0);
  });
});

describe('V26.3 control-service: several challenges, cache and redaction', () => {
  it.each([true, false])('only the online plain-ZIP challenge drops out of the Coordinator intake and summary (workbook=%s)', async workbook => {
    fixClock();
    const challenges = () => [
      materialChallenge('v263', 'P', { 'source.zip': plainZip() }, ONLINE_TARGETS.http),
      materialChallenge('v263', 'J', { 'app.jar': zip(['META-INF/MANIFEST.MF']) }, ONLINE_TARGETS.tcp),
      materialChallenge('v263', 'O', { 'archive.zip': plainZip() }, null)
    ];
    const on = await zipService(challenges(), { workbook }), off = await zipService(challenges(), { workbook, offlineKnowledgeGuidance: false });
    const a = await on.project('root', 'coordinator'), b = await off.project('root', 'coordinator');
    for (const [i, view] of a.views.entries()) {
      const [p, j, o] = view.body.intake.challenges;
      expect(p).toEqual(b.views[i]!.body.intake.challenges[0]);
      expect(p).not.toHaveProperty('offline_knowledge_candidates');
      expect(p.materials).toEqual({ count: 1, names: ['source.zip'] });
      expect(j.offline_knowledge_candidates.candidates).toEqual([JAR_CANDIDATE(['app.jar']), ARCHIVE_CANDIDATE(['app.jar'])]);
      expect(o.offline_knowledge_candidates.candidates).toEqual([ARCHIVE_CANDIDATE(['archive.zip'])]);
      // Two JAR candidates and one offline archive candidate; the online plain ZIP adds none.
      expect(view.detail.offline_knowledge_candidates).toEqual({ count: 3, skills: ['misc-forensics-analysis', 'reverse-binary-analysis'],
        refs: ['misc-forensics-analysis/archive-and-metadata-analysis', 'reverse-binary-analysis/bytecode-and-firmware-unpacking'], reasons: ['magic_zip', 'zip_jar_or_apk'] });
      expect(b.views[i]!.detail).not.toHaveProperty('offline_knowledge_candidates');
    }
    for (const [session, agent] of [['solver-P', 'domain-solver'], ['recon-P', 'recon'], ['analyst-P', 'static-analyst']] as const)
      for (const view of (await on.project(session, agent)).views) expect(view.body).not.toHaveProperty('offline_knowledge_candidates');
    expect((await on.project('solver-J', 'domain-solver')).views[0]!.body.offline_knowledge_candidates.candidates).toHaveLength(2);
  });

  it('a name registered for redaction after the cache is warm is masked on the next full projection, and no summary names a file', async () => {
    fixClock();
    const token = 'synthetic-private-token';
    const files: Files = { [`${token}-notes.txt`]: plainZip(), [`pack-${token}.txt`]: plainZip(), [`${token}-source.zip`]: plainZip() };
    const X = materialChallenge('v263', 'X', files, ONLINE_TARGETS.http);
    const { service, store } = await zipService([X]);
    const candidateFiles = (body: any, session: string) => (session === 'root' ? body.intake.challenges[0] : body).offline_knowledge_candidates.candidates.map((c: any) => c.files);
    const roles = [['root', 'coordinator'], ['solver-X', 'domain-solver'], ['recon-X', 'recon'], ['analyst-X', 'static-analyst']] as const;
    const warm = new Map<string, string>();
    for (const [session] of roles) {
      const res = await prepare(service, session, { messageID: `${session}-w`, placement: 'chat.message' });
      expect(candidateFiles(parseBody(res), session)).toEqual([[`${token}-notes.txt`, `pack-${token}.txt`]]);
      warm.set(session, res.version);
    }
    // The bytes are gone, so what follows can only come from the warm cache.
    for (const name of Object.keys(files)) rmSync(join(X.materialsDir, name));
    store.addRedactions([token]);
    for (const [session, agent] of roles) {
      const res = await prepare(service, session, { messageID: `${session}-r`, placement: 'chat.message' });
      expect(res.version).not.toBe(warm.get(session));
      expect(candidateFiles(parseBody(res), session)).toEqual([['<redacted>-notes.txt', 'pack-<redacted>.txt']]);
      await present(service, session, res, `${session}-r`, agent);
      const summary = presented(service, session).offline_knowledge_candidates;
      expect(summary).toEqual({ count: 1, skills: ['misc-forensics-analysis'], refs: ['misc-forensics-analysis/archive-and-metadata-analysis', 'misc-forensics-analysis/file-format-and-encoding'], reasons: ['extension_mismatch', 'magic_zip'] });
      for (const leaked of [token, '<redacted>', 'notes', 'pack-', 'source']) expect(JSON.stringify(summary)).not.toContain(leaked);
    }
  });
});
