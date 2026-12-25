// recon.read 的介面、上限、selector 與可信引用判定。
import { z } from 'zod';

/** Final serialized UTF-8 byte ceiling of a `recon.read` tool return object (`JSON.stringify(result)`). */
export const RECON_READ_MAX_BYTES = 24_000;
/** Minimum allowed custom budget for `planReconRead` (covers the proven worst-case floor shell + export + Tier 4D record). */
export const RECON_READ_MIN_BYTES = 4_096;
/** Matches `snapshotFile` 1 MiB ceiling in `artifact-tools.ts`; every published export ref must fit within this limit. */
export const RECON_EXPORT_MAX_BYTES = 1_048_576;
/** Chunk size when a single-record untruncated export exceeds `RECON_EXPORT_MAX_BYTES` (mirrors `freezeHandoff`). */
export const RECON_EXPORT_CHUNK_BYTES = 256 * 1024;
/** Soft cap on `in_flight_ids` when full arrays exceed budget (may still be reduced further down to 0 if needed). */
export const RECON_IN_FLIGHT_CAP = 64;
/** Max JSON-encoded UTF-8 bytes per truncated field preview (including quotes and escapes). */
export const RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES = 4_096;
/** Max JSON-encoded UTF-8 bytes of `process_storage.callID` when paused. */
export const RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES = 130;
/** Shared cursor syntax (`<sequence>:<id>`, positive integers up to 10 digits each). */
export const RECON_CURSOR_RE = /^[1-9]\d{0,9}:[1-9]\d{0,9}$/;

export interface ReconIndexRow {
  id: number;
  step_id: string | null;
  sequence: number;
  cursor: string;
  role: string;
  turn_no: number | null;
  message_id: string | null;
  session_id: string;
  execution_ref: string | null;
  kind: string;
  tool: string | null;
  status: string | null;
  fingerprint: string;
  args_ref: string | null;
  args_shape: unknown;
  result_ref: string | null;
  result_sha256: string | null;
  result_size: number | null;
  result_complete: boolean;
  original_complete: boolean;
}

export interface TrajectoryIndex {
  index: ReconIndexRow[];
  fingerprint: string;
  in_flight_ids: number[];
}

export type ProcessStorageState =
  | { state: 'available' }
  | { state: 'paused'; at: number; callID?: string };

export interface ReconReadCoverage {
  /** `total` and `fingerprint` describe the current selector basis: continuing an `after_id` page with `cursor`
   * removes the `after_id` filter and can change both, while `remaining` is always rows left after this page. */
  total: number;
  returned: number;
  remaining: number;
  complete: boolean;
  next_cursor: string | null;
  included_ids: number[];
  /** Present only when `index.length < fullIndex.length`. */
  index_truncated?: true;
  index_total?: number;
  index_returned?: number;
  index_omitted?: number;
  /** Present only when `in_flight_ids.length < allInFlightIds.length`. */
  in_flight_total?: number;
  in_flight_omitted?: number;
  /** Present only when a returned record had to be summarized under Phase 4. */
  truncated_record_ids?: number[];
}

/** Public fields returned by `ArtifactPublisher.publish()` (source stripped). */
export interface PublicPublication {
  ref: string;
  path: string;
  sha256: string;
  size: number;
  start: number;
  end: number;
  originalBytes: number;
  originalComplete: boolean | null;
  rangeComplete: true;
  snapshotFixed: true;
}

export interface ChunkedReconReadExport extends PublicPublication {
  chunked: true;
  part_count: number;
  total_bytes: number;
  total_sha256: string;
}

export interface UnavailableReconReadExport {
  status: 'unavailable';
  reason: 'export_exceeds_artifact_limit';
  /** Actual serialized size when known; null when the export could not be serialized safely. */
  originalBytes: number | null;
  limitBytes: number;
  snapshotFixed: false;
}

export type ReconReadExport =
  | PublicPublication
  | ChunkedReconReadExport
  | UnavailableReconReadExport;

