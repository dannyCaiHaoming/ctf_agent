import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Context, show } from '../../scripts/devloop/context.js';
import { digestOf } from '../../scripts/devloop/digest.js';
import { gate } from '../../scripts/devloop/gate.js';
import { executeVerify } from '../../scripts/devloop/main.js';
import { counter } from '../../scripts/devloop/verify.js';
import { createDevloopWriteDriver, type Kind } from './helpers/devloop-write-driver.js';
import { installed, LEDGER, policy, put, RECORD, V2, WORKBOOK, WP1, WP2, temp } from './helpers/devloop-repo.js';

// V31 §7.4：`devloop verify` 的執行、寫入、鎖、逾時與版本資訊。
// 全部在臨時倉庫執行；npm 與 python3 是 PATH 前面的假程式，驅動在 helpers/devloop-write-driver.ts。

const driver = createDevloopWriteDriver(temp);
const { now, stamp, BODY, PATH, PASS, SUMMARY, LOG, run, load, ledger, edit, go, to, tools, verify, at, refuses, locals, union, logs, logText, during, recorded, nothing } = driver;
afterEach(() => driver.restorePath());
afterAll(() => driver.disposeTemplates());

// ---------- §7.4 ----------

describe('devloop verify: what is run and what is written', () => {
  it('runs exactly one command in the root and records the start and end', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools();
    recorded(repo, await verify(repo), 1, []);
    expect(calls().map(line => line.split('|')[0])).toEqual(['run check', '--version']);
    expect(calls()[0]).toBe(`run check|${realpathSync(repo)}`);
    const ctx = new Context(repo), r = load(repo);
    expect(r.verifications[0]).toEqual({
      id: 1, implementSeq: 2, command: 'npm run check', startedAt: stamp(), endedAt: stamp(), digestBefore: ctx.acceptance(), digestAfter: ctx.acceptance(), specDigest: r.spec!.digest, scopeDigest: digestOf(r.scope), policyDigest: ctx.policyDigest,
      capture: 'runner', exitCode: 0, environment: { node: process.version, npm: '11.0.0', python: '3.13.0' }, files: 2, tests: 7, flakes: []
    });
    to(repo, 'ACCEPTED_OFFLINE');
  });
  it('a failure followed by a pass on the same content needs an explanation', async () => {
    const repo = await at('B', 'VERIFY'), flakes = [{ test: '合成測試', failures: 1, reruns: 1, workPackage: null }];
    tools('exit 3'); recorded(repo, await verify(repo), 1, ['verification_invalid: exitCode']);
    expect(load(repo).verifications[0]).toMatchObject({ exitCode: 3, files: null, tests: null });
    tools(); const unexplained = await verify(repo); recorded(repo, unexplained, 2); expect(unexplained.lines[1]).toMatch(/^flake_missing/);
    refuses(repo, () => go(repo, 'ACCEPTED_OFFLINE'), union(repo));
    recorded(repo, await verify(repo, { flakes }), 3, []);
    expect(load(repo).verifications[2]!.flakes).toEqual(flakes);
    to(repo, 'ACCEPTED_OFFLINE');
  });
  it('a failure whose content changed while running says nothing about flakiness', async () => {
    const repo = await at('B', 'VERIFY'), original = readFileSync(join(repo, WORKBOOK), 'utf8');
    tools(`${during([WORKBOOK, '// 執行中改變\n'])}\nexit 1`);
    const failed_ = await verify(repo); recorded(repo, failed_, 1);
    expect(failed_.lines).toEqual(expect.arrayContaining(['verification_invalid: exitCode', 'verification_invalid: changed_while_running']));
    put(repo, WORKBOOK, original); tools();
    recorded(repo, await verify(repo), 2, []);
  });
  it('nothing is started unless the package is ready to be verified', async () => {
    const { calls } = tools(), early_ = await at('B', 'IMPLEMENT');
    await nothing(early_, () => verify(early_), 1, ['record_state: state']);
    const repo = await at('B', 'VERIFY');
    put(repo, 'docs/other.md', '越界\n');
    await nothing(repo, () => verify(repo), 1, ['scope_changed: docs/other.md']);
    const script = await at('B', 'VERIFY');
    put(script, 'scripts/devloop/policy.json', JSON.stringify({ ...policy, acceptance: 'npm run build' }));
    expect((await verify(script)).code).toBe(2);
    driver.bumpMinute(-5000);
    const late = await at('B', 'VERIFY'), when = driver.getMinute(); driver.setMinute(1);
    await nothing(late, () => verify(late), 1, ['clock_backwards: history']);
    driver.setMinute(when + 5000);
    expect(await executeVerify(['verify', WP2], { root: late, clock: now })).toEqual({ code: 2, lines: [`file_missing: docs/superpowers/work/${WP2}.json`] });
    expect([calls(), logs(repo)]).toEqual([[], []]);
  });
  it('starts git, the fixed command and two version queries, and nothing else', async () => {
    const repo = await at('B', 'VERIFY'), { bin, calls } = tools(), real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { PATH } }).stdout.trim(), log = join(bin, 'log');
    for (const [name, then] of [['git', `exec '${real}' "$@"`], ['python3', 'echo Python 3.13.0']] as const) writeFileSync(join(bin, name), `#!/bin/sh\necho '${name}' "$1" >> '${log}'\n${then}\n`, { mode: 0o755 });
    // 只留下替身：啟動其他程式會直接失敗。
    process.env.PATH = `${bin}:/bin:/usr/bin`;
    recorded(repo, await verify(repo), 1, []);
    expect(calls().filter(line => !line.startsWith('git ')).map(line => line.split('|')[0])).toEqual(['run check', '--version', 'python3 --version']);
    writeFileSync(log, '');
    for (const args of [['status'], ['digest', WP1], ['leak-scan'], ['index', '--check'], ['gate', WP1, 'POST_AUDIT'], ['brief', WP1, '--call', '2', '--body', BODY]]) run(repo, ...args);
    expect(new Set(calls())).toEqual(new Set(['git --no-optional-locks']));
  });
});

