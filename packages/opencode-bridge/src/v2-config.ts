import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

/**
 * V15 §3.2(a): external OpenCode configuration admission and the strict v2.5.1 `Config.InfoEncoded` builder.
 * External input (v1 `provider`/`agent` or native v2 `providers`/`agents`) is parsed, scanned, whitelisted and
 * translated key by key; anything that cannot be translated without loss is refused (`blocked_configuration`).
 * Host-owned sections (plugins with the control token, skills, skill policies) are assembled separately afterwards.
 */

/** Node.js setTimeout safe upper bound; larger timer values degrade to 1 ms inside the engine. */
export const PROVIDER_TIMER_MAX_MS = 2_147_483_647;
export const ALLOWED_ADAPTERS: readonly string[] = Object.freeze([
  '@ai-sdk/openai-compatible', '@ai-sdk/openai', '@ai-sdk/anthropic',
  '@opencode/ai/providers/openai-compatible', '@opencode/ai/providers/openai', '@opencode/ai/providers/anthropic'
]);
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** Top-level keys an external (operator-supplied) config may carry; everything else is host-owned or refused. */
export const EXTERNAL_TOP_LEVEL_KEYS: readonly string[] = Object.freeze(['$schema', 'model', 'providers', 'provider', 'agents', 'agent', 'policies', 'enabled_providers', 'disabled_providers']);
const PROVIDER_TIMEOUT_KEYS = ['timeout', 'headerTimeout', 'chunkTimeout'] as const;
const CREDENTIAL_KEY = /^(api[-_]?key|.*[-_]?token|password|secret|authorization|x-api-key)$/i;
const ENV_REFERENCE = /^\{env:[A-Z_][A-Z0-9_]*\}$/;
const ENV_REFERENCE_GLOBAL = /\{env:([A-Z_][A-Z0-9_]*)\}/g;

export interface ModelReliabilityTimeouts { modelRequestTimeoutMs?: number; modelHeaderTimeoutMs?: number; modelStreamIdleTimeoutMs?: number }
export interface ModelRef { providerID: string; modelID: string; variant?: string }
export interface V2Policy { action: string; resource: string; effect: 'allow' | 'deny' }
export interface V2PermissionRule { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }
export interface V2PluginEntry { package: string; options?: Record<string, unknown> }
export type V2Model = Record<string, unknown> & { disabled?: boolean; package?: string; modelID?: string };
export type V2Provider = Record<string, unknown> & { package?: string; settings?: Record<string, unknown>; models?: Record<string, V2Model> };
export type V2Agent = Record<string, unknown> & { model?: string; request?: { body?: Record<string, unknown>; headers?: Record<string, string> }; disabled?: boolean };
/** A v2.5.1 `Config.InfoEncoded` value; `assertV2ConfigStrict` is the authority on its keys. */
export interface V2Config {
  $schema?: string; model?: string; default_agent?: string;
  providers?: Record<string, V2Provider>; agents?: Record<string, V2Agent>;
  policies?: V2Policy[]; permissions?: V2PermissionRule[]; plugins?: Array<string | V2PluginEntry>; skills?: string[];
  [key: string]: unknown;
}
/** Effective model admission computed by the host; `ControlService` enforces it on every `model.call`. */
export interface EffectiveAllowedModels {
  /** provider.use rules in evaluation order (last match wins). */
  readonly providerRules: readonly V2Policy[];
  /** Declared providers: `listed` = only `allowed` model keys; otherwise every model except `denied`. */
  readonly providers: Readonly<Record<string, { readonly listed: boolean; readonly allowed: readonly string[]; readonly denied: readonly string[] }>>;
}
/** Native v2 sections translated from validated external input. */
export interface TranslatedExternalConfig {
  model: string; providers: Record<string, V2Provider>; agents: Record<string, V2Agent>; policies: V2Policy[];
}
export interface LoadedOpenCodeConfig {
  /** The validated external document exactly as written (v1 or v2 key names). */
  config: ExternalOpenCodeConfig;
  /** The same content translated to native v2 sections. */
  v2: TranslatedExternalConfig;
  effectiveAllowedModels: EffectiveAllowedModels;
  secrets: string[];
  environment: Record<string, string>;
}
export type ExternalOpenCodeConfig = Record<string, unknown> & {
  $schema?: string; model: string | { providerID: string; model: string; variant?: string };
  provider?: Record<string, unknown>; providers?: Record<string, unknown>; agent?: Record<string, unknown>; agents?: Record<string, unknown>;
  policies?: V2Policy[]; enabled_providers?: string[]; disabled_providers?: string[];
};

export const blocked = (reason: string) => new Error(`blocked_configuration: ${reason}`);
export const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
export const isProviderTimer = (v: unknown) => v === false || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= PROVIDER_TIMER_MAX_MS);

/** Own, non-reserved lookup: `toString`, `hasOwnProperty`, own-key `__proto__`/`constructor`/`prototype` all miss. */
export function ownEntry<T = unknown>(container: unknown, key: string): T | undefined {
  if (!isPlainObject(container) || RESERVED_KEYS.has(key) || !Object.hasOwn(container, key)) return undefined;
  return container[key] as T;
}
const assertName = (key: string, field: string) => {
  if (key === '' || RESERVED_KEYS.has(key)) throw blocked(`${field} uses a reserved or empty name`);
};

/**
 * `providerID/modelID`, `providerID/modelID#variant` (split at the first `/`, `modelID` may contain `/`, the last `#`
 * separates a non-empty variant) or the v2 object `{ providerID, model, variant? }`. No surrounding whitespace, no
 * empty segment, no reserved name.
 */
