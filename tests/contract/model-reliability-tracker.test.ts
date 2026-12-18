import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ENGINE_RETRY_GRACE_MIN_IDLE_MS, ENGINE_RETRY_GRACE_MS, ModelReliabilityTracker, NON_STREAM_PART_TYPES, parseModelEvent, TOOL_CALL_DELTA,
  classifyProviderError, effectiveModelReliability, isValidReportedUsage, PROVIDER_ERROR_CLASSES, type ModelReliabilityConfig
} from '../../apps/launcher/src/model-reliability.js';
import { summarizeUsage } from '../../apps/launcher/src/control-service.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { createPluginHarness, settle, type PluginHarness } from './helpers/v2-plugin-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// Model reliability tracker and plugin events (V17-P5b): synthetic events and explicit clocks only; no model, no container, no network.
const SECRET = 'fictional-reliability-secret-0123456789';
let dir: string;
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.useRealTimers(); } });
beforeEach(() => { dir = temp.tempDir('model-reliability-'); });

const cfg = (over: Partial<ModelReliabilityConfig> = {}): ModelReliabilityConfig =>
  ({ modelRequestTimeoutMs: 6000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 3000, maxProviderRetries: 0, maxChildReliabilityStops: 2, ...over });
const tracker = (over: Partial<ModelReliabilityConfig> = {}) => {
  const settled: unknown[] = [], retries: unknown[] = [];
  const t = new ModelReliabilityTracker(cfg(over), { onSettled: r => settled.push(r), onRetry: r => retries.push(r) });
  return { t, settled, retries };
};
const start = (t: ModelReliabilityTracker, now = 0, sessionID = 'root', admitNo = 1, userMessageID = 'u1') =>
  t.start({ admitNo, sessionID, role: 'coordinator', provider: 'mock', model: 'mock-model', userMessageID }, now);
const activity = (t: ModelReliabilityTracker, now: number, messageID?: string, sessionID = 'root') => t.event(sessionID, { kind: 'stream_activity', ...(messageID ? { messageID } : {}), partType: 'text' }, now);
const message = (t: ModelReliabilityTracker, now: number, info: Record<string, unknown>, sessionID = 'root') => t.event(sessionID, parseModelEvent({ kind: 'message', ...info })!, now);
const call = (t: ModelReliabilityTracker, admitNo = 1) => t.snapshot().find(r => r.admitNo === admitNo)!;

describe('ModelReliabilityTracker: the seven scenarios', () => {
  it('normal: completion with reported usage settles completed and never stops the run', () => {
    const { t } = tracker();
    start(t, 0);
    message(t, 10, { messageID: 'a1', parentID: 'u1', created: 10 });
    activity(t, 20, 'a1');
    message(t, 50, { messageID: 'a1', parentID: 'u1', created: 10, completed: 50, finish: 'stop', tokens: { input: 120, output: 8, reasoning: 0 } });
    expect(t.check({}, 100_000)).toBeUndefined();
    expect(call(t)).toMatchObject({ outcome: 'completed', timeoutSource: 'none', assistantMessageID: 'a1', firstActivityAt: 20, durationMs: 50, finish: 'stop',
      observedUsage: { availability: 'reported', input: 120, output: 8, reasoning: 0 } });
  });

  it('slow_normal: delayed but progressing stream is not stopped before completion', () => {
    const { t } = tracker({ modelStreamIdleTimeoutMs: 2000 });
    start(t, 0);
    for (const at of [500, 1000, 1500]) expect(t.check({}, at)).toBeUndefined();
    activity(t, 1200); expect(t.check({}, 1900)).toBeUndefined();
    activity(t, 1600); activity(t, 2000);
    expect(t.check({}, 3500)).toBeUndefined();
    message(t, 2100, { messageID: 'a1', parentID: 'u1', completed: 2100, tokens: { input: 1, output: 2, reasoning: 0 } });
    expect(call(t)).toMatchObject({ outcome: 'completed', durationMs: 2100, firstActivityAt: 1200, observedUsage: { availability: 'reported' } });
  });

  it('request_timeout: a progressing stream past the request limit stops with model_request_timeout', () => {
    const { t, settled } = tracker({ modelRequestTimeoutMs: 2000, modelStreamIdleTimeoutMs: 1500 });
    start(t, 0);
    for (let at = 100; at < 2000; at += 400) { activity(t, at); expect(t.check({}, at)).toBeUndefined(); }
    expect(t.check({}, 2000)).toBe('model_request_timeout');
    expect(call(t)).toMatchObject({ outcome: 'request_timeout', timeoutSource: 'request_timeout', firstActivityAt: 100, providerErrorClass: null,
      observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null } });
    expect(settled).toHaveLength(1);
  });

  it('stream_stalled: no progress after the first chunk stops with model_stream_stalled (host watchdog or engine chunk timeout)', () => {
    const watchdog = tracker({ modelRequestTimeoutMs: 10000, modelStreamIdleTimeoutMs: 1500 }).t;
    start(watchdog, 0); activity(watchdog, 100);
    expect(watchdog.check({}, 1599)).toBeUndefined();
    expect(watchdog.check({}, 1600)).toBe('model_stream_stalled');
    expect(call(watchdog)).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', firstActivityAt: 100 });
    // Engine chunkTimeout first: OpenCode 1.19.3 retries with an SSE read timeout; after first activity that is a stall, not a provider error.
    const engine = tracker({ modelRequestTimeoutMs: 10000, modelStreamIdleTimeoutMs: 1500 }).t;
    start(engine, 0); activity(engine, 100); activity(engine, 400);
    engine.event('root', parseModelEvent({ kind: 'status', status: 'retry', attempt: 1, next: 5000, hint: 'SSE read timed out' })!, 1650);
    expect(engine.check({}, 1700)).toBe('model_stream_stalled');
    expect(call(engine)).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', retryAttempts: 1, providerErrorClass: 'network_or_timeout' });
  });

  it('provider_error: a retry beyond maxProviderRetries stops with provider_error and a whitelisted class', () => {
    const { t, retries } = tracker({ modelRequestTimeoutMs: 8000, modelStreamIdleTimeoutMs: 4000 });
    start(t, 0);
    t.event('root', parseModelEvent({ kind: 'retry_part', messageID: 'a1', attempt: 1, errorName: 'APIError', statusCode: 503, isRetryable: true })!, 100);
    expect(t.check({}, 150)).toBe('provider_error');
    expect(call(t)).toMatchObject({ outcome: 'provider_error', timeoutSource: 'provider_retry_limit', providerErrorClass: 'server_error', httpStatusCode: 503, retryAttempts: 1 });
    expect(retries).toEqual([{ admitNo: 1, sessionID: 'root', attempt: 1, providerErrorClass: 'server_error', httpStatusCode: 503 }]);
    // Status-only retry (what OpenCode 1.19.3 publishes for a retried 503): class from the hint, status code stays unknown (null), never invented.
    const statusOnly = tracker().t;
    start(statusOnly, 0);
    expect(statusOnly.check({ root: { type: 'retry', attempt: 1, message: 'upstream unavailable', next: 9 } }, 200)).toBe('provider_error');
    expect(call(statusOnly)).toMatchObject({ providerErrorClass: 'server_error', httpStatusCode: null });
    // Retries within the limit do not stop the run.
    const tolerant = tracker({ maxProviderRetries: 2 }).t;
    start(tolerant, 0);
    tolerant.event('root', parseModelEvent({ kind: 'status', status: 'retry', attempt: 2, hint: 'overloaded' })!, 100);
    expect(tolerant.check({}, 200)).toBeUndefined();
    tolerant.event('root', parseModelEvent({ kind: 'status', status: 'retry', attempt: 3, hint: 'overloaded' })!, 300);
    expect(tolerant.check({}, 400)).toBe('provider_error');
    // A direct non-retried provider error (e.g. auth) also stops, with its class.
    const auth = tracker().t;
    start(auth, 0);
    message(auth, 50, { messageID: 'a1', parentID: 'u1', errorName: 'ProviderAuthError', completed: 60 });
    expect(auth.check({}, 100)).toBe('provider_error');
    expect(call(auth)).toMatchObject({ outcome: 'provider_error', timeoutSource: 'none', providerErrorClass: 'auth' });
  });

  it('user_cancel: finalizeAll(user_cancelled) marks every open call cancelled', () => {
    const { t } = tracker({ modelRequestTimeoutMs: 10000, modelStreamIdleTimeoutMs: 8000 });
    start(t, 0);
    t.finalizeAll('user_cancelled', 500);
    expect(call(t)).toMatchObject({ outcome: 'cancelled', cancelled: true, timeoutSource: 'none', durationMs: 500, observedUsage: { availability: 'unavailable' } });
    expect(t.summary('cancelled', 'user_cancelled')).toMatchObject({ cancelled: true, cancelledCalls: 1, finalFailureCategory: 'user_cancelled', finalTaskState: 'cancelled' });
    expect(t.check({}, 100_000)).toBeUndefined();
  });

  it('overall_deadline: finalizeAll(deadline) attributes the open call to the overall deadline', () => {
    const { t } = tracker({ modelRequestTimeoutMs: 12000, modelStreamIdleTimeoutMs: 3000 });
    start(t, 0); activity(t, 50); activity(t, 450);
    t.finalizeAll('deadline', 2500);
    expect(call(t)).toMatchObject({ outcome: 'deadline_exceeded', timeoutSource: 'overall_deadline', firstActivityAt: 50 });
    expect(t.summary('deadline_exceeded', 'deadline')).toMatchObject({ finalFailureCategory: 'overall_deadline', outcomeCounts: { deadline_exceeded: 1 },
      timeoutSourceCounts: { overall_deadline: 1 }, maxCallDurationMs: 2500, totalAdmittedCalls: 1 });
  });
});

