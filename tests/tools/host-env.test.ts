import { beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Blocked } from '../../apps/launcher/src/blocked.js';
import { safeUnpackInContainer } from '../../apps/launcher/src/dep-prefetch.js';
import { assertHostJobsAllowed, resolveHostEnvironment, windowsContainerPath } from '../../apps/launcher/src/host-env.js';
import { JobManager, JobRefused, ToolContainers, type JobBinding } from '../../apps/launcher/src/job-tools.js';
import { parseCliArgs, parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { fakeDocker } from '../helpers/fake-docker.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const temp = useTempCleanup();
let root: string;
let jobsRoot: string;

beforeEach(() => {
  root = temp.tempDir('host-env-');
  jobsRoot = join(root, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
});

function binding(sessionId: string): JobBinding {
  const base = join(root, 'challenge');
  const workDir = join(base, sessionId, 'work'), materialsDir = join(base, 'materials'), publishedDir = join(base, 'published');
  for (const dir of [workDir, materialsDir, publishedDir]) mkdirSync(dir, { recursive: true });
  return { sessionId, challengeId: 'c', workDir, materialsDir, publishedDir };
}

describe('host environment profiles', () => {
  it('auto 依平台選擇 profile；mac-docker 不強制平台（Docker Desktop 依本地映像架構執行）', () => {
    const mac = resolveHostEnvironment('auto', { platform: 'darwin', arch: 'arm64', env: {}, uid: 501, gid: 20 });
    expect(mac).toMatchObject({ name: 'mac-docker', platform: 'darwin', docker: 'docker', containerPlatform: undefined, containerUser: '501:20', supportsHostJobs: true, pathStyle: 'posix' });
    expect(mac.containerPlatformArgs()).toEqual([]);
    expect(mac.containerPath('/Users/demo/run')).toBe('/Users/demo/run');

    const intel = resolveHostEnvironment('auto', { platform: 'darwin', arch: 'x64', env: {}, uid: 501, gid: 20 });
    expect(intel.containerPlatform).toBeUndefined();
    expect(intel.containerPlatformArgs()).toEqual([]);

    const linux = resolveHostEnvironment('auto', { platform: 'linux', arch: 'x64', env: {}, uid: 1000, gid: 1000 });
    expect(linux).toMatchObject({ name: 'linux-docker', platform: 'linux', containerPlatform: undefined, containerUser: '1000:1000', supportsHostJobs: true, pathStyle: 'posix' });
  });

  it('windows-cage 是 Linux/POSIX profile（cage 內 Node 的 platform 是 linux），不能用於 Windows 原生', () => {
    const cage = resolveHostEnvironment('windows-cage', { platform: 'linux', arch: 'x64', env: {}, uid: 1000, gid: 1000 });
    expect(cage).toMatchObject({ name: 'windows-cage', platform: 'linux', containerPlatform: undefined, containerUser: '1000:1000', supportsHostJobs: true, pathStyle: 'posix' });
    expect(resolveHostEnvironment('cage', { platform: 'linux', arch: 'x64', env: {} }).name).toBe('windows-cage');
    expect(resolveHostEnvironment('windows+cage', { platform: 'linux', arch: 'x64', env: {} }).name).toBe('windows-cage');
    expect(() => resolveHostEnvironment('windows-cage', { platform: 'darwin', arch: 'arm64', env: {} })).toThrow(Blocked);
    expect(() => resolveHostEnvironment('windows-cage', { platform: 'win32', arch: 'x64', env: {} })).toThrow(/requires platform linux/);
    expect(() => resolveHostEnvironment('mac-docker', { platform: 'linux', arch: 'x64', env: {} })).toThrow(/requires platform darwin/);
  });

  it('windows-native 使用 win32 路徑映射，並停用 host job', () => {
    const win = resolveHostEnvironment('windows-native', { platform: 'win32', arch: 'x64', env: {}, uid: undefined, gid: undefined });
    expect(win).toMatchObject({ name: 'windows-native', platform: 'win32', containerPlatform: undefined, containerUser: '1000:1000', supportsHostJobs: false, pathStyle: 'win32' });
    expect(win.containerPath('C:\\Users\\demo\\run\\work')).toBe('/ctf-host/c/Users/demo/run/work');
    expect(win.containerPath('D:/data/materials')).toBe('/ctf-host/d/data/materials');
    expect(win.containerPath('\\\\server\\share\\dir')).toBe('/ctf-host/unc/server/share/dir');
    expect(win.containerPath('/var/folders/x/work')).toBe('/ctf-host/var/folders/x/work');
    expect(win.mountArgs('C:\\work', '/ctf-host/c/work', true)).toEqual(['-v', 'C:\\work:/ctf-host/c/work:ro']);
    expect(windowsContainerPath('C:\\a b\\c')).toBe('/ctf-host/c/a b/c');
    expect(() => assertHostJobsAllowed(win, true)).toThrow(/host jobs are not supported/);
    expect(() => assertHostJobsAllowed(win, false)).not.toThrow();
    expect(() => assertHostJobsAllowed(resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: {} }), true)).not.toThrow();
  });

  it('環境變數可覆寫 docker、平台與容器 user；不合法值拒絕', () => {
    const env = { CTF_DOCKER: '/opt/docker', CTF_CONTAINER_PLATFORM: 'linux/arm64', CTF_CONTAINER_USER: '0:0' };
    const mac = resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env, uid: 501, gid: 20 });
    expect(mac).toMatchObject({ docker: '/opt/docker', containerPlatform: 'linux/arm64', containerUser: '0:0' });
    expect(mac.containerPlatformArgs()).toEqual(['--platform', 'linux/arm64']);
    expect(resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: { CTF_CONTAINER_PLATFORM: '', CTF_CONTAINER_USER: '' }, uid: 501, gid: 20 }))
      .toMatchObject({ containerPlatform: undefined, containerUser: '501:20' });
    expect(() => resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: { CTF_CONTAINER_PLATFORM: 'linux;rm -rf /' } })).toThrow(/CTF_CONTAINER_PLATFORM/);
    expect(() => resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: { CTF_CONTAINER_USER: 'root' } })).toThrow(/CTF_CONTAINER_USER/);
    expect(() => resolveHostEnvironment('unknown-env', { platform: 'darwin', arch: 'arm64', env: {} })).toThrow(/unknown host environment/);
  });

  it('--host-env 可由 CLI 解析，CTF_HOST_ENV 作為預設選擇', () => {
    expect(parseLaunchArgs(['--profile', 'p', '--host-env', 'windows-cage'])).toEqual({ profile: 'p', hostEnv: 'windows-cage' });
    expect(parseCliArgs(['--profile', 'p', '--batch', '--host-env', 'mac-docker'])).toEqual({ mode: 'batch', options: { profile: 'p', hostEnv: 'mac-docker' } });
    expect(() => parseLaunchArgs(['--profile', 'p', '--host-env'])).toThrow(/invalid argument/);
    const env = { CTF_HOST_ENV: 'windows-cage' };
    expect(resolveHostEnvironment(undefined, { platform: 'linux', arch: 'x64', env }).name).toBe('windows-cage');
  });
});

