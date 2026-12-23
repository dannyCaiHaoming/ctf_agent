import type { ModelCallRecord } from '../../../apps/launcher/src/model-reliability.js';

/** A completed primary call of session `child` with no usage observed; callers override what the case is about. */
export const modelCallRecord = (admitNo: number, over: Partial<ModelCallRecord> = {}): ModelCallRecord => ({
  admitNo, sessionID: 'child', role: 'domain-solver', provider: 'p', model: 'm', userMessageID: `u${admitNo}`, assistantMessageID: null,
  startedAt: 0, firstActivityAt: null, lastActivityAt: 0, endedAt: 1, durationMs: 1, outcome: 'completed', timeoutSource: 'none',
  providerErrorClass: null, httpStatusCode: null, retryAttempts: 0, cancelled: false, finish: 'stop',
  observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null },
  promptUsage: { availability: 'unavailable', cacheRead: null, cacheWrite: null, promptTokens: null },
  requestMaxTokens: { availability: 'unobserved', hostCap: null, engineMaxTokens: null, effectiveMaxTokens: null },
  requestKind: 'primary', ...over
});

export const reportedPromptUsage = (promptTokens: number) => ({ availability: 'reported' as const, cacheRead: 0, cacheWrite: null, promptTokens });
