import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessageEventStream, getSupportedThinkingLevels, isContextOverflow, isRetryableAssistantError,
  type Api, type AssistantMessage, type Model, type ToolResultMessage, type Usage, type UserMessage,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionFactory, type ProviderConfig,
} from '@earendil-works/pi-coding-agent';
import { ThinkingTokenBudgetFieldSchema } from '@earendil-works/pi-ai/providers/compat-schema';
import { Type } from 'typebox';
import {
  applyModelReliability, createMessageID, formatModelRef, isModelAllowedByConfig, loadPiConfig, lookupDeclaredModel,
  managedModelRuntimeOptions, normalizeSessionMessages, normalizeUsage, parseModelRef, segmentOutcome, SessionIdentityMap,
  SYNTHETIC_CUSTOM_TYPE, THINKING_LEVELS, translatePiConfig,
  type GateHookPort, type GateRefusalCode, type GateRequestLedger, type GateRequestRecord, type HostCompactionPort, type ModelCallFacts, type NormalizedMessage,
} from '@ctf/pi-bridge';
import { classifyChildResult, type ChildSource } from '../../apps/launcher/src/child-result.js';
import { classifyRootResult } from '../../apps/launcher/src/root-result.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-2：Pi 設定准入、身分對照表與訊息正規化。只用腳本化 provider 與合成值，不連網路、不呼叫模型。

const temp = useTempCleanup();
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const ENV = { MAIN_KEY: 'synthetic-main-value', HEADER_KEY: 'synthetic-header-value', GATEWAY_URL: 'https://gateway.example.test/v1' };

const baseDocument = () => ({
  model: 'alpha/alpha-mini',
  providers: {
    alpha: {
      api: 'openai-completions', baseUrl: '${GATEWAY_URL}', apiKey: '$MAIN_KEY',
      headers: { 'X-Team': '{env:HEADER_KEY}' },
      models: { 'alpha-mini': { reasoning: true, contextWindow: 64_000, maxTokens: 4_000, headers: { 'X-Model': '${MAIN_KEY}' } } },
    },
  },
});