export function parseModelRef(model: unknown): ModelRef {
  const bad = () => blocked('model must be provider/model[#variant] or { providerID, model, variant? }');
  let providerID: string, modelID: string, variant: string | undefined;
  if (typeof model === 'string') {
    if (model !== model.trim() || /\s/.test(model)) throw bad();
    const slash = model.indexOf('/');
    if (slash <= 0) throw bad();
    providerID = model.slice(0, slash);
    let rest = model.slice(slash + 1);
    const hash = rest.lastIndexOf('#');
    if (hash !== -1) { variant = rest.slice(hash + 1); rest = rest.slice(0, hash); if (!variant) throw bad(); }
    modelID = rest;
  } else if (isPlainObject(model)) {
    if (Object.keys(model).some(k => !['providerID', 'model', 'variant'].includes(k))) throw bad();
    if (typeof model.providerID !== 'string' || typeof model.model !== 'string') throw bad();
    if (model.variant !== undefined && (typeof model.variant !== 'string' || !model.variant)) throw bad();
    providerID = model.providerID; modelID = model.model; variant = model.variant as string | undefined;
    if ([providerID, modelID, variant ?? 'x'].some(s => s !== s.trim() || /\s/.test(s))) throw bad();
  } else throw bad();
  if (!providerID || providerID.includes('/') || providerID.includes('#')) throw bad();
  if (!modelID || modelID.includes('#') || modelID.split('/').some(segment => segment === '')) throw bad();
  if (variant !== undefined && variant.includes('#')) throw bad();
  if (RESERVED_KEYS.has(providerID) || RESERVED_KEYS.has(modelID)) throw blocked('model uses a reserved name');
  return variant === undefined ? { providerID, modelID } : { providerID, modelID, variant };
}
export const formatModelRef = (ref: ModelRef) => `${ref.providerID}/${ref.modelID}${ref.variant ? `#${ref.variant}` : ''}`;

/** Declared model lookup across v2 `providers` and legacy `provider`, `Object.hasOwn` only. */
export function lookupDeclaredModel(config: unknown, model: unknown): { ref: ModelRef; provider: Record<string, unknown>; model: Record<string, unknown> } | undefined {
  const ref = parseModelRef(model);
  for (const containerKey of ['providers', 'provider']) {
    const provider = ownEntry<unknown>(ownEntry(config, containerKey), ref.providerID);
    const entry = ownEntry<unknown>(ownEntry(provider, 'models'), ref.modelID);
    if (isPlainObject(provider) && isPlainObject(entry)) return { ref, provider, model: entry };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Raw AST scan (MF-03)
// ---------------------------------------------------------------------------------------------------------------

/** Walks every key and string of the parsed document: `{file:` anywhere refuses, credentials must be env references. */
export function scanExternalDocument(document: unknown): { envNames: string[] } {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.includes('{file:')) throw new Error('OpenCode solve config uses env credential references, not file substitution');
      for (const match of value.matchAll(ENV_REFERENCE_GLOBAL)) names.add(match[1]!);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key.includes('{file:')) throw new Error('OpenCode solve config uses env credential references, not file substitution');
      if (CREDENTIAL_KEY.test(key) && (typeof item !== 'string' || !ENV_REFERENCE.test(item))) throw new Error('OpenCode credentials must use an env reference');
      visit(item);
    }
  };
  visit(document);
  return { envNames: [...names] };
}

// ---------------------------------------------------------------------------------------------------------------
// Translation (MF-01, MF-02)
// ---------------------------------------------------------------------------------------------------------------

const assertNameList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item === '')) throw blocked(`${field} must be an array of non-empty strings`);
  return value as string[];
};
const assertAdapter = (value: unknown, layer: 'provider' | 'model') => {
  if (typeof value !== 'string' || !ALLOWED_ADAPTERS.includes(value)) {
    throw blocked(layer === 'provider' ? 'provider adapter is not in the preinstalled OpenCode adapter allowlist' : 'model provider adapter is not in the preinstalled OpenCode adapter allowlist');
  }
  return value;
};
/** Two spellings of one setting: equal values merge, different values refuse. */
const pickSynonym = <T>(path: string, a: [string, T | undefined], b: [string, T | undefined]): T | undefined => {
  if (a[1] !== undefined && b[1] !== undefined && !isDeepStrictEqual(a[1], b[1])) throw blocked(`${path}.${a[0]} and ${path}.${b[0]} disagree`);
  return a[1] !== undefined ? a[1] : b[1];
};
const stringRecord = (value: unknown, field: string): Record<string, string> => {
  if (!isPlainObject(value) || Object.values(value).some(v => typeof v !== 'string')) throw blocked(`${field} must be an object of strings`);
  return { ...value } as Record<string, string>;
};
const plainObject = (value: unknown, field: string): Record<string, unknown> => {
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  return structuredClone(value);
};
const boolean = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') throw blocked(`${field} must be a boolean`);
  return value;
};
const string = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw blocked(`${field} must be a string`);
  return value;
};
const integer = (value: unknown, field: string, min = Number.MIN_SAFE_INTEGER): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw blocked(`${field} must be an integer >= ${min}`);
  return value;
};

function validateTimers(settings: Record<string, unknown>, field: string): void {
  for (const key of PROVIDER_TIMEOUT_KEYS) {
    if (Object.hasOwn(settings, key) && !isProviderTimer(settings[key])) throw blocked(`${field}.${key} must be false or an integer 1..${PROVIDER_TIMER_MAX_MS}`);
  }
}

const PROVIDER_COMPATIBILITY_KEYS = ['reasoningField', 'requireReasoning', 'maxTokensField', 'requireFinishReason', 'requireAssistantAfterTool', 'supportsPromptCacheKey', 'streamUsage', 'cacheFormat', 'requireSignature', 'mediaInput'];
const MODEL_COMPATIBILITY_KEYS = [...PROVIDER_COMPATIBILITY_KEYS, 'supportsThinkingBlockBinding', 'supportsEffortUpdates', 'supportsSystemUpdates'];
const CAPABILITY_KEYS = ['tools', 'freeform', 'input', 'output', 'temperature', 'reasoning'];
const LIMIT_KEYS = ['context', 'input', 'output'];

