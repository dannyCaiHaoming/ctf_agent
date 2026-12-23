import { AuditLog } from '../../../apps/launcher/src/control/audit-log.js';
import type { ControlSettings } from '../../../apps/launcher/src/control/control-settings.js';
import { DispatchState } from '../../../apps/launcher/src/control/dispatch-state.js';
import { ResourceLedger } from '../../../apps/launcher/src/control/resource-ledger.js';
import { SolverLifecycle } from '../../../apps/launcher/src/control/solver-lifecycle.js';
import type { AuditRecord, Binding, ControlOptions, Execution, Role } from '../../../apps/launcher/src/control/types.js';
import type { Publication } from '../../../apps/launcher/src/artifact-tools.js';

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
