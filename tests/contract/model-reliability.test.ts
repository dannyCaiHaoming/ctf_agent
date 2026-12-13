// V3 design §2.1 (MVP 1.2-1.3) L1 contract: model request reliability configuration, the per-call tracker, error
// classification whitelist, the shared usage criterion, plugin event sanitization and launch() cancellation/terminal mapping.
// Fixtures and stand-ins only: no OpenCode process, no provider, no network beyond the loopback control RPC.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fake.start }));

import { applyModelReliabilityToConfig, loadOpenCodeConfig, PROVIDER_TIMER_MAX_MS } from '../../packages/opencode-bridge/src/server.js';
import { loadReleaseProfile, offlineKnowledgeGuidanceEnabled, effectiveContext } from '../../apps/cli/src/composition/releaseProfile.js';
import {
  ModelReliabilityTracker, classifyProviderError, effectiveModelReliability, isValidReportedUsage, parseModelEvent, MAX_TIMER_MS,
  PROVIDER_ERROR_CLASSES, type ModelReliabilityConfig
} from '../../apps/launcher/src/model-reliability.js';
import { ControlService, summarizeUsage } from '../../apps/launcher/src/control-service.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { createCtfAgentHooks } from '../../apps/opencode-plugin/src/index.js';
import { launch, statusForStopReason } from '../../apps/launcher/src/launch.js';

const SECRET = 'fictional-reliability-secret-0123456789';
let dir: string;
beforeEach(async () => { dir = realpathSync(await mkdtemp(join(tmpdir(), 'model-reliability-'))); });
afterEach(async () => { vi.restoreAllMocks(); fake.start.mockReset(); await rm(dir, { recursive: true, force: true }); });

