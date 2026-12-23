/** 控制層的用量帳：擁有各 session 的 assistant／compaction 用量與缺口標記，以及每次模型准入的帳；bindings 只讀。全部同步。 */
import type { NormalizedCompaction } from '@ctf/opencode-bridge';
import { modelUsageFinish, validTokens as validUsageTokens, type ModelCallRecord } from '../model-reliability.js';
import { summarizeUsage, validTokens } from './execution-facts.js';
import type { AuditLog } from './audit-log.js';
import type { Binding, Message, SessionUsage } from './types.js';

export class UsageLedger {
  private readonly usageMessages = new Map<string, Map<string, Message>>();
  private readonly usageGaps = new Set<string>();
  /** V20 §4.3: engine compaction usage per session, keyed by compaction id (deduplicated, monotonic max); never mixed into `usageMessages`. */
  private readonly usageCompactions = new Map<string, Map<string, { status: NormalizedCompaction['status']; tokens?: { input: number; output: number; reasoning: number } }>>();
  /** V18 WP-P5: admission output cap and host projection bytes per admitNo, for `model.call` and the final `model.usage` facts. */
  private readonly admissionCaps = new Map<number, number>();
  private readonly admissionProjectionBytes = new Map<number, number>();
  /** V18 WP-P1: admitNo values whose final `model.usage` fact was written (once each). */
  private readonly usageRecorded = new Set<number>();
  constructor(private readonly bindings: ReadonlyMap<string, Binding>) {}

  setAdmissionCap(admitNo: number, maxOutputTokens: number): void { this.admissionCaps.set(admitNo, maxOutputTokens); }
  admissionCapOf(admitNo: number): number | undefined { return this.admissionCaps.get(admitNo); }
  setAdmissionProjectionBytes(admitNo: number, bytes: number): void { this.admissionProjectionBytes.set(admitNo, bytes); }
  admissionProjectionBytesOf(admitNo: number): number | undefined { return this.admissionProjectionBytes.get(admitNo); }
  /** 認領這個 admitNo 的最終用量事實；只有第一次回傳 true。 */
  claimUsageRecord(admitNo: number): boolean {
    if (this.usageRecorded.has(admitNo)) return false;
    this.usageRecorded.add(admitNo);
    return true;
  }

  /**
   * V18 WP-P1: one `model.usage` fact per admitNo from the final snapshot. Called after the final message observation and the RPC shutdown and
   * before `progress.finalize()`; a repeated call writes nothing new. A reported 0 stays 0; a usage the tracker could not bind stays unavailable.
   */
  recordModelUsage(records: readonly ModelCallRecord[], record: AuditLog['record']): number {
    let written = 0;
    for (const r of records) {
      if (!this.claimUsageRecord(r.admitNo)) continue;
      const reported = r.observedUsage.availability === 'reported';
      // V19 A1: the prompt-usage and request max-tokens fields are appended after the seven V18 fields; none feeds back into the budget.
      const prompt = r.promptUsage, limits = r.requestMaxTokens;
      record(r.sessionID, 'model.usage', true, undefined, { admitNo: r.admitNo, finish: modelUsageFinish(r.finish), availability: r.observedUsage.availability,
        input: reported ? r.observedUsage.input : null, output: reported ? r.observedUsage.output : null, reasoning: reported ? r.observedUsage.reasoning : null,
        maxOutputTokens: this.admissionCapOf(r.admitNo) ?? null,
        promptAvailability: prompt?.availability ?? 'unavailable', cacheRead: prompt?.cacheRead ?? null, cacheWrite: prompt?.cacheWrite ?? null,
        promptTokens: prompt?.promptTokens ?? null, requestKind: r.requestKind ?? 'unknown', maxTokensAvailability: limits?.availability ?? 'unobserved',
        engineMaxTokens: limits?.engineMaxTokens ?? null, effectiveMaxTokens: limits?.effectiveMaxTokens ?? null });
      written++;
    }
    return written;
  }