function compatibility(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  const out = plainObject(value, field);
  for (const key of Object.keys(out)) if (!keys.includes(key)) throw blocked(`${field}.${key} is not a v2 compatibility key`);
  return out;
}
function reasoning(value: unknown, field: string): Record<string, unknown> {
  const out = plainObject(value, field);
  if (typeof out.supported !== 'boolean') throw blocked(`${field}.supported must be a boolean`);
  const allowed = out.supported ? ['supported', 'toggle', 'effort', 'budget'] : ['supported'];
  for (const key of Object.keys(out)) if (!allowed.includes(key)) throw blocked(`${field}.${key} is not a v2 reasoning key`);
  return out;
}
function capabilities(value: unknown, field: string): Record<string, unknown> {
  const out = plainObject(value, field);
  for (const key of Object.keys(out)) if (!CAPABILITY_KEYS.includes(key)) throw blocked(`${field}.${key} is not a v2 capability key`);
  if (out.tools !== undefined) boolean(out.tools, `${field}.tools`);
  if (out.temperature !== undefined) boolean(out.temperature, `${field}.temperature`);
  if (out.reasoning !== undefined) out.reasoning = reasoning(out.reasoning, `${field}.reasoning`);
  return out;
}
function limit(value: unknown, field: string): Record<string, number> {
  const out = plainObject(value, field);
  for (const [key, item] of Object.entries(out)) {
    if (!LIMIT_KEYS.includes(key)) throw blocked(`${field}.${key} is not a v2 limit key`);
    integer(item, `${field}.${key}`);
  }
  return out as Record<string, number>;
}

/** Model keys copied unchanged into v2 (after shape checks); v1 spellings are translated, anything else refuses. */
const MODEL_NATIVE_KEYS = ['modelID', 'type', 'family', 'name', 'releaseDate', 'compatibility', 'package', 'settings', 'headers', 'body', 'capabilities', 'variants', 'cost', 'disabled', 'limit'];
const MODEL_V1_KEYS = ['id', 'provider', 'reasoning', 'tool_call', 'interleaved'];

function translateModel(raw: unknown, field: string): V2Model {
  if (!isPlainObject(raw)) throw blocked(`${field} must be an object`);
  for (const key of Object.keys(raw)) if (!MODEL_NATIVE_KEYS.includes(key) && !MODEL_V1_KEYS.includes(key)) throw blocked(`${field}.${key} is unknown or cannot be translated to OpenCode v2 without loss`);
  const out: V2Model = {};
  for (const key of ['type', 'family', 'name', 'releaseDate'] as const) if (raw[key] !== undefined) out[key] = string(raw[key], `${field}.${key}`);
  let v1Package: string | undefined;
  if (raw.provider !== undefined) {
    if (!isPlainObject(raw.provider)) throw blocked(`${field}.provider must be an object`);
    for (const key of Object.keys(raw.provider)) if (key !== 'npm') throw blocked(`${field}.provider.${key} cannot be translated to OpenCode v2 without loss`);
    if (raw.provider.npm !== undefined) v1Package = assertAdapter(raw.provider.npm, 'model');
  }
  if (raw.package !== undefined) assertAdapter(raw.package, 'model');
  const pkg = pickSynonym(field, ['package', raw.package as string | undefined], ['provider.npm', v1Package]);
  if (pkg !== undefined) out.package = pkg;
  const modelID = pickSynonym(field, ['modelID', raw.modelID === undefined ? undefined : string(raw.modelID, `${field}.modelID`)], ['id', raw.id === undefined ? undefined : string(raw.id, `${field}.id`)]);
  if (modelID !== undefined) out.modelID = modelID;
  const caps = raw.capabilities === undefined ? {} : capabilities(raw.capabilities, `${field}.capabilities`);
  if (raw.reasoning !== undefined) {
    const supported = boolean(raw.reasoning, `${field}.reasoning`);
    const native = caps.reasoning as { supported?: boolean } | undefined;
    if (native && native.supported !== supported) throw blocked(`${field}.capabilities.reasoning and ${field}.reasoning disagree`);
    if (!native) caps.reasoning = { supported };
  }
  if (raw.tool_call !== undefined) caps.tools = pickSynonym(field, ['capabilities.tools', caps.tools as boolean | undefined], ['tool_call', boolean(raw.tool_call, `${field}.tool_call`)]);
  const compat = raw.compatibility === undefined ? {} : compatibility(raw.compatibility, `${field}.compatibility`, MODEL_COMPATIBILITY_KEYS);
  if (raw.interleaved !== undefined) {
    if (!isPlainObject(raw.interleaved) || Object.keys(raw.interleaved).some(k => k !== 'field') || typeof raw.interleaved.field !== 'string' || !raw.interleaved.field) {
      throw blocked(`${field}.interleaved must be { field } to translate to compatibility.reasoningField`);
    }
    compat.reasoningField = pickSynonym(field, ['compatibility.reasoningField', compat.reasoningField as string | undefined], ['interleaved.field', raw.interleaved.field]);
  }
  if (Object.keys(caps).length) out.capabilities = caps;
  if (Object.keys(compat).length) out.compatibility = compat;
  if (raw.settings !== undefined) out.settings = plainObject(raw.settings, `${field}.settings`);
  if (raw.headers !== undefined) out.headers = stringRecord(raw.headers, `${field}.headers`);
  if (raw.body !== undefined) out.body = plainObject(raw.body, `${field}.body`);
  if (raw.limit !== undefined) out.limit = limit(raw.limit, `${field}.limit`);
  if (raw.disabled !== undefined) out.disabled = boolean(raw.disabled, `${field}.disabled`);
  if (raw.variants !== undefined) {
    if (!Array.isArray(raw.variants)) throw blocked(`${field}.variants must be a v2 array of { id, settings?, headers?, body? }`);
    out.variants = raw.variants.map((variant, index) => {
      const item = plainObject(variant, `${field}.variants[${index}]`);
      for (const key of Object.keys(item)) if (!['id', 'settings', 'headers', 'body'].includes(key)) throw blocked(`${field}.variants[${index}].${key} is not a v2 variant key`);
      string(item.id, `${field}.variants[${index}].id`);
      return item;
    });
  }
  if (raw.cost !== undefined) {
    const costs = Array.isArray(raw.cost) ? raw.cost : [raw.cost];
    for (const [index, cost] of costs.entries()) {
      const item = plainObject(cost, `${field}.cost[${index}]`);
      if (Object.keys(item).some(k => !['tier', 'input', 'output', 'cache'].includes(k)) || item.input === undefined || item.output === undefined) {
        throw blocked(`${field}.cost must use the v2 { input, output, cache?, tier? } shape`);
      }
    }
    out.cost = structuredClone(raw.cost);
  }
  return out;
}

