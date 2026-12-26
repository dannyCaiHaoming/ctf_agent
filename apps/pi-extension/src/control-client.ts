/**
 * 控制面 RPC：只連 127.0.0.1 的 Bearer 端點，任何傳輸失敗、逾時或格式錯誤都是拒絕（fail closed）。
 * 用 `node:http` 與專用 Agent：Worker 可能開著 `NODE_USE_ENV_PROXY`（它影響 `fetch` 與全域 Agent），
 * 控制面請求帶 Bearer token，絕不可經過任何代理。
 */
import { Agent, request } from 'node:http';
import { isPlainObject, nonEmpty } from './facts.js';

export interface ControlCallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface ControlClient {
  call: (sessionID: string, operation: string, input: unknown, options?: ControlCallOptions) => Promise<unknown>;
  /** 觀測類事件：同一 session 依送出順序投遞，失敗不阻塞佇列；回傳的 promise 在這一筆送達（或放棄）後完成。 */
  report: (sessionID: string, operation: string, input: unknown) => Promise<void>;
  /** 目前已排入的觀測事件全部送達後完成。 */
  flush: (sessionID: string) => Promise<void>;
  /** 同上，但涵蓋所有 session：跨 session 的因果順序（child 的失敗事實先於給父的完成通知）靠它。 */
  flushAll: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export function createControlClient(options: { controlUrl: URL; controlToken: string; requestTimeoutMs?: number }): ControlClient {
  // 不重用連線：閒置逾時關閉的 keep-alive 連線會讓下一個 RPC 偶發失敗，而 loopback 建連成本可忽略。
  const agent = new Agent({ keepAlive: false });
  const chains = new Map<string, Promise<void>>();

  const post = (body: string, headers: Record<string, string>, signal: AbortSignal) => new Promise<{ ok: boolean; text: string }>((resolve, reject) => {
    const outgoing = request(options.controlUrl, { method: 'POST', agent, signal, headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        if (!response.complete) { reject(new Error('incomplete response')); return; }
        const status = response.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, text: Buffer.concat(chunks).toString('utf8') });
      });
      response.on('close', () => reject(new Error('response closed')));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });

  const call: ControlClient['call'] = async (sessionID, operation, input, { signal, timeoutMs } = {}) => {
    const effectiveTimeout = timeoutMs ?? options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const limit = AbortSignal.timeout(effectiveTimeout);
    let response: { ok: boolean; text: string };
    try {
      // 長時間 RPC 要求控制面送 `\n` keepalive，閒置連線限制才不會切掉等待中的回覆。
      response = await post(JSON.stringify({ sessionID, operation, input }), {
        'content-type': 'application/json', authorization: `Bearer ${options.controlToken}`,
        ...(effectiveTimeout > 60_000 ? { 'x-ctf-heartbeat': '1' } : {})
      }, signal ? AbortSignal.any([signal, limit]) : limit);
    } catch { throw new Error('denied: control unavailable'); }
    let payload: unknown;
    try { payload = JSON.parse(response.text); } catch { if (signal?.aborted || limit.aborted) throw new Error('denied: control unavailable'); }
    if (!response.ok || !isPlainObject(payload) || !('result' in payload)) {
      throw new Error(isPlainObject(payload) && typeof payload.error === 'string' && payload.error.length <= 400 ? payload.error : 'denied: control reply');
    }
    return payload.result;
  };

  const report: ControlClient['report'] = (sessionID, operation, input) => {
    if (!nonEmpty(sessionID)) return Promise.resolve();
    const next = (chains.get(sessionID) ?? Promise.resolve()).then(() => call(sessionID, operation, input)).then(() => undefined, () => undefined);
    chains.set(sessionID, next);
    void next.then(() => { if (chains.get(sessionID) === next) chains.delete(sessionID); });
    return next;
  };

  return { call, report, flush: sessionID => chains.get(sessionID) ?? Promise.resolve(), flushAll: () => Promise.all(chains.values()).then(() => undefined) };
}
