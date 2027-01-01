import { beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEPS_MOUNT, DEFAULT_CONTAINER_LIMITS, JobManager, ToolContainers, containerLimitArgs, type JobBinding } from '../../apps/launcher/src/job-tools.js';
import { launch, parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { calledTools } from '../../fixtures/scripted-model.js';
import { fakeDocker as pathDocker } from '../helpers/fake-docker.js';
import { realTempDir } from '../helpers/net.js';
import { batchFixture } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';


// Tool container isolation, per-session container cleanup and the tool image option (V17-P6). Fake docker scripts only
// record their argv or keep marker files; no container is started, no network is used. Every case owns a fresh root.

const temp = useTempCleanup();

// Per-case fake docker: `root` holds bindings, `dir` (inside root) holds the script, its `calls` log and marker files.
let root: string;
let dir: string;
let docker: string;
const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
const binding = (sessionId: string, callbacksDir?: string): JobBinding => ({
  sessionId, challengeId: 'c', workDir: join(root, sessionId, 'work'), materialsDir: join(root, 'm'), publishedDir: join(root, 'p'),
  ...(callbacksDir ? { callbacksDir } : {})
});
function fakeDocker(script: string, newRoot: string): void {
  root = newRoot;
  dir = mkdtempSync(join(root, 'docker-'));
  docker = join(dir, 'docker');
  writeFileSync(docker, script);
  chmodSync(docker, 0o755);
}

// ---------------------------------------------------------------- tool container isolation (A2)

// Tool container isolation (engineering hardening): hard resource caps, the read-only host-owned callbacks mount,
// and the explicit host-jobs opt-in. A fake docker client only records its argv; no container is started.
const ISOLATION_DOCKER = `#!/bin/sh
d="$(dirname "$0")"
printf '%s\\n' "$*" >> "$d/calls"
exit 0
`;

describe('A2: tool container hard limits', () => {
  beforeEach(() => { fakeDocker(ISOLATION_DOCKER, realTempDir(temp, 'tool-isolation-')); });

  it('applies default memory/swap, cpu and pids caps and accepts overrides', () => {
    expect(DEFAULT_CONTAINER_LIMITS).toEqual({ memory: '2g', cpus: '2', pidsLimit: 256 });
    expect(containerLimitArgs()).toEqual(['--memory', '2g', '--memory-swap', '2g', '--cpus', '2', '--pids-limit', '256', '--ulimit', 'nofile=65536:65536']);
    expect(containerLimitArgs({ memory: '4g', cpus: '1.5', pidsLimit: 512 })).toEqual(['--memory', '4g', '--memory-swap', '4g', '--cpus', '1.5', '--pids-limit', '512', '--ulimit', 'nofile=65536:65536']);
  });

  it('rejects malformed or unbounded limits', () => {
    for (const bad of [{ memory: '' }, { memory: '2' }, { memory: '-1g' }, { memory: '2g; rm' }, { cpus: '0' }, { cpus: 'all' }, { pidsLimit: 0 }, { pidsLimit: -1 }, { pidsLimit: 1.5 }]) {
      expect(() => containerLimitArgs(bad as never)).toThrow(/invalid tool container/);
    }
    expect(() => new ToolContainers({ image: 'img', prefix: 'p', docker, limits: { pidsLimit: 0 } })).toThrow(/pids limit/);
  });

  it('passes the caps and a read-only callbacks mount to docker run; work/ stays the only writable mount', async () => {
    const tool = new ToolContainers({ image: 'img', prefix: 'ctf-iso', docker });
    const cb = join(root, 'callbacks', 's1');
    await tool.container(binding('s1', cb));
    await tool.container(binding('s2'));
    const runs = calls().filter(c => c.startsWith('run '));
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toContain('--cap-drop ALL --security-opt no-new-privileges --memory 2g --memory-swap 2g --cpus 2 --pids-limit 256 ');
      expect(run).toContain('--network none');
    }
    expect(runs[0]).toContain(`-v ${cb}:${cb}:ro`);
    expect(runs[0]).toContain(`-v ${join(root, 's1', 'work')}:${join(root, 's1', 'work')} `);
    expect(runs[1]).not.toContain('callbacks');
    // Every mount but work/ is read-only.
    const mounts = [...runs[0]!.matchAll(/-v (\S+)/g)].map(m => m[1]!);
    expect(mounts.filter(m => !m.endsWith(':ro'))).toEqual([`${join(root, 's1', 'work')}:${join(root, 's1', 'work')}`]);
  });

  it('exposes the callbacks directory to host jobs as CTF_CALLBACKS only when configured', async () => {
    const jobs = new JobManager({ jobsRoot: join(root, 'jobs') });
    const cb = join(root, 'callbacks', 'h1');
    for (const [b, expected] of [[binding('h1', cb), cb], [binding('h2'), '']] as const) {
      mkdirSync(b.workDir, { recursive: true });
      const started = await jobs.run(b, { argv: [process.execPath, '-e', 'process.stdout.write(process.env.CTF_CALLBACKS ?? "")'], wait_ms: 5000 });
      const done = await jobs.waitSettled(b, started.job);
      expect(done.state).toBe('exited');
      expect(Buffer.from(done.excerpts.stdout.data, done.excerpts.stdout.encoding).toString()).toBe(expected);
    }
  });
});

