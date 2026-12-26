/**
 * 把 Pi transcript（`SessionManager.getEntries()`，只增不改的完整紀錄）投影成宿主訊息與壓縮花費。
 * 不讀 `session.messages`：它會受 context_edit、壓縮與重試影響，用量與分類都需要完整紀錄。
 * parent／segment／trigger 規則沿用現有引擎橋接層：身分或時序不明時 `parentID` 留空，分類器因此 fail-closed。
 */
import { isContextOverflow, type AssistantMessage, type ToolCall, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type {
  GateRequestLedger, GateRequestRecord, NormalizedCompaction, NormalizedError, NormalizedMessage, NormalizedPart, NormalizedUsage,
  SessionMessages,
} from './contracts.js';
import { triggerContent, type SegmentBoundary, type SessionIdentityMap } from './identity-map.js';

export interface NormalizeInput {
  sessionID: string;
  /** 這個 session 的角色，寫在 assistant 投影上。 */
  agent?: string;
  sessionManager: Pick<SessionManager, 'getEntries'>;
  identity: SessionIdentityMap;
  ledger?: GateRequestLedger;
}

const FINISH: Record<AssistantMessage['stopReason'], string | undefined> = {
  stop: 'stop', length: 'length', toolUse: 'tool-calls', error: 'error', aborted: 'error', deferred: 'other', pending: undefined,
};

const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * 缺值或非法值整筆視為 unavailable，不以 0 代替；供應商沒回報時 Pi 留下全 0 的佔位，同樣算 unavailable。
 * Pi 的 `output` 已含 reasoning，投影時扣除，避免下游重複計費。
 */
export function normalizeUsage(usage: unknown): NormalizedUsage | undefined {
  if (typeof usage !== 'object' || usage === null) return undefined;
  const fields: Record<string, unknown> = { ...usage };
  const { input, output, cacheRead, cacheWrite, reasoning = 0 } = fields;
  if (!isCounter(input) || !isCounter(output) || !isCounter(cacheRead) || !isCounter(cacheWrite) || !isCounter(reasoning)) return undefined;
  if (input + output + cacheRead + cacheWrite + reasoning === 0) return undefined;
  return { input, output: Math.max(0, output - reasoning), reasoning, cache: { read: cacheRead, write: cacheWrite } };
}

const usageFields = (usage: unknown): { tokens?: NormalizedUsage } => {
  const tokens = normalizeUsage(usage);
  return tokens ? { tokens } : {};
};

// -- 時間軸 ------------------------------------------------------------------------------------------------------

type TimelineItem =
  | { kind: 'entry'; entry: SessionEntry; time: number | undefined }
  | { kind: 'boundary'; boundary: SegmentBoundary; time: number };

/**
 * 依寫入順序排出 entry 與段界。時間取寫入時間；同毫秒寫入的依寫入順序遞增 1ms，
 * 下游分類器要求時間嚴格遞增，否則會把它們誤判為順序不明。
 */
function transcriptTimeline(entries: readonly SessionEntry[], boundaries: readonly SegmentBoundary[]): TimelineItem[] {
  const timeline: TimelineItem[] = [];
  let clock = 0, next = 0;
  const closeUpTo = (position: number) => {
    for (let boundary = boundaries[next]; boundary && boundary.afterEntries <= position; boundary = boundaries[++next]) {
      clock += 1;
      timeline.push({ kind: 'boundary', boundary, time: clock });
    }
  };
  entries.forEach((entry, index) => {
    closeUpTo(index);
    const written = Date.parse(entry.timestamp);
    const time = Number.isNaN(written) ? undefined : Math.max(written, clock + 1);
    clock = time ?? clock;
    timeline.push({ kind: 'entry', entry, time });
  });
  closeUpTo(Number.POSITIVE_INFINITY);
  return timeline;
}

/** 只有 `replacement: null`（以最後一次編輯為準）代表省略；有內容的替換仍是原訊息。 */
function omittedEntries(entries: readonly SessionEntry[]): Set<string> {
  const omitted = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'context_edit') continue;
    if (entry.replacement === null) omitted.add(entry.targetId);
    else omitted.delete(entry.targetId);
  }
  return omitted;
}

