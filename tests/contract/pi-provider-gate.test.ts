import { mkdirSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError, normalizeContext,
  type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext, type Usage,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  createSessionModelRuntime, HostCompaction, normalizeSessionMessages, SessionIdentityMap, translatePiConfig,
  type CompactionReport, type GateHookPort, type GateRequestKind, type GateRequestOutcome, type GateStreamEvent, type HostCompactionPort,
  type ModelAdmission, type ModelCallFacts, type ModelTransport, type PendingFailureSource, type PiProvider, type ProviderGate,
  type ProviderGateOptions,
} from '@ctf/pi-bridge';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-4A：ProviderGate 與宿主壓縮。只用 127.0.0.1 上的假供應商與腳本化 transport，不連外、不呼叫模型。

const temp = useTempCleanup();
beforeEach(() => { vi.stubEnv('PI_OFFLINE', '1'); });
afterEach(() => { vi.unstubAllEnvs(); });

const KEY = 'synthetic-loopback-key';

// -- 假供應商（三種線路格式） --------------------------------------------------------------------------------------

type Behaviour =
  | { kind: 'ok'; text?: string }
  | { kind: 'status'; status: number }
  /** 307 轉到另一個來源的同一路徑。 */
  | { kind: 'redirect'; to: string }
  | { kind: 'stall-headers' }
  | { kind: 'stall-body' }
  | { kind: 'drip'; everyMs: number };
interface SeenRequest { path: string; body: Record<string, unknown> }

const sse = (res: ServerResponse, data: unknown, event?: string) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);

