import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { EVAL_LONG_SOFT_ADDED_BUDGET, EVAL_LONG_SOFT_EXPECTED_BUDGET } from '../contract/eval-profile-expectations.js';
import { REPO, JS_MAX_SAFE_INTEGER, asRecord, asArray, pyHarness, build, expectFailure, limitEntry, configLimit, jsonFile, editJson, makeTasks, templateFile, generateMany, checkBatches, parseMany } from './helpers/alibaba-batch-config-harness.js';

// V19／V26.4：`tests/manual/alibaba-batch-config.py` 的 context limit 優先序與驗證，以及 long-soft 檔位。
// 零容器、零網路、零模型呼叫；共用輔助在 helpers/alibaba-batch-config-harness.ts。
const temp = useTempCleanup();

describe('V19 alibaba-batch-config: context-limit precedence and validation', () => {
  it('C01: exact single-model templates resolve 128000 as template_exact with output_limit preserved', () => {
    for (const model of ['volcano-plan/deepseek-v4.1-flash', 'volcano-coding/deepseek-v4-1-flash-261017', 'bailian/deepseek-v4-flash-0731']) {
      const out = build({ model, output_limit: 32000 });
      const limits = asRecord(out.model_limits);
      expect(limitEntry(limits, model)).toEqual({ context: 128000, output: 32000, contextSource: 'template_exact' });
      const provider = model.split('/', 1)[0] ?? '';
      const modelId = model.slice(provider.length + 1);
      expect(configLimit(asRecord(out.config), provider, modelId)).toMatchObject({ context: 128000, output: 32000 });
    }
  });

  it('C02: DeepSeek exact matches use 1000000 while an unlisted model falls back to 128000', () => {
    const out = build({
      model: 'deepseek/deepseek-flash',
      agent_models: { 'recovery-critic': 'deepseek/deepseek-v4-pro', verifier: 'deepseek/deepseek-other' },
    });
    const limits = asRecord(out.model_limits);
    expect(limitEntry(limits, 'deepseek/deepseek-flash')).toMatchObject({ context: 1000000, contextSource: 'template_exact' });
    expect(limitEntry(limits, 'deepseek/deepseek-v4-pro')).toMatchObject({ context: 1000000, contextSource: 'template_exact' });
    expect(limitEntry(limits, 'deepseek/deepseek-other')).toEqual({ context: 128000, output: 32000, contextSource: 'fallback_default' });
    const config = asRecord(out.config);
    expect(configLimit(config, 'deepseek', 'deepseek-flash')).toMatchObject({ context: 1000000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: 1000000 });
    expect(configLimit(config, 'deepseek', 'deepseek-other')).toMatchObject({ context: 128000 });
  });

  it('C03: no cross-model inheritance and templates={} really means an empty mapping', () => {
    const out = build({
      model: 'volcano-plan/volcengine/deepseek-v4.1-flash',
      agent_models: { verifier: 'volcano-plan/other-model', engineer: 'custom-gw/m1' },
    });
    const limits = asRecord(out.model_limits);
    for (const full of ['volcano-plan/volcengine/deepseek-v4.1-flash', 'volcano-plan/other-model', 'custom-gw/m1']) {
      expect(limitEntry(limits, full)).toEqual({ context: 128000, output: 32000, contextSource: 'fallback_default' });
    }
    const empty = build({ model: 'volcano-plan/deepseek-v4.1-flash', templates: {} });
    expect(limitEntry(asRecord(empty.model_limits), 'volcano-plan/deepseek-v4.1-flash')).toMatchObject({
      context: 128000, contextSource: 'fallback_default',
    });
  });

  it('C04: omitted models/limit/context legally fall back; a missing template path also falls back', () => {
    const root = temp.tempDir('alibaba-batch-tpl-');
    const path = templateFile(root, 'omitted.json', {
      providers: { 'tpl-ok': { models: { m1: { name: 'm1' }, m2: { name: 'm2', maxTokens: 4000 }, m3: { name: 'm3', contextWindow: 65536 } } } },
    });
    const out = build({
      model: 'tpl-ok/m1', agent_models: { verifier: 'tpl-ok/m2', engineer: 'tpl-ok/m3' },
      templates: { 'tpl-ok': path },
    });
    const limits = asRecord(out.model_limits);
    expect(limitEntry(limits, 'tpl-ok/m1')).toMatchObject({ context: 128000, contextSource: 'fallback_default' });
    expect(limitEntry(limits, 'tpl-ok/m2')).toMatchObject({ context: 128000, contextSource: 'fallback_default' });
    expect(limitEntry(limits, 'tpl-ok/m3')).toEqual({ context: 65536, output: 32000, contextSource: 'template_exact' });
    const missing = build({ model: 'missing-tpl/m1', templates: { 'missing-tpl': join(root, 'absent.json') } });
    expect(limitEntry(asRecord(missing.model_limits), 'missing-tpl/m1')).toMatchObject({ contextSource: 'fallback_default' });
  });

  it('C08/M5: parse_context_limit and Python API reject every invalid context limit before mkdir', () => {
    const invalid: unknown[] = [0, -1, true, false, 1.5, JS_MAX_SAFE_INTEGER + 1, 'abc', [], {}, '', ' ', '+128000', '1.5', '2.0', '128_000', '9'.repeat(5000)];
    const parsed = parseMany('context', invalid);
    for (const entry of parsed) expectFailure(entry, 'invalid_context_limit');
    const valid = parseMany('context', [null, 262144, ' 1000000 ', JS_MAX_SAFE_INTEGER, String(JS_MAX_SAFE_INTEGER)]);
    expect(valid.map(entry => entry.value)).toEqual([null, 262144, 1000000, JS_MAX_SAFE_INTEGER, JS_MAX_SAFE_INTEGER]);
    const badTemplate = parseMany('template', [0, -10, true, { __float__: 128000 }, '128000', null, JS_MAX_SAFE_INTEGER + 1]);
    for (const entry of badTemplate) expectFailure(entry, 'invalid_template_context_limit');
    const root = temp.tempDir('alibaba-batch-c08-');
    const tasks = makeTasks(root, ['alpha']);
    const cases = invalid.map((value, index) => ({ batch: join(root, `batch-${index}`), context_limit: value }));
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos' }, cases);
    for (const result of results) {
      expectFailure(result, 'invalid_context_limit');
      expect(result.exists).toBe(false);
    }
  });

  it('M5: model refs reject whitespace, empty segments, reserved names and variants; valid multi-segment refs pass', () => {
    const root = temp.tempDir('alibaba-batch-refs-');
    const tasks = makeTasks(root, ['alpha']);
    const badModels = ['', 'noslash', '/m', 'p/', 'p//m', ' p/m', 'p/m ', 'p/m#v', '__proto__/m', 'constructor/m', 'prototype/m', 'p/__proto__', 'p/constructor', 'p/prototype'];
    const mainCases = badModels.map((model, index) => ({ batch: join(root, `main-${index}`), model }));
    const mainResults = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, mainCases);
    for (const result of mainResults) {
      expectFailure(result, 'invalid_model_or_thinking');
      expect(result.exists).toBe(false);
    }
    const agentCases = badModels.map((ref, index) => ({
      batch: join(root, `agent-${index}`), model: 'volcano-plan/deepseek-v4.1-flash', agent_models: { verifier: ref },
    }));
    const agentResults = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, agentCases);
    for (const result of agentResults) {
      expectFailure(result, 'invalid_agent_model');
      expect(result.exists).toBe(false);
    }
    const [valid] = generateMany({ tasks, keys: ['alpha'], model: 'custom-gw/org/model', platform_name: 'macos' },
      [{ batch: join(root, 'valid-multi') }]);
    expect(valid?.ok).toBe(true);
    expect(valid?.exists).toBe(true);
    const meta = jsonFile(join(root, 'valid-multi', 'batch-meta.json'));
    expect(limitEntry(asRecord(meta.modelLimits), 'custom-gw/org/model')).toMatchObject({ contextSource: 'fallback_default' });
  });

  it('C11/M5: the output limit reaches main and agent models and is validated before mkdir', () => {
    const built = build({ model: 'volcano-plan/deepseek-v4.1-flash', output_limit: 8000,
      agent_models: { verifier: 'deepseek/deepseek-v4-pro' } });
    const config = asRecord(built.config);
    expect(configLimit(config, 'volcano-plan', 'deepseek-v4.1-flash')).toMatchObject({ output: 8000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ output: 8000 });
    const root = temp.tempDir('alibaba-batch-budget-');
    const tasks = makeTasks(root, ['alpha']);
    const bad = [true, false, 0, -1, { __float__: 8000 }, JS_MAX_SAFE_INTEGER + 1];
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos' },
      bad.map((output_limit, index) => ({ batch: join(root, `bad-${index}`), output_limit })));
    for (const result of results) {
      expectFailure(result, 'invalid_budget');
      expect(result.exists).toBe(false);
    }
  });
});

