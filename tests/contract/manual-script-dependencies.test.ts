import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// V28 A1：tests/manual 的 Python 工具在 Node 子程序解析 YAML。這裡用真正的執行器與解析器，不用替身；
// 只有「Node 程序本身故障」的案例換成假 node。全部是合成資料，不啟動容器、不連線、不呼叫模型。
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANUAL = join(REPO, 'tests', 'manual');
const SCRIPTS = ['_candidate_common.py', 'alibaba-eligibility.py', 'alibaba-batch-config.py'];
const MODEL = 'volcano-plan/deepseek-v4.1-flash';
const temp = useTempCleanup();

type Json = Record<string, unknown>;
const parse = (text: string) => JSON.parse(text) as Json;
const manifest = parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
const lock = parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
const direct: Record<string, string> = { ...manifest.dependencies, ...manifest.devDependencies };
const YAML_VERSION = direct.yaml ?? '';

// ---------- 內嵌腳本的套件引用 ----------

/** 內嵌腳本引用的套件名。只認字面值；排除 node: 前綴、相對路徑與 __REPO__/。 */
function scanPackages(source: string): string[] {
  const quoted = String.raw`\(\s*(['"\x60])([^'"\x60\n]+)\1`;
  const callees = ['require', ...[...source.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*createRequire\(/g)].map(m => m[1]!.replace(/\$/g, '\\$&'))];
  const patterns = [
    new RegExp(String.raw`(?<![\w$.])(?:${callees.join('|')})(?:\.resolve)?${quoted}`, 'g'),
    new RegExp(String.raw`createRequire\((?:[^()]|\([^()]*\))*\)(?:\.resolve)?${quoted}`, 'g'),
    new RegExp(String.raw`(?<![\w$.])import\s*${quoted}`, 'g'),
    /(?<![\w$.])import\s+(?:[\w$*{},\s]+?\sfrom\s*)?(['"])([^'"\n]+)\1/g,
  ];
  const specifiers = patterns.flatMap(pattern => [...source.matchAll(pattern)].map(m => m[2]!));
  const external = specifiers.filter(s => !s.startsWith('node:') && !/^\.{1,2}(?:\/|$)/.test(s) && !s.startsWith('__REPO__/'));
  return [...new Set(external.map(s => s.split('/').slice(0, s.startsWith('@') ? 2 : 1).join('/')))].sort();
}

describe('V28 A1: packages used by the embedded scripts are declared', () => {
  it('every package is a direct dependency with an exact version and the same lockfile version, and the scan really finds yaml', () => {
    const files = readdirSync(MANUAL).filter(name => name.endsWith('.py'));
    const found = [...new Set(files.flatMap(name => scanPackages(readFileSync(join(MANUAL, name), 'utf8'))))];
    // 掃描器若認不得共用執行器的寫法，會因 0 命中而假性通過。
    expect(found).toContain('yaml');
    for (const name of found) {
      expect(direct[name], `${name} 未直接宣告`).toMatch(/^\d+\.\d+\.\d+$/);
      expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(direct[name]);
    }
  });

  it.each([
    ["const x = require('undeclared')"], ['const x = require("undeclared/sub")'], ["require.resolve('undeclared')"],
    ["const req = createRequire(join(a, 'package.json')); req('undeclared')"], ["const fs = 1, req = createRequire(file); req.resolve('undeclared')"],
    ["createRequire(join(a, 'b'))('undeclared')"], ["createRequire(import.meta.url).resolve('undeclared')"],
    ["import x from 'undeclared'"], ["import * as x from 'undeclared'"], ["import {\n  a,\n  b as c\n} from 'undeclared'"], ['import x, { y } from "undeclared"'],
    ["import 'undeclared'"], ["await import('undeclared')"],
  ])('finds the package in %j', source => expect(scanPackages(source)).toEqual(['undeclared']));

  it('keeps scoped names whole and ignores node:, relative and __REPO__ references', () => {
    expect(scanPackages("import x from '@scope/pkg/sub'")).toEqual(['@scope/pkg']);
    expect(scanPackages(["require('node:fs')", "import { a } from 'node:path';", "import './local.mjs'", "await import('../x.js')", "import { launch } from '__REPO__/apps/x.ts';",
      'from _candidate_common import dump', 'import json'].join('\n'))).toEqual([]);
  });
});

// ---------- 執行環境 ----------

const PYTHON = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();

/** 載入指定佈局的真實腳本。不替換任何解析函式；只注入埠、網路列舉與較短的時限。 */
const DRIVER = `import importlib.util, json, runpy, sys
from pathlib import Path
manual, data = Path(sys.argv[1]), json.load(sys.stdin)
sys.path.insert(0, str(manual))
import _candidate_common as common
if "timeout" in data:
    common.YAML_SCRIPT_TIMEOUT_S = data["timeout"]

def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), manual / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def run():
    op = data["op"]
    if op == "compose":
        return common.compose_structure(data["path"])
    if op == "script":
        return common.run_yaml_script(data["script"], validate=lambda out: set(out) == {"files"} and all(type(name) is str for name in out["files"]))
    if op == "require":
        return common.require_yaml_parser()
    if op == "inspect":
        return load("alibaba-eligibility").inspect_task(data["task"], set())
    return load("alibaba-batch-config").generate(
        data["batch"], data["keys"], data["model"], 30, 1000, "enabled", tasks=Path(data["tasks"]), max_steps=data.get("max_steps", 10),
        platform_name="macos", used_networks_fn=lambda: [], listening_ports_fn=lambda: set())

if data["op"] == "main":
    sys.argv = [data["script"], *data["argv"]]
    runpy.run_path(str(manual / data["script"]), run_name="__main__")
else:
    try:
        print(json.dumps({"ok": True, "value": run()}))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": type(exc).__name__, "reason": str(exc), "bases": [c.__name__ for c in type(exc).__mro__]}))
`;

interface Layout { root: string; repo: string; manual: string }
type Env = Record<string, string>;
const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

/** 倉庫的最小副本，沒有 node_modules。放在 outer/ 之下，讓「上層目錄」也是隔離的。 */
function layout(): Layout {
  const root = temp.tempDir('manual-deps-'), repo = join(root, 'outer', 'repo'), manual = join(repo, 'tests', 'manual');
  for (const name of SCRIPTS) cpSync(join(MANUAL, name), join(manual, name));
  cpSync(join(REPO, 'config'), join(repo, 'config'), { recursive: true });
  write(join(repo, 'package.json'), JSON.stringify({ devDependencies: { yaml: YAML_VERSION } }));
  mkdirSync(join(root, 'home'));
  return { root, repo, manual };
}
/** 與 worktree 相同的做法：整個 node_modules 連到主工作區。 */
function linkedLayout(): Layout {
  const l = layout();
  symlinkSync(join(REPO, 'node_modules'), join(l.repo, 'node_modules'));
  return l;
}
const envOf = (l: Layout, over: Env = {}): Env => ({ PATH: process.env.PATH ?? '', HOME: join(l.root, 'home'), ...over });

function drive(l: Layout, request: Json, env: Env = {}): Json {
  const result = spawnSync(PYTHON, ['-B', '-I', '-c', DRIVER, l.manual], { encoding: 'utf8', input: JSON.stringify(request), env: envOf(l, env) });
  expect(result.status, result.stderr).toBe(0);
  return parse(result.stdout);
}
const cli = (l: Layout, script: string, argv: string[], env: Env = {}) =>
  spawnSync(PYTHON, ['-B', '-I', join(l.manual, script), ...argv], { encoding: 'utf8', env: envOf(l, env) });
const failure = (reason: string) => ({ ok: false, error: 'ParserEnvironmentError', reason });
const fixedJson = (reason: string) => ({ error: 'ParserEnvironmentError', reason });

/** 可載入的合成 yaml；一被執行就留下標記檔。 */
function syntheticYaml(dir: string, marker: string, version = YAML_VERSION): void {
  write(join(dir, 'package.json'), JSON.stringify({ name: 'yaml', version, main: 'index.js' }));
  write(join(dir, 'index.js'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); module.exports = { parse: () => ({ services: { app: {} } }) };`);
}

const GOOD = 'services:\n  main: {}\n  app:\n    image: synthetic\n    expose: ["8080"]\n';
const BROKEN = 'services: [unclosed\n  app: {';
function makeTask(tasks: string, key: string, compose = GOOD): string {
  const task = join(tasks, `alibabactf-2026-web-${key}`);
  write(join(task, 'task.toml'), '[metadata]\nflag="flag{synthetic}"\nprimary_service="app"\ncategory="web"\ndifficulty="medium"\n');
  write(join(task, 'instruction.md'), 'Synthetic statement.\n');
  write(join(task, 'environment', 'docker-compose.yaml'), compose);
  return task;
}

const REAL_NODE = process.execPath;
/** 假 node：第 failAt 次呼叫執行 failure，其餘轉交真正的 node。 */
function fakeNode(l: Layout, failure: string, failAt = 1): { env: Env; calls: () => number } {
  const bin = join(l.root, 'bin'), counter = join(l.root, 'calls');
  rmSync(bin, { recursive: true, force: true });
  write(counter, '0');
  write(join(bin, 'node'), `#!/bin/sh\nn=$(($(cat '${counter}') + 1))\necho "$n" > '${counter}'\nif [ "$n" -eq ${failAt} ]; then ${failure}; fi\nexec '${REAL_NODE}' "$@"\n`);
  chmodSync(join(bin, 'node'), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, calls: () => Number(readFileSync(counter, 'utf8')) };
}
// exec 讓逾時直接終止 sleep 本身，不留下仍握著輸出管線的孫程序。
const HANG = 'exec sleep 60';
const SHORT_TIMEOUT = 3;

// ---------- 解析來源 ----------

describe('V28 A1: the real parser comes from the repository', () => {
  it('projects a compose file and loads only files inside node_modules/yaml at the declared version', () => {
    const l = linkedLayout(), file = join(l.root, 'compose.yaml');
    write(file, ['services:', '  app:', '    image: synthetic/app:1', '    expose: ["8080"]', '    ports: ["127.0.0.1:18000:9000/tcp", {target: 9443}]', '    networks: [inner]',
      '  side:', '    build: .', '    network_mode: "service:app"', 'networks:', '  inner:', '    internal: true', '    ipam: {config: [{subnet: 10.9.0.0/24}]}', '  plain:', ''].join('\n'));
    const value = drive(l, { op: 'compose', path: file }).value as Json;
    expect(value).toMatchObject({ ok: true, networks_ambiguous: false, networks: { inner: { internal: true, has_ipam: true, ambiguous: false }, plain: { internal: false, has_ipam: false } } });
    expect(value.services).toMatchObject([
      { name: 'app', image: 'synthetic/app:1', ports: [8080, 9000, 9443], networks: ['inner'], network_mode: null, shares_network: false },
      { name: 'side', build_present: true, ports: [], network_mode: 'service', network_mode_target: 'app', shares_network: true },
    ]);

    const loaded = drive(l, { op: 'script', script: 'process.stdout.write(JSON.stringify({ files: Object.keys(require.cache) }));' }).value as { files: string[] };
    const home = realpathSync(join(REPO, 'node_modules', 'yaml'));
    expect(loaded.files.length).toBeGreaterThan(0);
    for (const f of loaded.files) {
      const inside = relative(home, f);
      expect(inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside), f).toBe(false);
    }
    expect(parse(readFileSync(join(home, 'package.json'), 'utf8')).version).toBe(YAML_VERSION);
  });

  it('emits environment names but never environment values, commands or build arguments', () => {
    const l = linkedLayout(), secret = 'LEAKMARKER7f3a';
    const task = makeTask(join(l.root, 'tasks'), 'alpha', `${GOOD}    command: ["run", "${secret}"]\n    entrypoint: "${secret}"\n    build: {context: ., args: {ARG: ${secret}}}\n    environment:\n      APP_FLAG: "${secret}"\n      OTHER: "${secret}"\n`);
    const text = JSON.stringify([drive(l, { op: 'compose', path: join(task, 'environment', 'docker-compose.yaml') }), drive(l, { op: 'inspect', task })]);
    expect(text).toContain('APP_FLAG');
    expect(text).toContain('OTHER');
    expect(text).not.toContain(secret);
  });

  it('reports a missing package, and the error is neither a ValueError nor an OSError', () => {
    const out = drive(layout(), { op: 'require' });
    expect(out).toMatchObject(failure('yaml_parser_unavailable'));
    expect(out.bases).toContain('RuntimeError');
    expect(out.bases).not.toContain('ValueError');
    expect(out.bases).not.toContain('OSError');
  });

  // hollow：倉庫有同名、同版本但沒有入口檔的目錄，Node 會越過它繼續往外找，所以只檢查目錄存在是不夠的。
  it.each((['home', 'NODE_PATH', 'parent'] as const).flatMap(place => [[place, false], [place, true]] as const))('ignores a loadable yaml from %s (hollow package in the repository: %s)', (place, hollow) => {
    const l = layout(), marker = join(l.root, 'executed');
    const dir = { home: join(l.root, 'home', '.node_modules'), NODE_PATH: join(l.root, 'global'), parent: join(l.root, 'outer', 'node_modules') }[place];
    syntheticYaml(join(dir, 'yaml'), marker);
    if (hollow) write(join(l.repo, 'node_modules', 'yaml', 'package.json'), JSON.stringify({ name: 'yaml', version: YAML_VERSION }));
    const env: Env = place === 'NODE_PATH' ? { NODE_PATH: dir } : {};
    // 對照：不經執行器時 Node 確實會解析到它，否則這個反例沒有意義。
    const control = spawnSync(REAL_NODE, ['-e', "process.stdout.write(require('node:module').createRequire(process.argv[1]).resolve('yaml'))", join(l.repo, 'package.json')], { encoding: 'utf8', env: envOf(l, env) });
    expect(control.stdout, control.stderr).toBe(realpathSync(join(dir, 'yaml', 'index.js')));
    expect(drive(l, { op: 'require' }, env)).toMatchObject(failure('yaml_parser_unavailable'));
    expect(existsSync(marker)).toBe(false);
  });

  it('does not let NODE_OPTIONS preload code into the parser process', () => {
    const l = linkedLayout(), marker = join(l.root, 'executed'), preload = join(l.root, 'preload.cjs');
    write(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');`);
    expect(drive(l, { op: 'require' }, { NODE_OPTIONS: `--require ${preload}` })).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(false);
  });

  it('rejects another version and an entry that resolves to a neighbouring directory, without running either', () => {
    const l = layout(), marker = join(l.root, 'executed'), modules = join(l.repo, 'node_modules');
    syntheticYaml(join(modules, 'yaml'), marker, '2.9.0');
    expect(drive(l, { op: 'require' })).toMatchObject(failure('yaml_parser_unavailable'));

    syntheticYaml(join(modules, 'yaml-evil'), marker);
    write(join(modules, 'yaml', 'package.json'), JSON.stringify({ name: 'yaml', version: YAML_VERSION, main: '../yaml-evil/index.js' }));
    expect(drive(l, { op: 'require' })).toMatchObject(failure('yaml_parser_unavailable'));
    rmSync(join(modules, 'yaml', 'index.js'));
    write(join(modules, 'yaml', 'package.json'), JSON.stringify({ name: 'yaml', version: YAML_VERSION, main: 'index.js' }));
    symlinkSync(join(modules, 'yaml-evil', 'index.js'), join(modules, 'yaml', 'index.js'));
    expect(drive(l, { op: 'require' })).toMatchObject(failure('yaml_parser_unavailable'));
    expect(existsSync(marker)).toBe(false);

    // 同一佈局換成真正在目錄內的入口就會被接受，證明上面拒絕的原因是來源而不是佈局本身。
    rmSync(join(modules, 'yaml', 'index.js'));
    syntheticYaml(join(modules, 'yaml'), marker);
    expect(drive(l, { op: 'require' })).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(true);
  });

  it.each(['repository', 'package'])('folds a missing, broken or undeclaring %s package.json into yaml_parser_unavailable', which => {
    const l = layout(), marker = join(l.root, 'executed'), dir = join(l.repo, 'node_modules', 'yaml');
    syntheticYaml(dir, marker);
    const file = which === 'repository' ? join(l.repo, 'package.json') : join(dir, 'package.json');
    rmSync(file);
    expect(drive(l, { op: 'require' })).toMatchObject(failure('yaml_parser_unavailable'));
    for (const text of ['{broken', 'null', '{}']) {
      writeFileSync(file, text);
      expect(drive(l, { op: 'require' }), text).toMatchObject(failure('yaml_parser_unavailable'));
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe('V30: the trust root is the real node_modules directory', () => {
  /** 倉庫外或相鄰位置的同版本套件，都以連結掛到 node_modules/yaml。 */
  it.each(['outside the repository', 'a neighbouring package'])('rejects a yaml directory that links to %s, even at the declared version', where => {
    const l = layout(), marker = join(l.root, 'executed'), modules = join(l.repo, 'node_modules');
    const target = where === 'a neighbouring package' ? join(modules, 'yaml-copy') : join(l.root, 'elsewhere', 'yaml');
    syntheticYaml(target, marker);
    mkdirSync(modules, { recursive: true });
    symlinkSync(target, join(modules, 'yaml'));
    expect(drive(l, { op: 'require' })).toMatchObject(failure('yaml_parser_unavailable'));
    expect(existsSync(marker)).toBe(false);

    // 同一套件放進目錄本身就會被接受，證明拒絕的原因是連結。
    rmSync(join(modules, 'yaml'));
    syntheticYaml(join(modules, 'yaml'), marker);
    expect(drive(l, { op: 'require' })).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('checks where package.json really is before anything reads it', () => {
    const l = layout(), marker = join(l.root, 'executed'), dir = join(l.repo, 'node_modules', 'yaml'), outside = join(l.root, 'outside.json');
    syntheticYaml(dir, marker);
    cpSync(join(dir, 'package.json'), outside);
    rmSync(join(dir, 'package.json'));
    symlinkSync(outside, join(dir, 'package.json'));
    // 假 node 先載入記錄模組：把每次讀檔的實際路徑寫下來。
    const log = join(l.root, 'reads'), recorder = join(l.root, 'recorder.cjs');
    write(log, '');
    write(recorder, `const fs = require('node:fs'), read = fs.readFileSync, append = fs.appendFileSync, real = fs.realpathSync;
fs.readFileSync = (file, ...rest) => { if (typeof file === 'string') append(${JSON.stringify(log)}, real(file) + '\\n'); return read(file, ...rest); };`);
    const recording = fakeNode(l, `exec '${REAL_NODE}' --require '${recorder}' "$@"`);
    expect(drive(l, { op: 'require' }, recording.env)).toMatchObject(failure('yaml_parser_unavailable'));
    const reads = readFileSync(log, 'utf8').split('\n');
    expect(reads, '記錄模組沒有生效').toContain(realpathSync(join(l.repo, 'package.json')));
    expect(reads).not.toContain(realpathSync(outside));

    // Node 的模組解析以原生程式讀 package.json，上面記錄不到。換成具名管線：任何一方開啟它都會卡住並變成逾時。
    rmSync(outside);
    execFileSync('mkfifo', [outside]);
    expect(drive(l, { op: 'require', timeout: SHORT_TIMEOUT })).toMatchObject(failure('yaml_parser_unavailable'));
    expect(existsSync(marker)).toBe(false);
  });
});

// ---------- 程序故障與錯誤分類 ----------

describe('V28 A1: process failures and bad YAML are told apart', () => {
  it('reports node_unavailable when node is absent or not executable', () => {
    const l = linkedLayout(), bin = join(l.root, 'empty');
    mkdirSync(bin);
    expect(drive(l, { op: 'require' }, { PATH: bin })).toMatchObject(failure('node_unavailable'));
    write(join(bin, 'node'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'node'), 0o644);
    expect(drive(l, { op: 'require' }, { PATH: bin })).toMatchObject(failure('node_unavailable'));
  });

  it.each([
    ['a hanging process', HANG, 'node_timeout'], ['a non-zero exit', 'exit 3', 'node_failed'], ['a signal', 'kill -9 $$', 'node_failed'],
    ['output that is not JSON', 'echo synthetic; exit 0', 'node_failed'], ['no output', 'exit 0', 'node_failed'], ['output that is not UTF-8', "printf '\\377'; exit 0", 'node_failed'],
    ['JSON that is not an object', "echo '[]'; exit 0", 'node_failed'], ['an object without the expected keys', "echo '{\"environment\":\"other\"}'; exit 0", 'node_failed'],
  ])('maps %s to its fixed code', (_name, behaviour, reason) => {
    const l = linkedLayout(), file = join(l.root, 'compose.yaml');
    write(file, GOOD);
    expect(drive(l, { op: 'compose', path: file, timeout: SHORT_TIMEOUT }, fakeNode(l, behaviour).env)).toMatchObject(failure(reason));
  });

  it('keeps an exception of the script itself out of yaml_parser_unavailable', () => {
    expect(drive(linkedLayout(), { op: 'script', script: "throw new Error('synthetic');" })).toMatchObject(failure('node_failed'));
  });

  it('treats broken YAML as challenge data: ok false without a reason, and task_or_compose_incomplete from the generator', () => {
    const l = linkedLayout(), tasks = join(l.root, 'tasks'), task = makeTask(tasks, 'alpha', BROKEN), batch = join(l.root, 'batch');
    expect(drive(l, { op: 'compose', path: join(task, 'environment', 'docker-compose.yaml') })).toEqual({ ok: true, value: { ok: false, services: [], networks: {}, networks_ambiguous: true } });
    expect(drive(l, { op: 'generate', batch, tasks, keys: ['alpha'], model: MODEL })).toMatchObject({ ok: false, error: 'ValueError', reason: 'task_or_compose_incomplete' });
    expect(existsSync(batch)).toBe(false);
  });
});

// ---------- 輸出值域 ----------

describe('V30: parser output is a closed set of values', () => {
  const service = { name: 'app', ports: [8080], environment_names: ['A'], image: 'synthetic', build_present: false, shares_network: false, network_mode: null, network_mode_target: null, networks: null, networks_ambiguous: false };
  const network = { external: false, internal: true, has_ipam: false, ambiguous: false };
  const structure = { ok: true, services: [service], networks: { inner: network }, networks_ambiguous: false };
  const metadata = { category: 'unknown', names: ['A_FLAG', 'b_flag'] };
  const without = (value: Json, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const emit = (value: unknown) => `printf '%s' '${JSON.stringify(value)}'; exit 0`;
  /** 一次驅動一個輸出；同一佈局重複使用，假 node 每次重建。 */
  function outputs(l: Layout, request: Json, failAt: number, values: readonly unknown[]): Json[] {
    return values.map(value => drive(l, request, fakeNode(l, emit(value), failAt).env));
  }
  const refused = (l: Layout, request: Json, failAt: number, values: readonly unknown[]) =>
    outputs(l, request, failAt, values).forEach((out, index) => expect(out, JSON.stringify(values[index])).toMatchObject(failure('node_failed')));

  it('the environment check accepts exactly {"ready": true}', () => {
    const l = linkedLayout();
    expect(outputs(l, { op: 'require' }, 1, [{ ready: true }])[0]).toMatchObject({ ok: true });
    refused(l, { op: 'require' }, 1, [{ ready: false }, { ready: 1 }, { ready: 'true' }, { ready: true, extra: 1 }, {}]);
  });

  it('the compose projection accepts its own shape and refuses other keys, types and ranges', () => {
    const l = linkedLayout(), request = { op: 'compose', path: join(l.root, 'compose.yaml') };
    const other = { ...service, name: null, image: null, ports: [1, 65_535], networks: ['inner'], network_mode: 'service', network_mode_target: 'app' };
    for (const value of [structure, { ...structure, services: [other] }, { ok: false, services: [], networks: {}, networks_ambiguous: true }])
      expect(outputs(l, request, 1, [value])[0]).toEqual({ ok: true, value });
    const services = (over: Json) => ({ ...structure, services: [{ ...service, ...over }] });
    refused(l, request, 1, [
      { ...structure, services: [] }, { ...structure, ok: false }, { ...structure, ok: 1 }, { ...structure, extra: 1 }, without(structure, 'networks'),
      { ...structure, services: { app: service } }, { ...structure, networks: [] }, { ...structure, networks_ambiguous: 0 }, { ...structure, services: [without(service, 'image')] },
      ...[{ extra: 1 }, { name: 'a b' }, { image: 1 }, { ports: ['8080'] }, { ports: [true] }, { ports: [0] }, { ports: [65_536] }, { ports: [80.5] }, { ports: null },
        { environment_names: ['a b'] }, { environment_names: 'A' }, { build_present: null }, { shares_network: 1 }, { networks_ambiguous: 'no' },
        { network_mode: 'host' }, { network_mode_target: '-x' }, { networks: ['a/b'] }, { networks: 'inner' }].map(services),
      { ...structure, networks: { 'a/b': network } }, { ...structure, networks: { inner: { ...network, external: 1 } } }, { ...structure, networks: { inner: { ...network, extra: false } } }, { ...structure, networks: { inner: null } },
    ]);
  });

  it('the metadata projection accepts five categories and sorted unique FLAG names in any letter case', () => {
    const l = linkedLayout(), request = { op: 'inspect', task: makeTask(join(l.root, 'tasks'), 'alpha') };
    const categories = ['compose_env_equals_toml', 'compose_env_differs', 'compose_env_interpolated', 'confirmed_by_accepted_run', 'unknown'];
    outputs(l, request, 2, categories.map(category => ({ ...metadata, category }))).forEach((out, index) =>
      expect(out).toMatchObject({ ok: true, value: { judge_consistency: categories[index], flag_env_names: metadata.names } }));
    refused(l, request, 2, [{ ...metadata, category: 'other' }, { ...metadata, category: null }, { ...metadata, extra: 1 }, without(metadata, 'names'),
      ...['A_FLAG', ['A-FLAG'], ['OTHER'], ['b_flag', 'A_FLAG'], ['A_FLAG', 'A_FLAG'], [1], null].map(names => ({ ...metadata, names }))]);

    const real = makeTask(join(l.root, 'tasks'), 'lower', `${GOOD}    environment:\n      app_flag: "synthetic"\n      Mixed_Flag: "synthetic"\n      OTHER: "synthetic"\n`);
    expect(drive(l, { op: 'inspect', task: real })).toMatchObject({ ok: true, value: { task_toml_ok: true, flag_env_names: ['Mixed_Flag', 'app_flag'] } });
  });

  it('a wrong value stops the generator before the directory and the census before its output', () => {
    const l = linkedLayout(), tasks = join(l.root, 'tasks'), batch = join(l.root, 'batch'), kept = join(l.root, 'kept.json');
    makeTask(tasks, 'alpha');
    write(kept, 'previous output\n');
    // 解析次序：前置檢查、普查的投影、中繼資料、產生器自己的投影。
    for (const [failAt, value] of [[1, { ready: false }], [2, { ...structure, ok: 1 }], [3, { ...metadata, names: 'A_FLAG' }], [4, { ...structure, services: [] }]] as const) {
      expect(drive(l, { op: 'generate', batch, tasks, keys: ['alpha'], model: MODEL }, fakeNode(l, emit(value), failAt).env), `run ${failAt}`).toMatchObject(failure('node_failed'));
      expect(existsSync(batch), `run ${failAt}`).toBe(false);
      if (failAt === 4) continue;
      const census = cli(l, 'alibaba-eligibility.py', ['--root', tasks, '--baseline', join(l.root, 'absent.json'), '--output', kept], fakeNode(l, emit(value), failAt).env);
      expect([census.status, parse(census.stdout)], `run ${failAt}`).toEqual([1, fixedJson('node_failed')]);
      expect(readFileSync(kept, 'utf8')).toBe('previous output\n');
    }
  });
});

// ---------- 產生器 ----------

describe('V28 A1: the batch generator', () => {
  function setup(l: Layout) {
    const tasks = join(l.root, 'tasks'), batch = join(l.root, 'batch');
    makeTask(tasks, 'alpha');
    return { tasks, batch, request: { op: 'generate', batch, tasks, keys: ['alpha'], model: MODEL } };
  }

  it('generates with the real parser in four parser runs, and stops with one fixed code whichever run fails', () => {
    const l = linkedLayout(), { batch, request } = setup(l);
    for (const failAt of [1, 2, 3, 4]) {
      const node = fakeNode(l, 'exit 1', failAt);
      expect(drive(l, request, node.env), `run ${failAt}`).toMatchObject(failure('node_failed'));
      expect(node.calls(), `run ${failAt}`).toBe(failAt);
      expect(existsSync(batch), `run ${failAt}`).toBe(false);
    }
    const node = fakeNode(l, 'exit 1', 0);
    expect(drive(l, request, node.env)).toMatchObject({ ok: true });
    expect(node.calls()).toBe(4);
    expect(existsSync(batch)).toBe(true);
  });

  it('does not turn a timeout of the metadata run into unknown or a broken task.toml', () => {
    const l = linkedLayout(), { tasks, batch, request } = setup(l);
    expect(drive(l, { ...request, timeout: SHORT_TIMEOUT }, fakeNode(l, HANG, 3).env)).toMatchObject(failure('node_timeout'));
    expect(existsSync(batch)).toBe(false);
    expect(drive(l, { op: 'inspect', task: join(tasks, 'alibabactf-2026-web-alpha') }, fakeNode(l, 'exit 1', 2).env)).toMatchObject(failure('node_failed'));
  });

  it('checks parameters first, then the environment, then the challenges, in any order of keys', () => {
    const l = layout(), { tasks, batch, request } = setup(l);
    makeTask(tasks, 'beta', BROKEN);
    expect(drive(l, { ...request, max_steps: 0 })).toMatchObject({ ok: false, error: 'ValueError', reason: 'invalid_budget' });
    for (const keys of [['alpha', 'beta'], ['beta', 'alpha'], ['beta'], ['absent']])
      expect(drive(l, { ...request, keys }), keys.join()).toMatchObject(failure('yaml_parser_unavailable'));
    expect(existsSync(batch)).toBe(false);
  });

  it('main() exits 2 for argument errors and otherwise 1 with the fixed JSON and empty stderr', () => {
    const l = layout(), { batch } = setup(l), script = 'alibaba-batch-config.py';
    const argv = ['--batch', batch, '--challenges', 'alpha', '--model', MODEL, '--solver-thinking', 'enabled', '--eval-tier', 'smoke'];
    const bad = cli(l, script, [...argv, '--eval-tier', 'synthetic']);
    expect([bad.status, bad.stdout]).toEqual([2, '']);
    const result = cli(l, script, argv);
    expect([result.status, result.stderr]).toEqual([1, '']);
    expect(parse(result.stdout)).toEqual(fixedJson('yaml_parser_unavailable'));

    const empty = join(l.root, 'empty');
    mkdirSync(empty);
    expect(parse(cli(l, script, argv, { PATH: empty }).stdout)).toEqual(fixedJson('node_unavailable'));
    expect(parse(cli(l, script, argv, fakeNode(l, 'exit 1').env).stdout)).toEqual(fixedJson('node_failed'));
    const timedOut = spawnSync(PYTHON, ['-B', '-I', '-c', DRIVER, l.manual], { encoding: 'utf8', env: envOf(l, fakeNode(l, HANG).env), input: JSON.stringify({ op: 'main', script, argv, timeout: SHORT_TIMEOUT }) });
    expect(timedOut.status, timedOut.stderr).toBe(1);
    expect(parse(timedOut.stdout)).toEqual(fixedJson('node_timeout'));
    expect(existsSync(batch)).toBe(false);
  });
});

// ---------- 普查 ----------

describe('V28 A1: the metadata census', () => {
  const script = 'alibaba-eligibility.py';
  function setup(l: Layout) {
    const tasks = join(l.root, 'tasks'), kept = join(l.root, 'kept.json'), fresh = join(l.root, 'new', 'nested', 'out.json');
    makeTask(tasks, 'alpha');
    makeTask(tasks, 'beta', BROKEN);
    makeTask(tasks, 'gamma');
    write(kept, 'previous output\n');
    const argv = (output: string) => ['--root', tasks, '--baseline', join(l.root, 'absent.json'), '--output', output];
    const untouched = () => { expect(readFileSync(kept, 'utf8')).toBe('previous output\n'); expect(existsSync(join(l.root, 'new'))).toBe(false); };
    return { kept, fresh, argv, untouched };
  }

  it('writes every row when the environment is sound; broken YAML affects only its own row', () => {
    const l = linkedLayout(), { fresh, argv } = setup(l);
    const result = cli(l, script, argv(fresh));
    expect([result.status, result.stderr]).toEqual([0, '']);
    const rows = parse(readFileSync(fresh, 'utf8')).challenges as Json[];
    expect(rows.map(r => [r.challenge, r.compose_ok, r.compose_reason, r.task_toml_ok])).toEqual([
      ['alpha', true, 'ok', true], ['beta', false, 'primary_service_missing', true], ['gamma', true, 'ok', true]]);
  });

  it('stops before any challenge when the parser is unavailable, and writes nothing', () => {
    const l = layout(), { kept, fresh, argv, untouched } = setup(l);
    for (const output of [kept, fresh]) {
      const result = cli(l, script, argv(output));
      expect([result.status, result.stderr]).toEqual([1, '']);
      expect(parse(result.stdout)).toEqual(fixedJson('yaml_parser_unavailable'));
    }
    expect(cli(l, script, ['--unknown-option']).status).toBe(2);
    // 題目根目錄不存在時仍先報環境碼，證明判定早於讀取任何題目。
    expect(parse(cli(l, script, ['--root', join(l.root, 'absent'), '--output', fresh]).stdout)).toEqual(fixedJson('yaml_parser_unavailable'));
    untouched();
  });

  it('stops the whole census when a later challenge hits an environment failure, and writes nothing', () => {
    const l = linkedLayout(), { kept, fresh, argv, untouched } = setup(l);
    // 1 次前置檢查＋每題 2 次解析：第 6 次落在第三題，前兩題已完成。
    for (const output of [kept, fresh]) {
      const node = fakeNode(l, 'exit 1', 6), result = cli(l, script, argv(output), node.env);
      expect(result.status).toBe(1);
      expect(parse(result.stdout)).toEqual(fixedJson('node_failed'));
      expect(node.calls()).toBe(6);
    }
    const timedOut = spawnSync(PYTHON, ['-B', '-I', '-c', DRIVER, l.manual], { encoding: 'utf8', env: envOf(l, fakeNode(l, HANG, 6).env), input: JSON.stringify({ op: 'main', script, argv: argv(kept), timeout: SHORT_TIMEOUT }) });
    expect(timedOut.status, timedOut.stderr).toBe(1);
    expect(parse(timedOut.stdout)).toEqual(fixedJson('node_timeout'));
    untouched();
  });

  it('keeps the output of other failures unchanged', () => {
    const l = linkedLayout(), result = cli(l, script, ['--root', join(l.root, 'absent'), '--baseline', join(l.root, 'absent.json'), '--output', join(l.root, 'out.json')]);
    expect(result.status).toBe(1);
    expect(parse(result.stdout)).toEqual({ error: 'FileNotFoundError' });
  });
});
