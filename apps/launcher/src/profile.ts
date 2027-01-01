/**
 * 發行設定（release profile）：一次 run 的輸入清單、模型設定路徑、上限（可觀測 token 是軟上限）與部署範圍。
 * 未知欄位一律拒絕，寫錯的上限不會被靜默忽略。這裡也放 callback 位址的分類，因為部署檢查依賴它。
 */
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';

export interface CallbackDeploymentConfig {
  policy: 'disabled' | 'prohibited' | 'allowed';
  backend?: 'local-listener' | 'remote-http-oast';
  bindHost?: string;
  httpPort?: number;
  tcpPort?: number;
  advertiseHost?: string;
  endpointUrl?: string;
  tokenEnv?: string;
  returnPath?: 'verified' | 'unknown';
}

export interface DeploymentSettings {
  mode: 'local-docker' | 'remote-competition';
  route?: 'public' | 'vpn';
  sharedOriginBlocked?: boolean;
  teamQuotaEnforced?: boolean;
  callback?: CallbackDeploymentConfig;
}

const DEFAULT_DEPLOYMENT: DeploymentSettings = { mode: 'local-docker', callback: { policy: 'disabled' } };

const BLOCKED_PUBLIC_OAST_HOSTS = [
  'oast.pro', 'oast.live', 'oast.site', 'oast.online', 'oast.fun', 'oast.me',
  'interact.sh', 'interactsh.com', 'burpcollaborator.net', 'dnslog.cn', 'ceye.io',
  'requestbin.com', 'webhook.site', 'pipedream.net'
] as const;

export function isBlockedPublicOastHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!normalized) return false;
  return BLOCKED_PUBLIC_OAST_HOSTS.some(domain => normalized === domain || normalized.endsWith(`.${domain}`));
}

/** Effective deployment settings: omitted deployment defaults to `local-docker` with callbacks disabled. */
export function effectiveDeployment(value: Partial<DeploymentSettings> | undefined): DeploymentSettings {
  const mode = value?.mode ?? DEFAULT_DEPLOYMENT.mode;
  const route = mode === 'remote-competition' ? (value?.route ?? 'public') : undefined;
  const cb = value?.callback;
  let callback: CallbackDeploymentConfig;
  if (!cb || cb.policy !== 'allowed') {
    callback = { policy: cb?.policy ?? 'disabled' };
  } else {
    callback = {
      ...cb,
      returnPath: cb.returnPath ?? 'unknown',
      ...(cb.backend === 'local-listener' ? { bindHost: cb.bindHost ?? '127.0.0.1' } : {})
    };
  }
  return {
    mode,
    ...(route ? { route } : {}),
    ...(value?.sharedOriginBlocked !== undefined ? { sharedOriginBlocked: value.sharedOriginBlocked } : {}),
    ...(value?.teamQuotaEnforced !== undefined ? { teamQuotaEnforced: value.teamQuotaEnforced } : {}),
    callback
  };
}

