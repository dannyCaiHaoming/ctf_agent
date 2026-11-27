import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';
import { formatToolSummary, parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { DEPS_MOUNT, JobManager, TOOL_INVENTORY_PATH } from '../../apps/launcher/src/job-tools.js';

// Tool image design §4–§5: the option is off by default; when on, job.run points to the image's tool inventory.
const base = { controlUrl: 'http://127.0.0.1:43210/control', controlToken: 'x'.repeat(40), tools: ['job.run', 'job.read'] };

describe('tool image option', () => {
  it('leaves the job.run description unchanged without a tool inventory', () => {
    const hooks = createCtfAgentHooks(base);
    expect(hooks.tool!['ctf_job_run']!.description).not.toContain('inventory');
  });

  it('points job.run, and only job.run, to the tool inventory when the tool image is on', () => {
    const plain = createCtfAgentHooks(base);
    const hooks = createCtfAgentHooks({ ...base, toolInventory: TOOL_INVENTORY_PATH });
    expect(hooks.tool!['ctf_job_run']!.description).toContain(TOOL_INVENTORY_PATH);
    expect(hooks.tool!['ctf_job_run']!.description.startsWith(plain.tool!['ctf_job_run']!.description)).toBe(true);
    expect(hooks.tool!['ctf_job_read']!.description).toBe(plain.tool!['ctf_job_read']!.description);
  });

  it('parses --tool-image, --dep-cache, --dep-proxy, --dep-timeout-ms, and --allow-fake-ip-proxy cleanly', () => {
    expect(parseLaunchArgs([
      '--tool-image', 'ctf-tool-image:dev',
      '--allow-fake-ip-proxy',
      '--dep-cache', '/tmp/dep-cache',
      '--dep-proxy', 'http://127.0.0.1:7890',
      '--dep-timeout-ms', '900000'
    ])).toMatchObject({
      toolImage: 'ctf-tool-image:dev',
      depCache: '/tmp/dep-cache',
      depProxy: 'http://127.0.0.1:7890',
      depTimeoutMs: 900000,
      allowFakeIpProxy: true
    });
    expect(parseLaunchArgs(['--allow-fake-ip-proxy', 'false']).allowFakeIpProxy).toBe(false);
    expect(parseLaunchArgs([]).toolImage).toBeUndefined();
    expect(parseLaunchArgs([]).depCache).toBeUndefined();
    expect(parseLaunchArgs([]).depProxy).toBeUndefined();
    expect(parseLaunchArgs([]).depTimeoutMs).toBeUndefined();
    expect(parseLaunchArgs([]).allowFakeIpProxy).toBeUndefined();
  });

  it('appends compact toolSummary to job.run only when toolInventory is set', () => {
    const plain = createCtfAgentHooks(base);
    const hooks = createCtfAgentHooks({ ...base, toolInventory: TOOL_INVENTORY_PATH, toolSummary: 'Web core ready: php 8.3, mvn 3.8' });
    const desc = hooks.tool!['ctf_job_run']!.description;
    expect(desc).toContain(TOOL_INVENTORY_PATH);
    expect(desc).toContain('Web core ready: php 8.3, mvn 3.8');
    expect(hooks.tool!['ctf_job_read']!.description).toBe(plain.tool!['ctf_job_read']!.description);

    const withoutInventory = createCtfAgentHooks({ ...base, toolSummary: 'Should not show alone' });
    expect(withoutInventory.tool!['ctf_job_run']!.description).not.toContain('Should not show alone');
  });

  it('formats compact inventory summary and mounted deps without leaking host paths', () => {
    const formatted = formatToolSummary(
      { summary: 'Tools: python 3.12, java 21/17/8, cfr, jadx, php, mvn' },
      [
        { source: '/secret/host/path/maven', target: '/opt/ctf-deps/maven' },
        { source: '/secret/host/path/crates', target: '/opt/ctf-crates' }
      ]
    );
    expect(formatted).toContain('Tools: python 3.12, java 21/17/8, cfr, jadx, php, mvn');
    expect(formatted).toContain('Mounted deps: /opt/ctf-deps/maven, /opt/ctf-crates');
    expect(formatted).not.toContain('/secret/host/path');

    const fallback = formatToolSummary({
      version: 1,
      tools: [
        { capability: 'web', entry: 'php', status: 'installed' },
        { capability: 'web', entry: 'miss', status: 'missing' }
      ]
    });
    expect(fallback).toBe('Tool image ready: web(1)');
  });

  it('forwards CTF_DEPS via container whitelist only and never in host jobs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'job-ctf-deps-'));
    try {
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
