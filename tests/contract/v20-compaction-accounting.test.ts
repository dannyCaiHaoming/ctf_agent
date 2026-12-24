import { describe, expect, it, vi } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { extractCompactions, normalizeV2Messages, wrapV2Client } from '../../packages/opencode-bridge/src/v2-client.js';
import {
  ModelReliabilityTracker, continuationSaturated, evaluateContextPressure, parseModelEvent, requestSaturated, type ModelCallRecord, type ModelReliabilityConfig
} from '../../apps/launcher/src/model-reliability.js';
import { type ControlService, summarizeUsage, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { ExperienceStore } from '../../apps/launcher/src/experience-store.js';
import { progressDigest } from '../../apps/launcher/src/progress-ledger.js';
import { assertOutputLimitAboveClosureFloor, hardeningBudget } from '../../apps/launcher/src/launch.js';
import { CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS, hardeningBudgetError } from '../../apps/cli/src/composition/releaseProfile.js';
import { Blocked } from '../../apps/launcher/src/blocked.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { buildControlService } from './helpers/control-service-harness.js';
import { modelCallRecord, reportedPromptUsage } from './helpers/model-call-records.js';

/** V20 §4.3 / §4.4 host side: compaction usage, tracker events, context pressure after a compaction, the admission gate and the resume refusal. */

const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const tokens = (input: number, output = 1, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } });

// -----------------------------------------------------------------------------------------------------------------
// Bridge: compactions next to, never inside, the normalized messages
// -----------------------------------------------------------------------------------------------------------------

