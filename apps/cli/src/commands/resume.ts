import { readFile } from 'node:fs/promises';
import { resumeLocalCheckpoint } from '@ctf/supervisor';

export async function resume(options: { stateRoot: string; runId: string; authorizationPath: string }) {
  // 僅供開發／運維輔助：把 checkpoint 續跑交給 packages/supervisor；宿主仍會驗證由呼叫端提供的
  // 宿主產生授權，並回傳結構化結果給 CLI 決定 exit code。
  const authorization: unknown = JSON.parse(await readFile(options.authorizationPath, 'utf8'));
  const result = await resumeLocalCheckpoint({ stateRoot: options.stateRoot, runId: options.runId, authorization });
  return { code: result.state === 'completed' ? 0 : 1, message: JSON.stringify({ kind: 'local_checkpoint_resumed', ...result }) };
}
