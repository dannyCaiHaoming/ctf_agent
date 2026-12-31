/**
 * Product Agent 的入口：載入設定 → 準備 run → 每題一個求解會話 → 收尾並寫出結果。
 *
 *   npx tsx apps/launcher/src/launch.ts --profile <profile.json> --tool-image <image>
 *
 * run 只有一個停止開關 `stop`：第一個原因生效，之後中止所有會話與 job。
 */
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION as PI_VERSION } from '@earendil-works/pi-coding-agent';
import type { Agent } from './agent.js';
import { Blocked } from './blocked.js';
import { BudgetExceeded, RunBudget } from './budget.js';
import { CallbackManager } from './callback-tools.js';
import { Candidates } from './candidate.js';
import { CompletionRequests, type CompletionJudge } from './completion-tools.js';
import { JobManager, ToolContainers } from './job-tools.js';
import { loadLocalEnv } from './local-env.js';
import { Experience } from './memory.js';
import { RequestSemaphore, type ModelGateway } from './model-stream.js';
import { prepare, repoRoot } from './prepare.js';
import { loadReleaseProfile, type ReleaseProfile } from './profile.js';
import { startProgressReporter, type ChallengeProgressState } from './progress.js';
import { solve, type ChallengeResult, type SolveContext } from './solve.js';
import { createRedactor, Trace } from './trace.js';

export interface LaunchOptions {
  profile?: string; runsRoot?: string; runId?: string; product?: string; deadlineMs?: number;
  /** 跨 run 經驗檔；`isolated` 表示只放在本 run 內。 */
  experience?: string;
  /** job 在這個映像的無網路容器內執行；沒給時必須明確設定 `allowHostJobs`。 */
  toolImage?: string; allowHostJobs?: boolean;
  crateCache?: string; depCache?: string; allowFakeIpProxy?: boolean; depProxy?: string; depTimeoutMs?: number;
  /** 宿主綁定的裁判；只能由程式傳入，設定檔與模型都不能指定。 */
  completionJudges?: Readonly<Record<string, CompletionJudge>>;
  /** 使用者主動停止。 */
  signal?: AbortSignal;
}
export type RunStatus = 'completed' | 'deadline_exceeded' | 'budget_exceeded' | 'cancelled' | 'failed';
export interface LaunchResult { code: number; status: RunStatus; runDir?: string }

const STATUS: Record<string, RunStatus> = { deadline: 'deadline_exceeded', budget_exceeded: 'budget_exceeded', user_cancelled: 'cancelled' };

export async function launch(options: LaunchOptions): Promise<LaunchResult> {
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  const profile = await loadReleaseProfile(options.profile ?? join(repoRoot, 'config', 'release-profile.example.json'));
  const wallClockMs = options.deadlineMs ?? profile.budget.wallClockMs;
  if (!Number.isSafeInteger(wallClockMs) || wallClockMs <= 0) throw new Blocked('run deadline must be a positive integer of milliseconds');
  return run(options, { ...profile, budget: { ...profile.budget, wallClockMs } });
}