// -- 工具結果 ----------------------------------------------------------------------------------------------------

interface ToolOutcome { result: ToolResultMessage; written: number | undefined }

const toolCallsOf = (message: AssistantMessage): ToolCall[] => message.content.flatMap((part) => (part.type === 'toolCall' ? [part] : []));

/** 工具結果歸給之前最近、含同一 callID 且尚無結果的 assistant（callID 可能跨回合重複）。 */
function toolOutcomes(timeline: readonly TimelineItem[]): Map<string, Map<string, ToolOutcome>> {
  const assistants: Array<{ entryID: string; calls: Set<string>; outcomes: Map<string, ToolOutcome> }> = [];
  for (const item of timeline) {
    if (item.kind !== 'entry' || item.entry.type !== 'message') continue;
    const { message } = item.entry;
    if (message.role === 'assistant') {
      assistants.push({ entryID: item.entry.id, calls: new Set(toolCallsOf(message).map((call) => call.id)), outcomes: new Map() });
    } else if (message.role === 'toolResult') {
      const owner = assistants.findLast((one) => one.calls.has(message.toolCallId) && !one.outcomes.has(message.toolCallId));
      owner?.outcomes.set(message.toolCallId, { result: message, written: item.time });
    }
  }
  return new Map(assistants.map((one) => [one.entryID, one.outcomes]));
}

// -- assistant 投影 ----------------------------------------------------------------------------------------------

function assistantError(message: AssistantMessage, record: GateRequestRecord | undefined): NormalizedError | undefined {
  if (message.stopReason !== 'error' && message.stopReason !== 'aborted') return undefined;
  const text = message.errorMessage?.slice(0, 2000);
  const status = record?.httpStatusCode;
  // 串流中途失敗時 HTTP 狀態仍是 200，只有 4xx／5xx 代表錯誤狀態碼。
  const statusCode = status !== undefined && Number.isSafeInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  const name = message.stopReason === 'aborted' ? 'MessageAbortedError'
    : statusCode === 401 || statusCode === 403 ? 'ProviderAuthError'
    : isContextOverflow(message) ? 'ContextOverflowError'
    : /content[-_ ]?filter/i.test(text ?? '') ? 'ContentFilterError'
    : statusCode !== undefined || record ? 'APIError'
    : 'UnknownError';
  return { name, data: { ...(text !== undefined ? { message: text } : {}), ...(statusCode !== undefined ? { statusCode } : {}) } };
}

interface AttemptContext {
  sessionID: string;
  agent: string | undefined;
  identity: SessionIdentityMap;
  active: { entryID: string; messageID: string } | undefined;
  records: ReadonlyMap<string, GateRequestRecord>;
  outcomes: ReadonlyMap<string, ReadonlyMap<string, ToolOutcome>>;
}

interface PartOwner { entryID: string; messageID: string; results: ReadonlyMap<string, ToolOutcome> | undefined }

function toolPart(call: ToolCall, owner: PartOwner, context: AttemptContext): NormalizedPart {
  const result = owner.results?.get(call.id)?.result;
  const live = owner.messageID ? context.identity.liveTool(owner.messageID, call.id) : undefined;
  const status = result ? (result.isError ? 'error' : 'completed') : live ? 'running' : 'pending';
  const text = result?.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n') ?? '';
  return {
    type: 'tool', id: call.id, callID: call.id, sessionID: context.sessionID, messageID: owner.messageID, tool: call.name,
    metadata: { providerExecuted: false },
    state: {
      status,
      input: live?.input ?? call.arguments,
      metadata: { ...live?.metadata, ...(context.identity.isInterrupted(owner.entryID, call.id) ? { interrupted: true } : {}) },
      ...(status === 'completed' ? { output: text } : {}),
      ...(status === 'error' ? { error: text || 'tool error' } : {}),
    },
  };
}

