/** 整個 run 共用的硬上限：模型呼叫、可觀測 token、工具 job 與對目標的 HTTP hop。只做計數與准入，不含策略。 */
import type { Budget as Limits } from './profile.js';

export interface TokenUsage { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number }

export class BudgetExceeded extends Error {
  constructor(readonly limit: 'maxSteps' | 'maxObservableTokens' | 'maxToolJobs') { super(`budget_exceeded ${limit}`); }
}

/** 同時在途的目標請求：每題總數；分段寫入（刻意拖長的連線）另有每題與整個 run 的上限。 */
const HTTP_IN_FLIGHT = { challenge: 8, pacedChallenge: 1, pacedRun: 2 };
export const VERIFY_RESERVE_MIN_SECONDS = 60;
export const VERIFY_RESERVE_RATIO = 0.05;
export const VERIFY_RESERVE_MAX_RATIO = 0.25;

export class RunBudget {
  modelCalls = 0;
  jobs = 0;
  hops = 0;
  /** input + output；快取讀寫不計。 */
  tokens = 0;
  /** 供應商沒回報用量的次數；大於 0 時 `tokens` 只是下界。 */
  usageUnavailable = 0;
  #reserved = 0;
  readonly #httpInFlight = new Set<{ challenge: string; paced: boolean }>();
  readonly #buckets = new Map<string, { tokens: number; at: number }>();

  constructor(readonly limits: Limits, readonly deadline: number, private readonly now: () => number = Date.now) {}

  /** 准入一次模型請求（重試也算一次），回傳輸出上限。並行會話的在途輸出先預留，避免一起衝過上限。 */
  admitModelCall(wanted: number): number {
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

  admitJob(): void {
    if (this.jobs >= this.limits.maxToolJobs) throw new BudgetExceeded('maxToolJobs');
    this.jobs++;
  }

  /** 每個目標來源一個 token bucket；回傳拒絕代碼，或取消這次預留的函式。 */
  admitHop(origin: string): string | (() => void) {
    if (this.hops >= this.limits.maxHttpHops) return 'http run total';
    const { httpBurst, httpRatePerSecond } = this.limits, at = this.now();
    const bucket = this.#buckets.get(origin) ?? { tokens: httpBurst, at };
    bucket.tokens = Math.min(httpBurst, bucket.tokens + Math.max(0, at - bucket.at) / 1000 * httpRatePerSecond);
    bucket.at = at;
    this.#buckets.set(origin, bucket);
    if (bucket.tokens < 1) return 'http rate';
    bucket.tokens--; this.hops++;
    return () => { bucket.tokens++; this.hops--; };
  }

  /** 佔用一個在途名額；回傳拒絕代碼，或釋放名額的函式。 */
  admitHttp(challenge: string, paced: boolean): string | (() => void) {
    const active = [...this.#httpInFlight], own = active.filter(r => r.challenge === challenge);
    if (own.length >= HTTP_IN_FLIGHT.challenge) return 'http limit';
    if (paced && (own.filter(r => r.paced).length >= HTTP_IN_FLIGHT.pacedChallenge || active.filter(r => r.paced).length >= HTTP_IN_FLIGHT.pacedRun)) return 'http body pacing concurrency';
    const slot = { challenge, paced };
    this.#httpInFlight.add(slot);
    return () => { this.#httpInFlight.delete(slot); };
  }

  remaining() {
    return {
      modelCalls: Math.max(0, this.limits.maxSteps - this.modelCalls), tokens: Math.max(0, this.limits.maxObservableTokens - this.tokens),
      jobs: Math.max(0, this.limits.maxToolJobs - this.jobs), seconds: Math.max(0, Math.round((this.deadline - this.now()) / 1000))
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

  snapshot() {
    return {
      modelCalls: this.modelCalls, observableTokens: this.tokens, observableTokensIsLowerBound: this.usageUnavailable > 0,
      usageUnavailable: this.usageUnavailable, jobs: this.jobs, httpHops: this.hops
    };
  }
}
