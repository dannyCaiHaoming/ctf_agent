/**
 * PiEngineRuntime：薄 Session Registry（定稿 §3.1、§3.4、§3.7、§8 R1–R3、§9 F2、§12.2、§13.3）。
 * 只做生命週期、索引、送訊、中止與事件轉發：不解析模型文字、不自行派單、不實作 provider 重試或工具循環。
 * 每個 session 有獨立 ModelRuntime／ProviderGate／HostCompaction／SessionIdentityMap，關閉 Pi 自動壓縮與
 * 隱性探索；所有送訊一律經 deliverMessage（prepareForDelivery → messagePort → Pi），agent_settled 期間由 registry
 * 代管訊息並以 queueMicrotask 解除，abort 同步清佇列與未消費 trigger。
 * 送訊、解除代管、顯式壓縮與公開的 prepareForDelivery 共用每個 session 的同一條佇列：`session.compact()`
 * 進行中不會有別的訊息進 Pi（Pi 對 user 訊息直接拒收，對 custom 訊息則另起一次並行的執行）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as pause } from 'node:timers/promises';
import type { AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { SamplingParams } from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type InlineExtension, type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentSummary, CallOptions, CompactOutcome, EngineClient, GateRequestLedger, HostSessionHooks, IncomingMessageAcceptance, ModelRef,
  PiHostExtensionRuntime, PromptPart, SessionMessages, SessionStatusMap, SessionSummary, SkillSummary, SubagentDispatchPort,
  SubagentDispatchRequest,
} from './contracts.js';
import { describeError } from './gate-send.js';
import { HostCompaction, type HostCompactionSettings } from './host-compaction.js';
import { createMessageID, segmentOutcome, SYNTHETIC_CUSTOM_TYPE, SessionIdentityMap } from './identity-map.js';
import { normalizeSessionMessages } from './message-normalizer.js';
import { blocked, parseModelRef, type LoadedPiConfig, type PiProvider } from './pi-config.js';
import { createSessionModelRuntime, type ModelTransport, type ProviderGate, type RequestContextFacts } from './provider-gate.js';

// -- 公開選項 ------------------------------------------------------------------------------------------------------

export interface PiRoleDefinition {
  /** 角色 system prompt（由 product/pi 或宿主注入；runtime 不讀磁碟探索 SYSTEM.md）。 */
  readonly systemPrompt: string;
  /** Pi 工具 allowlist，只收受管 ID（`ctf_*`，帶點名稱自動換成 `ctf_*`）；`skill` 一律加入，只有 coordinator 有 `subagent`。 */
  readonly allowedTools?: readonly string[];
  readonly mode?: string;
  readonly hidden?: boolean;
  readonly name?: string;
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
}

/** 回傳值告知不了呼叫端的失敗：宿主要自己決定如何處置。 */
export type PiRuntimeEvent =
  /** 子代理完成通知最終沒送達父 session；`rejected` 是控制面明確拒絕，`exhausted` 是重試用完，`unexpected` 是通知流程本身拋錯。 */
  | { readonly type: 'completion_notice_failed'; readonly parentID: string; readonly childID: string; readonly messageID: string;
      readonly attempts: number; readonly reason: 'rejected' | 'exhausted' | 'unexpected'; readonly error: string }
  /** `deliverMessage` 已回報受理之後，Pi 拒收或執行拋錯。 */
  | { readonly type: 'delivery_failed'; readonly sessionID: string; readonly messageID: string; readonly error: string };

export interface PiEngineRuntimeOptions {
  /** `translatePiConfig()` 的受管設定（provider 只能含宿主專屬變數名）。 */
  readonly config: LoadedPiConfig;
  readonly roles?: Readonly<Record<string, PiRoleDefinition>>;
  /** `roles` 的別名。 */
  readonly roleDefinitions?: Readonly<Record<string, PiRoleDefinition>>;
  /** 每個 session 的 cwd/agentDir 基底；子目錄依 sessionID 隔離。 */
  readonly rootDir: string;
  /** 唯讀 skill 工具與 skill 清單的根目錄。 */
  readonly skillRoot?: string;
  /** 產品 AGENTS.md 內容；預設不讀磁碟。 */
  readonly agentsFile?: { readonly path: string; readonly content: string };
  /** 已建立的 host extension（其 sessionHooks 必須經 runtime 查詢，或改用 createHostExtension）。 */
  readonly hostExtension?: PiHostExtensionRuntime;
  /** 以 runtime 提供的 sessionHooks 建立 host extension（Worker 接線用）。 */
  readonly createHostExtension?: (hooks: HostSessionHooks) => PiHostExtensionRuntime;
  readonly defaultAgent?: string;
  readonly retry?: { readonly maxRetries?: number; readonly baseDelayMs?: number; readonly maxAgentDelayMs?: number };
  /** 覆寫壓縮門檻與保留量；沒給的欄位依各 session 模型的 `contextWindow` 換算。 */
  readonly compaction?: Partial<HostCompactionSettings>;
  /** 上述換算用的規則：預留比例與保留量上限；省略時用定稿預設（25%、15,000 tokens）。 */
  readonly compactionRule?: CompactionRule;
  /** 工具結果回給模型前的上限（行數、UTF-8 位元組）；省略時不截斷。 */
  readonly toolOutput?: ToolOutputLimit;
  /** 完成通知喚醒父 session 的有界重試；`maxAttempts` 含第一次。 */
  readonly wakeRetry?: { readonly maxAttempts?: number; readonly baseDelayMs?: number };
  /** 沒提供時以 process warning 上報。 */
  readonly onRuntimeEvent?: (event: PiRuntimeEvent) => void;
  /** 替換 gate 之下真正發 HTTP 的一層；受管 Worker 用它接上代理與 fetch 時限，省略時用內建 adapter。 */
  readonly transport?: ModelTransport;
  readonly createSessionID?: () => string;
}

export interface CompactionRule {
  readonly reserveRatio?: number;
  readonly keepRecentTokens?: number;
}

export interface ToolOutputLimit {
  readonly maxLines: number;
  readonly maxBytes: number;
}

export interface DeliverMessageInput {
  readonly messageID?: string;
  readonly text?: string;
  readonly parts?: readonly PromptPart[];
  readonly synthetic?: boolean;
}

export interface DeliverMessageOptions { readonly signal?: AbortSignal }

export interface SessionExtensionMeta {
  readonly extensionOrder: readonly string[];
  readonly extensionErrors: readonly { readonly event: string; readonly error: string }[];
}

/** 完成通知裡 child 回覆文字的位元組上限；超過就截斷並標示。 */
export const COMPLETION_RESULT_MAX_BYTES = 16 * 1024;

// -- 內部狀態 ------------------------------------------------------------------------------------------------------

