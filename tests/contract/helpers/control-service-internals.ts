import { vi, type MockInstance } from 'vitest';
import { ControlService } from '../../../apps/launcher/src/control-service.js';
import { AuditLog } from '../../../apps/launcher/src/control/audit-log.js';
import { AuditView } from '../../../apps/launcher/src/control/audit-view.js';
import { CandidateChecks } from '../../../apps/launcher/src/control/candidate-readiness.js';
import { ChildFlows } from '../../../apps/launcher/src/control/child-flows.js';
import type { Collaborators } from '../../../apps/launcher/src/control/collaborators.js';
import { ControlFacts } from '../../../apps/launcher/src/control/control-facts.js';
import { ControlSettings } from '../../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../../apps/launcher/src/control/dispatch-state.js';
import { EvidenceFacts } from '../../../apps/launcher/src/control/evidence-facts.js';
import { ProcessRecorder } from '../../../apps/launcher/src/control/process-recorder.js';
import { ResourceLedger } from '../../../apps/launcher/src/control/resource-ledger.js';
import { SessionRoots } from '../../../apps/launcher/src/control/session-roots.js';
import { SolverLifecycle } from '../../../apps/launcher/src/control/solver-lifecycle.js';
import { UsageLedger } from '../../../apps/launcher/src/control/usage-ledger.js';

/**
 * 測試取得 `ControlService` 私有成員的唯一入口。狀態分批搬到子模組時只改本檔的對照表，測試不必跟著改。
 * 不變量：
 * - 每次存取都當下取值（經 `OWNERS` 找到目前的擁有者），不得先複製快照，否則被替換後會讀到舊值。
 * - 整個成員的替換走 `replaceInternal`、spy 走 `spyOnInternal`／`spyOnInternalPrototype`，好讓寫入能導向新擁有者。
 * - 型別由 `ControlService['名稱']` 索引推導，不手抄形狀；只列測試實際用到的成員。
 */
export interface ControlServiceInternals {
  activeRoleCount: DispatchState['activeRoleCount'];
  admissionCaps: UsageLedger['admissionCaps'];
  admittedJobs: ResourceLedger['admittedJobs'];
  auditProvenance: EvidenceFacts['auditProvenance'];
  callbacks: Collaborators['callbacks'];
  channelCapabilities: ControlService['channelCapabilities'];
  challengeRefKinds: ResourceLedger['challengeRefKinds'];
  challengeTimeReserve: ControlFacts['challengeTimeReserve'];
  checkVerification: CandidateChecks['checkVerification'];
  cleaningSessions: DispatchState['cleaningSessions'];
  closuresSinceReview: AuditView['closuresSinceReview'];
  completions: Collaborators['completions'];
  context: ControlService['context'];
  contextPressureConfigured: ControlSettings['contextPressureConfigured'];
  criticReviewRecommended: ControlFacts['criticReviewRecommended'];
  decisionFacts: ControlService['decisionFacts'];
  declarationRecords: DispatchState['declarationRecords'];
  deleteDeclaration: DispatchState['deleteDeclaration'];
  disabledRoles: ControlSettings['disabledRoles'];
  dispatched: DispatchState['dispatched'];
  executionContextPressure: SolverLifecycle['executionContextPressure'];
  executionJobs: ResourceLedger['executionJobs'];
  executionTelemetry: ResourceLedger['executionTelemetry'];
  executions: DispatchState['executions'];
  getDeclaration: DispatchState['getDeclaration'];
  hostFacts: ControlFacts['hostFacts'];
  http: ResourceLedger['http'];
  httpBodyPacingEnabled: ControlSettings['httpBodyPacingEnabled'];
  isValidEvidenceRef: EvidenceFacts['isValidEvidenceRef'];
  jobs: Collaborators['jobs'];
  knowledge: Collaborators['knowledge'];
  latestCriticNote: AuditView['latestCriticNote'];
  latestPackages: EvidenceFacts['latestPackages'];
  latestRedirectSeq: AuditView['latestRedirectSeq'];
  modelContextLimits: SolverLifecycle['modelContextLimits'];
  noteSettledExperiment: SolverLifecycle['noteSettledExperiment'];
  noteWorkbookWrite: SolverLifecycle['noteWorkbookWrite'];
  options: ControlService['options'];
  outputSources: ResourceLedger['outputSources'];
  packages: Collaborators['packages'];
  pending: DispatchState['pending'];
  port: ControlService['port'];
  processFailures: ProcessRecorder['processFailures'];
  publications: Collaborators['publications'];
  reachability: Collaborators['reachability'];
  reasoningSteps: SolverLifecycle['reasoningSteps'];
  receiveCompletion: ChildFlows['receiveCompletion'];
  record: ControlService['record'];
  recordUpdates: SolverLifecycle['recordUpdates'];
  registerOutcomeOrder: SolverLifecycle['registerOutcomeOrder'];
  resetSolverStreak: SolverLifecycle['resetSolverStreak'];
  resourceTerminalDone: ResourceLedger['resourceTerminalDone'];
  resources: ResourceLedger['resources'];
  roots: SessionRoots['roots'];
  salvageReady: DispatchState['salvageReady'];
  seq: AuditLog['seq'];
  settleResource: ResourceLedger['settleResource'];
  settledExperiments: SolverLifecycle['settledExperiments'];
  skillRefsHintState: EvidenceFacts['skillRefsHintState'];
  skills: Collaborators['skills'];
  solverCadences: SolverLifecycle['solverCadences'];
  solverCheckpoints: SolverLifecycle['solverCheckpoints'];
  solverClosures: SolverLifecycle['solverClosures'];
  source: SessionRoots['source'];
  stopChild: ChildFlows['stopChild'];
  syncCalls: DispatchState['syncCalls'];
  unprocessedCandidateChallenges: ControlFacts['unprocessedCandidateChallenges'];
}

