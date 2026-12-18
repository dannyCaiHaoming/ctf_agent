import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import {
  ENGINE_RETRY_GRACE_MIN_IDLE_MS, ENGINE_RETRY_GRACE_MS, ModelReliabilityTracker, NON_STREAM_PART_TYPES, parseModelEvent, TOOL_CALL_DELTA, type ModelReliabilityConfig
} from '../../apps/launcher/src/model-reliability.js';
import { agentPermission, createPluginHarness, readProductConfig, type PluginHarness } from './helpers/v2-plugin-test-harness.js';
import { EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_BOUNDS } from './eval-profile-expectations.js';

// V10 contract tests: synthetic events and explicit clocks only; no model, no container, no network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = 'fictional-v10-secret-0123456789';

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
    for (const key of ['delta', 'input', 'raw']) Object.defineProperty(data, key, { enumerable: true, get: () => { touched.push(key); return SECRET; } });
    await plugin.event('session.tool.input.delta', data);
    expect(touched).toEqual([]);
    expect(modelEvents()).toEqual([{ kind: 'stream_activity', messageID: 'a1', partType: 'tool-call-delta' }]);
    expect(JSON.stringify(modelEvents())).not.toContain(SECRET);
  });

  it('throttles repeated argument deltas like any other stream activity (started, delta and ended all count)', async () => {
    await toolInput('session.tool.input.started', { name: 'ctf_recon_note' });
    for (let i = 0; i < 4; i++) await toolInput('session.tool.input.delta', { delta: SECRET });
    await toolInput('session.tool.input.ended');
    expect(modelEvents()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(modelEvents()).toEqual(Array(2).fill({ kind: 'stream_activity', messageID: 'a1', partType: 'tool-call-delta' }));
  });

  it.each([
    ['called', 'session.tool.called', { input: { value: SECRET } }], ['success', 'session.tool.success', { content: [{ type: 'text', text: SECRET }] }],
    ['failed', 'session.tool.failed', { error: { message: SECRET } }], ['called without input', 'session.tool.called', {}], ['success without content', 'session.tool.success', {}]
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
    const { t, record } = tracker({ maxProviderRetries: 0 });
    t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool' }, 50_000);
    expect(record()).toMatchObject({ firstActivityAt: null, lastActivityAt: 0 });
    t.event('root', forwarded, 60_000);
    expect(record()).toMatchObject({ firstActivityAt: 60_000, lastActivityAt: 60_000 });
    // v2.5.1 streams argument deltas live: the host idle check stays active during argument streaming.
    expect(t.check(undefined, 60_000 + IDLE - 1)).toBeUndefined();
    expect(t.check(undefined, 60_000 + IDLE)).toBe('model_stream_stalled');
    // Legacy 1.19.3 `tool-call` activity (no further deltas) defers to the engine chunkTimeout + host request limit.
    const legacy = tracker({ maxProviderRetries: 0 });
    legacy.t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool-call' }, 60_000);
    expect(legacy.t.check(undefined, 60_000 + IDLE + 30_000)).toBeUndefined();
    expect(legacy.t.check(undefined, 360_000)).toBe('model_request_timeout');
  });

  it('re-enables host idle check after a retry or non-tool-call stream activity, and ignores duplicate retry polls', () => {
    const { t, activity, retry, record } = tracker();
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
    const t2 = tracker({ maxProviderRetries: 0 });
    t2.t.event('root', { kind: 'stream_activity', messageID: 'a1', partType: 'tool-call' }, 1_000);
    t2.activity(5_000);
    expect(t2.t.check(undefined, 5_000 + IDLE)).toBe('model_stream_stalled');
  });
});

