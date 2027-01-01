/**
 * 批次入口：先整批驗證與靜態分配，再依清單順序逐題準備，最後按固定波次並行求解，一次寫出結果索引。
 * 排程器只持有靜態計畫、取消接線、資源交接結果與結果索引；可變的求解狀態都在各自的 run 內。
 */
import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import { CONSUMABLE_FIELDS, planBatch, type BatchPlan, type ConsumableAllocation, type PrefetchRunLimits, type RunPlan } from './allocation.js';
import { Blocked } from './blocked.js';
import type { BudgetSnapshot } from './budget.js';
import type { CallbackRunLimits } from './callback/types.js';
import { parseEntryTargets, type ChallengeEntry } from './challenges.js';
import { stagePrivateFile } from './files.js';
import { resolveHostEnvironment } from './host-env.js';
import type { LaunchOptions, RunStatus } from './launch.js';
import {
  assertDeployment, createBatchDirectory, createRunDirectory, loadProfile, loadProfileChallenges, loadSharedAssets, PreparationCancelled, prepareBatchRun,
  RunDirectoryConflict, type PreparedRun, type RunDirectories
} from './prepare.js';
import { effectiveDeployment } from './profile.js';
import { executeSingleRun, type SingleRunResult } from './run.js';
import type { Outcome } from './solve.js';
import { createRedactor } from './trace.js';

export type { ConsumableAllocation };

export interface BatchOptions extends Omit<LaunchOptions, 'runId' | 'challenge' | 'experience'> {
  batchId?: string;
  concurrency?: number;
  experience?: 'isolated';
  /** 逐題顯式限額；需恰好涵蓋全部題目，總和不得超過原授權。 */
  allocations?: Readonly<Record<string, ConsumableAllocation>>;
  /** 單一題目的取消來源；整批停止用 `signal`。 */
  challengeSignals?: Readonly<Record<string, AbortSignal>>;
}

export type BatchStatus = 'completed' | 'partial' | 'failed' | 'cancelled' | 'blocked';

export type BatchIssue =
  | 'preparation_rejected' | 'preparation_failed' | 'directory_conflict' | 'cancelled_before_start' | 'deadline_before_start'
  | 'slot_release_unconfirmed' | 'execution_failed' | 'cleanup_failed' | 'persistence_failed' | 'batch_report_failed';

export interface BatchItemResult {
  index: number;
  challenge: string;
  runId: string;
  runDir?: string;
  wave: number;
  status: RunStatus | 'blocked';
  code: 0 | 1 | 2;
  outcome?: Outcome;
  usage?: BudgetSnapshot;
  issue?: BatchIssue;
}

export interface BatchReportItem extends Omit<BatchItemResult, 'runDir'> {
  relativeRunDir?: string;
  allocation: ConsumableAllocation;
  wallClockMs: number;
  modelSlots?: number;
  callbackLimits?: CallbackRunLimits;
  prefetchLimits: PrefetchRunLimits;
}

export interface BatchReport {
  schemaVersion: 1;
  batchId: string;
  status: BatchStatus;
  code: 0 | 1 | 2;
  profileId: string;
  effectiveConcurrency: number;
  waves: number;
  wallClockMs: number;
  startedAt: string;
  endedAt: string;
  items: readonly BatchReportItem[];
}

export interface BatchResult {
  batchId: string;
  batchDir?: string;
  code: 0 | 1 | 2;
  status: BatchStatus;
  items: readonly BatchItemResult[];
  issue?: BatchIssue;
}

/** 一題在排程中的狀態；沒有 `prepared` 表示已在準備階段結案。 */
interface Scheduled { readonly run: RunPlan; readonly controller: AbortController; prepared?: PreparedRun }

/** 目標寫錯的題目由它自己的準備回報；題數與其他份額照算。 */
function httpOrigins(entry: ChallengeEntry): string[] {
  try {
    return [...new Set(parseEntryTargets(entry).flatMap(target => target.protocol === 'tcp' ? [] : [new URL(target.url!).origin]))];
  } catch { return []; }
}

/** 等到單調時間 `untilMs`、`work` 完成或取消，先到者為準；已完成的 `work` 優先於已到期的時間。 */
function raceWindow<T>(work: Promise<T> | undefined, untilMs: number, signal: AbortSignal): Promise<{ value: T } | 'window' | 'cancelled'> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve('cancelled');
    let timer: NodeJS.Timeout | undefined, done = false;
    const finish = (outcome: { value: T } | 'window' | 'cancelled') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(outcome);
    };
    const cancel = () => finish('cancelled');
    // 計時器可能早到不足一毫秒：沒到時間就再排一次。
    const arm = () => { timer = setTimeout(() => performance.now() >= untilMs ? finish('window') : arm(), Math.max(0, Math.ceil(untilMs - performance.now()))); };
    signal.addEventListener('abort', cancel, { once: true });
    void work?.then(value => finish({ value }));
    arm();
  });
}