describe('ModelReliabilityTracker: ordering, late events and slow tools', () => {
  it('locks the reason by priority across calls and never rewrites it afterwards', () => {
    const { t } = tracker({ modelRequestTimeoutMs: 2000, modelStreamIdleTimeoutMs: 1000 });
    start(t, 0, 'child', 1); start(t, 900, 'root', 2);
    activity(t, 950, undefined, 'root');
    t.event('child', parseModelEvent({ kind: 'status', status: 'retry', attempt: 1, hint: 'server error' })!, 1000);
    // At 2100: child crossed both the stall limit (at 1000) and request (2000); root crossed the stall limit at 1950.
    expect(t.check({}, 2100)).toBe('model_stream_stalled');
    t.event('root', parseModelEvent({ kind: 'session_error', errorName: 'APIError', statusCode: 401 })!, 2200);
    expect(t.check({}, 10_000)).toBe('model_stream_stalled');
  });

  it('a late or out-of-order message.updated only backfills usage/finish, never the settled outcome', () => {
    const { t } = tracker();
    start(t, 0);
    message(t, 10, { messageID: 'a1', parentID: 'u1', created: 10 });
    t.finalizeAll('deadline', 100);
    message(t, 150, { messageID: 'a1', parentID: 'u1', created: 10, completed: 150, errorName: 'MessageAbortedError', tokens: { input: 0, output: 0, reasoning: 0 } });
    expect(call(t)).toMatchObject({ outcome: 'deadline_exceeded', endedAt: 100, observedUsage: { availability: 'unavailable' } });
    message(t, 200, { messageID: 'a1', parentID: 'u1', completed: 190, finish: 'stop', tokens: { input: 5, output: 1, reasoning: 0 } });
    expect(call(t)).toMatchObject({ outcome: 'deadline_exceeded', timeoutSource: 'overall_deadline', endedAt: 100, finish: 'stop',
      observedUsage: { availability: 'reported', input: 5, output: 1, reasoning: 0 } });
    message(t, 300, { messageID: 'a1', completed: 300, tokens: { input: 9, output: 9, reasoning: 9 } });
    expect(call(t).observedUsage.input).toBe(5);
  });

  it('ignores late activity of historical and user messages for a newer, still unbound call', () => {
    const { t } = tracker({ modelRequestTimeoutMs: 6000, modelStreamIdleTimeoutMs: 1000 });
    start(t, 0, 'root', 1, 'u1');
    message(t, 10, { messageID: 'a1', parentID: 'u1' });
    t.toolStarted('root', 100);
    start(t, 200, 'root', 2, 'u2');
    activity(t, 300, 'a1'); // late part of the previous assistant message
    activity(t, 400, 'u1'); // a part of an earlier user message
    expect(call(t, 2)).toMatchObject({ firstActivityAt: null, lastActivityAt: 200, assistantMessageID: null });
    expect(t.check({}, 1199)).toBeUndefined();
    expect(t.check({}, 1200)).toBe('model_stream_stalled');
    // message.updated of the old assistant message cannot bind to the new call either.
    const second = tracker().t;
    start(second, 0, 'root', 1, 'u1'); message(second, 5, { messageID: 'a1', parentID: 'u1', completed: 50 });
    start(second, 100, 'root', 2, 'u2');
    message(second, 150, { messageID: 'a1', parentID: 'u1', completed: 160, errorName: 'APIError', statusCode: 500 });
    message(second, 170, { messageID: 'a9', parentID: 'u1' }); // parent does not match the active call
    expect(call(second, 2).assistantMessageID).toBeNull();
    expect(second.check({}, 200)).toBeUndefined();
    activity(second, 210, 'a2');
    expect(call(second, 2).firstActivityAt).toBe(210);
  });

  it('binds a call settled before any message event only on an unambiguous export match, without changing its outcome', () => {
    const { t } = tracker();
    start(t, 100_000, 'root', 1, 'u1');
    t.finalizeAll('user_cancelled', 100_100);
    const reply = (id: string, created = 100_050, tokens = { input: 0, output: 0, reasoning: 0 }) => ({ info: { id, sessionID: 'root', role: 'assistant', parentID: 'u1', time: { created }, tokens } });
    t.observeMessages('root', [reply('a1'), reply('a2')], 100_200);
    expect(call(t).assistantMessageID).toBeNull();
    t.observeMessages('root', [reply('a0', 100_000 - 61_000)], 100_200);
    expect(call(t).assistantMessageID).toBeNull();
    t.observeMessages('root', [reply('a1')], 100_200);
    expect(call(t)).toMatchObject({ assistantMessageID: 'a1', outcome: 'cancelled', observedUsage: { availability: 'unavailable' } });
    // OpenCode 1.19.3 marks a request aborted during a retry wait as completed without error and {0,0,0}: still unavailable for this call.
    t.observeMessages('root', [{ info: { ...reply('a1').info, time: { created: 100_050, completed: 100_150 } } }], 100_300);
    expect(call(t).observedUsage).toEqual({ availability: 'unavailable', input: null, output: null, reasoning: null });
    t.observeMessages('root', [{ info: { ...reply('a1', 100_050, { input: 30, output: 2, reasoning: 0 }).info, time: { created: 100_050, completed: 100_150 } } }], 100_400);
    expect(call(t).observedUsage).toEqual({ availability: 'reported', input: 30, output: 2, reasoning: 0 });
  });

  it('a tool start settles the active call as completed so a slow tool never trips the model limits', () => {
    const { t } = tracker({ modelRequestTimeoutMs: 1000, modelStreamIdleTimeoutMs: 500 });
    start(t, 0); activity(t, 100);
    t.toolStarted('root', 200);
    expect(t.check({}, 60_000)).toBeUndefined();
    expect(call(t)).toMatchObject({ outcome: 'completed', durationMs: 200 });
    activity(t, 300); // stream events after the turn left the model wait do not reopen it
    expect(call(t).lastActivityAt).toBe(100);
  });

  it('a new admission on the same session closes the previous call (completed only with a completion signal)', () => {
    const { t } = tracker();
    start(t, 0, 'root', 1, 'u1');
    start(t, 100, 'root', 2, 'u1');
    expect(call(t, 1)).toMatchObject({ outcome: 'incomplete' });
    message(t, 150, { messageID: 'a2', parentID: 'u1', created: 120 });
    t.event('root', { kind: 'status', status: 'idle' }, 200);
    expect(call(t, 2)).toMatchObject({ outcome: 'completed', assistantMessageID: 'a2' });
  });

  it('an abort that matches no host limit (e.g. task.stop of a child) is a cancellation, never a provider failure', () => {
    const { t } = tracker();
    start(t, 0, 'child');
    t.event('child', parseModelEvent({ kind: 'session_error', errorName: 'MessageAbortedError' })!, 100);
    expect(t.check({}, 200)).toBeUndefined();
    expect(call(t)).toMatchObject({ outcome: 'cancelled', cancelled: true });
  });

  it('without any configured field the tracker observes but never stops the run', () => {
    const t = new ModelReliabilityTracker(effectiveModelReliability({}));
    expect(t.enabled).toBe(false);
    start(t, 0);
    t.event('root', parseModelEvent({ kind: 'status', status: 'retry', attempt: 5, hint: 'rate limit' })!, 10);
    expect(t.check({ root: { type: 'retry', attempt: 6 } }, 10_000_000)).toBeUndefined();
    expect(call(t).retryAttempts).toBe(6);
    message(t, 20, { messageID: 'a1', parentID: 'u1', errorName: 'APIError', statusCode: 429, completed: 30 });
    expect(call(t)).toMatchObject({ outcome: 'provider_error', providerErrorClass: 'rate_limit', httpStatusCode: 429 });
    expect(t.check({}, 10_000_000)).toBeUndefined();
  });
});

