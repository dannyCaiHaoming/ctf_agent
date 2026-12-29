import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parseLaunchArgs } from '../../apps/launcher/src/launch.js';
import { loadLocalEnv } from '../../apps/launcher/src/local-env.js';
import { loadPiConfig } from '../../apps/launcher/src/pi-config.js';
import { BUDGET_FIELDS, loadReleaseProfile, PROFILE_FIELDS } from '../../apps/launcher/src/profile.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

const CONFIG = resolve(import.meta.dirname, '../../config'), temp = useTempCleanup();
const read = (name: string) => JSON.parse(readFileSync(join(CONFIG, name), 'utf8'));
const examples = readdirSync(CONFIG);
const file = (value: unknown) => { const path = join(temp.tempDir('config-'), 'c.json'); writeFileSync(path, JSON.stringify(value)); return path; };

it('每個 profile 範例都能載入，schema 與載入器接受同一組欄位', async () => {
  for (const name of examples.filter(n => /^release-profile\..*example\.json$/.test(n))) await expect(loadReleaseProfile(join(CONFIG, name)), name).resolves.toMatchObject({ budget: { wallClockMs: expect.any(Number) } });
  const schema = read('release-profile.schema.json');
  expect(Object.keys(schema.properties).filter(k => k !== '$schema').sort()).toEqual([...PROFILE_FIELDS].sort());
  expect(Object.keys(schema.properties.budget.properties).sort()).toEqual([...BUDGET_FIELDS].sort());
});

it('每個模型設定範例都能載入，金鑰只以環境變數引用', async () => {
  const names = examples.filter(n => /^pi\..*example\.json$/.test(n)), saved = { ...process.env };
  temp.register(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; });
  for (const name of names) {
    for (const [, variable] of readFileSync(join(CONFIG, name), 'utf8').matchAll(/\$\{?([A-Z][A-Z0-9_]+)\}?/g)) process.env[variable!] ??= /URL/.test(variable!) ? 'https://example.test/v1' : 'example-value-0123456789';
    await expect(loadPiConfig(join(CONFIG, name)), name).resolves.toMatchObject({ providers: expect.any(Object) });
  }
});

it('volcano-plan 範例使用 384000 視窗與 64000 輸出上限（兩者共用視窗）', () => {
  expect(read('pi.volcano-plan.example.json').providers['volcano-plan'].models['deepseek-v4.1-flash']).toMatchObject({ contextWindow: 384_000, maxTokens: 64_000 });
});

it('profile 拒絕未知欄位、缺少的硬上限、超出範圍的值與公用 OAST', async () => {
  const base = read('release-profile.example.json'), budget = base.budget;
  for (const [value, pattern] of [
    [{ ...base, surprise: 1 }, /surprise/], [{ ...base, budget: { ...budget, solverTurnMaxJobs: 1 } }, /solverTurnMaxJobs/], [{ ...base, budget: { ...budget, maxSteps: undefined } }, /maxSteps/],
    [{ ...base, budget: { ...budget, maxSteps: 0 } }, /maxSteps/], [{ ...base, deployment: { mode: 'local-docker', callback: { policy: 'allowed', backend: 'remote-http-oast', endpointUrl: 'https://interact.sh', tokenEnv: 'T' } } }, /./]
  ] as const) await expect(loadReleaseProfile(file(value)), String(pattern)).rejects.toThrow(pattern);
});

it('模型設定拒絕明文金鑰、未知角色與未宣告的模型', async () => {
  const pi = (extra: object, provider: object = {}) => ({ model: 'x/m', providers: { x: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '$CONFIG_TEST_KEY', models: { m: { contextWindow: 8000, maxTokens: 1000 } }, ...provider } }, ...extra });
  process.env.CONFIG_TEST_KEY = 'config-test-key-0123456789';
  temp.register(() => { delete process.env.CONFIG_TEST_KEY; });
  await expect(loadPiConfig(file(pi({})))).resolves.toMatchObject({ model: 'x/m', secrets: ['config-test-key-0123456789'] });
  for (const value of [pi({}, { apiKey: 'plain-text-key-0123456789' }), pi({ agents: { coordinator: { model: 'x/m' } } }), pi({ model: 'x/other' })]) await expect(loadPiConfig(file(value))).rejects.toThrow();
});

it('命令列拒絕未知參數與缺少的值', () => {
  expect(parseLaunchArgs(['--profile', 'p', '--deadline-ms', '5', '--allow-host-jobs'])).toEqual({ profile: 'p', deadlineMs: 5, allowHostJobs: true });
  for (const argv of [['--unknown', 'x'], ['--profile'], ['profile']]) expect(() => parseLaunchArgs(argv)).toThrow(/invalid argument/);
});

it('.env 只補上未設定的變數，不覆寫既有值', async () => {
  const path = join(temp.tempDir('env-'), '.env');
  writeFileSync(path, '# note\nCONFIG_TEST_A=fromfile\nCONFIG_TEST_B=fromfile\n');
  process.env.CONFIG_TEST_B = 'existing';
  temp.register(() => { delete process.env.CONFIG_TEST_A; delete process.env.CONFIG_TEST_B; });
  await loadLocalEnv(path);
  expect([process.env.CONFIG_TEST_A, process.env.CONFIG_TEST_B]).toEqual(['fromfile', 'existing']);
});
