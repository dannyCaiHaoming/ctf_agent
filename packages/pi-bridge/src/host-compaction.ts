/**
 * 宿主接管壓縮（定稿 §3.5、§8.3）：顯式／閒置路徑（`session_before_compact`）、長回合中途（`turn_end`）與
 * overflow 恢復（`agent_before_settle`）共用同一個核心，以公開 `compact()` 摘要、經 gate 送出（requestKind
 * `compaction`）。任何失敗一律不寫摘要、不落回 Pi 預設壓縮。Pi 自動壓縮由 session 設定關閉
 * （`compaction.enabled=false`），門檻與保留量沿用同一組值。
 */
import { isContextOverflow, type AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage, StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  buildSessionProjection, calculateContextTokens, compact, estimateTokens, findCutPoint, shouldCompact,
  type AgentBeforeSettleEvent, type AgentSession, type CompactionEntryDraft, type CompactionResult, type ExtensionContext,
  type ExtensionFactory, type FileOperations, type SessionEntry, type TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import type { CompactionReport, HostCompactionDetails, HostCompactionPort } from './contracts.js';
import { describeError } from './gate-send.js';
import { isPlainObject } from './pi-config.js';
import type { ProviderGate } from './provider-gate.js';

/** 摘要請求一律不重試（`compact()` 不帶 provider 層重試，那層由 gate 固定為 0）。 */
const NO_RETRY = { enabled: false, maxRetries: 0, baseDelayMs: 0 };
/** `session.compact()` 表示沒有東西可壓的訊息（不是失敗）。 */
const NOTHING_TO_COMPACT = /^(Already compacted|Nothing to compact)/;

export interface HostCompactionSettings {
  reserveTokens: number;
  keepRecentTokens: number;
}

export interface HostCompactionOptions {
  sessionID: string;
  gate: ProviderGate;
  port: HostCompactionPort;
  settings: HostCompactionSettings;
}

type Preparation = Parameters<typeof compact>[0];
type HostCompactionResult = CompactionResult<HostCompactionDetails>;
type FailureFacts = Omit<Extract<CompactionReport, { status: 'failed' }>, 'status'>;
/** 摘要寫入方式：`session.compact()` 由 Pi 寫入並發事件；邊界草稿要靠下一個 hook 核對 transcript。 */
type CommitPath = 'session' | 'boundary';

/** 上報失敗不能讓 hook 拋錯（Pi 會吞掉錯誤改用預設摘要）；控制面不可達時下一次准入仍會拒絕。 */
function quietly(report: () => void): void {
  try { report(); } catch { /* 見上 */ }
}

/**
 * 摘要回應沒有非空白文字（空內容、只有 thinking、全空白）就讓 `compact()` 失敗：它只擋錯誤與截斷，而
 * 它附加的檔案清單會讓空摘要看起來非空，所以直接檢查回應本身。
 */
function requireSummaryText(send: StreamFn): StreamFn {
  return async (model, context, options) => {
    const stream = await send(model, context, options);
    const { content } = await stream.result();
    if (!content.some((part) => part.type === 'text' && part.text.trim() !== '')) throw new Error('blank summary response');
    return stream;
  };
}

// -- 組壓縮輸入（Pi 未公開匯出 `prepareCompaction`） ------------------------------------------------------------

const projectedTokens = (branch: SessionEntry[]): number =>
  buildSessionProjection(branch).messages.reduce((sum, message) => sum + estimateTokens(message), 0);

const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

/** 檔案清單：沿用前次壓縮的清單，加上被摘要訊息裡的 read／write／edit 呼叫。 */
function fileOperations(messages: readonly AgentMessage[], previous: SessionEntry | undefined): FileOperations {
  const operations: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  const details = previous?.type === 'compaction' ? previous.details : undefined;
  if (isPlainObject(details)) {
    for (const path of stringList(details.readFiles)) operations.read.add(path);
    for (const path of stringList(details.modifiedFiles)) operations.edited.add(path);
  }
  const targets: Record<string, Set<string>> = { read: operations.read, write: operations.written, edit: operations.edited };
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall' || !Object.hasOwn(targets, part.name)) continue;
      const path: unknown = part.arguments.path;
      if (typeof path === 'string') targets[part.name]?.add(path);
    }
  }
  return operations;
}