const baseBudget = { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 };
async function profileWith(budget: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const path = join(dir, `profile-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(path, JSON.stringify({ profileId: 'p', opencode: { configPath: 'oc.json' }, reference: { enabled: false }, os: { platform: 'linux' },
    budget: { ...baseBudget, ...budget }, ...extra }));
  return loadReleaseProfile(path);
}

describe('release profile and schema: model reliability budget', () => {
  it('accepts the four optional fields up to the Node.js timer limit and keeps them absent by default', async () => {
    expect(MAX_TIMER_MS).toBe(2_147_483_647);
    const none = await profileWith({});
    expect(none.budget.modelRequestTimeoutMs).toBeUndefined();
    const max = await profileWith({ modelRequestTimeoutMs: 2_147_483_647, modelHeaderTimeoutMs: 2_147_483_647, modelStreamIdleTimeoutMs: 1, maxProviderRetries: 10 });
    expect(max.budget).toMatchObject({ modelRequestTimeoutMs: 2_147_483_647, modelHeaderTimeoutMs: 2_147_483_647, modelStreamIdleTimeoutMs: 1, maxProviderRetries: 10 });
    await expect(profileWith({ maxProviderRetries: 0 })).resolves.toBeTruthy();
    await expect(profileWith({ modelHeaderTimeoutMs: 5000 })).resolves.toBeTruthy(); // no request limit: no cross check
  });

  it.each([
    ['modelRequestTimeoutMs', false], ['modelRequestTimeoutMs', 0], ['modelRequestTimeoutMs', 2_147_483_648], ['modelRequestTimeoutMs', 1.5], ['modelRequestTimeoutMs', '1000'],
    ['modelHeaderTimeoutMs', false], ['modelStreamIdleTimeoutMs', -1], ['modelStreamIdleTimeoutMs', Number.MAX_SAFE_INTEGER],
    ['maxProviderRetries', -1], ['maxProviderRetries', 11], ['maxProviderRetries', 0.5], ['maxProviderRetries', false]
  ])('rejects budget.%s = %j', async (key, value) => {
    await expect(profileWith({ [key]: value })).rejects.toThrow(`invalid budget.${key}`);
  });

  it('rejects header or stream-idle limits above the request limit', async () => {
    await expect(profileWith({ modelRequestTimeoutMs: 1000, modelHeaderTimeoutMs: 1001 })).rejects.toThrow('invalid budget.modelHeaderTimeoutMs');
    await expect(profileWith({ modelRequestTimeoutMs: 1000, modelStreamIdleTimeoutMs: 1001 })).rejects.toThrow('invalid budget.modelStreamIdleTimeoutMs');
    await expect(profileWith({ modelRequestTimeoutMs: 1000, modelHeaderTimeoutMs: 1000, modelStreamIdleTimeoutMs: 1000 })).resolves.toBeTruthy();
  });

  it('derives effective values: absent everywhere means no interception, any timeout defaults retries to 0', () => {
    expect(effectiveModelReliability({})).toEqual({ modelRequestTimeoutMs: null, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: null, maxProviderRetries: null });
    expect(effectiveModelReliability({ modelStreamIdleTimeoutMs: 3000 })).toMatchObject({ modelStreamIdleTimeoutMs: 3000, maxProviderRetries: 0 });
    expect(effectiveModelReliability({ modelRequestTimeoutMs: 3000, maxProviderRetries: 2 })).toMatchObject({ maxProviderRetries: 2 });
    expect(effectiveModelReliability({ maxProviderRetries: 1 })).toMatchObject({ modelRequestTimeoutMs: null, maxProviderRetries: 1 });
  });

  it('reserves context.offlineKnowledgeGuidance as an optional boolean that defaults to on without changing the effective context shape', async () => {
    expect(offlineKnowledgeGuidanceEnabled((await profileWith({})).context)).toBe(true);
    expect(offlineKnowledgeGuidanceEnabled((await profileWith({}, { context: { offlineKnowledgeGuidance: false } })).context)).toBe(false);
    expect(effectiveContext(undefined)).not.toHaveProperty('offlineKnowledgeGuidance');
    await expect(profileWith({}, { context: { offlineKnowledgeGuidance: 'yes' } })).rejects.toThrow('invalid context settings');
  });

  it('documents every new field in the JSON schema with the same bounds', async () => {
    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    const budget = schema.properties.budget.properties;
    for (const key of ['modelRequestTimeoutMs', 'modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs']) expect(budget[key]).toMatchObject({ type: 'integer', minimum: 1, maximum: 2147483647 });
    expect(budget.maxProviderRetries).toMatchObject({ type: 'integer', minimum: 0, maximum: 10 });
    const context = schema.properties.context.properties;
    for (const key of ['methodIndex', 'priorSkills', 'skillReferences', 'offlineKnowledgeGuidance']) expect(context[key]).toMatchObject({ type: 'boolean', default: true });
  });

  it('refuses the same invalid values when a ControlService is built directly', () => {
    const client = { session: { messages: async () => ({ data: [] }) } };
    const make = (budget: Record<string, unknown>) => new ControlService({ client: client as never, budget: { maxModelCalls: 1, maxObservableTokens: 1, ...budget },
      expiresAt: Date.now() + 1000, workdir: '/nonexistent', skillRoot: '/nonexistent' });
    expect(() => make({ modelRequestTimeoutMs: 0 })).toThrow('invalid budget.modelRequestTimeoutMs');
    expect(() => make({ modelRequestTimeoutMs: 100, modelStreamIdleTimeoutMs: 200 })).toThrow('invalid budget.modelStreamIdleTimeoutMs');
    expect(() => make({ maxProviderRetries: 11 })).toThrow('invalid budget.maxProviderRetries');
    expect(() => make({ modelRequestTimeoutMs: 100, modelStreamIdleTimeoutMs: 50, maxProviderRetries: 3 })).not.toThrow();
  });
});

describe('OpenCode provider options: validation and pass-through', () => {
  const write = async (options: Record<string, unknown>) => {
    const path = join(dir, `oc-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify({ model: 'p/m', provider: { p: { npm: '@ai-sdk/openai-compatible', options, models: { m: {} } } } }));
    return path;
  };
  it('accepts false or 1..2^31-1 for timeout/headerTimeout/chunkTimeout and blocks anything else before start', async () => {
    expect(PROVIDER_TIMER_MAX_MS).toBe(2_147_483_647);
    await expect(loadOpenCodeConfig(await write({ timeout: false, headerTimeout: 1, chunkTimeout: 2_147_483_647 }))).resolves.toBeTruthy();
    for (const bad of [0, -5, 1.5, 2_147_483_648, true, '300000', null]) {
      for (const key of ['timeout', 'headerTimeout', 'chunkTimeout']) {
        await expect(loadOpenCodeConfig(await write({ [key]: bad }))).rejects.toThrow(`blocked_configuration: provider.p.options.${key}`);
      }
    }
  });

  it('returns an overridden copy for every declared provider, including false and larger values, without mutating the input', () => {
    const config = { model: 'a/m', provider: { a: { options: { timeout: false, headerTimeout: 900000, chunkTimeout: 600000, baseURL: 'http://127.0.0.1:1' } }, b: { models: {} } } };
    const before = structuredClone(config);
    const out = applyModelReliabilityToConfig(config, { modelRequestTimeoutMs: 6000, modelStreamIdleTimeoutMs: 3000 });
    expect(config).toEqual(before);
    expect(out.provider.a.options).toEqual({ timeout: 6000, headerTimeout: 900000, chunkTimeout: 3000, baseURL: 'http://127.0.0.1:1' });
    expect((out.provider.b as { options?: unknown }).options).toEqual({ timeout: 6000, chunkTimeout: 3000 });
    const header = applyModelReliabilityToConfig(config, { modelHeaderTimeoutMs: 1000 });
    expect(header.provider.a.options).toMatchObject({ timeout: false, headerTimeout: 1000, chunkTimeout: 600000 });
    expect(applyModelReliabilityToConfig(config, {})).toEqual(before);
    expect(applyModelReliabilityToConfig(config, undefined)).toEqual(before);
  });
});

