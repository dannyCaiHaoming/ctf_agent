/**
 * 被搬出 ControlService 的程式向 facade 取用的成員。只放型別：狀態所有權與狀態轉移仍在 facade，
 * 子模組經由這個介面讀取，不反向匯入 control-service。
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
import type { AuditRecord, Binding, BindingChannelSnapshot, CandidateReadiness, ChallengeChannelSnapshot, ChallengePhase, ChallengeTimeReserve, ContextSnapshot, ControlOptions, DeclarationRecord, Execution, Preparation, ReconTurns, Resource, Role, SessionUsage } from './types.js';

export interface ControlHost {
  // run 設定與純量狀態；純量經 getter 提供，讀到的是當下值。
  readonly options: ControlOptions;
  readonly stopReason: string | undefined;
  readonly admitted: number;
  readonly observed: number;
  readonly admittedJobs: number;
  readonly seq: number;

  // facade 擁有的集合。
  readonly audit: AuditRecord[];
  readonly executions: ReadonlyMap<string, Execution>;
  readonly reconTurns: ReadonlyMap<string, ReconTurns>;
  readonly processFailures: ReadonlyMap<string, { at: number; callID?: string }>;
  readonly preparations: Map<string, Preparation>;
  readonly outputSources: Map<string, { source: ArtifactSource; bytes?: Buffer; complete?: boolean; settled: boolean; cleanlySettled: boolean; seq: number; terminalResult?: string }>;
  readonly fileSources: Map<string, { sha256: string; source: ArtifactSource }>;
  readonly verificationJobs: Map<string, { sessionID: string; execution: string; version: string; association: Record<string, unknown>; terminal: { state: string; exitCode: number | null } }>;
  readonly explicitPublishedRefs: Set<string>;
  /** handoff note 快照匯出，按 note id 保留同一個 Promise，重播不重跑匯出。 */
  readonly handoffExports: Map<number, Promise<unknown>>;

  // 協作者。
  readonly knowledge: KnowledgeCandidates;
  readonly skills: SkillDelivery;
  readonly auditView: AuditView;
  readonly callbacks: CallbackManager;
  readonly completions: CompletionRequests;
  readonly reachability: TargetReachability;
  readonly packages: CandidatePackages;
  readonly jobs: JobManager;
  readonly publications: ArtifactPublisher;
  readonly verificationResults: VerificationResults;

  // 部署與角色開關。
  readonly deployment: DeploymentSettings;
  readonly disabledRoles: ReadonlySet<Role>;
  /** 未套預設值的部署模式：靜態 HTTP 回應要求明確指定 local-docker。 */
  readonly explicitDeploymentMode: DeploymentSettings['mode'] | undefined;
  httpBodyPacingEnabled(): boolean;
  prefetchedMountTargets(): string[];

  // 准入、稽核與呈現。
  live(binding: Binding): void;
  record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number;
  /** 呈現時的清理器：經驗庫去密後再套用 run 登記的 redactions。 */
  cleaner(store: ExperienceStore | undefined): (text: string) => string;
  contextSettings(): ContextSettings;

  // 執行事實與快照。
  runningExecutionOf(sessionID: string): Execution | undefined;
  turnExecution(binding: Binding): Execution | undefined;
  verifierExecution(binding: Binding): Execution & { version: string };
  /** 在序列區刷新 closure、提交檢查點後回傳不可變事實；投影組裝只讀這份快照。 */
  contextSnapshot(binding: Binding): Promise<ContextSnapshot>;
  solverClosureConfigured(): boolean;
  executionSnapshot(): Execution[];
  resourceSnapshot(): ReadonlyArray<Pick<Resource, 'run' | 'challengeId' | 'sessionID' | 'callID' | 'tool' | 'state' | 'job' | 'deadline'>>;
  publicationSnapshot(): ReturnType<ArtifactPublisher['snapshot']>;
  visiblePublications(binding: Binding, run: string): Publication[];
  auditProvenance(run: string, challenge: string, rows: readonly WorkbookRow[]): { provenance: NonNullable<CoordinatorChallenge['provenance']>; unreviewedRefutations: number[] };
  challengeTimeReserve(challenge: string, now: number): ChallengeTimeReserve | undefined;
  channelCapabilities(binding?: Binding, challengeId?: string): { challenge?: ChallengeChannelSnapshot; binding?: BindingChannelSnapshot };
  challengePhase(challengeId: string): ChallengePhase;
  hostFacts(ids: readonly string[], now: number): Record<string, unknown> | undefined;
  resolveDispatchReferences(binding: Binding, store: ExperienceStore, challengeId: string, clean: (text: string) => string,
    wbRows?: ReadonlyArray<WorkbookRow>): DispatchReferencesResult | undefined;

  // 工作目錄。
  roots(binding: Binding): WorkspaceRoots;
  initializeRoots(binding: Binding): Promise<void>;
  createRoots(binding: Binding, roots: WorkspaceRoots): Promise<void>;

  // 工具執行段：檢查、I/O 輔助與狀態登記（實作與狀態轉移在 facade）。
  criticArtifactRead(binding: Binding, name: string): boolean;
  checkReconTool(binding: Binding, name: string): void;
  checkVisibleRef(binding: Binding, run: string, ref: unknown): void;
  source(binding: Binding, kind: ArtifactSource['kind'], resource: string, execution?: string): ArtifactSource;
  publishedBytes(binding: Binding, run: string, path: string): ReturnType<ArtifactPublisher['bytes']>;
  httpAdapter(binding: Binding, roots: WorkspaceRoots): { adapter: ReturnType<typeof createHttpTools>; target: string };
  httpHopHooks(binding: Binding, target: string): Pick<HttpOperation, 'onHop' | 'admitHop'>;
  jobBinding(binding: Binding, roots: WorkspaceRoots): JobBinding;
  settleResource(resource: Resource, result: string, exitCode?: number | null, streams?: ReturnType<JobManager['terminalStreams']>, outcome?: Record<string, unknown>, jobTerminalConfirmed?: boolean): void;
  pauseProcess(binding: Binding, callID?: string): void;
  notePublished(execution: string, ref: string): void;
  resetSolverStreak(sessionID: string, artifactSha256?: string): void;
  candidateReadiness(challenge: string, version: string): Promise<CandidateReadiness>;
  verificationResultSnapshot(): ReturnType<VerificationResults['snapshot']>;

  // 受管工具的序列區：佇列、准入、登記與可變欄位的寫入（實作與狀態轉移在 facade）。
  /** facade 的同一條序列佇列；佇列外的執行段要回到序列區時用。 */
  serial<T>(fn: () => T): Promise<T>;
  checkExperience(binding: Binding, name: string): void;
  processScope(binding: Binding, body: Record<string, unknown>): ProcessScope;
  coordinatorNote(binding: Binding, body: Record<string, unknown>): Record<string, unknown>;
  isValidEvidenceRef(run: string, challenge: string, store: ExperienceStore, ref: string): boolean;
  challengeRefKinds(run: string, challenge: string): Map<string, string>;
  recordWorkbookEntry(sessionID: string, store: ExperienceStore, challenge: string, args: unknown, note: { id: number; sequence: number }): { warnings: string[] } | undefined;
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
  checkDeclaration(binding: Binding, raw: unknown, assigning: boolean): { role: Role; challenge?: string; version?: string; focusIds?: number[] };
  setDeclaration(parent: string, role: Role, record: DeclarationRecord): void;
  deleteDeclaration(parent: string, role: Role): boolean;
  closuresSinceReview(challenge: string): number;
  criticReviewRecommended(challenge: string, now: number, run?: string): boolean;
  checkVerification: Parameters<VerificationResults['read']>[2];
}
