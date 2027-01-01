import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Check } from 'typebox/value';
import { expect, it } from 'vitest';
import { launch, parseCliArgs, parseLaunchArgs } from '../../apps/launcher/src/launch.js';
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

it('agents.branchFast 只接受 off：其他 variant 或不支援 off 的模型拒絕；沒明寫時設定期不核對分支的 off 支援', async () => {
  process.env.CONFIG_TEST_KEY = 'config-test-key-0123456789';
  temp.register(() => { delete process.env.CONFIG_TEST_KEY; });
  const limits = { contextWindow: 8000, maxTokens: 1000, reasoning: true };
  const provider = { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '$CONFIG_TEST_KEY', models: { m: limits, locked: { ...limits, thinkingLevelMap: { off: null } } } };
  const load = (value: object) => loadPiConfig(file({ model: 'x/m', providers: { x: provider }, ...value }));
  await expect(load({ agents: { branchFast: { model: 'x/m#off' }, branchDeep: { model: 'x/m#high' } } })).resolves.toMatchObject({ agents: { branchFast: 'x/m#off', branchDeep: 'x/m#high' } });
  await expect(load({ agents: { branchFast: { model: 'x/m#high' } } })).rejects.toThrow('agents.branchFast.model must use #off or no thinking level');
  await expect(load({ agents: { branchFast: { model: 'x/locked' } } })).rejects.toThrow('agents.branchFast.model does not support thinking level off; fast branches need it');
  await expect(load({ agents: { branchDeep: { model: 'x/locked#off' } } })).rejects.toThrow('agents.branchDeep.model requests a thinking level the model does not support');
  // 分支是否啟用由 profile 決定：lead 用不支援 off 的模型仍是合法設定。
  await expect(load({ model: 'x/locked', agents: { solver: { model: 'x/locked#high' } } })).resolves.toMatchObject({ model: 'x/locked' });
});

it('分支與並發欄位：省略時不啟用也不設上限；超出範圍、未知模式與關閉分支時設 shared 都拒絕', async () => {
  const base = read('release-profile.example.json');
  const load = async (extra: object) => (await loadReleaseProfile(file({ ...base, budget: { ...base.budget, ...extra } }))).budget;
  const off = await load({});
  // 自動啟動省略時為 true（不是省略即 false 的旗標），只在分支啟用時有效。
  expect(off).toMatchObject({ solverMaxBranches: 0, solverBranchHttpMode: 'readonly', solverBranchAutoStart: true });
  await expect(load({ solverMaxBranches: 2 })).resolves.toMatchObject({ solverBranchAutoStart: true });
  await expect(load({ solverMaxBranches: 2, solverBranchAutoStart: false })).resolves.toMatchObject({ solverBranchAutoStart: false });
  // 開場偵察分支的時間盒與數量是選填鍵，省略取預設。
  expect(off).toMatchObject({ solverBranchAutoTimeoutMs: 90_000, solverBranchAutoMaxCount: 2 });
  await expect(load({ solverMaxBranches: 5, solverBranchAutoTimeoutMs: 30_000, solverBranchAutoMaxCount: 5 })).resolves.toMatchObject({ solverBranchAutoTimeoutMs: 30_000, solverBranchAutoMaxCount: 5 });
  await expect(load({ solverBranchAutoTimeoutMs: 180_000, solverBranchAutoMaxCount: 1 })).resolves.toMatchObject({ solverBranchAutoTimeoutMs: 180_000 });
  for (const extra of [{ solverBranchAutoTimeoutMs: 29_999 }, { solverBranchAutoTimeoutMs: 180_001 }, { solverBranchAutoTimeoutMs: 30_000.5 }, { solverBranchAutoMaxCount: 0 }, { solverBranchAutoMaxCount: 6 }]) {
    await expect(load(extra), JSON.stringify(extra)).rejects.toThrow(`invalid budget.${Object.keys(extra)[0]}`);
  }
  expect(off.maxConcurrentModelRequests).toBeUndefined();
  await expect(load({ solverMaxBranches: 5, solverBranchHttpMode: 'shared', maxConcurrentModelRequests: 16 })).resolves.toMatchObject({ solverMaxBranches: 5, solverBranchHttpMode: 'shared', maxConcurrentModelRequests: 16 });
  for (const [extra, pattern] of [
    [{ solverMaxBranches: -1 }, /solverMaxBranches/], [{ solverMaxBranches: 6 }, /solverMaxBranches/], [{ solverMaxBranches: 1, solverBranchHttpMode: 'write' }, /solverBranchHttpMode/],
    [{ solverBranchHttpMode: 'shared' }, /requires solverMaxBranches > 0/], [{ maxConcurrentModelRequests: 0 }, /maxConcurrentModelRequests/], [{ maxConcurrentModelRequests: 17 }, /maxConcurrentModelRequests/],
    [{ solverBranchAutoStart: 'true' }, /invalid budget.solverBranchAutoStart/], [{ solverBranchAutoStart: null }, /invalid budget.solverBranchAutoStart/]
  ] as const) await expect(load(extra), String(pattern)).rejects.toThrow(pattern);
});

