/**
 * Pi 與供應商之間唯一的模型請求出口。每次嘗試固定做四件事：預算准入 → 記錄實際送出的請求主體 → 送出並計時 → 記錄輸出與用量。
 * 設了在途上限時，准入前先排隊取得名額；回應記錄完、且底層事件串流與已送出的請求都確認停下才歸還。
 * dispatcher 與在途嘗試都屬於單一 gateway（即單一 run），不跨 run 共用。
 * 工具迴圈、重試時機與上下文組裝都由 Pi 負責，這裡不改寫任何內容。
 */
import {
  createAssistantMessageEventStream, hasApi, InMemoryCredentialStore, type Api, type AssistantMessage, type AssistantMessageEventStream,
  type FetchFunction, type Model, type SimpleStreamOptions, type TranscriptContext
} from '@earendil-works/pi-ai';
import { streamSimple as anthropicStream } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as completionsStream } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responsesStream } from '@earendil-works/pi-ai/api/openai-responses';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Dispatcher1Wrapper, EnvHttpProxyAgent, type Dispatcher } from 'undici';
import { BudgetExceeded, DeadlineExceeded, type BudgetPort, type RunBudget, type TokenUsage } from './budget.js';
import { isPlainObject, PROVIDER_TIMER_MAX_MS, type LimitField, type LoadedPiConfig, type PiProvider, type ProviderTimeouts } from './pi-config.js';
import type { BlobRef, Trace } from './trace.js';

const ABORT_GRACE_MS = 500;
/** 收尾時等在途嘗試停下、以及等連線正常關閉的上限。 */
const CLOSE_GRACE_MS = 1000;
const LIMIT_FIELDS: readonly LimitField[] = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'];
/** 各 API 請求主體中屬於「上下文」的欄位；其餘欄位就是請求參數。 */
const CONTEXT_FIELDS = ['system', 'instructions', 'messages', 'input', 'tools'];

/** 不可重試的本地拒絕；文字刻意避開 Pi 判為暫時性錯誤的字樣。 */
class Refused extends Error {}

export interface CallScope {
  readonly session: string;
  readonly role: string;
  readonly challenge: string;
  /** 目前這個請求是正常回合還是壓縮摘要。 */
  kind(): 'turn' | 'compaction';
  /** 請求寫入紀錄後呼叫：收到實際送出的訊息清單，用來確認工具結果與注入內容真的送達。 */
  onRequest(request: number, messages: readonly unknown[]): void;
  onResponse(request: number, message: AssistantMessage): void;
  /** 預算用完或紀錄寫不進去：必須停止整個 run。 */
  onFatal(error: Error): void;
  /** 分支的預算視角；省略時用整個 run 的共用預算。 */
  readonly budget?: BudgetPort;
}

export interface ModelGateway {
  /** 整個 run 的請求流水號。 */
  requests: number; trace: Trace; budget: RunBudget; providers: LoadedPiConfig['providers']; timeouts: ProviderTimeouts;
  /** 本 run 在途請求上限；省略就不排隊。 */
  semaphore?: RequestSemaphore;
  /** 本 run 的模型連線；省略時第一次使用才建立 gateway 私有的一份。 */
  transport?: RunModelTransport;
}

/** 一個 run 的模型連線。`close()` 只在底層確實停下時正常返回。 */
export interface RunModelTransport {
  dispatcherFor(timeoutMs: number): Dispatcher1Wrapper;
  close(): Promise<void>;
}

