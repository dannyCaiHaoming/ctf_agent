/**
 * 一題的求解生命週期：自己的 trace、預算、停止開關、工具資源與結果檔。
 * 單題入口與批次都只經由這裡；同行程的其他 run 不共享任何可變狀態。
 *
 * run 只有一個停止開關 `stop`：第一個原因生效，之後中止本 run 的會話與 job。
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { VERSION as PI_VERSION } from '@earendil-works/pi-coding-agent';
import type { Agent } from './agent.js';
import type { AllocatedRunLimits } from './allocation.js';
import type { BatchIssue } from './batch.js';
import { BudgetExceeded, DeadlineExceeded, RunBudget, type BudgetSnapshot } from './budget.js';
import { CallbackManager } from './callback-tools.js';
import { Candidates } from './candidate.js';
import { CompletionRequests, type CompletionJudge } from './completion-tools.js';
import { stagePrivateFile } from './files.js';
import { containerPrefix, JobManager, ToolContainers } from './job-tools.js';
import type { LaunchResult, RunStatus } from './launch.js';
import { Experience } from './memory.js';
import { closeModelGateway, RequestSemaphore, type ModelGateway } from './model-stream.js';
import type { PreparedRun } from './prepare.js';
import type { ReleaseProfile } from './profile.js';
import { startProgressReporter, type ChallengeProgressState } from './progress.js';
import { solve, type ChallengeResult, type Outcome, type SolveContext } from './solve.js';
import { createRedactor, Trace } from './trace.js';

/** 求解窗口，以 `performance.now()` 的單調時間表示。 */
export interface RunWindow { readonly startMs: number; readonly deadlineMs: number }

export interface SingleRunInput {
  readonly prepared: PreparedRun;
  readonly profile: ReleaseProfile;
  readonly limits: AllocatedRunLimits;
  readonly window: RunWindow;
  /** 只綁定本題的裁判。 */
  readonly judge?: CompletionJudge;
  readonly signal?: AbortSignal;
}

/** 可能被下一波同一名額重用的資源；收尾時無法確認釋放就列出來。 */
export type ReusableResource = 'model' | 'paced_http' | 'callback_http_port' | 'callback_tcp_port';

export interface SingleRunResult extends LaunchResult {
  outcome?: Outcome;
  usage?: BudgetSnapshot;
  issue?: BatchIssue;
  readonly unconfirmedSlots: readonly ReusableResource[];
}

const STATUS: Record<string, RunStatus> = { deadline: 'deadline_exceeded', budget_exceeded: 'budget_exceeded', user_cancelled: 'cancelled' };

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 尚未開始求解就結束：不建 trace、不開會話，也不佔用任何資源。 */
const notStarted = (runDir: string, status: RunStatus, issue: BatchIssue): SingleRunResult => ({ code: 1, status, runDir, issue, unconfirmedSlots: [] });

