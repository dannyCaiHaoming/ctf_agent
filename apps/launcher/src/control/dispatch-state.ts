/**
 * 派單狀態機（V23 §2）：會話綁定、宣告、派單登記、execution 與同步等待的唯一擁有者。
 * 全部同步、沒有佇列：每個方法在呼叫端目前所在的位置（佇列內或外）執行，SDK／檔案／網路等待一律留在呼叫端。
 * 需要上層做事時只經建構時注入的同步函式；不認識資源、closure 與檢查點。
 */
import { randomUUID } from 'node:crypto';
import { unknownChildResult, type ChildResult } from '../child-result.js';
import { WORKBOOK_SLOTS, type WorkbookSlot } from '../experience-store.js';
import { fingerprintJson } from '../progress-ledger.js';
import { DISPATCH_FOCUS_IDS_MAX, activeEntries, isWorkbookSlotVisibleToRole, type DispatchReferenceRole } from '../workbook.js';
import type { AuditLog } from './audit-log.js';
import type { ControlSettings } from './control-settings.js';
import { formatSalvageLine, isProposedCandidate } from './execution-facts.js';
import { CHALLENGE_ROLES, ControlDenied, DISPATCH, isRole } from './policy.js';
import type { Binding, ConsumedDeclaration, ControlOptions, DeclarationRecord, Execution, ExecutionSalvageSummary, ExecutionTelemetry, ReconStop, ReconTurns, Role, SyncCall, TaskStopResult } from './types.js';

export interface PendingDispatch { callID: string; challengeId?: string; childID?: string; background?: boolean; version?: string; focusIds?: number[]; dispatchText?: string }
export interface OwnedTask { parent: string; role: Role; background: boolean }
export interface CompletionReply { bound: boolean; completionDisplays: Array<{ ref: string }> }
export type LocalStopKind = 'reconStop' | 'reliabilityStop' | 'closureCapStop' | 'staticAnalystCapStop';

export interface DispatchDeps {
  /** 一律當下取值；建構 DispatchState 時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  settings(): ControlSettings;
  audit: Pick<AuditLog, 'record'>;
  /** 子 execution 自行結束（completed／failed）時在狀態轉移的原位置同步呼叫。 */
  onExecutionEnded(execution: Execution): void;
  /** 同步派單的 execution 被取消時在原位置同步呼叫。 */
  onExecutionCancelled(execution: Execution): void;
  /** 本 execution 目前的宿主計數。 */
  telemetryOf(execution: string): ExecutionTelemetry;
}

/** registerDispatch 需要、但屬於上層的事實與動作；在原本的檢查位置才呼叫，保持拒絕的先後順序。 */
export interface DispatchFacts {
  dispatchText: string;
  predatesRedirect(child: Binding): boolean;
  contextSaturated(child: Binding): boolean;
  recordDispatchText(childID: string): void;
}

/** Why a task_id resume is refused, or null. Missing subagent_type and a role mismatch name the role the task was created with; only a foreign or unknown id is "not owned". */
export function resumeDenial(owned: { parent: string; role: string } | undefined, parent: string, role: unknown): string | null {
  if (!owned || owned.parent !== parent) return 'task id not owned';
  if (typeof role !== 'string' || !role) return `task must include subagent_type when resuming with task_id; this task was created as ${owned.role}`;
  if (owned.role !== role) return `task_id was created as ${owned.role}; resume it with subagent_type ${owned.role} or dispatch a new task`;
  return null;
}

export class DispatchState {
  /** facade 的公開 `bindings` 就是這個 Map；寫入只經本類的方法。 */
  readonly bindings = new Map<string, Binding>();
  private readonly pending = new Map<string, Map<Role, PendingDispatch>>();
  /** V19 B3c M1: single source of truth for declarations; the separate `versions` map is gone. */
  private readonly declarationRecords = new Map<string, Map<Role, DeclarationRecord>>();
  private readonly syncCalls = new Map<string, SyncCall>();
  private readonly executions = new Map<string, Execution>();
  private readonly childStops = new Map<string, Promise<TaskStopResult>>();
  /** V4 §2.5: one isolation per child session; repeated requests return the same promise and never count or audit twice. */
  private readonly isolatedChildStops = new Map<string, Promise<TaskStopResult | undefined>>();
  private readonly dispatched = new Map<string, OwnedTask>();
  /** V14, by execution ref: settles with the sealed inventory once the child stop ended. Only present with allowIsolationSalvageSummary. */
  private readonly salvageReady = new Map<string, Promise<ExecutionSalvageSummary>>();
  /** V14, by execution ref: the line a native notice delivered; never rewritten afterwards. */
  private readonly salvageDelivered = new Map<string, string>();
  /** R2-03: first `chat.message` reply per `${parentSessionID}\0${canonicalMessageID}` that delivered completion displays. */
  private readonly completionReplies = new Map<string, CompletionReply>();
  /** V14, by child session: the cancellation of background jobs an ended execution left running. The session is not resumed while it is listed. */
  private readonly cleaningSessions = new Map<string, Promise<void>>();
  private isolationNoticeAckMs = 0;

  constructor(private readonly deps: DispatchDeps) {}

