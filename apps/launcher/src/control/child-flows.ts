/**
 * 子會話的非同步流程：首次綁定、停止、可靠性隔離、喚醒父會話與收取子會話結果（V23 §2）。
 * 放在一起是因為它們都在佇列外等 SDK／資源、回到 facade 的同一條序列佇列改狀態；本類沒有自己的佇列。
 */
import { createMessageID } from '@ctf/pi-bridge';
import type { CallbackManager } from '../callback-tools.js';
import { classifyChildResult, unknownChildResult, type ChildSource, type ChildResult } from '../child-result.js';
import type { JobManager } from '../job-tools.js';
import type { ModelReliabilityTracker } from '../model-reliability.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { AuditLog } from './audit-log.js';
import type { ControlSettings } from './control-settings.js';
import type { DispatchState } from './dispatch-state.js';
import { parseCompletionNotice, localStopFor, type CompletionNotice } from './execution-facts.js';
import { ControlDenied, isDispatchTool, isRole } from './policy.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { SkillDelivery } from './skill-delivery.js';
import type { SolverLifecycle } from './solver-lifecycle.js';
import type { Binding, ControlOptions, Execution, ParentWakeOp, ReconStop, Role, TaskStopResult } from './types.js';

export interface ChildFlowsDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): Pick<ControlOptions, 'client' | 'runId' | 'expiresAt' | 'onHostMessageSent'>;
  settings(): Pick<ControlSettings, 'disabledRoles' | 'contextPressureConfigured'>;
  dispatch(): Pick<DispatchState, 'bindings' | 'executionView' | 'live' | 'pendingDispatch' | 'executionForCall' | 'takePending' | 'addChildBinding' | 'attachBoundExecution' |
    'isolation' | 'setIsolation' | 'latestActiveExecutionOfChild' | 'latestExecutionOfChild' | 'setLocalStop' | 'releaseParentWait' | 'beginSalvage' | 'salvageLine' |
    'noteSalvageDelivered' | 'markNoticeDelivered' | 'markNoticeFailed' | 'failPendingNotice' | 'sendPendingNotice' | 'setWakeMessage' | 'childStop' | 'setChildStop' |
    'cancelForStop' | 'markRevoked' | 'clearDispatchState' | 'beginCleanup' | 'finishCleanup' | 'noteLateResult' | 'acceptStopNotice' | 'noteCompanionNotice' |
    'completeByNotice' | 'queueNotice' | 'suppressDelivery' | 'setResultFacts'>;
  solver(): Pick<SolverLifecycle, 'discardOutcomes' | 'recordExecutionContextPressure'>;
  ledger(): Pick<ResourceLedger, 'publishedBy' | 'backgroundLeftBy' | 'resourceDone' | 'unsettled' | 'settleResource'>;
  skills(): Pick<SkillDelivery, 'dispatchTexts' | 'recordDispatchText'>;
  jobs(): Pick<JobManager, 'cancelAll'>;
  callbacks(): Pick<CallbackManager, 'closeSession' | 'closeAll'>;
  models(): Pick<ModelReliabilityTracker, 'isolatedChildStops' | 'hasPendingFailure'>;
  record: AuditLog['record'];
  /** facade 的唯一序列佇列。 */
  serial<T>(fn: () => T): Promise<T>;
  stopReason(): string | undefined;
  rootSessionId(): string | undefined;
  roots(binding: Binding): WorkspaceRoots;
  publicationSnapshot(): ReadonlyArray<{ ref: string; source: { sessionID: string; run: string; challenge: string } }>;
  resourceSnapshot(): ReadonlyArray<{ sessionID: string; state: string }>;
  observeModelMessages(sessionID: string, messages: ReadonlyArray<{ info: object }>): void;
}

/**
 * R2-05: the child named by the parent's own dispatch part (`subagent`, or transitional `task`) of this exact call.
 * Main path: the part's `metadata.sessionID ?? metadata.sessionId` (two different spellings refuse). Before `tool.after`
 * the running `subagent` part may carry no child id yet; then the child is accepted only when that part is the one
 * running match among all parent messages and four server-side facts agree: child.parentID is the dispatching parent,
 * child.agent is the dispatched role, child.title carries `[ctf:<execution ref>]`, and the part's `input.description`
 * equals child.title. Anything else leaves the child unproven (undefined).
 */
