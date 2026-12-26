/**
 * 外部 Pi 模型設定的准入與轉換：逐鍵白名單解析，任何無法無損轉換的內容一律 `blocked_configuration`。
 * 憑證只能寫成整值環境變數引用；交給 Pi 的是宿主專屬變數名（`CTF_PI_KEY_n`），內建 provider 讀不到它們，
 * 明文只存在回傳的 `environment`／`secrets`，不進設定、錯誤訊息或磁碟。本模組不讀 `~/.pi/agent`。
 */
import { readFile } from 'node:fs/promises';
import {
  InMemoryCredentialStore, type AnthropicMessagesCompat, type ChatTemplateKwargValue, type ModelCost, type ModelInputModality,
  type ModelThinkingLevel, type OpenAICompletionsCompat, type OpenAIResponsesCompat, type SamplingParams,
  type SamplingParamsByThinkingLevel, type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import type { CreateModelRuntimeOptions, ProviderConfig, ProviderModelConfig } from '@earendil-works/pi-coding-agent';
import type { EffectiveAllowedModels, ModelRef, ProviderPolicy } from './contracts.js';

/** Node.js setTimeout 的上限；更大的值會退化成 1ms。 */
export const PROVIDER_TIMER_MAX_MS = 2_147_483_647;
export type ManagedApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages';
export const MANAGED_APIS: readonly ManagedApi[] = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages']);
export const THINKING_LEVELS: readonly ModelThinkingLevel[] = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const HOST_KEY_PREFIX = 'CTF_PI_KEY_';
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** 每個模型唯一的輸出上限欄位；gate 依它檢查送出的 payload。 */
export type LimitField = 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';
const TOP_LEVEL_KEYS = ['$schema', 'model', 'providers', 'agents', 'policies', 'enabled_providers', 'disabled_providers'];
const PROVIDER_KEYS = ['name', 'api', 'baseUrl', 'apiKey', 'authHeader', 'headers', 'compat', 'timeouts', 'models', 'whitelist', 'blacklist'];
const MODEL_KEYS = ['name', 'api', 'baseUrl', 'reasoning', 'thinkingLevelMap', 'input', 'contextWindow', 'maxTokens', 'cost', 'headers',
  'compat', 'samplingParams', 'samplingParamsByThinkingLevel', 'maxTokensField', 'disabled'];
const TIMEOUT_KEYS = ['requestMs', 'headerMs', 'streamIdleMs'] as const;
/** Pi 對未宣告值的預設；這裡寫明，避免日後預設改變。 */
const DEFAULT_CONTEXT_WINDOW = 128_000, DEFAULT_MAX_TOKENS = 16_384;
const CREDENTIAL_KEY = /^(api[-_]?key|.*[-_]?token|password|secret|authorization|x-api-key)$/i;
const REFERENCE = /^(?:\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** 值會原樣放進 HTTP 標頭：CR、LF、NUL 等控制字元與 Latin-1 以外的字元一律拒絕（TAB 除外）。 */
const UNSAFE_HEADER_VALUE = /[^\t\x20-\x7e\xa0-\xff]/;

export interface ProviderTimeouts { requestMs?: number | false; headerMs?: number | false; streamIdleMs?: number | false }
export interface ModelReliabilityTimeouts { modelRequestTimeoutMs?: number; modelHeaderTimeoutMs?: number; modelStreamIdleTimeoutMs?: number }

export interface PiProvider {
  /** 交給 `ModelRuntime.registerProvider` 的設定；只含准入的模型與宿主專屬變數名。 */
  readonly registration: ProviderConfig;
  readonly limitFields: Readonly<Record<string, LimitField>>;
  readonly timeouts: ProviderTimeouts;
}
export interface PiAgentSettings { readonly model?: string; readonly samplingParams?: SamplingParams }
export interface LoadedPiConfig {
  /** 驗證過的外部文件原樣；只含變數引用，不含憑證值。 */
  readonly config: Record<string, unknown>;
  readonly model: string;
  readonly providers: Readonly<Record<string, PiProvider>>;
  readonly agents: Readonly<Record<string, PiAgentSettings>>;
  readonly effectiveAllowedModels: EffectiveAllowedModels;
  /** 宿主專屬變數名 → 值；只給受管 Worker 的環境。 */
  readonly environment: Readonly<Record<string, string>>;
  /** 宿主專屬變數名 → 來源變數名。 */
  readonly keySources: Readonly<Record<string, string>>;
  /** 所有被引用的值，供輸出遮蔽。 */
  readonly secrets: readonly string[];
}

export const blocked = (reason: string) => new Error(`blocked_configuration: ${reason}`);

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 只查自有且非保留的鍵；`toString`、`__proto__` 之類一律查不到。 */
export function ownEntry<T = unknown>(container: unknown, key: string): T | undefined {
  if (!isPlainObject(container) || RESERVED_KEYS.has(key) || !Object.hasOwn(container, key)) return undefined;
  return container[key] as T;
}

// -- compat 與 samplingParams 的值型別 ------------------------------------------------------------------------------

type Check<T> = (value: unknown) => value is T;
const isFlag: Check<boolean> = (value): value is boolean => typeof value === 'boolean';
const isNumber: Check<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value);
const oneOf = <const T extends string>(...values: T[]): Check<T> => (value): value is T => values.some((item) => item === value);
const isThinkingVariable = oneOf('thinking.budget', 'thinking.effort', 'thinking.enabled');

const isChatTemplateValue: Check<ChatTemplateKwargValue> = (value): value is ChatTemplateKwargValue => {
  if (value === null || typeof value === 'string' || isFlag(value) || isNumber(value)) return true;
  return isPlainObject(value) && Object.keys(value).every((key) => key === '$var' || key === 'omitWhenOff')
    && isThinkingVariable(value.$var) && (value.omitWhenOff === undefined || isFlag(value.omitWhenOff));
};
const isChatTemplateValues: Check<Record<string, ChatTemplateKwargValue>> = (value): value is Record<string, ChatTemplateKwargValue> =>
  isPlainObject(value) && Object.values(value).every(isChatTemplateValue);

const affinityFormat = oneOf('openai', 'openai-nosession', 'openrouter');
const promptCacheKeyMode = oneOf('auto', 'disabled', 'enabled');

/** 鍵與值型別都對照 Pi 1.11.0 的 compat 型別；`satisfies` 讓寫錯的鍵或列舉值在 typecheck 就失敗。 */
type CompatChecks<T> = { readonly [K in keyof T]?: Check<NonNullable<T[K]>> };
const COMPLETIONS_COMPAT = {
  supportsStore: isFlag, supportsDeveloperRole: isFlag, supportsReasoningEffort: isFlag, supportsUsageInStreaming: isFlag,
  supportsFinishReason: isFlag, requiresToolResultName: isFlag, requiresAssistantAfterToolResult: isFlag, requiresNonNullAssistantContent: isFlag,
  requiresToolsWithToolHistory: isFlag, requiresThinkingAsText: isFlag, requiresReasoningContentOnAssistantMessages: isFlag,
  thinkingFormat: oneOf('ant-ling', 'baseten', 'chat-template', 'deepseek', 'openai', 'openrouter', 'qwen', 'qwen-chat-template', 'string-thinking', 'together', 'zai'),
  chatTemplateKwargs: isChatTemplateValues, chatTemplateArgs: isChatTemplateValues, zaiToolStream: isFlag,
  thinkingTokenBudgetField: oneOf('thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens'), supportsThinkingTokenBudget: isFlag,
  supportsOpenAIGrammarTools: isFlag, supportsMidConvoSystemMessages: isFlag, supportsMidConvoToolAdditions: isFlag, supportsStrictMode: isFlag,
  cacheControlFormat: oneOf('anthropic'), sendSessionAffinityHeaders: isFlag, sessionAffinityFormat: affinityFormat, promptCacheKeyMode,
  supportsLongCacheRetention: isFlag, vllmPriority: isNumber,
} satisfies CompatChecks<OpenAICompletionsCompat>;
const RESPONSES_COMPAT = {
  supportsDeveloperRole: isFlag, supportsMidConvoSystemMessages: isFlag, sessionAffinityFormat: affinityFormat, promptCacheKeyMode,
  supportsLongCacheRetention: isFlag, supportsStrictMode: isFlag, supportsOpenAIGrammarTools: isFlag, supportsAdditionalTools: isFlag,
  supportsToolSearch: isFlag, supportsExplicitPromptCacheMode: isFlag, supportsMidConvoEffort: isFlag, supportsMaxOutputTokens: isFlag,
} satisfies CompatChecks<OpenAIResponsesCompat>;
const ANTHROPIC_COMPAT = {
  supportsEagerToolInputStreaming: isFlag, supportsLongCacheRetention: isFlag, sendSessionAffinityHeaders: isFlag,
  sessionAffinityFormat: oneOf('openrouter'), supportsCacheControlOnTools: isFlag, supportsTemperature: isFlag, forceAdaptiveThinking: isFlag,
  allowEmptySignature: isFlag, supportsStrictTools: isFlag, supportsMidConvoEffort: isFlag, supportsMidConvoSystemMessages: isFlag,
  supportsMidConvoToolChanges: isFlag, supportsMessageThreads: isFlag,
} satisfies CompatChecks<AnthropicMessagesCompat>;
/** 不含路由到其他 provider／model 的欄位（會繞過准入），`maxTokensField` 只能寫在模型層。 */
const COMPAT_CHECKS: Record<ManagedApi, Readonly<Record<string, (value: unknown) => boolean>>> = {
  'openai-completions': COMPLETIONS_COMPAT, 'openai-responses': RESPONSES_COMPAT, 'anthropic-messages': ANTHROPIC_COMPAT,
};

/**
 * Pi 最後用 `Object.assign` 把 samplingParams 併進請求主體，能蓋掉任何欄位（路由、工具、上限、用量回報…），
 * 所以只放行純取樣欄位。
 */
const SAMPLING_CHECKS: Readonly<Record<string, (value: unknown) => boolean>> = {
  temperature: isNumber, top_p: isNumber, top_k: Number.isSafeInteger, min_p: isNumber, presence_penalty: isNumber,
  frequency_penalty: isNumber, repetition_penalty: isNumber, seed: Number.isSafeInteger,
  stop: (value) => typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string')),
};

// -- 基本欄位檢查（錯誤訊息只帶欄位路徑，不回顯值） --------------------------------------------------------------

function strictObject(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw blocked(`${field}.${key} is not a supported key`);
  return value;
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw blocked(`${field} must be a non-empty string`);
  return value;
}
function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw blocked(`${field} must be a boolean`);
  return value;
}
function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw blocked(`${field} must be a positive integer`);
  return value;
}
function rate(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw blocked(`${field} must be a non-negative number`);
  return value;
}
function nameList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw blocked(`${field} must be an array of non-empty strings`);
  return value.map((item) => text(item, field));
}
function assertName(name: string, field: string, forbidden: RegExp): void {
  if (RESERVED_KEYS.has(name) || forbidden.test(name)) throw blocked(`${field} uses a reserved or invalid name`);
}
const optional = <T>(value: unknown, read: (value: unknown) => T): T | undefined => (value === undefined ? undefined : read(value));

