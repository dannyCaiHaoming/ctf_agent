// callback.create 參數的封閉欄位解析與驗證。
// 在任何額度保留或 backend 呼叫之前拒絕不合法輸入，不持有狀態。

import {
  CallbackRefused, MAX_STATIC_HTTP_BODY_BYTES, MAX_STATIC_HTTP_ROUTES, MAX_TCP_DELIMITER_BYTES, MAX_TCP_FRAME_BYTES, type CallbackArgCode,
  type HttpStaticResponse, type HttpStaticRoute, type TcpFraming
} from './types.js';

const STATIC_ROUTE_PATH = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const MAX_TCP_DELIMITER_BASE64_CHARS = Math.ceil(MAX_TCP_DELIMITER_BYTES / 3) * 4;
const MAX_STATIC_HTTP_BODY_BASE64_CHARS = Math.ceil(MAX_STATIC_HTTP_BODY_BYTES / 3) * 4;
/** Strict ASCII MIME type, no whitespace; an optional `charset` parameter only. */
const STATIC_CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}(?:; ?charset=[A-Za-z0-9._-]{1,32})?$/;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CREATE_KEYS = ['protocol', 'label', 'responses', 'tcp_framing', 'http_response', 'http_routes'] as const;

/** 每個參數拒絕都是固定碼 `argument` 加封閉 `argCode`；原始輸入不進錯誤物件。 */
const refuse = (argCode: CallbackArgCode) => new CallbackRefused('argument', undefined, argCode);

/** A plain object holding only `keys`; `shapeCode` names any other value, `keyCode` an unknown key. */
function closedObject(raw: unknown, keys: readonly string[], shapeCode: CallbackArgCode, keyCode: CallbackArgCode = shapeCode): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw refuse(shapeCode);
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw refuse(shapeCode);
  if (Object.keys(raw).some(k => !keys.includes(k))) throw refuse(keyCode);
  return raw as Record<string, unknown>;
}

/** Strict canonical base64 (re-encoding gives the same text) within the character and decoded byte limits. */
function canonicalBase64(encoded: unknown, maxChars: number, maxBytes: number, argCode: CallbackArgCode): Buffer {
  if (typeof encoded !== 'string' || encoded.length > maxChars || !CANONICAL_BASE64.test(encoded)) throw refuse(argCode);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== encoded) throw refuse(argCode);
  return bytes;
}

/** 頂層 args：省略時由呼叫端給 `{}`，其餘非 plain object 一律 `invalid_shape`，與未知鍵分開。 */
export function parseCreateArgs(raw: unknown): Record<string, unknown> & { protocol: 'http' | 'tcp' } {
  const args = closedObject(raw, CREATE_KEYS, 'invalid_shape', 'unknown_key');
  const protocol = args.protocol === undefined ? 'http' : args.protocol;
  if (protocol !== 'http' && protocol !== 'tcp') throw refuse('invalid_protocol');
  return { ...args, protocol };
}

/** At most one static HTTP option, on an HTTP channel only. */
export function parseHttpStatic(args: Record<string, unknown> & { protocol: 'http' | 'tcp' }): { httpResponse: HttpStaticResponse } | { httpRoutes: HttpStaticRoute[] } {
  if (args.http_response !== undefined && args.http_routes !== undefined) throw refuse('http_static_mutually_exclusive');
  if (args.protocol !== 'http') throw refuse('http_static_requires_http');
  return args.http_routes !== undefined ? { httpRoutes: parseHttpRoutes(args.http_routes) } : { httpResponse: parseHttpResponse(args.http_response) };
}

/** Static TCP `responses`: 1..8 segments, each <= 8192 decoded bytes, <= 32768 in total. Base64 decoding stays lenient here. */
export function parseTcpResponses(raw: unknown, protocol: 'http' | 'tcp'): Buffer[] {
  if (protocol !== 'tcp') throw refuse('responses_require_tcp');
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) throw refuse('responses_bounds');
  let total = 0;
  return raw.map((value: unknown) => {
    if (typeof value !== 'string' || value.length > 12000) throw refuse('responses_bounds');
    const bytes = Buffer.from(value, 'base64');
    if (!bytes.length) throw refuse('responses_base64');
    total += bytes.length;
    if (bytes.length > 8192 || total > 32768) throw refuse('responses_bounds');
    return bytes;
  });
}

