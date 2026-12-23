/**
 * 被搬出 ControlService 的程式向 facade 取用的能力。只放型別：狀態由 facade 與其狀態機持有，
 * 子模組經由這些介面讀取，不反向匯入 control-service。
 * 消費檔只依賴自己用到的介面；`ControlHost` 是它們的組合，只給 `host-bridge.ts` 組裝。
 */
import type { ArtifactPublisher, ArtifactSource, Publication } from '../artifact-tools.js';
import type { CallbackManager } from '../callback-tools.js';
import type { CandidatePackages } from '../candidate-package-tools.js';
import type { CompletionRequests } from '../completion-tools.js';
import type { ExperienceStore, ProcessScope, WorkbookRow } from '../experience-store.js';
import type { createHttpTools, HttpOperation } from '../http-tools.js';
import type { JobBinding, JobManager } from '../job-tools.js';
import type { StopReasonCode, validateProgressNote } from '../progress-ledger.js';
import type { TargetReachability } from '../target-reachability.js';
import type { VerificationResults } from '../verification-results.js';
import type { CoordinatorChallenge, DispatchReferencesResult } from '../workbook.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { ContextSettings, DeploymentSettings } from '../../../cli/src/composition/releaseProfile.js';
import type { AuditView } from './audit-view.js';
import type { KnowledgeCandidates } from './knowledge-candidates.js';
import type { SkillDelivery } from './skill-delivery.js';
import type { AuditRecord, Binding, BindingChannelSnapshot, CandidateReadiness, ChallengeChannelSnapshot, ChallengePhase, ChallengeTimeReserve, ContextSnapshot, ControlOptions, DeclarationRecord, Execution, FileSource, OutputSource, Preparation, ReconTurns, Resource, Role, SessionUsage, VerificationJob } from './types.js';

// ---- 共用能力 ----

export interface AuditSink {
  record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number;
}
export interface RunConfig { readonly options: ControlOptions }
/** run 設定與純量狀態；純量經 getter 提供，讀到的是當下值。 */
export interface RunView extends RunConfig {
  readonly stopReason: string | undefined;
  readonly admitted: number;
  readonly observed: number;
}
export interface BindingGuard { live(binding: Binding): void }
export interface SettingsView { contextSettings(): ContextSettings }
export interface Presentation extends SettingsView {
  /** 呈現時的清理器：經驗庫去密後再套用 run 登記的 redactions。 */
  cleaner(store: ExperienceStore | undefined): (text: string) => string;
}
/** facade 的同一條序列佇列；佇列外的執行段要回到序列區時用。 */
export interface QueueAccess { serial<T>(fn: () => T): Promise<T> }

export interface KnowledgeAccess { readonly knowledge: KnowledgeCandidates }
export interface SkillAccess { readonly skills: SkillDelivery }
export interface PublicationView { publicationSnapshot(): ReturnType<ArtifactPublisher['snapshot']> }
export interface PublicationStore extends PublicationView { readonly publications: ArtifactPublisher }
export interface PackageAccess { readonly packages: CandidatePackages }
export interface RootsAccess { roots(binding: Binding): WorkspaceRoots }
export interface TimeReserveView { challengeTimeReserve(challenge: string, now: number): ChallengeTimeReserve | undefined }
export interface ChannelView { channelCapabilities(binding?: Binding, challengeId?: string): { challenge?: ChallengeChannelSnapshot; binding?: BindingChannelSnapshot } }
export interface CriticReviewFacts {
  closuresSinceReview(challenge: string): number;
  criticReviewRecommended(challenge: string, now: number, run?: string): boolean;
}
export interface CompletionView extends RunConfig { readonly completions: CompletionRequests }

// ---- context 投影 ----

/** 各角色投影共用；角色專屬成員由下面各介面補上。 */
export interface ContextHost extends RunView, BindingGuard, Presentation {}

