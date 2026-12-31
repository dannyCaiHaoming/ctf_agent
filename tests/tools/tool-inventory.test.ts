import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatToolSummary } from '../../apps/launcher/src/tool-image.js';
import { realTempDir } from '../helpers/net.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// 工具映像盤點產生器（V26.5）。只在隔離的 python3 內載入 inventory.py：載入前先毒化所有對外入口，漏注入會立刻以
// AssertionError 失敗，因此不會執行任何外部工具、QEMU 或容器。版本號一律是三段合成值。

const MODULE = join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'docker/tool-image/inventory.py');
const temp = useTempCleanup();

/** 一次合成的工具呼叫結果；`rc` 是 Python 字面值，才能表達 `0.0`、`False` 與 `None`。 */
interface Outcome { stdout?: string; stderr?: string; rc?: string; raises?: 'missing' | 'denied' | 'timeout' | 'decode' }
type World = Record<string, Outcome>;
interface Emulator { arch: string; entry: string; available: boolean; version: string | null; bundled_sysroot: null; runtime_verified: false }
interface Tool { capability: string; entry: string; version: string | null; status: 'installed' | 'missing' | 'needs_build' }
interface Inventory {
  arch: string; offline: string; java_homes: Record<string, string>; usage: Record<string, string>; rust_crates: string;
  x86: { run: string; debug: string; sysroots: Record<string, string> };
  qemu_user_emulators: Emulator[]; summary: string; tools: Tool[];
}

const PRELUDE = `
import ast, importlib.util, json, platform, subprocess, sys

def poisoned(*args, **kwargs):
    raise AssertionError('external call without injection')

subprocess.run = subprocess.Popen = platform.machine = poisoned
request = json.loads(sys.stdin.read())
args = request['args']
spec = importlib.util.spec_from_file_location('inventory', request['module'])
inv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inv)
calls = []

def runner(world):
    """subprocess.run stand-in: outcomes by argv[0]; an unlisted tool answers with its own version line."""
    def run(argv, **kwargs):
        calls.append([argv, kwargs])
        o = world.get(argv[0], {'stdout': argv[0] + ' version 8.2.2\\n'})
        kind = o.get('raises')
        if kind == 'missing': raise FileNotFoundError(argv[0])
        if kind == 'denied': raise PermissionError(argv[0])
        if kind == 'timeout': raise subprocess.TimeoutExpired(argv, 60)
        if kind == 'decode': raise UnicodeDecodeError('utf-8', b'\\xff', 0, 1, 'synthetic')
        return subprocess.CompletedProcess(argv, ast.literal_eval(o.get('rc', '0')), o.get('stdout', ''), o.get('stderr', ''))
    return run

def emit(value):
    print(json.dumps(value))
`;

/** 執行 PRELUDE 加上 `body`，回傳原始 stdout。`-S` 排除 site-packages，證明產生器只用標準庫。 */
function pyRaw(body: string, args: unknown = {}): string {
  return execFileSync('python3', ['-B', '-I', '-S', '-X', 'utf8', '-c', `${PRELUDE}\n${body}`], {
    input: JSON.stringify({ module: MODULE, args }), encoding: 'utf8'
  });
}
const py = <T>(body: string, args: unknown = {}): T => JSON.parse(pyRaw(body, args)) as T;

const PY = '/opt/ctf-venv/bin/python3';
const JDK21 = '/usr/lib/jvm/java-21-openjdk-amd64';
const WORKING: World = {
  [PY]: { stdout: '2.31.0\n' },
  node: { stdout: 'v22.1.0\n' },
  npm: { stdout: '10.2.3\n' },
  php: { stdout: 'PHP 8.3.6 (cli)\n' },
  java: { stderr: 'openjdk version "21.0.9" 2026-10-20\n' }
};
const EMULATORS = ['qemu-aarch64', 'qemu-arm', 'qemu-mips', 'qemu-mipsel', 'qemu-riscv64'];
const ARCHES = ['aarch64', 'arm', 'mips', 'mipsel', 'riscv64'];
const absent = (...entries: string[]): World => Object.fromEntries(entries.map(e => [e, { raises: 'missing' as const }]));
const OPTIONAL_PREFIX = 'Optional qemu-user (no bundled sysroot, unverified): ';
const FIVE_LINES = [
  `Java: default=21.0.9; homes=[21=${JDK21}]; tools=[mvn, cfr, jadx, ysoserial, marshalsec, serialization-dumper]`,
  'Web runtimes: php=8.3.6 (phpggc); node=v22.1.0 (npm 10.2.3); python=[requests, bs4, lxml; pyjwt, itsdangerous, pyyaml, msgpack, protobuf, cryptography; sympy, gmpy2, z3; Crypto (pycryptodome)]',
  'CLI/files: git, sqlite3, rg, openssl, jq, file, xxd, curl, socat, 7z',
  'Compiled/other: gcc, g++, go, rustc, cargo | r2, gdb-multiarch, qemu-x86_64, qemu-i386, python3: pwntools, binwalk, exiftool, foremost, steghide, apktool',
  'Not installed: ghidra, dex2jar, smali, sagemath'
].join('\n');

