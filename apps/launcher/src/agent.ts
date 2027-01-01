/**
 * 一個 Pi 會話：建立、送訊息、把工具與壓縮事件寫進紀錄。
 * 工具迴圈、重試與上下文壓縮都用 Pi 內建的；這裡只接線，不另建迴圈。
 * solver 的壓縮摘要由 hook 以 CTF 欄位提供（仍走唯一模型出口），失敗時退回 Pi 預設摘要。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { uuidv7, type AssistantMessage, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, estimateTokens, type AgentSession, type AgentToolResult, type CompactionResult, type ExtensionContext, type ExtensionFactory, type SessionBeforeCompactEvent, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Check, Errors } from 'typebox/value';
import { BudgetExceeded, type BudgetPort, type TokenUsage } from './budget.js';
import { buildCtfCompactionPrompt, classifyCompactionAction, computeCompactionSettings, EMPTY_SNAPSHOT, validateCompactionResponse, type CompactionFailureReason, type CompactionFallbackReason, type CompactionHostSnapshot, type CompactionPrompt } from './compaction.js';
import { createModelRuntime, reportedUsage, type ModelGateway } from './model-stream.js';
import { parseModelRef } from './pi-config.js';
import { refusalText, type Tool, type ToolOutcome } from './tools.js';

/** 工具結果回給模型前的上限；完整原文仍在紀錄裡。 */
const MAX_RESULT_BYTES = 262_144;
/** 同一 solver 會話的自訂摘要連續非 length 失敗到這個次數後，每隔幾個 cycle 才再試一次（不永久關閉）。 */
const MAX_CUSTOM_COMPACTION_FAILURES = 2;
const CUSTOM_COMPACTION_RETRY_EVERY = 2;

export interface AgentToolRecord {
  toolCallId: string; tool: string; args: Record<string, unknown>; isError: boolean; outcome?: ToolOutcome;
}
export interface AgentNotice {
  customType: string;
  kind: string;
  content: string;
  meta?: Record<string, unknown>;
}
export interface AgentCompactionInjection {
  notice: AgentNotice;
  /** headroom 不足時的最小重注（任務＋續做原則）；未提供時退回完整內容。 */
  minimalContent?: string;
  /** track() 之後、送出之前呼叫；在此標記已注入並記事件。 */
  commit(messageId: string): void | Promise<void>;
}
/** `onToolBatch` 可回報的本批觀察；缺欄代表沒有觀察到。 */
export interface ToolBatchFacts { crossedCompactionDuplicates?: number }
export interface AgentOptions {
  gateway: ModelGateway; session: string; role: 'solver' | 'branch' | 'verifier'; challenge: string;
  /** 分支的預算視角：模型准入與工具時限都看它；省略時用整個 run 的共用預算。 */
  budget?: BudgetPort;
  /** 會話私有的執行目錄；不含任何題目檔案。 */
  directory: string; model: string; systemPrompt: string; tools: Tool[]; maxRetries: number;
  /** 每批工具結束先更新狀態（掃描、追蹤重複操作）；不送訊息也不 mark。finish 批次與全無效呼叫批次不呼叫。 */
  onToolBatch?: (batch: { records: AgentToolRecord[]; finish: boolean }) => ToolBatchFacts | void | Promise<ToolBatchFacts | void>;
  /** 窺看本回合可合併送出的通知；不得消耗 pending（headroom 不足時會再次呼叫）。 */
  peekTurnEnd?: () => AgentNotice | undefined | Promise<AgentNotice | undefined>;
  /** 通知已 track() 且確定送出後才呼叫；在此消耗 pending、mark loaded 與記 trace。 */
  commitTurnEnd?: (notice: AgentNotice, messageId: string) => void | Promise<void>;
  /** 壓縮完成後建立合併訊息（筆記、探索、pending 路由與提醒、已載入 Skill 索引）；contextWindow 用於重注預算。 */
  buildCompaction?: (contextWindow: number) => AgentCompactionInjection | undefined | Promise<AgentCompactionInjection | undefined>;
  /** solver 自訂壓縮摘要的宿主事實（任務、筆記、探索、檔案）；branch 與 verifier 一律用 Pi 預設摘要。 */
  getCompactionSnapshot?: () => CompactionHostSnapshot;
  /** 會話結束時通知；用於記錄仍未送出的 deferred。 */
  onSessionEnd?: () => void;
  /** 舊介面：壓縮後重注筆記。 */
  afterCompaction?: () => { text: string; items: string[] } | undefined;
  /** 舊介面：每回合提醒；仍走 turn_end entries 合併出口。 */
  reminder?: () => string | undefined;
  onFatal(error: Error): void;
}
/** 一次 `ask` 的結束事實。 */
export interface Reply { text: string; finishReason: string; toolCalls: number; error?: string }
export interface Agent {
  /** 送一則訊息並等 Pi 跑完所有工具回合與重試；`extra` 併入 `message.sent` 紀錄。 */
  ask(text: string, purpose: string, extra?: Record<string, unknown>): Promise<Reply>;
  /** 本會話最後一段非空的模型文字（含中止時的部分內容）；`Reply.text` 只看最後一則回覆，中止時可能是空的。 */
  lastText(): string;
  /** 呼叫 Pi 公開的 `AgentSession.setThinkingLevel`，回傳夾限後的有效層級；只對下一次請求生效，不改在途請求。 */
  setThinkingLevel(level: ModelThinkingLevel): ModelThinkingLevel;
  abort(): Promise<void>;
  close(): void;
}