  get observed(): number {
    const total = this.usageSnapshot().total;
    return total.input + total.output + total.reasoning;
  }
  /** SDK identities only; a later aborted/empty reading cannot erase previously reported consumption. */
  observeUsage(sessionID: string, messages: Message[], compactions: readonly NormalizedCompaction[] = []): void {
    if (!this.bindings.has(sessionID)) throw new Error('usage session not bound');
    this.observeCompactionUsage(sessionID, compactions);
    const known = this.usageMessages.get(sessionID) ?? new Map<string, Message>();
    this.usageMessages.set(sessionID, known);
    const seen = new Set<string>();
    for (const message of messages) {
      const { info } = message;
      if (info.role !== 'assistant') continue;
      if (!info.id || info.sessionID !== sessionID) { this.usageGaps.add(sessionID); continue; }
      seen.add(info.id);
      const previous = known.get(info.id)?.info;
      const tokens = validTokens(info.tokens) ? {
        input: Math.max(previous?.tokens?.input ?? 0, info.tokens.input),
        output: Math.max(previous?.tokens?.output ?? 0, info.tokens.output),
        reasoning: Math.max(previous?.tokens?.reasoning ?? 0, info.tokens.reasoning)
      } : undefined;
      if ((!validTokens(info.tokens) && info.tokens !== undefined) || (!info.tokens && previous?.tokens) || info.error) this.usageGaps.add(sessionID);
      known.set(info.id, { info: { ...info, tokens: tokens ?? previous?.tokens } });
    }
    if ([...known.keys()].some(id => !seen.has(id))) this.usageGaps.add(sessionID);
  }
  /**
   * V20 §4.3: completed and failed compactions both spent tokens, so both count toward the session's usage and the observable budget.
   * Same id counts once and only ever grows; a terminal state never goes back to running. A terminal compaction without legal tokens is
   * reported as incomplete by `usageSnapshot` (never as 0); a running one is simply not finished yet and flags nothing.
   */
  private observeCompactionUsage(sessionID: string, compactions: readonly NormalizedCompaction[]): void {
    if (!compactions.length) return;
    const known = this.usageCompactions.get(sessionID) ?? new Map();
    this.usageCompactions.set(sessionID, known);
    for (const c of compactions) {
      if (!c.id) continue;
      const previous = known.get(c.id);
      const t = c.tokens;
      const tokens = validUsageTokens(t) ? {
        input: Math.max(previous?.tokens?.input ?? 0, t.input), output: Math.max(previous?.tokens?.output ?? 0, t.output),
        reasoning: Math.max(previous?.tokens?.reasoning ?? 0, t.reasoning) } : previous?.tokens;
      known.set(c.id, { status: previous && previous.status !== 'running' && c.status === 'running' ? previous.status : c.status, ...(tokens ? { tokens } : {}) });
    }
  }
  /** A failed SDK read leaves known usage intact and makes the snapshot a lower bound. */
  markUsageIncomplete(sessionID: string): void {
    if (!this.bindings.has(sessionID)) throw new Error('usage session not bound');
    this.usageGaps.add(sessionID);
  }
  usageSnapshot(): { sessions: Record<string, SessionUsage>; total: SessionUsage } {
    const sessions: Record<string, SessionUsage> = {};
    const total: SessionUsage = { assistantMessages: 0, availability: 'unavailable', input: 0, output: 0, reasoning: 0, incomplete: false };
    for (const id of this.bindings.keys()) {
      const usage = summarizeUsage([...(this.usageMessages.get(id)?.values() ?? [])]);
      // V20: compaction calls add to the token sums only; `assistantMessages` stays a count of assistant messages.
      for (const c of this.usageCompactions.get(id)?.values() ?? []) {
        if (c.tokens) { usage.availability = 'reported'; usage.input += c.tokens.input; usage.output += c.tokens.output; usage.reasoning += c.tokens.reasoning; }
        else if (c.status !== 'running') usage.incomplete = true;
      }
      usage.incomplete ||= this.usageGaps.has(id);
      sessions[id] = usage;
      total.assistantMessages += usage.assistantMessages;
      total.input += usage.input; total.output += usage.output; total.reasoning += usage.reasoning;
      total.incomplete ||= usage.incomplete;
      if (usage.availability === 'reported') total.availability = 'reported';
    }
    if (!this.bindings.size) total.incomplete = true;
    return { sessions, total };
  }
}
