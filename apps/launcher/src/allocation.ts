/**
 * 每個 Run 的私有限額：批次只依清單順序、題數、有效並發與原授權，在任何子題工作開始前算定；單題沿用原上限。
 * 純函式，不做 I/O。任何無法滿足原授權的組合都整批拒絕：不四捨五入、不保底一份、不按完成順序再分配。
 * 後續被拒絕、取消或提早完成的題目仍占原分配位置。
 */
import { Blocked } from './blocked.js';
import { HTTP_IN_FLIGHT } from './budget.js';
import { ACTIVE_LIMITS, MAX_CONCURRENT_CONNECTIONS, TOTAL_LIMITS, type CallbackRunLimits } from './callback/types.js';
import { CRATE_LIMITS } from './crate-prefetch.js';
import { SCAN_TEXT_LIMIT } from './dep-prefetch/archive.js';
import { DEP_CAPS } from './dep-prefetch/types.js';
import type { Budget, CallbackDeploymentConfig } from './profile.js';

export const CONSUMABLE_FIELDS = ['maxSteps', 'maxObservableTokens', 'maxToolJobs', 'maxHttpHops'] as const;
export type ConsumableAllocation = Readonly<Pick<Budget, (typeof CONSUMABLE_FIELDS)[number]>>;

/** 本題預取的累積上限；單件上限（單檔大小、重試次數等）不分配。 */
export interface PrefetchRunLimits {
  readonly lockfiles: number;
  readonly lockfileTotal: number;
  readonly crates: number;
  readonly crateTotalBytes: number;
  readonly pomFiles: number;
  readonly textFiles: number;
  readonly textTotalBytes: number;
  readonly mavenArtifacts: number;
  readonly mavenTotalBytes: number;
  readonly runtimeUrls: number;
  readonly runtimeTotalBytes: number;
}

/** 單一 origin 的靜態名額；`initialTokens` 讓跨波的同一名額不能重領整個突發量。 */
export interface OriginAllocation {
  readonly burst: number;
  readonly ratePerSecond: number;
  readonly initialTokens: number;
}

export interface AllocatedRunLimits {
  readonly budget: Readonly<Budget>;
  /** 本題在途模型請求上限；省略就不排隊。 */
  readonly modelSlots?: number;
  readonly pacedRun: number;
  readonly callback?: CallbackRunLimits;
  readonly prefetch: PrefetchRunLimits;
  /** 空表示不分配，沿用 `budget` 的速率與突發。 */
  readonly origins: ReadonlyMap<string, OriginAllocation>;
}

export interface RunPlan {
  readonly index: number;
  readonly challengeId: string;
  readonly runId: string;
  readonly wave: number;
  readonly slot: number;
  readonly limits: AllocatedRunLimits;
}

export interface BatchPlan {
  readonly batchId: string;
  readonly effectiveConcurrency: number;
  readonly waves: number;
  readonly wallClockMs: number;
  readonly perRunWallClockMs: number;
  readonly runs: readonly RunPlan[];
}

/** Node 計時器可表示的最長延遲。 */
export const MAX_TIMER_MS = 2_147_483_647;
/** 再短就連最小的驗證保留時間都容納不下。 */
const MIN_RUN_WINDOW_MS = 1000;

/** 把 `total` 均分成 `count` 份的第 `index` 份；餘數給排序較前的項目，各份總和恆等於 `total`。 */
export function share(total: number, count: number, index: number): number {
  return Math.floor(total / count) + Number(index < total % count);
}

/** 既有的在途模型上限：明確設定，或啟用分支時預設容得下一題的 lead、全部分支與 verifier；否則不排隊。 */
export function effectiveModelSlots(budget: Budget): number | undefined {
  return budget.maxConcurrentModelRequests ?? (budget.solverMaxBranches > 0 ? Math.min(16, budget.solverMaxBranches + 2) : undefined);
}

