import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEPS_MOUNT,
  MAVEN_REPO_MOUNT,
  MAVEN_SETTINGS_MOUNT,
  RUNTIME_MOUNT_PREFIX,
  prefetchDeps,
  safeUnpackInContainer
} from '../../apps/launcher/src/dep-prefetch.js';
import { JobManager, ToolContainers } from '../../apps/launcher/src/job-tools.js';

const image = process.argv[2] ?? 'ctf-tool-image:dev';
const out = process.argv[3] ?? mkdtempSync(join(tmpdir(), 'dep-prefetch-check-'));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const tag = `ctf-dpcheck-${process.pid}`;
const work = join(out, 'work');
const pub = join(out, 'published');
const jobsRoot = join(out, 'jobs');
mkdirSync(work, { recursive: true });
mkdirSync(pub, { recursive: true });
mkdirSync(jobsRoot, { recursive: true });

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assert(cond: boolean, name: string) {
  checks[name] = cond;
}

const checks: Record<string, boolean> = {};

// Build a tiny synthetic Java library JAR and test archives using the tool image offline.
const genDir = join(out, 'gen');
mkdirSync(join(genDir, 'src/org/synthetic'), { recursive: true });
writeFileSync(join(genDir, 'src/org/synthetic/Greeting.java'),
  'package org.synthetic; public class Greeting { public static String msg() { return "synthetic-maven-ok"; } }\n');
execFileSync('docker', [
  'run', '--rm', '--network', 'none', '-v', `${genDir}:/g`, image, 'sh', '-lc',
  'mkdir -p /g/classes && javac -d /g/classes /g/src/org/synthetic/Greeting.java && jar cf /g/greeting-1.0.jar -C /g/classes .'
]);

// Create direct pom.xml, zipped pom.xml, valid runtime .tar.gz, and malicious traversal/symlink .tar.gz
const matDirect = join(out, 'mat-direct');
const matZip = join(out, 'mat-zip');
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

const cacheDir = join(out, 'cache');
const state1 = join(out, 'state1');
const state2 = join(out, 'state2');
let fetches = 0;
const mockFetch = async (url: string) => {
  fetches++;
  const hit = remoteFiles.get(url);
  if (!hit) throw new Error(`unexpected url: ${url}`);
  return hit;
};

// 1. Direct + zipped pom.xml AND allowlisted runtime prefetch
const matTxt = join(out, 'mat-txt');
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
  cacheDir: join(out, 'bad-cache'),
  stateDir: join(out, 'bad-state'),
  fetch: async url => { const h = badFiles.get(url); if (!h) throw new Error('missing'); return h; }
});
assert(recBad.result === 'failed' && recBad.maven.reason === 'checksum_mismatch' && recBad.mounts.length === 0, 'tampered_checksum_rejected');

// 4. Unsafe runtime archives (traversal and symlink) rejected by real safeUnpackInContainer
let travRejected = false;
try {
  await safeUnpackInContainer({ archivePath: join(genDir, 'bad-trav.tar.gz'), destDir: join(out, 'u-trav'), image, docker: 'docker' });
} catch { travRejected = true; }
assert(travRejected, 'traversal_tar_rejected');

for (const [label, fileName] of [
  ['symlink_tar_rejected', 'bad-sym.tar.gz'],
  ['escaping_rel_symlink_rejected', 'bad-rel-sym.tar.gz'],
  ['strip_escape_symlink_rejected', 'bad-strip-sym.tar.gz']
] as const) {
  let rejected = false;
  try {
    await safeUnpackInContainer({ archivePath: join(genDir, fileName), destDir: join(out, `u-${label}`), image, docker: 'docker' });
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
const hostJobs = new JobManager({ jobsRoot: join(out, 'host-jobs') });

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

const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
const summary = { image, checks, failed };
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ total: Object.keys(checks).length, failed }));
if (failed.length > 0) process.exitCode = 1;
