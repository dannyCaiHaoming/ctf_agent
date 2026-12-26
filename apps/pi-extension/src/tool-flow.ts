/**
 * 一次工具呼叫在 Pi 裡的生命週期：`tool_call` 審批並建立單次信任標記 → `execute` 同步消費 → `tool_result` 回報
 * 並附加 host 投影 → `tool_execution_end` 收尾。`prepareArguments` 拒絕的呼叫只會走到最後一步。
 */
import type { ImageContent } from '@earendil-works/pi-ai';
import type {
  AgentToolResult, ToolCallEvent, ToolCallEventResult, ToolExecutionEndEvent, ToolExecutionStartEvent, ToolResultEvent, ToolResultEventResult
} from '@earendil-works/pi-coding-agent';
import type { ContextFeed } from './context-feed.js';
import type { ControlClient } from './control-client.js';
import { syncText, type DecisionFacts } from './display.js';
import { canonicalJson, isPlainObject, nonEmpty, sha256, textOf, truncateUtf8, type JsonObject } from './facts.js';
import { callKey, type SessionState, type SessionStore, type TrustedCall } from './session-state.js';
import { renderSkill, resolveSkillFile, SKILL_TOOL_NAME, skillApproval, skillProcessView } from './skill-tool.js';
import { COORDINATOR_AGENT, dispatchSubagent, SUBAGENT_TOOL_NAME, type SubagentArguments } from './subagent-tool.js';
import type { PiHostExtensionOptions } from './types.js';

const PENDING_CALL_TTL_MS = 15 * 60_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_RPC_TIMEOUT_MS = 609_000;
const MAX_IMAGE_BYTES = 1024 * 1024;
/** 宿主回給控制面的子代理失敗原因上限（位元組）。 */
const FAILURE_TEXT_BYTES = 400;

export const managedToolId = (name: string) => `ctf_${name.replaceAll('.', '_')}`;

const digest = (input: unknown) => sha256(canonicalJson(input));

const imageContent = (attachment: unknown): ImageContent => {
  const invalid = () => new Error('denied: control reply');
  if (!isPlainObject(attachment)) throw invalid();
  const { url, mime, filename } = attachment;
  if (typeof url !== 'string' || (mime !== 'image/png' && mime !== 'image/jpeg') || (filename !== undefined && typeof filename !== 'string')) throw invalid();
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  const data = match?.[2];
  if (!match || match[1] !== mime || !data || data.length % 4 !== 0 || Buffer.byteLength(data, 'base64') > MAX_IMAGE_BYTES) throw invalid();
  return { type: 'image', data, mimeType: mime };
};
/** `workspace.view` 的圖片由宿主以 data URL 回傳；其他 URL（含檔案路徑）一律拒絕。 */
const viewContent = (result: unknown): AgentToolResult['content'] => {
  if (!isPlainObject(result) || typeof result.output !== 'string' || (result.attachments !== undefined && !Array.isArray(result.attachments))) throw new Error('denied: control reply');
  return [{ type: 'text', text: result.output }, ...(result.attachments ?? []).map(imageContent)];
};

/** 回報控制面的子代理失敗原因：已准入呼叫的錯誤原樣截斷；未准入的只收 `denied:` 固定文字（Pi 的驗證錯誤會回顯參數）。 */
const failureText = (text: string, admitted: boolean) =>
  admitted || text.startsWith('denied:') ? truncateUtf8(text, FAILURE_TEXT_BYTES).text : 'denied: subagent call not admitted';

