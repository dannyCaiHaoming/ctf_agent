/**
 * 整個 run 共用的上限。模型呼叫、工具 job 與對目標的 HTTP hop 是准入硬上限；可觀測 token 是軟上限：准入只預留輸出上限，
 * input（不含快取讀寫）結算時才計入，超限後拒絕後續准入，超額上界是當時在途請求的未快取 input 總和（供應商沒回報用量時
 * `tokens` 只是下界，實際超額可能更高）。只做計數與准入，不含策略。
 * 分支沒有子配額（`BranchBudget` 只看自己的時間與回報狀態），所有准入都委派給 `RunBudget` 記帳。
 */
import type { OriginAllocation } from './allocation.js';
import type { Budget as Limits } from './profile.js';

export interface TokenUsage { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number }

export type BudgetLimit = 'maxSteps' | 'maxObservableTokens' | 'maxToolJobs';

export class BudgetExceeded extends Error {
  constructor(readonly limit: BudgetLimit) { super(`budget_exceeded ${limit}`); }
}

/** 分支已過收尾時間，只拒絕新的 job（回報與模型呼叫照常）；不是 run 的停止原因，所以刻意不繼承 `BudgetExceeded`。 */
export class BranchBudgetExceeded extends Error {
  constructor(readonly limit: 'deadline') { super(`branch_budget_exceeded ${limit}`); }
}

/** 分支回報登記後拒絕新的模型與工具准入。訊息避開 Pi 判為暫時性錯誤的字樣（`timeout`、`terminated` 等）。 */
export class BranchClosed extends Error { constructor() { super('branch_closed'); } }

/**
 * run 的硬截止已到。刻意不繼承 `BudgetExceeded`／`BranchBudgetExceeded`：停止原因是 `deadline`，不是配額用盡，
 * 也不能被當成分支收尾拒單。訊息避開 Pi 判為暫時性錯誤的字樣。
 */
export class DeadlineExceeded extends Error { constructor() { super('run_deadline_exceeded'); } }

export interface BudgetRemaining { modelCalls: number; tokens: number; jobs: number; seconds: number; httpHops: number }
export interface BudgetSnapshot { modelCalls: number; observableTokens: number; observableTokensIsLowerBound: boolean; usageUnavailable: number; jobs: number; httpHops: number }

/** 會話、工具與模型出口看到的預算介面；`RunBudget` 與 `BranchBudget` 都實作它。 */
export interface BudgetPort {
  readonly limits: Limits;
  readonly deadline: number;
  /** 只有分支有：工具 job 的執行時限夾到這裡，之後只剩回報。 */
  readonly softDeadline?: number;
  remaining(): BudgetRemaining;
  admitModelCall(wanted: number): number;
  settleModelCall(cap: number, usage: TokenUsage | undefined): void;
  /** 撤銷一次已准入、但 host 能證明沒有進入實際 `fetch` 的呼叫。每次預留只能終結一次，與 `settleModelCall` 互斥。 */
  cancelUnsentModelCall(cap: number): void;
  /** run 硬截止的同步檢查：第一次發現已到期時先通知停止，再拋 `DeadlineExceeded`。分支委派給父 run。 */
  assertWithinDeadline(): void;
  checkJobAvailable(): void;
  admitJob(): void;
  admitHop(origin: string): string | (() => void);
  /** `branch` 只由分支預算傳入：分支在途的目標請求另有上限。 */
  admitHttp(challenge: string, paced: boolean, branch?: boolean): string | (() => void);
  verifyReserveSeconds(): number;
  verifyTimeRefusal(): { leftSeconds: number; requiredSeconds: number } | undefined;
  runningLow(): boolean;
  pastHalfway(): boolean;
  snapshot(): BudgetSnapshot;
  /** 只有分支有「已回報、不再准入」的狀態。 */
  assertOpen?(): void;
}

/** 分支批次最後保留給回報的時間：批次時長兩成（5–20 秒），短批次不超過一半。 */
export function branchReportReserveMs(batchMs: number): number {
  return Math.min(20_000, Math.max(5_000, Math.floor(batchMs * 0.2)), Math.floor(batchMs / 2));
}

