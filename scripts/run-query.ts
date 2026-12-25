// 唯讀查詢 CLI 的入口（V35 §3A）。用法：npx --no-install tsx scripts/run-query.ts <summary|events|find> <runDir> [選項]
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCli } from './run-query-lib.js';

export async function main(argv: readonly string[]): Promise<number> {
  const stop = new AbortController();
  // `--follow` 只在中止時結束；第一次 SIGINT 走正常結束路徑，再按一次由 Node 預設行為終止。
  const onInterrupt = () => stop.abort();
  process.once('SIGINT', onInterrupt);
  // 輸出接到提早關閉的管線（例如 head）時安靜結束。
  process.stdout.on('error', error => { if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0); throw error; });
  try {
    return await runCli(argv, { stdout: line => { process.stdout.write(`${line}\n`); }, stderr: line => { process.stderr.write(`${line}\n`); }, signal: stop.signal });
  } finally { process.removeListener('SIGINT', onInterrupt); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    // 非預期錯誤只報類別：例外訊息可能帶檔案內容。
    process.stderr.write(`run-query: internal_error (${(error as Error).constructor.name})\n`);
    process.exitCode = 1;
  });
}