/** 在期限內完成回傳 true、逾時回傳 false；期限內的失敗照常拋出，逾時後的失敗已接住。 */
function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), ms);
    work.then(() => { clearTimeout(timer); resolve(true); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * 讓模型請求走環境代理，且連線層時限不早於我們自己的計時器。Node 內建 fetch 的預設時限約 300 秒，
 * 到期會被當成網路錯誤重試，掩蓋真正設定的上限。
 */
export class ModelTransport implements RunModelTransport {
  readonly #dispatchers = new Map<number, Dispatcher1Wrapper>();

  dispatcherFor(timeoutMs: number): Dispatcher1Wrapper {
    let dispatcher = this.#dispatchers.get(timeoutMs);
    if (!dispatcher) {
      dispatcher = new Dispatcher1Wrapper(new EnvHttpProxyAgent({ allowH2: false, proxyTunnel: true, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }));
      this.#dispatchers.set(timeoutMs, dispatcher);
    }
    return dispatcher;
  }

  async close(): Promise<void> {
    const dispatchers = [...this.#dispatchers.values()];
    this.#dispatchers.clear();
    const closing = Promise.all(dispatchers.map(d => d.close()));
    if (await settlesWithin(closing, CLOSE_GRACE_MS).catch(() => false)) return;
    // 等不到在途請求結束就銷毀本 run 的連線，並回報清理失敗；銷毀本身不是請求已停止的證明。
    await Promise.all(dispatchers.map(d => d.destroy()));
    throw new Error('model transport did not close in time');
  }
}

interface GatewayState { readonly transport: RunModelTransport; readonly attempts: Set<Promise<unknown>>; closing: boolean }
const states = new WeakMap<ModelGateway, GatewayState>();
function stateOf(gateway: ModelGateway): GatewayState {
  let state = states.get(gateway);
  if (!state) states.set(gateway, state = { transport: gateway.transport ?? new ModelTransport(), attempts: new Set(), closing: false });
  return state;
}

/**
 * run 收尾：停止准入、關閉本 run 的連線，並核對已啟動的嘗試確實停下。
 * `unconfirmed` 表示仍有嘗試無法證明已停止（它的名額不歸還）；連線關閉失敗放在 `error`。
 */
export async function closeModelGateway(gateway: ModelGateway): Promise<{ unconfirmed: boolean; error?: Error }> {
  const state = stateOf(gateway);
  state.closing = true;
  const drain = () => settlesWithin(Promise.all(state.attempts), CLOSE_GRACE_MS);
  await drain();
  let error: Error | undefined;
  try {
    if (!await settlesWithin(state.transport.close(), 2 * CLOSE_GRACE_MS)) error = new Error('model transport did not close in time');
  } catch (cause) { error = cause instanceof Error ? cause : new Error(String(cause)); }
  // 銷毀連線後底層才回報失敗的請求，再等一次。
  if (state.attempts.size) await drain();
  return { unconfirmed: state.attempts.size > 0, ...(error ? { error } : {}) };
}

/** 觀察一次嘗試交給 dispatcher 的請求：回應完整收到或失敗才算本機 transport 停下。 */
function observed(dispatcher: Dispatcher1Wrapper, pending: Array<Promise<void>>): Dispatcher {
  return dispatcher.compose(dispatch => (options, handler) => {
    let done!: () => void;
    pending.push(new Promise<void>(resolve => { done = resolve; }));
    // 內建 fetch 的 handler 以 `this` 存狀態，所以就地包住回呼，不另造物件。
    const hooks = handler as unknown as Record<string, ((this: unknown, ...args: unknown[]) => unknown) | undefined>;
    for (const name of ['onComplete', 'onError', 'onResponseEnd', 'onResponseError']) {
      const original = hooks[name];
      if (original) hooks[name] = function (...args) { done(); return original.apply(this, args); };
    }
    try { return dispatch(options, handler); }
    catch (error) { done(); throw error; }
  });
}

/** 整個 run（跨題目、lead、分支與驗證者）同時在途的模型請求上限；FIFO 排隊，中止就退隊，不佔名額。 */
export class RequestSemaphore {
  #active = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(readonly capacity: number) {}

  /** 取得一個名額；回傳只生效一次的釋放函式。 */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#active < this.capacity) { this.#active++; return Promise.resolve(this.#releaser()); }
    return new Promise((resolve, reject) => {
      const grant = () => { signal?.removeEventListener('abort', cancel); resolve(this.#releaser()); };
      const cancel = () => { this.#waiting.splice(this.#waiting.indexOf(grant), 1); reject(signal!.reason); };
      signal?.addEventListener('abort', cancel, { once: true });
      this.#waiting.push(grant);
    });
  }

  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // 有人排隊就直接交接名額，在途數不變。
      const next = this.#waiting.shift();
      if (next) next(); else this.#active--;
    };
  }
}

function transport(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions): AssistantMessageEventStream {
  if (hasApi(model, 'openai-completions')) return completionsStream(model, context, options);
  if (hasApi(model, 'openai-responses')) return responsesStream(model, context, options);
  if (hasApi(model, 'anthropic-messages')) return anthropicStream(model, context, options);
  throw new Refused('model api is not supported');
}

const emptyMessage = (model: Model<Api>): AssistantMessage => ({
  role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'pending', timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
});

/** 供應商沒回報時 Pi 給全 0；那是「不可得」，不是用量為 0。 */
export function reportedUsage(message: AssistantMessage): TokenUsage | undefined {
  const { input, output, cacheRead, cacheWrite, reasoning } = message.usage;
  return input || output || cacheRead || cacheWrite ? { input, output, cacheRead, cacheWrite, ...(reasoning !== undefined ? { reasoning } : {}) } : undefined;
}

/** 上限欄位只能是設定指定的那一個，且不得超過准入值。 */
function assertCap(provider: PiProvider, payload: unknown, field: LimitField, cap: number): void {
  if (!isPlainObject(payload)) throw new Refused('request payload is not an object');
  const value = payload[field];
  if (typeof value !== 'number' || value < 1 || value > cap || LIMIT_FIELDS.some(name => name !== field && payload[name] !== undefined)) {
    throw new Refused(`request payload does not respect the admitted ${field}`);
  }
  const thinking = provider.api === 'anthropic-messages' ? payload.thinking : undefined;
  if (isPlainObject(thinking) && typeof thinking.budget_tokens === 'number' && thinking.budget_tokens >= value) throw new Refused('thinking budget does not fit the admitted output cap');
}

/** 三個計時器：整個請求、等回應標頭、兩個串流事件之間。先到期者中止請求並留下來源。 */
class Clock {
  readonly #abort = new AbortController();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  expired: string | undefined;
  constructor(private readonly limits: ProviderTimeouts) {}
  get signal() { return this.#abort.signal; }
  /** 事件串流已終止後中止本次嘗試，收掉 adapter 沒讀完的回應；不算逾時。 */
  abort() { this.#abort.abort(); }
  start() { this.#arm('request', this.limits.requestMs); this.#arm('header', this.limits.headerMs); }
  progress() { this.#clear('header'); this.#arm('stream_idle', this.limits.streamIdleMs); }
  stop() { for (const name of [...this.#timers.keys()]) this.#clear(name); }
  #clear(name: string) { clearTimeout(this.#timers.get(name)); this.#timers.delete(name); }
  #arm(name: string, ms: number | false | undefined) {
    this.#clear(name);
    if (typeof ms === 'number') this.#timers.set(name, setTimeout(() => { this.expired ??= name; this.#abort.abort(); }, ms));
  }
}

/** 一個會話的請求記錄器；`stream` 註冊成 Pi provider 的串流入口。 */
class SessionStream {
  #previous: string[] = [];
  #sessionRequest = 0;
  #retryOf: number | undefined;

  constructor(private readonly gateway: ModelGateway, private readonly scope: CallScope) {}

  get #budget(): BudgetPort { return this.scope.budget ?? this.gateway.budget; }

  readonly stream = (model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}): AssistantMessageEventStream => {
    const output = createAssistantMessageEventStream();
    void this.#attempt(model, context, options, output);
    return output;
  };

  async #attempt(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions, output: AssistantMessageEventStream): Promise<void> {
    const { trace } = this.gateway, budget = this.#budget, provider = this.gateway.providers[model.provider], state = stateOf(this.gateway);
    const kind = this.scope.kind();
    let startedAt = Date.now(), queueWaitMs: number | undefined, release: (() => void) | undefined;
    // 壓縮只是整理既有對話；長思考曾吃光摘要的輸出額度。
    if (kind === 'compaction') options = { ...options, reasoning: undefined };
    let request: number | undefined, cap: number | undefined, status: number | undefined, firstTokenMs: number | undefined;
    /** 是否已進入實際 `fetch`；之後不論結果如何都不退還模型呼叫。 */
    let entered = false;
    /** adapter 啟動後才有：事件串流終止且已送出的請求完成時解析。 */
    let stoppedTransport: Promise<unknown> | undefined;
    let closed = false, partial: AssistantMessage | undefined, final: AssistantMessage | undefined, refusal: Error | undefined;
    const clock = new Clock({ ...provider?.timeouts, ...this.gateway.timeouts });
    try {
      const field = provider?.limitFields[model.id];
      if (!provider || !field) throw new Refused('model is not declared in the Pi config');
      if (state.closing) throw new Refused('model gateway is closed');
      options.signal?.throwIfAborted();
      // 已回報的分支不再佔排隊名額；取得名額後 admitModelCall 會再查一次（排隊期間可能剛登記回報）。
      budget.assertOpen?.();
      budget.assertWithinDeadline();
      const { semaphore } = this.gateway;
      if (semaphore) {
        const queuedAt = Date.now();
        try { release = await semaphore.acquire(options.signal); }
        finally {
          // 排隊時間另記；延遲與請求逾時從離開佇列後起算。排隊中中止也一樣結算，否則排隊時間會混進延遲。
          startedAt = Date.now();
          queueWaitMs = Math.max(0, startedAt - queuedAt);
        }
        options.signal?.throwIfAborted();
      }
      const wanted = Math.min(clampMaxTokensToContext(model, context, model.maxTokens), options.maxTokens ?? Number.MAX_SAFE_INTEGER);
      const admitted = cap = budget.admitModelCall(wanted);
      const signal = options.signal ? AbortSignal.any([options.signal, clock.signal]) : clock.signal;
      const dispatches: Array<Promise<void>> = [];
      /** 送出前的最後准入：已結束的嘗試或已截止的 run 一律拒絕，並記下拒絕原因。 */
      const gate = () => {
        try {
          budget.assertWithinDeadline();
          if (closed || state.closing) throw new Refused('the attempt has already ended');
        } catch (error) { refusal = error as Error; throw error; }
        // 取消與請求逾時由 #outcome 依事實分類，不另記拒絕原因。
        signal.throwIfAborted();
      };
      let sends = 0;
      const send: FetchFunction = async (input, init) => {
        // 一次嘗試只准一次 HTTP；adapter 自行重送會繞過預算與紀錄。3xx 不跟隨，避免金鑰送到別的來源。
        if (++sends > 1) throw refusal = new Refused('the adapter attempted a second HTTP request');
        gate();
        let delivered: () => void;
        try { ({ request, delivered } = this.#recordRequest(model, kind, init?.body, options.reasoning, queueWaitMs)); }
        catch (error) { refusal = error as Error; throw error; }
        // 紀錄寫入期間仍可能到期；此時這筆請求以 `sent:false` 回應結案，不算送達。
        gate();
        delivered();
        const limit = typeof this.gateway.timeouts.requestMs === 'number' ? this.gateway.timeouts.requestMs : PROVIDER_TIMER_MAX_MS;
        const extended: RequestInit & { dispatcher: Dispatcher } = { ...init, redirect: 'manual', dispatcher: observed(state.transport.dispatcherFor(limit), dispatches) };
        entered = true;
        return globalThis.fetch(input, extended);
      };
      clock.start();
      const events = transport({ ...model, maxTokens: admitted }, context, {
        ...options, maxTokens: admitted, maxRetries: 0, signal, deferred: false, disableContinuation: true, timeoutMs: PROVIDER_TIMER_MAX_MS, fetch: send,
        onPayload: async (payload, target) => {
          if (closed) throw new Refused('the attempt has already ended');
          const actual = await options.onPayload?.(payload, target) ?? payload;
          try { assertCap(provider, actual, field, admitted); } catch (error) { refusal = error as Error; throw error; }
          return actual;
        },
        onResponse: async (response, target) => {
          if (closed) return;
          status = response.status; clock.progress(); await options.onResponse?.(response, target);
        }
      });
      const consume = async () => {
        for await (const event of events) {
          // 對 Pi 的輸出結束後仍讀到底層終止，才知道它是否停下。
          if (closed) continue;
          if (event.type === 'done') { final = event.message; return; }
          if (event.type === 'error') { final = event.error; return; }
          partial = event.partial;
          if (event.type !== 'start') firstTokenMs ??= Date.now() - startedAt;
          clock.progress();
          output.push(event);
        }
      };
      const consumed = consume();
      const stopping = consumed.catch(() => undefined).then(() => { clock.abort(); return Promise.all(dispatches); });
      stoppedTransport = stopping;
      state.attempts.add(stopping);
      void stopping.then(() => state.attempts.delete(stopping));
      // 中止後給 adapter 一小段時間交回部分內容，之後不再等它。
      await Promise.race([consumed, new Promise<void>(resolve => {
        const later = () => { setTimeout(resolve, ABORT_GRACE_MS).unref(); };
        if (signal.aborted) later(); else signal.addEventListener('abort', later, { once: true });
      })]);
    } catch (error) { refusal ??= error as Error; }
    clock.stop();
    closed = true;

    const message = this.#outcome(model, final, partial, refusal, clock.expired, options.signal?.aborted === true);
    try {
      const usage = reportedUsage(message);
      // 只有因截止或取消而確認沒進入 fetch 的准入可以撤銷；其他已准入的呼叫照原規則記帳。
      if (cap !== undefined) {
        if (!entered && (refusal instanceof DeadlineExceeded || options.signal?.aborted)) budget.cancelUnsentModelCall(cap);
        else budget.settleModelCall(cap, usage);
      }
      this.#recordResponse(request, entered, kind, message, { startedAt, status, firstTokenMs, timeout: clock.expired, usage, queueWaitMs });
    } catch (error) { refusal ??= error as Error; }
    finally {
      // 底層尚未確認停下時名額留在本 run，停下後才歸還；收尾仍未停下就回報交接未確認。
      const slot = release;
      if (slot && stoppedTransport) void stoppedTransport.then(slot);
      else slot?.();
    }
    if (refusal instanceof BudgetExceeded || refusal instanceof DeadlineExceeded || trace.failure) this.scope.onFatal(trace.failure ?? refusal!);
    if (message.stopReason === 'error' || message.stopReason === 'aborted') output.push({ type: 'error', reason: message.stopReason, error: message });
    else output.push({ type: 'done', reason: message.stopReason as 'stop', message });
    output.end();
  }

  #outcome(model: Model<Api>, final: AssistantMessage | undefined, partial: AssistantMessage | undefined, refusal: Error | undefined, expired: string | undefined, aborted: boolean): AssistantMessage {
    const base = final ?? partial ?? emptyMessage(model);
    if (final && final.stopReason !== 'error' && final.stopReason !== 'aborted') return final;
    // run 截止不是供應商錯誤：用 aborted 結束，Pi 不重試、也不留下 retryOf。
    if (refusal instanceof DeadlineExceeded) return { ...base, stopReason: 'aborted', errorMessage: refusal.message };
    if (aborted) return { ...base, stopReason: 'aborted', errorMessage: 'request was aborted' };
    if (refusal) return { ...base, stopReason: 'error', errorMessage: refusal.message };
    // 寫成 Pi 認得的暫時性錯誤：模型請求沒有外部副作用，逾時可依 maxProviderRetries 重試。
    if (expired) return { ...base, stopReason: 'error', errorMessage: `request timed out (${expired})` };
    return { ...base, stopReason: 'error', errorMessage: final?.errorMessage ?? 'provider stream ended without a result' };
  }

  /** 記錄 fetch 收到的主體本身，也就是真正送出的內容，而不是組裝前的中間結構。`delivered` 只在確定送出時呼叫。 */
  #recordRequest(model: Model<Api>, kind: 'turn' | 'compaction', body: unknown, reasoning: unknown, queueWaitMs: number | undefined): { request: number; delivered: () => void } {
    const { trace } = this.gateway, { session, role, challenge } = this.scope;
    if (typeof body !== 'string') throw new Refused('request body cannot be recorded');
    const payload = JSON.parse(body) as Record<string, unknown>;
    const stored: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      stored[key] = !CONTEXT_FIELDS.includes(key) ? value : Array.isArray(value) ? value.map(item => trace.blob(item)) : trace.blob(value);
    }
    const messages = (payload.messages ?? payload.input) as unknown;
    const ids = Array.isArray(stored.messages ?? stored.input) ? ((stored.messages ?? stored.input) as BlobRef[]).map(ref => ref.$blob) : [];
    const n = ++this.gateway.requests;
    trace.event('model.request', {
      request: n, session, role, challenge, sessionRequest: ++this.#sessionRequest, kind, provider: model.provider, model: model.id, api: model.api,
      ...(this.#retryOf !== undefined ? { retryOf: this.#retryOf } : {}), thinking: reasoning ?? 'off',
      payload: stored,
      // 與同一會話上一個同類請求相比：沿用幾則、新增哪些、哪些不再送出（壓縮後最明顯）。
      ...(kind === 'turn' ? { context: { messages: ids.length, added: ids.flatMap((id, i) => this.#previous.includes(id) ? [] : [i]), removed: this.#previous.filter(id => !ids.includes(id)).map(id => ({ $blob: id })) } } : {}),
      budgetBefore: this.#budget.remaining(), ...(queueWaitMs !== undefined ? { queueWaitMs } : {})
    });
    return {
      request: n,
      delivered: () => {
        if (kind === 'turn') this.#previous = ids;
        this.scope.onRequest(n, Array.isArray(messages) ? messages : []);
      }
    };
  }

  #recordResponse(request: number | undefined, sent: boolean, kind: string, message: AssistantMessage, facts: { startedAt: number; status?: number; firstTokenMs?: number; timeout?: string; usage?: TokenUsage; queueWaitMs?: number }): void {
    const { session, role } = this.scope;
    const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
    const texts = message.content.flatMap(part => part.type === 'text' ? [part.text] : []);
    const reasoning = message.content.flatMap(part => part.type === 'thinking' && part.thinking ? [part.thinking] : []);
    const calls = message.content.flatMap(part => part.type === 'toolCall' ? [{ id: part.id, name: part.name, arguments: part.arguments }] : []);
    this.gateway.trace.event('model.response', {
      request: request ?? null, ...(sent ? {} : { sent: false }), session, role, kind,
      text: texts.join(''), reasoning: reasoning.length ? reasoning.join('\n') : null, toolCalls: calls,
      // 牆鐘回跳時不記負值。
      finishReason: message.stopReason, usage: facts.usage ?? 'unavailable', latencyMs: Math.max(0, Date.now() - facts.startedAt),
      firstTokenMs: facts.firstTokenMs ?? null, httpStatus: facts.status ?? null, ...(facts.queueWaitMs !== undefined ? { queueWaitMs: facts.queueWaitMs } : {}),
      ...(failed ? { error: message.errorMessage ?? null } : {}), ...(facts.timeout ? { timeout: facts.timeout } : {}),
      ...(message.stopReason === 'aborted' ? { cancelled: true } : {})
    });
    this.#retryOf = message.stopReason === 'error' && kind === 'turn' && sent ? request : undefined;
    if (request !== undefined && sent) this.scope.onResponse(request, message);
  }
}

/** 每個會話一個 `ModelRuntime`：只有外部設定宣告的 provider 能送出請求，不讀使用者的 models.json／auth.json，也不上網更新目錄。 */
export async function createModelRuntime(gateway: ModelGateway, scope: CallScope): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false, credentials: new InMemoryCredentialStore() });
  const { stream } = new SessionStream(gateway, scope);
  for (const [id, provider] of Object.entries(gateway.providers)) runtime.registerProvider(id, { ...provider.registration, streamSimple: stream });
  // Pi 內建 provider 會自己讀環境金鑰；擋住它們，否則請求會繞過預算與紀錄。
  const builtin = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => gateway.providers[model.provider] ? builtin(model, context, options) : stream(model, context as TranscriptContext, options);
  runtime.stream = ((model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions) => runtime.streamSimple(model, context, options)) as typeof runtime.stream;
  return runtime;
}
