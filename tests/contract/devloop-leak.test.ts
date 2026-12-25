import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../../scripts/devloop/digest.js';
import { execute } from '../../scripts/devloop/main.js';
import { challengeNames, EXEMPT_PATHS } from '../../scripts/devloop/leak.js';
import { CHALLENGE, cli, installed, NAME_FILES, put, RECORD, repository, temp } from './helpers/devloop-repo.js';

// V31 §7.5：題名來源、比對、掃描範圍與規格索引。名稱全是合成值；失敗訊息只看規則碼與位置。
const LIST = 'docs/local-challenges.md', BOUNDARIES = 'tests/contract/repo-boundaries.test.ts';
const scan = (repo: string) => execute(['leak-scan'], { root: repo });
const NOTE = '歷史文件含題名的檔案 0', STRICT = `sk-${'a'.repeat(20)}`, HOME = ['', 'home', 'someone', 'x'].join('/');

describe('devloop leak: where the names come from', () => {
  /** 只含兩個來源檔的目錄。 */
  const sources = (change: Partial<Record<string, string>> = {}) => { const root = temp.tempDir('devloop-names-'); for (const [path, text] of Object.entries({ ...NAME_FILES, ...change })) put(root, path, text!); return root; };
  const list = NAME_FILES[LIST]!, code = (change: Partial<Record<string, string>>) => { try { challengeNames(sources(change)); return 'accepted'; } catch (error) { return (error as Error).message; } };
  const edit = (from: string | RegExp, to: string) => { const next = list.replace(from, to); expect(next).not.toBe(list); return next; };
  const lineOf = (text: string) => list.split('\n').findIndex(line => line.includes(text)) + 1;
  it('reads all three tables and the list: backquotes, both brackets, ranges and an escaped bar outside the first column', () => {
    const names = challengeNames(sources());
    expect([names.listed, names.tables]).toEqual([['Copper_Finch', 'jade'], [['quartz_harbor'], [CHALLENGE, 'orb'], ['velvet-meadow', 'marble-gate1', 'marble-gate2', 'marble-gate3']]]);
    for (const text of ['1002-web-orb', '1004-misc-marble-gate2', '標題 Velvet_Meadow', 'QUARTZ HARBOR']) expect(names.hit(text), text).toBe(true);
    expect(code({ [LIST]: list.replaceAll('\n', '\r\n') })).toBe('accepted');
  });
  const row = lineOf('quartz_harbor'), second = lineOf(CHALLENGE);
  it.each<[string, () => string, number]>([
    ['a renamed header', () => edit('| 題目 | 映像 |', '| 名稱 | 映像 |'), row - 2], ['a header with another column', () => edit('| 題目 | 映像 |', '| 題目 | 新增 | 映像 |'), 0], ['a header with a backslash', () => edit('| 題目 | 映像 |', '| 題\\目 | 映像 |'), 0],
    ['no separator', () => edit('| --- | --- | --- | --- | --- | --- |\n', ''), row - 2], ['a separator of another width', () => edit('| --- | --- | --- | --- | --- | --- |\n', '| --- | --- |\n'), row - 1],
    ['a missing table', () => edit(/\| 題目（`alibabactf-` 之後） \| 類別[\s\S]*$/, ''), 0], ['a repeated table', () => `${list}\n${list.split('\n').slice(row - 3, row).join('\n')}\n`, list.split('\n').length + 1],
    ['an empty table', () => edit('| quartz_harbor | `x` | misc | 1 | 未跑 | 無 |\n', ''), row - 2], ['a row with a missing column', () => edit('| quartz_harbor | `x` |', '| quartz_harbor |'), row], ['an empty name', () => edit('| quartz_harbor |', '|  |'), row],
    ['a name with other characters', () => edit('| quartz_harbor |', '| quartz.harbor |'), row], ['an escape in the first column', () => edit('| quartz_harbor |', '| quartz\\|harbor |'), row], ['an escape inside the brackets', () => edit('velvet-meadow(x)', 'velvet-meadow(x\\|y)'), lineOf('velvet')], ['a name without its number', () => edit(`| 1001-misc-${CHALLENGE} |`, `| ${CHALLENGE} |`), second],
    ['a range whose count is wrong', () => edit('（3 題）', '（4 題）'), lineOf('marble')], ['a row cut off from its table', () => edit('| 1004-misc', '\n| 1004-misc'), lineOf('marble') + 1],
  ])('%s fails the whole source and names only the line', (_label, text, line) => {
    const message = code({ [LIST]: text() });
    expect(message).toMatch(new RegExp(`^source_unrecognized: ${LIST.replace('.', '\\.')}:\\d+$`));
    if (line > 0) expect([line, 0]).toContain(Number(message.split(':').at(-1)));
  });
  it.each<[string, string]>([
    ['missing', 'const x = 1;\n'], ['empty', 'const LOCAL_CHALLENGE_NAMES = [];\n'], ['not a plain list', "const LOCAL_CHALLENGE_NAMES = ['a', b];\n"], ['joined strings', "const LOCAL_CHALLENGE_NAMES = ['a' + 'b'];\n"], ['twice', `${NAME_FILES[BOUNDARIES]}${NAME_FILES[BOUNDARIES]}`],
  ])('the list: %s', (_label, text) => expect(code({ [BOUNDARIES]: text })).toMatch(new RegExp(`^source_unrecognized: ${BOUNDARIES.replace(/\./g, '\\.')}:\\d+$`)));
  it('a missing source file fails too, and so does every command that needs the names', () => {
    const repo = repository(); rmSync(join(repo, LIST));
    expect(scan(repo)).toEqual({ code: 2, lines: [`source_unrecognized: ${LIST}:0`] });
  });
});

