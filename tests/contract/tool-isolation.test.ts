import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containerLimitArgs, DEFAULT_CONTAINER_LIMITS, JobManager, ToolContainers, type JobBinding } from '../../apps/launcher/src/job-tools.js';
import { parseLaunchArgs } from '../../apps/launcher/src/launch.js';

// Tool container isolation (engineering hardening): hard resource caps, the read-only host-owned callbacks mount,
// and the explicit host-jobs opt-in. A fake docker client only records its argv; no container is started.
const FAKE_DOCKER = `#!/bin/sh
d="$(dirname "$0")"
printf '%s\\n' "$*" >> "$d/calls"
exit 0
`;

let root: string;
let dir: string;
let docker: string;
const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [];
const binding = (sessionId: string, callbacksDir?: string): JobBinding => ({
  sessionId, challengeId: 'c', workDir: join(root, sessionId, 'work'), materialsDir: join(root, 'm'), publishedDir: join(root, 'p'),
  ...(callbacksDir ? { callbacksDir } : {})
});

beforeEach(() => {
  root ??= realpathSync(mkdtempSync(join(tmpdir(), 'tool-isolation-')));
  dir = mkdtempSync(join(root, 'docker-'));
  docker = join(dir, 'docker');
  writeFileSync(docker, FAKE_DOCKER);
  chmodSync(docker, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('A2: tool container hard limits', () => {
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
