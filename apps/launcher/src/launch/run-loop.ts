// 啟動訊息之後的主迴圈與停止路徑。最後的 run.end 記錄與執行快照留在本檔末尾：
// 它們必須緊接 finally 同步執行，中間不可出現其他 await。
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMessageID, type EngineClient } from '@ctf/pi-bridge';
import { CLEANUP_SDK_TIMEOUT_MS, type ControlService } from '../control-service.js';
import { MAX_TIMER_MS } from '../model-reliability.js';
import { classifyRootResult, canSettleRoot } from '../root-result.js';
import type { ProgressLedger } from '../progress-ledger.js';
import type { ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import { COORDINATOR } from './config.js';
import { ROOT_CONTINUATION_MESSAGE, ROOT_EMPTY_CONTINUATION_MESSAGE, START_MESSAGE, rootContinuationTrigger, statusForStopReason } from './root-turn.js';
import type { LaunchOptions } from './cli.js';
import type { EngineEvents } from './engine-events.js';
import type { PreparedLaunch } from './prepare.js';
import type { RunState } from './run-state.js';

export async function runLoop(input: { state: RunState; options: LaunchOptions; profile: ReleaseProfile; control: ControlService; client: EngineClient;
  progress: ProgressLedger; real: PreparedLaunch['real']; agentModels: PreparedLaunch['agentModels']; events: EngineEvents; deadlineAt: number }): Promise<void> {
  const { state, options, profile, control, client, progress, real, agentModels, events, deadlineAt } = input;
  const { t0, sessionIds, mark, scrub, observeRoot, fail, save, learningFailure } = state;
  let eagerLearningFailed=false;
  // Main-flow SDK calls and waits follow loopController: an external cancel or the deadline interrupts any blocked call,
  // which then goes through the graceful stop below. Cleanup/export calls use their own bounded timeouts instead.
  const loopController = new AbortController();
  const signal = loopController.signal;
  const abortLoop = () => { if (!signal.aborted) loopController.abort(); };
  // 一則根訊息一個固定 id：受理之後的寫入失敗由引擎事件以同一 id 回報（不把受理當成已寫入）。
  const sendRoot = async (text: string) => {
    const messageID = createMessageID();
    events.sent(messageID);
    await client.session.promptAsync({ sessionID: state.rootId, agent: COORDINATOR, messageID, parts: [{ type: 'text', text }] }, { throwOnError: true, signal });
  };
  options.signal?.addEventListener('abort', abortLoop, { once: true });
  if (options.signal?.aborted) abortLoop();
  const deadlineDelay = deadlineAt - Date.now();
  // The timer follows the monotonic clock and may fire about 1 ms before the wall clock reaches deadlineAt. The flag, set before the abort,
  // keeps such an interrupted call on the deadline path instead of being read as a local error.
  let deadlineFired = false;
  const deadlineTimer = deadlineDelay <= MAX_TIMER_MS ? setTimeout(() => { deadlineFired = true; abortLoop(); }, Math.max(0, deadlineDelay)) : undefined;
  deadlineTimer?.unref?.();
  // Locked reason first, then user_cancelled -> deadline; budget and model reliability are checked in the loop in that order.
  const runStopReason = (): string | undefined => control.stopReason ?? (options.signal?.aborted ? 'user_cancelled' : deadlineFired || Date.now() >= deadlineAt ? 'deadline' : undefined);
  const stopFor = async (reason: string) => {
    state.status = statusForStopReason(reason);
    mark(reason === 'deadline' ? 'deadline' : reason === 'budget' ? 'budget_stop' : reason);
    if (!state.frozenRootResult) {
      // checkBudget may already have started aborting sessions. Only a prior observation is trustworthy then.
      if (!control.stopReason) {
        try { state.rootResult = observeRoot((await client.session.messages({ sessionID: state.rootId }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data ?? []); state.rootResult.observedAt = Date.now(); }
        catch { state.rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' }; }
      } else if (state.rootResult.observedAt === null) state.rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' };
      state.frozenRootResult = true;
    }
    await control.stopAll(reason); // marks every session first, then aborts them all
    state.status = statusForStopReason(control.stopReason ?? reason);
    await delay(500);
  };
  // V4 §2.5: one reliability decision for both checkpoints. Child failures within the allowance are isolated (child stopped, run
  // continues) and checking goes on; only a root failure, a failure beyond the allowance or an earlier lock returns a run stop reason.
  // V6.1 §1.2: set when a poll isolated a child, so the main loop restarts its root-idle count from scratch.
  let isolatedChild = false;
  const pollReliability = async (statuses: Parameters<typeof control.checkModelReliabilityDetailed>[0], now = Date.now()): Promise<string | undefined> => {
    while (true) {
      const hit = control.checkModelReliabilityDetailed(statuses, now, state.rootId ? { rootSessionId: state.rootId } : {});
      if (!hit) return undefined;
      if (hit.action === 'stop_run') return hit.reason;
      mark('child_reliability_isolated', { sessionID: hit.sessionID, reason: hit.reason, admitNo: hit.admitNo });
      isolatedChild = true;
      await control.isolateChildReliabilityStop(hit.sessionID, hit.reason, signal);
    }
  };
  try {
    const agents = (await client.app.agents({}, { throwOnError: true, signal })).data ?? [];
    const skills = (await client.app.skills({}, { throwOnError: true, signal })).data ?? [];
    // Configured intent (configuredAgentModels) and engine-listed agents[].model stay separate; agents are kept as returned.
    mark('inventory', { agents: agents.map(a => ({ name: a.name, mode: a.mode, ...(a.model ? { model: a.model } : {}) })), skills: skills.map(s => ({ name: s.name, location: s.location })),
      configuredAgentModels: agentModels });
    await writeFile(join(real.evidence, 'inventory.json'), scrub(JSON.stringify({ agents, skills, configuredAgentModels: agentModels }, null, 2)), { flag: 'wx' });
    const session = await client.session.create({ title: 'CTF Agent run', agent: COORDINATOR }, { throwOnError: true, signal });
    state.rootId = session.data!.id; sessionIds.add(state.rootId);
    client.track(state.rootId); // session.status also checks the root inbox, so queued input is never settled as an idle root
    control.bindRoot(state.rootId); // bound as coordinator before the first message, hence before the first model request
    mark('root_bound', { rootId: state.rootId });
    await sendRoot(START_MESSAGE);
    mark('start_message_sent', { rootId: state.rootId });
    await options.onStarted?.({ client, rootId: state.rootId });
    let idleSeen = 0;
    let idleSource = '';
    while (true) {
      if (events.failure && !runStopReason()) throw new Error(events.failure);
      if (!runStopReason()) await control.checkBudget(signal);
      if(!eagerLearningFailed&&control.completionSnapshot().some(r=>r.solved)) {
        try{await control.learningInputs(true);}
        catch(cause){eagerLearningFailed=true;learningFailure('settled_input',cause);}
      }
      let reason = runStopReason();
      let statuses: Awaited<ReturnType<typeof client.session.status>>['data'];
      if (!reason) {
        statuses = (await client.session.status({}, { throwOnError: true, signal })).data;
        if (!statuses) throw new Error('session status unavailable');
        isolatedChild = false;
        reason = runStopReason() ?? await pollReliability(statuses);
        // An idle count from before the isolation must not settle the run one round later (V6.1 §1.2 item 3).
        if (isolatedChild) { idleSeen = 0; idleSource = ''; }
      }
      if (reason) { await stopFor(reason); break; }
      const current = statuses![state.rootId];
      if (!current || current.type === 'idle') {
        const messages = (await client.session.messages({ sessionID: state.rootId }, { throwOnError: true, signal })).data ?? [];
        state.rootResult = observeRoot(messages);
        if (state.rootResult.hasError) {
          // A provider failure of the root request is attributed by the reliability tracker before the generic error path.
          control.observeModelMessages(state.rootId, messages);
          const reliability = await pollReliability(statuses!);
          if (reliability) { await stopFor(reliability); break; }
          throw new Error('root assistant error');
        }
        const continuation = rootContinuationTrigger(state.rootResult, messages, profile.budget.maxRootContinuations);
        if (continuation && state.rootResult.assistantMessageID && !control.hasOutstandingWork()) {
          // Truncated by the per-turn output cap: continue instead of settling, unless budget or deadline already ended the run.
          idleSeen = 0; idleSource = '';
          if (state.rootResult.assistantMessageID !== state.lastContinuedAssistant) {
            await control.checkBudget(signal);
            if (runStopReason()) continue;
            state.lastContinuedAssistant = state.rootResult.assistantMessageID;
            state.rootContinuations++;
            const at = Date.now();
            progress.append({ seq: control.audit.at(-1)?.seq ?? 0, t: at - t0, at, sessionID: state.rootId, op: 'root.continuation', allow: true,
              detail: { sequence: state.rootContinuations, assistantMessageID: state.lastContinuedAssistant, ...(profile.budget.maxRootContinuations !== undefined ? { trigger: continuation } : {}) } });
            await sendRoot(continuation === 'length' ? ROOT_CONTINUATION_MESSAGE : ROOT_EMPTY_CONTINUATION_MESSAGE);
          }
          await delay(500, undefined, { signal });
          continue;
        }
        const source = JSON.stringify(state.rootResult);
        idleSeen = canSettleRoot(state.rootResult) && !control.hasOutstandingWork() ? (source === idleSource ? idleSeen + 1 : 1) : 0;
        idleSource = source;
        state.rootResult.observedAt = Date.now();
        if (idleSeen >= 2) {
          // V21: two stable idles end the round, not the run. Budget, deadline and stop reason are rechecked right before the host evaluates the
          // round, so no round is recorded for a prompt that a stop reason has already pre-empted.
          await control.checkBudget(signal);
          if (runStopReason()) continue;
          const round = control.hostRoundEnd();
          if (round.action === 'open_round') {
            idleSeen = 0; idleSource = '';
            mark('host_round', { mode: round.mode, assistantMessageID: state.rootResult.assistantMessageID });
            await sendRoot(round.text);
            await delay(500, undefined, { signal });
            continue;
          }
          control.recordStopReadiness();
          control.recordRunEnd(round.endReason);
          state.rootResult.observedAt = Date.now(); state.frozenRootResult = true; mark('root_idle', { rootResult: state.rootResult, endReason: round.endReason }); await control.stopAll('completed'); break;
        }
      } else idleSeen = 0;
      await delay(500, undefined, { signal });
    }
  } catch (cause) {
    // An interrupted call after cancel/deadline is the graceful stop path, not a local error.
    const interrupted = signal.aborted ? runStopReason() : undefined;
    if (interrupted && (!control.stopReason || control.stopReason === interrupted)) await stopFor(interrupted);
    else {
      fail('error', cause);
      if (!state.frozenRootResult) {
        try { state.rootResult = observeRoot((await client.session.messages({ sessionID: state.rootId }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data ?? []); }
        catch { state.rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' }; }
        state.rootResult.observedAt = Date.now(); state.frozenRootResult = true;
      }
      await control.stopAll('error');
    }
  } finally {
    options.signal?.removeEventListener('abort', abortLoop);
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
  // V21: every path leaves the loop here (stop reasons, error, or a round-based end that already recorded its own reason); the first record wins,
  // so exactly one `run.end` exists and its reason equals the final stop reason on the non-round paths. Before progress.finalize reads the audit.
  control.recordRunEnd(control.stopReason ?? 'error');
  await save(join(real.evidence, 'task-executions.json'), control.executionSnapshot());
}