interface Deferred {
  readonly promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface OutgoingMessage {
  readonly messageID: string;
  readonly parts: PromptPart[];
  readonly text: string;
  readonly synthetic: boolean;
}

interface AcceptedMessage {
  readonly messageID: string;
  /** 實際交給 Pi 的完整文字（含 suffix）。 */
  readonly text: string;
  readonly kind: 'user' | 'custom';
  readonly epoch: number;
  /** 代管中的訊息：交給 Pi 成功即 resolve，拒收或丟棄即 reject。 */
  readonly handoff: Deferred;
}

/** 送訊受理結果。包成物件：直接回傳 promise 會被外層一併等待，代管中的訊息就受理不了。 */
interface Delivery {
  /** 只有代管中的訊息尚未完成：Pi 收下即 resolve，拒收或丟棄即 reject。 */
  readonly handoff: Promise<void>;
}

/** 已受理、Pi 還沒 `message_start` 的訊息。 */
interface PendingDelivery {
  readonly kind: 'user' | 'custom';
  readonly consumed: () => void;
}

interface ChildNotice {
  readonly description: string;
  readonly parentEpoch: number;
  /** 派工前 child 的 entry 數：只有之後的回應才是這次執行的結果。 */
  readonly sinceEntry: number;
}

interface ChildReport {
  readonly state: 'completed' | 'error' | 'interrupted';
  readonly body: string;
}

interface SessionNode {
  readonly id: string;
  readonly parentID: string | undefined;
  readonly agent: string;
  readonly title: string;
  readonly session: AgentSession;
  readonly sessionManager: SessionManager;
  readonly identity: SessionIdentityMap;
  readonly gate: ProviderGate;
  readonly hostCompaction: HostCompaction;
  readonly compaction: HostCompactionSettings;
  readonly resourceLoader: DefaultResourceLoader;
  readonly extensionErrors: Array<{ event: string; error: string }>;
  queue: Promise<unknown>;
  inFlight: number;
  aborting: boolean;
  stopped: boolean;
  running: boolean;
  epoch: number;
  readonly sentIds: Set<string>;
  settling: boolean;
  held: AcceptedMessage[];
  readonly pendingDelivery: Map<string, PendingDelivery>;
  /** 尚未送達本 session 的子代理完成通知；送完或放棄前算忙碌。 */
  readonly pendingWakes: Set<symbol>;
  /** 每次中止換新；中止時放棄等待中的交付與喚醒退避。 */
  halt: AbortController;
  /** 最近一次由本 runtime 啟動的 Pi 執行；以例外收場時為 `true`。 */
  run: Promise<boolean> | undefined;
  notify: ChildNotice | undefined;
  abortPromise: Promise<boolean> | undefined;
}

const MAX_RETRY_DELAY_MS = 4_000;
const DEFAULT_AGENT = 'coordinator';
/** 定稿 §6：預留視窗的 25% 給回覆，保留最近 15,000 tokens 原文。 */
const COMPACTION_RESERVE_RATIO = 0.25;
const COMPACTION_KEEP_RECENT_TOKENS = 15_000;
const DEFAULT_WAKE_ATTEMPTS = 4;
const DEFAULT_WAKE_DELAY_MS = 250;
const MAX_RECORDED_ERRORS = 100;
/** 傳輸或前置步驟的失敗可重試；其餘 `denied:` 是控制面明確拒絕，重試只會得到同一個答案。 */
const TRANSIENT_DENIALS: ReadonlySet<string> = new Set([
  'denied: control unavailable', 'denied: control reply', 'denied: control error', 'denied: compaction failed',
  'denied: compaction re-anchor failed', 'denied: execution still active',
]);

const HANDBACK_HINT = 'Check workbook, publications and remaining budget before deciding next step.';
const INTERRUPTED_REPORT: ChildReport = { state: 'interrupted', body: `The subagent run was interrupted and returned no final report. ${HANDBACK_HINT}` };
const FAILED_REPORT: ChildReport = { state: 'error', body: `The subagent run failed and returned no final report. ${HANDBACK_HINT}` };
const EMPTY_RESULT = 'The subagent finished without any final text.';

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  // 沒人等結果的交付失敗不能變成 unhandled rejection。
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

const isBusySession = (node: SessionNode): boolean =>
  node.session.isStreaming || node.session.isCompacting || node.session.isRetrying ||
  node.session.agent.hasQueuedMessages() || node.pendingDelivery.size > 0 || node.held.length > 0;

const abortError = (node: SessionNode, signal?: AbortSignal): Error => {
  if (signal?.aborted) return signal.reason instanceof Error ? signal.reason : new Error('aborted');
  return new Error(node.stopped ? 'session stopped' : 'session aborting');
};

const isDeliberateRejection = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (message.startsWith('denied: ') || message.startsWith('budget denied')) && !TRANSIENT_DENIALS.has(message);
};

const lastAssistant = (entries: readonly SessionEntry[]) => {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === 'message' && entry.message.role === 'assistant') return entry.message;
  }
  return undefined;
};

const textParts = (parts: readonly PromptPart[], synthetic: boolean): PromptPart[] =>
  parts.map((part) => ({ type: 'text', text: part.text, ...(synthetic ? { synthetic: true } : {}) }));

const escapeAttribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** child 的文字放進通知區塊：不能讓它提早收掉區塊或假冒另一則通知。超過上限時在字元邊界截斷。 */
function boundedResult(text: string): string {
  const bytes = Buffer.from(text.replace(/<(?=\s*\/?\s*background-result)/gi, '&lt;'), 'utf8');
  if (bytes.length <= COMPLETION_RESULT_MAX_BYTES) return bytes.toString('utf8');
  let end = COMPLETION_RESULT_MAX_BYTES;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${bytes.toString('utf8', 0, end)}\n[CTF host: result truncated to the first ${end} of ${bytes.length} bytes]`;
}

/** 本次執行的結果：完成時帶最後一則回覆文字；中斷與失敗只給固定說明，不轉述錯誤內容。 */
function childReport(entries: readonly SessionEntry[], aborted: boolean, runFailed: boolean): ChildReport {
  const last = lastAssistant(entries);
  if (aborted || last?.stopReason === 'aborted') return INTERRUPTED_REPORT;
  if (runFailed || !last || last.stopReason === 'error') return FAILED_REPORT;
  const text = last.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
  return { state: 'completed', body: text.trim() === '' ? EMPTY_RESULT : boundedResult(text) };
}

const completionNotice = (childID: string, { state, body }: ChildReport, description: string): string =>
  `<background-result kind="subagent" sessionID="${childID}" state="${state}" description="${escapeAttribute(description)}">\n${body}\n</background-result>`;

/** 小視窗把保留量收到剩餘空間的一半，否則永遠沒有可摘要的內容。 */
function compactionSettingsFor(contextWindow: number, overrides: Partial<HostCompactionSettings> = {}, rule: CompactionRule = {}): HostCompactionSettings {
  const reserveTokens = overrides.reserveTokens ?? Math.floor(contextWindow * (rule.reserveRatio ?? COMPACTION_RESERVE_RATIO));
  const keepRecentTokens = overrides.keepRecentTokens ??
    Math.min(rule.keepRecentTokens ?? COMPACTION_KEEP_RECENT_TOKENS, Math.floor(Math.max(0, contextWindow - reserveTokens) / 2));
  return { reserveTokens, keepRecentTokens };
}

/** 超過上限的文字在字元邊界截斷並標示；單行超長（受管工具回的是一行 JSON）也保留開頭。 */
function limitText(text: string, { maxLines, maxBytes }: ToolOutputLimit): string {
  const lines = text.split('\n');
  const head = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
  const bytes = Buffer.from(head, 'utf8');
  if (head === text && bytes.length <= maxBytes) return text;
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${bytes.toString('utf8', 0, end)}\n[CTF host: tool output truncated to the first ${end} of ${Buffer.byteLength(text, 'utf8')} bytes]`;
}