function nativeDispatchChild(messages: ReadonlyArray<{ parts: ReadonlyArray<unknown> }>, callID: string, childID: string,
  child: { parentID?: string; agent?: string; title?: string }, execution: { ref: string; parent: string; role: Role } | undefined): string | undefined {
  type ToolView = { type: 'tool'; tool: string; callID: string; state?: { status?: string; input?: unknown; metadata?: Record<string, unknown> } };
  const parts = messages.flatMap(m => m.parts).filter((p): p is ToolView => !!p && typeof p === 'object' && (p as ToolView).type === 'tool' &&
    isDispatchTool((p as ToolView).tool) && (p as ToolView).callID === callID);
  const named = parts.map(p => {
    const meta = p.state?.metadata && typeof p.state.metadata === 'object' ? p.state.metadata : {};
    const a = meta.sessionID, b = meta.sessionId;
    if (typeof a === 'string' && typeof b === 'string' && a !== b) throw new ControlDenied('unbound session', 'native dispatch metadata conflict');
    return typeof a === 'string' ? a : typeof b === 'string' ? b : undefined;
  }).filter((id): id is string => id !== undefined);
  if (new Set(named).size > 1) throw new ControlDenied('unbound session', 'native dispatch metadata conflict');
  if (named.length) return named[0];
  // Pre-`tool.after` exact path: one running `subagent` part and four agreeing server-side facts.
  if (parts.length !== 1 || !execution) return undefined;
  const part = parts[0]!;
  const input = part.state?.input && typeof part.state.input === 'object' ? part.state.input as Record<string, unknown> : {};
  const title = child.title;
  if (part.tool !== 'subagent' || part.state?.status !== 'running' || typeof title !== 'string' || !title) return undefined;
  return child.parentID === execution.parent && child.agent === execution.role && title.includes(`[ctf:${execution.ref}]`) &&
    input.description === title ? childID : undefined;
}

/** 控制面拒收重複通知的整句回覆（`receiveCompletion` 丟出的 `ControlDenied`，經引擎原樣傳回）；只認整句完全相符。 */
const DUPLICATE_NOTICE_REPLY = 'denied: duplicate completion';

export class ChildFlows {
  constructor(private readonly deps: ChildFlowsDeps, private readonly isolationWakeTimeoutMs: number) {}

  private get options() { return this.deps.options(); }
  private get settings() { return this.deps.settings(); }
  private get dispatch() { return this.deps.dispatch(); }
  private get bindings() { return this.deps.dispatch().bindings; }
  private get solver() { return this.deps.solver(); }
  private get ledger() { return this.deps.ledger(); }
  private get skills() { return this.deps.skills(); }
  private get jobs() { return this.deps.jobs(); }
  private get callbacks() { return this.deps.callbacks(); }
  private get modelReliability() { return this.deps.models(); }
  private get stopReason() { return this.deps.stopReason(); }
  private get rootId() { return this.deps.rootSessionId(); }
  private record(sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown): number { return this.deps.record(sessionID, op, allow, reason, detail); }
  private serial<T>(fn: () => T): Promise<T> { return this.deps.serial(fn); }
  private publicationSnapshot() { return this.deps.publicationSnapshot(); }
  private resourceSnapshot() { return this.deps.resourceSnapshot(); }
  private observeModelMessages(sessionID: string, messages: ReadonlyArray<{ info: object }>): void { this.deps.observeModelMessages(sessionID, messages); }

