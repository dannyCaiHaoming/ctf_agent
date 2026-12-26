/**
 * 33 個受管工具的參數契約與 `prepareArguments` 嚴格原始校驗。工具註冊、呼叫雜湊與契約測試共用同一張表；
 * 名稱、欄位與上下限須與宿主控制面一致，改動時兩邊一起改。
 */
import { isPlainObject, type JsonObject } from './facts.js';
import {
  bool, int, list, literal, literals, numberLiterals, obj, opt, pattern, str, strLen, strMax, strMin, stringRecord, stringWith, union,
  type Rule
} from './rules.js';

const nonNegative = int(0);
const positive = int(1);
const safePositive = int(1, Number.MAX_SAFE_INTEGER);
const url = stringWith('must be a valid URL', value => URL.canParse(value));
const uuid = pattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'must be a UUID');
const diffPath = stringWith('must be a root-qualified file path under materials/, work/, published/ or (read-only, when callbacks are configured) callbacks/', path => {
  const segments = path.split('/');
  return !path.includes('\\') && !path.includes('\0') &&
    ['materials', 'work', 'published'].includes(segments[0] ?? '') && segments.length > 1 &&
    segments.every(segment => segment !== '' && segment !== '.' && segment !== '..');
});
/** V4：範圍兩端要嘛都給，要嘛都不給。 */
const bothOrNeither = (r: JsonObject) => (r.start === undefined) === (r.end === undefined) ? undefined : 'give both start and end, or neither';

