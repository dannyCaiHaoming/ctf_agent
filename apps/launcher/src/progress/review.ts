// Critic 復核涵蓋、工作簿 audit 摺疊與復核相關的摘要視圖。
import { isWorkbookRefutation, parseStoredWorkbookInvalidates } from '../experience/workbook-entries.js';
import { CRITIC_INVALIDATED_BY_MAX } from '../workbook.js';
import { ledgerNote } from './audit-projection.js';
import { object } from './redaction.js';
import { REVIEW_MODES, type LedgerNote, type ProgressEvent, type ReviewMode } from './types.js';


/** A Critic progress.note reduced to what review closure needs: its sequence, the challenge it names, the ids it lists and its review mode. */
export interface CriticReview { seq: number; challenge?: string; reviewed_ids?: readonly number[]; review_mode?: ReviewMode }
/**
 * V18 (R2-MF-03) review coverage matrix, the one constructor of a CriticReview from an admitted Critic note detail (or projected facts):
 *
 * | review_mode     | reviewed_ids absent              | reviewed_ids []  | reviewed_ids [ids]   |
 * | absent (legacy) | covers every earlier entry       | covers none      | covers listed only   |
 * | triage          | covers none                      | covers none      | covers listed only   |
 * | stop_review     | covers none                      | covers none      | covers listed only   |
 *
 * With a mode the listed ids are the whole claim, so an absent list is normalized to an empty one here and every rule below needs no
 * mode branch. Any applicable note still counts as a Critic review (no_critic_review) and as the boundary after which later entries are
 * post-Critic writes; one that does not cover an entry never makes it disappear.
 */
export function criticReviewOf(seq: number, detail: Record<string, unknown>): CriticReview {
  const mode = typeof detail.review_mode === 'string' && (REVIEW_MODES as readonly string[]).includes(detail.review_mode) ? detail.review_mode as ReviewMode : undefined;
  const ids = Array.isArray(detail.reviewed_ids) ? detail.reviewed_ids.filter((id): id is number => typeof id === 'number') : mode ? [] : undefined;
  return { seq, ...(typeof detail.challenge === 'string' && detail.challenge ? { challenge: detail.challenge } : {}), ...(ids ? { reviewed_ids: ids } : {}), ...(mode ? { review_mode: mode } : {}) };
}
/**
 * Review closure (role-review design §2.1), shared by the ledger and the control service: a refutation is reviewed when a later Critic note
 * applies to its challenge (the note names that challenge or names none) and either lists the entry id or lists no ids at all (legacy note,
 * sequence rule). A note that lists ids never clears an entry it does not list. Mechanical identity and sequence only; never reads text.
 */
export function isRefutationReviewed(entry: { id: number; challenge: string | null | undefined; seq: number; activeInvalidators?: ReadonlyArray<{ id: number; seq?: number }> }, reviews: readonly CriticReview[]): boolean {
  const invs = entry.activeInvalidators;
  if (!invs || invs.length === 0) {
    return reviews.some(r => r.seq >= entry.seq && criticReviewApplies(r, entry.challenge) && (r.reviewed_ids === undefined || r.reviewed_ids.includes(entry.id)));
  }
  return invs.some(inv =>
    typeof inv.seq === 'number' && Number.isFinite(inv.seq) &&
    reviews.some(r => r.seq >= Math.max(entry.seq, inv.seq!) && criticReviewApplies(r, entry.challenge) && (r.reviewed_ids === undefined || r.reviewed_ids.includes(inv.id) || r.reviewed_ids.includes(entry.id)))
  );
}
/**
 * V18 (MF-09): per-entry post-Critic coverage, shared by stop readiness, warnings and the offline replay. An entry keeps its own audit seq: it is
 * pending when an applicable Critic note came before it and no applicable note after it covers it (no ids listed: legacy, covers all; ids listed:
 * only those; an empty list covers none). A later note that does not cover it never makes it disappear.
 */
export function isPostCriticPending(entry: { id: number; challenge: string | null | undefined; seq: number }, reviews: readonly CriticReview[]): boolean {
  const applicable = reviews.filter(r => criticReviewApplies(r, entry.challenge));
  return applicable.some(r => r.seq < entry.seq) && !applicable.some(r => r.seq > entry.seq && (r.reviewed_ids === undefined || r.reviewed_ids.includes(entry.id)));
}
export function criticReviewApplies(review: CriticReview, challenge: string | null | undefined): boolean {
  return review.challenge === undefined || review.challenge === challenge;
}
export function criticReviews(live: readonly ProgressEvent[]): CriticReview[] {
  return live.filter(event => event.kind === 'critic' && event.op === 'progress.note').map(event => criticReviewOf(event.seq, object(event.facts)));
}
/** closuresSinceReview 需要的最小事件；`candidate` 只由工作簿 slot=candidate 的條目產生。 */
export type ClosureReviewEvent =
  | { kind: 'critic'; challenge?: unknown }
  | { kind: 'candidate'; challenge: string; status?: unknown }
  | { kind: 'closure'; challenge: string; trigger?: unknown };
