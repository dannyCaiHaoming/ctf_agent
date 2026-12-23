// No-model check for tool image design §7 (docs/superpowers/specs/2026-11-21-design-v1-tool-image-and-architecture.md),
// never on a challenge project. Both modes end in the launcher path: ToolContainers + JobManager.run with read-only mounts.
//   deps:   locally synthesized archives and a mock fetch, no network; Maven and runtime prefetch.
//   crates: a self-written sample project whose few public dependencies are fetched from crates.io. Its lockfile is
//           generated once by the image's cargo in a networked throwaway container, then prefetchCrates runs.
// Output: JSON with booleans, counts and timings only.
//
// Usage: npx tsx tests/manual/prefetch-check.mts <deps|crates> <image> <out-dir outside the repository>
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseCargoLock, prefetchCrates, type PrefetchRecord } from '../../apps/launcher/src/crate-prefetch.js';
import {
  DEPS_MOUNT,
  MAVEN_REPO_MOUNT,
  MAVEN_SETTINGS_MOUNT,
  RUNTIME_MOUNT_PREFIX,
  prefetchDeps,
  safeUnpackInContainer
} from '../../apps/launcher/src/dep-prefetch.js';
import { JobManager, ToolContainers, type JobBinding } from '../../apps/launcher/src/job-tools.js';

const checks: Record<string, boolean> = {};

