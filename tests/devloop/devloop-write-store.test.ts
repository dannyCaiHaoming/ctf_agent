import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { execute } from '../../scripts/devloop/main.js';
import { createDevloopWriteDriver } from './helpers/devloop-write-driver.js';
import { CHALLENGE, installed, put, RECORD, REPO, snapshot, temp, WP1 } from './helpers/devloop-repo.js';

// V31 §7.3：寫入的中斷、恢復、鎖與檔案系統安全。
// 全部在臨時倉庫執行；驅動與停點模板在 helpers/devloop-write-driver.ts。

const driver = createDevloopWriteDriver(temp);
const { now, IN, OTHER_LEDGER, JOURNAL, run, write, rec, load, ledger, ok, to, verify, files, refuses, early, locals, two, copyOf, interruptedAt } = driver;
afterEach(() => driver.restorePath());
afterAll(() => driver.disposeTemplates());

// ---------- §7.3：中斷與寫入安全 ----------

describe('devloop store: interruption and recovery', () => {
  it.each(['review', 'land', 'exposure'] as const)('%s: every point either never happened or can be completed', async kind => {
    const { repo, argv } = await two(kind), points: string[] = [], start = files(repo), finishedRepo = copyOf(repo);
    driver.bumpMinute();
    const when = now();
    expect(execute(argv, { root: finishedRepo, now: when, probe: point => { points.push(point); } }).code).toBe(0);
    const targets = kind === 'exposure' ? 2 : 3, end = files(finishedRepo), renamed = Array.from({ length: targets }, (_, i) => `renamed:${i + 1}`);
    expect(points).toEqual([...Array.from({ length: targets }, (_, i) => `temp:${i}`), 'journal', 'publish', 'published', ...renamed, 'finish', 'cleanup']);
    expect(locals(finishedRepo)).toEqual([]);
    for (const point of points) {
      const broken = interruptedAt(copyOf(repo), argv, point, when), before = files(broken), status = run(broken, 'status');
      if (['published', ...renamed, 'finish'].includes(point)) {
        expect(status.code, point).toBe(2);
        expect(status.lines.filter(line => line.includes('transaction_incomplete')), point).toHaveLength(targets);
        ok(run(broken, 'record', 'recover'));
        expect(files(broken), point).toEqual(end);
      } else {
        expect(status, point).toMatchObject({ code: 0 });
        expect(status.lines.filter(line => line.startsWith('提醒 transaction_orphan: .devloop/tx-')), point).toHaveLength(1);
        expect(files(broken), point).toEqual(point === 'cleanup' ? end : start);
        expect(ok(run(broken, 'record', 'recover')).lines, point).toEqual([expect.stringMatching(/^removed: \.devloop\/tx-[0-9a-f]{16}$/)]);
        expect(files(broken), point).toEqual(before);
      }
      expect(locals(broken), point).toEqual([]);
      expect(run(broken, 'record', 'recover'), point).toEqual({ code: 0, lines: ['nothing_to_recover'] });
      expect(run(broken, 'status').code, point).toBe(0);
    }
  });
  it('recovery itself may be interrupted, and orphans do not block other commands', async () => {
    const { repo, argv } = await two('review'), first = interruptedAt(copyOf(repo), argv, 'renamed:1'), again = interruptedAt(first, ['record', 'recover'], 'renamed:1');
    ok(run(again, 'record', 'recover'));
    expect(load(again).state).toBe('OBSERVE_ONLY');
    const orphan = interruptedAt(copyOf(repo), argv, 'publish');
    driver.bumpMinute();
    ok(execute(argv, { root: orphan, now: now() }));
    expect(locals(orphan)).toHaveLength(1);
    expect(run(orphan, 'status').code).toBe(0);
  });
  it('while incomplete, nothing else runs; a left-over lock stops the recovery', async () => {
    const { repo, argv } = await two('review'), broken = interruptedAt(repo, argv, 'renamed:1'), line = [`transaction_incomplete: ${JOURNAL}`];
    refuses(broken, () => run(broken, 'gate', WP1, 'OBSERVE_ONLY'), line, 2);
    refuses(broken, () => run(broken, ...argv), line, 2);
    refuses(broken, () => run(broken, 'brief', WP1, '--input', IN), line, 2);
    expect(await verify(broken)).toEqual({ code: 2, lines: line });
    put(broken, '.devloop/record.lock', '{}');
    refuses(broken, () => run(broken, 'record', 'recover'), ['lock_held: .devloop/record.lock'], 2);
    expect(run(broken, 'status').lines).toContain('提醒 lock_held: .devloop/record.lock');
    expect(existsSync(join(broken, '.devloop/record.lock'))).toBe(true);
  });
  it('a damaged description, a third version and a damaged temporary file change nothing', async () => {
    const { repo, argv } = await two('review'), broken = interruptedAt(repo, argv, 'renamed:1'), journal = readFileSync(join(broken, JOURNAL), 'utf8'), value = JSON.parse(journal) as { id: string; targets: Array<{ path: string }> };
    const whole = (repo_: string) => snapshot(repo_).filter(line => !line.startsWith('.git/'));
    const recovery = (change: (copy: string) => void, line: string) => { const copy = copyOf(broken); change(copy); const before = whole(copy); expect(run(copy, 'record', 'recover')).toEqual({ code: 2, lines: [line] }); expect(whole(copy)).toEqual(before); return copy; };
    for (const text of ['', journal.slice(0, journal.length / 2), '{}', JSON.stringify({ ...value, extra: 1 }), JSON.stringify({ ...value, targets: [{ ...value.targets[0], path: 'docs/other.md' }] })]) {
      const copy = recovery(c => put(c, JOURNAL, text), `transaction_invalid: ${JOURNAL}`);
      expect(run(copy, 'status')).toMatchObject({ code: 2 });
      // 描述損壞時不知道暫存目錄屬於誰，所以也不把它當成可清除的殘留。
      expect(run(copy, 'status').lines.join('\n')).not.toContain('transaction_orphan');
      expect(run(copy, 'gate', WP1, 'OBSERVE_ONLY')).toEqual({ code: 2, lines: [`transaction_invalid: ${JOURNAL}`] });
    }
    const [done, next] = value.targets.map(target => target.path) as [string, string], tx = `.devloop/tx-${value.id}`;
    recovery(c => put(c, done, '{}'), `transaction_conflict: ${done}`);
    recovery(c => put(c, next, '{}'), `transaction_conflict: ${next}`);
    recovery(c => rmSync(join(c, tx, '1.json')), `transaction_conflict: ${next}`);
    recovery(c => put(c, `${tx}/1.json`, '{}'), `transaction_conflict: ${next}`);
    // 前面的目標可以完成，也不能只完成一部分。
    recovery(c => rmSync(join(c, tx, '2.json')), `transaction_conflict: ${RECORD}`);
  });
  it('a killed process leaves the same state as the simulated one', async () => {
    const { repo, argv } = await two('review'), script = join(temp.tempDir('devloop-kill-'), 'kill.ts');
    writeFileSync(script, `import { execute } from ${JSON.stringify(pathToFileURL(join(REPO, 'scripts/devloop/main.ts')).href)};\nexecute(${JSON.stringify(argv)}, { root: ${JSON.stringify(repo)}, now: new Date(${now().getTime()}), probe: point => { if (point === 'renamed:2') process.kill(process.pid, 'SIGKILL'); } });\n`);
    const child = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: REPO, encoding: 'utf8' });
    expect([child.signal, child.stderr]).toEqual(['SIGKILL', '']);
    expect(locals(repo)).toEqual(expect.arrayContaining(['record.lock', 'transaction.json']));
    refuses(repo, () => run(repo, 'record', 'recover'), ['lock_held: .devloop/record.lock'], 2);
    rmSync(join(repo, '.devloop/record.lock'));
    ok(run(repo, 'record', 'recover'));
    expect([load(repo).state, ledger(repo).events.length, ledger(repo, OTHER_LEDGER).events.length, locals(repo)]).toEqual(['OBSERVE_ONLY', 2, 2, []]);
  });
});

