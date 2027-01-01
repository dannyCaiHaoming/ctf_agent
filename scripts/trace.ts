/**
 * 只讀已保存的紀錄，還原一次 run 的模型與工具交互。
 *
 *   npx tsx scripts/trace.ts <run 目錄>                 時間線
 *   npx tsx scripts/trace.ts <run 目錄> request <n>     第 n 次請求實際送出的內容與上下文變化
 *   npx tsx scripts/trace.ts <run 目錄> response <n>    第 n 次輸出
 *   npx tsx scripts/trace.ts <run 目錄> tool <call id>  參數、原始結果、處理後結果、模型實際收到的內容
 *   npx tsx scripts/trace.ts <run 目錄> memory|retrieval|exploration|compaction|cycles|handoff|omitted|stop
 */
import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import { loadTrace, type LoadedTrace, type TraceEvent } from '../apps/launcher/src/trace.js';

const NONE = '未發生';
const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
const short = (value: unknown, max = 100): string => { const s = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').replace(/\s+/g, ' '); return s.length > max ? `${s.slice(0, max)}…` : s; };
/** 舊紀錄與沒有開始事件的壓縮沒有序號。 */
const cycleTag = (event: TraceEvent): string => typeof event.cycle === 'number' ? ` cycle ${event.cycle}` : '';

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

  private sentText(messageId: unknown): string | null {
    if (typeof messageId !== 'string') return null;
    const sent = this.full(this.of('message.sent', { message: messageId })[0]);
    return typeof sent?.text === 'string' ? sent.text : null;
  }

  retrieval() {
    const found = this.of(/^retrieval\./).map(e => this.full(e)!);
    return found.length ? found.map(e => {
      const event = this.events.find(x => x.seq === e.seq)!, end = e.toolCallId ? this.find('tool.end', { toolCallId: e.toolCallId }) : undefined;
      const systemInject = e.type === 'retrieval.inject' && e.trigger === 'session_start';
      const reached = systemInject ? '隨 system prompt 進入每次請求' : e.type === 'retrieval.defer' ? '未注入' : this.reached(event);
      const injectedContent = e.type === 'retrieval.inject' && e.trigger === 'tool_fingerprint'
        ? this.sentText(e.message)
        : end ? end.result === 'same_as_raw' ? end.raw : end.result : null;
      return {
        seq: e.seq, type: e.type, trigger: e.trigger, source: e.source, query: e.query ?? e.item ?? null,
        item: e.item ?? null, ruleId: e.ruleId ?? null, score: e.score ?? null, matchedTags: e.matchedTags ?? null,
        sourceToolCalls: e.sourceToolCalls ?? null, bytes: e.bytes ?? null, message: e.message ?? null, reason: e.reason ?? null,
        results: e.results ?? null, emptyReason: e.emptyReason ?? null, injectedInRequest: reached, injectedContent
      };
    }) : NONE;
  }

  exploration() {
    const plans = this.of('exploration.plan').map(e => this.full(e)!);
    const results = this.of('exploration.result').map(e => this.full(e)!);
    const duplicates = this.of('exploration.duplicate').map(e => {
      const sent = this.of('message.sent').map(x => this.full(x)).find(x => Array.isArray(x?.duplicates) && (x.duplicates as unknown[]).includes(e.id));
      const delivered = sent ? this.reached(sent as TraceEvent) : null;
      return {
        seq: e.seq, at: e.at, id: e.id, actionId: e.actionId, tool: e.tool, label: e.label, ref: e.ref ?? null,
        occurrence: e.occurrence ?? null, threshold: e.threshold ?? null, reminded: e.reminded === true, compaction: e.compaction === true,
        ...(e.readFromStart !== undefined ? { readFromStart: e.readFromStart } : {}),
        deliveredInRequest: delivered,
        status: e.reminded !== true ? '只記紀錄（未提醒）' : delivered === null ? '已排入提醒但沒有送達' : `已注入（第 ${delivered} 次請求）`
      };
    });
    const injects = this.of('exploration.inject').map(e => {
      const full = this.full(e)!;
      const delivered = this.reached(full as TraceEvent);
      return {
        seq: e.seq, at: e.at, trigger: e.trigger ?? null, items: full.items ?? [], message: full.message ?? null,
        status: delivered === null ? '有返回但沒有注入' : `已注入（第 ${delivered} 次請求）`
      };
    });
    return {
      plans: plans.length ? plans.map(e => ({
        seq: e.seq, at: e.at, id: e.id, goal: e.goal, candidateCount: e.candidateCount ?? null, chosenIndex: e.chosenIndex ?? null,
        chosenAction: e.chosenAction ?? null, cost: e.cost ?? null, risk: e.risk ?? null, reversible: e.reversible ?? null,
        premise: e.premise ?? null, activeCount: e.activeCount ?? null, toolCallId: e.toolCallId ?? null
      })) : NONE,
      results: results.length ? results.map(e => ({
        seq: e.seq, at: e.at, id: e.id, outcome: e.outcome ?? null, superseded: e.superseded ?? [], activeCount: e.activeCount ?? null,
        summary: e.summary ?? null, evidence: e.evidence ?? [], toolCallId: e.toolCallId ?? null
      })) : NONE,
      duplicates: duplicates.length ? duplicates : NONE,
      injections: injects.length ? injects : NONE
    };
  }

  /** 生命週期欄位與 aftermath 以 session+cycle 配對；舊紀錄缺欄為 null。 */
  compactions() {
    const starts = this.of('compaction.start');
    return starts.length ? starts.map(s => {
      const start = this.full(s)!, next = this.events.find(e => e.type === 'model.request' && e.session === s.session && e.kind === 'turn' && e.seq > s.seq);
      const end = this.full(this.events.find(e => e.type === 'compaction.end' && e.session === s.session && e.seq > s.seq && (s.cycle === undefined || e.cycle === s.cycle)));
      const after = s.cycle === undefined ? undefined : this.find('compaction.aftermath', { session: s.session, cycle: s.cycle });
      return {
        session: s.session, reason: s.reason, cycle: s.cycle ?? null, tokensBefore: s.tokensBefore, summarized: start.summarized, kept: start.kept, status: end?.status ?? '沒有結束紀錄',
        // 舊紀錄沒有來源欄位。
        source: end?.source ?? null, ...(end?.fallbackReason ? { fallbackReason: end.fallbackReason } : {}), ...(end?.cancelReason ? { cancelReason: end.cancelReason } : {}),
        durationMs: end?.durationMs ?? null, summaryRequests: end?.summaryRequests ?? null, summaryUsage: end?.summaryUsage ?? null, sincePrevCompactionMs: end?.sincePrevCompactionMs ?? null,
        summary: end?.summary ?? null, nextRequest: next?.request ?? null,
        aftermath: after ? {
          observedTokens: after.observedTokens, firstTools: after.firstTools, actionCategory: after.actionCategory,
          crossedCompactionDuplicates: after.crossedCompactionDuplicates, sinceCompactionMs: after.sinceCompactionMs
        } : null
      };
    }) : NONE;
  }

  /**
   * 每個完成壓縮週期的只讀摘要：一般請求數、重試、壓縮後首批與整段跨壓縮重複、筆記候選／入選／送達、
   * 首個一般請求的輸入、首批後觀察量與用量回報數。失敗／取消與缺配對另列，不當成新週期邊界。
   */
  compactionCycles() {
    const starts = this.of('compaction.start').map(e => this.full(e)!);
    const ends = this.of('compaction.end').map(e => this.full(e)!);
    const usageOf = (event: Record<string, unknown> | undefined): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined => {
      const usage = event?.usage;
      return usage && typeof usage === 'object' && !Array.isArray(usage) && typeof (usage as { input?: unknown }).input === 'number'
        ? usage as { input: number; output: number; cacheRead: number; cacheWrite: number } : undefined;
    };
    const completed = ends.filter(e => e.status === 'completed' && typeof e.cycle === 'number' && starts.some(s => s.session === e.session && s.cycle === e.cycle))
      .sort((a, b) => (a.seq as number) - (b.seq as number));
    const rows: Record<string, unknown>[] = [];
    for (const end of completed) {
      const session = end.session as string, start = starts.find(s => s.session === session && s.cycle === end.cycle)!;
      const next = completed.find(e => e.session === session && (e.seq as number) > (end.seq as number));
      const sessionEnd = this.of('session.end', { session })[0];
      const intervalEnd = Math.min(next ? next.seq as number : Infinity, sessionEnd ? sessionEnd.seq as number : Infinity);
      const inInterval = this.events.filter(e => e.session === session && (e.seq as number) > (end.seq as number) && (e.seq as number) < intervalEnd);
      const turnRequests = inInterval.filter(e => e.type === 'model.request' && e.kind === 'turn');
      const retries = turnRequests.filter(e => e.retryOf !== undefined).length;
      const responses = turnRequests.map(e => this.events.find(x => x.type === 'model.response' && x.session === session && x.request === e.request));
      const reported = responses.map(r => usageOf(r && this.full(r)!));
      const usable = reported.filter((u): u is { input: number; output: number; cacheRead: number; cacheWrite: number } => u !== undefined);
      const totals = usable.length ? {
        input: usable.reduce((sum, u) => sum + u.input, 0), output: usable.reduce((sum, u) => sum + u.output, 0),
        cacheRead: usable.reduce((sum, u) => sum + u.cacheRead, 0), cacheWrite: usable.reduce((sum, u) => sum + u.cacheWrite, 0)
      } : 'unavailable';
      const firstInput = responses.length ? (usageOf(responses[0] && this.full(responses[0])!)?.input ?? 'unavailable') : null;
      const writes = this.events.filter(e => e.type === 'memory.write' && e.session === session && (e.seq as number) < (start.seq as number));
      const active = new Set<string>();
      for (const write of writes) {
        const full = this.full(write)!;
        if (typeof full.note === 'string') active.add(full.note);
        for (const id of (Array.isArray(full.superseded) ? full.superseded : [])) if (typeof id === 'string') active.delete(id);
      }
      const injects = inInterval.filter(e => e.type === 'memory.inject' && e.trigger === 'compaction');
      const includedIds = new Set<string>();
      let deliveredNotes = 0;
      for (const inject of injects) {
        const items = Array.isArray(inject.items) ? inject.items.filter((id): id is string => typeof id === 'string') : [];
        for (const id of items) includedIds.add(id);
        if (typeof inject.message === 'string' && this.of('message.delivered', { message: inject.message }).length) deliveredNotes += items.length;
      }
      const firstRequestSeq = turnRequests.length ? turnRequests[0]!.seq as number : intervalEnd;
      const notice = inInterval.find(e => e.type === 'message.sent' && (e.kind === 'memory' || e.kind === 'reminder') && (e.seq as number) < firstRequestSeq);
      const reminderDelivered = notice ? this.of('message.delivered', { message: notice.message }).length > 0 : false;
      const after = this.find('compaction.aftermath', { session, cycle: end.cycle });
      rows.push({
        session, cycle: end.cycle, status: 'completed', incomplete: this.trace.truncated && intervalEnd === Infinity,
        turnRequests: turnRequests.length, retries, firstBatchCrossed: after?.crossedCompactionDuplicates ?? null, cycleCrossed: inInterval.filter(e => e.type === 'exploration.duplicate' && e.compaction === true).length,
        activeBefore: active.size, included: includedIds.size, deliveredNotes, reminderDelivered,
        firstInput, observedAfterFirstBatch: after?.observedTokens ?? null,
        reportedUsage: `${usable.length}/${turnRequests.length}`, turnUsage: totals
      });
    }
    for (const end of ends) {
      if (end.status === 'completed' && typeof end.cycle === 'number' && starts.some(s => s.session === end.session && s.cycle === end.cycle)) continue;
      rows.push({ session: end.session, cycle: end.cycle ?? null, status: end.status ?? 'failed', incomplete: true, turnRequests: null, retries: null, firstBatchCrossed: null, cycleCrossed: null,
        activeBefore: null, included: null, deliveredNotes: null, reminderDelivered: null, firstInput: null, observedAfterFirstBatch: null, reportedUsage: null, turnUsage: null });
    }
    for (const start of starts) {
      if (ends.some(e => e.session === start.session && e.cycle === start.cycle)) continue;
      rows.push({ session: start.session, cycle: start.cycle ?? null, status: 'incomplete', incomplete: true, turnRequests: null, retries: null, firstBatchCrossed: null, cycleCrossed: null,
        activeBefore: null, included: null, deliveredNotes: null, reminderDelivered: null, firstInput: null, observedAfterFirstBatch: null, reportedUsage: null, turnUsage: null });
    }
    return rows.length ? rows : NONE;
  }

  /**
   * 分支回報以訊息送給父會話，頂層 `branches` 列出分支會話 id。取父會話裡第一則列出該分支且確實送達的訊息，
   * 訊息、送達紀錄與那次請求都要屬於同一父會話與題目；沒送出或沒送達就是 null（`ctf_solver_branch_run` 的工具結果
   * 只表示已派發，不算收到回報）。
   */
  private branchReport(parent: unknown, child: string, challenge: unknown): { deliveredInRequest: number | null; delivered: unknown } {
    const sent = this.of('message.sent', { session: parent, challenge }).filter(e => Array.isArray(e.branches) && e.branches.includes(child));
    for (const delivery of sent.flatMap(e => this.of('message.delivered', { message: e.message }))) {
      if (delivery.session !== undefined && delivery.session !== parent || delivery.challenge !== undefined && delivery.challenge !== challenge) continue;
      const request = this.request(delivery.request as number);
      if (request.session !== parent || request.challenge !== challenge) continue;
      const messages = (request.payload.messages ?? request.payload.input) as unknown[];
      return { deliveredInRequest: delivery.request as number, delivered: messages[delivery.messageIndex as number] };
    }
    return { deliveredInRequest: null, delivered: null };
  }

  /** 開場自動批次沒有工具呼叫：要有同一代號、父會話與題目、狀態為 `started` 的 `branch.auto`。 */
  private isAutoBranch(dispatch: TraceEvent): boolean {
    return this.of('branch.auto', { toolCallId: dispatch.toolCallId, status: 'started', session: dispatch.from, challenge: dispatch.challenge }).length > 0;
  }

  /** 手動分支要有開始與結束兩筆工具紀錄。供應商的工具呼叫代號可能跨會話重複，所以連父會話與題目一起篩選。 */
  private assertBranchTool(dispatch: TraceEvent): void {
    const id = String(dispatch.toolCallId), own = { toolCallId: id, session: dispatch.from, challenge: dispatch.challenge };
    if (['tool.start', 'tool.end'].every(type => this.of(type, own).length)) return;
    throw new Error(`${this.of(/^tool\.(start|end)$/, { toolCallId: id }).length ? '沒有完整的工具呼叫紀錄' : '沒有工具呼叫'} ${id}`);
  }

  /**
   * 驗證交接的父端收件。代號跨會話可能重複，工具紀錄與送達都只認派出者（父會話與題目）的。驗證是同步的工具呼叫，
   * 紀錄截斷時可能只有開始事件，所以兩端皆缺才拋錯，與手動分支要求兩端齊全不同。
   */
  private verifyTool(dispatch: TraceEvent): { deliveredInRequest: number | null; delivered: unknown } {
    const id = String(dispatch.toolCallId), own = { toolCallId: id, session: dispatch.from, challenge: dispatch.challenge };
    if (!this.of('tool.start', own).length && !this.of('tool.end', own).length) throw new Error(`沒有工具呼叫 ${id}`);
    for (const delivery of this.of('tool.delivered', { toolCallId: id })) {
      // 缺歸屬欄位的送達紀錄由它指向的請求判斷。
      if (delivery.session !== undefined && delivery.session !== dispatch.from || delivery.challenge !== undefined && delivery.challenge !== dispatch.challenge) continue;
      const request = this.request(delivery.request as number);
      if (request.session !== dispatch.from || request.challenge !== dispatch.challenge) continue;
      const messages = (request.payload.messages ?? request.payload.input) as unknown[] | undefined;
      if (messages) return { deliveredInRequest: delivery.request as number, delivered: messages[delivery.messageIndex as number] };
    }
    return { deliveredInRequest: null, delivered: `模型沒有收到（${NONE}）` };
  }

  handoffs() {
    const dispatches = this.of('handoff.dispatch');
    return dispatches.length ? dispatches.map(d => {
      const back = this.find('handoff.return', { handoff: d.handoff, from: d.to, to: d.from, challenge: d.challenge });
      const sent = this.of('message.sent', { session: d.to })[0], received = sent && this.reached(sent);
      let parentGot: { deliveredInRequest: unknown; delivered: unknown } | undefined;
      if (d.kind === 'branch') {
        if (!this.isAutoBranch(d)) this.assertBranchTool(d);
        parentGot = this.branchReport(d.from, String(d.to), d.challenge);
      } else if (back) parentGot = this.verifyTool(d);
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
        case 'retrieval.read': return `  讀取 ${String(e.source)} ${String(e.item)}`;
        case 'retrieval.inject': return `  注入 ${String(e.source)}${e.item ? ` ${String(e.item)}` : ''}${e.trigger ? `（${String(e.trigger)}）` : ''}`;
        case 'retrieval.defer': return `  暫緩注入 ${String(e.item ?? '')}：${String(e.reason ?? '')}`;
        case 'exploration.plan': return `  探索計畫 ${String(e.id)}：${short(e.goal, 50)}（${String(e.chosenAction)}）`;
        case 'exploration.result': return `  探索結果 ${String(e.id)}：${String(e.outcome)}`;
        case 'exploration.duplicate': return `  重複操作 ${String(e.id)} ${String(e.label)}${e.reminded ? '（提醒）' : ''}`;
        case 'exploration.inject': return `  重新注入探索 ${short(e.items)}`;
        case 'compaction.start': return `  壓縮開始${cycleTag(e)}：${String(e.tokensBefore)} tokens，摘要 ${(e.summarized as unknown[]).length} 則、保留 ${(e.kept as unknown[]).length} 則`;
        case 'compaction.end': return `  壓縮結束${cycleTag(e)}：${String(e.status)}${e.source ? `，摘要來源 ${String(e.source)}` : ''}${e.fallbackReason ? `（退回原因 ${String(e.fallbackReason)}）` : ''}${e.cancelReason ? `（取消原因 ${String(e.cancelReason)}）` : ''}${typeof e.durationMs === 'number' ? `，${e.durationMs}ms` : ''}`;
        case 'compaction.aftermath': return `  壓縮後首批工具${cycleTag(e)}：${String(e.actionCategory)}（${(e.firstTools as string[]).join('、')}），context ${String(e.observedTokens)}，跨壓縮重複 ${String(e.crossedCompactionDuplicates ?? '未知')}`;
        case 'handoff.dispatch': return `  交接 ${String(e.from)} → ${String(e.to)}`;
        case 'handoff.return': return `  交回 ${String(e.from)} → ${String(e.to)}：${String(e.status)}`;
        // 分支與 probes 只列結構化摘要：不含分支自述與命令參數。
        case 'branch.auto': return `  自動分支 ${String(e.status)}${e.reason ? `（${String(e.reason)}）` : ''}，請求 ${String(e.requested)} 路`;
        case 'branch.batch': {
          // 紀錄欄位不全時省略該欄，只計得出狀態的分支。
          const statuses = new Map<string, number>(), modes = new Set<string>();
          for (const item of Array.isArray(e.outcomes) ? e.outcomes : []) {
            const { status, httpMode } = (item ?? {}) as { status?: unknown; httpMode?: unknown };
            if (typeof status === 'string' && status) statuses.set(status, (statuses.get(status) ?? 0) + 1);
            if (typeof httpMode === 'string' && httpMode) modes.add(httpMode);
          }
          const counts = [...statuses].map(([status, count]) => `${status} ${count}`).join('、');
          // 分支層的有效 HTTP 模式優先；舊紀錄只有批次層。
          const access = [...modes].join('／') || (typeof e.httpMode === 'string' ? e.httpMode : '');
          const details = [
            typeof e.requested === 'number' ? `請求 ${e.requested}` : '',
            typeof e.maxConcurrent === 'number' ? `峰值 ${e.maxConcurrent}` : '',
            access ? `模式 ${access}` : ''
          ].filter(Boolean).join('、');
          const batch = e.batch !== undefined && e.batch !== null ? ` #${String(e.batch)}` : '';
          const label = [
            typeof e.trigger === 'string' ? e.trigger : '', typeof e.wave === 'number' ? `wave ${e.wave}` : '', typeof e.mode === 'string' ? e.mode : ''
          ].filter(Boolean).join('、');
          return `  分支批次${batch}${label ? `（${label}）` : ''}${details ? `：${details}` : ''}${counts ? `（${counts}）` : ''}`;
        }
        case 'branch.thinking': return `  分支思考降檔 ${String(e.session)}：${String(e.from)}→${String(e.effective)}${e.inflightAborted ? '（中止在途回合）' : ''}${e.error ? `，錯誤 ${short(r.error, 80)}` : ''}`;
        case 'branch.cancel': {
          const count = (list: unknown) => Array.isArray(list) ? list.length : 0;
          return `  lead 取消分支：${count(e.cancelled) + count(e.cancelling)} 支${e.refused ? `（拒單 ${String(e.refused)}）` : ''}`;
        }
        case 'branch.cleanup_error': return `  分支回收錯誤 ${String(e.session)}（批次 #${String(e.batch)}）：${short(r.error, 80)}`;
        // 舊紀錄沒有 concurrencyCap。
        case 'job.probes': return `  probes 准入 ${String(e.toolCallId)}：${String(e.probes)} 個${e.concurrencyCap !== undefined ? `，並發上限 ${String(e.concurrencyCap)}` : ''}`;
        case 'job.probes.settled': return `  probes 落定 ${String(e.job)}：${String(e.state)}，${String(e.started)}/${String(e.probes)} 啟動${Number(e.failedToStart) > 0 ? `（失敗 ${String(e.failedToStart)}）` : ''}，實測峰值 ${String(e.maxConcurrent)}${e.concurrencyCap !== undefined ? `/${String(e.concurrencyCap)}` : ''}`;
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
    if (!directory) throw new Error('用法：npx tsx scripts/trace.ts <run 目錄> [request|response <n> | tool <id> | memory | retrieval | exploration | compaction | cycles | handoff | omitted | stop]');
    const view = RunView.open(directory);
    const views: Record<string, () => unknown> = {
      timeline: () => view.timeline().join('\n'), request: () => view.request(Number(argument)), response: () => view.response(Number(argument)), tool: () => view.tool(argument ?? ''),
      memory: () => view.memory(), retrieval: () => view.retrieval(), exploration: () => view.exploration(), compaction: () => view.compactions(), cycles: () => view.compactionCycles(), handoff: () => view.handoffs(), omitted: () => view.omitted(), stop: () => view.stop()
    };
    if (!Object.hasOwn(views, command)) throw new Error(`未知指令 ${command}`);
    console.log(text(views[command]!()));
  } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