export function fullPrefetchLimits(): PrefetchRunLimits {
  return {
    lockfiles: CRATE_LIMITS.lockfiles, lockfileTotal: CRATE_LIMITS.lockfileTotal, crates: CRATE_LIMITS.crates, crateTotalBytes: CRATE_LIMITS.totalBytes,
    pomFiles: DEP_CAPS.pomFiles, textFiles: SCAN_TEXT_LIMIT.files, textTotalBytes: SCAN_TEXT_LIMIT.totalBytes,
    mavenArtifacts: DEP_CAPS.mavenArtifacts, mavenTotalBytes: DEP_CAPS.mavenTotalBytes, runtimeUrls: DEP_CAPS.runtimeUrls, runtimeTotalBytes: DEP_CAPS.runtimeTotalBytes
  };
}

/** 單題入口的限額：原上限，不分配。`budget.wallClockMs` 是本次有效時間。 */
export function singleRunLimits(budget: Budget): AllocatedRunLimits {
  const modelSlots = effectiveModelSlots(budget);
  return { budget, ...(modelSlots !== undefined ? { modelSlots } : {}), pacedRun: HTTP_IN_FLIGHT.pacedRun, prefetch: fullPrefetchLimits(), origins: new Map() };
}

export interface BatchPlanInput {
  readonly batchId: string;
  /** 清單順序。`origins` 是本題合法 HTTP(S) 目標的 origin；目標解析失敗的題目給空陣列，N 與其他份額照算。 */
  readonly challenges: ReadonlyArray<{ readonly id: string; readonly origins: readonly string[] }>;
  /** 原授權（套用預設值後的 `profile.budget`），不是覆寫後的值。 */
  readonly budget: Budget;
  readonly concurrency?: number;
  readonly deadlineMs?: number;
  readonly allocations?: Readonly<Record<string, ConsumableAllocation>>;
  readonly callback?: CallbackDeploymentConfig;
  readonly runId: (index: number) => string;
}

const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function consumables(input: BatchPlanInput): ConsumableAllocation[] {
  const { budget, allocations, challenges } = input, count = challenges.length;
  if (allocations === undefined) {
    for (const field of CONSUMABLE_FIELDS) if (budget[field] < count) throw new Blocked(`budget.${field} is smaller than challenge count`);
    return challenges.map((_, i) => ({
      maxSteps: share(budget.maxSteps, count, i), maxObservableTokens: share(budget.maxObservableTokens, count, i),
      maxToolJobs: share(budget.maxToolJobs, count, i), maxHttpHops: share(budget.maxHttpHops, count, i)
    }));
  }
  // 只認自有屬性，繼承來的鍵不能讓某題取得配額。
  if (!allocations || typeof allocations !== 'object' || Object.keys(allocations).length !== count || !challenges.every(c => Object.hasOwn(allocations, c.id))) {
    throw new Blocked('allocations must cover every challenge exactly once');
  }
  const out = challenges.map(({ id }) => {
    const entry: unknown = allocations[id];
    const valid = !!entry && typeof entry === 'object' && Object.keys(entry).length === CONSUMABLE_FIELDS.length &&
      CONSUMABLE_FIELDS.every(field => Object.hasOwn(entry, field) && positiveInteger((entry as ConsumableAllocation)[field]));
    if (!valid) throw new Blocked(`allocation for ${id} must set exactly ${CONSUMABLE_FIELDS.join(', ')} as positive integers`);
    const { maxSteps, maxObservableTokens, maxToolJobs, maxHttpHops } = entry as ConsumableAllocation;
    return { maxSteps, maxObservableTokens, maxToolJobs, maxHttpHops };
  });
  for (const field of CONSUMABLE_FIELDS) {
    // 逐項扣減剩餘額度，避免多個安全整數相加後超出安全整數範圍。
    let remaining = budget[field];
    for (const entry of out) {
      if (entry[field] > remaining) throw new Blocked(`allocations exceed budget.${field}`);
      remaining -= entry[field];
    }
  }
  return out;
}