/** 有工具呼叫時，全部寫入結果才算完成；完成時間取最後一筆結果。 */
function completedAt(message: AssistantMessage, written: number | undefined, results: PartOwner['results']): number | undefined {
  const calls = toolCallsOf(message);
  if (!calls.length) return written;
  const times = calls.map((call) => results?.get(call.id)?.written);
  return times.every((time) => time !== undefined) ? Math.max(...times) : undefined;
}

function attemptOf(entryID: string, message: AssistantMessage, time: number | undefined, segment: number, context: AttemptContext): NormalizedMessage {
  const binding = context.identity.bindingOf(entryID);
  const messageID = binding?.kind === 'assistant' ? binding.hostID : context.active?.entryID === entryID ? context.active.messageID : '';
  const owner: PartOwner = { entryID, messageID, results: context.outcomes.get(entryID) };
  const completed = completedAt(message, time, owner.results);
  const finish = FINISH[message.stopReason];
  const error = assistantError(message, context.records.get(entryID));
  return {
    info: {
      id: messageID, sessionID: context.sessionID, role: 'assistant', executionSegment: segment,
      ...(context.agent !== undefined ? { agent: context.agent } : {}),
      ...(finish !== undefined ? { finish } : {}),
      ...(error ? { error } : {}),
      ...usageFields(message.usage),
      time: { ...(time !== undefined ? { created: time } : {}), ...(completed !== undefined ? { completed } : {}) },
    },
    parts: message.content.map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'thinking') return { type: 'reasoning', text: part.thinking };
      return toolPart(part, owner, context);
    }),
  };
}

// -- 觸發訊息投影 ------------------------------------------------------------------------------------------------

function triggerOf(entry: SessionEntry, time: number | undefined, segment: number, context: AttemptContext): NormalizedMessage | undefined {
  const content = triggerContent(entry);
  if (!content) return undefined;
  const binding = context.identity.bindingOf(entry.id);
  const kind = binding?.kind === 'user' || binding?.kind === 'synthetic' ? binding.kind : undefined;
  return {
    info: {
      id: binding && kind ? binding.hostID : '', sessionID: context.sessionID, role: 'user', executionSegment: segment,
      ...(kind ? { triggerKind: kind } : {}),
      time: time !== undefined ? { created: time } : {},
    },
    parts: [content.synthetic || kind === 'synthetic' ? { type: 'text', synthetic: true, text: content.text } : { type: 'text', text: content.text }],
  };
}

// -- 段內父子關係 ------------------------------------------------------------------------------------------------

type ProjectedItem =
  | { kind: 'trigger'; message: NormalizedMessage }
  | { kind: 'attempt'; message: NormalizedMessage; omitted: boolean }
  | { kind: 'boundary'; boundary: SegmentBoundary; time: number; segment: number };

function projectTimeline(timeline: readonly TimelineItem[], omitted: ReadonlySet<string>, context: AttemptContext): ProjectedItem[] {
  const items: ProjectedItem[] = [];
  let segment = 0;
  for (const item of timeline) {
    if (item.kind === 'boundary') {
      items.push({ kind: 'boundary', boundary: item.boundary, time: item.time, segment });
      segment++;
      continue;
    }
    const { entry, time } = item;
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      items.push({ kind: 'attempt', message: attemptOf(entry.id, entry.message, time, segment, context), omitted: omitted.has(entry.id) });
      continue;
    }
    const message = triggerOf(entry, time, segment, context);
    if (message) items.push({ kind: 'trigger', message });
  }
  return items;
}

/** 段內只有可信（有宿主身分、唯一、有寫入時間）的觸發、其中至多一則 user 時，回應才接到最後一則；時間軸已保證嚴格遞增。 */
function resolveParent(triggers: readonly NormalizedMessage[], isUnique: (id: string) => boolean): string | undefined {
  const last = triggers.at(-1);
  if (!last || !triggers.every((item) => item.info.id !== '' && isUnique(item.info.id) && item.info.time.created !== undefined)) return undefined;
  if (triggers.filter((item) => item.info.triggerKind === 'user').length > 1) return undefined;
  return last.info.id;
}

