// 無狀態的判讀與淨化函式放在這裡：只看傳入值，不碰控制器狀態與引擎。
import { createHash } from 'node:crypto';
import { Schema } from 'effect';
import { schemas } from './schemas.js';

export type JsonObject = Record<string, unknown>;
export const isPlainObject = (v: unknown): v is JsonObject => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
export const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
export const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// V19 A1 observation helpers. Separate from `positiveInt` on purpose: its admission-reply contract stays unchanged.
const safeNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const safePositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
/** Request options may be an engine/SDK class instance, so only null, arrays and non-objects are refused (not `isPlainObject`). */
export const isOptionsObject = (v: unknown): v is { maxTokens?: unknown } => typeof v === 'object' && v !== null && !Array.isArray(v);
type RequestMaxTokensObservation = { requestMaxTokensObserved: true; engineMaxTokens: number | null; engineMaxTokensInvalid?: true };
/**
 * Facts about the engine's own `maxTokens`, taken from the hook-entry snapshot: absent is `null`, a positive safe integer is kept,
 * anything else (0, negative, fractional, NaN, Infinity, unsafe, null, string, boolean) is `null` plus the invalid flag. The raw
 * value itself is never forwarded. Without an options object nothing is observed.
 */
export const observeRequestMaxTokens = (options: unknown, rawMaxTokens: unknown): RequestMaxTokensObservation | Record<string, never> => {
  if (!isOptionsObject(options)) return {};
  if (rawMaxTokens === undefined) return { requestMaxTokensObserved: true, engineMaxTokens: null };
  if (safePositiveInt(rawMaxTokens)) return { requestMaxTokensObserved: true, engineMaxTokens: rawMaxTokens };
  return { requestMaxTokensObserved: true, engineMaxTokens: null, engineMaxTokensInvalid: true };
};
/** Writes the admitted limit: the snapshot value when it is a legal smaller limit, otherwise the host cap (never NaN or a negative). */
export const clampRequestMaxTokens = (options: { maxTokens?: unknown }, rawMaxTokens: unknown, hostCap: number): void => {
  options.maxTokens = safePositiveInt(rawMaxTokens) ? Math.min(rawMaxTokens, hostCap) : hostCap;
};
/** Step tokens: the three observable counters as before, plus `cache.read`/`cache.write` each kept only when legal; nothing else. */
export const extractStepTokens = (raw: unknown): { tokens?: JsonObject } => {
  if (!isPlainObject(raw) || !['input', 'output', 'reasoning'].every(k => finite(raw[k]))) return {};
  const source = isPlainObject(raw.cache) ? raw.cache : {};
  // Read each untrusted property once so a getter cannot pass validation and return a different value on copy.
  const read = source.read, write = source.write;
  const cache = { ...(safeNonNegInt(read) ? { read } : {}), ...(safeNonNegInt(write) ? { write } : {}) };
  return { tokens: { input: raw.input, output: raw.output, reasoning: raw.reasoning, ...(Object.keys(cache).length ? { cache } : {}) } };
};
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter(k => (value as JsonObject)[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson((value as JsonObject)[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const BACKGROUND_MARKER = '<background-result kind="subagent"';
export const isSubagentBackgroundResult = (text: unknown) => typeof text === 'string' && text.includes(BACKGROUND_MARKER);
export const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(p => isPlainObject(p) && p.type === 'text' && typeof p.text === 'string').map(p => (p as { text: string }).text).join('\n');
};
export const errorName = (error: unknown): string => {
  if (!isPlainObject(error)) return 'UnknownError';
  const t = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  const status = statusOf(error);
  return t === 'aborted' || /abort|interrupt/.test(t) ? 'MessageAbortedError'
    : /auth|unauthori[sz]ed|forbidden|api[-_]?key|credential/.test(t) || status === 401 || status === 403 ? 'ProviderAuthError'
    : /context[-_. ]?(?:overflow|length|window)/.test(t) ? 'ContextOverflowError'
    : /content[-_. ]?filter/.test(t) ? 'ContentFilterError'
    : /output[-_. ]?length|max[-_. ]?tokens/.test(t) ? 'MessageOutputLengthError'
    : /provider|api|http|request|rate|server|network|timeout|overload|unavailable/.test(t) || status !== undefined ? 'APIError'
    : 'UnknownError';
};
export const statusOf = (error: unknown): number | undefined => {
  const status = isPlainObject(error) ? error.status : undefined;
  return typeof status === 'number' && Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : undefined;
};
export const retryHint = (message: unknown): string | undefined => {
  if (typeof message !== 'string') return undefined;
  const m = message.slice(0, 2000);
  if (/rate.?limit|too many requests|quota/i.test(m)) return 'rate_limit';
  if (/context.?(?:overflow|length|window)|maximum context|prompt is too long/i.test(m)) return 'context_overflow';
  if (/unauthori[sz]ed|forbidden|invalid api key|authentication/i.test(m)) return 'auth';
  if (/time.?d? ?out|etimedout|\btimeout\b/i.test(m)) return 'timeout';
  if (/econnreset|econnrefused|socket|network|fetch failed|terminated|sse read/i.test(m)) return 'network';
  if (/overloaded|unavailable|server.?error|internal|bad gateway/i.test(m)) return 'server_error';
  return 'unknown';
};
/** Error facts only: a whitelisted name and a legal status. Never message text or `response.body`. */
export const errorFacts = (error: unknown) => {
  if (!isPlainObject(error)) return {};
  const status = statusOf(error);
  return { errorName: errorName(error), ...(status !== undefined ? { statusCode: status } : {}) };
};

/** UTF-8 safe cut: never splits a multi-byte character, so the kept text is always valid. */
export const truncateUtf8 = (text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } => {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false, bytes: buffer.length };
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true, bytes: buffer.length };
};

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
const acceptsCallbackCreate = (input: unknown): boolean => Schema.is(schemas['callback.create']!)(input);
/**
 * 說明 schema 為何拒絕這份 `callback.create` 輸入；schema 接受時回傳 undefined，語義錯誤留給宿主。省略（undefined）等同 `{}`。
 * schema 沒有跨欄位規則，所以逐欄單獨送回同一個 schema 就能找出錯誤欄位，不必在這裡重抄一份上限。
 */
export const classifyCallbackCreateArgError = (input: unknown): CallbackCreateArgCode | undefined => {
  if (input === undefined || acceptsCallbackCreate(input)) return undefined;
  if (!isPlainObject(input)) return 'invalid_shape';
  if (Object.keys(input).some(key => !CALLBACK_FIELD_CODES.some(([field]) => field === key))) return 'unknown_key';
  return CALLBACK_FIELD_CODES.find(([field]) => Object.hasOwn(input, field) && !acceptsCallbackCreate({ [field]: input[field] }))?.[1] ?? 'invalid_shape';
};