describe('host environment 接到容器與 job', () => {
  it('ToolContainers 使用 adapter 的平台參數、user 與 Windows 掛載路徑', async () => {
    const docker = fakeDocker(temp);
    const mac = resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: { CTF_CONTAINER_PLATFORM: 'linux/amd64' }, uid: 501, gid: 20 });
    const b = binding('s1');
    await new ToolContainers({ image: 'img', prefix: 'ctf-mac', docker: docker.bin, hostEnv: mac }).container(b);
    const macArgs = docker.calls().find(argv => argv[0] === 'run')!;
    expect(macArgs.slice(0, 3)).toEqual(['run', '-d', '--platform']);
    expect(macArgs).toEqual(expect.arrayContaining(['linux/amd64', '--user', '501:20', '-v', `${b.workDir}:${b.workDir}`]));
    expect(macArgs).toEqual(expect.arrayContaining(['-v', `${b.materialsDir}:${b.materialsDir}:ro`]));

    const win = resolveHostEnvironment('windows-native', { platform: 'win32', arch: 'x64', env: {}, uid: undefined, gid: undefined });
    const winDocker = fakeDocker(temp);
    const winBinding: JobBinding = {
      sessionId: 's2', challengeId: 'c',
      workDir: 'C:\\Users\\demo\\run\\work', materialsDir: 'C:\\Users\\demo\\run\\materials', publishedDir: 'C:\\Users\\demo\\run\\published', callbacksDir: 'C:\\Users\\demo\\run\\callbacks'
    };
    await new ToolContainers({ image: 'img', prefix: 'ctf-win', docker: winDocker.bin, hostEnv: win }).container(winBinding);
    const winArgs = winDocker.calls().find(argv => argv[0] === 'run')!;
    expect(winArgs).toEqual(expect.arrayContaining([
      '--user', '1000:1000',
      '-v', 'C:\\Users\\demo\\run\\work:/ctf-host/c/Users/demo/run/work',
      '-v', 'C:\\Users\\demo\\run\\materials:/ctf-host/c/Users/demo/run/materials:ro',
      '-v', 'C:\\Users\\demo\\run\\published:/ctf-host/c/Users/demo/run/published:ro',
      '-v', 'C:\\Users\\demo\\run\\callbacks:/ctf-host/c/Users/demo/run/callbacks:ro'
    ]));
  });

  it('CTF_CONTAINER_USER 空字串視為未設定：job 容器與解壓容器仍帶 profile 預設的 --user', async () => {
    // uid:gid 刻意不同於測試行程：呼叫端缺值時會退回行程自身的值，兩者相同就分辨不出走了哪條路。
    const cases = [
      { user: '4242:4343', hostEnv: resolveHostEnvironment('mac-docker', { platform: 'darwin', arch: 'arm64', env: { CTF_CONTAINER_USER: '' }, uid: 4242, gid: 4343 }) },
      { user: '1000:1000', hostEnv: resolveHostEnvironment('windows-native', { platform: 'win32', arch: 'x64', env: { CTF_CONTAINER_USER: '  ' } }) }
    ];
    const docker = fakeDocker(temp);
    for (const [index, { hostEnv }] of cases.entries()) {
      await new ToolContainers({ image: 'img', prefix: 'ctf-user', docker: docker.bin, hostEnv }).container(binding(`u${index}`));
      await safeUnpackInContainer({ archivePath: join(root, 'a.tar.gz'), destDir: join(root, `unpacked-${index}`), image: 'img', docker: docker.bin, hostEnv });
    }
    const users = docker.calls().filter(argv => argv[0] === 'run').map(argv => argv.includes('--user') ? argv[argv.indexOf('--user') + 1] : undefined);
    expect(users).toEqual(cases.flatMap(({ user }) => [user, user]));
  });

  it('JobManager 在容器模式使用容器路徑，Windows 原生拒絕 host job', async () => {
    const dir = mkdtempSync(join(root, 'fake-docker-'));
    const log = join(dir, 'calls.log');
    const fake = join(dir, 'docker');
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in *kill*) exit 1;; esac\nexit 0\n`, { mode: 0o755 });
    chmodSync(fake, 0o755);
    const win = resolveHostEnvironment('windows-native', { platform: 'win32', arch: 'x64', env: {}, uid: undefined, gid: undefined });
    const b = binding('s3');
    const containers = { container: async () => 'c1', path: '/opt/ctf-venv/bin:/usr/local/bin:/usr/bin:/bin', docker: fake, hostEnv: win };
    const manager = new JobManager({ jobsRoot, containers, hostEnv: win });
    const job = await manager.run(b, { argv: ['true'], wait_ms: 1000, timeout_ms: 2000 });
    await manager.waitSettled(b, job.job);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain(`-w /ctf-host${b.workDir}`);
    expect(calls).toContain(`CTF_WORK=/ctf-host${b.workDir}`);
    expect(calls).toContain(`CTF_MATERIALS=/ctf-host${b.materialsDir}`);
    expect(calls).toContain(`CTF_PUBLISHED=/ctf-host${b.publishedDir}`);

    const hostManager = new JobManager({ jobsRoot, hostEnv: win });
    await expect(hostManager.run(b, { argv: ['true'] })).rejects.toBeInstanceOf(JobRefused);
  });
});
