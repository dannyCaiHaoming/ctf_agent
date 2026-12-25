// devloop 的進入點。純 JavaScript，因為要在載入 TypeScript 之前確認依賴存在。
// 不用 npx：缺少套件時它會尋找或下載遠端版本，而這個工具必須離線。
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)), modules = join(here, '..', '..', 'node_modules');
const loader = join(modules, 'tsx', 'dist', 'esm', 'api', 'index.mjs');

if (!existsSync(loader) || !existsSync(join(modules, 'zod', 'package.json'))) {
  process.stderr.write('tool_dependency_missing\n');
  process.exitCode = 2;
} else {
  // 唯讀命令不留下轉譯快取。
  process.env.TSX_DISABLE_CACHE = '1';
  const { register } = await import(pathToFileURL(loader).href);
  register();
  const { main } = await import(pathToFileURL(join(here, 'main.ts')).href);
  process.exitCode = await main(process.argv.slice(2));
}
