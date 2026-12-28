// 把宿主 audit 記錄投影成去敏的 ProgressEvent；只放行固定欄位與封閉詞彙。
import { isRole, type DenialCategory } from '../control/policy.js';
import type { AuditRecord } from '../control/types.js';
import type { HttpTransportPhase } from '../http-tools.js';
import { WORKBOOK_MISSING_PRIMITIVES_MAX, WORKBOOK_SLOTS, parseStoredWorkbookInvalidates } from '../experience/workbook-entries.js';
import { normalizeKnowledgeRefKey } from '../knowledge-funnel.js';
import { OFFLINE_REASON_CODES, knowledgeReadSignalPath, knowledgeSkillSignalName } from '../offline-knowledge-guidance.js';
import { ROUND_MODES, isRunEndReason } from '../run-lifecycle.js';
import { WEB_REASON_CODES } from '../web-knowledge-guidance.js';
import { object, safeString, shortText } from './redaction.js';
import {
  PROGRESS_NOTE_CHALLENGE_MAX, PROGRESS_NOTE_CHECKS_MAX, PROGRESS_NOTE_CHECK_CHARS, PROGRESS_NOTE_REVIEWED_MAX, PROGRESS_NOTE_RISKS_MAX,
  PROGRESS_NOTE_RISK_CHARS, PROGRESS_NOTE_SKIP_REASON_CHARS, REVIEW_MODES, STOP_REASON_CODES, type LedgerNote, type ProgressEvent,
  type ReviewMode, type StopReasonCode
} from './types.js';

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
const MODEL_TIMEOUT_SOURCES = new Set(['none', 'overall_deadline', 'request_timeout', 'stream_idle_timeout', 'reasoning_timeout', 'provider_retry_limit']);
// V4 §2.5 model.child_isolated facts: local stop reasons and stop-result states; anything else is dropped.
const CHILD_ISOLATION_REASONS = new Set(['child_model_request_timeout', 'child_model_stream_stalled', 'child_provider_error']);
// V6.1 §1.2 model.child_isolated.wake outcomes; dynamic error text is never echoed.
const CHILD_ISOLATION_WAKE_OUTCOMES = new Set(['sent', 'already_delivered', 'unavailable', 'failed', 'skipped']);
// solver.closure triggers (V22 §3.5): an unknown value is projected as `other`, never echoed.
const SOLVER_CLOSURE_TRIGGERS = new Set(['stagnation', 'turn_model_calls', 'turn_wall_clock', 'time_reserve', 'context_pressure', 'checkpoint_grace_exhausted']);
// V12-2 solver.closure.cap / solver.closure.cap.wake facts; anything else is dropped. The wake shares the outcome vocabulary above.
const CLOSURE_CAP_ENTERED_BY = new Set(['stagnation', 'turn_model_calls', 'turn_wall_clock', 'time_reserve', 'context_pressure', 'checkpoint_grace_exhausted']);
// V22 §3.2/§3.3 solver.checkpoint, solver.checkpoint.presented, solver.checkpoint.satisfied and model.heavy_reasoning facts; anything else is dropped.
const CHECKPOINT_REASONS = new Set(['turn_wall_clock', 'turn_model_calls', 'post_compaction', 'heavy_reasoning_streak', 'heavy_reasoning_total_ms']);
const WORKBOOK_SLOT_SET = new Set<string>(WORKBOOK_SLOTS);
const HEAVY_REASONING_TRIGGERS = new Set(['tokens', 'duration', 'both']);
const CLOSURE_CAP_REASON = 'solver_closure_grace_exhausted';
// V14 static_analyst.cap / static_analyst.cap.wake facts, under the same rule.
const STATIC_ANALYST_CAP_REASON = 'static_analyst_model_calls_exhausted';
const CHILD_STOP_STATES = new Set(['stopped', 'unknown', 'completed', 'failed']);
const MODEL_ERROR_CLASSES = new Set(['auth', 'rate_limit', 'server_error', 'client_error', 'context_overflow', 'content_filter', 'output_length', 'network_or_timeout', 'aborted', 'unknown']);
// tool.execute 失敗紀錄的拒絕類別與 HTTP 傳輸階段；以型別列舉，上游增減成員時這裡會型別錯誤。
const DENIAL_CATEGORIES: Record<DenialCategory, true> = { policy: true, closure: true, budget: true, dispatch: true, validation: true, artifact_source: true, transport: true, state: true, other: true };
const TRANSPORT_PHASES: Record<HttpTransportPhase, true> = { connect: true, write: true, response_head: true, response_body: true };
// http.batch 結算的封閉計數欄位（resource-ledger.ts httpBatchSummary）。
const HTTP_BATCH_KEYS = ['total', 'ok', 'failed', 'connectionReset', 'timeout', 'cancelled', 'other'] as const;