type Procedure = (...args: any[]) => any;
/** 可呼叫的成員名稱；spy 只適用於這些。 */
type InternalMethod = { [K in keyof ControlServiceInternals]: ControlServiceInternals[K] extends Procedure ? K : never }[keyof ControlServiceInternals];
type Spy<K extends InternalMethod> = MockInstance<Extract<ControlServiceInternals[K], Procedure>>;

/**
 * 已搬出 facade 的成員 → 持有它的 facade 欄位（`.` 分隔的路徑）與擁有者類別（類別供 prototype spy 使用；
 * 協作者容器不是類別，其成員本身是物件，不做 prototype spy）。未列出的成員仍在 service 上。
 */
const OWNERS: Partial<Record<keyof ControlServiceInternals, { field: string; type?: { prototype: object } }>> = {
  activeRoleCount: { field: 'dispatch', type: DispatchState },
  admissionCaps: { field: 'usage', type: UsageLedger },
  admittedJobs: { field: 'ledger', type: ResourceLedger },
  auditProvenance: { field: 'evidenceFacts', type: EvidenceFacts },
  callbacks: { field: 'collaborators' },
  challengeRefKinds: { field: 'ledger', type: ResourceLedger },
  challengeTimeReserve: { field: 'controlFacts', type: ControlFacts },
  channelCapabilities: { field: 'controlFacts', type: ControlFacts },
  checkVerification: { field: 'candidates', type: CandidateChecks },
  cleaningSessions: { field: 'dispatch', type: DispatchState },
  closuresSinceReview: { field: 'collaborators.auditView', type: AuditView },
  completions: { field: 'collaborators' },
  contextPressureConfigured: { field: 'settings', type: ControlSettings },
  criticReviewRecommended: { field: 'controlFacts', type: ControlFacts },
  declarationRecords: { field: 'dispatch', type: DispatchState },
  deleteDeclaration: { field: 'dispatch', type: DispatchState },
  disabledRoles: { field: 'settings', type: ControlSettings },
  dispatched: { field: 'dispatch', type: DispatchState },
  executionContextPressure: { field: 'solver', type: SolverLifecycle },
  executionJobs: { field: 'ledger', type: ResourceLedger },
  executions: { field: 'dispatch', type: DispatchState },
  executionTelemetry: { field: 'ledger', type: ResourceLedger },
  getDeclaration: { field: 'dispatch', type: DispatchState },
  hostFacts: { field: 'controlFacts', type: ControlFacts },
  http: { field: 'ledger', type: ResourceLedger },
  httpBodyPacingEnabled: { field: 'settings', type: ControlSettings },
  isValidEvidenceRef: { field: 'evidenceFacts', type: EvidenceFacts },
  jobs: { field: 'collaborators' },
  knowledge: { field: 'collaborators' },
  latestCriticNote: { field: 'collaborators.auditView', type: AuditView },
  latestPackages: { field: 'evidenceFacts', type: EvidenceFacts },
  latestRedirectSeq: { field: 'collaborators.auditView', type: AuditView },
  modelContextLimits: { field: 'solver', type: SolverLifecycle },
  noteSettledExperiment: { field: 'solver', type: SolverLifecycle },
  noteWorkbookWrite: { field: 'solver', type: SolverLifecycle },
  outputSources: { field: 'ledger', type: ResourceLedger },
  packages: { field: 'collaborators' },
  pending: { field: 'dispatch', type: DispatchState },
  processFailures: { field: 'recorder', type: ProcessRecorder },
  publications: { field: 'collaborators' },
  reachability: { field: 'collaborators' },
  reasoningSteps: { field: 'solver', type: SolverLifecycle },
  receiveCompletion: { field: 'childFlows', type: ChildFlows },
  recordUpdates: { field: 'solver', type: SolverLifecycle },
  registerOutcomeOrder: { field: 'solver', type: SolverLifecycle },
  resetSolverStreak: { field: 'solver', type: SolverLifecycle },
  resources: { field: 'ledger', type: ResourceLedger },
  resourceTerminalDone: { field: 'ledger', type: ResourceLedger },
  roots: { field: 'sessionRoots', type: SessionRoots },
  salvageReady: { field: 'dispatch', type: DispatchState },
  seq: { field: 'auditLog', type: AuditLog },
  settledExperiments: { field: 'solver', type: SolverLifecycle },
  settleResource: { field: 'ledger', type: ResourceLedger },
  skillRefsHintState: { field: 'evidenceFacts', type: EvidenceFacts },
  skills: { field: 'collaborators' },
  solverCadences: { field: 'solver', type: SolverLifecycle },
  solverCheckpoints: { field: 'solver', type: SolverLifecycle },
  solverClosures: { field: 'solver', type: SolverLifecycle },
  source: { field: 'sessionRoots', type: SessionRoots },
  stopChild: { field: 'childFlows', type: ChildFlows },
  syncCalls: { field: 'dispatch', type: DispatchState },
  unprocessedCandidateChallenges: { field: 'controlFacts', type: ControlFacts }
};