const PROVIDER_NATIVE_KEYS = ['canonical', 'name', 'env', 'package', 'compatibility', 'settings', 'headers', 'body', 'models'];
const PROVIDER_V1_KEYS = ['npm', 'options', 'whitelist', 'blacklist'];

function translateProvider(raw: unknown, field: string): V2Provider {
  if (!isPlainObject(raw)) throw blocked(`${field} must be an object`);
  for (const key of Object.keys(raw)) if (!PROVIDER_NATIVE_KEYS.includes(key) && !PROVIDER_V1_KEYS.includes(key)) throw blocked(`${field}.${key} is unknown or cannot be translated to OpenCode v2 without loss`);
  const out: V2Provider = {};
  if (raw.canonical !== undefined) out.canonical = string(raw.canonical, `${field}.canonical`);
  if (raw.name !== undefined) out.name = string(raw.name, `${field}.name`);
  if (raw.env !== undefined) out.env = assertNameList(raw.env, `${field}.env`);
  if (raw.npm !== undefined) assertAdapter(raw.npm, 'provider');
  if (raw.package !== undefined) assertAdapter(raw.package, 'provider');
  const pkg = pickSynonym(field, ['package', raw.package as string | undefined], ['npm', raw.npm as string | undefined]);
  if (pkg !== undefined) out.package = pkg;
  for (const [key, value] of [['options', raw.options], ['settings', raw.settings]] as const) {
    if (value === undefined) continue;
    if (!isPlainObject(value)) throw blocked(`${field}.${key} must be an object`);
    validateTimers(value, `${field}.${key}`);
  }
  const settings = pickSynonym(field, ['settings', raw.settings as Record<string, unknown> | undefined], ['options', raw.options as Record<string, unknown> | undefined]);
  if (settings !== undefined) out.settings = structuredClone(settings);
  if (raw.compatibility !== undefined) out.compatibility = compatibility(raw.compatibility, `${field}.compatibility`, PROVIDER_COMPATIBILITY_KEYS);
  if (raw.headers !== undefined) out.headers = stringRecord(raw.headers, `${field}.headers`);
  if (raw.body !== undefined) out.body = plainObject(raw.body, `${field}.body`);
  const whitelist = assertNameList(raw.whitelist, `${field}.whitelist`);
  const blacklist = assertNameList(raw.blacklist, `${field}.blacklist`) ?? [];
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) throw blocked(`${field}.models must be an object`);
    const models: Record<string, V2Model> = {};
    for (const [modelKey, model] of Object.entries(raw.models)) {
      assertName(modelKey, `${field}.models`);
      const translated = translateModel(model, `${field}.models.${modelKey}`);
      // whitelist/blacklist: a filtered model is disabled; nothing later may re-enable it.
      if ((whitelist && !whitelist.includes(modelKey)) || blacklist.includes(modelKey)) translated.disabled = true;
      models[modelKey] = translated;
    }
    out.models = models;
  }
  if (whitelist || blacklist.length) Object.defineProperty(out, LIST_FILTER, { value: { whitelist, blacklist }, enumerable: false });
  return out;
}
/** Non-enumerable list filter carried from translation to `computeEffectiveAllowedModels`; never serialized. */
const LIST_FILTER = Symbol('ctf.v2.listFilter');

const AGENT_NATIVE_KEYS = ['model', 'request', 'system', 'description', 'mode', 'hidden', 'color', 'steps', 'disabled'];
const AGENT_V1_KEYS = ['options', 'prompt', 'disable'];