/**
 * 同時在途的目標請求：每題總數，其中分支最多占 `branch`（其餘留給 lead）；
 * 分段寫入（刻意拖長的連線）另有每題與整個 run 的上限。
 */
export const HTTP_IN_FLIGHT = { challenge: 8, branch: 6, pacedChallenge: 1, pacedRun: 2 };
/**
 * 批次子 run 的額外限制；單題省略全部欄位，行為與原本一致。
 * `windowStart` 與 `now`、`deadline` 同一時間原點，bucket 一律以它為初始計時點，延遲建立或延遲啟動不多拿也不少拿補充量。
 */
export interface RunBudgetOptions {
  readonly origins?: ReadonlyMap<string, OriginAllocation>;
  readonly windowStart?: number;
  readonly pacedRun?: number;
}
export const VERIFY_RESERVE_MIN_SECONDS = 60;
export const VERIFY_RESERVE_RATIO = 0.05;
export const VERIFY_RESERVE_MAX_RATIO = 0.25;

export class RunBudget implements BudgetPort {
  modelCalls = 0;
  jobs = 0;
  hops = 0;
  /** input + output；快取讀寫不計。 */
  tokens = 0;
  /** 供應商沒回報用量的次數；大於 0 時 `tokens` 只是下界。 */
  usageUnavailable = 0;
  #reserved = 0;
  readonly #httpInFlight = new Set<{ challenge: string; paced: boolean; branch: boolean }>();
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  #onDeadline: (() => void) | undefined;

  constructor(readonly limits: Limits, readonly deadline: number, private readonly now: () => number = Date.now, private readonly options: RunBudgetOptions = {}) {}

  /** run 執行器接上本題的停止入口；任何准入點第一次看到已截止時，先經它停止再拒單。停止入口本身必須冪等。 */
  onDeadline(stop: () => void): void { this.#onDeadline = stop; }

  /** 到期即為 true；同時通知停止入口（在回傳之前），所以拒單之前停止原因已經記下。 */
  #expired(): boolean {
    if (this.now() < this.deadline) return false;
    this.#onDeadline?.();
    return true;
  }