/** 回傳 `document` 的複本，`path`（以 `.` 分段）設為 `value`。 */
function withPath(document: object, path: string, value: unknown): object {
  const copy = structuredClone(document) as Record<string, unknown>;
  const keys = path.split('.');
  let node = copy;
  for (const key of keys.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>;
  node[keys.at(-1)!] = value;
  return copy;
}

const MODEL = 'providers.alpha.models.alpha-mini';

function errorOf(run: () => unknown): string {
  try { run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return '';
}

describe('pi-config：憑證引用與宿主專屬變數', () => {
  it('整值引用轉成 CTF_PI_KEY_n，來源映射另列，輸出不含明文', () => {
    const loaded = translatePiConfig(baseDocument(), ENV);
    const alpha = loaded.providers.alpha!;
    expect(alpha.registration).toMatchObject({ apiKey: '$CTF_PI_KEY_0', api: 'openai-completions', baseUrl: ENV.GATEWAY_URL,
      headers: { 'X-Team': '$CTF_PI_KEY_1' } });
    // 同一來源變數沿用同一個專屬名；欄位名明寫在 compat。
    expect(alpha.registration.models).toEqual([expect.objectContaining({ id: 'alpha-mini', headers: { 'X-Model': '$CTF_PI_KEY_0' },
      compat: { maxTokensField: 'max_tokens' }, contextWindow: 64_000, maxTokens: 4_000, reasoning: true, input: ['text'] })]);
    expect(loaded.keySources).toEqual({ CTF_PI_KEY_0: 'MAIN_KEY', CTF_PI_KEY_1: 'HEADER_KEY' });
    expect(loaded.environment).toEqual({ CTF_PI_KEY_0: ENV.MAIN_KEY, CTF_PI_KEY_1: ENV.HEADER_KEY });
    expect([...loaded.secrets].sort()).toEqual(Object.values(ENV).sort());
    const visible = JSON.stringify([loaded.config, loaded.providers, loaded.keySources]);
    for (const secret of [ENV.MAIN_KEY, ENV.HEADER_KEY]) expect(visible).not.toContain(secret);
  });

  it.each<[string, string, unknown]>([
    ['明文 apiKey', 'providers.alpha.apiKey', 'synthetic-plaintext'],
    ['指令值', 'providers.alpha.apiKey', '!printf synthetic-plaintext'],
    ['檔案替換', 'providers.alpha.apiKey', '{file:./synthetic-plaintext}'],
    ['前綴拼接', 'providers.alpha.apiKey', 'Bearer $MAIN_KEY'],
    ['後綴拼接', 'providers.alpha.apiKey', '$MAIN_KEY-suffix'],
    ['兩個引用相接', 'providers.alpha.apiKey', '$MAIN_KEY$HEADER_KEY'],
    ['錢字跳脫', 'providers.alpha.apiKey', '$$MAIN_KEY'],
    ['驚嘆號跳脫', 'providers.alpha.apiKey', '$!MAIN_KEY'],
    ['引用宿主專屬名', 'providers.alpha.apiKey', '$CTF_PI_KEY_0'],
    ['provider 標頭明文', 'providers.alpha.headers.X-Team', 'synthetic-plaintext'],
    ['provider 標頭 Bearer 拼接', 'providers.alpha.headers.Authorization', 'Bearer ${MAIN_KEY}'],
    ['model 標頭明文', `${MODEL}.headers.X-Model`, 'synthetic-plaintext'],
    ['model 標頭指令', `${MODEL}.headers.X-Model`, '!synthetic'],
    ['compat 內的憑證欄位', `${MODEL}.compat`, { chatTemplateKwargs: { api_token: 'synthetic-plaintext' } }],
    ['samplingParams 內的憑證欄位', `${MODEL}.samplingParams`, { access_token: 'synthetic-plaintext' }],
    ['非引用欄位的 {env:}', 'providers.alpha.name', '{env:MAIN_KEY}'],
    ['任意欄位的檔案替換', 'providers.alpha.name', 'x {file:./synthetic}'],
    ['角色設定中的指令值', 'agents', { solver: { samplingParams: { stop: '!synthetic' } } }],
    ['baseUrl 帶帳密', 'providers.alpha.baseUrl', 'https://user:synthetic-plaintext@gateway.example.test/v1'],
    ['baseUrl 帶 query', 'providers.alpha.baseUrl', 'https://gateway.example.test/v1?k=synthetic-plaintext'],
    ['baseUrl 非 http', 'providers.alpha.baseUrl', 'ftp://gateway.example.test/v1'],
    ['baseUrl 部分模板', 'providers.alpha.baseUrl', 'https://gateway.example.test/${MAIN_KEY}'],
    ['baseUrl 引用宿主專屬名', 'providers.alpha.baseUrl', '${CTF_PI_URL}'],
    ['baseUrl 相對路徑', 'providers.alpha.baseUrl', 'gateway.example.test/v1'],
    ['未知頂層鍵', 'plugin', []],
    ['未知 provider 鍵', 'providers.alpha.options', {}],
    ['未知 model 鍵', `${MODEL}.variants`, []],
    ['不受管的 api', 'providers.alpha.api', 'google-generative-ai'],
    ['同一 provider 混用 api', `${MODEL}.api`, 'openai-responses'],
    ['compat 路由欄位', `${MODEL}.compat`, { openRouterRouting: { only: ['x'] } }],
    ['compat 覆寫上限欄位', `${MODEL}.compat`, { maxTokensField: 'max_completion_tokens' }],
    ['completions 用 responses 欄位', `${MODEL}.maxTokensField`, 'max_output_tokens'],
    ['samplingParams max_tokens', `${MODEL}.samplingParams`, { max_tokens: 9 }],
    ['samplingParams max_completion_tokens', `${MODEL}.samplingParams`, { max_completion_tokens: 9 }],
    ['samplingParams max_output_tokens', `${MODEL}.samplingParams`, { max_output_tokens: 9 }],
    ['分層 samplingParams 上限', `${MODEL}.samplingParamsByThinkingLevel`, { high: { max_tokens: 9 } }],
    ['samplingParams 覆寫請求主體', `${MODEL}.samplingParams`, { messages: [] }],
    ['enabled_providers 萬用字元', 'enabled_providers', ['*']],
  ])('拒絕：%s', (_label, path, value) => {
    const message = errorOf(() => translatePiConfig(withPath(baseDocument(), path, value), ENV));
    expect(message).toMatch(/^blocked_configuration: /);
    expect(message).not.toContain('synthetic-');
  });

  it('來源變數缺失或空白在設定期拒絕（未准入的 provider 也一樣）', () => {
    const missing = (field: string) => `blocked_external_input: ${field} references a missing or empty variable`;
    expect(errorOf(() => translatePiConfig(baseDocument(), { ...ENV, MAIN_KEY: undefined }))).toBe(missing(`${MODEL}.headers.X-Model`));
    expect(errorOf(() => translatePiConfig(baseDocument(), { ...ENV, HEADER_KEY: '  ' }))).toBe(missing('providers.alpha.headers.X-Team'));
    const denied = withPath(withPath(baseDocument(), 'disabled_providers', ['beta']), 'providers.beta',
      { api: 'anthropic-messages', baseUrl: 'https://beta.example.test', apiKey: '$BETA_KEY', models: { 'beta-one': {} } });
    expect(errorOf(() => translatePiConfig(denied, ENV))).toBe(missing('providers.beta.apiKey'));
    // 誤把字面密碼寫成 `$…` 時，錯誤不能回顯其中任何一段。
    expect(errorOf(() => translatePiConfig(withPath(baseDocument(), 'providers.alpha.apiKey', '$ecret123'), ENV))).toBe(missing('providers.alpha.apiKey'));
  });

  it.each<[string, string, unknown]>([
    ['samplingParams 的 headers', `${MODEL}.samplingParams`, { headers: { Authorization: 'synthetic-plaintext' } }],
    ['samplingParams 巢狀的 headers', `${MODEL}.samplingParams`, { extra: { headers: { 'x-api-key': 'synthetic-plaintext' } } }],
    ['分層 samplingParams 的 headers', `${MODEL}.samplingParamsByThinkingLevel`, { high: { headers: { Authorization: 'synthetic-plaintext' } } }],
    ['compat.chatTemplateKwargs 的 headers', `${MODEL}.compat`, { chatTemplateKwargs: { headers: { Authorization: 'synthetic-plaintext' } } }],
    ['agents 的 headers', 'agents', { solver: { headers: { Authorization: 'synthetic-plaintext' } } }],
    ['agents samplingParams 的 headers', 'agents', { solver: { samplingParams: { headers: { Authorization: 'synthetic-plaintext' } } } }],
  ])('其他位置的 headers 容器照常掃描憑證鍵：%s', (_label, path, value) => {
    const message = errorOf(() => translatePiConfig(withPath(baseDocument(), path, value), ENV));
    expect(message).toMatch(/^blocked_configuration: .*credentials must be a whole env reference/);
    expect(message).not.toContain('synthetic-');
  });

  it('provider 與 model 兩層的 headers 仍可用憑證標頭名加整值引用', () => {
    const document = withPath(withPath(baseDocument(), 'providers.alpha.headers.Authorization', '$MAIN_KEY'), `${MODEL}.headers.x-api-key`, '${HEADER_KEY}');
    const registration = translatePiConfig(document, ENV).providers.alpha!.registration;
    expect(registration.headers).toMatchObject({ Authorization: expect.stringMatching(/^\$CTF_PI_KEY_\d+$/) });
    expect(registration.models![0]!.headers).toMatchObject({ 'x-api-key': expect.stringMatching(/^\$CTF_PI_KEY_\d+$/) });
  });

  it.each(['synthetic\r\nX-Injected: 1', 'synthetic\nvalue', 'synthetic\rvalue', 'synthetic\u0000value', 'synthetic\u0001', 'synthetic\u007f', 'synthetic\u0085', 'synthetic\u4e00'])(
    '放進標頭的值拒絕控制字元與非 Latin-1，只報欄位名：%j', (bad) => {
      const rejected = (field: string) => `blocked_external_input: ${field} resolves to a value that is not allowed in an HTTP header`;
      expect(errorOf(() => translatePiConfig(baseDocument(), { ...ENV, HEADER_KEY: bad }))).toBe(rejected('providers.alpha.headers.X-Team'));
      const withoutModelHeaders = withPath(baseDocument(), `${MODEL}.headers`, undefined);
      expect(errorOf(() => translatePiConfig(withoutModelHeaders, { ...ENV, MAIN_KEY: bad }))).toBe(rejected('providers.alpha.apiKey'));
    });

  it('標頭值允許 TAB 與 Latin-1', () => {
    expect(translatePiConfig(baseDocument(), { ...ENV, HEADER_KEY: 'synthetic\tcaf\u00e9' }).environment.CTF_PI_KEY_1).toBe('synthetic\tcaf\u00e9');
  });

  it('anthropic-messages 在設定期拒絕 samplingParams（Pi 會忽略）', () => {
    const anthropic = withPath(baseDocument(), 'providers.alpha.api', 'anthropic-messages');
    for (const [path, value] of [
      [`${MODEL}.samplingParams`, { temperature: 0.1 }],
      [`${MODEL}.samplingParamsByThinkingLevel`, { high: { top_p: 0.5 } }],
      ['agents', { solver: { samplingParams: { temperature: 0.1 } } }],
    ] as const) {
      expect(errorOf(() => translatePiConfig(withPath(anthropic, path, value), ENV)), path).toMatch(/^blocked_configuration: .*anthropic-messages/);
    }
    // 角色自己指定 anthropic 模型時，即使預設模型是 OpenAI-compatible 也一樣。
    const mixed = withPath(baseDocument(), 'providers.beta', { api: 'anthropic-messages', baseUrl: 'https://beta.example.test', apiKey: '$MAIN_KEY', models: { 'beta-one': {} } });
    const agents = { solver: { model: 'beta/beta-one', samplingParams: { temperature: 0.1 } } };
    expect(errorOf(() => translatePiConfig(withPath(mixed, 'agents', agents), ENV))).toMatch(/^blocked_configuration: agents\.solver\.samplingParams.*anthropic-messages/);
  });

  it('baseUrl 由宿主解析引用並驗證，不把字面引用當網址', () => {
    const bad = errorOf(() => translatePiConfig(baseDocument(), { ...ENV, GATEWAY_URL: 'https://user:synthetic-pass@gateway.example.test' }));
    expect(bad).toMatch(/^blocked_configuration: providers\.alpha\.baseUrl/);
    expect(bad).not.toContain('synthetic-pass');
    expect(errorOf(() => translatePiConfig(baseDocument(), { ...ENV, GATEWAY_URL: '{env:OTHER}' }))).toMatch(/^blocked_configuration: /);
    const literal = translatePiConfig(withPath(baseDocument(), 'providers.alpha.baseUrl', 'http://127.0.0.1:8080/v1'), ENV);
    expect(literal.providers.alpha!.registration.baseUrl).toBe('http://127.0.0.1:8080/v1');
  });

  it('每模型單一上限欄位：completions 預設 max_tokens、可宣告 max_completion_tokens；其他 api 固定', () => {
    const declared = translatePiConfig(withPath(baseDocument(), `${MODEL}.maxTokensField`, 'max_completion_tokens'), ENV).providers.alpha!;
    expect(declared.limitFields).toEqual({ 'alpha-mini': 'max_completion_tokens' });
    expect(declared.registration.models![0]).toMatchObject({ compat: { maxTokensField: 'max_completion_tokens' } });
    for (const [api, field] of [['openai-responses', 'max_output_tokens'], ['anthropic-messages', 'max_tokens']] as const) {
      const document = withPath(baseDocument(), 'providers.alpha.api', api);
      const alpha = translatePiConfig(document, ENV).providers.alpha!;
      expect(alpha.limitFields).toEqual({ 'alpha-mini': field });
      expect(alpha.registration.models![0]).not.toHaveProperty('compat.maxTokensField');
      expect(errorOf(() => translatePiConfig(withPath(document, `${MODEL}.maxTokensField`, 'max_tokens'), ENV))).toMatch(/^blocked_configuration: /);
    }
    const noCap = withPath(withPath(baseDocument(), 'providers.alpha.api', 'openai-responses'), `${MODEL}.compat`, { supportsMaxOutputTokens: false });
    expect(errorOf(() => translatePiConfig(noCap, ENV))).toContain('supportsMaxOutputTokens');
  });

  it.each(['provider', 'models', 'route', 'providerOptions', 'n', 'background', 'previous_response_id', 'store', 'tool_choice', 'functions',
    'tools', 'messages', 'model', 'stream_options', 'max_tokens', 'logit_bias', 'user', 'extra_body', 'toString', 'constructor'])(
    'samplingParams 只放行取樣欄位：%s', (key) => {
      for (const [path, value] of [
        [`${MODEL}.samplingParams`, { [key]: 1 }],
        [`${MODEL}.samplingParamsByThinkingLevel`, { high: { [key]: 1 } }],
        ['agents', { solver: { samplingParams: { [key]: 1 } } }],
      ] as const) {
        expect(errorOf(() => translatePiConfig(withPath(baseDocument(), path, value), ENV)), path).toMatch(/^blocked_configuration: .*not an allowed sampling parameter/);
      }
    });

  it('允許清單內的取樣欄位原樣保留；值型別不符即拒絕', () => {
    const sampling = { temperature: 0.3, top_p: 0.9, top_k: 40, min_p: 0.05, presence_penalty: 0.1, frequency_penalty: -0.1, repetition_penalty: 1.1, seed: 7, stop: ['END'] };
    const loaded = translatePiConfig(withPath(withPath(baseDocument(), `${MODEL}.samplingParams`, sampling), `${MODEL}.samplingParamsByThinkingLevel`, { high: { stop: 'END' } }), ENV);
    expect(loaded.providers.alpha!.registration.models![0]).toMatchObject({ samplingParams: sampling, samplingParamsByThinkingLevel: { high: { stop: 'END' } } });
    for (const bad of [{ temperature: '0.5' }, { top_k: 1.5 }, { seed: 1.5 }, { stop: [1] }, { top_p: null }, { min_p: { value: 1 } }]) {
      expect(errorOf(() => translatePiConfig(withPath(baseDocument(), `${MODEL}.samplingParams`, bad), ENV)), JSON.stringify(bad))
        .toMatch(/^blocked_configuration: .*has an unsupported value/);
    }
  });

  it('thinkingTokenBudgetField 只接受 Pi 1.11.0 schema 列舉的值', () => {
    const allowed = (ThinkingTokenBudgetFieldSchema as unknown as { anyOf: Array<{ const?: string; enum?: string[] }> }).anyOf.map((item) => item.const ?? item.enum![0]!);
    expect(allowed.length).toBeGreaterThan(0);
    const compat = (value: string) => withPath(baseDocument(), `${MODEL}.compat`, { thinkingTokenBudgetField: value });
    for (const value of allowed) expect(translatePiConfig(compat(value), ENV).providers.alpha!.registration.models![0]).toMatchObject({ compat: { thinkingTokenBudgetField: value } });
    for (const value of ['max_completion_tokens', 'max_tokens', 'max_output_tokens', 'messages', 'provider']) {
      expect(errorOf(() => translatePiConfig(compat(value), ENV)), value).toMatch(/^blocked_configuration: .*thinkingTokenBudgetField has an unsupported value/);
    }
  });

  it.each<[string, object]>([
    ['openai-completions', { supportsStore: 'yes' }],
    ['openai-completions', { vllmPriority: '1' }],
    ['openai-completions', { thinkingFormat: 'unknown' }],
    ['openai-completions', { cacheControlFormat: 'openai' }],
    ['openai-completions', { sessionAffinityFormat: 'other' }],
    ['openai-completions', { promptCacheKeyMode: true }],
    ['openai-completions', { chatTemplateKwargs: ['x'] }],
    ['openai-completions', { chatTemplateKwargs: { a: { nested: 1 } } }],
    ['openai-completions', { chatTemplateKwargs: { a: { $var: 'messages' } } }],
    ['openai-completions', { chatTemplateArgs: { a: { $var: 'thinking.effort', extra: 1 } } }],
    ['openai-responses', { supportsStrictMode: 1 }],
    ['anthropic-messages', { sessionAffinityFormat: 'openai' }],
  ])('compat 值型別檢查：%s %j', (api, compat) => {
    const document = withPath(withPath(baseDocument(), 'providers.alpha.api', api), 'providers.alpha.compat', compat);
    expect(errorOf(() => translatePiConfig(document, ENV))).toMatch(/^blocked_configuration: providers\.alpha\.compat\..*has an unsupported value/);
  });

  it('合法的 compat 值保留', () => {
    const compat = { thinkingFormat: 'chat-template', vllmPriority: -1, supportsStore: false, sessionAffinityFormat: 'openrouter', promptCacheKeyMode: 'auto',
      cacheControlFormat: 'anthropic', chatTemplateKwargs: { enable_thinking: { $var: 'thinking.enabled', omitWhenOff: true }, level: 1, name: 'x', flag: false, none: null } };
    const loaded = translatePiConfig(withPath(baseDocument(), `${MODEL}.compat`, compat), ENV);
    expect(loaded.providers.alpha!.registration.models![0]).toMatchObject({ compat });
  });

  it('loadPiConfig 讀檔；JSON 解析錯誤不回顯原文', async () => {
    const path = join(temp.tempDir('pi-config-'), 'pi.json');
    writeFileSync(path, JSON.stringify(baseDocument()));
    await expect(loadPiConfig(path, ENV)).resolves.toMatchObject({ model: 'alpha/alpha-mini' });
    writeFileSync(path, '{"providers": {"alpha": {"apiKey": "synthetic-broken"');
    await expect(loadPiConfig(path, ENV)).rejects.toThrow(/^blocked_configuration: external Pi config is not valid JSON$/);
  });

  it('受管 ModelRuntime 不讀磁碟設定、不連網，憑證庫是空的', async () => {
    const options = managedModelRuntimeOptions();
    expect(options).toMatchObject({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    expect(await options.credentials.list()).toEqual([]);
  });
});

describe('pi-config：准入、模型引用與逾時', () => {
  const twoProviders = () => ({
    model: 'alpha/alpha-mini',
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'alpha', effect: 'allow' }],
    providers: {
      alpha: { ...baseDocument().providers.alpha, whitelist: ['alpha-mini', 'alpha-old'], blacklist: ['alpha-old'],
        models: { 'alpha-mini': { reasoning: true }, 'alpha-old': {}, 'alpha-extra': {} } },
      beta: { api: 'anthropic-messages', baseUrl: 'https://beta.example.test', apiKey: '$MAIN_KEY', models: { 'beta-one': {} } },
    },
  });

  it('effectiveAllowedModels 依政策與名單過濾；只註冊准入的 provider 與模型', () => {
    const loaded = translatePiConfig(twoProviders(), ENV);
    const allowed = loaded.effectiveAllowedModels;
    expect(isModelAllowedByConfig(allowed, 'alpha/alpha-mini')).toBe(true);
    expect(isModelAllowedByConfig(allowed, { providerID: 'alpha', modelID: 'alpha-mini' })).toBe(true);
    // 未宣告的 provider（含內建 provider）一律不准。
    for (const ref of ['alpha/alpha-old', 'alpha/alpha-extra', 'beta/beta-one', 'openai/gpt-mini', 'alpha/toString']) {
      expect(isModelAllowedByConfig(allowed, ref), ref).toBe(false);
    }
    expect(Object.keys(loaded.providers)).toEqual(['alpha']);
    expect(loaded.providers.alpha!.registration.models!.map((model) => model.id)).toEqual(['alpha-mini']);
    expect(allowed.providers.alpha).toEqual({ listed: true, allowed: ['alpha-mini'], denied: ['alpha-old', 'alpha-extra'] });
    expect(errorOf(() => translatePiConfig(withPath(baseDocument(), 'disabled_providers', ['alpha']), ENV))).toContain('not a declared and admitted model');
    expect(errorOf(() => translatePiConfig(withPath(twoProviders(), 'enabled_providers', ['beta']), ENV))).toContain('contradicts enabled_providers');
  });

  it('預設與角色模型必須已宣告且准入', () => {
    for (const model of ['beta/beta-one', 'alpha/ghost', 'alpha/alpha-old']) {
      expect(errorOf(() => translatePiConfig(withPath(twoProviders(), 'model', model), ENV)), model).toContain('not a declared and admitted model');
    }
    const agents = withPath(baseDocument(), 'agents', { solver: { model: { providerID: 'alpha', model: 'alpha-mini', variant: 'high' }, samplingParams: { temperature: 0.2 } } });
    expect(translatePiConfig(agents, ENV).agents.solver).toEqual({ model: 'alpha/alpha-mini#high', samplingParams: { temperature: 0.2 } });
    expect(errorOf(() => translatePiConfig(withPath(agents, 'agents.solver.model', 'beta/beta-one'), ENV))).toMatch(/^blocked_configuration: agents\.solver\.model/);
  });

  it('variant 是思考層級，和 Pi 支援的層級一致（不支援就拒絕，避免 Pi 靜默換層級）', () => {
    for (const [reasoning, map] of [[false, undefined], [true, undefined], [true, { low: null, xhigh: 'x' }], [true, { off: null, max: 'm' }]] as const) {
      const supported = getSupportedThinkingLevels({ reasoning, thinkingLevelMap: map } as unknown as Model<Api>);
      for (const level of THINKING_LEVELS) {
        const document = withPath(withPath(withPath(baseDocument(), `${MODEL}.reasoning`, reasoning), `${MODEL}.thinkingLevelMap`, map), 'model', `alpha/alpha-mini#${level}`);
        expect(errorOf(() => translatePiConfig(document, ENV)) === '', `${reasoning} ${JSON.stringify(map)} ${level}`).toBe(supported.includes(level));
      }
    }
  });

  it('模型引用解析與宣告查詢', () => {
    expect(parseModelRef('alpha/sub/model#off')).toEqual({ providerID: 'alpha', modelID: 'sub/model', variant: 'off' });
    expect(formatModelRef(parseModelRef({ providerID: 'alpha', model: 'alpha-mini' }))).toBe('alpha/alpha-mini');
    for (const bad of [' alpha/x', 'alpha', 'alpha/', 'alpha//x', '__proto__/x', 'alpha/x#turbo', 'alpha/x#', 42]) {
      expect(errorOf(() => parseModelRef(bad)), String(bad)).toMatch(/^blocked_configuration: /);
    }
    expect(lookupDeclaredModel(baseDocument(), 'alpha/alpha-mini')?.model).toMatchObject({ reasoning: true });
    expect(lookupDeclaredModel(baseDocument(), 'alpha/nope')).toBeUndefined();
  });

  it('逾時映射：provider 的 timeouts 保留 false，release profile 的值覆蓋且不改原物件', () => {
    const loaded = translatePiConfig(withPath(baseDocument(), 'providers.alpha.timeouts', { requestMs: 60_000, headerMs: false, streamIdleMs: 30_000 }), ENV);
    expect(loaded.providers.alpha!.timeouts).toEqual({ requestMs: 60_000, headerMs: false, streamIdleMs: 30_000 });
    const tightened = applyModelReliability(loaded.providers, { modelHeaderTimeoutMs: 5_000, modelRequestTimeoutMs: 90_000 });
    expect(tightened.alpha!.timeouts).toEqual({ requestMs: 90_000, headerMs: 5_000, streamIdleMs: 30_000 });
    expect(loaded.providers.alpha!.timeouts.headerMs).toBe(false);
    expect(applyModelReliability(loaded.providers, undefined).alpha!.timeouts).toEqual(loaded.providers.alpha!.timeouts);
    for (const bad of [0, -1, 1.5, 2_147_483_648]) {
      expect(errorOf(() => applyModelReliability(loaded.providers, { modelStreamIdleTimeoutMs: bad })), String(bad)).toMatch(/^blocked_configuration: /);
    }
    expect(errorOf(() => translatePiConfig(withPath(baseDocument(), 'providers.alpha.timeouts', { requestMs: 0 }), ENV))).toMatch(/^blocked_configuration: /);
  });
});

// -- transcript 合成 ---------------------------------------------------------------------------------------------

const usage = (input: number, output: number, reasoning?: number): Usage => ({
  input, output, cacheRead: 0, cacheWrite: 0, ...(reasoning !== undefined ? { reasoning } : {}), totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const textPart = (text: string) => ({ type: 'text' as const, text });
const callPart = (id: string) => ({ type: 'toolCall' as const, id, name: 'probe', arguments: { q: id } });
const userMessage = (text: string): UserMessage => ({ role: 'user', content: [textPart(text)], timestamp: Date.now() });
const answer = (content: AssistantMessage['content'], extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant', content, api: 'openai-completions', provider: 'alpha', model: 'alpha-mini', usage: usage(100, 20), stopReason: 'stop', timestamp: Date.now(), ...extra,
});
const toolStep = (...ids: string[]) => answer(ids.map(callPart), { stopReason: 'toolUse' });
const toolResult = (toolCallId: string, text: string, isError = false): ToolResultMessage => ({
  role: 'toolResult', toolCallId, toolName: 'probe', content: [textPart(text)], isError, timestamp: Date.now(),
});
const primary = (admitNo: number, extra: Partial<GateRequestRecord>): GateRequestRecord => ({
  admitNo, attempt: 0, requestKind: 'primary', status: 'completed', created: 1, ...extra,
} as GateRequestRecord);

/** 依引擎的寫入順序合成 transcript：送訊前登記身分、`message_start` 配號、`turn_end` 綁定。 */
function transcript() {
  let sequence = 0;
  const identity = new SessionIdentityMap({ createID: () => `msg_${String(++sequence).padStart(4, '0')}` });
  const sessionManager = SessionManager.inMemory();
  const count = () => sessionManager.getEntries().length;
  const send = (messageID: string, text: string, kind: 'user' | 'synthetic' = 'user') => {
    identity.queueTrigger({ messageID, kind, channel: kind === 'user' ? 'user' : 'custom', text });
    return kind === 'user'
      ? sessionManager.appendMessage(userMessage(text))
      : sessionManager.appendCustomMessageEntry(SYNTHETIC_CUSTOM_TYPE, text, false, { hostMessageId: messageID });
  };
  const reply = (message: AssistantMessage, results: ToolResultMessage[] = []) => {
    const messageID = identity.beginAssistantMessage(count());
    const entryID = sessionManager.appendMessage(message);
    identity.completeTurn({ messageEntryId: entryID, toolResultEntryIds: results.map((result) => sessionManager.appendMessage(result)) });
    return { messageID, entryID };
  };
  const settle = (outcome: 'completed' | 'failed' | 'interrupted' = 'completed') => identity.closeSegment(outcome, sessionManager.getEntries());
  const normalize = (ledger?: GateRequestLedger) => normalizeSessionMessages({
    sessionID: 'ses_1', agent: 'ctf-solver', sessionManager, identity, ...(ledger ? { ledger } : {}),
  });
  return { identity, sessionManager, count, send, reply, settle, normalize };
}

const source = (userMessageID: string): ChildSource => ({ status: 'associated', userMessageID, observedAt: null, reason: '' });
const links = (messages: readonly NormalizedMessage[]) => messages.map((m) => [m.info.id, m.info.role, m.info.parentID ?? null]);

describe('identity-map', () => {
  it('message_start 配的 id 在 turn_end 綁到公開回報的 entry（R1）', () => {
    const t = transcript();
    t.send('msg_user', 'solve it');
    const id = t.identity.beginAssistantMessage(t.count());
    expect(t.identity.activeAssistantMessageID()).toBe(id);
    const entry = t.sessionManager.appendMessage(toolStep('c1'));
    // entry 已寫入、工具還在執行：正規化用 active id。
    expect(t.normalize().data.at(-1)!.info.id).toBe(id);
    const result = t.sessionManager.appendMessage(toolResult('c1', 'ok'));
    t.identity.completeTurn({ messageEntryId: entry, toolResultEntryIds: [result] });
    expect(t.identity.bindingOf(entry)).toEqual({ hostID: id, kind: 'assistant' });
    expect(t.identity.bindingOf(result)).toEqual({ hostID: id, kind: 'toolResult' });
    expect(t.identity.entryOf(id)).toBe(entry);
    const other = t.sessionManager.appendMessage(answer([textPart('x')]));
    expect(() => t.identity.completeTurn({ messageEntryId: other, toolResultEntryIds: [] })).toThrow('already bound');
    expect(createMessageID(1_000)).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(createMessageID(2_000) < createMessageID(2_000)).toBe(true);
  });

  it('user 觸發依送入順序核對文字；synthetic 以 details 綁定；其他寫入不綁', () => {
    const t = transcript();
    t.identity.queueTrigger({ messageID: 'msg_a', kind: 'user', channel: 'user', text: 'first' });
    t.identity.queueTrigger({ messageID: 'msg_b', kind: 'user', channel: 'user', text: 'second' });
    const foreign = t.sessionManager.appendMessage(userMessage('not from host'));
    const first = t.sessionManager.appendMessage(userMessage('first'));
    const second = t.sessionManager.appendMessage(userMessage('second'));
    const notice = t.send('msg_n', 'done', 'synthetic');
    const copy = t.sessionManager.appendCustomMessageEntry(SYNTHETIC_CUSTOM_TYPE, 'done', false, { hostMessageId: 'msg_n' });
    const other = t.sessionManager.appendCustomMessageEntry('note', 'x', false, { hostMessageId: 'msg_z' });
    t.identity.reconcile(t.sessionManager.getEntries());
    expect([foreign, first, second, notice, copy, other].map((id) => t.identity.bindingOf(id)?.hostID)).toEqual([undefined, 'msg_a', 'msg_b', 'msg_n', undefined, undefined]);
    expect(t.identity.bindingOf(notice)?.kind).toBe('synthetic');
  });

  it('abort 只丟棄沒寫進 transcript 的觸發；送訊失敗可撤銷', () => {
    const t = transcript();
    t.identity.queueTrigger({ messageID: 'msg_a', kind: 'user', channel: 'user', text: 'a' });
    t.identity.queueTrigger({ messageID: 'msg_b', kind: 'user', channel: 'user', text: 'b' });
    t.sessionManager.appendMessage(userMessage('a'));
    expect(t.identity.clearPendingTriggers(t.sessionManager.getEntries())).toEqual(['msg_b']);
    expect(t.identity.queueTrigger({ messageID: 'msg_a', kind: 'user', channel: 'user', text: 'a' })).toBe(false);
    expect(t.identity.queueTrigger({ messageID: 'msg_c', kind: 'user', channel: 'user', text: 'c' })).toBe(true);
    expect(t.identity.queueTrigger({ messageID: 'msg_d', kind: 'user', channel: 'user', text: 'd' })).toBe(true);
    t.identity.discardTrigger('msg_c');
    const d = t.sessionManager.appendMessage(userMessage('d'));
    t.identity.reconcile(t.sessionManager.getEntries());
    expect(t.identity.bindingOf(d)?.hostID).toBe('msg_d');
  });

  it('synthetic 只認送訊入口登記過的身分；沒登記或 abort 丟棄後才寫入的不綁', () => {
    const t = transcript();
    const notice = (hostMessageId: string) => t.sessionManager.appendCustomMessageEntry(SYNTHETIC_CUSTOM_TYPE, 'done', false, { hostMessageId });
    const forged = notice('msg_forged');
    t.identity.queueTrigger({ messageID: 'msg_user_channel', kind: 'user', channel: 'user', text: 'done' });
    const wrongChannel = notice('msg_user_channel');
    t.identity.queueTrigger({ messageID: 'msg_late', kind: 'synthetic', channel: 'custom', text: 'done' });
    expect(t.identity.clearPendingTriggers(t.sessionManager.getEntries())).toEqual(['msg_user_channel', 'msg_late']);
    const late = notice('msg_late');
    t.identity.reconcile(t.sessionManager.getEntries());
    expect([forged, wrongChannel, late].map((id) => t.identity.bindingOf(id))).toEqual([undefined, undefined, undefined]);
  });

  it('執行中工具事實讓 part 呈現 running；結果寫入後以結果為準、事實保留', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.identity.beginAssistantMessage(t.count());
    const entry = t.sessionManager.appendMessage(toolStep('c1'));
    const part = () => t.normalize().data.at(-1)!.parts[0];
    expect(part()).toMatchObject({ type: 'tool', state: { status: 'pending', input: { q: 'c1' } } });
    t.identity.setLiveTool('c1', { input: { q: 'validated' } });
    t.identity.setLiveTool('c1', { metadata: { sessionID: 'ses_child' } });
    expect(part()).toMatchObject({ callID: 'c1', metadata: { providerExecuted: false },
      state: { status: 'running', input: { q: 'validated' }, metadata: { sessionID: 'ses_child' } } });
    const result = t.sessionManager.appendMessage(toolResult('c1', 'ok'));
    t.identity.completeTurn({ messageEntryId: entry, toolResultEntryIds: [result] });
    expect(part()).toMatchObject({ state: { status: 'completed', output: 'ok', input: { q: 'validated' }, metadata: { sessionID: 'ses_child' } } });
  });

  it('abort 時未執行完的工具記為中斷，已執行完的不算', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.identity.beginAssistantMessage(t.count());
    const entry = t.sessionManager.appendMessage(toolStep('c1', 'c2'));
    t.identity.finishTool('c1');
    t.identity.markInterrupted(t.sessionManager.getEntries());
    const results = [toolResult('c1', 'ok'), toolResult('c2', 'aborted', true)].map((item) => t.sessionManager.appendMessage(item));
    t.identity.completeTurn({ messageEntryId: entry, toolResultEntryIds: results });
    const [c1, c2] = t.normalize().data.at(-1)!.parts;
    expect(c1).toMatchObject({ state: { status: 'completed', metadata: {} } });
    expect(c2).toMatchObject({ state: { status: 'error', error: 'aborted', metadata: { interrupted: true } } });
  });

  it('段界只在段內有執行紀錄時切；准入以 admitNo／attempt／序號過濾遲到事件', () => {
    const t = transcript();
    expect(t.settle()).toBeUndefined();
    t.send('msg_user', 'go');
    expect(t.settle('failed')).toMatchObject({ afterEntries: 1, outcome: 'failed' });
    expect(t.settle('interrupted')).toBeUndefined();
    expect(t.identity.executionSegment).toBe(1);
    expect([segmentOutcome({ aborted: true }), segmentOutcome({ aborted: false, stopReason: 'aborted' }),
      segmentOutcome({ aborted: false, stopReason: 'error' }), segmentOutcome({ aborted: false, stopReason: 'length' })])
      .toEqual(['interrupted', 'interrupted', 'failed', 'completed']);

    const admitted = t.identity.admit(7);
    expect(admitted).toMatchObject({ admitNo: 7, attempt: 0 });
    const messageID = t.identity.beginAssistantMessage(t.count());
    const seq = t.identity.nextEventSeq();
    expect(t.identity.ownerOf(messageID, seq)?.admitNo).toBe(7);
    expect(t.identity.ownerOf(messageID, admitted.minSeq)).toBeUndefined();
    expect(t.identity.ownerOf('msg_other', seq)).toBeUndefined();
    // 重試沿用 admitNo、只加 attempt；舊事件失效，新的訊息重新綁定。
    expect(t.identity.retryAdmission()).toMatchObject({ admitNo: 7, attempt: 1 });
    expect(t.identity.ownerOf(messageID, seq)).toBeUndefined();
    const retried = t.identity.beginAssistantMessage(t.count());
    expect(t.identity.ownerOf(retried, t.identity.nextEventSeq())?.attempt).toBe(1);
    t.identity.endAdmission();
    expect(t.identity.admission).toBeUndefined();
  });
});

describe('message-normalizer', () => {
  it('工具回合的父子關係、時間、用量與分類器相容', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T00:00:00.000Z'));
    const base = Date.now();
    const t = transcript();
    t.send('msg_user', 'solve it');
    const first = t.reply(toolStep('c1'), [toolResult('c1', 'ok')]);
    const final = t.reply(answer([{ type: 'thinking', thinking: 'why' }, textPart('done')], { usage: usage(200, 50, 30) }));
    t.settle();
    const { data, compactions, omitted } = t.normalize();
    expect(links(data)).toEqual([['msg_user', 'user', null], [first.messageID, 'assistant', 'msg_user'], [final.messageID, 'assistant', 'msg_user']]);
    // 同一毫秒寫入的訊息依寫入順序遞增，取寫入時間而非訊息自帶時間。
    expect(data.map((m) => m.info.time)).toEqual([{ created: base }, { created: base + 1, completed: base + 2 }, { created: base + 3, completed: base + 3 }]);
    expect(data[0]!.info).toMatchObject({ triggerKind: 'user', executionSegment: 0 });
    expect(data[1]!.info).toMatchObject({ finish: 'tool-calls', agent: 'ctf-solver' });
    expect(data[2]!.info).toMatchObject({ finish: 'stop', tokens: { input: 200, output: 20, reasoning: 30, cache: { read: 0, write: 0 } } });
    expect(data[2]!.parts).toEqual([{ type: 'reasoning', text: 'why' }, { type: 'text', text: 'done' }]);
    expect([compactions, omitted]).toEqual([[], []]);
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'complete', reason: 'stop', userMessageID: 'msg_user', assistantMessageID: final.messageID });
    expect(classifyChildResult(data, 'ses_1', source('msg_user'), true)).toMatchObject({ completeness: 'complete', assistantMessageID: final.messageID });
  });

  it('工具回合中送達的 synthetic 通知，之後的回應接到它（兩個分類器都可解讀）', () => {
    const t = transcript();
    t.send('msg_user', 'solve it');
    const step = t.reply(toolStep('c1'), [toolResult('c1', 'ok')]);
    t.send('msg_notice', 'background finished', 'synthetic');
    const final = t.reply(answer([textPart('done')]));
    t.settle();
    const { data } = t.normalize();
    expect(links(data)).toEqual([['msg_user', 'user', null], [step.messageID, 'assistant', 'msg_user'], ['msg_notice', 'user', null],
      [final.messageID, 'assistant', 'msg_notice']]);
    expect(data[2]!).toMatchObject({ info: { triggerKind: 'synthetic' }, parts: [{ type: 'text', synthetic: true, text: 'background finished' }] });
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'complete', userMessageID: 'msg_notice' });
    expect(classifyChildResult(data, 'ses_1', source('msg_user'), true)).toMatchObject({ completeness: 'complete', assistantMessageID: final.messageID });
  });

  it.each<[string, (t: ReturnType<typeof transcript>) => void]>([
    ['兩則 user 等同一回應', (t) => { t.send('msg_a', 'a'); t.send('msg_b', 'b'); }],
    ['extension 另寫入的訊息', (t) => { t.send('msg_a', 'a'); t.sessionManager.appendCustomMessageEntry('note', 'x', false); }],
    ['宿主沒有送過的 user 訊息', (t) => { t.sessionManager.appendMessage(userMessage('stray')); }],
  ])('身分不明時 fail-closed：%s', (_label, arrange) => {
    const t = transcript();
    arrange(t);
    t.reply(answer([textPart('reply')]));
    const { data } = t.normalize();
    expect(data.at(-1)!.info.parentID).toBeUndefined();
    expect(classifyRootResult(data).completeness).toBe('unknown');
  });

  it('失敗或中斷的段尾：沒有錯誤回應就合成終態，之後的段號遞增', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.reply(toolStep('c1'), [toolResult('c1', 'ok')]);
    const boundary = t.settle('interrupted')!;
    t.send('msg_next', 'again');
    const next = t.reply(answer([textPart('ok')]));
    t.settle();
    const { data } = t.normalize();
    expect(data[2]!).toMatchObject({ info: { id: boundary.id, sourceKind: 'idle', finish: 'error', parentID: 'msg_user', executionSegment: 0,
      error: { name: 'MessageAbortedError' } } });
    expect(data.slice(3).map((m) => [m.info.id, m.info.executionSegment, m.info.parentID ?? null])).toEqual([['msg_next', 1, null], [next.messageID, 1, 'msg_next']]);
    expect(data.filter((m) => m.info.sourceKind === 'idle')).toHaveLength(1);
  });

  it.each<[string, (t: ReturnType<typeof transcript>, triggerEntry: string, replyEntry: string) => void]>([
    ['閒置壓縮', (t, trigger) => { t.sessionManager.appendCompaction('summary', trigger, 1_000, undefined, false, usage(50, 5)); }],
    ['用量紀錄', (t) => { t.sessionManager.appendUsage('cache_warm', 'alpha', 'alpha-mini', usage(7, 1)); }],
    ['模型與思考層級變更', (t) => { t.sessionManager.appendModelChange('alpha', 'alpha-mini'); t.sessionManager.appendThinkingLevelChange('high'); }],
    ['context_edit', (t, _trigger, reply) => { t.sessionManager.appendContextEdit(reply, { content: [textPart('trimmed')] }); }],
  ])('已完成的 root 之後只有非執行紀錄就 abort：不切段、不合成終態（%s）', (_label, idle) => {
    const t = transcript();
    const trigger = t.send('msg_user', 'go');
    const reply = t.reply(answer([textPart('ok')]));
    t.settle();
    idle(t, trigger, reply.entryID);
    expect(t.settle('interrupted')).toBeUndefined();
    expect(t.identity.executionSegment).toBe(1);
    const { data } = t.normalize();
    expect(links(data)).toEqual([['msg_user', 'user', null], [reply.messageID, 'assistant', 'msg_user']]);
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'complete', assistantMessageID: reply.messageID });
  });

  it('新 session 未送訊就 abort：不合成終態，之後的第一段仍是 0', () => {
    const t = transcript();
    t.sessionManager.appendModelChange('alpha', 'alpha-mini');
    t.sessionManager.appendThinkingLevelChange('off');
    expect(t.settle('interrupted')).toBeUndefined();
    expect([t.identity.executionSegment, t.normalize().data]).toEqual([0, []]);
    t.send('msg_user', 'go');
    t.reply(answer([textPart('ok')]));
    t.settle();
    expect(t.normalize().data.map((m) => [m.info.executionSegment, m.info.parentID ?? null])).toEqual([[0, null], [0, 'msg_user']]);
  });

  it.each(['interrupted', 'failed'] as const)('有觸發沒有回應就結束仍保留終態：%s', (outcome) => {
    const t = transcript();
    t.send('msg_user', 'go');
    const boundary = t.settle(outcome)!;
    const { data } = t.normalize();
    expect(links(data)).toEqual([['msg_user', 'user', null], [boundary.id, 'assistant', 'msg_user']]);
    expect(data[1]!.info).toMatchObject({ sourceKind: 'idle', finish: 'error', error: { name: outcome === 'interrupted' ? 'MessageAbortedError' : 'UnknownError' } });
    expect(classifyRootResult(data).completeness).not.toBe('complete');
  });

  it('錯誤回應缺完成時間時由段尾補上，不另合成終態', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.reply(answer([callPart('c1')], { stopReason: 'error', errorMessage: 'broken' }));
    t.settle('failed');
    const { data } = t.normalize();
    expect(data).toHaveLength(2);
    expect(data[1]!.info).toMatchObject({ completedFromIdle: true, error: { name: 'UnknownError' } });
    expect(data[1]!.info.time.completed).toBeGreaterThan(data[1]!.info.time.created!);
  });

  it('reasoning 從 output 扣除；缺值、非法值或全 0 佔位都是 unavailable', () => {
    expect(normalizeUsage(usage(10, 50, 20))).toEqual({ input: 10, output: 30, reasoning: 20, cache: { read: 0, write: 0 } });
    expect(normalizeUsage(usage(10, 5, 9))).toMatchObject({ output: 0, reasoning: 9 });
    for (const bad of [usage(0, 0), { ...usage(10, 5), output: Number.NaN }, usage(10, 5, -1), { ...usage(10, 5), input: undefined }, undefined]) {
      expect(normalizeUsage(bad)).toBeUndefined();
    }
    const t = transcript();
    t.send('msg_user', 'go');
    t.reply(answer([], { stopReason: 'error', errorMessage: 'x', usage: usage(0, 0) }));
    expect(t.normalize().data[1]!.info).not.toHaveProperty('tokens');
  });

  it('context_edit replacement:null：退出結果分類但用量保留，重試接同一觸發', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    const failed = t.reply(answer([], { stopReason: 'error', errorMessage: 'overloaded', usage: usage(100, 0) }));
    t.sessionManager.appendContextEdit(failed.entryID, null);
    const retry = t.reply(answer([textPart('ok')]));
    t.settle();
    const { data, omitted } = t.normalize();
    expect(links(data)).toEqual([['msg_user', 'user', null], [retry.messageID, 'assistant', 'msg_user']]);
    expect(omitted.map((m) => [m.info.id, m.info.parentID, m.info.tokens?.input])).toEqual([[failed.messageID, undefined, 100]]);
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'complete' });
  });

  it('有內容的 context_edit 是替換不是省略，保留原訊息；最後一次編輯為準', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    const reply = t.reply(answer([textPart('original')]));
    t.sessionManager.appendContextEdit(reply.entryID, null);
    t.sessionManager.appendContextEdit(reply.entryID, { content: [textPart('replaced')] });
    const { data, omitted } = t.normalize();
    expect(omitted).toEqual([]);
    expect(data[1]!.parts).toEqual([{ type: 'text', text: 'original' }]);
  });

  it.each<[AssistantMessage['stopReason'], string, number | undefined, string]>([
    ['error', 'unauthorized', 401, 'ProviderAuthError'],
    ['error', 'rate limited', 429, 'APIError'],
    ['error', 'prompt is too long: 200000 tokens > 128000 maximum', 400, 'ContextOverflowError'],
    ['error', 'Provider finish_reason: content_filter', 200, 'ContentFilterError'],
    ['error', 'socket closed', undefined, 'APIError'],
    ['aborted', 'Request was aborted', undefined, 'MessageAbortedError'],
  ])('錯誤正規化：%s %s → %s', (stopReason, errorMessage, status, name) => {
    const t = transcript();
    t.send('msg_user', 'go');
    const reply = t.reply(answer([], { stopReason, errorMessage }));
    const { data } = t.normalize({ compactions: [], refusals: [], requests: [primary(1, { status: 'failed', entryId: reply.entryID, ...(status !== undefined ? { httpStatusCode: status } : {}) })] });
    expect(data[1]!.info.finish).toBe('error');
    expect(data[1]!.info.error).toEqual({ name, data: { message: errorMessage, ...(status !== undefined && status >= 400 ? { statusCode: status } : {}) } });
  });

  it('沒有送出請求的 gate 拒絕是 UnknownError', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.reply(answer([], { stopReason: 'error', errorMessage: 'gate_refused' }));
    expect(t.normalize().data[1]!.info.error).toEqual({ name: 'UnknownError', data: { message: 'gate_refused' } });
  });

  it('壓縮與重試花費：entry 記一次，帳本補未寫入者，不重複也不混入訊息清單', () => {
    const t = transcript();
    const user = t.send('msg_user', 'go');
    t.reply(answer([textPart('ok')]));
    t.sessionManager.appendCompaction('summary', user, 1_000, { hostCompactionID: 'cmp_1' }, true, usage(500, 100, 40));
    const spent = t.sessionManager.appendUsage('cache_warm', 'alpha', 'alpha-mini', usage(7, 1));
    const compaction = (compactionID: string, extra: Partial<GateRequestRecord> = {}): GateRequestRecord => (
      { admitNo: 2, attempt: 0, requestKind: 'compaction', compactionID, status: 'completed', created: 5, ...extra } as GateRequestRecord);
    const { compactions, data } = t.normalize({
      refusals: [],
      compactions: ([['cmp_1', 'completed'], ['cmp_2', 'running'], ['cmp_3', 'failed'], ['cmp_4', 'failed'], ['cmp_5', 'completed']] as const)
        .map(([compactionID, status]) => ({ compactionID, status, created: 5 })),
      requests: [
        compaction('cmp_1', { usage: usage(500, 100) }),
        compaction('cmp_3', { usage: usage(30, 3) }),
        compaction('cmp_3', { admitNo: 3, status: 'failed' }),
        primary(9, { usage: usage(11, 2), status: 'failed' }),
        primary(9, { attempt: 1, entryId: 'entry_of_final_attempt' }),
      ],
    });
    expect(compactions.map((c) => [c.id, c.status, c.tokens?.input])).toEqual([
      ['cmp_1', 'completed', 500], [spent.id, 'completed', 7], ['cmp_2', 'running', undefined], ['cmp_3', 'failed', 30],
      ['cmp_3#1', 'failed', undefined], ['cmp_5', 'failed', undefined], ['request:9:0', 'failed', 11],
    ]);
    expect(compactions[0]!.tokens).toEqual({ input: 500, output: 60, reasoning: 40, cache: { read: 0, write: 0 } });
    expect(data.map((m) => m.info.role)).toEqual(['user', 'assistant']);
  });
});

