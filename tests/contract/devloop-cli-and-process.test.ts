import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { metrics, parseArgs, type Command } from '../../scripts/devloop/main.js';
import { State } from '../../scripts/devloop/record.js';
import { accepted, at, audits, cli, devloop, digest, edited, enter, exposure, FILES, finding, git, h, installed, LEDGER, moved, NOW, patch, put, RECORD, record, REPO, repository, reviewedAs, save, SIG, signal, snapshot, temp, until, V1, V2, WORKBOOK, WP1, WP2 } from './helpers/devloop-repo.js';

// V29 §6.1：命令列解析與子程序行為（離線、唯讀、依賴與匯入限制）。需要倉庫的案例用臨時倉庫。
// 共用的合成紀錄在 helpers/devloop-repo.ts。

// ---------- 命令列 ----------

describe('devloop command line', () => {
  it.each<[string[], Command]>([
    [['status'], { name: 'status', json: false }], [['status', '--json'], { name: 'status', json: true }],
    [['gate', WP1, 'READY'], { name: 'gate', id: WP1, target: 'READY' }], [['gate', WP1, 'READY', '--input', '.devloop/x'], { name: 'gate', id: WP1, target: 'READY', input: '.devloop/x' }],
    [['digest'], { name: 'digest' }], [['digest', '--body', '.devloop/x', WP1], { name: 'digest', id: WP1, body: '.devloop/x' }],
    [['brief', WP1, '--input', 'x'], { name: 'brief', id: WP1, input: 'x', json: false }], [['brief', WP1, '--call', '2', '--body', 'x', '--json'], { name: 'brief', id: WP1, call: 2, body: 'x', json: true }],
    [['record', 'recover'], { name: 'record', recover: true }], [['record', WP1, 'base'], { name: 'record', id: WP1, kind: 'base' }],
    ...(['spec', 'call', 'result', 'audit', 'authorization', 'land', 'exposure', 'transition'] as const).map((kind): [string[], Command] => [['record', WP1, kind, '--input', 'x'], { name: 'record', id: WP1, kind, input: 'x' }]),
    [['verify', WP1], { name: 'verify', id: WP1, minutes: 30 }], [['verify', WP1, '--flakes', 'x', '--timeout-minutes', '120'], { name: 'verify', id: WP1, minutes: 120, flakes: 'x' }],
    [['leak-scan'], { name: 'leak-scan' }], [['index', '--check'], { name: 'index' }],
  ])('parses %j', (argv, command) => expect(parseArgs(argv)).toEqual(command));
  it('refuses everything else', () => {
    for (const argv of [[], ['unknown'], ['status', 'x'], ['status', '--json', '--json'], ['gate', WP1], ['gate', '../x', 'READY'], ['gate', WP1, 'DONE'], ['gate', WP1, 'READY', 'x'], ['gate', WP1, 'READY', '--input'], ['gate', WP1, 'READY', '--input', 'x', '--input', 'x'],
      ['digest', 'x'], ['digest', WP1, WP1], ['digest', '--body'], ['record'], ['record', WP1], ['record', WP1, 'call'], ['record', WP1, 'base', '--input', 'x'], ['record', WP1, 'verification', '--input', 'x'], ['record', 'recover', WP1], ['record', 'x', 'base'],
      ['brief', WP1], ['brief', WP1, '--input', 'x', '--body', 'y'], ['brief', WP1, '--call', '2'], ['brief', WP1, '--call', '0', '--body', 'x'], ['brief', WP1, '--call', '2x', '--body', 'x'], ['brief', '--input', 'x'],
      ['verify'], ['verify', 'x'], ['verify', WP1, '--unknown', 'x'], ...['0', '121', '1.5', '-1', 'x'].map(minutes => ['verify', WP1, '--timeout-minutes', minutes]), ['verify', WP1, '--flakes'],
      ['leak-scan', 'x'], ['leak-scan', '--json'], ['index'], ['index', '--check', 'x']]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow('usage');
    }
    // 需要等待子程序的命令不能由同步入口執行。
    expect(devloop(repository(), 'verify', WP1)).toEqual({ code: 2, lines: ['usage'] });
  });

  it('structure errors give the field path but never the value', () => {
    const repo = repository(), secret = 'synthetic-private-value';
    put(repo, RECORD, JSON.stringify({ ...record('initial'), level: secret, [secret]: 1, signals: [{ id: secret, patchKeys: [] }] }));
    const status = devloop(repo, 'status'), text = [...status.lines, ...devloop(repo, 'gate', WP1, 'TRIAGE').lines].join('\n');
    expect(status.code).toBe(2);
    expect(text).toContain(`${RECORD}#level`);
    expect(text).toContain(`${RECORD}#signals.0.id`);
    expect(text).not.toContain(secret);
    const key = edited('blocked', () => {}) as any;
    key.calls[0].actor.options = { privatekey: 1 };
    put(repo, RECORD, JSON.stringify(key));
    expect(devloop(repo, 'gate', WP1, 'DESIGN')).toEqual({ code: 2, lines: [`field_invalid_type: ${RECORD}#calls.0.actor.options.?`] });
  });

  it('misplaced, mismatched, broken or linked records are errors', () => {
    const status = (prepare: (repo: string) => void) => { const repo = repository(); prepare(repo); const result = devloop(repo, 'status'); expect(result.code).toBe(2); return result.lines.join('\n'); };
    const text = JSON.stringify(record('initial'));
    expect(status(repo => put(repo, 'docs/superpowers/work/synthetic-name.json', text))).toMatch(/work_unexpected: docs\/superpowers\/work#1$/m);
    expect(status(repo => put(repo, `docs/superpowers/work/${WP2}.json`, text))).toContain('id_mismatch');
    expect(status(repo => put(repo, RECORD, '{'))).toContain(`json_invalid: ${RECORD}`);
    expect(status(repo => { put(repo, '.devloop/r.json', text); mkdirSync(join(repo, 'docs/superpowers/work')); symlinkSync('../../../.devloop/r.json', join(repo, RECORD)); })).toContain(`file_symlink: ${RECORD}`);
    expect(status(repo => { put(repo, `.devloop/work/${WP1}.json`, text); symlinkSync('../../.devloop/work', join(repo, 'docs/superpowers/work')); })).toBe('file_symlink: docs/superpowers/work');
  });

  it('--body and spec paths stay inside their directories', () => {
    const repo = repository();
    put(repo, '.devloop/ok', 'x'); symlinkSync('../docs/other.md', join(repo, '.devloop/link'));
    for (const [path, code] of [['docs/other.md', 'path_outside'], ['.devloop/../docs/other.md', 'path_outside'], ['/etc/hostname', 'path_outside'], ['.devloop/link', 'file_symlink'], ['.devloop/none', 'file_missing'], ['.devloop', 'path_outside'],
      ['.devloop/../nonexistent', 'path_outside'], ['.devloop/../../nonexistent', 'path_outside'], ['.devloop/a/../ok', 'path_outside'], ['.devloop/./ok', 'path_outside'], ['.devloop//ok', 'path_outside'], ['.devloop/ok/', 'path_outside'], ['.devloop/', 'path_outside'],
      ['.devloop/..\\ok', 'path_outside'], ['.devloop/ok\0', 'path_outside'], ['/.devloop/ok', 'path_outside']] as const) {
      expect(devloop(repo, 'digest', '--body', path), path).toEqual({ code: 2, lines: [`${code}: .devloop`] });
    }
    put(repo, '.devloop/a..b/..c', 'y');
    for (const [path, text] of [['.devloop/ok', 'x'], ['.devloop/a..b/..c', 'y']] as const) expect(digest(repo, '--body', path).body, path).toBe(h(text));
    accepted(repo, { edit: r => { r.spec!.path = 'docs/other.md'; } });
    expect(enter(repo, 'ACCEPTED_OFFLINE')).toEqual({ code: 2, lines: ['path_outside: docs/superpowers/specs'] });
  });

  it('gate looks at the record as it will be, so content for the next state may already be filled in', () => {
    const repo = repository(), r = record('observe');
    r.history.pop(); r.state = 'ROOT_REVIEW';
    put(repo, LEDGER, JSON.stringify(reviewedAs(r, signal(V1))));
    save(repo, r);
    expect(enter(repo, 'OBSERVE_ONLY').code).toBe(0);
    expect(enter(repo, 'DESIGN')).toMatchObject({ code: 1, lines: expect.arrayContaining([`root_chosen: ${RECORD}`]) });
    expect(enter(repo, 'READY')).toMatchObject({ code: 1, lines: expect.arrayContaining([`history_edge: ${RECORD}`]) });
    expect(devloop(repo, 'gate', WP2, 'READY')).toEqual({ code: 2, lines: [`file_missing: docs/superpowers/work/${WP2}.json`] });
    // 以輸入檔預演時，原紀錄不得帶預填內容，而 `review` 事件由候選帳本提供。
    const input = { to: 'OBSERVE_ONLY', reason: '合成', observation: r.observation };
    put(repo, '.devloop/in.json', JSON.stringify(input));
    const rehearse = () => devloop(repo, 'gate', WP1, 'OBSERVE_ONLY', '--input', '.devloop/in.json');
    expect(rehearse()).toMatchObject({ code: 2, lines: [`observation: ${RECORD}`] });
    save(repo, { ...r, observation: null });
    put(repo, LEDGER, JSON.stringify(signal(V1)));
    expect(rehearse()).toEqual({ code: 0, lines: [`pass: ${WP1} OBSERVE_ONLY`] });
    expect(enter(repo, 'OBSERVE_ONLY')).toEqual({ code: 1, lines: [`observation: ${RECORD}`] });
  });

  it('metrics report “no sample” instead of zero, and count each blocker once', () => {
    expect(metrics([], [], NOW)).toMatchObject({ recurrence: null, auditFixed: null, awaitingExposure: [], fallbacks: 0, rework: 0 });
    const waiting = edited('accepted', r => { r.landed = { commit: 'a'.repeat(40), at: at(9), verification: 1 }; moved(r, 10, 'AWAITING_EXPOSURE'); audits(r, { findings: [finding('open'), finding('open', { id: 'B2' })] }, { confirms: 1, findings: [finding('fixed'), finding('open', { id: 'B2' })] }); });
    const reworked = until('VERIFY', r => moved(r, 9, 'DESIGN'));
    const ledger = signal(V1, exposure('V1/e', 20, ['V1/a'], 0, 0), exposure('V1/f', 30, ['V1/a'], 2, 1), V2 && patch('V4/d', 40));
    expect(metrics([waiting, reworked], [ledger], NOW)).toMatchObject({ recurrence: { part: 1, whole: 1 }, auditFixed: { part: 1, whole: 2 }, awaitingExposure: [{ id: WP1, days: 1 }], pendingPatches: { [SIG]: 2 }, rework: 1, outcomes: { completed: 5 } });
    const back = (to: State) => metrics([until('ACCEPTED_OFFLINE', r => moved(r, 9, to))], [], NOW).rework;
    expect([back('IMPLEMENT'), back('DESIGN'), back('VERIFY')]).toEqual([1, 1, 0]);
  });
});

describe('devloop process: offline and read-only', () => {
  const COMMANDS = [['status'], ['status', '--json'], ['digest', WP1], ['gate', WP1, 'ACCEPTED_OFFLINE'], ['leak-scan'], ['index', '--check'], ['gate', WP1, 'CONFIRMED', '--input', '.devloop/in.json'], ['brief', WP1, '--input', '.devloop/call.json']];
  /** 後四個命令需要的輸入與索引。這裡使用真實時鐘，所以最後兩個命令選用不論時間都會被拒的輸入。 */
  const prepared = (repo: string) => {
    put(repo, 'docs/superpowers/README.md', '# 索引\n\n更新日期：2026-12-26。\n');
    put(repo, '.devloop/in.json', JSON.stringify({ to: 'CONFIRMED', reason: '合成' }));
    put(repo, '.devloop/body.md', '正文'); put(repo, '.devloop/call.json', JSON.stringify({ role: 'implement', body: '.devloop/body.md', fallbackOf: null, fallbackAuthorizations: [], confirms: null }));
  };

  it('runs in full and shallow repositories without changing a byte or the index', () => {
    const repo = repository();
    prepared(repo);
    accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    const clone = join(temp.tempDir('devloop-shallow-'), 'clone');
    git(repo, 'clone', '-q', '--depth', '1', `file://${repo}`, clone);
    for (const [target, codes] of [[repo, [0, 0, 0, 0, 0, 0, 1, 1]], [clone, [1, 1, 0, 1, 0, 0, 1, 1]]] as const) {
      installed(target); prepared(target);
      const before = snapshot(target);
      expect(COMMANDS.map(args => cli(target, args).code)).toEqual(codes);
      expect(snapshot(target)).toEqual(before);
    }
  });

  it('needs its two packages inside the repository and says so without looking elsewhere', () => {
    for (const packages of [[], ['zod'], ['tsx', 'esbuild', '@esbuild', 'get-tsconfig', 'resolve-pkg-maps']]) {
      expect(cli(installed(repository(), packages), ['status'])).toEqual({ code: 2, out: '', err: 'tool_dependency_missing\n' });
    }
  });

  it('errors go to stderr with exit 2; a full report stays on stdout', () => {
    const repo = installed(repository());
    expect(cli(repo, ['gate', '../../x', 'READY'])).toEqual({ code: 2, out: '', err: 'usage\n' });
    put(repo, RECORD, '{');
    const report = cli(repo, ['status', '--json']);
    expect([report.code, report.err]).toEqual([2, '']);
    expect(JSON.parse(report.out)).toMatchObject({ errors: [{ code: 'json_invalid', at: RECORD }] });
  });

  it('runs git only with the listed read-only arguments, and never triggers configured programs', () => {
    const repo = installed(repository());
    prepared(repo);
    accepted(repo);
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'work');
    const bin = temp.tempDir('devloop-bin-'), log = join(bin, 'log'), marker = join(bin, 'triggered'), trap = join(bin, 'trap');
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n{ printf '%s\\037' "$@"; env | grep '^GIT_' | sort | tr '\\n' ' '; printf '\\n'; } >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    writeFileSync(trap, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    put(repo, '.git/info/attributes', '* filter=trap diff=trap\n');
    for (const [key, value] of [['core.fsmonitor', trap], ['filter.trap.clean', trap], ['filter.trap.smudge', trap], ['filter.trap.process', trap], ['filter.trap.required', 'true'], ['diff.external', trap], ['diff.trap.textconv', trap], ['alias.ls-files', `!${trap}`], ['core.pager', trap]] as const) git(repo, 'config', key, value);
    // 讓 index 的時間戳過期：會更新 index 的命令此時才會動作。
    put(repo, 'docs/other.md', FILES['docs/other.md']!);
    const before = snapshot(repo);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, GIT_DIR: '/nonexistent', GIT_EXTERNAL_DIFF: trap };
    expect(COMMANDS.map(args => cli(repo, args, env).code)).toEqual([0, 0, 0, 0, 0, 0, 1, 1]);
    expect(snapshot(repo)).toEqual(before);
    expect(existsSync(marker)).toBe(false);

    const oid = '[0-9a-f]{40}', shapes = [`rev-parse --verify --end-of-options (?:HEAD|${oid})\\^\\{commit\\}`, 'rev-parse --is-shallow-repository', `merge-base --is-ancestor ${oid} ${oid}`, `ls-tree -r -z ${oid}`, 'ls-files -z --cached(?: --others --exclude-standard)?', `cat-file blob ${oid}`];
    const allowed = new RegExp(`^--no-optional-locks -c core\\.fsmonitor=false -c core\\.quotePath=false (?:${shapes.join('|')})$`);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => { const parts = line.split('\x1f'); return { args: parts.slice(0, -1).join(' '), env: parts.at(-1)!.trim() }; });
    expect(calls.length).toBeGreaterThan(10);
    for (const one of calls) { expect(one.args).toMatch(allowed); expect(one.env).toBe('GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0'); }
  });

  it('never opens a file under docs/gates, by path or through git', () => {
    const repo = installed(repository()), dir = temp.tempDir('devloop-watch-'), opened = join(dir, 'opened'), asked = join(dir, 'asked'), hook = join(dir, 'hook.mjs');
    put(repo, 'docs/gates/kept.txt', 'kept\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'gates');
    const { base } = digest(repo);
    accepted(repo, { base });
    put(repo, 'docs/gates/old/evidence.txt', 'changed\n'); put(repo, 'docs/gates/new.txt', 'new\n');
    writeFileSync(hook, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const append = fs.appendFileSync, log = ${JSON.stringify(opened)};
let busy = false;
const wrap = (owner, name) => { const real = owner[name]; owner[name] = function (path, ...rest) { if (!busy && typeof path !== 'number') { busy = true; try { append(log, String(path) + '\\n'); } finally { busy = false; } } return real.call(this, path, ...rest); }; };
for (const name of ['openSync', 'open', 'readFileSync', 'readFile', 'createReadStream', 'copyFileSync', 'copyFile', 'cpSync', 'cp']) wrap(fs, name);
for (const name of ['open', 'readFile', 'copyFile', 'cp']) wrap(fs.promises, name);
syncBuiltinESMExports();
`);
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${asked}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const gates = ['kept.txt', 'old/evidence.txt', 'new.txt'].map(name => join(repo, 'docs/gates', name));
    const oids = [...gates.map(path => git(repo, 'hash-object', path)), ...git(repo, 'ls-tree', '-r', 'HEAD', 'docs/gates').split('\n').map(line => line.split(/\s+/)[2]!)];
    const env = { PATH: `${dir}:${process.env.PATH ?? ''}`, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
    const watched = [['status'], ['digest', WP1], ['gate', WP1, 'ACCEPTED_OFFLINE']].map(args => {
      writeFileSync(opened, ''); writeFileSync(asked, '');
      const result = cli(repo, args, env), paths = readFileSync(opened, 'utf8').split('\n'), calls = readFileSync(asked, 'utf8');
      // 先證明監測有效：範圍內的一般檔案必定被開啟，git 也必定經過替身。
      expect(paths, args[0]).toContain(join(repo, WORKBOOK));
      expect(calls, args[0]).toContain('ls-files');
      expect(paths.filter(path => path.includes('docs/gates')), args[0]).toEqual([]);
      for (const oid of oids) expect(calls.split('\n').filter(line => line.includes('cat-file') && line.includes(oid)), args[0]).toEqual([]);
      return result;
    });
    expect(watched.map(result => result.code)).toEqual([1, 0, 1]);
    expect(watched[2]!.err + watched[2]!.out).toContain('scope_changed: docs/gates/new.txt');
  });
  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('gives the same answers when those files cannot be read', () => {
    const repo = repository();
    accepted(repo);
    const run = () => [['status', '--json'], ['digest', WP1], ['gate', WP1, 'ACCEPTED_OFFLINE']].map(args => devloop(repo, ...args));
    const readable = run();
    // 0o200：擁有者可執行位元不變，只拿掉讀取權限。
    chmodSync(join(repo, 'docs/gates/old/evidence.txt'), 0o200);
    expect(() => readFileSync(join(repo, 'docs/gates/old/evidence.txt'))).toThrow();
    expect(run()).toEqual(readable);
    expect(readable.map(result => result.code)).toEqual([0, 0, 0]);
  });

  /** 檔案 → 可匯入的模組與名稱。沒有列出的檔案只能用 `EVERY`；表中的檔案可以還不存在。 */
  const EVERY: Record<string, readonly string[]> = {
    'node:fs': ['closeSync', 'constants', 'existsSync', 'fstatSync', 'lstatSync', 'openSync', 'readdirSync', 'readFileSync', 'readSync', 'realpathSync'],
    'node:path': ['dirname', 'join', 'posix', 'sep'], 'node:crypto': ['createHash'], 'node:url': ['fileURLToPath', 'pathToFileURL'], zod: ['z', 'ZodError', 'ZodIssue', 'ZodTypeAny'],
  };
  const EXTRA: Record<string, Record<string, readonly string[]>> = {
    'git.ts': { 'node:child_process': ['spawnSync'] }, 'verify.ts': { 'node:child_process': ['ChildProcess', 'spawn', 'spawnSync'] }, 'leak.ts': { 'node:net': ['isIP'] },
    'store.ts': { 'node:crypto': ['createHash', 'randomBytes'], 'node:fs': ['fchmodSync', 'fsyncSync', 'mkdirSync', 'renameSync', 'rmdirSync', 'unlinkSync', 'writeSync'] },
  };
  /** 會寫入的開檔旗標只准出現在 store.ts；`openSync` 本身也用來讀檔，所以另外檢查。 */
  const WRITE_FLAGS = ['O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_TRUNC', 'O_APPEND', 'O_EXCL'], GLOBALS = ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'require', 'eval'];
  function importProblems(name: string, text: string, exists: (path: string) => boolean = () => true): string[] {
    const problems: string[] = [], bad = (what: string) => { problems.push(`${name}: ${what}`); };
    const names = (module: string) => [...(EVERY[module] ?? []), ...(EXTRA[name]?.[module] ?? [])];
    const visit = (node: ts.Node): void => {
      const isImport = ts.isImportDeclaration(node) || ts.isExportDeclaration(node), dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const target = isImport ? node.moduleSpecifier : dynamic ? node.arguments[0] : undefined;
      if (target && ts.isStringLiteralLike(target) && target.text.startsWith('.')) {
        const path = target.text.replace(/^\.\//, '').replace(/\.js$/, '.ts');
        if (path.includes('/') || path.startsWith('.') || !exists(path)) bad(target.text);
      } else if (target && isImport && ts.isStringLiteralLike(target)) {
        const module = target.text, clause = ts.isImportDeclaration(node) ? node.importClause : undefined, bindings = clause?.namedBindings;
        // 命名空間、預設、改名轉出與只為副作用的匯入，都看不出用了哪些成員。
        if (names(module).length === 0) bad(module);
        else if (!clause || clause.name || !bindings || !ts.isNamedImports(bindings)) bad(`${module} 不是具名匯入`);
        else for (const { propertyName, name: local } of bindings.elements) { const used = (propertyName ?? local).text; if (!names(module).includes(used)) bad(`${module}.${used}`); }
      } else if (dynamic && name !== 'run.mjs') bad('動態匯入');
      if (ts.isIdentifier(node) && name !== 'store.ts' && WRITE_FLAGS.includes(node.text)) bad(node.text);
      if (ts.isIdentifier(node) && GLOBALS.includes(node.text) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) bad(node.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
    return problems;
  }
  it('imports only what the table allows, by name, and nothing that could reach the network', () => {
    const dir = join(REPO, 'scripts/devloop'), files = readdirSync(dir).filter(file => /\.(?:ts|mjs)$/.test(file));
    expect(files.length).toBeGreaterThan(6);
    expect(files.flatMap(name => importProblems(name, readFileSync(join(dir, name), 'utf8'), path => existsSync(join(dir, path))))).toEqual([]);
  });
  it.each<[string, string, string[]]>([
    ['record.ts', "import { writeFileSync } from 'node:fs';", ['node:fs.writeFileSync']], ['record.ts', "import { mkdirSync as x } from 'node:fs';", ['node:fs.mkdirSync']], ['store.ts', "import { mkdirSync, renameSync } from 'node:fs';", []],
    ['record.ts', "import * as fs from 'node:fs';", ['node:fs 不是具名匯入']], ['record.ts', "import fs from 'node:fs';", ['node:fs 不是具名匯入']], ['record.ts', "export * from 'node:fs';", ['node:fs 不是具名匯入']],
    ['digest.ts', "openSync('x', constants.O_WRONLY);", ['O_WRONLY']], ['brief.ts', "import { spawn } from 'node:child_process';", ['node:child_process']], ['git.ts', "import { spawn } from 'node:child_process';", ['node:child_process.spawn']],
    ['verify.ts', "import { spawn, spawnSync } from 'node:child_process';", []], ['leak.ts', "import { isIP } from 'node:net';", []], ['leak.ts', "import * as net from 'node:net';", ['node:net 不是具名匯入']],
    ['leak.ts', "import { connect as isIP } from 'node:net';", ['node:net.connect']], ['leak.ts', "await import('node:net');", ['動態匯入']], ['digest.ts', "import { isIP } from 'node:net';", ['node:net']],
    ...['node:http', 'node:https', 'node:http2', 'node:tls', 'node:dgram', 'node:dns', 'node:module', 'undici'].map((module): [string, string, string[]] => ['main.ts', `import { x } from '${module}';`, [module]]),
    ['main.ts', "await fetch('x');", ['fetch']], ['main.ts', "new globalThis.WebSocket('x');", ['WebSocket']], ['main.ts', "new EventSource('x');", ['EventSource']], ['main.ts', "import { x } from '../../apps/x.js';", ['../../apps/x.js']], ['main.ts', "import { x } from './none.js';", ['./none.js']],
  ])('the restriction itself is tested: %s %s', (name, source, expected) => {
    expect(importProblems(name, source, path => path !== 'none.ts')).toEqual(expected.map(what => `${name}: ${what}`));
  });

  it('the npm script points at the entry', () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(scripts.devloop).toBe('node scripts/devloop/run.mjs');
    expect(readFileSync(join(REPO, '.gitignore'), 'utf8').split('\n')).toContain('.devloop/');
  });
});
