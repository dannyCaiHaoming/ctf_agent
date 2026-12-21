// Loopback RPC between the product plugin (inside OpenCode) and the control service (inside the launcher).
// Same safety properties as OpenCodeBridgeRpcServer: 127.0.0.1 only, per-run random bearer credential, constant-time
// comparison, request size cap. It is written fresh because that class resolves one lease/scope binding per session
// through the policy engine before any operation, which cannot express "unknown session, bind on first hook".
//
// 僅負責傳輸：此檔驗證並解析每個 hook 的一次 POST，再呼叫 `handler`；身份、角色、預算與工具決策
// 都留在 `ControlService.handle()`。任何解析、認證或傳輸失敗都一律拒絕（fail-closed）。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { ControlDenied } from './control-service.js';

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export type ControlHandler = (sessionID: string, operation: string, input: unknown, signal: AbortSignal) => Promise<unknown>;

/**
 * Long-RPC keepalive (r21): only for requests that send `x-ctf-heartbeat: 1`. A handler still pending after `heartbeatIntervalMs`
 * commits HTTP 200 and writes one `\n` per tick (JSON leading whitespace); the final body is `{ result }` or `{ error }`.
 * A handler settling before the first tick keeps the original replies (200 `{ result }` / 403 `{ error }`).
 */
export async function startControlRpc(handler: ControlHandler, options: { heartbeatIntervalMs?: number } = {}): Promise<{ url: string; token: string; close: () => Promise<void> }> {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) throw new Error('heartbeatIntervalMs must be a positive integer');
  const token = randomBytes(24).toString('hex');
  const expected = Buffer.from(token);
  const active = new Set<AbortController>();
  const timers = new Set<NodeJS.Timeout>();
  const server = createServer((request, response) => {
    const controller = new AbortController(); active.add(controller);
    let timer: NodeJS.Timeout | undefined;
    const stopHeartbeat = () => { if (timer) { clearInterval(timer); timers.delete(timer); timer = undefined; } };
    const writable = () => !response.destroyed && !response.writableEnded;
    response.once('close', () => { stopHeartbeat(); if (!response.writableFinished) controller.abort('rpc abandoned'); active.delete(controller); });
    request.once('aborted', () => { stopHeartbeat(); controller.abort('rpc abandoned'); });
    const reply = (ok: boolean, payload: unknown) => {
      stopHeartbeat();
      if (!writable()) return;
      if (response.headersSent) response.end(JSON.stringify(payload));
      else response.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    };
    void (async () => {
      // 1) 檢查本次 run 的 bearer token（constant-time 比較），再要求精確的 POST /control 路由。
      const header = request.headers.authorization ?? '';
      const supplied = Buffer.from(header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { response.writeHead(401).end('unauthorized'); return; }
      if (request.method !== 'POST' || request.url !== '/control') { response.writeHead(404).end('not found'); return; }
      try {
        // 2) 限制請求 body 大小；過大或格式錯誤的 hook 會在碰觸 handler 狀態前就被拒絕。
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += (chunk as Buffer).length;
          if (size > MAX_BODY_BYTES) {
            response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'denied: request too large' }));
            return;
          }
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (typeof body.sessionID !== 'string' || !/^[\w.-]{1,128}$/.test(body.sessionID) || typeof body.operation !== 'string') throw new ControlDenied('malformed request');
        // 3) 長 RPC 可先用 JSON 前導空白（`\n`）送出 200，避免代理因連線閒置而切斷；最終 body 仍是一個 JSON 物件。
        if (request.headers['x-ctf-heartbeat'] === '1' && !controller.signal.aborted) {
          timer = setInterval(() => {
            if (!writable()) { stopHeartbeat(); return; }
            if (!response.headersSent) response.writeHead(200, { 'content-type': 'application/json' });
            response.write('\n');
          }, heartbeatIntervalMs);
          timers.add(timer);
        }
        // 4) 交給 ControlService.handle()；只有固定拒絕訊息會回到模型，其餘錯誤一律折成通用拒絕。
        const result = await handler(body.sessionID, body.operation, body.input, controller.signal);
        reply(true, { result });
      } catch (error) {
        const message = error instanceof ControlDenied ? error.message : 'denied: control error';
        reply(false, { error: message });
      } finally { stopHeartbeat(); }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('control RPC did not bind a TCP port');
  return {
    url: `http://127.0.0.1:${address.port}/control`, token,
    close: () => new Promise<void>(done => { for (const t of timers) clearInterval(t); timers.clear(); for (const controller of active) controller.abort('rpc closed'); server.close(() => done()); server.closeAllConnections(); })
  };
}
