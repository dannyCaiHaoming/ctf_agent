import {ExperienceStore} from './experience-store.js';
// Debug/release entry launcher: prepares an isolated run directory, copies product assets, starts
// `opencode serve` through startManagedOpenCode, sends one fixed start message to the coordinator,
// waits for the root session to go idle (or the deadline) and saves state + evidence. It never creates
// child sessions, forwards tool calls or writes follow-up prompts. The control service (control-service.ts) runs in
// this process: the product plugin binds sessions, admits model calls and authorizes tools through a loopback RPC.
//
// Usage: npx tsx apps/launcher/src/launch.ts [--profile <release-profile.json>]
//          [--runs-root <dir>] [--run-id <id>] [--product <dir>] [--deadline-ms <n>]
//          [--experience-db <isolated|path>]
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startManagedOpenCode } from '@ctf/opencode-bridge';
import { Blocked } from './blocked.js';
import { ControlService, ROLES } from './control-service.js';
import { ModelReliabilityTracker, effectiveModelReliability } from './model-reliability.js';
import { DEPS_MOUNT } from './job-tools.js';
import { ProgressLedger } from './progress-ledger.js';
import { startControlRpc } from './control-rpc.js';
import { loadLocalEnv } from '../../cli/src/composition/localEnv.js';
import { loadReleaseProfile, effectiveContext, dispatchReserveFits, type ReleaseProfile } from '../../cli/src/composition/releaseProfile.js';
import { extractDisabledRoles, extractModelContextLimits, hardeningBudget, outputLimitWarnings } from './launch/config.js';
import { DEFAULT_PROFILE, parseLaunchArgs, type LaunchOptions } from './launch/cli.js';
import { prepareLaunch } from './launch/prepare.js';
import { RunState } from './launch/run-state.js';
import { runLoop } from './launch/run-loop.js';
import { finalizeRun } from './launch/finalize.js';
import { closeOnce, releaseAfterFailure } from './launch/release.js';

export { ROOT_RESULT_ACCEPTS_V2_MESSAGES, ROOT_CONTINUATION_MESSAGE, ROOT_EMPTY_CONTINUATION_MESSAGE, START_MESSAGE, rootContinuationTrigger, statusForStopReason } from './launch/root-turn.js';
export { extractDisabledRoles, applyStaticAnalystOptIn, hardeningBudget, extractModelContextLimits, MODEL_OUTPUT_LIMIT_LOW, outputLimitWarnings,
  assertOutputLimitAboveClosureFloor, mergeAgentOptions, configDigest, type AgentModelAllowlist } from './launch/config.js';
export { collectLayer } from './launch/files.js';
export { inspectToolImage, formatToolSummary } from './launch/tool-image.js';
export { parseLaunchArgs, type LaunchOptions } from './launch/cli.js';

export async function launch(options: LaunchOptions): Promise<{ code: number; status: string; runDir?: string }> {
  // Pre-start cancellation: nothing is created or started.
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  // The profile and the effective deadline are checked before the RPC, any directory or any container exists.
  const profile = await loadReleaseProfile(options.profile ?? DEFAULT_PROFILE);
  const deadlineMs = options.deadlineMs ?? profile.budget.wallClockMs;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new Blocked('run deadline must be a positive integer of milliseconds');
  const dispatchReserve = profile.budget.minDispatchRemainingMs;
  if (dispatchReserve !== undefined && !dispatchReserveFits(dispatchReserve, deadlineMs)) throw new Blocked('budget.minDispatchRemainingMs must be below the run deadline');
  // Control service RPC: the handler is attached once the SDK client exists; until then every request is denied.
  let control: ControlService | undefined;
  const rpc = await startControlRpc(async (sessionID, operation, input, signal) => {
    if (!control) throw new Error('control service not ready');
    return control.handle(sessionID, operation, input, signal);
  });
  let closed = false;
  const closeRpc = async () => { if (!closed) { closed = true; await rpc.close(); } };
  try { return await runLaunch(options, profile, deadlineMs, { ...rpc, close: closeRpc }, service => { control = service; }); }
  catch (error) {
    try { await closeRpc(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'launch and RPC cleanup failed'); }
    throw error;
  } finally { await closeRpc(); }
}

