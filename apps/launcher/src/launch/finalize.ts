// 主迴圈結束後的收尾：清理資源、停引擎、匯出會話與 usage、學習、寫 evidence 與 run.json。
// 步驟之間有固定先後（先停掉全部 session 再匯出、匯出後才關引擎，關引擎與 RPC 後才 finalize 帳本），因此整段放在同一個函式。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mapLedgerDetails, type ManagedPi, type NormalizedMessage } from '@ctf/pi-bridge';
import { CLEANUP_SDK_TIMEOUT_MS, summarizeUsage, type ControlService, type Message, type SessionUsage } from '../control-service.js';
import { classifyRootResult, type RootResult } from '../root-result.js';
import { learnEpisodes } from '../episode-learning.js';
import type { ExperienceStore } from '../experience-store.js';
import type { ProgressLedger } from '../progress-ledger.js';
import type { effectiveContext, ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import type { EngineEvents } from './engine-events.js';
import type { PreparedLaunch } from './prepare.js';
import type { RunState } from './run-state.js';

export async function finalizeRun(input: { state: RunState; launched: PreparedLaunch; profile: ReleaseProfile; deadlineMs: number; control: ControlService;
  engine: ManagedPi; events: EngineEvents; closeEngine: () => Promise<void>; closeExperience: () => Promise<void>; rpc: { close: () => Promise<void> }; experience: ExperienceStore;
  progress: ProgressLedger; context: ReturnType<typeof effectiveContext>; outputWarnings: string[] }): Promise<{ code: number; status: string; runDir?: string }> {
  const { state, launched, profile, deadlineMs, control, engine, events, closeEngine, closeExperience, rpc, experience, progress, context, outputWarnings } = input;
  const { client } = engine;
  const { learningConfig, runDir, runId, real, experienceDbMode, copies, productRevision, agentOptions, agentModels, thinkingLevels, configSha256, toolImage, runModel } = launched;
  const { timeline, sessionIds, mark, scrub, fail, save, learningSummary, learningInputErrors, learningFailure, saveLearning } = state;
  const enumerated = new Set<string>();
  const descendants = async (id: string): Promise<void> => {
    if (enumerated.has(id)) return;
    enumerated.add(id);
    try {
      const children = (await client.session.children({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
      if (!children) throw new Error('children unavailable');
      for (const child of children) sessionIds.add(child.id);
      for (const child of children) await descendants(child.id);
    } catch (cause) { fail('session_enumeration_error', `${id}: ${String(cause)}`); }
  };
  try { await control.closeCallbacks(); } catch (cause) { fail('callback_cleanup_error', cause); }
  try { await control.releaseToolContainers(); } catch (cause) { fail('tool_container_cleanup_error', cause); }
  // 5. Stop every session first: no model request, wake or tool call may follow the export. Reads stay available after it.
  try { await within(engine.stopAll()); } catch (cause) { fail('engine_stop_error', cause); }
  // Common best-effort finalization while the engine remains readable. Each query/write is independent.
  for (const id of control.bindings.keys()) sessionIds.add(id);
  if (state.rootId) await descendants(state.rootId);
  let finalStatus: Record<string, { type: string }> = {};
  try {
    const data = (await client.session.status({}, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
    if (!data) throw new Error('session status unavailable');
    finalStatus = data;
  } catch (cause) { fail('session_status_error', cause); }
  const sessions: unknown[] = [];
  const unboundUsage: SessionUsage[] = [];
  for (const id of sessionIds) {
    let info: { parentID?: string; title?: string } | undefined;
    let messages: Message[] | undefined;
    // 被引擎省略的嘗試只退出結果分類與匯出，用量仍須計入。
    let omitted: NormalizedMessage[] = [];
    const errors: string[] = [];
    try {
      info = (await client.session.get({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
      if (!info) throw new Error('session info unavailable');
    } catch (cause) { errors.push(String(cause)); fail('session_info_error', `${id}: ${String(cause)}`); }
    try {
      const exportedMessages = await client.session.messages({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) });
      messages = exportedMessages.data as Message[] | undefined;
      if (!messages) throw new Error('messages unavailable');
      omitted = exportedMessages.omitted ?? [];
      if (control.bindings.has(id)) { control.observeUsage(id, [...messages, ...omitted], exportedMessages.compactions ?? []); control.observeModelMessages(id, messages); }
      await save(join(real.evidence, `messages-${id}.json`), messages);
      if (id === state.rootId) {
        const exported = classifyRootResult(messages);
        state.rootResult.exportedSourceMatches = ['userMessageID', 'assistantMessageID', 'userCreated', 'assistantCreated', 'assistantCompleted', 'finish', 'completed', 'textChars', 'hasError'].every(key => exported[key as keyof RootResult] === state.rootResult[key as keyof RootResult]);
        if (existsSync(join(real.evidence, `messages-${id}.json`))) state.rootResult.evidence = `evidence/messages-${id}.json`;
        else state.rootResult = { ...state.rootResult, completeness: 'unknown', reason: 'export_unavailable' };
      }
    } catch (cause) {
      if (control.bindings.has(id)) control.markUsageIncomplete(id);
      if (id === state.rootId) state.rootResult = { ...state.rootResult, completeness: 'unknown', reason: 'export_unavailable', evidence: null };
      errors.push(String(cause)); fail('session_messages_error', `${id}: ${String(cause)}`);
    }
    const usage = control.usageSnapshot().sessions[id] ?? summarizeUsage([...(messages ?? []), ...omitted]);
    // SDK descendants can exist without a role binding. Count their exported usage without granting authority.
    if (!control.bindings.has(id)) unboundUsage.push(usage);
    const erroredMessage = messages?.findLast(m => m.info.role === 'assistant' && m.info.error);
    const messageError = erroredMessage?.info.error;
    if (messageError && state.status === 'completed' && id === state.rootId &&
      !(state.frozenRootResult && messageError.name === 'MessageAbortedError' && !state.preStopRootError && !state.rootResult.hasError && erroredMessage?.info.id === state.rootResult.assistantMessageID)) state.status = 'failed';
    if (id === state.rootId && (state.rootResult.hasError || state.preStopRootError) && state.status === 'completed') state.status = 'failed';
    sessions.push({ id, parentID: info?.parentID ?? control.bindings.get(id)?.parentID ?? null,
      title: info?.title ?? null, status: finalStatus[id]?.type ?? 'unavailable',
      agents: messages ? [...new Set(messages.map(m => (m.info as { agent?: string }).agent).filter(Boolean))] : null,
      assistantMessages: usage.assistantMessages,
      usage: { availability: usage.availability, input_tokens: usage.input, output_tokens: usage.output,
        reasoning_tokens: usage.reasoning, complete: !usage.incomplete },
      error: messageError ?? null, ...(errors.length ? { exportErrors: errors } : {}) });
  }
  // Abort failures are evidence of unsuccessful cleanup, never a successful completed run.
  if (control.audit.some(r => !r.allow && ['aborted', 'stop_enumerated'].includes(r.op))) state.status = 'failed';
  // Persist fixed sanitized inputs while publications and native sessions are still available.
  let episodes:import('../experience-store.js').Episode[]=[];
  try { episodes=await control.learningInputs(); await saveLearning(join(real.evidence,'episode-inputs.json'),episodes.map(e=>({id:e.episode_id,version:e.version,input_hash:e.input_hash,outcome:e.outcome}))); }
  catch(cause){learningFailure('final_input',cause);}
  // V18 WP-P3: the fixed knowledge funnel aggregate, once, after the final message observation and before the engine closes (so it stays inside
  // the service window) and before the ledger is finalized; a failed lookup writes nothing and never blocks the stop.
  await control.recordKnowledgeFunnel().catch(() => false);
  await exportEngineErrors();
  await exportGateLedgers();
  // 主迴圈與收尾期間到達的「受理後失敗」事件：原本完成的 run 改判失敗。
  if (events.failure && state.status === 'completed') { state.status = 'failed'; fail('error', events.failure); }
  try { await closeEngine(); mark('engine_closed', { engine: 'pi' }); } catch (cause) { fail('engine_close_error', cause); }
  try { await rpc.close(); } catch (cause) { fail('rpc_close_error', cause); }
  try {
    const learning=await learnEpisodes({store:experience,episodes,directory:join(runDir,'learning'),config:learningConfig,
      budget:profile.learning?.enabled===false?undefined:profile.learning,explicitStop:!['completed','deadline','budget','error'].includes(control.stopReason??'')});
    learningSummary.status=learningInputErrors.length?(learning.status==='completed'?'partial':'pending'):learning.status;
    await saveLearning(join(real.evidence,'learning.json'),{...learning,status:learningSummary.status,input_capture:{status:learningInputErrors.length?'pending':'completed',errors:learningInputErrors}});
  }catch(cause){learningFailure('learning',cause);learningSummary.status='pending';}
  finally{await closeExperience();}
  const total = control.usageSnapshot().total;
  for (const usage of unboundUsage) {
    total.input += usage.input; total.output += usage.output; total.reasoning += usage.reasoning;
    total.incomplete ||= usage.incomplete;
    if (usage.availability === 'reported') total.availability = 'reported';
  }
  // A failed enumeration leaves an unknown number of sessions outside the exported total.
  total.incomplete ||= timeline.some(item => item.event === 'session_enumeration_error') ||
    control.audit.some(r => r.op === 'stop_enumerated' && !r.allow);
  const usageTotal = { availability: total.availability, input_tokens: total.input, output_tokens: total.output,
    reasoning_tokens: total.reasoning, lowerBound: total.incomplete || (!!control.stopReason && control.stopReason !== 'completed') };
  // V18 WP-P1: final per-call usage facts, after the last message observation and the RPC shutdown, before the ledger is finalized.
  control.recordModelUsage();
  try { await progress.finalize({ status: state.status, rootResult: state.rootResult, trustedResults: { publications: control.publicationSnapshot().length, verifications: control.verificationResultSnapshot().length, completions: control.completionSnapshot().length }, model: runModel ?? 'unavailable',
    budget: { maxModelCalls: profile.budget.maxSteps, maxObservableTokens: profile.budget.maxObservableTokens },
    usage: { availability: usageTotal.availability, observableTokens: total.input + total.output + total.reasoning, lowerBound: usageTotal.lowerBound } }); }
  catch (cause) { fail('progress_write_error', cause); }
  await save(join(real.evidence, 'sessions.json'), sessions);
  await save(join(real.evidence, 'bindings.json'), [...control.bindings.values()]);
  await save(join(real.evidence, 'admissions.json'), control.audit.filter(r => r.op === 'model.call'));
  await save(join(real.evidence, 'model-calls.json'), control.modelCallSnapshot());
  await save(join(real.evidence, 'control-audit.json'), control.audit);
  await save(join(real.evidence, 'tool-resources.json'), control.resourceSnapshot());
  await save(join(real.evidence, 'http-ledger.json'), control.httpLedgerSnapshot());
  const callbackSnapshot = control.callbackSnapshot();
  await save(join(real.evidence, 'callbacks.json'), callbackSnapshot);
  await save(join(real.evidence, 'publications.json'), control.publicationSnapshot());
  await save(join(real.evidence, 'completion-results.json'), control.completionSnapshot());
  await save(join(real.evidence, 'verification-results.json'), control.verificationResultSnapshot());
  await save(join(real.evidence, 'assets.json'), { productRevision, copies });
  await save(join(real.state, 'run.json'), { runId, status: state.status, rootResult: state.rootResult, rootSessionId: state.rootId || null, sessions: [...sessionIds], rootContinuations: state.rootContinuations,
    deadlineMs, agentOptions, configuredAgentModels: agentModels, thinkingLevels, piVersion: engine.version, model: runModel, configSha256, productRevision,
    learning:learningSummary,context,experienceDbMode,deployment:control.deploymentSnapshot(),jobRunner:toolImage?'container':'host',budget: profile.budget, admittedModelCalls: control.admitted, stopReason: control.stopReason ?? null, ...control.lifecycleSnapshot(), usageTotal,
    modelReliability: control.modelReliabilitySummary(state.status, control.stopReason ?? null), targetUnreachable: control.targetUnreachableSnapshot(),
    warnings: [...callbackSnapshot.warnings, ...outputWarnings], paths: real, timeline });
  return { code: state.status === 'completed' ? 0 : 1, status: state.status, runDir };

  /** Worker 與各 session extension 收集的錯誤；只有非空才寫入證據。 */
  async function exportEngineErrors(): Promise<void> {
    try {
      const engineErrors = (await within(engine.errors())).map(scrub);
      const extensionErrors: Array<{ sessionID: string; event: string; error: string }> = [];
      for (const id of sessionIds) {
        const found = await within(engine.extensionErrors(id)).catch(() => []);
        extensionErrors.push(...found.map(item => ({ sessionID: id, event: item.event, error: scrub(item.error) })));
      }
      if (engineErrors.length || extensionErrors.length) await save(join(real.evidence, 'engine-errors.json'), { engineErrors, extensionErrors });
    } catch (cause) { mark('engine_errors_unavailable', scrub(String(cause))); }
  }

  /** 控制面只收到固定代碼，拒絕與逾時的細節只在 gate 帳本：在全部 session 停下之後、引擎關閉之前取。失敗不阻擋收尾。 */
  async function exportGateLedgers(): Promise<void> {
    try { await save(join(real.evidence, 'gate-ledger.json'), mapLedgerDetails(await within(engine.gateLedgers()), scrub)); }
    catch (cause) { mark('gate_ledger_unavailable', scrub(String(cause))); }
  }
}

/** 引擎管理呼叫沒有自己的時限；收尾不能因 Worker 停住而永遠等下去。 */
async function within<T>(call: Promise<T>): Promise<T> {
  const cancel = new AbortController();
  call.catch(() => undefined);
  try {
    return await Promise.race([call, delay(CLEANUP_SDK_TIMEOUT_MS, undefined, { signal: cancel.signal }).then(() => { throw new Error('engine call timed out'); })]);
  } finally { cancel.abort(); }
}