/**
 * 每題自最近一次適用的 Critic note 或候選登記以來的探索 closure 次數，ControlService 與 ledger digest 共用。
 * `time_reserve` 是時限收束、不算。具名 Critic note 只重置該題，無名（含空白）重置全部；候選僅在 proposed 或省略 status 時重置。
 * 事件須依發生順序，且呼叫者已濾掉被拒與結果未知的記錄。
 */
export function closureReviewCounts(events: readonly ClosureReviewEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.kind === 'closure') {
      if (event.trigger !== 'time_reserve') counts.set(event.challenge, (counts.get(event.challenge) ?? 0) + 1);
    } else if (event.kind === 'candidate') {
      if (event.status === undefined || event.status === 'proposed') counts.delete(event.challenge);
    } else {
      const named = typeof event.challenge === 'string' ? event.challenge.trim() : '';
      if (named) counts.delete(named); else counts.clear();
    }
  }
  return counts;
}
/** Normalized admitted workbook.entry event for the shared audit fold (TS ControlService and ledger). */
export interface WorkbookAuditEvent {
  seq: number;
  challenge: string | null | undefined;
  id: number;
  slot: string;
  status?: string;
  supersedes?: number;
  invalidates?: unknown;
}
export interface WorkbookAuditFoldEntry {
  seq: number;
  challenge: string | null;
  id: number;
  slot: string;
  status?: string;
  supersedes?: number;
  invalidates: number[];
}
export interface WorkbookAuditFold {
  live: Map<string, WorkbookAuditFoldEntry>;
  invalidators: Map<string, Array<{ id: number; seq: number }>>;
  restoredSeq: Map<string, number>;
  entrySeq: Map<string, number>;
}
export const workbookAuditKey = (challenge: string | null | undefined, id: number): string => `${challenge ?? ''}\0${id}`;
/**
 * V19 B2b: one folding state machine for workbook.entry audits (shared by the ControlService stop/review checks and the ledger).
 * Events are scanned by ascending seq; `supersedes` and duplicate-id rewrites remove the old entry and its source relations first,
 * new relations only target existing live same-challenge refutations with an earlier seq, and an affected live refutation whose
 * invalidator set becomes empty records restoredSeq = the current event seq (an atomic handoff to a new source does not restore).
 */