export interface ReconReadPageBody {
  records: Record<string, unknown>[];
  index: ReconIndexRow[];
  next_cursor: string | null;
  done: boolean;
  fingerprint: string;
  coverage: ReconReadCoverage;
  in_flight_ids: number[];
  process_storage: ProcessStorageState;
  /** Present only for `ids` selector when unreturned matching IDs remain (`1..39` unique IDs). */
  remaining_ids?: number[];
}

export interface ReconReadToolResult extends ReconReadPageBody {
  export: ReconReadExport;
}

export interface PlanReconReadOptions {
  maxBytes?: number;
  maxExportBytes?: number;
  processStorage?: ProcessStorageState;
  /** V32 §2.2.2：store 清單之外再套用的清洗（run 去敏清單），在分頁、預覽截斷與匯出計長之前生效。 */
  extraClean?: (text: string) => string;
}
/** 清洗器例外的固定訊息：動態例外文字可能含敏感值，不得離開呈現層。 */
export const RECON_READ_REDACTION_FAILED = 'recon read redaction failed';

export interface PlannedReconRead {
  readonly pageWithoutExport: ReconReadPageBody;
  readonly exportMode: 'single' | 'chunked' | 'unavailable';
  readonly exportBytes: Buffer;
  readonly exportSha256: string;
  readonly includedIds: readonly number[];
  readonly exportOriginalBytes?: number | null;
  readonly exportChunkBytes?: number;
}

export interface ReconStoredRow {
  id: number;
  step_id: string | null;
  run_id: string;
  challenge_id: string;
  session_id: string;
  role: string;
  execution_ref: string | null;
  message_id: string | null;
  turn_no: number | null;
  call_id: string | null;
  sequence: number;
  kind: string;
  tool: string | null;
  visible_intent: string | null;
  args_json: string | null;
  args_meta_json: string | null;
  args_shape_json: string | null;
  status: string | null;
  result_json: string | null;
  result_meta_json: string | null;
  result_sha256: string | null;
  result_size: number | null;
  original_complete: number | null;
  visible_observation: string | null;
  terminal_priority: number;
  note_json: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

export const RECON_SELECTOR_SCHEMA = z.object({
  after_id: z.number().int().nonnegative().optional(),
  step_id: z.string().min(1).max(128).optional(),
  ids: z.array(z.number().int().positive()).max(40).optional(),
  kind: z.enum(['tool', 'decision', 'handoff']).optional(),
  cursor: z.string().regex(RECON_CURSOR_RE).optional(),
  start_sequence: z.number().int().nonnegative().optional(),
  end_sequence: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(40).default(20),
}).strict()
  .refine(a => !a.ids || [a.after_id, a.cursor, a.start_sequence, a.end_sequence, a.step_id].every(v => v === undefined), 'ids and other selectors are exclusive')
  .refine(a => a.after_id === undefined || a.cursor === undefined, 'ids and after_id are exclusive')
  .refine(a => a.start_sequence === undefined || a.end_sequence === undefined || a.end_sequence > a.start_sequence, 'end_sequence must follow start_sequence');

/** Selector 篩選基底 `basis`（含 ids／step／kind／id 與 sequence 範圍）及其 cursor 之後的 `all`。 */
export function selectReconRows<R extends ReconStoredRow>(rows: readonly R[], sel: z.infer<typeof RECON_SELECTOR_SCHEMA>): { basis: R[]; all: R[] } {
  const cursorParts = sel.cursor?.split(':').map(Number), cursorSequence = cursorParts?.[0], cursorId = cursorParts?.[1];
  const selectedIds = sel.ids ? new Set(sel.ids) : undefined;
  const basis = rows.filter(r => (!selectedIds || selectedIds.has(Number(r.id)))
    && (!sel.step_id || r.step_id === sel.step_id)
    && (!sel.kind || r.kind === sel.kind)
    && (sel.after_id === undefined || Number(r.id) > sel.after_id)
    && (sel.start_sequence === undefined || Number(r.sequence) >= sel.start_sequence)
    && (sel.end_sequence === undefined || Number(r.sequence) < sel.end_sequence));
  const all = cursorSequence === undefined ? basis : basis.filter(r => Number(r.sequence) > cursorSequence || (Number(r.sequence) === cursorSequence && Number(r.id) > cursorId!));
  return { basis, all };
}

export const RECON_EXPORT_HEADER = '# Recon 调查记录快照\n\n本次导出仅覆盖返回的记录页；工具完成不代表方法有效。\n\n```json\n';
export const RECON_EXPORT_FOOTER = '\n```\n';

const WORST_CASE_SINGLE_EXPORT: PublicPublication = {
  ref: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  path: 'published/ffffffff-ffff-ffff-ffff-ffffffffffff.bin',
  sha256: 'f'.repeat(64),
  size: 1_048_576,
  start: 1_048_576,
  end: 1_048_576,
  originalBytes: 1_048_576,
  originalComplete: false,
  rangeComplete: true,
  snapshotFixed: true,
};

export const WORST_CASE_CHUNKED_EXPORT: ChunkedReconReadExport = {
  ...WORST_CASE_SINGLE_EXPORT,
  chunked: true,
  part_count: 999_999,
  total_bytes: Number.MAX_SAFE_INTEGER,
  total_sha256: 'f'.repeat(64),
};

export const SENSITIVE_RECON_KEY = /^(?:authorization|cookie|set-cookie|password|secret|api[-_]?key|.*token|candidate|rawReply|reasoning|thinking)$/i;
const RECON_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RECON_HASH_RE = /^[0-9a-f]{64}$/i;
const RECON_PUBLISHED_PATH_RE = /^published\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/i;
const RECON_EVIDENCE_REF_RE = /^(?:episode|lesson):[A-Za-z0-9_-]+@\d+$/;

export function isTrustedHostRef(value: string): boolean {
  return RECON_UUID_RE.test(value);
}

export function isTrustedEvidenceRef(value: string): boolean {
  return RECON_UUID_RE.test(value) || RECON_EVIDENCE_REF_RE.test(value);
}

export function isPublicationMeta(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).storage === 'artifact';
}