describe('A2: host-side jobs require an explicit opt-in', () => {
  it('parses --allow-host-jobs as a bare flag and leaves it absent by default', () => {
    expect(parseLaunchArgs([]).allowHostJobs).toBeUndefined();
    expect(parseLaunchArgs(['--allow-host-jobs'])).toMatchObject({ allowHostJobs: true });
    expect(parseLaunchArgs(['--allow-host-jobs', '--run-id', 'x'])).toMatchObject({ allowHostJobs: true, runId: 'x' });
    expect(parseLaunchArgs(['--tool-image', 'img'])).not.toHaveProperty('allowHostJobs');
  });
});

// ---------------------------------------------------------------- per-session container cleanup


// Tool image design §4: every per-session container is removed at the end of the run, and a removal that cannot be
// confirmed must surface (launch.ts records it as tool_container_cleanup_error) instead of being dropped silently.
const CLEANUP_DOCKER = `#!/bin/sh
d="$(dirname "$0")"
echo "$*" >> "$d/calls"
case "$1" in
  run)
    while [ $# -gt 0 ]; do if [ "$1" = "--name" ]; then touch "$d/live-$2"; fi; shift; done; exit 0 ;;
  rm)
    shift 2
    if [ -f "$d/rm-fails" ]; then echo "Error response from daemon: removal failed" >&2; exit 1; fi
    for n in "$@"; do rm -f "$d/live-$n"; done; exit 0 ;;
  container)
    if [ -f "$d/daemon-down" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
    if [ -f "$d/live-$5" ]; then echo id; exit 0; fi
    echo "Error: No such container: $5" >&2; exit 1 ;;
esac
exit 0
`;

const tool = () => new ToolContainers({ image: 'img', prefix: 'ctf-test', docker });

describe('ToolContainers.removeAll', () => {
  beforeEach(() => {
    fakeDocker(CLEANUP_DOCKER, temp.tempDir('tool-cleanup-'));
    mkdirSync(join(root, 'm'), { recursive: true });
  });

  it('does nothing without containers', async () => {
    await tool().removeAll();
    expect(calls()).toEqual([]);
  });

  it('resolves when docker rm succeeds', async () => {
    const t = tool();
    await t.container(binding('s1'));
    await t.container(binding('s2'));
    await t.removeAll();
    expect(calls().filter(c => c.startsWith('rm '))).toEqual(['rm -f ctf-test-s1 ctf-test-s2']);
    expect(calls().some(c => c.startsWith('container '))).toBe(false);
  });

  it('rejects with the containers still present and retries only those', async () => {
    const t = tool();
    await t.container(binding('s1'));
    await t.container(binding('s2'));
    rmSync(join(dir, 'live-ctf-test-s1')); // already gone: Docker reports it missing
    writeFileSync(join(dir, 'rm-fails'), '');
    await expect(t.removeAll()).rejects.toThrow('1 still present, 0 unknown');
    rmSync(join(dir, 'rm-fails'));
    await t.removeAll();
    expect(calls().filter(c => c.startsWith('rm ')).at(-1)).toBe('rm -f ctf-test-s2');
    expect(existsSync(join(dir, 'live-ctf-test-s2'))).toBe(false);
  });

  it('counts containers as unknown when Docker cannot be asked', async () => {
    const t = tool();
    await t.container(binding('s1'));
    await t.container(binding('s2'));
    writeFileSync(join(dir, 'rm-fails'), '');
    writeFileSync(join(dir, 'daemon-down'), '');
    await expect(t.removeAll()).rejects.toThrow('0 still present, 2 unknown');
  });
});

