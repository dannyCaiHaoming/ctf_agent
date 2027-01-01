import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadChallengeList } from './challenges.js';
import { DEPS_MOUNT, RUNTIME_MOUNT_PREFIX, prefetchDeps, type DownloadProgressEvent } from './dep-prefetch.js';
import { resolveHostEnvironment, type HostEnvironment } from './host-env.js';
import { TOOL_IMAGE_PATH } from './job-tools.js';
import { inspectToolImage } from './tool-image.js';

const EXEC = promisify(execFile);

export interface PrefetchCliOptions {
  challenges: string;
  toolImage: string;
  depCache: string;
  stateDir: string;
  allowFakeIpProxy?: boolean;
  depProxy?: string;
  depTimeoutMs?: number;
  verifyRuntime?: boolean;
  hostEnv?: string;
}

/** Parses arguments for the standalone 0-token dependency pre-warm CLI. */
export function parsePrefetchArgs(argv: string[]): PrefetchCliOptions {
  const values: Record<string, string> = {};
  let allowFakeIpProxy = false;
  let verifyRuntime = false;

  for (let i = 0; i < argv.length; ) {
    const key = argv[i]!;
    if (!key.startsWith('--')) throw new Error(`invalid argument ${key}`);
    if (key === '--allow-fake-ip-proxy') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') { allowFakeIpProxy = next === 'true'; i += 2; }
      else { allowFakeIpProxy = true; i += 1; }
      continue;
    }
    if (key === '--verify-runtime') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') { verifyRuntime = next === 'true'; i += 2; }
      else { verifyRuntime = true; i += 1; }
      continue;
    }
    if (argv[i + 1] === undefined) throw new Error(`invalid argument ${key}`);
    values[key.slice(2)] = argv[i + 1]!;
    i += 2;
  }

  if (!values.challenges || !values['tool-image'] || !values['state-dir']) {
    throw new Error('required: --challenges <path> --tool-image <image> --state-dir <dir>');
  }

  return {
    challenges: values.challenges,
    toolImage: values['tool-image'],
    depCache: values['dep-cache'] ?? join(homedir(), '.ctf-agent', 'dep-cache'),
    stateDir: values['state-dir'],
    allowFakeIpProxy,
    ...(values['dep-proxy'] ? { depProxy: values['dep-proxy'] } : {}),
    ...(values['dep-timeout-ms'] !== undefined ? { depTimeoutMs: Number(values['dep-timeout-ms']) } : {}),
    ...(values['host-env'] ? { hostEnv: values['host-env'] } : {}),
    verifyRuntime
  };
}

function formatProgress(e: DownloadProgressEvent): string {
  const mb = (e.downloadedBytes / (1024 * 1024)).toFixed(1);
  const tot = e.totalBytes ? `/${(e.totalBytes / (1024 * 1024)).toFixed(1)}` : '';
  const kbps = (e.bytesPerSec / 1024).toFixed(1);
  return `[dep-prefetch] ${e.event} ${mb}${tot} MiB (${kbps} KiB/s) attempt=${e.attempt} resumed=${e.resumedBytes}${e.reason ? ` reason=${e.reason}` : ''}`;
}

async function verifyMountedRuntime(imageId: string, source: string, target: string, hostEnv?: HostEnvironment): Promise<{ target: string; verified: boolean; probe: string }> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const user = hostEnv?.containerUser ?? (uid !== undefined && gid !== undefined ? `${uid}:${gid}` : undefined);
  const script = `if [ -x "${target}/bin/java" ]; then "${target}/bin/java" -version 2>&1; else ls -A "${target}" | head -n 5; fi`;
  try {
    const { stdout, stderr } = await EXEC(hostEnv?.docker ?? 'docker', [
      'run', '--rm', ...(hostEnv?.containerPlatformArgs() ?? []), '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      ...(user ? ['--user', user] : []),
      '-e', `PATH=${TOOL_IMAGE_PATH}`,
      '-e', `CTF_DEPS=${DEPS_MOUNT}`,
      ...(hostEnv ? hostEnv.mountArgs(source, target, true) : ['-v', `${source}:${target}:ro`]),
      imageId, '/bin/sh', '-c', script
    ], { encoding: 'utf8', maxBuffer: 1 << 20 });
    const out = (stdout || stderr).trim();
    return { target, verified: out.length > 0, probe: out.split('\n')[0] ?? '' };
  } catch (err) {
    return { target, verified: false, probe: err instanceof Error ? err.message : String(err) };
  }
}

export async function runPrefetchCli(options: PrefetchCliOptions) {
  const hostEnv = resolveHostEnvironment(options.hostEnv);
  const list = await loadChallengeList(options.challenges);
  const toolImage = await inspectToolImage(options.toolImage, hostEnv);
  const inputRoot = join(options.stateDir, 'input');
  await rm(inputRoot, { recursive: true, force: true });

  const materials: Array<{ challenge: string; dir: string }> = [];
  for (const ch of list.challenges) {
    const matDir = join(inputRoot, ch.id, 'materials');
    await mkdir(matDir, { recursive: true });
    if (ch.statement?.text !== undefined) {
      await writeFile(join(matDir, 'statement.md'), ch.statement.text, 'utf8');
      await chmod(join(matDir, 'statement.md'), 0o444);
    } else if (ch.statement?.file) {
      await copyFile(ch.statement.file, join(matDir, 'statement.md'));
      await chmod(join(matDir, 'statement.md'), 0o444);
    }
    for (const file of ch.materials) {
      const dst = join(matDir, basename(file));
      await copyFile(file, dst);
      await chmod(dst, 0o444);
    }
    materials.push({ challenge: ch.id, dir: matDir });
  }

  const rec = await prefetchDeps({
    image: toolImage.id,
    materials,
    cacheDir: options.depCache,
    stateDir: options.stateDir,
    allowFakeIpProxy: options.allowFakeIpProxy,
    ...(options.depProxy ? { proxyUrl: options.depProxy } : {}),
    ...(options.depTimeoutMs !== undefined ? { runtimeTimeoutMs: options.depTimeoutMs } : {}),
    hostEnv,
    onProgress: e => { process.stderr.write(`${formatProgress(e)}\n`); }
  });

  const verifications: Array<{ target: string; verified: boolean; probe: string }> = [];
  if (options.verifyRuntime) {
    for (const mount of rec.mounts.filter(m => m.target.startsWith(`${RUNTIME_MOUNT_PREFIX}/`))) {
      verifications.push(await verifyMountedRuntime(toolImage.id, mount.source, mount.target, hostEnv));
    }
  }

  const allVerified = !options.verifyRuntime || (verifications.length > 0 && verifications.every(v => v.verified));
  const output = {
    image: options.toolImage,
    imageId: toolImage.id,
    depCache: options.depCache,
    allowFakeIpProxy: Boolean(options.allowFakeIpProxy),
    depProxyConfigured: Boolean(options.depProxy),
    ...rec,
    ...(options.verifyRuntime ? { verifications, runtimeVerified: allVerified } : {})
  };
  await writeFile(join(options.stateDir, 'prefetch-result.json'), JSON.stringify(output, null, 2));
  return { output, ok: rec.result !== 'failed' && allVerified };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const parsed = parsePrefetchArgs(process.argv.slice(2));
    const { output, ok } = await runPrefetchCli(parsed);
    console.log(JSON.stringify(output, null, 2));
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    console.error(JSON.stringify({ status: 'error', reason: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  }
}