describe('error classification whitelist and sanitization', () => {
  it('maps names, status codes and hints onto the fixed vocabulary', () => {
    expect(PROVIDER_ERROR_CLASSES).toEqual(['auth', 'rate_limit', 'server_error', 'client_error', 'context_overflow', 'content_filter', 'output_length', 'network_or_timeout', 'aborted', 'unknown']);
    const cases: Array<[unknown, unknown, unknown, string]> = [
      ['ProviderAuthError', undefined, undefined, 'auth'], ['ContextOverflowError', 400, undefined, 'context_overflow'], ['ContentFilterError', undefined, undefined, 'content_filter'],
      ['MessageOutputLengthError', undefined, undefined, 'output_length'], ['MessageAbortedError', undefined, undefined, 'aborted'],
      ['APIError', 401, undefined, 'auth'], ['APIError', 403, undefined, 'auth'], ['APIError', 429, undefined, 'rate_limit'], ['APIError', 408, undefined, 'network_or_timeout'],
      ['APIError', 503, undefined, 'server_error'], ['APIError', 500, undefined, 'server_error'], ['APIError', 404, undefined, 'client_error'], ['APIError', 413, undefined, 'context_overflow'],
      ['UnknownError', undefined, 'SSE read timed out', 'network_or_timeout'], [undefined, undefined, 'Too Many Requests', 'rate_limit'], [undefined, undefined, 'fetch failed', 'network_or_timeout'],
      [undefined, undefined, 'model overloaded', 'server_error'], [undefined, undefined, 'maximum context length exceeded', 'context_overflow'], [undefined, undefined, 'something odd', 'unknown'],
      ['APIError', 999, undefined, 'unknown'], [{ toString: () => 'x' }, 'x', 42, 'unknown']
    ];
    for (const [name, code, hint, cls] of cases) expect(classifyProviderError(name, code, hint), `${String(name)}/${String(code)}/${String(hint)}`).toBe(cls);
  });

  it('drops raw text, deltas and unknown fields from plugin payloads and from every exported record', () => {
    const events = [
      { kind: 'message', messageID: 'a1', parentID: 'u1', created: 1, completed: 2, finish: 'stop', errorName: 'APIError', statusCode: 503, isRetryable: true, hint: `upstream said ${SECRET}`,
        text: SECRET, error: { message: SECRET }, tokens: { input: 1, output: 1, reasoning: 0, secret: SECRET } },
      { kind: 'status', status: 'retry', attempt: 1, next: 2, hint: SECRET, message: SECRET },
      { kind: 'retry_part', messageID: 'a1', attempt: 2, errorName: `Bad ${SECRET}`, statusCode: 70000, delta: SECRET },
      { kind: 'stream_activity', messageID: SECRET.repeat(5), partType: SECRET, delta: SECRET },
      { kind: 'session_error', errorName: 'APIError', data: { message: SECRET } }
    ];
    const parsed = events.map(parseModelEvent);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    expect(parsed[0]).toEqual({ kind: 'message', messageID: 'a1', parentID: 'u1', created: 1, completed: 2, finish: 'stop', errorName: 'APIError', statusCode: 503, isRetryable: true,
      tokens: { input: 1, output: 1, reasoning: 0 } });
    expect(parsed[2]).toEqual({ kind: 'retry_part', messageID: 'a1', attempt: 2 });
    expect(parsed[3]).toEqual({ kind: 'stream_activity' });
    expect(parseModelEvent({ kind: 'other' })).toBeUndefined();
    expect(parseModelEvent({ kind: 'message' })).toBeUndefined();
    const { t } = tracker();
    start(t, 0);
    for (const event of parsed) if (event) t.event('root', event, 10);
    t.check({ root: { type: 'retry', attempt: 3, message: SECRET } }, 20);
    expect(JSON.stringify(t.snapshot())).not.toContain(SECRET);
    expect(JSON.stringify(t.summary('failed', 'provider_error'))).not.toContain(SECRET);
  });

  it('the progress ledger keeps only whitelisted model.settled / model.retry facts and knows the new terminal vocabulary', async () => {
    const ledger = new ProgressLedger({ directory: dir, runId: 'run', redactions: [SECRET] });
    await ledger.initialize();
    const base = { t: 1, at: Date.now(), sessionID: 'root', allow: true };
    ledger.append({ ...base, seq: 1, op: 'model.settled', detail: { admitNo: 1, outcome: 'request_timeout', timeoutSource: 'request_timeout', providerErrorClass: `x${SECRET}`,
      httpStatusCode: 503, retryAttempts: 0, durationMs: 2000, cancelled: false, firstActivity: true, usage: 'unavailable', message: SECRET, raw: { SECRET } } });
    ledger.append({ ...base, seq: 2, op: 'model.retry', detail: { admitNo: 1, attempt: 1, providerErrorClass: 'server_error', httpStatusCode: 'NaN', hint: SECRET } });
    ledger.append({ ...base, seq: 3, op: 'stop_marked', detail: { reason: 'model_request_timeout' } });
    await ledger.finalize({ status: 'failed', model: 'mock/mock-model', budget: { maxModelCalls: 1, maxObservableTokens: 1 }, usage: { availability: 'unavailable', observableTokens: 0, lowerBound: true } });
    const lines = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const settled = lines.find(e => e.op === 'model.settled'), retry = lines.find(e => e.op === 'model.retry');
    expect(settled).toMatchObject({ kind: 'model', status: 'failed', facts: { admitNo: 1, outcome: 'request_timeout', timeoutSource: 'request_timeout', httpStatusCode: 503,
      retryAttempts: 0, durationMs: 2000, cancelled: false, firstActivity: true, usage: 'unavailable' } });
    expect(settled.facts).not.toHaveProperty('providerErrorClass');
    expect(retry).toMatchObject({ kind: 'model', facts: { admitNo: 1, attempt: 1, providerErrorClass: 'server_error' } });
    expect(retry.facts).not.toHaveProperty('httpStatusCode');
    const all = await readFile(join(dir, 'progress.jsonl'), 'utf8') + await readFile(join(dir, 'progress.md'), 'utf8');
    expect(all).not.toContain(SECRET);
    expect(await readFile(join(dir, 'progress.md'), 'utf8')).toContain('reason=model_request_timeout（seq 3）; status=failed');
  });

  it('the plugin forwards only sanitized lifecycle facts, throttles stream activity and never reads deltas', async () => {
    const requests: Array<{ sessionID: string; operation: string; input: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ result: {} }), { status: 200 });
    });
    const h = createPluginHarness();
    await h.event('session.retry.scheduled', { sessionID: 'root', assistantMessageID: 'a1', attempt: 1, at: 99, error: { type: 'provider', status: 503, message: `upstream unavailable ${SECRET}`, response: { body: SECRET } } });
    await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1', started: 1, system: SECRET });
    await h.event('session.step.failed', { sessionID: 'root', assistantMessageID: 'a1', error: { type: 'api', status: 500, message: SECRET, response: { body: SECRET } },
      tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } }, { created: 2 });
    await h.event('session.execution.failed', { sessionID: 'root', error: { type: 'api', status: 503, message: SECRET, response: { body: SECRET } } });
    await h.event('session.text.delta', { sessionID: 'root', assistantMessageID: 'a1', delta: SECRET });
    await h.event('session.text.delta', { sessionID: 'root', assistantMessageID: 'a1', delta: SECRET });
    await h.event('session.reasoning.delta', { sessionID: 'root', assistantMessageID: 'a1', delta: SECRET });
    await h.retry({ sessionID: 'root', attempt: 2, retry: true, error: { type: 'provider', status: 503, message: SECRET } });
    await settle();
    const model = requests.filter(r => r.operation === 'model.event');
    expect(JSON.stringify(requests)).not.toContain(SECRET);
    expect(model.map(r => r.input)).toEqual([
      { kind: 'status', status: 'retry', messageID: 'a1', attempt: 1, next: 99, statusCode: 503, hint: 'server_error' },
      { kind: 'message', messageID: 'a1', created: 1 },
      { kind: 'status', status: 'busy' },
      { kind: 'message', messageID: 'a1', completed: 2, errorName: 'APIError', statusCode: 500, tokens: { input: 3, output: 4, reasoning: 0 } },
      { kind: 'session_error', errorName: 'APIError', statusCode: 500 },
      { kind: 'session_error', errorName: 'APIError', statusCode: 503 },
      { kind: 'status', status: 'idle' },
      { kind: 'stream_activity', messageID: 'a1', partType: 'delta' },
      { kind: 'retry_part', attempt: 2, statusCode: 503, errorName: 'APIError', hint: 'unknown' }
    ]);
    // The second delta and the reasoning delta fell inside the 200 ms window; one trailing report follows, still without text.
    await new Promise(resolve => setTimeout(resolve, 260));
    const trailing = requests.filter(r => r.operation === 'model.event').slice(model.length);
    expect(trailing.map(r => r.input)).toEqual([{ kind: 'stream_activity', messageID: 'a1', partType: 'reasoning' }]);
    // A failing control endpoint never blocks or throws from the event subscription.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('down'); });
    await expect(h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a2' })).resolves.toBeUndefined();
    h.dispose();
  });

  it('excludes local non-stream bookkeeping events (step start/end, tool calls, compaction) from stream_activity; tool input streaming counts', async () => {
    const requests: Array<{ operation: string; input: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { operation: string; input: unknown };
      requests.push(body);
      return new Response(JSON.stringify({ result: { recorded: true } }), { status: 200 });
    });
    const h = createPluginHarness();
    const activity = () => requests.filter(r => r.operation === 'model.event' && (r.input as { kind: string }).kind === 'stream_activity');
    await h.event('session.step.started', { sessionID: 'root', assistantMessageID: 'a1' });
    await h.event('session.step.ended', { sessionID: 'root', assistantMessageID: 'a1', finish: 'tool-calls' });
    await h.event('session.tool.called', { sessionID: 'root', assistantMessageID: 'a1', id: 't1', input: {} });
    await h.event('session.tool.success', { sessionID: 'root', assistantMessageID: 'a1', id: 't1', content: [] });
    await h.event('session.compaction.ended', { sessionID: 'root' });
    await h.event('session.execution.succeeded', { sessionID: 'root' });
    await settle();
    expect(activity()).toEqual([]);
    // Streaming a tool call's input is upstream progress: reported as 'tool-call-delta' (throttled), never its content.
    await h.event('session.tool.input.started', { sessionID: 'root', assistantMessageID: 'a2', id: 't2', name: 'bash' });
    await h.event('session.tool.input.delta', { sessionID: 'root', assistantMessageID: 'a2', id: 't2', delta: SECRET });
    await new Promise(resolve => setTimeout(resolve, 260));
    expect(activity().map(r => r.input)).toEqual([{ kind: 'stream_activity', messageID: 'a2', partType: 'tool-call-delta' }, { kind: 'stream_activity', messageID: 'a2', partType: 'tool-call-delta' }]);
    expect(JSON.stringify(requests)).not.toContain(SECRET);
    h.dispose();

    const { t } = tracker({ modelRequestTimeoutMs: 5000, modelStreamIdleTimeoutMs: 1000, maxProviderRetries: 0 });
    start(t, 100);
    for (const partType of ['step-start', 'step-finish', 'tool', 'snapshot', 'patch', 'compaction']) {
      t.event('root', { kind: 'stream_activity', messageID: 'a1', partType }, 150);
    }
    expect(call(t)).toMatchObject({ firstActivityAt: null, lastActivityAt: 100 });
    t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'reasoning' }, 400);
    expect(call(t)).toMatchObject({ firstActivityAt: 400, lastActivityAt: 400 });
  });
});

