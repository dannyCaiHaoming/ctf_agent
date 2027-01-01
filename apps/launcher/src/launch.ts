/**
 * Product Agent 的入口與唯一 CLI：單題直接求解，`--batch` 交給批次入口。
 *
 *   npx tsx apps/launcher/src/launch.ts --profile <profile.json> --tool-image <image> [--challenge <id>]
 *   npx tsx apps/launcher/src/launch.ts --profile <profile.json> --tool-image <image> --batch [--concurrency <n>]
 *
 * 求解生命週期在 `run.ts`；本模組只處理參數、訊號與退出碼。
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_TIMER_MS, singleRunLimits } from './allocation.js';
import { launchBatch, type BatchOptions } from './batch.js';
import { Blocked } from './blocked.js';
import type { CompletionJudge } from './completion-tools.js';
import { loadLocalEnv } from './local-env.js';
import { loadProfile, PreparationCancelled, prepare, type PreparedRun } from './prepare.js';
import { executeSingleRun } from './run.js';

export interface LaunchOptions {
  profile?: string; runsRoot?: string; runId?: string; product?: string; deadlineMs?: number;
  /** 清單有多題時指定其中一題；只接受完全相同的題目 id。 */
  challenge?: string;
  /** 跨 run 經驗檔；`isolated` 表示只放在本 run 內。 */
  experience?: string;
  /** job 在這個映像的無網路容器內執行；沒給時必須明確設定 `allowHostJobs`。 */
  toolImage?: string; allowHostJobs?: boolean;
  crateCache?: string; depCache?: string; allowFakeIpProxy?: boolean; depProxy?: string; depTimeoutMs?: number;
  /** 宿主環境 profile（mac-docker／windows-cage／linux-docker／windows-native）；省略時讀 CTF_HOST_ENV，預設 auto。 */
  hostEnv?: string;
  /** 宿主綁定的裁判；只能由程式傳入，設定檔與模型都不能指定。 */
  completionJudges?: Readonly<Record<string, CompletionJudge>>;
  /** 使用者主動停止。 */
  signal?: AbortSignal;
}
export type RunStatus = 'completed' | 'deadline_exceeded' | 'budget_exceeded' | 'cancelled' | 'failed';
export interface LaunchResult { code: 0 | 1; status: RunStatus; runDir?: string }

export async function launch(options: LaunchOptions): Promise<LaunchResult> {
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  const profile = await loadProfile(options.profile);
  const wallClockMs = options.deadlineMs ?? profile.budget.wallClockMs;
  if (!Number.isSafeInteger(wallClockMs) || wallClockMs <= 0) throw new Blocked('run deadline must be a positive integer of milliseconds');
  if (wallClockMs > MAX_TIMER_MS) throw new Blocked(`run deadline must not exceed ${MAX_TIMER_MS} ms`);
  const effective = { ...profile, budget: { ...profile.budget, wallClockMs } };

  let prepared: PreparedRun;
  try { prepared = await prepare(options, effective); }
  catch (error) {
    if (error instanceof PreparationCancelled) return { code: 1, status: 'cancelled', runDir: error.runDir };
    throw error;
  }
  const { completionJudges: judges, signal } = options, id = prepared.challenge.id;
  const judge = judges && Object.hasOwn(judges, id) ? judges[id] : undefined;
  // 準備不計入求解時間。
  const startMs = performance.now();
  const { code, status, runDir } = await executeSingleRun({
    prepared, profile: effective, limits: singleRunLimits(effective.budget), window: { startMs, deadlineMs: startMs + wallClockMs },
    ...(judge ? { judge } : {}), ...(signal ? { signal } : {})
  });
  return { code, status, ...(runDir ? { runDir } : {}) };
}

export type ParsedCli = { mode: 'single'; options: LaunchOptions } | { mode: 'batch'; options: BatchOptions };

const VALUE_FLAGS: Record<string, string> = {
  profile: 'profile', 'runs-root': 'runsRoot', 'run-id': 'runId', product: 'product', 'deadline-ms': 'deadlineMs', experience: 'experience', 'tool-image': 'toolImage',
  'crate-cache': 'crateCache', 'dep-cache': 'depCache', 'dep-proxy': 'depProxy', 'dep-timeout-ms': 'depTimeoutMs', 'host-env': 'hostEnv',
  challenge: 'challenge', 'batch-id': 'batchId', concurrency: 'concurrency'
};
const SWITCH_FLAGS: Record<string, string> = { 'allow-host-jobs': 'allowHostJobs', 'allow-fake-ip-proxy': 'allowFakeIpProxy', batch: 'batch' };
const NUMERIC = new Set(['deadlineMs', 'depTimeoutMs', 'concurrency']);

export function parseCliArgs(argv: readonly string[]): ParsedCli {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!, name = flag.startsWith('--') ? flag.slice(2) : '';
    const isSwitch = Object.hasOwn(SWITCH_FLAGS, name);
    const key = isSwitch ? SWITCH_FLAGS[name] : Object.hasOwn(VALUE_FLAGS, name) ? VALUE_FLAGS[name] : undefined;
    const value = !key ? undefined : isSwitch ? true : argv[++i];
    if (!key || value === undefined || Object.hasOwn(out, key)) throw new Blocked(`invalid argument ${flag}`);
    if (NUMERIC.has(key) && !(Number.isSafeInteger(Number(value)) && Number(value) > 0)) throw new Blocked(`invalid argument ${flag}: expected a positive integer`);
    out[key] = NUMERIC.has(key) ? Number(value) : value;
  }
  const { batch, ...options } = out;
  if (!batch) {
    if (options.batchId !== undefined || options.concurrency !== undefined) throw new Blocked('--batch-id and --concurrency require --batch');
    return { mode: 'single', options: options as LaunchOptions };
  }
  if (options.challenge !== undefined) throw new Blocked('--batch cannot be combined with --challenge');
  if (options.runId !== undefined) throw new Blocked('--batch does not accept --run-id; use --batch-id');
  if (options.experience !== undefined && options.experience !== 'isolated') throw new Blocked('batch experience must be isolated');
  return { mode: 'batch', options: options as BatchOptions };
}

/** 單題參數的解析入口；批次旗標在這裡拒絕，避免把批次參數交給 `launch()`。 */
export function parseLaunchArgs(argv: readonly string[]): LaunchOptions {
  const parsed = parseCliArgs(argv);
  if (parsed.mode !== 'single') throw new Blocked('invalid argument --batch');
  return parsed.options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController(), { signal } = controller;
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
  try {
    await loadLocalEnv();
    const parsed = parseCliArgs(process.argv.slice(2));
    const result = parsed.mode === 'batch' ? await launchBatch({ ...parsed.options, signal }) : await launch({ ...parsed.options, signal });
    console.log(JSON.stringify(result));
    process.exitCode = result.code;
  } catch (error) {
    // 只回顯本倉產生的設定拒絕；其他錯誤可能帶有未驗證的外部內容，只給固定分類。
    const blocked = error instanceof Blocked, code = (error as NodeJS.ErrnoException | undefined)?.code;
    const reason = blocked ? error.message
      : typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `launch failed: ${code}` : 'launch failed';
    console.error(JSON.stringify({ status: blocked ? 'blocked_configuration' : 'error', reason }));
    process.exitCode = blocked ? 2 : 1;
  }
}
