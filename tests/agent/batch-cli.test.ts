import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BatchResult } from '../../apps/launcher/src/batch.js';
import { calledTools } from '../../fixtures/scripted-model.js';
import { RunView } from '../../scripts/trace.js';
import { sleep } from '../helpers/async-utils.js';
import { fakeDocker } from '../helpers/fake-docker.js';
import { batchFixture, call, owner, type BatchFixtureInput } from '../helpers/run.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 真實 `launch.ts` 行程：參數、訊號、stdout／stderr 與退出碼。工作目錄是空的暫存目錄、環境變數是合成的，
// 不載入倉庫或使用者的 .env；模型是本機假伺服器。

const temp = useTempCleanup();
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const CLI = fileURLToPath(new URL('../../apps/launcher/src/launch.ts', import.meta.url));
const stop = () => ({ text: '停止' });

async function setUp(input: BatchFixtureInput) {
  const fixture = await batchFixture(temp, input), cwd = temp.tempDir('cli-cwd-');
  const runsRoot = join(fixture.dir, 'runs');
  const args = ['--profile', join(fixture.dir, 'profile.json'), '--runs-root', runsRoot, '--allow-host-jobs'];
  const runsDir = join(runsRoot, 'batches', 'cli', 'runs');
  return { ...fixture, cwd, args, runsDir, batchDir: join(runsRoot, 'batches', 'cli') };
}

