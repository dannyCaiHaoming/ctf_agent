import type { AuditRecord } from './control-service.js';
import { CRITIC_HISTORY_MAX, PROGRESS_NOTE_CHALLENGE_MAX, criticReviewApplies } from './progress-ledger.js';
import { clipChars } from './projection-text.js';

/** V8 §2.3.1: UTF-8 bytes of `JSON.stringify(entries)`, separate from the 12,000-character Critic workbook budget. */
export const CRITIC_HISTORY_MAX_BYTES = 1_536;
const CRITIC_HISTORY_SUMMARY_CHARS = 160, CRITIC_HISTORY_CHECK_CHARS = 120, CRITIC_HISTORY_CHECKS_MAX = 3;
export interface CriticHistoryProjectionEntry { seq: number; challenge?: string; stage: string; route: string; summary: string; reviewed_ids?: number[]; required_checks?: string[]; review_mode?: 'triage' | 'stop_review' }
/**
 * Newest CRITIC_HISTORY_MAX Critic notes per challenge applying to the given challenges (notes naming none share one bucket), in seq order.
 * `clean` runs again at presentation, before any clipping, so a secret registered after the note is masked as a whole.
 */
export function buildCriticHistory(audit: readonly AuditRecord[], challenges: readonly string[], clean: (text: string) => string): CriticHistoryProjectionEntry[] | undefined {
  const buckets = new Map<string | undefined, CriticHistoryProjectionEntry[]>();
  for (const a of audit) {
    if (a.allow !== true || a.op !== 'progress.note' || a.role !== 'recovery-critic') continue;
    const d = (a.detail && typeof a.detail === 'object' ? a.detail : {}) as Record<string, unknown>;
    const challenge = typeof d.challenge === 'string' ? d.challenge : undefined;
    if (!challenges.some(id => criticReviewApplies({ seq: a.seq, ...(challenge !== undefined ? { challenge } : {}) }, id))) continue;
    const reviewed = (Array.isArray(d.reviewed_ids) ? d.reviewed_ids : []).filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0);
    const checks = (Array.isArray(d.required_checks) ? d.required_checks : []).filter((c): c is string => typeof c === 'string').slice(0, CRITIC_HISTORY_CHECKS_MAX);
    const bucket = buckets.get(challenge) ?? [];
    bucket.push({ seq: a.seq, ...(challenge !== undefined ? { challenge: clipChars(clean(challenge), PROGRESS_NOTE_CHALLENGE_MAX) } : {}),
      stage: clean(String(d.stage ?? '')), route: clean(String(d.route ?? '')), summary: clipChars(clean(String(d.summary ?? '')), CRITIC_HISTORY_SUMMARY_CHARS),
      ...(reviewed.length ? { reviewed_ids: reviewed } : {}),
      ...(checks.length ? { required_checks: checks.map(c => clipChars(clean(c), CRITIC_HISTORY_CHECK_CHARS)) } : {}),
      ...(d.review_mode === 'triage' || d.review_mode === 'stop_review' ? { review_mode: d.review_mode } : {}) });
    if (bucket.length > CRITIC_HISTORY_MAX) bucket.shift();
    buckets.set(challenge, bucket);
  }
  const entries = [...buckets.values()].flat().sort((a, b) => a.seq - b.seq);
  return entries.length ? fitCriticHistory(entries) : undefined;
}
/** Deterministic fit: drop the oldest entries down to one, then that entry's required_checks and reviewed_ids from the tail, then shorten its summary by code point. */
export function fitCriticHistory(input: readonly CriticHistoryProjectionEntry[], maxBytes = CRITIC_HISTORY_MAX_BYTES): CriticHistoryProjectionEntry[] {
  const entries = [...input];
  const fits = () => Buffer.byteLength(JSON.stringify(entries), 'utf8') <= maxBytes;
  while (entries.length > 1 && !fits()) entries.shift();
  if (!entries.length || fits()) return entries;
  const last: CriticHistoryProjectionEntry = structuredClone(entries[0]!);
  entries[0] = last;
  for (const key of ['required_checks', 'reviewed_ids'] as const) {
    while (last[key] && !fits()) { last[key]!.pop(); if (!last[key]!.length) delete last[key]; }
  }
  const chars = Array.from(last.summary);
  while (chars.length && !fits()) { chars.pop(); last.summary = `${chars.join('')}…`; }
  return entries;
}