function assert(cond: boolean, name: string) {
  checks[name] = cond;
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function checkDeps(image: string, root: string): Promise<Record<string, unknown>> {
  const tag = `ctf-dpcheck-${process.pid}`;
  const work = join(root, 'work');
  const pub = join(root, 'published');
  const jobsRoot = join(root, 'jobs');
  mkdirSync(work, { recursive: true });
  mkdirSync(pub, { recursive: true });
  mkdirSync(jobsRoot, { recursive: true });

  // Build a tiny synthetic Java library JAR and test archives using the tool image offline.
  const genDir = join(root, 'gen');
  mkdirSync(join(genDir, 'src/org/synthetic'), { recursive: true });
  writeFileSync(join(genDir, 'src/org/synthetic/Greeting.java'),
    'package org.synthetic; public class Greeting { public static String msg() { return "synthetic-maven-ok"; } }\n');
  execFileSync('docker', [
    'run', '--rm', '--network', 'none', '-v', `${genDir}:/g`, image, 'sh', '-lc',
    'mkdir -p /g/classes && javac -d /g/classes /g/src/org/synthetic/Greeting.java && jar cf /g/greeting-1.0.jar -C /g/classes .'
  ]);

  // Create direct pom.xml, zipped pom.xml, valid runtime .tar.gz, and malicious traversal/symlink .tar.gz
  const matDirect = join(root, 'mat-direct');
  const matZip = join(root, 'mat-zip');
  mkdirSync(matDirect, { recursive: true });
  mkdirSync(matZip, { recursive: true });
  const samplePom = `<project><modelVersion>4.0.0</modelVersion><groupId>org.synthetic</groupId><artifactId>demo</artifactId><version>1.0</version>
  <dependencies><dependency><groupId>org.synthetic</groupId><artifactId>greeting</artifactId><version>1.0</version></dependency></dependencies>
</project>\n`;
  writeFileSync(join(matDirect, 'pom.xml'), samplePom);

  const pyPrep = String.raw`
import io, os, sys, tarfile, zipfile
gen = sys.argv[1]
mat_zip = sys.argv[2]
with zipfile.ZipFile(os.path.join(mat_zip, 'challenge.zip'), 'w') as z:
    z.writestr('sub/pom.xml', open(sys.argv[3], 'rb').read())

def make_tgz(path, entries):
    with tarfile.open(path, 'w:gz') as t:
        for name, data, kind in entries:
            ti = tarfile.TarInfo(name)
            if kind == 'sym':
                ti.type = tarfile.SYMTYPE
                ti.linkname = data.decode('utf-8')
                t.addfile(ti)
            else:
                ti.size = len(data)
                ti.mode = 0o755 if name.endswith('.sh') else 0o644
                t.addfile(ti, io.BytesIO(data))

make_tgz(os.path.join(gen, 'good-rt.tar.gz'), [
    ('rt-1.0/lib/hello.sh', b'#!/bin/sh\necho synthetic-runtime-ok\n', 'reg'),
    ('rt-1.0/bin/hello.sh', b'../lib/hello.sh', 'sym'),
])
make_tgz(os.path.join(gen, 'bad-trav.tar.gz'), [('../escape.txt', b'x', 'reg')])
make_tgz(os.path.join(gen, 'bad-sym.tar.gz'), [('rt-1.0/bin/sym', b'/etc/passwd', 'sym')])
make_tgz(os.path.join(gen, 'bad-rel-sym.tar.gz'), [('rt-1.0/bin/esc', b'../../../etc/passwd', 'sym')])
make_tgz(os.path.join(gen, 'bad-strip-sym.tar.gz'), [('rt-1.0/esc', b'../outside', 'sym')])
`;
  execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${genDir}:/g`, '-v', `${matZip}:/mz`, '-v', `${matDirect}:/md:ro`,
    image, 'python3', '-I', '-c', pyPrep, '/g', '/mz', '/md/pom.xml']);

  const libPom = Buffer.from('<project><groupId>org.synthetic</groupId><artifactId>greeting</artifactId><version>1.0</version></project>\n');
  const libJar = readFileSync(join(genDir, 'greeting-1.0.jar'));
  const goodTgz = readFileSync(join(genDir, 'good-rt.tar.gz'));
  const archOut = docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image).trim().toLowerCase();
  const archToken = archOut.includes('arm64') ? 'aarch64' : 'x64';
  const runtimeUrl = `https://gds.oracle.com/synthetic/rt-1.0-linux-${archToken}_bin.tar.gz`;

  const remoteFiles = new Map<string, Uint8Array>([
    ['https://repo1.maven.org/maven2/org/synthetic/greeting/1.0/greeting-1.0.pom', libPom],
    ['https://repo1.maven.org/maven2/org/synthetic/greeting/1.0/greeting-1.0.pom.sha256', Buffer.from(sha256(libPom))],
    ['https://repo1.maven.org/maven2/org/synthetic/greeting/1.0/greeting-1.0.jar', libJar],
    ['https://repo1.maven.org/maven2/org/synthetic/greeting/1.0/greeting-1.0.jar.sha256', Buffer.from(sha256(libJar))],
    [runtimeUrl, goodTgz]
  ]);

  const cacheDir = join(root, 'cache');
  const state1 = join(root, 'state1');
  const state2 = join(root, 'state2');
  let fetches = 0;
  const mockFetch = async (url: string) => {
    fetches++;
    const hit = remoteFiles.get(url);
    if (!hit) throw new Error(`unexpected url: ${url}`);
    return hit;
  };

  // 1. Direct + zipped pom.xml AND allowlisted runtime prefetch
  const matTxt = join(root, 'mat-txt');
  mkdirSync(matTxt, { recursive: true });
  writeFileSync(join(matTxt, 'statement.md'), `Offline runtime test: ${runtimeUrl}\n`);

  const rec1 = await prefetchDeps({
    image,
    materials: [
      { challenge: 'c-direct', dir: matDirect },
      { challenge: 'c-zip', dir: matZip },
      { challenge: 'c-rt', dir: matTxt }
    ],
    cacheDir,
    stateDir: state1,
    fetch: mockFetch
  });

  assert(rec1.result === 'ready', 'rec1_ready');
  assert(rec1.maven.result === 'ready' && rec1.maven.pomFiles.length === 2, 'rec1_both_poms_found');
  assert(rec1.maven.artifacts === 2, 'rec1_two_artifacts');
  assert(rec1.mounts.some(m => m.target === MAVEN_REPO_MOUNT), 'rec1_maven_mount');
  assert(rec1.mounts.some(m => m.target === MAVEN_SETTINGS_MOUNT), 'rec1_settings_mount');
  assert(rec1.mounts.some(m => m.target.startsWith(`${RUNTIME_MOUNT_PREFIX}/`)), 'rec1_runtime_mount');

  // 2. Cache reuse on second run (zero fetches)
  const fetchesAfter1 = fetches;
  const rec2 = await prefetchDeps({
    image,
    materials: [
      { challenge: 'c-direct', dir: matDirect },
      { challenge: 'c-rt', dir: matTxt }
    ],
    cacheDir,
    stateDir: state2,
    fetch: mockFetch
  });
  assert(fetches === fetchesAfter1, 'rec2_zero_fetches_cache_hit');
  assert(rec2.maven.cacheHits === 2 && rec2.runtimes.items[0]?.cacheHit === true, 'rec2_cache_hits_reported');
  const rec2RtSource = rec2.mounts.find(m => m.target.startsWith(`${RUNTIME_MOUNT_PREFIX}/`))?.source ?? '';
  assert(rec2RtSource.startsWith(join(cacheDir, 'runtime', 'unpacked') + '/'), 'rec2_reuses_unpacked_cache_tree');

  // 3. Tampered checksum fails safely with zero mounts
  const badFiles = new Map(remoteFiles);
  badFiles.set('https://repo1.maven.org/maven2/org/synthetic/greeting/1.0/greeting-1.0.jar.sha256', Buffer.from('f'.repeat(64)));
  const recBad = await prefetchDeps({
    image,
    materials: [{ challenge: 'c-direct', dir: matDirect }],
    cacheDir: join(root, 'bad-cache'),
    stateDir: join(root, 'bad-state'),
    fetch: async url => { const h = badFiles.get(url); if (!h) throw new Error('missing'); return h; }
  });
  assert(recBad.result === 'failed' && recBad.maven.reason === 'checksum_mismatch' && recBad.mounts.length === 0, 'tampered_checksum_rejected');

  // 4. Unsafe runtime archives (traversal and symlink) rejected by real safeUnpackInContainer
  let travRejected = false;
  try {
    await safeUnpackInContainer({ archivePath: join(genDir, 'bad-trav.tar.gz'), destDir: join(root, 'u-trav'), image, docker: 'docker' });
  } catch { travRejected = true; }
  assert(travRejected, 'traversal_tar_rejected');

  for (const [label, fileName] of [
    ['symlink_tar_rejected', 'bad-sym.tar.gz'],
    ['escaping_rel_symlink_rejected', 'bad-rel-sym.tar.gz'],
    ['strip_escape_symlink_rejected', 'bad-strip-sym.tar.gz']
  ] as const) {
    let rejected = false;
    try {
      await safeUnpackInContainer({ archivePath: join(genDir, fileName), destDir: join(root, `u-${label}`), image, docker: 'docker' });
    } catch { rejected = true; }
    assert(rejected, label);
  }

  // 5. Real ToolContainers + JobManager verification (containerized CTF_DEPS vs host exclusion, stripped runtime, maven mount + settings)
  const tool = new ToolContainers({
    image,
    prefix: tag,
    mounts: rec1.mounts,
    extraEnv: { CTF_DEPS: DEPS_MOUNT }
  });
  const jobs = new JobManager({ jobsRoot, containers: tool });
  const hostJobs = new JobManager({ jobsRoot: join(root, 'host-jobs') });

  async function runJob(mgr: JobManager, sid: string, argv: string[]) {
    const binding = { sessionId: sid, challengeId: 'dpcheck', workDir: work, materialsDir: matDirect, publishedDir: pub };
    const started = await mgr.run(binding, { argv, timeout_ms: 30000, wait_ms: 30000 });
    const settled = await mgr.waitSettled(binding, started.job);
    const outRead = mgr.read(binding, { job: started.job, stream: 'stdout' });
    const errRead = mgr.read(binding, { job: started.job, stream: 'stderr' });
    return {
      state: settled.state,
      exitCode: settled.exitCode,
      stdout: Buffer.from(outRead.data, 'base64').toString('utf8'),
      stderr: Buffer.from(errRead.data, 'base64').toString('utf8')
    };
  }

  try {
    const envCheck = await runJob(jobs, 's1', ['sh', '-c', 'printf %s "$CTF_DEPS"']);
    assert(envCheck.exitCode === 0 && envCheck.stdout === DEPS_MOUNT, 'container_has_ctf_deps');

    process.env.CTF_DEPS = '/should-not-leak-to-host-when-unset';
    const hostEnv = await runJob(hostJobs, 'host', ['sh', '-c', 'printf %s "${CTF_DEPS:-unset}"']);
    delete process.env.CTF_DEPS;
    // Note: host JobManager uses childEnv() which strips unexpected/non-whitelisted process env too; verify host does not get container extraEnv
    assert(hostEnv.stdout === 'unset', 'host_job_excludes_ctf_deps');

    const rtTarget = rec1.mounts.find(m => m.target.startsWith(`${RUNTIME_MOUNT_PREFIX}/`))?.target;
    if (rtTarget) {
      const rtExec = await runJob(jobs, 's1', [`${rtTarget}/bin/hello.sh`]);
      assert(rtExec.exitCode === 0 && rtExec.stdout.trim() === 'synthetic-runtime-ok', 'runtime_stripped_and_executable');
    } else {
      assert(false, 'runtime_stripped_and_executable');
    }

    const settingsRead = await runJob(jobs, 's1', ['cat', MAVEN_SETTINGS_MOUNT]);
    assert(settingsRead.exitCode === 0 && settingsRead.stdout.includes(MAVEN_REPO_MOUNT), 'maven_settings_mounted');

    const mvnOffline = await runJob(jobs, 's1', ['mvn', '-o', '-B', '-X', 'help:active-profiles']);
    assert(mvnOffline.stdout.includes(`local repository ${MAVEN_REPO_MOUNT}`) || mvnOffline.stdout.includes(MAVEN_REPO_MOUNT), 'mvn_reads_mounted_settings');

    // Compile and run against the read-only mounted Maven jar inside --network none container
    writeFileSync(join(work, 'Main.java'),
      'public class Main { public static void main(String[] a) { System.out.println(org.synthetic.Greeting.msg()); } }\n');
    const compileAndRun = await runJob(jobs, 's1', [
      'sh', '-c',
      `javac -cp ${MAVEN_REPO_MOUNT}/org/synthetic/greeting/1.0/greeting-1.0.jar Main.java && java -cp .:${MAVEN_REPO_MOUNT}/org/synthetic/greeting/1.0/greeting-1.0.jar Main`
    ]);
    assert(compileAndRun.exitCode === 0 && compileAndRun.stdout.trim() === 'synthetic-maven-ok', 'offline_java_uses_maven_mount');
  } finally {
    await jobs.cancelAll();
    await hostJobs.cancelAll();
    await tool.removeAll();
  }

  assert(docker('ps', '-aq', '--filter', `name=${tag}`) === '', 'containers_removed');
  return {};
}

async function checkCrates(image: string, root: string): Promise<Record<string, unknown>> {
  const run = promisify(execFile);
  const uid = process.getuid!(), gid = process.getgid!();
  const results: Record<string, unknown> = {};
  const tag = `ctfcrate${Date.now().toString(36)}`;

  // 1. Sample project and its lockfile (the only networked step; public crates only).
  const project = join(root, 'sample');
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\n');
  writeFileSync(join(project, 'src', 'main.rs'), 'fn main() { println!("{}", serde_json::json!({"n": 6 * 7})); }\n');
  const home = join(root, 'lock-home');
  mkdirSync(home);
  await run('docker', ['run', '--rm', '--user', `${uid}:${gid}`, '-e', `HOME=${home}`, '-v', `${root}:${root}`, '-w', project, image,
    'cargo', 'generate-lockfile'], { maxBuffer: 16 << 20 });
  const lockText = readFileSync(join(project, 'Cargo.lock'), 'utf8');
  const lock = parseCargoLock(lockText);
  results.lockfile = { version: lock.version, packages: lock.packages.length, registry: lock.packages.filter(p => p.source).length };
  checks.lockfile_v4 = lock.version === 4;

  // 2. Materials: the project placed directly, the same project inside a zip, a tampered lockfile, and none.
  const materials = (name: string) => { const d = join(root, 'materials', name); mkdirSync(d, { recursive: true }); return d; };
  const direct = materials('direct');
  cpSync(join(project, 'Cargo.toml'), join(direct, 'proj', 'Cargo.toml'));
  cpSync(join(project, 'Cargo.lock'), join(direct, 'proj', 'Cargo.lock'));
  cpSync(join(project, 'src'), join(direct, 'proj', 'src'), { recursive: true });
  const zipped = materials('zipped');
  await run('python3', ['-I', '-c', 'import sys, zipfile, os\nz = zipfile.ZipFile(sys.argv[1], "w")\nfor f in ("Cargo.toml", "Cargo.lock", "src/main.rs"): z.write(os.path.join(sys.argv[2], f), "attachment/proj/" + f)\nz.close()',
    join(zipped, 'attachment.zip'), project]);
  const tampered = materials('tampered');
  const firstSum = /checksum = "([0-9a-f]{64})"/.exec(lockText)![1]!;
  writeFileSync(join(tampered, 'Cargo.lock'), lockText.replace(firstSum, firstSum.slice(0, -1) + (firstSum.endsWith('0') ? '1' : '0')));
  const none = materials('none');
  writeFileSync(join(none, 'notes.txt'), 'no lockfile here\n');

  const cacheDir = join(root, 'crate-cache');
  const prefetch = async (name: string, dir: string) => {
    const t = performance.now();
    const r = await prefetchCrates({ image, materials: [{ challenge: name, dir }], cacheDir, stateDir: join(root, 'state', name) });
    return { r, ms: Math.round(performance.now() - t) };
  };
  const summary = (x: { r: PrefetchRecord; ms: number }) => ({ result: x.r.result, reason: x.r.reason ?? null, lockfiles: x.r.lockfiles.map(l => ({ path: l.path, version: l.version })),
    crates: x.r.crates, downloaded: x.r.downloaded, cacheHits: x.r.cacheHits, bytes: x.r.bytes, skipped: x.r.skipped, mounts: x.r.mounts.length, ms: x.ms });

  const pDirect = await prefetch('direct', direct);
  const pZipped = await prefetch('zipped', zipped);
  const pTampered = await prefetch('tampered', tampered);
  const pNone = await prefetch('none', none);
  results.prefetch = { direct: summary(pDirect), zipped: summary(pZipped), tampered: summary(pTampered), none: summary(pNone) };
  const registry = lock.packages.filter(p => p.source).length;
  checks.direct_ready = pDirect.r.result === 'ready' && pDirect.r.crates === registry && pDirect.r.downloaded === registry && pDirect.r.mounts.length === 2;
  checks.zip_found_and_cached = pZipped.r.result === 'ready' && pZipped.r.lockfiles[0]?.path === 'attachment.zip!attachment/proj/Cargo.lock'
    && pZipped.r.downloaded === 0 && pZipped.r.cacheHits === registry;
  checks.tampered_fails_without_mounts = pTampered.r.result === 'failed' && pTampered.r.reason === 'checksum mismatch' && pTampered.r.mounts.length === 0;
  checks.no_lockfile_skips = pNone.r.result === 'skipped' && pNone.r.mounts.length === 0;

  // 3. Jobs: the same project builds offline with the mounts (plain `cargo build`, no --offline) and not without them.
  function session(name: string): JobBinding {
    const base = join(root, 'sessions', name);
    for (const d of ['work', 'materials', 'published']) mkdirSync(join(base, d), { recursive: true });
    cpSync(project, join(base, 'work', 'proj'), { recursive: true, filter: s => !s.includes('/target') });
    return { sessionId: name, challengeId: 'crate-check', workDir: join(base, 'work'), materialsDir: join(base, 'materials'), publishedDir: join(base, 'published') };
  }
  async function build(name: string, mounts: PrefetchRecord['mounts']) {
    const tool = new ToolContainers({ image, prefix: `${tag}-${name}`, mounts });
    const jobs = new JobManager({ jobsRoot: join(root, 'jobs', name), containers: tool });
    const b = session(name);
    try {
      const t = performance.now();
      const started = await jobs.run(b, { argv: ['/bin/sh', '-c', 'cd proj && cargo build --quiet && ./target/debug/sample'], timeout_ms: 300000, wait_ms: 0 });
      const done = await jobs.waitSettled(b, started.job);
      const page = jobs.read(b, { job: started.job, stream: 'stdout', cursor: '' });
      return { state: done.state, exitCode: done.exitCode, stdoutMatches: Buffer.from(page.data, 'base64').toString().trim() === '{"n":42}', ms: Math.round(performance.now() - t) };
    } finally { await tool.removeAll(); }
  }
  const withMounts = await build('mounted', pDirect.r.mounts);
  const without = await build('plain', []);
  results.build = { withMounts, withoutMounts: { state: without.state, exitCode: without.exitCode } };
  checks.builds_offline_with_mounts = withMounts.state === 'exited' && withMounts.exitCode === 0 && withMounts.stdoutMatches;
  checks.fails_without_mounts = without.exitCode !== 0;
  const left = (await run('docker', ['ps', '-aq', '--filter', `name=${tag}`])).stdout.trim();
  checks.no_containers_left = left === '';
  return results;
}

const [mode, image, outArg] = process.argv.slice(2);
if ((mode !== 'deps' && mode !== 'crates') || !image || !outArg) throw new Error('usage: prefetch-check.mts <deps|crates> <image> <out-dir>');
const out = resolve(outArg);
const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
if (out === repo || out.startsWith(repo + sep)) throw new Error('out-dir must be outside the repository');
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(out, 'run-'));

const details = await (mode === 'deps' ? checkDeps : checkCrates)(image, root);
const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
const report = { image, ...details, checks, passed: Object.values(checks).filter(Boolean).length, total: Object.keys(checks).length, failed };
writeFileSync(join(out, `prefetch-check-${mode}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (failed.length > 0) process.exitCode = 1;
