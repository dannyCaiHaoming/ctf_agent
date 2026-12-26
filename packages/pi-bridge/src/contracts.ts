/**
 * Pi 橋接層的純型別契約。資料形狀沿用 launcher 與控制面現在使用的那一套（原由 opencode-bridge 提供），
 * 但不匯入 OpenCode；呼叫端切換時只需改匯入來源。
 * 本檔只能有型別宣告（`repo-boundaries` 守住）：host、extension 與測試都可匯入而不帶入任何執行期相依。
 */
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

// ---------------------------------------------------------------------------------------------------------------
// 引擎客戶端
// ---------------------------------------------------------------------------------------------------------------

export interface CallOptions { signal?: AbortSignal; /** 相容既有呼叫端；任何失敗一律 throw。 */ throwOnError?: boolean }
export interface Result<T> { data: T }
export interface PromptPart { type: 'text'; text: string; synthetic?: boolean }
export interface AgentSummary { id: string; name: string; mode: string; hidden: boolean; model?: { providerID: string; modelID: string } }
export interface SkillSummary { id: string; name: string; location: string }
export interface SessionSummary { id: string; parentID?: string; agent?: string; title?: string }
export type SessionStatusMap = Record<string, { type: 'busy' | 'idle' }>;
/** `enqueued` 只表示壓縮已受理，不代表已執行完成。 */
export type CompactOutcome =
  | { state: 'enqueued'; id: string }
  | { state: 'not_sent'; id: string; reason: 'aborted' }
  | { state: 'unknown'; id: string; reason: 'aborted' | 'error' };

