import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { workFiles } from '../../scripts/devloop/digest.js';
import { Git } from '../../scripts/devloop/git.js';
import { checkIndex } from '../../scripts/devloop/index-check.js';
import { challengeNames, leakScan, NO_NAMES, rulesHit, scanText, scanWork, type Names } from '../../scripts/devloop/leak.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';

// V29 §5.3：入庫的工作包紀錄與訊號帳本，結構必須有效，且不含本機路徑、端點、會話編號、旗標或憑證。
// 部分欄位由人工填寫，所以 CI 要在任何紀錄出現之前就有這些規則。規則與掃描在 scripts/devloop/leak.ts，與工具共用同一份；
// 失敗訊息只有檔案序號、行號與規則碼：命中的內容正是不該外流的東西，不能再被測試日誌印一次。
const HERE = dirname(fileURLToPath(import.meta.url)), REPO = resolve(HERE, '../..'), WORK_DIR = 'docs/superpowers/work';
const temp = useTempCleanup();
const MAX_TEXT = 2000;
/** 位置加規則碼；預設不查題名，因為合成目錄沒有名稱來源。 */
const check = (root: string, names: Names = NO_NAMES) => scanWork(root, names).map(({ index, line, code }) => `#${index}:${line} ${code}`);
const scan = (content: string) => scanText(content, NO_NAMES);

describe('devloop records: committed files', () => {
  it('every record and ledger is valid and free of private data', () => expect(check(REPO, challengeNames(REPO))).toEqual([]));
  it('no path covered by the scan holds a challenge name, a strict secret or a home directory', () => {
    expect(leakScan(REPO, new Git(REPO), challengeNames(REPO)).problems.map(({ code, at }) => `${code}: ${at}`)).toEqual([]);
  });
  it('the index has one current row for every specification since V31', () => expect(checkIndex(REPO)).toMatchObject({ code: 0 }));
  it('V29 §12 is the record definition, word for word', () => {
    const spec = readFileSync(join(REPO, 'docs/superpowers/specs/2026-12-25-design-v29-devloop-mvp.md'), 'utf8'), section = spec.slice(spec.indexOf('\n## 12. ')), blocks = [...section.slice(0, section.indexOf('\n## 13. ')).matchAll(/^```ts\n([\s\S]*?)^```$/gm)];
    expect(blocks.map(block => block[1])).toEqual([readFileSync(join(REPO, 'scripts/devloop/record.ts'), 'utf8')]);
  });
});

