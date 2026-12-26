/**
 * 一次模型嘗試的送出（gate 內部）：內建 adapter、三段計時、送出前的上限欄位與 HTTP 次數檢查、中止後的收束。
 * 這裡只回報事實，准入、帳本與上報由 `provider-gate` 處理。`sendAttempt` 不 reject：任何失敗都收成 error 終態。
 */
import {
  hasApi, type Api, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type FetchFunction,
  type Model, type SimpleStreamOptions, type TranscriptContext,
} from '@earendil-works/pi-ai';
import { streamSimple as anthropicStream } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as completionsStream } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responsesStream } from '@earendil-works/pi-ai/api/openai-responses';
import type { GateRefusalCode, GateTimeoutSource } from './contracts.js';
import { isPlainObject, PROVIDER_TIMER_MAX_MS, type LimitField, type ManagedApi, type ProviderTimeouts } from './pi-config.js';

/** 中止後等 adapter 自己回終態（帶部分內容與用量）的時間；之後 gate 自行收束，不被忽略訊號的串流卡住。 */
const ABORT_GRACE_MS = 500;
/** responses adapter 把更小的上限抬到這個值，送出值就超過准入值。 */
const RESPONSES_MIN_OUTPUT_TOKENS = 16;
/** anthropic 預算式思考要 `budget_tokens >= 1024`，adapter 又另留 1024 給回答：上限小於這個值排不出合法預算。 */
const MIN_BUDGETED_THINKING_CAP = 2048;
const LIMIT_FIELD_NAMES: readonly LimitField[] = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'];

/** gate 自己的拒絕：交給 Pi 的訊息只有 `code`（不含數字與網路字樣，Pi 不會重試），`detail` 只進帳本。 */
export class GateRefusal extends Error {
  constructor(readonly code: GateRefusalCode, readonly detail: string) { super(code); }
}

export const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);

export const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function assertOutputRoom(api: ManagedApi, cap: number): void {
  if (api === 'openai-responses' && cap < RESPONSES_MIN_OUTPUT_TOKENS) {
    throw new GateRefusal('gate_cap_violation', 'output room is below the adapter minimum');
  }
}

/** gate 之下真正發 HTTP 的一層。 */
export type ModelTransport = (model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions) => AssistantMessageEventStream;

/** 直接用各 API 模組，不經可被改寫的全域 api 登錄表。 */
export const builtinTransport: ModelTransport = (model, context, options) => {
  if (hasApi(model, 'openai-completions')) return completionsStream(model, context, options);
  if (hasApi(model, 'openai-responses')) return responsesStream(model, context, options);
  if (hasApi(model, 'anthropic-messages')) return anthropicStream(model, context, options);
  throw new GateRefusal('gate_unmanaged_model', 'no built-in adapter for this api');
};

export type TerminalEvent = Extract<AssistantMessageEvent, { type: 'done' | 'error' }>;
export type ProgressEvent = Exclude<AssistantMessageEvent, TerminalEvent>;

export const messageOf = (event: TerminalEvent): AssistantMessage => (event.type === 'done' ? event.message : event.error);

export const failureEvent = (message: AssistantMessage, reason: 'error' | 'aborted', errorMessage: string): TerminalEvent =>
  ({ type: 'error', reason, error: { ...message, stopReason: reason, errorMessage } });

