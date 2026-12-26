/**
 * 題後學習專用的 host extension，匯出與 `createPiHostExtension` 同形（受管 Worker 依匯出名載入）。
 * 學習只需要把一段已整理的文字交給模型再收回 JSON：不註冊任何工具、不做 context 投影、不回報事件，只把送訊
 * （`chat.message`）與模型准入（`model.call`）交給學習控制面，其餘一律拒絕。
 */
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createControlClient } from './control-client.js';
import { isPlainObject, positiveInt } from './facts.js';
import type {
  GateHookPort, HostCompactionPort, IncomingMessagePort, PendingFailurePort, PendingFailureSource, PiHostExtensionOptions, PiHostExtensionRuntime,
} from './types.js';

const MIN_TOKEN_LENGTH = 32;
const TOOLS_DISABLED = 'denied: learning tools disabled';

/** 標準與 `createPiHostExtension` 相同；另外要求工具清單為空，帶工具啟動代表接線錯誤。 */
const controlEndpoint = ({ controlUrl, controlToken, tools }: PiHostExtensionOptions): URL => {
  const url = new URL(controlUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || typeof controlToken !== 'string' || controlToken.length < MIN_TOKEN_LENGTH ||
    !Array.isArray(tools) || tools.length > 0) throw new Error('invalid authenticated loopback control service');
  return url;
};

const pendingFailurePort = (): PendingFailurePort => {
  const failures = new Map<string, PendingFailureSource>();
  return {
    hasPendingFailure: sessionID => failures.has(sessionID),
    setPendingFailure: (sessionID, source) => { failures.set(sessionID, source); },
    clearPendingFailure: sessionID => {
      const source = failures.get(sessionID);
      failures.delete(sessionID);
      return source;
    },
  };
};

export function createPiHostExtension(options: PiHostExtensionOptions): PiHostExtensionRuntime {
  const control = createControlClient({
    controlUrl: controlEndpoint(options), controlToken: options.controlToken,
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
  });
  const failures = pendingFailurePort();

  const beforeModelCall: GateHookPort['beforeModelCall'] = async (sessionID, facts) => {
    const reply = await control.call(sessionID, 'model.call', {
      agent: options.sessionHooks.agentOf(sessionID), provider: facts.providerID, model: facts.modelID, requestKind: facts.requestKind,
      engineMaxTokens: facts.engineMaxTokens, requestMaxTokensObserved: facts.requestMaxTokensObserved,
    });
    if (!isPlainObject(reply) || !positiveInt(reply.admitNo) || !positiveInt(reply.maxOutputTokens)) throw new Error('denied: control reply');
    return { admitNo: reply.admitNo, maxOutputTokens: reply.maxOutputTokens };
  };

  // 每個學習 session 只有一次請求：不沿用重試准入（控制面會拒絕第二次准入），串流與終態不回報。
  const gatePort: GateHookPort = {
    ...failures,
    beforeModelCall,
    retryAdmission: () => undefined,
    endAdmission: () => undefined,
    onStreamEvent: () => undefined,
    onRequestSettled: () => undefined,
  };
  const messagePort: IncomingMessagePort = {
    onIncomingMessage: async (sessionID, { agent, messageID, parts }) => {
      try {
        await control.call(sessionID, 'chat.message', { agent, messageID, parts });
      } catch (error) {
        failures.setPendingFailure(sessionID, 'chat_message');
        throw error;
      }
      return { suffix: [] };
    },
  };
  // 一次請求的 session 沒有要壓縮的歷史；需要壓縮（例如 context overflow）就讓它失敗，不落回預設摘要。
  const compactionPort: HostCompactionPort = {
    ...failures,
    prepareCompaction: async () => { throw new Error('denied: compaction disabled'); },
    reportCompaction: () => undefined,
  };
  // 第二道防線：沒有註冊工具，即使引擎仍把某個工具呼叫交過來也擋下。
  const extensionFactory: ExtensionFactory = (pi) => {
    pi.on('tool_call', () => ({ block: true, reason: TOOLS_DISABLED }));
  };

  return { extensionFactory, gatePort, messagePort, compactionPort };
}