const cfg = (over: Partial<ModelReliabilityConfig> = {}): ModelReliabilityConfig =>
  ({ modelRequestTimeoutMs: 6000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 3000, maxProviderRetries: 0, ...over });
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
    const h = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: [] });
    const send = (event: unknown) => h.event!({ event } as never);
    await send({ type: 'session.status', properties: { sessionID: 'root', status: { type: 'retry', attempt: 1, next: 99, message: `upstream unavailable ${SECRET}` } } });
    await send({ type: 'session.error', properties: { sessionID: 'root', error: { name: 'APIError', data: { message: SECRET, statusCode: 503, isRetryable: true, responseBody: SECRET } } } });
    await send({ type: 'message.updated', properties: { info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', time: { created: 1, completed: 2 }, finish: 'stop',
      tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }, error: { name: 'APIError', data: { message: SECRET, statusCode: 500, isRetryable: false } }, system: SECRET } } });
    await send({ type: 'message.updated', properties: { info: { id: 'u9', sessionID: 'root', role: 'user', time: { created: 1 } } } });
    await send({ type: 'message.part.delta', properties: { sessionID: 'root', messageID: 'a1', partID: 'p1', field: 'text', delta: SECRET } });
    await send({ type: 'message.part.delta', properties: { sessionID: 'root', messageID: 'a1', partID: 'p1', field: 'text', delta: SECRET } });
    await send({ type: 'message.part.updated', properties: { part: { type: 'text', sessionID: 'root', messageID: 'a1', text: SECRET }, delta: SECRET } });
    await send({ type: 'message.part.updated', properties: { part: { type: 'retry', sessionID: 'root', messageID: 'a1', attempt: 2, error: { name: 'APIError', data: { message: SECRET, statusCode: 503, isRetryable: true } } } } });
    const model = requests.filter(r => r.operation === 'model.event');
    expect(JSON.stringify(requests)).not.toContain(SECRET);
    expect(model.map(r => r.input)).toEqual([
      { kind: 'status', status: 'retry', attempt: 1, next: 99, hint: 'server_error' },
      { kind: 'session_error', errorName: 'APIError', statusCode: 503, isRetryable: true },
      { kind: 'message', messageID: 'a1', parentID: 'u1', created: 1, completed: 2, finish: 'stop', errorName: 'APIError', statusCode: 500, isRetryable: false, tokens: { input: 3, output: 4, reasoning: 0 } },
      { kind: 'stream_activity', messageID: 'a1', partType: 'delta' },
      { kind: 'retry_part', messageID: 'a1', attempt: 2, errorName: 'APIError', statusCode: 503, isRetryable: true }
    ]);
    // The second delta and the text part fell inside the 200 ms window; one trailing report follows, still without text.
    await new Promise(resolve => setTimeout(resolve, 260));
    const trailing = requests.filter(r => r.operation === 'model.event').slice(model.length);
    expect(trailing.map(r => r.input)).toEqual([{ kind: 'stream_activity', messageID: 'a1', partType: 'text' }]);
    // A failing control endpoint never blocks or throws from the event hook.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('down'); });
    await expect(send({ type: 'session.status', properties: { sessionID: 'root', status: { type: 'busy' } } })).resolves.toBeUndefined();
  });

  it('excludes local non-stream bookkeeping parts (step-start/step-finish/snapshot/patch/compaction) from stream_activity', async () => {
    const requests: Array<{ operation: string; input: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { operation: string; input: unknown };
      requests.push(body);
      return new Response(JSON.stringify({ result: { recorded: true } }), { status: 200 });
    });
    const h = createCtfAgentHooks({ controlUrl: 'http://127.0.0.1:12345', controlToken: 'x'.repeat(40), tools: [] });
    const send = (event: unknown) => h.event!({ event } as never);
    for (const partType of ['step-start', 'step-finish', 'snapshot', 'patch', 'compaction']) {
      await send({ type: 'message.part.updated', properties: { part: { type: partType, sessionID: 'root', messageID: 'a1' } } });
    }
    expect(requests.filter(r => r.operation === 'model.event')).toEqual([]);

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

describe('ControlService wiring', () => {
  const service = (budget: Record<string, unknown> = {}) => {
    const client = { session: { messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID } }) } };
    const s = new ControlService({ client: client as never, budget: { maxModelCalls: 10, maxObservableTokens: 1000, ...budget }, expiresAt: Date.now() + 60_000,
      workdir: '/nonexistent', skillRoot: '/nonexistent' });
    s.bindRoot('root');
    return s;
  };
  it('records admissions, ignores unbound sessions, settles on tool start and finalizes on stop', async () => {
    const s = service({ modelRequestTimeoutMs: 1000, modelStreamIdleTimeoutMs: 500 });
    await s.handle('root', 'model.call', { agent: 'coordinator', provider: 'mock', model: 'mock-model', messageID: 'u1' });
    await expect(s.handle('stranger', 'model.event', { kind: 'stream_activity' })).resolves.toEqual({ recorded: true });
    expect(s.bindings.has('stranger')).toBe(false);
    await s.handle('root', 'model.event', { kind: 'stream_activity', messageID: 'a1', partType: 'text', delta: SECRET });
    expect(s.modelCallSnapshot()).toMatchObject([{ admitNo: 1, sessionID: 'root', role: 'coordinator', provider: 'mock', model: 'mock-model', userMessageID: 'u1', outcome: null }]);
    await s.handle('root', 'tool.before', { tool: 'unregistered_tool', callID: 'c1', args: {} }).catch(() => undefined);
    expect(s.modelCallSnapshot()[0]).toMatchObject({ outcome: 'completed' });
    expect(s.checkModelReliability({}, Date.now() + 60_000)).toBeUndefined();
    await s.handle('root', 'model.call', { agent: 'coordinator', provider: 'mock', model: 'mock-model', messageID: 'u2' });
    await s.stopAll('user_cancelled');
    expect(s.modelCallSnapshot()[1]).toMatchObject({ outcome: 'cancelled', cancelled: true });
    expect(s.modelReliabilitySummary('cancelled', s.stopReason)).toMatchObject({ totalAdmittedCalls: 2, completedCalls: 1, cancelledCalls: 1, finalFailureCategory: 'user_cancelled' });
    const ops = s.audit.map(r => r.op);
    expect(ops).toContain('model.settled');
    expect(JSON.stringify(s.audit)).not.toContain(SECRET);
  });

  it('returns the reliability reason for the launcher loop', async () => {
    const s = service({ modelRequestTimeoutMs: 1000 });
    await s.handle('root', 'model.call', { agent: 'coordinator', messageID: 'u1' });
    expect(s.checkModelReliability({}, Date.now())).toBeUndefined();
    expect(s.checkModelReliability({}, Date.now() + 1000)).toBe('model_request_timeout');
  });
});