  assertWithinDeadline(): void {
    if (this.#expired()) throw new DeadlineExceeded();
  }

  /** 准入一次模型請求（重試也算一次），回傳輸出上限。並行會話的在途輸出先預留，避免一起衝過上限。 */
  admitModelCall(wanted: number): number {
    this.assertWithinDeadline();
    if (this.modelCalls >= this.limits.maxSteps) throw new BudgetExceeded('maxSteps');
    const room = this.limits.maxObservableTokens - this.tokens - this.#reserved;
    if (room <= 0) throw new BudgetExceeded('maxObservableTokens');
    this.modelCalls++;
    const cap = Math.min(wanted, room);
    this.#reserved += cap;
    return cap;
  }

  settleModelCall(cap: number, usage: TokenUsage | undefined): void {
    this.#reserved -= cap;
    if (usage) this.tokens += usage.input + usage.output;
    else this.usageUnavailable++;
  }

  cancelUnsentModelCall(cap: number): void {
    this.#reserved -= cap;
    this.modelCalls--;
  }

  checkJobAvailable(): void {
    this.assertWithinDeadline();
    if (this.jobs >= this.limits.maxToolJobs) throw new BudgetExceeded('maxToolJobs');
  }

  admitJob(): void {
    this.checkJobAvailable();
    this.jobs++;
  }

  /** 每個目標來源一個 token bucket；回傳拒絕代碼，或取消這次預留的函式。 */
  admitHop(origin: string): string | (() => void) {
    // 截止先於任何計數與 token 變動，拒絕時不增加 hop、不消耗 token。
    if (this.#expired()) return 'deadline';
    if (this.hops >= this.limits.maxHttpHops) return 'http run total';
    const share = this.options.origins?.get(origin);
    const burst = share?.burst ?? this.limits.httpBurst, rate = share?.ratePerSecond ?? this.limits.httpRatePerSecond, at = this.now();
    const bucket = this.#buckets.get(origin) ?? { tokens: share?.initialTokens ?? burst, at: share ? this.options.windowStart ?? at : at };
    const elapsedMs = at - bucket.at;
    // 時間回退（或讀數不是有限值）時不補充，也不把基準往回移；否則同一段時間會被算兩次。
    if (elapsedMs > 0) {
      const refilled = bucket.tokens + elapsedMs / 1000 * rate;
      bucket.tokens = Number.isFinite(refilled) ? Math.min(burst, refilled) : bucket.tokens;
      bucket.at = at;
    }
    this.#buckets.set(origin, bucket);
    if (!(bucket.tokens >= 1)) return 'http rate';
    bucket.tokens--; this.hops++;
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      bucket.tokens = Math.min(burst, bucket.tokens + 1); this.hops--;
    };
  }

  /** 佔用一個在途名額；回傳拒絕代碼，或釋放名額的函式。 */
  admitHttp(challenge: string, paced: boolean, branch = false): string | (() => void) {
    if (this.#expired()) return 'deadline';
    const active = [...this.#httpInFlight], own = active.filter(r => r.challenge === challenge);
    if (own.length >= HTTP_IN_FLIGHT.challenge) return 'http limit';
    if (branch && own.filter(r => r.branch).length >= HTTP_IN_FLIGHT.branch) return 'branch http limit';
    if (paced && (own.filter(r => r.paced).length >= HTTP_IN_FLIGHT.pacedChallenge || active.filter(r => r.paced).length >= (this.options.pacedRun ?? HTTP_IN_FLIGHT.pacedRun))) return 'http body pacing concurrency';
    const slot = { challenge, paced, branch };
    this.#httpInFlight.add(slot);
    return () => { this.#httpInFlight.delete(slot); };
  }

  remaining(): BudgetRemaining {
    return {
      modelCalls: Math.max(0, this.limits.maxSteps - this.modelCalls), tokens: Math.max(0, this.limits.maxObservableTokens - this.tokens),
      jobs: Math.max(0, this.limits.maxToolJobs - this.jobs), seconds: Math.max(0, Math.round((this.deadline - this.now()) / 1000)),
      httpHops: Math.max(0, this.limits.maxHttpHops - this.hops)
    };
  }

  /**
   * 獨立驗證至少要保留的秒數：max(60 秒, 牆鐘 5%)，但不超過牆鐘的 25%。
   * 30 分鐘批次是 90 秒、5 分鐘是 60 秒；短批次（例如測試的 60 秒）封頂到 15 秒，避免門檻本身鎖死驗證。
   */
  verifyReserveSeconds(): number {
    const wall = Math.max(1, this.limits.wallClockMs / 1000);
    return Math.min(Math.max(VERIFY_RESERVE_MIN_SECONDS, Math.ceil(wall * VERIFY_RESERVE_RATIO)), Math.max(1, Math.floor(wall * VERIFY_RESERVE_MAX_RATIO)));
  }

  /** 剩餘時間不足以啟動一次獨立驗證時回傳兩項秒數；足夠則 undefined。用毫秒比較，不因四捨五入放行。 */
  verifyTimeRefusal(): { leftSeconds: number; requiredSeconds: number } | undefined {
    const leftMs = Math.max(0, this.deadline - this.now()), requiredSeconds = this.verifyReserveSeconds();
    return leftMs < requiredSeconds * 1000 ? { leftSeconds: Math.floor(leftMs / 1000), requiredSeconds } : undefined;
  }

  /** 任一共用上限剩不到兩成。 */
  runningLow(): boolean {
    const left = this.remaining();
    return left.modelCalls <= this.limits.maxSteps * 0.2 || left.tokens <= this.limits.maxObservableTokens * 0.2 || left.seconds * 1000 <= this.limits.wallClockMs * 0.2;
  }

  /** 牆鐘或模型呼叫已用掉一半；只用於提醒配速，不改任何上限或停止條件。用毫秒比較，不因四捨五入提早。 */
  pastHalfway(): boolean {
    return this.now() >= this.deadline - this.limits.wallClockMs * 0.5 || this.modelCalls >= this.limits.maxSteps * 0.5;
  }

  snapshot(): BudgetSnapshot {
    return {
      modelCalls: this.modelCalls, observableTokens: this.tokens, observableTokensIsLowerBound: this.usageUnavailable > 0,
      usageUnavailable: this.usageUnavailable, jobs: this.jobs, httpHops: this.hops
    };
  }
}

/**
 * 一個分支的預算視角：只限時間（`deadline` 硬截止、`softDeadline` 之後不開新 job），沒有自己的呼叫、token、job 或 hop 配額；
 * 准入一律委派給 `RunBudget` 記帳（模型呼叫／token 超過共用上限會拋 `BudgetExceeded` 停止 run；job／hop 上限由工具層拒單），這裡只累計本分支用量。
 * 回報登記後 `close()` 拒絕一切准入。
 */
export class BranchBudget implements BudgetPort {
  modelCalls = 0;
  jobs = 0;
  hops = 0;
  tokens = 0;
  usageUnavailable = 0;
  readonly limits: Limits;
  #closed = false;

  constructor(private readonly parent: RunBudget, readonly deadline: number, readonly softDeadline: number, private readonly now: () => number = Date.now) {
    this.limits = parent.limits;
  }

  get closed(): boolean { return this.#closed; }
  close(): void { this.#closed = true; }
  assertOpen(): void { if (this.#closed) throw new BranchClosed(); }

  /** 收尾提醒門檻：只看時間。 */
  atSoftLimit(): boolean { return this.now() >= this.softDeadline; }

  admitModelCall(wanted: number): number {
    this.assertOpen();
    const cap = this.parent.admitModelCall(wanted);
    this.modelCalls++;
    return cap;
  }

  settleModelCall(cap: number, usage: TokenUsage | undefined): void {
    this.parent.settleModelCall(cap, usage);
    if (usage) this.tokens += usage.input + usage.output;
    else this.usageUnavailable++;
  }

  cancelUnsentModelCall(cap: number): void {
    this.parent.cancelUnsentModelCall(cap);
    this.modelCalls--;
  }

  /** 分支自己的截止只約束分支（收尾拒單）；這裡查的是整個 run 的硬截止。 */
  assertWithinDeadline(): void { this.parent.assertWithinDeadline(); }

  checkJobAvailable(): void {
    this.assertOpen();
    this.parent.assertWithinDeadline();
    // 最後這段時間只回報：已啟動的 job 時限本來就夾到這裡。
    if (this.now() >= this.softDeadline) throw new BranchBudgetExceeded('deadline');
    this.parent.checkJobAvailable();
  }

  admitJob(): void {
    this.checkJobAvailable();
    this.parent.admitJob();
    this.jobs++;
  }

  /** 拒絕以代碼回傳（HTTP adapter 會把例外記成網路錯誤）。 */
  admitHop(origin: string): string | (() => void) {
    if (this.#closed) return 'branch_closed';
    const undo = this.parent.admitHop(origin);
    if (typeof undo === 'string') return undo;
    this.hops++;
    let undone = false;
    return () => {
      if (undone) return;
      undone = true;
      undo(); this.hops--;
    };
  }

  admitHttp(challenge: string, paced: boolean): string | (() => void) {
    return this.#closed ? 'branch_closed' : this.parent.admitHttp(challenge, paced, true);
  }

  /** 共用剩餘量；秒數另以本分支硬截止為上限。 */
  remaining(): BudgetRemaining {
    const shared = this.parent.remaining();
    return { ...shared, seconds: Math.max(0, Math.min(shared.seconds, Math.round((this.deadline - this.now()) / 1000))) };
  }

  verifyReserveSeconds(): number { return this.parent.verifyReserveSeconds(); }
  verifyTimeRefusal() { return this.parent.verifyTimeRefusal(); }
  runningLow(): boolean { return this.parent.runningLow(); }
  pastHalfway(): boolean { return this.parent.pastHalfway(); }

  /** 本分支自己的用量。 */
  snapshot(): BudgetSnapshot {
    return {
      modelCalls: this.modelCalls, observableTokens: this.tokens, observableTokensIsLowerBound: this.usageUnavailable > 0,
      usageUnavailable: this.usageUnavailable, jobs: this.jobs, httpHops: this.hops
    };
  }
}