  /** C design section 3.2: first hook of an unknown session; facts come only from the launcher's own SDK queries. */
  async bindFromSdk(sessionID: string, hookAgent: string | undefined): Promise<Binding> {
    if (this.stopReason) throw new ControlDenied('run stopped');
    const started = Date.now();
    let info: { parentID?: string; agent?: string; title?: string } | undefined;
    try { info = (await this.options.client.session.get({ sessionID }, { throwOnError: true })).data; } catch { throw new ControlDenied('unbound session', 'session lookup failed'); }
    // The native running tool part binds a child ID to this exact creation call.
    // Parent/role alone is insufficient once an earlier creation can arrive late.
    const candidate = info?.parentID && isRole(info.agent) ? this.dispatch.pendingDispatch(info.parentID, info.agent) : undefined;
    let nativeChild: string | undefined;
    if (candidate && !candidate.childID && info?.parentID) {
      let messages: Array<{ parts: ReadonlyArray<unknown> }>;
      try { messages = (await this.options.client.session.messages({ sessionID: info.parentID }, { throwOnError: true })).data ?? []; }
      catch { throw new ControlDenied('unbound session', 'native dispatch correlation unavailable'); }
      const execution = this.dispatch.executionForCall(info.parentID, candidate.callID);
      nativeChild = nativeDispatchChild(messages, candidate.callID, sessionID, info, execution);
    }
    return this.serial(() => {
    if (this.stopReason) throw new ControlDenied('run stopped');
    const already = this.bindings.get(sessionID); if (already) { this.dispatch.live(already); return already; }
    const sdkMs = Date.now() - started;
    const fail = (detail: string) => new ControlDenied('unbound session', JSON.stringify({ detail, sdkParentID: info?.parentID ?? null, sdkAgent: info?.agent ?? null }));
    if (!info?.parentID) throw fail('no parent');
    const parent = this.bindings.get(info.parentID);
    if (!parent) throw fail('parent not bound');
    this.dispatch.live(parent);
    if (!isRole(info.agent)) throw fail('agent is not a product role');
    if (this.settings.disabledRoles.has(info.agent)) throw new ControlDenied('dispatch', 'role disabled');
    if (hookAgent !== undefined && hookAgent !== info.agent) throw fail('hook agent differs from SDK agent');
    const waiting = this.dispatch.pendingDispatch(info.parentID, info.agent);
    if (!waiting) throw fail('no pending dispatch');
    if (waiting.childID && waiting.childID !== sessionID) throw fail('dispatch child mismatch');
    if (candidate?.callID !== waiting.callID || (waiting.childID ?? nativeChild) !== sessionID) throw fail('native call child mismatch');
    this.dispatch.takePending(info.parentID, info.agent);
    const binding: Binding & { parentID: string } = { sessionID, role: info.agent, parentID: info.parentID, via: 'dispatch', dispatchCallID: waiting.callID, challengeId: waiting.challengeId, scope: 'run',
      expiresAt: this.options.expiresAt, state: 'active', boundAt: Date.now() };
    if (binding.challengeId) binding.workDir = this.deps.roots(binding).workDir;
    this.dispatch.addChildBinding(binding, waiting.background === true);
    this.skills.dispatchTexts.delete(sessionID);
    this.skills.recordDispatchText(sessionID, waiting.dispatchText);
    this.dispatch.attachBoundExecution(info.parentID, waiting.callID, sessionID);
    this.record(sessionID, 'bind', true, undefined, { role: binding.role, via: 'dispatch', sdkParentID: info.parentID, sdkAgent: info.agent, callID: waiting.callID, challengeId: waiting.challengeId, sdkMs });
    return binding;
    });
  }