describe('devloop store: writing safely', () => {
  const SKIP = process.platform !== 'linux' || process.getuid?.() === 0;
  const move = { to: 'TRIAGE', reason: 'x' };
  /** 子程序使用真實時鐘；案例的時間若晚於現在，會先因時間倒退被拒。 */
  const past = (repo: string) => put(repo, RECORD, readFileSync(join(repo, RECORD), 'utf8').replaceAll('2026-12-26T', '2026-12-20T'));
  it('modes are fixed whatever the umask is', () => {
    const repo = early('SIGNAL'), mask = process.umask(0o077);
    try { to(repo, 'TRIAGE'); } finally { process.umask(mask); }
    const mode = (path: string) => (statSync(join(repo, path)).mode & 0o777).toString(8);
    expect([mode(RECORD), locals(repo)]).toEqual(['644', []]);
    rmSync(join(repo, '.devloop'), { recursive: true });
    const seen: string[] = [], other = early('SIGNAL'); write(other, move);
    driver.bumpMinute();
    ok(execute(['record', WP1, 'transition', '--input', IN], { root: other, now: now(), probe: point => { if (point === 'published') for (const name of readdirSync(join(other, '.devloop'), { recursive: true }) as string[]) if (/lock|transaction|^tx-/.test(name)) seen.push((statSync(join(other, '.devloop', name)).mode & 0o777).toString(8)); } }));
    expect(new Set(seen)).toEqual(new Set(['600', '700']));
  });
  it('links on any layer, special files and a replaced directory are refused', () => {
    for (const path of ['.devloop', 'docs/superpowers/work', 'docs/superpowers/work/signals', 'docs/superpowers']) {
      const repo = early('SIGNAL'), outside = join(temp.tempDir('devloop-outside-'), 'x');
      write(repo, move);
      renameSync(join(repo, path), outside); symlinkSync(outside, join(repo, path));
      const before = snapshot(outside);
      expect(run(repo, 'record', WP1, 'transition', '--input', IN).code, path).toBe(2);
      expect(snapshot(outside), path).toEqual(before);
    }
    const special = early('SIGNAL'); write(special, move);
    rmSync(join(special, RECORD)); mkdirSync(join(special, RECORD));
    expect(run(special, 'record', WP1, 'transition', '--input', IN).code).toBe(2);
    // 途中被換成內容相同的另一個目錄。
    const repo = early('SIGNAL'), work = join(repo, 'docs/superpowers/work'); write(repo, move);
    driver.bumpMinute();
    const result = execute(['record', WP1, 'transition', '--input', IN], { root: repo, now: now(), probe: point => { if (point === 'journal') { cpSync(work, `${work}-2`, { recursive: true }); rmSync(work, { recursive: true }); renameSync(`${work}-2`, work); } } });
    expect([result, load(repo).state, locals(repo)]).toEqual([{ code: 2, lines: ['path_changed: docs/superpowers/work'] }, 'SIGNAL', []]);
  });
  it.skipIf(SKIP)('a rename that fails before anything changed is undone', () => {
    const repo = early('SIGNAL'), work = join(repo, 'docs/superpowers/work'), before = files(repo); write(repo, move);
    driver.bumpMinute();
    try { expect(execute(['record', WP1, 'transition', '--input', IN], { root: repo, now: now(), probe: point => { if (point === 'published') chmodSync(work, 0o555); } })).toEqual({ code: 2, lines: ['file_unwritable: docs/superpowers/work'] }); } finally { chmodSync(work, 0o755); }
    expect([files(repo), locals(repo)]).toEqual([before, []]);
  });
  it('a target on another device is refused before anything is published', () => {
    const repo = early('SIGNAL'), dir = temp.tempDir('devloop-device-'), hook = join(dir, 'hook.cjs'); write(repo, move);
    // 沒有權限掛載檔案系統，所以在子程序中只改 signals/ 回報的裝置編號。
    writeFileSync(hook, "const fs = require('node:fs'), { syncBuiltinESMExports } = require('node:module'), real = fs.lstatSync;\nfs.lstatSync = (path, ...rest) => { const stat = real(path, ...rest); if (String(path).endsWith('/docs/superpowers/work')) stat.dev += 1; return stat; };\nsyncBuiltinESMExports();\n");
    past(repo); installed(repo);
    const before = files(repo), child = spawnSync(process.execPath, ['--require', hook, join(repo, 'scripts/devloop/run.mjs'), 'record', WP1, 'transition', '--input', IN], { cwd: repo, encoding: 'utf8' });
    expect([child.status, child.stderr, files(repo), locals(repo)]).toEqual([2, 'work_filesystem: docs/superpowers/work\n', before, []]);
  });
  it('of two processes writing at once, exactly one succeeds', async () => {
    const repo = early('SIGNAL'); write(repo, move); past(repo); installed(repo);
    const start = () => new Promise<[number | null, string]>(resolve => { const child = spawn(process.execPath, [join(repo, 'scripts/devloop/run.mjs'), 'record', WP1, 'transition', '--input', IN], { stdio: ['ignore', 'ignore', 'pipe'] }); let err = ''; child.stderr.on('data', data => { err += String(data); }); child.on('close', code => { resolve([code, err]); }); });
    const results = await Promise.all([start(), start(), start()]);
    expect(results.filter(([code]) => code === 0), JSON.stringify(results)).toHaveLength(1);
    expect([load(repo).history.length, locals(repo)]).toEqual([2, []]);
  });
  it('each leak rule stops the write without showing the content; times never go back', () => {
    const samples: Array<[string, string]> = [['absolute_path', '見 /srv/data/x'], ['home_path', ['見 ', 'home', 'user'].join('/')], ['file_url', ['file', '///x'].join(':')], ['session_id', ['ses', 'abcdef123456'].join('_')], ['url_host', 'https://a.example.test/x'], ['ip', '192.0.2.10'], ['flag', ['flag{', 'synthetic}'].join('')], ['secret', `api_key=${'a'.repeat(12)}`], ['secret_strict', `sk-${'a'.repeat(20)}`], ['challenge_name', CHALLENGE]];
    const repo = early('SIGNAL'), before = files(repo);
    for (const [code, reason] of samples) {
      const result = rec(repo, 'transition', { ...move, reason });
      expect([result.code, result.lines.includes(`record_leak: ${code}`), result.lines.every(line => /^record_leak: [a-z_]+$/.test(line)), files(repo)], code).toEqual([1, true, true, before]);
    }
    // 過長的文字在結構層就先被拒，不會走到洩漏規則。
    refuses(repo, () => rec(repo, 'transition', { ...move, reason: '長'.repeat(2001) }), ['input_invalid: reason'], 2);
    const at_ = driver.getMinute();
    to(repo, 'TRIAGE'); driver.bumpMinute(-1); to(repo, 'ROOT_REVIEW');
    expect(new Set(load(repo).history.slice(1).map(x => x.at)).size).toBe(1);
    driver.setMinute(at_ - 5);
    for (const result of [rec(repo, 'transition', { to: 'TRIAGE', reason: 'x' }), rec(repo, 'base')]) expect(result).toEqual({ code: 1, lines: ['clock_backwards: history'] });
    driver.setMinute(at_ + 5);
  });
});