function rejectOptions(options: BatchOptions): void {
  const single = options as LaunchOptions;
  if (single.runId !== undefined) throw new Blocked('batch does not accept runId; use batchId');
  if (single.challenge !== undefined) throw new Blocked('batch does not accept challenge');
  if (single.experience !== undefined && single.experience !== 'isolated') throw new Blocked('batch experience must be isolated');
  if (options.batchId !== undefined && (!/^[\w.-]+$/.test(options.batchId) || options.batchId.startsWith('.'))) throw new Blocked('invalid batch id');
}

function challengeSignal(options: BatchOptions, id: string): AbortSignal | undefined {
  return options.challengeSignals && Object.hasOwn(options.challengeSignals, id) ? options.challengeSignals[id] : undefined;
}

function rejectSignals(options: BatchOptions, ids: ReadonlySet<string>): void {
  for (const [id, signal] of Object.entries(options.challengeSignals ?? {})) {
    if (!ids.has(id)) throw new Blocked('challengeSignals names an unknown challenge');
    if (!(signal instanceof AbortSignal)) throw new Blocked('challengeSignals values must be AbortSignal');
  }
}

/**
 * 依清單順序逐題建目錄、固定材料、預取。一題失敗只記那一題；整批取消後不再開始新的準備。
 */
async function prepareAll(
  scheduled: readonly Scheduled[], runsDir: string, input: Omit<Parameters<typeof prepareBatchRun>[0], 'entry' | 'runId' | 'directories' | 'limits' | 'signal'>,
  entries: readonly ChallengeEntry[], settle: (item: Scheduled, result: Omit<BatchItemResult, 'index' | 'challenge' | 'runId' | 'wave'>) => void
): Promise<void> {
  for (const item of scheduled) {
    const { run, controller: { signal } } = item;
    const cancelled = (runDir?: string) => settle(item, { ...(runDir ? { runDir } : {}), status: 'cancelled', code: 1, issue: 'cancelled_before_start' });
    if (signal.aborted) { cancelled(); continue; }
    let directories: RunDirectories | undefined;
    try {
      directories = await createRunDirectory(runsDir, run.runId);
      item.prepared = await prepareBatchRun({ ...input, entry: entries[run.index]!, runId: run.runId, directories, limits: run.limits.prefetch, signal });
    } catch (error) {
      const runDir = directories?.runDir;
      if (error instanceof PreparationCancelled) cancelled(runDir);
      else if (error instanceof RunDirectoryConflict) settle(item, { status: 'failed', code: 1, issue: 'directory_conflict' });
      else if (error instanceof Blocked) settle(item, { ...(runDir ? { runDir } : {}), status: 'blocked', code: 2, issue: 'preparation_rejected' });
      else settle(item, { ...(runDir ? { runDir } : {}), status: 'failed', code: 1, issue: 'preparation_failed' });
    }
  }
}

const itemOf = ({ runDir, status, code, outcome, usage, issue }: SingleRunResult) => ({
  ...(runDir ? { runDir } : {}), status, code, ...(outcome ? { outcome } : {}), ...(usage ? { usage } : {}), ...(issue ? { issue } : {})
});

function aggregate(items: readonly BatchItemResult[], cancelled: boolean): { status: BatchStatus; code: 0 | 1 | 2 } {
  if (cancelled) return { status: 'cancelled', code: 1 };
  if (items.every(item => item.issue === 'preparation_rejected')) return { status: 'blocked', code: 2 };
  if (items.every(item => item.status === 'completed')) return { status: 'completed', code: 0 };
  return { status: items.some(item => item.status === 'completed') ? 'partial' : 'failed', code: 1 };
}

function reportItem({ runDir, ...item }: BatchItemResult, plan: BatchPlan, batchDir: string): BatchReportItem {
  const { limits } = plan.runs[item.index]!;
  const allocation = Object.fromEntries(CONSUMABLE_FIELDS.map(field => [field, limits.budget[field]])) as ConsumableAllocation;
  return {
    ...item, ...(runDir ? { relativeRunDir: relative(batchDir, runDir) } : {}), allocation, wallClockMs: plan.perRunWallClockMs,
    ...(limits.modelSlots !== undefined ? { modelSlots: limits.modelSlots } : {}), ...(limits.callback ? { callbackLimits: limits.callback } : {}),
    prefetchLimits: limits.prefetch
  };
}

/**
 * 全域設定錯誤在任何子題工作前以 `Blocked` 拋出；之後的單題失敗只反映在該題的結果。
 */