// V22 §4.6 callback.static_stall_signal：只放行宿主識別碼與計數，其他值整欄省略。
const STATIC_STALL_OP = 'callback.static_stall_signal';
const HOST_ID = /^[\w.-]{1,128}$/;
/** 這些事件的題號只取白名單後的值，非法字串不得改由頂層欄位帶出。 */
const STRICT_CHALLENGE_OPS = new Set([STATIC_STALL_OP, 'solver.checkpoint', 'solver.checkpoint.presented', 'solver.checkpoint.satisfied', 'model.heavy_reasoning']);

// context.presented／knowledge.signal／assign.recommended：知識送達與讀取的封閉投影。只放行計數、固定詞彙與形狀固定的
// 名稱、鍵與路徑；正文、自由文字與其他欄位一律丟棄。
const PRESENTED_DELIVERIES = new Set(['model_request', 'compaction_context']);
const REFERENCE_TRIGGERS = new Set(['load', 'dispatch', 'peer']);
const OFFLINE_REASONS = new Set<string>(OFFLINE_REASON_CODES);
const WEB_REASONS = new Set<string>(WEB_REASON_CODES);
const KNOWLEDGE_LIST_MAX = 32;

/** `<skill>/<ref>`：沿用漏斗的鍵正規化，原樣相同才算。 */
const isReferenceKey = (value: string): boolean => normalizeKnowledgeRefKey(value) === value;
/** `<skill>/<ref>.md`。 */
const isReferenceFile = (value: string): boolean => value.endsWith('.md') && isReferenceKey(value.slice(0, -3));
const isSkillName = (value: string): boolean => knowledgeSkillSignalName(value) === value;

/** 逐項先遮蔽再驗形狀，只留合法項，最多 32 個。 */
function safeList(values: readonly unknown[], redactions: readonly string[], ok: (v: string) => boolean): string[] {
  return values.flatMap(value => {
    const text = safeString(value, redactions);
    return text !== undefined && ok(text) ? [text] : [];
  }).slice(0, KNOWLEDGE_LIST_MAX);
}

/** skill_references 的計數與檔名／觸發配對：同一索引兩者都合法才一起保留，避免錯位。 */
function skillReferenceFacts(value: unknown, redactions: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const detail = object(value), facts: Record<string, unknown> = {};
  copyNumbers(detail, facts, ['count', 'bytes'], isCount);
  if (typeof detail.targeted === 'boolean') facts.targeted = detail.targeted;
  const { files, triggers } = detail;
  if (Array.isArray(files) && Array.isArray(triggers)) {
    const pairs = files.flatMap((file, i) => {
      const key = safeString(file, redactions), trigger: unknown = triggers[i];
      return key !== undefined && isReferenceFile(key) && typeof trigger === 'string' && REFERENCE_TRIGGERS.has(trigger) ? [{ key, trigger }] : [];
    }).slice(0, KNOWLEDGE_LIST_MAX);
    facts.files = pairs.map(pair => pair.key);
    facts.triggers = pairs.map(pair => pair.trigger);
  }
  return facts;
}

/** offline／web 知識候選摘要：計數、skill 名、ref 鍵與該類的固定 reason 代碼。 */
function candidateFacts(value: unknown, redactions: readonly string[], reasons: ReadonlySet<string>): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const detail = object(value), facts: Record<string, unknown> = {};
  copyNumbers(detail, facts, ['count'], isCount);
  for (const [key, ok] of [['skills', isSkillName], ['refs', isReferenceKey], ['reasons', (v: string) => reasons.has(v)]] as const) {
    const list = detail[key];
    if (Array.isArray(list)) facts[key] = safeList(list, redactions, ok);
  }
  return facts;
}