// -- 憑證掃描 ----------------------------------------------------------------------------------------------------

/** 只認整值引用；回傳來源變數名。前後綴、拼接、`$$`／`$!` 跳脫都不算。 */
function referenceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = REFERENCE.exec(value);
  return match ? match[1] ?? match[2] ?? match[3] : undefined;
}

/** 只有 `apiKey`、`baseUrl` 與 `headers` 的值會解析引用（provider 與 model 兩層）。 */
function isReferencePosition(path: readonly string[]): boolean {
  const [root, , third, , fifth] = path;
  if (root !== 'providers') return false;
  if (path.length === 3) return third === 'apiKey' || third === 'baseUrl';
  if (path.length === 4) return third === 'headers';
  if (third !== 'models') return false;
  return (path.length === 5 && fifth === 'baseUrl') || (path.length === 6 && fifth === 'headers');
}

/**
 * 這些容器的鍵是名稱（provider、model、角色、標頭名），不是欄位名。標頭容器只認 provider 與 model 兩層的
 * `headers`；其他地方叫 `headers` 的物件照常掃描憑證鍵。
 */
function holdsNames(path: readonly string[]): boolean {
  const [root, , third, , fifth] = path;
  if (path.length === 1) return root === 'providers' || root === 'agents';
  if (root !== 'providers') return false;
  if (path.length === 3) return third === 'models' || third === 'headers';
  return path.length === 5 && third === 'models' && fifth === 'headers';
}