/** 失敗或中斷的段尾沒有對應的錯誤回應時，合成終態，讓分類器看得到這一段失敗了。 */
function boundaryTerminal(item: Extract<ProjectedItem, { kind: 'boundary' }>, parentID: string | undefined, context: AttemptContext): NormalizedMessage {
  const interrupted = item.boundary.outcome === 'interrupted';
  return {
    info: {
      id: item.boundary.id, sessionID: context.sessionID, role: 'assistant', parentID, finish: 'error', sourceKind: 'idle',
      ...(context.agent !== undefined ? { agent: context.agent } : {}),
      error: interrupted ? { name: 'MessageAbortedError', data: { message: 'interrupted' } } : { name: 'UnknownError', data: { message: 'failed' } },
      time: { created: item.time, completed: item.time }, executionSegment: item.segment,
    },
    parts: [],
  };
}

function resolveSegments(items: readonly ProjectedItem[], context: AttemptContext): { data: NormalizedMessage[]; omitted: NormalizedMessage[] } {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.kind === 'attempt' && item.omitted) continue;
    const id = item.kind === 'boundary' ? item.boundary.id : item.message.info.id;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const isUnique = (id: string) => counts.get(id) === 1;
  const data: NormalizedMessage[] = [], omitted: NormalizedMessage[] = [];
  let pending: NormalizedMessage[] = [], segment: NormalizedMessage[] = [];
  let parent: string | undefined;
  for (const item of items) {
    if (item.kind === 'trigger') {
      pending.push(item.message);
      data.push(item.message);
    } else if (item.kind === 'attempt') {
      // 被省略的嘗試只留給記帳，也不消耗待回應的觸發：重試的回應要接同一組觸發。
      if (item.omitted) { omitted.push(item.message); continue; }
      if (pending.length) { parent = resolveParent(pending, isUnique); pending = []; }
      item.message.info.parentID = parent;
      data.push(item.message);
      segment.push(item.message);
    } else {
      if (item.boundary.outcome !== 'completed') {
        const errored = segment.findLast((message) => message.info.error);
        if (!errored) data.push(boundaryTerminal(item, pending.length ? resolveParent(pending, isUnique) : parent, context));
        else if (errored.info.time.completed === undefined) {
          errored.info.time = { ...errored.info.time, completed: item.time };
          errored.info.completedFromIdle = true;
        }
      }
      pending = []; segment = []; parent = undefined;
    }
  }
  return { data, omitted };
}

// -- 壓縮與其他花費 ----------------------------------------------------------------------------------------------

function hostCompactionIDOf(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || !('hostCompactionID' in details)) return undefined;
  const id = details.hostCompactionID;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** 已寫入 transcript 的花費：壓縮摘要、分支摘要與 Pi 另記的 usage。 */
function transcriptSpend(timeline: readonly TimelineItem[]): NormalizedCompaction[] {
  return timeline.flatMap((item): NormalizedCompaction[] => {
    if (item.kind !== 'entry') return [];
    const { entry } = item;
    if (entry.type !== 'compaction' && entry.type !== 'usage' && !(entry.type === 'branch_summary' && entry.usage)) return [];
    const id = entry.type === 'compaction' ? hostCompactionIDOf(entry.details) ?? entry.id : entry.id;
    return [{ id, status: 'completed', ...(item.time !== undefined ? { created: item.time } : {}), ...usageFields(entry.usage) }];
  });
}

/**
 * 寫入的 entry usage 只涵蓋成功那一次：同一 `compactionID` 先前失敗的請求另計；那次已完成的請求和成功那次
 * 無法區分，只要可能有多就回報缺用量。
 */
function retriedCompaction(id: string, spent: readonly GateRequestRecord[], failedOperation: boolean): NormalizedCompaction[] {
  const failed = spent.filter((record) => record.status === 'failed');
  if (!failed.length && !failedOperation) return [];
  const extra: NormalizedCompaction[] = failed.map((record, index) => (
    { id: `${id}#failed${index}`, status: 'failed', created: record.created, ...usageFields(record.usage) }));
  if (spent.filter((record) => record.status === 'completed').length > 1) extra.push({ id: `${id}#unverified`, status: 'failed' });
  return extra;
}