/** 依路徑寫出對應 API 的最小 SSE 回覆；回傳逐段與收尾函式。 */
function sseWriter(path: string, res: ServerResponse) {
  if (path.endsWith('/chat/completions')) {
    const chunk = (delta: object, finish: string | null, extra: object = {}) =>
      sse(res, { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
    return {
      start: () => chunk({ role: 'assistant', content: '' }, null),
      delta: (text: string) => chunk({ content: text }, null),
      end: () => {
        chunk({}, 'stop', { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
        res.write('data: [DONE]\n\n');
      },
    };
  }
  if (path.endsWith('/responses')) {
    const item = { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] };
    return {
      start: () => { sse(res, { type: 'response.created', response: { id: 'r1' } }); sse(res, { type: 'response.output_item.added', output_index: 0, item }); },
      delta: (text: string) => sse(res, { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm1', delta: text }),
      end: () => {
        sse(res, { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } });
        sse(res, { type: 'response.completed', response: { id: 'r1', status: 'completed', usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      },
    };
  }
  const named = (event: string, data: object) => sse(res, { type: event, ...data }, event);
  return {
    start: () => {
      named('message_start', { message: { id: 'a1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      named('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    },
    delta: (text: string) => named('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
    end: () => {
      named('content_block_stop', { index: 0 });
      named('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
      named('message_stop', {});
    },
  };
}

async function startMock() {
  const requests: SeenRequest[] = [];
  const queue: Behaviour[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      requests.push({ path, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
      const behaviour = queue.shift() ?? { kind: 'ok' };
      if (behaviour.kind === 'stall-headers') return;
      if (behaviour.kind === 'redirect') {
        res.writeHead(307, { location: `${behaviour.to}${path}` });
        res.end();
        return;
      }
      if (behaviour.kind === 'status') {
        res.writeHead(behaviour.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'synthetic upstream error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders();
      const writer = sseWriter(path, res);
      writer.start();
      if (behaviour.kind === 'stall-body') return;
      if (behaviour.kind === 'drip') {
        const timer = setInterval(() => writer.delta('.'), behaviour.everyMs);
        timers.add(timer);
        res.on('close', () => clearInterval(timer));
        return;
      }
      writer.delta(behaviour.text ?? 'ok');
      writer.end();
      res.end();
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>((resolve) => {
    for (const timer of timers) clearInterval(timer);
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, queue };
}

// -- 受管 provider ------------------------------------------------------------------------------------------------

interface ProviderOverrides {
  timeouts?: Record<string, number>;
  completions?: Record<string, unknown>;
  anthropic?: Record<string, unknown>;
}

/** 三個 api 各一個 provider，全部指向同一個假供應商。 */
function managedProviders(origin: string, { timeouts, completions, anthropic }: ProviderOverrides = {}) {
  const provider = (api: string, baseUrl: string, modelID: string, model: object = {}) => ({
    api, baseUrl, apiKey: '$MOCK_KEY', ...(timeouts ? { timeouts } : {}),
    models: { [modelID]: { reasoning: true, contextWindow: 200_000, maxTokens: 32_000, ...model } },
  });
  const loaded = translatePiConfig({
    model: 'alpha/alpha-chat',
    providers: {
      alpha: provider('openai-completions', `${origin}/v1`, 'alpha-chat', completions),
      beta: provider('openai-responses', `${origin}/v1`, 'beta-resp'),
      gamma: provider('anthropic-messages', origin, 'gamma-claude', anthropic),
    },
  }, { MOCK_KEY: KEY });
  for (const [name, value] of Object.entries(loaded.environment)) vi.stubEnv(name, value);
  return loaded.providers;
}

const MODEL_IDS = { alpha: 'alpha-chat', beta: 'beta-resp', gamma: 'gamma-claude' } as const;
type ProviderName = keyof typeof MODEL_IDS;

// -- 假控制面 -----------------------------------------------------------------------------------------------------

function fakePort(options: { maxOutputTokens?: number; instructions?: string } = {}) {
  const state = {
    calls: [] as Array<{ sessionID: string; facts: ModelCallFacts }>,
    retries: [] as ModelCallFacts[],
    settled: [] as GateRequestOutcome[],
    stream: [] as GateStreamEvent[],
    ended: [] as number[],
    prepared: [] as string[],
    reports: [] as Array<{ sessionID: string; report: CompactionReport }>,
    failures: [] as PendingFailureSource[],
    pending: undefined as PendingFailureSource | undefined,
    /** 佇列中的下一個錯誤；取出後拋出。 */
    admissionErrors: [] as Error[],
    prepareErrors: [] as Error[],
  };
  let admitNo = 0;
  const admission = (no: number): ModelAdmission => ({ admitNo: no, maxOutputTokens: options.maxOutputTokens ?? 8_000 });
  const port: GateHookPort & HostCompactionPort = {
    hasPendingFailure: () => state.pending !== undefined,
    setPendingFailure: (_sessionID, source) => { state.pending = source; state.failures.push(source); },
    clearPendingFailure: () => { const cleared = state.pending; state.pending = undefined; return cleared; },
    beforeModelCall: async (sessionID, facts) => {
      state.calls.push({ sessionID, facts });
      const error = state.admissionErrors.shift();
      if (error) throw error;
      return admission(++admitNo);
    },
    retryAdmission: (_sessionID, facts) => { state.retries.push(facts); return admission(admitNo); },
    endAdmission: (_sessionID, no) => { state.ended.push(no); },
    onStreamEvent: (_sessionID, event) => { state.stream.push(event); },
    onRequestSettled: (_sessionID, event) => { state.settled.push(event); },
    prepareCompaction: async (sessionID) => {
      state.prepared.push(sessionID);
      const error = state.prepareErrors.shift();
      if (error) throw error;
      return { instructions: options.instructions ?? 'Keep the synthetic retention rules.' };
    },
    reportCompaction: (sessionID, report) => { state.reports.push({ sessionID, report }); },
  };
  return { port, state };
}

// -- 直接呼叫 gate 的小工具 -----------------------------------------------------------------------------------------

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

async function gateFor(providers: ReturnType<typeof managedProviders>, port: GateHookPort, extra: Partial<ProviderGateOptions> = {}) {
  const { runtime, gate } = await createSessionModelRuntime({ sessionID: 'ses_gate', providers, port, ...extra });
  const model = (name: ProviderName): Model<Api> => {
    const found = runtime.getModel(name, MODEL_IDS[name]);
    if (!found) throw new Error(`missing model ${name}`);
    return found;
  };
  const complete = (name: ProviderName, options: SimpleStreamOptions = {}, content = 'hello') =>
    runtime.completeSimple(model(name), { messages: [{ role: 'user', content, timestamp: Date.now() }] }, options);
  return { runtime, gate, model, complete };
}

/** 腳本化 transport：記下每次呼叫，回覆由 `reply` 決定（預設正常結束）。 */
type Reply = Partial<Pick<AssistantMessage, 'content' | 'stopReason' | 'errorMessage' | 'usage'>>;
function scripted(reply: (context: TranscriptContext, n: number) => Reply = () => ({})) {
  const calls: Array<{ context: TranscriptContext; options: SimpleStreamOptions }> = [];
  const transport: ModelTransport = (model, context, options) => {
    calls.push({ context, options });
    const message: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, stopReason: 'stop',
      content: [{ type: 'text', text: 'done' }], usage: { ...zeroUsage(), input: 100, output: 20, totalTokens: 120 }, timestamp: Date.now(),
      ...reply(context, calls.length) };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      if (message.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message });
      else stream.push({ type: 'done', reason: message.stopReason === 'toolUse' || message.stopReason === 'length' ? message.stopReason : 'stop', message });
      stream.end();
    });
    return stream;
  };
  return { transport, calls };
}

const bodyText = (value: unknown): string => JSON.stringify(value);
const oneLine = (content: string) => normalizeContext({ messages: [{ role: 'user', content, timestamp: 0 }] });
/** 摘要請求以 Pi 摘要用的系統提示辨認（歷史摘要與回合前段摘要的使用者提示格式不同）。 */
const isSummaryRequest = (context: TranscriptContext): boolean => bodyText(context).includes('context summarization assistant');

// -- 真實 AgentSession ----------------------------------------------------------------------------------------------

interface HarnessOptions {
  sessionID?: string;
  port?: ReturnType<typeof fakePort>;
  reply?: Parameters<typeof scripted>[0];
  contextWindow?: number;
  keepRecentTokens?: number;
  retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
  /** 給了就改走內建 adapter 打這個假供應商。 */
  origin?: string;
  /** session 使用的受管 provider，預設 completions。 */
  provider?: ProviderName;
  timeouts?: Record<string, number>;
  /** 摘要請求永不回應（連中止也不理）。 */
  hangSummaries?: boolean;
  /** 排在宿主壓縮之後的 extension。 */
  later?: ExtensionFactory[];
}

async function harness(options: HarnessOptions = {}) {
  const root = temp.tempDir('pi-gate-'), cwd = join(root, 'cwd'), agentDir = join(root, 'agent');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const sessionID = options.sessionID ?? 'ses_host';
  const fake = options.port ?? fakePort();
  const script = scripted(options.reply);
  const contextWindow = options.contextWindow ?? 200_000;
  const providers = managedProviders(options.origin ?? 'http://127.0.0.1:9',
    { completions: { contextWindow, maxTokens: 4_000 }, ...(options.timeouts ? { timeouts: options.timeouts } : {}) });
  const identity = new SessionIdentityMap();
  const settings = { reserveTokens: 1_000, keepRecentTokens: options.keepRecentTokens ?? 10 };
  const transport: ModelTransport = (model, context, streamOptions) =>
    (options.hangSummaries && isSummaryRequest(context) ? createAssistantMessageEventStream() : script.transport(model, context, streamOptions));
  const { runtime, gate } = await createSessionModelRuntime({ sessionID, providers, port: fake.port, identity,
    ...(options.origin === undefined ? { transport } : {}) });
  const compaction = new HostCompaction({ sessionID, gate, port: fake.port, settings });
  const sessionManager = SessionManager.inMemory(cwd);
  const tool: ExtensionFactory = (pi) => {
    pi.registerTool({ name: 'probe', label: 'probe', description: 'probe', parameters: Type.Object({ q: Type.String() }),
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }) });
  };
  const settingsManager = SettingsManager.inMemory({ retry: { ...(options.retry ?? { enabled: false }), provider: { maxRetries: 0 } },
    compaction: { enabled: false, ...settings }, cacheWarming: 'off' });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true,
    noPromptTemplates: true, noThemes: true, noSkills: true, disabledBuiltinExtensions: ['codemode', 'mcp', 'tool-search'],
    systemPrompt: 'Test role.', appendSystemPrompt: [], extensionFactories: [gate.extension, compaction.extension, tool, ...(options.later ?? [])] });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
  const provider = options.provider ?? 'alpha';
  const model = runtime.getModel(provider, MODEL_IDS[provider]);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, settingsManager, sessionManager, resourceLoader, tools: ['probe'] });
  await session.bindExtensions({});
  temp.register(() => session.dispose());
  const send = (text: string) => session.sendUserMessage(text);
  const compactions = () => sessionManager.getEntries().filter((entry): entry is Extract<SessionEntry, { type: 'compaction' }> => entry.type === 'compaction');
  const lastAssistant = () => sessionManager.getEntries().flatMap((entry) =>
    (entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : [])).at(-1);
  return { session, gate, runtime, compaction, sessionManager, identity, script, fake, send, compactions, lastAssistant };
}

const textReply = (text: string): Reply => ({ content: [{ type: 'text', text }] });
/** 長到足以被 `keepRecentTokens` 切出摘要範圍的訊息。 */
const LONG = 'synthetic filler line. '.repeat(120);
const toolReply = (input: number): Reply => ({
  content: [{ type: 'toolCall', id: 'call_1', name: 'probe', arguments: { q: 'x' } }], stopReason: 'toolUse',
  usage: { ...zeroUsage(), input, output: 10, totalTokens: input + 10 },
});
/** 被輸出上限截斷但仍帶工具呼叫：Pi 不執行該呼叫，回錯誤結果後續跑。 */
const truncatedToolReply = (input: number, output: number): Reply => ({
  ...toolReply(input), stopReason: 'length', usage: { ...zeroUsage(), input, output, totalTokens: input + output },
});
/**
 * Pi 估算脈絡時，回應的時間戳不早於前面的摘要就沿用該回應的用量。摘要回覆前讓時鐘走過目前這一毫秒，
 * 免得摘要 entry 與截斷回應同毫秒，使壓縮後的請求沿用壓縮前的舊用量。
 */
function passCurrentMillisecond(): void {
  const start = Date.now();
  while (Date.now() <= start) { /* 等時鐘前進 */ }
}

/** gate 的拒絕碼：Pi 不得把它們當成可重試或 overflow。 */
const REFUSAL_CODES = ['gate_refused', 'gate_pending_failure', 'gate_unmanaged_model', 'gate_cap_violation', 'gate_deadline'];

// -- 受管範圍與封口 -------------------------------------------------------------------------------------------------

describe('ProviderGate：受管範圍', () => {
  it('provider 內混用 api、缺上限欄位或欄位與 api 不符時拒絕建立', async () => {
    const providers = managedProviders('http://127.0.0.1:9');
    const { port } = fakePort();
    const alpha = providers.alpha!;
    const mixed = { ...alpha, registration: { ...alpha.registration, models: alpha.registration.models!.map((model) => ({ ...model, api: 'anthropic-messages' as const })) } };
    const invalid: Array<Record<string, PiProvider>> = [
      { alpha: mixed },
      { alpha: { ...alpha, limitFields: {} } },
      { alpha: { ...alpha, limitFields: { 'alpha-chat': 'max_output_tokens' as const } } },
      { alpha: { ...alpha, registration: { ...alpha.registration, api: 'google-generative-ai' as const } } },
    ];
    for (const bad of invalid) {
      await expect(createSessionModelRuntime({ sessionID: 'ses_x', providers: bad, port })).rejects.toThrow(/blocked_configuration/);
    }
  });

  it('內建、未受管或端點被改的模型一律拒絕且 0 次送出；其他請求入口與註冊也封住', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-builtin-key');
    const script = scripted();
    const fake = fakePort();
    const { runtime, gate, model, complete } = await gateFor(managedProviders('http://127.0.0.1:9'), fake.port, { transport: script.transport });
    expect(await complete('alpha')).toMatchObject({ stopReason: 'stop' });
    const builtin = runtime.getModels('openai')[0];
    expect(builtin).toBeDefined();
    // 端點換成 loopback：就算封口失效，這條測試也不會連到外部。
    const outsiders: Array<Model<Api>> = [{ ...builtin!, baseUrl: 'http://127.0.0.1:9' }, { ...model('alpha'), baseUrl: 'http://127.0.0.1:9/elsewhere' },
      { ...model('alpha'), api: 'anthropic-messages' }, { ...model('alpha'), id: 'alpha-other' }];
    const context = { messages: [{ role: 'user' as const, content: 'x', timestamp: 0 }] };
    // 非 simple 的串流入口對受管模型同樣經 gate 准入。
    expect(await runtime.complete(model('alpha'), context)).toMatchObject({ stopReason: 'stop' });
    for (const outsider of outsiders) {
      for (const call of [runtime.completeSimple(outsider, context), runtime.complete(outsider, context),
        runtime.getProvider('alpha')!.streamSimple(outsider, oneLine('x')).result(), runtime.streamDeferred(outsider, { id: 'd' } as never).result()]) {
        expect(await call).toMatchObject({ stopReason: 'error', errorMessage: 'gate_unmanaged_model' });
      }
    }
    expect(runtime.getProvider('openai')).toBeUndefined();
    expect(runtime.getProviders().map((provider) => provider.id).sort()).toEqual(['alpha', 'beta', 'gamma']);
    for (const call of [runtime.fetchDeferred(model('alpha'), { id: 'd' } as never), runtime.cancelDeferred(model('alpha'), { id: 'd' } as never),
      runtime.generateImages(model('alpha') as never, { input: [] } as never), runtime.classify(model('alpha') as never, {} as never)]) {
      await expect(call).rejects.toThrow('gate_unmanaged_model');
    }
    expect(() => runtime.registerProvider('alpha', { baseUrl: 'http://127.0.0.1:9' })).toThrow(/does not accept provider registration/);
    expect(() => runtime.registerNativeProvider(runtime.getProvider('alpha')!)).toThrow(/does not accept/);
    expect(() => runtime.unregisterProvider('alpha')).toThrow(/does not accept/);
    expect(script.calls).toHaveLength(2);
    expect(fake.state.calls).toHaveLength(2);
    expect(gate.ledger.refusals.every((refusal) => refusal.code === 'gate_unmanaged_model')).toBe(true);
  });

  it('拒絕碼固定且不含數字與網路字樣：Pi 不重試也不當 overflow', () => {
    for (const code of REFUSAL_CODES) {
      const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'alpha', model: 'alpha-chat',
        content: [], stopReason: 'error', errorMessage: code, usage: zeroUsage(), timestamp: 0 };
      expect([code, isRetryableAssistantError(message), isContextOverflow(message, 200_000)]).toEqual([code, false, false]);
    }
  });
});

// -- 准入、fail-closed 與 HTTP 次數 ---------------------------------------------------------------------------------

describe('ProviderGate：准入與 fail-closed', () => {
  it('前置失敗、准入被拒或回覆無效：底層 0 呼叫、0 HTTP，代碼固定、細節進帳本', async () => {
    const mock = await startMock();
    const fake = fakePort();
    const { complete, gate } = await gateFor(managedProviders(mock.origin), fake.port);
    fake.state.pending = 'chat_message';
    expect(await complete('alpha')).toMatchObject({ errorMessage: 'gate_pending_failure' });
    fake.state.pending = undefined;
    fake.state.admissionErrors.push(new Error('control unreachable'));
    expect(await complete('alpha')).toMatchObject({ errorMessage: 'gate_refused', stopReason: 'error' });
    const invalid = fakePort({ maxOutputTokens: 0 });
    const other = await gateFor(managedProviders(mock.origin), invalid.port);
    expect(await other.complete('alpha')).toMatchObject({ errorMessage: 'gate_refused' });
    expect(mock.requests).toEqual([]);
    expect(fake.state.calls).toHaveLength(1);
    expect(gate.ledger.requests).toEqual([]);
    expect(gate.ledger.refusals.map((refusal) => [refusal.code, refusal.detail])).toEqual([
      ['gate_pending_failure', 'a prerequisite step failed earlier in this run'],
      ['gate_refused', 'model.call rejected: control unreachable'],
    ]);
  });

  it('呼叫端中止：不准入、不記拒絕', async () => {
    const fake = fakePort();
    const { complete, gate } = await gateFor(managedProviders('http://127.0.0.1:9'), fake.port, { transport: scripted().transport });
    const controller = new AbortController();
    controller.abort();
    expect(await complete('alpha', { signal: controller.signal })).toMatchObject({ stopReason: 'aborted' });
    expect([fake.state.calls.length, gate.ledger.refusals.length]).toEqual([0, 0]);
  });

  it.each<[number]>([[500], [429], [400]])('HTTP %d：呼叫端要求重試也只送一次，狀態碼入帳並上報', async (status) => {
    const mock = await startMock();
    const fake = fakePort();
    const { complete, gate } = await gateFor(managedProviders(mock.origin), fake.port);
    mock.queue.push({ kind: 'status', status }, { kind: 'status', status });
    const reply = await complete('alpha', { maxRetries: 3 });
    // 供應商自己的錯誤原樣交給 Pi；若 adapter 內部重試，會被第二次 HTTP 的防線改成 gate 代碼。
    expect(reply).toMatchObject({ stopReason: 'error', errorMessage: expect.not.stringMatching(/^gate_/) });
    expect(mock.requests).toHaveLength(1);
    await complete('gamma');
    expect(mock.requests).toHaveLength(2);
    expect(gate.ledger.requests.map((record) => [record.status, record.httpStatusCode, record.refusalCode])).toEqual([
      ['failed', status, undefined], ['failed', status, undefined]]);
    expect(fake.state.settled.map((event) => event.httpStatusCode)).toEqual([status, status]);
  });

  it('adapter 在同一嘗試內再送第二次 HTTP 會被擋下', async () => {
    const mock = await startMock();
    const fake = fakePort();
    const transport: ModelTransport = (model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const send = () => options.fetch!(`${mock.origin}/v1/chat/completions`, { method: 'POST', body: '{}' });
        await (await send()).text();
        await send().catch(() => undefined);
        const error: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [],
          stopReason: 'error', errorMessage: 'retried inside adapter', usage: zeroUsage(), timestamp: 0 };
        stream.push({ type: 'error', reason: 'error', error });
        stream.end();
      })();
      return stream;
    };
    const { complete, gate } = await gateFor(managedProviders(mock.origin), fake.port, { transport });
    expect(await complete('alpha')).toMatchObject({ errorMessage: 'gate_refused' });
    expect(mock.requests).toHaveLength(1);
    expect(gate.ledger.requests[0]).toMatchObject({ status: 'failed', refusalCode: 'gate_refused' });
  });

  it.each<[ProviderName]>([['alpha'], ['beta'], ['gamma']])('%s：307 不跟隨，第二來源 0 請求、狀態碼入帳且 Pi 不重試', async (provider) => {
    const mock = await startMock();
    const elsewhere = await startMock();
    const t = await harness({ origin: mock.origin, provider, retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } });
    mock.queue.push({ kind: 'redirect', to: elsewhere.origin });
    await t.send('solve it');
    expect([mock.requests.length, elsewhere.requests.length]).toEqual([1, 0]);
    expect(t.gate.ledger.requests).toMatchObject([{ attempt: 0, status: 'failed', httpStatusCode: 307 }]);
    expect(t.fake.state.settled).toMatchObject([{ status: 'failed', httpStatusCode: 307 }]);
    expect([t.fake.state.calls.length, t.fake.state.retries.length]).toEqual([1, 0]);
    expect(isRetryableAssistantError(t.lastAssistant()!)).toBe(false);
  });

  it('串流部分事件上報一次 first-token，之後依種類上報', async () => {
    const mock = await startMock();
    const fake = fakePort();
    const { complete } = await gateFor(managedProviders(mock.origin), fake.port);
    for (const name of ['alpha', 'beta', 'gamma'] as const) {
      expect([name, (await complete(name)).stopReason]).toEqual([name, 'stop']);
    }
    expect(fake.state.stream.map((event) => [event.admitNo, event.part])).toEqual([
      [1, 'first-token'], [1, 'text'], [2, 'first-token'], [2, 'text'], [3, 'first-token'], [3, 'text']]);
  });
});

// -- 輸出上限 -------------------------------------------------------------------------------------------------------

describe('ProviderGate：輸出上限', () => {
  const FIELDS = { alpha: 'max_tokens', beta: 'max_output_tokens', gamma: 'max_tokens' } as const;

  it.each<[ProviderName]>([['alpha'], ['beta'], ['gamma']])('%s：payload 與實收 body 的上限不超過准入值，呼叫端要更大也一樣', async (name) => {
    const mock = await startMock();
    const fake = fakePort({ maxOutputTokens: 8_000 });
    const { complete } = await gateFor(managedProviders(mock.origin), fake.port);
    const seen: unknown[] = [];
    const reply = await complete(name, { reasoning: 'high', maxTokens: 30_000, onPayload: (payload) => { seen.push(payload); return undefined; } });
    expect(reply.stopReason).toBe('stop');
    for (const body of [seen[0] as Record<string, unknown>, mock.requests[0]!.body]) {
      expect(body[FIELDS[name]]).toBeLessThanOrEqual(8_000);
    }
    expect(fake.state.calls[0]!.facts).toMatchObject({ requestKind: 'primary', attempt: 0, engineMaxTokens: 32_000, requestMaxTokensObserved: 30_000 });
    if (name === 'gamma') {
      const thinking = mock.requests[0]!.body.thinking as { type: string; budget_tokens: number };
      expect(thinking.type).toBe('enabled');
      expect(thinking.budget_tokens).toBeLessThan(8_000);
    }
  });

  it('completions 宣告 max_completion_tokens 時只送那一欄', async () => {
    const mock = await startMock();
    const { complete } = await gateFor(managedProviders(mock.origin, { completions: { maxTokensField: 'max_completion_tokens' } }), fakePort().port);
    expect((await complete('alpha')).stopReason).toBe('stop');
    expect(mock.requests[0]!.body).toMatchObject({ max_completion_tokens: 8_000 });
    expect(mock.requests[0]!.body.max_tokens).toBeUndefined();
  });

  it.each<[number, 'minimal' | 'high']>([[1_024, 'high'], [1_025, 'high'], [1_500, 'minimal'], [2_047, 'high']])(
    'anthropic 預算式思考在上限 %d（%s）時排不出合法預算：關閉思考後照常送出', async (cap, reasoning) => {
      const mock = await startMock();
      const { complete } = await gateFor(managedProviders(mock.origin), fakePort({ maxOutputTokens: cap }).port);
      expect((await complete('gamma', { reasoning })).stopReason).toBe('stop');
      expect(mock.requests[0]!.body).toMatchObject({ max_tokens: cap, thinking: { type: 'disabled' } });
      expect(mock.requests[0]!.body.thinking).not.toHaveProperty('budget_tokens');
    });

  it('anthropic 上限 2048 保留思考，budget_tokens 是供應商下限 1024', async () => {
    const mock = await startMock();
    const { complete } = await gateFor(managedProviders(mock.origin), fakePort({ maxOutputTokens: 2_048 }).port);
    expect((await complete('gamma', { reasoning: 'high' })).stopReason).toBe('stop');
    expect(mock.requests[0]!.body).toMatchObject({ max_tokens: 2_048, thinking: { type: 'enabled', budget_tokens: 1_024 } });
  });

  it.each(['forceAdaptiveThinking', 'supportsMidConvoEffort'])('adaptive 模型（%s）沒有預算欄位：上限小也不關閉思考', async (flag) => {
    const mock = await startMock();
    const providers = managedProviders(mock.origin, { anthropic: { compat: { [flag]: true } } });
    const { complete } = await gateFor(providers, fakePort({ maxOutputTokens: 1_500 }).port);
    expect((await complete('gamma', { reasoning: 'high' })).stopReason).toBe('stop');
    expect(mock.requests[0]!.body).toMatchObject({ max_tokens: 1_500, thinking: { type: 'adaptive' } });
  });

  it('responses 上限 <16：准入前收束，不花准入；准入後才知道時失敗但不送出', async () => {
    const mock = await startMock();
    const early = fakePort();
    const first = await gateFor(managedProviders(mock.origin), early.port);
    expect(await first.complete('beta', { maxTokens: 8 })).toMatchObject({ errorMessage: 'gate_cap_violation' });
    expect(early.state.calls).toEqual([]);
    const late = fakePort({ maxOutputTokens: 8 });
    const second = await gateFor(managedProviders(mock.origin), late.port);
    expect(await second.complete('beta')).toMatchObject({ errorMessage: 'gate_cap_violation' });
    expect(second.gate.ledger.requests[0]).toMatchObject({ status: 'failed', refusalCode: 'gate_cap_violation' });
    expect(mock.requests).toEqual([]);
  });

  it.each<[string, ProviderName, (payload: Record<string, unknown>) => Record<string, unknown>]>([
    ['欄位缺失', 'alpha', ({ max_tokens: _dropped, ...rest }) => rest],
    ['非正整數', 'alpha', (payload) => ({ ...payload, max_tokens: 0 })],
    ['字串', 'beta', (payload) => ({ ...payload, max_output_tokens: '10' })],
    ['超過上限', 'gamma', (payload) => ({ ...payload, max_tokens: 9_000 })],
    ['第二個上限欄位', 'alpha', (payload) => ({ ...payload, max_completion_tokens: 10 })],
    ['思考預算不小於上限', 'gamma', (payload) => ({ ...payload, thinking: { type: 'enabled', budget_tokens: 8_000 } })],
  ])('payload %s：送出前中止（0 次 HTTP）', async (_label, name, tamper) => {
    const mock = await startMock();
    const { complete, gate } = await gateFor(managedProviders(mock.origin), fakePort().port);
    const reply = await complete(name, { onPayload: (payload) => tamper(payload as Record<string, unknown>) });
    expect(reply).toMatchObject({ stopReason: 'error', errorMessage: 'gate_cap_violation' });
    expect(mock.requests).toEqual([]);
    expect(gate.ledger.requests[0]).toMatchObject({ status: 'failed', refusalCode: 'gate_cap_violation' });
  });

  it('context 接近視窗時先算引擎上限並回報，送出值不超過它', async () => {
    const mock = await startMock();
    const fake = fakePort({ maxOutputTokens: 32_000 });
    const { complete } = await gateFor(managedProviders(mock.origin, { completions: { contextWindow: 12_000, maxTokens: 8_000 } }), fake.port);
    expect((await complete('alpha', {}, 'x'.repeat(20_000))).stopReason).toBe('stop');
    const facts = fake.state.calls[0]!.facts;
    expect(facts.engineMaxTokens).toBeLessThan(8_000);
    expect(facts.requestMaxTokensObserved).toBe(facts.engineMaxTokens);
    expect(mock.requests[0]!.body.max_tokens).toBeLessThanOrEqual(facts.engineMaxTokens);
  });
});

// -- 逾時與中止 -----------------------------------------------------------------------------------------------------

describe('ProviderGate：逾時', () => {
  it.each<[string, Record<string, number>, Behaviour]>([
    ['header_timeout', { headerMs: 100 }, { kind: 'stall-headers' }],
    ['stream_idle_timeout', { streamIdleMs: 100 }, { kind: 'stall-body' }],
    ['request_timeout', { requestMs: 250, streamIdleMs: 2_000 }, { kind: 'drip', everyMs: 20 }],
  ])('%s', async (source, timeouts, behaviour) => {
    const mock = await startMock();
    const fake = fakePort();
    const { complete, gate } = await gateFor(managedProviders(mock.origin, { timeouts }), fake.port);
    mock.queue.push(behaviour);
    expect(await complete('alpha')).toMatchObject({ stopReason: 'error', errorMessage: 'gate_deadline' });
    expect(gate.ledger.requests[0]).toMatchObject({ status: 'failed', refusalCode: 'gate_deadline', timeoutSource: source });
    expect(fake.state.settled[0]).toMatchObject({ status: 'failed', timeoutSource: source, refusalCode: 'gate_deadline' });
  });

  it('adapter 不理會中止訊號時，gate 仍會收束', async () => {
    const transport: ModelTransport = () => createAssistantMessageEventStream();
    const { complete, gate } = await gateFor(managedProviders('http://127.0.0.1:9', { timeouts: { requestMs: 50 } }), fakePort().port, { transport });
    expect(await complete('alpha')).toMatchObject({ errorMessage: 'gate_deadline' });
    expect(gate.ledger.requests[0]).toMatchObject({ timeoutSource: 'request_timeout' });
  });

  it('串流中呼叫端中止：aborted 終態，不算 gate 拒絕', async () => {
    const mock = await startMock();
    const { complete, gate } = await gateFor(managedProviders(mock.origin), fakePort().port);
    mock.queue.push({ kind: 'drip', everyMs: 10 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    expect(await complete('alpha', { signal: controller.signal })).toMatchObject({ stopReason: 'aborted' });
    expect(gate.ledger.requests[0]).toMatchObject({ status: 'failed' });
    expect(gate.ledger.requests[0]!.refusalCode).toBeUndefined();
    expect(gate.ledger.refusals).toEqual([]);
  });
});

// -- Session 整合：重試、entryId、帳本 ------------------------------------------------------------------------------

describe('ProviderGate：真實 session 的重試與帳本', () => {
  it('Pi 重試沿用同一 admitNo、只加 attempt；每次嘗試回填 entryId；成功後結束准入一次', async () => {
    const mock = await startMock();
    const t = await harness({ origin: mock.origin, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
    mock.queue.push({ kind: 'status', status: 500 });
    await t.send('solve it');
    expect(mock.requests).toHaveLength(2);
    expect(t.fake.state.calls).toHaveLength(1);
    expect(t.fake.state.retries.map((facts) => facts.attempt)).toEqual([1]);
    expect(t.gate.ledger.requests.map((record) => [record.admitNo, record.attempt, record.status, record.httpStatusCode])).toEqual([
      [1, 0, 'failed', 500], [1, 1, 'completed', 200]]);
    const assistants = t.sessionManager.getEntries().filter((entry) => entry.type === 'message' && entry.message.role === 'assistant').map((entry) => entry.id);
    expect(t.gate.ledger.requests.map((record) => record.entryId)).toEqual(assistants);
    expect(t.fake.state.ended).toEqual([1]);
  });

  it('重試退避中 abort：不重新准入，准入結束一次', async () => {
    const mock = await startMock();
    const t = await harness({ origin: mock.origin, retry: { enabled: true, maxRetries: 2, baseDelayMs: 60_000 } });
    mock.queue.push({ kind: 'status', status: 500 });
    const backoff = new Promise<void>((resolve) => { t.session.subscribe((event) => { if (event.type === 'auto_retry_start') resolve(); }); });
    const run = t.send('solve it');
    await backoff;
    await t.session.abort();
    await run;
    expect([mock.requests.length, t.fake.state.calls.length, t.fake.state.retries.length]).toEqual([1, 1, 0]);
    expect(t.fake.state.ended).toEqual([1]);
  });

  const RETRY_ON = { enabled: true, maxRetries: 2, baseDelayMs: 1 };

  it('開 Pi 重試時 gate_deadline 只准入一次、只送一次 HTTP', async () => {
    const mock = await startMock();
    const t = await harness({ origin: mock.origin, timeouts: { headerMs: 100 }, retry: RETRY_ON });
    mock.queue.push({ kind: 'stall-headers' });
    await t.send('solve it');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_deadline' });
    expect([mock.requests.length, t.fake.state.calls.length, t.fake.state.retries.length]).toEqual([1, 1, 0]);
    expect(t.gate.ledger.requests).toMatchObject([{ attempt: 0, status: 'failed', refusalCode: 'gate_deadline', timeoutSource: 'header_timeout' }]);
  });

  it('開 Pi 重試時准入後的 gate_cap_violation 只准入一次、0 次 HTTP', async () => {
    const mock = await startMock();
    const t = await harness({ origin: mock.origin, provider: 'beta', port: fakePort({ maxOutputTokens: 8 }), retry: RETRY_ON });
    await t.send('solve it');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_cap_violation' });
    expect([mock.requests.length, t.fake.state.calls.length, t.fake.state.retries.length]).toEqual([0, 1, 0]);
    expect(t.gate.ledger.requests).toMatchObject([{ attempt: 0, status: 'failed', refusalCode: 'gate_cap_violation' }]);
  });

  it('length 停止且沒有工具呼叫：恰 1 個請求、0 壓縮', async () => {
    const usage = { ...zeroUsage(), input: 9_500, output: 10, totalTokens: 9_510 };
    const t = await harness({ reply: replies([{ content: [{ type: 'text', text: 'partial' }], stopReason: 'length', usage }]),
      contextWindow: 10_000, retry: RETRY_ON });
    await t.send('solve it');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'length' });
    expect([t.script.calls.length, t.fake.state.calls.length]).toEqual([1, 1]);
    expect(t.compactions()).toEqual([]);
    expect(t.gate.ledger.compactions).toEqual([]);
  });

  it('沒有 entryId 的主請求在正規化時回報缺用量，不重複計也不靜默漏', async () => {
    const t = await harness();
    await t.send('solve it');
    await t.runtime.completeSimple(t.session.model!, { messages: [{ role: 'user', content: 'aside', timestamp: 0 }] });
    t.gate.releaseAdmission();
    const { compactions } = normalizeSessionMessages({ sessionID: 'ses_host', sessionManager: t.sessionManager, identity: t.identity, ledger: t.gate.ledger });
    expect(compactions).toEqual([expect.objectContaining({ id: 'request:2:0', status: 'completed' })]);
    expect(compactions[0]!.tokens).toBeUndefined();
  });

  it('同一 compactionID 先失敗後成功：兩筆各自入帳，失敗那筆另計', async () => {
    let calls = 0;
    const script = scripted(() => (++calls === 1 ? { stopReason: 'error', errorMessage: 'synthetic failure' } : {}));
    const { gate, model } = await gateFor(managedProviders('http://127.0.0.1:9'), fakePort().port, { transport: script.transport });
    const compactionID = gate.beginCompaction();
    const streamFn = gate.compactionStreamFn(compactionID);
    for (let i = 0; i < 2; i += 1) await (await streamFn(model('alpha'), oneLine('x'))).result();
    expect(gate.ledger.requests.map((record) => [record.requestKind, record.requestKind === 'compaction' && record.compactionID, record.status])).toEqual([
      ['compaction', compactionID, 'failed'], ['compaction', compactionID, 'completed']]);
    gate.finishCompaction(compactionID, 'completed');
    const sessionManager = SessionManager.inMemory('/tmp');
    sessionManager.appendMessage({ role: 'user', content: 'x', timestamp: 0 });
    sessionManager.appendCompaction('summary', sessionManager.getEntries()[0]!.id, 100, { hostCompactionID: compactionID });
    const { compactions } = normalizeSessionMessages({ sessionID: 'ses_gate', sessionManager, identity: new SessionIdentityMap(), ledger: gate.ledger });
    expect(compactions.map((item) => item.id)).toEqual([compactionID, `${compactionID}#failed0`]);
  });
});

// -- requestContext 與重新准入 --------------------------------------------------------------------------------------

describe('ProviderGate：requestContext 與重新准入', () => {
  it('主請求帶觸發訊息與所含訊息 id，壓縮請求只帶所含訊息 id', async () => {
    const fake = fakePort();
    const requestContext = (kind: GateRequestKind) => ({ messageID: `msg_${kind}`, requestMessageIDs: [`msg_${kind}`, 'msg_older'] });
    const { gate, model, complete } = await gateFor(managedProviders('http://127.0.0.1:9'), fake.port,
      { transport: scripted().transport, requestContext });
    await complete('alpha');
    await (await gate.compactionStreamFn(gate.beginCompaction())(model('alpha'), oneLine('x'))).result();
    const [primary, compaction] = fake.state.calls.map((call) => call.facts);
    expect(primary).toMatchObject({ requestKind: 'primary', messageID: 'msg_primary', requestMessageIDs: ['msg_primary', 'msg_older'] });
    expect(compaction).toMatchObject({ requestKind: 'compaction', requestMessageIDs: ['msg_compaction', 'msg_older'] });
    expect(compaction).not.toHaveProperty('messageID');
  });

  it.each<[string, { nextMessageID: string; grantsRetry: boolean; readmits: boolean }]>([
    ['觸發訊息相同且有可沿用准入', { nextMessageID: 'msg_a', grantsRetry: true, readmits: false }],
    ['觸發訊息不同', { nextMessageID: 'msg_b', grantsRetry: true, readmits: true }],
    ['retryAdmission 回 undefined', { nextMessageID: 'msg_a', grantsRetry: false, readmits: true }],
  ])('可重試失敗之後的下一個請求（%s）', async (_label, { nextMessageID, grantsRetry, readmits }) => {
    const script = scripted((_context, n) => (n === 1 ? { stopReason: 'error', errorMessage: '500 synthetic upstream error' } : {}));
    const fake = fakePort();
    const grant = fake.port.retryAdmission;
    if (!grantsRetry) fake.port.retryAdmission = (sessionID, facts) => { grant(sessionID, facts); return undefined; };
    let messageID = 'msg_a';
    const { gate, complete } = await gateFor(managedProviders('http://127.0.0.1:9'), fake.port,
      { transport: script.transport, requestContext: () => ({ messageID, requestMessageIDs: [messageID] }) });
    await complete('alpha');
    messageID = nextMessageID;
    await complete('alpha');
    expect(gate.ledger.requests.map((record) => [record.admitNo, record.attempt])).toEqual(readmits ? [[1, 0], [2, 0]] : [[1, 0], [1, 1]]);
    // 重新准入一律走 model.call 且 attempt 0，舊准入同時結束。
    expect(fake.state.calls.map((call) => call.facts.attempt)).toEqual(readmits ? [0, 0] : [0]);
    expect(fake.state.ended).toEqual(readmits ? [1] : []);
    expect(fake.state.retries.map((facts) => facts.attempt)).toEqual(nextMessageID === 'msg_a' ? [1] : []);
  });
});

// -- 宿主壓縮 -------------------------------------------------------------------------------------------------------

/** 摘要請求回 `summary`，其他請求依序取 `primary`（用完回一般回覆）。 */
function replies(primary: Reply[] = [], summary: () => Reply = () => textReply('SUMMARY')): Parameters<typeof scripted>[0] {
  const queue = [...primary];
  return (context) => (isSummaryRequest(context) ? summary() : queue.shift() ?? {});
}

const primaryCalls = (calls: ReturnType<typeof scripted>['calls']) => calls.filter((call) => !isSummaryRequest(call.context));
const summaryCalls = (calls: ReturnType<typeof scripted>['calls']) => calls.filter((call) => isSummaryRequest(call.context));
const requestKinds = (gate: ProviderGate): GateRequestKind[] => gate.ledger.requests.map((record) => record.requestKind);

/** Pi 的 overflow 樣式之一。 */
const OVERFLOW: Reply = { stopReason: 'error', errorMessage: 'prompt is too long: 20000 tokens > 10000 maximum', content: [] };
/** Pi 為 split turn 拼接第二份摘要時加的標題；單一摘要請求不得出現。 */
const SPLIT_TURN = '**Turn Context (split turn):**';
/** 檔案工具呼叫（harness 沒有註冊，Pi 回錯誤結果後照常續行），只用來讓檔案清單非空。 */
const fileReply = (name: string, path: string): Reply => ({ content: [{ type: 'toolCall', id: `call_${name}`, name, arguments: { path } }], stopReason: 'toolUse' });

async function twoTurns(t: Awaited<ReturnType<typeof harness>>) {
  await t.send(`first ${LONG}`);
  await t.send(`second ${LONG}`);
}

/** transcript 中指定角色的訊息 entry，用來獨立算出預期的切點。 */
const entriesOf = (t: Awaited<ReturnType<typeof harness>>, role: 'user' | 'assistant') =>
  t.sessionManager.getEntries().flatMap((entry) => (entry.type === 'message' && entry.message.role === role ? [entry] : []));
const firstToolCallEntry = (t: Awaited<ReturnType<typeof harness>>) => entriesOf(t, 'assistant').find((entry) => bodyText(entry.message).includes('"toolCall"'))!;
const expectBodyContains = (context: TranscriptContext, parts: string[]) => {
  const body = bodyText(context.messages);
  for (const part of parts) expect(body, part).toContain(part);
};

describe('HostCompaction：session.compact 路徑', () => {
  it('經 gate 以 compaction 送出、帶保留指令、maxRetries 0；寫入帶新 hostCompactionID 並上報 ended', async () => {
    const t = await harness({ reply: replies() });
    await twoTurns(t);
    await t.session.compact();
    const [entry] = t.compactions();
    expect(entry).toMatchObject({ summary: expect.stringContaining('SUMMARY'), fromHook: true });
    const details = entry!.details as { hostCompactionID: string };
    expect(t.gate.ledger.compactions).toEqual([expect.objectContaining({ compactionID: details.hostCompactionID, status: 'completed' })]);
    expect(requestKinds(t.gate)).toEqual(['primary', 'primary', ...summaryCalls(t.script.calls).map(() => 'compaction')]);
    for (const call of summaryCalls(t.script.calls)) {
      expect(call.options.maxRetries).toBe(0);
      expect(bodyText(call.context.messages)).toContain('Keep the synthetic retention rules.');
    }
    expect(t.fake.state.prepared).toEqual(['ses_host']);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'ended' } }]);
    const compactionCalls = t.fake.state.calls.filter((call) => call.facts.requestKind === 'compaction');
    expect(compactionCalls).toHaveLength(1);
    // 切點落在回合起點時照舊：一個摘要請求，保留段從第二則使用者訊息開始。
    expect(summaryCalls(t.script.calls)).toHaveLength(1);
    expect(entry!.firstKeptEntryId).toBe(entriesOf(t, 'user').at(-1)!.id);
    // 每個壓縮請求在結束時收掉自己的准入。
    expect(t.fake.state.ended).toEqual(t.fake.state.calls.map((_call, index) => index + 1));
  });

  it('切在回合中途時只送一個涵蓋歷史與回合前段的摘要請求，不改動 Pi 的 preparation', async () => {
    const seen: Array<[split: boolean, history: number, prefix: number]> = [];
    // 排在宿主壓縮之後，拿到的是同一個事件物件。
    const observe: ExtensionFactory = (pi) => {
      pi.on('session_before_compact', ({ preparation }) => {
        seen.push([preparation.isSplitTurn, preparation.messagesToSummarize.length, preparation.turnPrefixMessages.length]);
      });
    };
    const t = await harness({ keepRecentTokens: 1, later: [observe],
      reply: replies([fileReply('read', 'history.txt'), textReply('first answer'), fileReply('write', 'written.txt'), fileReply('edit', 'edited.txt')]) });
    await twoTurns(t);
    const kept = entriesOf(t, 'assistant').at(-1)!.id;
    await t.session.compact('custom focus');
    expect(seen).toEqual([[true, 4, 5]]);
    const summaries = summaryCalls(t.script.calls);
    expect(summaries).toHaveLength(1);
    expectBodyContains(summaries[0]!.context, ['first synthetic filler', 'first answer', 'second synthetic filler', 'Keep the synthetic retention rules.', 'custom focus']);
    const summaryBody = bodyText(summaries[0]!.context.messages);
    expect(summaryBody.indexOf('first answer')).toBeLessThan(summaryBody.indexOf('second synthetic filler'));
    expect(summaryBody).not.toContain('<previous-summary>');
    expect(t.gate.ledger.requests.filter((record) => record.requestKind === 'compaction')).toHaveLength(1);
    const [entry] = t.compactions();
    expect(entry).toMatchObject({ firstKeptEntryId: kept, summary: expect.stringContaining('SUMMARY'),
      details: { readFiles: ['history.txt'], modifiedFiles: ['edited.txt', 'written.txt'] } });
    expect(entry!.summary).not.toContain(SPLIT_TURN);
  });

  it.each<[string, (state: ReturnType<typeof fakePort>['state']) => void, string]>([
    ['context.prepare 失敗', (state) => state.prepareErrors.push(new Error('control down')), 'context_prepare_failed'],
    ['准入被拒', (state) => state.admissionErrors.push(new Error('quota exhausted')), 'gate_refused'],
  ])('%s：取消、不落回預設摘要、設 pendingFailure 擋下後續請求', async (_label, fail, errorName) => {
    const t = await harness({ reply: replies() });
    await twoTurns(t);
    fail(t.fake.state);
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(t.compactions()).toEqual([]);
    expect(summaryCalls(t.script.calls)).toEqual([]);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName } }]);
    expect(t.fake.state.pending).toBe('compaction');
    expect(t.gate.ledger.compactions[0]!.status).toBe('failed');
    const before = t.script.calls.length;
    await t.send('third');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    expect(t.script.calls).toHaveLength(before);

    // 下一則訊息受理前清除並先壓縮；成功寫入新的 compactionID，訊息照常處理。
    await t.compaction.prepareForDelivery(t.session);
    expect(t.fake.state.pending).toBeUndefined();
    expect(t.compactions()).toHaveLength(1);
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['failed', 'completed']);
    expect(new Set(t.gate.ledger.compactions.map((item) => item.compactionID)).size).toBe(2);
    await t.send('fourth');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop' });
  });

  it('摘要遇上游錯誤：上報帶狀態碼，錯誤不落回預設摘要', async () => {
    const mock = await startMock();
    const t = await harness({ origin: mock.origin });
    await twoTurns(t);
    mock.queue.push({ kind: 'status', status: 503 });
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'summarization_failed', statusCode: 503 } }]);
    expect(t.compactions()).toEqual([]);
    expect(mock.requests).toHaveLength(3);
  });

  it('摘要失敗後重試壓縮再失敗：拒絕該訊息', async () => {
    const t = await harness({ reply: replies([], () => ({ stopReason: 'error', errorMessage: 'synthetic failure' })) });
    await twoTurns(t);
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(t.fake.state.reports.at(-1)!.report).toMatchObject({ status: 'failed', errorName: 'summarization_failed' });
    await expect(t.compaction.prepareForDelivery(t.session)).rejects.toThrow('compaction_failed');
    expect(t.fake.state.pending).toBe('compaction');
    expect(t.compactions()).toEqual([]);
  });

  const failedReport = (extra: object = {}) =>
    [{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'summarization_failed', ...extra } }];

  it.each<[string, Reply]>([
    ['空內容', { content: [] }],
    ['只有 thinking', { content: [{ type: 'thinking', thinking: 'reasoning only' }] }],
    ['只有空白', textReply(' \n\t ')],
    ['以 length 截斷', { content: [{ type: 'text', text: 'cut' }], stopReason: 'length' }],
  ])('摘要回應%s：取消、不寫摘要、走失敗路徑，花費仍入帳', async (_label, reply) => {
    const t = await harness({ reply: replies([], () => reply) });
    await twoTurns(t);
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(t.compactions()).toEqual([]);
    expect(t.fake.state.reports).toEqual(failedReport());
    expect(t.fake.state.pending).toBe('compaction');
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['failed']);
    const { compactions } = normalizeSessionMessages({ sessionID: 'ses_host', sessionManager: t.sessionManager, identity: t.identity, ledger: t.gate.ledger });
    expect(compactions).toEqual([expect.objectContaining({ status: 'failed', tokens: expect.anything() })]);
  });

  it.each<[string, Reply]>([
    ['空白', textReply(' ')],
    ['空內容', { content: [] }],
    ['只有 thinking', { content: [{ type: 'thinking', thinking: 'reasoning only' }] }],
  ])('split turn 的唯一摘要回應%s：整次壓縮失敗，檔案清單不能充當摘要', async (_label, reply) => {
    const t = await harness({ reply: replies([fileReply('read', 'history.txt'), textReply('first answer'), toolReply(100)], () => reply), keepRecentTokens: 1 });
    await twoTurns(t);
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(summaryCalls(t.script.calls)).toHaveLength(1);
    expect(t.compactions()).toEqual([]);
    expect(t.fake.state.reports).toEqual(failedReport());
    expect(t.fake.state.pending).toBe('compaction');
  });

  it('摘要請求遇 307：不跟隨、上報帶狀態碼、不寫摘要', async () => {
    const mock = await startMock();
    const elsewhere = await startMock();
    const t = await harness({ origin: mock.origin });
    await twoTurns(t);
    mock.queue.push({ kind: 'redirect', to: elsewhere.origin });
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect([mock.requests.length, elsewhere.requests.length]).toEqual([3, 0]);
    expect(t.fake.state.reports).toEqual(failedReport({ statusCode: 307 }));
    expect(t.compactions()).toEqual([]);
  });

  it('壓縮失敗不覆寫更早的前置失敗來源', async () => {
    const t = await harness({ reply: replies() });
    await twoTurns(t);
    t.fake.state.pending = 'anchor';
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect([t.fake.state.pending, t.fake.state.failures]).toEqual(['anchor', []]);
    expect(t.fake.state.reports.map((item) => item.report)).toEqual([{ status: 'failed', errorName: 'gate_pending_failure' }]);
  });

  it('閒置送訊前已達門檻：先壓縮再送出，下一個請求看得到摘要', async () => {
    const usage = { ...zeroUsage(), input: 9_500, output: 10, totalTokens: 9_510 };
    const t = await harness({ reply: replies([textReply('first answer'), { usage }]), contextWindow: 10_000 });
    await twoTurns(t);
    expect(t.compactions()).toEqual([]);
    await t.compaction.prepareForDelivery(t.session);
    expect(t.compactions()).toHaveLength(1);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'ended' } }]);
    expect(t.fake.state.pending).toBeUndefined();
    await t.send('third');
    expect(bodyText(primaryCalls(t.script.calls).at(-1)!.context.messages)).toContain('SUMMARY');
  });

  it('session.compact() 在 hook 之前就失敗：仍登記壓縮失敗', async () => {
    const fake = fakePort();
    const { gate } = await gateFor(managedProviders('http://127.0.0.1:9'), fake.port);
    const compaction = new HostCompaction({ sessionID: 'ses_gate', gate, port: fake.port, settings: { reserveTokens: 1_000, keepRecentTokens: 10 } });
    fake.state.pending = 'compaction';
    await expect(compaction.prepareForDelivery({ isIdle: true, getContextUsage: () => undefined,
      compact: async () => { throw new Error('No model selected'); } })).rejects.toThrow('compaction_failed');
    expect(fake.state.pending).toBe('compaction');
  });

  it('閒置送訊前：沒有失敗且未達門檻不壓縮；清掉其他來源的前置失敗', async () => {
    const t = await harness({ reply: replies() });
    await twoTurns(t);
    t.fake.state.pending = 'chat_message';
    await t.compaction.prepareForDelivery(t.session);
    expect(t.fake.state.pending).toBeUndefined();
    expect(t.fake.state.prepared).toEqual([]);
  });

  it('沒有可壓縮內容不算失敗', async () => {
    const t = await harness({ reply: replies(), keepRecentTokens: 100_000 });
    t.fake.state.pending = 'compaction';
    await t.compaction.prepareForDelivery(t.session);
    expect(t.fake.state.pending).toBeUndefined();
    expect(t.fake.state.reports).toEqual([]);
  });

  const hangingSummary = async (t: Awaited<ReturnType<typeof harness>>) => {
    await vi.waitFor(() => { expect(t.gate.ledger.requests.at(-1)?.requestKind).toBe('compaction'); });
  };

  it('abort() 中止進行中的摘要：取消、回報 aborted、不算前置失敗', async () => {
    const t = await harness({ reply: replies(), hangSummaries: true });
    await twoTurns(t);
    const compacting = t.session.compact();
    const settled = expect(compacting).rejects.toThrow('Compaction cancelled');
    await hangingSummary(t);
    t.compaction.abort();
    await settled;
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'compaction_aborted' } }]);
    expect(t.fake.state.pending).toBeUndefined();
    expect(t.compactions()).toEqual([]);
  });

  it.each<[string, (t: Awaited<ReturnType<typeof harness>>) => Promise<void> | void]>([
    ['HostCompaction.abort()', (t) => t.compaction.abort()],
    ['session.abort()', (t) => t.session.abort()],
  ])('閒置送訊前的壓縮被 %s 中止：不送出，也不留下 pendingFailure', async (_label, abort) => {
    const t = await harness({ reply: replies(), hangSummaries: true });
    await twoTurns(t);
    t.fake.state.pending = 'compaction';
    const rejected = expect(t.compaction.prepareForDelivery(t.session)).rejects.toThrow('compaction_failed');
    await hangingSummary(t);
    await abort(t);
    await rejected;
    expect([t.fake.state.pending, t.fake.state.failures]).toEqual([undefined, []]);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'compaction_aborted' } }]);
    expect(t.compactions()).toEqual([]);
  });

  it('overflow 恢復在 agent run 之外，只能靠 abort() 中止：不寫摘要、不續跑', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), OVERFLOW]), hangSummaries: true });
    const run = twoTurns(t);
    await hangingSummary(t);
    t.compaction.abort();
    await run;
    expect(t.compactions()).toEqual([]);
    expect(t.script.calls).toHaveLength(2);
    expect(t.fake.state.reports.at(-1)!.report).toMatchObject({ errorName: 'compaction_aborted' });
  });

  it('兩個 session 併行壓縮：請求、准入與上報都歸自己', async () => {
    const [one, two] = await Promise.all(['ses_one', 'ses_two'].map((sessionID) => harness({ sessionID, reply: replies() })));
    await twoTurns(one!);
    await twoTurns(two!);
    await Promise.all([one!.session.compact(), two!.session.compact()]);
    for (const [t, sessionID] of [[one!, 'ses_one'], [two!, 'ses_two']] as const) {
      expect(t.fake.state.calls.every((call) => call.sessionID === sessionID)).toBe(true);
      expect(t.fake.state.reports).toEqual([{ sessionID, report: { status: 'ended' } }]);
      const ids = t.gate.ledger.requests.flatMap((record) => (record.requestKind === 'compaction' ? [record.compactionID] : []));
      expect(new Set(ids)).toEqual(new Set([(t.compactions()[0]!.details as { hostCompactionID: string }).hostCompactionID]));
    }
  });
});

