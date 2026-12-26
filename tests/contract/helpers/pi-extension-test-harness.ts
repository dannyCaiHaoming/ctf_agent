/**
 * WP-3 契約測試用的兩層 harness，全部離線：
 * 1. 假 `ExtensionAPI`：逐一驅動 extension 註冊的 hooks 與工具，可精確控制事件順序與欄位。
 * 2. 真實 Pi `AgentSession` + WP-4A `ProviderGate`／`HostCompaction` + 腳本化 transport：確認實際引擎如何呼叫 hooks。
 * 控制面是 127.0.0.1 上的假服務（extension 用 `node:http`，不能用 fetch stub 取代）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import {
  createAssistantMessageEventStream, type AssistantMessage, type SimpleStreamOptions, type ToolCall, type TranscriptContext, type Usage
} from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionContext, type ToolDefinition
} from '@earendil-works/pi-coding-agent';
import {
  createSessionModelRuntime, HostCompaction, SessionIdentityMap, translatePiConfig, type ModelTransport
} from '@ctf/pi-bridge';
import { effectiveModelReliability, ModelReliabilityTracker, parseModelEvent } from '../../../apps/launcher/src/model-reliability.js';
import { createCtfPiController } from '../../../apps/pi-extension/src/index.js';
import type { PiHostExtensionOptions, SubagentDispatchRequest } from '../../../apps/pi-extension/src/types.js';
import type { useTempCleanup } from './temp-cleanup.js';

type Temp = ReturnType<typeof useTempCleanup>;
type JsonObject = Record<string, unknown>;

export const CONTROL_TOKEN = 'synthetic-control-token-'.padEnd(40, 'x');

// -- 假控制面 -----------------------------------------------------------------------------------------------------

export interface ControlCall { sessionID: string; operation: string; input: any; headers: IncomingHttpHeaders }
export class RawReply { constructor(readonly status: number, readonly body: string) {} }
/** 控制面拒絕（`{ error }`，HTTP 403）。 */
export const denied = (error: string, status = 403) => new RawReply(status, JSON.stringify({ error }));
/** 回傳 `undefined` 時沿用預設回覆；`RawReply` 原樣寫出；拋錯時切斷連線（傳輸失敗）。 */
export type ControlHandler = (call: ControlCall) => unknown;

export async function startMockControl(temp: Temp, handler: ControlHandler = () => undefined) {
  const calls: ControlCall[] = [];
  let admitNo = 0;
  let current = handler;
  const fallback = (call: ControlCall): unknown => {
    switch (call.operation) {
      case 'model.call': return { maxOutputTokens: 1_000, admitNo: ++admitNo };
      case 'tool.before': return { allowed: true };
      case 'context.prepare': return null;
      default: return {};
    }
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      expect(req.method).toBe('POST');
      const call = { ...JSON.parse(Buffer.concat(chunks).toString('utf8')) as Omit<ControlCall, 'headers'>, headers: req.headers };
      calls.push(call);
      void Promise.resolve().then(() => current(call)).then(reply => {
        const value = reply === undefined ? fallback(call) : reply;
        if (value instanceof RawReply) { res.writeHead(value.status, { 'content-type': 'application/json' }); res.end(value.body); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: value }));
      }).catch(() => res.destroy());
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return {
    url, calls,
    ops: (operation?: string) => calls.filter(call => operation === undefined || call.operation === operation),
    inputs: (operation: string) => calls.filter(call => call.operation === operation).map(call => call.input),
    /** `model.event`（或其他觀測操作）中指定 kind 的 payload。 */
    events: (kind: string) => calls.filter(call => call.operation === 'model.event' && call.input.kind === kind).map(call => call.input),
    respond: (next: ControlHandler) => { current = next; }
  };
}
export type MockControl = Awaited<ReturnType<typeof startMockControl>>;