export function createToolFlow(deps: { options: PiHostExtensionOptions; control: ControlClient; sessions: SessionStore; feed: ContextFeed }) {
  const { options, control, sessions, feed } = deps;
  const managed = new Set(options.tools.map(managedToolId));
  /** 本套件自己執行的工具，才需要單次信任標記。 */
  const executedHere = new Set([...managed, SUBAGENT_TOOL_NAME, SKILL_TOOL_NAME]);
  const messageIDOf = (sessionID: string) => options.sessionHooks.activeAssistantMessageID(sessionID);
  const isCoordinator = (sessionID: string) => options.sessionHooks.agentOf(sessionID) === COORDINATOR_AGENT;
  const keyOf = (sessionID: string, callID: string) => {
    const messageID = messageIDOf(sessionID);
    return nonEmpty(messageID) ? callKey(messageID, callID) : undefined;
  };

  const pruneExpired = (now: number) => {
    for (const state of sessions.values()) {
      for (const [key, call] of state.trusted) if (now - call.createdAt > Math.max(PENDING_CALL_TTL_MS, call.timeoutMs)) state.trusted.delete(key);
    }
  };
  const approvedTimeout = (approval: unknown): number => {
    const timeoutMs = isPlainObject(approval) && approval.rpcTimeoutMs !== undefined ? approval.rpcTimeoutMs : options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_RPC_TIMEOUT_MS) throw new Error('denied: control reply');
    return timeoutMs;
  };

  const approve = async (sessionID: string, event: ToolCallEvent): Promise<void> => {
    const { toolName, toolCallId } = event;
    const key = keyOf(sessionID, toolCallId);
    // 沒有宿主 assistant id 就無法綁定這次呼叫的身份（fail closed）。
    if (key === undefined) throw new Error('denied: missing trusted call');
    if (toolName === SUBAGENT_TOOL_NAME && !isCoordinator(sessionID)) throw new Error('denied: subagent is only available to the coordinator');
    const state = sessions.get(sessionID);
    pruneExpired(Date.now());
    if (state.trusted.has(key) || state.approving.has(key) || state.approved.has(key)) throw new Error('denied: duplicate call');
    state.approving.add(key);
    const epoch = state.epoch;
    try {
      const skill = toolName === SKILL_TOOL_NAME ? await resolveSkillFile(options.skillRoot, event.input as { name: string; file?: string }) : undefined;
      const { tool, args } = skill ? skillApproval(skill) : { tool: toolName, args: event.input as unknown };
      const approval = await control.call(sessionID, 'tool.before', { tool, callID: toolCallId, args });
      // Pi 之後以同一個物件呼叫 execute，就地改寫才會生效；prompt 保持原文。
      if (toolName === SUBAGENT_TOOL_NAME && isPlainObject(approval) && nonEmpty(approval.taskDescription)) (event.input as JsonObject).description = approval.taskDescription;
      const timeoutMs = managed.has(toolName) ? approvedTimeout(approval) : 0;
      if (state.closed || state.epoch !== epoch) throw new Error('denied: session stopped');
      if (executedHere.has(toolName)) {
        state.trusted.set(key, { tool: toolName, argsDigest: digest(event.input), timeoutMs, createdAt: Date.now(), ...(skill ? { path: skill.path } : {}) });
      }
      state.approved.set(key, { approvalTool: tool });
    } finally { state.approving.delete(key); }
  };

  const onToolCall = async (sessionID: string, event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
    try {
      await approve(sessionID, event);
      return undefined;
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : 'denied: control reply' };
    }
  };

  /** 第一個 await 之前同步消費：錯誤或斷線都不會讓同一呼叫重跑。 */
  const consume = (sessionID: string, callID: string, tool: string, params: unknown): { mark: TrustedCall; messageID: string } => {
    const messageID = messageIDOf(sessionID), state = sessions.peek(sessionID);
    const key = nonEmpty(messageID) ? callKey(messageID, callID) : undefined;
    const mark = key === undefined ? undefined : state?.trusted.get(key);
    if (key !== undefined) state?.trusted.delete(key);
    if (!nonEmpty(messageID) || !mark || mark.tool !== tool || mark.argsDigest !== digest(params)) throw new Error('denied: missing trusted call');
    return { mark, messageID };
  };

  const executeManaged = async (sessionID: string, name: string, callID: string, params: unknown, signal?: AbortSignal): Promise<AgentToolResult> => {
    const { mark, messageID } = consume(sessionID, callID, managedToolId(name), params);
    const result = await control.call(sessionID, 'tool.execute', { tool: name, args: params, callID, messageID }, { signal, timeoutMs: mark.timeoutMs });
    if (name === 'workspace.view') return { content: viewContent(result), details: undefined };
    return { content: [{ type: 'text', text: JSON.stringify(result) ?? 'null' }], details: undefined };
  };

  const executeSkill = async (sessionID: string, callID: string, params: unknown): Promise<AgentToolResult> => {
    const { mark } = consume(sessionID, callID, SKILL_TOOL_NAME, params);
    const target = await resolveSkillFile(options.skillRoot, params as { name: string; file?: string });
    // 審批與讀取之間路徑指向改變（symlink 置換）一律拒絕。
    if (target.path !== mark.path) throw new Error('denied: skill path');
    return { content: [{ type: 'text', text: await renderSkill(target) }], details: { name: target.name, file: target.file } };
  };

  const executeSubagent = async (sessionID: string, callID: string, params: unknown, signal?: AbortSignal): Promise<AgentToolResult> => {
    consume(sessionID, callID, SUBAGENT_TOOL_NAME, params);
    if (!isCoordinator(sessionID)) throw new Error('denied: subagent is only available to the coordinator');
    return dispatchSubagent(options.subagentPort, sessionID, callID, params as SubagentArguments, signal);
  };

  const failSubagent = (sessionID: string, state: SessionState, callID: string, error: string): Promise<void> => {
    if (state.failedSubagents.has(callID)) return Promise.resolve();
    state.failedSubagents.add(callID);
    return control.report(sessionID, 'task.event', { callID, state: 'error', error });
  };

  const onToolResult = async (sessionID: string, event: ToolResultEvent): Promise<ToolResultEventResult | undefined> => {
    const { toolName, toolCallId } = event;
    const state = sessions.get(sessionID);
    const key = keyOf(sessionID, toolCallId);
    const approved = key === undefined ? undefined : state.approved.get(key);
    if (key !== undefined) state.trusted.delete(key);
    if (event.isError) {
      if (toolName === SUBAGENT_TOOL_NAME) await failSubagent(sessionID, state, toolCallId, failureText(textOf(event.content), true));
      return undefined;
    }
    try {
      const details = event.details as unknown;
      const metadata = toolName === SUBAGENT_TOOL_NAME && isPlainObject(details) && nonEmpty(details.sessionID) ? { sessionID: details.sessionID } : {};
      const reply = await control.call(sessionID, 'tool.after', { tool: approved?.approvalTool ?? toolName, callID: toolCallId, metadata, output: textOf(event.content) });
      const extra: string[] = [];
      if (isPlainObject(reply) && isPlainObject(reply.syncDisplay)) extra.push(syncText(reply.syncDisplay as { decisionFacts?: DecisionFacts }));
      const context = await feed.append(sessionID, state, { placement: 'tool.execute.after', callID: toolCallId });
      if (context) extra.push(context);
      return extra.length ? { content: [...event.content, ...extra.map(text => ({ type: 'text' as const, text }))] } : undefined;
    } catch (error) {
      // Pi 會吞掉 tool_result handler 的例外並沿用原結果，所以必須自己改成錯誤結果（fail closed）。
      const text = error instanceof Error ? error.message : 'denied: control reply';
      if (toolName === SUBAGENT_TOOL_NAME) await failSubagent(sessionID, state, toolCallId, failureText(text, true));
      return { content: [{ type: 'text', text }], isError: true };
    }
  };

  const reportProcess = (sessionID: string, callID: string, tool: string, state: JsonObject): void => {
    const messageID = messageIDOf(sessionID);
    void control.report(sessionID, 'process.event', { part: { type: 'tool', sessionID, ...(nonEmpty(messageID) ? { messageID } : {}), callID, tool, state } });
  };

  const onExecutionStart = (sessionID: string, event: ToolExecutionStartEvent): void => {
    const state = sessions.get(sessionID);
    const open = state.openCalls.get(event.toolCallId);
    const view = event.toolName === SKILL_TOOL_NAME ? skillProcessView(options.skillRoot, event.args) : { tool: event.toolName, input: event.args as unknown };
    if (open) open.count += 1; else state.openCalls.set(event.toolCallId, { count: 1, view });
    reportProcess(sessionID, event.toolCallId, view.tool, { status: 'running', ...(view.input !== undefined ? { input: view.input } : {}) });
  };

  const onExecutionEnd = async (sessionID: string, event: ToolExecutionEndEvent): Promise<void> => {
    const { toolCallId, toolName, isError } = event;
    const state = sessions.get(sessionID);
    const open = state.openCalls.get(toolCallId);
    const duplicate = (open?.count ?? 0) > 1;
    if (open && duplicate) open.count -= 1; else state.openCalls.delete(toolCallId);
    const view = open?.view ?? { tool: toolName, input: undefined };
    const output = textOf(isPlainObject(event.result) ? event.result.content : undefined);
    const input = view.input !== undefined ? { input: view.input } : {};
    // 受管工具的輸出不送進過程記錄（宿主自己有執行結果）。
    reportProcess(sessionID, toolCallId, view.tool, isError ? { status: 'error', ...input, error: output || 'tool error' }
      : { status: 'completed', ...input, ...(view.tool.startsWith('ctf_') ? {} : { output }) });
    // 重複呼叫的拒絕不能清掉原呼叫的狀態。
    if (duplicate) return;
    const key = keyOf(sessionID, toolCallId);
    const admitted = key !== undefined && state.approved.has(key);
    if (key !== undefined) { state.approved.delete(key); state.trusted.delete(key); }
    // 子代理呼叫沒有成功（含 `prepareArguments` 拒絕、審批拒絕、中止）要讓控制面的派工結束，不懸掛。
    if (isError && toolName === SUBAGENT_TOOL_NAME) await failSubagent(sessionID, state, toolCallId, failureText(output, admitted));
  };

  return { onToolCall, onToolResult, onExecutionStart, onExecutionEnd, executeManaged, executeSkill, executeSubagent, isCoordinator };
}
export type ToolFlow = ReturnType<typeof createToolFlow>;