async function runLaunch(options: LaunchOptions, profile: ReleaseProfile, deadlineMs: number, rpc: { url: string; token: string; close: () => Promise<void> }, attach: (service: ControlService) => void): Promise<{ code: number; status: string; runDir?: string }> {
  // Cancelled while the profile was loading: still nothing created beyond the RPC, which launch() closes.
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const launched = await prepareLaunch(options, profile, rpc, repoRoot);
  const { loaded, runDir, runId, real, experienceDbPath, secrets, callbackToken, prepared, configDirectory, baseConfig, productAgents, merged, pluginPackage,
    toolImage, toolMounts, hasDepsMount, config, effectiveAllowedModels, runModel } = launched;
  const state = new RunState(secrets);
  const { timeline, mark, scrub } = state;
  const progress = new ProgressLedger({ directory: runDir, runId, redactions: secrets, startedAt: state.t0 });
  await progress.initialize();
  const experience = new ExperienceStore(experienceDbPath,secrets);
  const closeExperience = closeOnce(() => experience.close());
  // Cancelled after preparation but before (or during) engine startup: a minimal cancelled record, no OpenCode left running.
  const cancelledBeforeStart = async (phase: 'before_start' | 'startup') => {
    await closeExperience();
    mark('user_cancelled', { phase });
    const reliability = new ModelReliabilityTracker(effectiveModelReliability(profile.budget));
    await writeFile(join(real.evidence, 'model-calls.json'), '[]', { flag: 'wx' }).catch(() => undefined);
    await writeFile(join(real.state, 'run.json'), scrub(JSON.stringify({ runId, status: 'cancelled', stopReason: 'user_cancelled', opencodeStarted: false, deadlineMs,
      model: runModel, budget: profile.budget, modelReliability: reliability.summary('cancelled', 'user_cancelled'), paths: real, timeline }, null, 2)), { flag: 'wx' });
    return { code: 1, status: 'cancelled', runDir };
  };
  if (options.signal?.aborted) return cancelledBeforeStart('before_start');
  const controller = new AbortController();
  // Startup only: an external cancel kills the starting engine. Detached once started, so a later cancel stops gracefully instead.
  const forwardStartupAbort = () => controller.abort();
  options.signal?.addEventListener('abort', forwardStartupAbort, { once: true });
  mark('start', { runId, deadlineMs });
  let engine: Awaited<ReturnType<typeof startManagedOpenCode>>;
  try {
    engine = await startManagedOpenCode({ directory: real.opencode, config, environment: loaded.environment,
      binaryPath: profile.opencode.binaryPath, signal: controller.signal, expectedPluginPaths: [pluginPackage] });
  } catch (error) {
    options.signal?.removeEventListener('abort', forwardStartupAbort);
    if (options.signal?.aborted) return cancelledBeforeStart('startup');
    await closeExperience(); throw error;
  }
  options.signal?.removeEventListener('abort', forwardStartupAbort);
  if (controller.signal.aborted) { try { await engine.close(); } catch { /* already stopped by the startup abort */ } return cancelledBeforeStart('startup'); }
  // 引擎已啟動：之後任何例外都要釋放引擎、經驗庫與 control 持有的資源（RPC 由 launch() 關閉）。
  const closeEngine = closeOnce(() => engine.close());
  let started: ControlService | undefined;
  try {
    mark('opencode_started', { version: engine.version });
    const client = engine.client;
    const deadlineAt = Date.now() + deadlineMs; // one deadline for the launcher loop and for every binding's expiry
    const context = effectiveContext(profile.context);
    const disabledRoles = extractDisabledRoles(baseConfig.agents);
    const modelContextLimits = extractModelContextLimits(config);
    const control = started = new ControlService({ context, disabledRoles, experienceStore:experience, completionJudges:options.completionJudges, client, runId, effectiveAllowedModels, budget: { maxModelCalls: profile.budget.maxSteps, maxObservableTokens: profile.budget.maxObservableTokens, maxToolJobs: profile.budget.maxToolJobs,
      reconMaxModelCalls: profile.budget.reconMaxModelCalls, reconClosureReserve: profile.budget.reconClosureReserve,
      httpRatePerSecond: profile.budget.httpRatePerSecond, httpBurst: profile.budget.httpBurst, maxHttpHops: profile.budget.maxHttpHops, allowHttpBatch: profile.budget.allowHttpBatch, allowHttpBodyPacing: profile.budget.allowHttpBodyPacing, allowCallbackRespond: profile.budget.allowCallbackRespond,
      allowCallbackHttpStatic: profile.budget.allowCallbackHttpStatic, callbackMaxActivePerSession: profile.budget.callbackMaxActivePerSession,
      targetUnreachableRefusals: profile.budget.targetUnreachableRefusals, targetUnreachableSpanMs: profile.budget.targetUnreachableSpanMs,
      solverStagnationThreshold: profile.budget.solverStagnationThreshold, solverClosureReserveMs: profile.budget.solverClosureReserveMs,
      solverClosureAfterModelCalls: profile.budget.solverClosureAfterModelCalls, solverClosureNoCandidateReserveMs: profile.budget.solverClosureNoCandidateReserveMs,
      solverClosureAfterTurnMs: profile.budget.solverClosureAfterTurnMs,
      solverClosureGraceCalls: profile.budget.solverClosureGraceCalls, solverClosureGraceMs: profile.budget.solverClosureGraceMs,
      modelRequestTimeoutMs: profile.budget.modelRequestTimeoutMs, modelHeaderTimeoutMs: profile.budget.modelHeaderTimeoutMs,
      modelStreamIdleTimeoutMs: profile.budget.modelStreamIdleTimeoutMs, maxProviderRetries: profile.budget.maxProviderRetries,
      ...(profile.budget.modelReasoningTimeoutMs !== undefined ? { modelReasoningTimeoutMs: profile.budget.modelReasoningTimeoutMs } : {}),
      ...(profile.budget.maxChildReliabilityStops !== undefined ? { maxChildReliabilityStops: profile.budget.maxChildReliabilityStops } : {}),
      ...(profile.budget.requireVerification !== undefined ? { requireVerification: profile.budget.requireVerification } : {}),
      minDispatchRemainingMs: profile.budget.minDispatchRemainingMs, allowAsyncJobs: profile.budget.allowAsyncJobs,
      allowParallelStaticAnalysis: profile.budget.allowParallelStaticAnalysis, staticAnalystMaxModelCalls: profile.budget.staticAnalystMaxModelCalls,
      allowCriticSettledOutputRead: profile.budget.allowCriticSettledOutputRead, allowIsolationSalvageSummary: profile.budget.allowIsolationSalvageSummary,
      ...hardeningBudget(profile.budget) },
      expiresAt: deadlineAt, workdir: real.opencode, skillRoot: join(configDirectory, 'skills'), challenges: prepared, redactions: secrets, onAudit: record => progress.append(record),
      // Raw profile deployment: ControlService keeps an omitted `mode` apart from its defaulted value.
      deployment: profile.deployment, ...(callbackToken ? { callbackToken } : {}),
      ...(modelContextLimits.size ? { modelContextLimits } : {}),
      ...(toolImage ? {
        toolImage: toolImage.id,
        ...(toolMounts.length ? { toolMounts } : {}),
        ...(hasDepsMount ? { toolEnv: { CTF_DEPS: DEPS_MOUNT } } : {})
      } : {}) });
    attach(control);
    const outputWarnings = outputLimitWarnings({ config, defaultModel: runModel, agentModels: merged.models, roleMaxOutputTokens: profile.budget.roleMaxOutputTokens,
      roles: ROLES.filter(role => productAgents.has(role) && !disabledRoles.includes(role) && (role !== 'static-analyst' || profile.budget.allowParallelStaticAnalysis === true)) });
    const startupWarnings = [...control.callbackSnapshot().warnings, ...outputWarnings];
    if (startupWarnings.length) mark('startup_warning', { warnings: startupWarnings });
    await runLoop({ state, options, profile, control, client, progress, real, merged, deadlineAt });
    return await finalizeRun({ state, launched, profile, deadlineMs, control, engine, closeEngine, closeExperience, client, rpc, experience, progress, context, outputWarnings });
  } catch (error) { return await releaseAfterFailure(error, started, closeEngine, closeExperience); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await loadLocalEnv();
    const result = await launch(parseLaunchArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result));
    process.exitCode = result.code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ status: message.startsWith('blocked_configuration') ? 'blocked_configuration' : 'error', reason: message }));
    process.exitCode = message.startsWith('blocked_configuration') ? 2 : 1;
  }
}