/**
 * 假控制面背後接真實 `ModelReliabilityTracker`，對應方式照控制服務：`model.call` 開一筆紀錄、`model.event` 進 tracker、
 * 工具審批與執行結束該模型回合。`inner` 回傳拒絕（`RawReply`）時原樣回覆、不入帳。
 */
export function createTrackedControl(inner: ControlHandler = () => undefined) {
  const tracker = new ModelReliabilityTracker(effectiveModelReliability({ maxProviderRetries: 0 }));
  let admitNo = 0;
  const handler: ControlHandler = async call => {
    const reply = await inner(call);
    if (reply instanceof RawReply) return reply;
    if (call.operation === 'model.call') {
      admitNo += 1;
      tracker.start({ admitNo, sessionID: call.sessionID, role: 'coordinator', provider: call.input.provider, model: call.input.model,
        userMessageID: call.input.messageID, requestKind: call.input.requestKind }, Date.now());
      return { admitNo, maxOutputTokens: 1_000 };
    }
    if (call.operation === 'tool.before' || call.operation === 'tool.execute') tracker.toolStarted(call.sessionID, Date.now());
    if (call.operation === 'model.event') {
      const event = parseModelEvent(call.input);
      if (event) tracker.event(call.sessionID, event, Date.now());
    }
    return reply;
  };
  return { tracker, handler };
}

// -- 宿主替身 -----------------------------------------------------------------------------------------------------

export function createHostHooks() {
  const agents = new Map<string, string>();
  const assistant = new Map<string, string>();
  return {
    agents, assistant,
    hooks: { agentOf: (sessionID: string) => agents.get(sessionID), activeAssistantMessageID: (sessionID: string) => assistant.get(sessionID) }
  };
}

export function createDispatchPort() {
  const requests: SubagentDispatchRequest[] = [];
  const dispatch = vi.fn(async (request: SubagentDispatchRequest) => { requests.push(request); return { sessionID: request.sessionID ?? `ses_child_${requests.length}` }; });
  return { requests, port: { dispatch } };
}

/** 兩個合成 skill：`alpha` 有兩個參考檔與一個非參考檔；`beta` 沒有參考檔。 */
export function writeSkillFixture(root: string): string {
  const skillRoot = join(root, 'skills');
  mkdirSync(join(skillRoot, 'alpha', 'references'), { recursive: true });
  mkdirSync(join(skillRoot, 'beta'), { recursive: true });
  writeFileSync(join(skillRoot, 'alpha', 'SKILL.md'), '# alpha\nsynthetic skill body\n');
  writeFileSync(join(skillRoot, 'alpha', 'references', 'first.md'), 'synthetic reference one\n');
  writeFileSync(join(skillRoot, 'alpha', 'references', 'second.md'), 'synthetic reference two\n');
  writeFileSync(join(skillRoot, 'alpha', 'notes.txt'), 'not a reference\n');
  writeFileSync(join(skillRoot, 'beta', 'SKILL.md'), '# beta\n');
  return skillRoot;
}

export interface ExtensionHarnessOptions extends Partial<PiHostExtensionOptions> {
  handler?: ControlHandler;
}

async function createController(temp: Temp, options: ExtensionHarnessOptions) {
  const { handler, ...overrides } = options;
  const control = await startMockControl(temp, handler);
  const host = createHostHooks();
  const dispatch = createDispatchPort();
  const skillRoot = overrides.skillRoot ?? writeSkillFixture(temp.tempDir('pi-ext-skills-'));
  const controller = createCtfPiController({
    controlUrl: control.url, controlToken: CONTROL_TOKEN, tools: ['recon.note'], subagentPort: dispatch.port, sessionHooks: host.hooks, ...overrides, skillRoot
  });
  return { control, host, dispatch, controller, skillRoot };
}

// -- 假 ExtensionAPI ----------------------------------------------------------------------------------------------