export function translateAgent(raw: unknown, field: string): V2Agent {
  if (!isPlainObject(raw)) throw blocked(`${field} must be an object`);
  for (const key of Object.keys(raw)) if (!AGENT_NATIVE_KEYS.includes(key) && !AGENT_V1_KEYS.includes(key)) throw blocked(`${field}.${key} is unknown, host-owned or cannot be translated to OpenCode v2 without loss`);
  const out: V2Agent = {};
  if (raw.model !== undefined) out.model = formatModelRef(parseModelRef(raw.model));
  let request: Record<string, unknown> | undefined;
  if (raw.request !== undefined) {
    request = plainObject(raw.request, `${field}.request`);
    for (const key of Object.keys(request)) if (!['body', 'headers'].includes(key)) throw blocked(`${field}.request.${key} is not a v2 request key`);
    if (request.body !== undefined) plainObject(request.body, `${field}.request.body`);
    if (request.headers !== undefined) stringRecord(request.headers, `${field}.request.headers`);
  }
  if (raw.options !== undefined) plainObject(raw.options, `${field}.options`);
  const body = pickSynonym(field, ['request.body', request?.body as Record<string, unknown> | undefined], ['options', raw.options as Record<string, unknown> | undefined]);
  if (request || body !== undefined) out.request = { ...(request ?? {}), ...(body !== undefined ? { body: structuredClone(body) } : {}) };
  const system = pickSynonym(field, ['system', raw.system === undefined ? undefined : string(raw.system, `${field}.system`)], ['prompt', raw.prompt === undefined ? undefined : string(raw.prompt, `${field}.prompt`)]);
  if (system !== undefined) out.system = system;
  const disabled = pickSynonym(field, ['disabled', raw.disabled === undefined ? undefined : boolean(raw.disabled, `${field}.disabled`)], ['disable', raw.disable === undefined ? undefined : boolean(raw.disable, `${field}.disable`)]);
  if (disabled !== undefined) out.disabled = disabled;
  if (raw.description !== undefined) out.description = string(raw.description, `${field}.description`);
  if (raw.mode !== undefined) {
    if (!['subagent', 'primary', 'all'].includes(raw.mode as string)) throw blocked(`${field}.mode must be subagent|primary|all`);
    out.mode = raw.mode;
  }
  if (raw.hidden !== undefined) out.hidden = boolean(raw.hidden, `${field}.hidden`);
  if (raw.color !== undefined && (typeof raw.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(raw.color))) throw blocked(`${field}.color must be #rrggbb`);
  if (raw.color !== undefined) out.color = raw.color;
  if (raw.steps !== undefined) out.steps = integer(raw.steps, `${field}.steps`, 1);
  return out;
}

/** Translates both spellings of one container; overlapping entries must agree exactly. */
function translateContainer<T>(raw: Record<string, unknown>, v2Key: string, v1Key: string, translate: (value: unknown, field: string) => T): Record<string, T> {
  const out: Record<string, T> = {};
  const seen: Record<string, T> = {};
  for (const key of [v2Key, v1Key]) {
    const container = raw[key];
    if (container === undefined) continue;
    if (!isPlainObject(container)) throw blocked(`${key} must be an object`);
    for (const [name, value] of Object.entries(container)) {
      assertName(name, key);
      const translated = translate(value, `${key}.${name}`);
      if (Object.hasOwn(seen, name)) {
        if (!isDeepStrictEqual(seen[name], translated)) throw blocked(`${v2Key}.${name} and ${v1Key}.${name} disagree`);
        continue;
      }
      seen[name] = translated; out[name] = translated;
    }
  }
  return out;
}

function externalPolicies(value: unknown): V2Policy[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw blocked('policies must be an array');
  return value.map((item, index) => {
    if (!isPlainObject(item) || Object.keys(item).some(k => !['action', 'resource', 'effect'].includes(k))) throw blocked(`policies[${index}] must be { action, resource, effect }`);
    if (item.action !== 'provider.use') throw blocked(`policies[${index}].action: external policies may only use provider.use`);
    if (item.effect !== 'allow' && item.effect !== 'deny') throw blocked(`policies[${index}].effect must be allow or deny`);
    if (typeof item.resource !== 'string' || !item.resource) throw blocked(`policies[${index}].resource must be a non-empty string`);
    return { action: 'provider.use', resource: item.resource, effect: item.effect };
  });
}

/**
 * provider.use rules, ordered for OpenCode v2.5.1 last-match-wins evaluation (empirically verified):
 * - When `enabled_providers` is set: `deny *`, then `allow` for each enabled provider not disabled and not denied by
 *   external policies, then any specific external `deny` rules, then `disabled_providers`.
 * - Otherwise: external `policies` keep their declared last-match-wins order (e.g. `[deny *, allow deepseek]`),
 *   followed by `disabled_providers` so explicit disables always win.
 */
function providerPolicies(enabled: string[] | undefined, disabled: string[], external: V2Policy[]): V2Policy[] {
  const allows = external.filter(p => p.effect === 'allow');
  if (enabled) {
    for (const id of enabled) if (id === '*') throw blocked('enabled_providers cannot contain wildcard "*"');
    for (const allow of allows) if (allow.resource === '*' || !enabled.includes(allow.resource)) throw blocked(`policies allow ${allow.resource} contradicts enabled_providers`);
  }
  for (const id of disabled) if (id === '*') throw blocked('disabled_providers cannot contain wildcard "*"');
  const rules: V2Policy[] = [];
  if (enabled) {
    rules.push({ action: 'provider.use', resource: '*', effect: 'deny' });
    for (const id of enabled) {
      if (!disabled.includes(id) && isProviderAllowedByPolicies(external, id)) rules.push({ action: 'provider.use', resource: id, effect: 'allow' });
    }
    for (const deny of external.filter(p => p.effect === 'deny')) {
      if (deny.resource !== '*' && !rules.some(r => r.resource === deny.resource && r.effect === 'deny')) rules.push(deny);
    }
  } else {
    rules.push(...external);
  }
  // Always append disabled_providers at the tail (never deduplicated against earlier denies, because a later `allow *`
  // in external policies would otherwise re-allow a disabled provider under last-match-wins evaluation).
  for (const id of new Set(disabled)) rules.push({ action: 'provider.use', resource: id, effect: 'deny' });
  return rules;
}

