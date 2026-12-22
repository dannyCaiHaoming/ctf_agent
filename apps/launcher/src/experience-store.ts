// Host-owned persistent process, episode and lesson storage. No model has SQL or disk access.
import { createRequire } from 'node:module';
import type { DatabaseSync as SQLiteDatabase } from 'node:sqlite';
// Vite 5 predates node:sqlite; require the Node builtin without its module resolver.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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

/** Single source of truth matching `apps/opencode-plugin/src/index.ts` (`JSON.stringify(result) ?? 'null'`). */
export function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function jsonEscapedCodePointBytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x0c || cp === 0x0a || cp === 0x0d || cp === 0x09) return 2;
  if (cp < 0x20) return 6;
  return codePointUtf8Bytes(cp);
}

/** Replaces lone UTF-16 surrogates with U+FFFD (same result as String#toWellFormed) without copying clean text. */
function wellFormedString(text: string): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
    }
    out += `${text.slice(start, i)}\ufffd`;
    start = i + 1;
  }
  return start === 0 ? text : out + text.slice(start);
}

/**
 * Truncates `text` on Unicode code-point boundaries (never splitting UTF-8 sequences or surrogate pairs) and
 * normalizes lone surrogates to U+FFFD so the deserialized result is well-formed, while keeping
 * `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxJsonBytes`. Scans only up to the byte budget.
 */
export function truncateStringToJsonUtf8Bytes(text: string, maxJsonBytes: number): string {
  if (!(maxJsonBytes >= 2)) return '';
  const budget = Number.isFinite(maxJsonBytes) ? Math.floor(maxJsonBytes) - 2 : Number.POSITIVE_INFINITY;
  let used = 0;
  let i = 0;
  const parts: string[] = [];
  while (i < text.length) {
    const unit = text.charCodeAt(i);
    let cp: number;
    let width = 1;
    let replacement: string | undefined;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
        width = 2;
      } else {
        cp = 0xfffd;
        replacement = '\ufffd';
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      cp = 0xfffd;
      replacement = '\ufffd';
    } else {
      cp = unit;
    }
    const cost = jsonEscapedCodePointBytes(cp);
    if (used + cost > budget) break;
    used += cost;
    parts.push(replacement ?? text.slice(i, i + width));
    i += width;
  }
  return parts.join('');
}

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
}

export interface PlannedReconRead {
  readonly pageWithoutExport: ReconReadPageBody;
  readonly exportMode: 'single' | 'chunked' | 'unavailable';
  readonly exportBytes: Buffer;
  readonly exportSha256: string;
  readonly includedIds: readonly number[];
  readonly exportOriginalBytes?: number | null;
  readonly exportChunkBytes?: number;
}