async function run(options: LaunchOptions, profile: ReleaseProfile): Promise<LaunchResult> {
  const prepared = await prepare(options, profile), { runId, runDir, deployment, toolImage } = prepared, limits = profile.budget;
  const startedAt = new Date(), trace = new Trace(runDir, prepared.secrets), redactor = createRedactor(prepared.secrets);
  const budget = new RunBudget(limits, startedAt.getTime() + limits.wallClockMs);

  let stopReason: string | undefined;
  const stopping = new AbortController();
  const agents = new Set<Agent>(), problems: string[] = [];
  const containers = toolImage ? new ToolContainers({ image: toolImage.id, prefix: `ctf-${runId}`, mounts: toolImage.mounts, ...(toolImage.env ? { extraEnv: toolImage.env } : {}) }) : undefined;
  const jobs = new JobManager({ jobsRoot: join(prepared.stateDir, 'jobs'), ...(containers ? { containers } : {}) });
  const stop = (reason: string) => {
    if (stopReason) return;
    stopReason = reason;
    if (!trace.failure) try { trace.event('run.stop', { reason }); } catch { /* 紀錄已失敗，仍要停止 */ }
    stopping.abort(reason);
    for (const agent of agents) void agent.abort();
    void jobs.cancelAll();
  };
  trace.onFailure = () => stop('trace_write_failed');

  const services: SolveContext['services'] = {
    run: runId, runDir, skillRoot: prepared.skillRoot, trace, budget, secrets: prepared.secrets, jobs, deployment, hasToolImage: !!toolImage, ...(toolImage?.summary ? { toolImageSummary: toolImage.summary } : {}),
    callbacks: new CallbackManager({
      ...(deployment.callback ? { config: deployment.callback } : {}), redactions: prepared.secrets, ...(prepared.callbackToken ? { token: prepared.callbackToken } : {}),
      // 靜態回應只認明確寫在設定裡的模式，不認預設值。
      ...(profile.deployment?.mode ? { deploymentMode: profile.deployment.mode } : {}), effectiveDeploymentMode: deployment.mode,
      allowHttpStatic: limits.allowCallbackHttpStatic, allowRespond: limits.allowCallbackRespond, maxActivePerSession: limits.callbackMaxActivePerSession
    }),
    candidates: new Candidates(runId, new CompletionRequests(join(prepared.stateDir, 'completion'), { requireVerification: limits.requireVerification }), options.completionJudges ?? {}),
    experience: new Experience(prepared.experiencePath, redactor)
  };
  // 全域在途上限只在明確設定或啟用分支時建立；否則維持原本不排隊的行為。
  // 預設容得下一題的 lead、全部分支與 verifier，lead 不必排在分支後面（多題共用同一組名額）。
  const modelSlots = limits.maxConcurrentModelRequests ?? (limits.solverMaxBranches > 0 ? Math.min(16, limits.solverMaxBranches + 2) : undefined);
  const gateway: ModelGateway = { requests: 0, trace, budget, providers: prepared.pi.providers, ...(modelSlots !== undefined ? { semaphore: new RequestSemaphore(modelSlots) } : {}),
    timeouts: { ...(limits.modelRequestTimeoutMs ? { requestMs: limits.modelRequestTimeoutMs } : {}), ...(limits.modelHeaderTimeoutMs ? { headerMs: limits.modelHeaderTimeoutMs } : {}), ...(limits.modelStreamIdleTimeoutMs ? { streamIdleMs: limits.modelStreamIdleTimeoutMs } : {}) } };
  const context: SolveContext = {
    prepared, services, gateway, stopped: () => stopReason, signal: stopping.signal,
    register: agent => { agents.add(agent); if (stopReason) void agent.abort(); return () => { agents.delete(agent); }; },
    fatal: error => { if (!(error instanceof BudgetExceeded)) problems.push(error.message); stop(error instanceof BudgetExceeded ? 'budget_exceeded' : error.message.split(':')[0]!); }
  };

  trace.event('run.start', {
    run: runId, profile: profile.profileId, budget: limits, deployment, revision: prepared.revision, engine: { name: 'pi', version: PI_VERSION },
    jobRunner: toolImage ? { kind: 'container', image: toolImage.image, id: toolImage.id } : { kind: 'host' }, retrieval: 'keyword search and skill files only; no vector retrieval',
    challenges: prepared.challenges.map(({ materialsDir: _host, ...c }) => c), judges: Object.keys(options.completionJudges ?? {}), warnings: services.callbacks.warnings()
  });
  // 進展行只取計數、id 與封閉列舉的狀態；題名、停止原因、錯誤與模型文字都不進去。
  const challengeStates = new Map<string, ChallengeProgressState>(prepared.challenges.map(c => [c.id, 'running']));
  const progress = startProgressReporter({
    snapshot: () => {
      const used = budget.snapshot();
      return {
        runId, elapsedMs: Date.now() - startedAt.getTime(), remainingSeconds: budget.remaining().seconds,
        modelCalls: used.modelCalls, maxSteps: limits.maxSteps, observableTokens: used.observableTokens, maxObservableTokens: limits.maxObservableTokens, usageUnavailable: used.usageUnavailable,
        jobs: used.jobs, maxToolJobs: limits.maxToolJobs, challenges: Array.from(challengeStates, ([id, state]) => ({ id, state }))
      };
    },
    sanitize: line => redactor.text(line)
  });
  try {
    const deadline = setTimeout(() => stop('deadline'), limits.wallClockMs), cancel = () => stop('user_cancelled');
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();

    const results = await Promise.all(prepared.challenges.map(async (challenge): Promise<ChallengeResult | undefined> => {
      try {
        const result = await solve(context, challenge);
        challengeStates.set(challenge.id, result.outcome);
        return result;
      } catch (error) {
        challengeStates.set(challenge.id, 'error');
        problems.push(`${challenge.id}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }));
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', cancel);

    // 收尾：先收回外部資源，再寫結果；任何一步失敗都讓 run 不算正常完成。
    const attempt = async (what: string, work: () => Promise<unknown>) => { try { await work(); } catch (error) { problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`); } };
    await attempt('job cleanup', () => jobs.cancelAll());
    await attempt('container cleanup', async () => containers?.removeAll());
    await attempt('callback cleanup', () => services.callbacks.closeAll());
    if (profile.experience.save) for (const result of results) if (result) {
      await attempt('experience save', async () => {
        const entry = await services.experience.save({ run: runId, challenge: result.challenge, title: prepared.challenges.find(c => c.id === result.challenge)?.title ?? null, solved: result.outcome === 'solved', notes: result.notes.read() });
        trace.event('memory.write', { challenge: result.challenge, store: 'experience', trigger: 'run_end', saved: entry ?? null });
      });
    }
    const save = (path: string, value: unknown) => attempt(path, () => writeFile(join(runDir, path), redactor.text(JSON.stringify(value, null, 2)), { flag: 'wx', mode: 0o600 }));
    await save('evidence/completion-results.json', services.candidates.records());
    await save('evidence/verification-results.json', services.candidates.results.snapshot());
    if (services.callbacks.snapshot().channels.length) await save('evidence/callbacks.json', services.callbacks.snapshot());

    const modelError = results.some(r => r?.endReason.startsWith('model_error'));
    const summary = {
      runId, status: 'completed' as RunStatus, stopReason: stopReason ?? (modelError ? 'model_error' : 'completed'),
      challenges: prepared.challenges.map(c => {
        const r = results.find(x => x?.challenge === c.id);
        return { challenge: c.id, outcome: r?.outcome ?? 'unsolved', endReason: r?.endReason ?? 'error' };
      }),
      usage: budget.snapshot(), limits, startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), modelRequests: gateway.requests,
      traceComplete: true, problems
    };
    const conclude = () => {
      summary.status = stopReason ? STATUS[stopReason] ?? 'failed' : problems.length || modelError ? 'failed' : 'completed';
      summary.traceComplete = !trace.failure;
    };
    conclude();
    try { trace.event('run.end', { ...summary }); trace.close(); } catch (error) { problems.push(String(error)); conclude(); }
    await save('state/run.json', summary);
    return { code: summary.status === 'completed' ? 0 : 1, status: summary.status, runDir };
  } finally { progress.stop(); }
}

const VALUE_FLAGS: Record<string, keyof LaunchOptions> = {
  profile: 'profile', 'runs-root': 'runsRoot', 'run-id': 'runId', product: 'product', 'deadline-ms': 'deadlineMs', experience: 'experience', 'tool-image': 'toolImage',
  'crate-cache': 'crateCache', 'dep-cache': 'depCache', 'dep-proxy': 'depProxy', 'dep-timeout-ms': 'depTimeoutMs'
};

export function parseLaunchArgs(argv: readonly string[]): LaunchOptions {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === '--allow-host-jobs') { out.allowHostJobs = true; continue; }
    if (flag === '--allow-fake-ip-proxy') { out.allowFakeIpProxy = true; continue; }
    const key = flag.startsWith('--') ? VALUE_FLAGS[flag.slice(2)] : undefined, value = argv[++i];
    if (!key || value === undefined) throw new Blocked(`invalid argument ${flag}`);
    out[key] = key === 'deadlineMs' || key === 'depTimeoutMs' ? Number(value) : value;
  }
  return out as LaunchOptions;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
  try {
    await loadLocalEnv();
    const result = await launch({ ...parseLaunchArgs(process.argv.slice(2)), signal: controller.signal });
    console.log(JSON.stringify(result));
    process.exitCode = result.code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error), blocked = error instanceof Blocked;
    console.error(JSON.stringify({ status: blocked ? 'blocked_configuration' : 'error', reason: message }));
    process.exitCode = blocked ? 2 : 1;
  }
}