/** 經真實解析路徑產生整份盤點；JDK 目錄固定為容器內路徑，不看宿主。 */
function collect(world: World = {}, homes: Record<string, string> = { 21: JDK21 }, machine = 'x86_64'): Inventory {
  return py<Inventory>(`
emit(inv.collect_inventory(run_fn=runner(args['world']), java_homes_fn=lambda root, probe_fn: args['homes'],
                           platform_machine=args['machine']))`, { world: { ...WORKING, ...world }, homes, machine });
}

describe('inventory generator: structure', () => {
  it('fails at once when an external call is not injected', () => {
    const outcomes = py<string[]>(`
def attempt(fn):
    try:
        fn()
        return 'ran'
    except AssertionError as error:
        return str(error)
emit([attempt(lambda: inv.probe(['git', '--version'])), attempt(lambda: inv.probe_strict(['qemu-arm', '--version'])),
      attempt(inv.probe_optional_qemu_emulators), attempt(inv.collect_inventory), attempt(inv.main),
      attempt(lambda: inv.collect_inventory(run_fn=runner({}), java_homes_fn=lambda root, probe_fn: {}))])`);
    expect(outcomes).toEqual(Array(6).fill('external call without injection'));
  });

  it('keeps the required lists and declares five sorted optional emulators apart from them', () => {
    const shape = py<{ tools: string[]; needsBuild: string[]; optional: [string, string, string[]][]; immutable: boolean }>(`
emit({'tools': [t[1] for t in inv.TOOLS], 'needsBuild': [t[1] for t in inv.NEEDS_BUILD],
      'optional': inv.OPTIONAL_QEMU_USER_EMULATORS, 'immutable': isinstance(inv.OPTIONAL_QEMU_USER_EMULATORS, tuple)})`);
    expect(shape.tools).toHaveLength(53);
    expect(shape.tools).toEqual(expect.arrayContaining(['ysoserial', 'marshalsec', 'serialization-dumper', 'phpggc']));
    expect(shape.tools).toEqual(expect.arrayContaining(['qemu-x86_64', 'qemu-i386']));
    expect(shape.needsBuild).toEqual(['ghidra', 'dex2jar', 'smali', 'sagemath']);
    expect(shape.immutable).toBe(true);
    expect(shape.optional).toEqual(EMULATORS.map((entry, i) => [ARCHES[i], entry, [entry, '--version']]));
    expect(EMULATORS).toEqual([...EMULATORS].sort());
    expect(shape.tools.filter(entry => EMULATORS.includes(entry))).toEqual([]);
  });

  it('adds only the new field and usage key to the existing inventory', () => {
    const inventory = collect();
    expect(Object.keys(inventory).sort()).toEqual(
      ['arch', 'java_homes', 'offline', 'qemu_user_emulators', 'rust_crates', 'summary', 'tools', 'usage', 'x86']);
    expect(inventory.offline).toBe('Tools run without network access; no package can be installed while solving.');
    expect(inventory.x86).toEqual({
      run: 'qemu-x86_64 -L <sysroot> <program> (qemu-i386 for 32-bit)',
      debug: 'qemu-x86_64 -g <port> ... with gdb-multiarch',
      sysroots: { x86_64: '/usr/x86_64-linux-gnu', i386: '/usr/i686-linux-gnu' }
    });
    const { qemu_user: qemuUser, deser_tools: deserTools, ...usage } = inventory.usage;
    expect(usage).toEqual({
      java_versions: 'Default java/javac is listed in java; use <java_homes[ver]>/bin/javac|java or `--release 8|17` to match target bytecode.',
      java_decompile: 'Decompile .class/.jar with `cfr <jar> --outputdir work/<dir>` or `jadx -d work/<dir> <jar>` inside work/.',
      maven_offline: 'When /opt/ctf-deps/maven and global Maven settings.xml are mounted, run `mvn -o`; otherwise pass classpath jars with `javac -cp`.'
    });
    for (const layer of ['available', 'bundled_sysroot: null', 'runtime_verified: false']) expect(qemuUser).toContain(layer);
    // 邊界詞：JDK 8 預設、僅離線、不得起監聽、phar.readonly=0、輸出經宿主 ctf_http_request 送出。
    for (const word of ['JDK 8', 'offline', 'no inbound LDAP/RMI listener', 'phar.readonly=0', 'ctf_http_request']) expect(deserTools).toContain(word);
    expect(inventory.tools).toHaveLength(57);
    expect(inventory.tools.filter(t => EMULATORS.includes(t.entry))).toEqual([]);
    expect(inventory.qemu_user_emulators).toEqual(EMULATORS.map((entry, i) => ({
      arch: ARCHES[i], entry, available: true, version: `${entry} version 8.2.2`, bundled_sysroot: null, runtime_verified: false
    })));
  });

  it.each(['x86_64', 'aarch64'])('reports the injected machine %s', machine => {
    expect(collect({}, {}, machine).arch).toBe(machine);
  });
});

