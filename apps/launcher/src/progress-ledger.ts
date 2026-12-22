import { createHash } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AuditRecord } from './control-service.js';
import { isWorkbookRefutation, parseStoredWorkbookInvalidates } from './experience-store.js';
import { CRITIC_INVALIDATED_BY_MAX } from './workbook.js';
import { ROUND_MODES, isRunEndReason } from './run-lifecycle.js';

export interface ToolArgumentSummary {
  summary: Record<string, unknown>;
  fingerprint: string;
}

export interface ProgressEvent {
  v: 1;
  seq: number;
  at: string;
  elapsedMs: number;
  runId: string;
  sessionId: string;
  role?: string;
  challenge?: string;
  kind: 'run' | 'session' | 'model' | 'tool' | 'dispatch' | 'critic' | 'decision' | 'evidence' | 'budget' | 'error';
  op: string;
  status: string;
  summary: string;
  facts?: Record<string, unknown>;
}

interface LedgerNote {
  stage: string;
  route: 'continue' | 'redirect' | 'stop_and_report';
  summary: string;
  blocker?: string;
  repeatedRoute?: string;
  nextAction?: string;
  capabilityGap?: { kind: string; detail: string };
  /** Challenge this note reviews or decides; absent on legacy notes (applies to every challenge). */
  challenge?: string;
  /** Workbook entry ids the Critic actually reviewed; absent on legacy notes (falls back to the sequence rule). */
  reviewed_ids?: number[];
  /** At most three short, checkable actions a redirect requires. */
  required_checks?: string[];
  /** Why a Coordinator stop_and_report skips the pending Critic/Engineer review (redacted before audit); suppresses the non-blocking review warnings. */
  skip_review_reason?: string;
  /** V18 WP-P4: closed-set reason of a Coordinator stop_and_report; a role claim, never a success state (`solved` changes nothing). */
  stop_reason_code?: StopReasonCode;
  /** V18 WP-P4: at most three short risks the Coordinator or Critic could not verify (cleaned before audit). */
  unverified_risks?: string[];
  /** V18 WP-P2: Recovery Critic only; with a mode, review coverage follows the listed reviewed_ids alone (see criticReviewOf). */
  review_mode?: ReviewMode;
  /** V21: the host's check of `stop_reason_code` against its own facts (the five checkable codes only); written by the control service, not by a role. */
  stopReasonSupported?: boolean;
}
export const STOP_REASON_CODES = ['solved', 'target_unreachable', 'budget_exhausted', 'time_reserve', 'channels_exhausted', 'hypotheses_exhausted', 'capability_gap', 'other'] as const;
export type StopReasonCode = typeof STOP_REASON_CODES[number];
export const REVIEW_MODES = ['triage', 'stop_review'] as const;
export type ReviewMode = typeof REVIEW_MODES[number];
export const PROGRESS_NOTE_RISKS_MAX = 3, PROGRESS_NOTE_RISK_CHARS = 120;

export const PROGRESS_NOTE_CHALLENGE_MAX = 128, PROGRESS_NOTE_REVIEWED_MAX = 32, PROGRESS_NOTE_CHECKS_MAX = 3, PROGRESS_NOTE_CHECK_CHARS = 160, PROGRESS_NOTE_SKIP_REASON_CHARS = 300;

interface FinalSummary {
  rootResult?: import('./root-result.js').RootResult;
  trustedResults?: { publications: number; verifications: number; completions: number };
  status: string;
  model: string;
  budget: { maxModelCalls: number; maxObservableTokens: number };
  usage: { availability: string; observableTokens: number; lowerBound: boolean };
}

const PROGRESS_NOTE_STAGES = new Set(['intake', 'recon', 'strategy', 'solve', 'engineering', 'verification', 'recovery', 'finalize']);
const PROGRESS_ROUTES = new Set(['continue', 'redirect', 'stop_and_report']);
const CAPABILITY_GAPS = new Set(['skill', 'reference', 'tool', 'coordination', 'environment', 'harness_contract', 'unknown']);
// Fixed vocabularies for the terminal-evidence section: anything outside them is rendered as `unknown`, never echoed.
const STOP_REASONS = new Set(['completed', 'budget', 'deadline', 'error', 'user_cancelled', 'model_request_timeout', 'model_stream_stalled', 'provider_error']);
const RUN_STATUSES = new Set(['completed', 'failed', 'budget_exceeded', 'deadline_exceeded', 'cancelled']);
// V3 §2.1.3 fixed vocabularies of model.settled / model.retry facts; anything else is dropped, never echoed.
const MODEL_OUTCOMES = new Set(['completed', 'request_timeout', 'stream_stalled', 'provider_error', 'cancelled', 'deadline_exceeded', 'budget_exceeded', 'local_error', 'incomplete']);
// V18 stop.readiness / stop.gate blocker codes (control-service.ts STOP_BLOCKERS); anything else is dropped.
const STOP_BLOCKER_CODES = ['unreviewed_refutations', 'post_critic_entries', 'post_critic_closed_questions', 'no_critic_review', 'critic_redirect_unexecuted',
  'open_hypotheses', 'open_questions', 'proposed_candidates', 'latest_critic_zero_note'] as const;
// V18 model.usage finish vocabulary (model-reliability.ts MODEL_USAGE_FINISHES).
const MODEL_USAGE_FINISHES = new Set(['stop', 'length', 'tool-calls', 'content-filter', 'error', 'other', 'unknown']);
// V19 A1 closed vocabularies (model-reliability.ts ModelRequestKind / RequestMaxTokensAvailability).
const MODEL_REQUEST_KINDS = new Set(['primary', 'compaction', 'unknown']);
const MAX_TOKENS_AVAILABILITIES = new Set(['reported', 'host_cap_only', 'invalid_engine_value', 'unobserved']);
const MODEL_TIMEOUT_SOURCES = new Set(['none', 'overall_deadline', 'request_timeout', 'stream_idle_timeout', 'provider_retry_limit']);
// V4 §2.5 model.child_isolated facts: local stop reasons and stop-result states; anything else is dropped.
const CHILD_ISOLATION_REASONS = new Set(['child_model_request_timeout', 'child_model_stream_stalled', 'child_provider_error']);
// V6.1 §1.2 model.child_isolated.wake outcomes; dynamic error text is never echoed.
const CHILD_ISOLATION_WAKE_OUTCOMES = new Set(['sent', 'already_delivered', 'unavailable', 'failed', 'skipped']);
// V12-2 solver.closure.cap / solver.closure.cap.wake facts; anything else is dropped. The wake shares the outcome vocabulary above.
const SOLVER_CLOSURE_REASONS = new Set(['stagnation', 'turn_model_calls', 'turn_wall_clock', 'time_reserve', 'context_pressure']);
const CLOSURE_CAP_REASON = 'solver_closure_grace_exhausted';
// V14 static_analyst.cap / static_analyst.cap.wake facts, under the same rule.
const STATIC_ANALYST_CAP_REASON = 'static_analyst_model_calls_exhausted';
const CHILD_STOP_STATES = new Set(['stopped', 'unknown', 'completed', 'failed']);
const MODEL_ERROR_CLASSES = new Set(['auth', 'rate_limit', 'server_error', 'client_error', 'context_overflow', 'content_filter', 'output_length', 'network_or_timeout', 'aborted', 'unknown']);
const VERIFICATION_JUDGMENTS = new Set(['verified', 'rejected', 'inconclusive']);
const COMPLETION_OUTCOMES = new Set(['accepted', 'rejected', 'duplicate', 'invalid_state', 'closed']);
const FLAG = /\b(?:flag|ctf|picoctf|htb|ductf|uiuctf|csawctf|asis|hitcon|tjctf)\{[^}\r\n]{1,512}\}/gi;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
}

export function fingerprintJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function redactProgressText(value: string, redactions: readonly string[] = []): string {
  let result = value;
  for (const secret of [...redactions].filter(Boolean).sort((a, b) => b.length - a.length)) result = result.split(secret).join('<redacted>');
  return result.replace(FLAG, '<redacted-flag>');
}

function shortText(value: unknown, redactions: readonly string[], max = 500): string {
  return redactProgressText(String(value ?? ''), redactions).slice(0, max);
}