describe('message-normalizer：帳本與 transcript 對不上時不靜默漏記', () => {
  const summary = (admitNo: number, compactionID: string, extra: Partial<GateRequestRecord> = {}): GateRequestRecord => (
    { admitNo, attempt: 0, requestKind: 'compaction', compactionID, status: 'completed', created: admitNo, ...extra } as GateRequestRecord);

  it('主請求缺 entryId：准入結束後回報缺用量；進行中與目前准入不算', () => {
    const t = transcript();
    t.send('msg_user', 'go');
    t.reply(answer([textPart('ok')]));
    const requests = [primary(1, { usage: usage(11, 2) }), primary(2, { status: 'failed' }), primary(3, { status: 'running' })];
    const ledger: GateRequestLedger = { compactions: [], refusals: [], requests };
    expect(t.normalize(ledger).compactions).toEqual([
      { id: 'request:1:0', status: 'completed', created: 1 }, { id: 'request:2:0', status: 'failed', created: 1 },
    ]);
    t.identity.admit(2);
    expect(t.normalize(ledger).compactions.map((c) => c.id)).toEqual(['request:1:0']);
  });

  it('同一 compactionID 先失敗後成功：失敗請求另計，分不出的已完成請求回報缺用量', () => {
    const t = transcript();
    const user = t.send('msg_user', 'go');
    t.reply(answer([textPart('ok')]));
    t.sessionManager.appendCompaction('summary', user, 1_000, { hostCompactionID: 'cmp_1' }, true, usage(500, 100));
    t.sessionManager.appendCompaction('summary', user, 1_000, { hostCompactionID: 'cmp_2' }, true, usage(300, 30));
    const { compactions } = t.normalize({
      refusals: [], compactions: [{ compactionID: 'cmp_1', status: 'completed', created: 1 }, { compactionID: 'cmp_2', status: 'completed', created: 1 }],
      requests: [summary(1, 'cmp_1', { status: 'failed', usage: usage(30, 3) }), summary(2, 'cmp_1'),
        summary(3, 'cmp_2'), summary(4, 'cmp_2', { status: 'failed' }), summary(5, 'cmp_2'), summary(6, 'cmp_2')],
    });
    expect(compactions.map((c) => [c.id, c.status, c.tokens?.input])).toEqual([
      ['cmp_1', 'completed', 500], ['cmp_2', 'completed', 300], ['cmp_1#failed0', 'failed', 30], ['cmp_2#failed0', 'failed', undefined], ['cmp_2#unverified', 'failed', undefined],
    ]);
  });

  it('同一 compactionID 只有操作紀錄顯示失敗過：多於一次完成請求即回報缺用量', () => {
    const t = transcript();
    const user = t.send('msg_user', 'go');
    t.sessionManager.appendCompaction('summary', user, 1_000, { hostCompactionID: 'cmp_1' }, true, usage(500, 100));
    const operations = (['failed', 'completed'] as const).map((status) => ({ compactionID: 'cmp_1', status, created: 1 }));
    const { compactions } = t.normalize({ refusals: [], compactions: operations, requests: [summary(1, 'cmp_1'), summary(2, 'cmp_1')] });
    expect(compactions.map((c) => c.id)).toEqual(['cmp_1', 'cmp_1#unverified']);
  });
});

