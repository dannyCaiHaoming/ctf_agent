// progress.note 工具輸入的寫入端驗證。
import { object } from './redaction.js';
import {
  PROGRESS_NOTE_CHALLENGE_MAX, PROGRESS_NOTE_CHECKS_MAX, PROGRESS_NOTE_CHECK_CHARS, PROGRESS_NOTE_REVIEWED_MAX, PROGRESS_NOTE_RISKS_MAX,
  PROGRESS_NOTE_RISK_CHARS, PROGRESS_NOTE_SKIP_REASON_CHARS, REVIEW_MODES, STOP_REASON_CODES, type LedgerNote, type ReviewMode, type StopReasonCode
} from './types.js';
import { CAPABILITY_GAPS, PROGRESS_NOTE_STAGES, PROGRESS_ROUTES } from './vocabulary.js';

export function validateProgressNote(raw: unknown): LedgerNote {
  const value = object(raw);
  const stage = typeof value.stage === 'string' ? value.stage : '';
  const route = typeof value.route === 'string' ? value.route : '';
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  if (!PROGRESS_NOTE_STAGES.has(stage)) throw new Error('progress stage');
  if (!PROGRESS_ROUTES.has(route)) throw new Error('progress route');
  if (!summary || summary.length > 800) throw new Error('progress summary');
  for (const key of ['blocker', 'repeatedRoute', 'nextAction'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 500)) throw new Error(`progress ${key}`);
  }
  let capabilityGap: LedgerNote['capabilityGap'];
  if (value.capabilityGap !== undefined) {
    const gap = object(value.capabilityGap);
    if (typeof gap.kind !== 'string' || !CAPABILITY_GAPS.has(gap.kind) || typeof gap.detail !== 'string' || !gap.detail.trim() || gap.detail.length > 500) throw new Error('progress capability gap');
    capabilityGap = { kind: gap.kind, detail: gap.detail.trim() };
  }
  let challenge: string | undefined;
  if (value.challenge !== undefined) {
    if (typeof value.challenge !== 'string' || !value.challenge.trim() || value.challenge.trim().length > PROGRESS_NOTE_CHALLENGE_MAX) throw new Error(`progress challenge must be a non-empty challenge id of at most ${PROGRESS_NOTE_CHALLENGE_MAX} characters`);
    challenge = value.challenge.trim();
  }
  let reviewed_ids: number[] | undefined;
  if (value.reviewed_ids !== undefined) {
    if (!Array.isArray(value.reviewed_ids) || value.reviewed_ids.length > PROGRESS_NOTE_REVIEWED_MAX || !value.reviewed_ids.every(id => Number.isSafeInteger(id) && (id as number) > 0))
      throw new Error(`progress reviewed_ids must be at most ${PROGRESS_NOTE_REVIEWED_MAX} positive workbook entry ids`);
    reviewed_ids = [...new Set(value.reviewed_ids as number[])].sort((a, b) => a - b);
  }
  let required_checks: string[] | undefined;
  if (value.required_checks !== undefined) {
    if (!Array.isArray(value.required_checks) || value.required_checks.length > PROGRESS_NOTE_CHECKS_MAX
      || !value.required_checks.every(c => typeof c === 'string' && c.trim().length > 0 && c.trim().length <= PROGRESS_NOTE_CHECK_CHARS))
      throw new Error(`progress required_checks must be at most ${PROGRESS_NOTE_CHECKS_MAX} non-empty checks of at most ${PROGRESS_NOTE_CHECK_CHARS} characters`);
    required_checks = (value.required_checks as string[]).map(c => c.trim());
  }
  let skip_review_reason: string | undefined;
  if (value.skip_review_reason !== undefined) {
    if (typeof value.skip_review_reason !== 'string' || !value.skip_review_reason.trim() || value.skip_review_reason.trim().length > PROGRESS_NOTE_SKIP_REASON_CHARS) throw new Error('invalid skip_review_reason');
    skip_review_reason = value.skip_review_reason.trim();
  }
  let stop_reason_code: StopReasonCode | undefined;
  if (value.stop_reason_code !== undefined) {
    if (typeof value.stop_reason_code !== 'string' || !(STOP_REASON_CODES as readonly string[]).includes(value.stop_reason_code)) throw new Error(`progress stop_reason_code must be one of ${STOP_REASON_CODES.join('|')}`);
    if (route !== 'stop_and_report') throw new Error('progress stop_reason_code is only accepted with route stop_and_report');
    stop_reason_code = value.stop_reason_code as StopReasonCode;
  }
  let unverified_risks: string[] | undefined;
  if (value.unverified_risks !== undefined) {
    if (!Array.isArray(value.unverified_risks) || value.unverified_risks.length > PROGRESS_NOTE_RISKS_MAX
      || !value.unverified_risks.every(r => typeof r === 'string' && r.trim().length > 0 && r.trim().length <= PROGRESS_NOTE_RISK_CHARS))
      throw new Error(`progress unverified_risks must be at most ${PROGRESS_NOTE_RISKS_MAX} non-empty risks of at most ${PROGRESS_NOTE_RISK_CHARS} characters`);
    unverified_risks = (value.unverified_risks as string[]).map(r => r.trim());
  }
  let review_mode: ReviewMode | undefined;
  if (value.review_mode !== undefined) {
    if (typeof value.review_mode !== 'string' || !(REVIEW_MODES as readonly string[]).includes(value.review_mode)) throw new Error(`progress review_mode must be one of ${REVIEW_MODES.join('|')}`);
    review_mode = value.review_mode as ReviewMode;
  }
  return { stage, route: route as LedgerNote['route'], summary,
    ...(typeof value.blocker === 'string' ? { blocker: value.blocker.trim() } : {}),
    ...(typeof value.repeatedRoute === 'string' ? { repeatedRoute: value.repeatedRoute.trim() } : {}),
    ...(typeof value.nextAction === 'string' ? { nextAction: value.nextAction.trim() } : {}),
    ...(capabilityGap ? { capabilityGap } : {}),
    ...(challenge !== undefined ? { challenge } : {}), ...(reviewed_ids !== undefined ? { reviewed_ids } : {}), ...(required_checks !== undefined ? { required_checks } : {}),
    ...(skip_review_reason !== undefined ? { skip_review_reason } : {}), ...(stop_reason_code !== undefined ? { stop_reason_code } : {}),
    ...(unverified_risks !== undefined ? { unverified_risks } : {}), ...(review_mode !== undefined ? { review_mode } : {}) };
}
