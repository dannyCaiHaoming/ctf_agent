import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fake = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedPi: fake.start }));

import { ControlService } from '../../apps/launcher/src/control-service.js';
import { ProgressLedger } from '../../apps/launcher/src/progress-ledger.js';
import { launch, statusForStopReason } from '../../apps/launcher/src/launch.js';
import { loadPiConfig, PROVIDER_TIMER_MAX_MS, type PiRuntimeEvent, type StartManagedPiOptions } from '@ctf/pi-bridge';
import { controlEndpoint, controlRpc, fakeManagedPi, piConfigDocument } from './helpers/pi-launch-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { createControlHarness, buildControlService } from './helpers/control-service-harness.js';
import { deferred } from './helpers/async-utils.js';
import { bindSession } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';

// Model reliability isolation and launch wiring (V17-P5b): fixtures and stand-ins only; no engine process,
// no provider, no network beyond the loopback control RPC.
const SECRET = 'fictional-reliability-secret-0123456789';
const baseBudget = { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 };
let dir: string;
const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); fake.start.mockReset(); delete process.env.MODEL_RELIABILITY_TEST_KEY; } });
beforeEach(() => { dir = realpathSync(temp.tempDir('model-reliability-')); });

describe('Pi provider timeout options: validation and pass-through', () => {
  const write = async (timeouts: Record<string, unknown>) => {
    const path = join(dir, `pi-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify({ model: 'p/m', providers: { p: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '$PI_TIMEOUT_KEY', timeouts, models: { m: {} } } } }));
    return path;
  };
  const env = { PI_TIMEOUT_KEY: 'synthetic-timeout-key' };
  it('accepts false or 1..2^31-1 for requestMs/headerMs/streamIdleMs and blocks anything else before start', async () => {
    expect(PROVIDER_TIMER_MAX_MS).toBe(2_147_483_647);
    await expect(loadPiConfig(await write({ requestMs: false, headerMs: 1, streamIdleMs: 2_147_483_647 }), env)).resolves.toBeTruthy();
    for (const bad of [0, -5, 1.5, 2_147_483_648, true, '300000', null]) {
      for (const key of ['requestMs', 'headerMs', 'streamIdleMs']) {
        await expect(loadPiConfig(await write({ [key]: bad }), env)).rejects.toThrow(`blocked_configuration: providers.p.timeouts.${key}`);
      }
    }
  });
});

describe('ControlService wiring', () => {
  const service = (budget: Record<string, unknown> = {}) => {
    const client = { session: { messages: async () => ({ data: [] }), children: async () => ({ data: [] }), abort: async () => ({ data: true }),
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID } }) } };
    const s = buildControlService({ client: client as never, budget: { maxModelCalls: 10, maxObservableTokens: 1000, ...budget }, expiresAt: Date.now() + 60_000,
      workdir: '/nonexistent', skillRoot: '/nonexistent' });
    s.bindRoot('root');
    return s;
  };
  it('audits each new provider retry with the four host facts', async () => {
    const s = service();
    await s.handle('root', 'model.call', { agent: 'coordinator', provider: 'mock', model: 'mock-model', messageID: 'u1' });
    await s.handle('root', 'model.event', { kind: 'retry_part', messageID: 'a1', attempt: 2, errorName: 'APIError', statusCode: 503, isRetryable: true });
    expect(s.audit.filter(r => r.op === 'model.retry').map(r => r.detail)).toEqual([{ admitNo: 1, attempt: 2, providerErrorClass: 'server_error', httpStatusCode: 503 }]);
  });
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
});

/** SDK stand-in for `launch()`: one root turn whose assistant fields and status each caller scripts. */
const launchClient = (assistant: () => Record<string, unknown>, rootType: () => string, parts: unknown[] = [],
  promptAsync: (input: any) => Promise<unknown> = async () => ({})) => ({ track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) }, session: {
  create: async () => ({ data: { id: 'root' } }), promptAsync,
  get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, title: sessionID } }),
  children: async () => ({ data: [] }),
  messages: async () => ({ data: [{ info: { id: 'u1', sessionID: 'root', role: 'user', time: { created: 1 } }, parts: [] },
    { info: { id: 'a1', sessionID: 'root', role: 'assistant', parentID: 'u1', agent: 'coordinator', tokens: { input: 0, output: 0, reasoning: 0 }, ...assistant() }, parts }] }),
  status: async () => ({ data: { root: { type: rootType() } } }),
  abort: vi.fn(async () => ({ data: true }))
} });
/** The offline one-challenge launch inputs under this case's `dir`. */
const writeLaunchFiles = async (budget: Record<string, unknown>, timeouts?: Record<string, unknown>) => {
  process.env.MODEL_RELIABILITY_TEST_KEY = SECRET;
  const pi = piConfigDocument('MODEL_RELIABILITY_TEST_KEY');
  await writeFile(join(dir, 'pi.json'), JSON.stringify({ ...pi, providers: { fake: { ...pi.providers.fake, ...(timeouts ? { timeouts } : {}) } } }));
  await writeFile(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'offline', statement: 'fixture' }] }));
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ profileId: 't', pi: { configPath: 'pi.json' }, challenges: 'challenges.json', reference: { enabled: false },
    learning: { enabled: false, maxObservableTokens: 1, wallClockMs: 1 }, budget, os: { platform: 'linux' } }));
};
/** Hands the ControlService that `launch()` builds to the case. */
const captureService = (capture: (service: ControlService) => void) => {
  const bindRoot = ControlService.prototype.bindRoot;
  vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { capture(this); return bindRoot.call(this, id); });
};

describe('launch(): cancellation, terminal mapping and evidence', () => {
  it('maps every stop reason to exactly one run status', () => {
    expect(Object.fromEntries(['completed', 'deadline', 'budget', 'user_cancelled', 'model_request_timeout', 'model_stream_stalled', 'provider_error', 'error'].map(r => [r, statusForStopReason(r)]))).toEqual({
      completed: 'completed', deadline: 'deadline_exceeded', budget: 'budget_exceeded', user_cancelled: 'cancelled',
      model_request_timeout: 'failed', model_stream_stalled: 'failed', provider_error: 'failed', error: 'failed' });
  });

  let rootStatus: string;
  let lastStartSignal: AbortSignal | undefined;
  let engine: StartManagedPiOptions;
  const client = () => launchClient(() => ({ time: { created: Date.now() } }), () => rootStatus);
  const setup = async (budget: Record<string, unknown> = {}, timeouts?: Record<string, unknown>) => {
    await writeLaunchFiles({ ...baseBudget, ...budget }, timeouts);
    rootStatus = 'busy'; lastStartSignal = undefined;
    fake.start.mockImplementation(async (options: StartManagedPiOptions) => {
      engine = options; lastStartSignal = options.signal; return fakeManagedPi(client());
    });
  };
  const admit = async (rootId: string) => {
    await controlRpc(controlEndpoint(engine), rootId, 'model.call', { agent: 'coordinator', provider: 'fake', model: 'model', messageID: 'u1',
      requestMessageIDs: ['u1'], contextDeliveries: [], requestKind: 'primary', requestMaxTokensObserved: true, engineMaxTokens: 1000 });
  };
  const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
  const options = (signal?: AbortSignal, extra: Record<string, unknown> = {}) => ({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run',
    experienceDb: 'isolated', ...(signal ? { signal } : {}), ...extra });

  it('pre-start abort: nothing is created and the engine is never started', async () => {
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
    expect(await json('state/run.json')).toMatchObject({ status: 'cancelled', stopReason: 'user_cancelled', engineStarted: false,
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
    await setup({ modelRequestTimeoutMs: 300, modelStreamIdleTimeoutMs: 300 }, { requestMs: false, streamIdleMs: 900_000, headerMs: 1000 });
    const result = await launch(options(undefined, { onStarted: async ({ rootId }: { rootId: string }) => admit(rootId) }));
    expect(result).toMatchObject({ code: 1, status: 'failed' });
    expect(engine.config.providers.fake!.timeouts).toEqual({ requestMs: 300, streamIdleMs: 300, headerMs: 1000 });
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

  it('writes the gate ledgers after every session stopped and before the engine closes, with free text masked', async () => {
    await setup();
    const order: string[] = [];
    fake.start.mockImplementation(async (startOptions: StartManagedPiOptions) => {
      engine = startOptions;
      return fakeManagedPi(client(), {
        stopAll: async () => { order.push('stopAll'); },
        gateLedgers: async () => {
          order.push('gateLedgers');
          return { root: { requests: [], compactions: [], refusals: [{ code: 'gate_refused', requestKind: 'primary', created: 1, detail: `control said ${SECRET}` }] } };
        },
        close: async () => { order.push('close'); }
      });
    });
    const result = await launch(options(undefined, { deadlineMs: 700, onStarted: async ({ rootId }: { rootId: string }) => admit(rootId) }));
    expect(result).toMatchObject({ status: 'deadline_exceeded' });
    expect(order).toEqual(['stopAll', 'gateLedgers', 'close']);
    const written = await readFile(join(dir, 'runs/run/evidence/gate-ledger.json'), 'utf8');
    expect(written).not.toContain(SECRET);
    expect(JSON.parse(written)).toEqual({ root: { requests: [], compactions: [], refusals: [{ code: 'gate_refused', requestKind: 'primary', created: 1, detail: 'control said <redacted>' }] } });
  });

  it('a Worker that cannot return its ledgers leaves a timeline note and does not block the run record', async () => {
    await setup();
    fake.start.mockImplementation(async (startOptions: StartManagedPiOptions) => {
      engine = startOptions;
      return fakeManagedPi(client(), { gateLedgers: async () => { throw new Error(`worker gone ${SECRET}`); } });
    });
    const result = await launch(options(undefined, { deadlineMs: 700, onStarted: async ({ rootId }: { rootId: string }) => admit(rootId) }));
    expect(result).toMatchObject({ status: 'deadline_exceeded' });
    expect(existsSync(join(dir, 'runs/run/evidence/gate-ledger.json'))).toBe(false);
    const run = await json('state/run.json');
    expect(run.timeline.map((e: { event: string }) => e.event)).toContain('gate_ledger_unavailable');
    expect(JSON.stringify(run)).not.toContain(SECRET);
  });
});

describe('V4 §2.5 ControlService.isolateChildReliabilityStop', () => {
  const fixture = async (budget: Record<string, unknown> = {}) => {
    const h = createControlHarness(temp, {
      runId: 'iso',
      budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 2, modelRequestTimeoutMs: 1000, ...budget },
      store: { redactions: [] },
      expiresInMs: 60_000,
      challenges: [{ id: 'X' }]
    });
    const c = h.service;
    let n = 0;
    const exec = (sid: string, tool: string, args: object) => h.execute(sid, tool, args, { callID: `x${++n}`, messageID: `m${n}` });
    const bind = async (sid: string, background: boolean) => {
      await h.dispatch(sid, { role: 'domain-solver', challenge: 'X', background, callID: `dispatch-${sid}`, messageID: `u-${sid}` });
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
    const execution = (sid: string) => h.execution(sid);
    const isolate = async (sid: string) => {
      const hit = c.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
      expect(hit).toMatchObject({ action: 'isolate_child', sessionID: sid, reason: 'model_request_timeout' });
      return c.isolateChildReliabilityStop(hit!.sessionID, hit!.reason);
    };
    return { c, client: h.client, store: h.store!, exec, bind, execution, isolate };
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
    expect(f.c.hasOutstandingWork()).toBe(false);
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
    const sync = internalsOf(f.c).syncCalls.get('root/dispatch-sy')!;
    expect(sync).toMatchObject({ state: 'done', displayed: false, facts: { reason: 'child_model_request_timeout' } });
    expect(f.execution('sy')).toMatchObject({ mode: 'sync', state: 'cancelled', reliabilityStop: { reason: 'child_model_request_timeout' } });
    expect(f.c.hasOutstandingWork()).toBe(false);
    const after = () => f.c.handle('root', 'tool.after', { tool: 'task', callID: 'dispatch-sy', metadata: { sessionId: 'sy', parentSessionId: 'root' },
      output: '<task id="sy" state="error">aborted</task>' }) as Promise<any>;
    const first = await after();
    expect(first).toMatchObject({ ok: true, syncDisplay: { callID: 'dispatch-sy', completeness: 'unknown', reason: 'child_model_request_timeout',
      localStop: { reason: 'child_model_request_timeout', result: { state: 'stopped' } } } });
    expect(await after()).toEqual({ ok: true });
    await f.c.handle('root', 'task.event', { callID: 'dispatch-sy', state: 'error' });
    expect(sync.facts!.reason).toBe('child_model_request_timeout');
    expect(f.c.audit.some(r => r.op === 'sync.failed')).toBe(false);
    expect(f.c.publicationSnapshot()).toEqual(publications);
    expect(f.c.hasOutstandingWork()).toBe(false);
    expect(f.c.stopReason).toBeUndefined();
  });

  it('sync with only a task.event error (no tool.after): released at once, child_* facts are not overwritten by native_error', async () => {
    const f = await fixture();
    await f.bind('se', false);
    const publications = structuredClone(f.c.publicationSnapshot());
    const workbook = structuredClone(f.store.allRecords('iso', 'X'));
    await f.isolate('se');
    expect(f.c.hasOutstandingWork()).toBe(false);
    await f.c.handle('root', 'task.event', { callID: 'dispatch-se', state: 'error' });
    const sync = internalsOf(f.c).syncCalls.get('root/dispatch-se')!;
    expect(sync).toMatchObject({ state: 'done', facts: { reason: 'child_model_request_timeout' } });
    expect(f.execution('se').resultFacts).toMatchObject({ reason: 'child_model_request_timeout' });
    expect(f.c.audit.some(r => r.op === 'sync.failed')).toBe(false);
    expect(f.c.hasOutstandingWork()).toBe(false);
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
  const client = () => launchClient(() => ({ time: { created: Date.now(), completed: Date.now() },
    ...(rootError ? { error: { name: 'APIError', data: { statusCode: 503 } } } : {}) }), () => rootState);
  const setup = async (budget: Record<string, unknown>) => {
    await writeLaunchFiles({ ...baseBudget, ...budget });
    fake.start.mockImplementation(async () => fakeManagedPi(client()));
    captureService(service => { captured = service; });
  };
  const json = async (name: string) => JSON.parse(await readFile(join(dir, 'runs/run', name), 'utf8'));
  const options = (extra: Record<string, unknown> = {}) => ({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', experienceDb: 'isolated', ...extra });
  // A bound child with one admitted model request that will cross the request limit (no dispatch flow needed for the tracker).
  const hangingChild = (control: ControlService) => {
    bindSession(control, 'child-1', 'domain-solver', 'offline');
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

describe('V6.1 §1 background isolation wake', () => {
  type Prompt = (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic: boolean; text: string }> }, opts: { throwOnError: boolean; signal: AbortSignal }) => Promise<unknown>;
  const fixture = async (options: { promptAsync?: Prompt | null; ackMs?: number; wakeTimeoutMs?: number } = {}) => {
    const h = createControlHarness(temp, {
      runId: 'wake',
      budget: { maxModelCalls: 50, maxObservableTokens: 100_000, maxToolJobs: 2, modelRequestTimeoutMs: 1000 },
      store: { redactions: [] },
      expiresInMs: 60_000,
      challenges: [{ id: 'X' }],
      ...(options.ackMs ? { isolationNoticeAckMs: options.ackMs } : {}),
      ...(options.wakeTimeoutMs ? { isolationWakeTimeoutMs: options.wakeTimeoutMs } : {}),
      ...(options.promptAsync !== null ? { client: { promptAsync: options.promptAsync ?? (async () => ({ data: undefined })) } } : {})
    });
    const c = h.service, promptAsync = h.promptAsync;
    const bind = async (sid: string, background: boolean) => {
      await h.dispatch(sid, { role: 'domain-solver', challenge: 'X', background, callID: `dispatch-${sid}`, messageID: `u-${sid}` });
      await c.handle(sid, 'model.call', { agent: 'domain-solver', messageID: `u-${sid}` });
    };
    const execution = (sid: string) => h.execution(sid);
    const live = () => internalsOf(c).executions;
    const isolate = (sid: string, signal?: AbortSignal) => {
      const hit = c.checkModelReliabilityDetailed({}, Date.now() + 1500, { rootSessionId: 'root' });
      expect(hit).toMatchObject({ action: 'isolate_child', sessionID: sid, reason: 'model_request_timeout' });
      return c.isolateChildReliabilityStop(hit!.sessionID, hit!.reason, signal);
    };
    const wakes = () => c.audit.filter(r => r.op === 'model.child_isolated.wake');
    const notice = (sid: string, ref: string, messageID: string, synthetic = true) => c.handle('root', 'chat.message', { agent: 'coordinator', messageID, parts: [{ type: 'text', synthetic,
      text: `<task id="${sid}" state="error">\n<summary>Background task failed: [ctf:${ref}]</summary>` }] }) as Promise<any>;
    return { c, client: h.client, promptAsync, bind, execution, live, isolate, wakes, notice };
  };
  const expectedText = (sid: string, ref: string) => `<background-result kind="subagent" sessionID="${sid}" state="error" description="[ctf:${ref}]">\n`
    + 'Host isolated background child session (child_model_request_timeout). Check workbook, publications and remaining budget before deciding next step.\n</background-result>';
  it('validates the two optional timing options as safe positive integers', () => {
    const base = { client: { session: {} } as never, budget: { maxModelCalls: 1, maxObservableTokens: 1 }, expiresAt: Date.now() + 1000, workdir: '/nonexistent', skillRoot: '/nonexistent' };
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '5' as never]) {
      expect(() => buildControlService({ ...base, isolationNoticeAckMs: bad })).toThrow('invalid isolationNoticeAckMs');
      expect(() => buildControlService({ ...base, isolationWakeTimeoutMs: bad })).toThrow('invalid isolationWakeTimeoutMs');
    }
    expect(() => buildControlService({ ...base, isolationNoticeAckMs: 1, isolationWakeTimeoutMs: 1 })).not.toThrow();
  });

  it('pending -> sent -> delivered -> consumed: bounded keep-alive in every stage, the unconsumed queued notice is released after the ack window', async () => {
    const gate = deferred<unknown>();
    const f = await fixture({ promptAsync: () => gate.promise, ackMs: 1000 });
    await f.bind('bg', true);
    const running = f.isolate('bg');
    await vi.waitFor(() => expect(f.promptAsync).toHaveBeenCalledTimes(1));
    const e = f.execution('bg');
    expect(e).toMatchObject({ mode: 'background', state: 'cancelled', delivered: true, delivery: 'stop_reply', isolationNotice: 'pending' });
    // pending has no time bound of its own (the two SDK races bound it).
    expect(f.c.hasOutstandingWork(Date.now() + 3_600_000)).toBe(true);
    const [input, opts] = f.promptAsync!.mock.calls[0]!;
    expect(input).toEqual({ sessionID: 'root', agent: 'coordinator', messageID: expect.stringMatching(/^msg_/), parts: [{ type: 'text', synthetic: true, text: expectedText('bg', e.ref) }] });
    expect(opts).toMatchObject({ throwOnError: true }); expect(opts.signal).toBeInstanceOf(AbortSignal);
    gate.resolve({ data: undefined });
    await expect(running).resolves.toMatchObject({ state: 'stopped' });
    const sent = f.execution('bg');
    expect(sent.isolationNotice).toBe('sent');
    expect(sent.isolationNoticeSentAt).toBeTypeOf('number');
    expect(f.c.hasOutstandingWork(sent.isolationNoticeSentAt! + 999)).toBe(true);
    expect(f.c.hasOutstandingWork(sent.isolationNoticeSentAt! + 1000)).toBe(false);
    expect(f.wakes()).toMatchObject([{ sessionID: 'bg', allow: true, detail: { ref: e.ref, role: 'domain-solver', challenge: 'X', reason: 'child_model_request_timeout', outcome: 'sent' } }]);
    expect(f.wakes()[0]!.reason).toBeUndefined();
    // The engine runs the synthetic wake through chat.message: the stop facts are delivered once and queued.
    expect(await f.notice('bg', e.ref, 'wake-1')).toMatchObject({ completionDisplays: [{ ref: e.ref, reason: 'child_model_request_timeout' }] });
    const queued = f.execution('bg');
    expect(queued).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'wake-1' });
    expect(f.c.hasOutstandingWork(queued.isolationNoticeQueuedAt! + 999)).toBe(true);
    // Negative: a queued isolation notice that is never consumed stops keeping the run alive after the ack window.
    expect(f.c.hasOutstandingWork(queued.isolationNoticeQueuedAt! + 1000)).toBe(false);
    expect(f.c.hasOutstandingWork(Date.now() + 3_600_000)).toBe(false);
    await f.c.handle('root', 'model.call', { agent: 'coordinator', messageID: 'wake-1', requestMessageIDs: ['wake-1'] });
    expect(f.execution('bg').delivery).toBe('consumed');
    expect(f.c.audit.filter(r => r.op === 'task.delivered')).toMatchObject([{ detail: { ref: e.ref, messageID: 'wake-1' } }]);
    expect(f.c.hasOutstandingWork()).toBe(false);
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
    expect(f.c.hasOutstandingWork(Date.now() + 3_600_000)).toBe(true);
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
    expect(f.c.hasOutstandingWork()).toBe(false);
    expect(f.c.stopReason).toBeUndefined();
    expect(await f.notice('bg', e.ref, 'late-1')).toMatchObject({ completionDisplays: [{ ref: e.ref }] });
    expect(f.execution('bg')).toMatchObject({ isolationNotice: 'delivered', delivery: 'queued', noticeMessageID: 'late-1' });
    expect(f.c.hasOutstandingWork()).toBe(true);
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
    expect(f.c.hasOutstandingWork()).toBe(false);

    const g = await fixture();
    await g.bind('bg2', true);
    await g.isolate('bg2', AbortSignal.abort());
    expect(g.promptAsync).not.toHaveBeenCalled();
    expect(g.wakes()).toMatchObject([{ allow: true, detail: { outcome: 'skipped' } }]);
    expect(g.execution('bg2').isolationNotice).toBe('failed');
  });

  it('the default wake budget covers a slow pre-delivery compaction: the wake is sent, not recorded as failed', async () => {
    // Pi compacts before it accepts a message, so `promptAsync` can return tens of seconds later.
    vi.useFakeTimers();
    try {
      const f = await fixture({ promptAsync: () => new Promise(resolve => setTimeout(() => resolve({ data: undefined }), 25_000)) });
      await f.bind('bg', true);
      const running = f.isolate('bg');
      await vi.advanceTimersByTimeAsync(25_000);
      await running;
      expect(f.wakes().map(r => [(r.detail as { outcome: string }).outcome, r.allow])).toEqual([['sent', true]]);
      expect(f.promptAsync!.mock.calls[0]![1].signal.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('without session.promptAsync the wake is recorded unavailable (allow:false) and the run is not held', async () => {
    const f = await fixture({ promptAsync: null });
    await f.bind('bg', true);
    await f.isolate('bg');
    expect(f.execution('bg').isolationNotice).toBe('failed');
    expect(f.wakes()).toMatchObject([{ allow: false, reason: 'wake unavailable', detail: { outcome: 'unavailable', reason: 'child_model_request_timeout' } }]);
    expect(f.c.hasOutstandingWork()).toBe(false);
  });

  it('sync mode never sets a notice state nor sends a wake', async () => {
    const f = await fixture();
    await f.bind('sy', false);
    await f.isolate('sy');
    expect(f.execution('sy')).toMatchObject({ mode: 'sync', state: 'cancelled' });
    expect(f.execution('sy').isolationNotice).toBeUndefined();
    expect(f.promptAsync).not.toHaveBeenCalled();
    expect(f.wakes()).toHaveLength(0);
    expect(f.c.hasOutstandingWork()).toBe(false);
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
  const client = () => launchClient(() => ({ finish: 'stop', time: { created: 2, completed: 3 } }), () => rootState,
    [{ type: 'text', text: 'waiting for the background child' }],
    vi.fn(async (input: { sessionID: string; agent: string; parts: Array<{ type: string; synthetic?: boolean; text: string }> }) => {
      if (input.parts[0]?.synthetic !== true) return {};
      wakeCalls.push(input);
      // Stand-in for the engine: the wake prompt runs through chat.message, then the next root request (model.call) consumes it.
      setTimeout(() => void (async () => {
        rootState = 'busy';
        await captured!.handle('root', 'chat.message', { agent: input.agent, messageID: 'wake-msg', parts: input.parts });
        await new Promise(r => setTimeout(r, 300));
        await captured!.handle('root', 'model.call', { agent: input.agent, provider: 'fake', model: 'model', messageID: 'wake-msg', requestMessageIDs: ['wake-msg'] });
        rootState = 'idle';
      })(), 50);
      return {};
    }));
  beforeEach(() => { rootState = 'idle'; captured = undefined; wakeCalls.length = 0; });

  it('isolation of a running background child: synthetic wake to the root, delivered and consumed before root_idle; completed, not cut short', async () => {
    await writeLaunchFiles({ ...baseBudget });
    fake.start.mockImplementation(async () => fakeManagedPi(client()));
    captureService(service => { captured = service; });
    const ref = crypto.randomUUID();
    let hit: unknown;
    vi.spyOn(ControlService.prototype, 'checkModelReliabilityDetailed').mockImplementation(() => { const h = hit; hit = undefined; return h as never; });
    const isolate = vi.spyOn(ControlService.prototype, 'isolateChildReliabilityStop');
    const onStarted = async () => {
      const control = captured!;
      bindSession(control, 'child-bg', 'domain-solver', 'offline');
      internalsOf(control).executions.set(ref, { mode: 'background', source: { status: 'unknown', userMessageID: null, observedAt: null, reason: 'pending' },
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

  it('a wake that was accepted and then lost fails the run like a lost root message, under the same message id', async () => {
    await writeLaunchFiles({ ...baseBudget });
    let emit: ((event: PiRuntimeEvent) => void) | undefined;
    const lost: string[] = [];
    // The engine accepts the wake, then fails to write it: only the runtime event carries the news.
    const losing = () => launchClient(() => ({ finish: 'stop', time: { created: 2, completed: 3 } }), () => 'idle', [{ type: 'text', text: 'waiting for the background child' }],
      vi.fn(async (input: { messageID: string; parts: Array<{ synthetic?: boolean }> }) => {
        if (input.parts[0]?.synthetic !== true) return {};
        lost.push(input.messageID);
        setTimeout(() => emit!({ type: 'delivery_failed', sessionID: 'root', messageID: input.messageID, error: 'refused after accept' }), 50);
        return {};
      }));
    fake.start.mockImplementation(async (options: StartManagedPiOptions) => { emit = options.onRuntimeEvent; return fakeManagedPi(losing()); });
    captureService(service => { captured = service; });
    let hit: unknown;
    vi.spyOn(ControlService.prototype, 'checkModelReliabilityDetailed').mockImplementation(() => { const h = hit; hit = undefined; return h as never; });
    const onStarted = async () => {
      const control = captured!;
      bindSession(control, 'child-bg', 'domain-solver', 'offline');
      internalsOf(control).executions.set('ref-lost', { mode: 'background', source: { status: 'unknown', userMessageID: null, observedAt: null, reason: 'pending' },
        resultFacts: null, ref: 'ref-lost', run: 'run', parent: 'root', callID: 'call-bg', role: 'domain-solver', challengeId: 'offline', childID: 'child-bg', state: 'running', delivered: false });
      setTimeout(() => { hit = { action: 'isolate_child', reason: 'model_stream_stalled', sessionID: 'child-bg', admitNo: 7 }; }, 700);
    };
    const result = await launch({ allowHostJobs: true, profile: join(dir, 'profile.json'), runsRoot: join(dir, 'runs'), runId: 'run', experienceDb: 'isolated', deadlineMs: 15_000, onStarted });
    expect(lost).toHaveLength(1);
    expect(result).toMatchObject({ status: 'failed' });
    const run = JSON.parse(await readFile(join(dir, 'runs/run/state/run.json'), 'utf8'));
    expect(JSON.stringify(run.timeline)).toContain('engine refused a host message after accepting it: refused after accept');
  });
});
