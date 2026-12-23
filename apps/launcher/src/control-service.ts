import { ExperienceStore } from './experience-store.js';
import { classifyChildResult, unknownChildResult, type ChildSource, type ChildResult } from './child-result.js';
import { CompletionRequests } from './completion-tools.js';
// Control service (design v1 C): lives in the launcher process, owns the session binding table, the run budget
// ledger, the role capability table and the stop sequence. The product plugin inside OpenCode only forwards hook
// events here and obeys the reply. Every failure path is a denial; denial messages are fixed short codes and never
// contain words OpenCode could classify as retryable.
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createMessageID, isModelAllowedByConfig, type NormalizedCompaction } from '@ctf/opencode-bridge';
import { INTAKE_TOOLS, IntakeRefused, checkMaterialPath, findChallenge, listChallenges, readMaterial } from './intake-tools.js';
import { createHttpTools, HttpRefused, type HttpOperation } from './http-tools.js';
import { HttpLedger } from './http-ledger.js';
import { TargetReachability, type TargetReachabilityChange, type TargetUnreachableSnapshot } from './target-reachability.js';
import { CallbackManager } from './callback-tools.js';
import { knowledgeReadSignalPath } from './offline-knowledge-guidance.js';
import { DEFAULT_REACHABILITY_TIMEOUT_MS } from './challenges.js';
import { computeKnowledgeFunnel } from './knowledge-funnel.js';
import { checkReachable } from './run-prep.js';

/** V12-2: local stop reason of a domain-solver execution that used up its post-closure admissions. */
const SOLVER_CLOSURE_GRACE_EXHAUSTED = 'solver_closure_grace_exhausted';
import { JobManager, JobRefused, ToolContainers, type JobBinding } from './job-tools.js';
import { ArtifactPublisher, type ArtifactSource } from './artifact-tools.js';
import { VerificationResults } from './verification-results.js';
import { CandidatePackages } from './candidate-package-tools.js';
import { ModelReliabilityTracker, continuationSaturated, effectiveModelReliability, modelUsageFinish, parseModelEvent, resolveRequestKind, type ModelCallRecord, type SessionStatusLike } from './model-reliability.js';
import { readWorkspaceBytes, validateWorkspaceArgsShape, WorkspaceRefused, type WorkspaceRoots } from './workspace-tools.js';
import { fingerprintJson, redactProgressText, summarizeToolArgs } from './progress-ledger.js';
import { closingRoundMessage, exploreRoundMessage, type DecisionEndReason, type RoundMode } from './run-lifecycle.js';
import { ROLES, PRODUCT_DISABLED_ROLES, PROCESS_CLOSURE_TOOLS, CHALLENGE_ROLES, STATIC_ANALYST_TOOLS, STATIC_ANALYST_DEFAULT_MAX_CALLS, STATIC_ANALYST_CAP_EXHAUSTED, isRole, NATIVE_TOOL_ROLES, isDispatchTool, normalizeNativeToolArgs, subagentWording, INTAKE_BY_ID, READ_PATH_HINT_WORKSPACE, READ_PATH_HINT_NO_WORKSPACE, CRITIC_SETTLED_READ_GENERIC_HINT, ControlDenied, SOLVER_TOOLS, EXPERIENCE_TOOLS, PROGRESS_TOOLS, MANAGED_TOOLS, SOLVER_CLOSURE_GRACE_DENIAL, STATIC_ANALYST_CAP_DENIAL, RECON_EXHAUSTED_DENIAL, RECON_CLOSURE_DENIAL, ASYNC_JOBS_DENIAL, isAsyncJob, STOP_BLOCKERS, CHALLENGE_PHASES } from './control/policy.js';
import { summarizeUsage, FAMILY_FINGERPRINT_VERSION, familyFingerprint, SALVAGE_LINE_MAX_BYTES, formatSalvageLine, parseCompletionNotice, localStopFor, STOP_READINESS_IDS_MAX, STOP_READINESS_CLOSED_QUESTIONS_MAX,  compactChannels, type CompletionNotice } from './control/execution-facts.js';
import { VERIFIER_TARGET_MAX_BYTES, candidatePreview, fitVerificationTarget, CRITIC_HISTORY_MAX_BYTES, buildCriticHistory, fitCriticHistory, CRITIC_ARTIFACT_PAGE_BYTES, sanitizeCriticArtifactText, HOST_FACTS_MAX_BYTES } from './control/projections.js';
import { AuditView } from './control/audit-view.js';
import { UsageLedger } from './control/usage-ledger.js';
import { AuditLog } from './control/audit-log.js';
import { ControlSettings } from './control/control-settings.js';
import { callbackMaxActivePerSession, checkBudgetRules, httpLimitsOf, isolationTimeouts, normalizeModelContextLimits, targetUnreachableThresholds } from './control/constructor-options.js';
import { DispatchState, resumeDenial } from './control/dispatch-state.js';
import { SolverLifecycle } from './control/solver-lifecycle.js';
import { EvidenceFacts } from './control/evidence-facts.js';
import { ControlFacts } from './control/control-facts.js';
import { ProcessRecorder } from './control/process-recorder.js';
import { ResourceLedger } from './control/resource-ledger.js';
import { KnowledgeCandidates } from './control/knowledge-candidates.js';
import { SkillDelivery } from './control/skill-delivery.js';
import { ContextProjector } from './control/context/projector.js';
import type { ControlHost } from './control/host.js';
import { runSolverTool } from './control/tools/solver-tools.js';
import { runExperienceTool } from './control/tools/experience.js';
import { noteProgress, readProgress } from './control/tools/progress.js';
import { declareChallenge } from './control/tools/assignment.js';
import { readVerification, requestCompletion } from './control/tools/completion.js';
import type { ConsumedDeclaration, Execution, Outside, ParentWakeOp, ReconStop, ReconTurns, Resource, TaskStopResult, AuditRecord, Binding, BindingChannelSnapshot, CandidateReadiness, ChallengeChannelSnapshot, ChallengePhase, ControlOptions, Message, Role, SessionUsage, StopReadiness } from './control/types.js';

export type { Role, DenialCategory, RunBudget, Binding, AuditRecord, SessionUsage, ControlClient, Message, ExecutionSalvageSummary, ControlOptions,
  VerificationTarget, CriticHistoryProjectionEntry, ChallengeChannelSnapshot, BindingChannelSnapshot, StopBlocker, StopReadiness, ChallengePhase, CandidateReadiness } from './control/types.js';
export {
  ROLES, PRODUCT_DISABLED_ROLES, normalizeNativeToolArgs, CRITIC_SETTLED_READ_GENERIC_HINT, ControlDenied, summarizeUsage, SOLVER_TOOLS, EXPERIENCE_TOOLS, PROGRESS_TOOLS, MANAGED_TOOLS,
  FAMILY_FINGERPRINT_VERSION, familyFingerprint, SALVAGE_LINE_MAX_BYTES, formatSalvageLine, parseCompletionNotice, VERIFIER_TARGET_MAX_BYTES, candidatePreview, fitVerificationTarget, CRITIC_HISTORY_MAX_BYTES, buildCriticHistory,
  fitCriticHistory, CRITIC_ARTIFACT_PAGE_BYTES, sanitizeCriticArtifactText, STOP_BLOCKERS, STOP_READINESS_IDS_MAX, STOP_READINESS_CLOSED_QUESTIONS_MAX, CHALLENGE_PHASES, HOST_FACTS_MAX_BYTES, compactChannels,
};
export { DEFAULT_HTTP_LIMITS, DEFAULT_TARGET_UNREACHABLE } from './control/constructor-options.js';
export { MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE, MAX_ACTIVE_PACED_HTTP_PER_RUN } from './control/resource-ledger.js';
/** V3 §2.1.2 #4: per-call bound for cleanup/export SDK calls, independent of the cancel signal. */
export const CLEANUP_SDK_TIMEOUT_MS = 4000;

export class ControlService {
  /** 派單狀態的唯一擁有者；依賴一律延後取值，所以可在其他成員建立前建構。 */
  private readonly dispatch: DispatchState = new DispatchState({
    options: () => this.options,
    settings: () => this.settings,
    audit: { record: (...entry) => this.record(...entry) },
    onExecutionEnded: execution => { this.executionEnded(execution); },
    onExecutionCancelled: execution => { this.solver.discardOutcomes(execution); },
    telemetryOf: execution => this.ledger.telemetry(execution)
  });
  /** 解題生命週期狀態的唯一擁有者（V23 §3）；依賴同樣延後取值。 */
  private readonly solver: SolverLifecycle = new SolverLifecycle({
    options: () => this.options,
    settings: () => this.settings,
    audit: { record: (...entry) => this.record(...entry) },
    dispatch: () => this.dispatch,
    models: () => this.modelReliability,
    stopped: () => Boolean(this.stopReason),
    rootSessionId: () => this.rootId,
    timeReserve: (challenge, now, expiresAt, run) => this.controlFacts.challengeTimeReserve(challenge, now, expiresAt, run)
  });
  /** 證據出處與可見性的唯讀判斷（V23 §2）；依賴一律延後取值。 */
  private readonly evidenceFacts: EvidenceFacts = new EvidenceFacts({
    options: () => this.options,
    settings: () => this.settings,
    audit: () => this.audit,
    auditView: () => this.auditView,
    dispatch: () => this.dispatch,
    ledger: () => this.ledger,
    publicationSnapshot: () => this.publicationSnapshot()
  });
  /** 停止、提醒與題目階段的唯讀判斷（V23 §2）；兩個 snapshot 走 facade 方法，替換後仍然生效。 */
  private readonly controlFacts: ControlFacts = new ControlFacts({
    options: () => this.options,
    settings: () => this.settings,
    audit: () => this.audit,
    auditView: () => this.auditView,
    evidence: () => this.evidenceFacts,
    dispatch: () => this.dispatch,
    solver: () => this.solver,
    ledger: () => this.ledger,
    callbacks: () => this.callbacks,
    reachability: () => this.reachability,
    publicationSnapshot: () => this.publicationSnapshot(),
    completionSnapshot: () => this.completionSnapshot(),
    submissionSnapshot: (run, challenge, judge) => this.completions.submissionSnapshot(run, challenge, judge),
    admitted: () => this.admitted,
    observed: () => this.observed
  });
  /** 過程記錄與學習輸入的唯一擁有者（V23 §3）。 */
  private readonly recorder: ProcessRecorder = new ProcessRecorder({
    options: () => this.options,
    record: (...entry) => this.record(...entry),
    auditEntries: () => this.audit,
    bindings: () => this.bindings,
    dispatch: () => this.dispatch,
    ledger: () => this.ledger,
    solver: () => this.solver,
    evidence: () => this.evidenceFacts,
    skills: () => this.skills,
    publications: () => this.publications,
    packages: () => this.packages,
    roots: binding => this.roots(binding),
    checkReconInQueue: (binding, name) => this.serial(() => this.checkReconTool(binding, name)),
    stopReason: () => this.stopReason,
    executionSnapshot: () => this.executionSnapshot(),
    completionSnapshot: () => this.completionSnapshot(),
    publicationSnapshot: () => this.publicationSnapshot(),
    verificationResultSnapshot: () => this.verificationResultSnapshot()
  });
  readonly bindings: Map<string, Binding> = this.dispatch.bindings;
  private readonly auditLog = new AuditLog(this.bindings, record => { this.options.onAudit?.(record); });
  readonly audit: AuditRecord[] = this.auditLog.entries;
  stopReason?: string;
  rootId?: string;
  admitted = 0;
  /** V3 §2.1.2: per-request reliability facts (evidence/model-calls.json, run.json modelReliability). */
  readonly modelReliability: ModelReliabilityTracker;
  /** Epoch ms of construction; audit `t` is relative to it. */
  readonly startedAt = this.auditLog.startedAt;
  private tail: Promise<unknown> = Promise.resolve();
  private stopping?: Promise<void>;
  private readonly isolationWakeTimeoutMs: number;
  private readonly usage = new UsageLedger(this.bindings);
  private readonly auditView: AuditView;
  private readonly knowledge: KnowledgeCandidates;
  private readonly skills: SkillDelivery;

  /** 資源、job、HTTP 額度與產物來源的唯一擁有者（V23 §3）；HTTP 限額在建構參數驗證時定下，所以在建構子內建立。 */
  private readonly ledger: ResourceLedger;
  /** G §5.6: what http.request actually sent per challenge target. */
  readonly httpLedger: HttpLedger;
  /** G §4.7: judgement of refused connections per challenge target; facts go to the audit, the Coordinator header and run metadata. */
  private readonly reachability: TargetReachability;
  private readonly jobs: JobManager;
  private readonly settings: ControlSettings;
  private readonly callbacks: CallbackManager;
  private readonly publications = new ArtifactPublisher();
  private readonly packages = new CandidatePackages(this.publications);
  private readonly completions:CompletionRequests;
  completionSnapshot(){return this.completions.snapshot();}
  private readonly verificationResults = new VerificationResults();
  verificationResultSnapshot(){return this.verificationResults.snapshot();}
  private verifierExecution(binding:Binding) {
    const e=this.dispatch.runningExecutionOf(binding.sessionID);
    if(!e?.version) throw new ControlDenied('verification version');
    return e as Execution & {version:string};
  }
  /** 交接界線的顯示數字：先在佇列內收下待處理的紀錄更新，再讀事實；兩步須在同一段同步程式碼。 */
  private decisionFacts(e: Execution): ReturnType<ControlFacts['decisionFacts']> {
    this.solver.drainRecordUpdates();
    return this.controlFacts.decisionFacts(e);
  }
  publicationSnapshot() { return this.publications.snapshot(); }
  private source(binding: Binding, kind: ArtifactSource['kind'], resource: string, execution?: string): ArtifactSource {
    const e=execution ?? this.dispatch.runningExecutionOf(binding.sessionID)?.ref;
    if(!e) throw new ControlDenied('artifact execution');
    return {kind, run:this.options.runId ?? 'run', challenge:binding.challengeId!, sessionID:binding.sessionID, execution:e, resource};
  }

