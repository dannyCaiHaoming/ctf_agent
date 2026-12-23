/**
 * facade 協作者（各自獨立的服務物件）的建立與持有（V23 §3）。
 * 建立順序與建構參數驗證交錯，兩者的先後決定「同時有多個錯誤時先報哪一個」，所以 facade 自有的步驟以兩個階段插在原位置。
 */
import { join } from 'node:path';
import { ArtifactPublisher } from '../artifact-tools.js';
import { CallbackManager } from '../callback-tools.js';
import { CandidatePackages } from '../candidate-package-tools.js';
import { CompletionRequests } from '../completion-tools.js';
import { JobManager, ToolContainers } from '../job-tools.js';
import { checkReachable } from '../run-prep.js';
import { TargetReachability, type TargetReachabilityChange } from '../target-reachability.js';
import { VerificationResults } from '../verification-results.js';
import { AuditView } from './audit-view.js';
import { callbackMaxActivePerSession } from './constructor-options.js';
import type { ControlSettings } from './control-settings.js';
import { KnowledgeCandidates } from './knowledge-candidates.js';
import { SkillDelivery } from './skill-delivery.js';
import type { AuditRecord, ControlOptions } from './types.js';

export interface Collaborators {
  readonly auditView: AuditView;
  readonly knowledge: KnowledgeCandidates;
  readonly skills: SkillDelivery;
  readonly reachability: TargetReachability;
  readonly jobs: JobManager;
  readonly toolContainers?: ToolContainers;
  readonly callbacks: CallbackManager;
  readonly publications: ArtifactPublisher;
  readonly packages: CandidatePackages;
  readonly completions: CompletionRequests;
  readonly verificationResults: VerificationResults;
}

export interface CollaboratorDeps {
  readonly options: ControlOptions;
  readonly audit: AuditRecord[];
  record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number;
  currentSeq(): number;
  onTargetChange(change: TargetReachabilityChange): void;
}

/** facade 插在建立過程中的兩個步驟；回傳值原樣交還 facade。 */
export interface CollaboratorStages<S extends { settings: ControlSettings }, B extends { unreachable: { refusals: number; spanMs: number } }> {
  /** Skill 送達之後、completion 狀態目錄之前：部署設定與隔離逾時驗證。 */
  settings(): S;
  /** job 管理之後、可達性判斷之前：HTTP／預算驗證與其狀態。 */
  budget(): B;
}

export function createCollaborators<S extends { settings: ControlSettings }, B extends { unreachable: { refusals: number; spanMs: number } }>(
  deps: CollaboratorDeps, stages: CollaboratorStages<S, B>): { collaborators: Collaborators; settings: S; budget: B } {
  const { options } = deps;
  const publications = new ArtifactPublisher();
  const packages = new CandidatePackages(publications);
  const verificationResults = new VerificationResults();
  const auditView = new AuditView(deps.audit, options);
  const knowledge = new KnowledgeCandidates(options);
  const skills = new SkillDelivery(options, knowledge, auditView, (...entry) => deps.record(...entry), () => deps.currentSeq());
  const staged = stages.settings(), { settings } = staged;
  const completions = new CompletionRequests(join(options.workdir, '..', 'state', 'completion'), { requireVerification: options.budget.requireVerification === true });
  const toolContainers = options.toolImage
    ? new ToolContainers({ image: options.toolImage, prefix: `ctf-${options.runId ?? 'run'}`, mounts: options.toolMounts, extraEnv: options.toolEnv })
    : undefined;
  const jobs = new JobManager({ jobsRoot: join(options.workdir, '..', 'state', 'jobs'), containers: toolContainers });
  const budget = stages.budget();
  const reachability = new TargetReachability({ ...budget.unreachable, now: options.targetClock ?? Date.now, probe: options.targetProbe ?? checkReachable,
    onChange: change => deps.onTargetChange(change) });
  const maxActivePerSession = callbackMaxActivePerSession(options.budget);
  const callbacks = new CallbackManager({
    config: settings.deployment.callback,
    redactions: [...(options.redactions ?? []), ...(options.callbackToken ? [options.callbackToken] : [])],
    token: options.callbackToken,
    backend: options.callbackBackend,
    ...(settings.explicitDeploymentMode ? { deploymentMode: settings.explicitDeploymentMode } : {}),
    effectiveDeploymentMode: settings.deployment.mode,
    allowHttpStatic: Boolean(options.budget.allowCallbackHttpStatic),
    allowRespond: options.budget.allowCallbackRespond === true,
    ...(maxActivePerSession !== undefined ? { maxActivePerSession } : {}),
    // V22 §4.6：只記宿主識別碼與計數；去重由 manager 負責（每題每個計數值至多一次）。
    onStaticStallSignal: ({ challengeId, sessionID, channel, stalledChannels }) => {
      deps.record(sessionID, 'callback.static_stall_signal', true, undefined, { challengeId, sessionID, channel, stalledChannels });
    }
  });
  return { collaborators: { auditView, knowledge, skills, reachability, jobs, toolContainers, callbacks, publications, packages, completions, verificationResults },
    settings: staged, budget };
}
