/**
 * 只讀已保存的紀錄，還原一次 run 的模型與工具交互。
 *
 *   npx tsx scripts/trace.ts <run 目錄>                 時間線
 *   npx tsx scripts/trace.ts <run 目錄> request <n>     第 n 次請求實際送出的內容與上下文變化
 *   npx tsx scripts/trace.ts <run 目錄> response <n>    第 n 次輸出
 *   npx tsx scripts/trace.ts <run 目錄> tool <call id>  參數、原始結果、處理後結果、模型實際收到的內容
 *   npx tsx scripts/trace.ts <run 目錄> memory|retrieval|compaction|handoff|omitted|stop
 */
import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { loadTrace, type LoadedTrace, type TraceEvent } from '../apps/launcher/src/trace.js';

const NONE = '未發生';
const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
const short = (value: unknown, max = 100): string => { const s = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').replace(/\s+/g, ' '); return s.length > max ? `${s.slice(0, max)}…` : s; };

export class RunView {
  readonly events: TraceEvent[];
  constructor(private readonly trace: LoadedTrace) { this.events = trace.events; }
  static open(directory: string) { return new RunView(loadTrace(directory)); }

  private of(type: string | RegExp, match: Record<string, unknown> = {}): TraceEvent[] {
    return this.events.filter(e => (typeof type === 'string' ? e.type === type : type.test(e.type)) && Object.entries(match).every(([k, v]) => e[k] === v));
  }
  private full(event: TraceEvent | undefined): Record<string, unknown> | undefined { return event && this.trace.resolve(event) as Record<string, unknown>; }
  private find(type: string, match: Record<string, unknown>) { return this.full(this.of(type, match)[0]); }

  /** 供應商收到的請求主體；遮蔽處以 `[redacted:…]` 標示。 */
  request(n: number) {
    const event = this.find('model.request', { request: n });
    if (!event) throw new Error(`沒有第 ${n} 次請求`);
    return event as Record<string, unknown> & { payload: Record<string, unknown> };
  }
  response(n: number) { return this.find('model.response', { request: n }) ?? { status: '沒有輸出紀錄（請求未完成）' }; }

  /** 同一次工具呼叫的三個階段：原始結果、執行階段處理後、模型實際收到的訊息。 */
  tool(id: string) {
    const start = this.find('tool.start', { toolCallId: id }), end = this.find('tool.end', { toolCallId: id }), delivered = this.of('tool.delivered', { toolCallId: id })[0];
    if (!start && !end) throw new Error(`沒有工具呼叫 ${id}`);
    const payload = delivered && this.request(delivered.request as number).payload, messages = payload && (payload.messages ?? payload.input) as unknown[];
    return {
      triggeredByRequest: start?.request ?? null, tool: start?.tool, arguments: start?.arguments, startedAt: start?.at, endedAt: end?.at ?? null, durationMs: end?.durationMs ?? null, executed: end?.executed ?? false,
      raw: end ? end.raw : '工具沒有結束紀錄', processed: end?.result === 'same_as_raw' ? end.raw : end?.result, processing: end?.processing ?? null,
      deliveredInRequest: delivered?.request ?? null, delivered: messages ? messages[delivered!.messageIndex as number] : `模型沒有收到（${NONE}）`,
      isError: end?.isError ?? null, error: end?.error ?? null, exitCode: end?.exitCode ?? null, timedOut: end?.timedOut ?? null, sourceTruncated: end?.sourceTruncated ?? null, sourceComplete: end?.sourceComplete ?? null, files: end?.files ?? []
    };
  }

  /** 工具結果或注入訊息第一次出現在哪次請求；沒有就是沒送達。 */
  private reached(event: TraceEvent): number | null {
    const hit = event.message ? this.of('message.delivered', { message: event.message })[0] : event.toolCallId ? this.of('tool.delivered', { toolCallId: event.toolCallId })[0] : undefined;
    return hit ? hit.request as number : null;
  }
  /** 之後的模型輸出（文字或工具參數）逐字提到這個代號；只有這種情況才算「模型明確引用」。 */
  private cited(id: string, after: number): number[] {
    return this.of('model.response').filter(e => e.seq > after && new RegExp(`${id.replace(/[^\w-]/g, '\\$&')}(?![\\w-])`).test(JSON.stringify([e.text, e.toolCalls].map(v => this.trace.resolve(v))))).map(e => e.request as number);
  }

  memory() {
    const reads = this.of('memory.read'), injects = this.of('memory.inject'), writes = this.of('memory.write').map(e => this.full(e)!);
    return {
      writes: writes.length ? writes.map(e => ({ seq: e.seq, at: e.at, trigger: e.trigger ?? 'model', note: e.note ?? null, content: e.content ?? e.saved, supersedes: e.superseded ?? [], citedInRequests: e.note ? this.cited(String(e.note), e.seq as number) : [] })) : NONE,
      reads: reads.length ? reads.map(e => ({ seq: e.seq, at: e.at, trigger: e.trigger, query: e.query, returned: e.returned, status: e.empty ? '讀取但沒有結果' : this.reached(e) === null ? '有返回但沒有注入' : `已注入（第 ${this.reached(e)} 次請求）` })) : '沒有執行讀取',
      injections: injects.length ? injects.map(e => ({ seq: e.seq, at: e.at, trigger: e.trigger, items: e.items, status: this.reached(e) === null ? '有返回但沒有注入' : `已注入（第 ${this.reached(e)} 次請求）` })) : NONE
    };
  }

  retrieval() {
    const found = this.of(/^retrieval\./).map(e => this.full(e)!);
    return found.length ? found.map(e => {
      const event = this.events.find(x => x.seq === e.seq)!, end = e.toolCallId ? this.find('tool.end', { toolCallId: e.toolCallId }) : undefined, reached = e.type === 'retrieval.inject' ? '隨 system prompt 進入每次請求' : this.reached(event);
      return { seq: e.seq, type: e.type, trigger: e.trigger, source: e.source, query: e.query ?? e.item ?? null, results: e.results ?? null, emptyReason: e.emptyReason ?? null, injectedInRequest: reached, injectedContent: end ? end.result === 'same_as_raw' ? end.raw : end.result : null };
    }) : NONE;
  }

  compactions() {
    const starts = this.of('compaction.start');
    return starts.length ? starts.map(s => {
      const start = this.full(s)!, end = this.full(this.events.find(e => e.type === 'compaction.end' && e.session === s.session && e.seq > s.seq)), next = this.events.find(e => e.type === 'model.request' && e.session === s.session && e.kind === 'turn' && e.seq > s.seq);
      return { session: s.session, reason: s.reason, tokensBefore: s.tokensBefore, summarized: start.summarized, kept: start.kept, status: end?.status ?? '沒有結束紀錄', summary: end?.summary ?? null, nextRequest: next?.request ?? null };
    }) : NONE;
  }

  handoffs() {
    const dispatches = this.of('handoff.dispatch');
    return dispatches.length ? dispatches.map(d => {
      const back = this.find('handoff.return', { handoff: d.handoff }), parentGot = back ? this.tool(String(d.toolCallId)) : undefined, sent = this.of('message.sent', { session: d.to })[0], received = sent && this.reached(sent);
      return { from: d.from, to: d.to, dispatched: this.full(d)!.text, childReceivedInRequest: received ?? null, childRequests: this.of('model.request', { session: d.to }).map(e => e.request),
        status: back?.status ?? '沒有返回紀錄', error: back?.error ?? null, childFinalText: back?.childText ?? null, childTextTruncated: back?.childTextTruncated ?? null, returned: back?.returned ?? null, parentReceivedInRequest: parentGot?.deliveredInRequest ?? null, parentReceived: parentGot?.delivered ?? null };
    }) : NONE;
  }

  /** 沒有完整進入模型、或保存時被改寫的內容。 */
  omitted() {
    const list = [
      ...this.of('tool.end').flatMap(e => [e.processing === 'truncated' ? { what: '工具結果回給模型前被截斷', toolCallId: e.toolCallId } : [], e.sourceTruncated ? { what: '來源輸出超過擷取上限', toolCallId: e.toolCallId } : []].flat()),
      ...this.of('tool.undelivered').map(e => ({ what: '工具結果沒有送達模型（之後沒有請求）', toolCallId: e.toolCallId })), ...this.of('message.undelivered').map(e => ({ what: '訊息沒有送達模型', message: e.message })),
      ...this.of('model.request').filter(e => (e.context as { removed?: unknown[] } | undefined)?.removed?.length).map(e => ({ what: `第 ${String(e.request)} 次請求不再包含先前的訊息`, count: (e.context as { removed: unknown[] }).removed.length })),
      ...this.events.filter(e => e.redactions).map(e => ({ what: '保存時遮蔽秘密', seq: e.seq, type: e.type, count: e.redactions })),
      ...(this.trace.truncated ? [{ what: '紀錄檔最後一行不完整（行程可能中途結束）' }] : [])
    ];
    return list.length ? list : NONE;
  }

  stop() {
    const end = this.full(this.of('run.end')[0]), reason = this.of('run.stop')[0];
    return { status: end?.status ?? '沒有結束紀錄（行程可能中途結束）', stopReason: end?.stopReason ?? reason?.reason ?? null, challenges: this.of('challenge.end').map(e => { const { challenge, outcome, endReason, finalText } = this.full(e)!; return { challenge, outcome, endReason, finalText }; }), usage: end?.usage ?? null, problems: end?.problems ?? [] };
  }

  timeline(): string[] {
    const line = (e: TraceEvent): string | undefined => {
      const r = this.full(e)!;
      switch (e.type) {
        case 'run.start': return `run ${String(e.run)} 開始，profile ${String(e.profile)}`;
        case 'session.start': return `會話 ${String(e.session)}：${String(e.provider)}/${String(e.model)}，${(e.tools as unknown[]).length} 個工具`;
        case 'message.sent': return `→ ${String(e.session)} [${String(e.kind)}] ${short(r.text)}`;
        case 'model.request': return `請求 #${String(e.request)} ${String(e.session)}${e.kind === 'compaction' ? '（壓縮摘要）' : `：${String((e.context as { messages: number }).messages)} 則訊息，新增 ${String((e.context as { added: unknown[] }).added.length)}`}${e.retryOf ? `，重試 #${String(e.retryOf)}` : ''}`;
        case 'model.response': return `輸出 #${String(e.request)} ${String(e.finishReason)}，${String(e.latencyMs)}ms，用量 ${short(e.usage, 80)}${e.error ? `，錯誤 ${short(r.error)}` : ''}${e.text ? `，文字「${short(r.text, 60)}」` : ''}`;
        case 'tool.start': return `  工具 ${String(e.tool)} ${String(e.toolCallId)} ${short(r.arguments)}`;
        case 'tool.end': return `  結果 ${String(e.toolCallId)}${e.isError ? ' 失敗' : ''}${e.exitCode !== null ? ` exit=${String(e.exitCode)}` : ''} ${short(e.result === 'same_as_raw' ? r.raw : r.result)}`;
        case 'memory.write': return `  筆記 ${String(e.note ?? 'experience')}`;
        case 'memory.inject': return `  重新注入筆記 ${short(e.items)}`;
        case 'retrieval.search': return `  檢索 ${String(e.source)}「${short(e.query, 40)}」→ ${(e.results as unknown[]).length} 筆`;
        case 'compaction.start': return `  壓縮開始：${String(e.tokensBefore)} tokens，摘要 ${(e.summarized as unknown[]).length} 則、保留 ${(e.kept as unknown[]).length} 則`;
        case 'handoff.dispatch': return `  交接 ${String(e.from)} → ${String(e.to)}`;
        case 'handoff.return': return `  交回 ${String(e.from)} → ${String(e.to)}：${String(e.status)}`;
        case 'run.stop': return `停止：${String(e.reason)}`;
        case 'challenge.end': return `題目 ${String(e.challenge)}：${String(e.outcome)}（${String(e.endReason)}）`;
        case 'run.end': return `run 結束：${String(e.status)}（${String(e.stopReason)}）`;
        default: return undefined;
      }
    };
    return this.events.flatMap(e => { const s = line(e); return s ? [`${String(e.at).slice(11, 23)} ${s}`] : []; });
  }
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, command = 'timeline', argument] = process.argv.slice(2);
  try {
    if (!directory) throw new Error('用法：npx tsx scripts/trace.ts <run 目錄> [request|response <n> | tool <id> | memory | retrieval | compaction | handoff | omitted | stop]');
    const view = RunView.open(directory);
    const views: Record<string, () => unknown> = {
      timeline: () => view.timeline().join('\n'), request: () => view.request(Number(argument)), response: () => view.response(Number(argument)), tool: () => view.tool(argument ?? ''),
      memory: () => view.memory(), retrieval: () => view.retrieval(), compaction: () => view.compactions(), handoff: () => view.handoffs(), omitted: () => view.omitted(), stop: () => view.stop()
    };
    if (!Object.hasOwn(views, command)) throw new Error(`未知指令 ${command}`);
    console.log(text(views[command]!()));
  } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