export function emptyMessage(model: Pick<Model<Api>, 'api' | 'provider' | 'id'>): AssistantMessage {
  return {
    role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'pending', timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

// -- 三段計時 ----------------------------------------------------------------------------------------------------

/** request：送出起全程；header：到收到回應標頭；stream idle：2xx 之後兩個串流事件之間。先到期者為準。 */
class RequestClock {
  readonly #deadline = new AbortController();
  #request: NodeJS.Timeout | undefined;
  #header: NodeJS.Timeout | undefined;
  #idle: NodeJS.Timeout | undefined;
  source: GateTimeoutSource | undefined;

  constructor(private readonly limits: ProviderTimeouts) {}

  get signal(): AbortSignal {
    return this.#deadline.signal;
  }

  start(): void {
    this.#request = this.#arm(this.limits.requestMs, 'request_timeout');
    this.#header = this.#arm(this.limits.headerMs, 'header_timeout');
  }

  responded(status: number): void {
    clearTimeout(this.#header);
    if (status >= 200 && status < 300) this.#rearmIdle();
  }

  /** 收到任何串流事件都代表標頭已到。 */
  progress(): void {
    clearTimeout(this.#header);
    this.#rearmIdle();
  }

  stop(): void {
    for (const timer of [this.#request, this.#header, this.#idle]) clearTimeout(timer);
  }

  #rearmIdle(): void {
    clearTimeout(this.#idle);
    this.#idle = this.#arm(this.limits.streamIdleMs, 'stream_idle_timeout');
  }

  #arm(ms: number | false | undefined, source: GateTimeoutSource): NodeJS.Timeout | undefined {
    if (typeof ms !== 'number') return undefined;
    return setTimeout(() => { this.source ??= source; this.#deadline.abort(); }, ms);
  }
}

// -- 送出前檢查 --------------------------------------------------------------------------------------------------

/** 每次嘗試的上限欄位只能是指定那一個，且不超過准入值。 */
function payloadProblem(api: ManagedApi, payload: unknown, field: LimitField, cap: number): string | undefined {
  if (!isPlainObject(payload)) return 'payload is not an object';
  const value = payload[field];
  if (!isPositiveInteger(value) || value > cap) return `${field} is missing, invalid or above the admitted cap`;
  const extra = LIMIT_FIELD_NAMES.find((name) => name !== field && payload[name] !== undefined);
  if (extra !== undefined) return `payload carries a second limit field ${extra}`;
  const thinking = api === 'anthropic-messages' ? payload.thinking : undefined;
  if (isPlainObject(thinking) && thinking.budget_tokens !== undefined &&
    !(isPositiveInteger(thinking.budget_tokens) && thinking.budget_tokens < value)) return 'thinking budget does not fit under the cap';
  return undefined;
}

/** 送出前的最後檢查：payload 上限欄位，以及一次嘗試只准一次 HTTP（adapter 內部重送會繞過准入與帳本）。 */
class SendGuard {
  violation: GateRefusal | undefined;
  #sends = 0;

  constructor(private readonly api: ManagedApi, private readonly field: LimitField, private readonly cap: number) {}

  onPayload(next: SimpleStreamOptions['onPayload']): NonNullable<SimpleStreamOptions['onPayload']> {
    return async (payload, model) => {
      const final = (await next?.(payload, model)) ?? payload;
      const problem = payloadProblem(this.api, final, this.field, this.cap);
      if (problem === undefined) return final;
      this.violation = new GateRefusal('gate_cap_violation', problem);
      throw this.violation;
    };
  }

  fetch(send: FetchFunction | undefined): FetchFunction {
    return async (input, init) => {
      this.#sends += 1;
      if (this.#sends > 1) {
        this.violation ??= new GateRefusal('gate_refused', 'the adapter tried a second HTTP request in one attempt');
        throw this.violation;
      }
      // 跟隨轉址等於同一次准入發出第二次 HTTP，金鑰與主體送到別的來源：3xx 原樣交回當供應商錯誤。
      // 不可用 'error'：那會變成網路錯誤，Pi 判為可重試。
      return (send ?? globalThis.fetch)(input, { ...init, redirect: 'manual' });
    };
  }
}

// -- 一次嘗試 ----------------------------------------------------------------------------------------------------

export interface AttemptRequest {
  readonly model: Model<Api>;
  readonly context: TranscriptContext;
  readonly options: SimpleStreamOptions;
  readonly api: ManagedApi;
  readonly limitField: LimitField;
  readonly timeouts: ProviderTimeouts;
  /** 准入後的上限：`model.maxTokens`、`options.maxTokens` 與 payload 都不得超過。 */
  readonly cap: number;
}
export interface AttemptObserver {
  responded: (status: number) => void;
  progress: (event: ProgressEvent) => void;
}
export interface AttemptResult {
  readonly event: TerminalEvent;
  readonly refusal?: GateRefusal;
  readonly timeoutSource?: GateTimeoutSource;
}

/** 預算式思考在小上限下不成立，改為不思考：上限此時已准入，不能在准入後才失敗。adaptive 思考沒有預算，不動。 */
function reasoningWithin(model: Model<Api>, cap: number, reasoning: SimpleStreamOptions['reasoning']): SimpleStreamOptions['reasoning'] {
  if (!hasApi(model, 'anthropic-messages')) return reasoning;
  // 兩個旗標任一成立，adapter 送出的就是 adaptive 思考。
  const adaptive = model.compat?.forceAdaptiveThinking === true || model.compat?.supportsMidConvoEffort === true;
  return !adaptive && cap < MIN_BUDGETED_THINKING_CAP ? undefined : reasoning;
}

function gatedOptions(request: AttemptRequest, guard: SendGuard, clock: RequestClock, observer: AttemptObserver, signal: AbortSignal): SimpleStreamOptions {
  const { model, options, timeouts, cap } = request;
  return {
    ...options,
    maxTokens: cap,
    maxRetries: 0,
    signal,
    reasoning: reasoningWithin(model, cap, options.reasoning),
    deferred: false,
    // 續接／thread 狀態會讓 adapter 在被拒時整包重送。
    disableContinuation: true,
    // gate 有自己的計時器時，它是唯一的逾時來源；SDK 的逾時會變成 Pi 可重試的錯誤。
    ...(timeouts.headerMs !== undefined || timeouts.requestMs !== undefined ? { timeoutMs: PROVIDER_TIMER_MAX_MS } : {}),
    fetch: guard.fetch(options.fetch),
    onPayload: guard.onPayload(options.onPayload),
    onResponse: async (response, responseModel) => {
      observer.responded(response.status);
      clock.responded(response.status);
      await options.onResponse?.(response, responseModel);
    },
  };
}

/** 中止後過了寬限期就結束（回 `undefined`）。 */
function abandonAfter(signal: AbortSignal, graceMs: number): { reached: Promise<undefined>; dispose: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let arm: () => void = () => undefined;
  const reached = new Promise<undefined>((resolve) => {
    arm = () => { timer = setTimeout(() => resolve(undefined), graceMs); };
    if (signal.aborted) arm();
    else signal.addEventListener('abort', arm, { once: true });
  });
  return { reached, dispose: () => { clearTimeout(timer); signal.removeEventListener('abort', arm); } };
}

/** 轉送非終態事件並回傳終態；adapter 不回終態（含中止後逾時）時回 `undefined`。 */
async function relay(stream: AssistantMessageEventStream, signal: AbortSignal, onProgress: (event: ProgressEvent) => void): Promise<TerminalEvent | undefined> {
  const abandon = abandonAfter(signal, ABORT_GRACE_MS);
  let closed = false;
  const consume = async (): Promise<TerminalEvent | undefined> => {
    for await (const event of stream) {
      // 已放棄等待的串流之後吐出的事件不再轉送。
      if (closed) break;
      if (event.type === 'done' || event.type === 'error') return event;
      onProgress(event);
    }
    return undefined;
  };
  try {
    return await Promise.race([consume(), abandon.reached]);
  } finally {
    closed = true;
    abandon.dispose();
  }
}

interface Ending {
  terminal: TerminalEvent | undefined;
  partial: AssistantMessage | undefined;
  thrown: unknown;
  refusal: GateRefusal | undefined;
  timeoutSource: GateTimeoutSource | undefined;
}

/** adapter 的成功終態原樣保留；其餘改成固定代碼（gate 拒絕或逾時），否則保留供應商自己的錯誤。 */
function attemptResult(request: AttemptRequest, { terminal, partial, thrown, refusal, timeoutSource }: Ending): AttemptResult {
  if (terminal?.type === 'done') return { event: terminal };
  const aborted = request.options.signal?.aborted === true;
  const base = terminal?.error ?? (partial ? { ...partial, content: [...partial.content] } : emptyMessage(request.model));
  if (!aborted && refusal) return { event: failureEvent(base, 'error', refusal.code), refusal };
  if (!aborted && timeoutSource) return { event: failureEvent(base, 'error', 'gate_deadline'), timeoutSource };
  if (terminal) return { event: terminal };
  if (aborted) return { event: failureEvent(base, 'aborted', 'Request was aborted') };
  return { event: failureEvent(base, 'error', thrown === undefined ? 'provider stream ended without a terminal event' : describeError(thrown)) };
}

export async function sendAttempt(request: AttemptRequest, transport: ModelTransport, observer: AttemptObserver): Promise<AttemptResult> {
  const { model, context, options, api, limitField, timeouts, cap } = request;
  const clock = new RequestClock(timeouts);
  const guard = new SendGuard(api, limitField, cap);
  let partial: AssistantMessage | undefined;
  let terminal: TerminalEvent | undefined;
  let thrown: unknown;
  try {
    options.signal?.throwIfAborted();
    assertOutputRoom(api, cap);
    const signal = options.signal ? AbortSignal.any([options.signal, clock.signal]) : clock.signal;
    clock.start();
    const stream = transport({ ...model, maxTokens: cap }, context, gatedOptions(request, guard, clock, observer, signal));
    terminal = await relay(stream, signal, (event) => {
      partial = event.partial;
      clock.progress();
      observer.progress(event);
    });
  } catch (error) {
    thrown = error;
  } finally {
    clock.stop();
  }
  return attemptResult(request, {
    terminal, partial, thrown, refusal: thrown instanceof GateRefusal ? thrown : guard.violation, timeoutSource: clock.source,
  });
}
