import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Release profiles, the profile schema and the run budget fields (V17-P1). Merged from the capability eval prep (eval-* profiles), V14 budget config validation, the model reliability profile cases and the eval-primary
// checks of V8-3, V9-1, V10-1C, V11-1, V12 and V13-05. Synthetic profiles and a scripted engine only; no model, no container, no network.

// The engine start is faked for every launch() in this file. The control RPC wrapper only counts starts and then calls the real
// startControlRpc, so the cases that do not count starts see the unchanged function.
const fakeBridge = vi.hoisted(() => ({ start: vi.fn() }));
const rpcStart = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@ctf/pi-bridge', async importOriginal => ({ ...await importOriginal<object>(), startManagedPi: fakeBridge.start }));
vi.mock('../../apps/launcher/src/control-rpc.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../apps/launcher/src/control-rpc.js')>();
  return { ...real, startControlRpc: (...args: Parameters<typeof real.startControlRpc>) => { rpcStart.calls++; return real.startControlRpc(...args); } };
});

import {
  CONTEXT_PRESSURE_MIN_MAX_TOKENS, CONTEXT_PRESSURE_WARN_RATIO, HARDENING_ROLES, checkpointAndReasoningBudgetError, concurrencyBudgetError, dispatchReserveFits, effectiveContext, hardeningBudgetError, loadReleaseProfile, offlineKnowledgeGuidanceEnabled
} from '../../apps/cli/src/composition/releaseProfile.js';
import { ControlService, type RunBudget } from '../../apps/launcher/src/control-service.js';
import { extractModelContextLimits, launch } from '../../apps/launcher/src/launch.js';
import { effectiveModelReliability, MAX_TIMER_MS } from '../../apps/launcher/src/model-reliability.js';
import { CLOSURE_CAP_EXPECTED, EVAL_LONG_CHECKPOINT_EXPECTED_BUDGET, EVAL_LONG_SOFT_ADDED_BUDGET, EVAL_LONG_SOFT_EXPECTED_BUDGET, EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_BOUNDS, RELIABILITY_ENVELOPE_CHANGED } from './eval-profile-expectations.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { fakeManagedPi, piConfigDocument } from './helpers/pi-launch-fixture.js';
import { createStubService, storeIn } from './helpers/bound-service.js';
import { internalsOf } from './helpers/control-service-internals.js';
import { buildControlService } from './helpers/control-service-harness.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (rel: string) => JSON.parse(readFileSync(join(REPO, rel), 'utf8'));
const messageOf = (p: Promise<unknown>) => p.then(() => 'accepted', (e: Error) => e.message);

const temp = useTempCleanup({ after: () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fakeBridge.start.mockReset(); rpcStart.calls = 0; } });

/** A synthetic profile next to a fake provider config and one challenge, in a fresh directory of this case; the key is a stubbed env var. */
function syntheticProfile({ profileId, base, budget = {}, challenge = 'X', deployment }: { profileId: string; base: Record<string, unknown>; budget?: Record<string, unknown>; challenge?: string; deployment?: unknown }) {
  const dir = temp.tempDir('release-profile-'), file = join(dir, 'profile.json');
  vi.stubEnv('SYNTH_PROVIDER_KEY', 'synthetic-provider-key-1234567890');
  writeFileSync(join(dir, 'pi.json'), JSON.stringify(piConfigDocument('SYNTH_PROVIDER_KEY')));
  writeFileSync(join(dir, 'challenges.json'), JSON.stringify({ challenges: [{ id: challenge, statement: 'synthetic statement' }] }));
  writeFileSync(file, JSON.stringify({ profileId, pi: { configPath: 'pi.json' }, challenges: 'challenges.json', reference: { enabled: false },
    budget: { ...base, ...budget }, os: { platform: 'linux' }, ...(deployment ? { deployment } : {}) }));
  return { file, dir };
}
/** Replaces the model declarations of the synthetic engine config in `dir`. */
function writePiModels(dir: string, models: Record<string, unknown>) {
  const pi = piConfigDocument('SYNTH_PROVIDER_KEY');
  writeFileSync(join(dir, 'pi.json'), JSON.stringify({ ...pi, providers: { fake: { ...pi.providers.fake, models } } }));
}
/** An engine whose root answers at once; returns the ControlService that launch() builds. */
function answeringEngine() {
  const done = [{ info: { id: 'u1', role: 'user', time: { created: 1 } }, parts: [] }, { info: { id: 'a1', sessionID: 'root', parentID: 'u1', role: 'assistant', agent: 'coordinator', tokens: { input: 1, output: 1, reasoning: 0 }, finish: 'stop', time: { created: 2, completed: 3 } }, parts: [{ type: 'text', text: 'done' }] }];
  fakeBridge.start.mockResolvedValue(fakeManagedPi({ track: () => undefined, app: { agents: async () => ({ data: [] }), skills: async () => ({ data: [] }) },
    session: { create: async () => ({ data: { id: 'root' } }), promptAsync: async () => ({}), get: async () => ({ data: { id: 'root' } }), children: async () => ({ data: [] }), messages: async () => ({ data: done }), status: async () => ({ data: { root: { type: 'idle' } } }), abort: async () => ({ data: true }) } },
    { version: 'fake-1' }));
  let seen: ControlService | undefined;
  const original = ControlService.prototype.bindRoot;
  vi.spyOn(ControlService.prototype, 'bindRoot').mockImplementation(function (this: ControlService, id: string) { seen = this; return original.call(this, id); });
  return () => seen!;
}

type SyntheticProfile = ReturnType<typeof syntheticProfile>;

// 有些拒絕案例會檢查 runs 尚未建立，不能在共用啟動入口預建目錄。
function launchProfile(p: SyntheticProfile, deadline: { deadlineMs?: number } = { deadlineMs: 4_000 }) {
  return launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, ...deadline });
}

async function launchService(p: SyntheticProfile) {
  const seen = answeringEngine();
  mkdirSync(join(p.dir, 'runs'));
  await launchProfile(p);
  return seen();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 能力評估準備設計 §2–§3（docs/superpowers/specs/2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md）：
// 四份 eval 範例 profile。無模型、無網路、無容器。

// ---------- JSON Schema 子集（release-profile.schema.json 用到的關鍵字） ----------
type Schema = Record<string, any>;
const typeOk = (type: string, v: unknown) =>
  type === 'object' ? typeof v === 'object' && v !== null && !Array.isArray(v)
    : type === 'integer' ? Number.isInteger(v)
      : type === 'number' ? typeof v === 'number' && Number.isFinite(v)
        : type === 'array' ? Array.isArray(v)
          : typeof v === type;

function validate(schema: Schema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (schema.type && !typeOk(schema.type, value)) return [`${path}: expected ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: not in enum`);
  if ('const' in schema && schema.const !== value) errors.push(`${path}: not const`);
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above maximum`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: not above exclusiveMinimum`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern mismatch`);
  }
  if (typeOk('object', value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in obj)) errors.push(`${path}: missing ${key}`);
    for (const [key, deps] of Object.entries<string[]>(schema.dependentRequired ?? {})) {
      if (key in obj) for (const dep of deps) if (!(dep in obj)) errors.push(`${path}: ${key} requires ${dep}`);
    }
    for (const [key, child] of Object.entries(obj)) {
      const sub = schema.properties?.[key];
      if (sub) errors.push(...validate(sub, child, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${path}: unknown key ${key}`);
    }
  }
  for (const sub of schema.allOf ?? []) errors.push(...validate(sub, value, path));
  if (schema.anyOf && !schema.anyOf.some((sub: Schema) => validate(sub, value, path).length === 0)) errors.push(`${path}: anyOf`);
  if (schema.not && validate(schema.not, value, path).length === 0) errors.push(`${path}: matches not`);
  if (schema.if) {
    const branch = validate(schema.if, value, path).length === 0 ? schema.then : schema.else;
    if (branch) errors.push(...validate(branch, value, path));
  }
  return errors;
}

const schema = readJson('config/release-profile.schema.json');
const TIERS = ['baseline', 'smoke', 'standard', 'long'] as const;
const profilePath = (tier: string) => join(REPO, 'config', `release-profile.eval-${tier}.example.json`);
const BUDGETS = {
  baseline: { profileId: 'eval-baseline-local-docker', wallClockMs: 1_200_000, maxSteps: 120, maxToolJobs: 16, maxObservableTokens: 800_000 },
  smoke: { profileId: 'eval-smoke-local-docker', wallClockMs: 900_000, maxSteps: 80, maxToolJobs: 12, maxObservableTokens: 400_000 },
  standard: { profileId: 'eval-standard-local-docker', wallClockMs: 1_800_000, maxSteps: 200, maxToolJobs: 32, maxObservableTokens: 2_000_000 },
  long: { profileId: 'eval-long-local-docker', wallClockMs: 2_700_000, maxSteps: 300, maxToolJobs: 48, maxObservableTokens: 3_500_000 }
};
const BUDGET_KEYS = ['wallClockMs', 'maxSteps', 'maxToolJobs', 'maxObservableTokens'] as const;

