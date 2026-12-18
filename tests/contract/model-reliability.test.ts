// V3 design §2.1 (MVP 1.2-1.3) L1 contract: model request reliability configuration, the per-call tracker, error
// classification whitelist, the shared usage criterion, plugin event sanitization and launch() cancellation/terminal mapping.
// Fixtures and stand-ins only: no OpenCode process, no provider, no network beyond the loopback control RPC.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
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
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { createPluginHarness, hostPluginOptions, settle } from './helpers/v2-plugin-test-harness.js';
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
    expect(effectiveModelReliability({})).toEqual({ modelRequestTimeoutMs: null, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: null, maxProviderRetries: null, maxChildReliabilityStops: null });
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
    for (const key of ['methodIndex', 'priorSkills', 'skillReferences', 'offlineKnowledgeGuidance', 'webKnowledgeGuidance']) expect(context[key]).toMatchObject({ type: 'boolean', default: true });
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
  let startConfig: { plugins: unknown[]; providers: Record<string, { settings: Record<string, unknown> }> };
  const client = () => ({ track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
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
    const plugin = createPluginHarness({ ...hostPluginOptions(startConfig), tools: [] });
    await plugin.context({ sessionID: rootId, agent: 'coordinator', model: { providerID: 'fake', id: 'model' }, messageID: 'u1', maxTokens: 1000 });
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
    expect(startConfig.providers.fake!.settings).toMatchObject({ timeout: 300, chunkTimeout: 300, headerTimeout: 1000 });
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

// V4 design §2.5 (Phase B): isolation of model reliability failures of non-root child sessions.
describe('V4 §2.5 budget.maxChildReliabilityStops', () => {
  it('accepts 0..10, keeps it absent by default and documents it in the schema', async () => {
    expect((await profileWith({})).budget.maxChildReliabilityStops).toBeUndefined();
    for (const value of [0, 2, 10]) expect((await profileWith({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value })).budget.maxChildReliabilityStops).toBe(value);
    const schema = JSON.parse(await readFile('config/release-profile.schema.json', 'utf8'));
    expect(schema.properties.budget.properties.maxChildReliabilityStops).toMatchObject({ type: 'integer', minimum: 0, maximum: 10 });
  });

  it.each([-1, 11, 1.5, '2', false, null])('rejects budget.maxChildReliabilityStops = %j in the profile and in a directly built ControlService', async value => {
    await expect(profileWith({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value })).rejects.toThrow('invalid budget.maxChildReliabilityStops');
    const client = { session: { messages: async () => ({ data: [] }) } };
    expect(() => new ControlService({ client: client as never, budget: { maxModelCalls: 1, maxObservableTokens: 1, modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value as never },
      expiresAt: Date.now() + 1000, workdir: '/nonexistent', skillRoot: '/nonexistent' })).toThrow('invalid budget.maxChildReliabilityStops');
  });

  it('effective value: 2 with any reliability limit, explicit 0 disables isolation, null without any reliability field', () => {
    expect(effectiveModelReliability({}).maxChildReliabilityStops).toBeNull();
    expect(effectiveModelReliability(undefined).maxChildReliabilityStops).toBeNull();
    expect(effectiveModelReliability({ modelRequestTimeoutMs: 1000 }).maxChildReliabilityStops).toBe(2);
    expect(effectiveModelReliability({ modelHeaderTimeoutMs: 1000 }).maxChildReliabilityStops).toBe(2);
    expect(effectiveModelReliability({ modelStreamIdleTimeoutMs: 1000 }).maxChildReliabilityStops).toBe(2);
    expect(effectiveModelReliability({ maxProviderRetries: 0 }).maxChildReliabilityStops).toBe(2);
    expect(effectiveModelReliability({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: 0 }).maxChildReliabilityStops).toBe(0);
    expect(effectiveModelReliability({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: 5 }).maxChildReliabilityStops).toBe(5);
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

describe('V4 §2.5 ControlService.isolateChildReliabilityStop', () => {
  const services: ControlService[] = [];
  afterEach(async () => { for (const s of services.splice(0)) await s.stopAll('test end'); });
  const fixture = async (budget: Record<string, unknown> = {}) => {
    const materialsDir = join(dir, 'X', 'materials'); mkdirSync(materialsDir, { recursive: true });
    const store = new ExperienceStore(join(dir, 'experience.sqlite'), []);
    const agents = new Map<string, string>();
    let c!: ControlService;
    const client = { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      // Native task parts of the root: each registered dispatch `dispatch-<sid>` names its child session.
      messages: async ({ sessionID }: { sessionID: string }): Promise<{ data: unknown[] }> => ({ data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit
        .filter(r => r.op === 'dispatch.register').map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } }; }) }] : [] }),
      children: async () => ({ data: [] }),
      abort: vi.fn(async (_input: { sessionID: string }) => ({ data: true }))
    } };
    c = new ControlService({ client: client as never, runId: 'iso', experienceStore: store, budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 2,
      modelRequestTimeoutMs: 1000, ...budget }, expiresAt: Date.now() + 60_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }] } as never);
    services.push(c);
    c.bindRoot('root');
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    const bind = async (sid: string, background: boolean) => {
      agents.set(sid, 'domain-solver');
      await exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
      await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'domain-solver', background } });
      await c.handle(sid, 'chat.message', { agent: 'domain-solver', messageID: `u-${sid}` });
      await c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u-${sid}` });
      // Durable work of the child before its model request hangs: an artifact, a candidate package and a workbook entry.
      await exec(sid, 'workspace.write', { path: 'work/out.txt', content: Buffer.from('candidate-bytes\n').toString('base64'), encoding: 'base64' });
      const artifact = await exec(sid, 'artifact.publish', { source: 'file', path: 'work/out.txt' });
      const pkg = await exec(sid, 'package.publish', { candidate: { ref: artifact.ref }, extraction: 'whole artifact without surrounding whitespace' });
      await exec(sid, 'recon.note', { slot: 'candidate', text: 'synthetic candidate from the child' });
      // Each tool start settled the earlier call as completed; this next request is the one that hangs.
      await c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u2-${sid}` });
      return { artifact, pkg };
    };
    const execution = (sid: string) => c.executionSnapshot().find(e => e.childID === sid)!;
    const isolate = async (sid: string) => {
      const hit = c.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
      expect(hit).toMatchObject({ action: 'isolate_child', sessionID: sid, reason: 'model_request_timeout' });
      return c.isolateChildReliabilityStop(hit!.sessionID, hit!.reason);
    };
    return { c, client, store, exec, bind, execution, isolate };
  };

  it('background: stops only the child, keeps its artifacts, package and workbook, hands back once and refuses a late notice', async () => {
    const f = await fixture();
    const { artifact, pkg } = await f.bind('bg', true);
    expect(pkg.version).toBeTypeOf('string');
    const publications = structuredClone(f.c.publicationSnapshot());
    const workbook = structuredClone(f.store.allRecords('iso', 'X'));
    expect(workbook.length).toBeGreaterThan(0);
    const stopAll = vi.spyOn(f.c, 'stopAll');
    const result = await f.isolate('bg');
    expect(result).toMatchObject({ state: 'stopped', sessionAbort: 'confirmed', resources: 'settled' });
    expect(f.c.stopReason).toBeUndefined(); expect(stopAll).not.toHaveBeenCalled();
    expect(f.client.session.abort.mock.calls.map(([arg]) => arg.sessionID)).toEqual(['bg']);
    expect(f.c.bindings.get('bg')?.state).toBe('revoked');
    const e = f.execution('bg');
    expect(e).toMatchObject({ state: 'cancelled', delivered: true, delivery: 'stop_reply', resultFacts: { completeness: 'unknown', reason: 'child_model_request_timeout' },
      reliabilityStop: { reason: 'child_model_request_timeout', result: { state: 'stopped' } } });
    expect(e.reliabilityStop!.refs).toContain(artifact.ref);
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(f.store.allRecords('iso', 'X')).toEqual(workbook);
    expect(f.c.modelCallSnapshot().filter(r => r.sessionID === 'bg').map(r => r.outcome)).toEqual(['completed', 'request_timeout']);
    expect(f.c.modelCallSnapshot().filter(r => r.sessionID === 'bg').at(-1)).toMatchObject({ outcome: 'request_timeout', timeoutSource: 'request_timeout', observedUsage: { availability: 'unavailable' } });
    expect(f.c.audit.filter(r => r.op === 'model.child_isolated')).toMatchObject([{ sessionID: 'bg', detail: { reason: 'child_model_request_timeout', mode: 'background', isolatedStops: 1, stopState: 'stopped' } }]);
    // Idempotent: the same promise, no second count or audit.
    expect(f.c.isolateChildReliabilityStop('bg', 'model_request_timeout')).toBe(f.c.isolateChildReliabilityStop('bg', 'model_request_timeout'));
    await f.c.isolateChildReliabilityStop('bg', 'model_stream_stalled');
    expect(f.c.audit.filter(r => r.op === 'model.child_isolated')).toHaveLength(1);
    expect(f.c.modelReliabilitySummary('running', null).childIsolatedStops).toBe(1);
    // The root and a fresh dispatch keep working.
    await expect(f.c.handle('root', 'model.call', { agent: 'coordinator' })).resolves.toMatchObject({ role: 'coordinator' });
    // The first native notice of the aborted background task is consumed once with the local stop facts.
    const body = (messageID: string) => ({ agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic: true,
      text: `<task id="bg" state="error">\n<summary>Background task failed: [ctf:${e.ref}]</summary>` }] });
    expect(await f.c.handle('root', 'chat.message', body('notice-1'))).toMatchObject({ completionDisplays: [{ ref: e.ref, completeness: 'unknown', reason: 'child_model_request_timeout',
      localStop: { reason: 'child_model_request_timeout', refs: e.reliabilityStop!.refs, result: { state: 'stopped' } } }] });
    expect(f.execution('bg')).toMatchObject({ state: 'cancelled', delivery: 'queued', noticeMessageID: 'notice-1' });
    // R2-03: the same canonical notice id replays idempotently (cached display, no new transition); another id is refused.
    const queued = structuredClone(f.execution('bg'));
    expect(await f.c.handle('root', 'chat.message', body('notice-1'))).toMatchObject({ completionDisplays: [{ ref: e.ref, completeness: 'unknown', reason: 'child_model_request_timeout' }] });
    expect(f.execution('bg')).toEqual(queued);
    for (const id of ['notice-2', 'notice-3']) await expect(f.c.handle('root', 'chat.message', body(id))).rejects.toThrow('duplicate completion');
    expect(f.c.audit.filter(r => r.op === 'task.completion.ignored')).toMatchObject([{ detail: { reason: 'duplicate or late', messageID: 'notice-2' } }, { detail: { reason: 'duplicate or late', messageID: 'notice-3' } }]);
    expect(f.c.stopReason).toBeUndefined();
  });

  it('sync with tool.after: the wait view closes at isolation and the stop facts render once', async () => {
    const f = await fixture();
    await f.bind('sy', false);
    const publications = structuredClone(f.c.publicationSnapshot());
    await f.isolate('sy');
    const sync = (f.c as unknown as { syncCalls: Map<string, { state: string; displayed: boolean; facts: { reason: string } }> }).syncCalls.get('root/dispatch-sy')!;
    expect(sync).toMatchObject({ state: 'done', displayed: false, facts: { reason: 'child_model_request_timeout' } });
    expect(f.execution('sy')).toMatchObject({ mode: 'sync', state: 'cancelled', reliabilityStop: { reason: 'child_model_request_timeout' } });
    expect(f.c.hasOutstandingWork({})).toBe(false);
    const after = () => f.c.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-sy', metadata: { sessionId: 'sy', parentSessionId: 'root' },
      output: '<task id="sy" state="error">aborted</task>' }) as Promise<any>;
    const first = await after();
    expect(first).toMatchObject({ ok: true, syncDisplay: { callID: 'dispatch-sy', completeness: 'unknown', reason: 'child_model_request_timeout',
      localStop: { reason: 'child_model_request_timeout', result: { state: 'stopped' } } } });
    expect(await after()).toEqual({ ok: true });
    await f.c.handle('root', 'task.event', { callID: 'dispatch-sy', state: 'error' });
    expect(sync.facts.reason).toBe('child_model_request_timeout');
    expect(f.c.audit.some(r => r.op === 'sync.failed')).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.c.stopReason).toBeUndefined();
  });

  it('sync with only a task.event error (no tool.after): released at once, child_* facts are not overwritten by native_error', async () => {
    const f = await fixture();
    await f.bind('se', false);
    const publications = structuredClone(f.c.publicationSnapshot());
    const workbook = structuredClone(f.store.allRecords('iso', 'X'));
    await f.isolate('se');
    expect(f.c.hasOutstandingWork({})).toBe(false);
    await f.c.handle('root', 'task.event', { callID: 'dispatch-se', state: 'error' });
    const sync = (f.c as unknown as { syncCalls: Map<string, { state: string; facts: { reason: string } }> }).syncCalls.get('root/dispatch-se')!;
    expect(sync).toMatchObject({ state: 'done', facts: { reason: 'child_model_request_timeout' } });
    expect(f.execution('se').resultFacts).toMatchObject({ reason: 'child_model_request_timeout' });
    expect(f.c.audit.some(r => r.op === 'sync.failed')).toBe(false);
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(f.store.allRecords('iso', 'X')).toEqual(workbook);
  });

  it('refuses the root, unknown or revoked sessions without counting or auditing', async () => {
    const f = await fixture();
    await expect(f.c.isolateChildReliabilityStop('root', 'model_request_timeout')).resolves.toBeUndefined();
    await expect(f.c.isolateChildReliabilityStop('nobody', 'model_request_timeout')).resolves.toBeUndefined();
    await f.bind('gone', true);
    await f.c.revoke('gone');
    await expect(f.c.isolateChildReliabilityStop('gone', 'model_request_timeout')).resolves.toBeUndefined();
    expect(f.c.audit.some(r => r.op === 'model.child_isolated')).toBe(false);
    expect(f.c.bindings.get('root')?.state).toBe('active');
  });

  it('with maxChildReliabilityStops 0 a child timeout is a run stop decision, never an isolation', async () => {
    const f = await fixture({ maxChildReliabilityStops: 0 });
    await f.bind('zero', true);
    expect(f.c.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' })).toMatchObject({ action: 'stop_run', reason: 'model_request_timeout', sessionID: 'zero' });
  });
});