export interface Budget {
  /** 四個必填上限，由整個 run 的所有會話共用。`maxObservableTokens` 是軟上限（input 結算時才計入，見 `budget.ts`），其餘三個是硬上限。 */
  wallClockMs: number; maxSteps: number; maxToolJobs: number; maxObservableTokens: number;
  /** 每個目標來源的每秒 hop 數與突發量，以及整個 run 的 hop 總數。 */
  httpRatePerSecond: number; httpBurst: number; maxHttpHops: number;
  /** 單次模型請求的時限；省略時沿用 Pi 設定檔的 `timeouts`。 */
  modelRequestTimeoutMs?: number; modelHeaderTimeoutMs?: number; modelStreamIdleTimeoutMs?: number;
  /** 供應商暫時性錯誤最多重試幾次。 */
  maxProviderRetries: number;
  /** 模型自行停下但題目未結束時，最多再請它繼續幾次；送出分支回報後重新計數。 */
  maxContinuations: number;
  callbackMaxActivePerSession: number;
  /** 以下能力預設關閉，必須明確開啟。 */
  allowHttpBatch: boolean; allowHttpBodyPacing: boolean; allowCallbackRespond: boolean; allowCallbackHttpStatic: boolean; allowAsyncJobs: boolean;
  /** true 時沒有獨立驗證結果就不能提交。 */
  requireVerification: boolean;
  /** 單題每時間點最多在途的分支會話數（自動與手動共用）；0 關閉（lead 不會拿到派分支工具，也不載入 branch 提示）。 */
  solverMaxBranches: number;
  /** 分支的目標 HTTP：`readonly` 只放行 GET／HEAD／OPTIONS 且無 body；`shared` 需明確開啟。 */
  solverBranchHttpMode: BranchHttpMode;
  /** 由宿主在背景先派一批快速偵察分支（Wave 1）、與 lead 同時執行；省略為 true，`solverMaxBranches` 為 0 時沒有效果。 */
  solverBranchAutoStart: boolean;
  /** Wave 1 的時間盒（毫秒），仍受回報截止夾限；省略取 `BRANCH_AUTO_DEFAULTS`。 */
  solverBranchAutoTimeoutMs?: number;
  /** Wave 1 最多派發數，仍受可用角度與保留給 lead 的名額夾限；省略取 `BRANCH_AUTO_DEFAULTS`。 */
  solverBranchAutoMaxCount?: number;
  /** 整個 run 同時在途的模型請求上限；省略且未啟用分支時不排隊。 */
  maxConcurrentModelRequests?: number;
}

export const BRANCH_AUTO_DEFAULTS = { timeoutMs: 90_000, maxCount: 2 } as const;

export type BranchHttpMode = 'readonly' | 'shared';

export interface ReleaseProfile {
  profileId: string;
  pi: { configPath: string };
  challenges?: string;
  budget: Budget;
  /** save 為 true 時，收尾把去敏筆記存入跨 run 經驗檔。 */
  experience: { save: boolean };
  deployment?: DeploymentSettings;
}

type Range = { min: number; max: number; default?: number; integer?: false };
const TIMER_MAX = 2_147_483_647;
const REQUIRED: Record<string, Range> = {
  wallClockMs: { min: 1, max: TIMER_MAX }, maxSteps: { min: 1, max: Number.MAX_SAFE_INTEGER },
  maxToolJobs: { min: 1, max: Number.MAX_SAFE_INTEGER }, maxObservableTokens: { min: 1, max: Number.MAX_SAFE_INTEGER }
};
const OPTIONAL: Record<string, Range> = {
  httpRatePerSecond: { min: Number.MIN_VALUE, max: Number.MAX_VALUE, default: 20, integer: false },
  httpBurst: { min: 1, max: Number.MAX_SAFE_INTEGER, default: 50 }, maxHttpHops: { min: 1, max: Number.MAX_SAFE_INTEGER, default: 5000 },
  modelRequestTimeoutMs: { min: 1, max: TIMER_MAX }, modelHeaderTimeoutMs: { min: 1, max: TIMER_MAX }, modelStreamIdleTimeoutMs: { min: 1, max: TIMER_MAX },
  maxProviderRetries: { min: 0, max: 10, default: 3 }, maxContinuations: { min: 0, max: 20, default: 2 },
  callbackMaxActivePerSession: { min: 1, max: 6, default: 4 },
  solverMaxBranches: { min: 0, max: 5, default: 0 }, maxConcurrentModelRequests: { min: 1, max: 16 },
  solverBranchAutoTimeoutMs: { min: 30_000, max: 180_000, default: BRANCH_AUTO_DEFAULTS.timeoutMs },
  solverBranchAutoMaxCount: { min: 1, max: 5, default: BRANCH_AUTO_DEFAULTS.maxCount }
};
const FLAGS = ['allowHttpBatch', 'allowHttpBodyPacing', 'allowCallbackRespond', 'allowCallbackHttpStatic', 'allowAsyncJobs', 'requireVerification'];
export const BUDGET_FIELDS: readonly string[] = [...Object.keys(REQUIRED), ...Object.keys(OPTIONAL), ...FLAGS, 'solverBranchHttpMode', 'solverBranchAutoStart'];
export const PROFILE_FIELDS: readonly string[] = ['profileId', 'pi', 'challenges', 'budget', 'experience', 'deployment'];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function onlyKeys(value: unknown, name: string, keys: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`invalid ${name}`);
  const unknown = Object.keys(value).filter(k => !keys.includes(k));
  if (unknown.length) throw new Error(`${name} has unknown fields: ${unknown.join(', ')}`);
  return value;
}