describe('V20 C: session.messages reports compactions beside the unchanged message list', () => {
  const raw = [
    { type: 'user', id: 'u1', text: 'go', time: { created: 1 } },
    { type: 'assistant', id: 'a1', agent: 'domain-solver', content: [], time: { created: 2, completed: 3 }, finish: 'stop', tokens: tokens(10) },
    { type: 'compaction', id: 'c1', status: 'completed', reason: 'auto', time: { created: 4 }, summary: 'SUMMARY TEXT', tokens: tokens(100, 20, 3) },
    { type: 'compaction', id: 'c2', status: 'running', reason: 'auto', time: { created: 5 }, summary: '' },
    { type: 'compaction', id: 'c3', status: 'failed', reason: 'auto', time: { created: 6 }, error: { type: 'x' } },
    { type: 'idle', id: 'i1', outcome: 'completed', time: { created: 7 } }
  ];

  it('extracts id, status, created and legal tokens only, never the summary, and keeps each id once', () => {
    expect(extractCompactions(raw)).toEqual([
      { id: 'c1', status: 'completed', created: 4, tokens: { input: 100, output: 20, reasoning: 3, cache: { read: 0, write: 0 } } },
      { id: 'c2', status: 'running', created: 5 },
      { id: 'c3', status: 'failed', created: 6 }
    ]);
    expect(JSON.stringify(extractCompactions(raw))).not.toContain('SUMMARY TEXT');
    expect(extractCompactions([...raw, { ...raw[2]!, tokens: tokens(999) }]).filter(c => c.id === 'c1')).toHaveLength(1);
    // Illegal counters mean "no tokens", never a substituted 0.
    expect(extractCompactions([{ type: 'compaction', id: 'c9', status: 'completed', tokens: { input: 1, output: -1, reasoning: 0 } },
      { type: 'compaction', id: 'c8', status: 'weird' }, { type: 'compaction', status: 'completed' }, null, 'x'])).toEqual([{ id: 'c9', status: 'completed' }]);
  });

  it('leaves normalizeV2Messages unchanged: a compaction is neither a trigger nor an assistant', () => {
    const withCompactions = normalizeV2Messages('s1', raw);
    const without = normalizeV2Messages('s1', raw.filter(m => m.type !== 'compaction'));
    expect(withCompactions).toEqual(without);
    expect(withCompactions.map(m => m.info.role)).toEqual(['user', 'assistant']);
  });

  it('the wrapped client returns {data, compactions} over every page', async () => {
    const pages = [{ data: raw.slice(0, 3), cursor: { next: 'p2' } }, { data: raw.slice(3), cursor: {} }];
    const rawClient: any = { message: { list: vi.fn(async () => pages.shift()) } };
    const client = wrapV2Client(rawClient, '/dir');
    const result = await client.session.messages({ sessionID: 's1' });
    expect(result.data.map(m => m.info.id)).toEqual(['u1', 'a1']);
    expect(result.compactions.map(c => c.id)).toEqual(['c1', 'c2', 'c3']);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// Tracker: compaction events and the settlement of compaction calls
// -----------------------------------------------------------------------------------------------------------------

describe('V20 D2: compaction terminal events only ever touch the latest compaction call', () => {
  const cfg = (over: Partial<ModelReliabilityConfig> = {}): ModelReliabilityConfig =>
    ({ modelRequestTimeoutMs: 600_000, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: 3000, maxProviderRetries: 0, maxChildReliabilityStops: 2, ...over });
  const make = (over: Partial<ModelReliabilityConfig> = {}) => { const settled: ModelCallRecord[] = []; return { t: new ModelReliabilityTracker(cfg(over), { onSettled: r => settled.push(r) }), settled }; };
  const primary = (t: ModelReliabilityTracker, admitNo: number, now: number, extra: Record<string, unknown> = {}) =>
    t.start({ admitNo, sessionID: 's', role: 'domain-solver', provider: 'p', model: 'm', userMessageID: `u${admitNo}`, requestKind: 'primary', ...extra }, now);
  const compaction = (t: ModelReliabilityTracker, admitNo: number, now: number) =>
    t.start({ admitNo, sessionID: 's', role: 'domain-solver', provider: 'p', model: 'm', requestKind: 'compaction' }, now);
  const of = (t: ModelReliabilityTracker, admitNo: number) => t.snapshot().find(r => r.admitNo === admitNo)!;
  const ended = (usage = { input: 4321, output: 321, reasoning: 0 }) => parseModelEvent({ kind: 'compaction', status: 'ended', tokens: usage })!;

  it('parses only the two terminal statuses and sanitized tokens', () => {
    expect(parseModelEvent({ kind: 'compaction', status: 'ended', tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: -1 } }, text: 'SECRET' }))
      .toEqual({ kind: 'compaction', status: 'ended', tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4 } } });
    expect(parseModelEvent({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 503 })).toEqual({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 503 });
    expect(parseModelEvent({ kind: 'compaction', status: 'started' })).toBeUndefined();
    expect(parseModelEvent({ kind: 'compaction' })).toBeUndefined();
  });

  it('ended settles the open compaction call completed and backfills its usage', () => {
    const { t } = make();
    primary(t, 1, 0); t.toolStarted('s', 10);
    compaction(t, 2, 100);
    t.event('s', ended(), 900);
    expect(of(t, 2)).toMatchObject({ outcome: 'completed', requestKind: 'compaction', endedAt: 900, observedUsage: { availability: 'reported', input: 4321, output: 321, reasoning: 0 },
      promptUsage: { availability: 'unavailable' } });
    expect(of(t, 1)).toMatchObject({ requestKind: 'primary', outcome: 'completed', endedAt: 10 });
  });

  it('a compaction followed by a primary start is completed, not incomplete', () => {
    const { t } = make();
    compaction(t, 1, 0);
    primary(t, 2, 500);
    expect(of(t, 1)).toMatchObject({ outcome: 'completed', endedAt: 500 });
    // A primary call that is superseded without a completion signal stays incomplete, as before.
    primary(t, 3, 600);
    expect(of(t, 2)).toMatchObject({ outcome: 'incomplete' });
  });

  it('a late ended after the next primary started still fills the compaction usage and never settles or alters the primary', () => {
    const { t, settled } = make();
    compaction(t, 1, 0);
    primary(t, 2, 500);
    t.event('s', { kind: 'stream_activity', partType: 'text' }, 520);
    const primaryBefore = JSON.stringify(of(t, 2));
    t.event('s', ended({ input: 70, output: 7, reasoning: 0 }), 600);
    expect(of(t, 1)).toMatchObject({ outcome: 'completed', endedAt: 500, observedUsage: { availability: 'reported', input: 70, output: 7 } });
    expect(JSON.stringify(of(t, 2))).toBe(primaryBefore);
    expect(of(t, 2).outcome).toBeNull();
    expect(settled.map(r => r.admitNo)).toEqual([1]);
    // Usage is monotonic: a second reading never replaces the first.
    t.event('s', ended({ input: 9, output: 9, reasoning: 0 }), 700);
    expect(of(t, 1).observedUsage).toMatchObject({ input: 70, output: 7 });
  });

  it('ended with no compaction call in the session is ignored, and another session is never touched', () => {
    const { t } = make();
    primary(t, 1, 0);
    t.event('s', ended(), 10);
    expect(of(t, 1)).toMatchObject({ outcome: null, observedUsage: { availability: 'unavailable' } });
    compaction(t, 2, 20);
    t.event('other', ended(), 30);
    expect(of(t, 2).outcome).toBeNull();
  });

  it('failed follows the normal error path of the compaction call (settled provider_error when reliability is not enforced)', () => {
    const { t } = make({ maxProviderRetries: null as never });
    compaction(t, 1, 0);
    t.event('s', parseModelEvent({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 500, tokens: { input: 5, output: 0, reasoning: 0 } })!, 50);
    expect(of(t, 1)).toMatchObject({ outcome: 'provider_error', providerErrorClass: 'server_error', observedUsage: { availability: 'reported', input: 5 } });
  });

  it('compaction stream activity keeps the idle watchdog quiet; silence still stalls', () => {
    const { t } = make({ modelStreamIdleTimeoutMs: 2000 });
    compaction(t, 1, 0);
    for (const at of [1500, 3000, 4500]) { t.event('s', { kind: 'stream_activity', partType: 'compaction-delta' }, at); expect(t.check({}, at + 100)).toBeUndefined(); }
    expect(t.check({}, 4500 + 2000 + 300)).toBe('model_stream_stalled');
  });

  it('V22: with several compactions in a session a terminal event names none of them and is ignored', () => {
    const { t, settled } = make({ maxProviderRetries: null as never });
    compaction(t, 1, 0); primary(t, 2, 100);
    compaction(t, 3, 200);
    t.event('s', ended({ input: 11, output: 1, reasoning: 0 }), 300); // The first compaction's late end must not settle the second.
    t.event('s', parseModelEvent({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 500, tokens: { input: 12, output: 0, reasoning: 0 } })!, 310);
    expect(of(t, 3)).toMatchObject({ outcome: null, providerErrorClass: null, httpStatusCode: null });
    for (const n of [1, 3]) expect(of(t, n).observedUsage.availability, String(n)).toBe('unavailable');
    expect(settled.map(r => r.admitNo)).toEqual([1, 2]);
    primary(t, 4, 400); // Only the next primary shows that the open one succeeded.
    expect(of(t, 3)).toMatchObject({ outcome: 'completed', endedAt: 400 });
  });

  it('V22: an ended after a failure changes nothing, whether the failure settled the call or still waits for the check', () => {
    const failed = parseModelEvent({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 500 })!;
    const free = make({ modelRequestTimeoutMs: null, modelStreamIdleTimeoutMs: null, maxProviderRetries: null }).t;
    compaction(free, 1, 0); free.event('s', failed, 50); free.event('s', ended(), 60);
    expect(of(free, 1)).toMatchObject({ outcome: 'provider_error', endedAt: 50 });
    const held = make().t;
    compaction(held, 1, 0); held.event('s', failed, 50); held.event('s', ended(), 60);
    expect(of(held, 1).outcome).toBeNull();
    expect(held.check({}, 70)).toBe('provider_error');
  });

  it('V22: only a following primary or the ended of a single compaction confirms success for the checkpoint count', () => {
    const bound = { executionRef: 'ex-1' };
    const start = (t: ModelReliabilityTracker, admitNo: number, now: number) => t.start({ admitNo, sessionID: 's', role: 'domain-solver', provider: 'p', model: 'm', requestKind: 'compaction', ...bound }, now);
    const outcome = (act: (t: ModelReliabilityTracker) => void) => { const { t } = make({ maxProviderRetries: null as never }); start(t, 1, 0); act(t); return t.confirmedCompactions('ex-1'); };
    expect(outcome(() => undefined)).toEqual([]);
    expect(outcome(t => primary(t, 2, 100, bound))).toEqual([1]);
    expect(outcome(t => { t.event('s', ended(), 50); t.event('s', ended(), 60); primary(t, 2, 100, bound); })).toEqual([1]);
    expect(outcome(t => { t.event('s', { kind: 'status', status: 'idle' }, 50); primary(t, 2, 100, bound); })).toEqual([]);
    expect(outcome(t => { t.toolStarted('s', 50); primary(t, 2, 100, bound); })).toEqual([]);
    expect(outcome(t => start(t, 2, 100))).toEqual([]);
    expect(outcome(t => { t.event('s', parseModelEvent({ kind: 'compaction', status: 'failed', errorName: 'APIError', statusCode: 500 })!, 50); primary(t, 2, 100, bound); })).toEqual([]);
    // The confirming primary may belong to a resumed execution; the count stays with the compaction's own.
    const { t } = make(); start(t, 1, 0); primary(t, 2, 100, { executionRef: 'ex-2' });
    expect([t.confirmedCompactions('ex-1'), t.confirmedCompactions('ex-2')]).toEqual([[1], []]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------------------------------------------

const limitsOf = (engineMaxTokens: number) => ({ availability: 'reported' as const, hostCap: 100_000, engineMaxTokens, effectiveMaxTokens: engineMaxTokens });

describe('V20 D3: context pressure only judges the calls after the last successful compaction', () => {
  const LIMITS = new Map<string, number>([['p/m', 128_000]]);
  const heavy = { promptUsage: reportedPromptUsage(120_000) };

  it('a succeeded compaction discards earlier pressure; a failed or incomplete one does not', () => {
    const before = [modelCallRecord(1, heavy), modelCallRecord(2, heavy)]; // equal ratios: the later call anchors
    expect(evaluateContextPressure(before, LIMITS, { warnRatio: 0.75 })).toMatchObject({ admitNo: 2 });
    expect(evaluateContextPressure([...before, modelCallRecord(3, { requestKind: 'compaction' })], LIMITS, { warnRatio: 0.75 })).toBeUndefined();
    expect(evaluateContextPressure([...before, modelCallRecord(3, { requestKind: 'compaction', outcome: 'provider_error' })], LIMITS, { warnRatio: 0.75 })).toMatchObject({ admitNo: 2 });
    expect(evaluateContextPressure([...before, modelCallRecord(3, { requestKind: 'compaction', outcome: 'incomplete' })], LIMITS, { warnRatio: 0.75 })).toMatchObject({ admitNo: 2 });
    // Calls after the compaction are judged on their own, and only after the LAST successful compaction.
    expect(evaluateContextPressure([...before, modelCallRecord(3, { requestKind: 'compaction' }), modelCallRecord(4, { promptUsage: reportedPromptUsage(10_000) })], LIMITS, { warnRatio: 0.75 })).toBeUndefined();
    expect(evaluateContextPressure([...before, modelCallRecord(3, { requestKind: 'compaction' }), modelCallRecord(4, heavy)], LIMITS, { warnRatio: 0.75 })).toMatchObject({ admitNo: 4 });
    expect(evaluateContextPressure([modelCallRecord(1, heavy), modelCallRecord(2, { requestKind: 'compaction' }), modelCallRecord(3, heavy), modelCallRecord(4, { requestKind: 'compaction' })], LIMITS, { warnRatio: 0.75 })).toBeUndefined();
  });

  it('repeated length finishes before a compaction no longer count toward the low-cap trigger', () => {
    const length = (n: number) => modelCallRecord(n, { finish: 'length', requestMaxTokens: limitsOf(1024) });
    expect(evaluateContextPressure([length(1), length(2)], LIMITS, { minMaxTokens: 2048 })).toMatchObject({ trigger: 'low_max_tokens_repeated_length', lengthCalls: 2 });
    expect(evaluateContextPressure([length(1), length(2), modelCallRecord(3, { requestKind: 'compaction' }), length(4)], LIMITS, { minMaxTokens: 2048 })).toBeUndefined();
  });
});

describe('V20 D4: saturation facts come from the engine value only', () => {
  it('requestSaturated: a reported engine limit at or below the floor; absent, invalid or unobserved values never count', () => {
    const base = { requestMaxTokensObserved: true, engineMaxTokens: 4096 };
    expect(requestSaturated(base, 4096)).toBe(true);
    expect(requestSaturated({ ...base, engineMaxTokens: 4097 }, 4096)).toBe(false);
    expect(requestSaturated({ ...base, engineMaxTokens: 1 }, 4096)).toBe(true);
    for (const bad of [null, undefined, 0, -5, 1.5, Number.NaN, '1024', Number.MAX_SAFE_INTEGER + 2]) expect(requestSaturated({ requestMaxTokensObserved: true, engineMaxTokens: bad }, 4096), String(bad)).toBe(false);
    expect(requestSaturated({ requestMaxTokensObserved: true, engineMaxTokens: 1024, engineMaxTokensInvalid: true }, 4096)).toBe(false);
    expect(requestSaturated({ requestMaxTokensObserved: true, engineMaxTokens: 1024, engineMaxTokensInvalid: 'yes' }, 4096)).toBe(false);
    expect(requestSaturated({ requestMaxTokensObserved: false, engineMaxTokens: 1024 }, 4096)).toBe(false);
    expect(requestSaturated({ engineMaxTokens: 1024 }, 4096)).toBe(false);
  });

  it('continuationSaturated: the last primary is saturated and no compaction completed after it', () => {
    const sat = (n: number) => modelCallRecord(n, { requestMaxTokens: limitsOf(1024) });
    const ok = (n: number) => modelCallRecord(n, { requestMaxTokens: limitsOf(32_000) });
    expect(continuationSaturated([ok(1), sat(2)], 4096)).toBe(true);
    expect(continuationSaturated([sat(1), ok(2)], 4096)).toBe(false);
    expect(continuationSaturated([], 4096)).toBe(false);
    expect(continuationSaturated([modelCallRecord(1)], 4096)).toBe(false); // unobserved limit
    expect(continuationSaturated([sat(1), modelCallRecord(2, { requestKind: 'compaction' })], 4096)).toBe(false);
    expect(continuationSaturated([sat(1), modelCallRecord(2, { requestKind: 'compaction', outcome: 'provider_error' })], 4096)).toBe(true);
    expect(continuationSaturated([sat(1), modelCallRecord(2, { requestKind: 'compaction', outcome: 'incomplete' })], 4096)).toBe(true);
    // A compaction that came before the saturated primary does not help it.
    expect(continuationSaturated([modelCallRecord(1, { requestKind: 'compaction' }), sat(2)], 4096)).toBe(true);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// ControlService
// -----------------------------------------------------------------------------------------------------------------

type CompactionRead = { id: string; status: 'running' | 'completed' | 'failed'; tokens?: { input: number; output: number; reasoning: number } };
function fixture(budget: Partial<RunBudget> = {}) {
  const root = temp.tempDir('v20-control-');
  mkdirSync(join(root, 'workspace/X/materials'), { recursive: true });
  const store = new ExperienceStore(join(root, 'experience.sqlite'), []);
  const agents = new Map<string, string>();
  const state = { messages: [] as any[], compactions: undefined as CompactionRead[] | undefined };
  const client = { session: { get: async ({ sessionID }: any) => ({ data: { id: sessionID, parentID: 'root', agent: agents.get(sessionID) } }),
    messages: async ({ sessionID }: any) => ({ data: state.messages, ...(state.compactions && sessionID === 'sx' ? { compactions: state.compactions } : {}) }), children: async () => ({ data: [] }), abort: async () => ({ data: true }) } };
  const service = buildControlService({ client: client as never, runId: 'A', experienceStore: store, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 30 * 60000,
    budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 3, ...budget },
    challenges: [{ id: 'X', title: null, target: null, reachability: null, materials: [], materialsDir: join(root, 'workspace/X/materials') }] });
  service.bindRoot('root');
  temp.register(async () => { await service.stopAll('cleanup'); store.close(); });
  let n = 0;
  const exec = (sid: string, tool: string, args: object) => service.handle(sid, 'tool.execute', { tool, args, callID: `c${++n}`, messageID: `m${n}` }) as Promise<any>;
  /** A running domain-solver (or other role) execution bound through the native dispatch path. */
  const dispatch = async (sid: string, role = 'domain-solver') => {
    agents.set(sid, role);
    if (role !== 'recovery-critic') await exec('root', 'challenge.assign', { role, challenge: 'X' });
    const callID = `t${++n}`;
    await service.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: true } });
    await service.handle('root', 'tool.after', { tool: 'task', callID, metadata: { sessionId: sid }, output: 'running' });
    await service.handle(sid, 'chat.message', { agent: role });
  };
  const settle = (sid: string) => { for (const e of internalsOf(service).executions.values()) if (e.childID === sid) e.state = 'completed'; };
  const modelCall = (sid: string, body: Record<string, unknown> = {}) => service.handle(sid, 'model.call', { agent: 'domain-solver', provider: 'p', model: 'm', requestKind: 'primary', ...body }) as Promise<any>;
  const observed = (engineMaxTokens: unknown) => ({ requestMaxTokensObserved: true, engineMaxTokens });
  const resume = (sid: string, role = 'domain-solver') => service.handle('root', 'tool.before', { tool: 'task', callID: `r${++n}`, args: { subagent_type: role, task_id: sid, background: true } }) as Promise<any>;
  const closures = () => service.audit.filter(r => r.op === 'solver.closure');
  return { service, exec, dispatch, settle, modelCall, observed, resume, closures, state, agents };
}

describe('V20 D1: compaction usage counts toward the session usage and the observable budget', () => {
  const baseMessages = [{ info: { id: 'a1', sessionID: 'sx', role: 'assistant', tokens: { input: 100, output: 10, reasoning: 0 }, time: { completed: 2 } } }];

  it('adds completed and failed compactions once per id, with monotonic max, without counting them as assistant messages', async () => {
    const f = fixture();
    await f.dispatch('sx');
    f.service.observeUsage('sx', baseMessages as never, [
      { id: 'c1', status: 'completed', tokens: tokens(4000, 300) }, { id: 'c2', status: 'failed', tokens: tokens(50, 5) }, { id: 'c3', status: 'running' }]);
    let usage = f.service.usageSnapshot().sessions.sx!;
    expect(usage).toMatchObject({ assistantMessages: 1, availability: 'reported', input: 4150, output: 315, reasoning: 0, incomplete: false });
    expect(f.service.observed).toBe(4150 + 315);
    // The same ids again (smaller, larger, duplicated within the read) never double count.
    f.service.observeUsage('sx', baseMessages as never, [{ id: 'c1', status: 'completed', tokens: tokens(10, 1) }, { id: 'c2', status: 'failed', tokens: tokens(60, 5) },
      { id: 'c3', status: 'completed', tokens: tokens(7, 7) }]);
    usage = f.service.usageSnapshot().sessions.sx!;
    expect(usage).toMatchObject({ assistantMessages: 1, input: 100 + 4000 + 60 + 7, output: 10 + 300 + 5 + 7 });
    // The total follows, and a terminal state never goes back to running.
    f.service.observeUsage('sx', baseMessages as never, [{ id: 'c3', status: 'running' }]);
    expect(f.service.usageSnapshot().total).toMatchObject({ input: 4167 });
  });

  it('marks a terminal compaction without legal tokens incomplete (never 0), but not a running one; later tokens clear it', async () => {
    const f = fixture();
    await f.dispatch('sx');
    f.service.observeUsage('sx', baseMessages as never, [{ id: 'c1', status: 'running' }]);
    expect(f.service.usageSnapshot().sessions.sx).toMatchObject({ incomplete: false, input: 100 });
    f.service.observeUsage('sx', baseMessages as never, [{ id: 'c1', status: 'completed' }]);
    expect(f.service.usageSnapshot().sessions.sx).toMatchObject({ incomplete: true, input: 100 });
    f.service.observeUsage('sx', baseMessages as never, [{ id: 'c1', status: 'completed', tokens: tokens(5, 1) }]);
    expect(f.service.usageSnapshot().sessions.sx).toMatchObject({ incomplete: false, input: 105 });
    // Without any compactions argument (older callers) nothing changes.
    expect(summarizeUsage(baseMessages as never)).toMatchObject({ assistantMessages: 1, input: 100 });
  });

  it('refreshObserved (every model.call) reads the compactions; a client that reports none is read as having none', async () => {
    const f = fixture();
    await f.dispatch('sx');
    f.state.messages = baseMessages;
    await f.modelCall('sx');
    expect(f.service.observed).toBe(110);
    f.state.compactions = [{ id: 'c1', status: 'completed', tokens: { input: 4000, output: 300, reasoning: 0 } }];
    await f.modelCall('sx');
    expect(f.service.observed).toBe(110 + 4300);
    f.state.compactions = undefined;
    await f.modelCall('sx');
    expect(f.service.observed).toBe(110 + 4300); // a lost read never erases consumption
  });

  it('a compaction can use up the observable budget', async () => {
    const f = fixture({ maxObservableTokens: 5000 });
    await f.dispatch('sx');
    f.state.messages = baseMessages;
    f.state.compactions = [{ id: 'c1', status: 'completed', tokens: { input: 4900, output: 100, reasoning: 0 } }];
    await expect(f.modelCall('sx')).rejects.toThrow('budget');
  });
});

describe('V20 D4: the admission gate puts a saturated domain-solver into closure and leaves everything else alone', () => {
  it('enters closure context_pressure once, still admits the call, and surfaces the closure state', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    const first = await f.modelCall('sx', f.observed(32_000));
    expect(first).toMatchObject({ admitNo: 1, role: 'domain-solver' });
    expect(f.closures()).toEqual([]);
    const second = await f.modelCall('sx', f.observed(1024));
    expect(second).toMatchObject({ admitNo: 2 });
    expect(f.closures()).toHaveLength(1);
    expect(f.closures()[0]).toMatchObject({ allow: true, sessionID: 'sx', detail: { trigger: 'context_pressure', engineMaxTokens: 1024, contextClosureMinOutputTokens: 4096 } });
    await f.modelCall('sx', f.observed(1024));
    expect(f.closures()).toHaveLength(1); // one way, once
    const projection = await f.service.handle('sx', 'context.prepare', { placement: 'chat.message' }) as any;
    expect(JSON.parse(projection.text.slice(projection.text.indexOf('{'))).state.closure).toMatchObject({ state: 'closure', reason: 'context_pressure' });
    // The ledger knows the reason.
    const digest = progressDigest(f.service.audit as never, { runId: 'A' }) as any;
    expect(JSON.stringify(digest)).toContain('context_pressure');
  });

  it('boundary: exactly the floor is saturated, one above is not', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', f.observed(4097));
    expect(f.closures()).toEqual([]);
    await f.modelCall('sx', f.observed(4096));
    expect(f.closures()).toHaveLength(1);
  });

  it.each([
    ['absent engine limit', { requestMaxTokensObserved: true, engineMaxTokens: null }],
    ['unobserved', {}],
    ['invalid flag', { requestMaxTokensObserved: true, engineMaxTokens: null, engineMaxTokensInvalid: true }],
    ['illegal value', { requestMaxTokensObserved: true, engineMaxTokens: 0 }],
    ['compaction request', { requestKind: 'compaction', requestMaxTokensObserved: true, engineMaxTokens: 512 }],
    ['unknown kind', { requestKind: undefined, requestMaxTokensObserved: true, engineMaxTokens: 512 }]
  ])('does not judge %s', async (_label, body) => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', body);
    expect(f.closures()).toEqual([]);
  });

  it('is off without the budget field, and only the domain-solver is judged', async () => {
    const off = fixture();
    await off.dispatch('sx');
    await off.modelCall('sx', off.observed(256));
    expect(off.closures()).toEqual([]);
    const gated = fixture({ contextClosureMinOutputTokens: 4096 });
    await gated.dispatch('cr', 'recovery-critic');
    await gated.modelCall('cr', { ...gated.observed(256), agent: 'recovery-critic' });
    expect(gated.closures()).toEqual([]);
  });

  it('an earlier closure trigger keeps its own reason', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096, solverClosureAfterModelCalls: 1 });
    await f.dispatch('sx');
    await f.modelCall('sx', f.observed(1024));
    expect(f.closures().map(r => (r.detail as any).trigger)).toEqual(['turn_model_calls']);
  });

  it('the field alone makes the closure configured (the state is reported without any other trigger)', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    const projection = await f.service.handle('sx', 'context.prepare', { placement: 'chat.message' }) as any;
    expect(JSON.parse(projection.text.slice(projection.text.indexOf('{'))).state.closure).toMatchObject({ state: 'exploration' });
    const plain = fixture();
    await plain.dispatch('sx');
    const bare = await plain.service.handle('sx', 'context.prepare', { placement: 'chat.message' }) as any;
    expect(JSON.parse(bare.text.slice(bare.text.indexOf('{'))).state.closure).toEqual({ state: null, stop: null, run_stop: null });
  });
});