/** intake 區塊需要的部署事實。 */
export interface IntakeHost extends CompletionView {
  readonly callbacks: CallbackManager;
  readonly deployment: DeploymentSettings;
  readonly disabledRoles: ReadonlySet<Role>;
  httpBodyPacingEnabled(): boolean;
  prefetchedMountTargets(): string[];
}
/** 單題角色的 state 區塊。 */
export interface InvestigationStateHost extends ContextHost, PublicationView, ChannelView {
  readonly reconTurns: ReadonlyMap<string, ReconTurns>;
  readonly processFailures: ReadonlyMap<string, { at: number; callID?: string }>;
  readonly admittedJobs: number;
  readonly audit: readonly AuditRecord[];
  readonly callbacks: CallbackManager;
  resourceSnapshot(): ReadonlyArray<Pick<Resource, 'run' | 'challengeId' | 'sessionID' | 'callID' | 'tool' | 'state' | 'job' | 'deadline'>>;
  solverClosureConfigured(): boolean;
  challengePhase(challengeId: string): ChallengePhase;
}
export interface DispatchReferenceView {
  resolveDispatchReferences(binding: Binding, store: ExperienceStore, challengeId: string, clean: (text: string) => string,
    wbRows?: ReadonlyArray<WorkbookRow>): DispatchReferencesResult | undefined;
}
export interface CoordinatorContextHost extends ContextHost, IntakeHost, KnowledgeAccess, PublicationView, ChannelView, TimeReserveView {
  readonly audit: readonly AuditRecord[];
  readonly reachability: TargetReachability;
  executionSnapshot(): Execution[];
  auditProvenance(run: string, challenge: string, rows: readonly WorkbookRow[]): { provenance: NonNullable<CoordinatorChallenge['provenance']>; unreviewedRefutations: number[] };
  hostFacts(ids: readonly string[], now: number): Record<string, unknown> | undefined;
}
export interface ReferenceContextHost extends ContextHost, IntakeHost, KnowledgeAccess, SkillAccess {}
export interface StaticAnalystContextHost extends ContextHost, CompletionView, KnowledgeAccess, SkillAccess, DispatchReferenceView {
  visiblePublications(binding: Binding, run: string): Publication[];
  turnExecution(binding: Binding): Execution | undefined;
}
export interface VerifierContextHost extends ContextHost, AuditSink, RootsAccess, PackageAccess {
  readonly executions: ReadonlyMap<string, Execution>;
  recordPreparation(handle: string, preparation: Preparation): void;
  initializeRoots(binding: Binding): Promise<void>;
  verifierExecution(binding: Binding): Execution & { version: string };
}
/** context.prepare 的分派與 recon／domain-solver／engineer 主路徑；分派到哪個角色就需要哪個角色的能力。 */
export interface InvestigationContextHost extends CoordinatorContextHost, ReferenceContextHost, StaticAnalystContextHost, VerifierContextHost, InvestigationStateHost, DispatchReferenceView {
  runningExecutionOf(sessionID: string): Execution | undefined;
  /** 在序列區刷新 closure、提交檢查點後回傳不可變事實；投影組裝只讀這份快照。 */
  contextSnapshot(binding: Binding): Promise<ContextSnapshot>;
}
/** 投影狀態與送達登記。 */
export interface ContextDeliveryHost extends AuditSink, SkillAccess {}

// ---- 受管工具 ----