// 每列：[說明, qemu-arm 的呼叫結果, 期望版本行；null 表示不可用]。
const LONG_DIGITS = `qemu-arm version 8.${'1'.repeat(160 - 'qemu-arm version 8.'.length)}`;
const LONG_NOTE = `qemu-arm version 8.2.2 (${'d'.repeat(300)})`;
const STRICT_CASES: [string, Outcome, string | null][] = [
  ['its own version line', { stdout: 'qemu-arm version 8.2.2\n' }, 'qemu-arm version 8.2.2'],
  ['the first of several lines', { stdout: 'qemu-arm version 8.2.2\nCopyright (c) synthetic\n' }, 'qemu-arm version 8.2.2'],
  ['a distribution note', { stdout: 'qemu-arm version 8.2.2 (Debian 1:8.2.2+ds-0synthetic1)\n' }, 'qemu-arm version 8.2.2 (Debian 1:8.2.2+ds-0synthetic1)'],
  ['a note without a space', { stdout: 'qemu-arm version 8.2.2(synthetic)' }, 'qemu-arm version 8.2.2(synthetic)'],
  ['a release candidate', { stdout: 'qemu-arm version 9.0.0-rc1' }, 'qemu-arm version 9.0.0-rc1'],
  ['leading blank lines', { stdout: '\n  \n\nqemu-arm version 8.2.2\n' }, 'qemu-arm version 8.2.2'],
  ['the generic prefix', { stdout: 'QEMU emulator version 8.2.2\n' }, 'QEMU emulator version 8.2.2'],
  ['a warning on stderr', { stdout: 'qemu-arm version 8.2.2\n', stderr: 'warning: synthetic\n' }, 'qemu-arm version 8.2.2'],
  ['a long note, cut to 160', { stdout: LONG_NOTE }, LONG_NOTE.slice(0, 160)],
  ['exactly 160 characters', { stdout: LONG_DIGITS }, LONG_DIGITS],
  ['a version broken at character 161', { stdout: `${LONG_DIGITS}x` }, null],
  ['a version broken beyond the cut', { stdout: `${LONG_DIGITS}${'1'.repeat(40)}_` }, null],
  ...['1', '2', '126', '127', '-9', 'False', 'None', '0.0'].map((rc): [string, Outcome, null] =>
    [`return code ${rc}`, { stdout: 'qemu-arm version 8.2.2\n', rc }, null]),
  ['a timeout', { raises: 'timeout' }, null],
  ['a missing entry', { raises: 'missing' }, null],
  ['a permission error', { raises: 'denied' }, null],
  ['undecodable output', { raises: 'decode' }, null],
  ['empty stdout', {}, null],
  ['blank stdout', { stdout: ' \n\t\n' }, null],
  ['stderr only', { stderr: 'qemu-arm version 8.2.2\n' }, null],
  ['a usage line', { stdout: 'usage: qemu-arm [options] program\n' }, null],
  ['a usage line naming a version', { stdout: 'usage: qemu-arm version 8.2.2\n' }, null],
  ['an error naming a version', { stdout: 'error: requires version 8.2\n' }, null],
  ['another program', { stdout: 'python version 3\n' }, null],
  ['another emulator', { stdout: 'qemu-mips version 9\n' }, null],
  ['a longer emulator name', { stdout: 'qemu-armeb version 8.2.2\n' }, null],
  ['a warning before the version', { stdout: 'warning: synthetic\nqemu-arm version 8.2.2\n' }, null],
  ['no number', { stdout: 'qemu-arm version unknown\n' }, null],
  ['a number running into text', { stdout: 'qemu-arm version 8.2.2beta\n' }, null]
];