describe('shared usage criterion', () => {
  it('excludes unfinished/aborted {0,0,0} placeholders and keeps a cleanly completed zero', () => {
    expect(isValidReportedUsage({ tokens: { input: 0, output: 0, reasoning: 0 }, time: { completed: 5 } })).toBe(true);
    expect(isValidReportedUsage({ tokens: { input: 0, output: 0, reasoning: 0 }, time: { completed: 5 }, error: { name: 'MessageAbortedError' } })).toBe(false);
    expect(isValidReportedUsage({ tokens: { input: 0, output: 0, reasoning: 0 }, time: {} })).toBe(false);
    expect(isValidReportedUsage({ tokens: { input: 7, output: 0, reasoning: 0 }, time: {}, error: { name: 'MessageAbortedError' } })).toBe(true);
    expect(isValidReportedUsage({ tokens: { input: -1, output: 0, reasoning: 0 }, time: { completed: 1 } })).toBe(false);
    expect(isValidReportedUsage({ tokens: { input: Number.NaN, output: 0, reasoning: 0 }, time: { completed: 1 } })).toBe(false);
    expect(isValidReportedUsage({ time: { completed: 1 } })).toBe(false);
  });

  it('summarizeUsage uses the same criterion: an aborted zero stays unavailable and incomplete', () => {
    const aborted = { info: { id: 'a', role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0 }, error: { name: 'MessageAbortedError' }, time: { completed: 2 } } };
    const unfinished = { info: { id: 'b', role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0 }, time: {} } };
    const zero = { info: { id: 'c', role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0 }, time: { completed: 2 } } };
    expect(summarizeUsage([aborted, unfinished])).toMatchObject({ availability: 'unavailable', input: 0, incomplete: true });
    expect(summarizeUsage([zero])).toMatchObject({ availability: 'reported', input: 0, incomplete: false });
    expect(summarizeUsage([aborted, zero])).toMatchObject({ availability: 'reported', incomplete: true });
  });
});