describe('V27 §3.3.2: a compaction is no turn call but stays inside the global and time limits', () => {
  const compaction = { requestKind: 'compaction' };
  const turnCalls = (f: ReturnType<typeof fixture>) => f.service.executionSnapshot().find(e => e.childID === 'sx')!.modelCalls;
  const triggers = (f: ReturnType<typeof fixture>) => f.closures().map(r => (r.detail as any).trigger);

  it('uses an admission number and a call record, not a turn call; an unknown kind still counts', async () => {
    const f = fixture({ solverClosureAfterModelCalls: 2 });
    await f.dispatch('sx');
    await f.modelCall('sx');
    expect(await f.modelCall('sx', compaction)).toMatchObject({ admitNo: 2 });
    expect(await f.modelCall('sx', compaction)).toMatchObject({ admitNo: 3 });
    expect([turnCalls(f), f.service.admitted, f.service.modelCallSnapshot().length]).toEqual([1, 3, 3]);
    expect(triggers(f)).toEqual([]);
    await f.modelCall('sx', { requestKind: 'mystery' });
    expect(turnCalls(f)).toBe(2);
    expect(triggers(f)).toEqual(['turn_model_calls']);
  });

  it('is refused by the exhausted run-wide call budget like any other call', async () => {
    const f = fixture({ maxModelCalls: 2 });
    await f.dispatch('sx');
    await f.modelCall('sx'); await f.modelCall('sx', compaction);
    await expect(f.modelCall('sx', compaction)).rejects.toThrow('budget');
    expect(f.service.admitted).toBe(2);
  });

  it('still observes the timed triggers, and never context_pressure', async () => {
    const f = fixture({ solverClosureReserveMs: 60 * 60_000, solverClosureAfterModelCalls: 1, contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', { ...compaction, ...f.observed(512) });
    expect(triggers(f)).toEqual(['time_reserve']);
  });
});

describe('V20 D5: a saturated, never-compacted session is not resumed by task_id', () => {
  const DENIAL = 'denied: dispatch: session context saturated: engine output limit at or below contextClosureMinOutputTokens and no compaction since. dispatch a fresh session without task_id';

  it('refuses before any declaration is consumed, for any role, and the message fits the plugin limit', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', f.observed(1024));
    f.settle('sx');
    await f.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    await expect(f.resume('sx')).rejects.toThrow(DENIAL);
    expect(DENIAL.length).toBeLessThanOrEqual(400);
    // The declaration is still there: a fresh dispatch is admitted with it, and no dispatch.resume was recorded.
    expect(f.service.audit.filter(r => r.op === 'dispatch.resume')).toEqual([]);
    expect(internalsOf(f.service).getDeclaration('root', 'domain-solver')).toMatchObject({ challenge: 'X' });
    // Other roles resuming a saturated session of theirs are refused as well.
    await f.dispatch('cr', 'recovery-critic');
    await f.modelCall('cr', { ...f.observed(1024), agent: 'recovery-critic' });
    f.settle('cr');
    await expect(f.resume('cr', 'recovery-critic')).rejects.toThrow(DENIAL);
  });

  it('allows the resume when the last primary is not saturated, when there is no floor, or without any observed limit', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', f.observed(1024));
    await f.modelCall('sx', f.observed(32_000));
    f.settle('sx');
    await f.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(await f.resume('sx')).toMatchObject({ allowed: true });
    const noFloor = fixture();
    await noFloor.dispatch('sx');
    await noFloor.modelCall('sx', noFloor.observed(1024));
    noFloor.settle('sx');
    await noFloor.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(await noFloor.resume('sx')).toMatchObject({ allowed: true });
    const unseen = fixture({ contextClosureMinOutputTokens: 4096 });
    await unseen.dispatch('sx');
    await unseen.modelCall('sx');
    unseen.settle('sx');
    await unseen.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(await unseen.resume('sx')).toMatchObject({ allowed: true });
  });

  it('a compaction that completed after the saturated call lifts the refusal; a failed one does not', async () => {
    const f = fixture({ contextClosureMinOutputTokens: 4096 });
    await f.dispatch('sx');
    await f.modelCall('sx', f.observed(1024));
    await f.modelCall('sx', { requestKind: 'compaction', ...f.observed(8000) });
    await f.service.handle('sx', 'model.event', { kind: 'compaction', status: 'failed', errorName: 'APIError', tokens: { input: 5, output: 1, reasoning: 0 } });
    f.settle('sx');
    await f.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    await expect(f.resume('sx')).rejects.toThrow(DENIAL);
    const g = fixture({ contextClosureMinOutputTokens: 4096 });
    await g.dispatch('sx');
    await g.modelCall('sx', g.observed(1024));
    await g.modelCall('sx', { requestKind: 'compaction', ...g.observed(8000) });
    await g.service.handle('sx', 'model.event', { kind: 'compaction', status: 'ended', tokens: { input: 5, output: 1, reasoning: 0 } });
    g.settle('sx');
    await g.exec('root', 'challenge.assign', { role: 'domain-solver', challenge: 'X' });
    expect(await g.resume('sx')).toMatchObject({ allowed: true });
  });
});