type Handler = (event: any, context: ExtensionContext) => unknown;
export function createFakePi() {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Handler[]>();
  const api = {
    registerTool: (definition: ToolDefinition) => { tools.set(definition.name, definition); },
    on: (type: string, handler: Handler) => { handlers.set(type, [...handlers.get(type) ?? [], handler]); }
  } as unknown as ExtensionAPI;
  const emit = async (type: string, event: JsonObject, context: ExtensionContext): Promise<any> => {
    let result: unknown;
    for (const handler of handlers.get(type) ?? []) result = await handler({ type, ...event }, context) ?? result;
    return result;
  };
  return { api, tools, handlers, emit };
}

export const fakeContext = (sessionID: string, extra: { branch?: unknown[]; contextWindow?: number } = {}): ExtensionContext => ({
  sessionManager: { getSessionId: () => sessionID, getBranch: () => extra.branch ?? [] },
  model: { contextWindow: extra.contextWindow ?? 100_000 }
}) as unknown as ExtensionContext;

/** `ToolDefinition.execute` 的 context 型別比事件 hook 的多出工具存取；本套件只讀 session 身份。 */
const toolContext = (sessionID: string) => fakeContext(sessionID) as unknown as Parameters<ToolDefinition['execute']>[4];

export type ToolOutcome = { isError: boolean; content: any[]; details: any; text: string; input: any };
const textOfContent = (content: any[]) => content.filter(part => part.type === 'text').map(part => part.text).join('\n');

export async function createExtensionHarness(temp: Temp, options: ExtensionHarnessOptions = {}) {
  const base = await createController(temp, options);
  const pi = createFakePi();
  await base.controller.runtime.extensionFactory(pi.api);
  const flush = (sessionID: string) => base.controller.flush(sessionID);

  return {
    ...base, pi, flush,
    gate: base.controller.runtime.gatePort,
    messages: base.controller.runtime.messagePort,
    compaction: base.controller.runtime.compactionPort,
    state: (sessionID: string) => base.controller.sessions.get(sessionID),
    /** 宿主建立 session：先登記角色，再觸發 `session_start`（與 `bindExtensions` 的順序相同）。 */
    async start(sessionID: string, agent: string) {
      base.host.agents.set(sessionID, agent);
      await pi.emit('session_start', { reason: 'startup' }, fakeContext(sessionID));
    },
    /** 宿主在 `message_start` 之後登記的 assistant id。 */
    assistant(sessionID: string, messageID: string) { base.host.assistant.set(sessionID, messageID); },
    emit: (type: string, sessionID: string, event: JsonObject = {}, extra: Parameters<typeof fakeContext>[1] = {}) => pi.emit(type, event, fakeContext(sessionID, extra)),
    async approve(sessionID: string, toolName: string, toolCallId: string, input: JsonObject) {
      return pi.emit('tool_call', { toolName, toolCallId, input }, fakeContext(sessionID));
    },
    execute(sessionID: string, toolName: string, toolCallId: string, params: unknown, signal?: AbortSignal) {
      const tool = pi.tools.get(toolName);
      if (!tool) throw new Error(`tool ${toolName} is not registered`);
      return tool.execute(toolCallId, params, signal, undefined, toolContext(sessionID));
    },
    /** 依 Pi agent loop 的順序跑一次受本套件管理的呼叫：start → prepare → tool_call → execute → tool_result → end。 */
    async callTool(sessionID: string, toolName: string, toolCallId: string, args: unknown): Promise<ToolOutcome> {
      const context = fakeContext(sessionID);
      await pi.emit('tool_execution_start', { toolCallId, toolName, args }, context);
      let input: any = args;
      const end = async (content: any[], isError: boolean, details: unknown): Promise<ToolOutcome> => {
        await pi.emit('tool_execution_end', { toolCallId, toolName, result: { content, details }, isError }, context);
        return { isError, content, details, text: textOfContent(content), input };
      };
      const failed = (error: unknown) => end([{ type: 'text', text: (error as Error).message }], true, {});
      const tool = pi.tools.get(toolName);
      if (!tool) return failed(new Error(`Tool ${toolName} not found`));
      try { input = tool.prepareArguments ? tool.prepareArguments(args) : args; } catch (error) { return failed(error); }
      const verdict = await pi.emit('tool_call', { toolName, toolCallId, input }, context);
      if (verdict?.block) return failed(new Error(verdict.reason));
      let result: any, isError = false;
      try { result = await tool.execute(toolCallId, input, undefined, undefined, toolContext(sessionID)); }
      catch (error) { result = { content: [{ type: 'text', text: (error as Error).message }], details: {} }; isError = true; }
      const override = await pi.emit('tool_result', { toolName, toolCallId, input, content: result.content, details: result.details, isError }, context);
      return end(override?.content ?? result.content, override?.isError ?? isError, result.details);
    }
  };
}
export type ExtensionHarness = Awaited<ReturnType<typeof createExtensionHarness>>;

