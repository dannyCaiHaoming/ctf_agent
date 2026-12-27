/** append-only 調查脈絡與壓縮後重新錨定：host 投影只往後附加，壓縮後把派工原文與完整投影重新放回請求。 */
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ControlClient } from './control-client.js';
import { isSubagentBackgroundResult, truncateUtf8, usageTokens } from './facts.js';
import type { Delivery, SessionState, SessionStore } from './session-state.js';

/** V20 §4.2：壓縮後重新呈現的最近派工文字位元組上限。 */
export const DISPATCH_ANCHOR_MAX_BYTES = 8192;
/**
 * V20 §4.2：附加在壓縮摘要指令後的固定保留規則。引擎自己的範本仍是唯一結構：規則明說不得另加標題或章節，
 * 也不含引擎用來辨認舊格式摘要的「Additional Context」字樣。
 */
export const COMPACTION_RETENTION_RULES = [
  'Retention rules from the host for this summary. Put everything into the sections of the template you were given; do not add headings or sections.',
  'Keep, one item per line and only as facts: routes already tried that failed, each with its reason; exact values still needed (identifiers, offsets, hashes, parameters, commands); artifact refs; workbook entry ids; jobs not yet finished (job id and purpose).',
  'State uncertainty plainly. Do not invent results.',
  'Keep the entire summary under 4,000 tokens. When updating a longer previous summary, consolidate and drop superseded progress narration instead of copying it verbatim, but never drop failed routes with their reasons, still-needed exact values, artifact refs, workbook entry ids, or unfinished jobs.'
].join('\n');

/** 只由送訊入口的非 synthetic 訊息餵入（背景完成通知不是派工文字）。 */
export const rememberDispatch = (state: SessionState, text: string): void => {
  if (!isSubagentBackgroundResult(text)) state.lastDispatch = truncateUtf8(text, DISPATCH_ANCHOR_MAX_BYTES);
};

export function createContextFeed(control: ControlClient, sessions: SessionStore, contextEnabled: boolean) {
  /** 投影失敗向外拋（fail closed）；同一版本不在同一 session 附加兩次。 */
  const append = async (sessionID: string, state: SessionState, delivery: Omit<Delivery, 'version'>): Promise<string | undefined> => {
    if (!contextEnabled) return;
    const projection = await control.call(sessionID, 'context.prepare', { ...delivery, visibleVersion: state.visibleContext }) as
      { text?: string; version?: string; unchanged?: boolean; supplement?: boolean } | null;
    // `supplement`：搭在目前可見版本上的一次性區塊（不屬於版本內容），同版本防護不可丟掉它。
    if (!projection?.text || !projection.version || projection.unchanged || state.visibleContext === projection.version && projection.supplement !== true) return;
    state.visibleContext = projection.version;
    state.pendingContext.push({ version: projection.version, ...delivery });
    return projection.text;
  };

  /**
   * V20 §4.2：壓縮後原派工與更早的 host 投影都不在歷史裡，只剩摘要。對最新的壓縮，host 每個 compaction id 重新呈現一次
   * 最近派工文字加完整投影（先丟掉可見版本，控制面才不會回「未變」）。文字只算一次、之後逐字附加，請求前綴才穩定。
   */
  const anchorText = async (sessionID: string, state: SessionState, compactionID: string): Promise<string> => {
    let anchor = state.anchors.get(compactionID);
    if (!anchor) { anchor = {}; state.anchors.set(compactionID, anchor); }
    while (anchor.inflight) await anchor.inflight.catch(() => undefined);
    const current = anchor;
    if (current.text === undefined) {
      current.inflight = (async () => {
        state.visibleContext = undefined;
        const projection = await append(sessionID, state, { placement: 'chat.message', messageID: compactionID });
        const dispatch = state.lastDispatch;
        current.text = ['[CTF host re-anchor after context compaction]',
          dispatch ? `Latest dispatch text of this session, verbatim${dispatch.truncated ? ` (cut to ${DISPATCH_ANCHOR_MAX_BYTES} of ${dispatch.bytes} bytes)` : ''}:\n${dispatch.text}` : 'No dispatch text is recorded for this session.',
          ...(projection ? [projection] : [])].join('\n\n');
        state.anchoredCompactions += 1;
      })();
      try { await current.inflight; } finally { current.inflight = undefined; }
    }
    if (current.text === undefined) throw new Error('denied: compaction re-anchor failed');
    return current.text;
  };

  /** 摘要花費只記在 entry 上，`reportCompaction` 的契約沒有 token 欄位；每個 compaction 補報一次用量，缺值不以 0 代替。 */
  const reportUsage = (sessionID: string, state: SessionState, compactionID: string, usage: unknown): void => {
    const tokens = usageTokens(usage);
    if (!tokens || state.reportedCompactionUsage.has(compactionID)) return;
    state.reportedCompactionUsage.add(compactionID);
    void control.report(sessionID, 'model.event', { kind: 'compaction', status: 'ended', tokens });
  };

  /**
   * `context` hook：Pi 會等待它完成才送出請求，所以錨定一定先於請求。錨定失敗時無法由此擋下請求，改登記 pendingFailure，
   * 由 gate 拒絕。錨定文字放在摘要訊息之後的獨立訊息，不寫進模型自己的摘要。
   */
  const onContext = async (sessionID: string, branch: readonly SessionEntry[], messages: AgentMessage[]): Promise<AgentMessage[] | undefined> => {
    const latest = branch.findLast(entry => entry.type === 'compaction');
    if (!latest) return undefined;
    const state = sessions.get(sessionID);
    reportUsage(sessionID, state, latest.id, latest.usage);
    try {
      const text = await anchorText(sessionID, state, latest.id);
      const index = messages.findIndex(message => message.role === 'compactionSummary');
      const summary = messages[index];
      if (!summary || summary.role !== 'compactionSummary') throw new Error('denied: compaction checkpoint is not in the request');
      state.owedAnchor = undefined;
      const anchor: AgentMessage = { role: 'custom', customType: 'ctf_reanchor', content: [{ type: 'text', text }], display: false, timestamp: summary.timestamp };
      return [...messages.slice(0, index + 1), anchor, ...messages.slice(index + 1)];
    } catch {
      state.owedAnchor = latest.id;
      sessions.pendingFailures.setPendingFailure(sessionID, 'anchor');
      return undefined;
    }
  };

  return { append, anchorText, onContext };
}
export type ContextFeed = ReturnType<typeof createContextFeed>;