  /**
   * V4 §2.5: stops one non-root child after an isolated reliability failure while the run continues. Its published artifacts,
   * packages and workbook stay untouched; the stop facts are handed back once through the existing native notice paths.
   */
  isolateChildReliabilityStop(sessionID: string, reason: string, signal?: AbortSignal): Promise<TaskStopResult | undefined> {
    const existing = this.dispatch.isolation(sessionID);
    if (existing) return existing;
    const target = this.bindings.get(sessionID);
    if (!target || target.via === 'root' || sessionID === this.rootId || target.state !== 'active') return Promise.resolve(undefined);
    const localReason = 'child_' + reason;
    const isolated = this.serial(() => {
      const binding = this.bindings.get(sessionID);
      if (!binding || binding.state !== 'active' || this.stopReason) return undefined;
      const execution = this.dispatch.latestActiveExecutionOfChild(sessionID);
      if (execution) {
        this.dispatch.setLocalStop(execution, 'reliabilityStop', this.localStop(execution, binding, localReason));
        this.dispatch.releaseParentWait(execution, localReason);
      }
      const stopped = this.stopChild(binding, !execution);
      if (execution) this.dispatch.beginSalvage(execution, stopped);
      return { execution, stopped };
    }).then(async step => {
      if (!step) return undefined;
      const { execution } = step;
      try {
        const result = await step.stopped;
        if (execution?.reliabilityStop) execution.reliabilityStop.result = result;
        this.record(sessionID, 'model.child_isolated', true, undefined, { reason: localReason, role: target.role, challenge: target.challengeId ?? null,
          ref: execution?.ref ?? null, mode: execution?.mode ?? null, refs: execution?.reliabilityStop?.refs.length ?? 0,
          isolatedStops: this.modelReliability.isolatedChildStops, stopState: result.state, sessionAbort: result.sessionAbort, resources: result.resources,
          ...(execution?.salvageSealed ? { salvage: execution.salvageSealed } : {}) });
        return result;
      } catch (error) {
        if (execution?.salvageSealed) this.record(sessionID, 'model.child_isolated', false, 'stop failed', { reason: localReason, role: target.role, challenge: target.challengeId ?? null,
          ref: execution.ref, mode: execution.mode, refs: execution.reliabilityStop?.refs.length ?? 0, isolatedStops: this.modelReliability.isolatedChildStops, salvage: execution.salvageSealed });
        throw error;
      } finally {
        if (execution?.mode === 'background' && execution.isolationNotice !== undefined)
          await this.wakeStoppedChildParent(execution, sessionID, localReason, { role: target.role, challenge: target.challengeId ?? null }, 'model.child_isolated.wake', signal);
      }
    });
    this.dispatch.setIsolation(sessionID, isolated);
    return isolated;
  }
  /** Stop facts of one execution: the reason and the refs this execution itself published for the bound challenge in this run (V14: not those of an earlier turn of the session, nor automatic history snapshots). */
  localStop(execution: Execution, binding: Binding, reason: string): ReconStop {
    const published = this.ledger.publishedBy(execution.ref);
    return { reason, refs: published ? this.publicationSnapshot().filter(p => published.has(p.ref) && p.source.sessionID === binding.sessionID &&
      p.source.run === execution.run && p.source.challenge === binding.challengeId).map(p => p.ref) : [] };
  }
  /**
   * V6.1 §1.1 step 4 (V12-2: shared with the post-closure cap): wakes the idle parent of a locally stopped background child through the
   * public SDK `promptAsync`, reusing the native notice format so the extension's existing delivery path carries it. Writes exactly one `op` record
   * per stop, never duplicates a native notice that already arrived, never downgrades `delivered`, and never throws or stops the run.
   */
  private async wakeStoppedChildParent(e: Execution, childSessionID: string, localReason: string, who: { role: Role; challenge: string | null }, op: ParentWakeOp, signal?: AbortSignal): Promise<void> {
    const wake = (outcome: 'sent' | 'already_delivered' | 'unavailable' | 'failed' | 'skipped', allow = true, reason?: string) =>
      this.record(childSessionID, op, allow, reason, { ref: e.ref, role: who.role, challenge: who.challenge, reason: localReason, outcome });
    let plan: { parentID: string; parentRole: Role; childID: string; wakeMessageID: string } | undefined;
    try {
      plan = await this.serial(() => {
        if (e.isolationNotice === 'delivered' || Boolean(e.noticeMessageID) || e.delivery !== 'stop_reply') { this.dispatch.markNoticeDelivered(e); wake('already_delivered'); return undefined; }
        const parent = this.bindings.get(e.parent);
        if (this.stopReason || signal?.aborted || !parent || parent.state !== 'active') { this.dispatch.markNoticeFailed(e); wake('skipped'); return undefined; }
        if (typeof this.options.client.session?.promptAsync !== 'function') { this.dispatch.markNoticeFailed(e); wake('unavailable', false, 'wake unavailable'); return undefined; }
        const wakeMessageID = createMessageID();
        this.dispatch.setWakeMessage(e, wakeMessageID);
        return { parentID: e.parent, parentRole: parent.role, childID: e.childID!, wakeMessageID };
      });
    } catch {
      this.dispatch.failPendingNotice(e);
      return;
    }
    if (!plan) return;
    const what = op === 'solver.closure.cap.wake' ? `Host stopped background child session after its closure hand-back allowance was used up (${localReason}); not a model failure.`
      : op === 'static_analyst.cap.wake' ? `Host stopped background child session after its model-call allowance was used up (${localReason}); not a model failure.`
      : `Host isolated background child session (${localReason}).`;
    const salvage = this.dispatch.salvageLine(e);
    // V15: the native v2 background notice shape, delivered as a synthetic inbox message (never a user prompt).
    const text = `<background-result kind="subagent" sessionID="${plan.childID}" state="error" description="[ctf:${e.ref}]">\n${what} Check workbook, publications and remaining budget before deciding next step.${salvage ? `\n${salvage}` : ''}\n</background-result>`;
    let outcome: 'sent' | 'duplicate' | 'failed' | 'skipped';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const timeoutSignal = AbortSignal.timeout(this.isolationWakeTimeoutMs);
      const wakeSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
      // `session.status` must check the woken parent's inbox, so a queued wake is never settled as an idle parent.
      this.options.client.track?.(plan.parentID);
      // 受理之後的寫入失敗只經引擎事件以同一 id 回報（比照根訊息讓 run 失敗），所以送出前先登記。
      this.options.onHostMessageSent?.(plan.wakeMessageID);
      const prompt = Promise.resolve().then(() => this.options.client.session.promptAsync({ sessionID: plan.parentID, agent: plan.parentRole,
        messageID: plan.wakeMessageID, parts: [{ type: 'text', synthetic: true, text }] }, { throwOnError: true, signal: wakeSignal }));
      prompt.catch(() => undefined);
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('wake result unknown')), this.isolationWakeTimeoutMs); });
      const aborted = new Promise<'aborted'>(resolve => {
        if (!signal) return;
        if (signal.aborted) { resolve('aborted'); return; }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      });
      outcome = await Promise.race([prompt.then(() => 'sent' as const), timeout, aborted]) === 'sent' ? 'sent' : 'skipped';
    } catch (error) {
      outcome = signal?.aborted || this.stopReason ? 'skipped' : error instanceof Error && error.message === DUPLICATE_NOTICE_REPLY ? 'duplicate' : 'failed';
    }
    finally { clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); }
    try {
      await this.serial(() => {
        // 引擎的失敗通知已先把停止事實交給父會話，喚醒因此被當成重複拒收：沒有要補送的東西。
        if (outcome === 'duplicate' && e.noticeMessageID !== undefined) wake('already_delivered');
        else if (outcome === 'sent') { this.dispatch.sendPendingNotice(e); wake('sent'); }
        else { this.dispatch.failPendingNotice(e); if (outcome === 'skipped') wake('skipped'); else wake('failed', false, 'wake failed'); }
      });
    } catch { this.dispatch.failPendingNotice(e); }
  }
  stopChild(child: Binding, forceRevoke = false): Promise<TaskStopResult> {
    const existing = this.dispatch.childStop(child.sessionID); if (existing) return existing;
    const execution = this.dispatch.latestExecutionOfChild(child.sessionID);
    if (!forceRevoke && execution && (execution.state === 'completed' || execution.state === 'failed')) return Promise.resolve({ state: execution.state, resources: this.resourceSnapshot().some(r => r.sessionID === child.sessionID && r.state !== 'settled') ? 'unknown' : 'settled', sessionAbort: 'not_required', executionRef: execution.ref });
    if (execution && this.dispatch.cancelForStop(execution)) { this.solver.discardOutcomes(execution); this.record(child.sessionID, 'task.cancel', true, undefined, { ref: execution.ref, callID: execution.callID }); }
    this.dispatch.markRevoked(child);
    this.dispatch.clearDispatchState(child.sessionID);
    this.record(child.sessionID, 'revoke', true);
    const stopped = (async (): Promise<TaskStopResult> => {
      await this.cancelResources(child.sessionID);
      const confirmed = await this.abortSession(child.sessionID, 4000);
      const resources = this.resourceSnapshot().some(r => r.sessionID === child.sessionID && r.state !== 'settled') ? 'unknown' : 'settled';
      const result: TaskStopResult = { executionRef: execution?.ref, state: resources === 'settled' && confirmed ? 'stopped' : 'unknown', resources, sessionAbort: confirmed ? 'confirmed' : 'unknown' };
      this.record(child.sessionID, 'task.stop.result', result.state === 'stopped', undefined, result);
      return result;
    })();
    this.dispatch.setChildStop(child.sessionID, stopped); return stopped;
  }

  async abortSession(sessionID: string, timeoutMs?: number): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const abort = this.options.client.session.abort({ sessionID }, { throwOnError: true, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
      const result = timeoutMs ? await Promise.race([abort, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('abort result unknown')), timeoutMs); })]) : await abort;
      if (result.data !== true) throw new Error('abort result unavailable or refused');
      this.record(sessionID, 'aborted', true); return true;
    } catch (error) { this.record(sessionID, 'aborted', false, 'abort failed', String(error)); return false; } finally { clearTimeout(timeout); }
  }

  /** Outside the state queue: stops a child whose call limit was reached, seals its inventory and wakes a background parent once. Never throws. */
  async stopCappedChild(binding: Binding, turn: Execution, stop: ReconStop, localReason: string, op: 'solver.closure.cap' | 'static_analyst.cap'): Promise<void> {
    try {
      const stopped = this.stopChild(binding);
      this.dispatch.beginSalvage(turn, stopped);
      stop.result = await stopped;
    } catch (error) {
      this.dispatch.beginSalvage(turn); // Only effective when stopChild threw before it returned a promise.
      // Fail closed: the child stays refused and its execution terminal, so the wake below still hands the stop facts back.
      this.dispatch.markRevoked(binding);
      this.dispatch.cancelForStop(turn);
      this.record(binding.sessionID, 'task.stop.result', false, 'stop failed', String(error));
    } finally {
      const salvage = turn.salvageSealed;
      if (salvage) this.record(binding.sessionID, `${op}.settled`, salvage.stopFailed !== true, salvage.stopFailed ? 'stop failed' : undefined,
        { challengeId: turn.challengeId, execution: turn.ref, ...(stop.result ? { stopState: stop.result.state } : {}), salvage });
      if (turn.mode === 'background' && turn.isolationNotice !== undefined)
        await this.wakeStoppedChildParent(turn, binding.sessionID, localReason, { role: binding.role, challenge: binding.challengeId ?? null }, `${op}.wake`);
    }
  }

  /**
   * V14: a child execution ended by itself (completed or failed). Runs inside the state queue: its stagnation buffer is dropped, and background
   * jobs it left running are cancelled outside the queue while the session is listed as cleaning, so a resume never shares the session with them.
   * A call whose RPC is still open is not touched: that RPC owns it and its own execution checks refuse it after a rebind.
   */
  executionEnded(execution: Execution): void {
    this.solver.discardOutcomes(execution);
    const sessionID = execution.childID, left = this.ledger.backgroundLeftBy(execution.ref);
    if (!sessionID || !left.length) return;
    const cleanup = Promise.resolve().then(async () => {
      for (const resource of left) resource.controller.abort('execution ended');
      await Promise.allSettled(left.map(r => this.ledger.resourceDone(r)));
    }).finally(() => this.dispatch.finishCleanup(sessionID, cleanup));
    this.dispatch.beginCleanup(sessionID, cleanup);
  }
  async cancelResources(sessionID?: string): Promise<void> {
    const resources = this.ledger.unsettled(sessionID);
    for (const resource of resources) resource.controller.abort('stopped');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = await Promise.race([
        Promise.allSettled([
          this.jobs.cancelAll(sessionID),
          sessionID ? this.callbacks.closeSession(sessionID) : this.callbacks.closeAll(),
          ...resources.map(r => this.ledger.resourceDone(r))
        ]).then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 4000); })
      ]);
      if (!completed) for (const resource of resources) if (resource.state === 'active') this.ledger.settleResource(resource, 'cleanup_unknown');
    } finally { clearTimeout(timer); }
  }

  /** r33: closes leftover callbacks of superseded solver sessions with a bounded wait; never throws, so a new dispatch is never blocked. */
  async reclaimSupersededSolverCallbacks(sessionIDs: readonly string[]): Promise<void> {
    if (sessionIDs.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(sessionIDs.map(sid => this.callbacks.closeSession(sid))),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); })
      ]);
    } catch { /* reclaim is best effort; the dispatch proceeds */ } finally { clearTimeout(timer); }
  }

  /**
   * V15: background notices of one `chat.message`, in the native v2 shape `<background-result kind="subagent" ...>` or the
   * transitional v1 `<task id=... state=...>`. Only synthetic text counts: a part flagged `synthetic: true`, or an unflagged
   * part (a forwarded canonical text can lack the flag) that the launcher's own SDK export shows as a
   * synthetic message with exactly this id and text. Unproven text is ordinary text; an unavailable export refuses.
   */
  private async completionNotices(parent: string, body: Record<string, unknown>): Promise<CompletionNotice[]> {
    if (!Array.isArray(body.parts)) return [];
    const found: Array<CompletionNotice & { flagged: boolean }> = [];
    for (const part of body.parts as Array<{type?: string; synthetic?: boolean; text?: string}>) {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
      const notice = parseCompletionNotice(part.text);
      if (notice) found.push({ ...notice, flagged: part.synthetic === true });
    }
    if (found.every(n => n.flagged)) return found;
    const messageID = typeof body.messageID === 'string' && body.messageID ? body.messageID : undefined;
    let synthetic = new Set<string>();
    if (messageID !== undefined) {
      let messages: Array<{ info: { id?: string }; parts: ReadonlyArray<unknown> }>;
      try { messages = (await this.options.client.session.messages({ sessionID: parent }, { throwOnError: true })).data ?? []; }
      catch { throw new ControlDenied('completion correlation', 'synthetic notice lookup failed'); }
      const records = messages.filter(m => m.info.id === messageID);
      if (records.length === 1) synthetic = new Set(records[0]!.parts.filter((p): p is { type: 'text'; text: string; synthetic: true } =>
        !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && (p as { synthetic?: unknown }).synthetic === true && typeof (p as { text?: unknown }).text === 'string').map(p => p.text));
    }
    return found.filter(n => n.flagged || synthetic.has(n.text));
  }

  async receiveCompletion(parent: string, body: Record<string, unknown>): Promise<{ refs: string[]; replayed: Set<string> }> {
    const accepted: string[] = [];
    const replayed = new Set<string>();
    let suppressed = false;
    const messageID = typeof body.messageID === 'string' && body.messageID ? body.messageID : undefined;
    const notices = await this.completionNotices(parent, body);
    const reads = await this.serial(() => {
      const pending: Array<{ref:string;childID:string;source:ChildSource;ordinaryCompleted:boolean}> = [];
      for (const notice of notices) {
        const part = { text: notice.text };
        const e = this.dispatch.executionView.get(notice.ref);
        if (!e || e.parent !== parent || e.childID !== notice.childID) throw new ControlDenied('completion correlation');
        // R2-03: the same canonical message again is a replay of an accepted notice, never a second delivery or transition.
        if (messageID !== undefined && e.noticeMessageID === messageID) {
          if (!replayed.has(e.ref)) { accepted.push(e.ref); replayed.add(e.ref); }
          this.record(parent, 'task.completion.replayed', true, undefined, { ref: e.ref, messageID });
          continue;
        }
        if (messageID !== undefined && e.isolationCompanionMessageID === messageID) continue;
        const localStop = localStopFor(e);
        if (localStop && e.delivery === 'stop_reply' && !e.noticeMessageID) {
          // A native local-abort notice can deliver stop facts, never a completed child report.
          if (notice.state === 'completed') {
            this.dispatch.noteLateResult(e, part.text);
            this.record(parent, 'task.completion.ignored', true, undefined, { ref: e.ref, reason: 'completed after local stop', messageID: body.messageID });
            throw new ControlDenied('duplicate completion');
          }
          this.dispatch.acceptStopNotice(e, body.messageID, Boolean(this.stopReason));
          accepted.push(e.ref);
          // V14: delivered as it stands, and only when the host's own wake text does not already carry it. Never waits for the child stop.
          const salvage = this.dispatch.salvageLine(e);
          if (salvage && !part.text.includes(salvage)) this.dispatch.noteSalvageDelivered(e.ref, salvage);
          this.record(parent, 'task.result', true, undefined, { ref: e.ref, resultFacts: e.resultFacts, localStop, ...(salvage ? { salvage } : {}) });
          if (!this.stopReason) this.solver.recordExecutionContextPressure(e);
          continue;
        }
        // The host's own wake reaching this point means the stop facts already travelled with another notice (the engine's failure
        // notice for the same child): refuse it, so the parent gets one notice, not two.
        if (localStop && messageID !== undefined && messageID === e.isolationWakeMessageID) {
          this.record(parent, 'task.completion.ignored', true, undefined, { ref: e.ref, reason: 'already delivered before host wake', messageID });
          throw new ControlDenied('duplicate completion');
        }
        // V15: the other order. A native or engine companion notice that follows the delivered host wake is paired once,
        // without re-delivering or rejecting; any third notice or a `completed` notice still throws `duplicate completion`.
        if (localStop && e.isolationNotice !== undefined && e.isolationWakeMessageID && !e.isolationCompanionMessageID
          && notice.state !== 'completed' && messageID !== undefined && e.noticeMessageID === e.isolationWakeMessageID) {
          this.dispatch.noteCompanionNotice(e, messageID);
          continue;
        }
        if (e.delivered) { this.dispatch.noteLateResult(e, part.text);this.record(parent,'task.completion.ignored',true,undefined,{ref:e.ref,reason:'duplicate or late',messageID:body.messageID});throw new ControlDenied('duplicate completion'); }
        // The engine reports a failed child as soon as its stream ends, ahead of the run loop's next reliability check. Accepting
        // it here would end the execution as a plain error and lose the isolation: leave it running, so the check isolates the
        // child and hands the stop facts back through the host's own wake.
        if (notice.state !== 'completed' && !localStop && !this.stopReason && e.childID && this.bindings.get(e.childID)?.state === 'active' && this.modelReliability.hasPendingFailure(e.childID)) {
          this.record(parent,'task.completion.ignored',true,undefined,{ref:e.ref,reason:'superseded by reliability isolation',messageID:body.messageID});
          throw new ControlDenied('completion superseded');
        }
        accepted.push(e.ref);
        this.dispatch.completeByNotice(e, notice.state==='completed'?'completed':'failed', part.text);this.executionEnded(e);
        this.dispatch.queueNotice(e, body.messageID, Boolean(this.stopReason));
        this.record(parent,'task.completion',true,undefined,{ref:e.ref,childID:e.childID,callID:e.callID,state:e.state,messageID:e.noticeMessageID,wake:!this.stopReason});
        if(!this.stopReason && e.source.status==='associated') pending.push({ref:e.ref,childID:e.childID!,source:{...e.source},ordinaryCompleted:e.state==='completed'});
        else {
          this.record(parent,'task.result',true,undefined,{ref:e.ref,source:{...e.source},resultFacts:{...e.resultFacts!}});
          if (!this.stopReason) this.solver.recordExecutionContextPressure(e);
        }
      }
      return pending;
    });
    // Public SDK I/O must not occupy the trusted state queue: stop and duplicate notices stay responsive.
    for (const read of reads) {
      let facts: ChildResult;
      let messages: Parameters<typeof classifyChildResult>[0] | undefined;
      let sdkReadOk = false;
      try {
        const data=(await this.options.client.session.messages({sessionID:read.childID},{throwOnError:true})).data;
        if (Array.isArray(data)) { messages=data; sdkReadOk=true; }
        facts=data?classifyChildResult(data,read.childID,read.source,read.ordinaryCompleted):unknownChildResult(read.source,'sdk_missing');
      } catch { facts=unknownChildResult(read.source,'sdk_error'); }
      await this.serial(() => {
        const e=this.dispatch.executionView.get(read.ref);
        if(!e || e.parent!==parent || e.childID!==read.childID) return;
        const child=this.bindings.get(read.childID);
        if(this.stopReason || child?.state!=='active' || Date.now()>=child.expiresAt) { suppressed=true;this.dispatch.suppressDelivery(e);facts=unknownChildResult(e.source,'stopped'); }
        else if(e.source.status!=='associated' || e.source.userMessageID!==read.source.userMessageID) facts=unknownChildResult(e.source,'source_conflict');
        this.dispatch.setResultFacts(e, facts);
        this.record(parent,'task.result',true,undefined,{ref:e.ref,source:{...e.source},resultFacts:{...facts}});
        // V19 Batch 4a (M1/D2): backfill only when configured and the SDK read succeeded (an empty array is a successful read;
        // a caught read failure is not). Accepted side effect: observeModelMessages may settle an active admission when the
        // exported message carries completed, writing an extra model.settled and turning a finalizeAll incomplete into completed.
        // Only configured runs take this path; the default-off path keeps its exact audit sequence and outcomes.
        if (!this.stopReason && !suppressed && this.settings.contextPressureConfigured() && sdkReadOk && messages) {
          this.observeModelMessages(read.childID, messages);
        }
        if (!this.stopReason && !suppressed) this.solver.recordExecutionContextPressure(e);
      });
    }
    if(this.stopReason || suppressed) throw new ControlDenied('run stopped');
    return { refs: accepted, replayed };
  }
}