// -- 真實 AgentSession --------------------------------------------------------------------------------------------

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
export type Reply = Partial<Pick<AssistantMessage, 'content' | 'stopReason' | 'errorMessage' | 'usage'>>;
export const textReply = (text: string): Reply => ({ content: [{ type: 'text', text }] });
export const toolCallReply = (...calls: Array<Pick<ToolCall, 'id' | 'name' | 'arguments'>>): Reply => ({
  content: calls.map(call => ({ type: 'toolCall' as const, ...call })), stopReason: 'toolUse'
});
export const requestText = (context: TranscriptContext) => JSON.stringify(context.messages);
/** 摘要請求以 Pi 摘要用的系統提示辨認。 */
export const isSummaryRequest = (context: TranscriptContext) => JSON.stringify(context).includes('context summarization assistant');

export interface SessionHarnessOptions extends ExtensionHarnessOptions {
  sessionID?: string;
  agent?: string;
  /** 啟用的工具名稱（`createAgentSession({ tools })`）。 */
  activeTools?: string[];
  reply?: (context: TranscriptContext, n: number) => Reply;
  retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
  keepRecentTokens?: number;
}

/**
 * 依 WP-4B 預定的接法組一個真實 session：ProviderGate 用本套件的 gate port，宿主壓縮用 compaction port，訊息先過
 * `prepareForDelivery` 與 message port 才寫入引擎，assistant id 在 `message_start` 之後由宿主登記。
 */