describe('HostCompaction：邊界路徑', () => {
  it('長回合中途達門檻：以邊界草稿寫入摘要，下一步請求看得到，回合照常完成', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500), textReply('final')]), contextWindow: 10_000 });
    await twoTurns(t);
    expect(t.compactions()).toHaveLength(1);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'final' }] });
    expect(bodyText(primaryCalls(t.script.calls).at(-1)!.context.messages)).toContain('SUMMARY');
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['completed']);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'ended' } }]);
  });

  it('邊界草稿沒寫入 transcript：下一步請求前發現，回報並擋下', async () => {
    const dropDrafts: ExtensionFactory = (pi) => { pi.on('turn_end', (event) => (event.entries.length ? { entries: [] } : undefined)); };
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500)]), contextWindow: 10_000, later: [dropDrafts] });
    await twoTurns(t);
    expect(t.compactions()).toEqual([]);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'compaction_not_written' } }]);
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['failed']);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
  });

  it('摘要做好後、寫入前被取消：回報中止，不算前置失敗', async () => {
    const cancelAfterSummary: ExtensionFactory = (pi) => { pi.on('session_before_compact', () => ({ cancel: true })); };
    const t = await harness({ reply: replies(), later: [cancelAfterSummary] });
    await twoTurns(t);
    await expect(t.session.compact()).rejects.toThrow('Compaction cancelled');
    expect(summaryCalls(t.script.calls).length).toBeGreaterThan(0);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'compaction_aborted' } }]);
    expect(t.fake.state.pending).toBeUndefined();
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['failed']);
  });

  it('中途壓縮失敗：不寫摘要，下一步請求被 pendingFailure 擋下，本次執行以失敗收束', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500)]), contextWindow: 10_000 });
    t.fake.state.prepareErrors.push(new Error('control down'));
    await twoTurns(t);
    expect(t.compactions()).toEqual([]);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    expect(primaryCalls(t.script.calls)).toHaveLength(2);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'context_prepare_failed' } }]);
  });

  it('中途壓縮的摘要空白：不寫摘要，下一步請求被 pendingFailure 擋下', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500)], () => ({ content: [] })), contextWindow: 10_000 });
    await twoTurns(t);
    expect(t.compactions()).toEqual([]);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'summarization_failed' } }]);
  });

  it('context overflow：移除失敗回應、寫入宿主摘要並續跑', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), OVERFLOW, textReply('recovered')]) });
    await twoTurns(t);
    expect(t.compactions()).toHaveLength(1);
    expect(t.lastAssistant()).toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
    const failed = t.sessionManager.getEntries().find((entry) =>
      entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'error');
    expect(t.sessionManager.getEntries()).toContainEqual(expect.objectContaining({ type: 'context_edit', targetId: failed!.id, replacement: null }));
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'ended' } }]);
  });

  it('同一段最多恢復一次', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), OVERFLOW, OVERFLOW]) });
    await twoTurns(t);
    expect(t.compactions()).toHaveLength(1);
    expect(primaryCalls(t.script.calls)).toHaveLength(3);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error' });
  });

  it('長回合中途切在工具呼叫回合內：一個摘要請求涵蓋歷史與回合前段，回合照常完成', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500), textReply('final')]), contextWindow: 10_000, keepRecentTokens: 1 });
    await twoTurns(t);
    const summaries = summaryCalls(t.script.calls);
    expect(summaries).toHaveLength(1);
    expectBodyContains(summaries[0]!.context, ['first synthetic filler', 'first answer', 'second synthetic filler']);
    expect(requestKinds(t.gate)).toEqual(['primary', 'primary', 'compaction', 'primary']);
    const [entry] = t.compactions();
    expect(entry!.firstKeptEntryId).toBe(firstToolCallEntry(t).id); // 切點在回合中途。
    expect(entry!.summary).not.toContain(SPLIT_TURN);
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['completed']);
    expect(bodyText(primaryCalls(t.script.calls).at(-1)!.context.messages)).toContain('SUMMARY');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'final' }] });
  });

  it('context overflow 發生在多步回合中途：恢復壓縮只送一個摘要請求，移除失敗回應並續跑', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(100), OVERFLOW, textReply('recovered')]), keepRecentTokens: 1 });
    await twoTurns(t);
    const summaries = summaryCalls(t.script.calls);
    expect(summaries).toHaveLength(1);
    expectBodyContains(summaries[0]!.context, ['first synthetic filler', 'first answer', 'second synthetic filler']);
    expect(t.gate.ledger.requests.filter((record) => record.requestKind === 'compaction')).toHaveLength(1);
    const [entry] = t.compactions();
    expect(entry!.firstKeptEntryId).toBe(firstToolCallEntry(t).id);
    expect(entry!.summary).not.toContain(SPLIT_TURN);
    const failed = entriesOf(t, 'assistant').find((item) => bodyText(item.message).includes('prompt is too long'))!;
    expect(t.sessionManager.getEntries()).toContainEqual(expect.objectContaining({ type: 'context_edit', targetId: failed.id, replacement: null }));
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'recovered' }] });
  });

  it('同一長回合第二次壓縮切進該回合：帶前次摘要的單一請求，不再原字複製前次摘要', async () => {
    let summaries = 0;
    const secondStep: Reply = { ...toolReply(9_500), content: [{ type: 'toolCall', id: 'call_2', name: 'probe', arguments: { q: 'y' } }] };
    // keepRecentTokens 8：第一次切在回合起點（含整個回合），第二次才切進同一回合。
    const t = await harness({ contextWindow: 10_000, keepRecentTokens: 8,
      reply: replies([textReply('first answer'), toolReply(9_500), secondStep, textReply('final')], () => textReply(`SUMMARY ${++summaries}`)) });
    await twoTurns(t);
    const calls = summaryCalls(t.script.calls);
    expect(calls).toHaveLength(2);
    expectBodyContains(calls[1]!.context, ['<previous-summary>', 'SUMMARY 1', 'second synthetic filler']);
    const [first, last] = t.compactions();
    expect(first!.firstKeptEntryId).toBe(entriesOf(t, 'user').at(-1)!.id);
    expect(last!.firstKeptEntryId).toBe(firstToolCallEntry(t).id);
    expect(last!.summary).toContain('SUMMARY 2');
    expect(last!.summary).not.toContain(SPLIT_TURN);
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['completed', 'completed']);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'final' }] });
  });

  it('length 截斷且帶工具呼叫的回合達門檻：摘要更早歷史，下一步請求保有截斷呼叫與錯誤結果、拿回完整輸出額度', async () => {
    const t = await harness({ contextWindow: 10_000, reply: replies(
      [textReply('first answer'), truncatedToolReply(9_500, 100), textReply('after-length-compaction')],
      () => { passCurrentMillisecond(); return textReply('SUMMARY'); }) });
    await twoTurns(t);
    expect(requestKinds(t.gate)).toEqual(['primary', 'primary', 'compaction', 'primary']);
    const summaries = summaryCalls(t.script.calls);
    expect(summaries).toHaveLength(1);
    expectBodyContains(summaries[0]!.context, ['first synthetic filler', 'first answer', 'second synthetic filler']);
    expect(bodyText(summaries[0]!.context.messages)).not.toContain('was not executed');
    expect(t.compactions()).toHaveLength(1);
    // 切點不拆開截斷呼叫與它的錯誤結果。
    expect(t.compactions()[0]!.firstKeptEntryId).toBe(firstToolCallEntry(t).id);
    const next = primaryCalls(t.script.calls).at(-1)!;
    expectBodyContains(next.context, ['SUMMARY', 'was not executed']);
    expect(next.context.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', content: [expect.objectContaining({ type: 'toolCall', id: 'call_1', name: 'probe' })] }),
      expect.objectContaining({ role: 'toolResult', toolCallId: 'call_1', isError: true }),
    ]));
    // 沒壓縮時引擎會把這次請求的輸出上限夾到 1。
    expect(t.fake.state.calls.at(-1)!.facts).toMatchObject({ requestKind: 'primary', engineMaxTokens: 4_000 });
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'after-length-compaction' }] });
    expect(t.gate.ledger.compactions.map((item) => item.status)).toEqual(['completed']);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'ended' } }]);
  });

  it('length 截斷且帶工具呼叫的回合未達門檻：不壓縮，下一步請求收到錯誤結果後照常完成', async () => {
    const t = await harness({ contextWindow: 10_000, reply: replies(
      [textReply('first answer'), truncatedToolReply(100, 20), textReply('continued-without-compaction')]) });
    await twoTurns(t);
    expect(requestKinds(t.gate)).toEqual(['primary', 'primary', 'primary']);
    expect(summaryCalls(t.script.calls)).toEqual([]);
    expect(t.compactions()).toEqual([]);
    expect(t.fake.state.reports).toEqual([]);
    expect(bodyText(primaryCalls(t.script.calls).at(-1)!.context.messages)).toContain('was not executed');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'continued-without-compaction' }] });
  });

  it('length 截斷且帶工具呼叫的回合壓縮準備失敗：不寫摘要，下一步請求被 pendingFailure 擋下', async () => {
    const t = await harness({ contextWindow: 10_000, reply: replies([textReply('first answer'), truncatedToolReply(9_500, 100)]) });
    t.fake.state.prepareErrors.push(new Error('control down'));
    await twoTurns(t);
    expect(t.compactions()).toEqual([]);
    expect(summaryCalls(t.script.calls)).toEqual([]);
    expect(t.fake.state.pending).toBe('compaction');
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'error', errorMessage: 'gate_pending_failure' });
    expect(primaryCalls(t.script.calls)).toHaveLength(2);
    expect(t.fake.state.reports).toEqual([{ sessionID: 'ses_host', report: { status: 'failed', errorName: 'context_prepare_failed' } }]);
  });
});

