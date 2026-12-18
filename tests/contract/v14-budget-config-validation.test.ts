import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
const rpcStart = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@ctf/opencode-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedOpenCode: fakeBridge.start }));
vi.mock('../../apps/launcher/src/control-rpc.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../apps/launcher/src/control-rpc.js')>();
  return { ...real, startControlRpc: (...args: Parameters<typeof real.startControlRpc>) => { rpcStart.calls++; return real.startControlRpc(...args); } };
});

import { concurrencyBudgetError, dispatchReserveFits, loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';
import { ControlService } from '../../apps/launcher/src/control-service.js';
import { launch } from '../../apps/launcher/src/launch.js';
import { EVAL_PRIMARY_EXPECTED_BUDGET } from './eval-profile-expectations.js';

// V14 contract tests: the six optional budget fields in the schema, the profile loader, the launcher and the ControlService.
// Synthetic profiles and a scripted engine only; no model, no container, no network.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOOLEANS = ['allowAsyncJobs', 'allowParallelStaticAnalysis', 'allowCriticSettledOutputRead', 'allowIsolationSalvageSummary'] as const;
const INTEGERS = [['minDispatchRemainingMs', 1_000, 600_000], ['staticAnalystMaxModelCalls', 1, 30]] as const;
const FIELDS = [...BOOLEANS, ...INTEGERS.map(([key]) => key)];
/** What makes an otherwise valid value acceptable on its own. */
const companion = (key: string) => key === 'staticAnalystMaxModelCalls' ? { allowParallelStaticAnalysis: true } : {};

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); vi.restoreAllMocks(); vi.unstubAllEnvs(); fakeBridge.start.mockReset(); rpcStart.calls = 0; });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), 'v14-config-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const messageOf = (p: Promise<unknown>) => p.then(() => 'accepted', (e: Error) => e.message);

function profile(budget: Record<string, unknown>) {
  const dir = tempDir(), file = join(dir, 'profile.json');
  vi.stubEnv('SYNTH_PROVIDER_KEY', 'synthetic-provider-key-1234567890');
  writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ model: 'fake/model', provider: { fake: { npm: '@ai-sdk/openai-compatible', options: { apiKey: '{env:SYNTH_PROVIDER_KEY}', baseURL: 'http://127.0.0.1:1' }, models: { model: {} } } } }));
  writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: 'X', statement: 'synthetic statement' }] }));
  writeFileSync(file, JSON.stringify({ profileId: 'synthetic-v14', opencode: { configPath: 'opencode.json' }, challenges: 'challenges.json', reference: { enabled: false },
    budget: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10_000, ...budget }, os: { platform: 'linux' } }));
  return { file, dir };
}
const load = (budget: Record<string, unknown>) => loadReleaseProfile(profile(budget).file);

/** The host constructor check, without a launcher in between. */
function construct(budget: Record<string, unknown>) {
  const root = tempDir();
  const service = new ControlService({ client: { session: {} } as never, runId: 'config', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 60_000,
    budget: { maxModelCalls: 5, maxObservableTokens: 1_000, ...budget } as never });
  return service;
}

describe('V14 budget fields: schema, loader and ControlService agree', () => {
  const schema = () => JSON.parse(readFileSync(join(REPO, 'config', 'release-profile.schema.json'), 'utf8')).properties.budget;

  it.each(BOOLEANS)('%s is an optional boolean', async key => {
    expect(schema().properties[key]).toMatchObject({ type: 'boolean' });
    expect((await load({})).budget[key]).toBeUndefined();
    for (const ok of [true, false]) {
      expect((await load({ [key]: ok })).budget[key]).toBe(ok);
      expect(() => construct({ [key]: ok })).not.toThrow();
    }
    for (const bad of ['true', 1, 0, null, {}]) {
      await expect(load({ [key]: bad })).rejects.toThrow(`invalid budget.${key}`);
      expect(() => construct({ [key]: bad })).toThrow(`invalid budget.${key}`);
    }
  });

  it.each(INTEGERS)('%s is an optional safe integer in %i..%i', async (key, min, max) => {
    expect(schema().properties[key]).toMatchObject({ type: 'integer', minimum: min, maximum: max });
    expect((await load({})).budget[key]).toBeUndefined();
    for (const ok of [min, max]) {
      expect((await load({ [key]: ok, ...companion(key) })).budget[key]).toBe(ok);
      expect(() => construct({ [key]: ok, ...companion(key) })).not.toThrow();
    }
    for (const bad of [min - 1, max + 1, min + 0.5, `${min}`, null, true, 2 ** 53]) {
      await expect(load({ [key]: bad, ...companion(key) })).rejects.toThrow(`invalid budget.${key}`);
      expect(() => construct({ [key]: bad, ...companion(key) })).toThrow(`invalid budget.${key}`);
    }
  });

  it('staticAnalystMaxModelCalls needs allowParallelStaticAnalysis true, not merely present; the switch stands alone', async () => {
    expect(schema().if).toEqual({ required: ['staticAnalystMaxModelCalls'] });
    expect(schema().then).toEqual({ required: ['allowParallelStaticAnalysis'], properties: { allowParallelStaticAnalysis: { const: true } } });
    for (const without of [{}, { allowParallelStaticAnalysis: false }]) {
      const budget = { staticAnalystMaxModelCalls: 5, ...without };
      expect(concurrencyBudgetError(budget)).toBe('budget.staticAnalystMaxModelCalls');
      await expect(load(budget)).rejects.toThrow('invalid budget.staticAnalystMaxModelCalls');
      expect(() => construct(budget)).toThrow('invalid budget.staticAnalystMaxModelCalls');
    }
    expect((await load({ allowParallelStaticAnalysis: true })).budget).not.toHaveProperty('staticAnalystMaxModelCalls');
  });

  it('an unknown neighbour of the new fields is still refused', async () => {
    expect(schema().additionalProperties).toBe(false);
    await expect(load({ allowAsyncJob: true })).rejects.toThrow();
  });
});