  private get options(): ControlOptions { return this.deps.options(); }
  private get settings(): ControlSettings { return this.deps.settings(); }
  private record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number {
    return this.deps.audit.record(sessionID, op, allow, reason, detail);
  }
  setIsolationNoticeAckMs(ms: number): void { this.isolationNoticeAckMs = ms; }

  // ---- 查詢 ----

  /** 插入順序即派單順序；呼叫端以此決定同條件下選哪一個 execution。 */
  get executionView(): ReadonlyMap<string, Execution> { return this.executions; }
  executionSnapshot(): Execution[] { return [...this.executions.values()].map(e => structuredClone(e)); }
  /** First running execution bound to this child session (host-recorded; the model never names it). Stricter variants: turnExecution, reconExecution. */
  runningExecutionOf(sessionID: string): Execution | undefined { return [...this.executions.values()].find(e => e.childID === sessionID && e.state === 'running'); }
  /** The one running execution of this child in its own run/challenge/parent; undefined when absent or ambiguous (never guessed). */
  turnExecution(binding: Binding): Execution | undefined {
    const active = this.boundRunningExecutions(binding);
    return active.length === 1 ? active[0] : undefined;
  }
  /** Running executions of this child session inside its own run, challenge and parent. */
  boundRunningExecutions(binding: Binding): Execution[] {
    return [...this.executions.values()].filter(e => e.childID === binding.sessionID && e.state === 'running' &&
      e.run === (this.options.runId ?? 'run') && e.challengeId === binding.challengeId && e.parent === binding.parentID);
  }
  reconExecution(binding: Binding): Execution {
    const active = this.boundRunningExecutions(binding).filter(e => e.role === 'recon');
    if (active.length !== 1) throw new ControlDenied('recon execution');
    return active[0]!;
  }
  executionForCall(parent: string, callID: unknown): Execution | undefined {
    return [...this.executions.values()].find(e => e.parent === parent && e.callID === callID);
  }
  executionForChild(parent: string, childID: string | undefined): Execution | undefined {
    return [...this.executions.values()].find(e => e.parent === parent && e.childID === childID);
  }
  latestExecutionOfChild(childID: string): Execution | undefined { return [...this.executions.values()].reverse().find(e => e.childID === childID); }
  latestActiveExecutionOfChild(childID: string): Execution | undefined {
    return [...this.executions.values()].reverse().find(e => e.childID === childID && (e.state === 'starting' || e.state === 'running'));
  }
  pendingDispatch(parent: string, role: Role): Readonly<PendingDispatch> | undefined { return this.pending.get(parent)?.get(role); }
  ownedTask(taskID: string): Readonly<OwnedTask> | undefined { return this.dispatched.get(taskID); }
  childStop(sessionID: string): Promise<TaskStopResult> | undefined { return this.childStops.get(sessionID); }
  isolation(sessionID: string): Promise<TaskStopResult | undefined> | undefined { return this.isolatedChildStops.get(sessionID); }
  completionReply(key: string): CompletionReply | undefined { return this.completionReplies.get(key); }
  syncCall(parent: string, callID: unknown): SyncCall | undefined { return this.syncCalls.get(parent + '/' + callID); }
  /** 尚未結束、且指向這個既有子會話的同步呼叫。 */
  activeSyncCallsFor(parent: string, childID: unknown): SyncCall[] {
    return [...this.syncCalls.values()].filter(c => c.parent === parent && c.state !== 'done' && typeof childID === 'string' && c.childID === childID);
  }
  /**
   * Role-compression design §3.2: work of one role on one challenge that has not settled — executions starting or running and
   * every pending dispatch (including an unknown start). Keyed by parent/callID so an execution and its pending entry count once.
   */
  activeRoleCount(role: Role, challenge: string, excludeChildID?: string): number {
    const active = new Set<string>();
    for (const e of this.executions.values())
      if (e.challengeId === challenge && e.role === role && (e.state === 'starting' || e.state === 'running') && (!excludeChildID || e.childID !== excludeChildID)) active.add(`${e.parent}/${e.callID}`);
    for (const [parent, byRole] of this.pending) {
      const waiting = byRole.get(role);
      if (waiting && waiting.challengeId === challenge && (!excludeChildID || waiting.childID !== excludeChildID)) active.add(`${parent}/${waiting.callID}`);
    }
    return active.size;
  }
  /** r33: domain-solver sessions of a challenge with no starting or running execution (ended, superseded). */
  supersededSolverSessions(challengeId: string): string[] {
    const activeSessions = new Set<string>();
    for (const e of this.executions.values()) if ((e.state === 'starting' || e.state === 'running') && e.childID) activeSessions.add(e.childID);
    return [...this.bindings.values()].filter(b => b.role === 'domain-solver' && b.challengeId === challengeId && !activeSessions.has(b.sessionID)).map(b => b.sessionID);
  }
  /** 派單部分的未完成工作：execution、待綁定派單與同步等待。資源由呼叫端另行判斷。 */
  hasOutstandingWork(now: number): boolean {
    // V6.1 §1.2: an isolated background execution keeps the run alive only while its wake notice is pending, freshly sent or freshly
    // queued; every other execution keeps the unchanged (unbounded) condition.
    const ack = this.isolationNoticeAckMs;
    return [...this.executions.values()].some(e => e.isolationNotice === undefined
      ? e.state === 'starting' || e.state === 'running' || !e.delivered || e.delivery === 'queued'
      : e.isolationNotice === 'pending'
        || (e.isolationNotice === 'sent' && typeof e.isolationNoticeSentAt === 'number' && now - e.isolationNoticeSentAt < ack)
        || (e.delivery === 'queued' && typeof e.isolationNoticeQueuedAt === 'number' && now - e.isolationNoticeQueuedAt < ack)) || [...this.pending.values()].some(p => p.size > 0) ||
      [...this.syncCalls.values()].some(c => c.state !== 'done');
  }