/** 遞迴掃描整份文件：`{file:}`、`!` 指令、位置錯誤的引用與非引用的憑證欄位一律拒絕。 */
function scanDocument(value: unknown, path: readonly string[] = []): void {
  if (typeof value === 'string') {
    const field = path.join('.');
    if (value.includes('{file:')) throw blocked(`${field}: file substitution is not allowed`);
    if (value.startsWith('!')) throw blocked(`${field}: command values are not allowed`);
    if (value.includes('{env:') && !isReferencePosition(path)) throw blocked(`${field}: env references only work in apiKey, baseUrl and headers`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((item, index) => scanDocument(item, [...path, String(index)])); return; }
  if (!isPlainObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const child = [...path, key];
    if (key.includes('{file:')) throw blocked(`${path.join('.') || 'config'}: file substitution is not allowed`);
    if (!holdsNames(path) && CREDENTIAL_KEY.test(key) && !(isReferencePosition(child) && referenceName(item) !== undefined)) {
      throw blocked(`${child.join('.')}: credentials must be a whole env reference in apiKey or headers`);
    }
    scanDocument(item, child);
  }
}

// -- 環境變數 ----------------------------------------------------------------------------------------------------

class HostEnvironment {
  readonly environment: Record<string, string> = {};
  readonly keySources: Record<string, string> = {};
  readonly #values = new Set<string>();
  readonly #aliases = new Map<string, string>();

  constructor(private readonly source: Readonly<Record<string, string | undefined>>) {}

  /** 整值引用解析成來源變數名，並確認來源有值。 */
  require(value: unknown, field: string): string {
    const name = referenceName(value);
    if (name === undefined) throw blocked(`${field} must be a whole env reference ($VAR, \${VAR} or {env:VAR})`);
    if (name.startsWith('CTF_PI_')) throw blocked(`${field} must not reference a host-owned variable`);
    this.read(name, field);
    return name;
  }

  /** 值會放進 HTTP 標頭（`apiKey` 與 `headers`）時的 `require`。 */
  requireHeaderValue(value: unknown, field: string): string {
    const name = this.require(value, field);
    if (UNSAFE_HEADER_VALUE.test(this.read(name, field))) {
      throw new Error(`blocked_external_input: ${field} resolves to a value that is not allowed in an HTTP header`);
    }
    return name;
  }

  read(name: string, field: string): string {
    const value = this.source[name];
    // 只報欄位路徑：誤寫成 `$…` 的字面密碼會把其中一段當成變數名。
    if (!value?.trim()) throw new Error(`blocked_external_input: ${field} references a missing or empty variable`);
    this.#values.add(value);
    return value;
  }

  /** 回傳 Pi 要解析的 `$CTF_PI_KEY_n`；同一來源變數共用一個專屬名。 */
  alias(name: string): string {
    let host = this.#aliases.get(name);
    if (host === undefined) {
      host = `${HOST_KEY_PREFIX}${this.#aliases.size}`;
      this.#aliases.set(name, host);
      this.keySources[host] = name;
      this.environment[host] = this.read(name, host);
    }
    return `$${host}`;
  }

  aliasHeaders(headers: Readonly<Record<string, string>>): { headers?: Record<string, string> } {
    const entries = Object.entries(headers).map(([header, name]) => [header, this.alias(name)] as const);
    return entries.length ? { headers: Object.fromEntries(entries) } : {};
  }

  secrets(): string[] {
    return [...this.#values];
  }
}

// -- provider／model 解析 ----------------------------------------------------------------------------------------

/** `headers` 與 `apiKeySource` 存來源變數名，組裝時才換成專屬名。 */
interface ParsedModel {
  id: string; name: string; baseUrl: string | undefined; reasoning: boolean; thinkingLevelMap: ThinkingLevelMap | undefined;
  input: ModelInputModality[]; contextWindow: number; maxTokens: number; cost: ModelCost; headers: Record<string, string>;
  compat: Record<string, unknown>; samplingParams: SamplingParams | undefined;
  samplingParamsByThinkingLevel: SamplingParamsByThinkingLevel | undefined; limitField: LimitField; disabled: boolean;
}
interface ParsedProvider {
  id: string; name: string | undefined; api: ManagedApi; baseUrl: string; apiKeySource: string; authHeader: boolean | undefined;
  headers: Record<string, string>; compat: Record<string, unknown>; timeouts: ProviderTimeouts; models: ParsedModel[];
  listFilter: { whitelist: string[] | undefined; blacklist: string[] };
}

/** baseUrl 不是憑證，Pi 也不解析它：宿主解析引用並驗證，避免把字面引用當網址。 */
function baseUrl(value: unknown, field: string, host: HostEnvironment): string {
  const raw = referenceName(value) === undefined ? text(value, field) : host.read(host.require(value, field), field);
  if (/[${}\s]/.test(raw) || !URL.canParse(raw)) throw blocked(`${field} must be an absolute URL or a whole env reference`);
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw blocked(`${field} must use http or https`);
  if (url.username || url.password || url.search || url.hash) throw blocked(`${field} must not carry credentials, query or fragment`);
  return raw;
}

function headerSources(value: unknown, field: string, host: HostEnvironment): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  return Object.fromEntries(Object.entries(value).map(([header, reference]) => {
    if (!HEADER_NAME.test(header) || RESERVED_KEYS.has(header)) throw blocked(`${field} has an invalid header name`);
    return [header, host.requireHeaderValue(reference, `${field}.${header}`)];
  }));
}

function compatibility(value: unknown, field: string, api: ManagedApi): Record<string, unknown> {
  if (value === undefined) return {};
  const checks = COMPAT_CHECKS[api];
  const compat = strictObject(value, field, Object.keys(checks));
  for (const [key, item] of Object.entries(compat)) if (!checks[key]?.(item)) throw blocked(`${field}.${key} has an unsupported value`);
  if (compat.supportsMaxOutputTokens === false) throw blocked(`${field}.supportsMaxOutputTokens must not be false: every request needs an output cap`);
  return structuredClone(compat);
}

/** 與 Pi 的合併規則一致：模型層覆蓋 provider 層，chat template 物件再併一層。 */
function mergeCompat(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...override };
  for (const key of ['chatTemplateKwargs', 'chatTemplateArgs']) {
    const lower = base[key], upper = override[key];
    if (isPlainObject(lower) && isPlainObject(upper)) merged[key] = { ...lower, ...upper };
  }
  return merged;
}