/** 沒有寫入 transcript 的壓縮（執行中、失敗或取消）：花費只剩 gate 帳本記得。 */
function ledgerCompactions(ledger: GateRequestLedger, recorded: ReadonlySet<string>): NormalizedCompaction[] {
  const requests = new Map<string, GateRequestRecord[]>();
  for (const record of ledger.requests) {
    if (record.requestKind !== 'compaction') continue;
    requests.set(record.compactionID, [...(requests.get(record.compactionID) ?? []), record]);
  }
  const operations = new Map(ledger.compactions.map((operation) => [operation.compactionID, operation]));
  const failedOperations = new Set(ledger.compactions.filter((operation) => operation.status === 'failed').map((operation) => operation.compactionID));
  return [...new Set([...operations.keys(), ...requests.keys()])].flatMap((id): NormalizedCompaction[] => {
    const spent = requests.get(id) ?? [];
    if (recorded.has(id)) return retriedCompaction(id, spent, failedOperations.has(id));
    const operation = operations.get(id);
    if (operation?.status === 'running') return [{ id, status: 'running', created: operation.created }];
    // 宣稱已寫入卻找不到 entry 是資料不一致，以缺用量回報；沒送出過請求的失敗壓縮沒有花費可記。
    if (!spent.length) return operation?.status === 'completed' ? [{ id, status: 'failed', created: operation.created }] : [];
    return spent.map((record, index) => (
      { id: index ? `${id}#${index}` : id, status: 'failed', created: record.created, ...usageFields(record.usage) }));
  });
}

/**
 * 帳本裡沒有 entry 可接的主請求。被同一次准入的後續嘗試取代者沒有寫入 transcript，照帳本計入；其餘（缺
 * `entryId`）無法判定是否已隨某筆 entry 計入，只回報缺用量：不重複計、也不靜默漏。進行中的請求與尚未結束的
 * 准入（entry 要到 `turn_end` 才綁定）不算。
 */
function unlinkedRequests(ledger: GateRequestLedger, openAdmitNo: number | undefined): NormalizedCompaction[] {
  const latest = new Map<number, number>();
  for (const record of ledger.requests) latest.set(record.admitNo, Math.max(latest.get(record.admitNo) ?? 0, record.attempt));
  return ledger.requests.flatMap((record): NormalizedCompaction[] => {
    if (record.requestKind !== 'primary' || record.entryId !== undefined) return [];
    const spend = { id: `request:${record.admitNo}:${record.attempt}`, created: record.created };
    if (record.attempt < (latest.get(record.admitNo) ?? 0)) return [{ ...spend, status: 'failed', ...usageFields(record.usage) }];
    if (record.status === 'running' || record.admitNo === openAdmitNo) return [];
    return [{ ...spend, status: record.status }];
  });
}

// -- 入口 --------------------------------------------------------------------------------------------------------

export function normalizeSessionMessages(input: NormalizeInput): SessionMessages {
  const { sessionID, agent, identity, ledger = { requests: [], compactions: [], refusals: [] } } = input;
  const entries = input.sessionManager.getEntries();
  identity.reconcile(entries);
  const timeline = transcriptTimeline(entries, identity.segmentBoundaries());
  const context: AttemptContext = {
    sessionID, agent, identity,
    active: identity.activeAssistantEntry(entries),
    records: new Map(ledger.requests.flatMap((record) => (record.entryId === undefined ? [] : [[record.entryId, record] as const]))),
    outcomes: toolOutcomes(timeline),
  };
  const { data, omitted } = resolveSegments(projectTimeline(timeline, omittedEntries(entries), context), context);
  const spend = transcriptSpend(timeline);
  const recorded = new Set(spend.map((item) => item.id));
  const unlinked = unlinkedRequests(ledger, identity.admission?.admitNo);
  return { data, omitted, compactions: [...spend, ...ledgerCompactions(ledger, recorded), ...unlinked] };
}