describe('devloop verify: checked again at the end', () => {
  it('a ledger, another package or a policy changed meanwhile: written, and refused like status does', async () => {
    const cases: Array<[Kind, (repo: string) => Promise<string>, string]> = [
      ['C', async repo => during([LEDGER, JSON.stringify({ ...ledger(repo), events: [...ledger(repo).events, V2, { type: 'exposure', key: 'V2/x', order: 30, at: '2026-12-25', patchKeys: ['V1/a'], eligible: 1, recurred: 1, runs: [{ date: '2026-12-25', productCommit: 'a'.repeat(40), ordinal: 1, configDigest: null, source: 'progress.jsonl', fields: ['op'] }] }] })]), 'lock_full_review'],
      ['B', async () => { const other = load(await at('B', 'IMPLEMENT')); return during([`docs/superpowers/work/${WP2}.json`, JSON.stringify({ ...other, id: WP2 })]); }, 'scope_conflict'],
      ['B', async repo => { const file = 'scripts/devloop/policy.json', value = JSON.parse(readFileSync(join(repo, file), 'utf8')) as { version: number }; return during([file, JSON.stringify({ ...value, version: value.version + 1 })]); }, 'design_audit_invalid'],
    ];
    for (const [kind, change, code] of cases) {
      const repo = await at(kind, 'VERIFY'); tools(`${await change(repo)}\n${PASS}`);
      const result = await verify(repo); recorded(repo, result, 1);
      expect(load(repo).verifications[0]!.exitCode).toBe(0);
      expect(result.lines.map(line => line.split(':')[0]), code).toContain(code);
      const status = run(repo, 'status'), mine = status.lines.slice(status.lines.findIndex(line => line.startsWith(`${WP1} `)) + 1).filter((line, i, all) => all.slice(0, i + 1).every(x => x.startsWith('  '))).map(line => line.trim());
      expect([status.code, mine]).toEqual([1, gateOf(repo)]);
    }
  });
  const gateOf = (repo: string) => { const ctx = new Context(repo), r = ctx.records.valid.get(WP1)!; return [...new Set(gate(r, ctx.facts(r), false).map(show))]; };
  it('a broken policy or ledger cannot be checked, so nothing is written', async () => {
    for (const [path, text] of [['scripts/devloop/policy.json', '{'], [LEDGER, '{}'], [LEDGER, '{'], [`docs/superpowers/work/${WP2}.json`, '{']] as const) {
      const repo = await at('B', 'VERIFY'), before = readFileSync(join(repo, RECORD), 'utf8'); tools(`${during([path, text])}\n${PASS}`);
      const result = await verify(repo);
      expect([result.code, result.lines.at(-1), result.lines.length > 1, readFileSync(join(repo, RECORD), 'utf8') === before, locals(repo)], path).toEqual([2, LOG, true, true, []]);
    }
  });
  it('a record edited meanwhile is not overwritten', async () => {
    const repo = await at('B', 'VERIFY'), r = load(repo), text = JSON.stringify({ ...r, scope: { ...r.scope, write: ['docs/**'] } });
    tools(`${during([RECORD, text])}\n${PASS}`);
    expect(await verify(repo)).toEqual({ code: 1, lines: [`record_changed_on_disk: ${RECORD}`, LOG] });
    expect(readFileSync(join(repo, RECORD), 'utf8')).toBe(text);
  });
});

