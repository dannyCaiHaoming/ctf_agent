// callback.create 參數的封閉欄位解析與驗證。
// 在任何額度保留或 backend 呼叫之前拒絕不合法輸入，不持有狀態。

import {
  CallbackRefused, MAX_STATIC_HTTP_BODY_BYTES, MAX_STATIC_HTTP_ROUTES, MAX_TCP_DELIMITER_BYTES, MAX_TCP_FRAME_BYTES, type HttpStaticResponse,
  type HttpStaticRoute, type TcpFraming
} from './types.js';

const STATIC_ROUTE_PATH = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const MAX_TCP_DELIMITER_BASE64_CHARS = Math.ceil(MAX_TCP_DELIMITER_BYTES / 3) * 4;
const MAX_STATIC_HTTP_BODY_BASE64_CHARS = Math.ceil(MAX_STATIC_HTTP_BODY_BYTES / 3) * 4;
/** Strict ASCII MIME type, no whitespace; an optional `charset` parameter only. */
const STATIC_CONTENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}(?:; ?charset=[A-Za-z0-9._-]{1,32})?$/;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Closed top-level keys of `callback.create`. */
export const CREATE_KEYS: ReadonlySet<string> = new Set(['protocol', 'label', 'responses', 'tcp_framing', 'http_response', 'http_routes']);

/** A plain object holding only `keys`; every refusal is the fixed code `argument`. */
function closedObject(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new CallbackRefused('argument');
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new CallbackRefused('argument');
  if (Object.keys(raw).some(k => !keys.includes(k))) throw new CallbackRefused('argument');
  return raw as Record<string, unknown>;
}

/** Strict canonical base64 (re-encoding gives the same text) within the character and decoded byte limits. */
function canonicalBase64(encoded: unknown, maxChars: number, maxBytes: number): Buffer {
  if (typeof encoded !== 'string' || encoded.length > maxChars || !CANONICAL_BASE64.test(encoded)) throw new CallbackRefused('argument');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxBytes || bytes.toString('base64') !== encoded) throw new CallbackRefused('argument');
  return bytes;
}

/** Status, content type and body shared by `http_response` and each `http_routes` entry. */
function parseStaticReply(value: Record<string, unknown>): HttpStaticResponse {
  const status = value.status === undefined ? 200 : value.status;
  if (status !== 200 && status !== 404) throw new CallbackRefused('argument');
  const contentType = value.content_type === undefined ? 'application/octet-stream' : value.content_type;
  if (typeof contentType !== 'string' || !STATIC_CONTENT_TYPE.test(contentType)) throw new CallbackRefused('argument');
  return { status, contentType, body: canonicalBase64(value.body_base64, MAX_STATIC_HTTP_BODY_BASE64_CHARS, MAX_STATIC_HTTP_BODY_BYTES) };
}

/** Validates the closed `http_response` object (G §5.5 opt-in). */
export function parseHttpResponse(raw: unknown): HttpStaticResponse {
  return parseStaticReply(closedObject(raw, ['status', 'content_type', 'body_base64']));
}

/** Validates the closed `http_routes` table (V8 §2.1.3): unique plain paths, decoded bodies capped in total. */
export function parseHttpRoutes(raw: unknown): HttpStaticRoute[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STATIC_HTTP_ROUTES) throw new CallbackRefused('argument');
  const routes: HttpStaticRoute[] = [];
  let total = 0;
  for (const item of raw) {
    const value = closedObject(item, ['path', 'status', 'content_type', 'body_base64']);
    const path = value.path;
    if (typeof path !== 'string' || !STATIC_ROUTE_PATH.test(path) || path.includes('//') ||
      path.split('/').some(segment => segment === '.' || segment === '..') || routes.some(r => r.path === path)) throw new CallbackRefused('argument');
    const reply = parseStaticReply(value);
    total += reply.body.length;
    if (total > MAX_STATIC_HTTP_BODY_BYTES) throw new CallbackRefused('argument');
    routes.push({ path, ...reply });
  }
  return routes;
}

/** Validates the closed `tcp_framing` object (V8 §2.1.2); mode-specific keys are required in their mode and refused elsewhere. */
export function parseTcpFraming(raw: unknown): TcpFraming {
  const value = closedObject(raw, ['mode', 'delimiter_base64', 'frame_bytes', 'send_first_on_connect', 'close_after_last']);
  const flag = (input: unknown): boolean => {
    if (input !== undefined && typeof input !== 'boolean') throw new CallbackRefused('argument');
    return input === true;
  };
  const flags = { sendFirstOnConnect: flag(value.send_first_on_connect), closeAfterLast: flag(value.close_after_last) };
  const mode = value.mode === undefined ? 'chunk' : value.mode;
  if (mode !== 'chunk' && mode !== 'delimiter' && mode !== 'byte_count') throw new CallbackRefused('argument');
  if ((mode !== 'delimiter' && value.delimiter_base64 !== undefined) || (mode !== 'byte_count' && value.frame_bytes !== undefined)) throw new CallbackRefused('argument');
  if (mode === 'delimiter') {
    const delimiter = canonicalBase64(value.delimiter_base64, MAX_TCP_DELIMITER_BASE64_CHARS, MAX_TCP_DELIMITER_BYTES);
    if (!delimiter.length) throw new CallbackRefused('argument');
    return { ...flags, mode, delimiter };
  }
  if (mode === 'byte_count') {
    const frameBytes = value.frame_bytes;
    if (typeof frameBytes !== 'number' || !Number.isSafeInteger(frameBytes) || frameBytes < 1 || frameBytes > MAX_TCP_FRAME_BYTES) throw new CallbackRefused('argument');
    return { ...flags, mode, frameBytes };
  }
  return { ...flags, mode };
}