export async function launchBatch(options: BatchOptions): Promise<BatchResult> {
  rejectOptions(options);
  const batchId = options.batchId ?? `batch_${randomUUID()}`;
  if (options.signal?.aborted) return { batchId, code: 1, status: 'cancelled', items: [] };
  const startedAt = new Date();

  // 可純計算的檢查先做完，才查映像、建目錄。
  const hostEnv = resolveHostEnvironment(options.hostEnv);
  const profile = await loadProfile(options.profile);
  const deployment = effectiveDeployment(profile.deployment);
  assertDeployment(profile, deployment, options, hostEnv);
  const list = await loadProfileChallenges(profile);
  rejectSignals(options, new Set(list.entries.map(entry => entry.id)));
  const plan = planBatch({
    batchId, challenges: list.entries.map(entry => ({ id: entry.id, origins: httpOrigins(entry) })), budget: profile.budget,
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.allocations !== undefined ? { allocations: options.allocations } : {}),
    ...(deployment.callback ? { callback: deployment.callback } : {}), runId: () => `run_${randomUUID()}`
  });
  const shared = await loadSharedAssets(options, profile, deployment);
  const { batchDir, runsDir } = await createBatchDirectory(shared.runsRoot, batchId);

  const scheduled: Scheduled[] = plan.runs.map(run => ({ run, controller: new AbortController() }));
  const items = new Array<BatchItemResult>(scheduled.length);
  const settle = ({ run }: Scheduled, result: Omit<BatchItemResult, 'index' | 'challenge' | 'runId' | 'wave'>) => {
    items[run.index] = { index: run.index, challenge: run.challengeId, runId: run.runId, wave: run.wave, ...result };
  };
  // 整批停止只掛一個 listener；單題取消只中止自己的控制器。
  const listeners: Array<() => void> = [];
  const listen = (signal: AbortSignal | undefined, abort: () => void) => {
    if (!signal) return;
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    listeners.push(() => signal.removeEventListener('abort', abort));
  };
  const executions: Array<Promise<void>> = [];
  try {
    listen(options.signal, () => { for (const { controller } of scheduled) controller.abort(); });
    for (const { run, controller } of scheduled) listen(challengeSignal(options, run.challengeId), () => controller.abort());

    await prepareAll(scheduled, runsDir, { shared, list, options }, list.entries, settle);

    // 求解時間原點：全部準備完成或個別拒絕之後。
    const origin = performance.now(), length = plan.perRunWallClockMs;
    const runSlot = async (queue: readonly Scheduled[]) => {
      /** 本名額最後一個實際啟動的 run 是否確認釋放了可重用資源。 */
      let predecessor: Promise<boolean> | undefined;
      for (const item of queue) {
        const { run, prepared, controller: { signal } } = item;
        if (!prepared) continue;
        const runDir = prepared.runDir, startMs = origin + run.wave * length, deadlineMs = startMs + length;
        const cancelled = () => settle(item, { runDir, status: 'cancelled', code: 1, issue: 'cancelled_before_start' });
        const blocked = () => settle(item, { runDir, status: 'failed', code: 1, issue: 'slot_release_unconfirmed' });
        // 前序已明確回報未確認時，不必等到自己的窗口。
        await raceWindow(predecessor?.then(clear => clear ? new Promise<never>(() => {}) : undefined), startMs, signal);
        if (signal.aborted) { cancelled(); continue; }
        if (predecessor) {
          const handoff = await raceWindow(predecessor, deadlineMs, signal);
          if (handoff === 'cancelled') { cancelled(); continue; }
          // 沒等到或未確認釋放都不重用；仍保留對前序的追蹤。
          if (handoff === 'window' || !handoff.value) { blocked(); continue; }
        }
        if (performance.now() >= deadlineMs) {
          settle(item, { runDir, status: 'deadline_exceeded', code: 1, issue: 'deadline_before_start' });
          continue;
        }
        const judge = options.completionJudges && Object.hasOwn(options.completionJudges, run.challengeId) ? options.completionJudges[run.challengeId] : undefined;
        const execution = executeSingleRun({ prepared, profile, limits: run.limits, window: { startMs, deadlineMs }, ...(judge ? { judge } : {}), signal });
        predecessor = execution.then(result => result.unconfirmedSlots.length === 0, () => false);
        executions.push(execution.then(
          result => settle(item, itemOf(result)),
          () => settle(item, { runDir, status: 'failed', code: 1, issue: 'execution_failed' })
        ));
      }
    };
    await Promise.all(Array.from({ length: plan.effectiveConcurrency }, (_, slot) => runSlot(scheduled.filter(item => item.run.slot === slot))));
    await Promise.all(executions);
  } catch (error) {
    // 排程本身出錯：停下已啟動的 run 並等它們收尾，再往外拋。
    for (const { controller } of scheduled) controller.abort();
    await Promise.allSettled(executions);
    throw error;
  } finally {
    for (const detach of listeners) detach();
  }

  const { status, code } = aggregate(items, options.signal?.aborted === true);
  const report: BatchReport = {
    schemaVersion: 1, batchId, status, code, profileId: profile.profileId, effectiveConcurrency: plan.effectiveConcurrency, waves: plan.waves,
    wallClockMs: plan.wallClockMs, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), items: items.map(item => reportItem(item, plan, batchDir))
  };
  try {
    const staged = await stagePrivateFile(join(batchDir, 'batch.json'), JSON.stringify(createRedactor(shared.secrets).value(report).value, null, 2));
    await staged.publish();
  } catch {
    // 子題結果保留原樣；不宣稱批次報告存在。
    return { batchId, batchDir, code: 1, status: 'failed', items, issue: 'batch_report_failed' };
  }
  return { batchId, batchDir, code, status, items };
}