function assertLimits({ compaction, compactionRule, toolOutput }: PiEngineRuntimeOptions): void {
  const integer = (value: number | undefined, min: number, label: string): void => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) throw new Error(`${label} must be a ${min > 0 ? 'positive' : 'non-negative'} integer`);
  };
  integer(compaction?.reserveTokens, 1, 'compaction.reserveTokens');
  integer(compaction?.keepRecentTokens, 0, 'compaction.keepRecentTokens');
  integer(compactionRule?.keepRecentTokens, 0, 'compactionRule.keepRecentTokens');
  const ratio = compactionRule?.reserveRatio;
  if (ratio !== undefined && !(ratio > 0 && ratio < 1)) throw new Error('compactionRule.reserveRatio must be between 0 and 1');
  if (toolOutput) {
    integer(toolOutput.maxLines, 1, 'toolOutput.maxLines');
    integer(toolOutput.maxBytes, 1, 'toolOutput.maxBytes');
  }
}

/**
 * 角色取樣參數併入該 session 專屬 runtime 的模型登記，其他角色不受影響。Pi 讓思考層級參數蓋過模型層，
 * 所以兩層都要併，角色設定才一定生效。
 */
function withRoleSampling(providers: Readonly<Record<string, PiProvider>>, ref: ModelRef, sampling: SamplingParams): Readonly<Record<string, PiProvider>> {
  const provider = providers[ref.providerID];
  if (!provider) return providers;
  const models = (provider.registration.models ?? []).map((model) => {
    if (model.id !== ref.modelID || !('reasoning' in model)) return model;
    const byLevel = model.samplingParamsByThinkingLevel;
    return {
      ...model,
      samplingParams: { ...model.samplingParams, ...sampling },
      ...(byLevel ? { samplingParamsByThinkingLevel: Object.fromEntries(Object.entries(byLevel).map(([level, params]) => [level, { ...params, ...sampling }])) } : {}),
    };
  });
  return { ...providers, [ref.providerID]: { ...provider, registration: { ...provider.registration, models } } };
}

/** `dispose()` 不發 `session_shutdown`；host extension 靠它丟掉這個 session 的狀態。 */
async function shutdownSession(session: AgentSession): Promise<void> {
  try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); } catch { /* best effort */ }
  try { session.dispose(); } catch { /* best effort */ }
}

/** 角色 allowlist：只收受管 `ctf_*`；Pi 內建工具（read、bash、write…）一律不啟用，參考檔由 `skill` 工具讀。 */
export function allowedToolsForRole(agent: string, role: PiRoleDefinition): string[] {
  const tools = new Set<string>();
  for (const raw of role.allowedTools ?? []) {
    if (typeof raw !== 'string') continue;
    const name = raw.includes('.') ? `ctf_${raw.replaceAll('.', '_')}` : raw;
    if (name.startsWith('ctf_')) tools.add(name);
  }
  tools.add('skill');
  if (agent === 'coordinator') tools.add('subagent');
  return [...tools];
}

export class PiEngineRuntime implements EngineClient, SubagentDispatchPort {
  readonly app: EngineClient['app'];
  readonly session: EngineClient['session'];
  readonly sessionHooks: HostSessionHooks;
  /** 非致命失敗的近期紀錄（控制面拒絕等）；需要處置的另經 `onRuntimeEvent`。 */
  readonly errors: string[] = [];
  readonly #options: PiEngineRuntimeOptions;
  readonly #roles: Readonly<Record<string, PiRoleDefinition>>;
  readonly #host: PiHostExtensionRuntime;
  readonly #nodes = new Map<string, SessionNode>();
  readonly #tracked = new Set<string>();
  readonly #createSessionID: () => string;
  readonly #wakeRetry: { readonly maxAttempts: number; readonly baseDelayMs: number };
  /** `stopAll`／`close` 之後不再建立、派工或送訊。 */
  #closed = false;

  constructor(options: PiEngineRuntimeOptions) {
    if (!options || typeof options !== 'object') throw new Error('PiEngineRuntime options are required');
    if (!options.config || typeof options.config.model !== 'string') throw new Error('PiEngineRuntime requires a loaded Pi config');
    const roleDefinitions = options.roles ?? options.roleDefinitions;
    if (!roleDefinitions || typeof roleDefinitions !== 'object' || Object.keys(roleDefinitions).length === 0) {
      throw new Error('PiEngineRuntime requires role definitions');
    }
    if (typeof options.rootDir !== 'string' || options.rootDir === '') throw new Error('PiEngineRuntime requires rootDir');
    if (!options.hostExtension && !options.createHostExtension) throw new Error('PiEngineRuntime requires a host extension');
    this.#options = options;
    this.#roles = roleDefinitions;
    assertLimits(options);
    const { maxAttempts = DEFAULT_WAKE_ATTEMPTS, baseDelayMs = DEFAULT_WAKE_DELAY_MS } = options.wakeRetry ?? {};
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('wakeRetry.maxAttempts must be a positive integer');
    if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 0) throw new Error('wakeRetry.baseDelayMs must be a non-negative integer');
    this.#wakeRetry = { maxAttempts, baseDelayMs };
    this.#assertRoleSamplingApplies();
    this.sessionHooks = {
      agentOf: (sessionID) => this.agentOf(sessionID),
      activeAssistantMessageID: (sessionID) => this.activeAssistantMessageID(sessionID),
    };
    this.#host = options.hostExtension ?? options.createHostExtension!(this.sessionHooks);
    this.#createSessionID = options.createSessionID ?? (() => `ses_${randomUUID()}`);