/** 正 double 的尾數與指數：`value === mantissa * 2 ** exponent`。 */
function exact(value: number): [mantissa: bigint, exponent: number] {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0), exponent = Number((bits >> 52n) & 0x7ffn), fraction = bits & 0xfffffffffffffn;
  return exponent ? [fraction | (1n << 52n), exponent - 1075] : [fraction, -1074];
}

/** 原速率均分成 `parts` 份。以精確有理數比較，保證各份總和不大於原值（浮點乘積會把超出的一個 ulp 捨掉）。 */
function splitRate(rate: number, parts: number): number {
  let split = rate / parts;
  const [mantissa, exponent] = exact(split), [total, scale] = exact(rate), low = Math.min(exponent, scale);
  if ((mantissa * BigInt(parts)) << BigInt(exponent - low) > total << BigInt(scale - low)) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, split);
    view.setBigUint64(0, view.getBigUint64(0) - 1n);
    split = view.getFloat64(0);
  }
  if (!Number.isFinite(split) || !(split > 0)) throw new Blocked('budget.httpRatePerSecond cannot be divided across challenges sharing an origin');
  return split;
}

/**
 * 每個 origin 依「任一固定波次內共用它的最多題數」切成固定名額，波內依清單順序取號。
 * 名額第一次被使用時拿到整份突發量，之後的波次從 0 起算，避免波次邊界重複取得完整突發量。
 */
function originShares(budget: Budget, waves: ReadonlyArray<ReadonlyArray<readonly string[]>>): Array<Map<string, OriginAllocation>> {
  const peak = new Map<string, number>();
  for (const wave of waves) {
    const users = new Map<string, number>();
    for (const origins of wave) for (const origin of new Set(origins)) users.set(origin, (users.get(origin) ?? 0) + 1);
    for (const [origin, count] of users) peak.set(origin, Math.max(peak.get(origin) ?? 0, count));
  }
  const rates = new Map<string, number>();
  for (const [origin, parts] of peak) {
    if (budget.httpBurst < parts) throw new Blocked('budget.httpBurst is smaller than the concurrent challenges sharing an origin; reduce --concurrency');
    rates.set(origin, splitRate(budget.httpRatePerSecond, parts));
  }
  const used = new Map<string, Set<number>>();
  return waves.flatMap(wave => {
    const next = new Map<string, number>();
    return wave.map(origins => new Map(Array.from(new Set(origins), origin => {
      const index = next.get(origin) ?? 0, taken = used.get(origin) ?? new Set<number>();
      next.set(origin, index + 1);
      const burst = share(budget.httpBurst, peak.get(origin)!, index), initialTokens = taken.has(index) ? 0 : burst;
      used.set(origin, taken.add(index));
      return [origin, { burst, ratePerSecond: rates.get(origin)!, initialTokens }] as const;
    })));
  });
}

/** callback 額度按全部 N 題切分（不按並發），前一波回收未知時不會把它的名額再發給別題。 */
function callbackShares(callback: CallbackDeploymentConfig | undefined, count: number, concurrency: number): CallbackRunLimits[] | undefined {
  if (callback?.policy !== 'allowed') return undefined;
  const limits = Array.from({ length: count }, (_, i) => ({
    active: Math.min(ACTIVE_LIMITS.challenge, share(ACTIVE_LIMITS.run, count, i)),
    created: Math.min(TOTAL_LIMITS.challenge, share(TOTAL_LIMITS.run, count, i)),
    connections: share(MAX_CONCURRENT_CONNECTIONS, count, i)
  }));
  if (limits.some(l => !l.active || !l.created || !l.connections)) throw new Blocked('callback capacity cannot provide a positive allocation to every challenge');
  if (callback.backend === 'local-listener' && concurrency > 1 && (callback.httpPort || callback.tcpPort)) throw new Blocked('concurrent local callbacks require dynamic ports');
  return limits;
}

