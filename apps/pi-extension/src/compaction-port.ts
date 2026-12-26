/** 宿主壓縮（`HostCompactionPort`）向控制面要的事：壓縮投影與保留規則，以及壓縮終態回報。 */
import { COMPACTION_RETENTION_RULES } from './context-feed.js';
import type { ControlClient } from './control-client.js';
import { isPlainObject, nonEmpty } from './facts.js';
import type { SessionStore } from './session-state.js';
import type { CompactionReport, HostCompactionPort, PendingFailurePort } from './types.js';

type FailedCompaction = Extract<CompactionReport, { status: 'failed' }>;
/** `errorName` 只用控制面認得的類別名稱；宿主內部代碼（如 `summarization_failed`）一律不外傳。 */
const compactionErrorName = ({ errorName, statusCode, timeoutSource }: FailedCompaction): string =>
  errorName === 'compaction_aborted' ? 'MessageAbortedError'
    : statusCode === 401 || statusCode === 403 ? 'ProviderAuthError'
    : statusCode !== undefined || timeoutSource ? 'APIError'
    : 'UnknownError';

export function createCompactionPort(control: ControlClient, sessions: SessionStore, contextEnabled: boolean): Omit<HostCompactionPort, keyof PendingFailurePort> {
  const prepareCompaction: HostCompactionPort['prepareCompaction'] = async (sessionID, signal) => {
    // reject 時宿主取消壓縮，不落回 Pi 的預設摘要。
    if (!contextEnabled) throw new Error('denied: compaction disabled');
    const projection = await control.call(sessionID, 'context.prepare', { placement: 'compacting' }, { signal });
    const text = isPlainObject(projection) && nonEmpty(projection.text) ? projection.text : undefined;
    return { instructions: [text, COMPACTION_RETENTION_RULES].filter(Boolean).join('\n\n') };
  };

  const reportCompaction: HostCompactionPort['reportCompaction'] = (sessionID, report) => {
    if (report.status === 'ended') {
      // V20 §4.2：`ended` 可能晚於下一個 `context` hook 完成的重新錨定（可見版本已換新）。每個已錨定的壓縮抵銷一個 `ended`；
      // 只有找不到錨定的 `ended` 才清掉可見版本。
      const state = sessions.get(sessionID);
      // 新的壓縮取代舊摘要：先前錨定失敗的那一次不必再補，下一次請求會錨定最新的。
      state.owedAnchor = undefined;
      // 壓縮確認成功：保留中的溢出失敗由續跑取代，不再當成最終錯誤。
      if (state.failedAttempt?.overflow) state.failedAttempt = undefined;
      state.endedCompactions += 1;
      if (state.anchoredCompactions < state.endedCompactions) state.visibleContext = undefined;
      void control.report(sessionID, 'model.event', { kind: 'compaction', status: 'ended' });
      return;
    }
    const { statusCode, timeoutSource } = report;
    void control.report(sessionID, 'model.event', { kind: 'compaction', status: 'failed', errorName: compactionErrorName(report),
      ...(statusCode !== undefined ? { statusCode } : {}), ...(timeoutSource ? { hint: 'timeout', timeoutHint: true } : {}) });
  };

  return { prepareCompaction, reportCompaction };
}
