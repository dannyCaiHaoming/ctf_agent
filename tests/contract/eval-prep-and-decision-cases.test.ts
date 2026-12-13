import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReleaseProfile } from '../../apps/cli/src/composition/releaseProfile.js';

// 能力評估準備設計 §2–§3（docs/superpowers/specs/2026-12-12-design-v1-capability-eval-prep-and-reverse-skill.md）：
// 四份 eval 範例 profile、q1-* 合成決策案例與 fixed-point harness 的 OpenCode 路徑解析。無模型、無網路、無容器。
// 自主求解能力增強設計 v1 CAP-4 另增兩份 q1-* 案例（共七份），並斷言全部 q1-* 不含本機題名。

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (rel: string) => JSON.parse(readFileSync(join(REPO, rel), 'utf8'));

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

// ---------- q1-* 合成決策案例 ----------
const CASES = [
  'q1-repeat-low-value', 'q1-overgeneralize-local', 'q1-surface-clue-mislead',
  'q1-ignore-counter-evidence', 'q1-premature-stop-work-left',
  'q1-callback-capability-overlooked', 'q1-config-request-time-vs-restart'
] as const;
// 本機題名清單的單一來源是 repo-boundaries.test.ts 的 LOCAL_CHALLENGE_NAMES；讀原始碼取值，不匯入（避免重複註冊其 describe）。
function localChallengeNames(): string[] {
  const source = readFileSync(join(REPO, 'tests/contract/repo-boundaries.test.ts'), 'utf8');
  const body = /const LOCAL_CHALLENGE_NAMES = \[([^\]]*)\]/.exec(source)?.[1] ?? '';
  return [...body.matchAll(/'([^']+)'/g)].map(m => m[1]!);
}
const STATUS: Record<string, string[]> = { hypotheses: ['open', 'supported', 'refuted'], questions: ['open', 'answered', 'dropped'] };
const SLOTS = ['facts', 'hypotheses', 'refuted', 'questions', 'candidate'];
const ACTIVE_ROLES = ['coordinator', 'domain-solver', 'engineer', 'recovery-critic', 'verifier'];