/** `preload` 在 CLI 之前載入；只用來縮短固定的進展間隔。`env` 追加合成環境變數。 */
function start(cwd: string, args: readonly string[], preload: readonly string[] = [], env: Readonly<Record<string, string>> = {}) {
  const child = spawn(process.execPath, ['--disable-warning=DEP0205', ...[...preload, TSX].flatMap(module => ['--import', module]).concat(CLI, ...args)], {
    cwd, env: { PATH: process.env.PATH!, HOME: cwd, OFFLINE_MODEL_KEY: 'offline-model-key-0123456789', ...env }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
  temp.register(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, done };
}

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** stdout 恰一行 JSON。 */
function onlyResult<T = BatchResult>(stdout: string): T {
  const lines = stdout.split('\n').filter(Boolean);
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as T;
}

const report = (batchDir: string) => JSON.parse(readFileSync(join(batchDir, 'batch.json'), 'utf8')) as { status: string; code: number; items: Array<{ challenge: string; status: string; issue?: string }> };

describe('launch.ts CLI', () => {
  it('--batch 兩題的求解時間重疊，各有紀錄與結果；stdout 只有最終 JSON，進展行各帶自己的 runId', { timeout: 30_000 }, async () => {
    const cli = await setUp({ ids: ['a', 'b'], reply: () => ({ text: '停止', delayMs: 800 }) });
    const preload = join(cli.cwd, 'progress-interval.mjs');
    writeFileSync(preload, 'const real = globalThis.setInterval;\nglobalThis.setInterval = (fn, ms, ...rest) => real(fn, ms === 5 * 60 * 1000 ? 200 : ms, ...rest);\n');
    const { code, stdout, stderr } = await start(cli.cwd, [...cli.args, '--batch', '--batch-id', 'cli'], [pathToFileURL(preload).href]).done;
    expect(code).toBe(0);
    const result = onlyResult(stdout);
    expect(result).toMatchObject({ batchId: 'cli', status: 'completed', code: 0, batchDir: cli.batchDir });
    expect(report(cli.batchDir).items.map(i => [i.challenge, i.status])).toEqual([['a', 'completed'], ['b', 'completed']]);
    const [a, b] = result.items.map(item => {
      const view = RunView.open(item.runDir!), at = (type: string) => Date.parse(String(view.events.find(e => e.type === type)!.at));
      expect(JSON.parse(readFileSync(join(item.runDir!, 'state/run.json'), 'utf8'))).toMatchObject({ status: 'completed', runId: item.runId });
      return { sent: at('model.request'), answered: at('model.response') };
    });
    expect(a!.sent).toBeLessThan(b!.answered);
    expect(b!.sent).toBeLessThan(a!.answered);
    const progress = stderr.split('\n').filter(line => line.startsWith('[progress]'));
    expect(new Set(progress.map(line => /run=(\S+)/.exec(line)?.[1]))).toEqual(new Set(result.items.map(i => i.runId)));
  });

  it('退出碼：參數衝突與整批被拒是 2，部分失敗是 1，單題成功是 0', { timeout: 60_000 }, async () => {
    const conflict = await setUp({ ids: ['a', 'b'], reply: stop });
    const refused = await start(conflict.cwd, [...conflict.args, '--batch', '--run-id', 'x']).done;
    expect(refused).toMatchObject({ code: 2, stdout: '' });
    expect(JSON.parse(refused.stderr.trim())).toEqual({ status: 'blocked_configuration', reason: 'blocked_configuration: --batch does not accept --run-id; use --batch-id' });
    expect(existsSync(join(conflict.dir, 'runs'))).toBe(false);

    const several = await start(conflict.cwd, conflict.args).done;
    expect(several).toMatchObject({ code: 2, stdout: '' });
    expect(several.stderr).toContain('pass --challenge <id> or --batch');

    const single = await start(conflict.cwd, [...conflict.args, '--challenge', 'b', '--run-id', 'single']).done;
    expect(single.code).toBe(0);
    expect(onlyResult<{ status: string; runDir: string }>(single.stdout)).toMatchObject({ code: 0, status: 'completed', runDir: join(conflict.dir, 'runs', 'single') });

    const blocked = await setUp({ ids: ['a', 'b'], reply: stop, entry: () => ({ materials: ['missing.txt'] }) });
    const all = await start(blocked.cwd, [...blocked.args, '--batch', '--batch-id', 'cli']).done;
    expect(all.code).toBe(2);
    expect(onlyResult(all.stdout)).toMatchObject({ status: 'blocked', code: 2 });

    const failing = await setUp({ ids: ['a', 'b'], reply: request => owner(request) === 'a' ? { status: 400 } : stop() });
    const partial = await start(failing.cwd, [...failing.args, '--batch', '--batch-id', 'cli']).done;
    expect(partial.code).toBe(1);
    expect(onlyResult(partial.stdout)).toMatchObject({ status: 'partial', code: 1 });
  });

  it('設定載入失敗：單題與批次都以 blocked_configuration／2 回報可公開的原因，不回顯值與路徑', { timeout: 60_000 }, async () => {
    const cli = await setUp({ ids: ['a', 'b'], reply: stop }), secret = 'synthetic-secret-value-0001';
    const write = (name: string, value: unknown) => { const path = join(cli.dir, name); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); return path; };
    const read = (name: string) => JSON.parse(readFileSync(join(cli.dir, name), 'utf8'));
    const profile = read('profile.json'), pi = read('pi.json'), key = 'providers.scripted.apiKey';
    const withPi = (name: string, configPath: string) => write(`profile-${name}.json`, { ...profile, pi: { configPath } });
    const withKey = (name: string, apiKey: string) => {
      write(`pi-${name}.json`, { ...pi, providers: { scripted: { ...pi.providers.scripted, apiKey } } });
      return withPi(name, `pi-${name}.json`);
    };
    const cases: Array<{ reason: string; profile?: string; extra?: string[]; env?: Record<string, string> }> = [
      { profile: write('unknown.json', { ...profile, surprise: secret }), reason: 'release profile has unknown fields: surprise' },
      { profile: write('broken.json', `{"profileId":"${secret}",`), reason: 'release profile is not valid JSON' },
      { profile: join(cli.dir, 'absent.json'), reason: 'release profile does not exist' },
      { profile: withPi('no-pi', 'absent-pi.json'), reason: 'external Pi config does not exist' },
      // 誤寫成 `$…` 的字面密碼會被當成變數名，原因只帶欄位路徑。
      { profile: withKey('unset', `$${secret.replaceAll('-', '_')}`), reason: `blocked_external_input: ${key} references a missing or empty variable` },
      { profile: withKey('header', '$BAD_HEADER_KEY'), env: { BAD_HEADER_KEY: `${secret}\r\n` }, reason: `blocked_external_input: ${key} resolves to a value that is not allowed in an HTTP header` },
      { extra: ['--product', temp.tempDir('empty-product-')], reason: 'skill route rule java-filtered-deser-chains: unknown skill web-exploitation' },
      { extra: ['--product', join(cli.dir, 'absent-product')], reason: 'product directory does not exist' }
    ];
    await Promise.all(cases.flatMap(item => [['--challenge', 'a'], ['--batch']].map(async mode => {
      const args = ['--profile', item.profile ?? join(cli.dir, 'profile.json'), '--runs-root', join(cli.dir, 'runs'), '--allow-host-jobs', ...item.extra ?? [], ...mode];
      const { code, stdout, stderr } = await start(cli.cwd, args, [], item.env).done;
      expect({ code, stdout }, item.reason).toEqual({ code: 2, stdout: '' });
      expect(JSON.parse(stderr.trim())).toEqual({ status: 'blocked_configuration', reason: `blocked_configuration: ${item.reason}` });
    })));
    expect(existsSync(join(cli.dir, 'runs', 'batches'))).toBe(false);
    expect(cli.model.requests).toEqual([]);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('%s 於執行中：已開始的 run 各自收尾，結果照常寫出', { timeout: 30_000 }, async signal => {
    const cli = await setUp({ ids: ['a', 'b'], reply: request => calledTools(request).length ? { hang: true } : call('ctf_job_run', { probes: [{ name: 'p', argv: ['true'] }] }) });
    const { child, done } = start(cli.cwd, [...cli.args, '--batch', '--batch-id', 'cli']);
    // 兩題各跑過一個 job、第二次請求在途。
    await until(() => cli.model.requests.length === 4, 'both runs in flight');
    child.kill(signal);
    const { code, stdout } = await done;
    expect(code).toBe(1);
    expect(onlyResult(stdout)).toMatchObject({ status: 'cancelled', code: 1 });
    expect(report(cli.batchDir)).toMatchObject({ status: 'cancelled', items: [{ status: 'cancelled' }, { status: 'cancelled' }] });
    for (const id of readdirSync(cli.runsDir)) {
      expect(JSON.parse(readFileSync(join(cli.runsDir, id, 'state/run.json'), 'utf8'))).toMatchObject({ status: 'cancelled', stopReason: 'user_cancelled', problems: [] });
    }
    expect(cli.model.requests).toHaveLength(4);
  });

  it('SIGINT 於準備期間：停止掃描、不再準備下一題，也不送任何模型請求', { timeout: 30_000 }, async () => {
    const cli = await setUp({ ids: ['a', 'b'], reply: stop });
    const docker = fakeDocker(temp);
    docker.holdScans();
    const { child, done } = start(cli.cwd, [...cli.args, '--tool-image', 'fake-tools:latest', '--batch', '--batch-id', 'cli']);
    await until(docker.scanning, 'the first material scan');
    child.kill('SIGINT');
    const { code, stdout } = await done;
    expect(code).toBe(1);
    expect(onlyResult(stdout).items.map(i => i.issue)).toEqual(['cancelled_before_start', 'cancelled_before_start']);
    expect(report(cli.batchDir).status).toBe('cancelled');
    expect(readdirSync(cli.runsDir)).toHaveLength(1);
    expect(cli.model.requests).toEqual([]);
  });

  it('SIGTERM 於等待下一波期間：不等到窗口、不啟動它，已完成的結果保留', { timeout: 30_000 }, async () => {
    const cli = await setUp({ ids: ['a', 'b'], reply: stop });
    const { child, done } = start(cli.cwd, [...cli.args, '--batch', '--batch-id', 'cli', '--concurrency', '1']);
    const finished = () => existsSync(cli.runsDir) && readdirSync(cli.runsDir).some(id => existsSync(join(cli.runsDir, id, 'state/run.json')));
    await until(finished, 'the first run result');
    const signalled = Date.now();
    child.kill('SIGTERM');
    const { code, stdout } = await done;
    // 第二波的窗口在 30 秒後。
    expect(Date.now() - signalled).toBeLessThan(10_000);
    expect(code).toBe(1);
    expect(onlyResult(stdout).items.map(i => [i.challenge, i.status, i.issue ?? null])).toEqual([['a', 'completed', null], ['b', 'cancelled', 'cancelled_before_start']]);
    expect(cli.model.requests.map(r => owner(r.body))).toEqual(['a']);
  });
});
