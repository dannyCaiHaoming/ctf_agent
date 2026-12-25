import { AuditLog } from '../../../apps/launcher/src/control/audit-log.js';
import { ControlSettings } from '../../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../../apps/launcher/src/control/dispatch-state.js';
import { ResourceLedger, type ResourceLedgerDeps } from '../../../apps/launcher/src/control/resource-ledger.js';
import { SolverLifecycle, type SolverLifecycleDeps } from '../../../apps/launcher/src/control/solver-lifecycle.js';
import type { AuditRecord, Binding, ChallengeTimeReserve, ControlOptions, Execution, Role } from '../../../apps/launcher/src/control/types.js';
import type { Publication } from '../../../apps/launcher/src/artifact-tools.js';
import type { ModelCallRecord } from '../../../apps/launcher/src/model-reliability.js';
import { modelCallRecord } from './model-call-records.js';

/** Assembly shared by the V23 state-machine tests: real state machines, inert stubs for everything around them. */
type DispatchHooks = Pick<ConstructorParameters<typeof DispatchState>[0], 'onExecutionEnded' | 'onExecutionCancelled' | 'telemetryOf'>;
interface Base { options: ControlOptions; settings: ControlSettings }
interface Core extends Base { dispatch: DispatchState; log: AuditLog }

/** DispatchState and AuditLog refer to each other; the audit callback only reads `log` once it is called. */
export function createDispatch({ options, settings }: Base, hooks: DispatchHooks, onAudit: (record: AuditRecord) => void = () => undefined) {
  const dispatch: DispatchState = new DispatchState({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) }, ...hooks
  });
  const log: AuditLog = new AuditLog(dispatch.bindings, onAudit);
  return { dispatch, log };
}

export function addRootSession(dispatch: DispatchState, expiresAt: number, boundAt: number): Binding {
  const root: Binding = { sessionID: 'root', role: 'coordinator', parentID: null, via: 'root', scope: 'run', expiresAt, state: 'active', boundAt };
  dispatch.addBinding(root);
  return root;
}

export function childBinding(sessionID: string, role: Role, challengeId: string | undefined, expiresAt: number, boundAt: number): Binding & { parentID: string } {
  return { sessionID, role, parentID: 'root', via: 'dispatch', ...(challengeId ? { challengeId } : {}), scope: 'run', expiresAt, state: 'active', boundAt };
}

/** Opens a running background execution (call `c-<sessionID>`) and binds its child session. */
export function openChildSession(dispatch: DispatchState, root: Binding, sessionID: string, role: Role, challengeId: string | undefined,
  expiresAt: number, boundAt: number): { binding: Binding; execution: Execution } {
  const execution = dispatch.openExecution(root, { callID: `c-${sessionID}`, role, taskID: sessionID, background: true }, challengeId ? { challengeId } : {});
  const binding = childBinding(sessionID, role, challengeId, expiresAt, boundAt);
  dispatch.addBinding(binding);
  return { binding, execution };
}

/** SolverLifecycle with no model records and no time reserve. */
export function createIdleSolver({ options, settings, dispatch, log }: Core, stopped: () => boolean = () => false) {
  return new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch,
    models: () => ({ recordsForExecution: () => [], confirmedCompactions: () => [] }), stopped, rootSessionId: () => 'root', timeReserve: () => undefined
  });
}

/** ResourceLedger with an inert HTTP ledger, fixed pacing limits and a frozen monotonic clock. */
export function createQuietLedger({ options, dispatch, log }: Core, solver: SolverLifecycle, publicationSnapshot: () => Publication[] = () => []): ResourceLedger {
  return new ResourceLedger({
    options: () => options, audit: { record: (...entry) => log.record(...entry) }, dispatch: () => dispatch, solver: () => solver,
    httpLedger: () => ({ settled: () => undefined }), publicationSnapshot
  }, { perSecond: 1, burst: 2, maxHopsPerRun: 3 }, () => 0);
}

// ---------- 劇本式組裝（V35）：把上面的零件串成可覆寫的情境 ----------
// 只組裝真實的 AuditLog、DispatchState、SolverLifecycle、ResourceLedger，不重寫任何狀態轉移。
// 不註冊任何 hook、不啟用假計時器；需要控制時間的呼叫端自行使用 vi.useFakeTimers()，並把 `t0` 設成假時鐘的起點。

/** `SolverLifecycle` 與 `DispatchState` 各自要求的相依型別，覆寫時沿用，不另立一套。 */
type DispatchDeps = ConstructorParameters<typeof DispatchState>[0];

export interface StateMachineScenarioConfig {
  /** 綁定與到期時間的起點；預設為建立當下的 `Date.now()`，狀態機讀的是真實時鐘，固定值會得到負的剩餘時間。 */
  t0?: number;
  expiresInMs?: number;
  runId?: string;
  challenges?: Array<{ id: string }>;
  budget?: Partial<ControlOptions['budget']>;
  context?: ControlOptions['context'];
  timeReserve?: SolverLifecycleDeps['timeReserve'];
  firstTurnHalfElapsedNoCandidate?: SolverLifecycleDeps['firstTurnHalfElapsedNoCandidate'];
  /** 覆寫模型呼叫紀錄查詢；省略時讀 `state` 內依 execution 分開的紀錄。 */
  models?: SolverLifecycleDeps['models'];
  stopped?: SolverLifecycleDeps['stopped'];
  telemetryOf?: DispatchDeps['telemetryOf'];
  monotonicNow?: () => number;
  onAudit?: (record: AuditRecord) => void;
  onExecutionEnded?: DispatchDeps['onExecutionEnded'];
  onExecutionCancelled?: DispatchDeps['onExecutionCancelled'];
  onHttpSettled?: (challenge: string, result: string) => void;
  publicationSnapshot?: ResourceLedgerDeps['publicationSnapshot'];
  pacing?: ConstructorParameters<typeof ResourceLedger>[1];
}