  // ---- 綁定與停止 ----

  addBinding(binding: Binding): void { this.bindings.set(binding.sessionID, binding); }
  /** 子會話綁定同時登記其建立身分，之後的續接與停止以此判斷歸屬。 */
  addChildBinding(binding: Binding & { parentID: string }, background: boolean): void {
    this.bindings.set(binding.sessionID, binding);
    this.dispatched.set(binding.sessionID, { parent: binding.parentID, role: binding.role, background });
  }
  /** 綁定提交時消費這筆待綁定派單。 */
  takePending(parent: string, role: Role): void { this.pending.get(parent)!.delete(role); }
  /** A settled execution is never revived by a late bind. */
  attachBoundExecution(parent: string, callID: string, childID: string): void {
    const execution = this.executionForCall(parent, callID);
    if (execution && (execution.state === 'starting' || execution.state === 'running')) { execution.childID = childID; execution.state = 'running'; }
  }
  attachChildToPending(parent: string, callID: string, childID: string): void {
    for (const [, waiting] of this.pending.get(parent) ?? []) if (waiting.callID === callID) waiting.childID = childID;
  }
  clearDispatchState(sessionID: string): void {
    this.declarationRecords.delete(sessionID);
    this.pending.delete(sessionID);
  }
  live(binding: Binding): void {
    const now = Date.now();
    if (binding.state !== 'active' || now >= binding.expiresAt) this.clearDispatchState(binding.sessionID);
    if (binding.state !== 'active') throw new ControlDenied(binding.state === 'stopped' ? 'run stopped' : 'session revoked');
    // C design section 3.2 item 4: this is the run deadline being reached while a call was in flight, not a
    // distinct failure; the detail (audit-only, never model-visible) records the race so it reads as deadline,
    // not an opaque lapse. Code and model-visible message are unchanged.
    if (now >= binding.expiresAt) throw new ControlDenied('binding lapsed', `expiresAt=${binding.expiresAt} now=${now}`);
  }
  markRevoked(binding: Binding): void { binding.state = 'revoked'; }
  /** 停止整個 run：同步標記全部 execution、宣告、待綁定派單與會話；之後的等待由呼叫端進行。 */
  markAllStopped(): void {
    for (const e of this.executions.values()) if (e.state === 'starting' || e.state === 'running') { e.state = 'cancelled'; e.delivered = true; e.delivery = 'suppressed'; this.deps.onExecutionCancelled(e); }
    for (const e of this.executions.values()) if (e.delivery === 'queued') e.delivery = 'suppressed';
    this.declarationRecords.clear();
    this.pending.clear();
    for (const binding of this.bindings.values()) if (binding.state === 'active') binding.state = 'stopped';
  }
  /** 本地停止一個仍在進行的 execution，其結果之後經 stop reply 交回；已結束者不改寫，回傳 false。 */
  cancelForStop(execution: Execution): boolean {
    if (execution.state !== 'starting' && execution.state !== 'running') return false;
    execution.state = 'cancelled'; execution.delivered = true; execution.delivery = 'stop_reply';
    return true;
  }
  setChildStop(sessionID: string, stopped: Promise<TaskStopResult>): void { this.childStops.set(sessionID, stopped); }
  setIsolation(sessionID: string, isolated: Promise<TaskStopResult | undefined>): void { this.isolatedChildStops.set(sessionID, isolated); }
  setLocalStop(execution: Execution, kind: LocalStopKind, stop: ReconStop): void { execution[kind] = stop; }
  /** recon 額度用盡：停止原因與未知結果在子會話停止前先落在 execution 上。 */
  markReconExhausted(execution: Execution, stop: ReconStop): void {
    execution.reconStop = stop;
    execution.resultFacts = unknownChildResult(execution.source, stop.reason);
  }
  /** Synchronously ends the parent's wait for a locally stopped execution; a background one is marked for exactly one wake. */
  releaseParentWait(execution: Execution, reason: string): void {
    execution.resultFacts = unknownChildResult(execution.source, reason);
    for (const [role, waiting] of this.pending.get(execution.parent) ?? []) if (waiting.callID === execution.callID) this.pending.get(execution.parent)!.delete(role);
    const sync = execution.mode === 'sync' ? this.syncCalls.get(execution.parent + '/' + execution.callID) : undefined;
    // settleSync() moves only the execution; the wait view is closed here so no later tool.after/task.event is needed to release it.
    if (sync && sync.state !== 'done') { sync.state = 'done'; sync.facts = unknownChildResult(sync.source, reason); }
    // V6.1 §1.1: an idle parent of a background child must be woken; until settled, the pending notice keeps the run alive (bounded).
    if (execution.mode === 'background' && execution.childID && this.bindings.get(execution.parent)?.state === 'active') execution.isolationNotice = 'pending';
  }
  checkTaskStop(parent: Binding, raw: unknown): Binding {
    if (parent.role !== 'coordinator') throw new ControlDenied('tool not permitted');
    const id = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const child = typeof id.task_id === 'string' ? this.bindings.get(id.task_id) : undefined;
    const dispatch = child && this.dispatched.get(child.sessionID);
    if (!child || child.via !== 'dispatch' || child.parentID !== parent.sessionID ||
      !dispatch || dispatch.parent !== parent.sessionID || dispatch.role !== child.role) throw new ControlDenied('task handle');
    if (Date.now() >= child.expiresAt) throw new ControlDenied('task expired');
    if (child.state !== 'active' && !this.childStops.has(child.sessionID)) throw new ControlDenied('task handle');
    return child;
  }
  beginCleanup(sessionID: string, cleanup: Promise<void>): void { this.cleaningSessions.set(sessionID, cleanup); }
  /** 只移除自己登記的那一次清理；期間被新的清理覆蓋時保留新的。 */
  finishCleanup(sessionID: string, cleanup: Promise<void>): void { if (this.cleaningSessions.get(sessionID) === cleanup) this.cleaningSessions.delete(sessionID); }