describe('V4 §2.5 ModelReliabilityTracker.checkDetailed: graded decision', () => {
  const opts = { rootSessionId: 'root' };
  const startChild = (t: ModelReliabilityTracker, sessionID: string, admitNo: number, now = 0) =>
    t.start({ admitNo, sessionID, role: 'domain-solver', provider: 'mock', model: 'mock-model', userMessageID: `u-${sessionID}` }, now);

  type Trigger = (t: ModelReliabilityTracker) => number;
  const cases: Array<[string, string, string, Partial<ModelReliabilityConfig>, Trigger]> = [
    ['model_request_timeout', 'request_timeout', 'request_timeout', { modelStreamIdleTimeoutMs: null }, () => 6000],
    ['model_stream_stalled', 'stream_stalled', 'stream_idle_timeout', {}, t => { activity(t, 100, undefined, 'child'); return 3100; }],
    ['provider_error', 'provider_error', 'provider_retry_limit', {}, t => {
      t.event('child', parseModelEvent({ kind: 'retry_part', attempt: 1, errorName: 'APIError', statusCode: 503 })!, 50); return 60; }]
  ];
  it.each(cases)('a child %s is isolated without locking the run; the root call keeps running', (reason, outcome, timeoutSource, over, trigger) => {
    const { t, settled } = tracker(over);
    start(t, 1000);
    startChild(t, 'child', 2);
    const at = trigger(t);
    activity(t, at - 10);
    expect(t.checkDetailed({}, at, opts)).toEqual({ action: 'isolate_child', reason, sessionID: 'child', admitNo: 2 });
    expect(call(t, 2)).toMatchObject({ outcome, timeoutSource, observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null } });
    expect(call(t, 1)).toMatchObject({ outcome: null });
    expect(settled).toHaveLength(1);
    // Settled and out of the active set: the next tick neither counts it again nor stops the run.
    expect(t.checkDetailed({}, at + 1, opts)).toBeUndefined();
    expect(t.check({}, at + 1)).toBeUndefined();
    expect(t.summary('running', null)).toMatchObject({ childIsolatedStops: 1, failedCalls: 1 });
    // The root request still stops the run with the V3 behavior, and the lock holds.
    const rootStop = t.checkDetailed({}, 7000, opts);
    expect(rootStop).toMatchObject({ action: 'stop_run', sessionID: 'root', admitNo: 1 });
    expect(t.checkDetailed({}, 7001, opts)).toEqual(rootStop);
    expect(t.summary('failed', rootStop!.reason)).toMatchObject({ childIsolatedStops: 1 });
  });

  it('a root failure always stops the run, also when no child was isolated', () => {
    const { t } = tracker({ modelStreamIdleTimeoutMs: null });
    start(t, 0);
    startChild(t, 'child', 2, 5000);
    expect(t.checkDetailed({}, 6000, opts)).toEqual({ action: 'stop_run', reason: 'model_request_timeout', sessionID: 'root', admitNo: 1 });
    expect(t.summary('failed', 'model_request_timeout').childIsolatedStops).toBe(0);
  });

  it('escalates to a run stop once maxChildReliabilityStops isolations are used and keeps the lock', () => {
    const { t } = tracker({ modelStreamIdleTimeoutMs: null });
    startChild(t, 'c1', 1, 0); startChild(t, 'c2', 2, 0); startChild(t, 'c3', 3, 0);
    expect(t.checkDetailed({}, 6000, opts)).toMatchObject({ action: 'isolate_child', sessionID: 'c1' });
    expect(t.checkDetailed({}, 6000, opts)).toMatchObject({ action: 'isolate_child', sessionID: 'c2' });
    expect(t.checkDetailed({}, 6000, opts)).toEqual({ action: 'stop_run', reason: 'model_request_timeout', sessionID: 'c3', admitNo: 3 });
    startChild(t, 'c4', 4, 6000);
    expect(t.checkDetailed({}, 6001, opts)).toEqual({ action: 'stop_run', reason: 'model_request_timeout', sessionID: 'c3', admitNo: 3 });
    expect(t.check({}, 6001)).toBe('model_request_timeout');
    expect(t.summary('failed', 'model_request_timeout').childIsolatedStops).toBe(2);
  });

  it('maxChildReliabilityStops 0 stops the run at the first child failure', () => {
    const { t } = tracker({ maxChildReliabilityStops: 0, modelStreamIdleTimeoutMs: null });
    startChild(t, 'child', 1);
    expect(t.checkDetailed({}, 6000, opts)).toEqual({ action: 'stop_run', reason: 'model_request_timeout', sessionID: 'child', admitNo: 1 });
    expect(t.summary('failed', 'model_request_timeout').childIsolatedStops).toBe(0);
  });

  it('check() and checkDetailed() without rootSessionId keep the V3 single-stop behavior for every session', () => {
    const a = tracker({ modelStreamIdleTimeoutMs: null }).t; startChild(a, 'child', 1);
    expect(a.check({}, 6000)).toBe('model_request_timeout');
    const b = tracker({ modelStreamIdleTimeoutMs: null }).t; startChild(b, 'child', 1);
    expect(b.checkDetailed({}, 6000)).toMatchObject({ action: 'stop_run', sessionID: 'child' });
    const off = new ModelReliabilityTracker(effectiveModelReliability({})); startChild(off, 'child', 1);
    expect(off.checkDetailed({}, 10_000_000, opts)).toBeUndefined();
    expect(off.summary('completed', 'completed').childIsolatedStops).toBe(0);
  });

  it('the progress ledger projects model.child_isolated through a whitelist', async () => {
    const ledger = new ProgressLedger({ directory: dir, runId: 'run', redactions: [SECRET] });
    await ledger.initialize();
    ledger.append({ seq: 1, t: 1, at: Date.now(), sessionID: 'child', allow: true, op: 'model.child_isolated', detail: { reason: 'child_model_stream_stalled', role: 'domain-solver',
      challenge: 'X', ref: 'r1', mode: 'background', refs: 2, isolatedStops: 1, stopState: 'stopped', sessionAbort: 'confirmed', resources: 'settled', raw: SECRET, message: SECRET } });
    ledger.append({ seq: 2, t: 2, at: Date.now(), sessionID: 'child', allow: true, op: 'model.child_isolated', detail: { reason: `forged ${SECRET}`, mode: 'other', stopState: 'x' } });
    await ledger.finalize({ status: 'completed', model: 'mock/mock-model', budget: { maxModelCalls: 1, maxObservableTokens: 1 }, usage: { availability: 'unavailable', observableTokens: 0, lowerBound: true } });
    const lines = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.op === 'model.child_isolated');
    expect(lines[0]).toMatchObject({ kind: 'model', facts: { reason: 'child_model_stream_stalled', role: 'domain-solver', challenge: 'X', ref: 'r1', mode: 'background', refs: 2,
      isolatedStops: 1, stopState: 'stopped', sessionAbort: 'confirmed', resources: 'settled' } });
    expect(Object.keys(lines[0].facts).sort()).toEqual(['challenge', 'isolatedStops', 'mode', 'reason', 'ref', 'refs', 'resources', 'role', 'sessionAbort', 'stopState']);
    expect(lines[1].facts ?? {}).toEqual({});
    expect(await readFile(join(dir, 'progress.jsonl'), 'utf8') + await readFile(join(dir, 'progress.md'), 'utf8')).not.toContain(SECRET);
  });
});