export function foldWorkbookAuditState(events: readonly WorkbookAuditEvent[]): WorkbookAuditFold {
  const live = new Map<string, WorkbookAuditFoldEntry>();
  const invMaps = new Map<string, Map<number, { id: number; seq: number }>>();
  const restoredSeq = new Map<string, number>();
  const entrySeq = new Map<string, number>();
  // A superseded key is permanently dead (matches the SQLite fold and the offline terminal semantics); a reused id never revives it.
  const dead = new Set<string>();
  const ordered = events
    .filter(e => typeof e.seq === 'number' && Number.isFinite(e.seq) && typeof e.id === 'number' && Number.isSafeInteger(e.id) && e.id >= 1 && typeof e.slot === 'string')
    .sort((a, b) => a.seq - b.seq);
  const removeLive = (key: string, affected: Set<string>) => {
    const old = live.get(key);
    if (!old) return;
    live.delete(key);
    for (const t of old.invalidates) {
      const targetKey = workbookAuditKey(old.challenge, t);
      const m = invMaps.get(targetKey);
      if (m && m.has(old.id)) { m.delete(old.id); affected.add(targetKey); }
    }
    invMaps.delete(key);
    restoredSeq.delete(key);
  };
  for (const ev of ordered) {
    const challenge = typeof ev.challenge === 'string' && ev.challenge ? ev.challenge : null;
    const key = workbookAuditKey(challenge, ev.id);
    const status = typeof ev.status === 'string' ? ev.status : undefined;
    const supersedes = typeof ev.supersedes === 'number' && Number.isSafeInteger(ev.supersedes) && ev.supersedes >= 1 ? ev.supersedes : undefined;
    const cleanInv = parseStoredWorkbookInvalidates({ slot: ev.slot, status, invalidates: ev.invalidates, supersedes }, ev.id) ?? [];
    const affected = new Set<string>();
    if (supersedes !== undefined) {
      const oldKey = workbookAuditKey(challenge, supersedes);
      dead.add(oldKey);
      if (live.has(oldKey)) removeLive(oldKey, affected);
    }
    entrySeq.set(key, ev.seq);
    if (dead.has(key)) {
      // A dead key never revives, but the supersedes removal it triggered still settles affected live refutations atomically.
      for (const tKey of affected) {
        if (!live.has(tKey)) continue;
        if ((invMaps.get(tKey)?.size ?? 0) === 0) restoredSeq.set(tKey, ev.seq);
      }
      continue;
    }
    if (live.has(key)) removeLive(key, affected);
    const entry: WorkbookAuditFoldEntry = {
      seq: ev.seq, challenge, id: ev.id, slot: ev.slot,
      ...(status !== undefined ? { status } : {}), ...(supersedes !== undefined ? { supersedes } : {}), invalidates: cleanInv,
    };
    live.set(key, entry);
    for (const t of cleanInv) {
      const targetKey = workbookAuditKey(challenge, t);
      const target = live.get(targetKey);
      if (!target || !isWorkbookRefutation(target) || ev.seq <= target.seq) continue;
      let m = invMaps.get(targetKey);
      if (!m) { m = new Map(); invMaps.set(targetKey, m); }
      m.set(ev.id, { id: ev.id, seq: ev.seq });
    }
    for (const tKey of affected) {
      if (!live.has(tKey)) continue;
      if ((invMaps.get(tKey)?.size ?? 0) === 0) restoredSeq.set(tKey, ev.seq);
    }
  }
  const invalidators = new Map<string, Array<{ id: number; seq: number }>>();
  for (const [key, m] of invMaps) invalidators.set(key, [...m.values()].sort((a, b) => a.id - b.id));
  for (const [key, entry] of live) if (isWorkbookRefutation(entry) && !invalidators.has(key)) invalidators.set(key, []);
  return { live, invalidators, restoredSeq, entrySeq };
}

export function countOf(value: unknown): number | 'unknown' {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
}

/** Fold workbook.entry events by supersedes/invalidates to compute currently live entries; shared across digest and terminal summary. */
interface ActiveWorkbookRecord {
  id: number;
  challenge: string | null;
  slot: string;
  status: string;
  seq: number;
  tested: number;
  assumed: number;
  testedNonExec: number | null;
  text: unknown;
  hasTest: boolean;
  effectiveSeq: number;
  activeInvalidators: Array<{ id: number; seq: number }>;
  invalidatedBy: number[];
}
export function foldActiveWorkbookEntries(live: readonly ProgressEvent[]): ActiveWorkbookRecord[] {
  const events: WorkbookAuditEvent[] = [];
  const meta = new Map<string, Record<string, unknown>>();
  for (const event of live) {
    if (event.op !== 'workbook.entry' || event.status === 'denied' || event.role === 'recovery-critic') continue;
    const facts = object(event.facts);
    if (typeof facts.id !== 'number' || !Number.isSafeInteger(facts.id) || facts.id < 1) continue;
    const challenge = event.challenge ?? null, key = workbookAuditKey(challenge, facts.id);
    events.push({
      seq: event.seq, challenge, id: facts.id, slot: typeof facts.slot === 'string' ? facts.slot : '',
      ...(typeof facts.status === 'string' ? { status: facts.status } : {}),
      ...(typeof facts.supersedes === 'number' ? { supersedes: facts.supersedes } : {}),
      invalidates: facts.invalidates,
    });
    meta.set(key, facts);
  }
  const fold = foldWorkbookAuditState(events), records: ActiveWorkbookRecord[] = [];
  for (const [key, entry] of fold.live) {
    const facts = meta.get(key);
    if (!facts) continue;
    const activeInvalidators = fold.invalidators.get(key) ?? [];
    const entrySeq = fold.entrySeq.get(key) ?? entry.seq;
    records.push({
      id: entry.id,
      challenge: entry.challenge,
      slot: entry.slot,
      status: entry.status ?? '',
      seq: entry.seq,
      tested: countOf(facts.premises_tested) === 'unknown' ? 0 : facts.premises_tested as number,
      assumed: countOf(facts.premises_assumed) === 'unknown' ? 0 : facts.premises_assumed as number,
      testedNonExec: countOf(facts.tested_non_exec) === 'unknown' ? null : facts.tested_non_exec as number,
      text: facts.text ?? '',
      hasTest: facts.has_test === true,
      effectiveSeq: Math.max(entrySeq, fold.restoredSeq.get(key) ?? 0),
      activeInvalidators,
      invalidatedBy: activeInvalidators.map(inv => inv.id),
    });
  }
  return records;
}