describe('contracts：WP-3／WP-4A 介面形狀', () => {
  const refusal = (errorMessage: string) => answer([], { stopReason: 'error', errorMessage });

  it('拒絕代碼不會被 Pi 判為可重試或 context overflow', () => {
    const codes: Record<GateRefusalCode, true> = {
      gate_refused: true, gate_pending_failure: true, gate_unmanaged_model: true, gate_cap_violation: true, gate_deadline: true,
    };
    for (const code of Object.keys(codes)) expect([isRetryableAssistantError(refusal(code)), isContextOverflow(refusal(code))], code).toEqual([false, false]);
    // 對照：帶網路字樣的訊息會被重試，固定代碼因此不可附加細節。
    expect(isRetryableAssistantError(refusal('gate_refused: fetch failed'))).toBe(true);
  });

  it('gate、宿主壓縮與帳本型別可組成（編譯期檢查）', () => {
    const admission = { admitNo: 1, maxOutputTokens: 8 };
    const ports = {
      hasPendingFailure: () => false, setPendingFailure: () => {}, clearPendingFailure: () => undefined,
      beforeModelCall: async () => admission, retryAdmission: () => undefined, endAdmission: () => {},
      onStreamEvent: () => {}, onRequestSettled: () => {},
      prepareCompaction: async () => ({ instructions: 'keep' }), reportCompaction: () => {},
    } satisfies GateHookPort & HostCompactionPort;
    const facts = { requestKind: 'primary', attempt: 1, providerID: 'alpha', modelID: 'alpha-mini', requestMessageIDs: [],
      engineMaxTokens: 8, requestMaxTokensObserved: 8 } satisfies ModelCallFacts;
    const ledger = {
      requests: [primary(1, { status: 'failed', refusalCode: 'gate_deadline', timeoutSource: 'header_timeout', detail: 'no response headers' })], compactions: [],
      refusals: [{ code: 'gate_refused', requestKind: 'primary', created: 1, detail: 'control unavailable' }],
    } satisfies GateRequestLedger;
    expect([ports.retryAdmission(), facts.attempt, ledger.refusals.length]).toEqual([undefined, 1, 1]);
  });
});