function samplingParams(value: unknown, field: string): SamplingParams {
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(SAMPLING_CHECKS, key)) throw blocked(`${field}.${key} is not an allowed sampling parameter`);
    if (!SAMPLING_CHECKS[key]?.(item)) throw blocked(`${field}.${key} has an unsupported value`);
  }
  return structuredClone(value);
}

/** Pi 的 anthropic adapter 不套用 samplingParams：靜默忽略會讓宣告與實際請求不一致。 */
function assertSamplingApplies(api: ManagedApi, value: unknown, field: string): void {
  if (api === 'anthropic-messages' && value !== undefined) throw blocked(`${field} is ignored by anthropic-messages`);
}

const isThinkingLevel = (value: string): value is ModelThinkingLevel => THINKING_LEVELS.some((level) => level === value);

function thinkingEntries<T>(value: unknown, field: string, read: (entry: unknown, field: string) => T): Partial<Record<ModelThinkingLevel, T>> {
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  const out: Partial<Record<ModelThinkingLevel, T>> = {};
  for (const [level, entry] of Object.entries(value)) {
    if (!isThinkingLevel(level)) throw blocked(`${field}.${level} is not a thinking level`);
    out[level] = read(entry, `${field}.${level}`);
  }
  return out;
}

function inputModalities(value: unknown, field: string): ModelInputModality[] {
  if (!Array.isArray(value) || !value.length) throw blocked(`${field} must be a non-empty array of "text" or "image"`);
  return [...new Set(value.map((item): ModelInputModality => {
    if (item !== 'text' && item !== 'image') throw blocked(`${field} must be a non-empty array of "text" or "image"`);
    return item;
  }))];
}