    this.app = {
      agents: async (_input = {}, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: this.#agentSummaries() };
      },
      skills: async (_input = {}, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: this.#skillSummaries() };
      },
    };
    this.session = {
      create: async (input, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: await this.createSession(input) };
      },
      get: async (input, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: this.#summary(this.#requireNode(input.sessionID)) };
      },
      children: async (input, opts) => {
        opts?.signal?.throwIfAborted();
        const parent = this.#requireNode(input.sessionID);
        return { data: [...this.#nodes.values()].filter((node) => node.parentID === parent.id).map((node) => this.#summary(node)) };
      },
      status: async (_input = {}, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: this.#statusMap() };
      },
      promptAsync: async (input, opts) => {
        opts?.signal?.throwIfAborted();
        const node = this.#requireNode(input.sessionID);
        if (input.agent !== undefined && input.agent !== node.agent) throw new Error('agent mismatch');
        if (!Array.isArray(input.parts) || input.parts.length === 0 ||
          input.parts.some((part) => !part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string')) {
          throw new Error('pi_prompt: parts must be text');
        }
        const flags = input.parts.map((part) => part.synthetic === true);
        if (flags.some((flag) => flag !== flags[0])) throw new Error('pi_prompt: mixed synthetic and user parts');
        if (input.messageID !== undefined && (typeof input.messageID !== 'string' || input.messageID.length === 0)) {
          throw new Error('pi_prompt: messageID must be a non-empty string');
        }
        const synthetic = flags[0] === true;
        const delivered = await this.deliverMessage(input.sessionID, {
          ...(input.messageID !== undefined ? { messageID: input.messageID } : {}),
          parts: input.parts,
          synthetic,
        }, opts?.signal ? { signal: opts.signal } : undefined);
        return { data: { id: delivered.id } };
      },
      abort: async (input, opts) => {
        opts?.signal?.throwIfAborted();
        return { data: await this.abortSession(input.sessionID) };
      },
      compact: async (input, opts) => {
        return { data: await this.#compact(input, opts) };
      },
      messages: async (input, opts): Promise<SessionMessages> => {
        opts?.signal?.throwIfAborted();
        const node = this.#requireNode(input.sessionID);
        return normalizeSessionMessages({
          sessionID: node.id,
          agent: node.agent,
          sessionManager: node.sessionManager,
          identity: node.identity,
          ledger: node.gate.ledger,
        });
      },
    };
  }

  // -- 查詢與 session 建立 ----------------------------------------------------------------------------------------

  agentOf(sessionID: string): string | undefined {
    return this.#nodes.get(sessionID)?.agent;
  }

  activeAssistantMessageID(sessionID: string): string | undefined {
    return this.#nodes.get(sessionID)?.identity.activeAssistantMessageID();
  }

  track(sessionID: string): void {
    if (typeof sessionID === 'string' && sessionID.length > 0 && this.#nodes.has(sessionID)) this.#tracked.add(sessionID);
  }

  hasPendingDelivery(sessionID: string): boolean {
    const node = this.#nodes.get(sessionID);
    return node !== undefined && (node.pendingDelivery.size > 0 || node.held.length > 0);
  }

  extensionPaths(sessionID: string): readonly string[] {
    const node = this.#requireNode(sessionID);
    return node.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
  }

  activeTools(sessionID: string): readonly string[] {
    return this.#requireNode(sessionID).session.getActiveToolNames();
  }

  /** 本 session 實際使用的壓縮門檻與保留量。 */
  compactionSettings(sessionID: string): Readonly<HostCompactionSettings> {
    return this.#requireNode(sessionID).compaction;
  }

  /** 各 session（含子代理）gate 帳本的快照，以 sessionID 為鍵：供宿主稽核拒絕與逾時的細節；`close()` 之後為空。 */
  gateLedgers(): Record<string, GateRequestLedger> {
    return Object.fromEntries([...this.#nodes].map(([sessionID, node]) => [sessionID, structuredClone(node.gate.ledger)]));
  }

  sessionMeta(sessionID: string): SessionExtensionMeta {
    const node = this.#requireNode(sessionID);
    return { extensionOrder: this.extensionPaths(sessionID), extensionErrors: [...node.extensionErrors] };
  }

  async createSession(input: { title?: string; agent?: string; parentID?: string; id?: string }): Promise<SessionSummary> {
    const agent = input.agent ?? this.#options.defaultAgent ?? DEFAULT_AGENT;
    const role = this.#roles[agent];
    if (!role) throw new Error(`unknown agent: ${agent}`);
    if (typeof role.systemPrompt !== 'string') throw new Error(`role ${agent} has no systemPrompt`);
    const parent = input.parentID !== undefined ? this.#requireNode(input.parentID) : undefined;
    const parentEpoch = parent?.epoch;
    // 建立過程有多個 await：期間的 stopAll 與父 session 中止都要讓建立失敗。
    const assertStillWanted = (): void => {
      this.#assertOpen();
      if (parent && (parent.stopped || parent.aborting || parent.epoch !== parentEpoch)) throw new Error('denied: parent session stopped');
    };
    assertStillWanted();
    const sessionID = input.id ?? this.#createSessionID();
    if (typeof sessionID !== 'string' || sessionID.length === 0) throw new Error('invalid session id');
    if (this.#nodes.has(sessionID)) throw new Error(`session already exists: ${sessionID}`);
    const title = input.title ?? sessionID;

    const root = resolve(this.#options.rootDir);
    const cwd = join(root, sessionID, 'cwd');
    const agentDir = join(root, sessionID, 'agent');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const identity = new SessionIdentityMap();
    const sessionManager = SessionManager.inMemory(cwd, { id: sessionID });
    if (sessionManager.getSessionId() !== sessionID) throw new Error('pi session id does not match host sessionID');

    const ref = this.#modelRefOf(agent, role);
    const sampling = this.#options.config.agents[agent]?.samplingParams;
    const requestContext = (): RequestContextFacts => this.#requestContext(identity, sessionManager);
    const { runtime, gate } = await createSessionModelRuntime({
      sessionID,
      providers: sampling ? withRoleSampling(this.#options.config.providers, ref, sampling) : this.#options.config.providers,
      port: this.#host.gatePort,
      requestContext,
      identity,
      ...(this.#options.transport ? { transport: this.#options.transport } : {}),
    });

    const model = runtime.getModel(ref.providerID, ref.modelID);
    if (!model || !gate.admits(model)) throw blocked(`model ${ref.providerID}/${ref.modelID} is not managed`);
    const thinkingLevel: ThinkingLevel = role.thinkingLevel ?? ((ref.variant as ThinkingLevel | undefined) ?? 'off');
    const compaction = compactionSettingsFor(model.contextWindow, this.#options.compaction, this.#options.compactionRule);
    const hostCompaction = new HostCompaction({ sessionID, gate, port: this.#host.compactionPort, settings: compaction });

    const maxRetries = Math.max(0, this.#options.retry?.maxRetries ?? 0);
    const maxAgentDelayMs = Math.max(0, Math.min(this.#options.retry?.maxAgentDelayMs ?? MAX_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS));
    const settingsManager = SettingsManager.inMemory({
      retry: {
        enabled: maxRetries > 0,
        maxRetries,
        ...(this.#options.retry?.baseDelayMs !== undefined ? { baseDelayMs: this.#options.retry.baseDelayMs } : {}),
        maxAgentDelayMs,
        provider: { maxRetries: 0 },
      },
      compaction: { enabled: false, ...compaction },
      cacheWarming: 'off',
    });

    let node!: SessionNode;
    const toolOutput = this.#options.toolOutput;
    const runtimeHooks: ExtensionFactory = (pi) => {
      // 掛在最前面的 extension：host extension 回報控制面與附加內容時看到的是截斷後的結果。
      if (toolOutput) pi.on('tool_result', (event) => {
        let truncated = false;
        const content = event.content.map((part) => {
          if (part.type !== 'text') return part;
          const text = limitText(part.text, toolOutput);
          truncated ||= text !== part.text;
          return { ...part, text };
        });
        return truncated ? { content } : undefined;
      });
      pi.on('message_start', (event) => {
        if (event.message.role !== 'assistant') return;
        identity.beginAssistantMessage(sessionManager.getEntries().length);
      });
      pi.on('turn_end', (event) => {
        if (event.message.role !== 'assistant') return;
        identity.completeTurn({ messageEntryId: event.messageEntryId, toolResultEntryIds: event.toolResultEntryIds });
      });
      pi.on('tool_execution_start', (event) => {
        try { identity.setLiveTool(event.toolCallId, { input: event.args }); } catch { /* no active assistant message */ }
      });
      pi.on('tool_execution_end', (event) => {
        try { identity.finishTool(event.toolCallId); } catch { /* no active assistant message */ }
      });
      // 必須是全域第一個 agent_settled handler：Pi 從發出事件起就把訊息延後，clearQueue／abort 清不到。
      pi.on('agent_settled', () => { node.settling = true; });
    };
    const extensionFactories: InlineExtension[] = [
      {
        name: 'gate',
        factory: async (pi) => {
          runtimeHooks(pi);
          await gate.extension(pi);
        },
      },
      { name: 'host-compaction', factory: hostCompaction.extension },
      { name: 'host-extension', factory: this.#host.extensionFactory },
    ];
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noContextFiles: true,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      noSkills: true,
      disabledBuiltinExtensions: ['codemode', 'mcp', 'tool-search'],
      systemPrompt: role.systemPrompt,
      appendSystemPrompt: [],
      agentsFilesOverride: () => ({ agentsFiles: this.#options.agentsFile ? [{ path: this.#options.agentsFile.path, content: this.#options.agentsFile.content }] : [] }),
      additionalSkillPaths: this.#options.skillRoot ? [this.#options.skillRoot] : [],
      extensionFactories,
    });
    await resourceLoader.reload();
    const loadedExtensions = resourceLoader.getExtensions();
    if (loadedExtensions.errors.length > 0) {
      throw new Error(`extension load errors: ${JSON.stringify(loadedExtensions.errors)}`);
    }

    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: allowedToolsForRole(agent, role),
    });
    const extensionErrors: Array<{ event: string; error: string }> = [];
    node = {
      id: sessionID,
      parentID: input.parentID,
      agent,
      title,
      session,
      sessionManager,
      identity,
      gate,
      hostCompaction,
      compaction,
      resourceLoader,
      extensionErrors,
      queue: Promise.resolve(),
      inFlight: 0,
      aborting: false,
      stopped: false,
      running: false,
      epoch: 0,
      sentIds: new Set(),
      settling: false,
      held: [],
      pendingDelivery: new Map(),
      pendingWakes: new Set(),
      halt: new AbortController(),
      run: undefined,
      notify: undefined,
      abortPromise: undefined,
    };
    // agentOf 必須在 bindExtensions（session_start）之前可查：coordinator 的 subagent 工具在 session_start 才註冊。
    this.#nodes.set(sessionID, node);
    this.#tracked.add(sessionID);
    session.subscribe((event) => this.#onSessionEvent(node, event));
    try {
      await session.bindExtensions({ onError: (error) => { extensionErrors.push({ event: error.event, error: error.error }); } });
      // Pi 把 session_start 的例外只送給 onError；缺了它註冊的工具與狀態，這個 session 不能用。
      if (extensionErrors.length > 0) {
        throw new Error(`extension start errors: ${extensionErrors.map((item) => `${item.event}: ${item.error}`).join('; ')}`);
      }
      assertStillWanted();
    } catch (error) {
      await this.#drop(node);
      throw error;
    }
    return this.#summary(node);
  }

  // -- 送訊與中止 ------------------------------------------------------------------------------------------------

  /**
   * 唯一送訊入口：序列化、冪等、prepareForDelivery → messagePort → Pi；agent_settled 期間由 registry 代管。
   * Pi 在寫入前拒收就 reject；代管中的訊息先回受理，之後的失敗經 `onRuntimeEvent`（child 另補錯誤通知）。
   */
  deliverMessage(sessionID: string, input: DeliverMessageInput, options?: DeliverMessageOptions): Promise<{ id: string }> {
    const node = this.#requireNode(sessionID);
    let parts: PromptPart[];
    let text: string;
    let synthetic: boolean;
    try {
      if (input.parts !== undefined) {
        if (!Array.isArray(input.parts) || input.parts.length === 0 ||
          input.parts.some((part) => !part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string')) {
          throw new Error('pi_prompt: parts must be text');
        }
        const flags = input.parts.map((part) => part.synthetic === true);
        if (flags.some((flag) => flag !== flags[0])) throw new Error('pi_prompt: mixed synthetic and user parts');
        synthetic = input.synthetic ?? flags[0] === true;
        parts = textParts(input.parts, synthetic);
        text = parts.map((part) => part.text).join('\n');
      } else if (typeof input.text === 'string') {
        synthetic = input.synthetic === true;
        parts = [{ type: 'text', text: input.text, ...(synthetic ? { synthetic: true } : {}) }];
        text = input.text;
      } else {
        throw new Error('pi_prompt: text or parts are required');
      }
      if (input.messageID !== undefined && (typeof input.messageID !== 'string' || input.messageID.length === 0)) {
        throw new Error('pi_prompt: messageID must be a non-empty string');
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const messageID = input.messageID ?? createMessageID();
    const epoch = node.epoch;
    return this.#deliver(node, { messageID, parts, text, synthetic }, options?.signal).then(({ handoff }) => {
      // 中止丟棄的代管訊息不算失敗。
      handoff.catch((error: unknown) => { if (node.epoch === epoch && !this.#closed) this.#refusedAfterAccept(node, messageID, error); });
      return { id: messageID };
    });
  }

  /** 與送訊排同一條佇列；忙碌中什麼都不做（同一次執行內不清除前置失敗，也不壓縮）。 */
  async prepareForDelivery(sessionID: string): Promise<void> {
    const node = this.#requireNode(sessionID);
    if (this.#halted(node)) throw abortError(node);
    const epoch = node.epoch;
    await this.#enqueue(node, async () => {
      if (this.#halted(node) || node.epoch !== epoch) throw abortError(node);
      if (node.settling || isBusySession(node)) return;
      await node.hostCompaction.prepareForDelivery(node.session);
    });
  }

  abortCompaction(sessionID: string): void {
    this.#nodes.get(sessionID)?.hostCompaction.abort();
  }

  abortHostCompaction(sessionID: string): void {
    this.abortCompaction(sessionID);
  }

  /**
   * 固定順序：同步遞增 epoch／拒絕新送訊與 markInterrupted → 先呼叫 session.abort() 取 promise → hostCompaction.abort()
   * → 同步清 Pi 佇列、held、pendingDelivery 與未消費 trigger → closeSegment → await。子 session 一併停止且不喚醒父。
   */
  abortSession(sessionID: string): Promise<boolean> {
    const node = this.#requireNode(sessionID);
    return this.#abortNode(node);
  }

  async stopAll(): Promise<void> {
    this.#closed = true;
    const all = [...this.#nodes.values()];
    for (const node of all) { node.stopped = true; node.notify = undefined; }
    await Promise.all(all.map((node) => this.#abortNode(node)));
  }

  async close(): Promise<void> {
    await this.stopAll();
    await Promise.all([...this.#nodes.values()].map((node) => shutdownSession(node.session)));
    this.#nodes.clear();
    this.#tracked.clear();
  }

  // -- subagent ---------------------------------------------------------------------------------------------------

  dispatchSubagent(parentID: string, callID: string, agent: string, description: string, prompt: string, sessionID?: string, signal?: AbortSignal): Promise<{ sessionID: string }> {
    return this.dispatch({ parentID, callID, agent, description, prompt, ...(sessionID !== undefined ? { sessionID } : {}) }, signal);
  }

  /** 背景派發／續接 child；立即在父 liveToolStates 寫下 running part（早於 tool.after），不等 child 完成即返回。 */
  async dispatch(request: SubagentDispatchRequest, signal?: AbortSignal): Promise<{ sessionID: string }> {
    signal?.throwIfAborted();
    this.#assertOpen();
    const parent = this.#requireNode(request.parentID);
    if (parent.agent !== 'coordinator') throw new Error('denied: subagent is only available to the coordinator');
    if (parent.stopped || parent.aborting) throw new Error('denied: parent session stopped');
    const parentEpoch = parent.epoch;
    let child: SessionNode;
    if (request.sessionID !== undefined) {
      child = this.#requireNode(request.sessionID);
      if (child.parentID !== parent.id) throw new Error('session not owned');
      if (child.agent !== request.agent) throw new Error('session role mismatch');
      if (child.running || isBusySession(child) || child.notify !== undefined) throw new Error('denied: execution still active');
    } else {
      const summary = await this.createSession({ agent: request.agent, parentID: parent.id, title: request.description });
      child = this.#requireNode(summary.id);
      if (this.#halted(parent) || parent.epoch !== parentEpoch) {
        await this.#drop(child);
        throw new Error('denied: parent session stopped');
      }
    }
    const input = { agent: request.agent, description: request.description, prompt: request.prompt, ...(request.sessionID !== undefined ? { sessionID: request.sessionID } : {}) };
    // §3.4 row 5：父訊息的 subagent part 在 child 首次 hook 前就必須看得到 child session id。
    // 直接由宿主呼叫 dispatch 而父尚無 active assistant 時沒有可附掛的 part，仍允許派發。
    try { parent.identity.setLiveTool(request.callID, { input, metadata: { sessionID: child.id } }); } catch { /* no active assistant message */ }
    const notice: ChildNotice = { description: request.description, parentEpoch, sinceEntry: child.sessionManager.getEntries().length };
    child.notify = notice;
    try {
      await this.deliverMessage(child.id, { text: request.prompt }, signal ? { signal } : undefined);
    } catch (error) {
      // 只撤銷本次登記的通知：這次投遞被中止後，同一 child 可能已續接派工並登記了新的。
      if (child.notify === notice) child.notify = undefined;
      throw error;
    }
    return { sessionID: child.id };
  }

  // -- 內部：送訊 ------------------------------------------------------------------------------------------------

  /** 回傳的 promise 只在訊息完全沒被受理時 reject。 */
  #deliver(node: SessionNode, outgoing: OutgoingMessage, signal?: AbortSignal): Promise<Delivery> {
    const { messageID, parts, text, synthetic } = outgoing;
    this.#tracked.add(node.id);
    const handedOver: Delivery = { handoff: Promise.resolve() };
    // 已寫進 transcript 的訊息重送一律冪等（child 仍在執行時也是）；交付中的走佇列拿最後結果。
    if (node.sentIds.has(messageID) && !node.pendingDelivery.has(messageID)) return Promise.resolve(handedOver);
    const kind: 'user' | 'custom' = synthetic ? 'custom' : 'user';
    const epoch = node.epoch;
    const refused = this.#halted(node);
    const stale = (): boolean => refused || this.#halted(node) || node.epoch !== epoch || signal?.aborted === true;
    const childBusy = (): boolean => node.parentID !== undefined && (node.running || isBusySession(node));
    if (childBusy()) return Promise.reject(new Error('denied: execution still active'));
    if (refused) return Promise.reject(abortError(node, signal));
    return this.#enqueue(node, async (): Promise<Delivery> => {
      if (stale()) throw abortError(node, signal);
      if (node.sentIds.has(messageID)) return handedOver;
      if (childBusy()) throw new Error('denied: execution still active');
      try {
        await node.hostCompaction.prepareForDelivery(node.session);
      } catch (error) {
        if (stale()) throw abortError(node, signal);
        throw error;
      }
      if (stale()) throw abortError(node, signal);
      let accepted: IncomingMessageAcceptance;
      try {
        accepted = await this.#host.messagePort.onIncomingMessage(node.id, { agent: node.agent, messageID, parts, synthetic });
      } catch (error) {
        if (stale()) throw abortError(node, signal);
        throw error;
      }
      if (stale()) throw abortError(node, signal);
      node.sentIds.add(messageID);
      const finalText = accepted.suffix.length > 0 ? [text, ...accepted.suffix].join('\n\n') : text;
      const message: AcceptedMessage = { messageID, text: finalText, kind, epoch, handoff: deferred() };
      if (node.settling || node.held.length > 0) {
        node.pendingDelivery.set(messageID, { kind, consumed: () => undefined });
        node.held.push(message);
        return { handoff: message.handoff.promise };
      }
      try {
        await this.#hand(node, message);
      } catch (error) {
        if (stale()) throw abortError(node, signal);
        throw error;
      }
      return handedOver;
    });
  }

  #send(node: SessionNode, { messageID, text, kind }: AcceptedMessage): Promise<void> {
    if (kind === 'custom') {
      node.identity.queueTrigger({ messageID, kind: 'synthetic', channel: 'custom', text });
      return node.session.sendCustomMessage({
        customType: SYNTHETIC_CUSTOM_TYPE,
        content: text,
        display: false,
        details: { hostMessageId: messageID },
      }, { triggerTurn: true, deliverAs: 'steer' });
    }
    node.identity.queueTrigger({ messageID, kind: 'user', channel: 'user', text });
    return node.session.sendUserMessage(text, { deliverAs: 'steer' });
  }

  /**
   * 交給 Pi。返回代表 Pi 已接下（`message_start` 已到，或已排進進行中的執行）；在此之前拒收就撤銷登記並
   * reject，同一 messageID 可重送。同一 session 的呼叫由佇列序列化。
   */
  async #hand(node: SessionNode, message: AcceptedMessage): Promise<void> {
    const session = node.session;
    const startsRun = !session.isStreaming;
    const consumed = deferred();
    let written = false;
    node.pendingDelivery.set(message.messageID, { kind: message.kind, consumed: () => { written = true; consumed.resolve(); } });
    type Sent = { readonly failed: false } | { readonly failed: true; readonly error: unknown };
    const settled: Promise<Sent> = this.#send(node, message).then(() => ({ failed: false }), (error: unknown) => ({ failed: true, error }));
    if (startsRun) node.run = settled.then((outcome) => outcome.failed);
    const halt = node.halt.signal;
    const halted = deferred();
    halt.addEventListener('abort', halted.resolve, { once: true });
    const outcome = await Promise.race<Sent | undefined>([consumed.promise.then(() => undefined), halted.promise.then(() => undefined), settled]);
    halt.removeEventListener('abort', halted.resolve);
    if (written) {
      void settled.then((result) => { if (result.failed) this.#runFailed(node, message.messageID, result.error); });
      // 讓這次請求先送出，下一則排隊訊息才以 steer 進入同一次執行。
      await yieldTurn();
      return;
    }
    // 中止已清掉佇列與登記。
    if (halt.aborted) throw abortError(node);
    if (outcome?.failed) {
      this.#revoke(node, message.messageID);
      throw outcome.error;
    }
    // 已返回但還沒寫入：排在進行中執行的佇列裡。
    if (session.isStreaming || session.agent.hasQueuedMessages()) return;
    this.#revoke(node, message.messageID);
    throw new Error('pi did not accept the message');
  }

  /** Pi 沒收下的訊息：撤銷本次全部登記，重送時當新訊息。 */
  #revoke(node: SessionNode, messageID: string): void {
    node.pendingDelivery.delete(messageID);
    node.identity.discardTrigger(messageID);
    node.sentIds.delete(messageID);
  }

  /** 訊息已寫入後執行才拋錯：保留去重記號（重送不可再跑一次）；child 的通知另由 `node.run` 判為 error。 */
  #runFailed(node: SessionNode, messageID: string, error: unknown): void {
    this.#report({ type: 'delivery_failed', sessionID: node.id, messageID, error: describeError(error) });
  }

  #refusedAfterAccept(node: SessionNode, messageID: string, error: unknown): void {
    this.#report({ type: 'delivery_failed', sessionID: node.id, messageID, error: describeError(error) });
    // 派工已回報成功的 child 沒有執行就沒有結算事件：補一次錯誤通知。
    const notice = node.notify;
    if (!notice) return;
    node.notify = undefined;
    this.#startWake(node, notice, Promise.resolve(FAILED_REPORT));
  }

  #release(node: SessionNode): void {
    if (node.held.length === 0) return;
    void this.#enqueue(node, async () => {
      while (!node.settling && !node.aborting && !node.stopped && node.held.length > 0) {
        const message = node.held.shift()!;
        if (message.epoch !== node.epoch) {
          node.pendingDelivery.delete(message.messageID);
          message.handoff.reject(abortError(node));
          continue;
        }
        try {
          await this.#hand(node, message);
          message.handoff.resolve();
        } catch (error) {
          message.handoff.reject(error);
        }
      }
    }).catch((error: unknown) => { this.#record(`${node.id}: ${describeError(error)}`); });
  }

  // -- 內部：事件與子代理通知 ------------------------------------------------------------------------------------

  #onSessionEvent(node: SessionNode, event: Parameters<Parameters<AgentSession['subscribe']>[0]>[0]): void {
    if (event.type === 'message_start') {
      this.#consume(node, event.message);
      return;
    }
    if (event.type === 'agent_start') {
      node.running = true;
      return;
    }
    if (event.type !== 'agent_settled') return;
    node.running = false;
    // 先排解除代管：下面任何一步拋錯都不能讓 session 永遠忙碌。
    // Pi 在 extension handler 與 subscriber 都返回後才離開收尾；queueMicrotask 一定排在其後（不可用 setImmediate）。
    queueMicrotask(() => {
      if (!node.settling) return;
      node.settling = false;
      this.#release(node);
    });
    try {
      const entries = node.sessionManager.getEntries();
      node.identity.reconcile(entries);
      node.identity.closeSegment(segmentOutcome({ aborted: event.aborted, stopReason: lastAssistant(entries)?.stopReason }), entries);
    } catch (error) {
      this.#record(`${node.id}: ${describeError(error)}`);
    }
    const notice = node.notify;
    // 派工訊息還沒寫入就結算代表 Pi 沒收下它：由 dispatch 以拒絕收場，不另發通知。
    if (!notice || node.pendingDelivery.size > 0) return;
    node.notify = undefined;
    this.#startWake(node, notice, this.#settledReport(node, notice, event.aborted));
  }

  #consume(node: SessionNode, message: AgentMessage): void {
    let messageID: unknown;
    if (message.role === 'custom') {
      const details = message.details;
      messageID = typeof details === 'object' && details !== null && 'hostMessageId' in details ? details.hostMessageId : undefined;
    } else if (message.role === 'user') {
      messageID = [...node.pendingDelivery].find(([, pending]) => pending.kind === 'user')?.[0];
    }
    if (typeof messageID !== 'string') return;
    const pending = node.pendingDelivery.get(messageID);
    node.pendingDelivery.delete(messageID);
    pending?.consumed();
  }

  async #settledReport(child: SessionNode, notice: ChildNotice, aborted: boolean): Promise<ChildReport> {
    // 兩者都在 await 之前取值：之後 child 可能被續接。
    const entries = child.sessionManager.getEntries().slice(notice.sinceEntry);
    const run = child.run;
    return childReport(entries, aborted, run ? await run : false);
  }

  #wakeable(parent: SessionNode, epoch: number): boolean {
    return !this.#halted(parent) && parent.epoch === epoch;
  }

  #startWake(child: SessionNode, notice: ChildNotice, report: Promise<ChildReport>): void {
    const parent = child.parentID === undefined ? undefined : this.#nodes.get(child.parentID);
    if (!parent || !this.#wakeable(parent, notice.parentEpoch)) return;
    const token = Symbol(child.id);
    parent.pendingWakes.add(token);
    void this.#wake(parent, child.id, notice, report).finally(() => { parent.pendingWakes.delete(token); });
  }

  /**
   * 完成通知沿用同一 messageID 有界重試（控制面與 sentIds 都以它冪等）；控制面明確拒絕不重試。最終失敗一律上報事件，
   * 流程本身拋錯也一樣：宿主只接得到事件。本方法不 reject。
   */
  async #wake(parent: SessionNode, childID: string, { parentEpoch: epoch, description }: ChildNotice, report: Promise<ChildReport>): Promise<void> {
    const messageID = createMessageID();
    const { maxAttempts, baseDelayMs } = this.#wakeRetry;
    let attempts = 0;
    const failed = (reason: 'rejected' | 'exhausted' | 'unexpected', error: unknown): void => {
      this.#report({ type: 'completion_notice_failed', parentID: parent.id, childID, messageID, attempts, reason, error: describeError(error) });
    };
    try {
      const text = completionNotice(childID, await report, description);
      while (this.#wakeable(parent, epoch)) {
        // 掛著前置失敗記號的執行會在下一次模型呼叫被 gate 拒絕（§9.2 #7：同一次執行內不清），排進去的通知
        // 不會有模型回合處理；本通知自己投遞失敗也會留下記號。等它收束後再送，由送訊入口照規定清除並喚起新回合。
        if (this.#host.gatePort.hasPendingFailure(parent.id)) {
          await parent.run;
          // 等待期間父可能已中止；不可喚醒中止過的 session。
          if (!this.#wakeable(parent, epoch)) return;
        }
        const halt = parent.halt.signal;
        attempts += 1;
        try {
          const { handoff } = await this.#deliver(parent, { messageID, text, synthetic: true, parts: [{ type: 'text', text, synthetic: true }] });
          await handoff;
          return;
        } catch (error) {
          if (!this.#wakeable(parent, epoch)) return;
          const rejected = isDeliberateRejection(error);
          if (rejected || attempts >= maxAttempts) {
            failed(rejected ? 'rejected' : 'exhausted', error);
            return;
          }
          await pause(Math.min(baseDelayMs * 2 ** (attempts - 1), MAX_RETRY_DELAY_MS), undefined, { signal: halt }).catch(() => undefined);
        }
      }
    } catch (error) {
      failed('unexpected', error);
    }
  }

  // -- 內部：中止與壓縮------------------------------------------------------------------------------------------

  #abortNode(node: SessionNode): Promise<boolean> {
    if (node.abortPromise) return node.abortPromise;
    node.aborting = true;
    node.epoch += 1;
    node.notify = undefined;
    node.pendingWakes.clear();
    node.halt.abort();
    node.halt = new AbortController();
    for (const child of this.#nodes.values()) if (child.parentID === node.id) child.notify = undefined;
    const entries = node.sessionManager.getEntries();
    node.identity.markInterrupted(entries);
    const aborting = node.session.abort();
    node.hostCompaction.abort();
    node.session.clearQueue();
    // 還沒寫進 transcript 的訊息永遠不會寫入了：撤銷去重記號，同一 messageID 可重送。
    for (const messageID of node.pendingDelivery.keys()) node.sentIds.delete(messageID);
    for (const held of node.held.splice(0)) held.handoff.reject(abortError(node));
    node.pendingDelivery.clear();
    node.identity.clearPendingTriggers(node.sessionManager.getEntries());
    const active = node.running || node.session.isStreaming || node.session.isCompacting || node.session.isRetrying;
    if (!active) node.identity.closeSegment('interrupted', entries);
    const children = [...this.#nodes.values()].filter((child) => child.parentID === node.id);
    const childAborts = children.map((child) => this.#abortNode(child));
    const promise = (async () => {
      try { await aborting; } catch { /* abort settles the session even when a hook throws */ }
      await Promise.allSettled(childAborts);
      // 執行中的中止由 agent_settled 在 Pi 寫完中止產物後切段；收尾中（settling）則由 subscriber 依實際結果切段。
      if (!node.running && !node.settling) node.identity.closeSegment('interrupted', node.sessionManager.getEntries());
      node.aborting = false;
      node.abortPromise = undefined;
      return true;
    })();
    node.abortPromise = promise;
    return promise;
  }

  async #compact(input: { sessionID: string; id?: string }, opts?: CallOptions): Promise<CompactOutcome> {
    const node = this.#requireNode(input.sessionID);
    const id = input.id ?? createMessageID();
    if (typeof id !== 'string' || id.length === 0) throw new Error('pi_compact: id must be a non-empty string');
    const signal = opts?.signal;
    const notSent: CompactOutcome = { state: 'not_sent', id, reason: 'aborted' };
    if (signal?.aborted) return notSent;
    // `session.compact()` 會先中止進行中的執行：忙碌時一律拒絕。
    if (this.#halted(node) || node.inFlight > 0 || node.settling || isBusySession(node)) throw new Error('session is busy');
    const epoch = node.epoch;
    // 佔住送訊佇列：壓縮期間受理的訊息排在後面，不與壓縮競爭 Pi。
    return this.#enqueue(node, async () => {
      if (signal?.aborted || this.#halted(node) || node.epoch !== epoch) return notSent;
      if (node.settling || isBusySession(node)) throw new Error('session is busy');
      const onAbort = () => {
        node.session.abortCompaction();
        node.hostCompaction.abort();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await node.session.compact();
        return { state: 'enqueued', id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/^(Already compacted|Nothing to compact)/.test(message)) return { state: 'enqueued', id };
        const aborted = signal?.aborted === true || node.aborting || node.stopped || node.epoch !== epoch;
        return { state: 'unknown', id, reason: aborted ? 'aborted' : 'error' };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
  }

  // -- 內部：小工具 ----------------------------------------------------------------------------------------------

  /** 每個 session 一條佇列；`inFlight` 在呼叫端拿到結果之前就歸零。 */
  #enqueue<T>(node: SessionNode, task: () => Promise<T>): Promise<T> {
    node.inFlight += 1;
    const run = node.queue.then(task).finally(() => { node.inFlight -= 1; });
    node.queue = run.catch(() => undefined);
    return run;
  }

  async #drop(node: SessionNode): Promise<void> {
    this.#nodes.delete(node.id);
    this.#tracked.delete(node.id);
    await shutdownSession(node.session);
  }

  #halted(node: SessionNode): boolean {
    return this.#closed || node.stopped || node.aborting;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('runtime stopped');
  }

  #record(message: string): void {
    this.errors.push(message);
    if (this.errors.length > MAX_RECORDED_ERRORS) this.errors.shift();
  }

  #report(event: PiRuntimeEvent): void {
    const target = event.type === 'completion_notice_failed' ? event.parentID : event.sessionID;
    const summary = `${event.type} ${target}: ${event.error}`;
    this.#record(summary);
    try {
      if (this.#options.onRuntimeEvent) this.#options.onRuntimeEvent(event);
      else process.emitWarning(summary, 'PiEngineRuntime');
    } catch (error) {
      this.#record(`runtime event sink failed: ${describeError(error)}`);
    }
  }

  #requireNode(sessionID: string): SessionNode {
    const node = typeof sessionID === 'string' ? this.#nodes.get(sessionID) : undefined;
    if (!node) throw new Error(`unknown session: ${String(sessionID)}`);
    return node;
  }

  #summary(node: SessionNode): SessionSummary {
    return {
      id: node.id,
      ...(node.parentID !== undefined ? { parentID: node.parentID } : {}),
      agent: node.agent,
      title: node.title,
    };
  }

  #statusMap(): SessionStatusMap {
    const data: SessionStatusMap = {};
    for (const id of this.#tracked) {
      const node = this.#nodes.get(id);
      if (!node) continue;
      const busy = isBusySession(node) || node.inFlight > 0 || node.pendingWakes.size > 0;
      data[id] = { type: busy ? 'busy' : 'idle' };
    }
    return data;
  }

  #modelRefOf(agent: string, role: PiRoleDefinition): ModelRef {
    return parseModelRef(role.model ?? this.#options.config.agents[agent]?.model ?? this.#options.config.model);
  }

  /** 角色取樣參數能否生效在設定期就確定，不靜默忽略：沒有這個角色、或 anthropic 不套用，一律拒絕。 */
  #assertRoleSamplingApplies(): void {
    for (const [agent, settings] of Object.entries(this.#options.config.agents)) {
      if (!settings.samplingParams) continue;
      const role = Object.hasOwn(this.#roles, agent) ? this.#roles[agent] : undefined;
      if (!role) throw blocked(`agents.${agent}.samplingParams targets a role that is not defined`);
      const api = this.#options.config.providers[this.#modelRefOf(agent, role).providerID]?.registration.api;
      if (api === 'anthropic-messages') throw blocked(`agents.${agent}.samplingParams is ignored by anthropic-messages`);
    }
  }

  #agentSummaries(): AgentSummary[] {
    return Object.entries(this.#roles).map(([id, role]) => {
      const modelRef = role.model ?? this.#options.config.agents[id]?.model;
      let model: AgentSummary['model'];
      if (modelRef !== undefined) {
        const ref = parseModelRef(modelRef);
        model = { providerID: ref.providerID, modelID: ref.modelID };
      }
      return {
        id,
        name: role.name ?? id,
        mode: role.mode ?? (id === 'coordinator' ? 'primary' : 'subagent'),
        hidden: role.hidden === true,
        ...(model !== undefined ? { model } : {}),
      };
    });
  }

  #skillSummaries(): SkillSummary[] {
    const root = this.#options.skillRoot;
    if (!root) return [];
    const base = resolve(root);
    if (!existsSync(base) || !statSync(base).isDirectory()) return [];
    const skills: SkillSummary[] = [];
    for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const dir = join(base, entry.name);
      const file = join(dir, 'SKILL.md');
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      let name = entry.name;
      try {
        const head = readFileSync(file, 'utf8').slice(0, 4096);
        const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
        const line = match?.[1]?.split(/\r?\n/).find((item) => /^name:\s*/.test(item));
        const parsed = line?.replace(/^name:\s*/, '').trim();
        if (parsed) name = parsed;
      } catch { /* fall back to directory name */ }
      skills.push({ id: name, name, location: file });
    }
    return skills;
  }

  /** 觸發身分取完整紀錄裡最後一個：中途壓縮把它移出投影後，仍是同一次執行。 */
  #requestContext(identity: SessionIdentityMap, sessionManager: SessionManager): RequestContextFacts {
    const entries = sessionManager.getEntries();
    identity.reconcile(entries);
    const triggerOf = (entryID: string): string | undefined => {
      const binding = identity.bindingOf(entryID);
      return binding?.kind === 'user' || binding?.kind === 'synthetic' ? binding.hostID : undefined;
    };
    const projected = sessionManager.buildSessionProjection().entries.flatMap((item) => triggerOf(item.sourceEntry.id) ?? []);
    const messageID = entries.map((entry) => triggerOf(entry.id)).findLast((id) => id !== undefined);
    return { ...(messageID !== undefined ? { messageID } : {}), requestMessageIDs: [...new Set(projected)] };
  }
}
