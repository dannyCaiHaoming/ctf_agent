/**
 * 被搬出 ControlService 的程式向 facade 取用的成員。只放型別：狀態所有權與狀態轉移仍在 facade，
 * 子模組經由這個介面讀取，不反向匯入 control-service。
 */
import type { ArtifactPublisher, Publication } from '../artifact-tools.js';
import type { CallbackManager } from '../callback-tools.js';
import type { CandidatePackages } from '../candidate-package-tools.js';
import type { CompletionRequests } from '../completion-tools.js';
import type { ExperienceStore, WorkbookRow } from '../experience-store.js';
import type { TargetReachability } from '../target-reachability.js';
import type { CoordinatorChallenge, DispatchReferencesResult } from '../workbook.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { ContextSettings, DeploymentSettings } from '../../../cli/src/composition/releaseProfile.js';
import type { KnowledgeCandidates } from './knowledge-candidates.js';
import type { SkillDelivery } from './skill-delivery.js';
import type { AuditRecord, Binding, BindingChannelSnapshot, ChallengeChannelSnapshot, ChallengePhase, ChallengeTimeReserve, ControlOptions, Execution, Preparation, ReconTurns, Resource, Role, SolverClosure } from './types.js';

export interface ControlHost {
  // run 設定與純量狀態；純量經 getter 提供，讀到的是當下值。
  readonly options: ControlOptions;
  readonly stopReason: string | undefined;
  readonly admitted: number;
  readonly observed: number;
  readonly admittedJobs: number;

  // facade 擁有的集合。
  readonly audit: AuditRecord[];
  readonly executions: ReadonlyMap<string, Execution>;
  readonly reconTurns: ReadonlyMap<string, ReconTurns>;
  readonly processFailures: ReadonlyMap<string, { at: number; callID?: string }>;
  readonly preparations: Map<string, Preparation>;

  // 協作者。
  readonly knowledge: KnowledgeCandidates;
  readonly skills: SkillDelivery;
  readonly callbacks: CallbackManager;
  readonly completions: CompletionRequests;
  readonly reachability: TargetReachability;
  readonly packages: CandidatePackages;

  // 部署與角色開關。
  readonly deployment: DeploymentSettings;
  readonly disabledRoles: ReadonlySet<Role>;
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
  refreshSolverClosure(binding: Binding, now?: number): SolverClosure | undefined;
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
}