describe('inventory generator: strict optional probe', () => {
  it.each(STRICT_CASES)('%s', (_name, outcome, version) => {
    const got = py<{ strict: string | null; list: Emulator[]; calls: [string[], Record<string, unknown>][] }>(`
run = runner({'qemu-arm': args})
strict = inv.probe_strict(('qemu-arm', '--version'), run)
seen = list(calls)
emit({'strict': strict, 'calls': seen,
      'list': inv.probe_optional_qemu_emulators(strict_probe_fn=lambda argv: inv.probe_strict(argv, run))})`, outcome);
    expect(got.strict).toBe(version);
    expect(got.calls).toEqual([[['qemu-arm', '--version'], { capture_output: true, text: true, timeout: 60 }]]);
    expect(got.list.map(e => e.entry)).toEqual(EMULATORS);
    // 失敗只影響這一項，且仍保留完整 6 鍵。
    expect(got.list.filter(e => e.entry !== 'qemu-arm').every(e => e.available)).toBe(true);
    expect(got.list[1]).toEqual({
      arch: 'arm', entry: 'qemu-arm', available: version !== null, version, bundled_sysroot: null, runtime_verified: false
    });
  });

  it('escapes the probed entry instead of reading it as a pattern', () => {
    expect(py(`
run = runner({'q.mu': {'stdout': 'qemu version 8.2.2'}, 'q+': {'stdout': 'q+ version 8.2.2'}})
emit([inv.probe_strict(['q.mu', '--version'], run), inv.probe_strict(['q+', '--version'], run)])`)).toEqual([null, 'q+ version 8.2.2']);
  });

  it('sorts and removes duplicates before probing each entry once', () => {
    const got = py<{ probed: string[][]; entries: string[] }>(`
probed = []
rows = [('b', 'qemu-b', ('qemu-b', '--version')), ('a', 'qemu-a', ('qemu-a', '--version')), ('b', 'qemu-b', ('qemu-b', '--version'))]
found = inv.probe_optional_qemu_emulators(rows, lambda argv: probed.append(argv) or 'ok')
emit({'probed': probed, 'entries': [e['entry'] for e in found]})`);
    expect(got).toEqual({ probed: [['qemu-a', '--version'], ['qemu-b', '--version']], entries: ['qemu-a', 'qemu-b'] });
  });

  it('treats blank and non-string probe results as unavailable', () => {
    const rows = py<[boolean, string | null][]>(`
values = iter(['', '  \\t', None, 7, True])
emit([[e['available'], e['version']] for e in inv.probe_optional_qemu_emulators(strict_probe_fn=lambda argv: next(values))])`);
    expect(rows).toEqual(Array(5).fill([false, null]));
  });

  it('leaves the tolerant probe of required tools unchanged', () => {
    const cases: [string, Outcome][] = [
      ['strace', { rc: '1', stdout: 'usage\n' }], ['strace', { rc: '2', stderr: 'strace 6.8.0\nmore' }], ['strace', {}],
      ['strace', { stdout: 'x'.repeat(200) }], ['strace', { rc: '126', stdout: 'x' }], ['strace', { rc: '127', stdout: 'x' }],
      ['strace', { raises: 'missing' }], ['strace', { raises: 'timeout' }], [PY, { rc: '1', stdout: 'x' }], [PY, { stdout: '2.31.0' }]
    ];
    expect(py(`emit([inv.probe([name], runner({name: outcome})) for name, outcome in args])`, cases))
      .toEqual(['usage', 'strace 6.8.0', '', 'x'.repeat(160), null, null, null, null, null, '2.31.0']);
  });
});

