/**
 * run 的部署與角色開關，以及只由 options 與部署設定推導的唯讀判斷。
 * 判斷一律在呼叫當下讀 options；依賴執行狀態的判斷不放在這裡。
 */
import { effectiveContext, effectiveDeployment, type ContextSettings, type DeploymentSettings } from '../../../cli/src/composition/releaseProfile.js';
import { DEFAULT_TIMEOUT_MS, MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS, MAX_BODY_PATH_BYTES, MAX_REQUEST_BODY, MAX_TIMEOUT_MS,
  type AuthorizedHttpEntry } from '../http-tools.js';
import { redactProgressText } from '../progress-ledger.js';
import { DISPATCH, HTTP_BATCH_MAX } from './policy.js';
import type { ControlOptions, Role } from './types.js';

/** V12-3: bounds of the prefetched-mount list shown to the Coordinator and the Recovery Critic. */
const PREFETCHED_MOUNTS_MAX = 16, PREFETCHED_MOUNT_CHARS = 160;

export class ControlSettings {
  readonly deployment: DeploymentSettings;
  /** The raw mode is kept apart from the defaulted one: static HTTP responses need an explicit local-docker mode. */
  readonly explicitDeploymentMode?: DeploymentSettings['mode'];
  readonly disabledRoles: ReadonlySet<Role>;

  constructor(private readonly options: ControlOptions) {
    // V14: the opt-in is checked here too, so a directly constructed service has the same default as a launched run.
    this.disabledRoles = new Set([...(options.disabledRoles ?? []), ...(options.budget.allowParallelStaticAnalysis === true ? [] : ['static-analyst' as const])]);
    this.explicitDeploymentMode = options.deployment?.mode;
    this.deployment = effectiveDeployment(options.deployment);
  }

  contextSettings(): ContextSettings { return effectiveContext(this.options.context); }

  /** V12-1: the opt-in and its explicit (not defaulted) local-docker deployment. */
  httpBodyPacingEnabled(): boolean { return this.options.budget.allowHttpBodyPacing === true && this.explicitDeploymentMode === 'local-docker'; }

  /** V12-3: the HTTP tool limits in force, from the same constants that enforce them. */
  httpBounds() {
    const bodyPacingEnabled = this.httpBodyPacingEnabled();
    return { defaultTimeoutMs: DEFAULT_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS, maxBodyBytes: MAX_REQUEST_BODY, maxBodyPathBytes: MAX_BODY_PATH_BYTES, batchMax: HTTP_BATCH_MAX, bodyPacingEnabled,
      ...(bodyPacingEnabled ? { bodyPacingMaxDurationMs: MAX_BODY_PACING_DURATION_MS, bodyPacingMaxChunks: MAX_BODY_PACING_CHUNKS } : {}) };
  }

  authorizedHttpEntries(challengeId: string | undefined): AuthorizedHttpEntry[] {
    const challenge = this.options.challenges?.find(c => c.id === challengeId);
    if (!challenge) return [];
    const targets = [challenge.target, ...(challenge.extraTargets ?? [])]
      .filter((t): t is NonNullable<typeof t> => !!t && t.protocol !== 'tcp' && typeof t.url === 'string');
    const defaultInsecure = this.deployment.mode !== 'remote-competition';
    return targets.map(t => ({
      url: t.url!,
      allowInsecureTls: t.tls ? t.tls === 'insecure' : defaultInsecure
    }));
  }

  /** V12-3: container paths of the read-only prefetched mounts, sanitized and bounded; host source paths are never read here. */
  prefetchedMountTargets(): string[] {
    const targets = (this.options.toolMounts ?? []).map(m => redactProgressText(m.target, this.options.redactions).slice(0, PREFETCHED_MOUNT_CHARS)).filter(Boolean);
    return [...new Set(targets)].slice(0, PREFETCHED_MOUNTS_MAX);
  }

  /** Any path into the domain-solver closure is configured: an M5 trigger, or a checkpoint grace that ends in closure (V22 §3.2).
   * The solver closure is shown in the state exactly when it can be entered; a checkpoint that only reminds keeps the earlier closure shape. */
  solverClosureConfigured(): boolean {
    const { solverStagnationThreshold, solverClosureReserveMs, solverClosureAfterModelCalls, solverClosureAfterTurnMs, contextClosureMinOutputTokens, solverCheckpointGraceCalls,
      solverCheckpointGraceMs } = this.options.budget;
    return solverStagnationThreshold !== undefined || solverClosureReserveMs !== undefined || solverClosureAfterModelCalls !== undefined || solverClosureAfterTurnMs !== undefined ||
      contextClosureMinOutputTokens !== undefined || solverCheckpointGraceCalls !== undefined || solverCheckpointGraceMs !== undefined;
  }

  /** Any V22 checkpoint trigger is configured; `false` for the compaction trigger is the same as absent. */
  solverCheckpointConfigured(): boolean {
    const b = this.options.budget;
    return b.solverCheckpointAfterModelCalls !== undefined || b.solverCheckpointAfterTurnMs !== undefined || b.solverCheckpointOnCompactionWithoutWorkbook === true
      || b.solverCheckpointHeavyReasoningStreak !== undefined || b.solverCheckpointHeavyReasoningTotalMs !== undefined;
  }

  /** V19 Batch 4a: either warning threshold configured (default off keeps all existing behaviour unchanged). */
  contextPressureConfigured(): boolean {
    return this.options.budget.contextPressureWarnRatio !== undefined || this.options.budget.contextPressureMinMaxTokens !== undefined;
  }

  /** Dispatchable roles of a parent that the product has not disabled; named in role-disabled denials. */
  activeDispatchRoles(parentRole: Role): Role[] { return (DISPATCH[parentRole] ?? []).filter(role => !this.disabledRoles.has(role)); }

  deploymentSnapshot() {
    const { callback: cb, ...rest } = this.deployment;
    return {
      ...rest,
      callback: cb ? {
        policy: cb.policy,
        ...(cb.backend ? { backend: cb.backend } : {}),
        ...(cb.returnPath ? { returnPath: cb.returnPath } : {}),
        ...(cb.bindHost ? { bindHost: cb.bindHost } : {}),
        ...(cb.advertiseHost ? { advertiseHost: cb.advertiseHost } : {}),
        ...(cb.endpointUrl ? { endpointUrl: cb.endpointUrl } : {})
      } : { policy: 'disabled' as const }
    };
  }
}