/** Host publication shape (ArtifactPublisher.public); arbitrary payload objects with a ref-looking string are not trusted. */
export function isTrustedPublicationObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const ref = v.ref, path = v.path, sha = v.sha256;
  const size = v.size, start = v.start, end = v.end, originalBytes = v.originalBytes;
  const safeInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return typeof ref === 'string' && RECON_UUID_RE.test(ref)
    && typeof path === 'string' && RECON_PUBLISHED_PATH_RE.test(path) && path === `published/${ref}.bin`
    && typeof sha === 'string' && RECON_HASH_RE.test(sha)
    && safeInt(size) && safeInt(start) && safeInt(end) && safeInt(originalBytes)
    && size === end - start && start <= end && end <= originalBytes
    && (v.originalComplete === null || typeof v.originalComplete === 'boolean')
    && v.rangeComplete === true && v.snapshotFixed === true;
}

export const RECON_PAYLOAD_FIELDS = ['args_json', 'result_json', 'note_json', 'visible_intent', 'visible_observation'] as const;
export const RECON_META_FIELDS = ['invalidated_by', 'args_meta', 'result_meta', 'args_shape'] as const;
export const RECON_SCALAR_FIELDS = ['step_id', 'role', 'session_id', 'execution_ref', 'message_id', 'turn_no', 'call_id', 'tool', 'result_sha256', 'result_size', 'original_complete', 'association', 'created_at', 'updated_at', 'finished_at', 'superseded_by'] as const;
export const RECON_TRUNCATED_FIELD_ORDER = ['kind', 'status', ...RECON_SCALAR_FIELDS, ...RECON_META_FIELDS, ...RECON_PAYLOAD_FIELDS] as const;

export interface ReconSelectionEvaluation {
  pageWithoutExport: ReconReadPageBody;
  exportMode: 'single' | 'chunked' | 'unavailable';
  exportBytes: Buffer;
  exportSha256: string;
  includedIds: number[];
  exportOriginalBytes: number | null;
  exportChunkBytes?: number;
}

export interface ReconFittedPage {
  inFlight: number[];
  page: ReconReadPageBody;
}