/** Validates an already-parsed external document and translates it to native v2 sections. */
export function translateExternalConfig(document: unknown): { config: ExternalOpenCodeConfig; v2: TranslatedExternalConfig; effectiveAllowedModels: EffectiveAllowedModels } {
  if (!isPlainObject(document)) throw blocked('external OpenCode config must be an object');
  for (const key of Object.keys(document)) {
    if (!EXTERNAL_TOP_LEVEL_KEYS.includes(key)) throw blocked(`top-level key ${JSON.stringify(key)} is not allowed in the external OpenCode config`);
  }
  if (document.$schema !== undefined) string(document.$schema, '$schema');
  if (document.model === undefined || (typeof document.model === 'string' && !document.model.includes('/'))) throw new Error('OpenCode config requires an explicit provider/model');
  const model = formatModelRef(parseModelRef(document.model));
  const enabled = assertNameList(document.enabled_providers, 'enabled_providers');
  const disabled = assertNameList(document.disabled_providers, 'disabled_providers') ?? [];
  const providers = translateContainer(document, 'providers', 'provider', translateProvider);
  const agents = translateContainer(document, 'agents', 'agent', translateAgent);
  const policies = providerPolicies(enabled, disabled, externalPolicies(document.policies));
  const v2: TranslatedExternalConfig = { model, providers, agents, policies };
  return { config: document as ExternalOpenCodeConfig, v2, effectiveAllowedModels: computeEffectiveAllowedModels(v2) };
}

/** Reads, scans, whitelists, translates; credentials resolve from the environment (missing ones block). */
export async function loadOpenCodeConfig(path: string): Promise<LoadedOpenCodeConfig> {
  const raw = await readFile(path, 'utf8');
  let document: unknown;
  try { document = JSON.parse(raw); } catch { throw blocked('external OpenCode config is not valid JSON'); }
  const { envNames } = scanExternalDocument(document);
  const translated = translateExternalConfig(document);
  const environment: Record<string, string> = {};
  for (const name of envNames) {
    const value = process.env[name];
    if (!value) throw new Error(`blocked_external_input: ${name} is missing`);
    environment[name] = value;
  }
  return { ...translated, secrets: Object.values(environment), environment };
}

// ---------------------------------------------------------------------------------------------------------------
// Effective model admission (host side)
// ---------------------------------------------------------------------------------------------------------------

export function computeEffectiveAllowedModels(input: { providers?: Record<string, V2Provider>; policies?: readonly V2Policy[] }): EffectiveAllowedModels {
  const providers: Record<string, { listed: boolean; allowed: string[]; denied: string[] }> = {};
  for (const [providerID, provider] of Object.entries(input.providers ?? {})) {
    const filter = (provider as Record<symbol, { whitelist?: string[]; blacklist: string[] } | undefined>)[LIST_FILTER];
    const models = isPlainObject(provider.models) ? provider.models as Record<string, V2Model> : {};
    const disabledModels = Object.entries(models).filter(([, m]) => m.disabled === true).map(([k]) => k);
    const denied = [...new Set([...disabledModels, ...(filter?.blacklist ?? [])])];
    const listed = !!filter?.whitelist;
    const allowed = listed ? filter!.whitelist!.filter(k => !denied.includes(k)) : [];
    providers[providerID] = Object.freeze({ listed, allowed: Object.freeze(allowed) as string[], denied: Object.freeze(denied) as string[] });
  }
  const providerRules = (input.policies ?? []).filter(p => p.action === 'provider.use').map(p => Object.freeze({ ...p }));
  return Object.freeze({ providerRules: Object.freeze(providerRules), providers: Object.freeze(providers) });
}

export function isProviderAllowedByPolicies(rules: readonly V2Policy[], providerID: string): boolean {
  let allowed = true;
  for (const rule of rules) if (rule.action === 'provider.use' && (rule.resource === '*' || rule.resource === providerID)) allowed = rule.effect === 'allow';
  return allowed;
}

/** Host admission for `model.call`: provider policy, then the declared provider's list filter and disabled models. */
export function isModelAllowedByConfig(effective: EffectiveAllowedModels, model: unknown): boolean {
  let ref: ModelRef;
  try { ref = typeof model === 'object' && model !== null && 'modelID' in model ? parseModelRef({ providerID: (model as ModelRef).providerID, model: (model as ModelRef).modelID }) : parseModelRef(model); }
  catch { return false; }
  if (!isProviderAllowedByPolicies(effective.providerRules, ref.providerID)) return false;
  const provider = ownEntry<EffectiveAllowedModels['providers'][string]>(effective.providers, ref.providerID);
  if (!provider) return true;
  if (provider.denied.includes(ref.modelID)) return false;
  return provider.listed ? provider.allowed.includes(ref.modelID) : true;
}

// ---------------------------------------------------------------------------------------------------------------
// Reliability timers
// ---------------------------------------------------------------------------------------------------------------

/**
 * V3 §2.1.1: a copy of `config` (never mutated) where every explicitly configured limit overrides the matching
 * provider timer of every declared provider, including `false` or larger values: request -> `timeout`,
 * header -> `headerTimeout`, stream idle -> `chunkTimeout`. v2 `providers.<id>.settings` and a legacy
 * `provider.<id>.options` object are both overridden. Limits left unset keep the configured values.
 */
export function applyModelReliabilityToConfig<T extends object>(config: T, reliability: ModelReliabilityTimeouts | undefined): T {
  const overrides: Array<[typeof PROVIDER_TIMEOUT_KEYS[number], number]> = [];
  if (reliability?.modelRequestTimeoutMs !== undefined) overrides.push(['timeout', reliability.modelRequestTimeoutMs]);
  if (reliability?.modelHeaderTimeoutMs !== undefined) overrides.push(['headerTimeout', reliability.modelHeaderTimeoutMs]);
  if (reliability?.modelStreamIdleTimeoutMs !== undefined) overrides.push(['chunkTimeout', reliability.modelStreamIdleTimeoutMs]);
  for (const [, value] of overrides) if (typeof value !== 'number' || !isProviderTimer(value)) throw blocked(`model reliability timeouts must be integers 1..${PROVIDER_TIMER_MAX_MS}`);
  const copy = structuredClone(config) as T & { provider?: unknown; providers?: unknown };
  for (const [containerKey, settingsKey] of [['providers', 'settings'], ['provider', 'options']] as const) {
    const container = copy[containerKey];
    if (!isPlainObject(container)) continue;
    for (const [providerId, provider] of Object.entries(container)) {
      if (!isPlainObject(provider)) continue;
      if (provider[settingsKey] !== undefined && !isPlainObject(provider[settingsKey])) throw blocked(`${containerKey}.${providerId}.${settingsKey} must be an object`);
      if (isPlainObject(provider[settingsKey])) validateTimers(provider[settingsKey], `${containerKey}.${providerId}.${settingsKey}`);
      if (!overrides.length) continue;
      const settings = isPlainObject(provider[settingsKey]) ? provider[settingsKey] : {};
      for (const [key, value] of overrides) settings[key] = value;
      container[providerId] = { ...provider, [settingsKey]: settings };
    }
  }
  return copy;
}