export async function executeSingleRun(input: SingleRunInput): Promise<SingleRunResult> {
  const { prepared, profile, limits, window, judge, signal } = input;
  const { runId, runDir, deployment, toolImage, challenge } = prepared, budgetLimits = limits.budget;
  if (signal?.aborted) return notStarted(runDir, 'cancelled', 'cancelled_before_start');
  if (performance.now() >= window.deadlineMs) return notStarted(runDir, 'deadline_exceeded', 'deadline_before_start');

  // 截止以單調時鐘判定；需要 Unix 毫秒的介面用固定原點換算，任何准入都不重新起算窗口。
  const epoch = Date.now() - performance.now();
  const startedAt = new Date(), trace = new Trace(runDir, prepared.secrets), redactor = createRedactor(prepared.secrets);
  const budget = new RunBudget(budgetLimits, window.deadlineMs + epoch, () => performance.now() + epoch,
    { origins: limits.origins, windowStart: window.startMs + epoch, pacedRun: limits.pacedRun });

  let stopReason: string | undefined, closed = false, httpUnknown = 0, pacedUnknown = false;
  const stopping = new AbortController();
  const agents = new Set<Agent>(), problems: string[] = [];
  const containers = toolImage ? new ToolContainers({ image: toolImage.id, prefix: containerPrefix(runId), hostEnv: prepared.hostEnv, mounts: toolImage.mounts, ...(toolImage.env ? { extraEnv: toolImage.env } : {}) }) : undefined;
  const jobs = new JobManager({ jobsRoot: join(prepared.stateDir, 'jobs'), hostEnv: prepared.hostEnv, ...(containers ? { containers } : {}) });
  /** 停止時啟動的非同步動作：拒絕記成問題，不能成為未處理的 rejection。 */
  const background = (what: string, work: Promise<unknown>) => { work.catch((error: unknown) => { problems.push(`${what}: ${describe(error)}`); }); };
  const abortSessions = () => { for (const agent of agents) background('agent abort', agent.abort()); };
  const stop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
    if (!trace.failure) try { trace.event('run.stop', { reason }); } catch { /* 紀錄已失敗，仍要停止 */ }
    stopping.abort(reason);
    abortSessions();
    background('job cleanup', jobs.cancelAll());
  };
  trace.onFailure = () => stop('trace_write_failed');
  budget.onDeadline(() => stop('deadline'));

  const callbacks = new CallbackManager({
    ...(deployment.callback ? { config: deployment.callback } : {}), redactions: prepared.secrets, ...(prepared.callbackToken ? { token: prepared.callbackToken } : {}),
    // 靜態回應只認明確寫在設定裡的模式，不認預設值。
    ...(profile.deployment?.mode ? { deploymentMode: profile.deployment.mode } : {}), effectiveDeploymentMode: deployment.mode,
    allowHttpStatic: budgetLimits.allowCallbackHttpStatic, allowRespond: budgetLimits.allowCallbackRespond, maxActivePerSession: budgetLimits.callbackMaxActivePerSession,
    ...(limits.callback ? { runLimits: limits.callback } : {})
  });
  // 只含本題裁判的無原型映射：其他題的裁判不進入本 run。
  const judges: Record<string, CompletionJudge> = Object.create(null) as Record<string, CompletionJudge>;
  if (judge) judges[challenge.id] = judge;
  const services: SolveContext['services'] = {
    run: runId, runDir, skillRoot: prepared.skillRoot, trace, budget, secrets: prepared.secrets, jobs, deployment, callbacks, hasToolImage: !!toolImage,
    ...(toolImage?.summary ? { toolImageSummary: toolImage.summary } : {}),
    candidates: new Candidates(runId, new CompletionRequests(join(prepared.stateDir, 'completion'), { requireVerification: budgetLimits.requireVerification }), judges),
    experience: new Experience(prepared.experiencePath, redactor),
    onHttpCleanupUnknown: paced => { httpUnknown++; pacedUnknown ||= paced; }
  };
  const gateway: ModelGateway = {
    requests: 0, trace, budget, providers: prepared.pi.providers, ...(limits.modelSlots !== undefined ? { semaphore: new RequestSemaphore(limits.modelSlots) } : {}),
    timeouts: { ...(budgetLimits.modelRequestTimeoutMs ? { requestMs: budgetLimits.modelRequestTimeoutMs } : {}), ...(budgetLimits.modelHeaderTimeoutMs ? { headerMs: budgetLimits.modelHeaderTimeoutMs } : {}), ...(budgetLimits.modelStreamIdleTimeoutMs ? { streamIdleMs: budgetLimits.modelStreamIdleTimeoutMs } : {}) }
  };
  const stopped = () => stopReason ?? (closed ? 'run_closed' : undefined);
  const context: SolveContext = {
    prepared, services, gateway, stopped, signal: stopping.signal,
    register: agent => { agents.add(agent); if (stopped()) background('agent abort', agent.abort()); return () => { agents.delete(agent); }; },
    fatal: error => {
      if (error instanceof DeadlineExceeded) return stop('deadline');
      if (error instanceof BudgetExceeded) return stop('budget_exceeded');
      problems.push(error.message);
      stop(error.message.split(':')[0]!);
    }
  };

  const { materialsDir: _host, ...published } = challenge;
  trace.event('run.start', {
    run: runId, profile: profile.profileId, budget: budgetLimits, deployment, revision: prepared.revision, engine: { name: 'pi', version: PI_VERSION },
    jobRunner: toolImage ? { kind: 'container', image: toolImage.image, id: toolImage.id } : { kind: 'host' }, hostEnv: prepared.hostEnv.name, retrieval: 'keyword search and skill files only; no vector retrieval',
    challenges: [published], judges: judge ? [challenge.id] : [], warnings: callbacks.warnings()
  });
  // 進展行只取計數、id 與封閉列舉的狀態；題名、停止原因、錯誤與模型文字都不進去。
  let state: ChallengeProgressState = 'running';
  const progress = startProgressReporter({
    snapshot: () => {
      const used = budget.snapshot();
      return {
        runId, elapsedMs: Date.now() - startedAt.getTime(), remainingSeconds: budget.remaining().seconds,
        modelCalls: used.modelCalls, maxSteps: budgetLimits.maxSteps, observableTokens: used.observableTokens, maxObservableTokens: budgetLimits.maxObservableTokens, usageUnavailable: used.usageUnavailable,
        jobs: used.jobs, maxToolJobs: budgetLimits.maxToolJobs, challenges: [{ id: challenge.id, state }]
      };
    },
    sanitize: line => redactor.text(line)
  });
  const deadline = setTimeout(() => stop('deadline'), Math.max(0, window.deadlineMs - performance.now())), cancel = () => stop('user_cancelled');
  const detach = () => { clearTimeout(deadline); signal?.removeEventListener('abort', cancel); };
  try {
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();

    let result: ChallengeResult | undefined;
    try {
      result = await solve(context, challenge);
      state = result.outcome;
    } catch (error) {
      state = 'error';
      problems.push(`${challenge.id}: ${describe(error)}`);
    }
    detach();

    // 收尾：關閉准入，先收回外部資源，再寫結果；任何一步失敗都讓 run 不算正常完成。
    closed = true;
    stopping.abort('run_closed');
    abortSessions();
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      try { await work(); return true; } catch (error) { problems.push(`${what}: ${describe(error)}`); return false; }
    };
    let cleanupFailed = false;
    const unreleased = (problem?: string) => { if (problem) problems.push(problem); cleanupFailed = true; };
    if (!await attempt('job cleanup', () => jobs.cancelAll())) unreleased();
    const containersRemoved = !containers || await attempt('container cleanup', () => containers.removeAll());
    if (!containersRemoved) unreleased();
    const unreaped = jobs.unreaped(containersRemoved);
    if (unreaped) unreleased(`job cleanup: ${unreaped} job(s) not confirmed stopped`);
    if (!await attempt('callback cleanup', () => callbacks.closeAll())) unreleased();
    const channels = callbacks.snapshot();
    if (channels.cleanupUnknown) unreleased('callback cleanup: release not confirmed');
    const model = await closeModelGateway(gateway);
    if (model.unconfirmed) unreleased('model cleanup: request not confirmed stopped');
    if (model.error) unreleased(`model cleanup: ${model.error.message}`);
    if (httpUnknown) unreleased(`http cleanup: ${httpUnknown} request(s) not confirmed closed`);
    const ports = callbacks.heldFixedPorts();
    const unconfirmedSlots: ReusableResource[] = [
      ...(model.unconfirmed || model.error ? ['model' as const] : []), ...(pacedUnknown ? ['paced_http' as const] : []),
      ...(ports.http ? ['callback_http_port' as const] : []), ...(ports.tcp ? ['callback_tcp_port' as const] : [])
    ];

    const finished = result;
    if (profile.experience.save && finished) {
      await attempt('experience save', async () => {
        const entry = await services.experience.save({ run: runId, challenge: finished.challenge, title: challenge.title ?? null, solved: finished.outcome === 'solved', notes: finished.notes.read() });
        trace.event('memory.write', { challenge: finished.challenge, store: 'experience', trigger: 'run_end', saved: entry ?? null });
      });
    }
    const serialize = (value: unknown) => redactor.text(JSON.stringify(redactor.value(value).value, null, 2));
    const save = (path: string, value: unknown) => attempt(path, () => writeFile(join(runDir, path), serialize(value), { flag: 'wx', mode: 0o600 }));
    await save('evidence/completion-results.json', services.candidates.records());
    await save('evidence/verification-results.json', services.candidates.results.snapshot());
    if (channels.channels.length || channels.cleanupUnknown) await save('evidence/callbacks.json', channels);
    // 單一 budget 表達不了的每個 origin 名額；只記題內序號，不記網址。
    if (limits.origins.size) await save('evidence/allocation.json', { origins: [...limits.origins.values()].map((origin, index) => ({ index, ...origin })) });

    const modelError = finished?.endReason.startsWith('model_error') === true;
    const summary = {
      runId, status: 'completed' as RunStatus, stopReason: stopReason ?? (modelError ? 'model_error' : 'completed'),
      challenges: [{ challenge: challenge.id, outcome: finished?.outcome ?? 'unsolved', endReason: finished?.endReason ?? 'error' }],
      usage: budget.snapshot(), limits: budgetLimits, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), modelRequests: gateway.requests,
      traceComplete: true, problems
    };
    let traceBroken = false, persistenceFailed = false;
    const conclude = () => {
      summary.traceComplete = !traceBroken && !trace.failure;
      summary.status = cleanupFailed || persistenceFailed || !summary.traceComplete ? 'failed'
        : stopReason ? STATUS[stopReason] ?? 'failed' : problems.length || modelError ? 'failed' : 'completed';
    };
    const unpublished = (error: unknown) => { problems.push(`state/run.json: ${describe(error)}`); persistenceFailed = true; conclude(); };
    // 先暫存、關好紀錄，最後才原子發布：回傳值依實際發布結果決定。
    const stage = () => stagePrivateFile(join(runDir, 'state', 'run.json'), serialize(summary)).catch((error: unknown) => { unpublished(error); return undefined; });
    conclude();
    let staged = await stage();
    for (const step of [() => { trace.event('run.end', { ...summary }); }, () => { trace.close(); }]) {
      try { step(); } catch (error) { problems.push(describe(error)); traceBroken = true; }
    }
    if (traceBroken || trace.failure) {
      conclude();
      if (staged) {
        await staged.discard().catch(() => undefined);
        staged = await stage();
      }
    }
    await staged?.publish().catch(unpublished);

    const issue: BatchIssue | undefined = persistenceFailed ? 'persistence_failed' : cleanupFailed ? 'cleanup_failed' : undefined;
    return {
      code: summary.status === 'completed' ? 0 : 1, status: summary.status, runDir, ...(finished ? { outcome: finished.outcome } : {}),
      usage: budget.snapshot(), ...(issue ? { issue } : {}), unconfirmedSlots
    };
  } finally {
    detach();
    progress.stop();
  }
}
