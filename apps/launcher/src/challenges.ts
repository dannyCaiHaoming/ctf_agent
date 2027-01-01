// Challenge list: loads and validates the non-secret challenge list named by the release profile.
// It only parses and checks the file; copying materials and reachability checks live in run-prep.ts.
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Blocked } from './blocked.js';

export const DEFAULT_REACHABILITY_TIMEOUT_MS = 3000;
export const MAX_EXTRA_TARGETS = 16;

export type ChallengeTarget = {
  protocol: 'http' | 'https' | 'tcp';
  host: string;
  port: number;
  url?: string;
  /** Only valid on https targets; omitted defers to deployment mode (strict in remote-competition, relaxed in local-docker). */
  tls?: 'strict' | 'insecure';
};
export interface Challenge {
  id: string; title?: string;
  /** Exactly one of `file` / `text` is set when the challenge has a statement. */
  statement?: { file?: string; text?: string };
  materials: string[]; // absolute paths
  target?: ChallengeTarget;
  extraTargets?: ChallengeTarget[];
}
export interface ChallengeList { path: string; reachabilityTimeoutMs: number; challenges: Challenge[] }

const FIELDS = new Set(['id', 'title', 'statement', 'statementFile', 'materials', 'target', 'extraTargets']);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

async function requireRegularFile(path: string, what: string): Promise<void> {
  if (!existsSync(path)) throw new Blocked(`${what} does not exist: ${path}`);
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Blocked(`${what} must not be a symbolic link: ${path}`);
  if (!info.isFile()) throw new Blocked(`${what} must be a regular file: ${path}`);
}

function targetIdentity(target: ChallengeTarget): string {
  if (target.protocol === 'tcp') return `tcp:${target.host.toLowerCase()}:${target.port}`;
  return new URL(target.url!).origin;
}

function parseTarget(id: string, value: unknown): ChallengeTarget {
  if (!isObject(value)) throw new Blocked(`challenge ${id}: target must be an object`);
  const { protocol } = value;
  if (protocol !== 'http' && protocol !== 'https' && protocol !== 'tcp') throw new Blocked(`challenge ${id}: target.protocol must be http, https or tcp`);
  const allowed = protocol === 'tcp' ? ['protocol', 'host', 'port'] : protocol === 'https' ? ['protocol', 'url', 'tls'] : ['protocol', 'url'];
  if (Object.keys(value).some(k => !allowed.includes(k))) throw new Blocked(`challenge ${id}: target for ${protocol} only accepts ${allowed.join(', ')}`);
  if (protocol === 'tcp') {
    if (typeof value.host !== 'string' || !value.host || !Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65535) {
      throw new Blocked(`challenge ${id}: tcp target needs host and port`);
    }
    return { protocol, host: value.host, port: value.port as number };
  }
  if (typeof value.url !== 'string') throw new Blocked(`challenge ${id}: ${protocol} target needs url`);
  let url: URL;
  try { url = new URL(value.url); } catch { throw new Blocked(`challenge ${id}: target.url is not a valid URL`); }
  if (url.protocol !== `${protocol}:` || !url.hostname) throw new Blocked(`challenge ${id}: target.url does not match protocol ${protocol}`);
  let tls: 'strict' | 'insecure' | undefined;
  if (value.tls !== undefined) {
    if (value.tls !== 'strict' && value.tls !== 'insecure') throw new Blocked(`challenge ${id}: target.tls must be strict or insecure`);
    tls = value.tls;
  }
  return { protocol, url: value.url, host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port ? Number(url.port) : protocol === 'https' ? 443 : 80, ...(tls ? { tls } : {}) };
}

/** 清單中一筆可定位的題目；欄位尚未解析。 */
export interface ChallengeEntry { readonly index: number; readonly id: string; readonly raw: Readonly<Record<string, unknown>> }
export interface ChallengeIndex { readonly path: string; readonly reachabilityTimeoutMs: number; readonly entries: readonly ChallengeEntry[] }

/** 只驗證清單結構與唯一合法 id；其他欄位留到該題自己準備時才解析，一題寫錯不影響定位其他題。 */
export async function loadChallengeIndex(path: string): Promise<ChallengeIndex> {
  if (!existsSync(path)) throw new Blocked(`challenge list does not exist: ${path}`);
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path, 'utf8')); } catch { throw new Blocked(`challenge list is not valid JSON: ${path}`); }
  if (!isObject(raw) || Object.keys(raw).some(k => k !== 'reachabilityTimeoutMs' && k !== 'challenges')) {
    throw new Blocked('challenge list must be an object with only reachabilityTimeoutMs and challenges');
  }
  const timeout = raw.reachabilityTimeoutMs ?? DEFAULT_REACHABILITY_TIMEOUT_MS;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) throw new Blocked('reachabilityTimeoutMs must be a positive number');
  if (!Array.isArray(raw.challenges) || raw.challenges.length === 0) throw new Blocked('challenge list is empty');
  const ids = new Set<string>();
  const entries = raw.challenges.map((entry: unknown, index): ChallengeEntry => {
    if (!isObject(entry)) throw new Blocked('challenge entry must be an object');
    const id = entry.id;
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || id.startsWith('.')) throw new Blocked(`invalid challenge id: ${String(id)}`);
    if (ids.has(id)) throw new Blocked(`duplicate challenge id: ${id}`);
    ids.add(id);
    return { index, id, raw: entry };
  });
  return { path: resolve(path), reachabilityTimeoutMs: timeout, entries };
}