// ---------------------------------------------------------------------------------------------------------------
// Strict v2.5.1 Config.InfoEncoded builder and checker
// ---------------------------------------------------------------------------------------------------------------

export interface V2ServerConfigInput {
  /** Validated external translation (`loadOpenCodeConfig(...).v2` or `translateExternalConfig(...).v2`). */
  external: TranslatedExternalConfig;
  /** Host-owned native v2 base (product config); must not carry providers, model, plugins or default_agent. */
  base?: Record<string, unknown>;
  /** Host-merged agents; replaces `base.agents` when given. External agents are never merged implicitly. */
  agents?: Record<string, V2Agent>;
  plugins?: Array<string | V2PluginEntry>;
  skills?: string[];
  /** Host policies (e.g. `skill.use`), appended after the external provider policies. */
  policies?: V2Policy[];
  defaultAgent?: string;
}

const BASE_FORBIDDEN_KEYS = ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent', 'enabled_providers', 'disabled_providers'];

/** Builds the strict v2 server config: external sections first, host sections assembled after admission. */
export function toV2ServerConfig(input: V2ServerConfigInput): { config: V2Config; effectiveAllowedModels: EffectiveAllowedModels } {
  const base = input.base === undefined ? {} : structuredClone(input.base);
  if (!isPlainObject(base)) throw blocked('base config must be an object');
  for (const key of BASE_FORBIDDEN_KEYS) if (Object.hasOwn(base, key)) throw blocked(`base config must not set ${key}`);
  const providers = structuredClone(input.external.providers);
  // structuredClone drops the list-filter symbol; admission is computed from the original translation.
  const effectiveAllowedModels = computeEffectiveAllowedModels({ providers: input.external.providers, policies: [...input.external.policies, ...(input.policies ?? [])] });
  const config: V2Config = {
    ...base,
    model: input.external.model,
    providers,
    ...(input.agents !== undefined ? { agents: structuredClone(input.agents) } : base.agents !== undefined ? { agents: base.agents as Record<string, V2Agent> } : {}),
    policies: [...input.external.policies, ...(input.policies ?? []).map(p => ({ ...p }))],
    ...(input.plugins !== undefined ? { plugins: structuredClone(input.plugins) } : {}),
    ...(input.skills !== undefined ? { skills: [...input.skills] } : {}),
    ...(input.defaultAgent !== undefined ? { default_agent: input.defaultAgent } : {})
  };
  if (config.agents) {
    for (const [name, agent] of Object.entries(config.agents)) if (agent.model !== undefined) parseModelRef(agent.model);
  }
  assertV2ConfigStrict(config);
  return { config, effectiveAllowedModels };
}

const TOP_LEVEL_V2_KEYS = ['$schema', 'shell', 'model', 'default_agent', 'update', 'share', 'enterprise', 'username', 'timezone', 'automations', 'permissions', 'policies', 'agents', 'snapshots', 'watcher', 'formatter', 'lsp', 'media', 'tool_output', 'mcp', 'compaction', 'skills', 'commands', 'instructions', 'references', 'websearch', 'plugins', 'worktree', 'warming', 'providers', 'identities', 'experimental'];
/** Top-level v2 keys this harness never emits: their nested schemas are not validated here, so they refuse. */
const UNVALIDATED_TOP_LEVEL_KEYS = ['enterprise', 'media', 'mcp', 'commands', 'references', 'worktree', 'warming', 'identities', 'experimental'];
const POLICY_ACTIONS = ['provider.use', 'tool.use', 'experimental.tool.auto', 'experimental.permission.save', 'experimental.server.pair', 'integration.connect', 'integration.use', 'mcp.use', 'skill.use', 'plugin.use', 'websearch.use'];

