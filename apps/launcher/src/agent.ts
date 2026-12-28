/**
 * 一個 Pi 會話：建立、送訊息、把工具與壓縮事件寫進紀錄。
 * 工具迴圈、重試與上下文壓縮都用 Pi 內建的；這裡只接線，不另建迴圈。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentToolResult, type ExtensionFactory, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Check, Errors } from 'typebox/value';
import { createModelRuntime, type ModelGateway } from './model-stream.js';
import { parseModelRef } from './pi-config.js';
import { refusalText, type Tool, type ToolOutcome } from './tools.js';

/** 工具結果回給模型前的上限；完整原文仍在紀錄裡。 */
const MAX_RESULT_BYTES = 262_144;
/** 上下文剩四分之一時壓縮，保留最近約 15000 tokens。 */
const COMPACTION = { reserveRatio: 0.25, keepRecentTokens: 15_000 };

export interface AgentOptions {
  gateway: ModelGateway; session: string; role: 'solver' | 'verifier'; challenge: string;
  /** 會話私有的執行目錄；不含任何題目檔案。 */
  directory: string; model: string; systemPrompt: string; tools: Tool[]; maxRetries: number;
  /** 壓縮完成後要重新放回上下文的內容。 */
  afterCompaction?: () => { text: string; items: string[] } | undefined;
  /** 每回合結束時可附加一則提醒。 */
  reminder?: () => string | undefined;
  onFatal(error: Error): void;
}
/** 一次 `ask` 的結束事實。 */
export interface Reply { text: string; finishReason: string; toolCalls: number; error?: string }
export interface Agent {
  /** 送一則訊息並等 Pi 跑完所有工具回合與重試。 */
  ask(text: string, purpose: string): Promise<Reply>;
  abort(): Promise<void>;
  close(): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 請求主體中工具結果的 call id（三種 API 各有寫法）。 */
function deliveredCalls(message: unknown): string[] {
  if (!isObject(message)) return [];
  if (message.role === 'tool') return [String(message.tool_call_id)];
  if (message.type === 'function_call_output') return [String(message.call_id)];
  return Array.isArray(message.content) ? message.content.flatMap(part => isObject(part) && part.type === 'tool_result' ? [String(part.tool_use_id)] : []) : [];
}
/** 訊息內所有文字；用來確認某段注入真的在請求裡。 */
const textOf = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('\n') : isObject(value) ? textOf(value.content ?? value.text ?? '') : '';

function limitText(text: string): string {
  const bytes = Buffer.from(text);
  return bytes.length <= MAX_RESULT_BYTES ? text : `${new TextDecoder().decode(bytes.subarray(0, MAX_RESULT_BYTES))}\n[truncated: ${bytes.length - MAX_RESULT_BYTES} of ${bytes.length} bytes omitted]`;
}

export async function openAgent(options: AgentOptions): Promise<Agent> {
  const { gateway, session: id, role, challenge } = options, { trace } = gateway;
  const at = { session: id, role, challenge };
  let compacting = false, reminded = false, messageNumber = 0;
  /** tool call id → 產生它的請求序號。 */
  const origin = new Map<string, number>();
  const outcomes = new Map<string, { outcome?: ToolOutcome; error?: unknown; startedAt: number }>();
  const undelivered = new Set<string>();
  const messages = new Map<string, string>();

  const runtime = await createModelRuntime(gateway, {
    ...at, kind: () => compacting ? 'compaction' : 'turn', onFatal: options.onFatal,
    onRequest: (request, sent) => {
      if (compacting) return;
      for (const [index, message] of sent.entries()) {
        for (const call of deliveredCalls(message)) {
          // responses API 會在 id 後附加項目代號。
          const key = undelivered.has(call) ? call : [...undelivered].find(c => c.split('|')[0] === call);
          if (key && undelivered.delete(key)) trace.event('tool.delivered', { ...at, toolCallId: key, request, messageIndex: index });
        }
        if (messages.size && isObject(message) && message.role === 'user') {
          const text = textOf(message);
          for (const [key, value] of messages) if (text.includes(value) && messages.delete(key)) trace.event('message.delivered', { ...at, message: key, request, messageIndex: index });
        }
      }
    },
    onResponse: (request, message) => { for (const part of message.content) if (part.type === 'toolCall') origin.set(part.id, request); }
  });
  const ref = parseModelRef(options.model), model = runtime.getModel(ref.providerID, ref.modelID);
  if (!model) throw new Error(`model ${options.model} is not available`);

  const track = (kind: string, text: string, extra: Record<string, unknown> = {}): string => {
    const message = `${id}/message-${++messageNumber}`;
    messages.set(message, text);
    trace.event('message.sent', { ...at, message, kind, text, ...extra });
    return message;
  };

  const definitions = options.tools.map((tool): ToolDefinition => ({
    name: tool.name, label: tool.name, description: tool.description, parameters: tool.parameters, executionMode: tool.sequential ? 'sequential' : 'parallel',
    // Pi 驗證 schema 前會先轉型（"42" → 42），所以對原始值先做一次嚴格檢查。
    prepareArguments: raw => {
      const args = raw ?? {};
      if (!isObject(args)) throw new Error('denied: argument. arguments must be one object');
      if (!tool.lenient && !Check(tool.parameters, args)) {
        const [first] = Errors(tool.parameters, args);
        throw new Error(`denied: argument. ${first?.instancePath || 'arguments'} ${first?.message ?? 'do not match the schema'}`);
      }
      return args;
    },
    execute: async (callID, params, signal): Promise<AgentToolResult> => {
      const record: { outcome?: ToolOutcome; error?: unknown; startedAt: number } = { startedAt: Date.now() };
      outcomes.set(callID, record);
      const args = params as Record<string, unknown>, control = new AbortController();
      const deadline = Math.min(gateway.budget.deadline, Date.now() + (tool.timeout?.(args) ?? 15_000));
      const forward = () => control.abort('cancelled');
      signal?.addEventListener('abort', forward, { once: true });
      if (signal?.aborted) forward();
      const timer = setTimeout(() => control.abort('deadline'), Math.min(2 ** 31 - 1, Math.max(0, deadline - Date.now())));
      try {
        control.signal.throwIfAborted();
        const outcome = record.outcome = await tool.run(args, { id: callID, signal: control.signal, deadline });
        const text = typeof outcome.value === 'string' ? outcome.value : JSON.stringify(outcome.value);
        return {
          content: [{ type: 'text', text: limitText(text) }, ...(outcome.image ? [{ type: 'image' as const, data: outcome.image.data, mimeType: outcome.image.mime }] : [])],
          details: undefined, ...(outcome.finish ? { terminate: true } : {})
        };
      } catch (error) {
        record.error = error;
        const text = control.signal.aborted ? `denied: ${control.signal.reason === 'deadline' ? 'timeout' : 'cancelled'}` : refusalText(error);
        return { content: [{ type: 'text', text }], details: undefined, isError: true };
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', forward); }
    }
  }));

  const hooks: ExtensionFactory = pi => {
    pi.on('session_before_compact', event => {
      compacting = true;
      const { preparation: p } = event, kept = event.branchEntries.slice(event.branchEntries.findIndex(e => e.id === p.firstKeptEntryId));
      trace.event('compaction.start', { ...at, reason: event.reason, tokensBefore: p.tokensBefore, splitTurn: p.isSplitTurn, previousSummary: p.previousSummary ?? null,
        summarized: [...p.messagesToSummarize, ...p.turnPrefixMessages].map(m => trace.blob(m)), kept: kept.flatMap(e => e.type === 'message' ? [trace.blob(e.message)] : []) });
    });
    pi.on('session_compact', event => {
      compacting = false;
      trace.event('compaction.end', { ...at, reason: event.reason, status: 'completed', summary: event.compactionEntry.summary, firstKeptEntryId: event.compactionEntry.firstKeptEntryId });
      const inject = options.afterCompaction?.();
      if (!inject) return;
      const message = track('memory', inject.text, { items: inject.items });
      trace.event('memory.inject', { ...at, trigger: 'compaction', store: 'notes', items: inject.items, message });
      pi.sendMessage({ customType: 'memory', content: inject.text, display: false }, { deliverAs: 'steer' });
    });
    pi.on('session_compact_failed', event => {
      compacting = false;
      trace.event('compaction.end', { ...at, reason: event.reason, status: event.aborted ? 'cancelled' : 'failed', error: event.errorMessage ?? null });
    });
    pi.on('turn_end', event => {
      // 只在模型還會繼續（剛呼叫過工具）時提醒，避免為了提醒多花一次請求。
      if (reminded || !event.toolResults.length) return;
      const text = options.reminder?.();
      if (!text) return;
      reminded = true;
      track('budget', text);
      pi.sendMessage({ customType: 'budget', content: text, display: false }, { deliverAs: 'steer' });
    });
  };

  const cwd = join(options.directory, 'cwd'), agentDir = join(options.directory, 'pi');
  mkdirSync(cwd, { recursive: true }); mkdirSync(agentDir, { recursive: true });
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: options.maxRetries > 0, maxRetries: options.maxRetries, provider: { maxRetries: 0 } },
    compaction: { enabled: true, reserveTokens: Math.ceil(model.contextWindow * COMPACTION.reserveRatio), keepRecentTokens: Math.min(COMPACTION.keepRecentTokens, Math.floor(model.contextWindow * COMPACTION.reserveRatio)) },
    cacheWarming: 'off'
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true, noPromptTemplates: true, noThemes: true, noSkills: true,
    disabledBuiltinExtensions: ['codemode', 'mcp', 'tool-search'], systemPrompt: options.systemPrompt, appendSystemPrompt: [],
    agentsFilesOverride: () => ({ agentsFiles: [] }), extensionFactories: [{ name: 'trace', factory: hooks }]
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: ref.variant ?? 'off', settingsManager, sessionManager: SessionManager.inMemory(cwd, { id }), resourceLoader,
    // 只啟用我們自己的工具；Pi 內建的 read／bash／edit／write 會繞過隔離。
    tools: definitions.map(d => d.name), customTools: definitions
  });
  await session.bindExtensions({ onError: error => options.onFatal(new Error(`extension ${error.event}: ${error.error}`)) });

  trace.event('session.start', { ...at, provider: ref.providerID, model: ref.modelID, thinking: ref.variant ?? 'off', systemPrompt: trace.blob(options.systemPrompt),
    tools: definitions.map(d => trace.blob({ name: d.name, description: d.description, parameters: d.parameters })) });

  session.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      trace.event('tool.start', { ...at, toolCallId: event.toolCallId, request: origin.get(event.toolCallId) ?? null, tool: event.toolName, arguments: event.args });
    } else if (event.type === 'tool_execution_end') {
      const record = outcomes.get(event.toolCallId), outcome = record?.outcome;
      outcomes.delete(event.toolCallId); undelivered.add(event.toolCallId);
      const content = (event.result as AgentToolResult).content, text = content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
      const raw = outcome && (typeof outcome.value === 'string' ? outcome.value : JSON.stringify(outcome.value));
      trace.event('tool.end', {
        ...at, toolCallId: event.toolCallId, request: origin.get(event.toolCallId) ?? null, tool: event.toolName,
        /** false：參數或工具名稱不合法，工具沒有執行。 */
        executed: record !== undefined, durationMs: record ? Date.now() - record.startedAt : 0, isError: event.isError,
        raw: outcome ? outcome.value : null, ...(record?.error !== undefined ? { error: String((record.error as Error)?.stack ?? record.error) } : {}),
        result: raw === text ? 'same_as_raw' : text, processing: raw === undefined ? 'error_text' : raw === text ? 'none' : 'truncated',
        ...(outcome?.image ? { image: { mime: outcome.image.mime, note: 'image bytes are in the next model.request payload' } } : {}),
        exitCode: outcome?.exitCode ?? null, timedOut: outcome?.timedOut ?? (record?.error !== undefined && text === 'denied: timeout'),
        sourceTruncated: outcome?.truncated ?? null, sourceComplete: outcome?.complete ?? null, files: outcome?.files ?? []
      });
    }
  });

  const last = (): AssistantMessage | undefined => (session.messages as AgentMessage[]).findLast((m): m is AssistantMessage => m.role === 'assistant');
  return {
    async ask(text, purpose) {
      const before = last(), callsBefore = origin.size;
      track(purpose, text);
      await session.prompt(text, { expandPromptTemplates: false });
      const reply = last();
      if (!reply || reply === before) return { text: '', finishReason: 'error', toolCalls: 0, error: 'no model output' };
      return {
        text: reply.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''), finishReason: reply.stopReason, toolCalls: origin.size - callsBefore,
        ...(reply.stopReason === 'error' || reply.stopReason === 'aborted' ? { error: reply.errorMessage ?? reply.stopReason } : {})
      };
    },
    abort: () => session.abort(),
    close() {
      // 沒有出現在任何後續請求裡的內容：模型沒收到。
      for (const toolCallId of undelivered) trace.event('tool.undelivered', { ...at, toolCallId });
      for (const message of messages.keys()) trace.event('message.undelivered', { ...at, message });
      trace.event('session.end', { ...at, finishReason: last()?.stopReason ?? null });
      session.dispose();
    }
  };
}
