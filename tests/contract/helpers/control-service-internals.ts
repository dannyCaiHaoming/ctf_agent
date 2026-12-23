import { vi, type MockInstance } from 'vitest';
import { ControlService } from '../../../apps/launcher/src/control-service.js';

/**
 * 測試取得 `ControlService` 私有成員的唯一入口。狀態之後會分批搬到子模組，屆時只改本檔的對照，測試不必跟著改。
 * 不變量：
 * - 每次存取都當下取值（目前就是 service 本身），不得先複製快照，否則搬移後或被替換後會讀到舊值。
 * - 整個成員的替換走 `replaceInternal`、spy 走 `spyOnInternal`／`spyOnInternalPrototype`，好讓寫入能導向新擁有者。
 * - 型別由 `ControlService['名稱']` 索引推導，不手抄形狀；只列測試實際用到的成員。
 */
export interface ControlServiceInternals {
  activeRoleCount: ControlService['activeRoleCount'];
  admissionCaps: ControlService['admissionCaps'];
  admittedJobs: ControlService['admittedJobs'];
  auditProvenance: ControlService['auditProvenance'];
  callbacks: ControlService['callbacks'];
  challengeRefKinds: ControlService['challengeRefKinds'];
  challengeTimeReserve: ControlService['challengeTimeReserve'];
  checkVerification: ControlService['checkVerification'];
  cleaningSessions: ControlService['cleaningSessions'];
  closuresSinceReview: ControlService['closuresSinceReview'];
  completions: ControlService['completions'];
  context: ControlService['context'];
  contextPressureConfigured: ControlService['contextPressureConfigured'];
  criticReviewRecommended: ControlService['criticReviewRecommended'];
  decisionFacts: ControlService['decisionFacts'];
  declarationRecords: ControlService['declarationRecords'];
  deleteDeclaration: ControlService['deleteDeclaration'];
  disabledRoles: ControlService['disabledRoles'];
  dispatched: ControlService['dispatched'];
  executionContextPressure: ControlService['executionContextPressure'];
  executionJobs: ControlService['executionJobs'];
  executionTelemetry: ControlService['executionTelemetry'];
  executions: ControlService['executions'];
  getDeclaration: ControlService['getDeclaration'];
  hostFacts: ControlService['hostFacts'];
  http: ControlService['http'];
  httpAdapter: ControlService['httpAdapter'];
  httpBodyPacingEnabled: ControlService['httpBodyPacingEnabled'];
  isValidEvidenceRef: ControlService['isValidEvidenceRef'];
  jobs: ControlService['jobs'];
  knowledge: ControlService['knowledge'];
  latestCriticNote: ControlService['latestCriticNote'];
  latestPackages: ControlService['latestPackages'];
  latestRedirectSeq: ControlService['latestRedirectSeq'];
  modelContextLimits: ControlService['modelContextLimits'];
  options: ControlService['options'];
  outputSources: ControlService['outputSources'];
  packages: ControlService['packages'];
  pending: ControlService['pending'];
  port: ControlService['port'];
  processFailures: ControlService['processFailures'];
  publications: ControlService['publications'];
  reachability: ControlService['reachability'];
  reasoningSteps: ControlService['reasoningSteps'];
  receiveCompletion: ControlService['receiveCompletion'];
  record: ControlService['record'];
  recordUpdates: ControlService['recordUpdates'];
  registerOutcomeOrder: ControlService['registerOutcomeOrder'];
  resetSolverStreak: ControlService['resetSolverStreak'];
  resourceTerminalDone: ControlService['resourceTerminalDone'];
  resources: ControlService['resources'];
  roots: ControlService['roots'];
  salvageReady: ControlService['salvageReady'];
  seq: ControlService['seq'];
  settleResource: ControlService['settleResource'];
  settledExperiments: ControlService['settledExperiments'];
  skillRefsHintState: ControlService['skillRefsHintState'];
  skills: ControlService['skills'];
  solverCheckpoints: ControlService['solverCheckpoints'];
  solverClosures: ControlService['solverClosures'];
  source: ControlService['source'];
  stopChild: ControlService['stopChild'];
  syncCalls: ControlService['syncCalls'];
  unprocessedCandidateChallenges: ControlService['unprocessedCandidateChallenges'];
}

type Procedure = (...args: any[]) => any;
/** 可呼叫的成員名稱；spy 只適用於這些。 */
type InternalMethod = { [K in keyof ControlServiceInternals]: ControlServiceInternals[K] extends Procedure ? K : never }[keyof ControlServiceInternals];
type Spy<K extends InternalMethod> = MockInstance<Extract<ControlServiceInternals[K], Procedure>>;

export const internalsOf = (service: ControlService): ControlServiceInternals => service as unknown as ControlServiceInternals;

export function replaceInternal<K extends keyof ControlServiceInternals>(service: ControlService, name: K, value: ControlServiceInternals[K]): void {
  internalsOf(service)[name] = value;
}

export function spyOnInternal<K extends InternalMethod>(service: ControlService, name: K): Spy<K> {
  return vi.spyOn(internalsOf(service) as unknown as Record<string, Procedure>, name) as unknown as Spy<K>;
}

/** 掛在 prototype 上，用於「spy 要在建構前就生效」或需涵蓋所有實例的案例。 */
export function spyOnInternalPrototype<K extends InternalMethod>(name: K): Spy<K> {
  return spyOnInternal(ControlService.prototype, name);
}