/** Trimmed label, or undefined when blank. */
export function parseLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.includes('\0') || raw.length > 120) throw refuse('invalid_label');
  return raw.trim() || undefined;
}

/** Status, content type and body shared by `http_response` and each `http_routes` entry. */
function parseStaticReply(value: Record<string, unknown>, argCode: CallbackArgCode): HttpStaticResponse {
  const status = value.status === undefined ? 200 : value.status;
  if (status !== 200 && status !== 404) throw refuse(argCode);
  const contentType = value.content_type === undefined ? 'application/octet-stream' : value.content_type;
  if (typeof contentType !== 'string' || !STATIC_CONTENT_TYPE.test(contentType)) throw refuse(argCode);
  return { status, contentType, body: canonicalBase64(value.body_base64, MAX_STATIC_HTTP_BODY_BASE64_CHARS, MAX_STATIC_HTTP_BODY_BYTES, argCode) };
}

/** Validates the closed `http_response` object (G §5.5 opt-in). */
function parseHttpResponse(raw: unknown): HttpStaticResponse {
  return parseStaticReply(closedObject(raw, ['status', 'content_type', 'body_base64'], 'http_response_fields'), 'http_response_fields');
}

/** Validates the closed `http_routes` table (V8 §2.1.3): unique plain paths, decoded bodies capped in total. */
function parseHttpRoutes(raw: unknown): HttpStaticRoute[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STATIC_HTTP_ROUTES) throw refuse('http_routes_fields');
  const routes: HttpStaticRoute[] = [];
  let total = 0;
  for (const item of raw) {
    const value = closedObject(item, ['path', 'status', 'content_type', 'body_base64'], 'http_routes_fields');
    const path = value.path;
    if (typeof path !== 'string' || !STATIC_ROUTE_PATH.test(path) || path.includes('//') ||
      path.split('/').some(segment => segment === '.' || segment === '..') || routes.some(r => r.path === path)) throw refuse('http_routes_fields');
    const reply = parseStaticReply(value, 'http_routes_fields');
    total += reply.body.length;
    if (total > MAX_STATIC_HTTP_BODY_BYTES) throw refuse('http_routes_fields');
    routes.push({ path, ...reply });
  }
  return routes;
}

/** Validates the closed `tcp_framing` object (V8 §2.1.2); mode-specific keys are required in their mode and refused elsewhere. */
export function parseTcpFraming(raw: unknown, responses: Buffer[] | undefined): TcpFraming {
  // `responses` only exists on TCP channels, so its absence also covers framing on HTTP.
  if (!responses) throw refuse('tcp_framing_requires_responses');
  const value = closedObject(raw, ['mode', 'delimiter_base64', 'frame_bytes', 'send_first_on_connect', 'close_after_last'], 'tcp_framing_mode_fields');
  const flag = (input: unknown): boolean => {
    if (input !== undefined && typeof input !== 'boolean') throw refuse('tcp_framing_mode_fields');
    return input === true;
  };
  const flags = { sendFirstOnConnect: flag(value.send_first_on_connect), closeAfterLast: flag(value.close_after_last) };
  const mode = value.mode === undefined ? 'chunk' : value.mode;
  if (mode !== 'chunk' && mode !== 'delimiter' && mode !== 'byte_count') throw refuse('tcp_framing_mode_fields');
  if ((mode !== 'delimiter' && value.delimiter_base64 !== undefined) || (mode !== 'byte_count' && value.frame_bytes !== undefined)) throw refuse('tcp_framing_mode_fields');
  if (mode === 'delimiter') {
    const delimiter = canonicalBase64(value.delimiter_base64, MAX_TCP_DELIMITER_BASE64_CHARS, MAX_TCP_DELIMITER_BYTES, 'tcp_framing_mode_fields');
    if (!delimiter.length) throw refuse('tcp_framing_mode_fields');
    return { ...flags, mode, delimiter };
  }
  if (mode === 'byte_count') {
    const frameBytes = value.frame_bytes;
    if (typeof frameBytes !== 'number' || !Number.isSafeInteger(frameBytes) || frameBytes < 1 || frameBytes > MAX_TCP_FRAME_BYTES) throw refuse('tcp_framing_mode_fields');
    return { ...flags, mode, frameBytes };
  }
  return { ...flags, mode };
}