interface ReconStoredRow {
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

const RECON_SELECTOR_SCHEMA = z.object({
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
function selectReconRows<R extends ReconStoredRow>(rows: readonly R[], sel: z.infer<typeof RECON_SELECTOR_SCHEMA>): { basis: R[]; all: R[] } {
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

const RECON_EXPORT_HEADER = '# Recon 调查记录快照\n\n本次导出仅覆盖返回的记录页；工具完成不代表方法有效。\n\n```json\n';
const RECON_EXPORT_FOOTER = '\n```\n';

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

const WORST_CASE_CHUNKED_EXPORT: ChunkedReconReadExport = {
  ...WORST_CASE_SINGLE_EXPORT,
  chunked: true,
  part_count: 999_999,
  total_bytes: Number.MAX_SAFE_INTEGER,
  total_sha256: 'f'.repeat(64),
};

const SENSITIVE_RECON_KEY = /^(?:authorization|cookie|set-cookie|password|secret|api[-_]?key|.*token|candidate|rawReply|reasoning|thinking)$/i;
const RECON_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECON_HASH_RE = /^[0-9a-f]{64}$/i;
const RECON_PUBLISHED_PATH_RE = /^published\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bin$/i;
const RECON_EVIDENCE_REF_RE = /^(?:episode|lesson):[A-Za-z0-9_-]+@\d+$/;

function isTrustedHostRef(value: string): boolean {
  return RECON_UUID_RE.test(value);
}

function isTrustedEvidenceRef(value: string): boolean {
  return RECON_UUID_RE.test(value) || RECON_EVIDENCE_REF_RE.test(value);
}

function isPublicationMeta(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).storage === 'artifact';
}

/** Host publication shape (ArtifactPublisher.public); arbitrary payload objects with a ref-looking string are not trusted. */
function isTrustedPublicationObject(value: unknown): value is Record<string, unknown> {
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

const RECON_PAYLOAD_FIELDS = ['args_json', 'result_json', 'note_json', 'visible_intent', 'visible_observation'] as const;
const RECON_META_FIELDS = ['invalidated_by', 'args_meta', 'result_meta', 'args_shape'] as const;
const RECON_SCALAR_FIELDS = ['step_id', 'role', 'session_id', 'execution_ref', 'message_id', 'turn_no', 'call_id', 'tool', 'result_sha256', 'result_size', 'original_complete', 'association', 'created_at', 'updated_at', 'finished_at', 'superseded_by'] as const;
const RECON_TRUNCATED_FIELD_ORDER = ['kind', 'status', ...RECON_SCALAR_FIELDS, ...RECON_META_FIELDS, ...RECON_PAYLOAD_FIELDS] as const;

interface ReconSelectionEvaluation {
  pageWithoutExport: ReconReadPageBody;
  exportMode: 'single' | 'chunked' | 'unavailable';
  exportBytes: Buffer;
  exportSha256: string;
  includedIds: number[];
  exportOriginalBytes: number | null;
  exportChunkBytes?: number;
}

interface ReconFittedPage {
  inFlight: number[];
  page: ReconReadPageBody;
}

const text = z.string().max(4000), list = z.array(text).max(32);
const claim = z.union([text, z.object({ text, source_refs: list }).strict()]);
export const episodeContent = z.object({ summary: text, tech_tags: list,
  steps: z.array(z.object({ stage: z.enum(['recon','solve','engineering']), action: text, observation: text, reason: text, source_refs: list }).strict()).max(80),
  // Old rows stored plain strings; new output binds each claim to provided sources.
  failed_paths: z.array(claim).max(32), unresolved: z.array(claim).max(32), experience_refs: list }).strict();
export const lessonContent = z.object({ title: text, tags: list, when: text, steps: list, checks: list, avoid: list, limits: list }).strict();
export type EpisodeContent = z.infer<typeof episodeContent>;
export type LessonContent = z.infer<typeof lessonContent>;
const sortedNames=(names:Iterable<string>)=>[...new Set(names)].sort();
/** Workbook entries (team-decision design §6.1): slotted decisions folded into the current state of one challenge. */
export const WORKBOOK_SLOTS=['facts','hypotheses','refuted','questions','candidate'] as const;
export type WorkbookSlot=typeof WORKBOOK_SLOTS[number];
export const WORKBOOK_STATUS:Partial<Record<WorkbookSlot,{values:readonly string[];default?:string}>>={hypotheses:{values:['open','supported','refuted']},questions:{values:['open','answered','dropped'],default:'open'},candidate:{values:['proposed','withdrawn'],default:'proposed'}};
export const WORKBOOK_TEXT_MAX=300,WORKBOOK_SCOPE_MAX=160,WORKBOOK_TEST_MAX=200;
/**
 * V18 WP-P4: a hypothesis may state its discriminating `prediction` (what would be observed if it held, or the pre-mortem of acting on it);
 * a fact, a refuted entry or a refuted hypothesis may state the `filter` (scan predicate) it was established under. Shape and length only.
 */
export const WORKBOOK_PREDICTION_MAX=160,WORKBOOK_FILTER_MAX=120;
/**
 * Premises behind a refuted route (unverified-premise design §2, candidate A). Every refuted entry, and every hypothesis marked status refuted, names what its
 * refutation rests on; each premise is either `tested` (backed by at least one evidence ref on the entry) or
 * `assumed` (reasoned, never observed). An `assumed` premise requires an open question that would settle it, so the
 * untested basis of a refutation is a visible, reviewable state rather than reasoning text. The host checks shape and
 * refs only; it never judges whether a premise or its evidence is true.
 */
export const WORKBOOK_PREMISE_TEXT_MAX=80,WORKBOOK_PREMISES_MAX=4;
export const WORKBOOK_PREMISE_STATUS=['tested','assumed'] as const;
export type WorkbookPremiseStatus=typeof WORKBOOK_PREMISE_STATUS[number];
export interface WorkbookPremise {statement:string;status:WorkbookPremiseStatus;refs:string[]}
/** V19 B2b: a facts entry or supported hypothesis may invalidate at most this many refuted workbook entries. */
export const WORKBOOK_INVALIDATES_MAX=4;
/** Shared refutation shape test for stored workbook notes (refuted slot or hypotheses with status refuted). */
export function isWorkbookRefutation(n:{slot?:unknown;status?:unknown}):boolean {
  return n.slot==='refuted'||(n.slot==='hypotheses'&&n.status==='refuted');
}
type InvalidatesFieldError='not_array'|'empty'|'too_many'|'bad_element'|'duplicate'|'self'|'supersedes';
/** One whole-field validator shared by stored reads and write checks; any violation rejects the entire field. */
function validateInvalidatesField(value:unknown,options:{selfId?:number;supersedes?:unknown}={}):{ids?:number[];error?:InvalidatesFieldError} {
  if(!Array.isArray(value))return {error:'not_array'};
  if(value.length===0)return {error:'empty'};
  if(value.length>WORKBOOK_INVALIDATES_MAX)return {error:'too_many'};
  const ids:number[]=[];
  for(const v of value) {
    if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1)return {error:'bad_element'};
    ids.push(v);
  }
  if(new Set(ids).size!==ids.length)return {error:'duplicate'};
  if(options.selfId!==undefined&&ids.includes(options.selfId))return {error:'self'};
  if(typeof options.supersedes==='number'&&ids.includes(options.supersedes))return {error:'supersedes'};
  return {ids:ids.sort((a,b)=>a-b)};
}
/**
 * Defensive read of a stored `invalidates` field: eligible slot only, raw length 1..4, unique positive safe integers,
 * no self id and no same-write supersedes target. Any violation ignores the whole field (returns undefined).
 */
export function parseStoredWorkbookInvalidates(n:{slot?:unknown;status?:unknown;invalidates?:unknown;supersedes?:unknown},selfId?:number):number[]|undefined {
  const eligible=n.slot==='facts'||(n.slot==='hypotheses'&&n.status==='supported');
  if(!eligible)return undefined;
  const parsed=validateInvalidatesField(n.invalidates,{selfId,supersedes:n.supersedes});
  return parsed.error?undefined:parsed.ids;
}
/** Model-actionable note refusal (workbook entries, related_ids, evidence_refs): fixed text plus record ids and slot names only, never note content. */
export class NoteRefused extends Error {}
/** `<what> exceeds <max> characters (<field>: <n> characters, limit <max>)`: field name, actual length and limit in one refusal. */
const tooLong=(what:string,field:string,length:number,max:number,advice?:string)=>new NoteRefused(`${what} exceeds ${max} characters (${field}: ${length} characters, limit ${max})${advice?`; ${advice}`:''}`);
const NOTE_FIELDS=['kind','related_ids','evidence_refs','observation','assessment','next_action','next_reason','slot','text','status','scope','test','prediction','filter','supersedes','premises','invalidates'] as const;
const issuePath=(path:readonly (string|number)[])=>path.length?path.map((p,i)=>typeof p==='number'?`[${p}]`:`${i?'.':''}${p}`).join(''):'arguments';
const valueAt=(input:unknown,path:readonly (string|number)[])=>path.reduce<unknown>((v,k)=>v&&typeof v==='object'?(v as Record<string|number,unknown>)[k]:undefined,input);
const safeName=(name:string)=>name.replace(/[^\w.-]/g,'?').slice(0,40);
/**
 * Model-actionable summary of schema issues for recon.note: field path, actual length/count and the limit, so one corrected
 * call suffices. Only field names, sizes and fixed schema facts are echoed, never field content.
 */
export function describeNoteIssues(issues:readonly z.ZodIssue[],input:unknown):string {
  const parts=issues.slice(0,3).map(issue=>{
    const field=issuePath(issue.path),value=valueAt(input,issue.path);
    const size=typeof value==='string'?`${value.length} characters`:Array.isArray(value)?`${value.length} items`:undefined;
    switch(issue.code) {
      case 'too_big':return `${field} too long (${field}: ${size??'value'}, limit ${String(issue.maximum)})`;
      case 'too_small':return `${field} too short (${field}: ${size??'value'}, minimum ${String(issue.minimum)})`;
      case 'unrecognized_keys':return `unknown field(s) ${issue.keys.map(safeName).join(', ')}${issue.path.length?` in ${field}`:`; accepted fields: ${NOTE_FIELDS.join(', ')}`}`;
      case 'invalid_type':return `${field} must be ${issue.expected}, received ${issue.received}`;
      case 'invalid_enum_value':return `${field} must be one of ${issue.options.map(String).join('|')}`;
      default:return `${field} is invalid (${issue.code})`;
    }
  });
  return `recon.note arguments rejected: ${parts.join('; ')}${issues.length>3?` (+${issues.length-3} more)`:''}`;
}
const PREDICTION_SLOT='prediction is only accepted on hypotheses entries';
const FILTER_SLOT='filter is only accepted on facts, refuted entries and hypotheses with status refuted';
const INVALIDATES_SLOT='invalidates is only accepted on facts entries and hypotheses with status supported';
const INVALIDATES_EXEC_REQUIRED='invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
const REFUTATION_SCOPE_REQUIRED='refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
/** V19 B2a: a refutation states its own non-blank scope; supersedes never inherits the replaced entry's scope. */
function checkRefutationScope(scope:unknown):void {
  if(typeof scope!=='string'||!scope.trim())throw new NoteRefused(REFUTATION_SCOPE_REQUIRED);
}
/** Validates the workbook fields of a note; returns the slot, effective status and normalized premises, or null for a plain decision/handoff. */
export function checkWorkbookEntry(a:{kind:string;slot?:WorkbookSlot;text?:string;status?:string;scope?:string;test?:string;prediction?:string;filter?:string;supersedes?:number;premises?:unknown;invalidates?:unknown;evidence_refs?:string[]}):{slot:WorkbookSlot;status?:string;premises?:WorkbookPremise[];invalidates?:number[]}|null {
  if(a.slot===undefined) {
    if(a.text!==undefined||a.status!==undefined||a.scope!==undefined||a.supersedes!==undefined)throw new NoteRefused('text, status, scope and supersedes require slot');
    if(a.premises!==undefined)throw new NoteRefused('premises require slot refuted, or slot hypotheses with status refuted');
    if(a.test!==undefined)throw new NoteRefused('test is only accepted on hypotheses entries');
    if(a.prediction!==undefined)throw new NoteRefused(PREDICTION_SLOT);
    if(a.filter!==undefined)throw new NoteRefused(FILTER_SLOT);
    if(a.invalidates!==undefined)throw new NoteRefused(INVALIDATES_SLOT);
    return null;
  }
  if(a.kind!=='decision')throw new NoteRefused('a workbook entry must be a decision, not a handoff');
  if(!a.text?.trim())throw new NoteRefused('a workbook entry requires text');
  if(a.text.length>WORKBOOK_TEXT_MAX)throw tooLong('workbook text','text',a.text.length,WORKBOOK_TEXT_MAX,'split or shorten it');
  if(a.scope!==undefined) {
    if(typeof a.scope!=='string')throw new NoteRefused('scope must be a string');
    if(a.scope.length>WORKBOOK_SCOPE_MAX)throw tooLong('workbook scope','scope',a.scope.length,WORKBOOK_SCOPE_MAX);
  }
  if(a.test!==undefined) {
    if(a.slot!=='hypotheses')throw new NoteRefused('test is only accepted on hypotheses entries');
    if(typeof a.test!=='string'||!a.test.trim())throw new NoteRefused('test cannot be empty; omit it or state the discriminating observation');
    if(a.test.length>WORKBOOK_TEST_MAX)throw tooLong('workbook test','test',a.test.length,WORKBOOK_TEST_MAX);
  }
  if(a.prediction!==undefined) {
    if(a.slot!=='hypotheses')throw new NoteRefused(PREDICTION_SLOT);
    if(typeof a.prediction!=='string'||!a.prediction.trim())throw new NoteRefused('prediction cannot be empty; omit it or state what would be observed if the hypothesis held');
    if(a.prediction.length>WORKBOOK_PREDICTION_MAX)throw tooLong('workbook prediction','prediction',a.prediction.length,WORKBOOK_PREDICTION_MAX);
  }
  if(a.filter!==undefined) {
    if(a.slot!=='facts'&&a.slot!=='refuted'&&!(a.slot==='hypotheses'&&a.status==='refuted'))throw new NoteRefused(FILTER_SLOT);
    if(typeof a.filter!=='string'||!a.filter.trim())throw new NoteRefused('filter cannot be empty; omit it or state the scan predicate the entry was established under');
    if(a.filter.length>WORKBOOK_FILTER_MAX)throw tooLong('workbook filter','filter',a.filter.length,WORKBOOK_FILTER_MAX);
  }
  const rule=WORKBOOK_STATUS[a.slot];
  // Premises belong to refutations only: a refuted entry, or a hypothesis marked status refuted (a hypothesis refuted is the same claim
  // as a refuted entry). `facts` shares the no-status branch and must not carry them past an early return.
  const refutedHypothesis=a.slot==='hypotheses'&&a.status==='refuted';
  if(a.slot!=='refuted'&&!refutedHypothesis&&a.premises!==undefined)throw new NoteRefused('premises are only accepted on refuted entries and on hypotheses with status refuted');
  let status:string|undefined;
  if(!rule) {
    if(a.status!==undefined)throw new NoteRefused(`${a.slot} entries take no status; omit it`);
  } else {
    status=a.status??rule.default;
    if(status===undefined)throw new NoteRefused(`${a.slot} entries require status (${rule.values.join('|')})`);
    if(!rule.values.includes(status))throw new NoteRefused(`${a.slot} status must be one of ${rule.values.join('|')}`);
  }
  let invalidates:number[]|undefined;
  if(a.invalidates!==undefined) {
    if(!(a.slot==='facts'||(a.slot==='hypotheses'&&status==='supported')))throw new NoteRefused(INVALIDATES_SLOT);
    const parsed=validateInvalidatesField(a.invalidates,{supersedes:a.supersedes});
    if(parsed.error==='not_array')throw new NoteRefused('invalidates must be an array of 1 to 4 positive workbook entry ids');
    if(parsed.error==='empty')throw new NoteRefused('invalidates cannot be empty; omit it or list 1 to 4 refuted entry ids');
    if(parsed.error==='too_many')throw new NoteRefused(`invalidates accepts at most ${WORKBOOK_INVALIDATES_MAX} entry ids (invalidates: ${(a.invalidates as unknown[]).length} items, limit ${WORKBOOK_INVALIDATES_MAX})`);
    if(parsed.error==='bad_element')throw new NoteRefused('invalidates must contain positive safe integer entry ids');
    if(parsed.error==='duplicate')throw new NoteRefused('invalidates must not contain duplicate entry ids');
    if(parsed.error==='supersedes')throw new NoteRefused(`invalidates cannot target entry ${a.supersedes} which is already being superseded by this write`);
    invalidates=parsed.ids;
  }
  // Both refutation shapes share one gate: premises are checked first so a missing premise keeps its own refusal, then the scope is mandatory.
  const isRefutation=a.slot==='refuted'||(a.slot==='hypotheses'&&status==='refuted');
  if(!isRefutation)return {slot:a.slot,...(status===undefined?{}:{status}),...(invalidates!==undefined?{invalidates}:{})};
  const premises=checkPremises(a.premises,a.evidence_refs??[]);
  checkRefutationScope(a.scope);
  return {slot:a.slot,...(status===undefined?{}:{status}),premises};
}
/** Shape of the premises behind a refuted route; `tested` premises must cite at least one of the entry's own evidence refs. */
function checkPremises(value:unknown,evidenceRefs:string[]):WorkbookPremise[] {
  if(!Array.isArray(value)||value.length===0)throw new NoteRefused(`refuted entries and refuted hypotheses require premises: what the refutation rests on, each {statement, status: ${WORKBOOK_PREMISE_STATUS.join('|')}, refs}; a route refuted on reasoning alone states its assumption as status assumed`);
  if(value.length>WORKBOOK_PREMISES_MAX)throw new NoteRefused(`refuted entries and refuted hypotheses accept at most ${WORKBOOK_PREMISES_MAX} premises (premises: ${value.length} items, limit ${WORKBOOK_PREMISES_MAX}); merge or split the entry`);
  const known=new Set(evidenceRefs);
  return value.map((p:unknown,index:number)=>{
    if(!p||typeof p!=='object'||Array.isArray(p))throw new NoteRefused('each premise is an object {statement, status, refs}');
    const keys=Object.keys(p).sort().join(','),q=p as Record<string,unknown>;
    const refs=q.refs;
    if(keys!=='refs,statement,status')throw new NoteRefused('each premise has exactly the fields statement, status and refs');
    if(typeof q.statement!=='string'||!q.statement.trim())throw new NoteRefused('a premise requires a statement');
    if(q.statement.length>WORKBOOK_PREMISE_TEXT_MAX)throw tooLong('a premise statement',`premises[${index}].statement`,q.statement.length,WORKBOOK_PREMISE_TEXT_MAX);
    if(q.status!=='tested'&&q.status!=='assumed')throw new NoteRefused(`a premise status is one of ${WORKBOOK_PREMISE_STATUS.join('|')}`);
    if(refs===undefined||!Array.isArray(refs)||refs.some(r=>typeof r!=='string'))throw new NoteRefused('a premise carries refs as an array of the entry\'s evidence refs (empty for assumed)');
    if(q.status==='tested'&&refs.length===0)throw new NoteRefused('a tested premise cites at least one of the entry\'s evidence refs; otherwise its status is assumed');
    for(const r of refs as string[])if(!known.has(r))throw new NoteRefused('a premise ref must be one of the entry\'s own evidence_refs');
    return {statement:q.statement,status:q.status,refs:[...refs as string[]]};
  });
}
/** Canonical JSON with object keys sorted (arrays keep order) for key-order-independent replay comparison. */
function canonicalJson(value:unknown):string {
  if(Array.isArray(value))return `[${value.map(canonicalJson).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value as Record<string,unknown>).sort().map(k=>`${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value)??'null';
}
const bodyNames=(body:unknown):string[]=> {
  if(body&&typeof body==='object')return Object.keys(body);
  if(typeof body!=='string'||!body)return [];
  try{const parsed=JSON.parse(body);if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))return Object.keys(parsed);}catch{/* not JSON: form body */}
  return [...new URLSearchParams(body).keys()];
};
/** A decision or step row as the folds read it: id, order and the stored note, plus the columns some views look at. */
export type WorkbookRow={id:number;sequence:number;kind:string;role?:string|null;updated_at?:number;created_at?:number;tool?:string|null;result_json?:unknown;note_json?:{slot?:string;status?:string;text?:string;scope?:string;test?:string;prediction?:unknown;filter?:unknown;supersedes?:number;invalidates?:unknown;evidence_refs?:string[];related_ids?:number[];premises?:WorkbookPremise[];assessment?:unknown;next_action?:unknown;next_reason?:unknown;observation?:unknown}|null};
export type EpisodeSource={ref:string;role?:string;gaps?:string[];actor?:string|null;family?:string;sequence?:number|null;cls?:string;incomplete?:boolean;originalComplete?:boolean|null;content?:string|string[]|{kind:string;id?:number;sequence?:number;role?:string;tool?:string|null;status?:string|null;args_json?:{url?:unknown;method?:unknown;body?:unknown;body_base64?:unknown;body_path?:unknown;argv?:unknown;path?:unknown}|string|null;result_json?:{status?:unknown}|string|null;note_json?:{related_ids?:number[]}|null;args_meta?:{complete?:unknown}|null;result_meta?:{complete?:unknown}|null}};
/** Family key from saved, sanitized arguments only: tool plus target shape, never parameter values or task semantics. */
export function familyKey(row:{tool?:string|null;kind?:string;args_json?:Exclude<EpisodeSource['content'],string|string[]|undefined>['args_json']}|null|undefined):string {
  const tool=typeof row?.tool==='string'&&row.tool?row.tool:String(row?.kind??'other'),args=row?.args_json&&typeof row.args_json==='object'?row.args_json:{};
  if(tool==='http.request'&&typeof args.url==='string') {
    let path=args.url,query:string[]=[];
    try{const u=new URL(args.url);path=u.pathname;query=[...u.searchParams.keys()];}catch{path=args.url.split(/[?#]/)[0]!;}
    const body=args.body_base64!==undefined?['<base64>']:args.body_path!==undefined?['<file>']:bodyNames(args.body);
    return `${tool}:${String(args.method??'GET').toUpperCase()} ${path}?q=${sortedNames(query).join(',')}&b=${sortedNames(body).join(',')}`;
  }
  if(tool==='job.run'&&Array.isArray(args.argv)&&typeof args.argv[0]==='string')return `${tool}:${args.argv[0].split('/').at(-1)}`;
  if((tool.startsWith('workspace.')||tool.startsWith('artifact.'))&&typeof args.path==='string')return `${tool}:${args.path}`;
  return tool;
}

/** Mechanical source descriptor: family from saved sanitized arguments, outcome class from status/HTTP code, incompleteness from gaps and meta. */
export function describeSource(s:EpisodeSource,index:number) {
  const c=s.content&&typeof s.content==='object'&&!Array.isArray(s.content)?s.content:null,recon=!!c&&['tool','decision','handoff'].includes(c.kind);
  const ref=String(s.ref),http=c?.result_json&&typeof c.result_json==='object'&&typeof c.result_json.status==='number'?c.result_json.status:'-';
  return {
    actor:s.role?null:recon?String(c.role??'recon'):null,
    family:s.role?`execution:${s.role}`:ref.startsWith('artifact:')?'artifact':ref.startsWith('execution:')?'execution':recon?(c.kind==='tool'?familyKey(c):c.kind):'other',
    sequence:s.role||/^(?:artifact|execution):/.test(ref)?null:typeof c?.sequence==='number'?c.sequence:index+1,
    cls:recon&&c.kind==='tool'?`${c.status??'unknown'}/${http}`:(s.gaps??[]).length?'gap':'ok',
    incomplete:(s.gaps??[]).length>0||s.content===undefined||c?.result_meta?.complete===false||c?.args_meta?.complete===false||c?.status==='running',
  };
}
export interface NoteOptions {
  /** Host-authoritative check that an evidence_ref is backed by settled/published http or job execution output of this run and challenge. */
  isExecEvidence?: (ref: string) => boolean;
}
export interface ProcessScope { run: string; challenge: string; session: string; role?: string; execution?: string; message?: string; call?: string }
export interface PreparedPayload { raw: string; meta: { sha256: string; size: number; complete: boolean; transformation: 'redacted'|'none'; redactions?: string[]; original_size?: number; storage?: 'inline'|'artifact' } }
export interface StartOptions { complete?: boolean; prepared?: PreparedPayload }
export interface FinishOptions { priority?: number; complete?: boolean; prepared?: PreparedPayload }
export interface Episode { episode_id: string; version: number; run_id: string; challenge_id: string; outcome: 'solved'|'unsolved'|'unknown'; outcome_ref: unknown; end_reason: string;
  input: any; input_hash: string; model_input?: unknown; model_input_hash?: string; omitted_ranges?: Array<{family:string;reason:string;count:number;whole_family:boolean;start_sequence?:number;end_sequence?:number;refs?:string[];start_page?:number;end_page?:number}>; content: EpisodeContent|null; episode_status: string; lesson_status: string; lesson_ids: string[]; model?: string; usage: {availability:'reported'|'unavailable';input?:number;output?:number;reasoning?:number;reservedTokens?:number;lowerBound?:boolean}; error?: string; requests: any[]; created_at: number }
export interface WorkbookRelationHistory {
  supersededBy: Map<number, number>;
  invalidatedBy: Map<number, number[]>;
  invalidates: Map<number, number[]>;
  restoredBy: Map<number, { rowId: number; sequence: number; retiredId: number }>;
}
/**
 * V19 B2b: one folding of same-challenge workbook relations from complete ordered rows (raw DB rows with string note_json
 * or allRecords rows with object note_json). Superseded ids stay permanently dead, duplicate ids overwrite, and a refutation
 * whose last live source is superseded records the restoring row in restoredBy only when no replacement source remains.
 */
export function workbookRelationHistory(rows:readonly unknown[]):WorkbookRelationHistory {
  type Slotted={id:number;sequence:number;note:Record<string,unknown>;invalidates:number[]};
  const slotted:Slotted[]=[];
  for(const r of rows) {
    if(!r||typeof r!=='object'||(r as {kind?:unknown}).kind!=='decision')continue;
    const raw=(r as {note_json?:unknown}).note_json;
    let note:Record<string,unknown>|null=null;
    if(typeof raw==='string'){try{note=JSON.parse(raw);}catch{note=null;}}
    else if(raw&&typeof raw==='object'&&!Array.isArray(raw))note=raw as Record<string,unknown>;
    if(!note||typeof note.slot!=='string'||!(WORKBOOK_SLOTS as readonly string[]).includes(note.slot))continue;
    const id=Number((r as {id?:unknown}).id),sequence=Number((r as {sequence?:unknown}).sequence);
    if(!Number.isSafeInteger(id)||id<1||!Number.isFinite(sequence))continue;
    slotted.push({id,sequence,note,invalidates:parseStoredWorkbookInvalidates(note,id)??[]});
  }
  const ordered=[...slotted].sort((a,b)=>a.sequence-b.sequence||a.id-b.id);
  const supersededBy=new Map<number,number>(),restoredBy=new Map<number,{rowId:number;sequence:number;retiredId:number}>();
  const live=new Map<number,Slotted>(),invalidators=new Map<number,Map<number,number>>(),dead=new Set<number>();
  const before=(a:Slotted,b:Slotted)=>a.sequence<b.sequence||(a.sequence===b.sequence&&a.id<b.id);
  const removeLive=(id:number,affected:Map<number,number>)=>{
    const old=live.get(id);
    if(!old)return;
    live.delete(id);
    for(const targetId of old.invalidates) {
      const sources=invalidators.get(targetId);
      if(sources&&sources.has(old.id)){sources.delete(old.id);affected.set(targetId,old.id);}
    }
    invalidators.delete(id);
    restoredBy.delete(id);
  };
  for(const x of ordered) {
    const rawSupersedes=x.note.supersedes;
    const supersedes=typeof rawSupersedes==='number'&&Number.isSafeInteger(rawSupersedes)&&rawSupersedes>=1?rawSupersedes:undefined;
    const affected=new Map<number,number>();
    if(supersedes!==undefined) {
      if(!supersededBy.has(supersedes))supersededBy.set(supersedes,x.id);
      dead.add(supersedes);
      if(live.has(supersedes))removeLive(supersedes,affected);
    }
    const settle=()=>{
      for(const [targetId,retiredId] of affected) {
        if(!live.has(targetId))continue;
        if((invalidators.get(targetId)?.size??0)===0)restoredBy.set(targetId,{rowId:x.id,sequence:x.sequence,retiredId});
      }
    };
    if(dead.has(x.id)){settle();continue;}
    if(live.has(x.id))removeLive(x.id,affected);
    live.set(x.id,x);
    for(const targetId of x.invalidates) {
      const target=live.get(targetId);
      if(!target||!isWorkbookRefutation(target.note)||!before(target,x))continue;
      let sources=invalidators.get(targetId);
      if(!sources){sources=new Map();invalidators.set(targetId,sources);}
      sources.set(x.id,x.sequence);
    }
    settle();
  }
  const invalidatedBy=new Map<number,number[]>(),invalidates=new Map<number,number[]>();
  for(const [targetId,sources] of invalidators) {
    const target=live.get(targetId);
    if(!target||!isWorkbookRefutation(target.note)||sources.size===0)continue;
    const sourceIds=[...sources.keys()].sort((a,b)=>a-b);
    invalidatedBy.set(targetId,sourceIds);
    for(const sourceId of sourceIds) {
      const targets=invalidates.get(sourceId)??[];
      targets.push(targetId);invalidates.set(sourceId,targets);
    }
  }
  for(const [sourceId,targets] of invalidates)invalidates.set(sourceId,[...new Set(targets)].sort((a,b)=>a-b));
  return {supersededBy,invalidatedBy,invalidates,restoredBy};
}
export class ExperienceStore {
  readonly db: SQLiteDatabase;
  constructor(readonly path: string, private secrets: readonly string[] = []) {
    mkdirSync(dirname(path), { recursive:true, mode:0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if(version > 3) { this.db.close(); throw new Error('experience schema newer than supported'); }
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS recon_turns (
        id INTEGER PRIMARY KEY, step_id TEXT, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'recon',
        execution_ref TEXT, message_id TEXT, turn_no INTEGER, call_id TEXT, sequence INTEGER, kind TEXT NOT NULL,
        tool TEXT, visible_intent TEXT, args_json TEXT, args_meta_json TEXT, args_shape_json TEXT,
        status TEXT, result_json TEXT, result_meta_json TEXT, result_sha256 TEXT, result_size INTEGER,
        original_complete INTEGER, visible_observation TEXT, terminal_priority INTEGER NOT NULL DEFAULT 0, note_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
        UNIQUE(run_id,session_id,call_id,kind));
      CREATE INDEX IF NOT EXISTS recon_scope ON recon_turns(run_id,challenge_id,sequence,id);
      CREATE TABLE IF NOT EXISTS episodes (episode_id TEXT NOT NULL, version INTEGER NOT NULL, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL,
        input_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(episode_id,version), UNIQUE(run_id,challenge_id,input_hash));
      CREATE TABLE IF NOT EXISTS lessons (lesson_id TEXT NOT NULL, version INTEGER NOT NULL, episode_id TEXT NOT NULL, episode_version INTEGER NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(lesson_id,version), FOREIGN KEY(episode_id,episode_version) REFERENCES episodes(episode_id,version));
      COMMIT;`);
    if(version < 2) this.migrateReconV2();
    if(version < 3) this.migrateRoleV3();
  }
  close() { this.db.close(); }
  private migrateReconV2() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns=new Set((this.db.prepare('PRAGMA table_info(recon_turns)').all() as Array<{name:string}>).map(r=>r.name));
      const additions:Array<[string,string]>=[['step_id','TEXT'],['sequence','INTEGER'],['visible_intent','TEXT'],['args_meta_json','TEXT'],['args_shape_json','TEXT'],['result_meta_json','TEXT'],['result_sha256','TEXT'],['result_size','INTEGER'],['original_complete','INTEGER'],['visible_observation','TEXT'],['terminal_priority','INTEGER NOT NULL DEFAULT 0']];
      for(const [name,type] of additions)if(!columns.has(name))this.db.exec(`ALTER TABLE recon_turns ADD COLUMN ${name} ${type}`);
      this.db.exec('DROP INDEX IF EXISTS recon_scope; CREATE INDEX recon_scope ON recon_turns(run_id,challenge_id,sequence,id);');
      const rows=this.db.prepare('SELECT id,run_id,challenge_id FROM recon_turns ORDER BY run_id,challenge_id,id').all() as Array<{id:number;run_id:string;challenge_id:string}>;
      const sequences=new Map<string,number>();
      for(const row of rows) {
        const key=row.run_id+'\0'+row.challenge_id;
        const sequence=(sequences.get(key)??0)+1;sequences.set(key,sequence);
        this.db.prepare('UPDATE recon_turns SET step_id=COALESCE(step_id,?),sequence=COALESCE(sequence,?),original_complete=COALESCE(original_complete,0) WHERE id=?').run(randomUUID(),sequence,row.id);
      }
      this.db.exec('PRAGMA user_version=2; COMMIT;');
    } catch(error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }
  /** v3: rows written before role existed were all Recon's. */
  private migrateRoleV3() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns=new Set((this.db.prepare('PRAGMA table_info(recon_turns)').all() as Array<{name:string}>).map(r=>r.name));
      if(!columns.has('role'))this.db.exec("ALTER TABLE recon_turns ADD COLUMN role TEXT NOT NULL DEFAULT 'recon'");
      this.db.exec('PRAGMA user_version=3; COMMIT;');
    } catch(error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }
  addRedactions(values:string[]) {this.secrets=[...this.secrets,...values.filter(Boolean)];}
  clean(value: unknown): any {return this.cleanTracked(value).value;}
  private cleanTracked(value: unknown): {value:unknown;redactions:string[]} {
    const redactions:string[]=[],seen=new Set<string>();
    const mark=(path:string)=>{if(!seen.has(path)){seen.add(path);redactions.push(path);}};
    const child=(path:string,key:string)=>path?`${path}.${key}`:key;
    const walk=(v:unknown,path=''):unknown=> {
      if(/^(?:authorization|cookie|set-cookie|password|secret|api[-_]?key|.*token|candidate|rawReply|reasoning|thinking)$/i.test(path.split('.').at(-1)??'')) {mark(path);return '<redacted>';}
      if(typeof v==='string') {
        let s=v; for(const secret of this.secrets) if(secret)s=s.split(secret).join('<redacted>');
        s=s.replace(/(?:flag|ctf)\{[^}\r\n]*\}/gi,'<redacted-flag>')
          .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]+/gi,'<redacted-auth>')
          .replace(/((?:cookie|password|secret|api[_-]?key|access[_-]?token)\s*[=:]\s*)[^\s,;"']+/gi,'$1<redacted>');
        if(s!==v)mark(path||'$');
        return s;
      }
      if(Array.isArray(v))return v.map((x,i)=>walk(x,`${path}[${i}]`));
      if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).flatMap(([k,x])=>{
        if(k==='reasoning_content'){mark(child(path,k));return [];}
        return [[k,walk(x,child(path,k))]];
      }));
      return v;
    };
    const decoded=(v:unknown):unknown=> {
      if(Array.isArray(v))return v.map(decoded);
      if(v&&typeof v==='object') {
        const o:Record<string,unknown>={...v};
        if(o.encoding==='base64') {for(const k of ['data','content'])if(typeof o[k]==='string')o[k]=Buffer.from(o[k],'base64').toString('utf8');o.encoding='utf8';}
        return Object.fromEntries(Object.entries(o).map(([k,x])=>[k,decoded(x)]));
      }return v;
    };
    return {value:walk(decoded(value)),redactions};
  }
  private json(v:unknown) { return JSON.stringify(this.clean(v)); }
  preparePayload(v:unknown):PreparedPayload {
    const original=JSON.stringify(v)??'null',cleaned=this.cleanTracked(v),raw=JSON.stringify(cleaned.value)??'null';
    return {raw,meta:{sha256:createHash('sha256').update(raw).digest('hex'),size:Buffer.byteLength(raw),complete:true,transformation:cleaned.redactions.length?'redacted' as const:'none' as const,storage:'inline',...(cleaned.redactions.length?{redactions:cleaned.redactions,original_size:Buffer.byteLength(original)}:{})}};
  }
  transaction<T>(fn:()=>T):T { this.db.exec('BEGIN IMMEDIATE');try {const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;} }
  private turn(s:ProcessScope) {
    if(!s.message)return null;
    const previous=this.db.prepare('SELECT turn_no FROM recon_turns WHERE run_id=? AND session_id=? AND message_id=? AND turn_no IS NOT NULL LIMIT 1').get(s.run,s.session,s.message);
    return previous?Number(previous.turn_no):Number(this.db.prepare('SELECT COALESCE(MAX(turn_no),0)+1 AS n FROM recon_turns WHERE run_id=? AND session_id=?').get(s.run,s.session)!.n);
  }
  private sequence(s:ProcessScope) {return Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get(s.run,s.challenge)!.n);}
  start(s:ProcessScope,tool:string,args:unknown,options:StartOptions={}) {
    return this.transaction(()=> {
      const now=Date.now(),payload=options.prepared??this.preparePayload(args),complete=options.complete??true;
      const inserted=this.db.prepare(`INSERT OR IGNORE INTO recon_turns(step_id,run_id,challenge_id,session_id,role,execution_ref,message_id,turn_no,call_id,sequence,kind,tool,args_json,args_meta_json,status,original_complete,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'tool',?,?,?,'running',?,?,?)`).run(randomUUID(),s.run,s.challenge,s.session,s.role??'recon',s.execution??null,s.message??null,this.turn(s),s.call??null,this.sequence(s),tool,payload.raw,JSON.stringify({...payload.meta,complete}),complete?1:0,now,now);
      // A placeholder row (event arrived before the call, or args were unavailable) is incomplete; real args may upgrade it once, never the reverse.
      if(!inserted.changes&&complete&&s.call) {
        const existing=this.db.prepare("SELECT args_meta_json,result_meta_json FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'").get(s.run,s.session,s.call) as {args_meta_json?:string;result_meta_json?:string}|undefined;
        const argsMeta=this.parsedJson(existing?.args_meta_json),resultMeta=this.parsedJson(existing?.result_meta_json);
        if(existing&&argsMeta&&argsMeta.complete===false)
          this.db.prepare("UPDATE recon_turns SET args_json=?,args_meta_json=?,original_complete=?,updated_at=? WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'")
            .run(payload.raw,JSON.stringify({...payload.meta,complete:true}),!resultMeta||resultMeta.complete===true?1:0,now,s.run,s.session,s.call);
      }
      if(s.message)this.db.prepare('UPDATE recon_turns SET message_id=?,turn_no=? WHERE run_id=? AND session_id=? AND call_id=? AND message_id IS NULL').run(s.message,this.turn(s),s.run,s.session,s.call??null);
    });
  }
  finish(s:ProcessScope,status:string,result:unknown,options:FinishOptions={}) {
    this.transaction(()=>{
      const existing=this.db.prepare("SELECT terminal_priority,args_meta_json FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'").get(s.run,s.session,s.call??null) as {terminal_priority?:number;args_meta_json?:string}|undefined;
      if(!existing)return;
      const priority=options.priority??20;
      if(priority<=(existing.terminal_priority??0))return;
      const payload=options.prepared??this.preparePayload(result),complete=options.complete??true,argsComplete=this.parsedJson(existing.args_meta_json)?.complete!==false;
      this.db.prepare(`UPDATE recon_turns SET status=?,result_json=?,result_meta_json=?,result_sha256=?,result_size=?,original_complete=?,terminal_priority=?,updated_at=?,finished_at=?
        WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'`).run(status,payload.raw,JSON.stringify({...payload.meta,complete}),payload.meta.sha256,payload.meta.size,complete&&argsComplete?1:0,priority,Date.now(),status==='running'?null:Date.now(),s.run,s.session,s.call??null);
    });
  }
  note(s:ProcessScope,input:unknown,validEvidence:(r:string)=>boolean,options?:NoteOptions) {
    const parsed=z.object({kind:z.enum(['decision','handoff']).default('decision'),related_ids:z.array(z.number().int().positive()).max(40).default([]),evidence_refs:z.array(z.string().min(1).max(160)).max(32).default([]),observation:text.optional(),assessment:text.optional(),next_action:text.optional(),next_reason:text.optional(),
      slot:z.enum(WORKBOOK_SLOTS).optional(),text:text.optional(),status:z.string().max(40).optional(),scope:text.optional(),test:text.optional(),prediction:text.optional(),filter:text.optional(),supersedes:z.number().int().positive().optional(),
      premises:z.array(z.object({statement:z.string().max(4000),status:z.string().max(40),refs:z.array(z.string().max(4000))}).strict()).max(WORKBOOK_PREMISES_MAX).optional(),
      invalidates:z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).max(WORKBOOK_INVALIDATES_MAX).optional()}).strict().safeParse(input);
    if(!parsed.success)throw new NoteRefused(describeNoteIssues(parsed.error.issues,input));
    const args=parsed.data;
    const entry=checkWorkbookEntry(args);
    for(const id of args.related_ids)if(!this.db.prepare('SELECT id FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=?').get(id,s.run,s.challenge))throw new NoteRefused(`related_ids ${id} is not a record of this challenge`);
    if(args.evidence_refs.some(r=>!validEvidence(r)))throw new NoteRefused('evidence_refs must be complete refs returned by a publish call, settled http/job resource of this challenge, or episode:id@version / lesson:id@version; shortened or copied-looking refs are not accepted');
    if(entry?.invalidates?.length) {
      // Fail closed without a host classification capability: a direct store call cannot launder file-only or unbacked refs.
      if(typeof options?.isExecEvidence!=='function')throw new NoteRefused(INVALIDATES_EXEC_REQUIRED);
      if(args.evidence_refs.length===0||!args.evidence_refs.some(r=>options.isExecEvidence!(r)))throw new NoteRefused(INVALIDATES_EXEC_REQUIRED);
    }
    const call=typeof s.call==='string'&&s.call.trim()?s.call:undefined;
    if(entry?.invalidates?.length&&!call)throw new NoteRefused('invalidates writes require a non-empty call_id');
    const normalized:Record<string,unknown>=entry?{...args,status:entry.status,...(entry.premises?{premises:entry.premises}:{})}:{...args};
    if(entry?.invalidates)normalized.invalidates=entry.invalidates; else delete normalized.invalidates;
    const payloadJson=this.json(normalized);
    // Check-and-insert in one transaction: only a still-active entry can be superseded, so concurrent writers cannot fork it.
    return this.transaction(()=>{
      // A repeated call_id is either an idempotent replay of the same normalized note or a refused conflict; it never re-audits.
      if(call!==undefined) {
        const existingRows=this.db.prepare("SELECT id,step_id,sequence,turn_no,kind,note_json,challenge_id FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind IN ('decision','handoff') ORDER BY id").all(s.run,s.session,call) as Array<{id:number;step_id:string|null;sequence:number;turn_no:number|null;kind:string;note_json:string|null;challenge_id:string}>;
        if(existingRows.length) {
          // A call_id is bound to the challenge it first wrote to: cross-challenge reuse is a conflict, never a replay.
          if(existingRows.some(row=>String(row.challenge_id)!==s.challenge))throw new NoteRefused('recon.note call_id was already used in a different challenge');
          // Legacy rows may hold both a decision and a handoff for one call_id; replay selects the matching kind.
          const existing=existingRows.find(row=>row.kind===args.kind);
          if(existing) {
            if(canonicalJson(this.parsedJson(existing.note_json))===canonicalJson(JSON.parse(payloadJson)))
              return {id:Number(existing.id),step_id:existing.step_id,sequence:Number(existing.sequence),turn_no:existing.turn_no,replayed:true};
            if(entry?.invalidates?.includes(Number(existing.id)))throw new NoteRefused('invalidates cannot target itself');
            // Handoff call_id replay stays idempotent across argument shape changes (legacy freeze contract); workbook writes conflict.
            if(args.kind==='handoff')return {id:Number(existing.id),step_id:existing.step_id,sequence:Number(existing.sequence),turn_no:existing.turn_no,replayed:true};
          }
          throw new NoteRefused('recon.note call_id was already used with different arguments');
        }
      }
      if(entry&&args.supersedes!==undefined)this.checkSupersede(s,entry.slot,args.supersedes);
      if(entry?.invalidates?.length)this.checkInvalidatesTargets(s,entry.invalidates);
      // A refutation resting on an assumption must leave the assumption answerable: an open question on this challenge is required,
      // on this entry (related_ids) or already present. The host checks presence only, never whether the question matches the premise.
      if(entry?.premises?.some(p=>p.status==='assumed')&&!this.hasOpenQuestion(s,args.related_ids))throw new NoteRefused('a refuted entry or refuted hypothesis with an assumed premise requires an open question that would settle it: add slot=questions (status open), or name an existing one in related_ids; otherwise test the premise first and cite its evidence');
      const now=Date.now(),turn=this.turn(s);
      const inserted=this.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,execution_ref,message_id,turn_no,call_id,sequence,kind,note_json,status,original_complete,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'completed',1,?,?,?)`).run(randomUUID(),s.run,s.challenge,s.session,s.role??'recon',s.execution??null,s.message??null,turn,call??null,this.sequence(s),args.kind,payloadJson,now,now,now);
      return this.db.prepare('SELECT id,step_id,sequence,turn_no FROM recon_turns WHERE id=?').get(Number(inserted.lastInsertRowid));
    });
  }
  /** In-transaction target validation for `invalidates`: same run/challenge live refutation, never self, after checkSupersede and before INSERT. */
  private checkInvalidatesTargets(s:ProcessScope,targetIds:number[]) {
    if(typeof s.call==='string'&&s.call.trim()) {
      const own=this.db.prepare("SELECT id FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='decision'").get(s.run,s.session,s.call) as {id:number}|undefined;
      if(own&&targetIds.includes(Number(own.id)))throw new NoteRefused('invalidates cannot target itself');
    }
    for(const targetId of targetIds) {
      const target=this.db.prepare("SELECT id,role,note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(targetId,s.run,s.challenge) as {id:number;role:string;note_json?:string}|undefined;
      const note=target?this.parsedJson(target.note_json):null;
      if(!target||!note||typeof note.slot!=='string')throw new NoteRefused(`invalidates target ${targetId} is not a workbook entry of this challenge`);
      if(!isWorkbookRefutation(note))throw new NoteRefused(`invalidates target ${targetId} is not a refutation; only refuted entries and hypotheses with status refuted can be invalidated`);
      const active=this.activeEntryId(s.run,s.challenge,targetId);
      if(active!==targetId)throw new NoteRefused(`invalidates target ${targetId} is already superseded; active entry is ${active}`);
    }
  }
  /** Whether this challenge has an open question the writer can rely on: one named in `related`, or any still-active open question of the challenge. */
  private hasOpenQuestion(s:ProcessScope,related:number[]) {
    const noteOf=(id:number)=>this.parsedJson((this.db.prepare("SELECT note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(id,s.run,s.challenge) as {note_json:unknown}|undefined)?.note_json) as {slot?:string;status?:string;supersedes?:number}|undefined;
    // note_json is stored as JSON text: it must be parsed before its fields are read.
    const isOpen=(id:number)=>{const n=noteOf(id);return n?.slot==='questions'&&(n.status??'open')==='open';};
    // Design §4: a question closed (answered/dropped) or superseded does not count. Only the row itself is judged: a superseded row
    // fails even when its successor reopened the question; that successor is active and open, so the fallback scan still finds it.
    // Named ids and the fallback scan share one condition, so naming an old id never revives a question that has been closed.
    const decisions=this.db.prepare("SELECT id,note_json FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision'").all(s.run,s.challenge) as {id:number;note_json:unknown}[];
    const superseded=new Set(decisions.map(r=>noteOf(Number(r.id))?.supersedes).filter((v):v is number=>typeof v==='number'));
    const activeOpen=(id:number)=>!superseded.has(id)&&isOpen(id);
    return related.some(activeOpen)||decisions.map(r=>Number(r.id)).some(activeOpen);
  }
  /** Same run and challenge, a still-active workbook entry, the writer's own role (any of its sessions; Coordinator on questions and Domain Solver on Recon hypotheses cross roles), same slot except hypotheses/facts -> refuted. */
  private checkSupersede(s:ProcessScope,slot:WorkbookSlot,id:number) {
    const target=this.db.prepare("SELECT id,role,note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(id,s.run,s.challenge) as {id:number;role:string;note_json?:string}|undefined;
    const note=target?this.parsedJson(target.note_json):null;
    if(!target||!note||typeof note.slot!=='string')throw new NoteRefused('supersedes must name a workbook entry of this challenge');
    const active=this.activeEntryId(s.run,s.challenge,id);
    if(active!==id)throw new NoteRefused(`entry ${id} is already superseded; active entry is ${active}`);
    // Question ordering is the Coordinator's: it may supersede any role's question. The Domain Solver tests what Recon proposed,
    // so it may close a Recon hypothesis (new hypotheses status, or refuted); every other cross-role supersede is refused.
    const coordinatorQuestion=s.role==='coordinator'&&slot==='questions'&&note.slot==='questions';
    const solverReconHypothesis=(s.role??'recon')==='domain-solver'&&target.role==='recon'&&note.slot==='hypotheses'&&(slot==='hypotheses'||slot==='refuted');
    if(!coordinatorQuestion&&!solverReconHypothesis&&target.role!==(s.role??'recon'))throw new NoteRefused(`an entry can only be superseded by its own role; to contradict entry ${id}, write your own entry with related_ids [${id}]`);
    // A refuted entry may retire a hypothesis or a fact that turned out wrong (team-decision design §6.1); every other slot change is refused.
    if(note.slot!==slot&&!((note.slot==='hypotheses'||note.slot==='facts')&&slot==='refuted'))throw new NoteRefused(`cannot supersede a ${note.slot} entry with a ${slot} entry; only hypotheses and facts may be superseded by a refuted entry`);
  }
  /** Follows the supersede chain from an entry to the entry that is currently active. */
  private activeEntryId(run:string,challenge:string,id:number):number {
    let current=id;
    for(let i=0;i<10000;i++) {
      const next=this.db.prepare("SELECT id FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision' AND json_extract(note_json,'$.supersedes')=? ORDER BY id LIMIT 1").get(run,challenge,current) as {id:number}|undefined;
      if(!next)return current;current=Number(next.id);
    }
    throw new NoteRefused('supersede chain too long');
  }
  /**
   * Single folding of same-challenge workbook relations from the complete ordered row set: supersedes targets, live
   * refutation targets and each live source's effective invalidates targets (whole-field validated, target before
   * source only, target live refutation). Read-time projection only; never mutates stored rows.
   */
  private workbookRelationMaps(allRows:readonly ReconStoredRow[]) {
    const {supersededBy,invalidatedBy,invalidates}=workbookRelationHistory(allRows);
    return {supersededBy,invalidatedBy,invalidates};
  }
  records(run:string,challenge:string,args:unknown={}) {
    const a=RECON_SELECTOR_SCHEMA.parse(args);
    const allRows=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
    const relationMaps=this.workbookRelationMaps(allRows);
    const {basis,all}=selectReconRows(allRows,a);
    const index=basis.map(r=>this.indexRow(r));
    const fingerprint=this.indexFingerprint(index);
    const rows:ReconStoredRow[]=[];let size=0;
    for(const r of all) {
      const n=Buffer.byteLength(JSON.stringify(r));
      if(rows.length&&(size+n>24000||rows.length>=a.limit))break;
      rows.push(r);size+=n;
    }
    const lastRow=rows.at(-1) as ReconStoredRow,lastPosition=lastRow?basis.indexOf(lastRow):-1,hasMore=lastPosition>=0&&lastPosition<basis.length-1;
    const next_cursor=hasMore?`${lastRow.sequence}:${lastRow.id}`:null;
    const consumed=lastPosition+1;
    // Read-time annotation only: the stored row and the index fingerprint stay unchanged.
    const annotate=(r:ReconStoredRow)=>{const row=this.row(r),n=r.kind==='decision'?this.parsedJson(r.note_json):null;if(!(n&&typeof n.slot==='string'))return row;const id=Number(r.id),inv=relationMaps.invalidatedBy.get(id);return {...row,superseded_by:relationMaps.supersededBy.get(id)??null,...(inv?.length?{invalidated_by:[...inv]}:{})};};
    return {
      records:rows.map(annotate),index,next_cursor,done:!hasMore,fingerprint,
      coverage:{total:basis.length,returned:rows.length,remaining:Math.max(0,basis.length-consumed),complete:!hasMore,next_cursor,included_ids:rows.map(r=>Number(r.id))},
      in_flight_ids:basis.filter(r=>r.status==='running').map(r=>r.id),
    };
  }
  /** Full persisted trajectory index and fingerprint, independent of recon.read paging bounds. */
  trajectoryIndex(run:string,challenge:string):TrajectoryIndex {
    const rows=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
    const index=rows.map(r=>this.indexRow(r)) as ReconIndexRow[];
    const fingerprint=this.indexFingerprint(index);
    return {index,fingerprint,in_flight_ids:rows.filter(r=>r.status==='running').map(r=>Number(r.id))};
  }
  /** One stored row for investigationView recent steps, without loading or paging the whole trace. */
  recordById(run:string,challenge:string,id:number):Record<string,unknown>|undefined {
    const row=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? AND id=? LIMIT 1').get(run,challenge,id) as unknown as ReconStoredRow|undefined;
    return row?this.row(row) as Record<string,unknown>:undefined;
  }
  private cleanReconString(value:string):string {
    const cleaned:unknown=this.clean(value);
    return wellFormedString(typeof cleaned==='string'?cleaned:String(cleaned));
  }
  private cleanReconTextOrValue(value:unknown):unknown {
    return typeof value==='string'?this.cleanReconString(value):this.cleanReconValue(value);
  }
  private cleanReconHostIdentifier(value:unknown):string|null {
    if(value===null||value===undefined)return null;
    const text=typeof value==='string'?value:String(value);
    return isTrustedHostRef(text)?wellFormedString(text):this.cleanReconString(text);
  }
  private cleanReconHash(value:unknown):string|null {
    if(value===null||value===undefined)return null;
    const text=typeof value==='string'?value:String(value);
    return RECON_HASH_RE.test(text)?wellFormedString(text):this.cleanReconString(text);
  }
  private uniqueReconKey(base:string,used:Set<string>):string {
    let key=base,n=2;
    while(used.has(key))key=`${base}#${n++}`;
    used.add(key);
    return key;
  }
  private cleanReconValue(value:unknown):unknown {
    type CleanTask={value:unknown;set:(v:unknown)=>void};
    let result:unknown=undefined;
    const stack:CleanTask[]=[{value,set:v=>{result=v;}}];
    while(stack.length) {
      const task=stack.pop()!;
      const current=task.value;
      if(typeof current==='string'){task.set(this.cleanReconString(current));continue;}
      if(Array.isArray(current)) {
        const arr:unknown[]=new Array(current.length);
        task.set(arr);
        for(let i=0;i<current.length;i++){const idx=i;stack.push({value:current[i],set:v=>{arr[idx]=v;}});}
        continue;
      }
      if(current&&typeof current==='object') {
        const obj=current as Record<string,unknown>;
        const sourceEntries:[string,unknown][]=[];
        if(obj.encoding==='base64') {
          for(const [k,v] of Object.entries(obj)) {
            if((k==='data'||k==='content')&&typeof v==='string')sourceEntries.push([k,Buffer.from(v,'base64').toString('utf8')]);
            else if(k==='encoding')sourceEntries.push([k,'utf8']);
            else sourceEntries.push([k,v]);
          }
        } else for(const [k,v] of Object.entries(obj))sourceEntries.push([k,v]);
        const used=new Set<string>(),entries:[string,unknown][]=[],pending:{key:string;value:unknown}[]=[];
        for(const [k,v] of sourceEntries) {
          if(k==='reasoning_content')continue;
          const outKey=this.uniqueReconKey(this.cleanReconString(k),used);
          const lastKey=k.split('.').at(-1)??k;
          if(SENSITIVE_RECON_KEY.test(lastKey)){entries.push([outKey,'<redacted>']);}
          else {entries.push([outKey,undefined]);pending.push({key:outKey,value:v});}
        }
        const out=Object.fromEntries(entries);
        task.set(out);
        for(const item of pending)stack.push({value:item.value,set:v=>{out[item.key]=v;}});
        continue;
      }
      task.set(current);
    }
    return result;
  }
  private cleanReconMeta(value:unknown):unknown {
    if(value===null||value===undefined)return null;
    if(typeof value!=='object'||Array.isArray(value))return this.cleanReconValue(value);
    const entries:[string,unknown][]=[],used=new Set<string>();
    for(const [k,v] of Object.entries(value as Record<string,unknown>)) {
      if(k==='reasoning_content')continue;
      const outKey=this.uniqueReconKey(this.cleanReconString(k),used);
      if(SENSITIVE_RECON_KEY.test(k)) {entries.push([outKey,'<redacted>']);continue;}
      if(k==='sha256'&&typeof v==='string'&&RECON_HASH_RE.test(v)) {entries.push([outKey,wellFormedString(v)]);continue;}
      if((k==='size'||k==='original_size')&&(typeof v==='number'||v===null)) {entries.push([outKey,v]);continue;}
      if(k==='complete'&&(typeof v==='boolean'||v===null)) {entries.push([outKey,v]);continue;}
      if(k==='storage'&&(v===null||v==='inline'||v==='artifact')) {entries.push([outKey,v]);continue;}
      if(k==='transformation'&&(v===null||v==='redacted'||v==='none')) {entries.push([outKey,v]);continue;}
      if(k==='redactions'&&Array.isArray(v)) {entries.push([outKey,v.map(x=>typeof x==='string'?this.cleanReconString(x):this.cleanReconValue(x))]);continue;}
      entries.push([outKey,this.cleanReconValue(v)]);
    }
    return Object.fromEntries(entries);
  }
  private cleanReconPublication(value:unknown):unknown {
    if(!isTrustedPublicationObject(value))return this.cleanReconValue(value);
    const obj=value as Record<string,unknown>;
    const entries:[string,unknown][]=[],used=new Set<string>();
    const known:[string,unknown][]=[
      ['ref',wellFormedString(String(obj.ref))],['path',wellFormedString(String(obj.path))],['sha256',wellFormedString(String(obj.sha256))],
      ['size',obj.size],['start',obj.start],['end',obj.end],['originalBytes',obj.originalBytes],
      ['originalComplete',obj.originalComplete],['rangeComplete',true],['snapshotFixed',true],
    ];
    for(const [k,v] of known){used.add(k);entries.push([k,v]);}
    for(const [k,v] of Object.entries(obj)) {
      if(known.some(([name])=>name===k)||k==='reasoning_content')continue;
      const outKey=this.uniqueReconKey(this.cleanReconString(k),used);
      const lastKey=k.split('.').at(-1)??k;
      entries.push([outKey,SENSITIVE_RECON_KEY.test(lastKey)?'<redacted>':this.cleanReconValue(v)]);
    }
    return Object.fromEntries(entries);
  }
  private cleanReconNote(value:unknown):unknown {
    const cleaned=this.cleanReconValue(value);
    if(!value||typeof value!=='object'||Array.isArray(value))return cleaned;
    if(!cleaned||typeof cleaned!=='object'||Array.isArray(cleaned))return cleaned;
    const original=value as Record<string,unknown>,out=cleaned as Record<string,unknown>;
    const trustedEvidence=new Set<string>();
    if(Array.isArray(original.evidence_refs)) {
      out.evidence_refs=original.evidence_refs.map(v=>{
        if(typeof v==='string'&&isTrustedEvidenceRef(v)){trustedEvidence.add(v);return wellFormedString(v);}
        return this.cleanReconValue(v);
      });
    }
    // Premise refs are host-validated only when they belong to this workbook entry's trusted evidence_refs.
    if(typeof original.slot==='string'&&Array.isArray(original.premises)&&Array.isArray(out.premises)) {
      const origPremises=original.premises,outPremises=out.premises;
      for(let i=0;i<origPremises.length&&i<outPremises.length;i++) {
        const op=origPremises[i],np=outPremises[i];
        if(!op||typeof op!=='object'||Array.isArray(op)||!np||typeof np!=='object'||Array.isArray(np))continue;
        const refs=(op as Record<string,unknown>).refs;
        if(!Array.isArray(refs))continue;
        (np as Record<string,unknown>).refs=refs.map(v=>typeof v==='string'&&trustedEvidence.has(v)&&isTrustedEvidenceRef(v)?wellFormedString(v):this.cleanReconValue(v));
      }
    }
    return out;
  }
  private trustedPublicationRef(raw:ReconStoredRow,which:'args'|'result'):string|null {
    const payload=this.parsedJson(which==='args'?raw.args_json:raw.result_json);
    const meta=this.parsedJson(which==='args'?raw.args_meta_json:raw.result_meta_json);
    return isPublicationMeta(meta)&&isTrustedPublicationObject(payload)?wellFormedString(String(payload.ref)):null;
  }
  private presentReconIndexRow(row:ReconIndexRow,raw?:ReconStoredRow):ReconIndexRow {
    const role=typeof row.role==='string'?wellFormedString(row.role):String(row.role??'');
    const kind=typeof row.kind==='string'?wellFormedString(row.kind):String(row.kind??'');
    const session=typeof row.session_id==='string'?row.session_id:String(row.session_id??'');
    const fingerprint=typeof row.fingerprint==='string'?row.fingerprint:String(row.fingerprint??'');
    return {
      ...row,
      step_id:this.cleanReconHostIdentifier(row.step_id),
      role,kind,
      tool:row.tool===null||row.tool===undefined?null:this.cleanReconString(String(row.tool)),
      message_id:row.message_id===null||row.message_id===undefined?null:this.cleanReconString(String(row.message_id)),
      session_id:this.cleanReconString(session),
      execution_ref:this.cleanReconHostIdentifier(row.execution_ref),
      status:row.status===null||row.status===undefined?null:this.cleanReconString(String(row.status)),
      fingerprint:RECON_HASH_RE.test(fingerprint)?wellFormedString(fingerprint):this.cleanReconString(fingerprint),
      args_ref:raw?this.trustedPublicationRef(raw,'args'):null,
      args_shape:this.cleanReconValue(row.args_shape),
      result_ref:raw?this.trustedPublicationRef(raw,'result'):null,
      result_sha256:this.cleanReconHash(row.result_sha256),
    };
  }
  private presentReconRecord(r:ReconStoredRow,supersededBy:Map<number,number>,invalidatedBy?:Map<number,number[]>):Record<string,unknown> {
    const base=this.row(r) as Record<string,unknown>;
    const presented:Record<string,unknown>={...base};
    delete presented.args_meta_json;delete presented.result_meta_json;delete presented.args_shape_json;
    const noteObj=base.note_json&&typeof base.note_json==='object'&&!Array.isArray(base.note_json)?base.note_json as Record<string,unknown>:null;
    const isWorkbookDecision=r.kind==='decision'&&!!noteObj&&typeof noteObj.slot==='string';
    presented.run_id=wellFormedString(String(r.run_id??''));
    presented.challenge_id=wellFormedString(String(r.challenge_id??''));
    presented.id=Number(r.id);
    presented.step_id=this.cleanReconHostIdentifier(r.step_id);
    presented.sequence=Number(r.sequence);
    presented.role=typeof r.role==='string'?wellFormedString(r.role):r.role;
    presented.kind=wellFormedString(String(r.kind??''));
    presented.tool=r.tool===null||r.tool===undefined?null:this.cleanReconString(String(r.tool));
    presented.session_id=this.cleanReconString(String(r.session_id??''));
    presented.message_id=r.message_id===null||r.message_id===undefined?null:this.cleanReconString(String(r.message_id));
    presented.call_id=r.call_id===null||r.call_id===undefined?null:this.cleanReconString(String(r.call_id));
    presented.status=r.status===null||r.status===undefined?null:this.cleanReconString(String(r.status));
    presented.execution_ref=this.cleanReconHostIdentifier(r.execution_ref);
    presented.visible_intent=r.visible_intent===null||r.visible_intent===undefined?null:this.cleanReconTextOrValue(r.visible_intent);
    presented.visible_observation=r.visible_observation===null||r.visible_observation===undefined?null:this.cleanReconTextOrValue(r.visible_observation);
    presented.args_json=isPublicationMeta(base.args_meta)&&isTrustedPublicationObject(base.args_json)?this.cleanReconPublication(base.args_json):this.cleanReconValue(base.args_json);
    presented.result_json=isPublicationMeta(base.result_meta)&&isTrustedPublicationObject(base.result_json)?this.cleanReconPublication(base.result_json):this.cleanReconValue(base.result_json);
    presented.note_json=this.cleanReconNote(base.note_json);
    presented.args_shape=this.cleanReconValue(base.args_shape);
    presented.args_meta=this.cleanReconMeta(base.args_meta);
    presented.result_meta=this.cleanReconMeta(base.result_meta);
    presented.result_sha256=this.cleanReconHash(r.result_sha256);
    presented.original_complete=r.original_complete===1;
    presented.association=r.message_id?'native_assistant':'unknown';
    if(isWorkbookDecision) {
      presented.superseded_by=supersededBy.get(Number(r.id))??null;
      const inv=invalidatedBy?.get(Number(r.id));
      if(inv?.length)presented.invalidated_by=[...inv];
    }
    return presented;
  }
  private freezeReconProcessStorage(input:ProcessStorageState|undefined):ProcessStorageState {
    if(!input||input.state!=='paused')return {state:'available'};
    if(typeof input.callID!=='string')return {state:'paused',at:input.at};
    const raw:unknown=this.clean(input.callID);
    const cleaned=wellFormedString(typeof raw==='string'?raw:String(raw));
    return {state:'paused',at:input.at,callID:truncateStringToJsonUtf8Bytes(cleaned,RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES)};
  }
  /**
   * One immutable snapshot, deterministic page selection and export planning for recon.read.
   * `records()` keeps its historical default shape; this path applies the single presentation projection
   * (redaction before preview/measurement/export), enforces the 24,000 B tool ceiling and every export ref <= 1 MiB.
   * Cursor continuation of `after_id` changes the query basis (total/fingerprint), and in a non-monotonic seeded DB
   * only the normal store write/migration invariant (id and sequence in the same order) makes cursor continuation complete.
   */
  planReconRead(run:string,challenge:string,args:unknown={},options:PlanReconReadOptions={}):PlannedReconRead {
    const maxBytes=options.maxBytes??RECON_READ_MAX_BYTES;
    if(!Number.isSafeInteger(maxBytes)||maxBytes<RECON_READ_MIN_BYTES||maxBytes>RECON_READ_MAX_BYTES)throw new Error('invalid recon.read maxBytes');
    const maxExportBytes=options.maxExportBytes??RECON_EXPORT_MAX_BYTES;
    if(!Number.isSafeInteger(maxExportBytes)||maxExportBytes<=0||maxExportBytes>RECON_EXPORT_MAX_BYTES)throw new Error('invalid recon.read maxExportBytes');
    const selector=RECON_SELECTOR_SCHEMA.parse(args);
    const processStorage=this.freezeReconProcessStorage(options.processStorage);
    const rows=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
    const relationMaps=this.workbookRelationMaps(rows);
    const {basis,all}=selectReconRows(rows,selector);
    const fullRawIndex=basis.map(r=>this.indexRow(r)) as ReconIndexRow[];
    const fingerprint=this.indexFingerprint(fullRawIndex);
    const fullPresentIndex=fullRawIndex.map((row,i)=>this.presentReconIndexRow(row,basis[i]));
    const presentIndexById=new Map<number,ReconIndexRow>();
    for(let i=0;i<basis.length;i++)presentIndexById.set(Number(basis[i]!.id),fullPresentIndex[i]!);
    const allInFlightIds=basis.filter(r=>r.status==='running').map(r=>Number(r.id));
    const idsMode=selector.ids!==undefined;
    const limit=selector.limit;
    const presentedById=new Map<number,Record<string,unknown>>();
    const presentFor=(r:ReconStoredRow):Record<string,unknown>=>{
      const id=Number(r.id);let p=presentedById.get(id);
      if(!p){p=this.presentReconRecord(r,relationMaps.supersededBy,relationMaps.invalidatedBy);presentedById.set(id,p);}
      return p;
    };
    const includedIdsOf=(selected:ReconStoredRow[])=>selected.map(r=>Number(r.id));
    const buildCoverage=(selected:ReconStoredRow[],indexShown:ReconIndexRow[],inFlightShown:number[],truncatedIds:number[]|undefined):ReconReadCoverage=>{
      const returned=selected.length,hasMore=returned<all.length;
      const remainingIds=idsMode&&hasMore?basis.slice(returned).map(r=>Number(r.id)):undefined;
      const remaining=idsMode?remainingIds?.length??0:all.length-returned;
      const last=selected.at(-1);
      const next_cursor=hasMore&&!idsMode&&last?`${last.sequence}:${last.id}`:null;
      const coverage:ReconReadCoverage={total:basis.length,returned,remaining,complete:!hasMore,next_cursor,included_ids:includedIdsOf(selected)};
      if(indexShown.length<fullPresentIndex.length) {
        coverage.index_truncated=true;coverage.index_total=fullPresentIndex.length;coverage.index_returned=indexShown.length;coverage.index_omitted=fullPresentIndex.length-indexShown.length;
      }
      if(inFlightShown.length<allInFlightIds.length) {
        coverage.in_flight_total=allInFlightIds.length;coverage.in_flight_omitted=allInFlightIds.length-inFlightShown.length;
      }
      if(truncatedIds&&truncatedIds.length)coverage.truncated_record_ids=truncatedIds;
      return coverage;
    };
    const buildPage=(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],inFlightShown:number[],truncatedIds?:number[]):ReconReadPageBody=>{
      const coverage=buildCoverage(selected,indexShown,inFlightShown,truncatedIds);
      const hasMore=selected.length<all.length,last=selected.at(-1);
      const next_cursor=hasMore&&!idsMode&&last?`${last.sequence}:${last.id}`:null;
      const remainingIds=idsMode&&hasMore?basis.slice(selected.length).map(r=>Number(r.id)):undefined;
      return {
        records:pageRecords,index:indexShown,next_cursor,done:!hasMore,fingerprint,coverage,in_flight_ids:inFlightShown,process_storage:processStorage,
        ...(remainingIds?{remaining_ids:remainingIds}:{}),
      };
    };
    const candidateBytes=(page:ReconReadPageBody)=>{
      try{return jsonUtf8Bytes({...page,export:WORST_CASE_CHUNKED_EXPORT});}
      catch{return Number.POSITIVE_INFINITY;}
    };
    const fitInFlight=(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],truncatedIds?:number[]):ReconFittedPage|null=>{
      const fullPage=buildPage(selected,pageRecords,indexShown,allInFlightIds,truncatedIds);
      if(candidateBytes(fullPage)<=maxBytes)return {inFlight:allInFlightIds,page:fullPage};
      const total=allInFlightIds.length;
      if(total===0)return null;
      const maxPrefix=Math.min(total-1,RECON_IN_FLIGHT_CAP);
      const buildPrefix=(k:number)=>buildPage(selected,pageRecords,indexShown,allInFlightIds.slice(0,k),truncatedIds);
      const zero=buildPrefix(0);
      if(candidateBytes(zero)>maxBytes)return null;
      let bestK=0,bestPage=zero;
      let lo=0,hi=maxPrefix;
      while(lo<hi) {
        const mid=Math.ceil((lo+hi)/2);
        const page=buildPrefix(mid);
        if(candidateBytes(page)<=maxBytes){bestK=mid;bestPage=page;lo=mid;}else hi=mid-1;
      }
      return {inFlight:allInFlightIds.slice(0,bestK),page:bestPage};
    };
    const buildExport=(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],inFlightShown:number[],coverage:ReconReadCoverage,nextCursor:string|null,done:boolean,remainingIds:number[]|undefined):{bytes:Buffer;sha256:string}=>{
      const exportIndex=selected.map(r=>presentIndexById.get(Number(r.id))!);
      const doc:Record<string,unknown>={
        schema:'recon-read-export-v1',records:fullRecords,index:exportIndex,next_cursor:nextCursor,done,fingerprint,coverage,
        in_flight_ids:inFlightShown,process_storage:processStorage,
        ...(remainingIds?{remaining_ids:remainingIds}:{}),
        ...(coverage.in_flight_total!==undefined?{in_flight_total:coverage.in_flight_total,in_flight_omitted:coverage.in_flight_omitted}:{}),
      };
      const serialized=JSON.stringify(doc);
      const bytes=Buffer.from(RECON_EXPORT_HEADER+serialized+RECON_EXPORT_FOOTER,'utf8');
      return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
    };
    // Mathematical capacity check only: it says whether a manifest of this part count fits maxExportBytes;
    // it makes no claim that arbitrarily large rows are serializable within Node's MAX_STRING_LENGTH.
    const chunkedManifestUpperBound=(partCount:number,includedIds:number[],exportSize:number):number=>{
      const partPlaceholder:PublicPublication={
        ref:'f'.repeat(36),path:`published/${'f'.repeat(36)}.bin`,sha256:'f'.repeat(64),size:maxExportBytes,start:exportSize,end:exportSize,
        originalBytes:exportSize,originalComplete:false,rangeComplete:true,snapshotFixed:true,
      };
      const base=jsonUtf8Bytes({schema:'recon-export-index-v1',encoding:'utf8-markdown-json',included_ids:includedIds,size:exportSize,sha256:'f'.repeat(64),parts:[] as PublicPublication[]});
      const partBytes=jsonUtf8Bytes(partPlaceholder);
      return base+partCount*(partBytes+1)-1;
    };
    const classifyExport=(bytes:Buffer,includedIds:number[]):{mode:'single'|'chunked'|'unavailable';originalBytes:number;chunkBytes?:number}=>{
      const originalBytes=bytes.length;
      if(bytes.length<=maxExportBytes)return {mode:'single',originalBytes};
      const chunkBytes=Math.min(RECON_EXPORT_CHUNK_BYTES,maxExportBytes);
      if(chunkBytes<=0)return {mode:'unavailable',originalBytes};
      const partCount=Math.ceil(bytes.length/chunkBytes);
      if(chunkedManifestUpperBound(partCount,includedIds,bytes.length)<=maxExportBytes)return {mode:'chunked',originalBytes,chunkBytes};
      return {mode:'unavailable',originalBytes};
    };
    const finishEvaluation=(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],fitted:ReconFittedPage):ReconSelectionEvaluation|null=>{
      const includedIds=includedIdsOf(selected);
      let built:{bytes:Buffer;sha256:string}|null=null;
      try{built=buildExport(selected,fullRecords,fitted.inFlight,fitted.page.coverage,fitted.page.next_cursor,fitted.page.done,fitted.page.remaining_ids);}catch{built=null;}
      if(!built)return {pageWithoutExport:fitted.page,exportMode:'unavailable',exportBytes:Buffer.alloc(0),exportSha256:'',includedIds,exportOriginalBytes:null};
      if(selected.length>=2&&built.bytes.length>maxExportBytes)return null;
      const classified=classifyExport(built.bytes,includedIds);
      return {pageWithoutExport:fitted.page,exportMode:classified.mode,exportBytes:built.bytes,exportSha256:built.sha256,includedIds,exportOriginalBytes:classified.originalBytes,
        ...(classified.chunkBytes!==undefined?{exportChunkBytes:classified.chunkBytes}:{})};
    };
    const evaluateUntruncated=(indexMode:'full'|'page'|'empty',selected:ReconStoredRow[],fixedInFlight?:number[]):ReconSelectionEvaluation|null=>{
      const pageRecords=selected.map(presentFor);
      const indexShown=indexMode==='full'?fullPresentIndex:indexMode==='page'?selected.map(r=>presentIndexById.get(Number(r.id))!):[];
      let fitted:ReconFittedPage|null;
      if(fixedInFlight) {
        const page=buildPage(selected,pageRecords,indexShown,fixedInFlight);
        fitted=candidateBytes(page)<=maxBytes?{inFlight:fixedInFlight,page}:null;
      } else fitted=fitInFlight(selected,pageRecords,indexShown);
      if(!fitted)return null;
      return finishEvaluation(selected,pageRecords,fitted);
    };
    const greedy=(indexMode:'full'|'page'|'empty',fixInFlightAfterFirst=false):ReconSelectionEvaluation|null=>{
      if(all.length===0)return null;
      let best=evaluateUntruncated(indexMode,[all[0]!]);
      if(!best)return null;
      // Phase 1 keeps the first candidate's in-flight set fixed: adding a record must not shrink it to fit.
      const fixedInFlight=fixInFlightAfterFirst?best.pageWithoutExport.in_flight_ids:undefined;
      const maxCount=Math.min(all.length,limit);
      for(let count=2;count<=maxCount;count++) {
        const candidate=evaluateUntruncated(indexMode,all.slice(0,count),fixedInFlight);
        if(!candidate)break;
        best=candidate;
      }
      return best;
    };
    const toPlanned=(evaluation:ReconSelectionEvaluation):PlannedReconRead=>({
      pageWithoutExport:evaluation.pageWithoutExport,exportMode:evaluation.exportMode,exportBytes:evaluation.exportBytes,exportSha256:evaluation.exportSha256,
      includedIds:evaluation.includedIds,exportOriginalBytes:evaluation.exportOriginalBytes,
      ...(evaluation.exportChunkBytes!==undefined?{exportChunkBytes:evaluation.exportChunkBytes}:{}),
    });
    if(all.length===0) {
      const fullFit=fitInFlight([],[],fullPresentIndex);
      if(fullFit){const done=finishEvaluation([],[],fullFit);if(done)return toPlanned(done);}
      const emptyFit=fitInFlight([],[],[]);
      if(emptyFit){const done=finishEvaluation([],[],emptyFit);if(done)return toPlanned(done);}
      throw new Error('recon.read empty page exceeds byte bound');
    }
    const phase1=greedy('full',true);if(phase1)return toPlanned(phase1);
    const phase2=greedy('page');if(phase2)return toPlanned(phase2);
    const phase3=greedy('empty');if(phase3)return toPlanned(phase3);
    const phase4=this.evaluateReconPhase4(all[0]!,presentFor,fitInFlight,finishEvaluation,maxBytes);
    if(!phase4)throw new Error('recon.read page exceeds byte bound');
    return toPlanned(phase4);
  }
  private evaluateReconPhase4(
    firstRow:ReconStoredRow,
    presentFor:(r:ReconStoredRow)=>Record<string,unknown>,
    fitInFlight:(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],truncatedIds?:number[])=>ReconFittedPage|null,
    finishEvaluation:(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],fitted:ReconFittedPage)=>ReconSelectionEvaluation|null,
    maxBytes:number,
  ):ReconSelectionEvaluation|null {
    const fullRecord=presentFor(firstRow);
    const selected=[firstRow];
    const truncatedRecordIds=[Number(firstRow.id)];
    const emptyIndex:ReconIndexRow[]=[];
    const scalar:Record<string,unknown>={};
    const scalarTruncated=new Set<string>();
    const addScalar=(name:string,cap?:number)=>{
      if(!(name in fullRecord))return;
      const value=fullRecord[name];
      if(cap!==undefined&&typeof value==='string') {
        const cut=truncateStringToJsonUtf8Bytes(value,cap);
        if(cut!==value)scalarTruncated.add(name);
        scalar[name]=cut;
      } else if(typeof value==='string') {
        const wf=wellFormedString(value);
        if(wf!==value)scalarTruncated.add(name);
        scalar[name]=wf;
      } else scalar[name]=value;
    };
    addScalar('step_id',130);addScalar('role',66);addScalar('session_id',130);addScalar('execution_ref',130);addScalar('message_id',130);
    addScalar('turn_no');addScalar('call_id',130);addScalar('tool',130);addScalar('result_sha256',130);addScalar('result_size');
    addScalar('original_complete');addScalar('association');addScalar('created_at');addScalar('updated_at');addScalar('finished_at');addScalar('superseded_by');
    const rawKind=typeof fullRecord.kind==='string'?fullRecord.kind:String(fullRecord.kind??'');
    const kindOut=['tool','decision','handoff'].includes(rawKind)?rawKind:truncateStringToJsonUtf8Bytes(rawKind,32);
    const kindTruncated=kindOut!==rawKind;
    const rawStatus=fullRecord.status===null||fullRecord.status===undefined?null:typeof fullRecord.status==='string'?fullRecord.status:String(fullRecord.status);
    const statusOut=typeof rawStatus==='string'?truncateStringToJsonUtf8Bytes(rawStatus,32):null;
    const statusTruncated=rawStatus!==statusOut;
    const coreBase={id:Number(fullRecord.id),sequence:Number(fullRecord.sequence),kind:kindOut,status:statusOut,record_truncated:true as const};
    const baseTruncated=new Set<string>([...scalarTruncated,...(kindTruncated?['kind']:[]),...(statusTruncated?['status']:[])]);
    const meta:Record<string,unknown>={};
    const metaTruncated=new Set<string>();
    const summarizeMeta=(name:'args_meta'|'result_meta',value:unknown):unknown=>{
      if(value===null||value===undefined)return null;
      if(this.safeJsonUtf8Bytes(value)<=512)return value;
      metaTruncated.add(name);
      const src=value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
      const summary:Record<string,unknown>={};
      for(const key of ['sha256','size','complete','storage','transformation'] as const) {
        if(!(key in src))continue;
        const field=src[key];
        if(typeof field==='string')summary[key]=truncateStringToJsonUtf8Bytes(field,130);
        else summary[key]=field;
      }
      if(Array.isArray(src.redactions))summary.redactions_count=src.redactions.length;
      return summary;
    };
    const invalidatedByValue=fullRecord.invalidated_by;
    if(invalidatedByValue!==undefined) {
      if(this.safeJsonUtf8Bytes(invalidatedByValue)<=512)meta.invalidated_by=invalidatedByValue;
      else {meta.invalidated_by={truncated:true,count:Array.isArray(invalidatedByValue)?invalidatedByValue.length:0};metaTruncated.add('invalidated_by');}
    }
    for(const name of ['args_meta','result_meta'] as const) {
      const value=fullRecord[name];
      if(value===null||value===undefined){meta[name]=null;continue;}
      if(this.safeJsonUtf8Bytes(value)<=512)meta[name]=value;
      else meta[name]=summarizeMeta(name,value);
    }
    const shapeValue=fullRecord.args_shape;
    if(shapeValue===null||shapeValue===undefined)meta.args_shape=null;
    else if(this.safeJsonUtf8Bytes(shapeValue)<=512)meta.args_shape=shapeValue;
    else {meta.args_shape=null;metaTruncated.add('args_shape');}
    type ReconPayloadInfo={name:typeof RECON_PAYLOAD_FIELDS[number];value:unknown;rawSerialized:string;originalBytes:number|null;jsonBytes:number};
    const payloadInfos:ReconPayloadInfo[]=RECON_PAYLOAD_FIELDS.flatMap((name):ReconPayloadInfo[]=>{
      const value=fullRecord[name];
      if(value===null||value===undefined)return [];
      try {
        const rawSerialized=typeof value==='string'?value:JSON.stringify(value)??'null';
        return [{name,value,rawSerialized,originalBytes:Buffer.byteLength(rawSerialized,'utf8'),jsonBytes:this.safeJsonUtf8Bytes(value)}];
      } catch {
        return [{name,value,rawSerialized:'',originalBytes:null,jsonBytes:Number.MAX_SAFE_INTEGER}];
      }
    }).sort((a,b)=>a.jsonBytes-b.jsonBytes||RECON_PAYLOAD_FIELDS.indexOf(a.name)-RECON_PAYLOAD_FIELDS.indexOf(b.name));
    const truncatedOrder:readonly string[]=RECON_TRUNCATED_FIELD_ORDER;
    const buildTruncatedFields=(extra:Iterable<string>)=>[...new Set<string>(extra)].filter(name=>truncatedOrder.includes(name)).sort((a,b)=>truncatedOrder.indexOf(a)-truncatedOrder.indexOf(b));
    const presentMetaNames=new Set(RECON_META_FIELDS.filter(name=>fullRecord[name]!==null&&fullRecord[name]!==undefined));
    const presentPayloadNames=new Set(payloadInfos.map(i=>i.name));
    const presentScalarNames=new Set(RECON_SCALAR_FIELDS.filter(name=>name in fullRecord&&fullRecord[name]!==null&&fullRecord[name]!==undefined));
    const makeSummaryRecord=(body:Record<string,unknown>,truncated:Iterable<string>)=>({...coreBase,...body,truncated_fields:buildTruncatedFields(truncated)});
    const tryFitSummary=(summary:Record<string,unknown>):ReconFittedPage|null=>fitInFlight(selected,[summary],emptyIndex,truncatedRecordIds);
    const evaluatePayloadTier=(tier:'4A'|'4B'):ReconSelectionEvaluation|null=>{
      const shellOf=(info:typeof payloadInfos[number])=>tier==='4A'?{truncated:true,original_bytes:info.originalBytes,preview:''}:{truncated:true,original_bytes:info.originalBytes};
      const buildPayloadRecord=(kept:Set<string>,previews?:Map<string,string>)=>{
        const body:Record<string,unknown>={...scalar,...meta};
        for(const name of RECON_PAYLOAD_FIELDS) {
          const value=fullRecord[name];
          if(value===null||value===undefined){body[name]=null;continue;}
          const info=payloadInfos.find(i=>i.name===name)!;
          if(kept.has(name))body[name]=value;
          else if(previews&&previews.has(name))body[name]={truncated:true,original_bytes:info.originalBytes,preview:previews.get(name)!};
          else body[name]=shellOf(info);
        }
        const truncated=new Set<string>([...baseTruncated,...metaTruncated]);
        for(const info of payloadInfos)if(!kept.has(info.name))truncated.add(info.name);
        return makeSummaryRecord(body,truncated);
      };
      const initial=buildPayloadRecord(new Set());
      let fitted=tryFitSummary(initial);
      if(!fitted)return null;
      const kept=new Set<string>();
      for(const info of payloadInfos) {
        const trial=new Set(kept);trial.add(info.name);
        const trialFitted=tryFitSummary(buildPayloadRecord(trial));
        if(!trialFitted)break;
        kept.add(info.name);fitted=trialFitted;
      }
      if(tier==='4B') {
        return finishEvaluation(selected,[fullRecord],fitted);
      }
      const emptyRecord=buildPayloadRecord(kept);
      const emptyPage=fitInFlight(selected,[emptyRecord],emptyIndex,truncatedRecordIds)??fitted;
      const remaining=Math.max(0,maxBytes-this.safeJsonUtf8Bytes({...emptyPage.page,export:WORST_CASE_CHUNKED_EXPORT}));
      const truncatedInfos=payloadInfos.filter(i=>!kept.has(i.name));
      const perFieldBudget=truncatedInfos.length?Math.floor(remaining/truncatedInfos.length):0;
      const previews=new Map<string,string>();
      for(const info of truncatedInfos)previews.set(info.name,truncateStringToJsonUtf8Bytes(info.rawSerialized,Math.min(RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES,perFieldBudget+2)));
      const record=buildPayloadRecord(kept,previews);
      const withPreviews=fitInFlight(selected,[record],emptyIndex,truncatedRecordIds);
      if(!withPreviews) {
        const fallback=buildPayloadRecord(kept);
        const fallbackFit=fitInFlight(selected,[fallback],emptyIndex,truncatedRecordIds);
        return fallbackFit?finishEvaluation(selected,[fullRecord],fallbackFit):null;
      }
      return finishEvaluation(selected,[fullRecord],withPreviews);
    };
    const tier4A=evaluatePayloadTier('4A');if(tier4A)return tier4A;
    const tier4B=evaluatePayloadTier('4B');if(tier4B)return tier4B;
    const omitted4C=new Set<string>([...baseTruncated,...presentMetaNames,...presentPayloadNames]);
    const summary4C=makeSummaryRecord({...scalar},omitted4C);
    const fitted4C=tryFitSummary(summary4C);
    if(fitted4C)return finishEvaluation(selected,[fullRecord],fitted4C);
    const omitted4D=new Set<string>([...omitted4C,...presentScalarNames]);
    const summary4D=makeSummaryRecord({},omitted4D);
    const fitted4D=tryFitSummary(summary4D);
    if(fitted4D)return finishEvaluation(selected,[fullRecord],fitted4D);
    const fallbackPage=fitInFlight(selected,[summary4D],emptyIndex,truncatedRecordIds)??null;
    if(!fallbackPage)throw new Error('recon.read Tier 4D exceeds byte bound');
    return finishEvaluation(selected,[fullRecord],fallbackPage);
  }
  private safeJsonUtf8Bytes(value:unknown):number {
    try{return jsonUtf8Bytes(value);}catch{return Number.POSITIVE_INFINITY;}
  }
  private indexFingerprint(index:ReconIndexRow[]):string {
    // Incremental serialization matches JSON.stringify(index) byte-for-byte without allocating one huge array string.
    const hash=createHash('sha256');hash.update('[');
    for(let i=0;i<index.length;i++) {
      if(i)hash.update(',');
      let text:string;
      try{text=JSON.stringify(index[i])??'null';}catch{
        const safe:Record<string,unknown>={};
        for(const [k,v] of Object.entries(index[i]!)) {
          safe[k]=k==='args_shape'?null:typeof v==='string'?truncateStringToJsonUtf8Bytes(v,4096):v;
        }
        try{text=JSON.stringify(safe)??'null';}catch{text='null';}
      }
      hash.update(text);
    }
    hash.update(']');
    return hash.digest('hex');
  }
  private parsedJson(value:unknown) {if(typeof value!=='string'||!value)return null;try{return JSON.parse(value);}catch{return null;}}
  private publicationRef(value:unknown) {const parsed=this.parsedJson(value);return parsed&&typeof parsed==='object'&&typeof (parsed as {ref?:unknown}).ref==='string'?(parsed as {ref:string}).ref:null;}
  private indexRow(r:ReconStoredRow) {
    const argsMeta=this.parsedJson(r.args_meta_json),resultMeta=this.parsedJson(r.result_meta_json);
    const fingerprint=typeof argsMeta?.sha256==='string'?argsMeta.sha256:createHash('sha256').update(String(r.args_json??r.note_json??r.tool??'')).digest('hex');
    return {
      id:Number(r.id),step_id:r.step_id,sequence:Number(r.sequence),cursor:`${r.sequence}:${r.id}`,role:r.role??'recon',
      turn_no:r.turn_no,message_id:r.message_id,session_id:r.session_id,execution_ref:r.execution_ref,
      kind:r.kind,tool:r.tool,status:r.status,fingerprint,
      args_ref:this.publicationRef(r.args_json),args_shape:this.parsedJson(r.args_shape_json),
      result_ref:this.publicationRef(r.result_json),result_sha256:r.result_sha256??null,result_size:r.result_size??null,
      result_complete:!!resultMeta&&resultMeta.complete===true,original_complete:r.original_complete===1,
    };
  }
  private row(r:any) {return {...r,args_json:r.args_json?JSON.parse(String(r.args_json)):null,args_meta:r.args_meta_json?JSON.parse(String(r.args_meta_json)):null,args_shape:r.args_shape_json?JSON.parse(String(r.args_shape_json)):null,result_json:r.result_json?JSON.parse(String(r.result_json)):null,result_meta:r.result_meta_json?JSON.parse(String(r.result_meta_json)):null,note_json:r.note_json?JSON.parse(String(r.note_json)):null,original_complete:r.original_complete===1,association:r.message_id?'native_assistant':'unknown'};}
  allRecords(run:string,challenge:string):any[] {return this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge).map(r=>this.row(r));}
  /** V14: workbook entries only. Never selects tool arguments, results or their metadata, so nothing of another session's calls is even loaded. */
  workbookRecords(run:string,challenge:string):Array<WorkbookRow&{role:string|null;note_json:NonNullable<WorkbookRow['note_json']>}> {
    return this.db.prepare("SELECT id,sequence,kind,role,note_json FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision' AND json_extract(note_json,'$.slot') IS NOT NULL ORDER BY sequence,id").all(run,challenge)
      .map((r)=>({id:Number(r.id),sequence:Number(r.sequence),kind:r.kind as string,role:r.role as string|null,note_json:JSON.parse(String(r.note_json))}));
  }
  saveDraft(input:Omit<Episode,'episode_id'|'version'|'input_hash'|'content'|'episode_status'|'lesson_status'|'lesson_ids'|'usage'|'requests'|'created_at'>):Episode {
    const cleaned=this.clean(input.input);
    if(input.input.sources)cleaned.sources=input.input.sources.map((s:EpisodeSource)=>({...this.clean(s),ref:s.ref}));
    if(input.input.experience_refs)cleaned.experience_refs=[...input.input.experience_refs];
    // Host-owned range over the complete persisted trajectory; the model can neither write nor narrow it.
    const trajectory=this.trajectoryIndex(input.run_id,input.challenge_id),index=trajectory.index;
    cleaned.source_range={first_sequence:index[0]?.sequence??null,last_sequence:index.at(-1)?.sequence??null,total:index.length,fingerprint:trajectory.fingerprint,
      artifact_refs:[...new Set(((cleaned.source_manifest??cleaned.sources??[]) as EpisodeSource[]).map(s=>String(s.ref)).filter(r=>r.startsWith('artifact:')))],
      running:index.filter(r=>r.status==='running').length,unknown:index.filter(r=>r.status==null||r.status==='unknown').length};
    cleaned.result={outcome:input.outcome,end_reason:input.end_reason,completion:cleaned.completion??null,judge:input.outcome_ref,verifications:cleaned.verifications??[]};
    cleaned.skeleton=(cleaned.source_manifest??cleaned.sources??[]).map((s:{ref?:string;role?:string;gaps?:string[];content?:Exclude<EpisodeSource['content'],string|string[]|undefined>})=>({ref:s.ref,role:s.role??s.content?.role??(s.ref?.startsWith('recon:')?'recon':null),kind:s.content?.kind??null,status:s.content?.status??null,
      related_ids:s.content?.note_json?.related_ids??[],gaps:s.gaps??[],provided:!!cleaned.sources?.some((x:{ref?:string})=>x.ref===s.ref)}));
    const fixed={...input,input:cleaned},hash=createHash('sha256').update(JSON.stringify(fixed)).digest('hex');
    return this.transaction(()=>{
      const old=this.db.prepare('SELECT body FROM episodes WHERE run_id=? AND challenge_id=? AND input_hash=?').get(input.run_id,input.challenge_id,hash);if(old)return JSON.parse(String(old.body));
      const prior=this.db.prepare('SELECT episode_id,version FROM episodes WHERE run_id=? AND challenge_id=? ORDER BY version DESC LIMIT 1').get(input.run_id,input.challenge_id);
      const e:Episode={...fixed,episode_id:prior?String(prior.episode_id):randomUUID(),version:prior?Number(prior.version)+1:1,input_hash:hash,content:null,episode_status:'pending',lesson_status:'pending',lesson_ids:[],usage:{availability:'unavailable'},requests:[],created_at:Date.now()};
      this.db.prepare('INSERT INTO episodes VALUES(?,?,?,?,?,?)').run(e.episode_id,e.version,e.run_id,e.challenge_id,hash,JSON.stringify(e));return e;
    });
  }
  saveEpisode(e:Episode) {this.db.prepare('UPDATE episodes SET body=? WHERE episode_id=? AND version=?').run(JSON.stringify(e),e.episode_id,e.version);}
  getEpisode(id:string,version?:number):Episode|undefined {const r=version===undefined?this.db.prepare('SELECT body FROM episodes WHERE episode_id=? ORDER BY version DESC LIMIT 1').get(id):this.db.prepare('SELECT body FROM episodes WHERE episode_id=? AND version=?').get(id,version);return r?JSON.parse(String(r.body)):undefined;}
  completeLessons(e:Episode,contents:LessonContent[]) {
    return this.transaction(()=>{
      const current=this.getEpisode(e.episode_id,e.version);if(current?.lesson_status==='completed')return current;
      if(!current||current.episode_status!=='completed')throw new Error('episode not complete');
      const ids:string[]=[];
      for(const content of contents) {const id=randomUUID();ids.push(id);const body={...this.clean(lessonContent.parse(content)),lesson_id:id,version:1,source_episode_refs:[{id:e.episode_id,version:e.version}],created_at:Date.now()};
        this.db.prepare('INSERT INTO lessons VALUES(?,?,?,?,?)').run(id,1,e.episode_id,e.version,JSON.stringify(body));}
      const next={...e,lesson_status:'completed',lesson_ids:ids};this.saveEpisode(next);return next;
    });
  }
  private revisions(refs:{id:string;version:number}[]) {return refs.flatMap(r=>{const latest=this.getEpisode(r.id);return latest&&latest.version>r.version?[{source:r,latest:{id:r.id,version:latest.version,outcome:latest.outcome},message:'source episode revised'}]:[];});}
  hasRef(ref:string) {const m=/^(episode|lesson):([\w-]+)@(\d+)$/.exec(ref);if(!m)return false;return m[1]==='episode'?this.getEpisode(m[2]!,Number(m[3]))?.episode_status==='completed':!!this.db.prepare('SELECT lesson_id FROM lessons WHERE lesson_id=? AND version=?').get(m[2]!,Number(m[3]));}
  search(input:unknown) {
    const a=z.object({query:z.string().min(1).max(500),tags:list.optional(),kind:z.enum(['lesson','episode']).default('lesson'),limit:z.number().int().min(1).max(8).default(6)}).strict().parse(input);
    const rows=this.db.prepare(`SELECT body FROM ${a.kind==='lesson'?'lessons':'episodes'}`).all().map(r=>JSON.parse(String(r.body))).filter(b=>a.kind==='lesson'||b.episode_status==='completed');
    const words=[...a.query.toLowerCase().split(/\s+/),...(a.tags??[]).map(s=>s.toLowerCase())];
    const results=rows.map(b=>({b,score:words.reduce((n,w)=>n+(w&&JSON.stringify(b).toLowerCase().includes(w)?1:0),0)})).filter(x=>x.score>0).sort((x,y)=>y.score-x.score).slice(0,a.limit).map(({b})=>a.kind==='lesson'?{kind:'lesson',id:b.lesson_id,version:b.version,title:b.title,when:b.when,tags:b.tags,source_episode_refs:b.source_episode_refs,source_revisions:this.revisions(b.source_episode_refs)}:{kind:'episode',id:b.episode_id,version:b.version,summary:b.content.summary,outcome:b.outcome,source_revisions:this.revisions([{id:b.episode_id,version:b.version}])});
    return {results,reference_only:true};
  }
  lessonSummary(id:string,version:number) {
    const row=this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? AND version=?').get(id,version);
    if(!row)throw new Error('experience version not found');
    const b=JSON.parse(String(row.body));
    const fields=['title','when','steps','checks','avoid','limits'] as const;
    const summary:{id:string;version:number;kind:'lesson';source_episode_refs:unknown;source_revisions:unknown[];reference_only:true;truncated_fields:string[]}&Partial<Record<typeof fields[number],string>>={id,version,kind:'lesson',source_episode_refs:b.source_episode_refs,source_revisions:this.revisions(b.source_episode_refs),reference_only:true,truncated_fields:[]};
    for(const key of fields){const raw=typeof b[key]==='string'?b[key]:JSON.stringify(b[key]);summary[key]=raw.slice(0,600);if(raw.length>600)summary.truncated_fields.push(key);}
    return summary;
  }
  read(input:unknown) {
    const a=z.object({kind:z.enum(['lesson','episode']),id:z.string().min(1).max(128),version:z.number().int().positive().optional(),cursor:z.string().regex(/^\d{1,10}$/).optional()}).strict().parse(input);
    if(a.cursor!==undefined&&a.version===undefined)throw new Error('continuation requires returned version');
    let b:any;if(a.kind==='episode') {b=this.getEpisode(a.id,a.version);if(b?.episode_status!=='completed')b=undefined;
      else {const {episode_status,lesson_status,lesson_ids,usage,error,requests,...history}=b;b=history;}
    }
    else {const r=a.version===undefined?this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? ORDER BY version DESC LIMIT 1').get(a.id):this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? AND version=?').get(a.id,a.version);b=r?JSON.parse(String(r.body)):undefined;}
    if(!b)throw new Error('experience version not found');
    const bytes=Buffer.from(JSON.stringify(b)),offset=Number(a.cursor??0);if(offset>bytes.length)throw new Error('invalid experience cursor');const end=Math.min(offset+16000,bytes.length);
    return {kind:a.kind,id:a.id,version:b.version,encoding:'base64',data:bytes.subarray(offset,end).toString('base64'),size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),next_cursor:end<bytes.length?String(end):null,source_revisions:this.revisions(a.kind==='lesson'?b.source_episode_refs:[{id:b.episode_id,version:b.version}]),reference_only:true};
  }
}