/** 時間保留的固定形狀；只有 `active` 由情境控制。 */
const reserveOf = (active: boolean): ChallengeTimeReserve =>
  ({ active, mode: 'full', effectiveReserveMs: 500, fullReserveMs: 500, remainingMs: 400, remainingBeforeReserveMs: 0, remainingBeforeReserveMin: 0 });

export function createStateMachineScenario(config: StateMachineScenarioConfig = {}) {
  const t0 = config.t0 ?? Date.now();
  // 只填狀態機實際會讀的欄位；`client`、`workdir`、`skillRoot` 這些狀態機不讀，沿用既有測試的轉型寫法。
  const options = {
    budget: { maxModelCalls: 100, maxObservableTokens: 1000, ...config.budget },
    expiresAt: t0 + (config.expiresInMs ?? 600_000),
    runId: config.runId ?? 'A',
    challenges: config.challenges ?? [{ id: 'X' }],
    ...(config.context ? { context: config.context } : {})
  } as unknown as ControlOptions;
  const settings = new ControlSettings(options);
  const state = {
    reserveActive: false,
    stopped: false,
    monotonicMs: 0,
    recordsByExecution: new Map<string, ModelCallRecord[]>(),
    compactionsByExecution: new Map<string, number[]>()
  };
  // 紀錄依 execution 分開存放，避免一個子會話的呼叫數算到另一個頭上。
  const defaultModels: SolverLifecycleDeps['models'] = () => ({
    recordsForExecution: (ref, sessionID) => (state.recordsByExecution.get(ref) ?? []).filter(r => sessionID === undefined || r.sessionID === sessionID).map(r => ({ ...r })),
    confirmedCompactions: ref => [...state.compactionsByExecution.get(ref) ?? []]
  });
  const { dispatch, log } = createDispatch({ options, settings }, {
    onExecutionEnded: config.onExecutionEnded ?? (() => undefined),
    onExecutionCancelled: config.onExecutionCancelled ?? (() => undefined),
    // 帳本在下面才建立；這個回呼只在 execution 結束時才會被呼叫。
    telemetryOf: config.telemetryOf ?? (execution => ledger.telemetry(execution))
  }, config.onAudit);
  const solver = new SolverLifecycle({
    options: () => options, settings: () => settings, audit: { record: (...entry) => log.record(...entry) },
    dispatch: () => dispatch,
    models: config.models ?? defaultModels,
    stopped: config.stopped ?? (() => state.stopped),
    rootSessionId: () => 'root',
    timeReserve: config.timeReserve ?? (() => reserveOf(state.reserveActive)),
    ...(config.firstTurnHalfElapsedNoCandidate ? { firstTurnHalfElapsedNoCandidate: config.firstTurnHalfElapsedNoCandidate } : {})
  });
  const ledger: ResourceLedger = new ResourceLedger({
    options: () => options, audit: { record: (...entry) => log.record(...entry) },
    dispatch: () => dispatch, solver: () => solver,
    httpLedger: () => ({ settled: (challenge, result) => { config.onHttpSettled?.(challenge, result); } }),
    publicationSnapshot: config.publicationSnapshot ?? (() => [])
  }, config.pacing ?? { perSecond: 1, burst: 2, maxHopsPerRun: 3 }, config.monotonicNow ?? (() => state.monotonicMs));
  const root = addRootSession(dispatch, options.expiresAt, t0);

  /** 沒指定的欄位取自 execution（子會話、角色），其餘沿用 `modelCallRecord` 的合成值。 */
  const buildRecord = (over: Partial<ModelCallRecord> & { admitNo: number; executionRef: string }): ModelCallRecord => {
    const execution = dispatch.executionView.get(over.executionRef);
    return modelCallRecord(over.admitNo, { sessionID: execution?.childID ?? 's1', role: execution?.role ?? 'domain-solver', ...over });
  };

  return {
    options, settings, log, dispatch, solver, ledger, root, state,
    openChild(sessionID = 's1', role: Role = 'domain-solver', challengeId = options.challenges?.[0]?.id): { binding: Binding; execution: Execution } {
      return openChildSession(dispatch, root, sessionID, role, challengeId, options.expiresAt, t0);
    },
    /** 加一筆模型呼叫紀錄，之後的 `recordsForExecution` 會看到它。 */
    addModelRecord(over: Partial<ModelCallRecord> & { admitNo: number; executionRef: string }): ModelCallRecord {
      const record = buildRecord(over);
      state.recordsByExecution.set(over.executionRef, [...state.recordsByExecution.get(over.executionRef) ?? [], record]);
      return record;
    },
    /** 記一次已確認成功的壓縮（以該呼叫的准入序號表示），由小到大。 */
    confirmCompaction(executionRef: string, admitNo: number): void {
      state.compactionsByExecution.set(executionRef, [...state.compactionsByExecution.get(executionRef) ?? [], admitNo].sort((a, b) => a - b));
    },
    /** 比照追蹤器的 hook，只排入更新佇列；要讓紀錄出現在查詢結果中另呼叫 `addModelRecord`。 */
    queueReasoningUpdate(over: Partial<ModelCallRecord> & { admitNo: number; executionRef: string }): ModelCallRecord {
      const record = buildRecord(over);
      solver.queueRecordUpdate(record);
      return record;
    },
    /** 指定 op 的審計 detail，依寫入順序。 */
    events: (op: string) => log.entries.filter(e => e.op === op).map(e => e.detail as Record<string, unknown>),
    auditOps: () => log.entries.map(e => e.op)
  };
}

export type StateMachineScenario = ReturnType<typeof createStateMachineScenario>;
