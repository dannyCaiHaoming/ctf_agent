// 受管工具的參數契約單獨放在這裡：工具註冊、trusted-call 雜湊與契約測試共用同一張表。
import { Schema } from 'effect';

// -----------------------------------------------------------------------------------------------------------------
// Managed tool schemas (Effect Schema). Plain structs drop unknown top-level keys like before; `strictStruct` keeps
// every key through decoding and then refuses any key it does not declare, so nothing is stripped before
// `execute.before` and both layers fail closed.
// -----------------------------------------------------------------------------------------------------------------

export type AnySchema = Schema.Top;
type Fields = Schema.Struct.Fields;
const opt = <S extends AnySchema>(schema: S) => Schema.optionalKey(schema);
const str = Schema.String;
const bool = Schema.Boolean;
const strMax = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const strMin = (min: number) => Schema.String.check(Schema.isMinLength(min));
const strLen = (min: number, max: number) => Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max));
const intMin = (min: number) => Schema.Int.check(Schema.isGreaterThanOrEqualTo(min));
const intRange = (min: number, max: number) => Schema.Int.check(Schema.isGreaterThanOrEqualTo(min), Schema.isLessThanOrEqualTo(max));
const nonNegative = intMin(0);
const positive = intMin(1);
const safePositive = intRange(1, Number.MAX_SAFE_INTEGER);
const literals = <const L extends readonly [string, ...string[]]>(values: L) => Schema.Literals(values);
const list = <S extends AnySchema>(item: S, bounds: { min?: number; max?: number } = {}) => {
  const base = Schema.Array(item);
  if (bounds.min !== undefined && bounds.max !== undefined) return base.check(Schema.isMinLength(bounds.min), Schema.isMaxLength(bounds.max));
  if (bounds.max !== undefined) return base.check(Schema.isMaxLength(bounds.max));
  if (bounds.min !== undefined) return base.check(Schema.isMinLength(bounds.min));
  return base;
};
const url = Schema.String.check(Schema.makeFilter((value: string) => URL.canParse(value) || 'Invalid url'));
const uuid = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/));
const diffPath = Schema.String.check(Schema.makeFilter((path: string) => {
  const segments = path.split('/');
  return (!path.includes('\\') && !path.includes('\0') &&
    ['materials', 'work', 'published'].includes(segments[0]!) && segments.length > 1 &&
    segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')) ||
    'Use a root-qualified file path under materials/, work/, published/ or (read-only, when callbacks are configured) callbacks/.';
}));

/** Closed object: unknown keys survive decoding and are then refused; `refine` adds whole-object rules. */
export function strictStruct<F extends Fields>(fields: F, refine?: (value: Record<string, unknown>) => true | string) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).pipe(Schema.check(Schema.makeFilter((value: object) => {
    const record = value as Record<string, unknown>;
    const unknown = Object.keys(record).filter(key => !Object.hasOwn(fields, key));
    if (unknown.length) return `Unknown key(s): ${unknown.join(', ')}`;
    return refine ? refine(record) : true;
  })));
}
/** V4: both range sides or neither; never one side alone. */
const bothOrNeither = (r: Record<string, unknown>) => (r.start === undefined) === (r.end === undefined) || 'Give both start and end, or neither';

