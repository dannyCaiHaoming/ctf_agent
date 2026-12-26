// `npm run test:fast`：開發中的快速回饋，略過已知的慢檔。它不是驗收命令；驗收仍是 `npm run check`。
// 排除清單是唯一的來源，由 tests/contract/test-fast-manifest.test.ts 守住：清單裡的檔案若被改名或刪除，
// 這裡與契約測試都會失敗，避免「以為略過、其實早已不存在」的清單腐化。
// 額外引數原樣交給 vitest（例如 `-t <名稱>`）。vitest 的位置引數是「或」過濾，加上檔名只會擴大範圍。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 子程序密集或需要建立 TypeScript Program 的檔案。新增前先量測單檔耗時，不要只憑印象。 */
export const SLOW_TEST_FILES: readonly string[] = Object.freeze([
  'tests/contract/devloop-write-brief.test.ts',
  'tests/contract/devloop-write-substitute.test.ts',
  'tests/contract/devloop-write-record.test.ts',
  'tests/contract/devloop-write-store.test.ts',
  'tests/contract/devloop-write-verify.test.ts',
  'tests/contract/devloop-repo-checks.test.ts',
  'tests/contract/devloop-cli-and-process.test.ts',
  'tests/contract/manual-script-dependencies.test.ts',
  'tests/contract/job-tools-and-async.test.ts',
  'tests/contract/repo-boundaries.test.ts',
  // 拆分後實測最慢的兩個檔（約 69–72 秒、53 秒），依「先量測再列入」加入；驗收仍會全跑。
  'tests/contract/verification-and-completion.test.ts',
  'tests/contract/launch-and-run-prep.test.ts',
  // 受管 Pi Worker 需要反覆啟動子行程。行程內的 session、extension、gate 測試仍留在快速集合。
  'tests/contract/pi-worker.test.ts',
  'tests/contract/pi-launch.test.ts',
  'tests/contract/pi-learning.test.ts',
  'tests/eval/alibaba-batch-config.test.ts',
  'tests/eval/alibaba-batch-config-templates.test.ts',
  'tests/eval/alibaba-batch-config-current-tier.test.ts'
]);

const RISK_NOTE = '[test:fast] repo-boundaries 不跑，略過的不只匯入邊界，還有私有成員存取、測試資料的 IP／主機／旗標規則、產品資產與工作包紀錄掃描；'
  + '改動相關檔案時請單跑 npx vitest run tests/contract/repo-boundaries.test.ts。'
  + '\n[test:fast] 改到 Pi Worker、啟動或題後學習時，請用 npx vitest run 單跑對應的 tests/contract/pi-{worker,launch,learning}.test.ts。'
  + '\n[test:fast] 也不跑 verification-and-completion、launch-and-run-prep 等排除清單檔案（見 SLOW_TEST_FILES）；改動驗證、完成或啟動流程時請單跑對應檔。';

/** 與 vitest.config.ts 的 include（`tests/**\/*.{test,gate}.ts`）一致，回傳倉庫相對的 POSIX 路徑。 */
export function listAllTestFiles(repoRoot: string): string[] {
  return readdirSync(join(repoRoot, 'tests'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(?:test|gate)\.ts$/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name).slice(repoRoot.length + 1).split('\\').join('/'))
    // vitest 預設也略過這些目錄；這裡列出與它一致，避免把它不會執行的檔案交給它當過濾條件。
    .filter(path => !/(?:^|\/)(?:node_modules|dist|\.[^/]+)\//.test(path))
    .sort();
}

export function selectFastTestFiles(allTestFiles: readonly string[]): string[] {
  return allTestFiles.filter(file => !SLOW_TEST_FILES.includes(file));
}

export function buildVitestArgs(fastFiles: readonly string[], extraArgs: readonly string[] = []): string[] {
  return ['run', ...fastFiles, ...extraArgs];
}

/** 回傳排除清單中找不到的檔名；非空代表清單已腐化。 */
export function validateExclusions(all: readonly string[], excluded: readonly string[] = SLOW_TEST_FILES): string[] {
  const present = new Set(all);
  return excluded.filter(file => !present.has(file));
}

/** 回傳退出碼。清單腐化回 2；否則原樣傳回 vitest 的退出碼（被信號中止記 1）。 */
export function main(argv: readonly string[], repoRoot: string = REPO, stderr: (line: string) => void = line => process.stderr.write(`${line}\n`)): number {
  const all = listAllTestFiles(repoRoot), missing = validateExclusions(all);
  if (missing.length > 0) {
    stderr(`[test:fast] SLOW_TEST_FILES 列出的檔案不存在：${missing.join(', ')}`);
    return 2;
  }
  const fast = selectFastTestFiles(all);
  console.log(`[test:fast] base selection: ${fast.length}/${all.length} files (${all.length - fast.length} slow files omitted before extra filters; NOT a substitute for npm run check)`);
  console.log(RISK_NOTE);
  // 直接用目前的 node 執行本機安裝的 vitest：不經 npx，缺少套件時不會嘗試下載。
  const child = spawnSync(process.execPath, [join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), ...buildVitestArgs(fast, argv)], { cwd: repoRoot, stdio: 'inherit' });
  if (child.error) {
    stderr(`[test:fast] 無法啟動 vitest：${child.error.message}`);
    return 1;
  }
  return child.status ?? 1;
}

// 只有直接執行時才啟動；被契約測試匯入時沒有副作用。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