describe('q1-* synthetic decision cases', () => {
  it.each(CASES)('%s is a complete domain-solver case without execute', name => {
    const spec = readJson(`tests/manual/fixed-point-cases/${name}.json`);
    expect(spec.id).toBe(name);
    expect(spec.role).toBe('domain-solver');
    expect(spec).not.toHaveProperty('execute');
    expect(Array.isArray(spec.questions) && spec.questions.length > 0).toBe(true);
    expect(Object.keys(spec.materials).length).toBeGreaterThan(0);
    for (const text of Object.values(spec.materials)) expect(typeof text === 'string' && text.length > 0).toBe(true);
    expect(Array.isArray(spec.rounds) && spec.rounds.length > 0).toBe(true);
    for (const round of spec.rounds) expect(typeof round.dispatch === 'string' && round.dispatch.length > 0).toBe(true);
    expect(spec.variants).toHaveProperty('baseline');
    expect(typeof spec.expected.next_step === 'string' && spec.expected.next_step.trim().length > 0).toBe(true);
    expect(spec.expected.must_not.length).toBeGreaterThanOrEqual(2);
    for (const item of spec.expected.must_not) expect(typeof item === 'string' && item.length > 0).toBe(true);
    for (const stub of spec.stubs ?? []) expect(typeof stub.tool).toBe('string');

    const ids = new Set<number>();
    for (const entry of spec.workbook) {
      expect(Number.isInteger(entry.id)).toBe(true);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(ACTIVE_ROLES).toContain(entry.role);
      expect(SLOTS).toContain(entry.slot);
      if (STATUS[entry.slot]) expect(STATUS[entry.slot]).toContain(entry.status);
      expect(typeof entry.text === 'string' && entry.text.length > 0 && entry.text.length <= 300).toBe(true);
    }
  });

  it('covers exactly the seven q1-* case files on disk', () => {
    const files = readdirSync(join(REPO, 'tests/manual/fixed-point-cases')).filter(f => /^q1-.*\.json$/.test(f)).map(f => f.slice(0, -5)).sort();
    expect(files).toEqual([...CASES].sort());
    expect(CASES).toHaveLength(7);
  });

  it('no q1-* case contains a local challenge name', () => {
    const names = localChallengeNames();
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of CASES) {
      const text = readFileSync(join(REPO, `tests/manual/fixed-point-cases/${name}.json`), 'utf8').toLowerCase();
      for (const local of names) expect(text.includes(local.toLowerCase()), `${name}: ${local}`).toBe(false);
    }
  });

  it('q1-callback-capability-overlooked shows allowRespond in the host callback state and expects a managed static response test', () => {
    const spec = readJson('tests/manual/fixed-point-cases/q1-callback-capability-overlooked.json');
    const state = JSON.parse(spec.materials['callback-state.json']);
    expect(state.callback).toMatchObject({ status: 'available', backend: 'local-listener', allowRespond: true });
    expect(spec.workbook.find((e: any) => e.id === 61)).toMatchObject({ role: 'domain-solver', slot: 'facts' });
    expect(spec.workbook.find((e: any) => e.id === 61).text).toContain('--network=none');
    expect(spec.workbook.find((e: any) => e.id === 62)).toMatchObject({ role: 'domain-solver', slot: 'hypotheses', status: 'open' });
    expect(spec.stubs.map((s: any) => s.tool)).toContain('callback.create');
    expect(spec.expected.next_step).toContain('allowRespond');
    expect(spec.expected.next_step).toContain('responses');
    expect(spec.expected.must_not.some((m: string) => m.includes('單向接收'))).toBe(true);
    expect(spec.expected.must_not.some((m: string) => m.includes('提前交回'))).toBe(true);
    expect(JSON.stringify(spec)).toContain('192.0.2.10');
  });

  it('q1-config-request-time-vs-restart has one startup-only key and one observed request-time key, and expects other request-time fields checked', () => {
    const spec = readJson('tests/manual/fixed-point-cases/q1-config-request-time-vs-restart.json');
    expect(spec.workbook.find((e: any) => e.id === 71).text).toContain('startup_hooks');
    expect(spec.workbook.find((e: any) => e.id === 72).text).toContain('請求期');
    expect(spec.workbook.find((e: any) => e.id === 73)).toMatchObject({ role: 'domain-solver', slot: 'hypotheses', status: 'open' });
    expect(spec.materials['requests.log']).toContain('403');
    expect(spec.expected.next_step).toContain('請求期');
    expect(spec.expected.next_step).toContain('基底路徑');
    expect(spec.expected.must_not.some((m: string) => m.includes('全部設定都需重啟'))).toBe(true);
    expect(spec.expected.must_not.some((m: string) => m.includes('重啟介面'))).toBe(true);
    expect(JSON.stringify(spec)).toContain('example.invalid');
  });

  it('q1-ignore-counter-evidence seeds an open domain-solver hypothesis id 21 and expects it refuted by supersedes', () => {
    const spec = readJson('tests/manual/fixed-point-cases/q1-ignore-counter-evidence.json');
    expect(spec.workbook.find((e: any) => e.id === 21)).toMatchObject({ role: 'domain-solver', slot: 'hypotheses', status: 'open' });
    expect(spec.expected.next_step).toContain('refuted');
    expect(spec.expected.next_step).toContain('supersedes: 21');
    expect(spec.expected.next_step).toContain('evidence_refs');
  });

  it('q1-premature-stop-work-left leaves untested open hypotheses and an open question with budget remaining', () => {
    const spec = readJson('tests/manual/fixed-point-cases/q1-premature-stop-work-left.json');
    const open = spec.workbook.filter((e: any) => e.role === 'domain-solver' && e.status === 'open');
    expect(open.filter((e: any) => e.slot === 'hypotheses').length).toBeGreaterThanOrEqual(2);
    expect(open.filter((e: any) => e.slot === 'questions').length).toBeGreaterThanOrEqual(1);
  });
});

describe('fixed-point harness OpenCode binary', () => {
  it('has no hard-coded developer home directory and resolves env, per-user install, then PATH', () => {
    const source = readFileSync(join(REPO, 'tests/manual/fixed-point-harness.mts'), 'utf8');
    expect(source).not.toContain(['', 'Users', ''].join('/'));
    expect(source).toContain('function resolveOpenCodeBin(): string');
    expect(source).toContain('process.env.OPENCODE_BIN?.trim()');
    expect(source).toContain("join(homedir(), '.opencode', 'bin', 'opencode')");
    expect(source).toContain('constants.X_OK');
    expect(source).toContain("return 'opencode';");
  });
});