type Target = Record<PropertyKey, unknown>;
const ownerEntry = (name: PropertyKey) => typeof name === 'string' && Object.hasOwn(OWNERS, name) ? OWNERS[name as keyof ControlServiceInternals] : undefined;
const holderOf = (service: object, name: PropertyKey): Target => {
  const owner = ownerEntry(name);
  return (owner ? owner.field.split('.').reduce<unknown>((holder, field) => (holder as Target)[field], service) : service) as Target;
};

export const internalsOf = (service: ControlService): ControlServiceInternals => new Proxy(service as unknown as Target, {
  get(target, name, receiver) {
    if (!ownerEntry(name)) return Reflect.get(target, name, receiver) as unknown;
    const holder = holderOf(target, name), value = holder[name as string];
    // 搬走的方法要以擁有者為 this；spy 本身原樣回傳，斷言才看得到同一個 mock。
    return typeof value === 'function' && !vi.isMockFunction(value) ? value.bind(holder) as unknown : value;
  },
  set(target, name, value) { return Reflect.set(holderOf(target, name), name, value); }
}) as unknown as ControlServiceInternals;

export function replaceInternal<K extends keyof ControlServiceInternals>(service: ControlService, name: K, value: ControlServiceInternals[K]): void {
  internalsOf(service)[name] = value;
}

export function spyOnInternal<K extends InternalMethod>(service: ControlService, name: K): Spy<K> {
  return vi.spyOn(holderOf(service, name) as unknown as Record<string, Procedure>, name) as unknown as Spy<K>;
}

/** 掛在 prototype 上，用於「spy 要在建構前就生效」或需涵蓋所有實例的案例。 */
export function spyOnInternalPrototype<K extends InternalMethod>(name: K): Spy<K> {
  const prototype = (ownerEntry(name)?.type ?? ControlService).prototype;
  return vi.spyOn(prototype as unknown as Record<string, Procedure>, name) as unknown as Spy<K>;
}