  private readonly rootsReady = new Map<string, Promise<void>>();
  private readonly toolContainers?: ToolContainers;
  private readonly context: ContextProjector;
  private readonly port: ControlHost;
  constructor(private readonly options: ControlOptions) {
    this.auditView = new AuditView(this.audit, options);
    this.knowledge = new KnowledgeCandidates(options);
    this.skills = new SkillDelivery(options, this.knowledge, this.auditView, (...entry) => this.record(...entry), () => this.auditLog.seq);
    this.settings = new ControlSettings(options);
    const timeouts = isolationTimeouts(options);
    this.dispatch.setIsolationNoticeAckMs(timeouts.noticeAckMs);
    this.isolationWakeTimeoutMs = timeouts.wakeTimeoutMs;
    this.completions=new CompletionRequests(join(options.workdir,'..','state','completion'),{requireVerification:options.budget.requireVerification===true});
    this.toolContainers = options.toolImage
      ? new ToolContainers({ image: options.toolImage, prefix: `ctf-${options.runId ?? 'run'}`, mounts: options.toolMounts, extraEnv: options.toolEnv })
      : undefined;
    this.jobs = new JobManager({ jobsRoot: join(options.workdir, '..', 'state', 'jobs'), containers: this.toolContainers });
    const httpLimits = httpLimitsOf(options.budget);
    const httpMonotonicNow = options.httpMonotonicNow ?? (() => performance.now());
    this.httpLedger = new HttpLedger(Date.now, httpLimits, httpMonotonicNow);
    this.ledger = new ResourceLedger({
      options: () => this.options,
      audit: { record: (...entry) => this.record(...entry) },
      dispatch: () => this.dispatch,
      solver: () => this.solver,
      httpLedger: () => this.httpLedger,
      publicationSnapshot: () => this.publicationSnapshot()
    }, httpLimits, httpMonotonicNow);
    const unreachableThresholds = targetUnreachableThresholds(options.budget);
    checkBudgetRules(options.budget);
    this.solver.setModelContextLimits(normalizeModelContextLimits(options.modelContextLimits));
    this.modelReliability = new ModelReliabilityTracker(effectiveModelReliability(options.budget), {
      onSettled: r => this.record(r.sessionID, 'model.settled', true, undefined, { admitNo: r.admitNo, outcome: r.outcome, timeoutSource: r.timeoutSource,
        providerErrorClass: r.providerErrorClass, httpStatusCode: r.httpStatusCode, retryAttempts: r.retryAttempts, durationMs: r.durationMs, cancelled: r.cancelled,
        firstActivity: r.firstActivityAt !== null, usage: r.observedUsage.availability }),
      onRetry: f => this.record(f.sessionID, 'model.retry', true, undefined, { admitNo: f.admitNo, attempt: f.attempt, providerErrorClass: f.providerErrorClass, httpStatusCode: f.httpStatusCode }),
      ...(options.budget.heavyReasoningStepMs !== undefined || options.budget.heavyReasoningStepTokens !== undefined ? {
        onRecordUpdated: (r: ModelCallRecord) => { if (r.requestKind === 'primary' && r.executionRef !== undefined) this.solver.queueRecordUpdate(r); } } : {})
    });
    this.reachability = new TargetReachability({ ...unreachableThresholds, now: options.targetClock ?? Date.now, probe: options.targetProbe ?? checkReachable,
      onChange: change => this.recordTargetUnreachable(change) });
    const maxActivePerSession = callbackMaxActivePerSession(options.budget);
    this.callbacks = new CallbackManager({
      config: this.settings.deployment.callback,
      redactions: [...(options.redactions ?? []), ...(options.callbackToken ? [options.callbackToken] : [])],
      token: options.callbackToken,
      backend: options.callbackBackend,
      ...(this.settings.explicitDeploymentMode ? { deploymentMode: this.settings.explicitDeploymentMode } : {}),
      effectiveDeploymentMode: this.settings.deployment.mode,
      allowHttpStatic: Boolean(options.budget.allowCallbackHttpStatic),
      allowRespond: options.budget.allowCallbackRespond === true,
      ...(maxActivePerSession !== undefined ? { maxActivePerSession } : {}),
      // V22 §4.6：只記宿主識別碼與計數；去重由 manager 負責（每題每個計數值至多一次）。
      onStaticStallSignal: ({ challengeId, sessionID, channel, stalledChannels }) => {
        this.record(sessionID, 'callback.static_stall_signal', true, undefined, { challengeId, sessionID, channel, stalledChannels });
      }
    });
    // 必須放在最後：投影與工具模組經 host 取用上面建立的成員。
    this.port = this.host();
    this.context = new ContextProjector(this.port);
  }

  /** 子模組取用 facade 成員的唯一出口。方法一律在呼叫當下走 this，測試在建構後替換成員仍然生效。 */
  private host(): ControlHost {
    const service = this;
    return {
      options: this.options,
      get stopReason() { return service.stopReason; },
      get admitted() { return service.admitted; },
      get observed() { return service.observed; },
      get admittedJobs() { return service.ledger.admittedJobs; },
      get seq() { return service.auditLog.seq; },
      audit: this.audit,
      executions: this.dispatch.executionView,
      get reconTurns() { return service.solver.reconTurnView; },
      get processFailures() { return service.recorder.processFailureView; },
      get preparations() { return service.ledger.preparationView; },
      get outputSources() { return service.ledger.outputSourceView; },
      get fileSources() { return service.ledger.fileSourceView; },
      get verificationJobs() { return service.ledger.verificationJobView; },
      handoffExportOf: noteId => this.recorder.handoffExportOf(noteId),
      registerHandoffExport: (noteId, operation) => { this.recorder.registerHandoffExport(noteId, operation); },
      jobs: this.jobs,
      publications: this.publications,
      verificationResults: this.verificationResults,
      knowledge: this.knowledge,
      skills: this.skills,
      auditView: this.auditView,
      callbacks: this.callbacks,
      completions: this.completions,
      reachability: this.reachability,
      packages: this.packages,
      deployment: this.settings.deployment,
      disabledRoles: this.settings.disabledRoles,
      explicitDeploymentMode: this.settings.explicitDeploymentMode,
      httpBodyPacingEnabled: () => this.settings.httpBodyPacingEnabled(),
      prefetchedMountTargets: () => this.settings.prefetchedMountTargets(),
      live: binding => this.dispatch.live(binding),
      record: (...entry) => this.record(...entry),
      cleaner: store => this.cleaner(store),
      contextSettings: () => this.settings.contextSettings(),
      runningExecutionOf: sessionID => this.dispatch.runningExecutionOf(sessionID),
      turnExecution: binding => this.dispatch.turnExecution(binding),
      verifierExecution: binding => this.verifierExecution(binding),
      contextSnapshot: binding => this.serial(() => this.solver.contextSnapshot(binding)),
      solverClosureConfigured: () => this.settings.solverClosureConfigured(),
      executionSnapshot: () => this.executionSnapshot(),
      resourceSnapshot: () => this.resourceSnapshot(),
      publicationSnapshot: () => this.publicationSnapshot(),
      visiblePublications: (binding, run) => this.evidenceFacts.visiblePublications(binding, run),
      auditProvenance: (run, challenge, rows) => this.evidenceFacts.auditProvenance(run, challenge, rows),
      challengeTimeReserve: (challenge, now) => this.controlFacts.challengeTimeReserve(challenge, now),
      channelCapabilities: (binding, challengeId) => this.controlFacts.channelCapabilities(binding, challengeId),
      challengePhase: challengeId => this.controlFacts.challengePhase(challengeId),
      hostFacts: (ids, now) => this.controlFacts.hostFacts(ids, now),
      resolveDispatchReferences: (binding, store, challengeId, clean, wbRows) => this.evidenceFacts.resolveDispatchReferences(binding, store, challengeId, clean, wbRows),
      roots: binding => this.roots(binding),
      initializeRoots: binding => this.initializeRoots(binding),
      createRoots: (binding, roots) => this.createRoots(binding, roots),
      criticArtifactRead: (binding, name) => this.criticArtifactRead(binding, name),
      checkReconTool: (binding, name) => this.checkReconTool(binding, name),
      checkVisibleRef: (binding, run, ref) => this.evidenceFacts.checkVisibleRef(binding, run, ref),
      source: (binding, kind, resource, execution) => this.source(binding, kind, resource, execution),
      publishedBytes: (binding, run, path) => this.publishedBytes(binding, run, path),
      httpAdapter: (binding, roots) => this.httpAdapter(binding, roots),
      httpHopHooks: (binding, target) => this.httpHopHooks(binding, target),
      jobBinding: (binding, roots) => this.jobBinding(binding, roots),
      settleResource: (...entry) => this.ledger.settleResource(...entry),
      setJob: (operation, job) => this.ledger.setJob(operation, job),
      setOutcome: (operation, outcome) => this.ledger.setOutcome(operation, outcome),
      addOutputKey: (operation, key) => this.ledger.addOutputKey(operation, key),
      recordOutput: (ref, output) => this.ledger.recordOutput(ref, output),
      recordFileSource: (key, file) => this.ledger.recordFileSource(key, file),
      recordVerificationJob: (job, verification) => this.ledger.recordVerificationJob(job, verification),
      recordPreparation: (handle, preparation) => this.ledger.recordPreparation(handle, preparation),
      markExplicitPublished: ref => this.ledger.markExplicitPublished(ref),
      pauseProcess: (binding, callID) => this.recorder.pauseProcess(binding, callID),
      notePublished: (execution, ref) => this.ledger.notePublished(execution, ref),
      resetSolverStreak: (sessionID, artifactSha256) => this.solver.resetSolverStreak(sessionID, artifactSha256),
      candidateReadiness: (challenge, version) => this.candidateReadiness(challenge, version),
      verificationResultSnapshot: () => this.verificationResultSnapshot(),
      serial: fn => this.serial(fn),
      checkExperience: (binding, name) => this.checkExperience(binding, name),
      processScope: (binding, body) => this.recorder.processScope(binding, body),
      coordinatorNote: (binding, body) => this.recorder.coordinatorNote(binding, body),
      isValidEvidenceRef: (run, challenge, store, ref) => this.evidenceFacts.isValidEvidenceRef(run, challenge, store, ref),
      challengeRefKinds: (run, challenge) => this.ledger.challengeRefKinds(run, challenge),
      recordWorkbookEntry: (sessionID, store, challenge, args, note) => this.recorder.recordWorkbookEntry(sessionID, store, challenge, args, note),
      checkProgress: (binding, name) => this.checkProgress(binding, name),
      httpBounds: () => this.settings.httpBounds(),
      usageSnapshot: () => this.usageSnapshot(),
      progressChannels: binding => this.controlFacts.progressChannels(binding),
      skillRefsHintState: (role, challenge) => this.evidenceFacts.skillRefsHintState(role, challenge),
      latestPackages: () => this.evidenceFacts.latestPackages(),
      stopAndReportFacts: (binding, note, now) => this.controlFacts.stopAndReportFacts(binding, note, now),
      coordinatorNoteWarnings: (binding, note) => this.controlFacts.coordinatorNoteWarnings(binding, note),
      markSkipReviewWithActiveChannels: () => { this.solver.markSkipReviewWithActiveChannels(); },
      setLastStopReasonCode: code => { this.solver.setLastStopReasonCode(code); },
      checkDeclaration: (binding, raw, assigning) => this.dispatch.checkDeclaration(binding, raw, assigning),
      setDeclaration: (parent, role, record) => this.dispatch.setDeclaration(parent, role, record),
      deleteDeclaration: (parent, role) => this.dispatch.deleteDeclaration(parent, role),
      closuresSinceReview: challenge => this.auditView.closuresSinceReview(challenge),
      criticReviewRecommended: (challenge, now, run) => this.controlFacts.criticReviewRecommended(challenge, now, run),
      checkVerification: r => this.checkVerification(r)
    };
  }

  callbackSnapshot() { return this.callbacks.snapshot(); }
  deploymentSnapshot() { return this.settings.deploymentSnapshot(); }
  async closeCallbacks(): Promise<void> { await this.callbacks.closeAll(); }

  /** Per challenge: the latest target.unreachable fact and whether it still holds; `{}` when none occurred. */
  targetUnreachableSnapshot(): TargetUnreachableSnapshot { return this.reachability.snapshot(); }
  private recordTargetUnreachable(change: TargetReachabilityChange): void {
    const { fact } = change;
    this.record(change.source, 'target.unreachable', true, undefined, { state: change.state, challenge: change.challengeId, origin: fact.origin, count: fact.count,
      firstSeenAt: fact.firstSeenAt, confirmedAt: fact.confirmedAt, ...(change.clearedAt === undefined ? {} : { clearedAt: change.clearedAt }) });
  }