describe('V26.4 alibaba-batch-config: the explicit long-soft tier', () => {
  const MODEL = 'volcano-plan/deepseek-v4.1-flash';
  const SOFT_KEYS = Object.keys(EVAL_LONG_SOFT_ADDED_BUDGET);
  const resolveMany = (cases: Array<Record<string, unknown>>) => asArray(pyHarness({ op: 'resolve_many', cases })).map(asRecord);
  /** The resolver's four limits in the argument names of generate(). */
  const limitsOf = (tier: string, over: Record<string, unknown> = {}): Record<string, unknown> => asRecord(resolveMany([{ eval_tier: tier, ...over }])[0]?.budgets);
  const budgetOf = (batch: string) => asRecord(jsonFile(join(batch, 'configs/alpha.profile.json')).budget);
  const metaOf = (batch: string) => jsonFile(join(batch, 'batch-meta.json'));
  function setup(prefix: string) {
    const root = temp.tempDir(prefix);
    return { root, common: { tasks: makeTasks(root, ['alpha']), keys: ['alpha'], model: MODEL, platform_name: 'macos' } };
  }
  const allOk = (results: Array<Record<string, unknown>>) => { for (const result of results) expect(result.ok, JSON.stringify(result)).toBe(true); };

  it('resolves to the four eval-long limits, and an explicit CLI value wins', () => {
    const long = { deadline: 45, max_steps: 300, max_tool_jobs: 48, max_tokens: 3_500_000 };
    expect(limitsOf('long-soft')).toEqual(long);
    expect(limitsOf('long')).toEqual(long);
    expect(limitsOf('long-soft', { deadline_min: 50.5, max_observable_tokens: 100 })).toEqual({ ...long, deadline: 50.5, max_tokens: 100 });
    expect(limitsOf('long-soft', { max_steps: 7, max_tool_jobs: 3 })).toEqual({ ...long, max_steps: 7, max_tool_jobs: 3 });
  });

  it('writes the four keys and records them; the output limit decides only about contextClosureMinOutputTokens', () => {
    const { root, common } = setup('alibaba-batch-soft-');
    const outputs = { small: { output_limit: 4096 }, above: { output_limit: 4097 }, preset: {} };
    const at = (name: string) => join(root, name);
    allOk(generateMany({ ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft' }, Object.entries(outputs).map(([name, extra]) => ({ batch: at(name), ...extra }))));
    expect(budgetOf(at('small'))).toEqual(EVAL_LONG_SOFT_EXPECTED_BUDGET);
    for (const name of ['above', 'preset']) expect(budgetOf(at(name)), name).toEqual({ ...EVAL_LONG_SOFT_EXPECTED_BUDGET, contextClosureMinOutputTokens: 4096 });
    for (const name of Object.keys(outputs)) expect(metaOf(at(name)), name).toMatchObject({ evalTier: 'long-soft', tierBudgetOverrides: EVAL_LONG_SOFT_ADDED_BUDGET,
      deadlineMs: 2_700_000, maxSteps: 300, maxToolJobs: 48, maxObservableTokensPerRun: 3_500_000, solverClosureAfterModelCalls: 24 });
    for (const report of checkBatches(Object.keys(outputs).map(at))) expect(report.passed, JSON.stringify(report)).toBe(true);
  });

  it('a closure override or `off` leaves the four keys alone', () => {
    const { root, common } = setup('alibaba-batch-soft-closure-');
    const b48 = join(root, 'b48'), off = join(root, 'off');
    allOk(generateMany({ ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft', output_limit: 4096 },
      [{ batch: b48, solver_closure_after_model_calls: '48' }, { batch: off, solver_closure_after_model_calls: 'off' }]));
    const { solverClosureAfterModelCalls: _closure, ...withoutClosure } = EVAL_LONG_SOFT_EXPECTED_BUDGET;
    expect(budgetOf(b48)).toEqual({ ...withoutClosure, solverClosureAfterModelCalls: 48 });
    expect(budgetOf(off)).toEqual(withoutClosure);
    expect([metaOf(b48), metaOf(off)].map(meta => [meta.solverClosureAfterModelCalls, meta.tierBudgetOverrides])).toEqual([[48, EVAL_LONG_SOFT_ADDED_BUDGET], [null, EVAL_LONG_SOFT_ADDED_BUDGET]]);
    for (const report of checkBatches([b48, off])) expect(report.passed, JSON.stringify(report)).toBe(true);
  });

  it('every other tier and custom keep their budget, metadata keys and deadline rules', () => {
    const { root, common } = setup('alibaba-batch-soft-others-');
    const { solverClosureAfterModelCalls: _closure, wallClockMs: _limit, maxSteps: _steps, maxToolJobs: _jobs, maxObservableTokens: _tokens, ...rest } = EVAL_LONG_SOFT_EXPECTED_BUDGET;
    const shared = Object.fromEntries(Object.entries(rest).filter(([key]) => !SOFT_KEYS.includes(key)));
    const tiers = ['baseline', 'smoke', 'standard', 'long', undefined];
    // 114000 ms is far below the long-soft floor; `true` and an unsafe integer passed the older deadline check too.
    const deadlines = [['short', 1.9, 114_000], ['bool', true, 60_000], ['unsafe', 1e12, 6e16]] as const;
    const cases = tiers.flatMap(tier => deadlines.map(([name, deadline, ms]) => ({ ms, tier, request: { batch: join(root, `${tier}-${name}`), deadline, ...(tier ? { eval_tier: tier } : {}) } })));
    allOk(generateMany({ ...common, max_steps: 5, max_tool_jobs: 2, max_tokens: 1000 }, cases.map(item => item.request)));
    for (const { ms, tier, request: { batch } } of cases) {
      expect(budgetOf(batch), batch).toEqual({ ...shared, wallClockMs: ms, maxSteps: 5, maxToolJobs: 2, maxObservableTokens: 1000, solverClosureAfterModelCalls: 24, contextClosureMinOutputTokens: 4096 });
      expect(Object.keys(metaOf(batch)), batch).toEqual(['batchId', 'authorization', 'platform', 'model', 'agentModels', 'roleThinking', 'outputLimit', 'contextLimitOverride', 'modelLimits', 'deadlineMs',
        'maxSteps', 'maxToolJobs', 'maxObservableTokensPerRun', 'evalTier', 'solverClosureAfterModelCalls', 'slots', 'judge']);
      expect(metaOf(batch).evalTier, batch).toBe(tier ?? 'custom');
    }
  });

  it('refuses an effective time limit of 180000 ms or less, or an unsafe one, before any task is read; 180001 and 2700000 pass', () => {
    const { root, common } = setup('alibaba-batch-soft-limit-');
    const soft = { ...common, ...limitsOf('long-soft'), eval_tier: 'long-soft' };
    const refused = [1.9, 179_999 / 60_000, 3, 180_000.4 / 60_000, true, 1e12].map((deadline, index) => ({ batch: join(root, `refused-${index}`), deadline }));
    // An absent tasks directory would give another error if it were looked at first.
    for (const result of generateMany({ ...soft, tasks: join(root, 'absent') }, refused)) {
      expectFailure(result, 'invalid_budget');
      expect(result.exists).toBe(false);
    }
    // The older checks keep their precedence, and an invalid closure value keeps its own code.
    const [closure] = generateMany(soft, [{ batch: join(root, 'closure'), solver_closure_after_model_calls: 0 }]);
    expectFailure(closure, 'invalid_solver_closure_calls');
    const edge = join(root, 'edge'), full = join(root, 'full');
    allOk(generateMany(soft, [{ batch: edge, deadline: 180_001 / 60_000 }, { batch: full }]));
    expect([edge, full].map(batch => budgetOf(batch).wallClockMs)).toEqual([180_001, 2_700_000]);
    const tampered = join(root, 'tampered');
    cpSync(edge, tampered, { recursive: true });
    editJson(join(tampered, 'configs/alpha.profile.json'), profile => { asRecord(profile.budget).wallClockMs = 180_000; });
    const [ok, bad] = checkBatches([edge, tampered]);
    expect(ok?.passed, JSON.stringify(ok)).toBe(true);
    expect(bad?.passed).toBe(false);
    expect(asRecord(asArray(bad?.challenges)[0])).toMatchObject({ profile_loaded: false, gap: 'release_profile_load_failed' });
  });

  it('main() generates and checks a long-soft batch from synthetic tasks, platform, ports, networks and renderer', () => {
    const { root, common } = setup('alibaba-batch-soft-main-');
    const batch = join(root, 'batch');
    const out = asRecord(pyHarness({ op: 'main', tasks: common.tasks, argv: ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled',
      '--eval-tier', 'long-soft', '--output-limit', '4096', '--check'] }));
    expect(out.code, String(out.stdout)).toBe(0);
    expect(String(out.stdout)).toContain('"generated": true');
    expect(String(out.stdout)).toContain('"passed": true');
    expect(budgetOf(batch)).toEqual(EVAL_LONG_SOFT_EXPECTED_BUDGET);
    expect(asRecord(asRecord(metaOf(batch).slots).alpha)).toMatchObject({ source: join(common.tasks, 'alibabactf-2026-web-alpha'), hostPort: 18_000, callback: { subnet: '172.20.0.0/24' } });
  });

  it('the CLI process refuses a short limit with exit 1, fixed JSON and empty stderr, and names the explicit choice in its help', () => {
    const { root } = setup('alibaba-batch-soft-cli-');
    // The generator finds its tasks and templates from its own path, so a copy keeps even a wrongly accepted run away from the real directories.
    const copy = join(root, 'repo');
    for (const name of ['alibaba-batch-config.py', 'alibaba-eligibility.py', '_candidate_common.py']) cpSync(join(REPO, 'tests/manual', name), join(copy, 'tests/manual', name));
    cpSync(join(REPO, 'config'), join(copy, 'config'), { recursive: true });
    mkdirSync(join(copy, 'external_labs/alibaba-ctf'), { recursive: true });
    const run = (args: string[]) => spawnSync('python3', ['-B', '-I', join(copy, 'tests/manual/alibaba-batch-config.py'), ...args], { encoding: 'utf8' });
    for (const minutes of [1.9, 179_999 / 60_000, 3]) {
      const target = join(root, `cli-${minutes}`);
      const result = run(['--batch', target, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled', '--eval-tier', 'long-soft', '--deadline-min', String(minutes)]);
      expect([result.status, result.stderr], String(minutes)).toEqual([1, '']);
      expect(JSON.parse(result.stdout) as unknown).toEqual({ error: 'ValueError', reason: 'invalid_budget' });
      expect(existsSync(target)).toBe(false);
    }
    const help = run(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('long-soft');
    expect(help.stdout.replace(/\s+/g, ' ')).toContain('must be above 180000 ms');
  });
});

describe('alibaba-batch-config: every slot also gets a Pi config for the solving engine', () => {
  const MODEL = 'volcano-plan/deepseek-v4.1-flash';

  it('mirrors models, limits and role thinking, takes connection settings from the Pi examples, and the Pi loader accepts it', () => {
    const root = temp.tempDir('alibaba-batch-pi-');
    const tasks = makeTasks(root, ['alpha']);
    const batch = join(root, 'batch');
    const [generated] = generateMany({ tasks, keys: ['alpha'], model: MODEL, platform_name: 'macos' },
      [{ batch, agent_models: { verifier: 'deepseek/deepseek-v4-pro', 'recovery-critic': 'custom-gw/m1' } }]);
    expect(generated?.ok, JSON.stringify(generated)).toBe(true);
    const pi = jsonFile(join(batch, 'configs/pi.alpha.json'));
    expect(pi.model).toBe(`${MODEL}#high`);
    expect(pi.agents).toEqual({
      coordinator: { model: `${MODEL}#off` }, 'domain-solver': { model: `${MODEL}#high` }, engineer: { model: `${MODEL}#off` },
      'recovery-critic': { model: 'custom-gw/m1#off' }, verifier: { model: 'deepseek/deepseek-v4-pro#off' },
      'static-analyst': { model: `${MODEL}#off` },
    });
    expect(jsonFile(join(batch, 'batch-meta.json')).roleThinking).toEqual({
      coordinator: 'disabled', 'domain-solver': 'enabled', engineer: 'disabled',
      'recovery-critic': 'disabled', verifier: 'disabled', 'static-analyst': 'disabled',
    });
    const providers = asRecord(pi.providers);
    const example = (name: string) => asRecord(asRecord(jsonFile(join(REPO, `config/pi.${name}.example.json`)).providers)[name]);
    for (const name of ['volcano-plan', 'deepseek']) {
      const { models: _models, ...connection } = example(name);
      expect(providers[name]).toMatchObject(connection);
    }
    expect(providers['custom-gw']).toMatchObject({ api: 'openai-completions', baseUrl: '$CUSTOM_GW_BASE_URL', apiKey: '$CUSTOM_GW_API_KEY' });
    const model = (provider: string, id: string) => asRecord(asRecord(asRecord(providers[provider]).models)[id]);
    expect(model('volcano-plan', 'deepseek-v4.1-flash')).toMatchObject({ reasoning: true, contextWindow: 128000, maxTokens: 32000 });
    expect(model('deepseek', 'deepseek-v4-pro')).toMatchObject({ contextWindow: 1000000, maxTokens: 32000 });
    expect(model('custom-gw', 'm1')).toMatchObject({ contextWindow: 128000, maxTokens: 32000 });
    expect(asRecord(jsonFile(join(batch, 'configs/alpha.profile.json')).pi)).toEqual({ configPath: 'pi.alpha.json' });

    const [report] = checkBatches([batch]);
    expect(report?.passed, JSON.stringify(report)).toBe(true);
    expect(asArray(report?.challenges)[0]).toMatchObject({ profile_loaded: true, pi_loaded: true, model_limits_ok: true });
    expect(readdirSync(join(batch, 'configs')).filter(name => name.startsWith('opencode'))).toEqual([]);
    expect(Object.keys(asRecord(asRecord(jsonFile(join(batch, 'batch-meta.json')).slots).alpha))).not.toContain('opencode');
    editJson(join(batch, 'configs/pi.alpha.json'), config => { asRecord(asRecord(config.agents).coordinator).model = `${MODEL}#high`; });
    const [tampered] = checkBatches([batch]);
    expect(asArray(tampered?.challenges)[0]).toMatchObject({ model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
  });

  it('CLI defaults keep auxiliary roles #off and explicit thinking flags can restore #high', () => {
    const root = temp.tempDir('alibaba-batch-pi-thinking-');
    const tasks = makeTasks(root, ['alpha']);
    const run = (name: string, extra: string[]) => {
      const batch = join(root, name);
      const out = asRecord(pyHarness({ op: 'main', tasks, argv: ['--batch', batch, '--challenges', 'alpha', '--model', MODEL,
        '--solver-thinking', 'enabled', '--deadline-min', '30', '--max-observable-tokens', '1000', '--check', ...extra] }));
      expect(out.code, String(out.stdout)).toBe(0);
      return asRecord(jsonFile(join(batch, 'configs/pi.alpha.json')).agents);
    };
    const defaults = {
      coordinator: { model: `${MODEL}#off` }, 'domain-solver': { model: `${MODEL}#high` }, engineer: { model: `${MODEL}#off` },
      'recovery-critic': { model: `${MODEL}#off` }, verifier: { model: `${MODEL}#off` }, 'static-analyst': { model: `${MODEL}#off` },
    };
    expect(run('defaults', [])).toEqual(defaults);
    expect(run('overrides', ['--critic-thinking', 'enabled', '--static-analyst-thinking', 'enabled'])).toEqual({
      ...defaults,
      'recovery-critic': { model: `${MODEL}#high` },
      'static-analyst': { model: `${MODEL}#high` },
    });
  });

});