function prefetchShare(count: number, index: number): PrefetchRunLimits {
  const full = fullPrefetchLimits();
  return {
    lockfiles: share(full.lockfiles, count, index), lockfileTotal: share(full.lockfileTotal, count, index),
    crates: share(full.crates, count, index), crateTotalBytes: share(full.crateTotalBytes, count, index),
    pomFiles: share(full.pomFiles, count, index), textFiles: share(full.textFiles, count, index), textTotalBytes: share(full.textTotalBytes, count, index),
    mavenArtifacts: share(full.mavenArtifacts, count, index), mavenTotalBytes: share(full.mavenTotalBytes, count, index),
    runtimeUrls: share(full.runtimeUrls, count, index), runtimeTotalBytes: share(full.runtimeTotalBytes, count, index)
  };
}

export function planBatch(input: BatchPlanInput): BatchPlan {
  const { budget, challenges } = input, count = challenges.length;
  if (!count) throw new Blocked('challenge list is empty');
  if (input.concurrency !== undefined && !positiveInteger(input.concurrency)) throw new Blocked('concurrency must be a positive integer');
  const concurrency = Math.min(count, input.concurrency ?? count), waves = Math.ceil(count / concurrency);

  const wallClockMs = input.deadlineMs ?? budget.wallClockMs;
  if (!positiveInteger(wallClockMs)) throw new Blocked('batch deadline must be a positive integer of milliseconds');
  if (wallClockMs > MAX_TIMER_MS) throw new Blocked(`batch deadline must not exceed ${MAX_TIMER_MS} ms`);
  if (wallClockMs > budget.wallClockMs) throw new Blocked('batch deadline must not exceed budget.wallClockMs');
  const perRunWallClockMs = Math.floor(wallClockMs / waves);
  if (perRunWallClockMs < MIN_RUN_WINDOW_MS) throw new Blocked(`batch window per wave is shorter than ${MIN_RUN_WINDOW_MS} ms; raise the deadline or --concurrency`);

  const amounts = consumables(input);
  const modelSlots = effectiveModelSlots(budget);
  if (modelSlots !== undefined && modelSlots < concurrency) throw new Blocked('effective model request limit is smaller than concurrency; reduce --concurrency');
  if (budget.allowHttpBodyPacing && concurrency > HTTP_IN_FLIGHT.pacedRun) throw new Blocked(`http body pacing allows at most ${HTTP_IN_FLIGHT.pacedRun} concurrent challenges; reduce --concurrency`);
  const callbacks = callbackShares(input.callback, count, concurrency);
  const origins = originShares(budget, Array.from({ length: waves }, (_, wave) => challenges.slice(wave * concurrency, (wave + 1) * concurrency).map(c => c.origins)));

  const runs = challenges.map((challenge, index): RunPlan => {
    const wave = Math.floor(index / concurrency), slot = index % concurrency;
    const slots = modelSlots === undefined ? undefined : share(modelSlots, concurrency, slot);
    return {
      index, challengeId: challenge.id, runId: input.runId(index), wave, slot,
      limits: {
        // 推導出的模型上限也要寫回分配值，子 run 不能再從分支數推回整批的原值。
        budget: { ...budget, ...amounts[index]!, wallClockMs: perRunWallClockMs, ...(slots !== undefined ? { maxConcurrentModelRequests: slots } : {}) },
        ...(slots !== undefined ? { modelSlots: slots } : {}),
        // 未啟用節奏寫入時保留原值，拒絕仍由 HTTP adapter 依原規則給出。
        pacedRun: budget.allowHttpBodyPacing ? share(HTTP_IN_FLIGHT.pacedRun, concurrency, slot) : HTTP_IN_FLIGHT.pacedRun,
        ...(callbacks ? { callback: callbacks[index]! } : {}),
        prefetch: prefetchShare(count, index),
        origins: origins[index]!
      }
    };
  });
  return { batchId: input.batchId, effectiveConcurrency: concurrency, waves, wallClockMs, perRunWallClockMs, runs };
}