/** 主目標在前；不合法時拋出與完整解析相同的拒絕。批次在任何子題工作前用它做 origin 規劃。 */
export function parseEntryTargets(entry: ChallengeEntry): ChallengeTarget[] {
  const { id, raw } = entry;
  const primary = raw.target === undefined ? undefined : parseTarget(id, raw.target);
  if (raw.extraTargets === undefined) return primary ? [primary] : [];
  if (!primary) throw new Blocked(`challenge ${id}: extraTargets requires a primary target`);
  if (!Array.isArray(raw.extraTargets) || raw.extraTargets.length === 0 || raw.extraTargets.length > MAX_EXTRA_TARGETS) {
    throw new Blocked(`challenge ${id}: extraTargets must be a non-empty array of at most ${MAX_EXTRA_TARGETS} targets`);
  }
  const seenTargets = new Set([targetIdentity(primary)]);
  return [primary, ...raw.extraTargets.map(item => {
    const parsed = parseTarget(id, item);
    const key = targetIdentity(parsed);
    if (seenTargets.has(key)) throw new Blocked(`challenge ${id}: duplicate target ${key}`);
    seenTargets.add(key);
    return parsed;
  })];
}

/** 純解析單筆題目（不碰檔案系統）；相對路徑以清單所在目錄 `baseDir` 解析。 */
export function parseChallengeEntry(entry: ChallengeEntry, baseDir: string): Challenge {
  const { id, raw } = entry;
  const unknown = Object.keys(raw).filter(k => !FIELDS.has(k));
  if (unknown.length) throw new Blocked(`challenge has unknown fields: ${unknown.join(', ')}`);
  if (raw.title !== undefined && typeof raw.title !== 'string') throw new Blocked(`challenge ${id}: title must be a string`);
  const challenge: Challenge = { id, ...(raw.title !== undefined ? { title: raw.title } : {}), materials: [] };
  if (raw.statement !== undefined && raw.statementFile !== undefined) throw new Blocked(`challenge ${id}: statement and statementFile are mutually exclusive`);
  if (raw.statement !== undefined) {
    if (typeof raw.statement !== 'string' || !raw.statement.trim()) throw new Blocked(`challenge ${id}: statement must be a non-empty string`);
    challenge.statement = { text: raw.statement };
  }
  if (raw.statementFile !== undefined) {
    if (typeof raw.statementFile !== 'string' || !raw.statementFile) throw new Blocked(`challenge ${id}: statementFile must be a path`);
    challenge.statement = { file: resolve(baseDir, raw.statementFile) };
  }
  if (raw.materials !== undefined) {
    if (!Array.isArray(raw.materials) || raw.materials.some(m => typeof m !== 'string' || !m)) throw new Blocked(`challenge ${id}: materials must be a list of paths`);
    challenge.materials = (raw.materials as string[]).map(m => resolve(baseDir, m));
  }
  const [target, ...extraTargets] = parseEntryTargets(entry);
  if (target) challenge.target = target;
  if (extraTargets.length) challenge.extraTargets = extraTargets;
  if (!challenge.statement && challenge.materials.length === 0 && !challenge.target) {
    throw new Blocked(`challenge ${id}: needs at least one of statement, materials, target`);
  }
  return challenge;
}

/** 題面檔與材料必須存在且是一般檔案（不接受符號連結）。 */
export async function validateChallengeFiles(challenge: Challenge): Promise<void> {
  if (challenge.statement?.file) await requireRegularFile(challenge.statement.file, `challenge ${challenge.id}: statement file`);
  for (const file of challenge.materials) await requireRegularFile(file, `challenge ${challenge.id}: material`);
}

/** 全清單嚴格驗證（預取 CLI 用）：任何一題不合法就整份拒絕。 */
export async function loadChallengeList(path: string): Promise<ChallengeList> {
  const index = await loadChallengeIndex(path), base = dirname(index.path);
  const challenges: Challenge[] = [];
  for (const entry of index.entries) {
    const challenge = parseChallengeEntry(entry, base);
    await validateChallengeFiles(challenge);
    challenges.push(challenge);
  }
  return { path: index.path, reachabilityTimeoutMs: index.reachabilityTimeoutMs, challenges };
}
