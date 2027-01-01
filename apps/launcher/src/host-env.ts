/**
 * 宿主環境設定：把 macOS／Linux（含 Windows+cage）／Windows 原生的差異集中在這一層。
 * 容器內仍固定是 Linux；本模組只描述宿主側的 docker 呼叫參數、路徑對應與行程終止方式。
 */
import { execFileSync } from 'node:child_process';
import { Blocked } from './blocked.js';

export type HostEnvName = 'mac-docker' | 'linux-docker' | 'windows-cage' | 'windows-native';
export const HOST_ENV_NAMES: readonly HostEnvName[] = ['mac-docker', 'linux-docker', 'windows-cage', 'windows-native'];

export interface HostEnvironmentContext {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
}

export type HostPathStyle = 'posix' | 'win32';

const ALIASES: Readonly<Record<string, HostEnvName>> = {
  'mac-docker': 'mac-docker', 'macos-docker': 'mac-docker', darwin: 'mac-docker',
  'linux-docker': 'linux-docker', linux: 'linux-docker',
  'windows-cage': 'windows-cage', cage: 'windows-cage', 'windows+cage': 'windows-cage',
  'windows-native': 'windows-native', win32: 'windows-native'
};

const PLATFORM: Readonly<Record<HostEnvName, NodeJS.Platform>> = {
  'mac-docker': 'darwin', 'linux-docker': 'linux', 'windows-cage': 'linux', 'windows-native': 'win32'
};

/** Windows 宿主路徑對應到容器內 POSIX 路徑；掛載目標與容器內環境變數都使用這個路徑。 */
export function windowsContainerPath(hostPath: string): string {
  const normalized = hostPath.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (drive) return `/ctf-host/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/^\/+/, '')}`;
  const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(normalized);
  if (unc) return `/ctf-host/unc/${unc[1]}/${unc[2]}${unc[3] ? `/${unc[3]}` : ''}`;
  if (normalized.startsWith('/')) return `/ctf-host${normalized}`;
  return `/ctf-host/${normalized.replace(/^\/+/, '')}`;
}

export class HostEnvironment {
  constructor(
    readonly name: HostEnvName,
    readonly platform: NodeJS.Platform,
    readonly arch: string,
    readonly docker: string,
    readonly containerPlatform: string | undefined,
    readonly containerUser: string | undefined,
    readonly supportsHostJobs: boolean,
    readonly pathStyle: HostPathStyle
  ) {}

  /** `docker run` 的平台參數；各 profile 預設都不指定，只有設了 `CTF_CONTAINER_PLATFORM` 才帶 `--platform`。 */
  containerPlatformArgs(): readonly string[] {
    return this.containerPlatform ? ['--platform', this.containerPlatform] : [];
  }

  /** 宿主路徑對應到容器內路徑；POSIX 兩者相同，Windows 原生映射到 /ctf-host/…。 */
  containerPath(hostPath: string): string {
    return this.pathStyle === 'posix' ? hostPath : windowsContainerPath(hostPath);
  }

  /** 掛載參數：宿主路徑原樣交給 Docker CLI，容器端使用 containerPath 的結果。 */
  mountArgs(source: string, target: string, readOnly = false): string[] {
    return ['-v', `${source}:${target}${readOnly ? ':ro' : ''}`];
  }

  /** 終止整個行程群組；Windows 原生改用 taskkill /T /F。 */
  signalGroup(pid: number, signal: NodeJS.Signals): void {
    if (this.pathStyle === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 行程已結束 */ }
      return;
    }
    try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
  }

  /** 行程群組是否仍有成員；Windows 原生只能檢查行程本身。 */
  groupAlive(pid: number): boolean {
    if (this.pathStyle === 'win32') {
      try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
    }
    try { process.kill(-pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  }
}

function parsePlatformOverride(env: NodeJS.ProcessEnv, fallback: string | undefined): string | undefined {
  const raw = env.CTF_CONTAINER_PLATFORM;
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (!value) return undefined;
  if (!/^[a-z0-9]+\/[a-z0-9_-]+$/i.test(value)) throw new Blocked('invalid CTF_CONTAINER_PLATFORM: expected os/arch');
  return value;
}

function parseUserOverride(env: NodeJS.ProcessEnv, fallback: string | undefined): string | undefined {
  // 空字串視為未設定：若回傳 undefined，各呼叫端會各自回退（有的取不到行程 uid 就省略 --user），權限語義會偏離 profile 預設。
  const value = env.CTF_CONTAINER_USER?.trim();
  if (!value) return fallback;
  if (!/^\d+:\d+$/.test(value)) throw new Blocked('invalid CTF_CONTAINER_USER: expected uid:gid');
  return value;
}

function autoName(platform: NodeJS.Platform): HostEnvName {
  if (platform === 'darwin') return 'mac-docker';
  if (platform === 'linux') return 'linux-docker';
  if (platform === 'win32') return 'windows-native';
  throw new Blocked(`unsupported host platform: ${platform}`);
}

/**
 * 解析 `--host-env`／`CTF_HOST_ENV`；`auto` 依 process.platform 選 profile。
 * profile 名與執行平台不符時拒絕，避免把 Windows 原生的路徑／行程規則套到 POSIX 上。
 */
export function resolveHostEnvironment(selection?: string, context: HostEnvironmentContext = {}): HostEnvironment {
  const platform = context.platform ?? process.platform, arch = context.arch ?? process.arch, env = context.env ?? process.env;
  const raw = (selection ?? env.CTF_HOST_ENV ?? 'auto').trim().toLowerCase();
  if (!raw) throw new Blocked('empty host environment selection');
  const name = raw === 'auto' ? autoName(platform) : ALIASES[raw];
  if (!name) throw new Blocked(`unknown host environment: ${raw}`);
  if (PLATFORM[name] !== platform) {
    throw new Blocked(`host environment ${name} requires platform ${PLATFORM[name]}, current platform is ${platform}`);
  }
  const docker = (env.CTF_DOCKER ?? '').trim() || 'docker';
  const uid = context.uid ?? process.getuid?.(), gid = context.gid ?? process.getgid?.();
  const hostUser = uid !== undefined && gid !== undefined ? `${uid}:${gid}` : '1000:1000';
  if (name === 'mac-docker') {
    // Docker Desktop 會自動用本地映像的架構（arm64 原生或 amd64 模擬），預設不強制 --platform；
    // 需要時可用 CTF_CONTAINER_PLATFORM 指定（例如多架構映像或建置時）。
    return new HostEnvironment(name, platform, arch, docker, parsePlatformOverride(env, undefined), parseUserOverride(env, hostUser), true, 'posix');
  }
  if (name === 'linux-docker' || name === 'windows-cage') {
    return new HostEnvironment(name, platform, arch, docker, parsePlatformOverride(env, undefined), parseUserOverride(env, hostUser), true, 'posix');
  }
  return new HostEnvironment(name, platform, arch, docker, parsePlatformOverride(env, undefined), parseUserOverride(env, '1000:1000'), false, 'win32');
}

/** 只有支援宿主 job 的環境才允許 `--allow-host-jobs`；Windows 原生沒有 Linux argv 可直接執行。 */
export function assertHostJobsAllowed(hostEnv: HostEnvironment, allowHostJobs: boolean | undefined): void {
  if (allowHostJobs === true && !hostEnv.supportsHostJobs) {
    throw new Blocked('host jobs are not supported in this host environment; use --tool-image');
  }
}
