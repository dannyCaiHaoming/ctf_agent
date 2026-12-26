/**
 * 任何訊息進引擎前唯一的入口（`IncomingMessagePort`）：先問控制面，拒絕就不寫入引擎。
 * 完成通知顯示與 context 投影以 suffix 回給宿主附加在訊息後面。
 */
import { rememberDispatch, type ContextFeed } from './context-feed.js';
import type { ControlClient } from './control-client.js';
import { completionText, type CompletionDisplay } from './display.js';
import { isPlainObject } from './facts.js';
import type { IncomingState, SessionState, SessionStore } from './session-state.js';
import type { IncomingMessage, IncomingMessagePort } from './types.js';

/**
 * 控制面拒收一則完成通知時的固定回覆（重複、對不上任何派工，或該 child 的可靠性失敗尚未定案、由宿主隔離後自行通知）。
 * 控制面回覆沒有結構化的拒絕碼，只認整句完全相符；傳輸失敗、格式錯誤與其他 `denied:` 一律照一般失敗處理。
 */
const REFUSED_NOTICE_REPLIES: ReadonlySet<string> = new Set(['denied: duplicate completion', 'denied: completion correlation', 'denied: completion superseded']);

/** 拒收的通知沒有寫入引擎，也沒有要補做的前置步驟：登記失敗只會讓父 session 的下一次模型呼叫被 gate 拒絕。 */
const isRefusedNotice = (message: IncomingMessage, error: unknown): boolean =>
  message.synthetic && error instanceof Error && REFUSED_NOTICE_REPLIES.has(error.message);

export function createIncomingPort(control: ControlClient, sessions: SessionStore, feed: ContextFeed): IncomingMessagePort {
  const failures = sessions.pendingFailures;

  /**
   * §9.2 第 7 項：同一次執行內不清；下一則訊息受理時清除，先重試失敗的那一步，再失敗才拒絕這則訊息。
   * `chat_message`／`context_prepare` 的重試就是這則訊息自己的步驟。
   */
  const retryPending = async (sessionID: string, state: SessionState): Promise<void> => {
    if (failures.clearPendingFailure(sessionID) === 'compaction') {
      // 壓縮重試由送訊入口在呼叫本 port 前的 `prepareForDelivery` 完成；仍登記著代表沒有重試成功，不可放行。
      failures.setPendingFailure(sessionID, 'compaction');
      throw new Error('denied: compaction failed');
    }
    const owed = state.owedAnchor;
    if (owed === undefined) return;
    try {
      await feed.anchorText(sessionID, state, owed);
      state.owedAnchor = undefined;
    } catch {
      failures.setPendingFailure(sessionID, 'anchor');
      throw new Error('denied: compaction re-anchor failed');
    }
  };

  const accept = async (sessionID: string, state: SessionState, message: IncomingMessage, incoming: IncomingState): Promise<void> => {
    if (!state.running) await retryPending(sessionID, state);
    if (!incoming.accepted) {
      // `synthetic` 只來自宿主（模型無法構造訊息），控制面只認帶旗標的完成通知。
      const parts = message.parts.map(part => ({ type: 'text', text: part.text, ...(message.synthetic || part.synthetic ? { synthetic: true } : {}) }));
      // 完成通知之前要先讓 child 的失敗事實到達控制面，否則控制面會把可靠性失敗當成一般錯誤收下。
      if (message.synthetic) await control.flushAll();
      let reply: unknown;
      try {
        reply = await control.call(sessionID, 'chat.message', { agent: message.agent, messageID: message.messageID, parts });
      } catch (error) {
        if (!isRefusedNotice(message, error)) failures.setPendingFailure(sessionID, 'chat_message');
        throw error;
      }
      incoming.displays = isPlainObject(reply) && Array.isArray(reply.completionDisplays) ? reply.completionDisplays as CompletionDisplay[] : [];
      incoming.accepted = true;
      if (!message.synthetic) rememberDispatch(state, message.parts.map(part => part.text).join('\n'));
    }
    const suffix = incoming.displays.map(completionText);
    let context: string | undefined;
    try {
      context = await feed.append(sessionID, state, { placement: 'chat.message', messageID: message.messageID });
    } catch (error) {
      failures.setPendingFailure(sessionID, 'context_prepare');
      throw error;
    }
    if (context) suffix.push(context);
    incoming.suffix = suffix;
  };

  return {
    onIncomingMessage: async (sessionID, message) => {
      const state = sessions.get(sessionID);
      let incoming = state.incoming.get(message.messageID);
      if (!incoming) { incoming = { accepted: false, displays: [] }; state.incoming.set(message.messageID, incoming); }
      // 同一 messageID 併發或重送：共用一次嘗試，控制面只收一次 `chat.message`，重送回同一份 suffix。
      while (incoming.inflight) await incoming.inflight.catch(() => undefined);
      const current = incoming;
      if (current.suffix === undefined) {
        current.inflight = accept(sessionID, state, message, current);
        try { await current.inflight; } finally { current.inflight = undefined; }
      }
      return { suffix: [...current.suffix ?? []] };
    }
  };
}
