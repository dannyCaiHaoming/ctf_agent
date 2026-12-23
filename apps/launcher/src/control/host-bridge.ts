/**
 * 把 facade 的模組組成子模組取用的 `ControlHost`（V23 §5）。只做接線、不放判斷。
 * 消費檔拿到的是窄介面而不是整個模組；成員一律在呼叫當下取值，建構後替換成員仍然生效。
 */
import type { CandidateChecks } from './candidate-readiness.js';
import type { AuditLog } from './audit-log.js';
import type { Collaborators } from './collaborators.js';
import type { ControlFacts } from './control-facts.js';
import type { ControlSettings } from './control-settings.js';
import type { DispatchState } from './dispatch-state.js';
import type { EvidenceFacts } from './evidence-facts.js';
import type { ControlHost } from './host.js';
import type { HttpAccess } from './http-access.js';
import { checkProgress, isCriticArtifactRead } from './policy.js';
import type { ProcessRecorder } from './process-recorder.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { SessionRoots } from './session-roots.js';
import type { SolverLifecycle } from './solver-lifecycle.js';
import type { ControlOptions } from './types.js';

export interface HostModules {
  readonly options: ControlOptions;
  readonly auditLog: AuditLog;
  readonly dispatch: DispatchState;
  readonly solver: SolverLifecycle;
  readonly ledger: ResourceLedger;
  readonly recorder: ProcessRecorder;
  readonly evidenceFacts: EvidenceFacts;
  readonly controlFacts: ControlFacts;
  readonly settings: ControlSettings;
  readonly collaborators: Collaborators;
  readonly sessionRoots: SessionRoots;
  readonly httpAccess: HttpAccess;
  readonly candidates: CandidateChecks;
}

/** 仍屬 facade 的少數能力（佇列、准入、純量狀態與可被替換的公開快照）。 */
export interface HostFacade extends Pick<ControlHost, 'record' | 'cleaner' | 'serial' | 'verifierExecution' | 'checkReconTool' | 'checkExperience' |
  'executionSnapshot' | 'resourceSnapshot' | 'publicationSnapshot' | 'verificationResultSnapshot' | 'usageSnapshot' | 'candidateReadiness'> {
  stopReason(): string | undefined;
  admitted(): number;
  observed(): number;
}