it('選填欄位的顯式 null 一律拒絕；shared 必須配正數 solverMaxBranches，schema 與載入器一致', async () => {
  const base = read('release-profile.example.json'), schema = read('release-profile.schema.json');
  // 經 JSON 往返，`undefined` 欄位等同省略。
  const profile = (extra: object) => JSON.parse(JSON.stringify({ ...base, budget: { ...base.budget, ...extra } })) as unknown;
  for (const name of examples.filter(n => /^release-profile\..*example\.json$/.test(n))) expect(Check(schema, read(name)), name).toBe(true);
  const { properties, required } = schema.properties.budget as { properties: Record<string, { type?: string }>; required: string[] };
  const numeric = Object.entries(properties).filter(([key, field]) => (field.type === 'integer' || field.type === 'number') && !required.includes(key)).map(([key]) => key);
  expect(numeric).toHaveLength(13);
  for (const key of [...numeric, 'solverBranchHttpMode']) {
    await expect(loadReleaseProfile(file(profile({ [key]: null }))), key).rejects.toThrow(`invalid budget.${key}`);
    expect(Check(schema, profile({ [key]: null })), key).toBe(false);
  }
  for (const [extra, accepted] of [[{ solverMaxBranches: 0 }, false], [{ solverMaxBranches: undefined }, false], [{ solverMaxBranches: 1 }, true]] as const) {
    const value = profile({ solverBranchHttpMode: 'shared', ...extra }), label = JSON.stringify(extra);
    expect(Check(schema, value), label).toBe(accepted);
    const loading = loadReleaseProfile(file(value));
    if (accepted) await expect(loading, label).resolves.toMatchObject({ budget: { solverBranchHttpMode: 'shared' } });
    else await expect(loading, label).rejects.toThrow('requires solverMaxBranches > 0');
  }
});

it('模型設定接受 agents.branch 覆寫', async () => {
  process.env.CONFIG_TEST_KEY = 'config-test-key-0123456789';
  temp.register(() => { delete process.env.CONFIG_TEST_KEY; });
  const provider = { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: '$CONFIG_TEST_KEY', models: { m: { contextWindow: 8000, maxTokens: 1000 } } };
  await expect(loadPiConfig(file({ model: 'x/m', providers: { x: provider }, agents: { branch: { model: 'x/m' } } }))).resolves.toMatchObject({ agents: { branch: 'x/m' } });
});

it('命令列拒絕未知參數與缺少的值', () => {
  expect(parseLaunchArgs(['--profile', 'p', '--deadline-ms', '5', '--allow-host-jobs'])).toEqual({ profile: 'p', deadlineMs: 5, allowHostJobs: true });
  for (const argv of [['--unknown', 'x'], ['--profile'], ['profile']]) expect(() => parseLaunchArgs(argv)).toThrow(/invalid argument/);
});

it('批次旗標與單題旗標互斥；數值旗標只接受正整數，重複與缺值拒絕', () => {
  expect(parseCliArgs(['--profile', 'p', '--batch', '--batch-id', 'b1', '--concurrency', '2', '--deadline-ms', '5000', '--experience', 'isolated']))
    .toEqual({ mode: 'batch', options: { profile: 'p', batchId: 'b1', concurrency: 2, deadlineMs: 5000, experience: 'isolated' } });
  expect(parseCliArgs(['--challenge', 'a', '--run-id', 'r'])).toEqual({ mode: 'single', options: { challenge: 'a', runId: 'r' } });
  const refused: Array<[string[], string]> = [
    [['--batch', '--challenge', 'a'], '--batch cannot be combined with --challenge'],
    [['--batch', '--run-id', 'r'], '--batch does not accept --run-id; use --batch-id'],
    [['--batch', '--experience', 'shared.jsonl'], 'batch experience must be isolated'],
    [['--batch-id', 'b'], '--batch-id and --concurrency require --batch'],
    [['--concurrency', '2'], '--batch-id and --concurrency require --batch'],
    [['--batch', '--concurrency', '0'], 'invalid argument --concurrency: expected a positive integer'],
    [['--batch', '--concurrency', '1.5'], 'invalid argument --concurrency: expected a positive integer'],
    [['--deadline-ms', '-1'], 'invalid argument --deadline-ms: expected a positive integer'],
    [['--batch', '--batch'], 'invalid argument --batch'],
    [['--challenge'], 'invalid argument --challenge']
  ];
  for (const [argv, message] of refused) expect(() => parseCliArgs(argv), argv.join(' ')).toThrow(message);
  expect(() => parseLaunchArgs(['--batch'])).toThrow('invalid argument --batch');
});

it('執行時限必須是正整數且不超過計時器上限，在任何準備之前拒絕', async () => {
  const profile = join(CONFIG, 'release-profile.example.json');
  await expect(launch({ profile, deadlineMs: 0 })).rejects.toThrow('run deadline must be a positive integer of milliseconds');
  await expect(launch({ profile, deadlineMs: 2_147_483_648 })).rejects.toThrow('run deadline must not exceed 2147483647 ms');
});

it('.env 只補上未設定的變數，不覆寫既有值', async () => {
  const path = join(temp.tempDir('env-'), '.env');
  writeFileSync(path, '# note\nCONFIG_TEST_A=fromfile\nCONFIG_TEST_B=fromfile\n');
  process.env.CONFIG_TEST_B = 'existing';
  temp.register(() => { delete process.env.CONFIG_TEST_A; delete process.env.CONFIG_TEST_B; });
  await loadLocalEnv(path);
  expect([process.env.CONFIG_TEST_A, process.env.CONFIG_TEST_B]).toEqual(['fromfile', 'existing']);
});