describe('inventory generator: summary', () => {
  it('appends one line naming the available emulators after the unchanged five', () => {
    const { summary } = collect();
    expect(summary).toBe(`${FIVE_LINES}\n${OPTIONAL_PREFIX}${EMULATORS.join(', ')}`);
    expect(summary.length).toBeLessThan(1500);
  });

  it('names only the emulators that passed, and drops the line when none did', () => {
    expect(collect(absent('qemu-aarch64', 'qemu-mips', 'qemu-riscv64')).summary).toBe(`${FIVE_LINES}\n${OPTIONAL_PREFIX}qemu-arm, qemu-mipsel`);
    const none = collect(absent(...EMULATORS));
    expect(none.summary).toBe(FIVE_LINES);
    expect(none.qemu_user_emulators.map(e => [e.entry, e.available, e.version])).toEqual(EMULATORS.map(e => [e, false, null]));
    expect(none.tools.filter(t => t.status === 'missing')).toEqual([]);
  });

  it('keeps the two-argument call and orders the entries itself', () => {
    const got = py<string[]>(`
rows = [{'entry': e, 'available': a} for e, a in (('qemu-mips', True), ('qemu-x', False), ('qemu-arm', True))]
emit([inv.compact_summary([], {}), inv.compact_summary([], {}, rows)])`);
    expect(got[0]!.split('\n')).toHaveLength(5);
    expect(got[1]).toBe(`${got[0]}\n${OPTIONAL_PREFIX}qemu-arm, qemu-mips`);
  });

  it('lists a missing required tool the same way with and without optional emulators', () => {
    for (const optional of [{}, absent(...EMULATORS)]) {
      const inventory = collect({ ...optional, strace: { rc: '127' } });
      expect(inventory.tools.filter(t => t.status === 'missing').map(t => t.entry)).toEqual(['strace']);
      expect(inventory.summary.split('\n')[4]).toBe('Not installed: strace, ghidra, dex2jar, smali, sagemath');
    }
  });

  // 四個反序列化工具任一缺失時，必須降級成 missing 並從能力行掉出來，而不是讓摘要宣稱它可用。
  it.each([
    ['ysoserial', 'tools=[mvn, cfr, jadx, marshalsec, serialization-dumper]', 'php=8.3.6 (phpggc)'],
    ['marshalsec', 'tools=[mvn, cfr, jadx, ysoserial, serialization-dumper]', 'php=8.3.6 (phpggc)'],
    ['serialization-dumper', 'tools=[mvn, cfr, jadx, ysoserial, marshalsec]', 'php=8.3.6 (phpggc)'],
    ['phpggc', 'tools=[mvn, cfr, jadx, ysoserial, marshalsec, serialization-dumper]', 'php=8.3.6;']
  ])('degrades when %s is missing', (entry, javaTools, php) => {
    const inventory = collect(absent(entry));
    expect(inventory.tools.filter(t => t.status === 'missing').map(t => t.entry)).toEqual([entry]);
    const lines = inventory.summary.split('\n');
    expect(lines[0]).toContain(javaTools);
    expect(lines[1]).toContain(php);
    expect(lines[4]).toBe(`Not installed: ${entry}, ghidra, dex2jar, smali, sagemath`);
  });

  const LINE = `\n${OPTIONAL_PREFIX}${EMULATORS.join(', ')}`;
  /** 用 JDK 路徑把五行摘要補到剛好 `units` 個 UTF-16 code unit。 */
  const paddedHome = (world: World, units: number, astral = 0): Record<string, string> => {
    const bare = collect({ ...world, ...absent(...EMULATORS) }, { 21: '' }).summary.length;
    return { 21: '😀'.repeat(astral) + 'j'.repeat(units - bare - 2 * astral) };
  };

  it.each([['BMP only', 0], ['with non-BMP characters', 40]])('appends at 1499 code units and omits at 1500: %s', (_name, astral) => {
    const fits = collect({}, paddedHome({}, 1499 - LINE.length, astral)).summary;
    expect(fits).toHaveLength(1499);
    expect(fits.endsWith(LINE)).toBe(true);

    const home = paddedHome({}, 1500 - LINE.length, astral);
    const over = collect({}, home);
    expect(over.summary).toHaveLength(1500 - LINE.length);
    expect(over.summary).toBe(collect(absent(...EMULATORS), home).summary);
    // 被省略的只有摘要行，詳細狀態仍在陣列中。
    expect(over.qemu_user_emulators.every(e => e.available)).toBe(true);
  });

  // 四個工具的版本字串都是 160 字元，加上長 JDK 目錄名；五行本身合格，附加後會超限。
  const LONG_VERSIONS: World = {
    node: { stdout: 'n'.repeat(160) },
    npm: { stdout: 'm'.repeat(160) },
    php: { stdout: `PHP ${'p'.repeat(156)}` },
    java: { stderr: `openjdk version "${'v'.repeat(142)}"` }
  };
  it.each([1396, 1468])('never pushes a %i unit summary with long versions and JDK names past the limit', units => {
    const home = paddedHome(LONG_VERSIONS, units);
    const { summary } = collect(LONG_VERSIONS, home);
    expect(summary).toHaveLength(units);
    expect(summary).toBe(collect({ ...LONG_VERSIONS, ...absent(...EMULATORS) }, home).summary);
  });

  it('returns five lines that are already over the limit as they are', () => {
    const home = paddedHome({}, 1700);
    const { summary } = collect({}, home);
    expect(summary).toHaveLength(1700);
    expect(summary).toBe(FIVE_LINES.replace(JDK21, home[21]!));
  });
});