describe('V20 D4: the budget field in profile validation and launch', () => {
  it('validates 1024..16384 integers and nothing else', () => {
    expect(CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS).toEqual({ min: 1024, max: 16_384 });
    for (const ok of [1024, 4096, 16_384]) expect(hardeningBudgetError({ contextClosureMinOutputTokens: ok }), String(ok)).toBeUndefined();
    for (const bad of [1023, 16_385, 0, -1, 4096.5, '4096', true, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(hardeningBudgetError({ contextClosureMinOutputTokens: bad }), String(bad)).toBe('budget.contextClosureMinOutputTokens');
    }
    expect(hardeningBudgetError({})).toBeUndefined();
  });

  it('is forwarded by hardeningBudget only when present, and the constructor refuses an invalid value', () => {
    expect(hardeningBudget({ contextClosureMinOutputTokens: 2048 } as never)).toEqual({ contextClosureMinOutputTokens: 2048 });
    expect(hardeningBudget({} as never)).toEqual({});
    expect(() => fixture({ contextClosureMinOutputTokens: 100 })).toThrow('invalid budget.contextClosureMinOutputTokens');
  });

  it('blocks the launch when an active role declares an output limit at or below the floor; unknown limits and an absent floor pass', () => {
    const config = (output?: number) => ({ providers: { p: { models: { m: { ...(output !== undefined ? { limit: { context: 200_000, output } } : {}) } } } } });
    const input = (output: number | undefined, minOutputTokens: number | undefined) =>
      ({ config: config(output), defaultModel: 'p/m', agentModels: {}, roles: ['coordinator', 'domain-solver'], ...(minOutputTokens !== undefined ? { minOutputTokens } : {}) });
    expect(() => assertOutputLimitAboveClosureFloor(input(4096, 4096))).toThrow(/contextClosureMinOutputTokens \(4096\) must be below the declared output limit of coordinator \(4096\)/);
    expect(() => assertOutputLimitAboveClosureFloor(input(2000, 4096))).toThrow(Blocked);
    expect(() => assertOutputLimitAboveClosureFloor(input(4097, 4096))).not.toThrow();
    expect(() => assertOutputLimitAboveClosureFloor(input(undefined, 4096))).not.toThrow();
    expect(() => assertOutputLimitAboveClosureFloor(input(1000, undefined))).not.toThrow();
    // A per-role model that differs from the default is the one judged.
    expect(() => assertOutputLimitAboveClosureFloor({ config: { providers: { p: { models: { big: { limit: { context: 1, output: 32_000 } }, small: { limit: { context: 1, output: 2048 } } } } } },
      defaultModel: 'p/big', agentModels: { 'domain-solver': 'p/small' }, roles: ['coordinator', 'domain-solver'], minOutputTokens: 4096 })).toThrow(/domain-solver \(2048\)/);
  });
});

describe('V20: the role output cap clamps primary calls and never compaction calls', () => {
  it('clamps primary (and a missing requestKind) to the role cap but leaves compaction at the remaining budget', async () => {
    const f = fixture({ roleMaxOutputTokens: { 'domain-solver': 4096 } });
    await f.dispatch('sx');
    expect(await f.modelCall('sx')).toMatchObject({ maxOutputTokens: 4096 });
    expect(await f.modelCall('sx', { requestKind: undefined })).toMatchObject({ maxOutputTokens: 4096 });
    const compaction = await f.modelCall('sx', { requestKind: 'compaction' });
    expect(compaction.maxOutputTokens).toBe(100_000);
    expect(internalsOf(f.service).admissionCaps.get(compaction.admitNo)).toBe(100_000);
  });

  it('keeps compaction bounded by the remaining observable budget', async () => {
    const f = fixture({ roleMaxOutputTokens: { 'domain-solver': 2048 }, maxObservableTokens: 10_000 });
    await f.dispatch('sx');
    f.service.observeUsage('sx', [{ info: { id: 'a1', sessionID: 'sx', role: 'assistant', tokens: { input: 5000, output: 1000, reasoning: 0 }, time: { completed: 2 } } }] as never);
    const observedTokens = (f.service as any).observed as number;
    const room = Math.floor(10_000 - observedTokens);
    expect(room).toBeLessThan(10_000);
    expect(room).toBeGreaterThan(2048);
    expect(await f.modelCall('sx')).toMatchObject({ maxOutputTokens: 2048 });
    expect(await f.modelCall('sx', { requestKind: 'compaction' })).toMatchObject({ maxOutputTokens: room });
  });
});