function safeString(value: unknown, redactions: readonly string[]): string | undefined {
  return typeof value === 'string' ? shortText(value, redactions) : undefined;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function cleanUrl(value: unknown, redactions: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return shortText(url.toString(), redactions);
  } catch {
    return shortText(value.split(/[?#]/, 1)[0], redactions);
  }
}

/** A deliberately small, model-visible projection: bodies and values never leave the raw evidence store. */
export function summarizeToolArgs(tool: string, args: Record<string, unknown>, redactions: readonly string[] = []): ToolArgumentSummary {
  let summary: Record<string, unknown>;
  const safeInt = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
  switch (tool) {
    case 'workspace.list': summary = { path: safeString(args.path, redactions) ?? null }; break;
    case 'workspace.read': summary = { path: safeString(args.path, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'workspace.search': summary = { path: safeString(args.path, redactions) ?? null, patternBytes: typeof args.needle === 'string' ? Buffer.byteLength(args.needle) : null }; break;
    case 'workspace.write': summary = { path: safeString(args.path, redactions), contentBytes: typeof args.content === 'string' ? Buffer.byteLength(args.content) : null, encoding: args.encoding ?? 'utf8' }; break;
    case 'http.request': {
      const headers = object(args.headers);
      summary = { method: typeof args.method === 'string' ? args.method : 'GET', url: cleanUrl(args.url, redactions),
        headerNames: Object.keys(headers).map(name => shortText(name, redactions, 100)).sort(), bodyBytes: typeof args.body === 'string' ? Buffer.byteLength(args.body) : typeof args.body_base64 === 'string' ? Buffer.byteLength(args.body_base64, 'base64') : 0,
        ...(typeof args.body_path === 'string' ? { bodyPath: safeString(args.body_path, redactions) } : {}),
        // V12-1: the two pacing integers only; any other value is null and never echoed.
        ...(args.body_pacing !== undefined ? { bodyPacing: { chunkBytes: safeInt(object(args.body_pacing).chunk_bytes), intervalMs: safeInt(object(args.body_pacing).interval_ms) } } : {}) };
      break;
    }
    case 'job.run': {
      const argv = Array.isArray(args.argv) ? args.argv : [];
      summary = { executable: typeof argv[0] === 'string' ? shortText(basename(argv[0]), redactions, 100) : null, argvCount: argv.length,
        timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : null, preparation: safeString(args.preparation, redactions) ?? null };
      break;
    }
    case 'job.read': summary = { job: safeString(args.job, redactions), stream: safeString(args.stream, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'job.cancel': summary = { job: safeString(args.job, redactions) }; break;
    case 'callback.create': summary = { protocol: safeString(args.protocol, redactions) ?? 'http', labelPresent: typeof args.label === 'string' && args.label.trim().length > 0 }; break;
    case 'callback.poll': summary = { channel: safeString(args.channel, redactions), cursorPresent: args.cursor !== undefined, limit: typeof args.limit === 'number' ? args.limit : null, waitMs: typeof args.wait_ms === 'number' ? args.wait_ms : 0 }; break;
    case 'callback.close': summary = { channel: safeString(args.channel, redactions) }; break;
    case 'artifact.publish': summary = { source: safeString(args.source, redactions), path: safeString(args.path, redactions) ?? null,
      job: safeString(args.job, redactions) ?? null, stream: safeString(args.stream, redactions) ?? null, resource: safeString(args.resource, redactions) ?? null }; break;
    case 'artifact.read': summary = { ref: safeString(args.ref, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'package.publish': {
      const candidate = object(args.candidate), argv = Array.isArray(args.argv) ? args.argv : [], files = Array.isArray(args.files) ? args.files : [];
      summary = { candidateRef: safeString(candidate.ref, redactions), fileCount: files.length,
        executable: typeof argv[0] === 'string' ? shortText(basename(argv[0]), redactions, 100) : null, argvCount: argv.length };
      break;
    }
    case 'package.read': summary = { version: safeString(args.version, redactions), component: safeString(args.component, redactions), pathPresent: args.path !== undefined, cursorPresent: args.cursor !== undefined }; break;
    case 'package.prepare': summary = {}; break;
    case 'verification.report': summary = { judgment: safeString(args.judgment, redactions), mode: safeString(args.mode, redactions),
      evidenceCount: Array.isArray(args.evidence) ? args.evidence.length : 0, issueCount: Array.isArray(args.issues) ? args.issues.length : 0 }; break;
    case 'verification.read': summary = { challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions), result: safeString(args.result, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'completion.request': summary = { challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions), result: safeString(args.result, redactions) }; break;
    case 'challenge.assign': summary = { role: safeString(args.role, redactions), challenge: safeString(args.challenge, redactions), version: safeString(args.version, redactions) ?? null, ...(Array.isArray(args.focus_ids) ? { focusIdsCount: args.focus_ids.length } : {}) }; break;
    case 'challenge.unassign': summary = { role: safeString(args.role, redactions) }; break;
    case 'challenge.list': summary = {}; break;
    case 'challenge.read': summary = { id: safeString(args.id, redactions), path: safeString(args.path, redactions), cursorPresent: args.cursor !== undefined }; break;
    case 'task.stop': summary = { taskId: safeString(args.task_id, redactions) }; break;
    case 'progress.read': summary = { limit: typeof args.limit === 'number' ? args.limit : null }; break;
    case 'progress.note': summary = { stage: safeString(args.stage, redactions), route: safeString(args.route, redactions),
      capabilityGap: safeString(object(args.capabilityGap).kind, redactions) ?? null,
      ...(typeof args.challenge === 'string' ? { challenge: shortText(args.challenge, redactions, PROGRESS_NOTE_CHALLENGE_MAX) } : {}),
      ...(Array.isArray(args.reviewed_ids) ? { reviewedIdsCount: args.reviewed_ids.length } : {}),
      ...(Array.isArray(args.required_checks) ? { requiredChecksCount: args.required_checks.length } : {}),
      ...(typeof args.skip_review_reason === 'string' ? { skipReviewReason: true } : {}) }; break;
    default: summary = { argumentNames: Object.keys(args).sort().map(name => shortText(name, redactions, 100)) };
  }
  return { summary, fingerprint: fingerprintJson({ tool, args }) };
}

function eventKind(op: string, role?: string): ProgressEvent['kind'] {
  if (op === 'progress.note') return role === 'recovery-critic' ? 'critic' : 'decision';
  if (op === 'model.call' || op === 'model.settled' || op === 'model.usage' || op === 'model.retry' || op === 'model.child_isolated' || op === 'model.child_isolated.wake' || op === 'context.pressure') return 'model';
  if (op.startsWith('tool.') || /^(artifact|package|verification|completion)\./.test(op)) return 'tool';
  if (/^(assign|dispatch|task\.)/.test(op)) return 'dispatch';
  if (/^budget/.test(op) || op === 'solver.closure' || op === 'solver.closure.cap' || op === 'solver.closure.cap.wake' || op === 'static_analyst.cap' || op === 'static_analyst.cap.wake') return 'budget';
  if (/^(bind|aborted|revoke|stop_|usage\.)/.test(op)) return 'session';
  if (op === 'error') return 'error';
  return 'run';
}

function statusFor(record: AuditRecord, result?: unknown): string {
  if (!record.allow) return record.reason === 'cleanup_unknown' || (record.op === 'tool.settled' && result === 'cleanup_unknown') ? 'unknown' : 'denied';
  if (record.op === 'model.call') return 'admitted';
  if (record.op === 'model.settled') return object(record.detail).outcome === 'completed' ? 'succeeded' : 'failed';
  if (record.op === 'tool.registered' || record.op === 'dispatch.register' || record.op === 'bind') return 'started';
  if (record.op === 'tool.settled') return result === 'completed' || (result === 'exited' && object(record.detail).exitCode === 0) ? 'succeeded' : 'failed';
  if (record.op === 'task.completion' || record.op === 'completion.saved' || record.op === 'progress.note' || record.op === 'verification.registered') return 'completed';
  return 'observed';
}

function pick(detail: Record<string, unknown>, keys: string[], redactions: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = detail[key];
    if (value === undefined) continue;
    if (typeof value === 'string') out[key] = shortText(value, redactions);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (Array.isArray(value) && value.every(v => typeof v === 'string' || typeof v === 'number')) out[key] = value.map(v => typeof v === 'string' ? shortText(v, redactions, 200) : v);
  }
  return out;
}

function ledgerNote(detail: Record<string, unknown>, redactions: readonly string[]): LedgerNote {
  const gap = object(detail.capabilityGap);
  return {
    stage: shortText(detail.stage, redactions, 40), route: shortText(detail.route, redactions, 40) as LedgerNote['route'],
    summary: shortText(detail.summary, redactions, 800),
    ...(typeof detail.blocker === 'string' ? { blocker: shortText(detail.blocker, redactions, 400) } : {}),
    ...(typeof detail.repeatedRoute === 'string' ? { repeatedRoute: shortText(detail.repeatedRoute, redactions, 400) } : {}),
    ...(typeof detail.nextAction === 'string' ? { nextAction: shortText(detail.nextAction, redactions, 400) } : {}),
    ...(Object.keys(gap).length ? { capabilityGap: { kind: shortText(gap.kind, redactions, 40), detail: shortText(gap.detail, redactions, 500) } } : {}),
    ...(typeof detail.challenge === 'string' && detail.challenge ? { challenge: shortText(detail.challenge, redactions, PROGRESS_NOTE_CHALLENGE_MAX) } : {}),
    ...(Array.isArray(detail.reviewed_ids) ? { reviewed_ids: [...new Set(detail.reviewed_ids.filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0))].sort((a, b) => a - b).slice(0, PROGRESS_NOTE_REVIEWED_MAX) } : {}),
    ...(Array.isArray(detail.required_checks) ? { required_checks: detail.required_checks.filter((c): c is string => typeof c === 'string').slice(0, PROGRESS_NOTE_CHECKS_MAX).map(c => shortText(c, redactions, PROGRESS_NOTE_CHECK_CHARS)) } : {}),
    ...(typeof detail.skip_review_reason === 'string' && detail.skip_review_reason ? { skip_review_reason: shortText(detail.skip_review_reason, redactions, PROGRESS_NOTE_SKIP_REASON_CHARS) } : {}),
    ...(typeof detail.stop_reason_code === 'string' && (STOP_REASON_CODES as readonly string[]).includes(detail.stop_reason_code) ? { stop_reason_code: detail.stop_reason_code as StopReasonCode } : {}),
    ...(Array.isArray(detail.unverified_risks) ? { unverified_risks: detail.unverified_risks.filter((r): r is string => typeof r === 'string' && r.length > 0).slice(0, PROGRESS_NOTE_RISKS_MAX).map(r => shortText(r, redactions, PROGRESS_NOTE_RISK_CHARS)) } : {}),
    ...(typeof detail.review_mode === 'string' && (REVIEW_MODES as readonly string[]).includes(detail.review_mode) ? { review_mode: detail.review_mode as ReviewMode } : {}),
    ...(typeof detail.stopReasonSupported === 'boolean' ? { stopReasonSupported: detail.stopReasonSupported } : {})
  };
}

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
function criticReviews(live: readonly ProgressEvent[]): CriticReview[] {
  return live.filter(event => event.kind === 'critic' && event.op === 'progress.note').map(event => criticReviewOf(event.seq, object(event.facts)));
}

/** V19 B3c: whole-field focus_ids validation; 1..12 unique positive safe integers only, anything else drops the field. */
function safeFocusIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return undefined;
  if (!value.every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1)) return undefined;
  if (new Set(value).size !== value.length) return undefined;
  return [...value] as number[];
}

function safeDetail(op: string, raw: unknown, redactions: readonly string[]): Record<string, unknown> {
  const detail = object(raw);
  switch (op) {
    case 'model.call': {
      const facts = pick(detail, ['admitNo', 'maxOutputTokens', 'hostProjectionBytes', 'role', 'provider', 'model'], redactions);
      // V19 A1: copied only when the audit carries a closed value; a pre-V19 record is replayed without the key.
      if (typeof detail.requestKind === 'string' && MODEL_REQUEST_KINDS.has(detail.requestKind)) facts.requestKind = detail.requestKind;
      return facts;
    }
    case 'model.usage': {
      const facts = pick(detail, ['admitNo', 'maxOutputTokens'], redactions);
      if (typeof detail.finish === 'string' && MODEL_USAGE_FINISHES.has(detail.finish)) facts.finish = detail.finish;
      if (detail.availability === 'reported' || detail.availability === 'unavailable') facts.availability = detail.availability;
      for (const key of ['input', 'output', 'reasoning'] as const) {
        const v = detail[key];
        if (v === null || typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) facts[key] = v;
      }
      // V19 A1: each appended field is copied only when the audit holds a legal value; a missing key stays missing (old 7-field shape).
      if (detail.promptAvailability === 'reported' || detail.promptAvailability === 'unavailable') facts.promptAvailability = detail.promptAvailability;
      for (const key of ['cacheRead', 'cacheWrite', 'promptTokens'] as const) {
        const v = detail[key];
        if (v === null || typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) facts[key] = v;
      }
      if (typeof detail.requestKind === 'string' && MODEL_REQUEST_KINDS.has(detail.requestKind)) facts.requestKind = detail.requestKind;
      if (typeof detail.maxTokensAvailability === 'string' && MAX_TOKENS_AVAILABILITIES.has(detail.maxTokensAvailability)) facts.maxTokensAvailability = detail.maxTokensAvailability;
      for (const key of ['engineMaxTokens', 'effectiveMaxTokens'] as const) {
        const v = detail[key];
        if (v === null || typeof v === 'number' && Number.isSafeInteger(v) && v >= 1) facts[key] = v;
      }
      return facts;
    }
    case 'model.settled': case 'model.retry': {
      const facts = pick(detail, ['admitNo', 'attempt', 'retryAttempts', 'durationMs', 'cancelled', 'firstActivity'], redactions);
      for (const [key, vocabulary] of [['outcome', MODEL_OUTCOMES], ['timeoutSource', MODEL_TIMEOUT_SOURCES], ['providerErrorClass', MODEL_ERROR_CLASSES]] as const) {
        if (typeof detail[key] === 'string' && vocabulary.has(detail[key] as string)) facts[key] = detail[key];
      }
      if (typeof detail.httpStatusCode === 'number' && Number.isSafeInteger(detail.httpStatusCode) && detail.httpStatusCode >= 100 && detail.httpStatusCode <= 599) facts.httpStatusCode = detail.httpStatusCode;
      if (detail.usage === 'reported' || detail.usage === 'unavailable') facts.usage = detail.usage;
      return facts;
    }
    case 'model.child_isolated': {
      const facts = pick(detail, ['ref', 'role', 'challenge', 'refs', 'isolatedStops'], redactions);
      if (typeof detail.reason === 'string' && CHILD_ISOLATION_REASONS.has(detail.reason)) facts.reason = detail.reason;
      if (detail.mode === 'sync' || detail.mode === 'background') facts.mode = detail.mode;
      if (typeof detail.stopState === 'string' && CHILD_STOP_STATES.has(detail.stopState)) facts.stopState = detail.stopState;
      if (detail.sessionAbort === 'confirmed' || detail.sessionAbort === 'unknown' || detail.sessionAbort === 'not_required') facts.sessionAbort = detail.sessionAbort;
      if (detail.resources === 'settled' || detail.resources === 'unknown') facts.resources = detail.resources;
      return facts;
    }
    case 'context.pressure': {
      // V19 Batch 4a: strict whitelist of closed values only; any free text or illegal type/value is dropped.
      const facts: Record<string, unknown> = {};
      if (typeof detail.execution === 'string' && /^[\w.-]{1,128}$/.test(detail.execution)) facts.execution = shortText(detail.execution, redactions, 128);
      if (typeof detail.admitNo === 'number' && Number.isSafeInteger(detail.admitNo) && detail.admitNo >= 1) facts.admitNo = detail.admitNo;
      if (detail.trigger === 'ratio' || detail.trigger === 'low_max_tokens_repeated_length' || detail.trigger === 'both') facts.trigger = detail.trigger;
      const nullableInt = (key: 'promptTokens' | 'contextLimit' | 'ratio' | 'effectiveMaxTokens', min: number, integer: boolean) => {
        const v = detail[key];
        if (v === null || (typeof v === 'number' && (integer ? Number.isSafeInteger(v) : Number.isFinite(v)) && v >= min)) facts[key] = v;
      };
      nullableInt('promptTokens', 0, true);
      nullableInt('contextLimit', 1, true);
      nullableInt('ratio', 0, false);
      nullableInt('effectiveMaxTokens', 1, true);
      if (typeof detail.lengthCalls === 'number' && Number.isSafeInteger(detail.lengthCalls) && detail.lengthCalls >= 0) facts.lengthCalls = detail.lengthCalls;
      return facts;
    }
    case 'model.child_isolated.wake': {
      const facts = pick(detail, ['ref', 'role', 'challenge'], redactions);
      if (typeof detail.reason === 'string' && CHILD_ISOLATION_REASONS.has(detail.reason)) facts.reason = detail.reason;
      if (typeof detail.outcome === 'string' && CHILD_ISOLATION_WAKE_OUTCOMES.has(detail.outcome)) facts.outcome = detail.outcome;
      return facts;
    }
    case 'tool.registered': {
      const safeArgs = object(detail.safeArgs);
      return { callID: safeString(detail.callID, redactions), tool: safeString(detail.tool, redactions), challengeId: safeString(detail.challengeId, redactions),
        safeArgs: Object.fromEntries(Object.entries(safeArgs).map(([k, v]) => [k, typeof v === 'string' ? shortText(v, redactions, 300) : v])),
        argFingerprint: safeString(detail.argFingerprint, redactions) };
    }
    case 'tool.settled': {
      const facts = pick(detail, ['callID', 'tool', 'job', 'result', 'exitCode', 'durationMs'], redactions);
      // C4: a host-computed short hash of structured result facts; accepted only as a bounded hex string.
      if (typeof detail.outcomeFingerprint === 'string' && /^[0-9a-f]{1,32}$/.test(detail.outcomeFingerprint)) facts.outcomeFingerprint = detail.outcomeFingerprint;
      return facts;
    }
    case 'solver.closure': {
      const facts = pick(detail, ['challengeId', 'execution', 'trigger', 'streak', 'threshold', 'tool', 'outcomeFingerprint', 'remainingMs', 'reserveMs', 'modelCalls', 'closureAfterModelCalls', 'engineMaxTokens', 'contextClosureMinOutputTokens'], redactions);
      // V18: descriptive only (the closure decision stays with the control service): the stagnation mode and the bounded family hash.
      if (detail.stagnationMode === 'family_and_outcome') facts.stagnationMode = detail.stagnationMode;
      if (typeof detail.familyFingerprint === 'string' && /^[0-9a-f]{1,32}$/.test(detail.familyFingerprint)) facts.familyFingerprint = detail.familyFingerprint;
      // V6 §2.1.3: turn wall-clock facts only as finite numbers; strings, booleans, arrays, null and NaN/Infinity never reach the projection.
      for (const key of ['turnElapsedMs', 'closureAfterTurnMs'] as const) {
        const v = detail[key];
        if (typeof v === 'number' && Number.isFinite(v)) facts[key] = v;
      }
      return facts;
    }
    case 'solver.closure.cap': {
      const facts = pick(detail, ['challengeId', 'execution'], redactions);
      if (typeof detail.closureReason === 'string' && SOLVER_CLOSURE_REASONS.has(detail.closureReason)) facts.closureReason = detail.closureReason;
      for (const key of ['closureCalls', 'closureElapsedMs', 'graceCalls', 'graceMs', 'refs'] as const) {
        const v = detail[key];
        if (typeof v === 'number' && Number.isFinite(v)) facts[key] = v;
      }
      if (detail.mode === 'sync' || detail.mode === 'background') facts.mode = detail.mode;
      return facts;
    }
    case 'static_analyst.cap': {
      const facts = pick(detail, ['challengeId', 'execution'], redactions);
      for (const key of ['modelCalls', 'maxModelCalls', 'refs'] as const) {
        const v = detail[key];
        if (typeof v === 'number' && Number.isFinite(v)) facts[key] = v;
      }
      if (detail.mode === 'sync' || detail.mode === 'background') facts.mode = detail.mode;
      return facts;
    }
    case 'solver.closure.cap.wake': case 'static_analyst.cap.wake': {
      const facts = pick(detail, ['ref', 'role', 'challenge'], redactions);
      if (detail.reason === (op === 'solver.closure.cap.wake' ? CLOSURE_CAP_REASON : STATIC_ANALYST_CAP_REASON)) facts.reason = detail.reason;
      if (typeof detail.outcome === 'string' && CHILD_ISOLATION_WAKE_OUTCOMES.has(detail.outcome)) facts.outcome = detail.outcome;
      return facts;
    }
    case 'tool.before': case 'tool.execute': case 'tool.after': return pick(detail, ['tool', 'callID', 'result'], redactions);
    case 'assign': {
      const facts = pick(detail, ['role', 'challenge', 'version', 'cleared'], redactions);
      const focusIds = safeFocusIds(detail.focus_ids);
      if (focusIds) facts.focus_ids = focusIds;
      return facts;
    }
    case 'assign.clear': return pick(detail, ['role', 'challenge', 'version', 'cleared'], redactions);
    case 'dispatch.register': case 'dispatch.resume': {
      const facts = pick(detail, ['role', 'callID', 'taskId', 'challengeId', 'version', 'argsFingerprint', 'declarationConsumed'], redactions);
      const focusIds = safeFocusIds(detail.focus_ids);
      if (focusIds) facts.focus_ids = focusIds;
      return facts;
    }
    case 'bind': return pick(detail, ['role', 'via', 'callID', 'challengeId', 'sdkMs'], redactions);
    case 'task.correlate': return pick(detail, ['callID', 'childSessionID', 'childBoundToCaller'], redactions);
    case 'task.completion': return pick(detail, ['ref', 'childID', 'callID', 'state', 'wake'], redactions);
    case 'task.start.failed': case 'task.delivered': case 'task.completion.ignored': return pick(detail, ['ref', 'callID', 'reason', 'messageID'], redactions);
    case 'task.cancel': case 'task.stop.result': return pick(detail, ['ref', 'callID', 'state', 'resources', 'sessionAbort', 'executionRef'], redactions);
    case 'progress.note': {
      const note = ledgerNote(detail, redactions);
      return { ...note, ...(note.capabilityGap ? { capabilityGap: note.capabilityGap } : {}) };
    }
    case 'progress.read': return pick(detail, ['limit', 'eventCount'], redactions);
    case 'workbook.entry': {
      const facts = pick(detail, ['slot', 'id', 'sequence', 'status', 'supersedes', 'premises_tested', 'premises_assumed', 'tested_non_exec', 'evidence_kinds', 'has_test', 'has_prediction', 'has_filter', 'text', 'scope_present', 'evidence_ref_count'], redactions);
      if (detail.provenance_tier === 'exec' || detail.provenance_tier === 'static_only' || detail.provenance_tier === 'none') facts.provenance_tier = detail.provenance_tier;
      // V19 B2b: whole-field validation; an illegal or mixed array drops the entire field, historical events gain no key.
      if (detail.invalidates !== undefined) {
        const selfId = typeof detail.id === 'number' && Number.isSafeInteger(detail.id) && detail.id >= 1 ? detail.id : undefined;
        const parsed = parseStoredWorkbookInvalidates({ slot: detail.slot, status: detail.status, invalidates: detail.invalidates, supersedes: detail.supersedes }, selfId);
        if (parsed) facts.invalidates = parsed;
      }
      return facts;
    }
    case 'artifact.published': return pick(detail, ['ref', 'path', 'sha256', 'size'], redactions);
    case 'package.published': return pick(detail, ['ref', 'path', 'sha256', 'size'], redactions);
    case 'package.prepared': return pick(detail, ['preparation', 'directory', 'workspaceDirectory', 'manifestSha256'], redactions);
    case 'verification.registered': return pick(detail, ['challenge', 'version', 'result', 'judgment', 'mode', 'effectiveJudgment'], redactions);
    case 'verification.job.terminal': return pick(detail, ['job', 'state', 'exitCode', 'command'], redactions);
    case 'completion.saved': return pick(detail, ['challenge', 'version', 'result', 'judge', 'admission', 'captureResources', 'candidateSha256', 'candidateSize', 'state', 'solved', 'businessOutcome'], redactions);
    case 'stop.readiness': {
      const facts = pick(detail, ['remainingMs', 'activeChannels', 'skipReviewUsedWithActiveChannels', 'overflow', 'exemptChallenges', 'blockedChallenges', 'enforced'], redactions);
      if (detail.status === 'ready' || detail.status === 'blocked' || detail.status === 'exempt') facts.status = detail.status;
      const blockers = object(detail.blockers);
      facts.blockers = Object.fromEntries(STOP_BLOCKER_CODES.flatMap(code => Number.isSafeInteger(blockers[code]) && (blockers[code] as number) >= 0 ? [[code, blockers[code]]] : []));
      return facts;
    }
    case 'stop.gate': {
      const facts = pick(detail, ['sequence', 'remainingMs', 'challenges'], redactions);
      if (detail.action === 'continue' || detail.action === 'stop') facts.action = detail.action;
      if (typeof detail.reason === 'string' && /^[a-z_]{1,32}$/.test(detail.reason)) facts.reason = detail.reason;
      const blockers = object(detail.blockers);
      if (Object.keys(blockers).length) facts.blockers = Object.fromEntries(STOP_BLOCKER_CODES.flatMap(code => Number.isSafeInteger(blockers[code]) && (blockers[code] as number) >= 0 ? [[code, blockers[code]]] : []));
      return facts;
    }
    case 'root.continuation': return pick(detail, ['sequence', 'assistantMessageID', 'trigger'], redactions);
    case 'run.round': {
      // V21: host round facts, integers and a closed mode only.
      const facts: Record<string, unknown> = {};
      if (typeof detail.mode === 'string' && (ROUND_MODES as readonly string[]).includes(detail.mode)) facts.mode = detail.mode;
      for (const key of ['round', 'remainingMs', 'previousExperiments', 'distinctOutcomes', 'noProgressRounds'] as const) {
        const v = detail[key];
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) facts[key] = v;
      }
      return facts;
    }
    case 'run.end': {
      // V21: the one host end record; endReason and lastStopReasonCode come from fixed vocabularies, anything else is dropped.
      const facts: Record<string, unknown> = {};
      if (isRunEndReason(detail.endReason)) facts.endReason = detail.endReason;
      if (typeof detail.lastStopReasonCode === 'string' && (STOP_REASON_CODES as readonly string[]).includes(detail.lastStopReasonCode)) facts.lastStopReasonCode = detail.lastStopReasonCode;
      for (const key of ['rounds', 'remainingMs', 'noProgressRounds', 'experiments'] as const) {
        const v = detail[key];
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) facts[key] = v;
      }
      return facts;
    }
    case 'knowledge.funnel': {
      // V18 WP-P3: the fixed aggregate only (knowledge-funnel/v1): counts, bounded rates and one boolean; anything else is dropped.
      const facts: Record<string, unknown> = {};
      if (detail.schema === 'knowledge-funnel/v1') facts.schema = detail.schema;
      const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      for (const key of ['installedRefs', 'suggested', 'delivered', 'read', 'suggestedDelivered', 'suggestedRead'] as const) if (count(detail[key])) facts[key] = detail[key];
      const rates = object(detail.rates), rate = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1);
      facts.rates = Object.fromEntries((['delivery', 'read'] as const).flatMap(key => rate(rates[key]) ? [[key, rates[key]]] : []));
      const post = object(detail.postDeliveryEvents);
      facts.postDeliveryEvents = Object.fromEntries((['newToolFamilies', 'workbookEntries', 'hypothesesWithTest'] as const).flatMap(key => count(post[key]) ? [[key, post[key]]] : []));
      if (typeof detail.appliedProxyObserved === 'boolean') facts.appliedProxyObserved = detail.appliedProxyObserved;
      return facts;
    }
    case 'budget_reached': return pick(detail, ['observedTokens'], redactions);
    case 'stop_marked': return pick(detail, ['reason'], redactions);
    case 'target.unreachable': return pick(detail, ['state', 'challenge', 'origin', 'count', 'firstSeenAt', 'confirmedAt', 'clearedAt'], redactions);
    case 'aborted': case 'stop_enumerated': case 'usage.read': return pick(detail, ['sessions', 'reason'], redactions);
    default: return {};
  }
}

function summaryFor(record: AuditRecord, facts: Record<string, unknown>, redactions: readonly string[]): string {
  // Fixed vocabulary also for allow:false (unavailable / failed): the audit reason is never echoed here.
  if (record.op === 'model.child_isolated.wake') return `child isolation wake: ${String(facts.outcome ?? 'observed')}`;
  if (record.op === 'solver.closure.cap.wake') return `closure cap wake: ${String(facts.outcome ?? 'observed')}`;
  if (record.op === 'static_analyst.cap.wake') return `static-analyst cap wake: ${String(facts.outcome ?? 'observed')}`;
  if (!record.allow) return shortText(`${record.op} denied: ${record.reason ?? 'unknown'}`, redactions, 300);
  const tool = typeof facts.tool === 'string' ? facts.tool : undefined;
  if (record.op === 'model.call') return `model call admitted${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''}`;
  if (record.op === 'model.settled') return `model call${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''} ${String(facts.outcome ?? 'settled')}${typeof facts.providerErrorClass === 'string' ? ` (${facts.providerErrorClass})` : ''}`;
  if (record.op === 'model.usage') return `model call${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''} usage ${String(facts.availability ?? 'unavailable')}${typeof facts.finish === 'string' ? ` (${facts.finish})` : ''}`;
  if (record.op === 'model.child_isolated') return `child session isolated${typeof facts.reason === 'string' ? ` (${facts.reason})` : ''}; run continues`;
  if (record.op === 'model.retry') return `model call${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''} provider retry${typeof facts.attempt === 'number' ? ` ${facts.attempt}` : ''}${typeof facts.providerErrorClass === 'string' ? ` (${facts.providerErrorClass})` : ''}`;
  if (record.op === 'context.pressure') return `context pressure (${String(facts.trigger ?? 'observed')})${typeof facts.ratio === 'number' ? ` ratio=${facts.ratio}` : ''}${typeof facts.effectiveMaxTokens === 'number' ? ` max_tokens=${facts.effectiveMaxTokens}` : ''}`;
  if (record.op === 'tool.registered') return `${tool ?? 'tool'} started`;
  if (record.op === 'tool.settled') return `${tool ?? 'tool'} ${String(facts.result ?? 'settled')}`;
  if (record.op === 'progress.note') return `${record.role === 'recovery-critic' ? 'critic judgement' : 'coordinator decision'}: ${String(facts.route ?? 'observed')}`;
  if (record.op === 'workbook.entry') return `workbook ${String(facts.slot ?? 'entry')}${typeof facts.status === 'string' ? ` ${facts.status}` : ''} #${String(facts.id ?? '')}`.trim();
  if (record.op === 'dispatch.register' || record.op === 'dispatch.resume') return `${record.op} ${String(facts.role ?? '')}`.trim();
  if (record.op === 'assign') return `assign ${String(facts.role ?? '')} to ${String(facts.challenge ?? '')}`.trim();
  if (record.op === 'artifact.published' || record.op === 'package.published') return `${record.op} ${String(facts.ref ?? '')}`.trim();
  if (record.op === 'verification.registered') return `verification ${String(facts.effectiveJudgment ?? facts.judgment ?? facts.result ?? 'registered')}`;
  if (record.op === 'completion.saved') return `completion ${String(facts.businessOutcome ?? facts.state ?? 'saved')}${facts.solved === true ? ' solved' : ''}`;
  if (record.op === 'stop.readiness') return `stop readiness: ${String(facts.status ?? 'unknown')}`;
  if (record.op === 'stop.gate') return `stop gate: ${String(facts.action ?? 'observed')}${typeof facts.reason === 'string' ? ` (${facts.reason})` : ''}`;
  if (record.op === 'run.round') return `host round #${String(facts.round ?? '')} (${String(facts.mode ?? 'observed')}): previous experiments ${String(facts.previousExperiments ?? 'unknown')}`;
  if (record.op === 'run.end') return `run end: ${String(facts.endReason ?? 'unknown')}`;
  if (record.op === 'root.continuation') return `root length continuation #${String(facts.sequence ?? '')}`;
  if (record.op === 'knowledge.funnel') return `knowledge funnel: delivered ${String(facts.delivered ?? 'unknown')}, read ${String(facts.read ?? 'unknown')} of ${String(facts.suggested ?? 'unknown')} suggested`;
  if (record.op === 'task.completion') return `child task ${String(facts.state ?? 'completed')}`;
  if (record.op === 'solver.closure') return `solver closure: ${String(facts.trigger ?? 'entered')}${typeof facts.streak === 'number' ? ` (${facts.streak} identical ${String(facts.tool ?? 'tool')} outcomes)` : ''}`;
  if (record.op === 'solver.closure.cap') return `solver closure cap: child stopped after ${typeof facts.closureCalls === 'number' ? facts.closureCalls : 'unknown'} post-closure model calls; run continues`;
  if (record.op === 'static_analyst.cap') return `static-analyst cap: child stopped after ${typeof facts.modelCalls === 'number' ? facts.modelCalls : 'unknown'} model calls; run continues`;
  return shortText(record.op, redactions, 300);
}

function projectAudit(audit: readonly AuditRecord[], runId: string, redactions: readonly string[] = []): ProgressEvent[] {
  const starts = new Map<string, number>();
  const startedAt = audit.length ? audit[0]!.at - audit[0]!.t : Date.now();
  return audit.map(record => {
    const raw = object(record.detail);
    const facts = safeDetail(record.op, record.detail, redactions);
    const key = `${record.sessionID}/${String(raw.callID ?? '')}`;
    if (record.op === 'tool.registered' && raw.callID !== undefined) starts.set(key, record.at);
    if (record.op === 'tool.settled' && raw.callID !== undefined && starts.has(key)) {
      facts.durationMs = Math.max(0, record.at - starts.get(key)!);
      starts.delete(key);
    }
    const challenge = record.challengeId ?? safeString(raw.challengeId, redactions) ?? safeString(raw.challenge, redactions);
    return { v: 1 as const, seq: record.seq, at: new Date(record.at).toISOString(), elapsedMs: record.t, runId,
      sessionId: record.sessionID, ...(record.role ? { role: record.role } : {}), ...(challenge ? { challenge } : {}),
      kind: eventKind(record.op, record.role), op: record.op, status: statusFor(record, facts.result),
      summary: summaryFor(record, facts, redactions), ...(Object.keys(facts).length ? { facts } : {}) };
  });
}

export class ProgressLedger {
  private readonly events: ProgressEvent[] = [];
  private readonly directory: string;
  private readonly runId: string;
  private readonly redactions: readonly string[];
  private readonly startedAt: number;
  private tail: Promise<unknown> = Promise.resolve();
  private failure?: unknown;

  constructor(options: { directory: string; runId: string; redactions?: readonly string[]; startedAt?: number }) {
    this.directory = options.directory; this.runId = options.runId; this.redactions = options.redactions ?? []; this.startedAt = options.startedAt ?? Date.now();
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

function repeated(events: readonly ProgressEvent[]): Array<{ tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }> {
  const groups = new Map<string, { tool: string; fingerprint: string; summary: Record<string, unknown>; count: number; calls: string[] }>();
  for (const event of events) {
    if (event.op !== 'tool.registered') continue;
    const fingerprint = typeof event.facts?.argFingerprint === 'string' ? event.facts.argFingerprint : undefined;
    const tool = typeof event.facts?.tool === 'string' ? event.facts.tool : undefined;
    if (!fingerprint || !tool) continue;
    const key = `${tool}/${fingerprint}`;
    const found = groups.get(key);
    const call = typeof event.facts?.callID === 'string' ? event.facts.callID : '';
    if (found) { found.count++; found.calls.push(call); }
    else groups.set(key, { tool, fingerprint, summary: object(event.facts?.safeArgs), count: 1, calls: call ? [call] : [] });
  }
  return [...groups.values()].filter(group => group.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}

/**
 * Role-review design §3.1 (C4): per-challenge outcome stagnation from host-hashed results only (never text or arguments).
 * Counts settled http.request/job.run results carrying outcomeFingerprint, plus mechanical exploration-closure count
 * (`closuresSinceReview`: `solver.closure` with `trigger !== 'time_reserve'` since the latest applicable Critic note or
 * proposed candidate registration). A workbook entry or a publication with a not-yet-seen sha256 for the challenge breaks
 * the consecutive outcome run and restarts toolsSinceWorkbookChange. Mechanical facts, not a semantic dead-loop verdict.
 */
const STAGNATION_TOOLS = new Set(['http.request', 'job.run']);
const STAGNATION_REPEATED_MAX = 5;
interface StagnationSignal {
  challenge: string;
  consecutiveSameOutcome: number;
  lastRepeatedTool: string | null;
  toolsSinceWorkbookChange: number;
  closuresSinceReview: number;
  repeatedOutcomes: Array<{ tool: string; outcomeFingerprint: string; count: number }>;
}
function stagnationEntries(events: readonly ProgressEvent[]): Array<{ signal: StagnationSignal; hasOutcomes: boolean }> {
  const byChallenge = new Map<string, { consecutive: number; lastKey?: string; lastTool?: string; since: number; closures: number; counts: Map<string, { tool: string; outcomeFingerprint: string; count: number }>; seen: Set<string> }>();
  const state = (challenge: string) => {
    let found = byChallenge.get(challenge);
    if (!found) { found = { consecutive: 0, since: 0, closures: 0, counts: new Map(), seen: new Set() }; byChallenge.set(challenge, found); }
    return found;
  };
  for (const event of events) {
    if (event.status === 'denied' || event.status === 'unknown') continue;
    const facts = object(event.facts);
    if (event.op === 'progress.note' && event.role === 'recovery-critic') {
      const noteChallenge = typeof facts.challenge === 'string' && facts.challenge.trim() ? facts.challenge.trim() : undefined;
      if (noteChallenge !== undefined) {
        const s = byChallenge.get(noteChallenge);
        if (s) s.closures = 0;
      } else {
        for (const s of byChallenge.values()) s.closures = 0;
      }
      continue;
    }
    if (event.op === 'solver.closure') {
      const ch = event.challenge ?? (typeof facts.challengeId === 'string' && facts.challengeId.trim() ? facts.challengeId.trim() : null);
      if (ch && facts.trigger !== 'time_reserve') state(ch).closures++;
      continue;
    }
    if (!event.challenge) continue;
    if (event.op === 'tool.settled') {
      const tool = typeof facts.tool === 'string' ? facts.tool : '', outcomeFingerprint = typeof facts.outcomeFingerprint === 'string' ? facts.outcomeFingerprint : '';
      if (!STAGNATION_TOOLS.has(tool) || !outcomeFingerprint) continue;
      const s = state(event.challenge), key = `${tool}/${outcomeFingerprint}`;
      s.consecutive = s.lastKey === key ? s.consecutive + 1 : 1;
      s.lastKey = key; s.lastTool = tool; s.since++;
      const group = s.counts.get(key);
      if (group) group.count++; else s.counts.set(key, { tool, outcomeFingerprint, count: 1 });
      continue;
    }
    const isNewArtifact = event.op === 'artifact.published' && typeof facts.sha256 === 'string' && !state(event.challenge).seen.has(facts.sha256);
    if (event.op !== 'workbook.entry' && !isNewArtifact) continue;
    const s = state(event.challenge);
    if (isNewArtifact) s.seen.add(facts.sha256 as string);
    if (event.op === 'workbook.entry' && facts.slot === 'candidate' && (facts.status === undefined || facts.status === 'proposed')) s.closures = 0;
    s.consecutive = 0; s.lastKey = undefined; s.since = 0;
  }
  return [...byChallenge.entries()].filter(([, s]) => s.counts.size > 0 || s.closures > 0).map(([challenge, s]) => ({
    hasOutcomes: s.counts.size > 0,
    signal: {
      challenge, consecutiveSameOutcome: s.consecutive, lastRepeatedTool: s.consecutive >= 2 ? s.lastTool ?? null : null, toolsSinceWorkbookChange: s.since,
      closuresSinceReview: s.closures,
      repeatedOutcomes: [...s.counts.values()].filter(g => g.count >= 2).sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool) || a.outcomeFingerprint.localeCompare(b.outcomeFingerprint))
        .slice(0, STAGNATION_REPEATED_MAX).map(g => ({ ...g }))
    }
  }));
}
function stagnation(events: readonly ProgressEvent[]): StagnationSignal[] {
  return stagnationEntries(events).map(entry => entry.signal);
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
function foldActiveWorkbookEntries(live: readonly ProgressEvent[]): ActiveWorkbookRecord[] {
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
const isRefutationRecord = (e: ActiveWorkbookRecord) => e.slot === 'refuted' || (e.slot === 'hypotheses' && e.status === 'refuted');
/** Live refutations (refuted slot or hypotheses marked refuted) no applicable Critic progress.note has reviewed (see isRefutationReviewed). */
function unreviewedRefutations(events: readonly ProgressEvent[]): Array<{ id: number; challenge: string | null; slot: string; seq: number; premises_assumed: number; tested_non_exec: number; reason: unknown; invalidated_by?: number[]; invalidated_by_count?: number; invalidated_by_omitted?: number }> {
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
function workbookClosures(events: readonly ProgressEvent[]): Array<{ id: unknown; status: unknown; seq: number; reason: unknown }> {
  return events.filter(event => event.op === 'workbook.entry' && event.status !== 'denied' && event.facts?.slot === 'questions' && CLOSED_QUESTION_STATUS.has(String(event.facts.status)))
    .slice(-WORKBOOK_CLOSURES_MAX).map(event => ({ id: event.facts!.id, status: event.facts!.status, seq: event.seq, reason: event.facts!.text ?? '' }));
}

/**
 * The newest Critic progress.notes per challenge (already sanitized by the projection), so a later review can check what an earlier one required.
 * Each challenge keeps its own newest CRITIC_HISTORY_MAX notes (notes without a challenge share one bucket), so one challenge's reviews never
 * push another's out; the merged list is in seq order.
 */
export const CRITIC_HISTORY_MAX = 4;
function criticHistory(events: readonly ProgressEvent[]): Array<Record<string, unknown>> {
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

export function progressDigest(audit: readonly AuditRecord[], input: { runId: string; redactions?: readonly string[]; limit?: number;
  usage?: { availability: string; input: number; output: number; reasoning: number; incomplete: boolean } }): Record<string, unknown> {
  const events = projectAudit(audit, input.runId, input.redactions);
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 80)));
  const compact = (event: ProgressEvent) => ({ seq: event.seq, at: event.at, role: event.role ?? null, challenge: event.challenge ?? null,
    kind: event.kind, op: event.op, status: event.status, summary: event.summary, facts: event.facts ?? {} });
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

function cell(value: unknown): string {
  return String(value ?? '—').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function notesOf(events: readonly ProgressEvent[], kind: 'critic' | 'decision'): Array<{ event: ProgressEvent; note: LedgerNote }> {
  return events.filter(event => event.kind === kind).map(event => ({ event, note: ledgerNote(object(event.facts), []) }));
}

function vocab(value: unknown, allowed: ReadonlySet<string>): string {
  return typeof value === 'string' && allowed.has(value) ? value : 'unknown';
}

function seqOf(event: ProgressEvent | undefined): string {
  return event && Number.isSafeInteger(event.seq) && event.seq >= 0 ? String(event.seq) : 'unavailable';
}

function countOf(value: unknown): number | 'unknown' {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
}

/**
 * Workbook exit statistics: the active entries after folding workbook.entry events (an entry superseded by a later event leaves the count), as fixed
 * vocabulary and counts only. Statuses outside the vocabulary are counted as `unknown`, never echoed.
 */
function workbookExits(live: readonly ProgressEvent[]): string {
  const all = foldActiveWorkbookEntries(live);
  const entries = all.filter(e => !e.invalidatedBy.length);
  const count = (slot: string, status?: string) => entries.filter(e => e.slot === slot && (status === undefined || e.status === status)).length;
  const split = (slot: string, statuses: readonly string[]) => statuses.map(status => `${status}=${count(slot, status)}`).join('／');
  const known: Record<string, readonly string[]> = { hypotheses: ['open', 'supported', 'refuted'], questions: ['open', 'answered', 'dropped'], candidate: ['proposed', 'withdrawn'] };
  const unknown = entries.filter(e => e.slot in known ? !known[e.slot]!.includes(e.status) : !['facts', 'refuted'].includes(e.slot)).length;
  const refuted = entries.filter(e => e.slot === 'refuted' || (e.slot === 'hypotheses' && e.status === 'refuted'));
  const premises = (key: 'tested' | 'assumed') => refuted.reduce((sum, e) => sum + e[key], 0);
  const nonExec = refuted.reduce((sum, e) => sum + (e.testedNonExec ?? 0), 0);
  const reviews = criticReviews(live);
  const allRefuted = all.filter(isRefutationRecord);
  const unreviewed = allRefuted.filter(e => !isRefutationReviewed({ id: e.id, challenge: e.challenge, seq: e.effectiveSeq, ...(e.activeInvalidators.length ? { activeInvalidators: e.activeInvalidators } : {}) }, reviews)).length;
  const invalidated = all.filter(e => e.invalidatedBy.length > 0).length;
  // Open ids (questions/hypotheses open, candidates proposed) and hypothesis-test writes: the host states what was left, the report need not copy it.
  const openIds = (slot: string, status: string) => {
    const ids = entries.filter(e => e.slot === slot && e.status === status).map(e => e.id).sort((a, b) => a - b);
    return `${slot}=[${ids.slice(0, OPEN_IDS_MAX).join(',')}${ids.length > OPEN_IDS_MAX ? `,…+${ids.length - OPEN_IDS_MAX}` : ''}]`;
  };
  const testWrites = live.filter(event => event.op === 'workbook.entry' && event.facts?.slot === 'hypotheses' && event.facts?.has_test === true).length;
  const testActive = entries.filter(e => e.slot === 'hypotheses' && e.hasTest).length;
  return `facts=${count('facts')}; hypotheses ${split('hypotheses', known.hypotheses!)}; refuted=${count('refuted')}（premises tested=${premises('tested')}／assumed=${premises('assumed')}，含 refuted hypotheses）; `
    + `questions ${split('questions', known.questions!)}; candidate ${split('candidate', known.candidate!)}${unknown ? `; unknown=${unknown}` : ''}${nonExec > 0 ? `; tested_non_exec=${nonExec}` : ''}; unreviewed_refutations=${unreviewed}; `
    + `open_ids ${openIds('questions', 'open')}／${openIds('hypotheses', 'open')}／${openIds('candidate', 'proposed')}; hypotheses_test_writes=${testWrites}（現行 has_test=${testActive}）`
    + `${invalidated > 0 ? `; invalidated_refutations=${invalidated}` : ''}`;
}
const OPEN_IDS_MAX = 32;

/** V21: the host's own end record, rendered apart from any role claim; a run from before V21 has no `run.end` and says so. */
function hostEnd(end: ProgressEvent | undefined, complete: boolean): string {
  if (!complete) return 'unavailable';
  if (!end) return 'none（V21 之前的 run，或未寫入 run.end）';
  const facts = object(end.facts), n = (key: string) => typeof facts[key] === 'number' ? String(facts[key]) : 'unknown';
  return `endReason=${typeof facts.endReason === 'string' ? facts.endReason : 'unknown'}（seq ${seqOf(end)}）; 宿主回合=${n('rounds')}; 連續無進展=${n('noProgressRounds')}; 已結算實驗=${n('experiments')}`;
}

/** Terminal evidence (design §3.6): fixed vocabulary, counts and seq only; never echoes note or candidate free text. */
function terminalEvidence(events: readonly ProgressEvent[], summary: FinalSummary): string[] {
  const live = events.filter(event => event.status !== 'denied');
  const stop = live.findLast(event => event.op === 'stop_marked');
  const complete = stop !== undefined;
  const last = (op: string) => complete ? live.findLast(event => event.op === op) : undefined;
  const notesBy = (kind: 'critic' | 'decision') => live.filter(event => event.kind === kind && event.op === 'progress.note');
  const coordinator = notesBy('decision'), critic = notesBy('critic');

  const lastDecision = coordinator.at(-1);
  const decisionFacts = object(lastDecision?.facts);
  const route = !complete ? 'unavailable' : lastDecision ? `route=${vocab(decisionFacts.route, PROGRESS_ROUTES)}, stage=${vocab(decisionFacts.stage, PROGRESS_NOTE_STAGES)}（seq ${seqOf(lastDecision)}）` : 'route=none, stage=none';
  const attribution = (label: string, notes: readonly ProgressEvent[]) => {
    const note = notes.at(-1);
    if (!complete) return `${label}=unavailable`;
    if (!note) return `${label}: notes=0, kind=none`;
    return `${label}: notes=${notes.length}, kind=${vocab(object(object(note.facts).capabilityGap).kind, CAPABILITY_GAPS)}（seq ${seqOf(note)}）`;
  };

  const trusted = summary.trustedResults;
  const candidates: number | 'unavailable' | 'unknown' = complete ? live.filter(event => event.op === 'package.published').length : 'unavailable';
  const verifications: number | 'unavailable' | 'unknown' = trusted ? countOf(trusted.verifications) : 'unavailable';
  const completions: number | 'unavailable' | 'unknown' = trusted ? countOf(trusted.completions) : 'unavailable';
  const counts = [candidates, verifications, completions];
  const num = (value: number | string) => typeof value === 'number' ? value : 0;
  const stage = counts.includes('unavailable') ? 'unavailable' : counts.includes('unknown') ? 'unknown'
    : num(completions) > 0 ? 'completion' : num(verifications) > 0 ? 'verification' : num(candidates) > 0 ? 'candidate' : 'no_candidate';
  const counted = (value: number | string, op: string) => typeof value === 'string' ? value : value === 0 ? '0' : `${value}（最後 seq ${seqOf(last(op))}）`;
  // Only a known zero supports claiming no result when the event is missing.
  const fromEvent = (event: ProgressEvent | undefined, count: number | string, read: (facts: Record<string, unknown>) => string) =>
    event ? read(object(event.facts)) : complete && count === 0 ? 'none' : 'unavailable';
  const seqFor = (event: ProgressEvent | undefined, count: number | string) =>
    event ? seqOf(event) : complete && count === 0 ? 'none' : 'unavailable';
  const verification = last('verification.registered'), completion = last('completion.saved');
  const judgment = fromEvent(verification, verifications, facts => vocab(facts.effectiveJudgment, VERIFICATION_JUDGMENTS));
  const outcome = fromEvent(completion, completions, facts => vocab(facts.businessOutcome, COMPLETION_OUTCOMES));
  const solved = fromEvent(completion, completions, facts => typeof facts.solved === 'boolean' ? String(facts.solved) : 'unknown');

  return ['## 終態證據', '', '> 宿主事實與角色判斷分欄記錄，不合併成單一結論；只列固定詞彙、計數與 seq，不輸出 note 或候選自由文字。`root_idle` 不在事件流中，以 state/run.json 為準。',
    '> 缺值三分：`0` 是來源完整而無事件；`unavailable` 是來源缺失；`unknown` 是有事件但無法判定。', '',
    `- Host 終態: reason=${complete ? `${vocab(object(stop.facts).reason, STOP_REASONS)}（seq ${seqOf(stop)}）` : 'unavailable'}; status=${vocab(summary.status, RUN_STATUSES)}`,
    `- Host run 生命週期（宿主事實）: ${hostEnd(complete ? live.findLast(event => event.op === 'run.end') : undefined, complete)}`,
    `- Coordinator 路由（角色決策，非宿主事實）: decisions=${complete ? coordinator.length : 'unavailable'}; 最後一筆 ${route}`,
    `- 角色歸因（各角色自述的 capabilityGap，未經驗證）: ${attribution('Coordinator', coordinator)}; ${attribution('Critic', critic)}`,
    `- 已到達階段（宿主事實，取最高者）: **${stage}**; candidates=${counted(candidates, 'package.published')}; verifications=${counted(verifications, 'verification.registered')}; completions=${counted(completions, 'completion.saved')}`,
    `- 工作簿出口（現行條目，由 workbook.entry 事件摺疊；只列計數）: ${complete ? workbookExits(live) : 'unavailable'}`,
    `- 最後驗證 effectiveJudgment=${judgment}（seq ${seqFor(verification, verifications)}）; 最後完成 businessOutcome=${outcome}, solved=${solved}（seq ${seqFor(completion, completions)}）`, ''];
}

/** Review binding of a note as host-recorded identity: challenge and reviewed ids (both optional; legacy notes have neither). */
function noteBinding(note: LedgerNote): string {
  const parts = [...(note.challenge ? [`challenge=\`${note.challenge}\``] : []), ...(note.review_mode ? [`review_mode=${note.review_mode}`] : []), ...(note.reviewed_ids ? [`reviewed_ids=[${note.reviewed_ids.join(',')}]`] : [])];
  return parts.length ? `［${parts.join('; ')}］` : '';
}
function noteChecks(note: LedgerNote): string {
  return note.required_checks?.length ? `；必查項：${note.required_checks.map((c, i) => `(${i + 1}) ${c}`).join(' ')}` : '';
}
function noteSkipReview(note: LedgerNote): string {
  return note.skip_review_reason ? `；跳過復核理由：${note.skip_review_reason}` : '';
}
/** V18: the closed stop reason code (a role claim, not a host fact) and the cleaned unverified risks. */
function noteStopFacts(note: LedgerNote): string {
  return `${note.stop_reason_code ? `；停止原因碼（角色自述）：${note.stop_reason_code}${note.stopReasonSupported === undefined ? '' : note.stopReasonSupported ? '（宿主核對：相符）' : '（宿主核對：不符）'}` : ''}${note.unverified_risks?.length ? `；未驗證風險：${note.unverified_risks.map((r, i) => `(${i + 1}) ${r}`).join(' ')}` : ''}`;
}

export function renderProgressMarkdown(events: readonly ProgressEvent[], summary: FinalSummary): string {
  const lines: string[] = ['# CTF Agent run progress', '', '> 本檔是去敏的人工入口；完整原始訊息仍在 `evidence/`。事件只表示宿主可定位的事實，Critic 判斷不是 solved 依據。', ''];
  lines.push('## Run 摘要', '', `- Status: **${summary.status}**`, `- Model: \`${summary.model}\``,
    `- Budget: ${summary.budget.maxModelCalls} model calls / ${summary.budget.maxObservableTokens} observable tokens`,
    `- Observed: ${summary.usage.availability}, ${summary.usage.observableTokens} tokens${summary.usage.lowerBound ? '（下限／不完整）' : ''}`, '');
  if (summary.rootResult) {
    const r = summary.rootResult;
    lines.push(`- Report completeness: **${r.completeness}** (${r.reason})`,
      `- Report source: user=${r.userMessageID ?? 'unknown'}, assistant=${r.assistantMessageID ?? 'unknown'}; finish=${r.finish ?? 'unknown'}; completed=${r.completed}; textChars=${r.textChars}; hasError=${r.hasError}`,
      `- Report metadata: created=${r.assistantCreated ?? 'unknown'}, completed=${r.assistantCompleted ?? 'unknown'}; evidence: ${r.evidence ?? 'unavailable'}; 判定來源見 state/run.json（收束前觀測凍結，非原子最終快照）; observedAt=${r.observedAt ?? 'unknown'}; exportedSourceMatches=${r.exportedSourceMatches ?? 'unknown'}`,
      '- complete 只表示報告正常結束且有文字，不表示內容正確或 solved。', '');
  }
  if (summary.trustedResults) lines.push(`- 可信產物記錄數量：publications=${summary.trustedResults.publications}, verifications=${summary.trustedResults.verifications}, completions=${summary.trustedResults.completions}；記錄位於 evidence/publications.json、evidence/verification-results.json、evidence/completion-results.json；數量不代表 verified 或 solved。`, '');
  lines.push(...terminalEvidence(events, summary));
  const latestByChallenge = new Map<string, ProgressEvent>();
  for (const event of events) if (event.challenge) latestByChallenge.set(event.challenge, event);
  lines.push('## Challenge 進度', '');
  if (!latestByChallenge.size) lines.push('- 尚未建立 challenge 綁定。');
  else for (const [challenge, event] of latestByChallenge) {
    const shutdownAfterCompletion = summary.status === 'completed' && event.kind === 'session' && /^(aborted|stop_|revoke|usage\.)/.test(event.op);
    if (!shutdownAfterCompletion) {
      lines.push(`- \`${challenge}\`: 最後事件 \`${event.op}\` — ${event.summary}`);
      continue;
    }
    const lastSubstantive = [...events].reverse().find(candidate => candidate.challenge === challenge &&
      !(candidate.kind === 'session' && /^(aborted|stop_|revoke|usage\.)/.test(candidate.op)));
    lines.push(`- \`${challenge}\`: run 正常完成；session 在收束時結束${lastSubstantive ? `。最後非收束事件 \`${lastSubstantive.op}\` — ${lastSubstantive.summary}` : ''}`);
  }
  lines.push('', '## 停滯／重複訊號', '', '> 以下只列重複動作，不自行判定死循環；語義判斷見 Recovery Critic。', '');
  const groups = repeated(events);
  if (!groups.length) lines.push('- 尚無相同工具參數 fingerprint 的重複。');
  else for (const group of groups) lines.push(`- \`${group.tool}\` 重複 ${group.count} 次；fingerprint \`${group.fingerprint.slice(0, 16)}\`；摘要：\`${JSON.stringify(group.summary)}\``);
  lines.push('', '> 結果指紋（outcomeFingerprint）只是宿主對已捕獲結果的機械雜湊，不含參數或原文；連續相同結果不等於死循環，非語義判定。', '');
  const signals = stagnationEntries(events);
  if (!signals.length) lines.push('- 尚無 http.request／job.run 結果指紋。');
  else for (const { signal, hasOutcomes } of signals) {
    const closureNote = signal.closuresSinceReview > 0 ? `；自上次 Critic／候選後觸發探索 closure ${signal.closuresSinceReview} 次` : '';
    if (!hasOutcomes) lines.push(`- \`${signal.challenge}\`: 無工具結果指紋${closureNote}`);
    else lines.push(`- \`${signal.challenge}\`: 最近連續相同結果 ${signal.consecutiveSameOutcome} 次${signal.lastRepeatedTool ? `（\`${signal.lastRepeatedTool}\`）` : ''}；距上次工作簿條目／新產物發布已執行 ${signal.toolsSinceWorkbookChange} 次${signal.repeatedOutcomes.length ? `；重複結果：${signal.repeatedOutcomes.map(g => `\`${g.tool}\` \`${g.outcomeFingerprint}\` ×${g.count}`).join('、')}` : ''}${closureNote}`);
  }
  lines.push('', '## Recovery Critic 判斷', '');
  const critic = notesOf(events, 'critic');
  if (!critic.length) lines.push('- 尚無 Recovery Critic 結構化判斷。');
  else for (const { note } of critic) lines.push(`- **${note.route}**（${note.stage}）${noteBinding(note)}${note.summary}${note.blocker ? `；卡點：${note.blocker}` : ''}${note.repeatedRoute ? `；重複路線：${note.repeatedRoute}` : ''}${note.nextAction ? `；下一步：${note.nextAction}` : ''}${noteChecks(note)}${noteStopFacts(note)}`);
  lines.push('', '## Coordinator 決策', '');
  const decisions = notesOf(events, 'decision');
  if (!decisions.length) lines.push('- 尚無 Coordinator 結構化決策。');
  else for (const { note } of decisions) lines.push(`- **${note.route}**（${note.stage}）${noteBinding(note)}${note.summary}${note.nextAction ? `；下一步：${note.nextAction}` : ''}${noteChecks(note)}${noteSkipReview(note)}${noteStopFacts(note)}`);
  lines.push('', '## 能力缺口候選', '');
  const gaps = [...critic, ...decisions].flatMap(({ note }) => note.capabilityGap ? [note.capabilityGap] : []);
  if (!gaps.length) lines.push('- 尚無已記錄的能力缺口。');
  else for (const gap of gaps) lines.push(`- \`${gap.kind}\`: ${gap.detail}`);
  lines.push('', '## 事件時間線', '', '| seq | elapsed | role | challenge | event | status | summary |', '| ---: | ---: | --- | --- | --- | --- | --- |');
  const shown = events.length > 500 ? events.slice(-500) : events;
  if (events.length > shown.length) lines.push('', `> 只顯示最後 ${shown.length} 個事件；完整時間線見 \`progress.jsonl\`。`);
  for (const event of shown) lines.push(`| ${event.seq} | ${event.elapsedMs}ms | ${cell(event.role)} | ${cell(event.challenge)} | \`${cell(event.op)}\` | ${cell(event.status)} | ${cell(event.summary)} |`);
  lines.push('', '## 證據索引', '', '- `progress.jsonl`: 本次 run 的完整去敏事件流。', '- `evidence/control-audit.json`: 原始控制審計。',
    '- `evidence/tool-resources.json`: 工具資源終態。', '- `evidence/task-executions.json`: 子任務生命週期。', '- `evidence/sessions.json`: 會話與 usage 摘要。',
    '- `evidence/messages-*.json`: 完整訊息；可能含候選，只供受控復盤。', '- `evidence/verification-results.json`／`completion-results.json`: 驗證與可信完成結果。', '');
  return lines.join('\n');
}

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