export async function createSessionHarness(temp: Temp, options: SessionHarnessOptions = {}) {
  const { sessionID = 'ses_host', agent = 'coordinator', activeTools, reply = () => textReply('done'), retry, keepRecentTokens = 10, ...rest } = options;
  const base = await createController(temp, rest);
  const root = temp.tempDir('pi-ext-session-'), cwd = join(root, 'cwd'), agentDir = join(root, 'agent');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const calls: Array<{ context: TranscriptContext; options: SimpleStreamOptions }> = [];
  const transport: ModelTransport = (model, context, streamOptions) => {
    calls.push({ context, options: streamOptions });
    const message: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, stopReason: 'stop',
      content: [{ type: 'text', text: 'done' }], usage: { ...zeroUsage(), input: 100, output: 20, reasoning: 5, totalTokens: 120 }, timestamp: Date.now(),
      ...reply(context, calls.length) };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      if (message.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message });
      else {
        for (const [contentIndex, part] of message.content.entries()) {
          if (part.type === 'text') stream.push({ type: 'text_delta', contentIndex, delta: part.text, partial: message });
        }
        stream.push({ type: 'done', reason: message.stopReason === 'toolUse' || message.stopReason === 'length' ? message.stopReason : 'stop', message });
      }
      stream.end();
    });
    return stream;
  };
  const loaded = translatePiConfig({
    model: 'alpha/alpha-chat',
    providers: { alpha: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '$MOCK_KEY',
      models: { 'alpha-chat': { reasoning: true, contextWindow: 200_000, maxTokens: 4_000 } } } }
  }, { MOCK_KEY: 'synthetic-loopback-key' });
  for (const [name, value] of Object.entries(loaded.environment)) vi.stubEnv(name, value);
  const identity = new SessionIdentityMap();
  const settings = { reserveTokens: 1_000, keepRecentTokens };
  const { gatePort, compactionPort, messagePort, extensionFactory } = base.controller.runtime;
  const { runtime, gate } = await createSessionModelRuntime({ sessionID, providers: loaded.providers, port: gatePort, identity, transport });
  const compaction = new HostCompaction({ sessionID, gate, port: compactionPort, settings });
  const sessionManager = SessionManager.inMemory(cwd, { id: sessionID });
  const settingsManager = SettingsManager.inMemory({ retry: { ...(retry ?? { enabled: false }), provider: { maxRetries: 0 } },
    compaction: { enabled: false, ...settings }, cacheWarming: 'off' });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true,
    noPromptTemplates: true, noThemes: true, noSkills: true, disabledBuiltinExtensions: ['codemode', 'mcp', 'tool-search'],
    systemPrompt: 'Test role.', appendSystemPrompt: [], extensionFactories: [gate.extension, compaction.extension, extensionFactory] });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const model = runtime.getModel('alpha', 'alpha-chat');
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, settingsManager, sessionManager, resourceLoader,
    ...(activeTools ? { tools: activeTools } : {}) });
  base.host.agents.set(sessionID, agent);
  let assistantNo = 0;
  session.subscribe(event => {
    if (event.type === 'message_start' && event.message.role === 'assistant') base.host.assistant.set(sessionID, `msg_assistant${++assistantNo}`);
  });
  await session.bindExtensions({});
  temp.register(() => session.dispose());
  let userNo = 0;
  return {
    ...base, session, sessionID, sessionManager, gate, calls, compaction,
    flush: () => base.controller.flush(sessionID),
    /** 一則使用者訊息：先經訊息 port，接受後才寫入引擎。 */
    async send(text: string) {
      await compaction.prepareForDelivery(session);
      const accepted = await messagePort.onIncomingMessage(sessionID, { agent, messageID: `msg_user${++userNo}`, parts: [{ type: 'text', text }], synthetic: false });
      await session.sendUserMessage([text, ...accepted.suffix].join('\n\n'));
      return accepted;
    },
    toolResults: () => sessionManager.getEntries().flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []),
    lastAssistant: () => sessionManager.getEntries().flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []).at(-1)
  };
}
export type SessionHarness = Awaited<ReturnType<typeof createSessionHarness>>;

/**
 * Renders one hand-back fact through the real Pi extension paths: the completion notice suffix from the message port and
 * the synchronous tool_result content appended after `tool.after`. Used by the decisionLine rendering tests.
 */
export async function renderHandBack(temp: Temp, fact: Record<string, unknown>, decisionFacts: unknown) {
  const h = await createExtensionHarness(temp, {
    handler: call => {
      if (call.operation === 'chat.message') return { completionDisplays: [{ ref: 'ref', ...fact, decisionFacts }] };
      if (call.operation === 'tool.after') return { syncDisplay: { callID: 'call', ...fact, decisionFacts } };
      return undefined;
    }
  });
  await h.start('root', 'coordinator');
  h.assistant('root', 'msg_a1');
  const accepted = await h.messages.onIncomingMessage('root', { agent: 'coordinator', messageID: 'notice', parts: [{ type: 'text', text: '' }], synthetic: true });
  const prompt = accepted.suffix[0] ?? '';
  const after = await h.emit('tool_result', 'root', { toolName: 'task', toolCallId: 'call', input: {}, content: [{ type: 'text', text: 'native' }], details: {}, isError: false });
  const text = (after?.content ?? []).filter((part: { type: string; text?: string }) => part.type === 'text').map((part: { text: string }) => part.text).join('\n');
  return { prompt, after: text };
}
