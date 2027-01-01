import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TempCleanup } from './temp-cleanup.js';

/**
 * 放在 PATH 最前面的假 `docker`：記錄 argv、以標記檔代表容器。容器內的管理腳本（送訊號、清 pid 檔）一律不在宿主執行，
 * 只有 job 指定的 argv 在它的 work 目錄裡跑。只能證明命令與所有權接線，不能證明真實容器的回收效果。
 */
const SCRIPT = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const dir = __dirname, argv = process.argv.slice(2), live = name => path.join(dir, 'live', name);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(argv) + '\\n');
const out = text => { process.stdout.write(text + '\\n'); process.exit(0); };
const fail = (text, code) => { process.stderr.write(text + '\\n'); process.exit(code || 1); };
const command = argv[0];
if (command === 'image') out(argv[3] === '{{.Id}}' ? 'sha256:' + 'f'.repeat(64) : 'linux/amd64');
if (command === 'run' && argv[1] === '-d') { const name = argv[argv.indexOf('--name') + 1]; fs.writeFileSync(live(name), ''); out(name); }
if (command === 'run' && argv.includes('cat')) out('{"summary":"fake tools"}');
if (command === 'run') {
  if (fs.existsSync(path.join(dir, 'hold-scans'))) { fs.writeFileSync(path.join(dir, 'scanning'), ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000); }
  const scan = path.join(dir, 'scan.json');
  const answer = () => out(fs.existsSync(scan) ? fs.readFileSync(scan, 'utf8') : '{"files":[],"poms":[],"texts":[],"skipped":0}');
  const slow = path.join(dir, 'stubborn.json');
  if (!fs.existsSync(slow)) answer();
  const { match, ms } = JSON.parse(fs.readFileSync(slow, 'utf8'));
  const log = event => fs.appendFileSync(path.join(dir, 'runs.jsonl'), JSON.stringify({ event, pid: process.pid, argv }) + '\\n');
  const finish = () => { log('exit'); answer(); };
  // 只有第一個命中的容器賴著不走。
  const claim = () => { try { fs.writeFileSync(path.join(dir, 'held'), '', { flag: 'wx' }); return true; } catch { return false; } };
  if (!argv.some(a => a.includes(match)) || !claim()) { log('start'); finish(); }
  const writable = argv.filter((a, i) => argv[i - 1] === '-v' && !a.endsWith(':ro')).map(a => a.slice(0, a.lastIndexOf(':')));
  let chunk = 0;
  const write = () => { for (const root of writable) { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'chunk-' + chunk++), ''); } };
  // 忽略 SIGTERM：收到後仍持續寫 ms 毫秒才自己退出。從收到訊號起算，中止的快慢不影響結果；一直沒收到則 10 秒後放棄。
  process.on('SIGTERM', () => { log('sigterm'); setTimeout(finish, ms); });
  write();
  log('start');
  setInterval(write, 20);
  setTimeout(finish, 10_000);
}
if (command === 'exec') {
  if (argv[1] !== '-w') process.exit(1);
  const job = argv.slice(argv.indexOf('/bin/sh') + 4);
  process.exit(spawnSync(job[0], job.slice(1), { cwd: argv[2], stdio: 'inherit' }).status ?? 1);
}
if (command === 'rm') {
  const marker = path.join(dir, 'fail-rm'), fragment = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
  const names = argv.slice(2), stuck = names.filter(name => fragment && name.includes(fragment));
  const slow = path.join(dir, 'slow-rm.json');
  if (fs.existsSync(slow)) {
    const { match, ms } = JSON.parse(fs.readFileSync(slow, 'utf8'));
    // 只拖第一次命中的移除。
    const claim = () => { try { fs.writeFileSync(path.join(dir, 'slowed'), '', { flag: 'wx' }); return true; } catch { return false; } };
    if (names.some(name => name.includes(match)) && claim()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
  for (const name of names) if (!stuck.includes(name)) fs.rmSync(live(name), { force: true });
  if (stuck.length) fail('Error response from daemon: removal failed');
  process.exit(0);
}
if (command === 'container') { const name = argv[4]; if (fs.existsSync(live(name))) out(name); fail('Error: No such container: ' + name); }
if (command !== 'run') fail('unsupported fake docker command', 2);
`;

export interface FakeRun { event: 'start' | 'sigterm' | 'exit'; pid: number; argv: string[] }

export function fakeDocker(temp: TempCleanup) {
  const dir = temp.tempDir('fake-docker-'), path = process.env.PATH;
  mkdirSync(join(dir, 'live'));
  writeFileSync(join(dir, 'docker'), SCRIPT);
  chmodSync(join(dir, 'docker'), 0o755);
  process.env.PATH = `${dir}${delimiter}${path ?? ''}`;
  temp.register(() => { process.env.PATH = path; });
  return {
    /** 假指令的路徑；能指定 `docker` 的呼叫端直接用它，不靠 PATH。 */
    bin: join(dir, 'docker'),
    calls: (): string[][] => existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) : [],
    /** 之後移除名稱含 `fragment` 的容器會失敗；空字串解除。 */
    failRemoval: (fragment: string) => writeFileSync(join(dir, 'fail-rm'), fragment),
    /** 第一次移除名稱含 `fragment` 的容器會拖 `ms` 毫秒。 */
    slowRemoval: (fragment: string, ms: number) => writeFileSync(join(dir, 'slow-rm.json'), JSON.stringify({ match: fragment, ms })),
    /** 之後的材料掃描回傳這個合成結果。 */
    scanResult: (value: unknown) => writeFileSync(join(dir, 'scan.json'), JSON.stringify(value)),
    /** 之後的材料掃描停住（直到呼叫端中止它）；`scanning()` 表示已有一個停住。 */
    holdScans: () => writeFileSync(join(dir, 'hold-scans'), ''),
    scanning: () => existsSync(join(dir, 'scanning')),
    /** 之後的一次性容器都記起訖；第一個參數含 `match` 的忽略 SIGTERM，收到後仍寫進可寫掛載 `ms` 毫秒才自己退出。 */
    stubbornRuns: (match: string, ms: number) => writeFileSync(join(dir, 'stubborn.json'), JSON.stringify({ match, ms })),
    /** `stubbornRuns` 之後的容器事件，依實際發生順序。 */
    runs: (): FakeRun[] => existsSync(join(dir, 'runs.jsonl')) ? readFileSync(join(dir, 'runs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as FakeRun) : [],
    live: (): string[] => readdirSync(join(dir, 'live'))
  };
}