describe('devloop records: self-check', () => {
  const initial = readFileSync(join(HERE, 'helpers/devloop-fixtures/initial.json'), 'utf8');
  const withTitle = (title: string) => JSON.stringify({ ...JSON.parse(initial) as object, title }, null, 2);
  const ledger = JSON.stringify({ schema: 1, id: 'SIG-synthetic-gap', title: '合成', definition: { signal: '合成', denominator: '合成' }, events: [] });
  /** 只含工作目錄的合成倉庫根目錄。 */
  const tree = (files: Record<string, string>) => {
    const root = temp.tempDir('devloop-records-'), dir = join(root, WORK_DIR);
    for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
    return root;
  };

  it('accepts synthetic records, and every fixture text', () => {
    expect(check(tree({ 'WP-20261226-01.json': initial, 'signals/SIG-synthetic-gap.json': ledger }))).toEqual([]);
    expect(check(temp.tempDir('devloop-none-'))).toEqual([]);
    for (const name of readdirSync(join(HERE, 'helpers/devloop-fixtures'))) expect(scan(readFileSync(join(HERE, 'helpers/devloop-fixtures', name), 'utf8')), name).toEqual([]);
  });
  it('ordinary wording is not a leak', () => {
    for (const text of ['docs/superpowers/specs/x.md:12', 'apps/launcher/src/**', '讀取/寫入', '1/2 與 3 / 4', 'token 預算 1000', 'V25/x', 'WP-20261226-01/review-1', '2026-12-26T00:01:00Z', 'v24.0.0', '2.5.1', 'npm run check', 'control-audit.json 的 op 欄位']) expect(rulesHit(text), text).toEqual([]);
  });

  // 樣本以拼接構成，避免其他掃描把本檔當成洩漏。
  it.each<[string, string]>([
    ['absolute_path', '見 /srv/data/x'], ['absolute_path', ['見', 'home', 'user'].join('/')], ['home_path', ['見 ', 'home', 'user'].join('/')], ['absolute_path', '~/notes'], ['absolute_path', 'C:\\work'], ['file_url', ['file', '///x'].join(':')],
    ['session_id', ['ses', 'abcdef123456'].join('_')], ['session_id', ['msg', 'abcdef123456'].join('_')], ['session_id', '01234567-89ab-cdef-0123-456789abcdef'], ['url_host', 'https://a.example.test/x'], ['url_host', 'ws://localhost'],
    ['ip', '位於 192.0.2.10'], ['ip', '192.0.2.10:8080'], ['ip', '2001:db8::1'], ['flag', 'flag{synthetic-1}'], ['flag', 'custom{synthetic}'],
    ['secret', `sk-${'a'.repeat(20)}`], ['secret', `Bearer ${'a'.repeat(20)}`], ['secret', `api_key=${'a'.repeat(12)}`], ['secret', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')], ['secret_strict', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')], ['secret_strict', `sk-${'a'.repeat(20)}`], ['too_long', '長'.repeat(MAX_TEXT + 1)],
  ])('finds %s in %j', (code, text) => {
    const problems = check(tree({ 'WP-20261226-01.json': withTitle(text) }));
    expect(problems).toContain(`#1:4 ${code}`);
    for (const problem of problems) expect(problem).toMatch(/^#\d+:\d+ [a-z_]+$/);
  });
  it('escapes, keys and file names are covered too', () => {
    const escaped = initial.replace('合成示例', '\\u002fhome\\u002fuser');
    expect(check(tree({ 'WP-20261226-01.json': escaped }))).toContain('#1:2 absolute_path');
    expect(check(tree({ 'WP-20261226-01.json': `{ "${'/home/'}user": 1 }` }))).toEqual(expect.arrayContaining(['#1:1 absolute_path', '#1:0 structure_invalid']));
    expect(check(tree({ [`${['ses', 'abcdef123456'].join('_')}.json`]: initial }))).toEqual(['#1:0 session_id', '#1:0 unexpected_file']);
  });
  it('invalid, misnamed, misplaced and linked files are refused', () => {
    expect(check(tree({ 'WP-20261226-01.json': '{' }))).toEqual(['#1:0 json_invalid']);
    expect(check(tree({ 'WP-20261226-01.json': withTitle('') }))).toEqual(['#1:0 structure_invalid']);
    expect(check(tree({ 'WP-20261226-02.json': initial }))).toEqual(['#1:0 id_mismatch']);
    expect(check(tree({ 'notes.md': '合成', 'signals/WP-20261226-01.json': initial }))).toEqual(['#1:0 unexpected_file', '#2:0 structure_invalid']);
    const root = tree({ 'WP-20261226-01.json': initial });
    symlinkSync('WP-20261226-01.json', join(root, WORK_DIR, 'WP-20261226-02.json'));
    expect(check(root)).toEqual(['#2:0 not_a_file']);
  });

  describe('nothing outside the repository is listed or read', () => {
    const LEAK = ['', 'home', 'someone', 'notes'].join('/'), outside = () => { const dir = temp.tempDir('devloop-outside-'); writeFileSync(join(dir, 'SIG-outside.json'), LEAK); return dir; };
    it('a linked file and a linked directory each give one entry without content', () => {
      const root = tree({ 'WP-20261226-01.json': initial }), dir = outside();
      symlinkSync(join(dir, 'SIG-outside.json'), join(root, WORK_DIR, 'WP-20261226-02.json'));
      symlinkSync(dir, join(root, WORK_DIR, 'signals'));
      expect(workFiles(root).map(({ name, content }) => [name, content !== undefined])).toEqual([['WP-20261226-01.json', true], ['WP-20261226-02.json', false], ['signals', false]]);
      expect(check(root)).toEqual(['#2:0 not_a_file', '#3:0 not_a_file']);
    });
    it('a link at or above the work directory stops there', () => {
      for (const depth of [1, 2, 3]) {
        const root = tree({ 'signals/SIG-outside.json': LEAK }), at = join(root, WORK_DIR.split('/').slice(0, depth).join('/')), moved = join(temp.tempDir('devloop-moved-'), 'x');
        renameSync(at, moved);
        symlinkSync(moved, at);
        expect(check(root), String(depth)).toEqual(['#0:0 not_a_file']);
      }
    });
    it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('unreadable files and directories are reported, not skipped', () => {
      const root = tree({ 'WP-20261226-01.json': initial, 'signals/SIG-synthetic-gap.json': ledger }), file = join(root, WORK_DIR, 'WP-20261226-01.json'), dir = join(root, WORK_DIR, 'signals');
      chmodSync(file, 0); chmodSync(dir, 0);
      try { expect(check(root)).toEqual(['#1:0 not_a_file', '#2:0 not_a_file']); } finally { chmodSync(dir, 0o755); chmodSync(file, 0o644); }
    });
  });
});
