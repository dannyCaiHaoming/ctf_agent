// 無狀態的判讀與淨化函式：只看傳入值，不碰控制器狀態與引擎。
import { createHash } from 'node:crypto';
import { isContextOverflow, type AssistantMessage } from '@earendil-works/pi-ai';
import type { GateTimeoutSource } from './types.js';

export type JsonObject = Record<string, unknown>;
export const isPlainObject = (v: unknown): v is JsonObject => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
export const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
export const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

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

/** UTF-8 安全截斷：不切開多位元組字元，保留下來的文字一定合法。 */
export const truncateUtf8 = (text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } => {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false, bytes: buffer.length };
  let end = maxBytes;
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true, bytes: buffer.length };
};

// -- 模型回應事實（只回白名單欄位，錯誤訊息原文不離開 Worker）---------------------------------------------------------

/** 與宿主訊息正規化使用同一張對照，`model.event` 與匯出的訊息清單才不會互相矛盾。 */
const FINISH: Partial<Record<AssistantMessage['stopReason'], string>> = {
  stop: 'stop', length: 'length', toolUse: 'tool-calls', error: 'error', aborted: 'error', deferred: 'other'
};
export const finishOf = (stopReason: AssistantMessage['stopReason']) => FINISH[stopReason];

/**
 * 供應商沒回報（Pi 留下全 0 佔位）或任何欄位非法時整筆視為 unavailable，不以 0 代替；
 * Pi 的 `output` 已含 reasoning，投影時扣除避免重複計費。
 */
export const usageTokens = (usage: unknown): { input: number; output: number; reasoning: number; cache: { read: number; write: number } } | undefined => {
  if (typeof usage !== 'object' || usage === null) return undefined;
  const { input, output, cacheRead, cacheWrite, reasoning = 0 } = usage as JsonObject;
  if (!counter(input) || !counter(output) || !counter(cacheRead) || !counter(cacheWrite) || !counter(reasoning)) return undefined;
  if (input + output + cacheRead + cacheWrite + reasoning === 0) return undefined;
  return { input, output: Math.max(0, output - reasoning), reasoning, cache: { read: cacheRead, write: cacheWrite } };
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

/** 只有 4xx／5xx 算錯誤狀態碼；串流中途失敗時 HTTP 狀態仍是 200。 */
const errorStatus = (status: number | undefined) => status !== undefined && Number.isSafeInteger(status) && status >= 400 && status <= 599 ? status : undefined;

export interface FailureFacts { errorName: string; statusCode?: number; hint?: string; timeoutHint?: true }

/** 已准入呼叫的失敗事實：名稱白名單、狀態碼、分類線索；gate 計時到期另標 `timeoutHint`。 */
export const failureFacts = (message: AssistantMessage, outcome: { httpStatusCode?: number; timeoutSource?: GateTimeoutSource }, contextWindow?: number): FailureFacts => {
  const status = errorStatus(outcome.httpStatusCode);
  const withStatus = status !== undefined ? { statusCode: status } : {};
  if (outcome.timeoutSource) return { errorName: 'APIError', ...withStatus, hint: 'timeout', timeoutHint: true };
  const text = message.errorMessage?.slice(0, 2000);
  const errorName = message.stopReason === 'aborted' ? 'MessageAbortedError'
    : status === 401 || status === 403 ? 'ProviderAuthError'
    : isContextOverflow(message, contextWindow) ? 'ContextOverflowError'
    : /content[-_ ]?filter/i.test(text ?? '') ? 'ContentFilterError'
    : 'APIError';
  const hint = message.stopReason === 'aborted' ? undefined : retryHint(text);
  return { errorName, ...withStatus, ...(hint ? { hint } : {}) };
};