export interface CriticReadHost extends RunConfig, PublicationStore {
  readonly outputSources: ReadonlyMap<string, OutputSource>;
  readonly jobs: JobManager;
}
/** 受管工具執行段：檢查、I/O 輔助與狀態登記（檢查在 facade、I/O 輔助在 session-roots／http-access，資源狀態在 ResourceLedger）。 */
export interface ToolExecutionHost extends AuditSink, RunView, BindingGuard, CriticReadHost, KnowledgeAccess, PackageAccess, RootsAccess {
  readonly seq: number;
  readonly preparations: ReadonlyMap<string, Preparation>;
  readonly fileSources: ReadonlyMap<string, FileSource>;
  readonly verificationJobs: ReadonlyMap<string, VerificationJob>;
  readonly callbacks: CallbackManager;
  readonly verificationResults: VerificationResults;
  readonly reachability: TargetReachability;
  readonly deployment: DeploymentSettings;
  /** 未套預設值的部署模式：靜態 HTTP 回應要求明確指定 local-docker。 */
  readonly explicitDeploymentMode: DeploymentSettings['mode'] | undefined;
  verifierExecution(binding: Binding): Execution & { version: string };
  verificationResultSnapshot(): ReturnType<VerificationResults['snapshot']>;
  candidateReadiness(challenge: string, version: string): Promise<CandidateReadiness>;
  visiblePublications(binding: Binding, run: string): Publication[];
  criticArtifactRead(binding: Binding, name: string): boolean;
  checkReconTool(binding: Binding, name: string): void;
  checkVisibleRef(binding: Binding, run: string, ref: unknown): void;
  createRoots(binding: Binding, roots: WorkspaceRoots): Promise<void>;
  source(binding: Binding, kind: ArtifactSource['kind'], resource: string, execution?: string): ArtifactSource;
  publishedBytes(binding: Binding, run: string, path: string): ReturnType<ArtifactPublisher['bytes']>;
  httpAdapter(binding: Binding, roots: WorkspaceRoots): { adapter: ReturnType<typeof createHttpTools>; target: string };
  httpHopHooks(binding: Binding, target: string): Pick<HttpOperation, 'onHop' | 'admitHop'>;
  jobBinding(binding: Binding, roots: WorkspaceRoots): JobBinding;
  settleResource(resource: Resource, result: string, exitCode?: number | null, streams?: ReturnType<JobManager['terminalStreams']>, outcome?: Record<string, unknown>, jobTerminalConfirmed?: boolean): void;
  pauseProcess(binding: Binding, callID?: string): void;
  notePublished(execution: string, ref: string): void;
  setJob(operation: Resource, job: string): void;
  setOutcome(operation: Resource, outcome: Record<string, unknown>): void;
  addOutputKey(operation: Resource, key: string): void;
  recordOutput(ref: string, output: OutputSource): void;
  recordFileSource(key: string, file: FileSource): void;
  recordVerificationJob(job: string, verification: VerificationJob): void;
  recordPreparation(handle: string, preparation: Preparation): void;
  markExplicitPublished(ref: string): void;
  resetSolverStreak(sessionID: string, artifactSha256?: string): void;
}
export interface ProgressHost extends AuditSink, RunView, SettingsView, KnowledgeAccess, CompletionView, ChannelView, TimeReserveView {
  readonly admittedJobs: number;
  readonly audit: readonly AuditRecord[];
  readonly auditView: AuditView;
  readonly callbacks: CallbackManager;
  prefetchedMountTargets(): string[];
  challengePhase(challengeId: string): ChallengePhase;
  candidateReadiness(challenge: string, version: string): Promise<CandidateReadiness>;
  checkProgress(binding: Binding, name: string): void;
  httpBounds(): Record<string, unknown>;
  usageSnapshot(): { sessions: Record<string, SessionUsage>; total: SessionUsage };
  progressChannels(binding: Binding): { challenges: Record<string, Omit<ChallengeChannelSnapshot, 'challenge'>>; binding: BindingChannelSnapshot };
  skillRefsHintState(role: Role, challenge: string): { deliveredFiles: Set<string> } | null;
  latestPackages(): Array<[string, string]>;
  stopAndReportFacts(binding: Binding, note: ReturnType<typeof validateProgressNote>, now: number): { warnings: string[]; stopReasonSupported?: boolean };
  coordinatorNoteWarnings(binding: Binding, note: ReturnType<typeof validateProgressNote>): string[];
  markSkipReviewWithActiveChannels(): void;
  setLastStopReasonCode(code: StopReasonCode): void;
}
export interface AssignmentHost extends AuditSink, RunConfig, BindingGuard, SettingsView, QueueAccess, KnowledgeAccess, PackageAccess, TimeReserveView, CriticReviewFacts {
  readonly auditView: AuditView;
  readonly executions: ReadonlyMap<string, Execution>;
  skillRefsHintState(role: Role, challenge: string): { deliveredFiles: Set<string> } | null;
  checkDeclaration(binding: Binding, raw: unknown, assigning: boolean): { role: Role; challenge?: string; version?: string; focusIds?: number[] };
  setDeclaration(parent: string, role: Role, record: DeclarationRecord): void;
  deleteDeclaration(parent: string, role: Role): boolean;
}
/** recon.read 匯出與 handoff 快照。 */
export interface HandoffHost extends AuditSink, RunConfig, BindingGuard, RootsAccess {
  /** handoff note 快照匯出，按 note id 保留同一個 Promise，重播不重跑匯出。 */
  handoffExportOf(noteId: number): Promise<unknown> | undefined;
  registerHandoffExport(noteId: number, operation: Promise<unknown>): void;
  readonly processFailures: ReadonlyMap<string, { at: number; callID?: string }>;
  readonly publications: ArtifactPublisher;
  source(binding: Binding, kind: ArtifactSource['kind'], resource: string, execution?: string): ArtifactSource;
}
export interface ExperienceHost extends HandoffHost, SettingsView {
  checkExperience(binding: Binding, name: string): void;
  processScope(binding: Binding, body: Record<string, unknown>): ProcessScope;
  coordinatorNote(binding: Binding, body: Record<string, unknown>): Record<string, unknown>;
  isValidEvidenceRef(run: string, challenge: string, store: ExperienceStore, ref: string): boolean;
  challengeRefKinds(run: string, challenge: string): Map<string, string>;
  recordWorkbookEntry(sessionID: string, store: ExperienceStore, challenge: string, args: unknown, note: { id: number; sequence: number }): { warnings: string[] } | undefined;
  pauseProcess(binding: Binding, callID?: string): void;
}
export interface CompletionHost extends AuditSink, RunView, BindingGuard, CompletionView, PackageAccess {
  readonly verificationResults: VerificationResults;
  readonly outputSources: ReadonlyMap<string, OutputSource>;
  checkVerification: Parameters<VerificationResults['read']>[2];
}

// ---- 組裝 ----

/** `createControlHost` 提供的全部能力；只有組裝端匯入。 */
export interface ControlHost extends InvestigationContextHost, ContextDeliveryHost, ToolExecutionHost, ProgressHost, AssignmentHost, ExperienceHost, CompletionHost {}
