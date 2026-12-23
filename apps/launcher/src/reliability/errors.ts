// provider 錯誤的白名單分類與逾時線索。
// 事件解析與 tracker 都用；safeStatusCode 放這裡是為了不與 events 互相匯入。

export const PROVIDER_ERROR_CLASSES = ['auth', 'rate_limit', 'server_error', 'client_error', 'context_overflow', 'content_filter',
  'output_length', 'network_or_timeout', 'aborted', 'unknown'] as const;
export type ProviderErrorClass = typeof PROVIDER_ERROR_CLASSES[number];

const HINT_PATTERNS: Array<[RegExp, ProviderErrorClass]> = [
  [/context[ _-]?(?:overflow|length|window)|maximum context|too many tokens|prompt is too long/i, 'context_overflow'],
  [/content[ _-]?filter|safety system|moderation/i, 'content_filter'],
  [/rate[ _-]?limit|too many requests|quota/i, 'rate_limit'],
  [/^auth$|unauthori[sz]ed|forbidden|invalid api key|authentication/i, 'auth'],
  [/time[ _-]?d? ?out|timeout|etimedout|econnreset|econnrefused|socket|network|fetch failed|terminated|sse read/i, 'network_or_timeout'],
  [/server[ _-]?error|overloaded|unavailable|bad gateway|internal/i, 'server_error'],
  [/client[ _-]?error/i, 'client_error'],
  [/output[ _-]?length/i, 'output_length'],
  [/abort/i, 'aborted']
];

/** Explicit timeout evidence (distinct from non-timeout network resets like ECONNRESET or `SSE read failed: ECONNRESET`); never matches the enum string `network_or_timeout`. */
const EXPLICIT_TIMEOUT_HINT = /time[ _-]?d?\s*out|etimedout|\btimeout\b/i;
export const isExplicitTimeoutHint = (v: unknown): boolean => typeof v === 'string' && v !== 'network_or_timeout' && EXPLICIT_TIMEOUT_HINT.test(v.slice(0, 2000));

/** Whitelisted classification; the hint is only matched, never stored or echoed. */
export function classifyProviderError(errorName: unknown, statusCode: unknown, messageHint?: unknown): ProviderErrorClass {
  switch (errorName) {
    case 'ProviderAuthError': return 'auth';
    case 'ContextOverflowError': return 'context_overflow';
    case 'ContentFilterError': return 'content_filter';
    case 'MessageOutputLengthError': return 'output_length';
    case 'MessageAbortedError': return 'aborted';
  }
  const code = safeStatusCode(statusCode);
  if (code !== null) {
    if (code === 401 || code === 403) return 'auth';
    if (code === 429) return 'rate_limit';
    if (code === 408 || code === 504) return 'network_or_timeout';
    if (code === 413) return 'context_overflow';
    if (code >= 500) return 'server_error';
    if (code >= 400) return 'client_error';
  }
  if (typeof messageHint === 'string' && messageHint) {
    const hint = messageHint.slice(0, 2000);
    for (const [pattern, cls] of HINT_PATTERNS) if (pattern.test(hint)) return cls;
  }
  return 'unknown';
}

export function safeStatusCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;
}
