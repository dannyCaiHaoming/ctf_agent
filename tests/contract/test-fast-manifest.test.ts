import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildVitestArgs, listAllTestFiles, main, selectFastTestFiles, SLOW_TEST_FILES, validateExclusions } from '../../scripts/test-fast.js';
import vitestConfig from '../../vitest.config.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// `test:fast` 排除清單的防腐檢查：清單只能指向存在的測試檔，且與快速清單合起來正好是全部。
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temp = useTempCleanup();
const read = (path: string) => readFileSync(join(REPO, path), 'utf8');

/** 只有給定檔案的合成倉庫。 */
function tree(paths: readonly string[]): string {
  const root = temp.tempDir('test-fast-');
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '');
  }
  return root;
}

describe('test:fast 排除清單', () => {
  const all = listAllTestFiles(REPO);

  it('沒有重複、全是相對 POSIX 路徑，而且每一項都是實際存在的測試檔', () => {
    expect(new Set(SLOW_TEST_FILES).size).toBe(SLOW_TEST_FILES.length);
    for (const file of SLOW_TEST_FILES) expect(file, file).toMatch(/^tests\/[^\\]+\.(?:test|gate)\.ts$/);
    expect(validateExclusions(all)).toEqual([]);
  });

  it('列舉規則與 vitest.config.ts 的 include 一致', () => {
    expect(vitestConfig.test?.include).toEqual(['tests/**/*.{test,gate}.ts']);
    expect(all).toContain('tests/contract/test-fast-manifest.test.ts');
    const root = tree(['tests/a.test.ts', 'tests/sub/b.gate.ts', 'tests/sub/c.ts', 'tests/sub/node_modules/d.test.ts', 'tests/.cache/e.test.ts', 'tests/sub/f.test.tsx', 'other/g.test.ts']);
    expect(listAllTestFiles(root)).toEqual(['tests/a.test.ts', 'tests/sub/b.gate.ts']);
  });

  it('快速清單與排除清單互不重疊，合起來正好是全部', () => {
    const fast = selectFastTestFiles(all);
    expect(fast.filter(file => SLOW_TEST_FILES.includes(file))).toEqual([]);
    expect([...fast, ...SLOW_TEST_FILES].sort()).toEqual([...all].sort());
    expect(fast.length).toBeGreaterThan(SLOW_TEST_FILES.length);
    // Pi 的行程內接線仍給快速回饋，受管 Worker 的慢檔由全量驗收及受影響的單跑承接。
    expect(fast).toContain('tests/contract/pi-session-runtime.test.ts');
    for (const name of ['worker', 'launch', 'learning']) {
      expect(SLOW_TEST_FILES).toContain(`tests/contract/pi-${name}.test.ts`);
    }
  });

  it('額外引數接在快速清單之後原樣傳給 vitest', () => {
    expect(buildVitestArgs(['a', 'b'])).toEqual(['run', 'a', 'b']);
    expect(buildVitestArgs(['a'], ['-t', 'x'])).toEqual(['run', 'a', '-t', 'x']);
  });

  it('清單裡的檔案不存在時被檢出，執行器列出缺少的檔名並以退出碼 2 失敗', () => {
    expect(validateExclusions(all, [...SLOW_TEST_FILES, 'tests/contract/gone.test.ts'])).toEqual(['tests/contract/gone.test.ts']);
    // 合成倉庫缺少清單中的全部檔案；在啟動 vitest 之前就結束。
    const lines: string[] = [];
    expect(main([], tree(['tests/contract/only.test.ts']), line => { lines.push(line); })).toBe(2);
    expect(lines).toHaveLength(1);
    for (const file of SLOW_TEST_FILES) expect(lines[0]).toContain(file);
  });

  it('驗收命令不變；增量快取只加在 typecheck 命令列上，不寫進 tsconfig', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(scripts.check).toBe('npm run typecheck && npm run build && npm test');
    expect(scripts.test).toBe('vitest run');
    expect(scripts['test:fast']).toBe('tsx scripts/test-fast.ts');
    expect(scripts.typecheck).toBe('tsc --noEmit --incremental --tsBuildInfoFile node_modules/.cache/tsc-typecheck.tsbuildinfo');
    for (const file of ['tsconfig.json', 'tsconfig.build.json']) expect(read(file), file).not.toMatch(/incremental|tsBuildInfoFile|composite/);
  });
});
