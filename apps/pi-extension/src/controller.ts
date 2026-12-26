/**
 * V15 §3.3 的 host foundation，接到 Pi 公開 extension 介面：它不做決定，只把事實轉給經認證的 loopback 控制面並照辦。
 * 任何傳輸失敗、格式錯誤或沉默都是拒絕。狀態以宿主 sessionID 為鍵（宿主須以自己的 sessionID 建立 Pi session），
 * 同一個控制器同時服務多個 session，因此工廠可被每個 session 呼叫一次。
 */
import type { ExtensionContext, ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createCompactionPort } from './compaction-port.js';
import { createContextFeed } from './context-feed.js';
import { createControlClient } from './control-client.js';
import { toolDescription } from './descriptions.js';
import { createIncomingPort } from './incoming.js';
import { createModelFlow } from './model-flow.js';
import { managedArguments, managedToolRule } from './schemas.js';
import { SessionStore } from './session-state.js';
import { skillToolDefinition } from './skill-tool.js';
import { subagentToolDefinition } from './subagent-tool.js';
import { createToolFlow, managedToolId } from './tool-flow.js';
import type { GateHookPort, HostCompactionPort, PiHostExtensionOptions, PiHostExtensionRuntime } from './types.js';

const MIN_TOKEN_LENGTH = 32;
/** `session_shutdown` 等觀測事件送達的上限：小於宿主 Worker 的收尾期限（3 秒），控制面不回應時不拖住收尾。 */
const SHUTDOWN_FLUSH_MS = 1_000;

const controlEndpoint = (options: PiHostExtensionOptions): URL => {
  const url = new URL(options.controlUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || typeof options.controlToken !== 'string' || options.controlToken.length < MIN_TOKEN_LENGTH ||
    !Array.isArray(options.tools)) throw new Error('invalid authenticated loopback control service');
  if (options.tools.some(name => !managedToolRule(name))) throw new Error('tool is not in the managed tool manifest');
  return url;
};

export function createCtfPiController(options: PiHostExtensionOptions) {
  const url = controlEndpoint(options);
  const contextEnabled = options.tools.includes('recon.note');
  const sessions = new SessionStore();
  const control = createControlClient({ controlUrl: url, controlToken: options.controlToken, ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}) });
  const feed = createContextFeed(control, sessions, contextEnabled);
  const tools = createToolFlow({ options, control, sessions, feed });
  const model = createModelFlow(control, sessions, options.sessionHooks);
  const gatePort: GateHookPort = { ...sessions.pendingFailures, ...model.port };
  const compactionPort: HostCompactionPort = { ...sessions.pendingFailures, ...createCompactionPort(control, sessions, contextEnabled) };
  const messagePort = createIncomingPort(control, sessions, feed);

  const sessionOf = (context: ExtensionContext) => context.sessionManager.getSessionId();
  const managedDefinitions: ToolDefinition[] = options.tools.map(name => {
    const id = managedToolId(name);
    return {
      name: id, label: id, description: toolDescription(name, options), parameters: managedToolRule(name)!.schema, prepareArguments: managedArguments(name),
      // 不設 constrainedSampling：provider 端的 strict 解碼會改變參數形狀，校驗一律由本套件負責。
      execute: (callID, params, signal, _onUpdate, context) => tools.executeManaged(sessionOf(context), name, callID, params, signal)
    };
  });
  const forget = (sessionID: string) => { model.forget(sessionID); sessions.drop(sessionID); };
  /** 宿主在 `session_shutdown` 返回後就可能結束行程：最後一批事件（中止的訊息事實、`session_error`、閒置）要先送到。 */
  const flushBeforeExit = async (sessionID: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, SHUTDOWN_FLUSH_MS); });
    try { await Promise.race([control.flush(sessionID), limit]); } finally { clearTimeout(timer); }
  };

  const extensionFactory: ExtensionFactory = (pi) => {
    for (const definition of managedDefinitions) pi.registerTool(definition);
    pi.registerTool(skillToolDefinition((callID, params, _signal, _onUpdate, context) => tools.executeSkill(sessionOf(context), callID, params)));

    // 子代理工具只在 coordinator session 註冊；宿主須在 `bindExtensions` 之前讓 `agentOf` 可用。
    let subagentRegistered = false;
    pi.on('session_start', (_event, context) => {
      if (subagentRegistered || !tools.isCoordinator(sessionOf(context))) return;
      subagentRegistered = true;
      pi.registerTool(subagentToolDefinition((callID, params, signal, _onUpdate, executeContext) => tools.executeSubagent(sessionOf(executeContext), callID, params, signal)));
    });
    pi.on('session_shutdown', async (event, context) => {
      if (event.reason === 'reload') return;
      const sessionID = sessionOf(context);
      forget(sessionID);
      await flushBeforeExit(sessionID);
    });

    pi.on('tool_call', (event, context) => tools.onToolCall(sessionOf(context), event));
    pi.on('tool_result', (event, context) => tools.onToolResult(sessionOf(context), event));
    pi.on('tool_execution_start', (event, context) => tools.onExecutionStart(sessionOf(context), event));
    pi.on('tool_execution_end', (event, context) => tools.onExecutionEnd(sessionOf(context), event));

    pi.on('context', async (event, context) => {
      const messages = await feed.onContext(sessionOf(context), context.sessionManager.getBranch(), event.messages);
      return messages ? { messages } : undefined;
    });
    pi.on('agent_start', (_event, context) => model.onAgentStart(sessionOf(context)));
    pi.on('message_start', (event, context) => model.onMessageStart(sessionOf(context), event.message));
    // 不回傳替換訊息：換掉物件會讓宿主無法把 entry 綁回這則訊息。
    pi.on('message_end', async (event, context) => { await model.onMessageEnd(sessionOf(context), event.message, context.model?.contextWindow); });
    pi.on('agent_settled', (event, context) => model.onSettled(sessionOf(context), event.aborted));
  };

  const runtime: PiHostExtensionRuntime = { extensionFactory, gatePort, messagePort, compactionPort };
  return { runtime, sessions, /** 契約測試用：觀測佇列送達後再檢查控制面收到的內容。 */ flush: control.flush };
}
export type CtfPiController = ReturnType<typeof createCtfPiController>;