describe('HostCompaction：摘要固定關閉思考', () => {
  /** Pi 的 compact() 只有 thinkingLevel 非 off 時才把 reasoning 帶進摘要請求，所以 undefined 代表收到 off。 */
  const expectSummaryOff = (t: Awaited<ReturnType<typeof harness>>) => {
    expect(t.session.thinkingLevel).toBe('high');
    const primaries = primaryCalls(t.script.calls);
    expect(primaries.length).toBeGreaterThan(0);
    for (const call of primaries) expect(call.options.reasoning).toBe('high');
    const summaries = summaryCalls(t.script.calls);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.options.reasoning).toBeUndefined();
    expect(summaries[0]!.options.maxTokens).toBe(4_000);
    expect(summaries[0]!.options.maxRetries).toBe(0);
    expect(bodyText(summaries[0]!.context.messages)).toContain('Keep the synthetic retention rules.');
  };

  it('session_before_compact：session #high 時摘要仍以 off 送出，單一摘要與 4,000-token 模型上限不變', async () => {
    const t = await harness({ reply: replies() });
    t.session.setThinkingLevel('high');
    await twoTurns(t);
    await t.session.compact();
    expect(t.compactions()).toHaveLength(1);
    expectSummaryOff(t);
  });

  it('turn_end：session #high 時長回合中途壓縮仍以 off 送出，單一摘要與 4,000-token 模型上限不變', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), toolReply(9_500), textReply('final')]), contextWindow: 10_000 });
    t.session.setThinkingLevel('high');
    await twoTurns(t);
    expect(t.compactions()).toHaveLength(1);
    expect(t.lastAssistant()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'final' }] });
    expectSummaryOff(t);
  });

  it('agent_before_settle：session #high 時 overflow 恢復壓縮仍以 off 送出，單一摘要與 4,000-token 模型上限不變', async () => {
    const t = await harness({ reply: replies([textReply('first answer'), OVERFLOW, textReply('recovered')]) });
    t.session.setThinkingLevel('high');
    await twoTurns(t);
    expect(t.compactions()).toHaveLength(1);
    expect(t.lastAssistant()).toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
    expectSummaryOff(t);
  });
});