function parseBudget(raw: unknown): Budget {
  const input = onlyKeys(raw, 'budget', BUDGET_FIELDS);
  const out: Record<string, unknown> = {};
  for (const [key, range] of Object.entries({ ...REQUIRED, ...OPTIONAL })) {
    const value = input[key];
    // 只有省略才套預設；顯式 null 和 schema 一樣拒絕，不靜默落回預設。
    if (value === undefined && !(key in REQUIRED)) {
      if (range.default !== undefined) out[key] = range.default;
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || value > range.max || (range.integer !== false && !Number.isSafeInteger(value))) {
      throw new Error(`invalid budget.${key}`);
    }
    out[key] = value;
  }
  for (const key of FLAGS) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error(`invalid budget.${key}`);
    out[key] = input[key] === true;
  }
  const { solverBranchHttpMode: mode = 'readonly' } = input;
  if (mode !== 'readonly' && mode !== 'shared') throw new Error('invalid budget.solverBranchHttpMode');
  // 沒有分支卻寫 shared 容易讓人誤以為已經生效，直接拒絕。
  if (mode === 'shared' && out.solverMaxBranches === 0) throw new Error('invalid budget.solverBranchHttpMode: requires solverMaxBranches > 0');
  out.solverBranchHttpMode = mode;
  // 省略視為開啟，所以不能放進省略即 false 的 FLAGS；null 等非 boolean 照樣拒絕。
  const { solverBranchAutoStart: autoStart = true } = input;
  if (typeof autoStart !== 'boolean') throw new Error('invalid budget.solverBranchAutoStart');
  out.solverBranchAutoStart = autoStart;
  return out as unknown as Budget;
}

export async function loadReleaseProfile(path: string): Promise<ReleaseProfile> {
  const value = onlyKeys(JSON.parse(await readFile(path, 'utf8')), 'release profile', PROFILE_FIELDS);
  if (typeof value.profileId !== 'string' || !value.profileId) throw new Error('missing profileId');
  const pi = onlyKeys(value.pi, 'pi', ['configPath']);
  if (typeof pi.configPath !== 'string' || !pi.configPath) throw new Error('pi.configPath is required');
  if (value.challenges !== undefined && (typeof value.challenges !== 'string' || !value.challenges)) throw new Error('invalid challenges path');
  const experience = value.experience === undefined ? {} : onlyKeys(value.experience, 'experience', ['save']);
  if (experience.save !== undefined && typeof experience.save !== 'boolean') throw new Error('invalid experience.save');
  if (value.deployment !== undefined) assertDeploymentSettings(value.deployment);
  const base = dirname(resolve(path));
  return {
    profileId: value.profileId, pi: { configPath: resolve(base, pi.configPath) },
    ...(value.challenges !== undefined ? { challenges: resolve(base, value.challenges as string) } : {}),
    budget: parseBudget(value.budget), experience: { save: experience.save === true },
    ...(value.deployment !== undefined ? { deployment: value.deployment as DeploymentSettings } : {})
  };
}

/** How a configured callback advertise host is classified: wildcard, loopback, or any other address/name. */
export type CallbackAdvertiseScope = 'loopback' | 'wildcard' | 'address';

/** Trimmed, bracket-stripped, lower-cased host text. */
function normalizeHostText(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').trim().toLowerCase();
}