function modelCost(value: unknown, field: string): ModelCost {
  const cost = value === undefined ? {} : strictObject(value, field, ['input', 'output', 'cacheRead', 'cacheWrite']);
  const at = (key: string) => (cost[key] === undefined ? 0 : rate(cost[key], `${field}.${key}`));
  return { input: at('input'), output: at('output'), cacheRead: at('cacheRead'), cacheWrite: at('cacheWrite') };
}

/** completions 只能是 `max_tokens`（預設）或 `max_completion_tokens`；其他 API 的欄位固定。 */
function limitFieldOf(value: unknown, field: string, api: ManagedApi): LimitField {
  if (api !== 'openai-completions') {
    if (value !== undefined) throw blocked(`${field} is only configurable for openai-completions`);
    return api === 'openai-responses' ? 'max_output_tokens' : 'max_tokens';
  }
  if (value === undefined || value === 'max_tokens') return 'max_tokens';
  if (value === 'max_completion_tokens') return value;
  throw blocked(`${field} must be max_tokens or max_completion_tokens`);
}

function parseModel(id: string, value: unknown, field: string, api: ManagedApi, host: HostEnvironment): ParsedModel {
  const raw = strictObject(value, field, MODEL_KEYS);
  // 同一 provider 只能有一種 api：gate 依 provider 包裝串流入口。
  if (raw.api !== undefined && raw.api !== api) throw blocked(`${field}.api must match the provider api`);
  assertSamplingApplies(api, raw.samplingParams, `${field}.samplingParams`);
  assertSamplingApplies(api, raw.samplingParamsByThinkingLevel, `${field}.samplingParamsByThinkingLevel`);
  return {
    id,
    name: optional(raw.name, (v) => text(v, `${field}.name`)) ?? id,
    baseUrl: optional(raw.baseUrl, (v) => baseUrl(v, `${field}.baseUrl`, host)),
    reasoning: optional(raw.reasoning, (v) => flag(v, `${field}.reasoning`)) ?? false,
    thinkingLevelMap: optional(raw.thinkingLevelMap, (v) => thinkingEntries(v, `${field}.thinkingLevelMap`, (entry, at) => (entry === null ? null : text(entry, at)))),
    input: optional(raw.input, (v) => inputModalities(v, `${field}.input`)) ?? ['text'],
    contextWindow: optional(raw.contextWindow, (v) => positiveInteger(v, `${field}.contextWindow`)) ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: optional(raw.maxTokens, (v) => positiveInteger(v, `${field}.maxTokens`)) ?? DEFAULT_MAX_TOKENS,
    cost: modelCost(raw.cost, `${field}.cost`),
    headers: headerSources(raw.headers, `${field}.headers`, host),
    compat: compatibility(raw.compat, `${field}.compat`, api),
    samplingParams: optional(raw.samplingParams, (v) => samplingParams(v, `${field}.samplingParams`)),
    samplingParamsByThinkingLevel: optional(raw.samplingParamsByThinkingLevel, (v) => thinkingEntries(v, `${field}.samplingParamsByThinkingLevel`, samplingParams)),
    limitField: limitFieldOf(raw.maxTokensField, `${field}.maxTokensField`, api),
    disabled: optional(raw.disabled, (v) => flag(v, `${field}.disabled`)) ?? false,
  };
}

function providerTimeouts(value: unknown, field: string): ProviderTimeouts {
  if (value === undefined) return {};
  const raw = strictObject(value, field, TIMEOUT_KEYS);
  const out: ProviderTimeouts = {};
  for (const key of TIMEOUT_KEYS) {
    const timer = raw[key];
    if (timer === undefined) continue;
    if (timer !== false && (typeof timer !== 'number' || !Number.isSafeInteger(timer) || timer < 1 || timer > PROVIDER_TIMER_MAX_MS)) {
      throw blocked(`${field}.${key} must be false or an integer 1..${PROVIDER_TIMER_MAX_MS}`);
    }
    out[key] = timer;
  }
  return out;
}