type CompactionCancelReason = 'budget_exceeded' | 'trace_failure' | 'aborted';
/** 目前這次壓縮由誰產生摘要；寫進 `compaction.end`。 */
interface CompactionAttempt { source: 'custom' | 'fallback' | 'default'; fallbackReason?: CompactionFallbackReason; cancelReason?: CompactionCancelReason }
/**
 * 一次壓縮的生命週期：`session_before_compact` 建立，`session_compact`／`session_compact_failed` 讀出後清掉。
 * 與 `CompactionAttempt` 分開保存，退回或取消改寫來源時不丟掉序號、起點與已累計的摘要用量。
 */
interface CompactionLifecycle {
  cycle: number; startedAt: number; tokensBefore: number; sincePrevCompactionMs: number | null;
  /** 只計實際送出的請求，含退回後的預設摘要。 */
  summaryRequests: number;
  /** null：沒有送出任何請求；unavailable：至少一個請求沒有回報用量。 */
  summaryUsage: TokenUsage | 'unavailable' | null;
}
/** 壓縮完成後、第一批工具結果出現前暫存的事實。 */
interface PendingAftermath { cycle: number; tokensBefore: number; completedAt: number; sincePrevCompactionMs: number | null }

/** 任一請求缺用量就整筆不可得，不把部分加總寫成完整值。 */
function addUsage(total: TokenUsage | 'unavailable' | null, usage: TokenUsage | undefined): TokenUsage | 'unavailable' {
  if (total === 'unavailable' || !usage) return 'unavailable';
  if (!total) return usage;
  return {
    input: total.input + usage.input, output: total.output + usage.output, cacheRead: total.cacheRead + usage.cacheRead, cacheWrite: total.cacheWrite + usage.cacheWrite,
    ...(total.reasoning !== undefined && usage.reasoning !== undefined ? { reasoning: total.reasoning + usage.reasoning } : {})
  };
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
  let compacting = false, legacyReminded = false, finished = false, messageNumber = 0, lastNonEmptyText = '';
  /** tool call id → 產生它的請求序號。 */
  const origin = new Map<string, number>();
  /** 本批工具紀錄：tool_execution_end 不刪除，等 turn_end 統一處理後再清。 */
  const outcomes = new Map<string, { toolCallId: string; tool: string; args: Record<string, unknown>; outcome?: ToolOutcome; error?: unknown; startedAt: number; isError?: boolean }>();
  const undelivered = new Set<string>();
  const messages = new Map<string, string>();
  let compactionAttempt: CompactionAttempt = { source: 'default' };
  let customCompactionFailures = 0;
  /** 序號只給真的開始過的壓縮；時間與未發出的 aftermath 都是會話級狀態。 */
  let compactionCycle = 0, lastCompletedCompactionAt: number | undefined;
  let lifecycle: CompactionLifecycle | undefined, pendingAftermath: PendingAftermath | undefined;
  /** 壓縮後重注前用實際 projection 估算 headroom；session 建立後才指派。 */
  let activeSession: AgentSession | undefined;

  const runtime = await createModelRuntime(gateway, {
    ...at, kind: () => compacting ? 'compaction' : 'turn', onFatal: options.onFatal, ...(options.budget ? { budget: options.budget } : {}),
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
    onResponse: (request, message) => {
      // 摘要請求裡的 tool call 不會執行，記進去會讓 `Reply.toolCalls` 虛增；這裡只累計用量。
      if (compacting) {
        if (!lifecycle) return;
        lifecycle.summaryRequests++;
        lifecycle.summaryUsage = addUsage(lifecycle.summaryUsage, reportedUsage(message));
        return;
      }
      const said = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('').trim();
      if (said) lastNonEmptyText = said;
      for (const part of message.content) if (part.type === 'toolCall') origin.set(part.id, request);
    }
  });
  const ref = parseModelRef(options.model), model = runtime.getModel(ref.providerID, ref.modelID);
  if (!model) throw new Error(`model ${options.model} is not available`);

  const track = (kind: string, text: string, extra: Record<string, unknown> = {}): string => {
    const message = `${id}/message-${++messageNumber}`;
    messages.set(message, text);
    trace.event('message.sent', { ...at, message, kind, text, ...extra });
    return message;
  };
  /** hook 自身的錯誤只降級記 trace；trace 寫入失敗由 trace.onFailure 另行停止 run。 */
  const hookError = (hook: string, error: unknown): void => {
    try { trace.event('agent.hook_error', { ...at, hook, error: error instanceof Error ? error.message : String(error) }); }
    catch { /* trace failure already recorded by trace.onFailure */ }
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
      const args = params as Record<string, unknown>;
      const record: { toolCallId: string; tool: string; args: Record<string, unknown>; outcome?: ToolOutcome; error?: unknown; startedAt: number } = {
        toolCallId: callID, tool: tool.name, args, startedAt: Date.now()
      };
      outcomes.set(callID, record);
      const control = new AbortController(), shared = options.budget ?? gateway.budget;
      const deadline = Math.min(shared.deadline, Date.now() + (tool.timeout?.(args) ?? 15_000));
      const forward = () => control.abort('cancelled');
      signal?.addEventListener('abort', forward, { once: true });
      if (signal?.aborted) forward();
      const timer = setTimeout(() => control.abort('deadline'), Math.min(2 ** 31 - 1, Math.max(0, deadline - Date.now())));
      try {
        control.signal.throwIfAborted();
        // run 已截止就不開始任何工具；檢查本身會先停止整個 run。
        shared.assertWithinDeadline();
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

  /**
   * solver 的 CTF 摘要。回傳 undefined 時由 Pi 預設摘要接手；run 正在停止（預算、截止、紀錄失敗、中止）時取消，
   * 不再多送請求。錯誤一律在這裡處理：Pi 把 hook 拋出的例外視為擴充故障並停止 run。
   * length 失敗當次重試一次（輸出上限不變）；其他失敗才累計，達門檻後每 CUSTOM_COMPACTION_RETRY_EVERY 個 cycle 再試。
   */
  const solverSummary = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext, cycle: number): Promise<{ cancel: true } | { compaction: CompactionResult } | undefined> => {
    const { preparation: p } = event;
    const cancel = (cancelReason: CompactionCancelReason) => { compactionAttempt = { source: 'custom', cancelReason }; return { cancel: true as const }; };
    const fallback = (fallbackReason: CompactionFallbackReason) => { compactionAttempt = { source: 'fallback', fallbackReason }; return undefined; };
    const stopping = (): CompactionCancelReason | undefined => {
      if (trace.failure) return 'trace_failure';
      if (event.signal.aborted) return 'aborted';
      // 中止訊號可能還沒到：截止後同樣取消，不重試摘要、也不退回 Pi 預設摘要（那會再送一個請求）。
      try { (options.budget ?? gateway.budget).assertWithinDeadline(); } catch { return 'aborted'; }
      return undefined;
    };
    const before = stopping();
    if (before) return cancel(before);
    if (customCompactionFailures >= MAX_CUSTOM_COMPACTION_FAILURES && cycle % CUSTOM_COMPACTION_RETRY_EVERY !== 0) return undefined;
    type SummaryAttempt =
      | { ok: true; summary: string; usage: AssistantMessage['usage'] }
      | { cancel: CompactionCancelReason }
      | { fail: { reason: CompactionFailureReason | 'exception'; detail: string } };
    try {
      if (!p.messagesToSummarize.length && !p.turnPrefixMessages.length) return fallback('empty_input');
      let snapshot: CompactionHostSnapshot = EMPTY_SNAPSHOT;
      try { snapshot = options.getCompactionSnapshot?.() ?? EMPTY_SNAPSHOT; }
      catch (error) { hookError('compaction.snapshot', error); }
      const target = ctx.model ?? model;
      const build = (retryAfterLength?: boolean) => buildCtfCompactionPrompt({
        messagesToSummarize: p.messagesToSummarize, turnPrefixMessages: p.turnPrefixMessages, isSplitTurn: p.isSplitTurn,
        ...(p.previousSummary !== undefined ? { previousSummary: p.previousSummary } : {}), snapshot, contextWindow: target.contextWindow, modelMaxTokens: target.maxTokens,
        ...(retryAfterLength ? { retryAfterLength: true } : {})
      });
      const prompt = build();
      if (!prompt) return fallback('input_budget');
      const attempt = async (requestPrompt: CompactionPrompt): Promise<SummaryAttempt> => {
        try {
          const response = await ctx.modelRegistry.complete(target,
            { systemPrompt: requestPrompt.systemPrompt, messages: [{ role: 'user', content: [{ type: 'text', text: requestPrompt.userPrompt }], timestamp: Date.now() }] },
            { maxTokens: requestPrompt.maxTokens, signal: event.signal, cacheRetention: 'none', sessionId: uuidv7() });
          // 預算拒絕先判：它同時讓 run 停止並中止會話，只看 signal 會把原因記成一般中止。
          if (response.errorMessage?.startsWith('budget_exceeded')) return { cancel: 'budget_exceeded' };
          const after = stopping();
          if (after) return { cancel: after };
          const verdict = validateCompactionResponse(response, event.signal.aborted);
          if (verdict.ok) return { ok: true, summary: verdict.summary, usage: response.usage };
          if (verdict.cancelled) return { cancel: 'aborted' };
          return { fail: { reason: verdict.reason, detail: verdict.detail } };
        } catch (error) {
          if (error instanceof BudgetExceeded) return { cancel: 'budget_exceeded' };
          const reason = stopping();
          if (reason) return { cancel: reason };
          return { fail: { reason: 'exception', detail: error instanceof Error ? error.message : String(error) } };
        }
      };
      let result = await attempt(prompt);
      if ('fail' in result && result.fail.reason === 'length') {
        const retry = build(true);
        if (retry) result = await attempt(retry);
      }
      if ('cancel' in result) return cancel(result.cancel);
      if ('fail' in result) {
        if (result.fail.reason !== 'length') customCompactionFailures++;
        hookError('compaction.custom', result.fail.reason === 'exception' ? result.fail.detail : `${result.fail.reason}: ${result.fail.detail}`);
        return fallback(result.fail.reason);
      }
      customCompactionFailures = 0;
      compactionAttempt = { source: 'custom' };
      return { compaction: { summary: result.summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore, usage: result.usage } };
    } catch (error) {
      if (error instanceof BudgetExceeded) return cancel('budget_exceeded');
      const reason = stopping();
      if (reason) return cancel(reason);
      customCompactionFailures++;
      hookError('compaction.custom', error);
      return fallback('exception');
    }
  };

  /** `compaction.end` 的來源與原因欄位；用完即重置，避免沿用到下一次壓縮。 */
  const compactionFacts = (source: CompactionAttempt['source']) => {
    const { fallbackReason, cancelReason } = compactionAttempt;
    compactionAttempt = { source: 'default' };
    return { source, ...(fallbackReason ? { fallbackReason } : {}), ...(cancelReason ? { cancelReason } : {}) };
  };

  /** `compaction.end` 的生命週期欄位；沒有對應的開始事件（Pi 在 hook 之前就放棄）時一律 null。 */
  const lifecycleFacts = (ended: CompactionLifecycle | undefined, endedAt: number) => ({
    cycle: ended?.cycle ?? null, durationMs: ended ? endedAt - ended.startedAt : null, tokensBefore: ended?.tokensBefore ?? null,
    summaryRequests: ended?.summaryRequests ?? null, summaryUsage: ended?.summaryUsage ?? null, sincePrevCompactionMs: ended?.sincePrevCompactionMs ?? null
  });

  const hooks: ExtensionFactory = pi => {
    pi.on('session_before_compact', async (event, ctx) => {
      compacting = true;
      compactionAttempt = { source: 'default' };
      const { preparation: p } = event, startedAt = Date.now(), cycle = ++compactionCycle;
      lifecycle = {
        cycle, startedAt, tokensBefore: p.tokensBefore, sincePrevCompactionMs: lastCompletedCompactionAt === undefined ? null : startedAt - lastCompletedCompactionAt,
        summaryRequests: 0, summaryUsage: null
      };
      try {
        const kept = event.branchEntries.slice(event.branchEntries.findIndex(e => e.id === p.firstKeptEntryId));
        trace.event('compaction.start', { ...at, cycle, reason: event.reason, tokensBefore: p.tokensBefore, splitTurn: p.isSplitTurn, previousSummary: p.previousSummary ?? null,
          summarized: [...p.messagesToSummarize, ...p.turnPrefixMessages].map(m => trace.blob(m)), kept: kept.flatMap(e => e.type === 'message' ? [trace.blob(e.message)] : []) });
      } catch (error) { hookError('compaction.start', error); }
      // branch 與 verifier 用 Pi 預設摘要，不帶 CTF 模板與宿主快照。
      return role === 'solver' ? solverSummary(event, ctx, cycle) : undefined;
    });
    pi.on('session_compact', async event => {
      compacting = false;
      const completedAt = Date.now(), ended = lifecycle;
      lifecycle = undefined;
      lastCompletedCompactionAt = completedAt;
      trace.event('compaction.end', { ...at, reason: event.reason, status: 'completed', summary: event.compactionEntry.summary, firstKeptEntryId: event.compactionEntry.firstKeptEntryId,
        ...compactionFacts(event.fromExtension ? 'custom' : compactionAttempt.source), ...lifecycleFacts(ended, completedAt) });
      if (finished) return;
      // 下一批工具結果出現時記 aftermath；其間再次壓縮會覆蓋這一筆。
      if (role === 'solver' && ended) pendingAftermath = { cycle: ended.cycle, tokensBefore: ended.tokensBefore, completedAt, sincePrevCompactionMs: ended.sincePrevCompactionMs };
      try {
        if (options.buildCompaction) {
          const built = await options.buildCompaction(model.contextWindow);
          if (!built || !built.notice.content) return;
          const { reserveTokens } = computeCompactionSettings(model.contextWindow);
          const limit = model.contextWindow - reserveTokens;
          const projected = activeSession?.sessionManager.buildSessionProjection().messages.reduce((sum, message) => sum + estimateTokens(message), 0);
          // 重注本身可能讓小視窗壓縮完立刻又超門檻；以實際 projection 加估算的 notice tokens 檢查，不足就改送最小重注。
          if (projected !== undefined && projected + Math.ceil(Buffer.byteLength(built.notice.content, 'utf8') / 3) > limit) {
            hookError('compaction.headroom', `projected ${projected} + notice exceeds ${limit}`);
            // 最小重注只有任務與續做原則，不含筆記或探索，一律記為提醒，不沿用完整重注的 memory 類型。
            const content = built.minimalContent ?? built.notice.content;
            track('reminder', content, { headroom: 'minimal' });
            pi.sendMessage({ customType: 'host-reminder', content, display: false }, { deliverAs: 'steer' });
            return;
          }
          const messageId = track(built.notice.kind, built.notice.content, built.notice.meta);
          try { await built.commit(messageId); }
          catch (error) { hookError('compaction.commit', error); }
          pi.sendMessage({ customType: built.notice.customType, content: built.notice.content, display: false }, { deliverAs: 'steer' });
          return;
        }
        const inject = options.afterCompaction?.();
        if (!inject) return;
        const message = track('memory', inject.text, { items: inject.items });
        trace.event('memory.inject', { ...at, trigger: 'compaction', store: 'notes', items: inject.items, message });
        pi.sendMessage({ customType: 'memory', content: inject.text, display: false }, { deliverAs: 'steer' });
      } catch (error) {
        hookError('compaction', error);
      }
    });
    pi.on('session_compact_failed', event => {
      compacting = false;
      const ended = lifecycle;
      lifecycle = undefined;
      if (event.aborted) compactionAttempt.cancelReason ??= 'aborted';
      trace.event('compaction.end', { ...at, reason: event.reason, status: event.aborted ? 'cancelled' : 'failed', error: event.errorMessage ?? null,
        ...compactionFacts(compactionAttempt.source), ...lifecycleFacts(ended, Date.now()) });
    });
    pi.on('turn_end', async (event, ctx) => {
      let usage: ReturnType<typeof ctx.getContextUsage>;
      try { usage = ctx.getContextUsage(); }
      catch (error) { hookError('turn_end.usage', error); }
      // 只在模型還會繼續（剛呼叫過工具）時送出；沒有工具結果或本 run 已結束就不注入也不 mark。
      if (!event.toolResults.length || finished) return;
      const batch: AgentToolRecord[] = [];
      const processedIds: string[] = [];
      /** 本批模型呼叫的工具名，含參數或名稱不合法、沒有執行的呼叫。 */
      const called: string[] = [];
      try {
        for (const result of event.toolResults) {
          const id = String((result as { toolCallId?: unknown }).toolCallId ?? '');
          processedIds.push(id);
          const record = outcomes.get(id);
          const name = result.toolName || record?.tool;
          if (name) called.push(name);
          if (!record) continue;
          record.isError = result.isError === true;
          batch.push({
            toolCallId: record.toolCallId, tool: record.tool, args: record.args,
            isError: record.isError, ...(record.outcome ? { outcome: record.outcome } : {})
          });
        }
        const finish = batch.some(record => record.outcome?.finish === true);
        let crossedCompactionDuplicates: number | null = null;
        if (batch.length && !finish) {
          try {
            const facts = await options.onToolBatch?.({ records: batch, finish: false });
            if (facts) crossedCompactionDuplicates = facts.crossedCompactionDuplicates ?? null;
          } catch (error) { hookError('turn_end.observe', error); }
        }
        // 放在下面兩個提前返回之前：全無效呼叫與 finish 批次一樣是壓縮後的首批行動。
        if (pendingAftermath) {
          const { cycle, tokensBefore, completedAt, sincePrevCompactionMs } = pendingAftermath;
          pendingAftermath = undefined;
          trace.event('compaction.aftermath', {
            ...at, cycle, tokensBefore, observedTokens: usage?.tokens ?? 'unavailable', firstTools: called, actionCategory: classifyCompactionAction(called),
            crossedCompactionDuplicates, sinceCompactionMs: Date.now() - completedAt, sincePrevCompactionMs
          });
        }
        if (!batch.length) return;
        if (finish) { finished = true; return; }

        // headroom 檢查在窺看與 commit 之前；不足時 pending 全部保留，不 mark loaded/reminded。
        if (!usage || usage.tokens === null) return;
        let notice: AgentNotice | undefined;
        try {
          if (options.peekTurnEnd) notice = await options.peekTurnEnd();
          else if (!legacyReminded && options.reminder) {
            const text = options.reminder();
            if (text) notice = { customType: 'budget', kind: 'budget', content: text };
          }
        } catch (error) {
          hookError('turn_end.peek', error);
          return;
        }
        if (!notice || !notice.content) return;
        const { reserveTokens } = computeCompactionSettings(usage.contextWindow);
        // 以 UTF-8 bytes/3 估計，中文等高資訊字元不要用 length/4 低估而把訊息推進壓縮切點。
        if (usage.tokens + Math.ceil(Buffer.byteLength(notice.content, 'utf8') / 3) > usage.contextWindow - reserveTokens) return;

        const messageId = track(notice.kind, notice.content, notice.meta);
        try {
          if (options.commitTurnEnd) await options.commitTurnEnd(notice, messageId);
          else if (!options.peekTurnEnd && options.reminder) { legacyReminded = true; }
        } catch (error) {
          hookError('turn_end.commit', error);
        }
        return {
          entries: [{ type: 'custom_message' as const, customType: notice.customType, content: notice.content, display: false }]
        };
      } catch (error) {
        hookError('turn_end', error);
        return;
      } finally {
        for (const id of processedIds) outcomes.delete(id);
      }
    });
  };

  const cwd = join(options.directory, 'cwd'), agentDir = join(options.directory, 'pi');
  mkdirSync(cwd, { recursive: true }); mkdirSync(agentDir, { recursive: true });
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: options.maxRetries > 0, maxRetries: options.maxRetries, provider: { maxRetries: 0 } },
    compaction: { enabled: true, ...computeCompactionSettings(model.contextWindow) },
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
  activeSession = session;
  await session.bindExtensions({ onError: error => options.onFatal(new Error(`extension ${error.event}: ${error.error}`)) });

  trace.event('session.start', { ...at, provider: ref.providerID, model: ref.modelID, thinking: ref.variant ?? 'off', systemPrompt: trace.blob(options.systemPrompt),
    tools: definitions.map(d => trace.blob({ name: d.name, description: d.description, parameters: d.parameters })) });

  session.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      trace.event('tool.start', { ...at, toolCallId: event.toolCallId, request: origin.get(event.toolCallId) ?? null, tool: event.toolName, arguments: event.args });
    } else if (event.type === 'tool_execution_end') {
      const record = outcomes.get(event.toolCallId), outcome = record?.outcome;
      if (record) record.isError = event.isError;
      undelivered.add(event.toolCallId);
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
    async ask(text, purpose, extra) {
      const before = last(), callsBefore = origin.size;
      track(purpose, text, extra);
      await session.prompt(text, { expandPromptTemplates: false });
      const reply = last();
      if (!reply || reply === before) return { text: '', finishReason: 'error', toolCalls: 0, error: 'no model output' };
      return {
        text: reply.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''), finishReason: reply.stopReason, toolCalls: origin.size - callsBefore,
        ...(reply.stopReason === 'error' || reply.stopReason === 'aborted' ? { error: reply.errorMessage ?? reply.stopReason } : {})
      };
    },
    lastText: () => lastNonEmptyText,
    // 不傳 persist：只影響這個會話，不寫預設層級。
    setThinkingLevel: level => { session.setThinkingLevel(level); return session.thinkingLevel; },
    abort: () => session.abort(),
    close() {
      try { options.onSessionEnd?.(); }
      catch (error) { hookError('session_end', error); }
      // 沒有出現在任何後續請求裡的內容：模型沒收到。
      for (const toolCallId of undelivered) trace.event('tool.undelivered', { ...at, toolCallId });
      for (const message of messages.keys()) trace.event('message.undelivered', { ...at, message });
      trace.event('session.end', { ...at, finishReason: last()?.stopReason ?? null });
      session.dispose();
    }
  };
}