const V10_SECRET = 'fictional-v10-secret-0123456789';

describe('V10-1A / V15 live tool-argument streaming counts as stream activity', () => {
  let requests: Array<{ operation: string; input: Record<string, unknown> }>;
  let plugin: PluginHarness;
  beforeEach(() => {
    requests = [];
    vi.useFakeTimers({ now: 1_000_000 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ result: { recorded: true } }), { status: 200 });
    });
    plugin = createPluginHarness();
  });
  afterEach(() => { plugin.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const modelEvents = () => requests.filter(r => r.operation === 'model.event').map(r => r.input);
  const toolInput = (type: string, extra: Record<string, unknown> = {}) => plugin.event(type, { sessionID: 'root', assistantMessageID: 'a1', id: 'c1', ...extra });

  it('reports only the sanitized part type and adds no read of delta, input or raw', async () => {
    const touched: string[] = [];
    const data: Record<string, unknown> = { sessionID: 'root', assistantMessageID: 'a1', id: 'c1' };
    for (const key of ['delta', 'input', 'raw']) Object.defineProperty(data, key, { enumerable: true, get: () => { touched.push(key); return V10_SECRET; } });
    await plugin.event('session.tool.input.delta', data);
    expect(touched).toEqual([]);
    expect(modelEvents()).toEqual([{ kind: 'stream_activity', messageID: 'a1', partType: 'tool-call-delta' }]);
    expect(JSON.stringify(modelEvents())).not.toContain(V10_SECRET);
  });

  it('throttles repeated argument deltas like any other stream activity (started, delta and ended all count)', async () => {
    await toolInput('session.tool.input.started', { name: 'ctf_recon_note' });
    for (let i = 0; i < 4; i++) await toolInput('session.tool.input.delta', { delta: V10_SECRET });
    await toolInput('session.tool.input.ended');
    expect(modelEvents()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(modelEvents()).toEqual(Array(2).fill({ kind: 'stream_activity', messageID: 'a1', partType: 'tool-call-delta' }));
  });

  it.each([
    ['called', 'session.tool.called', { input: { value: V10_SECRET } }], ['success', 'session.tool.success', { content: [{ type: 'text', text: V10_SECRET }] }],
    ['failed', 'session.tool.failed', { error: { message: V10_SECRET } }], ['called without input', 'session.tool.called', {}], ['success without content', 'session.tool.success', {}]
  ])('stays silent (no stream activity) for tool lifecycle event %s', async (_name, type, extra) => {
    await toolInput(type, extra);
    await vi.advanceTimersByTimeAsync(1000);
    expect(modelEvents()).toEqual([]);
  });

  it('keeps local bookkeeping events excluded', async () => {
    for (const type of ['session.step.ended', 'session.compaction.ended', 'session.agent.selected', 'session.created'])
      await plugin.event(type, { sessionID: 'root', assistantMessageID: 'a1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(modelEvents().filter(e => e.kind === 'stream_activity')).toEqual([]);
  });

  it('the host counts the forwarded event as progress without deferring the idle check; the legacy silent `tool-call` still defers', async () => {
    await toolInput('session.tool.input.delta');
    const forwarded = parseModelEvent(modelEvents()[0])!;
    expect(forwarded).toEqual({ kind: 'stream_activity', messageID: 'a1', partType: TOOL_CALL_DELTA });
    expect(NON_STREAM_PART_TYPES.has('tool')).toBe(true);
    expect(NON_STREAM_PART_TYPES.has(TOOL_CALL_DELTA)).toBe(false);
    const { t, record } = v10Tracker({ maxProviderRetries: 0 });
    t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool' }, 50_000);
    expect(record()).toMatchObject({ firstActivityAt: null, lastActivityAt: 0 });
    t.event('root', forwarded, 60_000);
    expect(record()).toMatchObject({ firstActivityAt: 60_000, lastActivityAt: 60_000 });
    // v2.5.1 streams argument deltas live: the host idle check stays active during argument streaming.
    expect(t.check(undefined, 60_000 + IDLE - 1)).toBeUndefined();
    expect(t.check(undefined, 60_000 + IDLE)).toBe('model_stream_stalled');
    // Legacy 1.19.3 `tool-call` activity (no further deltas) defers to the engine chunkTimeout + host request limit.
    const legacy = v10Tracker({ maxProviderRetries: 0 });
    legacy.t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool-call' }, 60_000);
    expect(legacy.t.check(undefined, 60_000 + IDLE + 30_000)).toBeUndefined();
    expect(legacy.t.check(undefined, 360_000)).toBe('model_request_timeout');
  });

  it('re-enables host idle check after a retry or non-tool-call stream activity, and ignores duplicate retry polls', () => {
    const { t, activity, retry, record } = v10Tracker();
    t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool-call' }, 10_000);
    expect(t.check(undefined, 10_000 + IDLE + ENGINE_RETRY_GRACE_MS + 10_000)).toBeUndefined();
    // Allowed retry clears streamingToolCall and resets lastActivityAt once.
    retry(1, 120_000);
    expect(record().lastActivityAt).toBe(120_000);
    // Repeated status poll for the same attempt does not extend lastActivityAt.
    expect(t.check({ root: { type: 'retry', attempt: 1, message: 'SSE read timed out' } }, 150_000)).toBeUndefined();
    expect(record().lastActivityAt).toBe(120_000);
    // Host idle check is active again and fires at 120_000 + IDLE + ENGINE_RETRY_GRACE_MS.
    expect(t.check(undefined, 120_000 + IDLE + ENGINE_RETRY_GRACE_MS - 1)).toBeUndefined();
    expect(t.check(undefined, 120_000 + IDLE + ENGINE_RETRY_GRACE_MS)).toBe('model_stream_stalled');
    // Non-tool-call activity also re-enables host idle watch.
    const t2 = v10Tracker({ maxProviderRetries: 0 });
    t2.t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool-call' }, 1_000);
    t2.activity(5_000);
    expect(t2.t.check(undefined, 5_000 + IDLE)).toBe('model_stream_stalled');
  });
});

const IDLE = 90_000;
const CONFIG: ModelReliabilityConfig = { modelRequestTimeoutMs: 360_000, modelHeaderTimeoutMs: IDLE, modelStreamIdleTimeoutMs: IDLE, maxProviderRetries: 3, maxChildReliabilityStops: 6 };
/** One admitted call of `root` (admitNo 1) started at 0. */
function v10Tracker(over: Partial<ModelReliabilityConfig> = {}) {
  const retries: number[] = [];
  const t = new ModelReliabilityTracker({ ...CONFIG, ...over }, { onRetry: fact => retries.push(fact.attempt) });
  t.start({ admitNo: 1, sessionID: 'root', role: 'coordinator', userMessageID: 'u1' }, 0);
  const activity = (now: number) => t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'text' }, now);
  const retry = (attempt: number, now: number, extra: Record<string, unknown> = { hint: 'SSE read timed out' }) =>
    t.event('root', parseModelEvent({ kind: 'status', status: 'retry', attempt, ...extra })!, now);
  return { t, retries, activity, retry, record: () => t.snapshot()[0]! };
}

describe('V10-1B allowed retries restart the stream-idle window', () => {
  it('a retry within the limit survives the next poll and gets a full new window', () => {
    const { t, activity, retry, retries, record } = v10Tracker();
    activity(1000);
    const stalledAt = 1000 + IDLE;
    retry(1, stalledAt);
    expect(record()).toMatchObject({ retryAttempts: 1, lastActivityAt: stalledAt, outcome: null });
    // The original failure: the host killed the call a fraction of a second after the engine had started its retry.
    expect(t.check(undefined, stalledAt + ENGINE_RETRY_GRACE_MS + 600)).toBeUndefined();
    expect(t.check(undefined, stalledAt + IDLE - 1)).toBeUndefined();
    // The fresh attempt streams and completes normally.
    activity(stalledAt + 2000);
    t.event('root', parseModelEvent({ kind: 'message', messageID: 'a1', parentID: 'u1', completed: stalledAt + 3000, finish: 'stop' })!, stalledAt + 3000);
    expect(record()).toMatchObject({ outcome: 'completed', timeoutSource: 'none', retryAttempts: 1 });
    expect(retries).toEqual([1]);
  });

  it('resets for the last allowed attempt and through the polled session status and the retry part as well', () => {
    const viaPoll = v10Tracker();
    viaPoll.activity(1000);
    const late = 1000 + IDLE + ENGINE_RETRY_GRACE_MS + 600;
    expect(viaPoll.t.check({ root: { type: 'retry', attempt: 3, message: 'SSE read timed out' } }, late)).toBeUndefined();
    expect(viaPoll.record()).toMatchObject({ retryAttempts: 3, lastActivityAt: late });
    const viaPart = v10Tracker();
    viaPart.t.event('root', parseModelEvent({ kind: 'retry_part', attempt: 1, errorName: 'APIError', statusCode: 503 })!, 80_000);
    expect(viaPart.record()).toMatchObject({ retryAttempts: 1, lastActivityAt: 80_000 });
  });

  it('never moves the last activity backwards', () => {
    const { activity, retry, record } = v10Tracker();
    activity(5000);
    retry(1, 4000);
    expect(record().lastActivityAt).toBe(5000);
  });

  it('a retry beyond the limit still stops: stalled after stream activity, provider_error for an HTTP error', () => {
    const stalled = v10Tracker({ maxProviderRetries: 1 });
    stalled.activity(1000);
    stalled.retry(1, 50_000);
    stalled.retry(2, 60_000);
    expect(stalled.record().lastActivityAt).toBe(50_000);
    expect(stalled.t.check(undefined, 60_100)).toBe('model_stream_stalled');
    expect(stalled.record()).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', providerErrorClass: 'network_or_timeout' });
    const provider = v10Tracker({ maxProviderRetries: 0 });
    provider.retry(1, 2000, { statusCode: 503 });
    expect(provider.record().lastActivityAt).toBe(0);
    expect(provider.t.check(undefined, 2100)).toBe('provider_error');
    expect(provider.record()).toMatchObject({ outcome: 'provider_error', timeoutSource: 'provider_retry_limit', providerErrorClass: 'server_error' });
  });

  it('a later retry does not revive a call that already failed', () => {
    const { t, activity, retry, record } = v10Tracker();
    activity(1000);
    t.event('root', parseModelEvent({ kind: 'session_error', errorName: 'APIError', statusCode: 500 })!, 2000);
    retry(1, 3000);
    expect(record().lastActivityAt).toBe(1000);
    expect(t.check(undefined, 3100)).toBe('provider_error');
  });

  it('repeated retries stay bounded by the request limit', () => {
    const { t, activity, retry, record } = v10Tracker();
    activity(1000);
    for (const [attempt, at] of [[1, 91_000], [2, 181_000], [3, 271_000]] as const) { retry(attempt, at); expect(t.check(undefined, at + 600)).toBeUndefined(); }
    expect(t.check(undefined, 359_999)).toBeUndefined();
    expect(t.check(undefined, 360_000)).toBe('model_request_timeout');
    expect(record()).toMatchObject({ outcome: 'request_timeout', timeoutSource: 'request_timeout', retryAttempts: 3 });
  });
});

describe('V10-1B grace for the engine chunk timer', () => {
  it('uses the specified constants', () => { expect([ENGINE_RETRY_GRACE_MS, ENGINE_RETRY_GRACE_MIN_IDLE_MS]).toEqual([5_000, 10_000]); });

  /** The host limit fires exactly at last activity + idle + grace, not one millisecond earlier. */
  const expectStallAt = (t: ModelReliabilityTracker, at: number) => {
    expect(t.check(undefined, at - 1)).toBeUndefined();
    expect(t.check(undefined, at)).toBe('model_stream_stalled');
  };

  it('waits idle + grace while a retry is left, then still stops when the engine never retried', () => {
    const { t, activity, record } = v10Tracker();
    activity(1000);
    expectStallAt(t, 1000 + IDLE + ENGINE_RETRY_GRACE_MS);
    expect(record()).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', retryAttempts: 0 });
  });

  it('keeps the grace after a retry while another is left, and drops it on the last allowed attempt', () => {
    const left = v10Tracker();
    left.retry(2, 20_000);
    expectStallAt(left.t, 20_000 + IDLE + ENGINE_RETRY_GRACE_MS);
    const last = v10Tracker();
    last.retry(3, 20_000);
    expectStallAt(last.t, 20_000 + IDLE);
  });

  it('has no grace with zero retries or an idle limit below the minimum', () => {
    const none = v10Tracker({ maxProviderRetries: 0 });
    none.activity(1000);
    expectStallAt(none.t, 1000 + IDLE);
    const below = v10Tracker({ modelStreamIdleTimeoutMs: ENGINE_RETRY_GRACE_MIN_IDLE_MS - 1 });
    below.activity(1000);
    expectStallAt(below.t, 1000 + ENGINE_RETRY_GRACE_MIN_IDLE_MS - 1);
    const at = v10Tracker({ modelStreamIdleTimeoutMs: ENGINE_RETRY_GRACE_MIN_IDLE_MS });
    at.activity(1000);
    expectStallAt(at.t, 1000 + ENGINE_RETRY_GRACE_MIN_IDLE_MS + ENGINE_RETRY_GRACE_MS);
  });

  it('does not delay the request limit, and an expired grace still isolates a child without locking the run', () => {
    const request = v10Tracker({ modelRequestTimeoutMs: IDLE });
    expect(request.t.check(undefined, IDLE)).toBe('model_request_timeout');
    const { t, record } = v10Tracker();
    expect(t.checkDetailed(undefined, IDLE + ENGINE_RETRY_GRACE_MS - 1, { rootSessionId: 'parent' })).toBeUndefined();
    expect(t.checkDetailed(undefined, IDLE + ENGINE_RETRY_GRACE_MS, { rootSessionId: 'parent' }))
      .toEqual({ action: 'isolate_child', reason: 'model_stream_stalled', sessionID: 'root', admitNo: 1 });
    expect(record().outcome).toBe('stream_stalled');
    expect(t.checkDetailed(undefined, IDLE * 3, { rootSessionId: 'parent' })).toBeUndefined();
  });
});

describe('V15 group 10: event projection, tool lifecycle and late-event isolation', () => {
  it('keeps the host idle check active for live tool-call-delta activity', () => {
    const tracker = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: 10_000, modelStreamIdleTimeoutMs: 1_000, maxProviderRetries: 0, maxChildReliabilityStops: 0 });
    tracker.start({ admitNo: 1, sessionID: 'root', role: 'coordinator', provider: 'p', model: 'm', userMessageID: 'u1' }, 0);
    tracker.event('root', { kind: 'stream_activity', messageID: 'a1', partType: TOOL_CALL_DELTA }, 500);
    expect(tracker.snapshot()[0]).toMatchObject({ lastActivityAt: 500, firstActivityAt: 500 });
    expect(tracker.check(undefined, 500 + 999)).toBeUndefined();
    expect(tracker.check(undefined, 500 + 1_000)).toBe('model_stream_stalled');
  });
});