describe('launch(): cancellation, terminal mapping and evidence', () => {
  it('maps every stop reason to exactly one run status', () => {
    expect(Object.fromEntries(['completed', 'deadline', 'budget', 'user_cancelled', 'model_request_timeout', 'model_stream_stalled', 'provider_error', 'error'].map(r => [r, statusForStopReason(r)]))).toEqual({
      completed: 'completed', deadline: 'deadline_exceeded', budget: 'budget_exceeded', user_cancelled: 'cancelled',
      model_request_timeout: 'failed', model_stream_stalled: 'failed', provider_error: 'failed', error: 'failed' });
  });

  let rootStatus: string;
  let lastStartSignal: AbortSignal | undefined;
  let startConfig: { plugin: Array<[string, { controlUrl: string; controlToken: string }]>; provider: Record<string, { options: Record<string, unknown> }> };
  const client = () => ({ app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }), promptAsync: async () => ({}),
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, title: sessionID } }),
    children: async () => ({ data: [] }),
    messages: async () => ({ data: [{ info: { id: 'u1', sessionID: 'root', role: 'user', time: { created: 1 } }, parts: [] },
      { info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', agent: 'coordinator', tokens: { input: 0, output: 0, reasoning: 0 }, time: { created: Date.now() } }, parts: [] }] }),
    status: async () => ({ data: { root: { type: rootStatus } } }),
    abort: vi.fn(async () => ({ data: true }))
  } });
  const setup = async (budget: Record<string, unknown> = {}, opencode: Record<string, unknown> = {}) => {
    process.env.MODEL_RELIABILITY_TEST_KEY = SECRET;
    await writeFile(join(dir, 'oc.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible',
      options: { apiKey: '{env:MODEL_RELIABILITY_TEST_KEY}', baseURL: 'http://127.0.0.1:1', ...opencode }, models: { model: {} } } } }));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', opencode: { configPath: 'oc.json' }, challenges: 'challenges.json', reference: { enabled: false },
      learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 }, budget: { ...baseBudget, ...budget }, os: { platform: 'linux' } }));
    rootStatus = 'busy'; lastStartSignal = undefined;
    fake.start.mockImplementation(async (options: { config: typeof startConfig; signal: AbortSignal }) => {
      startConfig = options.config; lastStartSignal = options.signal; return { client: client(), close: vi.fn(async () => undefined), version: 'fake-sdk-1' };
    });
  };
  const admit = async (rootId: string) => {
    const hooks = createCtfAgentHooks({ ...startConfig.plugin[0]![1], tools: [] });
    await hooks['chat.params']!({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' }, message: { id: 'u1' } } as never, { maxOutputTokens: 1000 } as never);
  };
  const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
  const options = (signal?: AbortSignal, extra: Record<string, unknown> = {}) => ({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run',
    experienceDb: 'isolated', ...(signal ? { signal } : {}), ...extra });

  it('pre-start abort: nothing is created and OpenCode is never started', async () => {
    await setup();
    const result = await launch(options(AbortSignal.abort()));
    expect(result).toEqual({ code: 1, status: 'cancelled' });
    expect(fake.start).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'runs'))).toBe(false);
  });

  it('abort during engine startup aborts the start and writes a minimal cancelled record', async () => {
    await setup();
    const cancel = new AbortController();
    fake.start.mockImplementation((opts: { signal: AbortSignal }) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('startup aborted')), { once: true });
      setTimeout(() => cancel.abort(), 10);
    }));
    const result = await launch(options(cancel.signal));
    expect(result).toMatchObject({ code: 1, status: 'cancelled' });
    expect(await json('state/run.json')).toMatchObject({ status: 'cancelled', stopReason: 'user_cancelled', opencodeStarted: false,
      modelReliability: { totalAdmittedCalls: 0, finalFailureCategory: 'user_cancelled', cancelled: true } });
    expect(await json('evidence/model-calls.json')).toEqual([]);
  });

  it('cancel while running stops gracefully: the engine is not killed through the startup signal, evidence is complete', async () => {
    await setup({ modelRequestTimeoutMs: 60_000 });
    const cancel = new AbortController();
    const started = Date.now();
    const result = await launch(options(cancel.signal, { onStarted: async ({ rootId }: { rootId: string }) => { await admit(rootId); setTimeout(() => cancel.abort(), 50); } }));
    expect(result).toMatchObject({ code: 1, status: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(lastStartSignal?.aborted).toBe(false);
    const run = await json('state/run.json');
    expect(run).toMatchObject({ status: 'cancelled', stopReason: 'user_cancelled',
      modelReliability: { cancelled: true, cancelledCalls: 1, finalFailureCategory: 'user_cancelled', finalTaskState: 'cancelled',
        config: { modelRequestTimeoutMs: 60_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: null, maxProviderRetries: 0 } } });
    expect(run.timeline.map((e: { event: string }) => e.event)).toContain('user_cancelled');
    expect(await json('evidence/model-calls.json')).toMatchObject([{ admitNo: 1, sessionID: 'root', outcome: 'cancelled', cancelled: true, userMessageID: 'u1', assistantMessageID: 'a1',
      observedUsage: { availability: 'unavailable', input: null, output: null, reasoning: null } }]);
    const progress = await readFile(join(dir, 'runs/run/progress.md'), 'utf8');
    expect(progress).toContain('reason=user_cancelled');
    expect(progress).toContain('status=cancelled');
  });

  it('a request timeout stops the run as failed / model_request_timeout and passes the limits to the engine config', async () => {
    // Equal limits cross together with no activity; the fixed priority makes it a request timeout.
    await setup({ modelRequestTimeoutMs: 300, modelStreamIdleTimeoutMs: 300 }, { timeout: false, chunkTimeout: 900_000, headerTimeout: 1000 });
    const result = await launch(options(undefined, { onStarted: async ({ rootId }: { rootId: string }) => admit(rootId) }));
    expect(result).toMatchObject({ code: 1, status: 'failed' });
    expect(startConfig.provider.fake!.options).toMatchObject({ timeout: 300, chunkTimeout: 300, headerTimeout: 1000 });
    const run = await json('state/run.json');
    expect(run).toMatchObject({ status: 'failed', stopReason: 'model_request_timeout', modelReliability: { finalFailureCategory: 'request_timeout', failedCalls: 1 } });
    expect(await json('evidence/model-calls.json')).toMatchObject([{ outcome: 'request_timeout', timeoutSource: 'request_timeout' }]);
  });

  it('without reliability fields a busy root is only bounded by the deadline (unchanged behavior)', async () => {
    await setup();
    const result = await launch(options(undefined, { deadlineMs: 700, onStarted: async ({ rootId }: { rootId: string }) => admit(rootId) }));
    expect(result).toMatchObject({ code: 1, status: 'deadline_exceeded' });
    const run = await json('state/run.json');
    expect(run).toMatchObject({ stopReason: 'deadline', modelReliability: { finalFailureCategory: 'overall_deadline', config: { maxProviderRetries: null } } });
    expect(await json('evidence/model-calls.json')).toMatchObject([{ outcome: 'deadline_exceeded', timeoutSource: 'overall_deadline' }]);
  });
});