const IDLE = 90_000;
const CONFIG: ModelReliabilityConfig = { modelRequestTimeoutMs: 360_000, modelHeaderTimeoutMs: IDLE, modelStreamIdleTimeoutMs: IDLE, maxProviderRetries: 3, maxChildReliabilityStops: 6 };
/** One admitted call of `root` (admitNo 1) started at 0. */
function tracker(over: Partial<ModelReliabilityConfig> = {}) {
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
    const { t, activity, retry, retries, record } = tracker();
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
    const viaPoll = tracker();
    viaPoll.activity(1000);
    const late = 1000 + IDLE + ENGINE_RETRY_GRACE_MS + 600;
    expect(viaPoll.t.check({ root: { type: 'retry', attempt: 3, message: 'SSE read timed out' } }, late)).toBeUndefined();
    expect(viaPoll.record()).toMatchObject({ retryAttempts: 3, lastActivityAt: late });
    const viaPart = tracker();
    viaPart.t.event('root', parseModelEvent({ kind: 'retry_part', attempt: 1, errorName: 'APIError', statusCode: 503 })!, 80_000);
    expect(viaPart.record()).toMatchObject({ retryAttempts: 1, lastActivityAt: 80_000 });
  });

  it('never moves the last activity backwards', () => {
    const { activity, retry, record } = tracker();
    activity(5000);
    retry(1, 4000);
    expect(record().lastActivityAt).toBe(5000);
  });

  it('a retry beyond the limit still stops: stalled after stream activity, provider_error for an HTTP error', () => {
    const stalled = tracker({ maxProviderRetries: 1 });
    stalled.activity(1000);
    stalled.retry(1, 50_000);
    stalled.retry(2, 60_000);
    expect(stalled.record().lastActivityAt).toBe(50_000);
    expect(stalled.t.check(undefined, 60_100)).toBe('model_stream_stalled');
    expect(stalled.record()).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', providerErrorClass: 'network_or_timeout' });
    const provider = tracker({ maxProviderRetries: 0 });
    provider.retry(1, 2000, { statusCode: 503 });
    expect(provider.record().lastActivityAt).toBe(0);
    expect(provider.t.check(undefined, 2100)).toBe('provider_error');
    expect(provider.record()).toMatchObject({ outcome: 'provider_error', timeoutSource: 'provider_retry_limit', providerErrorClass: 'server_error' });
  });

  it('a later retry does not revive a call that already failed', () => {
    const { t, activity, retry, record } = tracker();
    activity(1000);
    t.event('root', parseModelEvent({ kind: 'session_error', errorName: 'APIError', statusCode: 500 })!, 2000);
    retry(1, 3000);
    expect(record().lastActivityAt).toBe(1000);
    expect(t.check(undefined, 3100)).toBe('provider_error');
  });

  it('repeated retries stay bounded by the request limit', () => {
    const { t, activity, retry, record } = tracker();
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
    const { t, activity, record } = tracker();
    activity(1000);
    expectStallAt(t, 1000 + IDLE + ENGINE_RETRY_GRACE_MS);
    expect(record()).toMatchObject({ outcome: 'stream_stalled', timeoutSource: 'stream_idle_timeout', retryAttempts: 0 });
  });

  it('keeps the grace after a retry while another is left, and drops it on the last allowed attempt', () => {
    const left = tracker();
    left.retry(2, 20_000);
    expectStallAt(left.t, 20_000 + IDLE + ENGINE_RETRY_GRACE_MS);
    const last = tracker();
    last.retry(3, 20_000);
    expectStallAt(last.t, 20_000 + IDLE);
  });

  it('has no grace with zero retries or an idle limit below the minimum', () => {
    const none = tracker({ maxProviderRetries: 0 });
    none.activity(1000);
    expectStallAt(none.t, 1000 + IDLE);
    const below = tracker({ modelStreamIdleTimeoutMs: ENGINE_RETRY_GRACE_MIN_IDLE_MS - 1 });
    below.activity(1000);
    expectStallAt(below.t, 1000 + ENGINE_RETRY_GRACE_MIN_IDLE_MS - 1);
    const at = tracker({ modelStreamIdleTimeoutMs: ENGINE_RETRY_GRACE_MIN_IDLE_MS });
    at.activity(1000);
    expectStallAt(at.t, 1000 + ENGINE_RETRY_GRACE_MIN_IDLE_MS + ENGINE_RETRY_GRACE_MS);
  });

  it('does not delay the request limit, and an expired grace still isolates a child without locking the run', () => {
    const request = tracker({ modelRequestTimeoutMs: IDLE });
    expect(request.t.check(undefined, IDLE)).toBe('model_request_timeout');
    const { t, record } = tracker();
    expect(t.checkDetailed(undefined, IDLE + ENGINE_RETRY_GRACE_MS - 1, { rootSessionId: 'parent' })).toBeUndefined();
    expect(t.checkDetailed(undefined, IDLE + ENGINE_RETRY_GRACE_MS, { rootSessionId: 'parent' }))
      .toEqual({ action: 'isolate_child', reason: 'model_stream_stalled', sessionID: 'root', admitNo: 1 });
    expect(record().outcome).toBe('stream_stalled');
    expect(t.checkDetailed(undefined, IDLE * 3, { rootSessionId: 'parent' })).toBeUndefined();
  });
});

describe('V10-1C eval-primary bounds and V10-2 closure hand-back', () => {
  const BOUNDS = RELIABILITY_BOUNDS;
  const profile = (name: string) => join(REPO, 'config', `release-profile.${name}.example.json`);

  it('loads with the authorized bounds, keeps the turn closure, and leaves eval-baseline without them', async () => {
    expect((await loadReleaseProfile(profile('eval-primary'))).budget).toMatchObject({ ...BOUNDS, solverClosureAfterTurnMs: EVAL_PRIMARY_EXPECTED_BUDGET.solverClosureAfterTurnMs });
    const baseline = JSON.parse(readFileSync(profile('eval-baseline'), 'utf8')).budget;
    for (const key of Object.keys(BOUNDS)) expect(baseline).not.toHaveProperty(key);
    const line = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(l => l.startsWith('`eval-primary` '))!;
    for (const text of ['總時限 6 分', '各 1.5 分', '`maxProviderRetries: 3`', '`maxChildReliabilityStops: 6`']) expect(line).toContain(text);
  });

  // V16-1: the `## 交回` section, the `- \`closure.state\`` line start and the batching phrases of domain-solver.md are no longer
  // locked here. Host guarantees stay tested elsewhere: closure keeps the hand-back tools and refuses exploration
  // (solver-stagnation-closure), and the post-closure grace cap stops the session and wakes the Coordinator (v12 V12-2).
  // The tools a hand-back needs are checked below by effective permission. Batching into 1–2 turns is guidance:
  // V16 P2 manual review and V16-4 observation.
  it('the solver may call the hand-back tools it needs in closure: publish and workbook write', () => {
    const config = readProductConfig();
    for (const tool of ['ctf_artifact_publish', 'ctf_recon_note']) expect(agentPermission(config, 'domain-solver', tool), tool).toBe('allow');
  });
});