  // ---- 宣告與派單登記 ----

  getDeclaration(parent: string, role: Role): DeclarationRecord | undefined { return this.declarationRecords.get(parent)?.get(role); }
  setDeclaration(parent: string, role: Role, record: DeclarationRecord): void {
    const inner = this.declarationRecords.get(parent) ?? new Map<Role, DeclarationRecord>();
    inner.set(role, record);
    this.declarationRecords.set(parent, inner);
  }
  deleteDeclaration(parent: string, role: Role): boolean {
    const inner = this.declarationRecords.get(parent);
    if (!inner) return false;
    const deleted = inner.delete(role);
    if (inner.size === 0) this.declarationRecords.delete(parent);
    return deleted;
  }

  private checkRoleEnabled(parent: Binding, role: Role): void {
    if (this.settings.disabledRoles.has(role)) throw new ControlDenied('dispatch', 'role disabled', 'active subagents: ' + this.settings.activeDispatchRoles(parent.role).join(', '));
  }
  private checkSolverSlot(challenge: string | undefined, excludeChildID?: string): void {
    const max = this.options.maxConcurrentSolversPerChallenge ?? 1;
    if (challenge === undefined || !Number.isFinite(max) || max <= 0) return;
    if (this.activeRoleCount('domain-solver', challenge, excludeChildID) >= max)
      throw new ControlDenied('dispatch', 'active domain-solver already exists for challenge', 'wait for or stop the active domain-solver execution before dispatching another on the same challenge');
  }
  /** V14: at most one unsettled static-analyst per challenge, counted like the solver slot and independent of it. */
  private checkStaticAnalystSlot(challenge: string | undefined, excludeChildID?: string): void {
    if (challenge !== undefined && this.activeRoleCount('static-analyst', challenge, excludeChildID) >= 1)
      throw new ControlDenied('dispatch', 'active static-analyst already exists for challenge', 'wait for or stop the active static-analyst execution before dispatching another on the same challenge');
  }
  /** V14: last check before a dispatch changes any state, so a refusal consumes no declaration. Verifier dispatches keep the tail of the run for verification. */
  private checkDispatchTime(role: Role): void {
    const min = this.options.budget.minDispatchRemainingMs;
    if (min === undefined || (role !== 'domain-solver' && role !== 'recovery-critic' && role !== 'static-analyst')) return;
    if (this.options.expiresAt - Date.now() < min) throw new ControlDenied('dispatch', 'insufficient remaining time for new dispatch');
  }