describe('eval-* example release profiles', () => {
  it('the schema subset validator rejects unknown keys, wrong types, bounds and dependentRequired', () => {
    const base = readJson('config/release-profile.eval-smoke.example.json');
    expect(validate(schema, base)).toEqual([]);
    const mutate = (fn: (p: any) => void) => { const p = structuredClone(base); fn(p); return validate(schema, p); };
    expect(mutate(p => { p.unexpected = true; })).toContain('$: unknown key unexpected');
    expect(mutate(p => { p.budget.extraBudget = 1; })).toContain('$.budget: unknown key extraBudget');
    expect(mutate(p => { delete p.budget.maxSteps; })).toContain('$.budget: missing maxSteps');
    expect(mutate(p => { p.budget.maxSteps = 1.5; })).toContain('$.budget.maxSteps: expected integer');
    expect(mutate(p => { p.budget.solverClosureAfterModelCalls = 0; })).toContain('$.budget.solverClosureAfterModelCalls: below minimum');
    expect(mutate(p => { p.budget.solverClosureAfterModelCalls = Number.MAX_SAFE_INTEGER + 1; }))
      .toContain('$.budget.solverClosureAfterModelCalls: above maximum');
    expect(mutate(p => { delete p.budget.solverClosureReserveMs; }))
      .toContain('$.budget: solverClosureNoCandidateReserveMs requires solverClosureReserveMs');
    expect(mutate(p => { p.os.platform = 'windows'; })).toContain('$.os.platform: not in enum');
    expect(mutate(p => { p.deployment.route = 'public'; })).toContain('$.deployment: matches not');
  });

  it.each(TIERS)('%s passes the JSON schema and loadReleaseProfile with its budget', async tier => {
    const raw = JSON.parse(readFileSync(profilePath(tier), 'utf8'));
    expect(validate(schema, raw)).toEqual([]);
    const profile = await loadReleaseProfile(profilePath(tier));
    const { profileId, ...budget } = BUDGETS[tier];
    expect(profile.profileId).toBe(profileId);
    expect(profile.budget).toMatchObject(budget);
  });

  it('smoke, standard and long differ from baseline only in profileId and the four budget numbers', () => {
    const strip = (p: any) => {
      const copy = structuredClone(p);
      delete copy.profileId;
      for (const key of BUDGET_KEYS) delete copy.budget[key];
      return copy;
    };
    const baseline = readJson('config/release-profile.eval-baseline.example.json');
    for (const tier of ['smoke', 'standard', 'long']) {
      expect(strip(readJson(`config/release-profile.eval-${tier}.example.json`))).toEqual(strip(baseline));
    }
  });

  it('budgets increase strictly from smoke to standard to long, with the shared isolation defaults', async () => {
    const [smoke, standard, long] = await Promise.all(['smoke', 'standard', 'long'].map(t => loadReleaseProfile(profilePath(t))));
    for (const key of BUDGET_KEYS) {
      expect(smoke!.budget[key]).toBeLessThan(standard!.budget[key]);
      expect(standard!.budget[key]).toBeLessThan(long!.budget[key]);
    }
    for (const tier of TIERS) {
      const profile = await loadReleaseProfile(profilePath(tier));
      expect(profile.learning?.enabled).toBe(false);
      expect(profile.deployment?.mode).toBe('local-docker');
      expect(profile.os?.platform).toBe('linux');
      expect(profile.deployment).toMatchObject({
        callback: { policy: 'allowed', backend: 'local-listener', bindHost: '127.0.0.1', advertiseHost: '127.0.0.1' }
      });
      expect(profile.budget).toMatchObject({
        allowHttpBatch: true, allowCallbackRespond: true, allowCallbackHttpStatic: true, callbackMaxActivePerSession: 6,
        solverStagnationThreshold: 4, solverClosureReserveMs: 180_000, solverClosureNoCandidateReserveMs: 60_000,
        solverClosureAfterModelCalls: 24
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// eval-primary / eval-baseline. The expectations are the hand-written frozen values of eval-profile-expectations.ts.

describe('V8-3 … V13-05 eval-primary and eval-baseline example profiles', () => {
  const PRIMARY = 'release-profile.eval-primary.example.json', BASELINE = 'release-profile.eval-baseline.example.json';
  const MINUTE = 60_000;
  const read = (name: string) => JSON.parse(readFileSync(join(REPO, 'config', name), 'utf8'));
  const loadPrimary = () => loadReleaseProfile(join(REPO, 'config', PRIMARY));
  const readme = () => readFileSync(join(REPO, 'config', 'README.md'), 'utf8');
  const primaryLine = () => readme().split('\n').find(l => l.startsWith('`eval-primary` '))!;


  it('carries the V8 budget, matches the schema budget keys and bounds, and loads', async () => {
    const raw = read(PRIMARY), schema = read('release-profile.schema.json');
    expect(raw.profileId).toBe('eval-primary-local-docker');
    expect(raw.budget).toEqual(EVAL_PRIMARY_EXPECTED_BUDGET);
    expect(raw.budget).not.toHaveProperty('solverClosureAfterModelCalls');
    for (const key of schema.required) expect(raw).toHaveProperty(key);
    for (const key of Object.keys(raw)) expect(Object.keys(schema.properties)).toContain(key);
    const budget = schema.properties.budget;
    expect(budget.additionalProperties).toBe(false);
    for (const key of budget.required) expect(raw.budget).toHaveProperty(key);
    for (const [key, value] of Object.entries(raw.budget)) {
      const rule = budget.properties[key];
      expect(rule, key).toBeDefined();
      if (rule.type === 'integer') { expect(Number.isInteger(value), key).toBe(true); expect(value as number, key).toBeGreaterThanOrEqual(rule.minimum ?? 0); expect(value as number, key).toBeLessThanOrEqual(rule.maximum ?? Infinity); }
      else expect(typeof value, key).toBe(rule.type);
    }
    expect((await loadReleaseProfile(join(REPO, 'config', PRIMARY))).budget).toMatchObject(EVAL_PRIMARY_EXPECTED_BUDGET);
  });
  it('shares every other field with eval-baseline and is documented as a template, not an authorization', () => {
    const strip = ({ profileId: _p, budget: _b, ...rest }: Record<string, unknown>) => rest;
    expect(strip(read(PRIMARY))).toEqual(strip(read(BASELINE)));
    const row = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(l => l.startsWith('| `release-profile.eval-primary.example.json`'))!;
    expect(row).toContain('3,000,000');
    expect(row).toContain('僅為範本、非執行授權');
  });

  it('raw and loaded budgets equal the frozen expectation and every authorized V9–V12 value', async () => {
    const raw = read(PRIMARY).budget, loaded = (await loadPrimary()).budget;
    // V9-1: exactly the authorized values next to the unchanged budget.
    expect(raw).toEqual({ ...EVAL_PRIMARY_EXPECTED_BUDGET, ...RELIABILITY_ENVELOPE_CHANGED });
    expect(loaded).toMatchObject(RELIABILITY_ENVELOPE_CHANGED);
    // The stage timeouts stay inside the request bound, and one request bound inside a solver turn.
    const CHANGED = RELIABILITY_ENVELOPE_CHANGED;
    expect(CHANGED.modelHeaderTimeoutMs).toBeLessThan(CHANGED.modelRequestTimeoutMs);
    expect(CHANGED.modelStreamIdleTimeoutMs).toBeLessThan(CHANGED.modelRequestTimeoutMs);
    expect(CHANGED.modelRequestTimeoutMs).toBeLessThan(CHANGED.solverClosureAfterTurnMs);
    // V10-1C: the reliability bounds and the turn closure.
    expect(loaded).toMatchObject({ ...RELIABILITY_BOUNDS, solverClosureAfterTurnMs: EVAL_PRIMARY_EXPECTED_BUDGET.solverClosureAfterTurnMs });
    // V11-1 (V12-2): the 30-minute wall clock and the 11-minute turn, as literals next to the shared expectation.
    expect(loaded).toEqual({ ...EVAL_PRIMARY_EXPECTED_BUDGET, wallClockMs: 30 * MINUTE, solverClosureAfterTurnMs: 11 * MINUTE, ...RELIABILITY_BOUNDS });
    // V12: the closure limits, with pacing off.
    expect(loaded).toMatchObject(CLOSURE_CAP_EXPECTED);
    expect(EVAL_PRIMARY_EXPECTED_BUDGET).toMatchObject(CLOSURE_CAP_EXPECTED);
  });

  it('keeps two full turns and the closure reserve inside the 30-minute wall clock', async () => {
    const { wallClockMs, solverClosureAfterTurnMs: turn, solverClosureReserveMs: reserve, solverClosureNoCandidateReserveMs: noCandidate, modelRequestTimeoutMs: request } = (await loadPrimary()).budget;
    expect(2 * turn! + reserve!).toBeLessThanOrEqual(wallClockMs);
    expect(noCandidate!).toBeLessThanOrEqual(reserve!);
    expect(request!).toBeLessThan(turn!);
  });

  it('leaves eval-baseline without the reliability envelope, the reliability bounds, the turn wall clock and the closure cap fields', async () => {
    const raw = read(BASELINE).budget, loaded = (await loadReleaseProfile(join(REPO, 'config', BASELINE))).budget;
    for (const key of Object.keys(RELIABILITY_ENVELOPE_CHANGED)) expect(raw, `V9 ${key}`).not.toHaveProperty(key);
    for (const key of Object.keys(RELIABILITY_BOUNDS)) { expect(raw, `V10 ${key}`).not.toHaveProperty(key); expect(loaded, `V11 ${key}`).not.toHaveProperty(key); }
    expect(loaded).not.toHaveProperty('solverClosureAfterTurnMs');
    for (const key of ['solverClosureGraceCalls', 'solverClosureGraceMs', 'allowHttpBodyPacing']) expect(raw, `V12 ${key}`).not.toHaveProperty(key);
  });

  it('config/README.md documents the eval-primary values', () => {
    for (const text of ['`solverClosureAfterTurnMs`（11 分）', '總時限 6 分', '各 1.5 分', '`maxProviderRetries: 3`', '`maxChildReliabilityStops: 6`']) expect(primaryLine(), text).toContain(text);
    const turnRow = readme().split('\n').find(line => line.includes('`solverClosureAfterTurnMs`（')) ?? '';
    expect(turnRow).toContain('`solverClosureAfterTurnMs`（11 分）');
    for (const old of ['`solverClosureAfterTurnMs`（8 分）', '`solverClosureAfterTurnMs`（12 分）']) expect(turnRow).not.toContain(old);
    for (const key of ['solverClosureGraceCalls', 'solverClosureGraceMs', 'allowHttpBodyPacing']) expect(readme()).toContain(`budget.${key}`);
  });


  it('are frozen literals that match the loaded profile and contain each named subset', async () => {
    const all = [EVAL_PRIMARY_EXPECTED_BUDGET, RELIABILITY_ENVELOPE_CHANGED, RELIABILITY_BOUNDS, CLOSURE_CAP_EXPECTED];
    for (const value of all) { expect(Object.isFrozen(value)).toBe(true); expect(EVAL_PRIMARY_EXPECTED_BUDGET).toMatchObject(value); }
    expect((await loadReleaseProfile(join(REPO, 'config', 'release-profile.eval-primary.example.json'))).budget).toEqual(EVAL_PRIMARY_EXPECTED_BUDGET);
    // An expectation read from the file under test would confirm any value in it.
    const source = readFileSync(join(REPO, 'tests', 'contract', 'eval-profile-expectations.ts'), 'utf8');
    expect(source).not.toMatch(/^import |\brequire\(|readFile|JSON\.parse/m);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V3 §2.1 / V4 §2.5: the model reliability fields of the release profile.

const baseBudget = { wallClockMs: 10000, maxSteps: 10, maxToolJobs: 1, maxObservableTokens: 10000 };
async function profileWith(budget: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const path = join(realpathSync(temp.tempDir('model-reliability-')), 'profile.json');
  writeFileSync(path, JSON.stringify({ profileId: 'p', pi: { configPath: 'pi.json' }, reference: { enabled: false }, os: { platform: 'linux' },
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
    const schema = readJson('config/release-profile.schema.json');
    const budget = schema.properties.budget.properties;
    for (const key of ['modelRequestTimeoutMs', 'modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs']) expect(budget[key]).toMatchObject({ type: 'integer', minimum: 1, maximum: 2147483647 });
    expect(budget.maxProviderRetries).toMatchObject({ type: 'integer', minimum: 0, maximum: 10 });
    const context = schema.properties.context.properties;
    for (const key of ['methodIndex', 'priorSkills', 'skillReferences', 'offlineKnowledgeGuidance', 'webKnowledgeGuidance']) expect(context[key]).toMatchObject({ type: 'boolean', default: true });
  });

  it('refuses the same invalid values when a ControlService is built directly', () => {
    const client = { session: { messages: async () => ({ data: [] }) } };
    const make = (budget: Record<string, unknown>) => buildControlService({ client: client as never, budget: { maxModelCalls: 1, maxObservableTokens: 1, ...budget },
      expiresAt: Date.now() + 1000, workdir: '/nonexistent', skillRoot: '/nonexistent' });
    expect(() => make({ modelRequestTimeoutMs: 0 })).toThrow('invalid budget.modelRequestTimeoutMs');
    expect(() => make({ modelRequestTimeoutMs: 100, modelStreamIdleTimeoutMs: 200 })).toThrow('invalid budget.modelStreamIdleTimeoutMs');
    expect(() => make({ maxProviderRetries: 11 })).toThrow('invalid budget.maxProviderRetries');
    expect(() => make({ modelRequestTimeoutMs: 100, modelStreamIdleTimeoutMs: 50, maxProviderRetries: 3 })).not.toThrow();
  });
});

describe('V4 §2.5 budget.maxChildReliabilityStops', () => {
  it('accepts 0..10, keeps it absent by default and documents it in the schema', async () => {
    expect((await profileWith({})).budget.maxChildReliabilityStops).toBeUndefined();
    for (const value of [0, 2, 10]) expect((await profileWith({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value })).budget.maxChildReliabilityStops).toBe(value);
    const schema = readJson('config/release-profile.schema.json');
    expect(schema.properties.budget.properties.maxChildReliabilityStops).toMatchObject({ type: 'integer', minimum: 0, maximum: 10 });
  });

  it.each([-1, 11, 1.5, '2', false, null])('rejects budget.maxChildReliabilityStops = %j in the profile and in a directly built ControlService', async value => {
    await expect(profileWith({ modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value })).rejects.toThrow('invalid budget.maxChildReliabilityStops');
    const client = { session: { messages: async () => ({ data: [] }) } };
    expect(() => buildControlService({ client: client as never, budget: { maxModelCalls: 1, maxObservableTokens: 1, modelRequestTimeoutMs: 1000, maxChildReliabilityStops: value as never },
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

// ---------------------------------------------------------------------------------------------------------------------------------
// V12 and V14: optional budget fields agree across the schema, the profile loader, launch() and the ControlService constructor.

describe('V12 budget fields: schema, profile loader, launcher and ControlService agree', () => {
  const schema = () => readJson('config/release-profile.schema.json').properties.budget.properties;
  const profile = (budget: Record<string, unknown>, deployment?: unknown) =>
    syntheticProfile({ profileId: 'synthetic-v12', challenge: 'web', base: { wallClockMs: 5000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10_000 }, budget, deployment });
  /** The ControlService the V12 host tests build (same options); the budget is judged by its constructor. */
  const hostFixture = ({ budget = {} }: { budget?: Partial<RunBudget> } = {}) => {
    const root = temp.tempDir('v12-host-');
    const service = createStubService(root, { experienceStore: storeIn(temp, root), redactions: ['synthetic-v12-secret-0123456789'], context: { workbook: true },
      expiresAt: Date.now() + 30 * 60_000, budget: { maxModelCalls: 100, maxObservableTokens: 100_000, allowHttpBatch: true, ...budget }, deployment: { mode: 'local-docker' },
      challenges: ['X', 'Y', 'Z'].map(id => {
        const materialsDir = join(root, id, 'materials'); mkdirSync(materialsDir, { recursive: true });
        return { id, title: null, target: null, reachability: null, materials: [], materialsDir };
      }) } as never);
    temp.register(() => service.stopAll('test'));
    service.bindRoot('root');
    return service;
  };

  it.each([['solverClosureGraceCalls', 1, 20], ['solverClosureGraceMs', 1_000, 600_000]] as const)('%s is an optional safe integer in %i..%i', async (key, min, max) => {
    expect(schema()[key]).toMatchObject({ type: 'integer', minimum: min, maximum: max });
    expect((await loadReleaseProfile(profile({}).file)).budget[key]).toBeUndefined();
    for (const ok of [min, max]) {
      expect((await loadReleaseProfile(profile({ [key]: ok }).file)).budget[key]).toBe(ok);
      expect(() => hostFixture({ budget: { [key]: ok } })).not.toThrow();
    }
    for (const bad of [min - 1, max + 1, min + 0.5, `${min}`, null, true]) {
      await expect(loadReleaseProfile(profile({ [key]: bad }).file)).rejects.toThrow(`invalid budget.${key}`);
      expect(() => hostFixture({ budget: { [key]: bad as never } })).toThrow(`invalid budget.${key}`);
    }
  });

  it('allowHttpBodyPacing is an optional boolean', async () => {
    expect(schema().allowHttpBodyPacing).toMatchObject({ type: 'boolean' });
    for (const ok of [true, false]) expect((await loadReleaseProfile(profile({ allowHttpBodyPacing: ok }).file)).budget.allowHttpBodyPacing).toBe(ok);
    for (const bad of ['true', 1, null]) {
      await expect(loadReleaseProfile(profile({ allowHttpBodyPacing: bad }).file)).rejects.toThrow('invalid budget.allowHttpBodyPacing');
      expect(() => hostFixture({ budget: { allowHttpBodyPacing: bad as never } })).toThrow('invalid budget.allowHttpBodyPacing');
    }
  });

  it.each([['omitted', undefined], ['remote-competition', { mode: 'remote-competition', route: 'vpn' }]])('launch() refuses the pacing opt-in with deployment %s before starting the engine', async (_name, deployment) => {
    expect(await messageOf(launchProfile(profile({ allowHttpBodyPacing: true }, deployment)))).toMatch(/^blocked_configuration: budget\.allowHttpBodyPacing requires an explicit deployment\.mode local-docker/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
  });

  it('launch() forwards the three fields and the explicit mode to ControlService', async () => {
    const seen = answeringEngine();
    await launchProfile(profile({ allowHttpBodyPacing: true, solverClosureGraceCalls: 3, solverClosureGraceMs: 2_000 }, { mode: 'local-docker' }));
    expect(internalsOf(seen()).options.budget).toMatchObject({ allowHttpBodyPacing: true, solverClosureGraceCalls: 3, solverClosureGraceMs: 2_000 });
    expect(internalsOf(seen()).httpBodyPacingEnabled()).toBe(true);
  });

  it.each([['shorter than wallClockMs', { deadlineMs: 4_000 }, 4_000], ['longer than wallClockMs', { deadlineMs: 45_000 }, 45_000], ['omitted, so wallClockMs applies', {}, 20_000]] as const)(
    'launch() deadlineMs %s decides the run deadline', async (_name, deadline, expected) => {
      const seen = answeringEngine(), p = profile({ wallClockMs: 20_000 }), before = Date.now();
      await launchProfile(p, deadline);
      const after = Date.now(), expiresAt = internalsOf(seen()).options.expiresAt as number;
      expect(expiresAt).toBeGreaterThanOrEqual(before + expected);
      expect(expiresAt).toBeLessThanOrEqual(after + expected);
      expect(JSON.parse(readFileSync(join(p.dir, 'runs', 'r1', 'state', 'run.json'), 'utf8')).deadlineMs).toBe(expected);
    });
});

const V14_BOOLEANS = ['allowAsyncJobs', 'allowParallelStaticAnalysis', 'allowCriticSettledOutputRead', 'allowIsolationSalvageSummary'] as const;
const V14_INTEGERS = [['minDispatchRemainingMs', 1_000, 600_000], ['staticAnalystMaxModelCalls', 1, 30]] as const;
const V14_FIELDS = [...V14_BOOLEANS, ...V14_INTEGERS.map(([key]) => key)];
/** What makes an otherwise valid value acceptable on its own. */
const companion = (key: string) => key === 'staticAnalystMaxModelCalls' ? { allowParallelStaticAnalysis: true } : {};
const v14Profile = (budget: Record<string, unknown>) =>
  syntheticProfile({ profileId: 'synthetic-v14', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 1, maxObservableTokens: 10_000 }, budget });
const load = (budget: Record<string, unknown>) => loadReleaseProfile(v14Profile(budget).file);
/** The host constructor check, without a launcher in between. */
function construct(budget: Record<string, unknown>) {
  const root = temp.tempDir('v14-config-');
  return buildControlService({ client: { session: {} } as never, runId: 'config', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 60_000,
    budget: { maxModelCalls: 5, maxObservableTokens: 1_000, ...budget } as never });
}

describe('V14 budget fields: schema, loader and ControlService agree', () => {
  const schema = () => readJson('config/release-profile.schema.json').properties.budget;

  it.each(V14_BOOLEANS)('%s is an optional boolean', async key => {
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

  it.each(V14_INTEGERS)('%s is an optional safe integer in %i..%i', async (key, min, max) => {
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
    await expect(load({ reconMaxModelCalls: 5, reconClosureReserve: 2 })).rejects.toThrow('unknown budget field reconMaxModelCalls');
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
    const p = v14Profile({ minDispatchRemainingMs: 5_000 }), runsRoot = join(p.dir, 'runs');
    expect(await messageOf(launchProfile(p, { deadlineMs }))).toBe('blocked_configuration: budget.minDispatchRemainingMs must be below the run deadline');
    expect([rpcStart.calls, fakeBridge.start.mock.calls.length, existsSync(runsRoot)]).toEqual([0, 0, false]);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 53])('launch() refuses the run deadline %s before any RPC, with or without the reserve', async deadlineMs => {
    for (const budget of [{}, { minDispatchRemainingMs: 5_000 }]) {
      const p = v14Profile(budget);
      expect(await messageOf(launchProfile(p, { deadlineMs }))).toBe('blocked_configuration: run deadline must be a positive integer of milliseconds');
      expect([rpcStart.calls, existsSync(join(p.dir, 'runs'))]).toEqual([0, false]);
    }
  });

  it('an invalid profile also fails before the RPC, and a cancelled launch reads nothing', async () => {
    const p = v14Profile({ allowAsyncJobs: 'yes' }), start = (signal?: AbortSignal) => launch({ profile: p.file, runsRoot: join(p.dir, 'runs'), runId: 'r1', allowHostJobs: true, toolImage: undefined, ...(signal ? { signal } : {}) });
    await expect(start()).rejects.toThrow('invalid budget.allowAsyncJobs');
    expect(await start(AbortSignal.abort())).toEqual({ code: 1, status: 'cancelled' });
    expect([rpcStart.calls, existsSync(join(p.dir, 'runs'))]).toEqual([0, false]);
  });
});

describe('V14 launch() forwarding', () => {
  /** Launches against an engine whose root answers at once; returns the budget that launch() hands to the ControlService. */
  async function launched(budget: Record<string, unknown>) {
    const p = v14Profile(budget);
    const service = await launchService(p);
    expect(readdirSync(join(p.dir, 'runs'))).toContain('r1');
    return internalsOf(service).options.budget as unknown as Record<string, unknown>;
  }

  it('forwards all six fields, and leaves them undefined when the profile has none', async () => {
    const six = { minDispatchRemainingMs: 3_999, allowAsyncJobs: true, allowParallelStaticAnalysis: true, staticAnalystMaxModelCalls: 7, allowCriticSettledOutputRead: true, allowIsolationSalvageSummary: true };
    expect(await launched(six)).toMatchObject(six);
    const plain = await launched({});
    for (const key of V14_FIELDS) expect(plain[key], key).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V18 WP-P1/P5 hardening budget fields (docs/superpowers/specs/2026-12-19-design-v18-p0-p5-reliability-workflow-and-context-hardening.md):
// schema, loader and ControlService agree; launch() forwards only present fields and records one stop.readiness at a normal stop.
const V18_FIELDS = ['verificationJobReserve', 'solverTurnMaxJobs', 'stagnationMode', 'roleMaxOutputTokens', 'maxRootContinuations'] as const;
const v18Profile = (budget: Record<string, unknown>) =>
  syntheticProfile({ profileId: 'synthetic-v18', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 3, maxObservableTokens: 10_000 }, budget });

describe('V18 hardening budget fields: schema, loader and ControlService agree', () => {
  const budgetSchema = () => readJson('config/release-profile.schema.json').properties.budget;
  const loadV18 = (budget: Record<string, unknown>) => loadReleaseProfile(v18Profile(budget).file);
  const VALID = { verificationJobReserve: 1, solverTurnMaxJobs: 2, stagnationMode: 'family_and_outcome',
    roleMaxOutputTokens: { coordinator: 4_096, 'domain-solver': 256 }, maxRootContinuations: 0 };
  const INVALID: Array<[string, Record<string, unknown>]> = [
    ['verificationJobReserve', { verificationJobReserve: 3 }], ['verificationJobReserve', { verificationJobReserve: -1 }],
    ['solverTurnMaxJobs', { solverTurnMaxJobs: 4 }], ['solverTurnMaxJobs', { solverTurnMaxJobs: 0 }],
    ['stagnationMode', { stagnationMode: 'family' }],
    ['maxRootContinuations', { maxRootContinuations: 6 }], ['roleMaxOutputTokens.recon', { roleMaxOutputTokens: { recon: 131_073 } }],
    ['roleMaxOutputTokens.unknown', { roleMaxOutputTokens: { root: 1_000 } }]];

  it('every field is optional and declared; absent fields stay absent', async () => {
    for (const key of V18_FIELDS) expect(budgetSchema().properties, key).toHaveProperty(key);
    expect(budgetSchema().dependentRequired).toMatchObject({ verificationJobReserve: ['maxToolJobs'], solverTurnMaxJobs: ['maxToolJobs'] });
    const plain = (await loadV18({})).budget as unknown as Record<string, unknown>;
    for (const key of V18_FIELDS) expect(plain[key], key).toBeUndefined();
    expect((await loadV18(VALID)).budget).toMatchObject(VALID);
    expect(validate(budgetSchema(), { ...readJson('config/release-profile.eval-smoke.example.json').budget, maxToolJobs: 3, ...VALID })).toEqual([]);
    expect(() => construct({ maxToolJobs: 3, ...VALID })).not.toThrow();
  });

  it.each(INVALID)('refuses %s in the loader and the constructor', async (field, bad) => {
    await expect(loadV18(bad)).rejects.toThrow(`invalid budget.${field}`);
    expect(() => construct({ maxToolJobs: 3, ...bad })).toThrow(`invalid budget.${field}`);
  });

  it('the schema refuses an unknown role and the job fields without maxToolJobs', () => {
    expect(validate(budgetSchema(), { ...readJson('config/release-profile.eval-smoke.example.json').budget, maxToolJobs: 3, roleMaxOutputTokens: { root: 1_000 } })).toContain('$.roleMaxOutputTokens: unknown key root');
    const { maxToolJobs: _drop, ...noJobs } = { ...readJson('config/release-profile.eval-smoke.example.json').budget, maxToolJobs: 3 } as Record<string, unknown>;
    expect(validate(budgetSchema(), { ...noJobs, verificationJobReserve: 0 })).toContain('$: verificationJobReserve requires maxToolJobs');
    expect(validate(budgetSchema(), { ...noJobs, solverTurnMaxJobs: 1 })).toContain('$: solverTurnMaxJobs requires maxToolJobs');
  });
});

describe('V18 launch() forwarding and stop readiness', () => {
  const launchedService = (budget: Record<string, unknown>) => launchService(v18Profile(budget));

  it('forwards present fields only and records one stop.readiness audit at the normal stop', async () => {
    const service = await launchedService({ verificationJobReserve: 1, maxRootContinuations: 1 });
    expect(internalsOf(service).options.budget).toMatchObject({ verificationJobReserve: 1, maxRootContinuations: 1 });
    for (const key of V18_FIELDS.filter(k => k !== 'verificationJobReserve' && k !== 'maxRootContinuations')) expect(internalsOf(service).options.budget[key], key).toBeUndefined();
    const readiness = service.audit.filter((a: any) => a.op === 'stop.readiness');
    expect(readiness).toHaveLength(1);
    expect(Object.keys((readiness[0]!.detail as { blockers: object }).blockers).sort()).toEqual(['critic_redirect_unexecuted', 'latest_critic_zero_note', 'no_critic_review', 'open_hypotheses', 'open_questions',
      'post_critic_closed_questions', 'post_critic_entries', 'proposed_candidates', 'unreviewed_refutations']);
    expect(readiness[0]!.detail).toMatchObject({ skipReviewUsedWithActiveChannels: false });
    expect(readiness[0]!.detail).not.toHaveProperty('enforced');
    expect(['ready', 'blocked', 'exempt']).toContain((readiness[0]!.detail as { status: string }).status);
  });

  // V21 (設計 §6): the stop gate keys are gone; a profile carrying one is refused by name, never silently ignored.
  it.each(['enforceStopGate', 'stopGateMinCriticMs', 'stopGateMaxContinuations'])('refuses the removed stop gate key %s by name', async key => {
    await expect(loadReleaseProfile(v18Profile({ [key]: key === 'enforceStopGate' ? true : 30_000 }).file)).rejects.toThrow(`unknown budget field ${key}`);
    expect(readJson('config/release-profile.schema.json').properties.budget.properties).not.toHaveProperty(key);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V19 Batch 4a: context pressure warning budget, model context limit extraction and constructor normalization.

const V4A_FIELDS = ['contextPressureWarnRatio', 'contextPressureMinMaxTokens'] as const;
const v4aProfile = (budget: Record<string, unknown>) =>
  syntheticProfile({ profileId: 'synthetic-v4a', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 10_000 }, budget });

describe('V19 Batch 4a context pressure budget: schema, loader and ControlService agree', () => {
  const budgetSchema = () => readJson('config/release-profile.schema.json').properties.budget;
  const base = readJson('config/release-profile.eval-smoke.example.json');

  it('exports the exact bounds and declares both optional schema fields without pairing rules', () => {
    expect(CONTEXT_PRESSURE_WARN_RATIO).toEqual({ exclusiveMin: 0.5, max: 0.99 });
    expect(CONTEXT_PRESSURE_MIN_MAX_TOKENS).toEqual({ min: 256, max: 16_384 });
    const budget = budgetSchema();
    expect(budget.properties.contextPressureWarnRatio).toMatchObject({ type: 'number', exclusiveMinimum: 0.5, maximum: 0.99 });
    expect(budget.properties.contextPressureMinMaxTokens).toMatchObject({ type: 'integer', minimum: 256, maximum: 16384 });
    expect(budget.required).not.toContain('contextPressureWarnRatio');
    expect(budget.required).not.toContain('contextPressureMinMaxTokens');
    expect(budget.dependentRequired).not.toHaveProperty('contextPressureWarnRatio');
    expect(budget.dependentRequired).not.toHaveProperty('contextPressureMinMaxTokens');
    expect(budget.if).not.toHaveProperty('properties.contextPressureWarnRatio');
  });

  it('validates contextPressureWarnRatio boundaries identically in schema, loader and constructor', async () => {
    for (const ok of [0.5001, 0.75, 0.99]) {
      const p = structuredClone(base); p.budget.contextPressureWarnRatio = ok;
      expect(validate(schema, p), String(ok)).toEqual([]);
      expect((await load({ contextPressureWarnRatio: ok })).budget.contextPressureWarnRatio).toBe(ok);
      expect(() => construct({ contextPressureWarnRatio: ok })).not.toThrow();
    }
    for (const bad of [0.5, 0.9901, 1, 0, -0.8, '0.75', true, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const p = structuredClone(base); p.budget.contextPressureWarnRatio = bad;
      expect(validate(schema, p).length, String(bad)).toBeGreaterThan(0);
      expect(hardeningBudgetError({ ...base.budget, contextPressureWarnRatio: bad }), String(bad)).toBe('budget.contextPressureWarnRatio');
      expect(() => construct({ contextPressureWarnRatio: bad }), String(bad)).toThrow('invalid budget.contextPressureWarnRatio');
      await expect(load({ contextPressureWarnRatio: bad }), String(bad)).rejects.toThrow('invalid budget.contextPressureWarnRatio');
    }
  });

  it('validates contextPressureMinMaxTokens boundaries identically in schema, loader and constructor', async () => {
    for (const ok of [256, 2048, 16_384]) {
      const p = structuredClone(base); p.budget.contextPressureMinMaxTokens = ok;
      expect(validate(schema, p), String(ok)).toEqual([]);
      expect((await load({ contextPressureMinMaxTokens: ok })).budget.contextPressureMinMaxTokens).toBe(ok);
      expect(() => construct({ contextPressureMinMaxTokens: ok })).not.toThrow();
    }
    for (const bad of [255, 16_385, 2048.5, 0, -1, '2048', true, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const p = structuredClone(base); p.budget.contextPressureMinMaxTokens = bad;
      expect(validate(schema, p).length, String(bad)).toBeGreaterThan(0);
      expect(hardeningBudgetError({ ...base.budget, contextPressureMinMaxTokens: bad }), String(bad)).toBe('budget.contextPressureMinMaxTokens');
      expect(() => construct({ contextPressureMinMaxTokens: bad }), String(bad)).toThrow('invalid budget.contextPressureMinMaxTokens');
      await expect(load({ contextPressureMinMaxTokens: bad }), String(bad)).rejects.toThrow('invalid budget.contextPressureMinMaxTokens');
    }
  });

  it('both fields are independently optional and absent by default', async () => {
    const none = (await load({})).budget as unknown as Record<string, unknown>;
    for (const key of V4A_FIELDS) expect(none[key], key).toBeUndefined();
    const ratioOnly = (await load({ contextPressureWarnRatio: 0.75 })).budget;
    expect(ratioOnly.contextPressureWarnRatio).toBe(0.75);
    expect(ratioOnly.contextPressureMinMaxTokens).toBeUndefined();
    const tokensOnly = (await load({ contextPressureMinMaxTokens: 2048 })).budget;
    expect(tokensOnly.contextPressureWarnRatio).toBeUndefined();
    expect(tokensOnly.contextPressureMinMaxTokens).toBe(2048);
    const both = (await load({ contextPressureWarnRatio: 0.99, contextPressureMinMaxTokens: 256 })).budget;
    expect(both).toMatchObject({ contextPressureWarnRatio: 0.99, contextPressureMinMaxTokens: 256 });
    for (const patch of [{ contextPressureWarnRatio: 0.75 }, { contextPressureMinMaxTokens: 2048 }, { contextPressureWarnRatio: 0.99, contextPressureMinMaxTokens: 256 }]) {
      const p = structuredClone(base); Object.assign(p.budget, patch);
      expect(validate(schema, p)).toEqual([]);
    }
    expect(() => construct({ contextPressureWarnRatio: 0.5001 })).not.toThrow();
    expect(() => construct({ contextPressureMinMaxTokens: 16_384 })).not.toThrow();
  });
});

describe('V19 Batch 4a launch forwarding', () => {
  const launchedService = (budget: Record<string, unknown>) => launchService(v4aProfile(budget));

  it('forwards only the configured 4a budget fields and leaves absent ones undefined', async () => {
    const both = await launchedService({ contextPressureWarnRatio: 0.75, contextPressureMinMaxTokens: 2048 });
    expect(internalsOf(both).options.budget).toMatchObject({ contextPressureWarnRatio: 0.75, contextPressureMinMaxTokens: 2048 });
    const ratio = await launchedService({ contextPressureWarnRatio: 0.75 });
    expect(internalsOf(ratio).options.budget.contextPressureWarnRatio).toBe(0.75);
    expect(internalsOf(ratio).options.budget.contextPressureMinMaxTokens).toBeUndefined();
    const tokens = await launchedService({ contextPressureMinMaxTokens: 2048 });
    expect(internalsOf(tokens).options.budget.contextPressureMinMaxTokens).toBe(2048);
    expect(internalsOf(tokens).options.budget.contextPressureWarnRatio).toBeUndefined();
    const none = await launchedService({});
    for (const key of V4A_FIELDS) expect(internalsOf(none).options.budget[key], key).toBeUndefined();
  });
});

describe('V19 Batch 4a extractModelContextLimits and constructor normalization', () => {
  it('extracts only positive safe integer Pi contextWindow values and ignores legacy limit/provider shapes', () => {
    const config = {
      providers: {
        p: { models: { m: { contextWindow: 128_000 }, zero: { contextWindow: 0 }, neg: { contextWindow: -1 },
          frac: { contextWindow: 1.5 }, str: { contextWindow: '4096' }, missing: {}, nullLimit: { contextWindow: null } } }
      },
      provider: { old: { models: { x: { limit: { context: 8192 } } } } }
    };
    expect([...extractModelContextLimits(config).entries()]).toEqual([['p/m', 128_000]]);
  });

  it('reads the Pi model field contextWindow the same way', () => {
    const config = { providers: { p: { models: { m: { contextWindow: 64_000 }, zero: { contextWindow: 0 }, str: { contextWindow: '64000' }, missing: {} } } } };
    expect([...extractModelContextLimits(config).entries()]).toEqual([['p/m', 64_000]]);
  });

  it('ignores missing/illegal values, inherited keys and reserved prototype keys', () => {
    const hostile = JSON.parse('{"providers":{"__proto__":{"models":{"m":{"contextWindow":10}}},"constructor":{"models":{"m":{"contextWindow":20}}},"prototype":{"models":{"m":{"contextWindow":30}}},"p":{"models":{"__proto__":{"contextWindow":40},"constructor":{"contextWindow":50},"prototype":{"contextWindow":60},"m":{"contextWindow":70},"zero":{"contextWindow":0},"str":{"contextWindow":"70"},"bad":{"contextWindow":70.5},"nullLimit":{"contextWindow":null}}}}}');
    expect([...extractModelContextLimits(hostile).entries()]).toEqual([['p/m', 70]]);
    const inheritedContainer = Object.create({ providers: { p: { models: { m: { contextWindow: 99 } } } } });
    expect(extractModelContextLimits(inheritedContainer).size).toBe(0);
    const inheritedLimit = Object.create({ contextWindow: 123 });
    expect(extractModelContextLimits({ providers: { p: { models: { m: inheritedLimit } } } }).size).toBe(0);
    expect(extractModelContextLimits(null).size).toBe(0);
    expect(extractModelContextLimits([]).size).toBe(0);
  });

  it('launch() passes a non-empty extracted Map to ControlService and omits it when empty', async () => {
    const p = v4aProfile({ contextPressureWarnRatio: 0.75 });
    writePiModels(p.dir, { model: { contextWindow: 128_000 }, other: {} });
    const service = await launchService(p);
    expect([...internalsOf(service).modelContextLimits.entries()]).toEqual([['fake/model', 128_000]]);
    expect([...(internalsOf(service).options.modelContextLimits as ReadonlyMap<string, number>).entries()]).toEqual([['fake/model', 128_000]]);

    const plain = await launchService(v4aProfile({}));
    expect(internalsOf(plain).options).not.toHaveProperty('modelContextLimits');
    expect(internalsOf(plain).modelContextLimits.size).toBe(0);
  });

  it('ControlService normalizes Map/Record limits, ignores illegal values and prototype keys, and defaults to an empty Map', () => {
    const root = temp.tempDir('v4a-limits-');
    const make = (modelContextLimits?: unknown) => buildControlService({
      client: { session: {} } as never, runId: 'limits', workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'), expiresAt: Date.now() + 60_000,
      budget: { maxModelCalls: 5, maxObservableTokens: 1_000 }, ...(modelContextLimits !== undefined ? { modelContextLimits } : {})
    } as never);
    expect([...(internalsOf(make()).modelContextLimits as Map<string, number>).entries()]).toEqual([]);
    const record = JSON.parse('{"p/m":2048,"p/zero":0,"p/neg":-1,"p/float":1.5,"p/str":"9","__proto__":5,"constructor":6,"prototype":7,"":8}');
    expect([...(internalsOf(make(record)).modelContextLimits as Map<string, number>).entries()]).toEqual([['p/m', 2048]]);
    const map = new Map<string, unknown>([['p/m', 4096], ['p/bad', 0], ['__proto__', 10], ['constructor', 11], ['', 12]]);
    expect([...(internalsOf(make(map)).modelContextLimits as Map<string, number>).entries()]).toEqual([['p/m', 4096]]);
    expect([...(internalsOf(make(Object.create({ inherited: 10 }))).modelContextLimits as Map<string, number>).entries()]).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V20 §4.4: contextClosureMinOutputTokens (opt-in engine maxTokens floor): schema, loader, constructor, launch forwarding and the launch block.

describe('V20 contextClosureMinOutputTokens: schema, loader and ControlService agree; launch forwards and blocks', () => {
  const budgetSchema = () => readJson('config/release-profile.schema.json').properties.budget;
  const base = readJson('config/release-profile.eval-smoke.example.json');
  const v20Profile = (budget: Record<string, unknown>) =>
    syntheticProfile({ profileId: 'synthetic-v20', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 10_000 }, budget });

  it('declares the optional integer 1024..16384 without pairing rules', () => {
    const budget = budgetSchema();
    expect(budget.properties.contextClosureMinOutputTokens).toMatchObject({ type: 'integer', minimum: 1024, maximum: 16384 });
    expect(budget.required).not.toContain('contextClosureMinOutputTokens');
    expect(budget.dependentRequired).not.toHaveProperty('contextClosureMinOutputTokens');
  });

  it('validates the boundaries identically in schema, loader and constructor', async () => {
    for (const ok of [1024, 4096, 16_384]) {
      const p = structuredClone(base); p.budget.contextClosureMinOutputTokens = ok;
      expect(validate(schema, p), String(ok)).toEqual([]);
      expect((await load({ contextClosureMinOutputTokens: ok })).budget.contextClosureMinOutputTokens).toBe(ok);
      expect(() => construct({ contextClosureMinOutputTokens: ok })).not.toThrow();
    }
    for (const bad of [1023, 16_385, 0, -4096, 4096.5, '4096', true, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const p = structuredClone(base); p.budget.contextClosureMinOutputTokens = bad;
      expect(validate(schema, p).length, String(bad)).toBeGreaterThan(0);
      expect(hardeningBudgetError({ ...base.budget, contextClosureMinOutputTokens: bad }), String(bad)).toBe('budget.contextClosureMinOutputTokens');
      expect(() => construct({ contextClosureMinOutputTokens: bad }), String(bad)).toThrow('invalid budget.contextClosureMinOutputTokens');
      await expect(load({ contextClosureMinOutputTokens: bad }), String(bad)).rejects.toThrow('invalid budget.contextClosureMinOutputTokens');
    }
  });

  it('launch forwards only a configured value', async () => {
    const service = await launchService(v20Profile({ contextClosureMinOutputTokens: 4096 }));
    expect(internalsOf(service).options.budget.contextClosureMinOutputTokens).toBe(4096);
    const none = await launchService(v20Profile({}));
    expect(internalsOf(none).options.budget.contextClosureMinOutputTokens).toBeUndefined();
  });

  it('launch refuses with Blocked before any engine starts when a declared output limit is at or below the floor', async () => {
    const profileWithLimit = (output: number, floor: number | undefined) => {
      const p = v20Profile(floor === undefined ? {} : { contextClosureMinOutputTokens: floor });
      writePiModels(p.dir, { model: { contextWindow: 200_000, maxTokens: output } });
      mkdirSync(join(p.dir, 'runs'));
      return p;
    };
    const blocked = profileWithLimit(4096, 4096);
    answeringEngine();
    await expect(launchProfile(blocked))
      .rejects.toThrow(/contextClosureMinOutputTokens \(4096\) must be below the declared output limit of coordinator \(4096\)/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
    // One above the floor, or no floor at all, launches as before.
    const above = profileWithLimit(4097, 4096);
    await launchProfile(above);
    expect(fakeBridge.start).toHaveBeenCalledTimes(1);
    const noFloor = profileWithLimit(512, undefined);
    await launchProfile(noFloor);
    expect(fakeBridge.start).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V22 §3.1: soft checkpoint, heavy reasoning and reasoning timeout fields. Schema, loader and ControlService agree; launch() forwards them.

const CHECKPOINT_PROFILE = 'release-profile.eval-long-checkpoint.example.json';
/** Hand-written ranges and the smallest companion each field needs to be legal on its own. */
const V22_RANGES = {
  solverCheckpointAfterModelCalls: { min: 2, max: 200, needs: {} },
  solverCheckpointAfterTurnMs: { min: 10_000, max: 3_600_000, needs: {} },
  solverCheckpointGraceCalls: { min: 1, max: 20, needs: { solverCheckpointAfterModelCalls: 24 } },
  heavyReasoningStepMs: { min: 10_000, max: 600_000, needs: {} },
  heavyReasoningStepTokens: { min: 1_000, max: 131_072, needs: {} },
  solverCheckpointHeavyReasoningStreak: { min: 1, max: 20, needs: { heavyReasoningStepTokens: 6_000 } },
  solverCheckpointHeavyReasoningTotalMs: { min: 30_000, max: 3_600_000, needs: { heavyReasoningStepMs: 120_000 } },
  modelReasoningTimeoutMs: { min: 10_000, max: 2_147_483_647, needs: {} }
} as const;
const V22_FIELDS = [...Object.keys(V22_RANGES), 'solverCheckpointOnCompactionWithoutWorkbook'];

describe('V22 checkpoint and reasoning budget: schema, loader and ControlService agree; launch forwards', () => {
  const smoke = readJson('config/release-profile.eval-smoke.example.json');
  const schemaErrors = (budget: Record<string, unknown>) => { const p = structuredClone(smoke); Object.assign(p.budget, budget); return validate(schema, p); };
  const accepts = async (budget: Record<string, unknown>) => {
    const name = JSON.stringify(budget);
    expect(schemaErrors(budget), name).toEqual([]);
    expect((await load(budget)).budget, name).toMatchObject(budget);
    expect(() => construct(budget), name).not.toThrow();
  };
  /** `inSchema: false` marks the size comparison JSON Schema cannot express. */
  const refuses = async (budget: Record<string, unknown>, key: string, inSchema = true) => {
    const name = `${key} ${String(budget[key])} ${JSON.stringify(budget)}`;
    expect(schemaErrors(budget).length > 0, name).toBe(inSchema);
    expect(await messageOf(load(budget)), name).toContain(`invalid budget.${key}`);
    expect(() => construct(budget), name).toThrow(`invalid budget.${key}`);
  };

  it('declares every field as optional with the specified range', () => {
    const budget = readJson('config/release-profile.schema.json').properties.budget;
    for (const [key, { min, max }] of Object.entries(V22_RANGES)) expect(budget.properties[key], key).toMatchObject({ type: 'integer', minimum: min, maximum: max });
    expect(budget.properties.solverCheckpointOnCompactionWithoutWorkbook).toMatchObject({ type: 'boolean' });
    for (const key of V22_FIELDS) expect(budget.required, key).not.toContain(key);
  });

  it.each(Object.entries(V22_RANGES))('%s: both ends are accepted and every other shape is refused by name', async (key, { min, max, needs }) => {
    for (const ok of [min, max]) await accepts({ ...needs, [key]: ok });
    for (const bad of [min - 1, max + 1, 0, -min, min + 0.5, String(min), true, null, Number.NaN, Number.POSITIVE_INFINITY]) await refuses({ ...needs, [key]: bad }, key);
  });

  it('the compaction trigger is a strict boolean', async () => {
    for (const ok of [true, false]) await accepts({ solverCheckpointOnCompactionWithoutWorkbook: ok });
    for (const bad of [1, 0, 'true', null]) await refuses({ solverCheckpointOnCompactionWithoutWorkbook: bad }, 'solverCheckpointOnCompactionWithoutWorkbook');
  });

  it('grace needs a trigger that can fire; heavy triggers need a step threshold', async () => {
    const grace = { solverCheckpointGraceCalls: 6 };
    for (const trigger of [{ solverCheckpointAfterModelCalls: 24 }, { solverCheckpointAfterTurnMs: 600_000 }, { solverCheckpointOnCompactionWithoutWorkbook: true },
      { solverCheckpointOnCompactionWithoutWorkbook: false, solverCheckpointAfterTurnMs: 600_000 }]) await accepts({ ...grace, ...trigger });
    for (const none of [{}, { solverCheckpointOnCompactionWithoutWorkbook: false }, { heavyReasoningStepTokens: 6_000, solverCheckpointHeavyReasoningStreak: 2 }])
      await refuses({ ...grace, ...none }, 'solverCheckpointGraceCalls');
    for (const heavy of [{ solverCheckpointHeavyReasoningStreak: 2 }, { solverCheckpointHeavyReasoningTotalMs: 300_000 }]) {
      const key = Object.keys(heavy)[0]!;
      await refuses(heavy, key);
      for (const threshold of [{ heavyReasoningStepMs: 120_000 }, { heavyReasoningStepTokens: 6_000 }]) await accepts({ ...heavy, ...threshold });
    }
    // The new allOf sits beside the existing static-analyst if/then, which must still apply.
    expect(readJson('config/release-profile.schema.json').properties.budget).toMatchObject({ if: expect.anything(), then: expect.anything(), allOf: expect.any(Array) });
  });

  it('the reasoning timeout must fit in the request timeout, and is a timeout for the retry default', async () => {
    await accepts({ modelRequestTimeoutMs: 240_000, modelReasoningTimeoutMs: 240_000 });
    await refuses({ modelRequestTimeoutMs: 240_000, modelReasoningTimeoutMs: 240_001 }, 'modelReasoningTimeoutMs', false);
    expect(Object.keys(effectiveModelReliability({}))).not.toContain('modelReasoningTimeoutMs');
    expect(effectiveModelReliability({ modelReasoningTimeoutMs: 30_000 })).toEqual({ modelRequestTimeoutMs: null, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: null,
      maxProviderRetries: 0, maxChildReliabilityStops: 2, modelReasoningTimeoutMs: 30_000 }); // The defaults any single timeout already implied.
  });

  it('launch forwards all nine fields when configured and none otherwise', async () => {
    const launched = async (budget: Record<string, unknown>) => {
      const p = syntheticProfile({ profileId: 'synthetic-v22', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 10_000 }, budget });
      return internalsOf(await launchService(p)).options.budget as unknown as Record<string, unknown>;
    };
    const nine = Object.fromEntries(V22_FIELDS.map(key => [key, (EVAL_LONG_CHECKPOINT_EXPECTED_BUDGET as Record<string, unknown>)[key]]));
    expect(Object.values(nine)).not.toContain(undefined);
    expect(await launched(nine)).toMatchObject(nine);
    const plain = await launched({});
    for (const key of V22_FIELDS) expect(plain, key).not.toHaveProperty(key);
  });

  it('eval-long-checkpoint is exactly the frozen expectation, and differs from eval-long only in id and budget', async () => {
    const profile = readJson(`config/${CHECKPOINT_PROFILE}`), long = readJson('config/release-profile.eval-long.example.json');
    expect(profile.budget).toEqual(EVAL_LONG_CHECKPOINT_EXPECTED_BUDGET);
    expect(validate(schema, profile)).toEqual([]);
    await expect(loadReleaseProfile(join(REPO, 'config', CHECKPOINT_PROFILE))).resolves.toMatchObject({ profileId: 'eval-long-checkpoint-local-docker' });
    expect(checkpointAndReasoningBudgetError(profile.budget)).toBeUndefined();
    expect({ ...profile, profileId: long.profileId, budget: long.budget }).toEqual(long);
    for (const key of ['wallClockMs', 'maxSteps', 'maxToolJobs', 'maxObservableTokens']) expect(profile.budget[key], key).toBe(long.budget[key]);
    expect(profile.budget).not.toHaveProperty('solverClosureAfterModelCalls');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 檢查點牆鐘寬限與按角色的推理上限。兩欄晚於 V22，不放進 V22_RANGES／V22_FIELDS：那份清單對照凍結的 eval-long-checkpoint。

const CHECKPOINT_GRACE_FIELDS = ['solverCheckpointGraceMs', 'roleReasoningTimeoutMs'] as const;

describe('checkpoint wall-clock grace and per-role reasoning timeout: schema, loader and ControlService agree; launch forwards', () => {
  const smoke = readJson('config/release-profile.eval-smoke.example.json');
  const schemaErrors = (budget: Record<string, unknown>) => { const p = structuredClone(smoke); Object.assign(p.budget, budget); return validate(schema, p); };
  const accepts = async (budget: Record<string, unknown>) => {
    const name = JSON.stringify(budget);
    expect(schemaErrors(budget), name).toEqual([]);
    expect((await load(budget)).budget, name).toMatchObject(budget);
    expect(() => construct(budget), name).not.toThrow();
  };
  /** `inSchema: false` marks the size comparison JSON Schema cannot express. */
  const refuses = async (budget: Record<string, unknown>, field: string, inSchema = true) => {
    const name = `${field} ${JSON.stringify(budget)}`;
    expect(schemaErrors(budget).length > 0, name).toBe(inSchema);
    expect(await messageOf(load(budget)), name).toContain(`invalid budget.${field}`);
    expect(() => construct(budget), name).toThrow(`invalid budget.${field}`);
  };
  const bad = (min: number, max: number) => [min - 1, max + 1, 0, -min, min + 0.5, String(min), true, null, Number.NaN, Number.POSITIVE_INFINITY];

  it('declares solverCheckpointGraceMs as an optional integer and roleReasoningTimeoutMs as a closed per-role object', () => {
    const budget = readJson('config/release-profile.schema.json').properties.budget;
    expect(budget.properties.solverCheckpointGraceMs).toMatchObject({ type: 'integer', minimum: 10_000, maximum: 3_600_000 });
    expect(budget.properties.roleReasoningTimeoutMs).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(budget.properties.roleReasoningTimeoutMs.properties)).toEqual([...HARDENING_ROLES]);
    for (const role of HARDENING_ROLES) expect(budget.properties.roleReasoningTimeoutMs.properties[role], role).toEqual({ type: 'integer', minimum: 10_000, maximum: 2_147_483_647 });
    for (const key of CHECKPOINT_GRACE_FIELDS) expect(budget.required, key).not.toContain(key);
  });

  it('solverCheckpointGraceMs: both ends are accepted and every other shape is refused by name', async () => {
    const trigger = { solverCheckpointAfterModelCalls: 24 };
    for (const ok of [10_000, 3_600_000]) await accepts({ ...trigger, solverCheckpointGraceMs: ok });
    for (const value of bad(10_000, 3_600_000)) await refuses({ ...trigger, solverCheckpointGraceMs: value }, 'solverCheckpointGraceMs');
  });

  it('solverCheckpointGraceMs needs the same trigger as the call grace, and the two graces may stand together', async () => {
    const grace = { solverCheckpointGraceMs: 240_000 };
    for (const trigger of [{ solverCheckpointAfterModelCalls: 24 }, { solverCheckpointAfterTurnMs: 600_000 }, { solverCheckpointOnCompactionWithoutWorkbook: true }]) await accepts({ ...grace, ...trigger });
    for (const none of [{}, { solverCheckpointOnCompactionWithoutWorkbook: false }, { heavyReasoningStepTokens: 6_000, solverCheckpointHeavyReasoningStreak: 2 }])
      await refuses({ ...grace, ...none }, 'solverCheckpointGraceMs');
    await accepts({ ...grace, solverCheckpointGraceCalls: 6, solverCheckpointAfterModelCalls: 24 });
  });

  it('roleReasoningTimeoutMs: every role and both ends are accepted; unknown roles and every other shape are refused by name', async () => {
    for (const ok of [10_000, 2_147_483_647]) await accepts({ roleReasoningTimeoutMs: { 'recovery-critic': ok } });
    await accepts({ roleReasoningTimeoutMs: Object.fromEntries(HARDENING_ROLES.map(role => [role, 120_000])) });
    await accepts({ roleReasoningTimeoutMs: {} });
    for (const value of bad(10_000, 2_147_483_647)) await refuses({ roleReasoningTimeoutMs: { 'recovery-critic': value } }, 'roleReasoningTimeoutMs.recovery-critic');
    for (const shape of [null, 5, 'recovery-critic', [120_000], true]) await refuses({ roleReasoningTimeoutMs: shape }, 'roleReasoningTimeoutMs');
    await refuses({ roleReasoningTimeoutMs: { solver: 120_000 } }, 'roleReasoningTimeoutMs.unknown');
  });

  it('each role limit must fit in the request timeout, and may be above or below the global reasoning limit', async () => {
    await accepts({ modelRequestTimeoutMs: 240_000, modelReasoningTimeoutMs: 100_000, roleReasoningTimeoutMs: { recon: 240_000, 'recovery-critic': 50_000 } });
    await refuses({ modelRequestTimeoutMs: 240_000, roleReasoningTimeoutMs: { recon: 240_001 } }, 'roleReasoningTimeoutMs.recon', false);
  });

  it('effective values: unset or empty keeps the key set; a role limit alone turns the guard on with the usual defaults', () => {
    const none = effectiveModelReliability({});
    expect(Object.keys(none)).not.toContain('roleReasoningTimeoutMs');
    expect(Object.keys(effectiveModelReliability({ roleReasoningTimeoutMs: {} }))).toEqual(Object.keys(none));
    expect(effectiveModelReliability({ roleReasoningTimeoutMs: {} })).toEqual(none);
    const roles = { 'recovery-critic': 120_000 } as const, config = effectiveModelReliability({ roleReasoningTimeoutMs: roles });
    expect(config).toEqual({ modelRequestTimeoutMs: null, modelHeaderTimeoutMs: null, modelStreamIdleTimeoutMs: null, maxProviderRetries: 0, maxChildReliabilityStops: 2, roleReasoningTimeoutMs: roles });
    expect(config.roleReasoningTimeoutMs).not.toBe(roles);
  });

  it('launch forwards both fields when configured and neither otherwise', async () => {
    const launched = async (budget: Record<string, unknown>) => {
      const p = syntheticProfile({ profileId: 'synthetic-grace', base: { wallClockMs: 700_000, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 10_000 }, budget });
      return internalsOf(await launchService(p)).options.budget as unknown as Record<string, unknown>;
    };
    const both = { solverCheckpointAfterModelCalls: 24, solverCheckpointGraceMs: 240_000, roleReasoningTimeoutMs: { 'recovery-critic': 120_000 } };
    expect(await launched(both)).toMatchObject(both);
    const plain = await launched({});
    for (const key of CHECKPOINT_GRACE_FIELDS) expect(plain, key).not.toHaveProperty(key);
  });

  it('eval-current sets both, inside the time limit and the request limit; the frozen V22 and V26.4 profiles carry neither', () => {
    const { budget } = readJson('config/release-profile.eval-current.example.json');
    expect(budget).toMatchObject({ solverCheckpointGraceMs: 240_000, roleReasoningTimeoutMs: { 'recovery-critic': 120_000 } });
    expect(Object.keys(budget.roleReasoningTimeoutMs)).toEqual(['recovery-critic']);
    expect(budget.solverCheckpointAfterTurnMs + budget.solverCheckpointGraceMs + budget.solverClosureGraceMs + budget.solverClosureReserveMs).toBeLessThan(budget.wallClockMs);
    expect(budget.roleReasoningTimeoutMs['recovery-critic']).toBeLessThanOrEqual(budget.modelRequestTimeoutMs);
    for (const name of ['eval-long-checkpoint', 'eval-long-soft']) for (const key of CHECKPOINT_GRACE_FIELDS)
      expect(readJson(`config/release-profile.${name}.example.json`).budget, `${name} ${key}`).not.toHaveProperty(key);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V27 §3.2: the historical profiles stay frozen; implemented capabilities may ship in any other example, and eval-current is the suggested one.

const HISTORICAL_PROFILES = ['eval-baseline', 'eval-smoke', 'eval-standard', 'eval-long', 'eval-primary'] as const;
/** Pre-OpenCode samples kept only as refusal cases (tests/bootstrap/test-harness.test.ts). */
const RETIRED_PROFILES = ['release-profile.example.json', 'release-profile.m1-bailian-deepseek-v4-flash.example.json'];
const examplePath = (name: string) => `config/release-profile.${name}.example.json`;

describe('V27: frozen historical profiles and usable shipped examples', () => {
  const LATER_FIELDS = [...V14_FIELDS, ...V18_FIELDS, ...V4A_FIELDS, ...V22_FIELDS, 'contextClosureMinOutputTokens', ...CHECKPOINT_GRACE_FIELDS];
  const named = readdirSync(join(REPO, 'config')).filter(name => /^release-profile\.(?:.*\.)?example\.json$/.test(name) && !RETIRED_PROFILES.includes(name));

  it.each(HISTORICAL_PROFILES)('%s carries no field that was added after its freeze', name => {
    const { budget } = readJson(examplePath(name));
    for (const key of LATER_FIELDS) expect(budget, key).not.toHaveProperty(key);
  });

  it('the frozen eval-primary expectation carries none of them either', () => {
    for (const key of LATER_FIELDS) expect(EVAL_PRIMARY_EXPECTED_BUDGET, key).not.toHaveProperty(key);
  });

  it('the usable examples include the two frozen comparisons and eval-current', () => {
    expect(named.map(name => `config/${name}`)).toEqual(expect.arrayContaining(['eval-primary', 'eval-long-checkpoint', 'eval-long-soft', 'eval-current'].map(examplePath)));
    for (const name of RETIRED_PROFILES) expect(existsSync(join(REPO, 'config', name)), name).toBe(true);
  });

  it.each(named)('%s passes the JSON schema and loadReleaseProfile', async name => {
    const raw = readJson(`config/${name}`);
    expect(validate(schema, raw)).toEqual([]);
    await expect(loadReleaseProfile(join(REPO, 'config', name))).resolves.toMatchObject({ profileId: raw.profileId, budget: raw.budget });
  });

  it.each(['eval-current', 'volcano-plan', 'volcano-coding', 'deepseek', 'm1'])('the current example %s omits the retired compatibility fields', name => {
    const example = readJson(examplePath(name));
    for (const key of ['solverMode', 'solverProfile', 'reference', 'os']) expect(example, key).not.toHaveProperty(key);
  });
});

describe('release profiles that still carry the retired compatibility fields', () => {
  const base = { profileId: 'synthetic-compat', pi: { configPath: 'pi.json' }, budget: { wallClockMs: 60_000, maxSteps: 1, maxToolJobs: 1, maxObservableTokens: 1_000 } };
  const solverProfile = { promptTemplateVersion: 'pi-t1/v1', toolManifestVersion: 'ctf-managed-t1/v1' };
  const load = (profile: Record<string, unknown>) => {
    const file = join(temp.tempDir('compat-profile-'), 'profile.json');
    writeFileSync(file, JSON.stringify(profile));
    return loadReleaseProfile(file);
  };

  it('accepts a legacy m1 profile with solverProfile, reference and os, in the schema and the loader', async () => {
    const legacy = { ...base, solverMode: 'm1', solverProfile, reference: { enabled: false }, os: { platform: 'linux' } };
    expect(validate(schema, legacy)).toEqual([]);
    await expect(load(legacy)).resolves.toMatchObject({ solverMode: 'm1', solverProfile, reference: { enabled: false }, os: { platform: 'linux' } });
  });

  it.each([
    ['m1 without solverProfile', { solverMode: 'm1' }, 'M1 solverProfile is required'],
    ['m1 with an unknown solverProfile key', { solverMode: 'm1', solverProfile: { ...solverProfile, extra: 'x' } }, 'invalid M1 solverProfile versions'],
    ['m0 without model', { solverMode: 'm0' }, 'direct-provider profiles are retired']
  ])('the loader refuses %s', async (_name, extra, message) => {
    await expect(load({ ...base, ...extra })).rejects.toThrow(message);
  });
});

describe('V27: eval-current enables the implemented capabilities', () => {
  const read = () => readJson(examplePath('eval-current'));
  /** The budget of eval-current in a synthetic profile; the engine model declares the output limit of config/pi.volcano-plan.example.json. */
  function currentProfile(output: number) {
    const p = syntheticProfile({ profileId: 'synthetic-eval-current', base: read().budget, deployment: read().deployment });
    writePiModels(p.dir, { model: { contextWindow: 128_000, maxTokens: output } });
    mkdirSync(join(p.dir, 'runs'));
    // No deadlineMs override: it would have to stay above minDispatchRemainingMs, and the scripted root ends the run by itself.
    return { ...p, start: () => launchProfile(p, {}) };
  }

  it('shares the four main limits and every non-budget field with eval-primary, and turns each capability group on', async () => {
    const current = read(), primary = readJson(examplePath('eval-primary'));
    for (const key of BUDGET_KEYS) expect(current.budget[key], key).toBe(primary.budget[key]);
    // eval-current 省略停用的相容欄位；凍結的 eval-primary 保留原值，先鎖住它再比對其餘欄位。
    expect(primary.reference).toEqual({ enabled: false });
    expect(primary.os).toEqual({ platform: 'linux' });
    const { reference: _reference, os: _os, ...primaryShared } = primary;
    expect({ ...current, profileId: primary.profileId, budget: primary.budget }).toEqual(primaryShared);
    expect(current.profileId).toBe('eval-current-local-docker');
    const { budget } = await loadReleaseProfile(join(REPO, examplePath('eval-current')));
    for (const key of [...V14_FIELDS, ...V4A_FIELDS, ...V22_FIELDS, ...V18_FIELDS.filter(k => k !== 'roleMaxOutputTokens'), 'contextClosureMinOutputTokens']) expect(budget, key).toHaveProperty(key);
    // Left out on purpose: the soft checkpoint replaces the hard turn closures, and no role output cap was measured yet.
    for (const key of ['roleMaxOutputTokens', 'solverClosureAfterModelCalls', 'solverClosureAfterTurnMs']) expect(budget, key).not.toHaveProperty(key);
  });

  it('its related values fit together', () => {
    const { budget } = read();
    expect([hardeningBudgetError(budget), checkpointAndReasoningBudgetError(budget), concurrencyBudgetError(budget)]).toEqual([undefined, undefined, undefined]);
    expect(dispatchReserveFits(budget.minDispatchRemainingMs, budget.wallClockMs)).toBe(true);
    expect(budget.solverClosureNoCandidateReserveMs).toBeLessThanOrEqual(budget.solverClosureReserveMs);
    for (const key of ['modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs', 'modelReasoningTimeoutMs']) expect(budget[key], key).toBeLessThan(budget.modelRequestTimeoutMs);
    expect(budget.verificationJobReserve + budget.solverTurnMaxJobs).toBeLessThan(budget.maxToolJobs);
    // The checkpoint of a turn comes before the time reserve of the run.
    expect(budget.solverCheckpointAfterTurnMs + budget.solverClosureReserveMs).toBeLessThan(budget.wallClockMs);
    const output: number = readJson('config/pi.volcano-plan.example.json').providers['volcano-plan'].models['deepseek-v4.1-flash'].maxTokens;
    expect(budget.contextClosureMinOutputTokens).toBeLessThan(output);
    expect(budget.heavyReasoningStepTokens).toBeLessThan(output);
  });

  it('launch() hands every budget field to the ControlService and keeps the low output limit warning', async () => {
    const seen = answeringEngine(), p = currentProfile(8_000);
    expect(await p.start()).toMatchObject({ code: 0, status: 'completed' });
    const { wallClockMs, maxSteps, ...forwarded } = read().budget;
    expect(internalsOf(seen()).options.budget).toMatchObject({ ...forwarded, maxModelCalls: maxSteps });
    expect(wallClockMs).toBe(1_800_000);
    const run = JSON.parse(readFileSync(join(p.dir, 'runs/r1/state/run.json'), 'utf8'));
    expect(run.warnings).toContain('model_output_limit_low');
  }, 30_000);

  it('launch() refuses it before any engine start when the declared output limit is at the closure floor', async () => {
    answeringEngine();
    await expect(currentProfile(4_096).start()).rejects.toThrow(/contextClosureMinOutputTokens \(4096\) must be below the declared output limit/);
    expect(fakeBridge.start).not.toHaveBeenCalled();
  });

  it('config/README.md calls it a suggested template, not an authorization, and keeps the historical profiles frozen', () => {
    const section = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n').find(line => line.startsWith('`eval-current`'))!;
    for (const text of ['release-profile.eval-current.example.json', '當前建議範本', '不是執行授權', '歷史凍結基線']) expect(section, text).toContain(text);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// V26.4: eval-long-soft is eval-long plus three soft checkpoint reminders and a 180 s dispatch reserve.

describe('V26.4: eval-long-soft', () => {
  const read = () => readJson(examplePath('eval-long-soft'));
  /** The example budget in a synthetic profile; `start` counts on a scripted engine whose root answers at once. */
  function softProfile(budget: Record<string, unknown> = {}) {
    const p = syntheticProfile({ profileId: 'synthetic-eval-long-soft', base: read().budget, budget, deployment: read().deployment }), runsRoot = join(p.dir, 'runs');
    return { ...p, runsRoot, start: (deadlineMs?: number) => launchProfile(p, deadlineMs === undefined ? {} : { deadlineMs }) };
  }

  it('is exactly the frozen 16-key budget and differs from eval-long only in its id and the four added keys', async () => {
    const soft = read(), long = readJson(examplePath('eval-long'));
    expect(soft.budget).toEqual(EVAL_LONG_SOFT_EXPECTED_BUDGET);
    expect(Object.keys(soft.budget)).toHaveLength(16);
    expect(soft.budget).toEqual({ ...long.budget, ...EVAL_LONG_SOFT_ADDED_BUDGET });
    for (const key of Object.keys(EVAL_LONG_SOFT_ADDED_BUDGET)) expect(long.budget, key).not.toHaveProperty(key);
    expect({ ...soft, profileId: long.profileId, budget: long.budget }).toEqual(long);
    expect(validate(schema, soft)).toEqual([]);
    await expect(loadReleaseProfile(join(REPO, examplePath('eval-long-soft')))).resolves.toMatchObject({ profileId: 'eval-long-soft-local-docker', budget: EVAL_LONG_SOFT_EXPECTED_BUDGET });
  });

  it('leaves out every key that would escalate a reminder, observe heavy reasoning, time out a model or raise the output floor', () => {
    const { budget } = read();
    for (const key of ['solverCheckpointGraceCalls', 'heavyReasoningStepMs', 'heavyReasoningStepTokens', 'solverCheckpointHeavyReasoningStreak', 'solverCheckpointHeavyReasoningTotalMs',
      'modelRequestTimeoutMs', 'modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs', 'modelReasoningTimeoutMs', 'maxProviderRetries', 'maxChildReliabilityStops',
      'solverClosureGraceCalls', 'solverClosureGraceMs', 'contextClosureMinOutputTokens']) expect(budget, key).not.toHaveProperty(key);
  });

  it('its related values fit together: the reminder comes before the closure and the reserve inside the time limit', () => {
    const { budget } = read();
    expect([hardeningBudgetError(budget), checkpointAndReasoningBudgetError(budget), concurrencyBudgetError(budget)]).toEqual([undefined, undefined, undefined]);
    expect(budget.solverCheckpointAfterModelCalls).toBeLessThan(budget.solverClosureAfterModelCalls);
    expect(dispatchReserveFits(180_000, 2_700_000)).toBe(true);
    expect(dispatchReserveFits(budget.minDispatchRemainingMs, budget.wallClockMs)).toBe(true);
  });

  it('the loader accepts a time limit only above 180000 ms', async () => {
    for (const wallClockMs of [114_000, 179_999, 180_000]) await expect(loadReleaseProfile(softProfile({ wallClockMs }).file), String(wallClockMs)).rejects.toThrow('invalid budget.minDispatchRemainingMs');
    expect((await loadReleaseProfile(softProfile({ wallClockMs: 180_001 }).file)).budget).toMatchObject({ wallClockMs: 180_001, ...EVAL_LONG_SOFT_ADDED_BUDGET });
  });

  it.each([114_000, 179_999, 180_000])('launch() refuses a deadlineMs override of %i before any RPC, directory or engine', async deadlineMs => {
    const p = softProfile();
    expect(await messageOf(p.start(deadlineMs))).toBe('blocked_configuration: budget.minDispatchRemainingMs must be below the run deadline');
    expect([rpcStart.calls, fakeBridge.start.mock.calls.length, existsSync(p.runsRoot)]).toEqual([0, 0, false]);
  });

  it.each([['the profile limit', undefined], ['180001 ms', 180_001]])('launch() under %s hands the four keys and closure 24 to the ControlService', async (_name, deadlineMs) => {
    const seen = answeringEngine(), p = softProfile();
    mkdirSync(p.runsRoot);
    expect(await p.start(deadlineMs)).toMatchObject({ code: 0, status: 'completed' });
    const { budget } = internalsOf(seen()).options;
    expect(budget).toMatchObject({ ...EVAL_LONG_SOFT_ADDED_BUDGET, solverClosureAfterModelCalls: 24, solverClosureReserveMs: 180_000, solverClosureNoCandidateReserveMs: 60_000 });
    expect(budget.solverCheckpointGraceCalls).toBeUndefined();
  }, 30_000);

  it('config/README.md documents it as an explicit choice with its time limit, next to the --eval-tier list', () => {
    const lines = readFileSync(join(REPO, 'config', 'README.md'), 'utf8').split('\n'), at = (name: string) => lines.findIndex(line => line.startsWith(`\`${name}\``));
    expect(at('eval-long-checkpoint')).toBeLessThan(at('eval-long-soft'));
    expect(at('eval-long-soft')).toBeLessThan(at('eval-current'));
    const section = lines.slice(at('eval-long-soft'), at('eval-current')).join('\n');
    for (const text of ['release-profile.eval-long-soft.example.json', 'eval-long-soft-local-docker', '--eval-tier long-soft', '不是執行授權', '180000 ms', 'invalid_budget',
      ...Object.keys(EVAL_LONG_SOFT_ADDED_BUDGET)]) expect(section, text).toContain(text);
    expect(lines.find(line => line.includes('--eval-tier {baseline,smoke,standard,long}'))).toContain('`long-soft`');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Pi-only release profiles: `pi` is required and the only model config; the old `opencode` field is rejected.

describe('Pi-only release profile', () => {
  /** eval-smoke with `pi` replaced, written into a fresh directory; `drop` removes a top-level field. */
  function profileWith(pi: unknown, drop?: string) {
    const raw: Record<string, unknown> = { ...readJson(examplePath('eval-smoke')), pi };
    if (drop) delete raw[drop];
    const dir = temp.tempDir('release-profile-pi-'), file = join(dir, 'profile.json');
    writeFileSync(file, JSON.stringify(raw));
    return { raw, dir, file };
  }

  it('the schema declares pi as a required strict object and no opencode field', () => {
    expect(schema.required).toEqual(['profileId', 'pi', 'budget']);
    expect(schema.properties).not.toHaveProperty('opencode');
    expect(schema.properties.pi).toMatchObject({ type: 'object', required: ['configPath'], additionalProperties: false,
      properties: { configPath: { type: 'string', minLength: 1 } } });
    expect(Object.keys(schema.properties.pi.properties)).toEqual(['configPath']);
  });

  it.each<[string, unknown, string]>([
    ['a missing configPath', {}, '$.pi: missing configPath'],
    ['an empty configPath', { configPath: '' }, '$.pi.configPath: too short'],
    ['a non-string configPath', { configPath: 7 }, '$.pi.configPath: expected string'],
    ['an extra key', { configPath: 'pi.json', models: {} }, '$.pi: unknown key models'],
    ['binaryPath', { configPath: 'pi.json', binaryPath: '/usr/bin/node' }, '$.pi: unknown key binaryPath'],
    ['a string', 'pi.json', '$.pi: expected object'],
    ['an array', ['pi.json'], '$.pi: expected object'],
    ['null', null, '$.pi: expected object']
  ])('schema and loader both refuse %s', async (_name, pi, schemaError) => {
    const { raw, file } = profileWith(pi);
    expect(validate(schema, raw)).toContain(schemaError);
    await expect(loadReleaseProfile(file)).rejects.toThrow('invalid pi configuration');
  });

  it('accepts a profile with or without the deprecated reference and os fields', async () => {
    const withBoth = profileWith({ configPath: 'pi.json' });
    expect(withBoth.raw).toMatchObject({ reference: expect.anything(), os: expect.anything() });
    const without = profileWith({ configPath: 'pi.json' });
    delete without.raw.reference;
    delete without.raw.os;
    writeFileSync(without.file, JSON.stringify(without.raw));
    for (const { raw, file } of [withBoth, without]) {
      expect(validate(schema, raw)).toEqual([]);
      await expect(loadReleaseProfile(file)).resolves.toMatchObject({ profileId: 'eval-smoke-local-docker' });
    }
  });

  it('loads pi alone and resolves its path from the profile directory', async () => {
    const { raw, dir, file } = profileWith({ configPath: 'nested/pi.json' });
    expect(validate(schema, raw)).toEqual([]);
    const profile = await loadReleaseProfile(file);
    expect(profile.pi).toEqual({ configPath: join(dir, 'nested', 'pi.json') });
    expect(profile).not.toHaveProperty('opencode');
  });

  it('refuses a profile without pi and rejects the retired opencode field', async () => {
    const missingPi = profileWith({ configPath: 'pi.json' }, 'pi');
    expect(validate(schema, missingPi.raw)).toContain('$: missing pi');
    await expect(loadReleaseProfile(missingPi.file)).rejects.toThrow('Pi pi.configPath is required');
    const legacy = profileWith({ configPath: 'pi.json' });
    (legacy.raw as Record<string, unknown>).opencode = { configPath: 'old.json' };
    writeFileSync(legacy.file, JSON.stringify(legacy.raw));
    expect(validate(schema, legacy.raw)).toContain('$: unknown key opencode');
    await expect(loadReleaseProfile(legacy.file)).rejects.toThrow('release profile contains unknown fields');
  });

  it.each([['deepseek', 'deepseek'], ['m1', 'm1'], ['volcano-coding', 'volcano-coding'], ['volcano-plan', 'volcano-plan'],
    ...['baseline', 'smoke', 'standard', 'long', 'long-checkpoint', 'long-soft', 'primary', 'current'].map(tier => [`eval-${tier}`, 'volcano-plan'])])(
    'release-profile.%s ships pi.%s.example.json and resolves it', async (profileName, piName) => {
      const piConfig = join(REPO, 'config', `pi.${piName}.example.json`);
      const profile = await loadReleaseProfile(join(REPO, examplePath(profileName!)));
      expect(profile.pi).toEqual({ configPath: piConfig });
      expect(existsSync(piConfig)).toBe(true);
      expect(profile).not.toHaveProperty('opencode');
    });
});