// -- 真實 Pi AgentSession（行程內，腳本化 provider） --------------------------------------------------------------

type Reply = Pick<AssistantMessage, 'content' | 'stopReason' | 'errorMessage'>;

async function piSession(replies: Reply[], onTool: (pi: ExtensionAPI, identity: SessionIdentityMap, signal: AbortSignal | undefined) => Promise<void>,
  retry: { enabled: boolean; maxRetries?: number; baseDelayMs?: number } = { enabled: false }) {
  const root = temp.tempDir('pi-l2-'), cwd = join(root, 'cwd'), agentDir = join(root, 'agent');
  mkdirSync(cwd);
  mkdirSync(agentDir);
  vi.stubEnv('PI_OFFLINE', '1');
  const loaded = translatePiConfig(baseDocument(), ENV);
  for (const [name, value] of Object.entries(loaded.environment)) vi.stubEnv(name, value);
  const requests: Array<{ apiKey: unknown; headers: unknown }> = [];
  const streamSimple: NonNullable<ProviderConfig['streamSimple']> = (model, _context, options) => {
    requests.push({ apiKey: options?.apiKey, headers: options?.headers });
    const reply = replies[requests.length - 1] ?? { content: [textPart('done')], stopReason: 'stop' };
    const message: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      usage: usage(100, 20, 5), timestamp: Date.now(), ...reply };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: message });
      if (message.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message });
      else stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
      stream.end();
    });
    return stream;
  };
  const runtime = await ModelRuntime.create(managedModelRuntimeOptions());
  runtime.registerProvider('alpha', { ...loaded.providers.alpha!.registration, streamSimple });
  const identity = new SessionIdentityMap();
  const sessionManager = SessionManager.inMemory(cwd);
  const extension: ExtensionFactory = (pi) => {
    pi.on('message_start', (event) => { if (event.message.role === 'assistant') identity.beginAssistantMessage(sessionManager.getEntries().length); });
    pi.on('turn_end', (event) => { identity.completeTurn(event); });
    pi.on('tool_execution_end', (event) => { identity.finishTool(event.toolCallId); });
    pi.registerTool({ name: 'probe', label: 'probe', description: 'probe', parameters: Type.Object({ q: Type.String() }),
      execute: async (callID, params, signal) => {
        identity.setLiveTool(callID, { input: params });
        await onTool(pi, identity, signal);
        return { content: [textPart('ok')], details: {} };
      } });
  };
  const settingsManager = SettingsManager.inMemory({ retry, compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true,
    noPromptTemplates: true, noThemes: true, noSkills: true, disabledBuiltinExtensions: ['codemode', 'mcp', 'tool-search'],
    systemPrompt: 'Test role.', appendSystemPrompt: [], extensionFactories: [extension] });
  await resourceLoader.reload();
  const model = runtime.getModel('alpha', 'alpha-mini');
  expect(model).toBeDefined();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, settingsManager, sessionManager, resourceLoader, tools: ['probe'] });
  await session.bindExtensions({});
  const send = (messageID: string, text: string) => {
    identity.queueTrigger({ messageID, kind: 'user', channel: 'user', text });
    return session.sendUserMessage(text, { deliverAs: 'steer' });
  };
  const normalize = (outcome: 'completed' | 'interrupted') => {
    identity.closeSegment(outcome, sessionManager.getEntries());
    return normalizeSessionMessages({ sessionID: 'ses_l2', sessionManager, identity });
  };
  return { session, identity, sessionManager, requests, send, normalize };
}

