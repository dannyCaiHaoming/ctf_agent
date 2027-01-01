/**
 * 本機的 OpenAI 相容假模型：依呼叫端給的函式產生回覆，走真實 HTTP 與 SSE。
 * 只證明工程鏈路（組裝、串流、工具、紀錄）正確，不代表任何真實模型的行為。
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ScriptedReply {
  text?: string; reasoning?: string; toolCalls?: { name: string; arguments: unknown; /** 省略時依請求序號產生。 */ id?: string }[];
  finishReason?: string; usage?: { prompt_tokens: number; completion_tokens: number } | null;
  /** 非 200 時直接回錯誤。 */
  status?: number;
  /** 送出內容（或錯誤狀態）前等待，或永遠不結束串流。 */
  delayMs?: number; hang?: boolean;
}
export interface ChatMessage { role: string; content?: unknown; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string }
export interface ChatRequest { model: string; messages: ChatMessage[]; tools?: { function: { name: string } }[]; [key: string]: unknown }
export interface ReceivedRequest { body: ChatRequest; headers: IncomingMessage['headers'] }

const contentText = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content) ? content.map(p => (p as { text?: string }).text ?? '').join('') : '';

export const systemText = (request: ChatRequest): string => request.messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => contentText(m.content)).join('\n');
/** 某個工具最近一次的結果文字；沒有就是空字串。 */
export function lastResult(request: ChatRequest, tool: string): string {
  const ids = request.messages.flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === tool).map(c => c.id);
  return contentText(request.messages.findLast(m => m.role === 'tool' && ids.includes(m.tool_call_id!))?.content);
}
export const calledTools = (request: ChatRequest): string[] => request.messages.flatMap(m => m.tool_calls ?? []).map(c => c.function.name);

export async function startScriptedModel(reply: (request: ChatRequest, index: number) => ScriptedReply) {
  const requests: ReceivedRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatRequest, index = requests.push({ body, headers: req.headers });
    const answer = reply(body, index);
    if (answer.status && answer.status !== 200) {
      if (answer.delayMs) await new Promise(resolve => setTimeout(resolve, answer.delayMs));
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `scripted status ${answer.status}` } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: unknown, finish: string | null = null, extra: object = {}) =>
      res.write(`data: ${JSON.stringify({ id: `chat-${index}`, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    send({ role: 'assistant' });
    if (answer.delayMs) await new Promise(resolve => setTimeout(resolve, answer.delayMs));
    if (answer.hang) return;
    if (answer.reasoning) send({ reasoning_content: answer.reasoning });
    if (answer.text) send({ content: answer.text });
    answer.toolCalls?.forEach((call, i) => send({ tool_calls: [{ index: i, id: call.id ?? `call_${index}_${i + 1}`, type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments) } }] }));
    send({}, answer.finishReason ?? (answer.toolCalls?.length ? 'tool_calls' : 'stop'));
    if (answer.usage !== null) res.write(`data: ${JSON.stringify({ id: `chat-${index}`, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { ...(answer.usage ?? { prompt_tokens: 100 + index, completion_tokens: 10 }), total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}
export type ScriptedModel = Awaited<ReturnType<typeof startScriptedModel>>;
