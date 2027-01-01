/**
 * run 執行期間的精簡進展：每隔一段時間向 stderr 寫一行給人看；stdout 保留給最終結果 JSON。
 * 一行只含 id、封閉列舉的狀態與計數。回報是 best-effort：取值或寫出失敗只停掉回報，不影響 run。
 *
 * 這些 stderr 行也是開發用 Pi/T3 進度通知（scripts/pi-task-progress.ts）在長 run 中的即時來源；
 * 保持每次獨立成行、不要在 launcher 端加成塊緩衝。求解器啟動指令若被 `| tail` 接走會失去即時性，
 * extension 會移除該尾管線；修改此格式或節奏時同步核對該檔。
 */
import type { Writable } from 'node:stream';
import type { Outcome } from './solve.js';

export const PROGRESS_INTERVAL_MS = 5 * 60 * 1000;

export type ChallengeProgressState = 'running' | Outcome | 'error';
export interface ChallengeProgress { id: string; state: ChallengeProgressState }
export interface ProgressSnapshot {
  runId: string; elapsedMs: number; remainingSeconds: number;
  modelCalls: number; maxSteps: number;
  observableTokens: number; maxObservableTokens: number; usageUnavailable: number;
  jobs: number; maxToolJobs: number;
  challenges: readonly ChallengeProgress[];
}
export type ProgressSink = Pick<Writable, 'write' | 'on' | 'off' | 'destroyed' | 'writable' | 'writableEnded'>;
export interface ProgressReporterOptions {
  snapshot: () => ProgressSnapshot; intervalMs?: number; sink?: ProgressSink;
  /** 格式化之後、寫出之前套用（遮蔽秘密）。 */
  sanitize?: (line: string) => string;
}
export interface ProgressReporter { stop(): void }

export function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60;
  const two = (n: number) => String(n).padStart(2, '0'), seconds = two(total % 60);
  return hours ? `${hours}h${two(minutes)}m${seconds}s` : `${minutes}m${seconds}s`;
}

export function formatProgressLine(s: ProgressSnapshot): string {
  const used = s.observableTokens, max = s.maxObservableTokens, missing = s.usageUnavailable;
  // 有呼叫沒回報用量時 `used` 只是下界；一筆都沒拿到時不能印成 0。
  const tokens = !missing ? `tokens=${used}/${max}`
    : used === 0 ? `tokens=unavailable(${missing})/${max}`
    : `tokens>=${used}/${max}(unavail=${missing})`;
  return `[progress] run=${s.runId} elapsed=${formatDuration(s.elapsedMs)} left=${formatDuration(s.remainingSeconds * 1000)}`
    + ` steps=${s.modelCalls}/${s.maxSteps} ${tokens} jobs=${s.jobs}/${s.maxToolJobs}`
    + ` challenges=${s.challenges.map(c => `${c.id}:${c.state}`).join(',')}`;
}

/** 同一個 sink 的回報器共用一個 `error` listener；並行的 run 不會讓 stderr 上的 listener 隨 run 數增加。 */
interface SinkSubscription { reporters: Set<() => void>; onError: (error: Error) => void }
const subscriptions = new WeakMap<ProgressSink, SinkSubscription>();

/** 加入 sink 的訂閱；回傳離開函式。最後一個回報器離開時才移除 listener。 */
function subscribe(sink: ProgressSink, onError: () => void): () => void {
  let subscription = subscriptions.get(sink);
  if (!subscription) {
    const reporters = new Set<() => void>();
    subscription = { reporters, onError: () => { for (const notify of [...reporters]) notify(); } };
    subscriptions.set(sink, subscription);
    sink.on('error', subscription.onError);
  }
  const { reporters, onError: listener } = subscription;
  reporters.add(onError);
  return () => {
    if (!reporters.delete(onError) || reporters.size) return;
    subscriptions.delete(sink);
    sink.off('error', listener);
  };
}

/**
 * 不變量：
 * - 每個回報器同時最多一個在途寫入。讀端停滯時之後的週期直接跳過，不堆積。
 * - Writable 寫入失敗時先呼叫回呼，之後才發 `error` 事件。監聽要保留到事件收到（或確定不會有）為止，
 *   否則事件沒有接收者，行程會以未捕捉例外結束。
 * - `stop()` 不等待在途寫入；監聽改由回呼或 `error` 事件收尾。
 */
export function startProgressReporter(options: ProgressReporterOptions): ProgressReporter {
  const { snapshot, intervalMs = PROGRESS_INTERVAL_MS, sink = process.stderr, sanitize = (line: string) => line } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('progress interval must be a positive finite number of milliseconds');
  let stopped = false, inFlight = false, awaitingError = false, errorSeen = false;

  /** 不再寫出；監聽是否移除由呼叫端決定。 */
  const halt = () => { stopped = true; clearInterval(timer); };
  const stop = () => {
    halt();
    if (!inFlight && !awaitingError) detach();
  };
  const onError = () => {
    errorSeen = true;
    halt();
    if (inFlight) return; // 由寫入回呼收尾。
    awaitingError = false;
    detach();
  };
  const onWritten = (error: Error | null | undefined) => {
    inFlight = false;
    if (error) {
      halt();
      if (errorSeen) detach(); else awaitingError = true;
    } else if (stopped && !awaitingError) detach();
  };
  const tick = () => {
    if (stopped || inFlight) return;
    try {
      const line = `${sanitize(formatProgressLine(snapshot()))}\n`;
      if (sink.destroyed || sink.writableEnded || !sink.writable) return;
      inFlight = true;
      sink.write(line, onWritten);
    } catch {
      // 同步拋錯代表這次沒有寫出去，也不會再有後續的 `error` 事件。
      inFlight = false;
      stop();
    }
  };

  const timer = setInterval(tick, intervalMs);
  // 進展回報不能讓行程留著。
  timer.unref();
  const detach = subscribe(sink, onError);
  return { stop };
}