describe('devloop verify: locks, limits and interruptions', () => {
  const until_ = async (test: () => boolean) => { for (let i = 0; i < 200 && !test(); i++) await new Promise(resolve => { setTimeout(resolve, 25); }); expect(test()).toBe(true); };
  it('while it runs nothing else is written, for any package', async () => {
    const repo = await at('B', 'VERIFY'), gone = join(repo, '.devloop/go'); tools(`touch .devloop/started\nwhile [ ! -e .devloop/go ]; do sleep 0.05; done\n${PASS}`);
    const first = verify(repo);
    await until_(() => existsSync(join(repo, '.devloop/started')));
    expect(await verify(repo)).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    for (const id of [WP1, WP2]) expect(run(repo, 'record', id, 'base')).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    expect(run(repo, 'record', 'recover')).toEqual({ code: 2, lines: ['verify_running: .devloop/verify.lock'] });
    // 鎖檔供人工判斷哪個程序群組可能仍在執行。
    expect(readFileSync(join(repo, '.devloop/verify.lock'), 'utf8').trim().split('\n').map(line => Object.keys(JSON.parse(line) as object))).toEqual([['token', 'pid'], ['group']]);
    writeFileSync(gone, '');
    recorded(repo, await first, 1, []);
  });
  it('the record may leave VERIFY while waiting, and the record lock may be held at the end', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools(); put(repo, '.devloop/record.lock', '{}');
    const waiting = verify(repo, { recordWaitMs: 5000 });
    await until_(() => existsSync(join(repo, '.devloop/verify.lock')));
    edit(repo, r => { r.history.push({ at: r.history.at(-1)!.at, from: 'VERIFY', to: 'IMPLEMENT', reason: 'x' }); r.state = 'IMPLEMENT'; });
    rmSync(join(repo, '.devloop/record.lock'));
    expect([await waiting, calls()]).toEqual([{ code: 1, lines: ['record_state: state'] }, []]);
    const held = await at('B', 'VERIFY'); tools(`echo '{}' > .devloop/record.lock\n${PASS}`);
    const result = await nothing(held, () => verify(held, { recordWaitMs: 200 }), 2, ['lock_held: .devloop/record.lock', LOG]);
    expect(logText(held, result)).toContain('7 passed');
  });
  it('a timeout stops the whole group, keeps each log and writes nothing', async () => {
    const repo = await at('B', 'VERIFY'); tools("trap '' TERM\nsh -c 'trap \"\" TERM; echo $$ >> .devloop/pids; while :; do sleep 0.1; done' &\necho $$ >> .devloop/pids\nwait");
    for (let i = 0; i < 2; i++) await nothing(repo, () => verify(repo, { timeoutMs: 400, graceMs: 200 }), 1, ['verify_timeout', LOG]);
    const pids = readFileSync(join(repo, '.devloop/pids'), 'utf8').trim().split('\n').map(Number);
    expect([pids.length, logs(repo).length]).toEqual([4, 2]);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
  it('a child ended by a signal, and one that leaves a process behind', async () => {
    const repo = await at('B', 'VERIFY'); tools('kill -KILL $$');
    await nothing(repo, () => verify(repo), 1, ['verify_interrupted', LOG]);
    // 命令已成功結束，但仍有自己的子程序：先停止它，再寫入結果。
    tools(`(sleep 30 > /dev/null 2>&1 & echo $! > .devloop/left)\n${PASS}`);
    recorded(repo, await verify(repo, { graceMs: 2000 }), 1, []);
    expect(() => process.kill(Number(readFileSync(join(repo, '.devloop/left'), 'utf8')), 0)).toThrow();
  });
  it('a signal to the command itself ends the group first', async () => {
    const repo = await at('B', 'VERIFY'); tools('echo $$ > .devloop/pid\nwhile :; do sleep 0.1; done');
    installed(repo);
    // 子程序使用真實時鐘，所以把紀錄的時間全部移到過去。
    put(repo, RECORD, readFileSync(join(repo, RECORD), 'utf8').replace(/"2026-12-(\d\d)T/g, (_, day: string) => `"2026-11-${day === '31' ? '30' : day}T`).replace(/"2027-\d\d-\d\dT/g, '"2026-12-01T'));
    const child = spawn(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), 'verify', WP1], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', data => { out += String(data); }); child.stderr.on('data', data => { out += String(data); });
    const closed = new Promise<number | null>(resolve => { child.on('close', resolve); });
    await until_(() => out !== '' || existsSync(join(repo, '.devloop/pid')) && readFileSync(join(repo, '.devloop/pid'), 'utf8') !== '');
    expect(out).toBe('');
    child.kill('SIGTERM');
    expect([await closed, out.split('\n')[0], locals(repo), load(repo).verifications]).toEqual([1, 'verify_interrupted', [], []]);
    expect(() => process.kill(Number(readFileSync(join(repo, '.devloop/pid'), 'utf8')), 0)).toThrow();
  });
  it('npm that cannot be started', async () => {
    const repo = await at('B', 'VERIFY'), bin = temp.tempDir('devloop-bin-'), real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { PATH } }).stdout.trim();
    symlinkSync(real, join(bin, 'git')); process.env.PATH = bin;
    await nothing(repo, () => verify(repo), 2, ['verify_spawn', LOG]);
  });
  it('flakes have to be valid before anything starts', async () => {
    const repo = await at('B', 'VERIFY'), { calls } = tools();
    await nothing(repo, () => verify(repo, { flakes: [{ test: 'x' }] }), 2, ['input_invalid: 0.failures']);
    expect(calls()).toEqual([]);
  });
});

describe('devloop verify: counts and versions', () => {
  const counted = (...chunks: string[]) => { const c = counter(); chunks.forEach(chunk => { c.push(chunk); }); return c.result(); };
  it.each<[string, string[], number | null, number | null]>([
    ['normal', [SUMMARY], 2, 7], ['colours', ['\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m2 passed\x1b[39m\x1b[22m\x1b[90m (2)\x1b[39m\n\x1b[2m      Tests \x1b[22m \x1b[1m7 passed\x1b[22m (7)\n'], 2, 7],
    ['in pieces', [' Test Fi', 'les  2 pas', 'sed (2)\n     Tests  7 passed (', '7)'], 2, 7], ['with failures', [' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 6 passed (7)\n'], 2, 7],
    ['one line missing', [' Test Files  2 passed (2)\n'], 2, null], ['twice', [SUMMARY, SUMMARY], null, null], ['none', ['ok\n'], null, null], ['no total', [' Test Files  2 passed\n Tests  7 passed\n'], null, null],
  ])('%s', (_label, chunks, files_, tests) => { expect(counted(...chunks)).toEqual({ files: files_, tests }); });
  it('standard error does not count, but is kept in the log', async () => {
    const repo = await at('B', 'VERIFY'); tools(`${PASS} >&2`);
    const result = await verify(repo); recorded(repo, result, 1, []);
    expect([load(repo).verifications[0]!.files, logText(repo, result).includes('7 passed')]).toEqual([null, true]);
  });
  it('versions that are slow, long or malformed are unavailable, and do not matter', async () => {
    const repo = await at('B', 'VERIFY'); let n = 0;
    for (const [npm, python] of [['exec sleep 5', 'exit 1'], ["head -c 5000 /dev/zero | tr '\\0' 1", 'echo Python x'], ['echo not-a-version', 'echo 3.13.0']] as const) {
      tools(PASS, { npm, python });
      recorded(repo, await verify(repo, { versionMs: 300 }), ++n, []);
      expect(load(repo).verifications.at(-1)!.environment).toEqual({ node: process.version, npm: 'unavailable', python: 'unavailable' });
    }
  });
});
