// 受管 Pi Worker 回報的「受理之後才失敗」事件與行程結束：一律記進 timeline；讓 run 無法繼續推進的情況
// 另外記成失敗原因，由主迴圈停止 run。
import type { PiRuntimeEvent, WorkerExit } from '@ctf/pi-bridge';
import type { RunState } from './run-state.js';

/**
 * 控制面明確拒收中只有這三種代表父會話要知道的事已經在控制面處理好（重複通知、由隔離接手、run 已停止）。
 * 其他拒收（例如對不上派工）表示父會話永遠收不到這份結果。
 */
const HARMLESS_REJECTIONS: ReadonlySet<string> = new Set(['denied: duplicate completion', 'denied: completion superseded', 'denied: run stopped']);

export class EngineEvents {
  /** 本啟動器送出的訊息（根訊息與宿主喚醒）：寫入失敗時沒有任何一方會補送，父會話就停在原地。 */
  private readonly hostMessages = new Set<string>();
  private reason: string | undefined;

  constructor(private readonly state: RunState) {}

  /** run 必須以失敗結束的原因；先到者保留。 */
  get failure(): string | undefined { return this.reason; }

  /** 根訊息與宿主喚醒都在送訊前登記：事件可能在送訊呼叫返回之前就到。 */
  sent(messageID: string): void { this.hostMessages.add(messageID); }

  readonly onRuntimeEvent = (event: PiRuntimeEvent): void => {
    const error = this.state.scrub(event.error);
    this.state.mark('engine_runtime_event', { ...event, error });
    if (event.type === 'delivery_failed') {
      if (this.hostMessages.has(event.messageID)) this.fail(`engine refused a host message after accepting it: ${error}`);
      return;
    }
    // 上面列出的控制面拒收不算遺失；其餘代表根會話永遠收不到子代理結果。
    if (!(event.reason === 'rejected' && HARMLESS_REJECTIONS.has(event.error)) && event.parentID === this.state.rootId) {
      this.fail(`completion notice of a subagent was lost (${event.reason}): ${error}`);
    }
  };

  /** 只在啟動器沒有主動關閉引擎時呼叫：Worker 已不在，之後的任何呼叫都會失敗。 */
  workerExited(exit: WorkerExit): void {
    const how = exit.signal ?? `code ${exit.code}`;
    const detail = exit.detail ? this.state.scrub(exit.detail) : undefined;
    this.state.mark('engine_exited', { code: exit.code, signal: exit.signal, ...(detail ? { detail } : {}) });
    this.fail(`managed Pi worker exited (${how})${detail ? `: ${detail}` : ''}`);
  }

  private fail(reason: string): void { this.reason ??= reason; }
}