const onlyKeys = (value: unknown, keys: readonly string[], field: string): Record<string, unknown> => {
  if (!isPlainObject(value)) throw blocked(`${field} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw blocked(`${field}.${key} is not a v2.5.1 Config key`);
  return value;
};
const stringArray = (value: unknown, field: string) => {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw blocked(`${field} must be an array of strings`);
};
const positiveIntegerFields = (value: Record<string, unknown>, field: string) => {
  for (const [key, item] of Object.entries(value)) if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) throw blocked(`${field}.${key} must be a positive integer`);
};

function assertV2Model(value: unknown, field: string): void {
  const model = onlyKeys(value, MODEL_NATIVE_KEYS, field);
  translateModel(model, field); // native keys only reach here; reuses the shape checks
}
function assertV2Provider(value: unknown, field: string): void {
  const provider = onlyKeys(value, PROVIDER_NATIVE_KEYS, field);
  if (provider.package !== undefined) assertAdapter(provider.package, 'provider');
  if (provider.settings !== undefined) { if (!isPlainObject(provider.settings)) throw blocked(`${field}.settings must be an object`); validateTimers(provider.settings, `${field}.settings`); }
  if (provider.compatibility !== undefined) compatibility(provider.compatibility, `${field}.compatibility`, PROVIDER_COMPATIBILITY_KEYS);
  if (provider.headers !== undefined) stringRecord(provider.headers, `${field}.headers`);
  if (provider.body !== undefined) plainObject(provider.body, `${field}.body`);
  if (provider.env !== undefined) stringArray(provider.env, `${field}.env`);
  for (const key of ['canonical', 'name'] as const) if (provider[key] !== undefined) string(provider[key], `${field}.${key}`);
  if (provider.models !== undefined) {
    if (!isPlainObject(provider.models)) throw blocked(`${field}.models must be an object`);
    for (const [name, model] of Object.entries(provider.models)) { assertName(name, `${field}.models`); assertV2Model(model, `${field}.models.${name}`); }
  }
}
function assertRules(value: unknown, field: string, effects: readonly string[], actions?: readonly string[]): void {
  if (!Array.isArray(value)) throw blocked(`${field} must be an array`);
  value.forEach((rule, index) => {
    const item = onlyKeys(rule, ['action', 'resource', 'effect'], `${field}[${index}]`);
    if (typeof item.action !== 'string' || (actions && !actions.includes(item.action))) throw blocked(`${field}[${index}].action is not allowed`);
    if (typeof item.resource !== 'string') throw blocked(`${field}[${index}].resource must be a string`);
    if (!effects.includes(item.effect as string)) throw blocked(`${field}[${index}].effect is not allowed`);
  });
}

/** Recursive key check of the final server config against v2.5.1 `Config.InfoEncoded` (additionalProperties: false). */
export function assertV2ConfigStrict(config: unknown): asserts config is V2Config {
  const top = onlyKeys(config, TOP_LEVEL_V2_KEYS, 'config');
  for (const key of UNVALIDATED_TOP_LEVEL_KEYS) if (Object.hasOwn(top, key)) throw blocked(`config.${key} is not emitted by this harness`);
  for (const key of ['$schema', 'shell', 'default_agent', 'username', 'timezone'] as const) if (top[key] !== undefined) string(top[key], `config.${key}`);
  if (top.model !== undefined) parseModelRef(top.model);
  if (top.update !== undefined && !['disable', 'notify', 'auto'].includes(top.update as string)) throw blocked('config.update must be disable|notify|auto');
  if (top.share !== undefined && !['manual', 'auto', 'disabled'].includes(top.share as string)) throw blocked('config.share must be manual|auto|disabled');
  for (const key of ['automations', 'snapshots'] as const) if (top[key] !== undefined) boolean(top[key], `config.${key}`);
  for (const key of ['lsp', 'formatter'] as const) if (top[key] !== undefined && typeof top[key] !== 'boolean') throw blocked(`config.${key} must be a boolean here`);
  if (top.websearch !== undefined && top.websearch !== false) throw blocked('config.websearch must be false');
  for (const key of ['instructions', 'skills'] as const) if (top[key] !== undefined) stringArray(top[key], `config.${key}`);
  if (top.watcher !== undefined) { const w = onlyKeys(top.watcher, ['ignore'], 'config.watcher'); if (w.ignore !== undefined) stringArray(w.ignore, 'config.watcher.ignore'); }
  if (top.tool_output !== undefined) positiveIntegerFields(onlyKeys(top.tool_output, ['max_lines', 'max_bytes'], 'config.tool_output'), 'config.tool_output');
  if (top.compaction !== undefined) {
    const c = onlyKeys(top.compaction, ['auto', 'background', 'keep', 'buffer'], 'config.compaction');
    for (const key of ['auto', 'background'] as const) if (c[key] !== undefined) boolean(c[key], `config.compaction.${key}`);
    if (c.keep !== undefined) { const keep = onlyKeys(c.keep, ['tokens'], 'config.compaction.keep'); if (keep.tokens !== undefined) integer(keep.tokens, 'config.compaction.keep.tokens', 0); }
    if (c.buffer !== undefined && typeof c.buffer !== 'string' && (typeof c.buffer !== 'number' || !Number.isSafeInteger(c.buffer) || c.buffer < 0)) throw blocked('config.compaction.buffer must be a percent string or a non-negative integer');
  }
  if (top.permissions !== undefined) assertRules(top.permissions, 'config.permissions', ['allow', 'deny', 'ask']);
  if (top.policies !== undefined) assertRules(top.policies, 'config.policies', ['allow', 'deny'], POLICY_ACTIONS);
  if (top.plugins !== undefined) {
    if (!Array.isArray(top.plugins)) throw blocked('config.plugins must be an array');
    top.plugins.forEach((entry, index) => {
      if (typeof entry === 'string') return;
      const item = onlyKeys(entry, ['package', 'options'], `config.plugins[${index}]`);
      string(item.package, `config.plugins[${index}].package`);
      if (item.options !== undefined) plainObject(item.options, `config.plugins[${index}].options`);
    });
  }
  if (top.providers !== undefined) {
    if (!isPlainObject(top.providers)) throw blocked('config.providers must be an object');
    for (const [name, provider] of Object.entries(top.providers)) { assertName(name, 'config.providers'); assertV2Provider(provider, `config.providers.${name}`); }
  }
  if (top.agents !== undefined) {
    if (!isPlainObject(top.agents)) throw blocked('config.agents must be an object');
    for (const [name, agent] of Object.entries(top.agents)) {
      assertName(name, 'config.agents');
      const field = `config.agents.${name}`;
      const item = onlyKeys(agent, [...AGENT_NATIVE_KEYS, 'permissions'], field);
      if (item.permissions !== undefined) assertRules(item.permissions, `${field}.permissions`, ['allow', 'deny', 'ask']);
      const { permissions: _permissions, ...rest } = item;
      translateAgent(rest, field); // native keys only reach here; reuses the shape checks
    }
  }
}