describe('inventory generator: JDK discovery and CLI', () => {
  it('finds working JDK directories under the given root only', () => {
    const root = realTempDir(temp, 'inventory-jvm-');
    for (const name of ['java-21-openjdk-amd64', 'java-8-openjdk-amd64', 'java-17-openjdk-amd64', 'unrelated']) mkdirSync(join(root, name));
    symlinkSync(join(root, 'java-21-openjdk-amd64'), join(root, 'java-11-openjdk-amd64'));
    const got = py<Record<'direct' | 'collected' | 'none', Record<string, string>>>(`
import os
broken = os.path.join(args, 'java-17-openjdk-amd64', 'bin', 'java')
run = runner({broken: {'raises': 'missing'}})
emit({'direct': inv.probe_java_homes(args, lambda argv: inv.probe(argv, run)),
      'collected': inv.collect_inventory(run_fn=run, platform_machine='x86_64', jvm_root=args)['java_homes'],
      'none': inv.probe_java_homes(os.path.join(args, 'absent'))})`, root);
    const homes = { 8: join(root, 'java-8-openjdk-amd64'), 21: join(root, 'java-21-openjdk-amd64') };
    expect(got).toEqual({ direct: homes, collected: homes, none: {} });
  });

  // 執行整個腳本（`__main__`），JDK 根目錄視為不存在，其餘入口用合成結果。
  const CLI = `
import os, runpy
subprocess.run = runner(args)
platform.machine = lambda: 'x86_64'
os.path.isdir = lambda path: False
`;
  it('prints exactly one indented JSON document with non-ASCII text unescaped', () => {
    const world: World = { ...WORKING, node: { stdout: 'v22.1.0-合成😀\n' }, 'qemu-mips': { raises: 'missing' } };
    const raw = pyRaw(`${CLI}\nrunpy.run_path(request['module'], run_name='__main__')`, world);
    const viaMain = pyRaw(`${CLI}\ninv.main()`, world);
    const expected = py<Inventory>(`${CLI}\nemit(inv.collect_inventory())`, world);
    expect(raw).toBe(viaMain);
    expect(JSON.parse(raw)).toEqual(expected);
    expect(raw.startsWith('{\n "arch": "x86_64",\n')).toBe(true);
    expect(raw.endsWith('\n}\n')).toBe(true);
    expect(raw).toContain('v22.1.0-合成😀');
    expect(raw).not.toMatch(/\\u[0-9a-f]{4}/i);
  });
});

describe('formatToolSummary on generated inventories', () => {
  const mounts = [{ source: '/srv/synthetic-host/maven', target: '/opt/ctf-deps/maven' }];
  const NOTE = 'Mounted deps: /opt/ctf-deps/maven';

  it.each<[string, string[]]>([['all', []], ['some', ['qemu-arm', 'qemu-riscv64']], ['none', EMULATORS]])('%s available', (_name, gone) => {
    const left = EMULATORS.filter(e => !gone.includes(e));
    const text = formatToolSummary(collect(absent(...gone)), mounts);
    expect(text).toBe([FIVE_LINES, ...(left.length ? [`${OPTIONAL_PREFIX}${left.join(', ')}`] : []), NOTE].join('\n'));
    expect(text).not.toContain('/srv/synthetic-host');
  });

  it('accepts an image built before the new fields existed', () => {
    const { qemu_user_emulators: _emulators, usage, ...rest } = collect(absent(...EMULATORS));
    const { qemu_user: _qemuUser, deser_tools: _deserTools, ...oldUsage } = usage;
    const old = { ...rest, usage: oldUsage };
    expect(JSON.stringify(old)).not.toMatch(/qemu_user|deser_tools/);
    expect(formatToolSummary(old, mounts)).toBe(`${FIVE_LINES}\n${NOTE}`);
    const { summary: _summary, ...older } = old;
    expect(formatToolSummary(older)).toBe('Tool image ready: general(13), compile(5), web(11), crypto(3), misc(7), pwn-reverse(13), mobile(1)');
  });
});