const packageEntry = { path: str, purpose: literals(['script', 'input', 'evidence']) };
const reportSelection = { start: opt(nonNegative), end: opt(nonNegative), necessary: bool, context: str };
const httpMethod = literals(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const roles = literals(['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst']);
const stream = literals(['stdout', 'stderr']);
const callbackStatus = Schema.Literals([200, 404]);

export const schemas: Record<string, AnySchema> = {
  'recon.note': Schema.Struct({ kind: opt(literals(['decision', 'handoff'])), related_ids: opt(list(positive, { max: 40 })), evidence_refs: opt(list(str, { max: 32 })),
    observation: opt(strMax(4000)), assessment: opt(strMax(4000)), next_action: opt(strMax(4000)), next_reason: opt(strMax(4000)),
    slot: opt(literals(['facts', 'hypotheses', 'refuted', 'questions', 'candidate'])), text: opt(strMax(300)), status: opt(strMax(40)), scope: opt(strMax(160)),
    test: opt(strMax(200)), prediction: opt(strMax(160)), filter: opt(strMax(120)), supersedes: opt(positive), missing_primitives: opt(list(strLen(1, 80), { min: 1, max: 4 })),
    premises: opt(list(strictStruct({ statement: strMax(80), status: literals(['tested', 'assumed']), refs: list(str) }), { max: 4 })), invalidates: opt(list(safePositive, { min: 1, max: 4 })), challenge: opt(strMax(128)) }),
  'recon.read': Schema.Struct({ kind: opt(literals(['tool', 'decision', 'handoff'])), after_id: opt(nonNegative), ids: opt(list(positive, { max: 40 })), step_id: opt(strLen(1, 128)),
    cursor: opt(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,9}:[1-9]\d{0,9}$/))), start_sequence: opt(nonNegative), end_sequence: opt(positive), limit: opt(intRange(1, 40)) }),
  'experience.search': Schema.Struct({ query: strLen(1, 500), tags: opt(list(str, { max: 32 })), kind: opt(literals(['lesson', 'episode'])), limit: opt(intRange(1, 8)) }),
  'experience.read': Schema.Struct({ kind: literals(['lesson', 'episode']), id: strLen(1, 128), version: opt(positive), cursor: opt(str) }),
  'progress.read': Schema.Struct({ limit: opt(intRange(1, 200)) }),
  'progress.note': Schema.Struct({
    stage: literals(['intake', 'recon', 'strategy', 'solve', 'engineering', 'verification', 'recovery', 'finalize']),
    route: literals(['continue', 'redirect', 'stop_and_report']),
    summary: strLen(1, 800),
    blocker: opt(strMax(500)),
    repeatedRoute: opt(strMax(500)),
    nextAction: opt(strMax(500)),
    capabilityGap: opt(Schema.Struct({ kind: literals(['skill', 'reference', 'tool', 'coordination', 'environment', 'harness_contract', 'unknown']), detail: strLen(1, 500) })),
    challenge: opt(strLen(1, 128)),
    reviewed_ids: opt(list(positive, { max: 32 })),
    required_checks: opt(list(strLen(1, 160), { max: 3 })),
    skip_review_reason: opt(strLen(1, 300)),
    stop_reason_code: opt(literals(['solved', 'target_unreachable', 'budget_exhausted', 'time_reserve', 'channels_exhausted', 'hypotheses_exhausted', 'capability_gap', 'other'])),
    unverified_risks: opt(list(strLen(1, 120), { max: 3 })),
    review_mode: opt(literals(['triage', 'stop_review']))
  }),
  'completion.request': Schema.Struct({ challenge: str, version: str, result: opt(str) }),
  'verification.report': strictStruct({
    judgment: literals(['verified', 'rejected', 'inconclusive']), mode: literals(['reproduce', 'recompute', 'evidence_audit', 'replay', 'llm', 'unable']), rationale: str, sourceFlow: str,
    premises: opt(Schema.Array(strictStruct({ statement: str, status: literals(['assumed', 'unknown']) }))), issues: opt(Schema.Array(str)),
    requirements: opt(strictStruct({ continuousIntegrity: bool, declaredDependenciesOnly: bool })),
    evidence: opt(Schema.Array(Schema.Union([
      strictStruct({ kind: Schema.Literal('job'), job: str, stream, ...reportSelection }),
      strictStruct({ kind: Schema.Literal('artifact'), ref: str, ...reportSelection })
    ]))),
    comparison: opt(Schema.Union([
      strictStruct({ evidence: nonNegative, start: nonNegative, end: nonNegative }),
      strictStruct({ evidence: nonNegative, match: opt(literals(['exact', 'trimmed', 'line'])) })
    ]))
  }),
  'verification.read': Schema.Struct({ challenge: str, version: str, result: str, cursor: opt(str) }),
  'package.prepare': Schema.Struct({}),
  'package.publish': strictStruct({
    candidate: strictStruct({ ref: str, start: opt(nonNegative), end: opt(nonNegative) }, bothOrNeither),
    files: opt(list(Schema.Union([strictStruct({ kind: Schema.Literal('artifact'), ref: str, ...packageEntry }), strictStruct({ kind: Schema.Literal('material'), name: str, ...packageEntry })]), { max: 32 })),
    argv: opt(list(str, { max: 32 })), extraction: str, premises: opt(list(str, { max: 32 }))
  }),
  'package.read': Schema.Struct({ version: str, component: literals(['manifest', 'candidate', 'file']), path: opt(str), cursor: opt(str) }),
  'artifact.publish': Schema.Struct({ source: literals(['file', 'job', 'http']), path: opt(str), job: opt(str), stream: opt(stream), resource: opt(str), start: opt(nonNegative), end: opt(nonNegative) }),
  'artifact.read': Schema.Struct({ ref: str, cursor: opt(str), challenge: opt(strLen(1, 128)), stream: opt(stream) }),
  'challenge.assign': Schema.Struct({ role: roles, challenge: strMin(1), version: opt(str), focus_ids: opt(list(safePositive, { min: 1, max: 12 })) }),
  'challenge.unassign': Schema.Struct({ role: roles }),
  'workspace.list': Schema.Struct({ path: opt(str) }),
  'workspace.read': Schema.Struct({ path: str, cursor: opt(str) }),
  'workspace.view': Schema.Struct({ path: diffPath }),
  'workspace.search': Schema.Struct({ path: opt(str), needle: opt(strMin(1)), needles: opt(list(strMin(1), { min: 1 })) }),
  'workspace.diff': Schema.Struct({ a: diffPath, b: diffPath }),
  'workspace.write': Schema.Struct({ path: str, content: str, encoding: opt(literals(['utf8', 'base64'])) }),
  'task.stop': Schema.Struct({ task_id: strLen(1, 128) }),
  'job.run': Schema.Struct({ preparation: opt(str), argv: list(str, { min: 1, max: 32 }), timeout_ms: opt(intRange(1, 600000)), wait_ms: opt(intRange(0, 30000)) }),
  'job.read': Schema.Struct({ job: uuid, stream, cursor: opt(str) }),
  'job.cancel': Schema.Struct({ job: uuid }),
  'http.request': Schema.Struct({ url, method: opt(httpMethod),
    body: opt(strMax(65536)), body_base64: opt(str), body_path: opt(strLen(1, 512)), headers: opt(Schema.Record(Schema.String, Schema.String)),
    follow_redirects: opt(bool), use_cookies: opt(bool), timeout_ms: opt(intRange(1, 60000)),
    body_pacing: opt(strictStruct({ chunk_bytes: intRange(1, 65536), interval_ms: intRange(100, 30000) })) }),
  'http.batch': Schema.Struct({ requests: list(Schema.Struct({
    url, method: opt(httpMethod),
    body: opt(strMax(65536)), body_base64: opt(str), body_path: opt(strLen(1, 512)),
    headers: opt(Schema.Record(Schema.String, Schema.String)), follow_redirects: opt(bool), use_cookies: opt(bool)
  }), { min: 2, max: 8 }), timeout_ms: opt(intRange(1, 60000)) }),
  'callback.create': strictStruct({ protocol: opt(literals(['http', 'tcp'])), label: opt(strMax(120)), responses: opt(list(str, { max: 8 })),
    tcp_framing: opt(strictStruct({ mode: opt(literals(['chunk', 'delimiter', 'byte_count'])), delimiter_base64: opt(strMax(24)), frame_bytes: opt(intRange(1, 8192)), send_first_on_connect: opt(bool), close_after_last: opt(bool) })),
    http_routes: opt(list(strictStruct({ path: strLen(1, 128), status: opt(callbackStatus), content_type: opt(strMax(128)), body_base64: strMax(87384) }), { min: 1, max: 8 })),
    http_response: opt(strictStruct({ status: opt(callbackStatus), content_type: opt(strMax(128)), body_base64: strMax(87384) })) }),
  'callback.poll': Schema.Struct({ channel: uuid, cursor: opt(Schema.String.check(Schema.isPattern(/^\d{1,10}$/))), limit: opt(intRange(1, 50)), wait_ms: opt(intRange(0, 10000)) }),
  'callback.close': Schema.Struct({ channel: uuid }),
  'challenge.list': Schema.Struct({}),
  'challenge.read': Schema.Struct({ id: strMin(1), path: strMin(1), cursor: opt(Schema.String.check(Schema.isPattern(/^\d{1,15}$/))) })
};
/** Top-level tools whose whole argument object is closed (the rest keep closed nested objects only). */
export const STRICT_TOOLS: readonly string[] = Object.freeze(['callback.create', 'package.publish', 'verification.report']);
export const MANAGED_TOOL_NAMES: readonly string[] = Object.freeze(Object.keys(schemas));
/** Effect Schema of one managed tool's arguments (for tests and the pre-RPC check). */
export const managedToolSchema = (name: string): AnySchema | undefined => Object.hasOwn(schemas, name) ? schemas[name] : undefined;