function eventKind(op: string, role?: string): ProgressEvent['kind'] {
  if (op === 'progress.note') return role === 'recovery-critic' ? 'critic' : 'decision';
  if (op === 'model.call' || op === 'model.settled' || op === 'model.usage' || op === 'model.retry' || op === 'model.heavy_reasoning' || op === 'model.child_isolated' || op === 'model.child_isolated.wake' || op === 'context.pressure') return 'model';
  if (op.startsWith('tool.') || op === STATIC_STALL_OP || /^(artifact|package|verification|completion)\./.test(op)) return 'tool';
  if (/^(assign|dispatch|task\.)/.test(op)) return 'dispatch';
  if (/^budget/.test(op) || op === 'solver.checkpoint' || op === 'solver.checkpoint.presented' || op === 'solver.checkpoint.satisfied' || op === 'solver.closure' || op === 'solver.closure.cap' || op === 'solver.closure.cap.wake' || op === 'static_analyst.cap' || op === 'static_analyst.cap.wake') return 'budget';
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

const isCount = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;
const isCountValue = (v: unknown): v is number => typeof v === 'number' && isCount(v);

/**
 * `http.request` 連線失敗紀錄的 `error` 是 JSON 字串：只重建白名單欄位，原字串（可能含路徑或自由文字）永不帶出。
 * phase／durationMs／bytesReceived 必填，statusCode 選填；任一缺漏或不合法即整個省略，不留部分欄位。
 */
function safeTransport(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(error); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const { phase, durationMs, bytesReceived, statusCode } = parsed as Record<string, unknown>;
  if (typeof phase !== 'string' || !Object.hasOwn(TRANSPORT_PHASES, phase) || !isCountValue(durationMs) || !isCountValue(bytesReceived)) return undefined;
  if (statusCode !== undefined && !(isCountValue(statusCode) && statusCode >= 100 && statusCode <= 599)) return undefined;
  return { phase, durationMs, bytesReceived, ...(statusCode !== undefined ? { statusCode } : {}) };
}

/** 七個計數皆為非負安全整數且兩條不變式成立才整欄保留。 */
function safeHttpBatch(value: unknown): Record<string, number> | undefined {
  const detail = object(value), counts: Partial<Record<typeof HTTP_BATCH_KEYS[number], number>> = {};
  for (const key of HTTP_BATCH_KEYS) {
    const count = detail[key];
    if (!isCountValue(count)) return undefined;
    counts[key] = count;
  }
  const { total, ok, failed, connectionReset, timeout, cancelled, other } = counts as Record<typeof HTTP_BATCH_KEYS[number], number>;
  return total === ok + failed && failed === connectionReset + timeout + cancelled + other ? counts as Record<string, number> : undefined;
}

/** 只複製通過 ok 的 number；其他型別一律丟棄，鍵序依 keys。 */
function copyNumbers(detail: Record<string, unknown>, facts: Record<string, unknown>, keys: readonly string[], ok: (v: number) => boolean): void {
  for (const key of keys) {
    const v = detail[key];
    if (typeof v === 'number' && ok(v)) facts[key] = v;
  }
}

/** 只複製形狀正確的宿主識別碼；其他值整欄省略。 */
function copyHostIds(detail: Record<string, unknown>, facts: Record<string, unknown>, keys: readonly string[], redactions: readonly string[]): void {
  for (const key of keys) {
    const id = detail[key];
    if (typeof id === 'string' && HOST_ID.test(id)) facts[key] = shortText(id, redactions, 128);
  }
}
/** 只複製封閉詞彙內的字串。 */
function copyClosed(detail: Record<string, unknown>, facts: Record<string, unknown>, key: string, vocabulary: ReadonlySet<string>): void {
  const value = detail[key];
  if (typeof value === 'string' && vocabulary.has(value)) facts[key] = value;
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

export function ledgerNote(detail: Record<string, unknown>, redactions: readonly string[]): LedgerNote {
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
      const httpBatch = safeHttpBatch(detail.httpBatch);
      if (httpBatch) facts.httpBatch = httpBatch;
      return facts;
    }
    case 'solver.closure': {
      const facts = pick(detail, ['challengeId', 'execution', 'trigger', 'streak', 'threshold', 'tool', 'outcomeFingerprint', 'remainingMs', 'reserveMs', 'modelCalls', 'closureAfterModelCalls', 'engineMaxTokens', 'contextClosureMinOutputTokens'], redactions);
      if (facts.trigger !== undefined && !(typeof detail.trigger === 'string' && SOLVER_CLOSURE_TRIGGERS.has(detail.trigger))) facts.trigger = 'other';
      copyClosed(detail, facts, 'checkpointReason', CHECKPOINT_REASONS);
      copyNumbers(detail, facts, ['primaryCalls', 'graceCalls', 'graceMs', 'graceElapsedMs'], isCount);
      // V18: descriptive only (the closure decision stays with the control service): the stagnation mode and the bounded family hash.
      if (detail.stagnationMode === 'family_and_outcome') facts.stagnationMode = detail.stagnationMode;
      if (typeof detail.familyFingerprint === 'string' && /^[0-9a-f]{1,32}$/.test(detail.familyFingerprint)) facts.familyFingerprint = detail.familyFingerprint;
      // V6 §2.1.3: turn wall-clock facts only as finite numbers; strings, booleans, arrays, null and NaN/Infinity never reach the projection.
      copyNumbers(detail, facts, ['turnElapsedMs', 'closureAfterTurnMs'], Number.isFinite);
      return facts;
    }
    case 'solver.closure.cap': {
      const facts = pick(detail, ['challengeId', 'execution'], redactions);
      if (typeof detail.closureReason === 'string' && CLOSURE_CAP_ENTERED_BY.has(detail.closureReason)) facts.closureReason = detail.closureReason;
      copyNumbers(detail, facts, ['closureCalls', 'closureElapsedMs', 'graceCalls', 'graceMs', 'refs'], Number.isFinite);
      if (detail.mode === 'sync' || detail.mode === 'background') facts.mode = detail.mode;
      return facts;
    }
    case 'solver.checkpoint': {
      const facts: Record<string, unknown> = {};
      copyHostIds(detail, facts, ['challengeId', 'execution'], redactions);
      copyClosed(detail, facts, 'reason', CHECKPOINT_REASONS);
      copyNumbers(detail, facts, ['primaryCalls', 'primaryCallsSinceCompaction', 'compactions', 'turnElapsedMs', 'experimentsSinceWorkbook', 'heavyReasoningSteps', 'heavyReasoningTotalMs'], isCount);
      return facts;
    }
    case 'solver.checkpoint.presented': {
      const facts: Record<string, unknown> = {};
      copyHostIds(detail, facts, ['challengeId', 'execution'], redactions);
      copyClosed(detail, facts, 'reason', CHECKPOINT_REASONS);
      copyNumbers(detail, facts, ['admitNo'], v => Number.isSafeInteger(v) && v >= 1);
      return facts;
    }
    case 'solver.checkpoint.satisfied': {
      const facts: Record<string, unknown> = {};
      copyHostIds(detail, facts, ['challengeId', 'execution'], redactions);
      copyClosed(detail, facts, 'reason', CHECKPOINT_REASONS);
      copyClosed(detail, facts, 'slot', WORKBOOK_SLOT_SET);
      if (typeof detail.wasPresented === 'boolean') facts.wasPresented = detail.wasPresented;
      copyNumbers(detail, facts, ['graceCallsUsed'], isCount);
      return facts;
    }
    case 'model.heavy_reasoning': {
      const facts: Record<string, unknown> = {};
      copyHostIds(detail, facts, ['challengeId', 'execution'], redactions);
      if (isRole(detail.role)) facts.role = detail.role;
      copyClosed(detail, facts, 'trigger', HEAVY_REASONING_TRIGGERS);
      copyNumbers(detail, facts, ['admitNo'], v => Number.isSafeInteger(v) && v >= 1);
      copyNumbers(detail, facts, ['durationMs', 'reasoningDurationMs', 'reasoningTokens', 'outputTokens', 'thresholdMs', 'thresholdTokens'], isCount);
      return facts;
    }
    case 'static_analyst.cap': {
      const facts = pick(detail, ['challengeId', 'execution'], redactions);
      copyNumbers(detail, facts, ['modelCalls', 'maxModelCalls', 'refs'], Number.isFinite);
      if (detail.mode === 'sync' || detail.mode === 'background') facts.mode = detail.mode;
      return facts;
    }
    case 'solver.closure.cap.wake': case 'static_analyst.cap.wake': {
      const facts = pick(detail, ['ref', 'role', 'challenge'], redactions);
      if (detail.reason === (op === 'solver.closure.cap.wake' ? CLOSURE_CAP_REASON : STATIC_ANALYST_CAP_REASON)) facts.reason = detail.reason;
      if (typeof detail.outcome === 'string' && CHILD_ISOLATION_WAKE_OUTCOMES.has(detail.outcome)) facts.outcome = detail.outcome;
      return facts;
    }
    case 'tool.before': case 'tool.after': return pick(detail, ['tool', 'callID', 'result'], redactions);
    case 'tool.execute': {
      // 失敗紀錄的封閉診斷：denialCategory 只放固定詞彙（digest 另行剔除），傳輸欄位只限 http.request。
      const facts = pick(detail, ['tool', 'callID', 'result'], redactions);
      if (typeof detail.denialCategory === 'string' && Object.hasOwn(DENIAL_CATEGORIES, detail.denialCategory)) facts.denialCategory = detail.denialCategory;
      const transport = detail.tool === 'http.request' ? safeTransport(detail.error) : undefined;
      if (transport) facts.transport = transport;
      return facts;
    }
    case 'assign': {
      const facts = pick(detail, ['role', 'challenge', 'version', 'cleared'], redactions);
      const focusIds = safeFocusIds(detail.focus_ids);
      if (focusIds) facts.focus_ids = focusIds;
      return facts;
    }
    case 'assign.clear': return pick(detail, ['role', 'challenge', 'version', 'cleared'], redactions);
    case 'assign.recommended': {
      const facts: Record<string, unknown> = {};
      const role = safeString(detail.role, redactions);
      if (isRole(role)) facts.role = role;
      if (typeof detail.challenge === 'string') facts.challenge = shortText(detail.challenge, redactions);
      if (Array.isArray(detail.recommended_skill_refs)) facts.recommended_skill_refs = safeList(detail.recommended_skill_refs, redactions, isReferenceFile);
      return facts;
    }
    case 'context.presented': {
      const facts: Record<string, unknown> = {};
      copyClosed(detail, facts, 'delivery', PRESENTED_DELIVERIES);
      copyNumbers(detail, facts, ['admitNo'], v => Number.isSafeInteger(v) && v >= 1);
      copyNumbers(detail, facts, ['method_index_count'], isCount);
      const references = skillReferenceFacts(detail.skill_references, redactions);
      if (references) facts.skill_references = references;
      for (const [key, reasons] of [['offline_knowledge_candidates', OFFLINE_REASONS], ['web_knowledge_candidates', WEB_REASONS]] as const) {
        const candidates = candidateFacts(detail[key], redactions, reasons);
        if (candidates) facts[key] = candidates;
      }
      return facts;
    }
    case 'knowledge.signal': {
      // 欄位沿用寫入端的驗證，投影不會比宿主紀錄寬；其他 tool 值整個 facts 留空。
      if (detail.tool !== 'skill' && detail.tool !== 'read') return {};
      const [key, validate] = detail.tool === 'skill' ? ['name', knowledgeSkillSignalName] as const : ['path', knowledgeReadSignalPath] as const;
      const text = safeString(detail[key], redactions);
      const value = text === undefined ? undefined : validate(text);
      return { tool: detail.tool, ...(value === undefined ? {} : { [key]: value }) };
    }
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
      // V32：先驗槽位再放行受界計數；原語正文鍵從不在放行清單內。
      if (detail.slot === 'hypotheses' || detail.slot === 'questions') {
        copyNumbers(detail, facts, ['missing_primitives_count'], v => Number.isSafeInteger(v) && v >= 1 && v <= WORKBOOK_MISSING_PRIMITIVES_MAX);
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
      copyNumbers(detail, facts, ['round', 'remainingMs', 'previousExperiments', 'distinctOutcomes', 'noProgressRounds'], isCount);
      return facts;
    }
    case 'run.end': {
      // V21: the one host end record; endReason and lastStopReasonCode come from fixed vocabularies, anything else is dropped.
      const facts: Record<string, unknown> = {};
      if (isRunEndReason(detail.endReason)) facts.endReason = detail.endReason;
      if (typeof detail.lastStopReasonCode === 'string' && (STOP_REASON_CODES as readonly string[]).includes(detail.lastStopReasonCode)) facts.lastStopReasonCode = detail.lastStopReasonCode;
      copyNumbers(detail, facts, ['rounds', 'remainingMs', 'noProgressRounds', 'experiments'], isCount);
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
    case STATIC_STALL_OP: {
      const facts: Record<string, unknown> = {};
      copyHostIds(detail, facts, ['challengeId', 'channel'], redactions);
      copyNumbers(detail, facts, ['stalledChannels'], v => Number.isSafeInteger(v) && v >= 2);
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
  if (record.op === STATIC_STALL_OP) return 'static tcp callback channels stalled';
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
  if (record.op === 'solver.checkpoint') return `solver checkpoint due: ${String(facts.reason ?? 'observed')}`;
  if (record.op === 'solver.checkpoint.presented') return `solver checkpoint attached to model call${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''}`;
  if (record.op === 'solver.checkpoint.satisfied') return `solver checkpoint satisfied: ${String(facts.reason ?? 'observed')}${typeof facts.slot === 'string' ? ` via ${facts.slot}` : ''}`;
  if (record.op === 'model.heavy_reasoning') return `model call${typeof facts.admitNo === 'number' ? ` #${facts.admitNo}` : ''} heavy reasoning (${String(facts.trigger ?? 'observed')})`;
  if (record.op === 'solver.closure') return `solver closure: ${String(facts.trigger ?? 'entered')}${typeof facts.streak === 'number' ? ` (${facts.streak} identical ${String(facts.tool ?? 'tool')} outcomes)` : ''}`;
  if (record.op === 'solver.closure.cap') return `solver closure cap: child stopped after ${typeof facts.closureCalls === 'number' ? facts.closureCalls : 'unknown'} post-closure model calls; run continues`;
  if (record.op === 'static_analyst.cap') return `static-analyst cap: child stopped after ${typeof facts.modelCalls === 'number' ? facts.modelCalls : 'unknown'} model calls; run continues`;
  return shortText(record.op, redactions, 300);
}

export function projectAudit(audit: readonly AuditRecord[], runId: string, redactions: readonly string[] = []): ProgressEvent[] {
  const starts = new Map<string, number>();
  return audit.map(record => {
    const raw = object(record.detail);
    const facts = safeDetail(record.op, record.detail, redactions);
    const key = `${record.sessionID}/${String(raw.callID ?? '')}`;
    if (record.op === 'tool.registered' && raw.callID !== undefined) starts.set(key, record.at);
    if (record.op === 'tool.settled' && raw.callID !== undefined && starts.has(key)) {
      facts.durationMs = Math.max(0, record.at - starts.get(key)!);
      starts.delete(key);
    }
    const source = STRICT_CHALLENGE_OPS.has(record.op) ? facts : raw;
    const challenge = record.challengeId ?? safeString(source.challengeId, redactions) ?? safeString(source.challenge, redactions);
    return { v: 1 as const, seq: record.seq, at: new Date(record.at).toISOString(), elapsedMs: record.t, runId,
      sessionId: record.sessionID, ...(record.role ? { role: record.role } : {}), ...(challenge ? { challenge } : {}),
      kind: eventKind(record.op, record.role), op: record.op, status: statusFor(record, facts.result),
      summary: summaryFor(record, facts, redactions), ...(Object.keys(facts).length ? { facts } : {}) };
  });
}