describe('V4 §2.5 launch(): both reliability checkpoints', () => {
  let rootError = false;
  let rootState = 'busy';
  let captured: ControlService | undefined;
  const client = () => ({ track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }), promptAsync: async () => ({}),
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, title: sessionID } }),
    children: async () => ({ data: [] }),
    messages: async () => ({ data: [{ info: { id: 'u1', sessionID: 'root', role: 'user', time: { created: 1 } }, parts: [] },
      { info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', agent: 'coordinator', tokens: { input: 0, output: 0, reasoning: 0 }, time: { created: Date.now(), completed: Date.now() },
        ...(rootError ? { error: { name: 'APIError', data: { statusCode: 503 } } } : {}) }, parts: [] }] }),
    status: async () => ({ data: { root: { type: rootState } } }),
    abort: vi.fn(async () => ({ data: true }))
  } });
  const setup = async (budget: Record<string, unknown>) => {
    await writeFile(join(dir, 'oc.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', opencode: { configPath: 'oc.json' }, challenges: 'challenges.json', reference: { enabled: false },
      learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 }, budget: { ...baseBudget, ...budget }, os: { platform: 'linux' } }));
    fake.start.mockImplementation(async () => ({ client: client(), close: vi.fn(async () => undefined), version: 'fake-sdk-1' }));
    const bindRoot = ControlService.prototype.bindRoot;
    vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { captured = this; return bindRoot.call(this, id); });
  };
  const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
  const options = (extra: Record<string, unknown> = {}) => ({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', experienceDb: 'isolated', ...extra });
  // A bound child with one admitted model request that will cross the request limit (no dispatch flow needed for the tracker).
  const hangingChild = (control: ControlService) => {
    control.bindings.set('child-1', { sessionID: 'child-1', role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), challengeId: 'offline' } as never);
    control.modelReliability.start({ admitNo: 99, sessionID: 'child-1', role: 'domain-solver', userMessageID: 'u-child' }, Date.now());
  };
  beforeEach(() => { rootError = false; rootState = 'busy'; captured = undefined; });

  it('main loop: a hanging child is isolated end to end, the run continues to its own end and run.json records childIsolatedStops', async () => {
    await setup({ modelRequestTimeoutMs: 300 });
    const isolate = vi.spyOn(ControlService.prototype, 'isolateChildReliabilityStop');
    const result = await launch(options({ deadlineMs: 1800, onStarted: async () => hangingChild(captured!) }));
    expect(result).toMatchObject({ status: 'deadline_exceeded' });
    expect(isolate).toHaveBeenCalledWith('child-1', 'model_request_timeout', expect.any(AbortSignal));
    const run = await json('state/run.json');
    expect(run).toMatchObject({ stopReason: 'deadline', modelReliability: { childIsolatedStops: 1, finalFailureCategory: 'overall_deadline',
      config: { modelRequestTimeoutMs: 300, maxChildReliabilityStops: 2 } } });
    expect(run.timeline.map((e: { event: string }) => e.event)).toContain('child_reliability_isolated');
    expect(await json('evidence/model-calls.json')).toMatchObject([{ admitNo: 99, sessionID: 'child-1', outcome: 'request_timeout', timeoutSource: 'request_timeout' }]);
    const progress = (await readFile(join(dir, 'runs/run/progress.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(progress.find(e => e.op === 'model.child_isolated')).toMatchObject({ kind: 'model', facts: { reason: 'child_model_request_timeout', role: 'domain-solver', isolatedStops: 1 } });
  });

  it('main loop with maxChildReliabilityStops 0: the same child failure stops the whole run (V3 behavior)', async () => {
    await setup({ modelRequestTimeoutMs: 300, maxChildReliabilityStops: 0 });
    const isolate = vi.spyOn(ControlService.prototype, 'isolateChildReliabilityStop');
    const result = await launch(options({ deadlineMs: 5000, onStarted: async () => hangingChild(captured!) }));
    expect(result).toMatchObject({ status: 'failed' });
    expect(isolate).not.toHaveBeenCalled();
    expect(await json('state/run.json')).toMatchObject({ stopReason: 'model_request_timeout', modelReliability: { childIsolatedStops: 0, finalFailureCategory: 'request_timeout' } });
  });

  it('rootResult.hasError checkpoint: isolates child hits, then applies the run stop decision', async () => {
    await setup({ modelRequestTimeoutMs: 60_000 });
    rootState = 'idle'; rootError = true;
    const hits = [undefined, { action: 'isolate_child', reason: 'model_stream_stalled', sessionID: 'child-9', admitNo: 4 },
      { action: 'stop_run', reason: 'provider_error', sessionID: 'root', admitNo: 1 }];
    const check = vi.spyOn(ControlService.prototype, 'checkModelReliabilityDetailed').mockImplementation(() => hits.shift() as never);
    const isolate = vi.spyOn(ControlService.prototype, 'isolateChildReliabilityStop').mockResolvedValue(undefined);
    const result = await launch(options({ deadlineMs: 5000 }));
    expect(result).toMatchObject({ status: 'failed' });
    expect(check).toHaveBeenCalledTimes(3);
    for (const [, , opts] of check.mock.calls) expect(opts).toEqual({ rootSessionId: 'root' });
    expect(isolate).toHaveBeenCalledWith('child-9', 'model_stream_stalled', expect.any(AbortSignal));
    expect(await json('state/run.json')).toMatchObject({ stopReason: 'provider_error' });
  });
});

// V6.1 design §1 (V6.1-1): an isolated background child wakes its idle parent through the public SDK `promptAsync`.
describe('V6.1 §1 background isolation wake', () => {
  const services: ControlService[] = [];
  afterEach(async () => { for (const s of services.splice(0)) await s.stopAll('test end'); });
  const deferred = <T = unknown>() => { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  type Prompt = (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic: boolean; text: string }> }, opts: { throwOnError: boolean; signal: AbortSignal }) => Promise<unknown>;
  const fixture = async (options: { promptAsync?: Prompt | null; ackMs?: number; wakeTimeoutMs?: number } = {}) => {
    const materialsDir = join(dir, 'X', 'materials'); mkdirSync(materialsDir, { recursive: true });
    const store = new ExperienceStore(join(dir, `experience-${Math.random().toString(36).slice(2)}.sqlite`), []);
    const agents = new Map<string, string>();
    let c!: ControlService;
    const promptAsync = options.promptAsync === null ? undefined : vi.fn(options.promptAsync ?? (async () => ({ data: undefined })));
    const client = { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
      messages: async ({ sessionID }: { sessionID: string }): Promise<{ data: unknown[] }> => ({ data: sessionID === 'root' ? [{ info: { id: 'dispatches', sessionID: 'root', role: 'user' }, parts: c.audit
        .filter(r => r.op === 'dispatch.register').map(r => { const callID = (r.detail as { callID: string }).callID; return { type: 'tool', tool: 'task', callID, state: { metadata: { sessionId: callID.slice(9) } } }; }) }] : [] }),
      children: async () => ({ data: [] }),
      abort: vi.fn(async (_input: { sessionID: string }) => ({ data: true })),
      ...(promptAsync ? { promptAsync } : {})
    } };
    c = new ControlService({ client: client as never, runId: 'wake', experienceStore: store, budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 2,
      modelRequestTimeoutMs: 1000 }, expiresAt: Date.now() + 60_000, workdir: join(dir, 'opencode'), skillRoot: join(dir, 'skills'),
      challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir }],
      ...(options.ackMs ? { isolationNoticeAckMs: options.ackMs } : {}), ...(options.wakeTimeoutMs ? { isolationWakeTimeoutMs: options.wakeTimeoutMs } : {}) } as never);
    services.push(c);
    c.bindRoot('root');
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `x${++n}`, messageID: `m${n}` }) as Promise<any>;
    const bind = async (sid: string, background: boolean) => {
      agents.set(sid, 'domain-solver');
      await exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
      await c.handle('root', 'tool.before', { tool: 'task', callID: `dispatch-${sid}`, args: { subagent_type: 'domain-solver', background } });
      await c.handle(sid, 'chat.message', { agent: 'domain-solver', messageID: `u-${sid}` });
      await c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u-${sid}` });
    };
    const execution = (sid: string) => c.executionSnapshot().find(e => e.childID === sid)!;
    const live = (sid: string) => (c as unknown as { executions: Map<string, { childID?: string; isolationNotice?: string }> }).executions;
    const isolate = (sid: string, signal?: AbortSignal) => {
      const hit = c.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
      expect(hit).toMatchObject({ action: 'isolate_child', sessionID: sid, reason: 'model_request_timeout' });
      return c.isolateChildReliabilityStop(hit!.sessionID, hit!.reason, signal);
    };
    const wakes = () => c.audit.filter(r => r.op === 'model.child_isolated.wake');
    const notice = (sid: string, ref: string, messageID: string, synthetic = true) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic,
      text: `<task id="${sid}" state="error">\n<summary>Background task failed: [ctf:${ref}]</summary>` }] }) as Promise<any>;
    return { c, client, promptAsync, bind, execution, live, isolate, wakes, notice };
  };
  const expectedText = (sid: string, ref: string) => `<background-result kind="subagent" sessionID="${sid}" state="error" description="[ctf:${ref}]">\n`
    + 'Host isolated background child session (child_model_request_timeout). Check workbook, publications and remaining budget before deciding next step.\n</background-result>';

  it('validates the two optional timing options as safe positive integers', () => {
    const base = { client: { session: {} } as never, budget: { maxModelCalls: 1, maxObservableTokens: 1 }, expiresAt: Date.now() + 1000, workdir: '/nonexistent', skillRoot: '/nonexistent' };
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '5' as never]) {
      expect(() => new ControlService({ ...base, isolationNoticeAckMs: bad })).toThrow('invalid isolationNoticeAckMs');
      expect(() => new ControlService({ ...base, isolationWakeTimeoutMs: bad })).toThrow('invalid isolationWakeTimeoutMs');
    }
    expect(() => new ControlService({ ...base, isolationNoticeAckMs: 1, isolationWakeTimeoutMs: 1 })).not.toThrow();
  });

  it('pending -> sent -> delivered -> consumed: bounded keep-alive in every stage, the unconsumed queued notice is released after the ack window', async () => {
    const gate = deferred();
    const f = await fixture({ promptAsync: () => gate.promise, ackMs: 1000 });
    await f.bind('bg', true);
    const running = f.isolate('bg');
    await vi.waitFor(() => expect(f.promptAsync).toHaveBeenCalledTimes(1));
    const e = f.execution('bg');
    expect(e).toMatchObject({ mode: 'background', state: 'cancelled', delivered: true, delivery: 'stop_reply', isolationNotice: 'pending' });
    // pending has no time bound of its own (the two SDK races bound it).
    expect(f.c.hasOutstandingWork({}, Date.now() + 3_600_000)).toBe(true);
    const [input, opts] = f.promptAsync!.mock.calls[0]!;
    expect(input).toEqual({ sessionID: 'root', agent: 'coordinator', messageID: expect.stringMatching(/^msg_/), parts: [{ type: 'text', synthetic: true, text: expectedText('bg', e.ref) }] });
    expect(opts).toMatchObject({ throwOnError: true }); expect(opts.signal).toBeInstanceOf(AbortSignal);
    gate.resolve({ data: undefined });
    await expect(running).resolves.toMatchObject({ state: 'stopped' });
    const sent = f.execution('bg');
    expect(sent.isolationNotice).toBe('sent');
    expect(sent.isolationNoticeSentAt).toBeTypeOf('number');
    expect(f.c.hasOutstandingWork({}, sent.isolationNoticeSentAt! + 999)).toBe(true);
    expect(f.c.hasOutstandingWork({}, sent.isolationNoticeSentAt! + 1000)).toBe(false);
    expect(f.wakes()).toMatchObject([{ sessionID: 'bg', allow: true, detail: { ref: e.ref, role: 'domain-solver', challenge: 'X', reason: 'child_model_request_timeout', outcome: 'sent' } }]);
    expect(f.wakes()[0]!.reason).toBeUndefined();
    // OpenCode runs the synthetic wake through chat.message: the stop facts are delivered once and queued.
    expect(await f.notice('bg', e.ref, 'wake-1')).toMatchObject({ completionDisplays: [{ ref: e.ref, reason: 'child_model_request_timeout' }] });
    const queued = f.execution('bg');
    expect(queued).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'wake-1' });
    expect(f.c.hasOutstandingWork({}, queued.isolationNoticeQueuedAt! + 999)).toBe(true);
    // Negative: a queued isolation notice that is never consumed stops keeping the run alive after the ack window.
    expect(f.c.hasOutstandingWork({}, queued.isolationNoticeQueuedAt! + 1000)).toBe(false);
    expect(f.c.hasOutstandingWork({}, Date.now() + 3_600_000)).toBe(false);
    await f.c.handle('root', 'model.call', { agent: 'coordinator', messageID: 'wake-1', requestMessageIDs: ['wake-1'] });
    expect(f.execution('bg').delivery).toBe('consumed');
    expect(f.c.audit.filter(r => r.op === 'task.delivered')).toMatchObject([{ detail: { ref: e.ref, messageID: 'wake-1' } }]);
    expect(f.c.hasOutstandingWork({})).toBe(false);
    await expect(f.notice('bg', e.ref, 'wake-2')).rejects.toThrow('duplicate completion');
    expect(f.wakes()).toHaveLength(1);
    expect(f.c.stopReason).toBeUndefined();
  });

  it('a non-isolated queued background completion keeps its unbounded keep-alive (unchanged condition)', async () => {
    const f = await fixture();
    await f.bind('plain', true);
    const ref = f.execution('plain').ref;
    await f.c.handle('root', 'chat.message', { agent: 'coordinator', messageID: 'done-1', parts: [{ type: 'text', synthetic: true,
      text: `<task id="plain" state="completed">\n<summary>Background task completed: [ctf:${ref}]</summary>` }] });
    expect(f.execution('plain')).toMatchObject({ delivery: 'queued' });
    expect(f.execution('plain').isolationNotice).toBeUndefined();
    expect(f.c.hasOutstandingWork({}, Date.now() + 3_600_000)).toBe(true);
  });

  it('a native notice that arrives during the child abort wins: one already_delivered record, zero promptAsync calls', async () => {
    const f = await fixture();
    await f.bind('bg', true);
    const abortGate = deferred<{ data: boolean }>();
    f.client.session.abort.mockImplementationOnce(() => abortGate.promise);
    const running = f.isolate('bg');
    await vi.waitFor(() => expect(f.client.session.abort).toHaveBeenCalledTimes(1));
    const ref = f.execution('bg').ref;
    expect(f.execution('bg').isolationNotice).toBe('pending');
    await f.notice('bg', ref, 'native-1');
    expect(f.execution('bg')).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'native-1' });
    abortGate.resolve({ data: true });
    await running;
    expect(f.promptAsync).not.toHaveBeenCalled();
    expect(f.wakes()).toMatchObject([{ allow: true, detail: { ref, outcome: 'already_delivered', reason: 'child_model_request_timeout' } }]);
    expect(f.execution('bg').isolationNotice).toBe('delivered');
    await expect(f.notice('bg', ref, 'native-2')).rejects.toThrow('duplicate completion');
    expect(f.wakes()).toHaveLength(1);
  });

  it('a chat.message that lands while promptAsync is in flight is never downgraded from delivered', async () => {
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture({ promptAsync: async input => { await f.c.handle(input.sessionID, 'chat.message', { agent: input.agent, messageID: 'wake-inflight', parts: input.parts }); return { data: undefined }; } });
    await f.bind('bg', true);
    await f.isolate('bg');
    const e = f.execution('bg');
    expect(f.promptAsync).toHaveBeenCalledTimes(1);
    expect(e).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'wake-inflight' });
    expect(e.isolationNoticeSentAt).toBeUndefined();
    expect(f.wakes()).toMatchObject([{ allow: true, detail: { outcome: 'sent' } }]);
    expect(f.c.audit.filter(r => r.op === 'task.result' && (r.detail as { ref: string }).ref === e.ref)).toHaveLength(1);
  });

  it('a promptAsync that never settles (ignoring its signal) is cut by the independent race: failed, and a late notice still hands back exactly once', async () => {
    const f = await fixture({ promptAsync: () => new Promise(() => undefined), wakeTimeoutMs: 60 });
    await f.bind('bg', true);
    const started = Date.now();
    await expect(f.isolate('bg')).resolves.toMatchObject({ state: 'stopped' });
    expect(Date.now() - started).toBeLessThan(2000);
    const e = f.execution('bg');
    expect(e.isolationNotice).toBe('failed');
    expect(f.wakes()).toMatchObject([{ allow: false, reason: 'wake failed', detail: { ref: e.ref, outcome: 'failed', reason: 'child_model_request_timeout' } }]);
    expect(Object.keys(f.wakes()[0]!.detail as object).sort()).toEqual(['challenge', 'outcome', 'reason', 'ref', 'role']);
    expect(f.c.hasOutstandingWork({})).toBe(false);
    expect(f.c.stopReason).toBeUndefined();
    expect(await f.notice('bg', e.ref, 'late-1')).toMatchObject({ completionDisplays: [{ ref: e.ref }] });
    expect(f.execution('bg')).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'late-1' });
    expect(f.c.hasOutstandingWork({})).toBe(true);
    await expect(f.notice('bg', e.ref, 'late-2')).rejects.toThrow('duplicate completion');
    expect(f.c.audit.filter(r => r.op === 'task.result' && (r.detail as { ref: string }).ref === e.ref)).toHaveLength(1);
    expect(f.wakes()).toHaveLength(1);
  });

  it('a rejecting promptAsync is a failed wake, never an uncaught error or a run stop', async () => {
    const f = await fixture({ promptAsync: async () => { throw new Error(`sdk exploded ${SECRET}`); } });
    await f.bind('bg', true);
    await expect(f.isolate('bg')).resolves.toMatchObject({ state: 'stopped' });
    expect(f.execution('bg').isolationNotice).toBe('failed');
    expect(f.wakes()).toMatchObject([{ allow: false, reason: 'wake failed', detail: { outcome: 'failed' } }]);
    expect(JSON.stringify(f.c.audit)).not.toContain(SECRET);
    expect(f.c.stopReason).toBeUndefined();
  });

  it('caller abort ends the wake at once as skipped; a pre-aborted signal never calls promptAsync', async () => {
    const f = await fixture({ promptAsync: () => new Promise(() => undefined), wakeTimeoutMs: 60_000 });
    await f.bind('bg', true);
    const cancel = new AbortController();
    const started = Date.now();
    const running = f.isolate('bg', cancel.signal);
    await vi.waitFor(() => expect(f.promptAsync).toHaveBeenCalledTimes(1));
    expect(f.promptAsync!.mock.calls[0]![1].signal.aborted).toBe(false);
    cancel.abort();
    await running;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(f.promptAsync!.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(f.execution('bg').isolationNotice).toBe('failed');
    expect(f.wakes()).toMatchObject([{ allow: true, detail: { outcome: 'skipped' } }]);
    expect(f.c.hasOutstandingWork({})).toBe(false);

    const g = await fixture();
    await g.bind('bg2', true);
    await g.isolate('bg2', AbortSignal.abort());
    expect(g.promptAsync).not.toHaveBeenCalled();
    expect(g.wakes()).toMatchObject([{ allow: true, detail: { outcome: 'skipped' } }]);
    expect(g.execution('bg2').isolationNotice).toBe('failed');
  });

  it('without session.promptAsync the wake is recorded unavailable (allow:false) and the run is not held', async () => {
    const f = await fixture({ promptAsync: null });
    await f.bind('bg', true);
    await f.isolate('bg');
    expect(f.execution('bg').isolationNotice).toBe('failed');
    expect(f.wakes()).toMatchObject([{ allow: false, reason: 'wake unavailable', detail: { outcome: 'unavailable', reason: 'child_model_request_timeout' } }]);
    expect(f.c.hasOutstandingWork({})).toBe(false);
  });

  it('sync mode never sets a notice state nor sends a wake', async () => {
    const f = await fixture();
    await f.bind('sy', false);
    await f.isolate('sy');
    expect(f.execution('sy')).toMatchObject({ mode: 'sync', state: 'cancelled' });
    expect(f.execution('sy').isolationNotice).toBeUndefined();
    expect(f.promptAsync).not.toHaveBeenCalled();
    expect(f.wakes()).toHaveLength(0);
    expect(f.c.hasOutstandingWork({})).toBe(false);
  });

  it('the progress ledger projects model.child_isolated.wake through a fixed vocabulary, also for allow:false, and never echoes error text', async () => {
    const ledger = new ProgressLedger({ directory: dir, runId: 'run', redactions: [] });
    await ledger.initialize();
    ledger.append({ seq: 1, t: 1, at: Date.now(), sessionID: 'child', allow: true, op: 'model.child_isolated.wake', detail: { ref: 'r1', role: 'domain-solver', challenge: 'X',
      reason: 'child_model_stream_stalled', outcome: 'sent', error: `boom ${SECRET}`, text: SECRET } });
    ledger.append({ seq: 2, t: 2, at: Date.now(), sessionID: 'child', allow: false, reason: `wake failed ${SECRET}`, op: 'model.child_isolated.wake', detail: { ref: 'r1', role: 'domain-solver',
      challenge: 'X', reason: 'child_model_stream_stalled', outcome: 'failed', error: SECRET } });
    ledger.append({ seq: 3, t: 3, at: Date.now(), sessionID: 'child', allow: false, reason: 'wake unavailable', op: 'model.child_isolated.wake', detail: { reason: `forged ${SECRET}`, outcome: `forged ${SECRET}` } });
    await ledger.finalize({ status: 'completed', model: 'mock/mock-model', budget: { maxModelCalls: 1, maxObservableTokens: 1 }, usage: { availability: 'unavailable', observableTokens: 0, lowerBound: true } });
    const lines = (await readFile(join(dir, 'progress.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.op === 'model.child_isolated.wake');
    expect(lines[0]).toMatchObject({ kind: 'model', status: 'observed', summary: 'child isolation wake: sent',
      facts: { ref: 'r1', role: 'domain-solver', challenge: 'X', reason: 'child_model_stream_stalled', outcome: 'sent' } });
    expect(Object.keys(lines[0].facts).sort()).toEqual(['challenge', 'outcome', 'reason', 'ref', 'role']);
    expect(lines[1]).toMatchObject({ kind: 'model', status: 'denied', summary: 'child isolation wake: failed', facts: { outcome: 'failed' } });
    expect(Object.keys(lines[1].facts).sort()).toEqual(['challenge', 'outcome', 'reason', 'ref', 'role']);
    expect(lines[2]).toMatchObject({ kind: 'model', status: 'denied', summary: 'child isolation wake: observed' });
    expect(lines[2].facts ?? {}).toEqual({});
    expect(await readFile(join(dir, 'progress.jsonl'), 'utf8') + await readFile(join(dir, 'progress.md'), 'utf8')).not.toContain(SECRET);
  });
});

// V6.1 design §1.2 item 3: the launcher main loop with an idle root and an isolated background child.
describe('V6.1 §1.2 launch(): an isolated background child wakes the idle root instead of ending the run', () => {
  let rootState = 'idle';
  let captured: ControlService | undefined;
  const wakeCalls: Array<{ sessionID: string; agent: string; parts: Array<{ type: string; synthetic?: boolean; text: string }> }> = [];
  const client = () => ({ track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
    create: async () => ({ data: { id: 'root' } }),
    promptAsync: vi.fn(async (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic?: boolean; text: string }> }) => {
      if (input.parts[0]?.synthetic !== true) return {};
      wakeCalls.push(input);
      // Stand-in for OpenCode: the wake prompt runs through chat.message, then the next root request (model.call) consumes it.
      setTimeout(() => void (async () => {
        rootState = 'busy';
        await captured!.handle('root', 'chat.message', { agent: input.agent, messageID: 'wake-msg', parts: input.parts });
        await new Promise(r => setTimeout(r, 300));
        await captured!.handle('root', 'model.call', { agent: input.agent, provider: 'fake', model: 'model', messageID: 'wake-msg', requestMessageIDs: ['wake-msg'] });
        rootState = 'idle';
      })(), 50);
      return {};
    }),
    get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, title: sessionID } }),
    children: async () => ({ data: [] }),
    messages: async () => ({ data: [{ info: { id: 'u1', sessionID: 'root', role: 'user', time: { created: 1 } }, parts: [] },
      { info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', agent: 'coordinator', finish: 'stop', tokens: { input: 0, output: 0, reasoning: 0 }, time: { created: 2, completed: 3 } },
        parts: [{ type: 'text', text: 'waiting for the background child' }] }] }),
    status: async () => ({ data: { root: { type: rootState } } }),
    abort: vi.fn(async () => ({ data: true }))
  } });
  beforeEach(() => { rootState = 'idle'; captured = undefined; wakeCalls.length = 0; });

  it('isolation of a running background child: synthetic wake to the root, delivered and consumed before root_idle; completed, not cut short', async () => {
    await writeFile(join(dir, 'oc.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
    await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
    await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', opencode: { configPath: 'oc.json' }, challenges: 'challenges.json', reference: { enabled: false },
      learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 }, budget: { ...baseBudget }, os: { platform: 'linux' } }));
    fake.start.mockImplementation(async () => ({ client: client(), close: vi.fn(async () => undefined), version: 'fake-sdk-1' }));
    const bindRoot = ControlService.prototype.bindRoot;
    vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { captured = this; return bindRoot.call(this, id); });
    const ref = crypto.randomUUID();
    let hit: unknown;
    vi.spyOn(ControlService.prototype, 'checkModelReliabilityDetailed').mockImplementation(() => { const h = hit; hit = undefined; return h as never; });
    const isolate = vi.spyOn(ControlService.prototype, 'isolateChildReliabilityStop');
    const onStarted = async () => {
      const control = captured!;
      control.bindings.set('child-bg', { sessionID: 'child-bg', role: 'domain-solver', parentID: 'root', via: 'dispatch', scope: 'run', expiresAt: Date.now() + 60_000, state: 'active', boundAt: Date.now(), challengeId: 'offline' } as never);
      (control as unknown as { executions: Map<string, unknown> }).executions.set(ref, { mode: 'background', source: { status: 'unknown', userMessageID: null, observedAt: null, reason: 'pending' },
        resultFacts: null, ref, run: 'run', parent: 'root', callID: 'call-bg', role: 'domain-solver', challengeId: 'offline', childID: 'child-bg', state: 'running', delivered: false });
      // The root is idle while the background child runs; the child then fails its model request and is isolated.
      setTimeout(() => { hit = { action: 'isolate_child', reason: 'model_stream_stalled', sessionID: 'child-bg', admitNo: 7 }; }, 700);
    };
    const result = await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', experienceDb: 'isolated', deadlineMs: 15_000, onStarted });
    expect(result).toMatchObject({ status: 'completed' });
    expect(isolate).toHaveBeenCalledWith('child-bg', 'model_stream_stalled', expect.any(AbortSignal));
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]).toEqual({ sessionID: 'root', agent: 'coordinator', messageID: expect.stringMatching(/^msg_/), parts: [{ type: 'text', synthetic: true, text: `<background-result kind="subagent" sessionID="child-bg" state="error" description="[ctf:${ref}]">\n`
      + 'Host isolated background child session (child_model_stream_stalled). Check workbook, publications and remaining budget before deciding next step.\n</background-result>' }] });
    const run = JSON.parse(await readFile(join(dir, 'runs/run/state/run.json'), 'utf8'));
    expect(run).toMatchObject({ status: 'completed', stopReason: 'completed' });
    const progress = (await readFile(join(dir, 'runs/run/progress.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const wake = progress.filter(e => e.op === 'model.child_isolated.wake');
    expect(wake).toMatchObject([{ kind: 'model', summary: 'child isolation wake: sent', facts: { ref, outcome: 'sent', reason: 'child_model_stream_stalled' } }]);
    const delivered = progress.find(e => e.op === 'task.delivered');
    expect(delivered).toBeTruthy();
    const isolated = progress.find(e => e.op === 'model.child_isolated');
    const stop = progress.find(e => e.op === 'stop_marked');
    expect(isolated.seq).toBeLessThan(wake[0].seq);
    expect(wake[0].seq).toBeLessThan(delivered.seq);
    expect(delivered.seq).toBeLessThan(stop.seq);
    // The run did not end at the isolation: root_idle comes only after the wake was consumed.
    const timeline = run.timeline as Array<{ event: string; t: number }>;
    expect(timeline.map(e => e.event)).toContain('child_reliability_isolated');
    expect(timeline.find(e => e.event === 'root_idle')!.t).toBeGreaterThan(timeline.find(e => e.event === 'child_reliability_isolated')!.t + 300);
  });
});