describe('V14 minDispatchRemainingMs stays strictly inside the time limit', () => {
  it('dispatchReserveFits accepts only a positive safe integer limit above the reserve', () => {
    expect([1_001, 1_000, 999].map(limit => dispatchReserveFits(1_000, limit))).toEqual([true, false, false]);
    for (const limit of [undefined, null, '5000', 5000.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) expect(dispatchReserveFits(1_000, limit), String(limit)).toBe(false);
  });

  it('the loader compares it with wallClockMs', async () => {
    expect((await load({ minDispatchRemainingMs: 5_000, wallClockMs: 5_001 })).budget.minDispatchRemainingMs).toBe(5_000);
    for (const wallClockMs of [5_000, 4_999]) await expect(load({ minDispatchRemainingMs: 5_000, wallClockMs })).rejects.toThrow('invalid budget.minDispatchRemainingMs');
  });

  it.each([['equal to the reserve', 5_000], ['below the reserve', 4_999]])('launch() refuses a deadlineMs override %s before any RPC, directory or engine', async (_name, deadlineMs) => {
    const p = profile({ minDispatchRemainingMs: 5_000 }), runsRoot = join(p.dir, 'runs');
    expect(await messageOf(launch({ profile: p.file, runsRoot, runId: 'r1', allowHostJobs: true, toolImage: undefined, deadlineMs }))).toBe('blocked_configuration: budget.minDispatchRemainingMs must be below the run deadline');
    expect([rpcStart.calls, fakeBridge.start.mock.calls.length, existsSync(runsRoot)]).toEqual([0, 0, false]);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 53])('launch() refuses the run deadline %s before any RPC, with or without the reserve', async deadlineMs => {
    for (const budget of [{}, { minDispatchRemainingMs: 5_000 }]) {
      const p = profile(budget);
      expect(await messageOf(launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, deadlineMs }))).toBe('blocked_configuration: run deadline must be a positive integer of milliseconds');
      expect([rpcStart.calls, existsSync(join(p.dir, 'runs'))]).toEqual([0, false]);
    }
  });

  it('an invalid profile also fails before the RPC, and a cancelled launch reads nothing', async () => {
    const p = profile({ allowAsyncJobs: 'yes' }), start = (signal?: AbortSignal) => launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, ...(signal ? { signal } : {}) });
    await expect(start()).rejects.toThrow('invalid budget.allowAsyncJobs');
    expect(await start(AbortSignal.abort())).toEqual({ code: 1, status: 'cancelled' });
    expect([rpcStart.calls, existsSync(join(p.dir, 'runs'))]).toEqual([0, false]);
  });
});

describe('V14 launch() and the shipped profiles', () => {
  /** An engine whose root answers at once; returns the budget that launch() hands to the ControlService. */
  async function launched(budget: Record<string, unknown>) {
    const done = [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] }, { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 1, output: 1, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }];
    fakeBridge.start.mockResolvedValue({ version: 'fake-1', close: async () => {}, client: { track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
      session: { create: async () => ({ data: { id: 'root' } }), promptAsync: async () => ({}), get: async () => ({ data: { id: 'root' } }), children: async () => ({ data: [] }), messages: async () => ({ data: done }), status: async () => ({ data: { root: { type: 'idle' } } }), abort: async () => ({ data: true }) } } });
    let seen: ControlService | undefined;
    const original = ControlService.prototype.bindRoot;
    vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { seen = this; return original.call(this, id); });
    const p = profile(budget);
    mkdirSync(join(p.dir, 'runs'));
    await launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, deadlineMs: 4_000 });
    expect(readdirSync(join(p.dir, 'runs'))).toContain('r1');
    return (seen as any).options.budget as Record<string, unknown>;
  }

  it('forwards all six fields, and leaves them undefined when the profile has none', async () => {
    const six = { minDispatchRemainingMs: 3_999, allowAsyncJobs: true, allowParallelStaticAnalysis: true, staticAnalystMaxModelCalls: 7, allowCriticSettledOutputRead: true, allowIsolationSalvageSummary: true };
    expect(await launched(six)).toMatchObject(six);
    const plain = await launched({});
    for (const key of FIELDS) expect(plain[key], key).toBeUndefined();
  });

  it('no shipped profile and no frozen expectation carries a V14 field', () => {
    const shipped = readdirSync(join(REPO, 'config')).filter(name => /^release-profile\..*\.example\.json$/.test(name));
    expect(shipped.length).toBeGreaterThan(0);
    for (const name of shipped) for (const key of FIELDS) expect(JSON.parse(readFileSync(join(REPO, 'config', name), 'utf8')).budget, `${name} ${key}`).not.toHaveProperty(key);
    for (const key of FIELDS) expect(EVAL_PRIMARY_EXPECTED_BUDGET).not.toHaveProperty(key);
  });
});
