// 引擎啟動後的資源釋放：正常收尾與例外路徑共用同一組「只關一次」的關閉函式。
import type { ControlService } from '../control-service.js';

/** 旗標在呼叫前就設定：關閉失敗也不重試，重複 close（node:sqlite）只會丟出蓋過原因的第二個錯誤。 */
export function closeOnce(close: () => unknown): () => Promise<void> {
  let closed = false;
  return async () => { if (!closed) { closed = true; await close(); } };
}

/** 例外路徑的盡力釋放：每一步各自獨立，前一步失敗不能讓引擎子行程或經驗庫留著。最後一定丟錯。 */
export async function releaseAfterFailure(error: unknown, control: ControlService | undefined, closeEngine: () => Promise<void>, closeExperience: () => Promise<void>): Promise<never> {
  const failures: unknown[] = [];
  const steps = [
    ...(control ? [() => control.stopAll('error'), () => control.closeCallbacks(), () => control.releaseToolContainers()] : []),
    closeEngine, closeExperience
  ];
  for (const step of steps) {
    // stopAll 失敗後再呼叫會拿到同一個 rejection，不重複列入。
    try { await step(); } catch (failure) { if (failure !== error) failures.push(failure); }
  }
  if (failures.length) throw new AggregateError([error, ...failures], 'launch and engine cleanup failed');
  throw error;
}