// ---------------------------------------------------------------- tool image option

// Tool image design §4–§5: the option is off by default; when on, job.run points to the image's tool inventory.

describe('tool image option', () => {

  it('forwards CTF_DEPS via container whitelist only and never in host jobs', async () => {
    const root = temp.tempDir('job-ctf-deps-');
    const fakeBin = join(root, 'bin');
    const jobsRoot = join(root, 'jobs');
    const workDir = join(root, 'work');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(jobsRoot, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const fakeDocker = join(fakeBin, 'docker');
    writeFileSync(fakeDocker, '#!/bin/sh\ncase "$*" in *"kill -0"*) exit 1 ;; esac\nprintf "%s" "$*"\n', { mode: 0o755 });

    const binding = { sessionId: 's1', challengeId: 'c1', workDir, materialsDir: workDir, publishedDir: workDir };
    const containerMgr = new JobManager({
      jobsRoot,
      containers: {
        container: async () => 'fake-c1',
        path: '/usr/bin:/bin',
        docker: fakeDocker,
        extraEnv: { CTF_DEPS: DEPS_MOUNT, EVIL_ENV: 'blocked' }
      }
    });
    const cJob = await containerMgr.run(binding, { argv: ['true'], timeout_ms: 10000, wait_ms: 10000 });
    await containerMgr.waitSettled(binding, cJob.job);
    const page = containerMgr.read(binding, { job: cJob.job, stream: 'stdout' });
    const argsPrinted = Buffer.from(page.data, 'base64').toString('utf8');
    expect(argsPrinted).toContain(`CTF_DEPS=${DEPS_MOUNT}`);
    expect(argsPrinted).not.toContain('EVIL_ENV');

    const hostBinding = { sessionId: 'host', challengeId: 'c1', workDir, materialsDir: workDir, publishedDir: workDir };
    const hostMgr = new JobManager({ jobsRoot: join(root, 'host-jobs') });
    const prev = process.env.CTF_DEPS;
    process.env.CTF_DEPS = '/host-env-should-not-leak';
    try {
      const hJob = await hostMgr.run(hostBinding, { argv: ['sh', '-c', 'printf %s "${CTF_DEPS:-unset}"'], timeout_ms: 10000, wait_ms: 10000 });
      await hostMgr.waitSettled(hostBinding, hJob.job);
      const hostOut = Buffer.from(hostMgr.read(hostBinding, { job: hJob.job, stream: 'stdout' }).data, 'base64').toString('utf8');
      expect(hostOut).toBe('unset');
    } finally {
      if (prev === undefined) delete process.env.CTF_DEPS; else process.env.CTF_DEPS = prev;
    }
  });
});

describe('同行程的兩個 run 只回收自己的容器', () => {
  it('資料根不同、run id 相同：容器名稱不撞，各自只移除自己建立的那些', async () => {
    const cli = pathDocker(temp);
    const fixtures = await Promise.all([1, 2].map(() => batchFixture(temp, {
      ids: ['same'],
      reply: request => calledTools(request).length ? { text: '停止' } : { toolCalls: [{ name: 'ctf_job_run', arguments: { probes: [{ name: 'p', argv: ['true'] }] } }] }
    })));
    const results = await Promise.all(fixtures.map(f => launch({ ...f.options, experience: 'isolated', runId: 'run', toolImage: 'fake-tools:latest' })));
    expect(results.map(r => r.status)).toEqual(['completed', 'completed']);
    const all = cli.calls();
    const created = all.filter(c => c[0] === 'run' && c[1] === '-d').map(c => ({ name: c[c.indexOf('--name') + 1]!, owner: fixtures.findIndex(f => c.some(arg => arg.startsWith(f.dir))) }));
    expect(created.map(c => c.owner).sort()).toEqual([0, 1]);
    expect(new Set(created.map(c => c.name)).size).toBe(2);
    const removals = all.filter(c => c[0] === 'rm').map(c => c.slice(2).map(name => created.find(x => x.name === name)!.owner));
    expect(removals.sort()).toEqual([[0], [1]]);
    expect(cli.live()).toEqual([]);
  });
});