/** Parses dotted IPv4 text into four octets; null when not a valid IPv4 literal. */
function parseIPv4(text: string): [number, number, number, number] | null {
  if (isIP(text) !== 4) return null;
  const parts = text.split('.').map(Number);
  return parts.length === 4 ? [parts[0]!, parts[1]!, parts[2]!, parts[3]!] : null;
}

/**
 * Expands IPv6 text (any compression, embedded IPv4 tail, optional zone) into eight 16-bit hextets;
 * null when the text is not a valid IPv6 literal.
 */
function expandIPv6(host: string): number[] | null {
  const text = normalizeHostText(host).replace(/%.*$/, '');
  if (isIP(text) !== 6) return null;
  let body = text;
  let tail: number[] = [];
  const lastColon = body.lastIndexOf(':');
  const last = body.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    body = body.slice(0, lastColon + 1);
    if (body.endsWith(':') && !body.endsWith('::')) body = body.slice(0, -1);
  }
  const toHextets = (part: string) => (part ? part.split(':').filter(x => x !== '').map(x => parseInt(x, 16)) : []);
  let hextets: number[];
  const gap = body.indexOf('::');
  if (gap >= 0) {
    const head = toHextets(body.slice(0, gap));
    const rest = toHextets(body.slice(gap + 2));
    const fill = 8 - head.length - rest.length - tail.length;
    if (fill < 0) return null;
    hextets = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  } else {
    hextets = [...toHextets(body), ...tail];
  }
  if (hextets.length !== 8 || hextets.some(h => !Number.isInteger(h) || h < 0 || h > 0xffff)) return null;
  return hextets;
}

/** True for wildcard bind addresses (all interfaces): `0.0.0.0` and every IPv6 spelling of the all-zero address. */
export function isWildcardBind(host: string): boolean {
  const text = normalizeHostText(host);
  if (text === '0.0.0.0') return true;
  const v6 = expandIPv6(text);
  return v6 !== null && v6.every(h => h === 0);
}

/**
 * True for loopback hosts: `localhost` and `*.localhost` (case-insensitive, optional trailing dot), IPv4 `127.0.0.0/8`,
 * every IPv6 spelling of `::1`, and IPv4-mapped loopback `::ffff:127.0.0.0/104`.
 */
export function isLoopbackHost(host: string): boolean {
  const text = normalizeHostText(host);
  const name = text.replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const v4 = parseIPv4(text);
  if (v4) return v4[0] === 127;
  const v6 = expandIPv6(text);
  if (!v6) return false;
  if (v6.slice(0, 7).every(h => h === 0) && v6[7] === 1) return true;
  return v6.slice(0, 5).every(h => h === 0) && v6[5] === 0xffff && (v6[6]! >> 8) === 127;
}

/** Classifies a configured advertise host: wildcard first, then loopback, otherwise a concrete address or name. */
export function classifyAdvertiseScope(host: string): CallbackAdvertiseScope {
  if (isWildcardBind(host)) return 'wildcard';
  if (isLoopbackHost(host)) return 'loopback';
  return 'address';
}

function assertDeploymentSettings(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid deployment');
  const deployment = raw as Record<string, unknown>;
  const allowedKeys = new Set(['mode', 'route', 'sharedOriginBlocked', 'teamQuotaEnforced', 'callback']);
  for (const key of Object.keys(deployment)) {
    if (!allowedKeys.has(key)) throw new Error(`unknown deployment field ${key}`);
  }
  if (deployment.mode !== 'local-docker' && deployment.mode !== 'remote-competition') {
    throw new Error('invalid deployment.mode');
  }
  if (deployment.route !== undefined) {
    if (deployment.route !== 'public' && deployment.route !== 'vpn') throw new Error('invalid deployment.route');
    if (deployment.mode === 'local-docker') throw new Error('invalid deployment.route for local-docker');
  }
  if (deployment.sharedOriginBlocked !== undefined && typeof deployment.sharedOriginBlocked !== 'boolean') {
    throw new Error('invalid deployment.sharedOriginBlocked');
  }
  if (deployment.teamQuotaEnforced !== undefined && typeof deployment.teamQuotaEnforced !== 'boolean') {
    throw new Error('invalid deployment.teamQuotaEnforced');
  }
  if (deployment.callback !== undefined) assertCallbackConfig(deployment.callback, deployment.mode);
}

