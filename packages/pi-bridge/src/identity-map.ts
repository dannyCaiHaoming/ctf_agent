/**
 * 每個 session 一份的宿主身分表：Pi 的 entry id 與宿主 `msg_` id 的對應、段界、執行中工具事實、事件序號與准入。
 * 只記宿主自己知道的事實；transcript 裡沒有身分來源的紀錄維持未綁定，由正規化器 fail-closed。
 */
import { randomInt } from 'node:crypto';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { TriggerKind } from './contracts.js';

/** synthetic 通知寫入 transcript 時的 custom message 類型；身分放在 `details.hostMessageId`。 */
export const SYNTHETIC_CUSTOM_TYPE = 'ctf_synthetic';

const ID_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastIdTimestamp = 0, idCounter = 0;

/** 遞增的 `msg_` id（時間加同毫秒計數，再接隨機 base62），沿用現有引擎 id 版面，既有的字典序語義不變。 */
export function createMessageID(now = Date.now()): string {
  if (now !== lastIdTimestamp) { lastIdTimestamp = now; idCounter = 0; }
  idCounter++;
  const value = BigInt(now) * 0x1000n + BigInt(idCounter);
  const time = Array.from({ length: 6 }, (_, i) => Number((value >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, '0')).join('');
  let random = '';
  for (let i = 0; i < 14; i++) random += ID_CHARS[randomInt(62)];
  return `msg_${time}${random}`;
}

export type SegmentOutcome = 'completed' | 'failed' | 'interrupted';

export function segmentOutcome(settled: { aborted: boolean; stopReason?: string | undefined }): SegmentOutcome {
  if (settled.aborted || settled.stopReason === 'aborted') return 'interrupted';
  return settled.stopReason === 'error' ? 'failed' : 'completed';
}

export interface SegmentBoundary {
  readonly id: string;
  /** 邊界落在第 `afterEntries` 筆 entry 之後。 */
  readonly afterEntries: number;
  readonly outcome: SegmentOutcome;
}

export interface EntryBinding { readonly hostID: string; readonly kind: TriggerKind | 'assistant' | 'toolResult' }

export interface PendingTrigger {
  readonly messageID: string;
  readonly kind: TriggerKind;
  /** `user` 走一般 user 訊息（依送入順序核對文字）；`custom` 走 custom message（以 details 綁定）。 */
  readonly channel: 'user' | 'custom';
  /** 實際交給 Pi 的完整文字（含附加後綴）。 */
  readonly text: string;
}

export interface LiveToolState {
  readonly input?: unknown;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** 工具已執行完，只是結果 entry 尚未寫入（平行工具要等整批完成）。 */
  readonly finished: boolean;
}

export interface Admission {
  readonly admitNo: number;
  readonly attempt: number;
  readonly minSeq: number;
  readonly assistantMessageID?: string;
}

export function textContent(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('');
}

/** 進入模型脈絡的非 assistant 訊息都算觸發（custom 訊息與 bash 執行也是）；沒有宿主身分的會讓之後的父子關係 fail-closed。 */
export function triggerContent(entry: SessionEntry): { text: string; synthetic: boolean } | undefined {
  if (entry.type === 'custom_message') return { text: textContent(entry.content), synthetic: entry.customType === SYNTHETIC_CUSTOM_TYPE };
  if (entry.type !== 'message') return undefined;
  if (entry.message.role === 'user') return { text: textContent(entry.message.content), synthetic: false };
  return entry.message.role === 'bashExecution' ? { text: '', synthetic: false } : undefined;
}

/** 觸發訊息或 assistant 嘗試才算一次執行；壓縮、用量、context_edit、模型與思考層級變更不算。 */
const isExecutionEntry = (entry: SessionEntry): boolean =>
  (entry.type === 'message' && entry.message.role === 'assistant') || triggerContent(entry) !== undefined;

const scopedKey = (scope: string, callID: string): string => `${scope}\0${callID}`;

function hostMessageIdOf(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || !('hostMessageId' in details)) return undefined;
  const id = details.hostMessageId;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export class SessionIdentityMap {
  readonly #createID: () => string;
  #pending: PendingTrigger[] = [];
  readonly #bindings = new Map<string, EntryBinding>();
  /** 只收 trigger 與 assistant：工具結果沒有自己的宿主訊息 id。 */
  readonly #entryByHost = new Map<string, string>();
  readonly #reconciled = new Set<string>();
  #active: { messageID: string; sinceEntry: number } | undefined;
  readonly #liveTools = new Map<string, LiveToolState>();
  readonly #interrupted = new Set<string>();
  readonly #boundaries: SegmentBoundary[] = [];
  #eventSeq = 0;
  #admission: Admission | undefined;

  constructor(options: { createID?: () => string } = {}) {
    this.#createID = options.createID ?? createMessageID;
  }

  // -- 觸發訊息 --------------------------------------------------------------------------------------------------

  /** 送進 Pi 之前登記；同一 id 已在佇列或已寫入即回 false（重送不重複入隊）。 */
  queueTrigger(trigger: PendingTrigger): boolean {
    if (this.hasMessage(trigger.messageID)) return false;
    this.#pending.push(trigger);
    return true;
  }

  hasMessage(messageID: string): boolean {
    return this.#entryByHost.has(messageID) || this.#pending.some((item) => item.messageID === messageID);
  }

  /** 送訊失敗（Pi 拒收）時撤銷；留著會擋住之後 user 訊息的依序核對。 */
  discardTrigger(messageID: string): void {
    this.#pending = this.#pending.filter((item) => item.messageID !== messageID);
  }

  /** abort 清佇列時呼叫：已寫入的先核對，其餘永遠不會寫入，丟棄並回傳其 id。 */
  clearPendingTriggers(entries: readonly SessionEntry[]): string[] {
    this.reconcile(entries);
    const dropped = this.#pending.map((item) => item.messageID);
    this.#pending = [];
    return dropped;
  }

  /** 把新寫入的觸發 entry 接上佇列中的身分。觸發種類只認送訊入口登記的值，不由文字推斷。 */
  reconcile(entries: readonly SessionEntry[]): void {
    for (const entry of entries) {
      if (this.#reconciled.has(entry.id)) continue;
      this.#reconciled.add(entry.id);
      if (entry.type === 'custom_message' && entry.customType === SYNTHETIC_CUSTOM_TYPE) this.#bindSynthetic(entry.id, entry.details);
      else if (entry.type === 'message' && entry.message.role === 'user') this.#bindUser(entry.id, textContent(entry.message.content));
    }
  }

  #bindSynthetic(entryID: string, details: unknown): void {
    const hostID = hostMessageIdOf(details);
    // 只認送訊入口登記過、尚未寫入的 custom 觸發：沒登記、重複或 abort 丟棄後才寫入的那一筆保持未綁定。
    const index = this.#pending.findIndex((item) => item.channel === 'custom' && item.messageID === hostID);
    const pending = this.#pending[index];
    if (!pending) return;
    this.#bind(entryID, { hostID: pending.messageID, kind: pending.kind });
    this.#pending.splice(index, 1);
  }

  #bindUser(entryID: string, text: string): void {
    const index = this.#pending.findIndex((item) => item.channel === 'user');
    const head = this.#pending[index];
    // 對不上代表這筆不是宿主依序送的那一則；寧可不綁，也不要綁錯。
    if (!head || head.text !== text) return;
    this.#bind(entryID, { hostID: head.messageID, kind: head.kind });
    this.#pending.splice(index, 1);
  }

  // -- assistant 與 entry 綁定 -----------------------------------------------------------------------------------

  /**
   * `message_start(assistant)`：entry 此時尚未寫入，身分掛在 session 層（`message_start` 與 `message_end`
   * 的訊息物件不是同一參考，不能當鍵）。准入在串流開始前完成，因此由這裡把它綁到本次訊息。
   */
  beginAssistantMessage(entryCount: number): string {
    const messageID = this.#createID();
    this.#active = { messageID, sinceEntry: entryCount };
    if (this.#admission && this.#admission.assistantMessageID === undefined) this.#admission = { ...this.#admission, assistantMessageID: messageID };
    return messageID;
  }

  activeAssistantMessageID(): string | undefined {
    return this.#active?.messageID;
  }

  /** 尚未經 `turn_end` 綁定、但已寫入 transcript 的那一筆 active assistant entry。 */
  activeAssistantEntry(entries: readonly SessionEntry[]): { entryID: string; messageID: string } | undefined {
    const active = this.#active;
    if (!active || this.#entryByHost.has(active.messageID)) return undefined;
    const entry = entries.slice(active.sinceEntry).find((item) => item.type === 'message' && item.message.role === 'assistant');
    return entry && !this.#bindings.has(entry.id) ? { entryID: entry.id, messageID: active.messageID } : undefined;
  }

  /** `turn_end`：用公開欄位把本回合的 assistant 與工具結果 entry 綁到宿主身分；綁定一經建立不可變。 */
  completeTurn(turn: { messageEntryId: string; toolResultEntryIds: readonly string[] }): void {
    const hostID = this.#requireActive();
    this.#bind(turn.messageEntryId, { hostID, kind: 'assistant' });
    for (const entryID of turn.toolResultEntryIds) this.#bind(entryID, { hostID, kind: 'toolResult' });
  }

  bindingOf(entryID: string): EntryBinding | undefined {
    return this.#bindings.get(entryID);
  }

  entryOf(messageID: string): string | undefined {
    return this.#entryByHost.get(messageID);
  }

  #bind(entryID: string, binding: EntryBinding): void {
    const existing = this.#bindings.get(entryID);
    if (existing) {
      if (existing.hostID === binding.hostID && existing.kind === binding.kind) return;
      throw new Error('identity: entry already bound');
    }
    if (binding.kind !== 'toolResult') {
      if (this.#entryByHost.has(binding.hostID)) throw new Error('identity: message id already bound');
      this.#entryByHost.set(binding.hostID, entryID);
    }
    this.#bindings.set(entryID, binding);
  }

  #requireActive(): string {
    if (!this.#active) throw new Error('identity: no active assistant message');
    return this.#active.messageID;
  }

  // -- 執行中工具 ------------------------------------------------------------------------------------------------

  /**
   * 記下 transcript 還沒有的事實（已准入參數、子 session id）。結果 entry 寫入前，它讓 `subagent` part 呈現
   * `running`，子 session 因此能在父工具返回前就完成綁定。
   */
  setLiveTool(callID: string, facts: { input?: unknown; metadata?: Readonly<Record<string, unknown>> }): void {
    const key = scopedKey(this.#requireActive(), callID);
    const previous = this.#liveTools.get(key);
    const input = facts.input ?? previous?.input;
    this.#liveTools.set(key, {
      ...(input !== undefined ? { input } : {}),
      metadata: { ...previous?.metadata, ...facts.metadata },
      finished: previous?.finished ?? false,
    });
  }

  /** `tool_execution_end`：之後的 abort 不再把這次呼叫算成中斷。 */
  finishTool(callID: string): void {
    const key = scopedKey(this.#requireActive(), callID);
    this.#liveTools.set(key, { metadata: {}, ...this.#liveTools.get(key), finished: true });
  }

  liveTool(assistantMessageID: string, callID: string): LiveToolState | undefined {
    return this.#liveTools.get(scopedKey(assistantMessageID, callID));
  }

  /** abort 前呼叫：最新 assistant 訊息中尚未執行完的工具呼叫記為中斷，之後寫入的錯誤結果不改變這一點。 */
  markInterrupted(entries: readonly SessionEntry[]): void {
    const index = entries.findLastIndex((entry) => entry.type === 'message' && entry.message.role === 'assistant');
    const latest = entries[index];
    if (latest?.type !== 'message' || latest.message.role !== 'assistant') return;
    const answered = new Set(entries.slice(index + 1).flatMap((entry) =>
      entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message.toolCallId] : []));
    const active = this.activeAssistantEntry(entries);
    const hostID = this.#bindings.get(latest.id)?.hostID ?? (active?.entryID === latest.id ? active.messageID : undefined);
    for (const part of latest.message.content) {
      if (part.type !== 'toolCall' || answered.has(part.id)) continue;
      if (hostID !== undefined && this.liveTool(hostID, part.id)?.finished) continue;
      this.#interrupted.add(scopedKey(latest.id, part.id));
    }
  }

  isInterrupted(entryID: string, callID: string): boolean {
    return this.#interrupted.has(scopedKey(entryID, callID));
  }

  // -- 段界 ------------------------------------------------------------------------------------------------------

  /**
   * `agent_settled` 與 abort 都會呼叫。上一個邊界之後沒有觸發訊息也沒有 assistant 嘗試就不是一次執行：
   * 不切段、不合成終態、段號不遞增（新 session 未送訊、閒置壓縮或用量紀錄後中止）。有觸發但沒回應仍要切段。
   */
  closeSegment(outcome: SegmentOutcome, entries: readonly SessionEntry[]): SegmentBoundary | undefined {
    if (!entries.slice(this.#boundaries.at(-1)?.afterEntries ?? 0).some(isExecutionEntry)) return undefined;
    const boundary = { id: this.#createID(), afterEntries: entries.length, outcome };
    this.#boundaries.push(boundary);
    return boundary;
  }

  /** 目前段號（0 起）。 */
  get executionSegment(): number {
    return this.#boundaries.length;
  }

  segmentBoundaries(): readonly SegmentBoundary[] {
    return this.#boundaries;
  }

  // -- 事件序號與准入 --------------------------------------------------------------------------------------------

  nextEventSeq(): number {
    this.#eventSeq += 1;
    return this.#eventSeq;
  }

  /** `model.call` 准入當下鎖定：只有序號更大且屬於本次 assistant 訊息的事件算這次准入的。 */
  admit(admitNo: number): Admission {
    this.#admission = { admitNo, attempt: 0, minSeq: this.nextEventSeq() };
    return this.#admission;
  }

  /** 重試沿用同一 `admitNo`（不重扣模型呼叫配額）、只加 attempt；重試的 assistant 訊息重新綁定。 */
  retryAdmission(): Admission {
    const active = this.#admission;
    if (!active) throw new Error('identity: no active admission');
    this.#admission = { admitNo: active.admitNo, attempt: active.attempt + 1, minSeq: this.nextEventSeq() };
    return this.#admission;
  }

  endAdmission(): void {
    this.#admission = undefined;
  }

  get admission(): Admission | undefined {
    return this.#admission;
  }

  /** 遲到或跨准入的事件回 undefined。 */
  ownerOf(assistantMessageID: string, seq: number): Admission | undefined {
    const active = this.#admission;
    return active && seq > active.minSeq && active.assistantMessageID === assistantMessageID ? active : undefined;
  }
}