describe('pi-bridge：真實 Pi 事件與持久化', () => {
  it('身分綁定涵蓋工具回合與回合中 steer 的 synthetic 通知；專屬變數在 Pi 內解析', async () => {
    const t = await piSession([{ content: [callPart('c1')], stopReason: 'toolUse' }], async (pi, identity) => {
      identity.queueTrigger({ messageID: 'msg_notice', kind: 'synthetic', channel: 'custom', text: 'background finished' });
      pi.sendMessage({ customType: SYNTHETIC_CUSTOM_TYPE, content: 'background finished', display: false, details: { hostMessageId: 'msg_notice' } }, { deliverAs: 'steer' });
    });
    await t.send('msg_user', 'solve it');
    const { data } = t.normalize('completed');
    expect(data.map((m) => [m.info.role, m.info.triggerKind ?? m.info.finish, m.info.parentID ?? null])).toEqual([
      ['user', 'user', null], ['assistant', 'tool-calls', 'msg_user'], ['user', 'synthetic', null], ['assistant', 'stop', 'msg_notice'],
    ]);
    expect(data.every((m) => m.info.id !== '')).toBe(true);
    expect(new Set(data.map((m) => m.info.id)).size).toBe(data.length);
    expect(data[1]!.parts[0]).toMatchObject({ state: { status: 'completed', output: 'ok', input: { q: 'c1' } } });
    expect(data[3]!.info.tokens).toEqual({ input: 100, output: 15, reasoning: 5, cache: { read: 0, write: 0 } });
    expect(classifyChildResult(data, 'ses_l2', source('msg_user'), true)).toMatchObject({ completeness: 'complete' });
    expect(t.requests[0]).toEqual({ apiKey: ENV.MAIN_KEY, headers: expect.objectContaining({ 'X-Team': ENV.HEADER_KEY, 'X-Model': ENV.MAIN_KEY }) });
    t.session.dispose();
  });

  it('回合中 steer 的 user 訊息寫入後依送入順序核對文字綁定', async () => {
    const t = await piSession([{ content: [callPart('c1')], stopReason: 'toolUse' }], async (pi, identity) => {
      identity.queueTrigger({ messageID: 'msg_steer', kind: 'user', channel: 'user', text: 'more detail' });
      pi.sendUserMessage('more detail', { deliverAs: 'steer' });
    });
    await t.send('msg_user', 'solve it');
    const { data } = t.normalize('completed');
    expect(data.map((m) => [m.info.role, m.info.role === 'user' ? m.info.id : m.info.finish, m.info.parentID ?? null])).toEqual([
      ['user', 'msg_user', null], ['assistant', 'tool-calls', 'msg_user'], ['user', 'msg_steer', null], ['assistant', 'stop', 'msg_steer'],
    ]);
    t.session.dispose();
  });

  it('重試退避期間 abort：失敗嘗試已省略但用量保留，觸發仍得到中斷終態', async () => {
    const t = await piSession([{ content: [], stopReason: 'error', errorMessage: 'overloaded' }], async () => {}, { enabled: true, maxRetries: 1, baseDelayMs: 60_000 });
    const backoff = new Promise<void>((resolve) => { t.session.subscribe((event) => { if (event.type === 'auto_retry_start') resolve(); }); });
    const run = t.send('msg_user', 'solve it');
    await backoff;
    await t.session.abort();
    await run;
    const { data, omitted } = t.normalize('interrupted');
    expect(t.requests).toHaveLength(1);
    expect(data.map((m) => [m.info.role, m.info.error?.name ?? null, m.info.parentID ?? null])).toEqual([['user', null, null], ['assistant', 'MessageAbortedError', 'msg_user']]);
    expect(data[1]!.info.sourceKind).toBe('idle');
    expect(omitted.map((m) => [m.info.error?.name, m.info.tokens?.input, m.info.id !== ''])).toEqual([['UnknownError', 100, true]]);
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'incomplete', reason: 'error' });
    t.session.dispose();
  });

  it('新 session 未送訊就 abort：只有模型與思考層級紀錄，不合成終態', async () => {
    const t = await piSession([], async () => {});
    await t.session.abort();
    expect(t.sessionManager.getEntries().length).toBeGreaterThan(0);
    expect(t.normalize('interrupted').data).toEqual([]);
    expect(t.identity.executionSegment).toBe(0);
    t.session.dispose();
  });

  it('工具執行中 abort：工具記為中斷，結果分類不得成功', async () => {
    let started = () => {};
    const running = new Promise<void>((resolve) => { started = resolve; });
    const t = await piSession([{ content: [callPart('c1')], stopReason: 'toolUse' }], async (_pi, _identity, signal) => {
      started();
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
    });
    const run = t.send('msg_user', 'solve it');
    await running;
    t.identity.markInterrupted(t.sessionManager.getEntries());
    await t.session.abort();
    await run;
    const { data } = t.normalize('interrupted');
    // Pi 在工具結果之後另寫一則 aborted 回應；每一筆都要有宿主身分。
    expect(data.map((m) => [m.info.role, m.info.finish ?? null, m.info.error?.name ?? null, m.info.id !== ''])).toEqual([
      ['user', null, null, true], ['assistant', 'tool-calls', null, true], ['assistant', 'error', 'MessageAbortedError', true],
    ]);
    expect(data[1]!.parts[0]).toMatchObject({ state: { metadata: { interrupted: true } } });
    expect(classifyRootResult(data)).toMatchObject({ completeness: 'incomplete', reason: 'error' });
    t.session.dispose();
  });
});

