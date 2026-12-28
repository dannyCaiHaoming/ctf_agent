// progress ledger 的入口：事件落盤與 digest 編排，並維持既有匯出面。
// 實作依職責放在 progress/。
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuditRecord } from './control/types.js';
import { projectAudit } from './progress/audit-projection.js';
import { renderProgressMarkdown } from './progress/markdown.js';
import { object } from './progress/redaction.js';
import { criticHistory, unreviewedRefutations, workbookClosures } from './progress/review.js';
import { repeated, stagnation } from './progress/stagnation.js';
import type { FinalSummary, ProgressEvent } from './progress/types.js';

export { renderProgressMarkdown };
export { validateProgressNote } from './progress/note.js';
export { fingerprintJson, redactProgressText, summarizeToolArgs } from './progress/redaction.js';
export {
  CRITIC_HISTORY_MAX, closureReviewCounts, criticReviewApplies, criticReviewOf, foldWorkbookAuditState, isPostCriticPending, isRefutationReviewed, workbookAuditKey,
  type ClosureReviewEvent, type CriticReview, type WorkbookAuditEvent, type WorkbookAuditFold, type WorkbookAuditFoldEntry
} from './progress/review.js';
export {
  PROGRESS_NOTE_CHALLENGE_MAX, PROGRESS_NOTE_CHECKS_MAX, PROGRESS_NOTE_CHECK_CHARS, PROGRESS_NOTE_REVIEWED_MAX, PROGRESS_NOTE_RISKS_MAX,
  PROGRESS_NOTE_RISK_CHARS, PROGRESS_NOTE_SKIP_REASON_CHARS, REVIEW_MODES, STOP_REASON_CODES,
  type ProgressEvent, type ReviewMode, type StopReasonCode, type ToolArgumentSummary
} from './progress/types.js';

/** 送達／讀取紀錄只供 progress.jsonl 離線檢視；模型可見的 digest 留 facts 鍵但清空，不重複帶入已呈現的內容。 */
const DIGEST_FACTLESS_OPS: ReadonlySet<string> = new Set(['context.presented', 'knowledge.signal', 'assign.recommended']);

/**
 * digest 的 facts 是模型可見的：拒絕類別只供稽核（progress.jsonl 保留），這裡剔除。
 * `tool.execute` 的 `transport` 與 `tool.settled` 的 `httpBatch`（皆為封閉 enum／整數）刻意保留，是模型可見的新事實。
 */
function digestFacts(event: ProgressEvent): Record<string, unknown> {
  if (DIGEST_FACTLESS_OPS.has(event.op)) return {};
  const { denialCategory: _auditOnly, ...facts } = event.facts ?? {};
  return facts;
}

export class ProgressLedger {
  private readonly events: ProgressEvent[] = [];
  private readonly directory: string;
  private readonly runId: string;
  private readonly redactions: readonly string[];
  private tail: Promise<unknown> = Promise.resolve();
  private failure?: unknown;

  constructor(options: { directory: string; runId: string; redactions?: readonly string[]; startedAt?: number }) {
    this.directory = options.directory; this.runId = options.runId; this.redactions = options.redactions ?? [];
  }

  async initialize(): Promise<void> {
    await writeFile(join(this.directory, 'progress.jsonl'), '', { flag: 'wx' });
  }

  append(record: AuditRecord): void {
    const event = projectAudit([record], this.runId, this.redactions)[0]!;
    // A one-record projection cannot compute settle duration; preserve duration from the full in-memory timeline on the next event.
    const prior = this.events.findLast(e => e.op === 'tool.registered' && e.sessionId === event.sessionId && e.facts?.callID === object(record.detail).callID);
    if (event.op === 'tool.settled' && prior) {
      const duration = Math.max(0, Date.parse(event.at) - Date.parse(prior.at));
      event.facts = { ...event.facts, durationMs: duration };
    }
    this.events.push(event);
    this.tail = this.tail.then(() => appendFile(join(this.directory, 'progress.jsonl'), `${JSON.stringify(event)}\n`)).catch(error => { this.failure ??= error; });
  }

  async flush(): Promise<void> {
    await this.tail;
    if (this.failure) throw this.failure;
  }

  async finalize(summary: FinalSummary): Promise<void> {
    await this.flush();
    const report = renderProgressMarkdown(this.events, summary);
    await writeFile(join(this.directory, 'progress.md'), report, { flag: 'wx' });
  }
}

export function progressDigest(audit: readonly AuditRecord[], input: { runId: string; redactions?: readonly string[]; limit?: number;
  usage?: { availability: string; input: number; output: number; reasoning: number; incomplete: boolean } }): Record<string, unknown> {
  const events = projectAudit(audit, input.runId, input.redactions);
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 80)));
  const compact = (event: ProgressEvent) => ({ seq: event.seq, at: event.at, role: event.role ?? null, challenge: event.challenge ?? null,
    kind: event.kind, op: event.op, status: event.status, summary: event.summary, facts: digestFacts(event) });
  return {
    schema: 'progress-digest/v1', runId: input.runId, generatedAt: new Date().toISOString(), eventCount: events.length,
    usage: input.usage ? { availability: input.usage.availability, observableTokens: input.usage.input + input.usage.output + input.usage.reasoning, incomplete: input.usage.incomplete } : null,
    repeated: repeated(events).map(group => ({ ...group, fingerprint: group.fingerprint.slice(0, 16) })),
    stagnation: stagnation(events),
    latestCritic: [...events].reverse().find(event => event.kind === 'critic') ?? null,
    latestDecision: [...events].reverse().find(event => event.kind === 'decision') ?? null,
    criticHistory: criticHistory(events),
    workbookClosures: workbookClosures(events),
    unreviewedRefutations: unreviewedRefutations(events),
    recent: events.slice(-limit).map(compact)
  };
}