describe('V15 Group 13: L2-uncovered v2.5.1 runtime regressions', () => {
  it('reclassifies mid-stream timeout carrying httpStatusCode=200 only after real timing threshold, while rejecting 101/302/503 and 1ms network errors', () => {
    // 1) Genuine 200 OK mid-stream stall past idle threshold -> model_stream_stalled
    const tracker = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
    tracker.start({ admitNo: 1, sessionID: 's1', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    tracker.event('s1', { kind: 'stream_activity', messageID: 'a1', partType: 'delta' }, 1100);
    tracker.event('s1', { kind: 'retry_part', messageID: 'a1', attempt: 1, errorName: 'APIError', statusCode: 200, hint: 'sse read timeout' }, 2600);
    tracker.event('s1', { kind: 'session_error', errorName: 'APIError', statusCode: 200, hint: 'sse read timeout' }, 2600);
    expect(tracker.check(undefined, 2600)).toBe('model_stream_stalled');
    expect(tracker.snapshot()[0]?.outcome).toBe('stream_stalled');

    // 2) 1ms idle non-timeout network reset with statusCode 101, 200, 302 or null -> provider_error (never stream_stalled)
    for (const statusCode of [101, 200, 302, undefined] as const) {
      const fast = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
      fast.start({ admitNo: 1, sessionID: 's-fast', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
      fast.event('s-fast', { kind: 'stream_activity', messageID: 'af', partType: 'delta' }, 1100);
      fast.event('s-fast', { kind: 'session_error', errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'econnreset' }, 1101);
      expect(fast.check(undefined, 1101)).toBe('provider_error');
    }

    // 3) 503 error stays provider_error with httpStatusCode=503
    const tracker503 = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 0, maxChildReliabilityStops: null });
    tracker503.start({ admitNo: 1, sessionID: 's2', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    tracker503.event('s2', { kind: 'stream_activity', messageID: 'a2', partType: 'delta' }, 1100);
    tracker503.event('s2', { kind: 'session_error', errorName: 'APIError', statusCode: 503, hint: 'unavailable' }, 1400);
    expect(tracker503.check(undefined, 1400)).toBe('provider_error');
    expect(tracker503.snapshot()[0]?.httpStatusCode).toBe(503);

    // 4) Prior timeout retry never leaks timeoutHint into the next attempt's 1ms network reset (HTTP 200 or null)
    for (const statusCode of [200, undefined] as const) {
      const retryReset = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 1_500, maxProviderRetries: 1, maxChildReliabilityStops: null });
      retryReset.start({ admitNo: 1, sessionID: 's-rr', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
      retryReset.event('s-rr', { kind: 'stream_activity', messageID: 'a-rr', partType: 'delta' }, 1100);
      retryReset.event('s-rr', { kind: 'retry_part', messageID: 'a-rr', attempt: 1, errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'SSE read timed out' }, 2600);
      expect(retryReset.check(undefined, 2600)).toBeUndefined();
      retryReset.event('s-rr', { kind: 'stream_activity', messageID: 'a-rr', partType: 'delta' }, 2700);
      retryReset.event('s-rr', { kind: 'session_error', errorName: 'APIError', ...(statusCode !== undefined ? { statusCode } : {}), hint: 'SSE read failed: ECONNRESET' }, 2701);
      expect(retryReset.check(undefined, 2701)).toBe('provider_error');
    }

    // 5) Short idle limit (250ms) caps tolerance so a 1ms network reset stays provider_error
    const shortLimit = new ModelReliabilityTracker({ modelRequestTimeoutMs: 10_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 250, maxProviderRetries: 0, maxChildReliabilityStops: null });
    shortLimit.start({ admitNo: 1, sessionID: 's-short', role: 'coordinator', provider: 'mock', model: 'm' }, 1000);
    shortLimit.event('s-short', { kind: 'stream_activity', messageID: 'a-short', partType: 'delta' }, 1100);
    shortLimit.event('s-short', { kind: 'session_error', errorName: 'APIError', statusCode: 200, hint: 'SSE read failed: ECONNRESET' }, 1101);
    expect(shortLimit.check(undefined, 1101)).toBe('provider_error');
  });
});