describe('devloop leak: matching', () => {
  const root = () => { const dir = temp.tempDir('devloop-match-'); for (const [path, text] of Object.entries(NAME_FILES)) put(dir, path, text); return dir; };
  it('case and separators do not matter, but separators are never removed', () => {
    const names = challengeNames(root());
    for (const text of ['Zebra_Lantern', 'x/zebra lantern/y', 'a-zebra--lantern-b', 'COPPER-FINCH', 'jade', '1002_WEB_ORB']) expect(names.hit(text), text).toBe(true);
    for (const text of ['zebralantern', 'orb', 'an orbit', 'zebra', 'lantern zebra']) expect(names.hit(text), text).toBe(false);
  });
  it('an ambiguous short name is skipped; its full name and the listed ones are not', () => {
    const dir = root(), names = challengeNames(dir, [sha256(CHALLENGE)]);
    expect([names.hit(CHALLENGE), names.hit(`1001-misc-${CHALLENGE}`)]).toEqual([false, true]);
    put(dir, BOUNDARIES, `const LOCAL_CHALLENGE_NAMES = ['${CHALLENGE}'];\n`);
    expect(challengeNames(dir, [sha256(CHALLENGE)]).hit('Zebra_Lantern')).toBe(true);
    expect(() => challengeNames(dir, [sha256('no-such-name')])).toThrow('source_unrecognized: scripts/devloop/leak.ts:0');
  });
});