const packageEntry = { path: str, purpose: literals(['script', 'input', 'evidence']) };
const reportSelection = { start: opt(nonNegative), end: opt(nonNegative), necessary: bool, context: str };
const httpMethod = literals(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const roles = literals(['recon', 'domain-solver', 'engineer', 'verifier', 'static-analyst']);
const stream = literals(['stdout', 'stderr']);
const callbackStatus = numberLiterals([200, 404]);
const httpItem = {
  url, method: opt(httpMethod),
  body: opt(strMax(65536)), body_base64: opt(str), body_path: opt(strLen(1, 512)),
  headers: opt(stringRecord), follow_redirects: opt(bool), use_cookies: opt(bool)
};

export const toolRules: Readonly<Record<string, Rule>> = {
  'recon.note': obj({
    kind: opt(literals(['decision', 'handoff'])), related_ids: opt(list(positive, { max: 40 })), evidence_refs: opt(list(str, { max: 32 })),
    observation: opt(strMax(4000)), assessment: opt(strMax(4000)), next_action: opt(strMax(4000)), next_reason: opt(strMax(4000)),
    slot: opt(literals(['facts', 'hypotheses', 'refuted', 'questions', 'candidate'])), text: opt(strMax(300)), status: opt(strMax(40)), scope: opt(strMax(160)),
    test: opt(strMax(200)), prediction: opt(strMax(160)), filter: opt(strMax(120)), supersedes: opt(positive), missing_primitives: opt(list(strLen(1, 80), { min: 1, max: 4 })),
    premises: opt(list(obj({ statement: strMax(80), status: literals(['tested', 'assumed']), refs: list(str) }), { max: 4 })),
    invalidates: opt(list(safePositive, { min: 1, max: 4 })), challenge: opt(strMax(128))
  }),
  'recon.read': obj({
    kind: opt(literals(['tool', 'decision', 'handoff'])), after_id: opt(nonNegative), ids: opt(list(positive, { max: 40 })), step_id: opt(strLen(1, 128)),
    cursor: opt(pattern(/^[1-9]\d{0,9}:[1-9]\d{0,9}$/, 'must be the returned next_cursor')), start_sequence: opt(nonNegative), end_sequence: opt(positive), limit: opt(int(1, 40))
  }),
  'experience.search': obj({ query: strLen(1, 500), tags: opt(list(str, { max: 32 })), kind: opt(literals(['lesson', 'episode'])), limit: opt(int(1, 8)) }),
  'experience.read': obj({ kind: literals(['lesson', 'episode']), id: strLen(1, 128), version: opt(positive), cursor: opt(str) }),
  'progress.read': obj({ limit: opt(int(1, 200)) }),
  'progress.note': obj({
    stage: literals(['intake', 'recon', 'strategy', 'solve', 'engineering', 'verification', 'recovery', 'finalize']),
    route: literals(['continue', 'redirect', 'stop_and_report']),
    summary: strLen(1, 800),
    blocker: opt(strMax(500)),
    repeatedRoute: opt(strMax(500)),
    nextAction: opt(strMax(500)),
    capabilityGap: opt(obj({ kind: literals(['skill', 'reference', 'tool', 'coordination', 'environment', 'harness_contract', 'unknown']), detail: strLen(1, 500) })),
    challenge: opt(strLen(1, 128)),
    reviewed_ids: opt(list(positive, { max: 32 })),
    required_checks: opt(list(strLen(1, 160), { max: 3 })),
    skip_review_reason: opt(strLen(1, 300)),
    stop_reason_code: opt(literals(['solved', 'target_unreachable', 'budget_exhausted', 'time_reserve', 'channels_exhausted', 'hypotheses_exhausted', 'capability_gap', 'other'])),
    unverified_risks: opt(list(strLen(1, 120), { max: 3 })),
    review_mode: opt(literals(['triage', 'stop_review']))
  }),
  'completion.request': obj({ challenge: str, version: str, result: opt(str) }),
  'verification.report': obj({
    judgment: literals(['verified', 'rejected', 'inconclusive']), mode: literals(['reproduce', 'recompute', 'evidence_audit', 'replay', 'llm', 'unable']), rationale: str, sourceFlow: str,
    premises: opt(list(obj({ statement: str, status: literals(['assumed', 'unknown']) }))), issues: opt(list(str)),
    requirements: opt(obj({ continuousIntegrity: bool, declaredDependenciesOnly: bool })),
    evidence: opt(list(union(
      obj({ kind: literal('job'), job: str, stream, ...reportSelection }),
      obj({ kind: literal('artifact'), ref: str, ...reportSelection })
    ))),
    comparison: opt(union(
      obj({ evidence: nonNegative, start: nonNegative, end: nonNegative }),
      obj({ evidence: nonNegative, match: opt(literals(['exact', 'trimmed', 'line'])) })
    ))
  }),
  'verification.read': obj({ challenge: str, version: str, result: str, cursor: opt(str) }),
  'package.prepare': obj({}),
  'package.publish': obj({
    candidate: obj({ ref: str, start: opt(nonNegative), end: opt(nonNegative) }, bothOrNeither),
    files: opt(list(union(obj({ kind: literal('artifact'), ref: str, ...packageEntry }), obj({ kind: literal('material'), name: str, ...packageEntry })), { max: 32 })),
    argv: opt(list(str, { max: 32 })), extraction: str, premises: opt(list(str, { max: 32 }))
  }),
  'package.read': obj({ version: str, component: literals(['manifest', 'candidate', 'file']), path: opt(str), cursor: opt(str) }),
  'artifact.publish': obj({ source: literals(['file', 'job', 'http']), path: opt(str), job: opt(str), stream: opt(stream), resource: opt(str), start: opt(nonNegative), end: opt(nonNegative) }),
  'artifact.read': obj({ ref: str, cursor: opt(str), challenge: opt(strLen(1, 128)), stream: opt(stream) }),
  'challenge.assign': obj({ role: roles, challenge: strMin(1), version: opt(str), focus_ids: opt(list(safePositive, { min: 1, max: 12 })) }),
  'challenge.unassign': obj({ role: roles }),
  'workspace.list': obj({ path: opt(str) }),
  'workspace.read': obj({ path: str, cursor: opt(str) }),
  'workspace.view': obj({ path: diffPath }),
  'workspace.search': obj({ path: opt(str), needle: opt(strMin(1)), needles: opt(list(strMin(1), { min: 1 })) }),
  'workspace.diff': obj({ a: diffPath, b: diffPath }),
  'workspace.write': obj({ path: str, content: str, encoding: opt(literals(['utf8', 'base64'])) }),
  'task.stop': obj({ task_id: strLen(1, 128) }),
  'job.run': obj({ preparation: opt(str), argv: list(str, { min: 1, max: 32 }), timeout_ms: opt(int(1, 600000)), wait_ms: opt(int(0, 30000)) }),
  'job.read': obj({ job: uuid, stream, cursor: opt(str) }),
  'job.cancel': obj({ job: uuid }),
  'http.request': obj({ ...httpItem, timeout_ms: opt(int(1, 60000)), body_pacing: opt(obj({ chunk_bytes: int(1, 65536), interval_ms: int(100, 30000) })) }),
  'http.batch': obj({ requests: list(obj(httpItem), { min: 2, max: 8 }), timeout_ms: opt(int(1, 60000)) }),
  'callback.create': obj({
    protocol: opt(literals(['http', 'tcp'])), label: opt(strMax(120)), responses: opt(list(str, { max: 8 })),
    tcp_framing: opt(obj({ mode: opt(literals(['chunk', 'delimiter', 'byte_count'])), delimiter_base64: opt(strMax(24)), frame_bytes: opt(int(1, 8192)), send_first_on_connect: opt(bool), close_after_last: opt(bool) })),
    http_routes: opt(list(obj({ path: strLen(1, 128), status: opt(callbackStatus), content_type: opt(strMax(128)), body_base64: strMax(87384) }), { min: 1, max: 8 })),
    http_response: opt(obj({ status: opt(callbackStatus), content_type: opt(strMax(128)), body_base64: strMax(87384) }))
  }),
  'callback.poll': obj({ channel: uuid, cursor: opt(pattern(/^\d{1,10}$/, 'must be the returned cursor')), limit: opt(int(1, 50)), wait_ms: opt(int(0, 10000)) }),
  'callback.close': obj({ channel: uuid }),
  'challenge.list': obj({}),
  'challenge.read': obj({ id: strMin(1), path: strMin(1), cursor: opt(pattern(/^\d{1,15}$/, 'must be the returned cursor')) })
};
/** 與既有插件相同的嚴格工具清單；本套件對所有工具的每一層都拒絕未知鍵，這份清單保留供契約比對。 */
export const STRICT_TOOLS: readonly string[] = Object.freeze(['callback.create', 'package.publish', 'verification.report']);
export const MANAGED_TOOL_NAMES: readonly string[] = Object.freeze(Object.keys(toolRules));
export const managedToolRule = (name: string): Rule | undefined => Object.hasOwn(toolRules, name) ? toolRules[name] : undefined;

/**
 * V22 §4.5：schema 就能判定的 `callback.create` 參數錯誤與固定句；文字須與宿主 policy.ts 的 CALLBACK_ARG_HINTS 相同（契約測試核對）。
 * 其餘短碼（跨欄位、framing 模式、路徑與 base64 語義）只由宿主判定。
 */
export const CALLBACK_ARG_HINTS = Object.freeze({
  unknown_key: 'only protocol, label, responses, tcp_framing, http_response and http_routes are accepted.',
  invalid_shape: 'arguments must be one plain object; omit them for a default http channel.',
  invalid_protocol: 'protocol must be http or tcp.',
  invalid_label: 'label must be a string of at most 120 characters without NUL.',
  responses_bounds: 'responses must be 1-8 base64 strings, each at most 8 KiB decoded, at most 32 KiB decoded in total.',
  tcp_framing_mode_fields: 'tcp_framing takes mode chunk, delimiter or byte_count, boolean send_first_on_connect and close_after_last, delimiter_base64 (1-16 bytes) only with delimiter, frame_bytes (1-8192) only with byte_count.',
  http_response_fields: 'http_response takes only status (200 or 404), a valid content_type and the required canonical body_base64 (at most 64 KiB decoded).',
  http_routes_fields: 'http_routes takes 1-8 items with a unique plain path starting with /, status (200 or 404), a valid content_type and the required canonical body_base64 (at most 64 KiB decoded in total).'
});
export type CallbackCreateArgCode = keyof typeof CALLBACK_ARG_HINTS;
/** 每個頂層欄位對應一個短碼；順序與宿主的檢查順序一致，多重錯誤時兩邊盡量先報同一個。 */
const CALLBACK_FIELD_CODES: ReadonlyArray<readonly [field: string, code: CallbackCreateArgCode]> = [
  ['protocol', 'invalid_protocol'], ['http_response', 'http_response_fields'], ['http_routes', 'http_routes_fields'],
  ['responses', 'responses_bounds'], ['tcp_framing', 'tcp_framing_mode_fields'], ['label', 'invalid_label']
];
const acceptsCallbackCreate = (input: unknown): boolean => toolRules['callback.create']?.check(input, '') === undefined;
/**
 * 說明 schema 為何拒絕這份 `callback.create` 輸入；接受時回傳 `undefined`，語義錯誤留給宿主。省略（`undefined`）等同 `{}`。
 * 沒有跨欄位規則，所以逐欄單獨送回同一個規則就能找出錯誤欄位，不必在這裡重抄一份上限。
 */
export const classifyCallbackCreateArgError = (input: unknown): CallbackCreateArgCode | undefined => {
  if (input === undefined || acceptsCallbackCreate(input)) return undefined;
  if (!isPlainObject(input)) return 'invalid_shape';
  if (Object.keys(input).some(key => !CALLBACK_FIELD_CODES.some(([field]) => field === key))) return 'unknown_key';
  return CALLBACK_FIELD_CODES.find(([field]) => Object.hasOwn(input, field) && !acceptsCallbackCreate({ [field]: input[field] }))?.[1] ?? 'invalid_shape';
};

/**
 * Pi 在 schema 驗證與 `tool_call` 之前呼叫；拋錯即不進審批、不扣配額。通過後回傳淺拷貝，之後的型別轉換沒有可轉換之處。
 * 省略參數等同 `{}`；明確的 `null`、陣列與純量一律拒絕。
 */
export const strictArguments = (rule: Rule) => (raw: unknown): JsonObject => {
  const args = raw === undefined ? {} : raw;
  const failed = rule.check(args, '');
  if (failed !== undefined || !isPlainObject(args)) throw new Error(failed === undefined ? 'denied: argument' : `denied: argument. ${failed}`);
  return { ...args };
};

/** 受管工具的 `prepareArguments`；`callback.create` 先回固定短碼，訊息只含代碼與固定句。 */
export const managedArguments = (name: string) => {
  const rule = managedToolRule(name);
  if (!rule) throw new Error('tool is not in the managed tool manifest');
  const prepare = strictArguments(rule);
  if (name !== 'callback.create') return prepare;
  return (raw: unknown): JsonObject => {
    const code = classifyCallbackCreateArgError(raw);
    if (code) throw new Error(`denied: argument. callback_arg=${code}: ${CALLBACK_ARG_HINTS[code]}`);
    return prepare(raw);
  };
};