// -- config/pi.*.example.json ------------------------------------------------------------------------------------

const CONFIG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config');
const EXAMPLES = ['deepseek', 'm1', 'volcano-coding', 'volcano-plan'] as const;
const EXAMPLE_ENV: Record<string, string> = {
  DEEPSEEK_API_KEY: 'synthetic-deepseek-value', DASHSCOPE_API_KEY: 'synthetic-dashscope-value', ARK_API_KEY: 'synthetic-ark-value',
  VOLCANO_PLAN_API_KEY: 'synthetic-plan-value', VOLCANO_PLAN_BASE_URL: 'https://gateway.example.test/v1',
};
const readExample = (name: string) => JSON.parse(readFileSync(join(CONFIG_DIR, `pi.${name}.example.json`), 'utf8'));

describe('config/pi.*.example.json', () => {
  it('has exactly the four verified Pi example files', () => {
    const names = readdirSync(CONFIG_DIR)
      .flatMap((file) => /^pi\.(.+)\.example\.json$/.exec(file)?.[1] ?? []).sort();
    expect(names).toEqual([...EXAMPLES]);
  });

  it.each(EXAMPLES)('%s：通過 translatePiConfig，憑證只用環境變數引用', (name) => {
    expect(readFileSync(join(CONFIG_DIR, `pi.${name}.example.json`), 'utf8')).not.toMatch(/\{file:|"!/);
    const document = readExample(name);
    for (const provider of Object.values<{ apiKey: string }>(document.providers)) expect(provider.apiKey).toMatch(/^\$[A-Z][A-Z0-9_]*$/);
    const loaded = translatePiConfig(document, EXAMPLE_ENV);
    // 明文只在 environment／secrets；設定與 provider 登記只有宿主專屬變數名。
    const visible = JSON.stringify([loaded.config, loaded.providers, loaded.keySources]);
    for (const secret of loaded.secrets.filter((value) => value.startsWith('synthetic-'))) expect(visible).not.toContain(secret);
  });

  const bare = (ref: string) => { const { providerID, modelID } = parseModelRef(ref); return `${providerID}/${modelID}`; };

  it.each([
    ['deepseek', { model: 'deepseek/deepseek-flash', policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'deepseek', effect: 'allow' }],
      provider: 'deepseek', name: 'DeepSeek Official API', baseUrl: 'https://api.deepseek.com', keySource: 'DEEPSEEK_API_KEY',
      models: { 'deepseek-flash': { name: 'DeepSeek Flash', contextWindow: 1_000_000, maxTokens: 8_000 }, 'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 8_000 } } }],
    ['m1', { model: 'bailian/deepseek-v4-flash-0731', policies: undefined, provider: 'bailian', name: 'Bailian standard API',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keySource: 'DASHSCOPE_API_KEY',
      models: { 'deepseek-v4-flash-0731': { name: 'DeepSeek v4 Flash', contextWindow: 128_000, maxTokens: 8_000 } } }],
    ['volcano-coding', { model: 'volcano-coding/deepseek-v4-1-flash-261017', policies: undefined, provider: 'volcano-coding', name: 'Volcano Ark Coding Plan',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', keySource: 'ARK_API_KEY',
      models: { 'deepseek-v4-1-flash-261017': { name: 'DeepSeek v4.1 Flash', contextWindow: 128_000, maxTokens: 8_000 } } }],
    ['volcano-plan', { model: 'volcano-plan/deepseek-v4.1-flash', policies: undefined, provider: 'volcano-plan', name: 'Volcano Custom Plan (AI Gateway)',
      baseUrl: EXAMPLE_ENV.VOLCANO_PLAN_BASE_URL, keySource: 'VOLCANO_PLAN_API_KEY',
      models: { 'deepseek-v4.1-flash': { name: 'DeepSeek v4.1 Flash', contextWindow: 128_000, maxTokens: 8_000 } } }]
  ] as const)('%s：fixed provider, policy, limits and credential source', (name, expected) => {
    const loaded = translatePiConfig(readExample(name), EXAMPLE_ENV);
    expect(bare(loaded.model)).toBe(expected.model);
    expect(loaded.config.policies).toEqual(expected.policies);
    expect(Object.keys(loaded.providers)).toEqual([expected.provider]);
    const { registration } = loaded.providers[expected.provider]!;
    expect(registration).toMatchObject({ name: expected.name, api: 'openai-completions', baseUrl: expected.baseUrl });
    expect(loaded.keySources[registration.apiKey!.slice(1)]).toBe(expected.keySource);
    expect(registration.models).toEqual(Object.entries(expected.models).map(([modelID, model]) => expect.objectContaining({
      id: modelID, name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      // 思考層級由模型引用的 `#level` 控制，模型一律宣告可推理。
      reasoning: true,
    })));
  });

  it.each(EXAMPLES)('%s：頂層與各角色明寫思考層級，只以 thinking 開關控制', (name) => {
    const document = readExample(name);
    const level = (ref: string) => parseModelRef(ref).variant;
    expect(level(document.model)).toBe(name === 'm1' ? 'off' : 'high');
    expect(Object.keys(document.agents).sort()).toEqual(['coordinator', 'domain-solver', 'engineer', 'recovery-critic', 'static-analyst', 'verifier']);
    const offRoles = new Set<string>(name === 'm1' ? Object.keys(document.agents)
      : name === 'volcano-plan' ? ['coordinator', 'engineer', 'recovery-critic', 'verifier', 'static-analyst']
        : ['coordinator']);
    for (const [role, settings] of Object.entries<{ model: string }>(document.agents)) {
      expect(Object.keys(settings), role).toEqual(['model']);
      expect(bare(settings.model), role).toBe(bare(document.model));
      expect(level(settings.model), role).toBe(offRoles.has(role) ? 'off' : 'high');
    }
    for (const provider of Object.values<{ compat: object }>(document.providers)) {
      expect(provider.compat).toMatchObject({ thinkingFormat: 'deepseek', supportsReasoningEffort: false });
    }
  });

  it('m1：ctf-solver 不是產品角色，temperature 0.2 固定放在模型層', () => {
    const document = readExample('m1');
    expect(document.agents).not.toHaveProperty('ctf-solver');
    expect(parseModelRef(document.model).variant).toBe('off');
    const { registration } = translatePiConfig(document, EXAMPLE_ENV).providers.bailian!;
    expect(registration.models).toEqual([expect.objectContaining({ samplingParams: { temperature: 0.2 } })]);
  });

  it.each(EXAMPLES.flatMap((name) => (['off', 'high'] as const).map((level) => [name, level] as const)))(
    '%s（%s）：請求帶宣告的輸出上限與 thinking 開關，不帶 reasoning_effort 或 store', async (name, level) => {
      vi.stubEnv('PI_OFFLINE', '1');
      const loaded = translatePiConfig(readExample(name), EXAMPLE_ENV);
      for (const [key, value] of Object.entries(loaded.environment)) vi.stubEnv(key, value);
      const { providerID, modelID } = parseModelRef(loaded.model);
      const runtime = await ModelRuntime.create(managedModelRuntimeOptions());
      runtime.registerProvider(providerID, loaded.providers[providerID]!.registration);
      // onPayload 在送出前取得請求主體並中止；fetch 樁保證即使順序改變也不連線。
      const fetch = vi.fn(async (): Promise<Response> => { throw new Error('offline'); });
      let payload: Record<string, unknown> | undefined;
      await runtime.streamSimple(runtime.getModel(providerID, modelID)!, { messages: [userMessage('synthetic')] }, {
        ...(level === 'off' ? {} : { reasoning: level }),
        fetch, onPayload: (body) => { payload = body as Record<string, unknown>; throw new Error('stop before send'); },
      }).result();
      expect(fetch).not.toHaveBeenCalled();
      expect(payload).toMatchObject({ model: modelID, max_tokens: 8_000, thinking: { type: level === 'off' ? 'disabled' : 'enabled' } });
      for (const key of ['reasoning_effort', 'enable_thinking', 'store', 'max_completion_tokens']) expect(payload, key).not.toHaveProperty(key);
      expect(payload!.temperature).toBe(name === 'm1' ? 0.2 : undefined);
    });

  it('deepseek：多輪工具歷史的 assistant 訊息一律帶 reasoning_content（有推理回送原文，沒有則為空字串）', async () => {
    vi.stubEnv('PI_OFFLINE', '1');
    const loaded = translatePiConfig(readExample('deepseek'), EXAMPLE_ENV);
    for (const [key, value] of Object.entries(loaded.environment)) vi.stubEnv(key, value);
    const { providerID, modelID } = parseModelRef(loaded.model);
    const runtime = await ModelRuntime.create(managedModelRuntimeOptions());
    runtime.registerProvider(providerID, loaded.providers[providerID]!.registration);
    const earlier = (content: AssistantMessage['content']) => answer(content, { provider: providerID, model: modelID, stopReason: 'toolUse' });
    const thought = { type: 'thinking' as const, thinking: 'check the listing first', thinkingSignature: 'reasoning_content' };
    const fetch = vi.fn(async (): Promise<Response> => { throw new Error('offline'); });
    let payload: Record<string, unknown> | undefined;
    await runtime.streamSimple(runtime.getModel(providerID, modelID)!, { messages: [userMessage('synthetic'),
      earlier([thought, callPart('c1')]), toolResult('c1', 'first'), earlier([callPart('c2')]), toolResult('c2', 'second')] },
      { reasoning: 'high', fetch, onPayload: (body) => { payload = body as Record<string, unknown>; throw new Error('stop before send'); } }).result();
    expect(fetch).not.toHaveBeenCalled();
    const sent = payload!.messages as Array<{ role: string; reasoning_content?: string; tool_calls?: unknown[] }>;
    const attempts = sent.filter((message) => message.role === 'assistant');
    expect(attempts.map((message) => message.reasoning_content)).toEqual([thought.thinking, '']);
    for (const message of attempts) expect(message.tool_calls).toHaveLength(1);
    expect(sent.filter((message) => message.role === 'tool')).toHaveLength(2);
    expect(payload).toMatchObject({ thinking: { type: 'enabled' } });
    expect(payload).not.toHaveProperty('reasoning_effort');
  });
});
