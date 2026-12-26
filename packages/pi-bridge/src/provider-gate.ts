/**
 * ProviderGate（定稿 §3.2）：每個 session 一個獨立 `ModelRuntime`，閉包綁定宿主 sessionID。主請求、Pi 重試與宿主
 * 壓縮都先經 `model.call` 准入才送出，任何檢查失敗都不發 HTTP；每一次送出以 `(admitNo, attempt)` 記在帳本。
 * 送出本身（計時、payload 檢查、中止收束）在 `gate-send`。
 */
import { randomUUID } from 'node:crypto';
import {
  createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError, type Api, type AssistantMessage, type AssistantMessageEvent,
  type AssistantMessageEventStream, type Context, type Model, type ModelsApiStreamOptions, type Provider, type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { ModelRuntime, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type {
  GateHookPort, GateRefusalCode, GateRefusalRecord, GateRequestKind, GateRequestLedger, GateRequestRecord, GateStreamPart,
  GateTimeoutSource, HostCompactionRecord, ModelAdmission, ModelCallFacts,
} from './contracts.js';
import {
  assertOutputRoom, builtinTransport, describeError, emptyMessage, failureEvent, GateRefusal, isPositiveInteger, messageOf, sendAttempt,
  type AttemptResult, type ModelTransport,
} from './gate-send.js';
import type { SessionIdentityMap } from './identity-map.js';
import {
  blocked, MANAGED_APIS, managedModelRuntimeOptions, type LimitField, type ManagedApi, type PiProvider, type ProviderTimeouts,
} from './pi-config.js';

export type { ModelTransport } from './gate-send.js';

/** 壓縮請求的標記：隨 options 傳到 gate，同一 session 併行的主請求不會被誤標。 */
const COMPACTION_ID: unique symbol = Symbol('ctf.hostCompactionID');
type GateStreamOptions = SimpleStreamOptions & { [COMPACTION_ID]?: string };

/** 每個 api 可用的上限欄位，與 `pi-config` 產生 `limitFields` 的規則一致。 */
const LIMIT_FIELDS: Readonly<Record<ManagedApi, readonly LimitField[]>> = {
  'openai-completions': ['max_tokens', 'max_completion_tokens'],
  'openai-responses': ['max_output_tokens'],
  'anthropic-messages': ['max_tokens'],
};

const STREAM_PARTS: Partial<Record<AssistantMessageEvent['type'], GateStreamPart>> = {
  text_delta: 'text', thinking_delta: 'reasoning', toolcall_start: 'tool-call', toolcall_delta: 'tool-call',
};

export interface RequestContextFacts {
  readonly messageID?: string;
  readonly requestMessageIDs: readonly string[];
}

export interface ProviderGateOptions {
  sessionID: string;
  /** `translatePiConfig` 產生的受管 provider。 */
  providers: Readonly<Record<string, PiProvider>>;
  port: GateHookPort;
  /** 本次請求回應的觸發訊息與所含宿主訊息；壓縮請求只取 `requestMessageIDs`。 */
  requestContext?: (requestKind: GateRequestKind) => RequestContextFacts;
  /** 有給就同步准入，讓事件歸屬與 normalizer 看到同一個 `admitNo`。 */
  identity?: Pick<SessionIdentityMap, 'admit' | 'retryAdmission' | 'endAdmission' | 'admission'>;
  /** gate 之下真正發 HTTP 的一層；受管 Worker 經 `PiEngineRuntime` 傳入接上代理與 fetch 時限的版本，省略時用內建 adapter。 */
  transport?: ModelTransport;
}

export interface SessionModelRuntime {
  runtime: ModelRuntime;
  gate: ProviderGate;
}

export interface CompactionFailureFacts {
  errorName?: GateRefusalCode;
  statusCode?: number;
  timeoutSource?: GateTimeoutSource;
}

interface ManagedModel {
  readonly api: ManagedApi;
  readonly baseUrl: string;
  readonly limitField: LimitField;
  readonly timeouts: ProviderTimeouts;
}

type Mutable<T> = T extends unknown ? { -readonly [K in keyof T]: T[K] } : never;
type RequestRecord = Mutable<GateRequestRecord>;

/** 目前的主請求准入；`retryable` 只在最後一次嘗試是 Pi 會重試的錯誤時成立。 */
interface PrimaryAdmission {
  readonly record: RequestRecord;
  readonly providerID: string;
  readonly modelID: string;
  readonly messageID: string | undefined;
  retryable: boolean;
}

interface GatedRequest {
  readonly model: Model<Api>;
  readonly context: TranscriptContext;
  readonly options: SimpleStreamOptions;
  readonly requestKind: GateRequestKind;
  readonly compactionID: string | undefined;
}

interface Admitted {
  readonly record: RequestRecord;
  readonly managed: ManagedModel;
  readonly cap: number;
}

interface Refused {
  readonly model: Pick<Model<Api>, 'api' | 'provider' | 'id'>;
  readonly requestKind: GateRequestKind;
  readonly compactionID: string | undefined;
  readonly aborted: boolean;
}

const modelKey = (providerID: string, modelID: string): string => `${providerID}\0${modelID}`;

const unmanaged = () => new GateRefusal('gate_unmanaged_model', 'provider, model, api or endpoint is outside the managed set');

/** 與 Pi agent 層的重試判定一致：overflow 不重試，其餘依供應商錯誤分類。 */
const retryableByPi = (message: AssistantMessage, contextWindow: number): boolean =>
  message.stopReason === 'error' && !isContextOverflow(message, contextWindow) && isRetryableAssistantError(message);

/** 每個 provider 只能有一種受管 api、每個模型一個上限欄位；否則建置期拒絕。 */
function managedCatalog(providers: Readonly<Record<string, PiProvider>>): ReadonlyMap<string, ManagedModel> {
  const catalog = new Map<string, ManagedModel>();
  for (const [providerID, { registration, limitFields, timeouts }] of Object.entries(providers)) {
    const api = MANAGED_APIS.find((candidate) => candidate === registration.api);
    if (!api) throw blocked(`providers.${providerID}.api must be one of ${MANAGED_APIS.join(', ')}`);
    for (const model of registration.models ?? []) {
      const limitField = limitFields[model.id];
      const baseUrl = model.baseUrl ?? registration.baseUrl;
      if (model.api !== undefined && model.api !== api) throw blocked(`providers.${providerID} must declare a single api`);
      if (!limitField || !LIMIT_FIELDS[api].includes(limitField)) throw blocked(`providers.${providerID}.models.${model.id} has no usable output limit field`);
      if (!baseUrl) throw blocked(`providers.${providerID}.models.${model.id} has no baseUrl`);
      catalog.set(modelKey(providerID, model.id), { api, baseUrl, limitField, timeouts });
    }
  }
  return catalog;
}

function validAdmission(admission: ModelAdmission | undefined): ModelAdmission {
  if (!admission || !isPositiveInteger(admission.admitNo) || !isPositiveInteger(admission.maxOutputTokens)) {
    throw new GateRefusal('gate_refused', 'invalid admission reply');
  }
  return admission;
}

export class ProviderGate {
  readonly #options: ProviderGateOptions;
  readonly #catalog: ReadonlyMap<string, ManagedModel>;
  readonly #runtime: ModelRuntime;
  readonly #requests: RequestRecord[] = [];
  readonly #compactions: Mutable<HostCompactionRecord>[] = [];
  readonly #refusals: GateRefusalRecord[] = [];
  /** 准入前的拒絕沒有請求紀錄，壓縮失敗上報靠這裡取代碼。 */
  readonly #compactionRefusals = new Map<string, GateRefusalCode>();
  readonly #records = new WeakMap<AssistantMessage, RequestRecord>();
  #current: PrimaryAdmission | undefined;

  constructor(options: ProviderGateOptions, runtime: ModelRuntime) {
    this.#options = options;
    this.#catalog = managedCatalog(options.providers);
    this.#runtime = runtime;
  }

  get ledger(): GateRequestLedger {
    return { requests: this.#requests, compactions: this.#compactions, refusals: this.#refusals };
  }

  managesProvider(providerID: string): boolean {
    return Object.hasOwn(this.#options.providers, providerID);
  }

  /** provider、model id、api 與端點都要和受管清單一致：端點不同等於把受管金鑰送到別處。 */
  admits(model: Pick<Model<Api>, 'provider' | 'id' | 'api' | 'baseUrl'>): boolean {
    return this.#managed(model) !== undefined;
  }

  #managed(model: Pick<Model<Api>, 'provider' | 'id' | 'api' | 'baseUrl'>): ManagedModel | undefined {
    const managed = this.#catalog.get(modelKey(model.provider, model.id));
    return managed && managed.api === model.api && managed.baseUrl === model.baseUrl ? managed : undefined;
  }

  // -- 請求入口 --------------------------------------------------------------------------------------------------

  /** 註冊給每個受管 provider 的串流入口；回傳的串流一定以 done 或 error 結束。 */
  readonly streamSimple = (model: Model<Api>, context: TranscriptContext, options: GateStreamOptions = {}): AssistantMessageEventStream => {
    const output = createAssistantMessageEventStream();
    const compactionID = options[COMPACTION_ID];
    const requestKind = compactionID === undefined ? 'primary' : 'compaction';
    void this.#forward({ model, context, options, requestKind, compactionID }, output);
    return output;
  };

  /** 不在受管範圍的呼叫入口：記拒絕、不呼叫任何 provider。 */
  reject(model: Pick<Model<Api>, 'provider' | 'id' | 'api'>, options?: { signal?: AbortSignal }): AssistantMessageEventStream {
    const output = createAssistantMessageEventStream();
    this.#refuse({ model, requestKind: 'primary', compactionID: undefined, aborted: options?.signal?.aborted === true }, unmanaged(), output);
    return output;
  }

  /** `reject` 的非串流版本（圖片、分類與 deferred 請求一律不開放）。 */
  deny(): never {
    const refusal = unmanaged();
    this.#recordRefusal(refusal, 'primary', undefined);
    throw refusal;
  }

  async #forward(request: GatedRequest, output: AssistantMessageEventStream): Promise<void> {
    try {
      const admitted = await this.#admit(request);
      await this.#dispatch(request, admitted, output);
    } catch (error) {
      this.#refuse({ ...request, aborted: request.options.signal?.aborted === true }, error, output);
    }
  }

  async #admit({ model, context, options, requestKind, compactionID }: GatedRequest): Promise<Admitted> {
    const managed = this.#managed(model);
    if (!managed) throw unmanaged();
    if (this.#options.port.hasPendingFailure(this.#options.sessionID)) {
      throw new GateRefusal('gate_pending_failure', 'a prerequisite step failed earlier in this run');
    }
    options.signal?.throwIfAborted();
    const engineMaxTokens = clampMaxTokensToContext(model, context, model.maxTokens);
    const requested = isPositiveInteger(options.maxTokens) ? options.maxTokens : engineMaxTokens;
    const ceiling = Math.min(engineMaxTokens, requested);
    // 准入前就能判定的邊界不花准入（§9.2 #8）。
    assertOutputRoom(managed.api, ceiling);
    const { messageID, requestMessageIDs } = this.#options.requestContext?.(requestKind) ?? { requestMessageIDs: [] };
    const facts: ModelCallFacts = {
      requestKind, attempt: 0, providerID: model.provider, modelID: model.id, requestMessageIDs, engineMaxTokens,
      requestMaxTokensObserved: requested, ...(requestKind === 'primary' && messageID !== undefined ? { messageID } : {}),
    };
    const admission = compactionID === undefined ? await this.#admitPrimary(facts) : { ...(await this.#beforeModelCall(facts)), attempt: 0 };
    const record = this.#open(admission, facts, compactionID);
    return { record, managed, cap: Math.min(ceiling, admission.maxOutputTokens) };
  }

  async #admitPrimary(facts: ModelCallFacts): Promise<ModelAdmission & { attempt: number }> {
    const reused = this.#reuseForRetry(facts);
    if (reused) return reused;
    this.releaseAdmission();
    const admission = await this.#beforeModelCall(facts);
    this.#options.identity?.admit(admission.admitNo);
    return { ...admission, attempt: 0 };
  }

  /** Pi 重試沿用同一 `admitNo`：不重送 `model.call`、不重扣配額，只加 attempt（F4）。 */
  #reuseForRetry(facts: ModelCallFacts): (ModelAdmission & { attempt: number }) | undefined {
    const current = this.#current;
    if (!current?.retryable || current.providerID !== facts.providerID || current.modelID !== facts.modelID || current.messageID !== facts.messageID) {
      return undefined;
    }
    const attempt = current.record.attempt + 1;
    const reply = this.#options.port.retryAdmission(this.#options.sessionID, { ...facts, attempt });
    if (!reply) return undefined;
    const admission = validAdmission(reply);
    const identity = this.#options.identity;
    if (identity?.admission?.admitNo === admission.admitNo) identity.retryAdmission();
    else identity?.admit(admission.admitNo);
    return { ...admission, attempt };
  }

  async #beforeModelCall(facts: ModelCallFacts): Promise<ModelAdmission> {
    const reply = await this.#options.port.beforeModelCall(this.#options.sessionID, facts).catch((error: unknown) => {
      throw new GateRefusal('gate_refused', `model.call rejected: ${describeError(error)}`);
    });
    return validAdmission(reply);
  }

  #open({ admitNo, attempt }: { admitNo: number; attempt: number }, facts: ModelCallFacts, compactionID: string | undefined): RequestRecord {
    const base = { admitNo, attempt, status: 'running' as const, created: Date.now() };
    const record: RequestRecord = compactionID === undefined
      ? { ...base, requestKind: 'primary' }
      : { ...base, requestKind: 'compaction', compactionID };
    this.#requests.push(record);
    if (compactionID === undefined) {
      this.#current = { record, providerID: facts.providerID, modelID: facts.modelID, messageID: facts.messageID, retryable: false };
    }
    return record;
  }

  async #dispatch({ model, context, options }: GatedRequest, { record, managed, cap }: Admitted, output: AssistantMessageEventStream): Promise<void> {
    const report = (part: GateStreamPart) => this.#notify(record, () => this.#options.port.onStreamEvent(this.#options.sessionID,
      { admitNo: record.admitNo, attempt: record.attempt, requestKind: record.requestKind, part }));
    const { api, limitField, timeouts } = managed;
    let started = false;
    const result = await sendAttempt({ model, context, options, api, limitField, timeouts, cap }, this.#options.transport ?? builtinTransport, {
      responded: (status) => { record.httpStatusCode = status; },
      progress: (event) => {
        output.push(event);
        const part = STREAM_PARTS[event.type];
        if (!part) return;
        if (!started) { started = true; report('first-token'); }
        report(part);
      },
    });
    this.#settle(record, result, model.contextWindow);
    output.push(result.event);
    output.end();
  }

  /** 帳本、重試資格與上報在終態交給 Pi 之前完成，`turn_end` 時已看得到。 */
  #settle(record: RequestRecord, { event, refusal, timeoutSource }: AttemptResult, contextWindow: number): void {
    const message = messageOf(event);
    const status = event.type === 'done' ? 'completed' : 'failed';
    record.status = status;
    record.usage = message.usage;
    if (refusal) { record.refusalCode = refusal.code; record.detail = refusal.detail; }
    if (timeoutSource) { record.refusalCode = 'gate_deadline'; record.timeoutSource = timeoutSource; record.detail = `${timeoutSource} expired`; }
    this.#records.set(message, record);
    if (this.#current?.record === record) this.#current.retryable = retryableByPi(message, contextWindow);
    const { admitNo, attempt, requestKind, httpStatusCode, refusalCode } = record;
    this.#notify(record, () => this.#options.port.onRequestSettled(this.#options.sessionID, {
      admitNo, attempt, requestKind, status,
      ...(httpStatusCode !== undefined ? { httpStatusCode } : {}),
      ...(timeoutSource ? { timeoutSource } : {}),
      ...(refusalCode ? { refusalCode } : {}),
    }));
    // 壓縮請求不重試，結束即收掉准入。
    if (requestKind === 'compaction') this.#notify(record, () => this.#options.port.endAdmission(this.#options.sessionID, admitNo));
  }

  #refuse({ model, requestKind, compactionID, aborted }: Refused, error: unknown, output: AssistantMessageEventStream): void {
    if (aborted) {
      output.push(failureEvent(emptyMessage(model), 'aborted', 'Request was aborted'));
    } else {
      const refusal = error instanceof GateRefusal ? error : new GateRefusal('gate_refused', describeError(error));
      this.#recordRefusal(refusal, requestKind, compactionID);
      output.push(failureEvent(emptyMessage(model), 'error', refusal.code));
    }
    output.end();
  }

  #recordRefusal({ code, detail }: GateRefusal, requestKind: GateRequestKind, compactionID: string | undefined): void {
    this.#refusals.push({ code, requestKind, created: Date.now(), detail });
    if (compactionID !== undefined) this.#compactionRefusals.set(compactionID, code);
  }

  /** 事後上報失敗不打斷串流（控制面不可達時下一次准入自會拒絕），原因留在帳本。 */
  #notify(record: RequestRecord, report: () => void): void {
    try {
      report();
    } catch (error) {
      record.detail = [record.detail, `port report failed: ${describeError(error)}`].filter(Boolean).join('; ');
    }
  }

  // -- 准入結束與 session hooks -----------------------------------------------------------------------------------

  /** 結束目前的主請求准入；之後的請求是新的模型呼叫。 */
  releaseAdmission(): void {
    const current = this.#current;
    if (!current) return;
    this.#current = undefined;
    const { admitNo } = current.record;
    if (this.#options.identity?.admission?.admitNo === admitNo) this.#options.identity.endAdmission();
    this.#notify(current.record, () => this.#options.port.endAdmission(this.#options.sessionID, admitNo));
  }

  /** 掛在 session 上：`turn_end` 回填 entryId 並結束成功回應的准入；結算時收掉放棄重試或中止的准入。 */
  readonly extension: ExtensionFactory = (pi) => {
    pi.on('turn_end', (event) => {
      if (event.message.role !== 'assistant') return;
      const record = this.#records.get(event.message);
      if (!record) return;
      record.entryId = event.messageEntryId;
      // 失敗的嘗試可能被 Pi 重試，要到放棄重試、中止或結算才結束准入。
      if (record.status === 'completed' && this.#current?.record === record) this.releaseAdmission();
    });
    pi.on('agent_settled', () => { this.releaseAdmission(); });
  };

  // -- 宿主壓縮 --------------------------------------------------------------------------------------------------

  /** 公開 `compact()` 的 `streamFn`：走同一個受管 runtime（金鑰解析與主請求同路徑），帳本記為壓縮請求。 */
  compactionStreamFn(compactionID: string): StreamFn {
    return (model, context, options) => {
      const tagged: GateStreamOptions = { ...options, [COMPACTION_ID]: compactionID };
      return this.#runtime.streamSimple(model, context, tagged);
    };
  }

  /** 每次壓縮嘗試一個新 id。 */
  beginCompaction(): string {
    const compactionID = `cmp_${randomUUID()}`;
    this.#compactions.push({ compactionID, status: 'running', created: Date.now() });
    return compactionID;
  }

  /** `completed` 只能在帶此 id 的 CompactionEntry 寫入後呼叫。 */
  finishCompaction(compactionID: string, status: 'completed' | 'failed'): void {
    const compaction = this.#compactions.find((item) => item.compactionID === compactionID);
    if (compaction?.status === 'running') compaction.status = status;
  }

  /** 失敗上報用：最後一次請求的拒絕代碼、錯誤狀態碼與逾時來源；沒送出時取准入前的拒絕代碼。 */
  compactionFailure(compactionID: string): CompactionFailureFacts {
    const record = this.#requests.findLast((item) => item.requestKind === 'compaction' && item.compactionID === compactionID);
    const errorName = record?.refusalCode ?? this.#compactionRefusals.get(compactionID);
    const status = record?.httpStatusCode;
    return {
      ...(errorName ? { errorName } : {}),
      ...(status !== undefined && status >= 300 ? { statusCode: status } : {}),
      ...(record?.timeoutSource ? { timeoutSource: record.timeoutSource } : {}),
    };
  }
}

/** `getProvider` 交出的物件本身就能發請求：只留清單查詢與受核對的串流入口。 */
function guardProvider(provider: Provider, gate: ProviderGate): Provider {
  return {
    id: provider.id,
    name: provider.name,
    auth: provider.auth,
    ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
    getModels: () => provider.getModels(),
    stream: (model, context, options) => (gate.admits(model) ? provider.stream(model, context, options) : gate.reject(model, options)),
    streamSimple: (model, context, options) => (gate.admits(model) ? provider.streamSimple(model, context, options) : gate.reject(model, options)),
  };
}

/**
 * Pi 允許直接拿 runtime 呼叫任何 provider（環境有內建金鑰時 `setModel` 也會成功），所以每個請求入口都在實例上
 * 核對受管模型，註冊在此之後封住（F1）。`completeSimple`／`complete` 內部呼叫下面兩個串流入口，一併涵蓋。
 */
function sealRuntime(runtime: ModelRuntime, gate: ProviderGate): void {
  const streamSimple = runtime.streamSimple.bind(runtime);
  const stream = runtime.stream.bind(runtime);
  const getProvider = runtime.getProvider.bind(runtime);
  const getProviders = runtime.getProviders.bind(runtime);

  runtime.streamSimple = (model, context, options) => (gate.admits(model) ? streamSimple(model, context, options) : gate.reject(model, options));
  runtime.stream = <TApi extends Api>(model: Model<TApi>, context: Context, options?: ModelsApiStreamOptions<TApi>) =>
    (gate.admits(model) ? stream(model, context, options) : gate.reject(model, options));
  runtime.getProvider = (providerID) => {
    const provider = gate.managesProvider(providerID) ? getProvider(providerID) : undefined;
    return provider && guardProvider(provider, gate);
  };
  runtime.getProviders = () => getProviders().filter((provider) => gate.managesProvider(provider.id)).map((provider) => guardProvider(provider, gate));

  // 不經 gate 計量的請求種類一律不開放。
  runtime.streamDeferred = (model) => gate.reject(model);
  runtime.fetchDeferred = async () => gate.deny();
  runtime.cancelDeferred = async () => gate.deny();
  runtime.generateImages = async () => gate.deny();
  runtime.classify = async () => gate.deny();

  const sealed = (): never => { throw blocked('the managed runtime does not accept provider registration'); };
  runtime.registerProvider = sealed;
  runtime.registerNativeProvider = sealed;
  runtime.unregisterProvider = sealed;
  runtime.registerVirtualModel = sealed;
  runtime.unregisterVirtualModel = sealed;
}

/** 只註冊受管 provider（憑證是 Worker 環境的 `CTF_PI_KEY_n`），串流一律經同一個 gate。 */
export async function createSessionModelRuntime(options: ProviderGateOptions): Promise<SessionModelRuntime> {
  const runtime = await ModelRuntime.create(managedModelRuntimeOptions());
  const gate = new ProviderGate(options, runtime);
  for (const [providerID, { registration }] of Object.entries(options.providers)) {
    runtime.registerProvider(providerID, { ...registration, streamSimple: gate.streamSimple });
  }
  sealRuntime(runtime, gate);
  return { runtime, gate };
}