describe('devloop leak-scan: scope', () => {
  const OLD = 'docs/superpowers/specs/2026-12-24-design-old.md', NEW = 'docs/superpowers/specs/2026-12-25-design-new.md';
  it('a clean repository; older documents are only counted, exempt files are not', () => {
    const repo = repository();
    expect(scan(repo)).toEqual({ code: 0, report: true, lines: [NOTE] });
    put(repo, OLD, CHALLENGE); put(repo, 'docs/analysis/x.md', `${CHALLENGE}\n${CHALLENGE}\n${STRICT}`);
    for (const path of EXEMPT_PATHS.filter(path => !(path in NAME_FILES))) put(repo, path.endsWith('/') ? `${path}x.txt` : path, CHALLENGE);
    expect(scan(repo)).toEqual({ code: 0, report: true, lines: ['歷史文件含題名的檔案 2'] });
  });
  it('every enforced directory, tracked or not, and new specifications', () => {
    const paths = ['apps/x.ts', 'packages/x.ts', 'product/x.md', 'config/x.json', 'fixtures/x.txt', 'tests/x.ts', 'scripts/x.sh', NEW];
    for (const [text, rule] of [[CHALLENGE, 'challenge_name'], [STRICT, 'secret_strict'], [HOME, 'home_path']] as const) {
      const repo = repository();
      for (const path of paths) put(repo, path, `一\n${text}\n`);
      const result = scan(repo);
      expect(result.code).toBe(1);
      expect([...result.lines].sort()).toEqual([NOTE, ...paths.map(path => `${rule}: ${path}:2`)].sort());
      expect(result.lines.join('\n')).not.toContain(text);
    }
  });
  it.each<[string, string]>([
    ['github', `ghp_${'a'.repeat(24)}`], ['aws', `AKIA${'A'.repeat(16)}`], ['slack', `xoxb-${'1'.repeat(12)}`], ['jwt', `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}`], ['private key', ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ')],
  ])('strict secret: %s', (_label, text) => { const repo = repository(); put(repo, 'config/x', text); expect(scan(repo).lines).toEqual(['secret_strict: config/x:1', NOTE]); });
  it('ordinary container paths, URLs and samples are not reported outside the work directory', () => {
    const repo = repository();
    put(repo, 'apps/x.ts', `/srv/data/x https://a.example.test api_key=${'a'.repeat(12)} ${['flag{', 'synthetic}'].join('')} 192.0.2.10`);
    expect(scan(repo).code).toBe(0);
  });
  it('file names count, and are shown as a digest', () => {
    const repo = repository(), path = `apps/${CHALLENGE.toUpperCase()}/x.ts`; put(repo, path, 'x');
    expect(scan(repo)).toEqual({ code: 1, report: true, lines: [`challenge_name: sha256:${sha256(path).slice(0, 12)}:0`, NOTE] });
  });
  it('a ledger whose name looks like a key is not named either', () => {
    const repo = repository(), name = `SIG-${STRICT}.json`; put(repo, `docs/superpowers/work/signals/${name}`, '{');
    const result = scan(repo), at = `sha256:${sha256(`docs/superpowers/work/signals/${name}`).slice(0, 12)}:0`;
    expect(result.lines).toEqual(expect.arrayContaining([`secret: ${at}`, `secret_strict: ${at}`, `json_invalid: ${at}`]));
    expect(result.lines.join('\n')).not.toContain(STRICT);
  });
  it('links and binary files; the work directory is always read in full', () => {
    const repo = repository();
    symlinkSync('../package.json', join(repo, 'apps/link')); writeFileSync(join(repo, 'apps/bin'), `\0${CHALLENGE}`);
    expect(scan(repo)).toEqual({ code: 1, report: true, lines: ['not_a_file: apps/link:0', NOTE, '含 NUL、只檢查檔名的檔案 1'] });
    put(repo, RECORD, `{ "x": "${CHALLENGE}\0" }`);
    expect(scan(repo).lines.filter(line => line.includes(RECORD))).toEqual([`challenge_name: ${RECORD}:1`, `json_invalid: ${RECORD}:0`]);
  });
  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('files that cannot be read are reported where the rules apply', () => {
    const repo = repository();
    for (const path of ['apps/x.ts', 'docs/x.md']) { put(repo, path, 'x'); chmodSync(join(repo, path), 0); }
    expect(scan(repo)).toEqual({ code: 1, report: true, lines: ['not_a_file: apps/x.ts:0', NOTE, '強制範圍以外無法讀取的檔案 1'] });
  });
  it('never opens a file under docs/gates, and prints neither names nor secrets', () => {
    const repo = installed(repository()), dir = temp.tempDir('devloop-watch-'), opened = join(dir, 'opened'), hook = join(dir, 'hook.mjs');
    put(repo, 'docs/gates/new.txt', CHALLENGE); put(repo, 'apps/x.ts', `${CHALLENGE}\n${STRICT}\n`);
    writeFileSync(hook, `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst append = fs.appendFileSync;\nfor (const name of ['openSync', 'readFileSync']) { const real = fs[name]; fs[name] = function (path, ...rest) { if (typeof path === 'string' && !path.startsWith(${JSON.stringify(dir)})) append(${JSON.stringify(opened)}, path + '\\n'); return real.call(this, path, ...rest); }; }\nsyncBuiltinESMExports();\n`);
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` }, results = [cli(repo, ['leak-scan'], env), cli(repo, ['status', '--json'], env)];
    const paths = readFileSync(opened, 'utf8').split('\n');
    expect(paths).toContain(join(repo, 'apps/x.ts'));
    expect(paths.filter(path => path.includes('docs/gates'))).toEqual([]);
    expect(results[0]).toEqual({ code: 1, out: `challenge_name: apps/x.ts:1\nsecret_strict: apps/x.ts:2\n${NOTE}\n`, err: '' });
    for (const { out, err } of results) for (const text of [CHALLENGE, STRICT]) expect(out + err).not.toContain(text);
  });
});

describe('devloop index --check', () => {
  const INDEX = 'docs/superpowers/README.md', NAME = '2026-12-26-design-new.md', SPEC = `docs/superpowers/specs/${NAME}`, OLD = '2026-12-20-design-old.md';
  const rowOf = (over: { label?: string; link?: string; state?: string } = {}) => `| V9 | [${over.label ?? NAME}](${over.link ?? `specs/${NAME}`}) | ${over.state ?? '已完成（2026-12-27）。見 [舊](specs/' + OLD + ')'} |`;
  const build = (over: { rows?: string[]; status?: string; updated?: string; old?: string } = {}) => {
    const repo = repository();
    put(repo, SPEC, `# 合成\n\n${over.status ?? '**狀態（2026-12-26）：定稿。**'}\n`); put(repo, `docs/superpowers/specs/${OLD}`, '# 舊\n\n**狀態（2026-12-22）：定稿。**\n');
    put(repo, INDEX, ['# 索引', '', `更新日期：${over.updated ?? '2026-12-27'}`, '', '## 規格', '', '| 版本 | 規格 | 狀態 |', '| --- | --- | --- |', ...(over.rows ?? [rowOf()]), `| V1 | [x](specs/${OLD}) | ${over.old ?? '定稿（2026-12-21）'} |`, ''].join('\n'));
    return repo;
  };
  const checked = (repo: string) => { const { code, lines } = execute(['index', '--check'], { root: repo }); return [code, lines.slice(0, -1), lines.at(-1)]; };
  const old = (undated: number, stale: number) => `更早的規格：沒有日期 ${undated}，早於狀態日期 ${stale}`;
  it('accepts the usual form, whatever the link text says; older rows are only counted', () => {
    expect(checked(build())).toEqual([0, [], old(0, 1)]);
    expect(checked(build({ rows: [rowOf({ label: '別的文字', link: `./specs/${NAME}#x` })] }))).toEqual([0, [], old(0, 1)]);
    expect(checked(build({ old: '沒有日期' }))).toEqual([0, [], old(1, 0)]);
    expect(checked(build({ old: '定稿（2026-12-22）' }))).toEqual([0, [], old(0, 0)]);
  });
  const at = (code: string, path = SPEC) => `${code}: ${path}`;
  it.each<[string, Parameters<typeof build>[0], string[]]>([
    ['no row', { rows: [] }, [at('index_row')]], ['only the link text is right', { rows: [rowOf({ link: `specs/${OLD}` })] }, [at('index_row')]], ['two rows', { rows: [rowOf(), rowOf()] }, [at('index_row')]],
    ['no date', { rows: [rowOf({ state: '已完成' })] }, [at('index_date')]], ['a date that does not exist', { rows: [rowOf({ state: '已完成（2026-02-30）' })] }, [at('index_date')]], ['a date further on', { rows: [rowOf({ state: '已完成（見下）與（2026-12-27）' })] }, [at('index_date')]],
    ['older than the specification', { rows: [rowOf({ state: '已完成（2026-12-25）' })] }, [at('index_stale')]], ['no status in the specification', { status: '沒有' }, [at('index_status')]], ['a status date that does not exist', { status: '**狀態（2026-13-01）：定稿。**' }, [at('index_status')]],
    ['the page is older than its rows', { updated: '2026-12-26' }, [at('index_updated', INDEX)]], ['the page has no date', { updated: '無' }, [at('index_updated', INDEX)]],
  ])('%s', (_label, over, lines) => expect(checked(build(over)).slice(0, 2)).toEqual([1, lines]));
  it('without an index there is nothing to check', () => {
    const repo = repository(); mkdirSync(join(repo, 'docs/superpowers'), { recursive: true });
    expect([existsSync(join(repo, INDEX)), execute(['index', '--check'], { root: repo })]).toEqual([false, { code: 2, lines: [`file_missing: ${INDEX}`] }]);
  });
});