  /** G §2.1: declarations are distinct from in-flight dispatches and survive model admissions. */
  checkDeclaration(binding: Binding, raw: unknown, assigning: boolean): { role: Role; challenge?: string; version?: string; focusIds?: number[] } {
    if (binding.role !== 'coordinator') throw new ControlDenied('tool not permitted');
    const args = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const role = args.role;
    if (isRole(role)) this.checkRoleEnabled(binding, role);
    if (!isRole(role) || !CHALLENGE_ROLES.includes(role)) throw new ControlDenied('dispatch', 'role cannot accept challenge',
      role === 'recovery-critic' ? 'recovery-critic is read-only and does not use challenge.assign; dispatch it directly via native task' : undefined);
    if (this.pending.get(binding.sessionID)?.has(role)) throw new ControlDenied('dispatch', 'pending dispatch exists for role');
    if (!assigning) return { role };
    if (this.getDeclaration(binding.sessionID, role)) throw new ControlDenied('dispatch', 'challenge already declared');
    const challenge = args.challenge;
    if (typeof challenge !== 'string' || !this.options.challenges?.some(c => c.id === challenge)) throw new ControlDenied('dispatch', 'challenge outside run');
    const version=args.version;
    if(role==='verifier'&&(typeof version!=='string'||!version))throw new ControlDenied('verification version');
    if(role!=='verifier'&&version!==undefined)throw new ControlDenied('verification role');
    if(role==='domain-solver')this.checkSolverSlot(challenge);
    if(role==='static-analyst')this.checkStaticAnalystSlot(challenge);
    // Host guard: Engineer builds against a proposed candidate; without one the work belongs to the active investigation role.
    const store=this.options.experienceStore;
    const investigator=this.settings.disabledRoles.has('recon')?'domain-solver':'recon or domain-solver';
    if(role==='engineer'&&store&&this.settings.contextSettings().workbook
      &&!activeEntries(store.allRecords(this.options.runId??'run',challenge)).some(isProposedCandidate))
      throw new ControlDenied('dispatch',`engineer requires an active proposed candidate in the challenge workbook; use ${investigator} for investigation`);
    let focusIds: number[] | undefined;
    const rawFocus = args.focus_ids;
    if (rawFocus !== undefined) {
      // V19 B3c D4: verifier never carries focus ids; invalid shape, raw length, or role-invisible entries fail closed.
      if (role === 'verifier') throw new ControlDenied('dispatch', 'focus_ids is not allowed for verifier');
      if (!Array.isArray(rawFocus)) throw new ControlDenied('dispatch', 'focus_ids must be an array of 1 to 12 positive workbook entry ids');
      if (rawFocus.length === 0) throw new ControlDenied('dispatch', 'focus_ids cannot be empty; omit it or list 1 to 12 workbook entry ids');
      if (rawFocus.length > DISPATCH_FOCUS_IDS_MAX) throw new ControlDenied('dispatch', 'focus_ids accepts at most 12 workbook entry ids');
      for (const v of rawFocus) if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)
        throw new ControlDenied('dispatch', 'focus_ids must contain positive safe integer workbook entry ids');
      // V19 B3c D1: raw length is checked before de-duplication; normalized ids are unique ascending safe integers.
      focusIds = [...new Set(rawFocus as number[])].sort((a, b) => a - b);
      if (!store || !this.settings.contextSettings().workbook) throw new ControlDenied('dispatch', 'focus_ids requires an enabled challenge workbook');
      const byId = new Map<number, WorkbookSlot>();
      for (const row of store.workbookRecords(this.options.runId ?? 'run', challenge)) {
        const slot = row.note_json && typeof row.note_json.slot === 'string' ? row.note_json.slot : undefined;
        if (slot !== undefined && (WORKBOOK_SLOTS as readonly string[]).includes(slot)) byId.set(Number(row.id), slot as WorkbookSlot);
      }
      // CHALLENGE_ROLES above guarantees a workbook-aware role; verifier is rejected earlier.
      const viewerRole = role as DispatchReferenceRole;
      for (const id of focusIds) {
        const slot = byId.get(id);
        if (!slot) throw new ControlDenied('dispatch', 'focus_ids must name workbook entries of this challenge');
        if (!isWorkbookSlotVisibleToRole(viewerRole, slot)) throw new ControlDenied('dispatch', 'focus_ids contains workbook entry not visible to role');
      }
    }
    return { role, challenge, version: version as string|undefined, ...(focusIds ? { focusIds } : {}) };
  }

  /** C design section 3.1: dispatch table, task_id ownership, one pending dispatch per parent and role. */
  registerDispatch(binding: Binding, callID: string, args: Record<string, unknown>, facts: DispatchFacts): ConsumedDeclaration {
    const role = args.subagent_type;
    if (!isRole(role) || !DISPATCH[binding.role]?.includes(role)) throw new ControlDenied('dispatch', 'role not dispatchable', typeof role === 'string' && role !== ''
      ? `subagent_type must be one of: ${this.settings.activeDispatchRoles(binding.role).join(', ')}`
      : 'task must include subagent_type (also when resuming with task_id)' + this.resumedRole(binding.sessionID, args.task_id));
    this.checkRoleEnabled(binding, role);
    if (!callID) throw new ControlDenied('dispatch', 'missing call id');
    const taskId = args.task_id;
    if (taskId !== undefined && taskId !== null && taskId !== '') {
      const owned = typeof taskId === 'string' ? this.dispatched.get(taskId) : undefined;
      const child = typeof taskId === 'string' ? this.bindings.get(taskId) : undefined;
      const denial = resumeDenial(owned, binding.sessionID, role);
      if (denial) throw new ControlDenied('dispatch', denial);
      if (!child) throw new ControlDenied('dispatch', 'task id not owned');
      this.live(child);
      if ([...this.executions.values()].some(e => e.childID === taskId && (e.state === 'starting' || e.state === 'running'))) throw new ControlDenied('dispatch', 'execution still active');
      if (this.cleaningSessions.has(child.sessionID)) throw new ControlDenied('dispatch', 'previous execution cleanup still in progress');
      // V19 B3c M1: read the declaration before deleting it; the consumed record feeds Execution.version/focusIds.
      const decl = this.getDeclaration(binding.sessionID, role);
      if (role === 'verifier' && decl?.version === undefined) throw new ControlDenied('dispatch', 'verification version');
      if (decl !== undefined && decl.challenge !== child.challengeId) throw new ControlDenied('dispatch', 'declared challenge differs from resumed session');
      if (role === 'domain-solver') this.checkSolverSlot(child.challengeId, child.sessionID);
      if (role === 'static-analyst') this.checkStaticAnalystSlot(child.challengeId, child.sessionID);
      if (role === 'domain-solver' && child.challengeId && facts.predatesRedirect(child))
        throw new ControlDenied('dispatch', 'domain-solver session predates latest redirect', 'dispatch a fresh domain-solver without task_id');
      // V20 §4.4: refused before any declaration is consumed, like the redirect check above. A saturated, never-compacted session cannot shrink,
      // so resuming it (any role) would only buy another truncated turn; the hint names the way out.
      if (facts.contextSaturated(child))
        throw new ControlDenied('dispatch', 'session context saturated: engine output limit at or below contextClosureMinOutputTokens and no compaction since', 'dispatch a fresh session without task_id');
      this.checkDispatchTime(role);
      const version = decl?.version, focusIds = decl?.focusIds ? [...decl.focusIds] : undefined;
      this.deleteDeclaration(binding.sessionID, role);
      facts.recordDispatchText(child.sessionID);
      this.record(binding.sessionID, 'dispatch.resume', true, undefined, { role, taskId, challengeId: child.challengeId, declarationConsumed: decl !== undefined, ...(focusIds?.length ? { focus_ids: focusIds } : {}) });
      return { challengeId: child.challengeId, ...(version !== undefined ? { version } : {}), ...(focusIds?.length ? { focusIds } : {}) };
    }
    const byRole = this.pending.get(binding.sessionID) ?? new Map<Role, PendingDispatch>();
    if (byRole.has(role)) throw new ControlDenied('dispatch', 'pending dispatch exists for role');
    const decl = this.getDeclaration(binding.sessionID, role);
    const challengeId = decl?.challenge;
    if (CHALLENGE_ROLES.includes(role) && challengeId === undefined) throw new ControlDenied('dispatch', 'no challenge declared for role', 'call ctf_challenge_assign to declare this role\'s challenge first, then dispatch');
    if(role==='verifier'&&args.background!==true)throw new ControlDenied('verification execution');
    if(role==='domain-solver')this.checkSolverSlot(challengeId);
    if(role==='static-analyst')this.checkStaticAnalystSlot(challengeId);
    this.checkDispatchTime(role);
    const version = decl?.version, focusIds = decl?.focusIds ? [...decl.focusIds] : undefined;
    byRole.set(role, { callID, challengeId, background: args.background === true, ...(version !== undefined ? { version } : {}), ...(focusIds?.length ? { focusIds } : {}), dispatchText: facts.dispatchText });
    this.deleteDeclaration(binding.sessionID, role);
    this.record(binding.sessionID, 'dispatch.register', true, undefined, { role, callID, challengeId, ...(focusIds?.length ? { focus_ids: focusIds } : {}), argsFingerprint: fingerprintJson(args) });
    this.pending.set(binding.sessionID, byRole);
    return { ...(challengeId !== undefined ? { challengeId } : {}), ...(version !== undefined ? { version } : {}), ...(focusIds?.length ? { focusIds } : {}) };
  }
  /** Names the original role of an owned task_id, so a resume missing subagent_type can be retried as such. */
  private resumedRole(parent: string, taskId: unknown): string {
    const owned = typeof taskId === 'string' ? this.dispatched.get(taskId) : undefined;
    return owned && owned.parent === parent ? `; this task was created as ${owned.role}` : '';
  }

  // ---- execution 與同步等待 ----

  /** Both modes mint the one execution identity of this call; background/sync only decides how the result is awaited and delivered. */
  openExecution(binding: Binding, call: { callID: string; role: Role; taskID: string | undefined; background: boolean }, consumed: ConsumedDeclaration): Execution {
    const ref = randomUUID();
    const { callID, role, taskID, background } = call;
    const execution: Execution = { mode: background ? 'background' : 'sync', source: {status:'unknown',userMessageID:null,observedAt:null,reason:'missing_source'}, resultFacts:null, ref, run: this.options.runId ?? 'run', parent: binding.sessionID, callID, role, version: consumed.version, ...(consumed.focusIds?.length ? { focusIds: [...consumed.focusIds] } : {}), challengeId: consumed.challengeId ?? (taskID ? this.bindings.get(taskID)?.challengeId : this.pending.get(binding.sessionID)?.get(role)?.challengeId), dispatchedAt: Date.now(), childID: taskID, state: taskID ? 'running' : 'starting', delivered: !background };
    this.executions.set(ref, execution);
    this.record(binding.sessionID, 'task.execution', true, undefined, {...execution});
    return execution;
  }
  /** 同步派單的等待視圖；身分、來源與事實只存在 execution 上。 */
  openSyncWait(execution: Execution, fingerprint: string): void {
    this.syncCalls.set(execution.parent + '/' + execution.callID, {parent:execution.parent, callID:execution.callID, role:execution.role, execution:execution.ref,
      get childID() { return execution.childID; }, set childID(id) { execution.childID = id; },
      get source() { return execution.source; }, set source(source) { execution.source = source; },
      get facts() { return execution.resultFacts; }, set facts(facts) { execution.resultFacts = facts ?? null; },
      state:'active', fingerprint, displayed:false});
  }
  /** 同一呼叫的重複派單不一致時，把來源標成衝突；衝突之後不再解除。 */
  conflictSyncCall(c: SyncCall, reason: 'different_call' | 'multiple_calls'): void {
    c.source = {...c.source, status:'conflict', reason, observedAt:Date.now()};
    this.record(c.parent, 'sync.source', true, undefined, {callID:c.callID, childID:c.childID, source:{...c.source}});
  }
  countModelCall(turn: Execution): void { turn.modelCalls = (turn.modelCalls ?? 0) + 1; }
  noteReconAdmitted(execution: Execution, state: ReconTurns['state']): void {
    execution.recon = { admittedTurns: (execution.recon?.admittedTurns ?? 0) + 1, state };
  }
  /** 本次模型請求帶到的完成通知視為已送達父會話。 */
  consumeNotices(parent: string, requestMessageIDs: ReadonlySet<string>, admitNo: number): void {
    for (const e of this.executions.values()) if (e.parent === parent && e.delivery === 'queued' && requestMessageIDs.has(e.noticeMessageID!)) { e.delivery = 'consumed'; this.record(parent, 'task.delivered', true, undefined, {ref: e.ref, messageID: e.noticeMessageID, admitNo}); }
  }

  /** The only place a synchronous call ends its execution; a terminal or cancelled execution is never revived or overwritten by a late event. */
  settleSync(c: SyncCall, state: 'completed' | 'failed' | 'cancelled'): void {
    const e = this.executions.get(c.execution);
    if (!e || (e.state !== 'starting' && e.state !== 'running')) return;
    e.state = state;
    if (state === 'cancelled') this.deps.onExecutionCancelled(e); else this.deps.onExecutionEnded(e);
    this.record(c.parent, 'sync.settled', true, undefined, {ref: e.ref, callID: e.callID, childID: e.childID, state});
  }

  taskEvent(parent: string, body: Record<string, unknown>): {ok: true} {
    const sync=this.syncCalls.get(parent+'/'+body.callID);
    if(sync && body.state==='error' && sync.state!=='done'){sync.state='done';sync.facts=unknownChildResult(sync.source,'native_error');this.settleSync(sync,'failed');for(const [role,waiting] of this.pending.get(parent)??[])if(waiting.callID===sync.callID)this.pending.get(parent)!.delete(role);this.record(parent,'sync.failed',true,undefined,{callID:sync.callID,childID:sync.childID,source:{...sync.source},facts:{...sync.facts}});}
    const execution = this.executionForCall(parent, body.callID);
    // V15: a resumed dispatch starts as `running` (its child already bound); a native start failure ends it the same way.
    if (!execution || execution.mode !== 'background' || body.state !== 'error' || (execution.state !== 'starting' && execution.state !== 'running')) return {ok: true};
    const wasRunning = execution.state === 'running';
    execution.state = 'failed'; execution.delivered = true; execution.delivery = 'stop_reply'; execution.result = typeof body.error === 'string' ? body.error : 'native task error';
    if (wasRunning) this.deps.onExecutionEnded(execution);
    for (const [role, waiting] of this.pending.get(parent) ?? []) if (waiting.callID === execution.callID) this.pending.get(parent)!.delete(role);
    this.record(parent, 'task.start.failed', true, undefined, {ref: execution.ref, callID: execution.callID});
    return {ok: true};
  }

  freezeChildSource(binding: Binding, body: Record<string, unknown>): void {
    if (binding.via !== 'dispatch') return;
    const candidates = [...this.executions.values()].filter(e => e.childID === binding.sessionID && !e.delivered && (e.state === 'starting' || e.state === 'running'));
    if (!candidates.length) return; // Synchronous resume has no background execution to claim.
    for (const e of candidates) {
      if (e.source.status === 'conflict') continue;
      const id = typeof body.messageID === 'string' && body.messageID.length ? body.messageID : null;
      let reason: string | undefined;
      if (candidates.length !== 1) reason = 'multiple_executions';
      else if (e.parent !== binding.parentID || e.role !== binding.role) reason = 'binding_identity';
      else if (id && e.source.userMessageID && id !== e.source.userMessageID) reason = 'different_user';
      if (reason) e.source = {...e.source,status:'conflict',reason,observedAt:Date.now()};
      else if (!id) { if(e.source.status!=='associated')e.source={status:'unknown',userMessageID:null,reason:'missing_source',observedAt:Date.now()}; }
      else if (e.source.status !== 'associated') e.source={status:'associated',userMessageID:id,reason:'hook',observedAt:Date.now()};
      else continue;
      this.record(binding.sessionID, 'task.source', true, undefined, {ref:e.ref,source:{...e.source}});
    }
  }

  freezeSyncSource(binding: Binding, body: Record<string, unknown>): void {
    if (binding.via !== 'dispatch' || !binding.parentID) return;
    const candidates = [...this.syncCalls.values()].filter(c => c.parent === binding.parentID && c.state !== 'done' &&
      (c.childID === binding.sessionID || !c.childID && c.callID === binding.dispatchCallID));
    for (const c of candidates) {
      c.childID = binding.sessionID;
      if (c.source.status === 'conflict') continue;
      const id = typeof body.messageID === 'string' && body.messageID.length ? body.messageID : null;
      let reason: string | undefined;
      if (candidates.length !== 1) reason = 'multiple_calls';
      else if (c.role !== binding.role) reason = 'binding_identity';
      else if (id && c.source.userMessageID && id !== c.source.userMessageID) reason = 'different_user';
      if (reason) c.source = {...c.source, status:'conflict', reason, observedAt:Date.now()};
      else if (id && c.source.status !== 'associated') c.source = {status:'associated', userMessageID:id, reason:'hook', observedAt:Date.now()};
      else continue;
      this.record(c.parent, 'sync.source', true, undefined, {callID:c.callID, childID:c.childID, source:{...c.source}});
    }
  }

  // ---- tool.after 的同步等待 ----

  /** 背景 execution 由 `tool.after` 取得子會話 id；與已綁定的不同時拒絕。 */
  correlateBackgroundChild(execution: Execution, child: string | undefined, output: unknown): void {
    if (child && execution.childID && execution.childID !== child) throw new ControlDenied('completion correlation');
    if (child) execution.childID = child;
    if (execution.initialOutput === undefined && typeof output === 'string') execution.initialOutput = output;
  }
  beginSyncRead(c: SyncCall): void { c.state = 'reading'; }
  finishSyncWait(c: SyncCall): void { c.state = 'done'; }
  setSyncFacts(c: SyncCall, facts: ChildResult): void { c.facts = facts; }
  markSyncDisplayed(c: SyncCall): void { c.displayed = true; }

  // ---- 完成通知 ----

  noteLateResult(e: Execution, text: string): void { e.lateResult = text; }
  /** A native local-abort notice delivers stop facts of an already stopped execution. */
  acceptStopNotice(e: Execution, messageID: unknown, stopped: boolean): void {
    e.noticeMessageID = typeof messageID === 'string' ? messageID : undefined;
    e.delivery = stopped ? 'suppressed' : 'queued';
    if (e.isolationNotice !== undefined) { e.isolationNotice = 'delivered'; if (e.delivery === 'queued') e.isolationNoticeQueuedAt = Date.now(); }
  }
  noteCompanionNotice(e: Execution, messageID: string): void { e.isolationCompanionMessageID = messageID; }
  /** 通知回報的終態與文字；之後呼叫端處理執行結束，再呼叫 queueNotice。 */
  completeByNotice(e: Execution, state: 'completed' | 'failed', text: string): void { e.state = state; e.result = text; }
  queueNotice(e: Execution, messageID: unknown, stopped: boolean): void {
    e.noticeMessageID = typeof messageID === 'string' ? messageID : undefined;
    e.delivered = true; e.delivery = stopped ? 'suppressed' : 'queued';
    e.resultFacts = unknownChildResult(e.source, stopped ? 'stopped' : e.source.status === 'conflict' ? 'source_conflict' : 'missing_source');
  }
  suppressDelivery(e: Execution): void { e.delivery = 'suppressed'; }
  setResultFacts(e: Execution, facts: ChildResult): void { e.resultFacts = facts; }
  rememberCompletionReply(key: string, reply: CompletionReply): void { this.completionReplies.set(key, structuredClone(reply)); }

  // ---- 喚醒父會話 ----

  markNoticeDelivered(e: Execution): void { e.isolationNotice = 'delivered'; }
  markNoticeFailed(e: Execution): void { e.isolationNotice = 'failed'; }
  failPendingNotice(e: Execution): void { if (e.isolationNotice === 'pending') e.isolationNotice = 'failed'; }
  sendPendingNotice(e: Execution): void { if (e.isolationNotice === 'pending') { e.isolationNotice = 'sent'; e.isolationNoticeSentAt = Date.now(); } }
  setWakeMessage(e: Execution, messageID: string): void { e.isolationWakeMessageID = messageID; }

  // ---- salvage ----

  /**
   * V14 (opt-in): at the stop decision, starts the one inventory of this execution. It is sealed only after the child stop ended, so cancelled
   * calls and unknown cleanups are counted; later events never change it. Never rejects. A no-op without allowIsolationSalvageSummary.
   */
  beginSalvage(execution: Execution, stopped?: Promise<unknown>): void {
    if (this.options.budget.allowIsolationSalvageSummary !== true || this.salvageReady.has(execution.ref)) return;
    const seal = (failed: boolean) => execution.salvageSealed = { execution: execution.ref, ...structuredClone(this.deps.telemetryOf(execution.ref)), ...(failed ? { stopFailed: true as const } : {}) };
    this.salvageReady.set(execution.ref, stopped ? stopped.then(() => seal(false), () => seal(true)) : Promise.resolve(seal(true)));
  }
  hasSalvage(execution: Execution): boolean { return this.salvageReady.has(execution.ref); }
  /** The inventory line as it stands now; never waits for the child stop, which may itself be waiting for this notice. */
  salvageLine(execution: Execution): string | undefined {
    if (!this.salvageReady.has(execution.ref)) return undefined;
    return formatSalvageLine(execution.salvageSealed ?? { execution: execution.ref, ...structuredClone(this.deps.telemetryOf(execution.ref)), stopPending: true });
  }
  deliveredSalvage(ref: string): string | undefined { return this.salvageDelivered.get(ref); }
  noteSalvageDelivered(ref: string, line: string): void { this.salvageDelivered.set(ref, line); }
}