/** 以公開函式按 Pi 的規則組出壓縮輸入（含前次摘要與 split turn）；沒有可摘要的內容回 `undefined`。 */
function prepare(branch: SessionEntry[], tokensBefore: number, settings: HostCompactionSettings): Preparation | undefined {
  if (branch.at(-1)?.type === 'compaction') return undefined;
  const projected = buildSessionProjection(branch).entries;
  const sources = projected.map((entry) => entry.sourceEntry);
  const previousIndex = projected.findIndex((entry) => entry.sourceEntry.type === 'compaction' && entry.messages.length > 0);
  const start = previousIndex + 1;
  const cut = findCutPoint(sources, start, sources.length, settings.keepRecentTokens);
  const firstKeptEntryId = sources[cut.firstKeptEntryIndex]?.id;
  if (firstKeptEntryId === undefined) return undefined;
  const summarized = (from: number, to: number) => projected.slice(from, to).flatMap((entry) =>
    (entry.sourceEntry.type === 'compaction' ? [] : entry.messages.filter((message) => message.role !== 'system')));
  const messagesToSummarize = summarized(start, cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex);
  const turnPrefixMessages = cut.isSplitTurn ? summarized(cut.turnStartIndex, cut.firstKeptEntryIndex) : [];
  if (!messagesToSummarize.length && !turnPrefixMessages.length) return undefined;
  const previous = sources[previousIndex];
  return {
    firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn: cut.isSplitTurn, tokensBefore,
    ...(previous?.type === 'compaction' ? { previousSummary: previous.summary } : {}),
    fileOps: fileOperations([...messagesToSummarize, ...turnPrefixMessages], previous),
    settings: { enabled: true, ...settings },
  };
}

/**
 * 將 Pi 或宿主組出的壓縮準備正規化為單一摘要請求：宿主壓縮後會重新錨定派工原文與完整投影，
 * 不需要 split-turn 第二份回合前段摘要；併入 `messagesToSummarize` 並保留原切點、前次摘要與檔案清單。
 * 不修改傳入物件。沒有任何可摘要訊息時回傳 `undefined`。
 */