export interface EngineClient {
  /** 把 session 納入 `session.status` 的檢查範圍（root 與被喚醒的父 session）。 */
  track: (sessionID: string) => void;
  app: {
    agents: (input?: Record<string, never>, opts?: CallOptions) => Promise<Result<AgentSummary[]>>;
    skills: (input?: Record<string, never>, opts?: CallOptions) => Promise<Result<SkillSummary[]>>;
  };
  session: {
    create: (input: { title?: string; agent?: string; parentID?: string }, opts?: CallOptions) => Promise<Result<SessionSummary>>;
    get: (input: { sessionID: string }, opts?: CallOptions) => Promise<Result<SessionSummary>>;
    children: (input: { sessionID: string }, opts?: CallOptions) => Promise<Result<SessionSummary[]>>;
    status: (input?: Record<string, never>, opts?: CallOptions) => Promise<Result<SessionStatusMap>>;
    /** 一次邏輯投遞一個固定 id；結果不明時重送同一 `messageID`，由引擎冪等丟棄。 */
    promptAsync: (input: { sessionID: string; agent?: string; parts: PromptPart[]; messageID?: string }, opts?: CallOptions) => Promise<Result<{ id: string }>>;
    abort: (input: { sessionID: string }, opts?: CallOptions) => Promise<Result<boolean>>;
    compact: (input: { sessionID: string; id?: string }, opts?: CallOptions) => Promise<Result<CompactOutcome>>;
    messages: (input: { sessionID: string }, opts?: CallOptions) => Promise<SessionMessages>;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 正規化訊息
// ---------------------------------------------------------------------------------------------------------------

export type TriggerKind = 'user' | 'synthetic';
export interface NormalizedError { name: string; data: { message?: string; statusCode?: number; type?: string } }
/** `output` 不含 reasoning（Pi 的 `usage.output` 已含，投影時扣除，避免重複計費）。 */
export interface NormalizedUsage { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

export interface NormalizedMessageInfo {
  /** 宿主 `msg_` id；空字串表示這筆 transcript 紀錄沒有可信身分，分類器與記帳一律視為缺身分。 */
  id: string;
  sessionID: string;
  role: 'user' | 'assistant';
  parentID?: string;
  agent?: string;
  finish?: string;
  error?: NormalizedError;
  /** 供應商沒有回報或欄位非法時整個省略（unavailable），不以 0 代替。 */
  tokens?: NormalizedUsage;
  time: { created?: number; completed?: number };
  /** 失敗訊息沒有完成時間時，由段尾邊界補上。 */
  completedFromIdle?: true;
  /** 由失敗或中斷的段尾邊界合成的終態投影。 */
  sourceKind?: 'idle';
  /** 宿主計算的 0 起執行段號；每個段尾邊界之後加一。 */
  readonly executionSegment?: number;
  /** 只出現在 user 角色投影；只認送訊入口寫下的值，不由文字內容推斷。 */
  readonly triggerKind?: TriggerKind;
}

export type NormalizedPart =
  | { type: 'text'; text: string; synthetic?: true }
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; callID: string; sessionID: string; messageID: string; tool: string;
      metadata: { providerExecuted: boolean | 'unknown' };
      state: { status: 'pending' | 'running' | 'completed' | 'error'; input?: unknown; metadata: Record<string, unknown>; output?: string; error?: string } };

export interface NormalizedMessage { info: NormalizedMessageInfo; parts: NormalizedPart[] }

/**
 * 訊息清單之外的模型花費：壓縮摘要（與 Pi 記下的 usage）。刻意不是 `NormalizedMessage`，
 * 混入訊息清單會改變結果分類。終態缺 `tokens` 即記帳端的「用量不完整」訊號。
 */
export interface NormalizedCompaction {
  id: string;
  status: 'running' | 'completed' | 'failed';
  created?: number;
  tokens?: { input: number; output: number; reasoning: number; cache?: { read?: number; write?: number } };
}

export interface SessionMessages {
  /** 結果分類用的訊息清單，不含被 `context_edit` 省略的嘗試。 */
  data: NormalizedMessage[];
  compactions: NormalizedCompaction[];
  /** 被省略的嘗試：只退出結果分類，用量仍須計入（記帳端要併入 `data` 一起觀察）。 */
  omitted: NormalizedMessage[];
}

// ---------------------------------------------------------------------------------------------------------------
// 模型准入
// ---------------------------------------------------------------------------------------------------------------

export interface ModelRef { providerID: string; modelID: string; variant?: string }
export interface ProviderPolicy { action: string; resource: string; effect: 'allow' | 'deny' }
/** 宿主計算的模型准入；控制面在每次 `model.call` 檢查。 */
export interface EffectiveAllowedModels {
  /** `provider.use` 規則，依序評估，最後一條命中者為準。 */
  readonly providerRules: readonly ProviderPolicy[];
  /** 已宣告的 provider；`listed` 時只准 `allowed`，否則除 `denied` 外都准。未宣告的 provider 一律不准。 */
  readonly providers: Readonly<Record<string, { readonly listed: boolean; readonly allowed: readonly string[]; readonly denied: readonly string[] }>>;
}

// ---------------------------------------------------------------------------------------------------------------
// ProviderGate 帳本
// ---------------------------------------------------------------------------------------------------------------

export type GateRequestKind = 'primary' | 'compaction';
export type GateTimeoutSource = 'request_timeout' | 'header_timeout' | 'stream_idle_timeout';
/**
 * gate 交給 Pi 的錯誤訊息只用這些固定代碼，不含數字與網路字樣（否則 Pi 會判為可重試而重送）；
 * 細節只進帳本。
 */
export type GateRefusalCode =
  /** `model.call` 被拒或控制面不可達。 */
  | 'gate_refused'
  /** 前置步驟失敗尚未清除。 */
  | 'gate_pending_failure'
  /** provider、model id 或 api 不在受管範圍。 */
  | 'gate_unmanaged_model'
  /** 送出的上限欄位缺失、不合法或超過准入值。 */
  | 'gate_cap_violation'
  /** 三段計時任一到期；哪一段記在 `timeoutSource`。 */
  | 'gate_deadline';

interface GateRequestFields {
  readonly admitNo: number;
  /** 同一 `admitNo` 的第幾次嘗試（0 起）；`(admitNo, attempt)` 對應一次 HTTP。 */
  readonly attempt: number;
  readonly status: 'running' | 'completed' | 'failed';
  readonly created: number;
  readonly httpStatusCode?: number;
  /** 回應上的原始 usage（Pi `Usage` 形狀），由正規化驗證。 */
  readonly usage?: unknown;
  /** 寫入 transcript 後的 entry id（`turn_end` 綁定時回填）。 */
  readonly entryId?: string;
  /** 准入之後才發生的拒絕（送出前檢查或計時到期）。 */
  readonly refusalCode?: GateRefusalCode;
  readonly timeoutSource?: GateTimeoutSource;
  /** 只供稽核的說明，不得含憑證值；不會傳給 Pi。 */
  readonly detail?: string;
}

export type GateRequestRecord = GateRequestFields & (
  | { readonly requestKind: 'primary' }
  | { readonly requestKind: 'compaction'; readonly compactionID: string }
);

/**
 * `completed` 表示帶此 id 的 CompactionEntry 已寫入；摘要已產生但尚未寫入仍算 `running`。
 * 每次壓縮嘗試用新的 `compactionID`；重用時正規化只能把分不出的花費回報為缺用量。
 */
export interface HostCompactionRecord { readonly compactionID: string; readonly status: 'running' | 'completed' | 'failed'; readonly created: number }
/** 准入前就拒絕、沒有 `admitNo` 也沒有任何 HTTP 的請求；`detail` 只供稽核，不得含憑證值。 */
export interface GateRefusalRecord {
  readonly code: GateRefusalCode;
  readonly requestKind: GateRequestKind;
  readonly created: number;
  readonly detail?: string;
}
export interface GateRequestLedger {
  readonly requests: readonly GateRequestRecord[];
  readonly compactions: readonly HostCompactionRecord[];
  readonly refusals: readonly GateRefusalRecord[];
}

/** 宿主壓縮寫入 CompactionEntry.details 的欄位；缺它時正規化無法判定哪些摘要請求已含在該 entry 的 usage 裡。 */
export interface HostCompactionDetails { hostCompactionID: string }

// ---------------------------------------------------------------------------------------------------------------
// 宿主與 extension 之間的介面
// ---------------------------------------------------------------------------------------------------------------

export interface ModelCallFacts {
  requestKind: GateRequestKind;
  /** 同一准入的第幾次嘗試（0 起）。0 走 `beforeModelCall`；大於 0 是 Pi 重試，走 `retryAdmission`。 */
  attempt: number;
  providerID: string;
  modelID: string;
  /** 本次請求回應的觸發訊息；壓縮請求沒有。 */
  messageID?: string;
  requestMessageIDs: readonly string[];
  /** 依 context 收緊後的引擎上限。 */
  engineMaxTokens: number;
  /** 請求自帶的上限，沒有時等於 `engineMaxTokens`。 */
  requestMaxTokensObserved: number;
}
export interface ModelAdmission { admitNo: number; maxOutputTokens: number }

export type GateStreamPart = 'first-token' | 'text' | 'reasoning' | 'tool-call';
export interface GateStreamEvent { admitNo: number; attempt: number; requestKind: GateRequestKind; part: GateStreamPart }
export interface GateRequestOutcome {
  admitNo: number;
  attempt: number;
  requestKind: GateRequestKind;
  status: 'completed' | 'failed';
  httpStatusCode?: number;
  timeoutSource?: GateTimeoutSource;
  refusalCode?: GateRefusalCode;
}

/** 前置步驟失敗的來源，決定下一則訊息受理時先重試什麼。 */
export type PendingFailureSource = 'chat_message' | 'context_prepare' | 'anchor' | 'compaction';
/**
 * 前置步驟失敗的登記。同一次執行內不清除，gate 拒絕之後的請求；下一則訊息受理時清除，先重試壓縮或
 * 錨定，再失敗才拒絕該訊息。
 */
export interface PendingFailurePort {
  hasPendingFailure: (sessionID: string) => boolean;
  setPendingFailure: (sessionID: string, source: PendingFailureSource) => void;
  /** 回傳被清除的來源；沒有時 `undefined`。 */
  clearPendingFailure: (sessionID: string) => PendingFailureSource | undefined;
}

/**
 * 重試沿用同一 `admitNo`：不再送 `model.call`、不重扣模型呼叫配額，只加 attempt；帳本以
 * `(admitNo, attempt)` 對應一次 HTTP。
 */
export interface GateHookPort extends PendingFailurePort {
  /** 新的模型呼叫（`facts.attempt` 為 0）：向控制面送 `model.call`。拒絕或控制面不可達時 reject；gate 據此不發任何 HTTP 請求。 */
  beforeModelCall: (sessionID: string, facts: ModelCallFacts) => Promise<ModelAdmission>;
  /**
   * Pi 重試（`facts.attempt` 大於 0）：回傳目前准入。沒有可沿用的准入（已結束，或 provider、model、觸發
   * 訊息不同）回 `undefined`，gate 改以 `attempt: 0` 走 `beforeModelCall`。
   */
  retryAdmission: (sessionID: string, facts: ModelCallFacts) => ModelAdmission | undefined;
  /**
   * 結束准入，之後的請求是新的模型呼叫。成功的回應在 `turn_end` 綁定 entry 後呼叫；失敗的嘗試可能被 Pi
   * 重試，要到放棄重試、中止或結算才呼叫。`admitNo` 不是目前准入時忽略。
   */
  endAdmission: (sessionID: string, admitNo: number) => void;
  onStreamEvent: (sessionID: string, event: GateStreamEvent) => void;
  onRequestSettled: (sessionID: string, outcome: GateRequestOutcome) => void;
}

/** 併入公開 `compact()` 的指令：控制面壓縮投影與保留規則，由 extension 組好。 */
export interface CompactionInstructions { instructions: string }
export type CompactionReport =
  | { status: 'ended' }
  | { status: 'failed'; errorName?: string; statusCode?: number; timeoutSource?: GateTimeoutSource };
/** 宿主壓縮（含 overflow 恢復）向控制面要的事；`pendingFailure` 與 gate 共用。 */
export interface HostCompactionPort extends PendingFailurePort {
  /** `context.prepare({ placement: 'compacting' })`；reject 時必須取消壓縮，不得落回 Pi 預設摘要。 */
  prepareCompaction: (sessionID: string, signal?: AbortSignal) => Promise<CompactionInstructions>;
  /** 上報 `model.event` 的壓縮終態。 */
  reportCompaction: (sessionID: string, report: CompactionReport) => void;
}

export interface IncomingMessage { agent: string; messageID: string; parts: readonly PromptPart[]; synthetic: boolean }
/** `suffix` 附加在送進引擎的文字之後（完成通知顯示、context 投影）。 */
export interface IncomingMessageAcceptance { suffix: readonly string[] }
export interface IncomingMessagePort {
  /** 任何訊息進引擎前唯一的入口；reject 表示控制面拒絕，訊息不得寫入引擎。 */
  onIncomingMessage: (sessionID: string, message: IncomingMessage) => Promise<IncomingMessageAcceptance>;
}

export interface SubagentDispatchRequest {
  parentID: string;
  callID: string;
  agent: string;
  description: string;
  prompt: string;
  /** 續接既有 child 時帶上。 */
  sessionID?: string;
}
export interface SubagentDispatchPort {
  dispatch: (request: SubagentDispatchRequest, signal?: AbortSignal) => Promise<{ sessionID: string }>;
}

/** extension 取得宿主身分事實的唯一途徑（它不匯入本套件，只靠結構相容）。 */
export interface HostSessionHooks {
  agentOf: (sessionID: string) => string | undefined;
  activeAssistantMessageID: (sessionID: string) => string | undefined;
}

export interface PiHostExtensionOptions {
  controlUrl: string;
  controlToken: string;
  /** 依名稱註冊的受管工具。 */
  tools: readonly string[];
  skillRoot: string;
  subagentPort: SubagentDispatchPort;
  sessionHooks: HostSessionHooks;
  /** 單次控制面請求上限；逾時即拒絕。 */
  requestTimeoutMs?: number;
  /** 工具映像內的工具清單路徑；只在 job 於工具映像執行時設定。 */
  toolInventory?: string;
  toolSummary?: string;
}
export interface PiHostExtensionRuntime {
  extensionFactory: ExtensionFactory;
  gatePort: GateHookPort;
  messagePort: IncomingMessagePort;
  compactionPort: HostCompactionPort;
}
export interface PiHostExtensionModule { createPiHostExtension: (options: PiHostExtensionOptions) => PiHostExtensionRuntime }
/** Worker 依啟動參數白名單載入 extension 模組；路徑由宿主決定。 */
export type HostExtensionLoader = (modulePath: string) => Promise<PiHostExtensionModule>;