function assertCallbackConfig(raw: unknown, mode: 'local-docker' | 'remote-competition'): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid deployment.callback');
  const cb = raw as Record<string, unknown>;
  const allowedKeys = new Set(['policy', 'backend', 'bindHost', 'httpPort', 'tcpPort', 'advertiseHost', 'endpointUrl', 'tokenEnv', 'returnPath']);
  for (const key of Object.keys(cb)) {
    if (!allowedKeys.has(key)) throw new Error(`unknown deployment.callback field ${key}`);
  }
  if (cb.policy !== 'disabled' && cb.policy !== 'prohibited' && cb.policy !== 'allowed') {
    throw new Error('invalid deployment.callback.policy');
  }
  const allowedOnlyKeys = ['backend', 'bindHost', 'httpPort', 'tcpPort', 'advertiseHost', 'endpointUrl', 'tokenEnv', 'returnPath'];
  if (cb.policy !== 'allowed') {
    for (const key of allowedOnlyKeys) {
      if (cb[key] !== undefined) throw new Error(`invalid deployment.callback.${key} when policy is ${cb.policy}`);
    }
    return;
  }
  if (cb.backend !== 'local-listener' && cb.backend !== 'remote-http-oast') {
    throw new Error('invalid deployment.callback.backend');
  }
  if (cb.returnPath !== undefined && cb.returnPath !== 'verified' && cb.returnPath !== 'unknown') {
    throw new Error('invalid deployment.callback.returnPath');
  }
  if (cb.backend === 'local-listener') {
    if (cb.endpointUrl !== undefined || cb.tokenEnv !== undefined) {
      throw new Error('invalid deployment.callback remote fields for local-listener');
    }
    if (cb.bindHost !== undefined && (typeof cb.bindHost !== 'string' || !cb.bindHost.trim())) {
      throw new Error('invalid deployment.callback.bindHost');
    }
    if (cb.advertiseHost !== undefined && (typeof cb.advertiseHost !== 'string' || !cb.advertiseHost.trim() || isWildcardBind(cb.advertiseHost))) {
      throw new Error('invalid deployment.callback.advertiseHost');
    }
    const wildcard = typeof cb.bindHost === 'string' && isWildcardBind(cb.bindHost);
    if ((wildcard || mode === 'remote-competition') && (typeof cb.advertiseHost !== 'string' || !cb.advertiseHost.trim())) {
      throw new Error('invalid deployment.callback.advertiseHost: explicit non-wildcard advertiseHost is required');
    }
    for (const key of ['httpPort', 'tcpPort'] as const) {
      const p = cb[key];
      if (p !== undefined && (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0 || p > 65535)) {
        throw new Error(`invalid deployment.callback.${key}`);
      }
    }
    return;
  }
  for (const key of ['bindHost', 'httpPort', 'tcpPort', 'advertiseHost'] as const) {
    if (cb[key] !== undefined) throw new Error(`invalid deployment.callback.${key} for remote-http-oast`);
  }
  if (typeof cb.endpointUrl !== 'string' || !cb.endpointUrl) throw new Error('invalid deployment.callback.endpointUrl');
  let url: URL;
  try { url = new URL(cb.endpointUrl); } catch { throw new Error('invalid deployment.callback.endpointUrl'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) {
    throw new Error('invalid deployment.callback.endpointUrl');
  }
  if (isBlockedPublicOastHost(url.hostname)) {
    throw new Error('invalid deployment.callback.endpointUrl: third-party public OAST services are blocked');
  }
  if (cb.tokenEnv !== undefined && (typeof cb.tokenEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(cb.tokenEnv))) {
    throw new Error('invalid deployment.callback.tokenEnv');
  }
}
