import { describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { translatePiConfig } from '../../packages/pi-bridge/src/pi-config.js';
import { useTempCleanup } from '../contract/helpers/temp-cleanup.js';
import { JS_MAX_SAFE_INTEGER, PI_ENV, asRecord, asArray, expectFailure, configLimit, jsonFile, editJson, makeTasks, templateFile, generateMany, checkBatches, cli } from './helpers/alibaba-batch-config-harness.js';

// V19：`tests/manual/alibaba-batch-config.py` 的模板失敗即關閉與整合。
// 零容器、零網路、零模型呼叫；共用輔助在 helpers/alibaba-batch-config-harness.ts。
const temp = useTempCleanup();

describe('V19 alibaba-batch-config: template fail-closed and integration', () => {
  it('C09/M5: every malformed template fails closed with or without a legal override and leaves no directory', () => {
    const root = temp.tempDir('alibaba-batch-c09-');
    const templates = join(root, 'templates');
    mkdirSync(templates, { recursive: true });
    const tasks = makeTasks(root, ['alpha']);
    const entry = (value: unknown) => ({ providers: { 'tpl-bad': { models: { m1: value } } } });
    const badTemplates: Array<[string, unknown]> = [
      ['ctx-0', entry({ contextWindow: 0 })],
      ['ctx-neg', entry({ contextWindow: -10 })],
      ['ctx-bool', entry({ contextWindow: true })],
      ['ctx-float', '{"providers":{"tpl-bad":{"models":{"m1":{"contextWindow":128000.0}}}}}'],
      ['ctx-str', entry({ contextWindow: '128000' })],
      ['ctx-null', entry({ contextWindow: null })],
      ['ctx-unsafe', entry({ contextWindow: JS_MAX_SAFE_INTEGER + 1 })],
      ['max-0', entry({ maxTokens: 0 })],
      ['max-float', '{"providers":{"tpl-bad":{"models":{"m1":{"maxTokens":8000.0}}}}}'],
      ['max-str', entry({ maxTokens: '8000' })],
      ['entry-nondict', entry('bad')],
      ['other-entry-nondict', { providers: { 'tpl-bad': { models: { m1: {}, m9: 'bad' } } } }],
      ['models-nondict', { providers: { 'tpl-bad': { models: [] } } }],
      ['root-list', []],
      ['container-nondict', { providers: [] }],
      ['provider-nondict', { providers: { 'tpl-bad': 'bad' } }],
      ['provider-missing', { providers: { other: {} } }],
      ['providers-missing', { provider: { 'tpl-bad': {} } }],
      ['broken-json', '{not json'],
      ['invalid-utf8', Buffer.from([0x7b, 0xff, 0xfe, 0x7d])],
    ];
    const cases: Array<Record<string, unknown>> = [];
    for (const [name, payload] of badTemplates) {
      const path = templateFile(templates, `${name}.json`, payload);
      for (const override of [null, 262144]) {
        cases.push({
          batch: join(root, `${name}-${override === null ? 'none' : 'override'}`),
          model: 'tpl-bad/m1', templates: { 'tpl-bad': path }, context_limit: override,
        });
      }
    }
    const results = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, cases);
    for (const result of results) {
      expectFailure(result, 'invalid_template_context_limit');
      expect(result.exists).toBe(false);
    }
    // Every requested model of the provider is validated, not only the main one, also when an override replaces the value.
    for (const [name, second, override] of [
      ['second-bool', 'true', null],
      ['second-str-override', '"1"', 262144],
      ['second-float-override', '1.0', 300],
    ] as const) {
      const raw = `{"providers":{"tpl-bad":{"models":{"main":{"contextWindow":65536},"second":{"contextWindow":${second}}}}}}`;
      const path = templateFile(templates, `${name}.json`, raw);
      const [bad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, [{
        batch: join(root, `agent-${name}`), model: 'tpl-bad/main', agent_models: { verifier: 'tpl-bad/second' },
        templates: { 'tpl-bad': path }, context_limit: override,
      }]);
      expectFailure(bad, 'invalid_template_context_limit');
      expect(bad?.exists).toBe(false);
    }
    const valid = templateFile(templates, 'valid-two.json', {
      providers: { 'tpl-bad': { models: { main: { contextWindow: 65536 }, second: { contextWindow: 65536, maxTokens: 100 } } } },
    });
    const [validOk] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' }, [{
      batch: join(root, 'valid-two'), model: 'tpl-bad/main', agent_models: { verifier: 'tpl-bad/second' }, templates: { 'tpl-bad': valid },
    }]);
    expect(validOk?.ok, JSON.stringify(validOk)).toBe(true);
    const nanTemplate = templateFile(templates, 'nan.json', '{"providers":{"tpl-bad":{"models":{"m1":{"contextWindow":NaN}}}}}');
    const [nanBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'nan-template'), model: 'tpl-bad/m1', templates: { 'tpl-bad': nanTemplate } }]);
    expectFailure(nanBad, 'invalid_template_context_limit');
    expect(nanBad?.exists).toBe(false);
    const nanOtherTemplate = templateFile(templates, 'nan-other.json', '{"providers":{"tpl-bad":{"models":{"m1":{}}}},"extra":NaN}');
    const [nanOtherBad] = generateMany({ tasks, keys: ['alpha'], platform_name: 'macos' },
      [{ batch: join(root, 'nan-other-template'), model: 'tpl-bad/m1', templates: { 'tpl-bad': nanOtherTemplate } }]);
    expectFailure(nanOtherBad, 'invalid_template_context_limit');
    expect(nanOtherBad?.exists).toBe(false);
  });

  it('C05: heterogeneous main and agent models get exact limits and check_batch plus the loader agree', () => {
    const root = temp.tempDir('alibaba-batch-c05-');
    const tasks = makeTasks(root, ['alpha']);
    const batch = join(root, 'batch');
    const [result] = generateMany({
      tasks, keys: ['alpha'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'linux',
    }, [{ batch, agent_models: {
      'recovery-critic': 'deepseek/deepseek-v4-pro', verifier: 'volcano-coding/deepseek-v4-1-flash-261017',
    } }]);
    expect(result?.ok, JSON.stringify(result)).toBe(true);
    expect(result?.exists).toBe(true);
    const meta = jsonFile(join(batch, 'batch-meta.json'));
    expect(meta.contextLimitOverride).toBeNull();
    expect(meta.modelLimits).toEqual({
      'volcano-plan/volcengine/deepseek-v4.1-flash': { context: 128000, output: 32000, contextSource: 'fallback_default' },
      'deepseek/deepseek-v4-pro': { context: 1000000, output: 32000, contextSource: 'template_exact' },
      'volcano-coding/deepseek-v4-1-flash-261017': { context: 128000, output: 32000, contextSource: 'template_exact' },
    });
    const config = jsonFile(join(batch, 'configs/pi.alpha.json'));
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: 1000000, output: 32000 });
    expect(() => translatePiConfig(config, PI_ENV)).not.toThrow();
    const [report] = checkBatches([batch]);
    expect(report?.passed).toBe(true);
    const rows = asArray(report?.challenges).map(asRecord);
    const alpha = rows.find(row => row.challenge === 'alpha');
    expect(alpha).toMatchObject({ model_limits_ok: true, profile_loaded: true, pi_loaded: true });
  });

  it('C06: explicit override applies to every generated model, including both safe boundaries', () => {
    const root = temp.tempDir('alibaba-batch-c06-');
    const tasks = makeTasks(root, ['alpha']);
    const cases = [
      { batch: join(root, 'single'), context_limit: '262144' },
      { batch: join(root, 'hetero'), context_limit: 262144, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } },
      { batch: join(root, 'min'), context_limit: 1 },
      { batch: join(root, 'max'), context_limit: String(JS_MAX_SAFE_INTEGER) },
    ];
    const results = generateMany({ tasks, keys: ['alpha'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'macos' }, cases);
    for (const result of results) {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.exists).toBe(true);
    }
    for (const [index, expected] of [[0, 262144], [1, 262144], [2, 1], [3, JS_MAX_SAFE_INTEGER]] as const) {
      const batch = join(root, ['single', 'hetero', 'min', 'max'][index] ?? '');
      const meta = jsonFile(join(batch, 'batch-meta.json'));
      expect(meta.contextLimitOverride).toBe(expected);
      const limits = asRecord(meta.modelLimits);
      for (const entry of Object.values(limits)) {
        expect(asRecord(entry)).toMatchObject({ context: expected, output: 32000, contextSource: 'cli_override' });
      }
      const config = jsonFile(join(batch, 'configs/pi.alpha.json'));
      expect(() => translatePiConfig(config, PI_ENV)).not.toThrow();
      const provider = 'volcano-plan';
      expect(configLimit(config, provider, 'volcengine/deepseek-v4.1-flash')).toMatchObject({ context: expected, output: 32000 });
      if (index === 1) expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ context: expected, output: 32000 });
    }
  });

  it('C07/M5: CLI invalid context limits exit 1 with fixed JSON; argparse syntax errors exit 2 with empty stdout', () => {
    const root = temp.tempDir('alibaba-batch-c07-');
    const base = (target: string) => ['--batch', target, '--challenges', 'alpha', '--model', 'volcano-plan/deepseek-v4.1-flash',
      '--deadline-min', '30', '--max-observable-tokens', '1000', '--solver-thinking', 'enabled'];
    const invalidArgs: string[][] = [
      ['--context-limit', 'abc'], ['--context-limit', '0'], ['--context-limit', '-1'], ['--context-limit=-5'],
      ['--context-limit', '1.5'], ['--context-limit', '2.0'], ['--context-limit', ''], ['--context-limit', 'true'],
      ['--context-limit', '+128000'], ['--context-limit', '128_000'], ['--context-limit', '9007199254740992'],
      ['--context-limit', '   '], ['--context-limit', '1'.repeat(5000)], ['--context-limit=-abc'],
    ];
    for (const [index, extra] of invalidArgs.entries()) {
      const target = join(root, `invalid-${index}`);
      const result = cli([...base(target), ...extra]);
      expect(result.status, JSON.stringify(extra)).toBe(1);
      expect(result.stderr, JSON.stringify(extra)).toBe('');
      expect(JSON.parse(result.stdout) as unknown).toEqual({ error: 'ValueError', reason: 'invalid_context_limit' });
      expect(existsSync(target)).toBe(false);
    }
    for (const [index, extra] of [['--context-limit'], ['--context-limit', '-abc']].entries()) {
      const target = join(root, `syntax-${index}`);
      const result = cli([...base(target), ...extra]);
      expect(result.status, JSON.stringify(extra)).toBe(2);
      expect(result.stdout, JSON.stringify(extra)).toBe('');
      expect(result.stderr.length > 0, JSON.stringify(extra)).toBe(true);
      expect(existsSync(target)).toBe(false);
    }
  });

  it('C10/M4: check_batch checks every challenge independently and keeps old batches compatible', () => {
    const root = temp.tempDir('alibaba-batch-c10-');
    const tasks = makeTasks(root, ['alpha', 'beta']);
    const baseBatch = join(root, 'base');
    const [generated] = generateMany({
      tasks, keys: ['alpha', 'beta'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'macos',
    }, [{ batch: baseBatch, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } }]);
    expect(generated?.ok, JSON.stringify(generated)).toBe(true);
    const [baseReport] = checkBatches([baseBatch]);
    expect(baseReport?.passed).toBe(true);

    const copies: Array<{ name: string; dir: string }> = [];
    const copy = (name: string): string => {
      const dir = join(root, name);
      cpSync(baseBatch, dir, { recursive: true });
      copies.push({ name, dir });
      return dir;
    };
    const alphaCfg = 'configs/pi.alpha.json';
    const betaCfg = 'configs/pi.beta.json';
    const first = copy('first-config');
    editJson(join(first, alphaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.providers)['volcano-plan']).models);
      asRecord(models['volcengine/deepseek-v4.1-flash']).contextWindow = 999;
    });
    const last = copy('last-config');
    editJson(join(last, betaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.providers).deepseek).models);
      asRecord(models['deepseek-v4-pro']).contextWindow = 999;
    });
    const missingModel = copy('missing-model');
    editJson(join(missingModel, alphaCfg), cfg => {
      const models = asRecord(asRecord(asRecord(cfg.providers).deepseek).models);
      delete models['deepseek-v4-pro'];
    });
    const corruptConfig = copy('corrupt-config');
    writeFileSync(join(corruptConfig, alphaCfg), '{bad json');
    const onlyLimits = copy('only-limits');
    editJson(join(onlyLimits, 'batch-meta.json'), meta => { delete meta.modelLimits; });
    const onlyOverride = copy('only-override');
    editJson(join(onlyOverride, 'batch-meta.json'), meta => { delete meta.contextLimitOverride; });
    const badSource = copy('bad-source');
    editJson(join(badSource, 'batch-meta.json'), meta => {
      asRecord(asRecord(meta.modelLimits)['deepseek/deepseek-v4-pro']).contextSource = 'cli_override';
    });
    const fallbackContext = copy('fallback-context');
    editJson(join(fallbackContext, 'batch-meta.json'), meta => {
      asRecord(asRecord(meta.modelLimits)['volcano-plan/volcengine/deepseek-v4.1-flash']).context = 999;
    });
    const badAgent = copy('bad-agent');
    editJson(join(badAgent, alphaCfg), cfg => {
      asRecord(asRecord(cfg.agents).verifier).model = 'deepseek/deepseek-flash#high';
    });
    const badMetaModel = copy('bad-meta-model');
    editJson(join(badMetaModel, 'batch-meta.json'), meta => { meta.model = 'deepseek/deepseek-flash'; });
    const oldBatch = copy('old-batch');
    editJson(join(oldBatch, 'batch-meta.json'), meta => {
      delete meta.modelLimits;
      delete meta.contextLimitOverride;
    });
    const movedModel = copy('moved-model');
    editJson(join(movedModel, alphaCfg), cfg => {
      const providers = asRecord(cfg.providers);
      const original = asRecord(providers['volcano-plan']);
      const models = asRecord(original.models);
      const moved = asRecord(models['volcengine/deepseek-v4.1-flash']);
      delete models['volcengine/deepseek-v4.1-flash'];
      providers['volcano-plan/volcengine'] = { ...original, models: { 'deepseek-v4.1-flash': moved } };
      delete providers['volcano-plan'];
    });
    const extraAgents = copy('extra-agents');
    editJson(join(extraAgents, alphaCfg), cfg => {
      asRecord(cfg.agents).extra = { model: 'deepseek/deepseek-flash#high' };
    });
    const corruptMeta = copy('corrupt-meta');
    writeFileSync(join(corruptMeta, 'batch-meta.json'), '{bad json');
    const missingMeta = copy('missing-meta');
    rmSync(join(missingMeta, 'batch-meta.json'));
    const nonObjectMeta = copy('non-object-meta');
    writeFileSync(join(nonObjectMeta, 'batch-meta.json'), '[]');
    const nanConfig = copy('nan-config');
    {
      const path = join(nanConfig, alphaCfg);
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, text.replace(/"contextWindow":\s*\d+/, '"contextWindow": NaN'));
    }
    const nanConfigOther = copy('nan-config-other');
    {
      const path = join(nanConfigOther, alphaCfg);
      const text = readFileSync(path, 'utf8').trimEnd();
      writeFileSync(path, `${text.slice(0, -1)},"extra":NaN}`);
    }
    const strictMetaCopies: string[] = [];
    for (const [index, constant] of ['NaN', 'Infinity', '-Infinity'].entries()) {
      const dir = copy(`strict-meta-${index}`);
      const path = join(dir, 'batch-meta.json');
      const meta = jsonFile(path);
      delete meta.modelLimits;
      delete meta.contextLimitOverride;
      const text = JSON.stringify(meta);
      writeFileSync(path, `${text.slice(0, -1)},"extra":${constant}}`);
      strictMetaCopies.push(dir);
    }

    const reports = checkBatches(copies.map(item => item.dir));
    const reportOf = (name: string): Record<string, unknown> => {
      const index = copies.findIndex(item => item.name === name);
      const report = reports[index];
      if (!report) throw new Error(`missing report for ${name}`);
      return report;
    };
    const rowOf = (report: Record<string, unknown>, key: string): Record<string, unknown> => {
      const row = asArray(report.challenges).map(asRecord).find(item => item.challenge === key);
      if (!row) throw new Error(`missing row for ${key}`);
      return row;
    };
    const expectMismatch = (name: string, failedKey: string): Record<string, unknown> => {
      const report = reportOf(name);
      expect(report.passed, name).toBe(false);
      expect(JSON.stringify(report), name).toContain('model_limits_mismatch');
      expect(rowOf(report, failedKey), name).toMatchObject({ model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
      return report;
    };

    const firstReport = expectMismatch('first-config', 'alpha');
    expect(rowOf(firstReport, 'beta').model_limits_ok).toBe(true);
    const lastReport = expectMismatch('last-config', 'beta');
    expect(rowOf(lastReport, 'alpha').model_limits_ok).toBe(true);
    for (const name of ['missing-model', 'corrupt-config', 'bad-agent', 'moved-model', 'extra-agents', 'nan-config', 'nan-config-other']) expectMismatch(name, 'alpha');
    for (const name of ['only-limits', 'only-override', 'bad-source', 'fallback-context', 'bad-meta-model']) {
      const report = expectMismatch(name, 'alpha');
      expect(rowOf(report, 'beta').model_limits_ok).toBe(false);
    }
    const corruptMetaReport = expectMismatch('corrupt-meta', 'alpha');
    expect(JSON.stringify(corruptMetaReport)).toContain('batch_meta_missing');
    expect(rowOf(corruptMetaReport, 'alpha')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    expect(rowOf(corruptMetaReport, 'beta')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    for (const name of ['missing-meta', 'non-object-meta']) {
      const report = expectMismatch(name, 'alpha');
      expect(JSON.stringify(report)).toContain('batch_meta_missing');
      expect(rowOf(report, 'beta')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    }
    for (const dir of strictMetaCopies) {
      const report = reportOf(dir.slice(root.length + 1));
      expect(report.passed).toBe(false);
      expect(JSON.stringify(report)).toContain('batch_meta_missing');
      expect(JSON.stringify(report)).toContain('model_limits_mismatch');
      expect(rowOf(report, 'alpha')).toMatchObject({ slot_error: 'slot_missing', model_limits_ok: false, model_limits_error: 'model_limits_mismatch' });
    }
    const oldReport = reportOf('old-batch');
    expect(oldReport.passed).toBe(true);
    for (const row of asArray(oldReport.challenges).map(asRecord)) {
      expect('model_limits_ok' in row).toBe(false);
      expect('model_limits_error' in row).toBe(false);
    }
  });

  it('N11: check_batch refuses a profile that points anywhere but this batch Pi config', () => {
    const root = temp.tempDir('alibaba-batch-n11-');
    const tasks = makeTasks(root, ['alpha', 'beta']);
    const baseBatch = join(root, 'base');
    const [generated] = generateMany({
      tasks, keys: ['alpha', 'beta'], model: 'volcano-plan/volcengine/deepseek-v4.1-flash', platform_name: 'macos',
    }, [{ batch: baseBatch }]);
    expect(generated?.ok, JSON.stringify(generated)).toBe(true);
    const repointed = (name: string, configPath: (dir: string) => string): string => {
      const dir = join(root, name);
      cpSync(baseBatch, dir, { recursive: true });
      editJson(join(dir, 'configs/alpha.profile.json'), profile => { profile.pi = { configPath: configPath(dir) }; });
      return dir;
    };
    // 同一個檔案的其他拼法照收；別的檔案（即使能載入、內容相同）一律拒絕。
    const sameFile = [repointed('dot-relative', () => './pi.alpha.json'), repointed('absolute', dir => realpathSync(join(dir, 'configs/pi.alpha.json')))];
    const otherFile = [repointed('other-slot', () => 'pi.beta.json'), repointed('elsewhere', dir => {
      mkdirSync(join(dir, 'configs/alt'));
      cpSync(join(dir, 'configs/pi.alpha.json'), join(dir, 'configs/alt/pi.alpha.json'));
      return 'alt/pi.alpha.json';
    })];
    const reports = checkBatches([...sameFile, ...otherFile]);
    const rowsOf = (report: Record<string, unknown>) => Object.fromEntries(asArray(report.challenges).map(asRecord).map(row => [String(row.challenge), row]));
    for (const report of reports.slice(0, sameFile.length)) {
      expect(report.passed, JSON.stringify(report)).toBe(true);
      expect(rowsOf(report)).toMatchObject({ alpha: { pi_config_path_ok: true }, beta: { pi_config_path_ok: true } });
    }
    for (const report of reports.slice(sameFile.length)) {
      expect(report.passed, JSON.stringify(report)).toBe(false);
      expect(rowsOf(report)).toMatchObject({
        alpha: { profile_loaded: true, pi_loaded: true, model_limits_ok: true, pi_config_path_ok: false, pi_config_path_error: 'pi_config_path_mismatch' },
        beta: { pi_config_path_ok: true },
      });
    }
    expect(reports).toHaveLength(sameFile.length + otherFile.length);
  });

  it('C11: output_limit applies to main and agent models and matches modelLimits', () => {
    const root = temp.tempDir('alibaba-batch-c11-');
    const tasks = makeTasks(root, ['alpha']);
    const batch = join(root, 'batch');
    const [result] = generateMany({
      tasks, keys: ['alpha'], model: 'volcano-plan/deepseek-v4.1-flash', platform_name: 'macos', output_limit: 8000,
    }, [{ batch, agent_models: { verifier: 'deepseek/deepseek-v4-pro' } }]);
    expect(result?.ok, JSON.stringify(result)).toBe(true);
    const meta = jsonFile(join(batch, 'batch-meta.json'));
    expect(meta.outputLimit).toBe(8000);
    const limits = asRecord(meta.modelLimits);
    for (const entry of Object.values(limits)) expect(asRecord(entry).output).toBe(8000);
    const config = jsonFile(join(batch, 'configs/pi.alpha.json'));
    expect(configLimit(config, 'volcano-plan', 'deepseek-v4.1-flash')).toMatchObject({ output: 8000 });
    expect(configLimit(config, 'deepseek', 'deepseek-v4-pro')).toMatchObject({ output: 8000 });
    expect(() => translatePiConfig(config, PI_ENV)).not.toThrow();
  });
});