export function createControlHost({ modules, facade }: { modules: HostModules; facade: HostFacade }): ControlHost {
  const { dispatch, solver, ledger, recorder, evidenceFacts, controlFacts, settings, collaborators, sessionRoots, httpAccess, candidates, auditLog } = modules;
  return {
    options: modules.options,
    get stopReason() { return facade.stopReason(); },
    get admitted() { return facade.admitted(); },
    get observed() { return facade.observed(); },
    get admittedJobs() { return ledger.admittedJobs; },
    get seq() { return auditLog.seq; },
    audit: auditLog.entries,
    executions: dispatch.executionView,
    get reconTurns() { return solver.reconTurnView; },
    get processFailures() { return recorder.processFailureView; },
    get preparations() { return ledger.preparationView; },
    get outputSources() { return ledger.outputSourceView; },
    get fileSources() { return ledger.fileSourceView; },
    get verificationJobs() { return ledger.verificationJobView; },
    handoffExportOf: noteId => recorder.handoffExportOf(noteId),
    registerHandoffExport: (noteId, operation) => { recorder.registerHandoffExport(noteId, operation); },
    get jobs() { return collaborators.jobs; },
    get publications() { return collaborators.publications; },
    get verificationResults() { return collaborators.verificationResults; },
    get knowledge() { return collaborators.knowledge; },
    get skills() { return collaborators.skills; },
    get auditView() { return collaborators.auditView; },
    get callbacks() { return collaborators.callbacks; },
    get completions() { return collaborators.completions; },
    get reachability() { return collaborators.reachability; },
    get packages() { return collaborators.packages; },
    deployment: settings.deployment,
    disabledRoles: settings.disabledRoles,
    explicitDeploymentMode: settings.explicitDeploymentMode,
    httpBodyPacingEnabled: () => settings.httpBodyPacingEnabled(),
    prefetchedMountTargets: () => settings.prefetchedMountTargets(),
    live: binding => dispatch.live(binding),
    record: (...entry) => facade.record(...entry),
    cleaner: store => facade.cleaner(store),
    contextSettings: () => settings.contextSettings(),
    runningExecutionOf: sessionID => dispatch.runningExecutionOf(sessionID),
    turnExecution: binding => dispatch.turnExecution(binding),
    verifierExecution: binding => facade.verifierExecution(binding),
    contextSnapshot: binding => facade.serial(() => solver.contextSnapshot(binding)),
    solverClosureConfigured: () => settings.solverClosureConfigured(),
    executionSnapshot: () => facade.executionSnapshot(),
    resourceSnapshot: () => facade.resourceSnapshot(),
    publicationSnapshot: () => facade.publicationSnapshot(),
    visiblePublications: (binding, run) => evidenceFacts.visiblePublications(binding, run),
    auditProvenance: (run, challenge, rows) => evidenceFacts.auditProvenance(run, challenge, rows),
    challengeTimeReserve: (challenge, now) => controlFacts.challengeTimeReserve(challenge, now),
    channelCapabilities: (binding, challengeId) => controlFacts.channelCapabilities(binding, challengeId),
    challengePhase: challengeId => controlFacts.challengePhase(challengeId),
    hostFacts: (ids, now) => controlFacts.hostFacts(ids, now),
    resolveDispatchReferences: (binding, store, challengeId, clean, wbRows) => evidenceFacts.resolveDispatchReferences(binding, store, challengeId, clean, wbRows),
    roots: binding => sessionRoots.roots(binding),
    initializeRoots: binding => sessionRoots.initializeRoots(binding),
    createRoots: (binding, roots) => sessionRoots.createRoots(binding, roots),
    criticArtifactRead: (binding, name) => isCriticArtifactRead(binding, name),
    checkReconTool: (binding, name) => facade.checkReconTool(binding, name),
    checkVisibleRef: (binding, run, ref) => evidenceFacts.checkVisibleRef(binding, run, ref),
    source: (binding, kind, resource, execution) => sessionRoots.source(binding, kind, resource, execution),
    publishedBytes: (binding, run, path) => sessionRoots.publishedBytes(binding, run, path),
    httpAdapter: (binding, roots) => httpAccess.httpAdapter(binding, roots),
    httpHopHooks: (binding, target) => httpAccess.httpHopHooks(binding, target),
    jobBinding: (binding, roots) => sessionRoots.jobBinding(binding, roots),
    settleResource: (...entry) => ledger.settleResource(...entry),
    setJob: (operation, job) => ledger.setJob(operation, job),
    setOutcome: (operation, outcome) => ledger.setOutcome(operation, outcome),
    addOutputKey: (operation, key) => ledger.addOutputKey(operation, key),
    recordOutput: (ref, output) => ledger.recordOutput(ref, output),
    recordFileSource: (key, file) => ledger.recordFileSource(key, file),
    recordVerificationJob: (job, verification) => ledger.recordVerificationJob(job, verification),
    recordPreparation: (handle, preparation) => ledger.recordPreparation(handle, preparation),
    markExplicitPublished: ref => ledger.markExplicitPublished(ref),
    pauseProcess: (binding, callID) => recorder.pauseProcess(binding, callID),
    notePublished: (execution, ref) => ledger.notePublished(execution, ref),
    resetSolverStreak: (sessionID, artifactSha256) => solver.resetSolverStreak(sessionID, artifactSha256),
    candidateReadiness: (challenge, version) => facade.candidateReadiness(challenge, version),
    verificationResultSnapshot: () => facade.verificationResultSnapshot(),
    serial: fn => facade.serial(fn),
    checkExperience: (binding, name) => facade.checkExperience(binding, name),
    processScope: (binding, body) => recorder.processScope(binding, body),
    coordinatorNote: (binding, body) => recorder.coordinatorNote(binding, body),
    isValidEvidenceRef: (run, challenge, store, ref) => evidenceFacts.isValidEvidenceRef(run, challenge, store, ref),
    challengeRefKinds: (run, challenge) => ledger.challengeRefKinds(run, challenge),
    recordWorkbookEntry: (sessionID, store, challenge, args, note) => recorder.recordWorkbookEntry(sessionID, store, challenge, args, note),
    checkProgress: (binding, name) => checkProgress(binding, name),
    httpBounds: () => settings.httpBounds(),
    usageSnapshot: () => facade.usageSnapshot(),
    progressChannels: binding => controlFacts.progressChannels(binding),
    skillRefsHintState: (role, challenge) => evidenceFacts.skillRefsHintState(role, challenge),
    latestPackages: () => evidenceFacts.latestPackages(),
    stopAndReportFacts: (binding, note, now) => controlFacts.stopAndReportFacts(binding, note, now),
    coordinatorNoteWarnings: (binding, note) => controlFacts.coordinatorNoteWarnings(binding, note),
    markSkipReviewWithActiveChannels: () => { solver.markSkipReviewWithActiveChannels(); },
    setLastStopReasonCode: code => { solver.setLastStopReasonCode(code); },
    checkDeclaration: (binding, raw, assigning) => dispatch.checkDeclaration(binding, raw, assigning),
    setDeclaration: (parent, role, record) => dispatch.setDeclaration(parent, role, record),
    deleteDeclaration: (parent, role) => dispatch.deleteDeclaration(parent, role),
    closuresSinceReview: challenge => collaborators.auditView.closuresSinceReview(challenge),
    criticReviewRecommended: (challenge, now, run) => controlFacts.criticReviewRecommended(challenge, now, run),
    checkVerification: r => candidates.checkVerification(r)
  };
}