function singleSummaryPreparation(preparation: Preparation): Preparation | undefined {
  const messagesToSummarize = preparation.turnPrefixMessages.length > 0
    ? [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
    : preparation.messagesToSummarize;
  if (messagesToSummarize.length === 0) return undefined;
  if (!preparation.isSplitTurn && preparation.turnPrefixMessages.length === 0) return preparation;
  return { ...preparation, messagesToSummarize, turnPrefixMessages: [], isSplitTurn: false };
}

const compactionDraft = ({ summary, firstKeptEntryId, details, usage }: HostCompactionResult): CompactionEntryDraft =>
  ({ type: 'compaction', summary, firstKeptEntryId, details, ...(usage ? { usage } : {}) });

// -- 控制器 ------------------------------------------------------------------------------------------------------

export class HostCompaction {
  readonly #options: HostCompactionOptions;
  /** overflow 恢復在 agent run 之外，拿不到 Pi 的中止訊號。 */
  #cancel = new AbortController();
  /** 摘要已產生、entry 尚未寫入。 */
  readonly #awaiting = new Map<string, CommitPath>();
  #segment = 0;
  #recoveredSegment = -1;
  /** 以中止收束的壓縮次數。Pi 對中止與取消丟同一個錯誤，`prepareForDelivery` 靠它分辨。 */
  #aborted = 0;

  constructor(options: HostCompactionOptions) {
    this.#options = options;
  }

  /** 中止本 session 進行中的宿主壓縮。 */
  abort(): void {
    this.#cancel.abort();
    this.#cancel = new AbortController();
  }

  /**
   * 送訊入口在交給訊息 port 之前呼叫（R3.1、§9.2 #7）：清掉上一次執行的 pendingFailure，壓縮曾失敗或已達門檻就先
   * 壓縮，再失敗才拒絕這則訊息。忙碌中什麼都不做：同一次執行內不清除。
   */
  async prepareForDelivery(session: Pick<AgentSession, 'isIdle' | 'compact' | 'getContextUsage'>): Promise<void> {
    const { sessionID, port } = this.#options;
    if (!session.isIdle) return;
    const cleared = port.clearPendingFailure(sessionID);
    if (cleared !== 'compaction' && !this.#overThreshold(session)) return;
    const abortedBefore = this.#aborted;
    try {
      await session.compact();
    } catch (error) {
      if (NOTHING_TO_COMPACT.test(describeError(error))) return;
      // 中止不是前置步驟失敗：訊息仍不送出，但不留下擋住下一次請求的記號。
      if (this.#aborted === abortedBefore) this.#markPendingFailure();
      throw new Error('compaction_failed');
    }
  }

  /** 已有前置失敗時不覆寫：下一則訊息受理時要先重試最早失敗的那一步。 */
  #markPendingFailure(): void {
    const { sessionID, port } = this.#options;
    if (!port.hasPendingFailure(sessionID)) port.setPendingFailure(sessionID, 'compaction');
  }

  #overThreshold(session: Pick<AgentSession, 'getContextUsage'>): boolean {
    const usage = session.getContextUsage();
    return usage?.tokens != null && shouldCompact(usage.tokens, usage.contextWindow, { enabled: true, ...this.#options.settings });
  }

  readonly extension: ExtensionFactory = (pi) => {
    const thinkingLevel = () => pi.getThinkingLevel();

    pi.on('session_before_compact', async (event, ctx) => {
      try {
        const result = await this.#summarize(() => event.preparation, ctx, thinkingLevel, event.signal, 'session', event.customInstructions);
        if (result) return { compaction: result };
      } catch {
        // `#summarize` 自行上報；這裡只保證任何情況都不落回預設壓縮。
      }
      return { cancel: true };
    });

    pi.on('turn_end', async (event, ctx) => {
      try {
        const result = await this.#summarize(() => this.#midTurnPreparation(event, ctx), ctx, thinkingLevel, ctx.signal, 'boundary');
        return result ? { entries: [...event.entries, compactionDraft(result)] } : undefined;
      } catch {
        return undefined;
      }
    });

    pi.on('agent_before_settle', async (event, ctx) => {
      try {
        const failed = this.#overflowedAttempt(event, ctx);
        if (!failed) return undefined;
        // 每個 segment 最多恢復一次，再次溢出就讓錯誤收束。
        this.#recoveredSegment = this.#segment;
        const result = await this.#summarize(() => prepare(failed.before, projectedTokens(failed.before), this.#options.settings),
          ctx, thinkingLevel, undefined, 'boundary');
        if (!result) return undefined;
        return { entries: [...event.entries, { type: 'context_edit', targetId: failed.entryID, replacement: null }, compactionDraft(result)], continue: true };
      } catch {
        return undefined;
      }
    });

    pi.on('context', (_event, ctx) => { this.#reconcile(ctx); });
    pi.on('session_compact', (event) => {
      const { details } = event.compactionEntry;
      if (isPlainObject(details) && typeof details.hostCompactionID === 'string') this.#commit(details.hostCompactionID);
    });
    pi.on('session_compact_failed', ({ aborted }) => {
      for (const [compactionID, path] of this.#awaiting) if (path === 'session') this.#discard(compactionID, aborted);
    });
    pi.on('agent_settled', (_event, ctx) => {
      this.#reconcile(ctx);
      this.#segment += 1;
    });
  };

  /** 只在長回合工具循環中途（回應完整、還會再呼叫模型）且達門檻時壓縮。 */
  #midTurnPreparation({ message, toolResults, outcome }: TurnEndEvent, ctx: ExtensionContext): Preparation | undefined {
    if (outcome !== 'completed' || !toolResults.length || message.role !== 'assistant') return undefined;
    if (message.stopReason === 'length' || message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;
    const contextWindow = ctx.model?.contextWindow;
    if (!contextWindow) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const reported = calculateContextTokens(message.usage);
    const tokens = reported > 0 ? reported + toolResults.reduce((sum, result) => sum + estimateTokens(result), 0) : projectedTokens(branch);
    return shouldCompact(tokens, contextWindow, { enabled: true, ...this.#options.settings }) ? prepare(branch, tokens, this.#options.settings) : undefined;
  }

  /** 這次執行以 context overflow 失敗收束、且本 segment 還沒恢復過時，回傳失敗回應之前的紀錄。 */
  #overflowedAttempt(event: AgentBeforeSettleEvent, ctx: ExtensionContext): { entryID: string; before: SessionEntry[] } | undefined {
    const contextWindow = ctx.model?.contextWindow;
    if (event.outcome !== 'error' || contextWindow === undefined || this.#recoveredSegment === this.#segment) return undefined;
    const entry = event.context.contextEntries.findLast((item) => item.messages.some((message) => message.role === 'assistant'));
    const attempt = entry?.messages.find((message): message is AssistantMessage => message.role === 'assistant');
    if (!entry || attempt?.stopReason !== 'error' || !isContextOverflow(attempt, contextWindow)) return undefined;
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findIndex((item) => item.id === entry.sourceEntry.id);
    return index < 0 ? undefined : { entryID: entry.sourceEntry.id, before: branch.slice(0, index) };
  }

  /** 任何失敗都回 `undefined` 並完成上報與 pendingFailure；呼叫端各自決定「取消」或「不寫入」。 */
  async #summarize(
    build: () => Preparation | undefined, ctx: ExtensionContext, thinkingLevel: () => ThinkingLevel, signal: AbortSignal | undefined,
    path: CommitPath, customInstructions?: string,
  ): Promise<HostCompactionResult | undefined> {
    const { sessionID, gate, port } = this.#options;
    const cancel = signal ? AbortSignal.any([signal, this.#cancel.signal]) : this.#cancel.signal;
    let compactionID: string | undefined;
    let stage: 'prepare' | 'summarize' = 'prepare';
    try {
      const raw = build();
      const preparation = raw ? singleSummaryPreparation(raw) : undefined;
      if (!preparation) return undefined;
      const model = ctx.model;
      if (!model) throw new Error('no model selected');
      compactionID = gate.beginCompaction();
      const { instructions } = await port.prepareCompaction(sessionID, cancel);
      cancel.throwIfAborted();
      stage = 'summarize';
      const summary = await compact(preparation, model, undefined, undefined, [instructions, customInstructions].filter(Boolean).join('\n\n'),
        cancel, thinkingLevel(), requireSummaryText(gate.compactionStreamFn(compactionID)), undefined, NO_RETRY, undefined, undefined);
      cancel.throwIfAborted();
      this.#awaiting.set(compactionID, path);
      const details = isPlainObject(summary.details) ? summary.details : {};
      return { ...summary, details: { ...details, hostCompactionID: compactionID } };
    } catch {
      this.#fail(compactionID, cancel.aborted, stage);
      return undefined;
    }
  }

  #fail(compactionID: string | undefined, aborted: boolean, stage: 'prepare' | 'summarize'): void {
    const { gate } = this.#options;
    if (compactionID !== undefined) gate.finishCompaction(compactionID, 'failed');
    const errorName = stage === 'prepare' ? 'context_prepare_failed' : 'summarization_failed';
    this.#reportFailure({ errorName, ...(compactionID === undefined ? {} : gate.compactionFailure(compactionID)) }, aborted);
  }

  /** 中止是呼叫端的動作，不是前置步驟失敗：只上報，不設 pendingFailure。 */
  #reportFailure(facts: FailureFacts, aborted: boolean): void {
    const { sessionID, port } = this.#options;
    const report: CompactionReport = { status: 'failed', ...facts, ...(aborted ? { errorName: 'compaction_aborted' } : {}) };
    quietly(() => port.reportCompaction(sessionID, report));
    if (aborted) this.#aborted += 1;
    else quietly(() => this.#markPendingFailure());
  }

  #commit(compactionID: string): void {
    const { sessionID, gate, port } = this.#options;
    if (!this.#awaiting.delete(compactionID)) return;
    gate.finishCompaction(compactionID, 'completed');
    quietly(() => port.reportCompaction(sessionID, { status: 'ended' }));
  }

  /** 摘要做好了卻沒寫入（寫入前中止，或 Pi 沒收下草稿）。 */
  #discard(compactionID: string, aborted = false): void {
    if (!this.#awaiting.delete(compactionID)) return;
    this.#options.gate.finishCompaction(compactionID, 'failed');
    this.#reportFailure({ errorName: 'compaction_not_written' }, aborted);
  }

  /** 邊界草稿寫入沒有 extension 事件：下一個 hook 看 transcript 有沒有帶此 id 的 entry。 */
  #reconcile(ctx: ExtensionContext): void {
    if (!this.#awaiting.size) return;
    const written = new Set(ctx.sessionManager.getBranch().flatMap((entry) =>
      (entry.type === 'compaction' && isPlainObject(entry.details) ? [entry.details.hostCompactionID] : [])));
    for (const [compactionID, path] of this.#awaiting) {
      if (written.has(compactionID)) this.#commit(compactionID);
      else if (path === 'boundary') this.#discard(compactionID);
    }
  }
}