function parseProvider(id: string, value: unknown, host: HostEnvironment): ParsedProvider {
  const field = `providers.${id}`;
  const raw = strictObject(value, field, PROVIDER_KEYS);
  const api = MANAGED_APIS.find((candidate) => candidate === raw.api);
  if (!api) throw blocked(`${field}.api must be one of ${MANAGED_APIS.join(', ')}`);
  if (!isPlainObject(raw.models) || !Object.keys(raw.models).length) throw blocked(`${field}.models must declare at least one model`);
  const models = Object.entries(raw.models).map(([modelID, model]) => {
    assertName(modelID, `${field}.models`, /[#\s]|^\/|\/\/|\/$|^$/);
    return parseModel(modelID, model, `${field}.models.${modelID}`, api, host);
  });
  return {
    id, api, models,
    name: optional(raw.name, (v) => text(v, `${field}.name`)),
    baseUrl: baseUrl(raw.baseUrl, `${field}.baseUrl`, host),
    apiKeySource: host.requireHeaderValue(raw.apiKey, `${field}.apiKey`),
    authHeader: optional(raw.authHeader, (v) => flag(v, `${field}.authHeader`)),
    headers: headerSources(raw.headers, `${field}.headers`, host),
    compat: compatibility(raw.compat, `${field}.compat`, api),
    timeouts: providerTimeouts(raw.timeouts, `${field}.timeouts`),
    listFilter: { whitelist: nameList(raw.whitelist, `${field}.whitelist`), blacklist: nameList(raw.blacklist, `${field}.blacklist`) ?? [] },
  };
}

// -- 政策與准入 --------------------------------------------------------------------------------------------------

function externalPolicies(value: unknown): ProviderPolicy[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw blocked('policies must be an array');
  return value.map((item, index) => {
    const rule = strictObject(item, `policies[${index}]`, ['action', 'resource', 'effect']);
    if (rule.action !== 'provider.use') throw blocked(`policies[${index}].action: external policies may only use provider.use`);
    if (rule.effect !== 'allow' && rule.effect !== 'deny') throw blocked(`policies[${index}].effect must be allow or deny`);
    return { action: rule.action, resource: text(rule.resource, `policies[${index}].resource`), effect: rule.effect };
  });
}

export function isProviderAllowedByPolicies(rules: readonly ProviderPolicy[], providerID: string): boolean {
  let allowed = true;
  for (const rule of rules) if (rule.action === 'provider.use' && (rule.resource === '*' || rule.resource === providerID)) allowed = rule.effect === 'allow';
  return allowed;
}

/**
 * 依序評估、最後命中者為準：有 `enabled_providers` 時先全部拒絕再逐一放行；
 * `disabled_providers` 永遠排在最後，後面的 `allow *` 也不能把它放回來。
 */
function providerRules(enabled: string[] | undefined, disabled: readonly string[], external: readonly ProviderPolicy[]): ProviderPolicy[] {
  if (disabled.includes('*')) throw blocked('disabled_providers cannot contain wildcard "*"');
  const rules: ProviderPolicy[] = [];
  if (enabled) {
    if (enabled.includes('*')) throw blocked('enabled_providers cannot contain wildcard "*"');
    for (const rule of external) {
      if (rule.effect === 'allow' && (rule.resource === '*' || !enabled.includes(rule.resource))) throw blocked(`policies allow ${rule.resource} contradicts enabled_providers`);
    }
    rules.push({ action: 'provider.use', resource: '*', effect: 'deny' });
    for (const id of enabled) if (!disabled.includes(id) && isProviderAllowedByPolicies(external, id)) rules.push({ action: 'provider.use', resource: id, effect: 'allow' });
    for (const rule of external) {
      if (rule.effect === 'deny' && rule.resource !== '*' && !rules.some((item) => item.resource === rule.resource && item.effect === 'deny')) rules.push(rule);
    }
  } else rules.push(...external);
  for (const id of new Set(disabled)) rules.push({ action: 'provider.use', resource: id, effect: 'deny' });
  return rules;
}

/** 已宣告且可用的模型：未停用、通過名單過濾。 */
function admittedModels(provider: ParsedProvider): ParsedModel[] {
  const { whitelist, blacklist } = provider.listFilter;
  return provider.models.filter((model) => !model.disabled && (!whitelist || whitelist.includes(model.id)) && !blacklist.includes(model.id));
}

function effectiveAllowedModels(providers: readonly ParsedProvider[], rules: ProviderPolicy[]): EffectiveAllowedModels {
  const declared = Object.fromEntries(providers.map((provider) => {
    const allowed = admittedModels(provider).map((model) => model.id);
    const denied = provider.models.map((model) => model.id).filter((id) => !allowed.includes(id));
    return [provider.id, Object.freeze({ listed: true, allowed: Object.freeze(allowed), denied: Object.freeze(denied) })];
  }));
  return Object.freeze({ providerRules: Object.freeze(rules.map((rule) => Object.freeze({ ...rule }))), providers: Object.freeze(declared) });
}

/** 控制面在每次 `model.call` 用的准入判定。未宣告的 provider 一律不准（內建 provider 不在受管範圍）。 */
export function isModelAllowedByConfig(effective: EffectiveAllowedModels, model: unknown): boolean {
  let ref: ModelRef;
  try {
    ref = typeof model === 'object' && model !== null && 'modelID' in model && 'providerID' in model
      ? parseModelRef({ providerID: model.providerID, model: model.modelID })
      : parseModelRef(model);
  } catch { return false; }
  if (!isProviderAllowedByPolicies(effective.providerRules, ref.providerID)) return false;
  const provider = ownEntry<EffectiveAllowedModels['providers'][string]>(effective.providers, ref.providerID);
  if (!provider || provider.denied.includes(ref.modelID)) return false;
  return provider.listed ? provider.allowed.includes(ref.modelID) : true;
}

// -- 模型引用 ----------------------------------------------------------------------------------------------------

/**
 * `providerID/modelID`、`providerID/modelID#thinkingLevel`（第一個 `/` 分割，modelID 可含 `/`）
 * 或物件 `{ providerID, model, variant? }`。不允許空白、空段與保留名。
 */
export function parseModelRef(model: unknown): ModelRef {
  const bad = () => blocked('model must be provider/model[#thinkingLevel] or { providerID, model, variant? }');
  let providerID: unknown, modelID: unknown, variant: unknown;
  if (typeof model === 'string') {
    const slash = model.indexOf('/');
    if (slash <= 0) throw bad();
    const hash = model.lastIndexOf('#');
    providerID = model.slice(0, slash);
    modelID = hash > slash ? model.slice(slash + 1, hash) : model.slice(slash + 1);
    variant = hash > slash ? model.slice(hash + 1) : undefined;
  } else if (isPlainObject(model)) {
    if (Object.keys(model).some((key) => !['providerID', 'model', 'variant'].includes(key))) throw bad();
    ({ providerID, model: modelID, variant } = model);
  } else throw bad();
  if (typeof providerID !== 'string' || !providerID || /[/#\s]/.test(providerID)) throw bad();
  if (typeof modelID !== 'string' || /[#\s]/.test(modelID) || modelID.split('/').includes('')) throw bad();
  if (RESERVED_KEYS.has(providerID) || RESERVED_KEYS.has(modelID)) throw blocked('model uses a reserved name');
  if (variant === undefined) return { providerID, modelID };
  if (typeof variant !== 'string' || !isThinkingLevel(variant)) throw blocked(`model variant must be one of ${THINKING_LEVELS.join(', ')}`);
  return { providerID, modelID, variant };
}

export const formatModelRef = (ref: ModelRef) => `${ref.providerID}/${ref.modelID}${ref.variant ? `#${ref.variant}` : ''}`;

/** 外部文件中宣告的模型條目。 */
export function lookupDeclaredModel(config: unknown, model: unknown): { ref: ModelRef; provider: Record<string, unknown>; model: Record<string, unknown> } | undefined {
  const ref = parseModelRef(model);
  const provider = ownEntry(ownEntry(config, 'providers'), ref.providerID);
  const entry = ownEntry(ownEntry(provider, 'models'), ref.modelID);
  return isPlainObject(provider) && isPlainObject(entry) ? { ref, provider, model: entry } : undefined;
}

/** 與 Pi 的 `getSupportedThinkingLevels` 一致：不支援的層級 Pi 會靜默換成別的，所以在設定期拒絕。 */
function supportsThinkingLevel(model: ParsedModel, level: ModelThinkingLevel): boolean {
  if (!model.reasoning) return level === 'off';
  const mapped = model.thinkingLevelMap?.[level];
  if (mapped === null) return false;
  return level === 'xhigh' || level === 'max' ? mapped !== undefined : true;
}

/** 預設與角色指定的模型必須已准入；variant 是思考層級。 */
function usableModel(value: unknown, field: string, providers: readonly ParsedProvider[], allowed: EffectiveAllowedModels): string {
  const ref = parseModelRef(value);
  const model = providers.find((provider) => provider.id === ref.providerID)?.models.find((item) => item.id === ref.modelID);
  if (!model || !isModelAllowedByConfig(allowed, ref)) throw blocked(`${field} is not a declared and admitted model`);
  if (ref.variant !== undefined && isThinkingLevel(ref.variant) && !supportsThinkingLevel(model, ref.variant)) {
    throw blocked(`${field} requests a thinking level the model does not support`);
  }
  return formatModelRef(ref);
}

// -- 組裝 --------------------------------------------------------------------------------------------------------

type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

function modelConfig(provider: ParsedProvider, model: ParsedModel, host: HostEnvironment): ChatModelConfig {
  const compat = mergeCompat(provider.compat, model.compat);
  // 明寫欄位名：Pi 預設會依 baseUrl 猜測，和 gate 檢查的欄位可能不一致。
  if (provider.api === 'openai-completions') compat.maxTokensField = model.limitField;
  return {
    id: model.id, name: model.name, reasoning: model.reasoning, input: model.input, cost: model.cost,
    contextWindow: model.contextWindow, maxTokens: model.maxTokens, compat,
    ...(model.baseUrl !== undefined ? { baseUrl: model.baseUrl } : {}),
    ...(model.thinkingLevelMap !== undefined ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
    ...(model.samplingParams !== undefined ? { samplingParams: model.samplingParams } : {}),
    ...(model.samplingParamsByThinkingLevel !== undefined ? { samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel } : {}),
    ...host.aliasHeaders(model.headers),
  };
}

function providerRegistration(provider: ParsedProvider, models: readonly ParsedModel[], host: HostEnvironment): PiProvider {
  const apiKey = host.alias(provider.apiKeySource);
  return {
    registration: {
      name: provider.name ?? provider.id, baseUrl: provider.baseUrl, apiKey, api: provider.api,
      ...(provider.authHeader !== undefined ? { authHeader: provider.authHeader } : {}),
      ...host.aliasHeaders(provider.headers),
      models: models.map((model) => modelConfig(provider, model, host)),
    },
    limitFields: Object.fromEntries(models.map((model) => [model.id, model.limitField])),
    timeouts: provider.timeouts,
  };
}

function agentSettings(value: unknown, providers: readonly ParsedProvider[], allowed: EffectiveAllowedModels,
  defaultModel: string): Record<string, PiAgentSettings> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw blocked('agents must be an object');
  return Object.fromEntries(Object.entries(value).map(([name, settings]) => {
    assertName(name, 'agents', /^$/);
    const raw = strictObject(settings, `agents.${name}`, ['model', 'samplingParams']);
    const model = optional(raw.model, (v) => usableModel(v, `agents.${name}.model`, providers, allowed));
    const api = providers.find((provider) => provider.id === parseModelRef(model ?? defaultModel).providerID)?.api;
    if (api) assertSamplingApplies(api, raw.samplingParams, `agents.${name}.samplingParams`);
    const sampling = optional(raw.samplingParams, (v) => samplingParams(v, `agents.${name}.samplingParams`));
    return [name, { ...(model !== undefined ? { model } : {}), ...(sampling !== undefined ? { samplingParams: sampling } : {}) }];
  }));
}

/** 驗證已解析的外部文件並轉換；`env` 只用來讀被引用的來源變數。 */
export function translatePiConfig(document: unknown, env: Readonly<Record<string, string | undefined>>): LoadedPiConfig {
  scanDocument(document);
  const top = strictObject(document, 'config', TOP_LEVEL_KEYS);
  if (top.$schema !== undefined) text(top.$schema, '$schema');
  if (top.model === undefined) throw blocked('model is required');
  if (!isPlainObject(top.providers) || !Object.keys(top.providers).length) throw blocked('providers must declare at least one provider');
  const host = new HostEnvironment(env);
  const parsed = Object.entries(top.providers).map(([id, value]) => {
    assertName(id, 'providers', /[/#\s]|^$/);
    return parseProvider(id, value, host);
  });
  const rules = providerRules(nameList(top.enabled_providers, 'enabled_providers'),
    nameList(top.disabled_providers, 'disabled_providers') ?? [], externalPolicies(top.policies));
  const allowed = effectiveAllowedModels(parsed, rules);
  const model = usableModel(top.model, 'model', parsed, allowed);
  const agents = agentSettings(top.agents, parsed, allowed, model);
  const providers = Object.fromEntries(parsed.flatMap((provider) => {
    const models = admittedModels(provider);
    return isProviderAllowedByPolicies(rules, provider.id) && models.length
      ? [[provider.id, providerRegistration(provider, models, host)] as const]
      : [];
  }));
  return {
    config: top, model, providers, agents, effectiveAllowedModels: allowed,
    environment: host.environment, keySources: host.keySources, secrets: host.secrets(),
  };
}

// -- 逾時 --------------------------------------------------------------------------------------------------------

/** release profile 明訂的上限覆蓋每個 provider 的同名逾時（含 `false` 與較大值）；未設定的保留原值。回傳新物件。 */
export function applyModelReliability(providers: Readonly<Record<string, PiProvider>>, reliability: ModelReliabilityTimeouts | undefined): Record<string, PiProvider> {
  const overrides: ProviderTimeouts = {};
  const limits = [
    ['requestMs', reliability?.modelRequestTimeoutMs],
    ['headerMs', reliability?.modelHeaderTimeoutMs],
    ['streamIdleMs', reliability?.modelStreamIdleTimeoutMs],
  ] as const;
  for (const [key, value] of limits) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > PROVIDER_TIMER_MAX_MS) throw blocked(`model reliability timeouts must be integers 1..${PROVIDER_TIMER_MAX_MS}`);
    overrides[key] = value;
  }
  return Object.fromEntries(Object.entries(providers).map(([id, provider]) => [id, { ...provider, timeouts: { ...provider.timeouts, ...overrides } }]));
}

// -- 入口 --------------------------------------------------------------------------------------------------------

export async function loadPiConfig(path: string, env: Readonly<Record<string, string | undefined>> = process.env): Promise<LoadedPiConfig> {
  const source = await readFile(path, 'utf8');
  let document: unknown;
  // 解析錯誤訊息會引用原文，不能往外傳。
  try { document = JSON.parse(source); } catch { throw blocked('external Pi config is not valid JSON'); }
  return translatePiConfig(document, env);
}

/** 受管 `ModelRuntime` 只認宿主註冊的 provider：不讀 `models.json`／`auth.json`，也不上網更新目錄。 */
export function managedModelRuntimeOptions() {
  return { modelsPath: null, allowModelNetwork: false, refreshOnCreate: false, credentials: new InMemoryCredentialStore() } satisfies CreateModelRuntimeOptions;
}