  /** V3 §2.1.2: sanitized plugin lifecycle fact; bound sessions only. */
  private modelEvent(sessionID: string, body: Record<string, unknown>): void {
    if (!this.bindings.has(sessionID)) return;
    const event = parseModelEvent(body);
    if (event) this.modelReliability.event(sessionID, event, Date.now());
  }
  /** Reliability stop reason for the launcher loop (checked after user cancel, deadline and budget). */
  checkModelReliability(statuses: Readonly<Record<string, SessionStatusLike | undefined>> | undefined, now = Date.now()) { return this.modelReliability.check(statuses, now); }
  /** V4 §2.5: graded reliability decision (`stop_run` or `isolate_child`); without `rootSessionId` every failure stops the run. */
  checkModelReliabilityDetailed(statuses: Readonly<Record<string, SessionStatusLike | undefined>> | undefined, now = Date.now(), options: { rootSessionId?: string } = {}) {
    return this.modelReliability.checkDetailed(statuses, now, options);
  }
  /**
   * V4 §2.5: stops one non-root child after an isolated reliability failure while the run continues. Its published artifacts,
   * packages and workbook stay untouched; the stop facts are handed back once through the existing native notice paths.
   */
  isolateChildReliabilityStop(sessionID: string, reason: string, signal?: AbortSignal): Promise<TaskStopResult | undefined> {
    const existing = this.dispatch.isolation(sessionID);
    if (existing) return existing;
    const target = this.bindings.get(sessionID);
    if (!target || target.via === 'root' || sessionID === this.rootId || target.state !== 'active') return Promise.resolve(undefined);
    const localReason = 'child_' + reason;
    const isolated = this.serial(() => {
      const binding = this.bindings.get(sessionID);
      if (!binding || binding.state !== 'active' || this.stopReason) return undefined;
      const execution = this.dispatch.latestActiveExecutionOfChild(sessionID);
      if (execution) {
        this.dispatch.setLocalStop(execution, 'reliabilityStop', this.localStop(execution, binding, localReason));
        this.dispatch.releaseParentWait(execution, localReason);
      }
      const stopped = this.stopChild(binding, !execution);
      if (execution) this.dispatch.beginSalvage(execution, stopped);
      return { execution, stopped };
    }).then(async step => {
      if (!step) return undefined;
      const { execution } = step;
      try {
        const result = await step.stopped;
        if (execution?.reliabilityStop) execution.reliabilityStop.result = result;
        this.record(sessionID, 'model.child_isolated', true, undefined, { reason: localReason, role: target.role, challenge: target.challengeId ?? null,
          ref: execution?.ref ?? null, mode: execution?.mode ?? null, refs: execution?.reliabilityStop?.refs.length ?? 0,
          isolatedStops: this.modelReliability.isolatedChildStops, stopState: result.state, sessionAbort: result.sessionAbort, resources: result.resources,
          ...(execution?.salvageSealed ? { salvage: execution.salvageSealed } : {}) });
        return result;
      } catch (error) {
        if (execution?.salvageSealed) this.record(sessionID, 'model.child_isolated', false, 'stop failed', { reason: localReason, role: target.role, challenge: target.challengeId ?? null,
          ref: execution.ref, mode: execution.mode, refs: execution.reliabilityStop?.refs.length ?? 0, isolatedStops: this.modelReliability.isolatedChildStops, salvage: execution.salvageSealed });
        throw error;
      } finally {
        if (execution?.mode === 'background' && execution.isolationNotice !== undefined)
          await this.wakeStoppedChildParent(execution, sessionID, localReason, { role: target.role, challenge: target.challengeId ?? null }, 'model.child_isolated.wake', signal);
      }
    });
    this.dispatch.setIsolation(sessionID, isolated);
    return isolated;
  }
  /** Stop facts of one execution: the reason and the refs this execution itself published for the bound challenge in this run (V14: not those of an earlier turn of the session, nor automatic history snapshots). */
  private localStop(execution: Execution, binding: Binding, reason: string): ReconStop {
    const published = this.ledger.publishedBy(execution.ref);
    return { reason, refs: published ? this.publicationSnapshot().filter(p => published.has(p.ref) && p.source.sessionID === binding.sessionID &&
      p.source.run === execution.run && p.source.challenge === binding.challengeId).map(p => p.ref) : [] };
  }
  /**
   * V6.1 §1.1 step 4 (V12-2: shared with the post-closure cap): wakes the idle parent of a locally stopped background child through the
   * public SDK `promptAsync`, reusing the native notice format so the plugin's existing hooks carry it. Writes exactly one `op` record
   * per stop, never duplicates a native notice that already arrived, never downgrades `delivered`, and never throws or stops the run.
   */
  private async wakeStoppedChildParent(e: Execution, childSessionID: string, localReason: string, who: { role: Role; challenge: string | null }, op: ParentWakeOp, signal?: AbortSignal): Promise<void> {
    const wake = (outcome: 'sent' | 'already_delivered' | 'unavailable' | 'failed' | 'skipped', allow = true, reason?: string) =>
      this.record(childSessionID, op, allow, reason, { ref: e.ref, role: who.role, challenge: who.challenge, reason: localReason, outcome });
    let plan: { parentID: string; parentRole: Role; childID: string; wakeMessageID: string } | undefined;
    try {
      plan = await this.serial(() => {
        if (e.isolationNotice === 'delivered' || Boolean(e.noticeMessageID) || e.delivery !== 'stop_reply') { this.dispatch.markNoticeDelivered(e); wake('already_delivered'); return undefined; }
        const parent = this.bindings.get(e.parent);
        if (this.stopReason || signal?.aborted || !parent || parent.state !== 'active') { this.dispatch.markNoticeFailed(e); wake('skipped'); return undefined; }
        if (typeof this.options.client.session?.promptAsync !== 'function') { this.dispatch.markNoticeFailed(e); wake('unavailable', false, 'wake unavailable'); return undefined; }
        const wakeMessageID = createMessageID();
        this.dispatch.setWakeMessage(e, wakeMessageID);
        return { parentID: e.parent, parentRole: parent.role, childID: e.childID!, wakeMessageID };
      });
    } catch {
      this.dispatch.failPendingNotice(e);
      return;
    }
    if (!plan) return;
    const what = op === 'solver.closure.cap.wake' ? `Host stopped background child session after its closure hand-back allowance was used up (${localReason}); not a model failure.`
      : op === 'static_analyst.cap.wake' ? `Host stopped background child session after its model-call allowance was used up (${localReason}); not a model failure.`
      : `Host isolated background child session (${localReason}).`;
    const salvage = this.dispatch.salvageLine(e);
    // V15: the native v2 background notice shape, delivered as a synthetic inbox message (never a user prompt).
    const text = `<background-result kind="subagent" sessionID="${plan.childID}" state="error" description="[ctf:${e.ref}]">\n${what} Check workbook, publications and remaining budget before deciding next step.${salvage ? `\n${salvage}` : ''}\n</background-result>`;
    let outcome: 'sent' | 'failed' | 'skipped';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const timeoutSignal = AbortSignal.timeout(this.isolationWakeTimeoutMs);
      const wakeSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
      // `session.status` must check the woken parent's inbox, so a queued wake is never settled as an idle parent.
      this.options.client.track?.(plan.parentID);
      const prompt = Promise.resolve().then(() => this.options.client.session.promptAsync({ sessionID: plan.parentID, agent: plan.parentRole,
        messageID: plan.wakeMessageID, parts: [{ type: 'text', synthetic: true, text }] }, { throwOnError: true, signal: wakeSignal }));
      prompt.catch(() => undefined);
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('wake result unknown')), this.isolationWakeTimeoutMs); });
      const aborted = new Promise<'aborted'>(resolve => {
        if (!signal) return;
        if (signal.aborted) { resolve('aborted'); return; }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      });
      outcome = await Promise.race([prompt.then(() => 'sent' as const), timeout, aborted]) === 'sent' ? 'sent' : 'skipped';
    } catch { outcome = signal?.aborted || this.stopReason ? 'skipped' : 'failed'; }
    finally { clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); }
    try {
      await this.serial(() => {
        if (outcome === 'sent') { this.dispatch.sendPendingNotice(e); wake('sent'); }
        else { this.dispatch.failPendingNotice(e); if (outcome === 'skipped') wake('skipped'); else wake('failed', false, 'wake failed'); }
      });
    } catch { this.dispatch.failPendingNotice(e); }
  }
  /** Final message export: binds ids and backfills usage; never changes a settled outcome. */
  observeModelMessages(sessionID: string, messages: ReadonlyArray<{ info: object }>, now = Date.now()): void {
    if (this.bindings.has(sessionID)) this.modelReliability.observeMessages(sessionID, messages, now);
  }
  modelCallSnapshot() { return this.modelReliability.snapshot(); }
  /**
   * V18 WP-P1: one `model.usage` fact per admitNo from the final snapshot. Called after the final message observation and the RPC shutdown and
   * before `progress.finalize()`; a repeated call writes nothing new. A reported 0 stays 0; a usage the tracker could not bind stays unavailable.
   */
  recordModelUsage(): number {
    let written = 0;
    for (const r of this.modelReliability.snapshot()) {
      if (!this.usage.claimUsageRecord(r.admitNo)) continue;
      const reported = r.observedUsage.availability === 'reported';
      // V19 A1: the prompt-usage and request max-tokens fields are appended after the seven V18 fields; none feeds back into the budget.
      const prompt = r.promptUsage, limits = r.requestMaxTokens;
      this.record(r.sessionID, 'model.usage', true, undefined, { admitNo: r.admitNo, finish: modelUsageFinish(r.finish), availability: r.observedUsage.availability,
        input: reported ? r.observedUsage.input : null, output: reported ? r.observedUsage.output : null, reasoning: reported ? r.observedUsage.reasoning : null,
        maxOutputTokens: this.usage.admissionCapOf(r.admitNo) ?? null,
        promptAvailability: prompt?.availability ?? 'unavailable', cacheRead: prompt?.cacheRead ?? null, cacheWrite: prompt?.cacheWrite ?? null,
        promptTokens: prompt?.promptTokens ?? null, requestKind: r.requestKind ?? 'unknown', maxTokensAvailability: limits?.availability ?? 'unobserved',
        engineMaxTokens: limits?.engineMaxTokens ?? null, effectiveMaxTokens: limits?.effectiveMaxTokens ?? null });
      written++;
    }
    return written;
  }
  modelReliabilitySummary(finalStatus: string, stopReason: string | null | undefined) { return this.modelReliability.summary(finalStatus, stopReason); }

  /** Removes every per-session tool container; call after all jobs have been stopped at the end of the run. */
  async releaseToolContainers(): Promise<void> {
    await this.jobs.cancelAll();
    await this.toolContainers?.removeAll();
  }

  executionSnapshot() { return this.dispatch.executionSnapshot(); }
  hasOutstandingWork(status: Record<string, { type: string }>, now = Date.now()): boolean {
    return this.dispatch.hasOutstandingWork(now) || this.ledger.hasUnsettled();
  }

  httpLedgerSnapshot() { return this.httpLedger.snapshot(); }
  private httpTarget(binding: Binding): string | undefined { return this.settings.authorizedHttpEntries(binding.challengeId)[0]?.url; }
  /** `published/<ref>.bin` workspace path to the bytes of a publication this session may see. Deliberately not async: the shape and visibility checks throw synchronously, before the single await of the caller. */
  private publishedBytes(binding: Binding, run: string, path: string) {
    const match = /^published\/([\w-]+)\.bin$/.exec(path);
    if (!match) throw new ControlDenied('artifact source');
    this.evidenceFacts.checkVisibleRef(binding, run, match[1]);
    return this.publications.bytes(run, binding.challengeId!, match[1]);
  }
  /** Host hop accounting shared by http.request and http.batch: ledger and reachability facts are bound to the challenge, never taken from model args. */
  private httpHopHooks(binding: Binding, target: string): Pick<HttpOperation, 'onHop' | 'admitHop'> {
    const challengeId = binding.challengeId!;
    return {
      onHop: (event, detail, hopOrigin) => {
        const origin = hopOrigin ?? new URL(target).origin;
        if (event === 'started') this.httpLedger.hopStarted(challengeId);
        else if (event === 'responded') { this.httpLedger.hopResponded(challengeId); this.reachability.responded(challengeId, binding.sessionID, hopOrigin); }
        else if (detail) this.reachability.refused(challengeId, { origin, address: detail.address, port: detail.port, source: binding.sessionID,
          probeTimeoutMs: this.options.challenges?.find(c => c.id === challengeId)?.reachability?.timeoutMs ?? DEFAULT_REACHABILITY_TIMEOUT_MS });
      },
      admitHop: origin => {
        const admission = this.ledger.admitHttpHop(origin ?? target);
        if (typeof admission === 'string') this.httpLedger.hopRejected(challengeId, admission);
        return admission;
      }
    };
  }
  private httpAdapter(binding: Binding, roots: WorkspaceRoots): { adapter: ReturnType<typeof createHttpTools>; target: string } {
    const entries = this.settings.authorizedHttpEntries(binding.challengeId);
    const target = entries[0]?.url;
    if (!target) throw new ControlDenied('http target');
    let adapter = this.ledger.httpAdapterOf(binding.sessionID);
    if (!adapter) {
      const jar = this.ledger.cookieJar(binding.challengeId!);
      const run = this.options.runId ?? 'run';
      const challengeId = binding.challengeId!;
      const remoteMode = this.settings.deployment.mode === 'remote-competition';
      adapter = createHttpTools({
        target,
        authorizedTargets: entries,
        defaultTlsStrict: remoteMode,
        enforceHostHeaderScope: remoteMode,
        jar,
        workDir: roots.workDir,
        redactions: this.options.redactions,
        readBody: (path, maxBytes) => readWorkspaceBytes(roots, path, maxBytes, {
          sizeCode: 'body',
          readPublished: async ref => (await this.publications.bytes(run, challengeId, ref)).bytes
        })
      });
      this.ledger.rememberHttpAdapter(binding.sessionID, adapter);
    }
    return { adapter, target };
  }
  resourceSnapshot() { return this.ledger.resourceSnapshot(); }
  private serial<T>(fn: () => T): Promise<T> {
    const result = this.tail.then(() => { this.solver.drainRecordUpdates(); return fn(); }); this.tail = result.catch(() => undefined); return result;
  }

  /** Root session is bound by the launcher itself before the start message is sent. */
  bindRoot(sessionID: string): void {
    if (this.rootId) throw new Error('root session already bound');
    this.rootId = sessionID;
    this.dispatch.addBinding({ sessionID, role: 'coordinator', parentID: null, via: 'root', scope: 'run',
      expiresAt: this.options.expiresAt, state: 'active', boundAt: Date.now() });
    this.record(sessionID, 'bind', true, undefined, { role: 'coordinator', via: 'root' });
  }

  /** Only trusted state transitions use the queue. SDK, filesystem and resource waits happen outside it. */
  async handle(sessionID: string, operation: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    try {
      if (!sessionID || !/^[\w.-]{1,128}$/.test(sessionID)) throw new ControlDenied('unbound session');
      if (!['chat.message', 'model.call', 'model.event', 'tool.before', 'tool.execute', 'tool.after', 'task.event', 'process.event', 'context.prepare'].includes(operation)) throw new ControlDenied('unknown operation');
      // V3 §2.1.2: observation only, outside the queue; unbound sessions and unknown payloads are ignored, never bound or denied.
      if (operation === 'model.event') { this.modelEvent(sessionID, body); return { recorded: true }; }
      // A tool call means the model turn already produced output: settle its call so a slow tool never counts as a model timeout.
      if (operation === 'tool.before' || operation === 'tool.execute') this.modelReliability.toolStarted(sessionID, Date.now());
      if (operation === 'process.event') { await this.recorder.processEvent(sessionID, body); return { recorded:true }; }
      if (operation === 'task.event') return await this.serial(() => this.dispatch.taskEvent(sessionID, body));
      // R2-03: a same-ID replay of an accepted completion notice returns the first reply unchanged and redoes no transition.
      const replayKey = operation === 'chat.message' && typeof body.messageID === 'string' && body.messageID ? `${sessionID}\0${body.messageID}` : undefined;
      const cachedReply = replayKey !== undefined ? this.dispatch.completionReply(replayKey) : undefined;
      if (cachedReply) {
        if (this.stopReason) throw new ControlDenied('run stopped');
        this.record(sessionID, 'task.completion.replayed', true, undefined, { messageID: body.messageID, refs: cachedReply.completionDisplays.map(d => d.ref) });
        return structuredClone(cachedReply);
      }
      // Runtime-synthetic native completion is consumed once before admission; stopped runs retain it without waking.
      const completion = operation === 'chat.message' ? await this.receiveCompletion(sessionID, body) : { refs: [], replayed: new Set<string>() };
      const completionRefs = completion.refs;
      let binding: Binding | undefined;
      if (operation !== 'tool.after') {
        const hookAgent = typeof body.agent === 'string' ? body.agent : undefined;
        binding = this.bindings.get(sessionID) ?? await this.bindFromSdk(sessionID, hookAgent);
        this.dispatch.live(binding);
        if (this.settings.disabledRoles.has(binding.role)) throw new ControlDenied('dispatch', 'role disabled');
        if (binding.challengeId) await this.initializeRoots(binding);
        if ((operation === 'tool.before' && body.tool === 'ctf_task_stop' || operation === 'tool.execute' && body.tool === 'task.stop') && binding.role === 'coordinator') {
          const childID = (body.args as {task_id?: string} | undefined)?.task_id;
          const execution = this.dispatch.executionForChild(sessionID, childID);
          if (childID && !this.bindings.has(childID) && execution) await this.bindFromSdk(childID, execution.role);
        }
        if (hookAgent !== undefined && hookAgent !== binding.role) throw new ControlDenied('agent mismatch');
        if (operation === 'model.call') {
          try { await this.refreshObserved(); } catch { throw new ControlDenied('usage unavailable'); }
        }
        if (operation === 'tool.before' && body.tool === 'read') {
          // Reject closure before path I/O as well as again in the serialized tool precheck.
          await this.serial(() => { this.dispatch.live(binding!); this.checkReconTool(binding!, 'read'); });
          const readPath = await this.checkReadPath(normalizeNativeToolArgs('read', body.args), binding!.role);
          // V3 §2.2.3 usedSignals: an admitted native read of a Skill file (relative to the skill root); other paths are not recorded.
          const signalPath = knowledgeReadSignalPath(readPath);
          if (signalPath) this.record(sessionID, 'knowledge.signal', true, undefined, { tool: 'read', path: signalPath });
        }
      }
      await this.recorder.recordProcess(binding, operation, body, 'running');
      const prepared = await this.serial(() => {
        if (signal?.aborted) throw new ControlDenied('rpc abandoned');
        if (operation === 'tool.after') return this.toolAfter(sessionID, body);
        if (this.stopReason) throw new ControlDenied('run stopped');
        this.dispatch.live(binding!);
        switch (operation) {
          case 'chat.message': {
            this.dispatch.freezeChildSource(binding!, body);
            this.dispatch.freezeSyncSource(binding!, body);
            const completionDisplays = completionRefs.map(ref => {
              const e = this.dispatch.executionView.get(ref)!;
              const child = e.childID ? this.bindings.get(e.childID) : undefined;
              const localStop = localStopFor(e);
              // A same-ID replay may find its notice already consumed by a model request; that is not a new delivery.
              const deliverable = e.delivery === 'queued' || completion.replayed.has(ref) && e.delivery === 'consumed';
              if (e.parent !== sessionID || e.noticeMessageID !== body.messageID || !deliverable || !child || child.state !== 'active' && !localStop || Date.now() >= child.expiresAt) throw new ControlDenied('completion correlation');
              const f = e.resultFacts!, salvage = this.dispatch.deliveredSalvage(ref);
              return { ref: e.ref, role: e.role, completeness: f.completeness, reason: f.reason, finish: f.finish, textChars: f.completeness === 'unknown' ? null : f.textChars, source: e.source.status,
                decisionFacts: this.decisionFacts(e), ...(localStop ? { localStop } : {}), ...(salvage ? { salvage } : {}) };
            });
            if (!completionDisplays.length) return { bound: true };
            const reply = { bound: true, completionDisplays };
            if (replayKey !== undefined) this.dispatch.rememberCompletionReply(replayKey, reply);
            return reply;
          }
          case 'context.prepare': return {execute:()=>this.context.prepareContextSerialized(binding!,body,signal)};
          case 'model.call': {
            // Fail closed: a failed projection is never replaced by a stale state on the outbound request.
            if(this.context.state.projectionFailures.has(sessionID))throw new ControlDenied('context projection unavailable');
            const pendingCutoff=this.skills.pendingCutoff();
            const {details:deliveries,keys:deliveryKeys}=this.context.contextDeliveries(sessionID,body.contextDeliveries);
            const admitted=this.admit(binding!,body);
            // V18 WP-P5: bytes of the host projections presented with this request only; never the provider request size.
            this.usage.setAdmissionProjectionBytes(admitted.admitNo,deliveries.reduce((sum,d)=>sum+(typeof d.bytes==='number'?d.bytes:0),0));
            // V19 A1: request facts are observation only; the tracker resolves them against the host cap and never feeds them back into admission.
            // V19 Batch 4a: bind the running execution of this exact child+role; root or ambiguous turns stay unbound.
            const turn = this.dispatch.turnExecution(binding!);
            const executionRef = turn && turn.role === binding!.role ? turn.ref : undefined;
            this.modelReliability.start({admitNo:admitted.admitNo,sessionID,role:binding!.role,provider:body.provider,model:body.model,userMessageID:body.messageID,
              hostCap:admitted.maxOutputTokens,requestMaxTokensObserved:body.requestMaxTokensObserved,engineMaxTokens:body.engineMaxTokens,
              engineMaxTokensInvalid:body.engineMaxTokensInvalid,requestKind:body.requestKind,executionRef},Date.now());
            // After start(): this call is counted and the compaction it superseded is confirmed.
            this.solver.admitSolverCheckpoint(binding!,admitted.admitNo,body.requestKind,deliveries,Date.now());
            this.skills.commitPendingSkillRefs(sessionID,deliveryKeys,pendingCutoff);
            if(deliveries.length)this.context.state.presentedSessions.add(sessionID);
            for(const detail of deliveries)this.record(sessionID,'context.presented',true,undefined,{...detail,delivery:'model_request',admitNo:admitted.admitNo});
            return admitted;
          }
          case 'tool.before': return this.toolBefore(binding!, body);
          default: return this.executeManaged(binding!, body, signal);
        }
      });
      const result = prepared && typeof prepared === 'object' && 'execute' in prepared ? await (prepared as Outside).execute() : prepared;
      await this.recorder.recordProcess(binding, operation, body, 'completed', result);
      // Admission-time observation only (what chat.params reported), not upstream completion or billing; the plugin still gets `result` unchanged.
      this.record(sessionID, operation, true, undefined, operation === 'model.call' ? { ...(result as Record<string, unknown>),
        hostProjectionBytes: this.usage.admissionProjectionBytesOf((result as { admitNo: number }).admitNo) ?? 0,
        observedProvider: typeof body.provider === 'string' && body.provider ? body.provider : null,
        observedModel: typeof body.model === 'string' && body.model ? body.model : null,
        // V19 A1: only a legal kind sent by the plugin is recorded; an old RPC keeps its exact pre-V19 audit shape (no `unknown` invented here).
        ...(resolveRequestKind(body.requestKind) !== 'unknown' ? { requestKind: body.requestKind } : {}) } : { tool: body.tool, callID: body.callID, result: 'returned' });
      return result;
    } catch (error) {
      if (operation === 'context.prepare') this.context.state.projectionFailures.add(sessionID);
      if (operation === 'model.call') this.skills.clearAttemptedPendingSkillRefs(sessionID, body.contextDeliveries);
      try { await this.recorder.recordProcess(this.bindings.get(sessionID), operation, body, 'error', {error:String(error)}); } catch { /* preserve original failure; no side effect has been newly admitted */ }
      const denied = error instanceof ControlDenied ? error : new ControlDenied(error instanceof HttpRefused || error instanceof JobRefused || error instanceof WorkspaceRefused ? error.code : 'control error', String(error),
        error instanceof WorkspaceRefused ? error.hint : undefined);
      this.record(sessionID, operation, false, denied.auditMessage, { tool: body.tool, callID: body.callID, error: denied.detail,
        ...(operation === 'tool.before' || operation === 'tool.execute' ? { denialCategory: denied.category } : {}) }); throw denied;
    }
  }
  private checkExperience(binding:Binding,name:string) {
    if(!this.options.experienceStore)throw new ControlDenied('experience storage unavailable');
    // recon.note: Recon writes decisions/handoffs; the Solver writes workbook entries only; the Coordinator (no bound challenge) writes
    // questions for a named challenge of this run. The args are checked in executeManaged. Verifier stays independent.
    const noteByCoordinator=name==='recon.note'&&binding.role==='coordinator';
    if(name.startsWith('recon.')&&!noteByCoordinator&&(!binding.challengeId||!(name==='recon.read'?['recon','domain-solver','engineer']:['recon','domain-solver']).includes(binding.role)))throw new ControlDenied('tool not permitted');
    if(name.startsWith('experience.')&&!['recon','domain-solver','engineer','reference','static-analyst'].includes(binding.role))throw new ControlDenied('tool not permitted');
    this.checkReconTool(binding,name);
  }
  /** Presentation-time cleaner: the experience store's secret scrub (when there is a store), then the run's registered redactions. */
  private cleaner(store: ExperienceStore | undefined): (text: string) => string { return text => redactProgressText(store ? String(store.clean(text)) : text, this.options.redactions); }
  learningInputs(onlySettledSolved=false) { return this.recorder.learningInputs(onlySettledSolved); }

  /** Mark first, then abort, so an in-flight tool call is refused at its next hook (C design section 6). */
  stopAll(reason: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopReason = reason;
    this.modelReliability.finalizeAll(reason, Date.now());
    this.dispatch.markAllStopped();
    this.record(this.rootId ?? '', 'stop_marked', true, undefined, { reason, sessions: [...this.bindings.keys()] });
    const resources = this.cancelResources();
    this.stopping = (async () => {
      await resources;
      const all = new Set(this.bindings.keys());
      // Visit incrementally: one failing subtree must not discard already discovered siblings.
      const visited = new Set<string>();
      const visit = async (id: string): Promise<void> => {
        if (visited.has(id)) return;
        visited.add(id);
        try {
          // Cleanup SDK calls are bounded independently of any run/cancel signal (V3 §2.1.2 #4).
          const children = (await this.options.client.session.children({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
          if (!children) throw new Error('children unavailable');
          for (const child of children) {
            all.add(child.id);
            await visit(child.id);
          }
        } catch (error) { this.record(id, 'stop_enumerated', false, 'session enumeration failed', String(error)); }
      };
      if (this.rootId) await visit(this.rootId);
      this.record(this.rootId ?? '', 'stop_enumerated', true, undefined, { sessions: [...all] });
      await Promise.all([...all].map(id => this.dispatch.childStop(id) ?? this.abortSession(id, CLEANUP_SDK_TIMEOUT_MS)));
    })();
    return this.stopping;
  }

  /** Withdraw one child; its later hooks are refused. */
  async revoke(sessionID: string): Promise<void> {
    const binding = this.bindings.get(sessionID);
    if (!binding || binding.via === 'root') throw new Error('only a bound child can be revoked');
    await this.stopChild(binding, true);
  }

  private stopChild(child: Binding, forceRevoke = false): Promise<TaskStopResult> {
    const existing = this.dispatch.childStop(child.sessionID); if (existing) return existing;
    const execution = this.dispatch.latestExecutionOfChild(child.sessionID);
    if (!forceRevoke && execution && (execution.state === 'completed' || execution.state === 'failed')) return Promise.resolve({ state: execution.state, resources: this.resourceSnapshot().some(r => r.sessionID === child.sessionID && r.state !== 'settled') ? 'unknown' : 'settled', sessionAbort: 'not_required', executionRef: execution.ref });
    if (execution && this.dispatch.cancelForStop(execution)) { this.solver.discardOutcomes(execution); this.record(child.sessionID, 'task.cancel', true, undefined, { ref: execution.ref, callID: execution.callID }); }
    this.dispatch.markRevoked(child);
    this.dispatch.clearDispatchState(child.sessionID);
    this.record(child.sessionID, 'revoke', true);
    const stopped = (async (): Promise<TaskStopResult> => {
      await this.cancelResources(child.sessionID);
      const confirmed = await this.abortSession(child.sessionID, 4000);
      const resources = this.resourceSnapshot().some(r => r.sessionID === child.sessionID && r.state !== 'settled') ? 'unknown' : 'settled';
      const result: TaskStopResult = { executionRef: execution?.ref, state: resources === 'settled' && confirmed ? 'stopped' : 'unknown', resources, sessionAbort: confirmed ? 'confirmed' : 'unknown' };
      this.record(child.sessionID, 'task.stop.result', result.state === 'stopped', undefined, result);
      return result;
    })();
    this.dispatch.setChildStop(child.sessionID, stopped); return stopped;
  }

  private async abortSession(sessionID: string, timeoutMs?: number): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const abort = this.options.client.session.abort({ sessionID }, { throwOnError: true, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
      const result = timeoutMs ? await Promise.race([abort, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('abort result unknown')), timeoutMs); })]) : await abort;
      if (result.data !== true) throw new Error('abort result unavailable or refused');
      this.record(sessionID, 'aborted', true); return true;
    } catch (error) { this.record(sessionID, 'aborted', false, 'abort failed', String(error)); return false; } finally { clearTimeout(timeout); }
  }

  /** Refreshes the observed token count and stops the run once the limit is reached. */
  async checkBudget(signal?: AbortSignal): Promise<void> {
    if (this.stopReason) return;
    await this.refreshObserved(signal);
    if (this.observed >= this.options.budget.maxObservableTokens) {
      this.record(this.rootId ?? '', 'budget_reached', true, undefined, { observedTokens: this.observed });
      void this.stopAll('budget');
    }
  }

  get observed(): number { return this.usage.observed; }

  observeUsage(sessionID: string, messages: Message[], compactions: readonly NormalizedCompaction[] = []): void { this.usage.observeUsage(sessionID, messages, compactions); }

  markUsageIncomplete(sessionID: string): void { this.usage.markUsageIncomplete(sessionID); }

  usageSnapshot(): { sessions: Record<string, SessionUsage>; total: SessionUsage } { return this.usage.usageSnapshot(); }

  private record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number { return this.auditLog.record(sessionID, op, allow, reason, detail); }

  private async refreshObserved(signal?: AbortSignal): Promise<void> {
    for (const id of this.bindings.keys()) {
      try {
        const read = await this.options.client.session.messages({ sessionID: id }, { throwOnError: true, ...(signal ? { signal } : {}) });
        const messages = read.data;
        if (!messages) this.markUsageIncomplete(id);
        else this.observeUsage(id, messages as Message[], read.compactions ?? []);
      } catch (error) {
        this.markUsageIncomplete(id);
        this.record(id, 'usage.read', false, 'usage unavailable', String(error));
        throw error;
      }
    }
  }

  /**
   * R2-05: the child named by the parent's own dispatch part (`subagent`, or transitional `task`) of this exact call.
   * Main path: the part's `metadata.sessionID ?? metadata.sessionId` (two different spellings refuse). Before `tool.after`
   * the running `subagent` part may carry no child id yet; then the child is accepted only when that part is the one
   * running match among all parent messages and four server-side facts agree: child.parentID is the dispatching parent,
   * child.agent is the dispatched role, child.title carries `[ctf:<execution ref>]`, and the part's `input.description`
   * equals child.title. Anything else leaves the child unproven (undefined).
   */
  private static nativeDispatchChild(messages: ReadonlyArray<{ parts: ReadonlyArray<unknown> }>, callID: string, childID: string,
    child: { parentID?: string; agent?: string; title?: string }, execution: { ref: string; parent: string; role: Role } | undefined): string | undefined {
    type ToolView = { type: 'tool'; tool: string; callID: string; state?: { status?: string; input?: unknown; metadata?: Record<string, unknown> } };
    const parts = messages.flatMap(m => m.parts).filter((p): p is ToolView => !!p && typeof p === 'object' && (p as ToolView).type === 'tool' &&
      isDispatchTool((p as ToolView).tool) && (p as ToolView).callID === callID);
    const named = parts.map(p => {
      const meta = p.state?.metadata && typeof p.state.metadata === 'object' ? p.state.metadata : {};
      const a = meta.sessionID, b = meta.sessionId;
      if (typeof a === 'string' && typeof b === 'string' && a !== b) throw new ControlDenied('unbound session', 'native dispatch metadata conflict');
      return typeof a === 'string' ? a : typeof b === 'string' ? b : undefined;
    }).filter((id): id is string => id !== undefined);
    if (new Set(named).size > 1) throw new ControlDenied('unbound session', 'native dispatch metadata conflict');
    if (named.length) return named[0];
    // Pre-`tool.after` exact path: one running `subagent` part and four agreeing server-side facts.
    if (parts.length !== 1 || !execution) return undefined;
    const part = parts[0]!;
    const input = part.state?.input && typeof part.state.input === 'object' ? part.state.input as Record<string, unknown> : {};
    const title = child.title;
    if (part.tool !== 'subagent' || part.state?.status !== 'running' || typeof title !== 'string' || !title) return undefined;
    return child.parentID === execution.parent && child.agent === execution.role && title.includes(`[ctf:${execution.ref}]`) &&
      input.description === title ? childID : undefined;
  }

  /** C design section 3.2: first hook of an unknown session; facts come only from the launcher's own SDK queries. */
  private async bindFromSdk(sessionID: string, hookAgent: string | undefined): Promise<Binding> {
    if (this.stopReason) throw new ControlDenied('run stopped');
    const started = Date.now();
    let info: { parentID?: string; agent?: string; title?: string } | undefined;
    try { info = (await this.options.client.session.get({ sessionID }, { throwOnError: true })).data; } catch { throw new ControlDenied('unbound session', 'session lookup failed'); }
    // The native running tool part binds a child ID to this exact creation call.
    // Parent/role alone is insufficient once an earlier creation can arrive late.
    const candidate = info?.parentID && isRole(info.agent) ? this.dispatch.pendingDispatch(info.parentID, info.agent) : undefined;
    let nativeChild: string | undefined;
    if (candidate && !candidate.childID && info?.parentID) {
      let messages: Array<{ parts: ReadonlyArray<unknown> }>;
      try { messages = (await this.options.client.session.messages({ sessionID: info.parentID }, { throwOnError: true })).data ?? []; }
      catch { throw new ControlDenied('unbound session', 'native dispatch correlation unavailable'); }
      const execution = this.dispatch.executionForCall(info.parentID, candidate.callID);
      nativeChild = ControlService.nativeDispatchChild(messages, candidate.callID, sessionID, info, execution);
    }
    return this.serial(() => {
    if (this.stopReason) throw new ControlDenied('run stopped');
    const already = this.bindings.get(sessionID); if (already) { this.dispatch.live(already); return already; }
    const sdkMs = Date.now() - started;
    const fail = (detail: string) => new ControlDenied('unbound session', JSON.stringify({ detail, sdkParentID: info?.parentID ?? null, sdkAgent: info?.agent ?? null }));
    if (!info?.parentID) throw fail('no parent');
    const parent = this.bindings.get(info.parentID);
    if (!parent) throw fail('parent not bound');
    this.dispatch.live(parent);
    if (!isRole(info.agent)) throw fail('agent is not a product role');
    if (this.settings.disabledRoles.has(info.agent)) throw new ControlDenied('dispatch', 'role disabled');
    if (hookAgent !== undefined && hookAgent !== info.agent) throw fail('hook agent differs from SDK agent');
    const waiting = this.dispatch.pendingDispatch(info.parentID, info.agent);
    if (!waiting) throw fail('no pending dispatch');
    if (waiting.childID && waiting.childID !== sessionID) throw fail('dispatch child mismatch');
    if (candidate?.callID !== waiting.callID || (waiting.childID ?? nativeChild) !== sessionID) throw fail('native call child mismatch');
    this.dispatch.takePending(info.parentID, info.agent);
    const binding: Binding & { parentID: string } = { sessionID, role: info.agent, parentID: info.parentID, via: 'dispatch', dispatchCallID: waiting.callID, challengeId: waiting.challengeId, scope: 'run',
      expiresAt: this.options.expiresAt, state: 'active', boundAt: Date.now() };
    if (binding.challengeId) binding.workDir = this.roots(binding).workDir;
    this.dispatch.addChildBinding(binding, waiting.background === true);
    this.skills.dispatchTexts.delete(sessionID);
    this.skills.recordDispatchText(sessionID, waiting.dispatchText);
    this.dispatch.attachBoundExecution(info.parentID, waiting.callID, sessionID);
    this.record(sessionID, 'bind', true, undefined, { role: binding.role, via: 'dispatch', sdkParentID: info.parentID, sdkAgent: info.agent, callID: waiting.callID, challengeId: waiting.challengeId, sdkMs });
    return binding;
    });
  }

  private admit(binding: Binding, body: Record<string, unknown>): { maxOutputTokens: number; admitNo: number; role: Role } {
    // Async dispatches survive parent admission; only trusted binding/terminal facts release them.
    // Stop, revocation or expiry may have occurred while the SDK usage query was pending.
    if (this.stopReason) throw new ControlDenied('run stopped');
    this.dispatch.live(binding);
    // V15: host-side model admission of the effective config (provider policies, list filters, disabled models); fail closed.
    const allowedModels = this.options.effectiveAllowedModels;
    if (allowedModels && (typeof body.provider !== 'string' || !body.provider || typeof body.model !== 'string' || !body.model ||
      !isModelAllowedByConfig(allowedModels, { providerID: body.provider, modelID: body.model }))) {
      throw new ControlDenied('model not allowed', JSON.stringify({ provider: typeof body.provider === 'string' ? body.provider : null, model: typeof body.model === 'string' ? body.model : null }));
    }
    const { maxModelCalls, maxObservableTokens } = this.options.budget;
    // Room for at least one whole output token is part of the budget check: the reply must carry a positive integer.
    if (this.admitted >= maxModelCalls || this.observed >= maxObservableTokens || Math.floor(maxObservableTokens - this.observed) < 1) {
      void this.stopAll('budget');
      throw new ControlDenied('budget', JSON.stringify({ admitted: this.admitted, observedTokens: this.observed }));
    }
    if(binding.role==='verifier')this.verifierExecution(binding);
    const recon = this.solver.reconQuota(binding);
    if (recon) {
      this.checkReconExhausted(binding, recon);
      const execution = this.dispatch.reconExecution(binding);
      this.solver.countReconTurn(recon);
      this.dispatch.noteReconAdmitted(execution, recon.state);
      this.record(binding.sessionID, 'recon.admitted', true, undefined, { execution: execution.ref, ...recon });
    }
    const turn = this.dispatch.turnExecution(binding);
    if (turn && binding.role === 'domain-solver') this.admitClosureCall(binding, turn);
    if (binding.role === 'static-analyst') this.admitStaticAnalystCall(binding, turn);
    if (turn) this.dispatch.countModelCall(turn);
    if (turn && binding.role === 'domain-solver') this.solver.evaluateAdmissionTriggers(binding, turn, body);
    this.admitted++;
    const requestMessageIDs = new Set(Array.isArray(body.requestMessageIDs) ? body.requestMessageIDs.filter((id): id is string => typeof id === 'string') : []);
    this.dispatch.consumeNotices(binding.sessionID, requestMessageIDs, this.admitted);
    // The plugin requires two positive integers: admitNo counts from 1 and the budget check above leaves >= 1 whole token.
    // V18 WP-P5: a configured role cap only tightens this admission cap, never raises it.
    // V20: a compaction summary that hits a role cap fails the compaction and the whole execution, so only the remaining budget bounds it.
    const tokenRoom = Math.floor(maxObservableTokens - this.observed);
    const roleCap = resolveRequestKind(body.requestKind) === 'compaction' ? undefined : this.options.budget.roleMaxOutputTokens?.[binding.role];
    const maxOutputTokens = roleCap !== undefined ? Math.min(tokenRoom, roleCap) : tokenRoom;
    this.usage.setAdmissionCap(this.admitted, maxOutputTokens);
    return { maxOutputTokens, admitNo: this.admitted, role: binding.role };
  }

  /**
   * V12-2: post-closure admission limits, judged only at a model.call admission on the phase that already held before it, so the call that
   * first crosses a closure trigger is admitted as before and an in-flight call is never interrupted. Beyond a limit the child is stopped
   * locally (published results and workbook stay), its parent is released and a background parent is woken once. Separate from the model
   * reliability accounting. Runs inside the state queue; only SDK and resource waits happen outside it.
   */
  private admitClosureCall(binding: Binding, turn: Execution): void {
    const exceeded = this.solver.countClosureCall(turn.ref);
    if (!exceeded) return;
    const { now, closureElapsedMs, graceCalls, graceMs } = exceeded;
    const localReason = SOLVER_CLOSURE_GRACE_EXHAUSTED, stop = this.localStop(turn, binding, localReason);
    this.dispatch.setLocalStop(turn, 'closureCapStop', stop);
    this.dispatch.releaseParentWait(turn, localReason);
    // The refused request is this session's next one, so its previous call has ended: settle it as start() would, or the session error
    // caused by this refusal would be read as a provider failure of that earlier call.
    this.modelReliability.superseded(binding.sessionID, now);
    this.record(binding.sessionID, 'solver.closure.cap', true, undefined, { challengeId: turn.challengeId, execution: turn.ref, closureReason: exceeded.reason,
      closureCalls: exceeded.closureCalls, closureElapsedMs, ...(graceCalls !== undefined ? { graceCalls } : {}), ...(graceMs !== undefined ? { graceMs } : {}), mode: turn.mode, refs: stop.refs.length });
    void this.stopCappedChild(binding, turn, stop, localReason, 'solver.closure.cap');
    throw new ControlDenied(SOLVER_CLOSURE_GRACE_DENIAL);
  }
  /**
   * V14: the per-execution model-call limit of a static-analyst, judged before anything is counted. Without exactly one running execution the
   * limit cannot be attributed, so the call is refused. Beyond the limit the child is stopped like a post-closure cap.
   */
  private admitStaticAnalystCall(binding: Binding, turn: Execution | undefined): void {
    if (!turn) throw new ControlDenied('static-analyst execution');
    const maxModelCalls = this.options.budget.staticAnalystMaxModelCalls ?? STATIC_ANALYST_DEFAULT_MAX_CALLS, modelCalls = turn.modelCalls ?? 0;
    if (modelCalls < maxModelCalls) return;
    const stop = this.localStop(turn, binding, STATIC_ANALYST_CAP_EXHAUSTED);
    this.dispatch.setLocalStop(turn, 'staticAnalystCapStop', stop);
    this.dispatch.releaseParentWait(turn, STATIC_ANALYST_CAP_EXHAUSTED);
    this.modelReliability.superseded(binding.sessionID, Date.now());
    this.record(binding.sessionID, 'static_analyst.cap', true, undefined, { challengeId: turn.challengeId, execution: turn.ref, modelCalls, maxModelCalls, mode: turn.mode, refs: stop.refs.length });
    void this.stopCappedChild(binding, turn, stop, STATIC_ANALYST_CAP_EXHAUSTED, 'static_analyst.cap');
    throw new ControlDenied(STATIC_ANALYST_CAP_DENIAL);
  }
  /** Outside the state queue: stops a child whose call limit was reached, seals its inventory and wakes a background parent once. Never throws. */
  private async stopCappedChild(binding: Binding, turn: Execution, stop: ReconStop, localReason: string, op: 'solver.closure.cap' | 'static_analyst.cap'): Promise<void> {
    try {
      const stopped = this.stopChild(binding);
      this.dispatch.beginSalvage(turn, stopped);
      stop.result = await stopped;
    } catch (error) {
      this.dispatch.beginSalvage(turn); // Only effective when stopChild threw before it returned a promise.
      // Fail closed: the child stays refused and its execution terminal, so the wake below still hands the stop facts back.
      this.dispatch.markRevoked(binding);
      this.dispatch.cancelForStop(turn);
      this.record(binding.sessionID, 'task.stop.result', false, 'stop failed', String(error));
    } finally {
      const salvage = turn.salvageSealed;
      if (salvage) this.record(binding.sessionID, `${op}.settled`, salvage.stopFailed !== true, salvage.stopFailed ? 'stop failed' : undefined,
        { challengeId: turn.challengeId, execution: turn.ref, ...(stop.result ? { stopState: stop.result.state } : {}), salvage });
      if (turn.mode === 'background' && turn.isolationNotice !== undefined)
        await this.wakeStoppedChildParent(turn, binding.sessionID, localReason, { role: binding.role, challenge: binding.challengeId ?? null }, `${op}.wake`);
    }
  }

  private checkReconExhausted(binding: Binding, quota: ReconTurns): void {
    if (quota.state !== 'exhausted') return;
    const reason = RECON_EXHAUSTED_DENIAL;
    const execution = this.dispatch.reconExecution(binding);
    this.dispatch.markReconExhausted(execution, { reason, refs: this.publicationSnapshot().filter(p => p.source.sessionID === binding.sessionID &&
      p.source.run === execution.run && p.source.challenge === binding.challengeId).map(p => p.ref) });
    // Mark/revoke synchronously via the existing local path; SDK/resource waits never hold the state queue.
    // The Bth admitted call may finish its text handoff. Stop at the next host entry, never mid-model-call.
    // Tools/publication are not guaranteed at B: this check runs before the closure tool allowance.
    void this.stopChild(binding).then(result => { execution.reconStop!.result = result; });
    throw new ControlDenied(reason);
  }

  private checkReconTool(binding: Binding, name: string): void {
    // The failed attempt's scope survives session replacement; reads, cancellation and fixed handoff remain usable.
    if(binding.challengeId&&this.recorder.isPaused(binding.challengeId)&&!PROCESS_CLOSURE_TOOLS.includes(name))
      throw new ControlDenied('history persistence failed; exploration paused for challenge');
    this.solver.checkSolverClosure(binding, name);
    const quota = this.solver.reconQuota(binding);
    if (!quota) return;
    this.checkReconExhausted(binding, quota);
    if (quota.state === 'closure' && !['workspace.list', 'workspace.read', 'workspace.write', 'job.read', 'job.cancel', 'artifact.publish', 'artifact.read', 'recon.read', 'recon.note', 'callback.poll', 'callback.close'].includes(name)) {
      throw new ControlDenied(RECON_CLOSURE_DENIAL);
    }
  }

  private toolBefore(binding: Binding, body: Record<string, unknown>): unknown {
    const tool = typeof body.tool === 'string' ? body.tool : '';
    this.checkReconTool(binding, [...SOLVER_TOOLS,...EXPERIENCE_TOOLS].find(name => `ctf_${name.replaceAll('.', '_')}` === tool) ?? tool);
    if (tool === 'ctf_challenge_assign' || tool === 'ctf_challenge_unassign') {
      this.dispatch.checkDeclaration(binding, body.args, tool === 'ctf_challenge_assign');
      return { allowed: true }; // Precheck only: execution is the declaration's linearization point.
    }
    if (tool === 'ctf_completion_request') { if(binding.role!=='coordinator')throw new ControlDenied('tool not permitted');return {allowed:true,rpcTimeoutMs:25000}; }
    if (tool === 'ctf_verification_read') { if(binding.role!=='coordinator')throw new ControlDenied('tool not permitted');return {allowed:true,rpcTimeoutMs:20000}; }
    if (tool === 'ctf_task_stop') { this.dispatch.checkTaskStop(binding, body.args); return { allowed: true, rpcTimeoutMs: 10000 }; }
    const experience = EXPERIENCE_TOOLS.find(name => `ctf_${name.replaceAll('.', '_')}` === tool);
    if(experience) { this.checkExperience(binding,experience); return {allowed:true}; }
    const progress = PROGRESS_TOOLS.find(name => `ctf_${name.replaceAll('.', '_')}` === tool);
    if (progress) { this.checkProgress(binding, progress); return { allowed: true }; }
    const managed = SOLVER_TOOLS.find(name => `ctf_${name.replaceAll('.', '_')}` === tool);
    if (managed) {
      this.checkSolver(binding, managed);
      // V18 WP-P1: the same pure path-shape rules execution applies first; never a filesystem judgement here.
      if (managed.startsWith('workspace.')) validateWorkspaceArgsShape(managed, (body.args && typeof body.args === 'object' ? body.args : {}) as Record<string, unknown>);
      const jobs = managed === 'job.run' ? { remainingJobs: this.ledger.checkToolJobs(binding) } : {};
      return { allowed: true, ...jobs, rpcTimeoutMs: this.waitLimit(binding, managed, (body.args ?? {}) as Record<string, unknown>) + 5000 };
    }
    const intake = INTAKE_BY_ID.get(tool);
    if (intake) { this.checkIntake(binding, intake, body.args); return { allowed: true }; }
    const allowed = Object.hasOwn(NATIVE_TOOL_ROLES, tool) && NATIVE_TOOL_ROLES[tool]!.includes(binding.role);
    if (!allowed) throw new ControlDenied('tool not permitted', tool);
    const args = normalizeNativeToolArgs(tool, body.args);

    if (isDispatchTool(tool)) {
      try { return this.nativeDispatch(binding, body, args); }
      catch (error) { throw tool === 'subagent' ? subagentWording(error) : error; }
    }
    if (tool === 'skill' && typeof args.name === 'string' && args.name.trim() && typeof body.callID === 'string' && body.callID) {
      this.recorder.noteSkillCall(binding.sessionID, body.callID, args.name.trim());
    }
    return { allowed: true };
  }

  /**
   * Native dispatch admission for `subagent` (v2, always background) and the transitional `task`, on normalized
   * arguments. Both mint one execution identity; the background description `[ctf:<ref>]` becomes the child title.
   */
  private nativeDispatch(binding: Binding, body: Record<string, unknown>, normalized: Record<string, unknown>): Record<string, unknown> | Outside {
    let args = normalized;
    if (args.background !== undefined && typeof args.background !== 'boolean') throw new ControlDenied('dispatch', 'background must be boolean');
    let background = args.background === true;
    if (args.background === undefined && args.task_id !== undefined && args.task_id !== null && args.task_id !== '') {
      const owned = typeof args.task_id === 'string' ? this.dispatch.ownedTask(args.task_id) : undefined;
      // Distinct reasons: a resume that only omits subagent_type must not read as an ownership failure (it made the Coordinator open a new session instead).
      const denial = resumeDenial(owned, binding.sessionID, args.subagent_type);
      if (denial || !owned) throw new ControlDenied('dispatch', (denial ?? 'task id not owned') + '; cannot inherit background');
      if (typeof owned.background !== 'boolean') throw new ControlDenied('dispatch', 'creation background unavailable');
      background = owned.background;
    }
    args = { ...args, background };
    const prior = this.dispatch.syncCall(binding.sessionID, body.callID);
    if (!prior && this.dispatch.executionForCall(binding.sessionID, body.callID)) throw new ControlDenied('duplicate dispatch call');
    const fingerprint = fingerprintJson(args);
    if (prior) {
      if (prior.state === 'done') throw new ControlDenied('sync call terminal');
      if (prior.fingerprint !== fingerprint) {
        this.dispatch.conflictSyncCall(prior, 'different_call');
        throw new ControlDenied('sync call conflict');
      }
      return {allowed:true, taskBackground: background};
    }
    const active = this.dispatch.activeSyncCallsFor(binding.sessionID, args.task_id);
    if (active.length) {
      for (const c of active) this.dispatch.conflictSyncCall(c, 'multiple_calls');
      throw new ControlDenied('sync active call');
    }
    const consumed = this.registerDispatch(binding, typeof body.callID === 'string' ? body.callID : '', args);
    const taskID = typeof args.task_id === 'string' ? args.task_id : undefined;
    const execution = this.dispatch.openExecution(binding, { callID: String(body.callID), role: args.subagent_type as Role, taskID, background }, consumed);
    // r33: a fresh domain-solver dispatch releases the open callbacks of ended, superseded solver sessions of the same challenge.
    const superseded = taskID === undefined && execution.role === 'domain-solver' && execution.challengeId !== undefined ? this.dispatch.supersededSolverSessions(execution.challengeId) : [];
    const withReclaim = (response: Record<string, unknown>): Record<string, unknown> | Outside =>
      superseded.length ? { execute: async () => { await this.reclaimSupersededSolverCallbacks(superseded); return response; } } : response;
    if (!background) {
      this.dispatch.openSyncWait(execution, fingerprint);
      return withReclaim({ allowed: true, taskBackground: background });
    }
    return withReclaim({ allowed: true, taskDescription: `[ctf:${execution.ref}]`, taskBackground: background });
  }

  /** dispatch 狀態的登記判斷需要的上層事實；在它原本的檢查位置才取值。 */
  private registerDispatch(binding: Binding, callID: string, args: Record<string, unknown>): ConsumedDeclaration {
    const dispatchText = SkillDelivery.dispatchText(args);
    return this.dispatch.registerDispatch(binding, callID, args, {
      dispatchText,
      predatesRedirect: child => this.auditView.solverPredatesRedirect(child),
      contextSaturated: child => {
        const minOutput = this.options.budget.contextClosureMinOutputTokens;
        return minOutput !== undefined && continuationSaturated(this.modelReliability.snapshot().filter(r => r.sessionID === child.sessionID), minOutput);
      },
      recordDispatchText: childID => this.skills.recordDispatchText(childID, dispatchText)
    });
  }

  /** Both layers (tool.before and tool.execute) run this: role must be intake, the challenge must belong to this run. */
  private checkIntake(binding: Binding, name: string, rawArgs: unknown): Record<string, unknown> {
    if (binding.role !== 'intake') throw new ControlDenied('tool not permitted', name);
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    if (name === 'challenge.read') {
      try { findChallenge(this.options.challenges ?? [], args.id); checkMaterialPath(args.path); } catch (error) { throw this.refusal(error); }
    }
    return args;
  }

  private refusal(error: unknown): ControlDenied { return new ControlDenied(error instanceof IntakeRefused ? error.code : 'control error'); }

  private executeManaged(binding: Binding, body: Record<string, unknown>, signal?: AbortSignal): unknown {
    const memoryName = typeof body.tool==='string' ? body.tool : '';
    if((EXPERIENCE_TOOLS as readonly string[]).includes(memoryName)) return runExperienceTool(this.port,binding,body,memoryName);
    const name = typeof body.tool === 'string' ? body.tool : '';
    this.checkReconTool(binding, name);
    if (name === 'progress.read') return readProgress(this.port, binding, body, name);
    if (name === 'progress.note') return noteProgress(this.port, binding, body, name);
    if (name === 'task.stop') {
      const child = this.dispatch.checkTaskStop(binding, body.args);
      const alreadyStopped = this.dispatch.childStop(child.sessionID) !== undefined;
      const stopped = this.stopChild(child);
      return { execute: async () => ({ ...await stopped, alreadyStopped }) };
    }
    if (name === 'challenge.assign' || name === 'challenge.unassign') return declareChallenge(this.port, binding, body, name);
    if(name==='verification.read') return readVerification(this.port, binding, body, signal);
    if(name==='completion.request') return requestCompletion(this.port, binding, body, signal);
    if (SOLVER_TOOLS.includes(name)) return this.prepareSolver(binding, name, body.args, body.callID, signal);
    if (!INTAKE_TOOLS.includes(name)) throw new ControlDenied('no managed tools');
    const args = this.checkIntake(binding, name, body.args);
    const challenges = this.options.challenges ?? [];
    if (name === 'challenge.list') return listChallenges(
      challenges,
      c => this.completions.status(this.options.runId ?? 'run', c.id, this.options.completionJudges?.[c.id]),
      {
        deployment: { mode: this.settings.deployment.mode, ...(this.settings.deployment.route ? { route: this.settings.deployment.route } : {}) },
        // V19 Batch 4b (A4): challenge.list intentionally keeps callback: availability(); capabilities live in intake, progress.read, state and snapshots.
        callback: this.callbacks.availability()
      }
    );
    return { execute: async () => { try { return await readMaterial(challenges, args); } catch (error) { throw this.refusal(error); } } };
  }

  private async checkVerification(r:import('./verification-results.js').Stored){
    const reasons:string[]=[],hardBlocking:string[]=[],warnings:{evidenceIndex:number;reason:string}[]=[];
    try{await this.packages.candidateBytes(r.run,r.challenge,r.version,()=>{});}catch{hardBlocking.push('fixed candidate or original reference unavailable');}
    const execution=this.dispatch.executionView.get(r.execution);if(!execution||execution.run!==r.run||execution.role!=='verifier'||execution.challengeId!==r.challenge||execution.version!==r.version||execution.childID!==r.sessionID)hardBlocking.push('verification execution mismatch');
    try{await this.packages.read(r.run,r.challenge,{version:r.version,component:'manifest'});}catch{reasons.push('fixed package or dependency unavailable');}
    for(const [evidenceIndex,e] of r.evidence.entries()){
      const changed=(reason:string)=>{if(e.necessary)reasons.push(reason);else warnings.push({evidenceIndex,reason});};
      if(e.kind==='artifact'){try{const src=e.source as {ref:string};await this.publications.bytes(r.run,r.challenge,src.ref);}catch{changed('fixed evidence unavailable');}}
      if(e.preparation){const p=this.ledger.preparationView.get(e.preparation),b=this.bindings.get(r.sessionID);try{if(!p||!b)throw new Error();await this.packages.checkPrepared(this.roots(b).workDir,p);}catch{changed('relevant prepared dependency changed_or_unreadable');}}
    }return {blocking:reasons,warnings,hardBlocking};
  }
  private checkProgress(binding: Binding, name: string): void {
    if (!['coordinator', 'recovery-critic'].includes(binding.role)) throw new ControlDenied('tool not permitted', name);
  }
  /** V8 §2.3.2: the one solver tool of the run-scoped Recovery Critic; it needs no challenge binding and no workspace. */
  private criticArtifactRead(binding: Binding, name: string): boolean { return name === 'artifact.read' && binding.role === 'recovery-critic'; }
  private checkSolver(binding: Binding, name: string): void {
    if (this.criticArtifactRead(binding, name)) return;
    if (!binding.challengeId || !CHALLENGE_ROLES.includes(binding.role) ||
      ((name === 'http.request' || name === 'http.batch' || ['callback.create', 'callback.poll', 'callback.close'].includes(name)) && !['recon', 'domain-solver'].includes(binding.role)) ||
      (name === 'artifact.publish' && binding.role === 'verifier') ||
      (name === 'package.publish' && !['domain-solver','engineer'].includes(binding.role)) ||
      (name === 'package.read' && !['domain-solver','engineer','verifier'].includes(binding.role)) ||
      (['package.prepare','verification.report'].includes(name) && binding.role !== 'verifier')) throw new ControlDenied('tool not permitted');
    if (binding.role === 'static-analyst' && !STATIC_ANALYST_TOOLS.includes(name)) throw new ControlDenied('tool not permitted');
    if (!this.options.challenges?.some(c => c.id === binding.challengeId)) throw new ControlDenied('challenge outside run');
  }

  private waitLimit(binding: Binding, name: string, args: Record<string, unknown>): number {
    const bounded = (value: unknown, fallback: number, max: number, min = 1) => {
      if (value === undefined) return fallback;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ControlDenied('tool timeout');
      return value;
    };
    if (name === 'job.run') {
      // Both limits are judged here whichever of them sets the wait, so a bad value never costs a job admission.
      bounded(args.timeout_ms, 60000, 600000);
      bounded(args.wait_ms, 5000, 30000, 0);
      if (args.completion !== undefined && args.completion !== 'terminal') throw new ControlDenied('job completion');
      // A prepared package belongs to a Verifier's execution; from any other role it was silently ignored.
      if (args.preparation !== undefined && binding.role !== 'verifier') throw new ControlDenied('job arguments');
      if (isAsyncJob(name, args)) {
        if (this.options.budget.allowAsyncJobs !== true) throw new ControlDenied(ASYNC_JOBS_DENIAL);
        if (binding.role === 'verifier') throw new ControlDenied('job arguments');
      }
    }
    const wait = name === 'http.request' || name === 'http.batch' ? bounded(args.timeout_ms, 15000, 60000) :
      name === 'job.run' ? (args.completion === 'terminal' || args.wait_ms === undefined
        ? bounded(args.timeout_ms, 60000, 600000) + 4000
        : bounded(args.wait_ms, 5000, 30000, 0)) :
      name === 'job.cancel' ? 4000 :
      name === 'callback.poll' ? bounded(args.wait_ms, 0, 10000, 0) + 5000 :
      name === 'callback.create' ? 10000 :
      name === 'callback.close' ? 5000 : 15000;
    return Math.max(0, Math.min(wait, binding.expiresAt - Date.now()));
  }
  /** V18 WP-P1 (MF-08): read-only channel facts; see ControlFacts. */
  channelCapabilities(binding?: Binding, challengeId?: string): { challenge?: ChallengeChannelSnapshot; binding?: BindingChannelSnapshot } { return this.controlFacts.channelCapabilities(binding, challengeId); }
  /** V18 WP-P1: read-only stop readiness of one challenge; see ControlFacts. */
  stopReadiness(challengeId: string, now = Date.now()): StopReadiness { return this.controlFacts.stopReadiness(challengeId, now); }
  /** V18 WP-P1: the run-level aggregate of every challenge's readiness. */
  stopReadinessSummary(now = Date.now()) { return this.controlFacts.stopReadinessSummary(now); }
  /** V18 WP-P2: host phase of one challenge; see ControlFacts. */
  challengePhase(challengeId: string): ChallengePhase { return this.controlFacts.challengePhase(challengeId); }
  /**
   * V18 WP-P2 (MF-16): candidate readiness of one package version. Reuses the completion admission (verification re-read through checkVerification,
   * submissionSnapshot rules) and changes no admission. Async I/O: call it outside the serialized section; every failure folds into `unavailable`.
   */
  async candidateReadiness(challenge: string, version: string): Promise<CandidateReadiness> {
    const run = this.options.runId ?? 'run';
    try {
      const judge = this.options.completionJudges?.[challenge];
      let verified = false, admitted = false;
      const results = this.verificationResults.snapshot().filter(r => r.run === run && r.challenge === challenge && r.version === version && r.effectiveJudgment === 'verified').reverse();
      for (const r of results) {
        const page = await this.verificationResults.read(run, { challenge, version, result: r.result }, x => this.checkVerification(x), () => {});
        if (page.effectiveJudgment !== 'verified') continue;
        verified = true;
        if (page.completionAdmission.allowed) { admitted = true; break; }
      }
      // Read after the last await, so the submission facts are of one moment.
      const snap = this.completions.submissionSnapshot(run, challenge, judge);
      const submissionEligible = !snap.in_flight && (verified ? admitted && snap.allowed : snap.oracle_first.eligible_now);
      return { version, status: 'available', verified, submissionEligible, unknownPending: snap.unknown_pending };
    } catch { return { version, status: 'unavailable' }; }
  }
  /**
   * V18 WP-P3 (SF-04): writes the run's fixed knowledge funnel aggregate (knowledge-funnel/v1) once, as the `knowledge.funnel` audit event, before the
   * ledger is finalized. Never throws and never blocks the stop: an unreadable installed-skill list writes nothing (the replay reports unavailable).
   */
  private knowledgeFunnelRecorded = false;
  async recordKnowledgeFunnel(): Promise<boolean> {
    if (this.knowledgeFunnelRecorded) return false;
    this.knowledgeFunnelRecorded = true;
    try {
      const installed = await this.knowledge.getInstalledSkills();
      this.record(this.rootId ?? '', 'knowledge.funnel', true, undefined, computeKnowledgeFunnel(this.audit, installed));
      return true;
    } catch { return false; }
  }
  /** V18 WP-P1: one fixed-field `stop.readiness` audit at the normal stop, for analysis only; a repeated call writes nothing. */
  recordStopReadiness(now = Date.now()): void {
    if (!this.solver.claimStopReadiness()) return;
    const r = this.stopReadinessSummary(now);
    this.record(this.rootId ?? '', 'stop.readiness', true, undefined, { status: r.status, remainingMs: r.remainingMs, activeChannels: r.activeChannels,
      skipReviewUsedWithActiveChannels: r.skipReviewUsedWithActiveChannels, blockers: r.blockers, overflow: r.overflow,
      exemptChallenges: r.challenges.filter(c => c.status === 'exempt').length, blockedChallenges: r.challenges.filter(c => c.status === 'blocked').length });
  }
  /**
   * V21 (設計 §3、§4): the end-of-round entry, called by the launcher once per stable root idle, AFTER it rechecked budget, deadline and stop reason
   * (a decision recorded here is followed at once by the prompt). One call updates the no-progress counter exactly once: a round with a newly settled
   * experiment resets it, any other round (note-only included) adds one. Returns the next round's message, or the `endReason` for the launcher to record.
   */
  hostRoundEnd(now = Date.now()): { action: 'open_round'; mode: RoundMode; text: string } | { action: 'end'; endReason: DecisionEndReason } {
    const { experiments: roundExperiments, noProgressRounds, closingRoundUsed } = this.solver.settleRound();
    const { decision, open, candidateChallenges, remainingMs } = this.controlFacts.roundDecision({ noProgressRounds, closingRoundUsed }, now);
    if (decision.action === 'end') return decision;
    const round = this.solver.openRound(decision.mode);
    this.record(this.rootId ?? '', 'run.round', true, undefined, { round, mode: decision.mode, remainingMs, previousExperiments: roundExperiments.length,
      distinctOutcomes: new Set(roundExperiments.map(e => e.outcomeFingerprint)).size, noProgressRounds });
    if (decision.mode === 'closing') return { ...decision, text: closingRoundMessage({ round, remainingMs, candidateChallenges }) };
    const store = this.options.experienceStore, clean = this.cleaner(store);
    return { ...decision, text: exploreRoundMessage({ round, remainingMs, previousExperiments: roundExperiments.length, noProgressRounds,
      challenges: open.map(id => this.controlFacts.roundChallengeView(id, store, clean)) }) };
  }
  /**
   * V21 (設計 §6): exactly one `run.end` per run. The launcher calls it with the decision's reason at a round-based end, and once more on the common path
   * after the main loop with the final stop reason; the first call wins, so the other paths (deadline, budget, cancel, model failure, error) need no
   * bookkeeping of their own.
   */
  recordRunEnd(endReason: string, now = Date.now()): void { this.solver.recordRunEnd(endReason, now); }
  /** V21: the lifecycle facts of `state/run.json`; `endReason` is null only before the run ended. */
  lifecycleSnapshot(): { endReason: string | null; hostRounds: number } { return this.solver.lifecycleSnapshot(); }
  private prepareSolver(binding: Binding, name: string, rawArgs: unknown, call: unknown, rpcSignal?: AbortSignal): Outside {
    // `args` 供准入檢查安全取值；callback.create 另用 rawArgs，讓明確的 null 到得了解析器，而不是在這裡變成合法的 `{}`。
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    this.checkSolver(binding, name);
    if (name === 'http.batch' && this.options.budget.allowHttpBatch !== true) throw new ControlDenied('http batch disabled');
    // V12-1: single calls only, judged before the batch is registered, so a refused batch sends none of its items.
    if (name === 'http.batch' && Array.isArray(args.requests) && args.requests.some(item => (item as { body_pacing?: unknown } | null | undefined)?.body_pacing !== undefined))
      throw new ControlDenied('http body pacing not allowed in batch');
    if (name === 'artifact.read' && binding.role !== 'recovery-critic' && (args.challenge !== undefined || args.stream !== undefined)) throw new ControlDenied('artifact arguments');
    const paced = name === 'http.request' && args.body_pacing !== undefined;
    if (paced && !this.settings.httpBodyPacingEnabled()) throw new ControlDenied('http body pacing disabled');
    this.checkReconTool(binding, name);
    if (typeof call !== 'string' || !/^[\w.-]{1,128}$/.test(call)) throw new ControlDenied('call id');
    const key = `${binding.sessionID}/${call}`;
    if (this.ledger.isRegistered(key)) throw new ControlDenied('duplicate tool call');
    if ((name === 'http.request' || name === 'http.batch') && this.ledger.httpRunTotalExhausted()) {
      this.httpLedger.denied(binding.challengeId!, 'http run total', this.httpTarget(binding));
      throw new ControlDenied('http run total');
    }
    const batchSize = name === 'http.batch' && Array.isArray(args.requests) ? (args.requests as unknown[]).length : 1;
    if ((name === 'http.request' || name === 'http.batch') && this.ledger.httpSlotsExceeded(binding.challengeId, batchSize)) {
      this.httpLedger.denied(binding.challengeId!, 'http limit', this.httpTarget(binding));
      throw new ControlDenied('http limit');
    }
    if (paced && this.ledger.pacedHttpSaturated(binding.challengeId)) throw new ControlDenied('http body pacing concurrency');
    if(binding.role==='verifier'&&['package.read','package.prepare','job.run','verification.report'].includes(name)) {
      const e=this.verifierExecution(binding);
      if(name==='package.read'&&args.version!==e.version)throw new ControlDenied('verification version');
    }
    this.waitLimit(binding, name, args);
    if (name === 'job.run') {
      // handle's serial section owns this check+consume, before any async preparation/spawn.
      // Prechecks never consume; failed starts/cancellation never refund an admitted call.
      this.ledger.admitJob(binding);
    }
    const duration = name === 'http.request' || name === 'http.batch' ? Math.min(typeof args.timeout_ms === 'number' ? args.timeout_ms : 15000, 60000) :
      name === 'job.run' ? Math.min(typeof args.timeout_ms === 'number' ? args.timeout_ms : 60000, 600000) :
      name === 'callback.poll' ? Math.min(typeof args.wait_ms === 'number' ? args.wait_ms : 0, 10000) + 5000 : 15000;
    const operation: Resource = { run: this.options.runId ?? 'run', sessionID: binding.sessionID, challengeId: binding.challengeId, callID: call, tool: name,
      ...(name === 'http.request' || name === 'http.batch' ? { httpSlots: batchSize } : {}), ...(paced ? { paced: true } : {}), ...(isAsyncJob(name, args) ? { background: true } : {}),
      execution: this.dispatch.runningExecutionOf(binding.sessionID)?.ref,
      state: 'active', controller: new AbortController(), deadline: Math.min(binding.expiresAt, Date.now() + duration) };
    this.ledger.register(key, operation, args);
    // V14: a job may outlive this RPC and the execution, so its terminal row is bound to the identity that started it.
    const pinnedScope = name === 'job.run' ? this.recorder.processScope(binding, { callID: call }) : undefined;
    let terminalDone = (): void => undefined;
    if (name === 'job.run') this.ledger.trackTerminalDone(key, new Promise<void>(resolve => { terminalDone = resolve; }));
    const safeArgs = summarizeToolArgs(name, name === 'callback.create' && rawArgs !== undefined ? rawArgs : args, this.options.redactions);
    this.record(binding.sessionID, 'tool.registered', true, undefined, { callID: call, tool: name, challengeId: binding.challengeId, deadline: operation.deadline, safeArgs: safeArgs.summary, argFingerprint: safeArgs.fingerprint });
    if (name === 'http.request' || name === 'http.batch') this.httpLedger.registered(binding.challengeId!, this.httpTarget(binding));
    const abandon = () => { this.record(binding.sessionID, 'rpc.abandoned', true, undefined, { callID: call, tool: name, job: operation.job, delivery: 'not_finished' }); operation.controller.abort('rpc abandoned'); };
    this.ledger.watch(operation, rpcSignal, abandon);
    return { execute: () => {
      const work = runSolverTool(this.port, { binding, name, args, rawArgs, call, operation, duration, pinnedScope, terminalDone });
      operation.done = work; return work;
    } };
  }

  private initializeRoots(binding: Binding): Promise<void> {
    let ready = this.rootsReady.get(binding.sessionID);
    if (!ready) {
      const roots = this.roots(binding);
      ready = this.createRoots(binding, roots).then(() => {
        if (this.stopReason) throw new ControlDenied('run stopped'); this.dispatch.live(binding);
      });
      this.rootsReady.set(binding.sessionID, ready);
    }
    return ready;
  }

  /** V14: a static-analyst creates only its private work directory; the shared `published/` may therefore be missing for it. */
  private async createRoots(binding: Binding, roots: WorkspaceRoots): Promise<void> {
    await Promise.all([roots.workDir, ...(binding.role === 'static-analyst' ? [] : [roots.publishedDir, ...(roots.callbacksDir ? [roots.callbacksDir] : [])])]
      .map(dir => mkdir(dir, { recursive: true })));
  }
  private roots(binding: Binding): WorkspaceRoots {
    const challenge = this.options.challenges!.find(c => c.id === binding.challengeId)!;
    const base = dirname(challenge.materialsDir);
    // Callback bodies live in a host-owned sibling of work/, never under the container-writable work/ mount (read-only in containers).
    const callbacksDir = binding.role !== 'static-analyst' && this.callbacks.availability().status === 'available' ? { callbacksDir: join(base, 'callbacks', binding.sessionID) } : {};
    return { materialsDir: challenge.materialsDir, publishedDir: join(base, 'published'), workDir: join(base, 'work', binding.sessionID), ...callbacksDir };
  }
  private jobBinding(binding: Binding, roots: WorkspaceRoots): JobBinding { return { sessionId: binding.sessionID, challengeId: binding.challengeId!, ...roots }; }
  /**
   * V14: a child execution ended by itself (completed or failed). Runs inside the state queue: its stagnation buffer is dropped, and background
   * jobs it left running are cancelled outside the queue while the session is listed as cleaning, so a resume never shares the session with them.
   * A call whose RPC is still open is not touched: that RPC owns it and its own execution checks refuse it after a rebind.
   */
  private executionEnded(execution: Execution): void {
    this.solver.discardOutcomes(execution);
    const sessionID = execution.childID, left = this.ledger.backgroundLeftBy(execution.ref);
    if (!sessionID || !left.length) return;
    const cleanup = Promise.resolve().then(async () => {
      for (const resource of left) resource.controller.abort('execution ended');
      await Promise.allSettled(left.map(r => this.ledger.resourceDone(r)));
    }).finally(() => this.dispatch.finishCleanup(sessionID, cleanup));
    this.dispatch.beginCleanup(sessionID, cleanup);
  }
  private async cancelResources(sessionID?: string): Promise<void> {
    const resources = this.ledger.unsettled(sessionID);
    for (const resource of resources) resource.controller.abort('stopped');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = await Promise.race([
        Promise.allSettled([
          this.jobs.cancelAll(sessionID),
          sessionID ? this.callbacks.closeSession(sessionID) : this.callbacks.closeAll(),
          ...resources.map(r => this.ledger.resourceDone(r))
        ]).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 4000); })
      ]);
      if (!completed) for (const resource of resources) if (resource.state === 'active') this.ledger.settleResource(resource, 'cleanup_unknown');
    } finally { clearTimeout(timer); }
  }

  /** r33: closes leftover callbacks of superseded solver sessions with a bounded wait; never throws, so a new dispatch is never blocked. */
  private async reclaimSupersededSolverCallbacks(sessionIDs: readonly string[]): Promise<void> {
    if (sessionIDs.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(sessionIDs.map(sid => this.callbacks.closeSession(sid))),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })
      ]);
    } catch { /* reclaim is best effort; the dispatch proceeds */ } finally { clearTimeout(timer); }
  }

  /** C design section 3.2 item 1: diagnostic-only classification of a denied `read` path; never widens access.
   * Matched lexically against `workdir` (the sandbox cwd `read` resolves relative paths against), not against
   * the host-side workspace roots used by `workspace.*` — those are different directories (see design §3.2). */
  private readPathRootTag(target: string): 'materials' | 'work' | 'published' | 'skill' | 'outside' {
    const rel = relative(this.options.workdir, target);
    if (rel.startsWith('..') || isAbsolute(rel)) return 'outside';
    const segments = rel.split(sep);
    if (segments[0] === 'materials') return 'materials';
    if (segments[0] === 'work') return 'work';
    if (segments[0] === 'published') return 'published';
    if (segments[0] === 'config' && segments.includes('skills')) return 'skill';
    return 'outside';
  }

  /** Returns the admitted path relative to the skill root (empty for the root itself). */
  private async checkReadPath(args: Record<string, unknown>, role: Role): Promise<string> {
    const hint = CHALLENGE_ROLES.includes(role) ? READ_PATH_HINT_WORKSPACE : READ_PATH_HINT_NO_WORKSPACE;
    const raw = typeof args.filePath === 'string' ? args.filePath : typeof args.path === 'string' ? args.path : '';
    if (!raw) throw new ControlDenied('read path', 'rootTag=outside path=<missing>', hint);
    const target = isAbsolute(raw) ? raw : resolve(this.options.workdir, raw);
    let real: string;
    let root: string;
    try {
      real = await realpath(target);
      root = await realpath(this.options.skillRoot);
    } catch { throw new ControlDenied('read path', `rootTag=${this.readPathRootTag(target)} path=${raw}`, hint); }
    if (real !== root && !real.startsWith(root + sep)) throw new ControlDenied('read path', `rootTag=${this.readPathRootTag(real)} path=${raw}`, hint);
    return real === root ? '' : real.slice(root.length + 1);
  }

  /**
   * V15: background notices of one `chat.message`, in the native v2 shape `<background-result kind="subagent" ...>` or the
   * transitional v1 `<task id=... state=...>`. Only synthetic text counts: a part flagged `synthetic: true`, or an unflagged
   * part (the v2 plugin forwards the canonical text without the flag) that the launcher's own SDK export shows as a
   * synthetic message with exactly this id and text. Unproven text is ordinary text; an unavailable export refuses.
   */
  private async completionNotices(parent: string, body: Record<string, unknown>): Promise<CompletionNotice[]> {
    if (!Array.isArray(body.parts)) return [];
    const found: Array<CompletionNotice & { flagged: boolean }> = [];
    for (const part of body.parts as Array<{type?: string; synthetic?: boolean; text?: string}>) {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
      const notice = parseCompletionNotice(part.text);
      if (notice) found.push({ ...notice, flagged: part.synthetic === true });
    }
    if (found.every(n => n.flagged)) return found;
    const messageID = typeof body.messageID === 'string' && body.messageID ? body.messageID : undefined;
    let synthetic = new Set<string>();
    if (messageID !== undefined) {
      let messages: Array<{ info: { id?: string }; parts: ReadonlyArray<unknown> }>;
      try { messages = (await this.options.client.session.messages({ sessionID: parent }, { throwOnError: true })).data ?? []; }
      catch { throw new ControlDenied('completion correlation', 'synthetic notice lookup failed'); }
      const records = messages.filter(m => m.info.id === messageID);
      if (records.length === 1) synthetic = new Set(records[0]!.parts.filter((p): p is { type: 'text'; text: string; synthetic: true } =>
        !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && (p as { synthetic?: unknown }).synthetic === true && typeof (p as { text?: unknown }).text === 'string').map(p => p.text));
    }
    return found.filter(n => n.flagged || synthetic.has(n.text));
  }

  private async receiveCompletion(parent: string, body: Record<string, unknown>): Promise<{ refs: string[]; replayed: Set<string> }> {
    const accepted: string[] = [];
    const replayed = new Set<string>();
    let suppressed = false;
    const messageID = typeof body.messageID === 'string' && body.messageID ? body.messageID : undefined;
    const notices = await this.completionNotices(parent, body);
    const reads = await this.serial(() => {
      const pending: Array<{ref:string;childID:string;source:ChildSource;ordinaryCompleted:boolean}> = [];
      for (const notice of notices) {
        const part = { text: notice.text };
        const e = this.dispatch.executionView.get(notice.ref);
        if (!e || e.parent !== parent || e.childID !== notice.childID) throw new ControlDenied('completion correlation');
        // R2-03: the same canonical message again is a replay of an accepted notice, never a second delivery or transition.
        if (messageID !== undefined && e.noticeMessageID === messageID) {
          if (!replayed.has(e.ref)) { accepted.push(e.ref); replayed.add(e.ref); }
          this.record(parent, 'task.completion.replayed', true, undefined, { ref: e.ref, messageID });
          continue;
        }
        if (messageID !== undefined && e.isolationCompanionMessageID === messageID) continue;
        const localStop = localStopFor(e);
        if (localStop && e.delivery === 'stop_reply' && !e.noticeMessageID) {
          // A native local-abort notice can deliver stop facts, never a completed child report.
          if (notice.state === 'completed') {
            this.dispatch.noteLateResult(e, part.text);
            this.record(parent, 'task.completion.ignored', true, undefined, { ref: e.ref, reason: 'completed after local stop', messageID: body.messageID });
            throw new ControlDenied('duplicate completion');
          }
          this.dispatch.acceptStopNotice(e, body.messageID, Boolean(this.stopReason));
          accepted.push(e.ref);
          // V14: delivered as it stands, and only when the host's own wake text does not already carry it. Never waits for the child stop.
          const salvage = this.dispatch.salvageLine(e);
          if (salvage && !part.text.includes(salvage)) this.dispatch.noteSalvageDelivered(e.ref, salvage);
          this.record(parent, 'task.result', true, undefined, { ref: e.ref, resultFacts: e.resultFacts, localStop, ...(salvage ? { salvage } : {}) });
          if (!this.stopReason) this.solver.recordExecutionContextPressure(e);
          continue;
        }
        // V15: OpenCode v2.5.1 natively delivers a synthetic `<background-result ... state="interrupted">` to the parent
        // inbox when a background subagent is interrupted, alongside the host's own wake notice (`isolationWakeMessageID`).
        // Pair at most one non-completed companion notice with the host wake without re-delivering or rejecting; any third
        // notice or a `completed` notice still throws `duplicate completion`.
        if (localStop && e.isolationNotice !== undefined && e.isolationWakeMessageID && !e.isolationCompanionMessageID
          && notice.state !== 'completed' && messageID !== undefined
          && (messageID === e.isolationWakeMessageID || e.noticeMessageID === e.isolationWakeMessageID)) {
          this.dispatch.noteCompanionNotice(e, messageID);
          continue;
        }
        if (e.delivered) { this.dispatch.noteLateResult(e, part.text);this.record(parent,'task.completion.ignored',true,undefined,{ref:e.ref,reason:'duplicate or late',messageID:body.messageID});throw new ControlDenied('duplicate completion'); }
        accepted.push(e.ref);
        this.dispatch.completeByNotice(e, notice.state==='completed'?'completed':'failed', part.text);this.executionEnded(e);
        this.dispatch.queueNotice(e, body.messageID, Boolean(this.stopReason));
        this.record(parent,'task.completion',true,undefined,{ref:e.ref,childID:e.childID,callID:e.callID,state:e.state,messageID:e.noticeMessageID,wake:!this.stopReason});
        if(!this.stopReason && e.source.status==='associated') pending.push({ref:e.ref,childID:e.childID!,source:{...e.source},ordinaryCompleted:e.state==='completed'});
        else {
          this.record(parent,'task.result',true,undefined,{ref:e.ref,source:{...e.source},resultFacts:{...e.resultFacts!}});
          if (!this.stopReason) this.solver.recordExecutionContextPressure(e);
        }
      }
      return pending;
    });
    // Public SDK I/O must not occupy the trusted state queue: stop and duplicate notices stay responsive.
    for (const read of reads) {
      let facts: ChildResult;
      let messages: Parameters<typeof classifyChildResult>[0] | undefined;
      let sdkReadOk = false;
      try {
        const data=(await this.options.client.session.messages({sessionID:read.childID},{throwOnError:true})).data;
        if (Array.isArray(data)) { messages=data; sdkReadOk=true; }
        facts=data?classifyChildResult(data,read.childID,read.source,read.ordinaryCompleted):unknownChildResult(read.source,'sdk_missing');
      } catch { facts=unknownChildResult(read.source,'sdk_error'); }
      await this.serial(() => {
        const e=this.dispatch.executionView.get(read.ref);
        if(!e || e.parent!==parent || e.childID!==read.childID) return;
        const child=this.bindings.get(read.childID);
        if(this.stopReason || child?.state!=='active' || Date.now()>=child.expiresAt) { suppressed=true;this.dispatch.suppressDelivery(e);facts=unknownChildResult(e.source,'stopped'); }
        else if(e.source.status!=='associated' || e.source.userMessageID!==read.source.userMessageID) facts=unknownChildResult(e.source,'source_conflict');
        this.dispatch.setResultFacts(e, facts);
        this.record(parent,'task.result',true,undefined,{ref:e.ref,source:{...e.source},resultFacts:{...facts}});
        // V19 Batch 4a (M1/D2): backfill only when configured and the SDK read succeeded (an empty array is a successful read;
        // a caught read failure is not). Accepted side effect: observeModelMessages may settle an active admission when the
        // exported message carries completed, writing an extra model.settled and turning a finalizeAll incomplete into completed.
        // Only configured runs take this path; the default-off path keeps its exact audit sequence and outcomes.
        if (!this.stopReason && !suppressed && this.settings.contextPressureConfigured() && sdkReadOk && messages) {
          this.observeModelMessages(read.childID, messages);
        }
        if (!this.stopReason && !suppressed) this.solver.recordExecutionContextPressure(e);
      });
    }
    if(this.stopReason || suppressed) throw new ControlDenied('run stopped');
    return { refs: accepted, replayed };
  }

  /** Audit correlation only: ties the task call to the child session reported by OpenCode, and releases an unconsumed pending slot. */
  private toolAfter(sessionID: string, body: Record<string, unknown>): { ok: true } | Outside {
    if (body.tool === 'skill') {
      const callID = typeof body.callID === 'string' ? body.callID : '';
      const name = callID ? this.recorder.takeSkillCall(sessionID, callID) : undefined;
      if (name) this.skills.recordCompletedSkill(this.bindings.get(sessionID), name, callID);
      return { ok: true };
    }
    if (isDispatchTool(body.tool)) {
      const metadata = (body.metadata && typeof body.metadata === 'object' ? body.metadata : {}) as Record<string, unknown>;
      // R2-05: v2 reports `sessionID`, v1 `sessionId`; two different values are a correlation conflict, never a choice.
      if (typeof metadata.sessionID === 'string' && typeof metadata.sessionId === 'string' && metadata.sessionID !== metadata.sessionId) throw new ControlDenied('completion correlation');
      const child = typeof metadata.sessionID === 'string' ? metadata.sessionID : typeof metadata.sessionId === 'string' ? metadata.sessionId : undefined;
      const callID = typeof body.callID === 'string' ? body.callID : '';
      this.record(sessionID, 'task.correlate', true, undefined, { callID, childSessionID: child ?? null,
        childBoundToCaller: child ? this.bindings.get(child)?.parentID === sessionID : false });
      const execution = this.dispatch.executionForCall(sessionID, callID);
      // A synchronous execution takes its child only from the bind; its wait view below judges any different child as untrusted.
      if (execution?.mode === 'background') this.dispatch.correlateBackgroundChild(execution, child, body.output);
      if (child) this.dispatch.attachChildToPending(sessionID, callID, child);
      const c=this.dispatch.syncCall(sessionID, callID);
      const localStop = execution ? localStopFor(execution) : undefined;
      if (c && execution && localStop && !c.displayed && child === c.childID && metadata.parentSessionId === sessionID) {
        // Guarded by `displayed`, not by state: a reliability isolation already closed the wait view (state 'done') without a display.
        return { execute: async () => {
          // V14: with the inventory on, the hand-back is immediate (the stop may still be running); otherwise it waits for the stop as before.
          const salvaged = this.dispatch.hasSalvage(execution), result = salvaged ? localStop.result : await this.dispatch.childStop(child!);
          return this.serial(() => {
            if (c.displayed) return { ok: true };
            const salvage = this.dispatch.salvageLine(execution);
            this.dispatch.finishSyncWait(c); this.dispatch.markSyncDisplayed(c);
            this.dispatch.setSyncFacts(c, unknownChildResult(c.source, localStop.reason));
            this.record(sessionID, 'sync.result', true, undefined, { callID, childID: child, facts: c.facts, localStop, ...(salvage ? { salvage } : {}) });
            // The existing plugin renders syncDisplay verbatim; no plugin/transport changes are needed.
            if (this.stopReason || this.bindings.get(sessionID)?.state !== 'active' || Date.now() >= this.options.expiresAt) return { ok: true };
            this.solver.recordExecutionContextPressure(execution);
            return { ok: true, syncDisplay: { callID, role: c.role, completeness: 'unknown', reason: localStop.reason,
              finish: null, textChars: null, source: c.source.status, decisionFacts: this.decisionFacts(execution), localStop: { ...localStop, ...(salvaged && !result ? {} : { result }) }, ...(salvage ? { salvage } : {}) } };
          });
        } };
      }
      if(c && c.state==='active') {
        this.dispatch.beginSyncRead(c);
        const binding=child?this.bindings.get(child):undefined, parent=this.bindings.get(sessionID);
        const trusted=!!child && metadata.parentSessionId===sessionID && c.childID===child && binding?.parentID===sessionID && binding.role===c.role && parent?.state==='active' && binding.state==='active' && Date.now()<Math.min(parent.expiresAt,binding.expiresAt);
        // The native task wrapper is host output; child report text cannot authorize completion.
        // Promotion returns background metadata and a running envelope through this same hook.
        const ordinaryCompleted=metadata.background!==true && typeof body.output==='string' && body.output.startsWith(`<task id="${child}" state="completed">\n`);
        const source={...c.source};
        return {execute:async()=>{
          let facts=unknownChildResult(source,trusted?(ordinaryCompleted?'missing_source':'native_not_completed'):'binding_identity');
          let ms: Parameters<typeof classifyChildResult>[0] | undefined;
          let sdkReadOk = false;
          if(trusted && ordinaryCompleted && !this.stopReason && source.status==='associated') {
            try {
              const data=(await this.options.client.session.messages({sessionID:child!},{throwOnError:true})).data;
              if (Array.isArray(data)) { ms=data; sdkReadOk=true; }
              facts=data?classifyChildResult(data,child!,source,true):unknownChildResult(source,'sdk_missing');
            } catch { facts=unknownChildResult(source,'sdk_error'); }
          } else if(source.status==='conflict')facts=unknownChildResult(source,'source_conflict');
          return this.serial(()=>{
            const current=this.dispatch.syncCall(sessionID, callID), b=child?this.bindings.get(child):undefined, p=this.bindings.get(sessionID);
            if(current!==c || c.state!=='reading')return {ok:true};
            this.dispatch.finishSyncWait(c);
            if(this.stopReason || p?.state!=='active' || b?.state!=='active' || Date.now()>=Math.min(p.expiresAt,b.expiresAt)){this.dispatch.setSyncFacts(c,unknownChildResult(c.source,'stopped'));this.dispatch.settleSync(c,this.stopReason||p?.state!=='active'||(b&&b.state!=='active')||Date.now()>=Math.min(p.expiresAt,b?.expiresAt??Infinity)?'cancelled':'failed');this.record(sessionID,'sync.result',true,undefined,{callID:c.callID,childID:c.childID,source:{...c.source},facts:{...c.facts!}});return {ok:true};}
            if (b.parentID !== sessionID || b.role !== c.role || this.dispatch.ownedTask(child!)?.parent !== sessionID || this.dispatch.ownedTask(child!)?.role !== c.role) facts=unknownChildResult(c.source,'binding_identity');
            else if(c.source.status!==source.status || c.source.userMessageID!==source.userMessageID || c.childID!==child)facts=unknownChildResult(c.source,'source_conflict');
            this.dispatch.setSyncFacts(c, facts);
            // Promotion (running envelope, background metadata) is not a terminal fact: the execution stays running until a trusted terminal is correlated (design §8.2, Q5).
            if(metadata.background!==true)this.dispatch.settleSync(c,trusted&&ordinaryCompleted&&facts.reason!=='binding_identity'?'completed':'failed');
            const execution=this.dispatch.executionView.get(c.execution);
            // V19 Batch 4a (M1/D2): only a non-promotion terminal settle evaluates. When configured and the SDK read succeeded
            // (empty array included; caught failures excluded), backfill first so late cache.read/finish can trigger.
            // Accepted side effect: observeModelMessages may settle an active admission on completed, adding model.settled and
            // turning finalizeAll incomplete into completed; this branch is unreachable while context pressure is unconfigured.
            if (!this.stopReason && metadata.background !== true && execution) {
              if (this.settings.contextPressureConfigured() && sdkReadOk && ms && child) this.observeModelMessages(child, ms);
              this.solver.recordExecutionContextPressure(execution);
            }
            const display={callID:c.callID,role:c.role,completeness:facts.completeness,reason:facts.reason,finish:facts.finish,textChars:facts.completeness==='unknown'?null:facts.textChars,source:c.source.status,decisionFacts:this.decisionFacts(execution!)};
            this.record(sessionID,'sync.result',true,undefined,{callID:c.callID,childID:c.childID,source:{...c.source},facts:{...facts}});
            if(c.displayed)return {ok:true};this.dispatch.markSyncDisplayed(c);return {ok:true,syncDisplay:display};
          });
        }};
      }
    }
    return { ok: true };
  }
}