const UNREVIEWED_REFUTATIONS_MAX = 8;
export const isRefutationRecord = (e: ActiveWorkbookRecord) => e.slot === 'refuted' || (e.slot === 'hypotheses' && e.status === 'refuted');
/** Live refutations (refuted slot or hypotheses marked refuted) no applicable Critic progress.note has reviewed (see isRefutationReviewed). */
export function unreviewedRefutations(events: readonly ProgressEvent[]): Array<{ id: number; challenge: string | null; slot: string; seq: number; premises_assumed: number; tested_non_exec: number; reason: unknown; invalidated_by?: number[]; invalidated_by_count?: number; invalidated_by_omitted?: number }> {
  const live = events.filter(event => event.status !== 'denied');
  const reviews = criticReviews(live);
  return foldActiveWorkbookEntries(live)
    .filter(e => isRefutationRecord(e) && !isRefutationReviewed({ id: e.id, challenge: e.challenge, seq: e.effectiveSeq, ...(e.activeInvalidators.length ? { activeInvalidators: e.activeInvalidators } : {}) }, reviews))
    .sort((a, b) => a.effectiveSeq - b.effectiveSeq || a.id - b.id)
    .slice(-UNREVIEWED_REFUTATIONS_MAX)
    .map(e => {
      const base = { id: e.id, challenge: e.challenge, slot: e.slot, seq: e.seq, premises_assumed: e.assumed, tested_non_exec: e.testedNonExec ?? 0, reason: e.text };
      if (!e.invalidatedBy.length) return base;
      const shown = e.invalidatedBy.slice(0, CRITIC_INVALIDATED_BY_MAX);
      return { ...base, invalidated_by: shown, invalidated_by_count: e.invalidatedBy.length,
        ...(e.invalidatedBy.length > shown.length ? { invalidated_by_omitted: e.invalidatedBy.length - shown.length } : {}) };
    });
}

/** Questions closed in this run (workbook.entry events with status dropped or answered), newest last, at most WORKBOOK_CLOSURES_MAX; the reason is the event's truncated text. */
const WORKBOOK_CLOSURES_MAX = 8;
const CLOSED_QUESTION_STATUS = new Set(['dropped', 'answered']);
export function workbookClosures(events: readonly ProgressEvent[]): Array<{ id: unknown; status: unknown; seq: number; reason: unknown }> {
  return events.filter(event => event.op === 'workbook.entry' && event.status !== 'denied' && event.facts?.slot === 'questions' && CLOSED_QUESTION_STATUS.has(String(event.facts.status)))
    .slice(-WORKBOOK_CLOSURES_MAX).map(event => ({ id: event.facts!.id, status: event.facts!.status, seq: event.seq, reason: event.facts!.text ?? '' }));
}

/**
 * The newest Critic progress.notes per challenge (already sanitized by the projection), so a later review can check what an earlier one required.
 * Each challenge keeps its own newest CRITIC_HISTORY_MAX notes (notes without a challenge share one bucket), so one challenge's reviews never
 * push another's out; the merged list is in seq order.
 */
export const CRITIC_HISTORY_MAX = 4;
export function criticHistory(events: readonly ProgressEvent[]): Array<Record<string, unknown>> {
  const buckets = new Map<string, Array<{ event: ProgressEvent; note: LedgerNote }>>();
  for (const event of events) {
    if (event.kind !== 'critic' || event.op !== 'progress.note' || event.status === 'denied') continue;
    const note = ledgerNote(object(event.facts), []), key = note.challenge ?? '';
    const bucket = buckets.get(key) ?? [];
    bucket.push({ event, note });
    if (bucket.length > CRITIC_HISTORY_MAX) bucket.shift();
    buckets.set(key, bucket);
  }
  return [...buckets.values()].flat().sort((a, b) => a.event.seq - b.event.seq).map(({ event, note }) => {
    return { seq: event.seq, at: event.at, challenge: note.challenge ?? null, stage: note.stage, route: note.route, summary: note.summary,
      ...(note.blocker !== undefined ? { blocker: note.blocker } : {}), ...(note.nextAction !== undefined ? { nextAction: note.nextAction } : {}),
      ...(note.reviewed_ids !== undefined ? { reviewed_ids: note.reviewed_ids } : {}), ...(note.required_checks !== undefined ? { required_checks: note.required_checks } : {}),
      ...(note.review_mode !== undefined ? { review_mode: note.review_mode } : {}) };
  });
}
