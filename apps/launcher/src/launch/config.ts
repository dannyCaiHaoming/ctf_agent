// 啟動用的純設定判斷與產品／runtime 設定合併規則：不碰 run 目錄與引擎，集中在這裡方便單獨測試。
import { formatModelRef, isModelAllowedByConfig, lookupDeclaredModel, ownEntry, parseModelRef, type EffectiveAllowedModels } from '@ctf/opencode-bridge';
import { Blocked } from '../blocked.js';
import { ROLES, type Role } from '../control-service.js';
import type { HardeningBudget, ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import { sha256 } from './files.js';

/**
 * Role-compression design §2: product roles whose entry in the product opencode.json `agents` map sets `disabled: true`
 * (V15 v2 key; the v1 spelling `disable: true` is still read so a legacy map can never re-enable a role).
 */
export function extractDisabledRoles(baseAgents: unknown): Role[] {
  if (!isPlainObject(baseAgents)) return [];
  return ROLES.filter(role => {
    const entry = Object.hasOwn(baseAgents, role) ? baseAgents[role] : undefined;
    return isPlainObject(entry) && (entry.disabled === true || entry.disable === true);
  });
}
/** V14: the product ships `static-analyst` disabled; only the budget opt-in removes that marker from this run's agent map. The input is never changed. */
export function applyStaticAnalystOptIn(baseAgents: unknown, budget: { allowParallelStaticAnalysis?: boolean }): unknown {
  if (budget.allowParallelStaticAnalysis !== true || !isPlainObject(baseAgents) || !isPlainObject(baseAgents['static-analyst'])) return baseAgents;
  const { disabled: _disabled, disable: _disable, ...entry } = baseAgents['static-analyst'];
  return { ...baseAgents, 'static-analyst': entry };
}
export const COORDINATOR = 'coordinator';

/** V18: the opt-in hardening fields of a release profile budget, copied only when present so an absent field keeps the existing behaviour. */
export function hardeningBudget(budget: ReleaseProfile['budget']): HardeningBudget {
  const out: HardeningBudget = {};
  for (const key of HARDENING_BUDGET_KEYS) if (budget[key] !== undefined) (out as Record<string, unknown>)[key] = budget[key];
  return out;
}
const HARDENING_BUDGET_KEYS = ['verificationJobReserve', 'solverTurnMaxJobs', 'stagnationMode',
  'roleMaxOutputTokens', 'maxRootContinuations', 'contextPressureWarnRatio', 'contextPressureMinMaxTokens', 'contextClosureMinOutputTokens',
  'solverCheckpointAfterModelCalls', 'solverCheckpointAfterTurnMs', 'solverCheckpointOnCompactionWithoutWorkbook', 'solverCheckpointGraceCalls',
  'heavyReasoningStepMs', 'heavyReasoningStepTokens', 'solverCheckpointHeavyReasoningStreak', 'solverCheckpointHeavyReasoningTotalMs'] as const satisfies ReadonlyArray<keyof HardeningBudget>;

/**
 * V19 Batch 4a: declared model context limits keyed `${providerID}/${modelID}` from the effective config.
 * v2 `providers` wins over legacy `provider`; own-entry lookups only (reserved prototype keys ignored) and only
 * positive safe-integer `limit.context` values are accepted. Missing or illegal values are ignored (fail-closed).
 */
export function extractModelContextLimits(config: unknown): Map<string, number> {
  const limits = new Map<string, number>();
  for (const containerKey of ['providers', 'provider'] as const) {
    const container = ownEntry<unknown>(config, containerKey);
    if (!isPlainObject(container)) continue;
    for (const providerID of Object.keys(container)) {
      const provider = ownEntry<unknown>(container, providerID);
      if (!providerID || !isPlainObject(provider)) continue;
      const models = ownEntry<unknown>(provider, 'models');
      if (!isPlainObject(models)) continue;
      for (const modelID of Object.keys(models)) {
        if (!modelID) continue;
        const model = ownEntry<unknown>(models, modelID);
        if (!isPlainObject(model)) continue;
        const limit = ownEntry<unknown>(model, 'limit');
        const context = ownEntry<unknown>(limit, 'context');
        if (typeof context !== 'number' || !Number.isSafeInteger(context) || context < 1) continue;
        const key = `${providerID}/${modelID}`;
        if (!limits.has(key)) limits.set(key, context);
      }
    }
  }
  return limits;
}

/** V18 WP-P5: effective output limit at or below which a launch warns; the warning never changes the limit itself. */
export const MODEL_OUTPUT_LIMIT_LOW = 8192;
/**
 * V18 WP-P5: `model_output_limit_low` when any active role's effective output limit (declared `limit.output` of its merged model, tightened by
 * `roleMaxOutputTokens`) is at or below MODEL_OUTPUT_LIMIT_LOW. An unknown limit without a role cap never warns.
 */
export function outputLimitWarnings(input: { config: unknown; defaultModel?: unknown; agentModels: Readonly<Record<string, string>>; roles: readonly string[];
  roleMaxOutputTokens?: Readonly<Partial<Record<string, number>>> }): string[] {
  for (const role of input.roles) {
    const limit = declaredOutputLimit(input.config, input.agentModels[role] ?? input.defaultModel);
    const caps = [limit, input.roleMaxOutputTokens?.[role]].filter((v): v is number => v !== undefined);
    if (caps.length && Math.min(...caps) <= MODEL_OUTPUT_LIMIT_LOW) return ['model_output_limit_low'];
  }
  return [];
}
/** Declared `limit.output` of a role's merged model; undefined when the model, the limit or its legality is unknown (never guessed). */
function declaredOutputLimit(config: unknown, model: unknown): number | undefined {
  let declared: ReturnType<typeof lookupDeclaredModel>;
  try { declared = model === undefined ? undefined : lookupDeclaredModel(config, model); } catch { declared = undefined; }
  const limit = isPlainObject(declared?.model.limit) ? (declared!.model.limit as Record<string, unknown>).output : undefined;
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}
/**
 * V20 §4.4: refuses the launch when an active role's declared model output limit is at or below `contextClosureMinOutputTokens`: every request
 * of that role would already count as saturated, so the gate could never tell pressure from configuration. Unknown limits pass. Runs before any engine starts.
 */
export function assertOutputLimitAboveClosureFloor(input: { config: unknown; defaultModel?: unknown; agentModels: Readonly<Record<string, string>>; roles: readonly string[]; minOutputTokens?: number }): void {
  if (input.minOutputTokens === undefined) return;
  for (const role of input.roles) {
    const limit = declaredOutputLimit(input.config, input.agentModels[role] ?? input.defaultModel);
    if (limit !== undefined && limit <= input.minOutputTokens) throw new Blocked(`budget.contextClosureMinOutputTokens (${input.minOutputTokens}) must be below the declared output limit of ${role} (${limit})`);
  }
}

/**
 * Startup-time model admission of a runtime agent override. `config` is the validated external document (v2 `providers`
 * or legacy `provider`, whitelist/blacklist, enabled/disabled providers); `effectiveAllowedModels` is the host admission
 * computed from it. Load-time structure checks stay in `loadOpenCodeConfig`; this runs at startup, before the engine.
 */
export interface AgentModelAllowlist {
  config?: unknown;
  effectiveAllowedModels?: EffectiveAllowedModels;
  /** Legacy fields, still honored when given directly. */
  provider?: unknown;
  enabledProviders?: unknown;
  disabledProviders?: unknown;
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nameList = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Blocked(`runtime config ${field} must be an array of strings`);
  return value as string[];
};

/**
 * Checks a runtime agent model with `parseModelRef` (first `/` splits provider from a model id that may contain `/`;
 * `#variant` allowed) and own-key lookups only (`toString`, `hasOwnProperty`, `__proto__` are never declared models).
 * Disabled providers win over enabled ones; empty enabled/whitelist admit nothing; disabled models refuse.
 */
function assertDeclaredModel(name: string, model: unknown, allowlist: AgentModelAllowlist | undefined): string {
  const where = `runtime config agent.${name}.model`;
  if (typeof model === 'string' && (model === '' || model.trim() !== model)) throw new Blocked(`${where} must be a non-empty provider/model string without surrounding whitespace`);
  let ref: ReturnType<typeof parseModelRef>;
  try { ref = parseModelRef(model); } catch { throw new Blocked(`${where} must be provider/model[#variant]`); }
  const { providerID, modelID } = ref;
  const config = allowlist?.config ?? (allowlist?.provider !== undefined ? { provider: allowlist.provider } : undefined);
  const raw = isPlainObject(config) ? config : {};
  const disabled = nameList(allowlist?.disabledProviders ?? raw.disabled_providers, 'disabled_providers');
  const enabled = nameList(allowlist?.enabledProviders ?? raw.enabled_providers, 'enabled_providers');
  if (disabled?.includes(providerID)) throw new Blocked(`${where} provider ${providerID} is in disabled_providers`);
  if (enabled !== undefined && !enabled.includes(providerID)) throw new Blocked(`${where} provider ${providerID} is not in enabled_providers`);
  let declared: ReturnType<typeof lookupDeclaredModel>;
  try { declared = lookupDeclaredModel(raw, model); } catch { declared = undefined; }
  if (!declared) {
    const providerKnown = ['providers', 'provider'].some(key => isPlainObject(raw[key]) && Object.hasOwn(raw[key] as object, providerID) && isPlainObject((raw[key] as Record<string, unknown>)[providerID]));
    throw new Blocked(providerKnown ? `${where} model ${modelID} is not declared under provider ${providerID}` : `${where} provider ${providerID} is not declared in the runtime config`);
  }
  const whitelist = nameList(declared.provider.whitelist, `provider.${providerID}.whitelist`);
  const blacklist = nameList(declared.provider.blacklist, `provider.${providerID}.blacklist`);
  if (whitelist !== undefined && !whitelist.includes(modelID)) throw new Blocked(`${where} model ${modelID} is not in provider.${providerID}.whitelist`);
  if (blacklist?.includes(modelID)) throw new Blocked(`${where} model ${modelID} is in provider.${providerID}.blacklist`);
  if (declared.model.disabled === true) throw new Blocked(`${where} model ${modelID} is disabled`);
  if (allowlist?.effectiveAllowedModels && !isModelAllowedByConfig(allowlist.effectiveAllowedModels, { providerID, modelID })) throw new Blocked(`${where} model ${modelID} is not admitted by the runtime config`);
  return formatModelRef(ref);
}

/** Keys a runtime agent override may set: `model`, and the request body as v1 `options` or v2 `request.body`. */
const AGENT_OVERRIDE_KEYS = ['model', 'options', 'request'];

/**
 * Runtime config may only set the model and the request body (`options` or `request.body`) of agents the product
 * defines; `request.headers`, `permissions`, `disabled`, `system`, `temperature` and every other key refuse. The body
 * merges over the product's same-name `request.body`; a model must be a provider/model the runtime config declares.
 * Input entries may use either spelling (`agent`/`agents` already merged by the loader); the result is v2 `agents`.
 */
export function mergeAgentOptions(runtimeAgent: unknown, baseAgent: unknown, productAgents: ReadonlySet<string>, allowlist?: AgentModelAllowlist): {
  agent?: Record<string, unknown>; effective: Record<string, Record<string, unknown>>; models: Record<string, string>;
} {
  const effective: Record<string, Record<string, unknown>> = {};
  const models: Record<string, string> = {};
  if (runtimeAgent === undefined) return { effective, models };
  if (!isPlainObject(runtimeAgent)) throw new Blocked('runtime config "agent" must be an object');
  const base = isPlainObject(baseAgent) ? baseAgent : {};
  const agent: Record<string, unknown> = { ...base };
  for (const [name, entry] of Object.entries(runtimeAgent)) {
    if (!productAgents.has(name) || !Object.hasOwn(runtimeAgent, name)) throw new Blocked(`runtime config agent.${name} is not an agent defined by the product`);
    if (!isPlainObject(entry)) throw new Blocked(`runtime config agent.${name} must be an object`);
    const extra = Object.keys(entry).filter(key => !AGENT_OVERRIDE_KEYS.includes(key));
    if (extra.length) throw new Blocked(`runtime config agent.${name} may only set options (request.body) or model; found ${extra.join(', ')}`);
    let requestBody: Record<string, unknown> | undefined;
    if (Object.hasOwn(entry, 'request')) {
      if (!isPlainObject(entry.request)) throw new Blocked(`runtime config agent.${name}.request must be an object`);
      const requestExtra = Object.keys(entry.request).filter(key => key !== 'body');
      if (requestExtra.length) throw new Blocked(`runtime config agent.${name} may only set options (request.body) or model; found ${requestExtra.map(k => `request.${k}`).join(', ')}`);
      if (!isPlainObject(entry.request.body)) throw new Blocked(`runtime config agent.${name}.request.body must be an object`);
      requestBody = entry.request.body;
    }
    if (Object.hasOwn(entry, 'options') && !isPlainObject(entry.options)) throw new Blocked(`runtime config agent.${name}.options must be an object`);
    const options = Object.hasOwn(entry, 'options') ? entry.options as Record<string, unknown> : undefined;
    if (options && requestBody && JSON.stringify(options) !== JSON.stringify(requestBody)) throw new Blocked(`runtime config agent.${name}.options and request.body disagree`);
    const body = options ?? requestBody;
    const hasModel = Object.hasOwn(entry, 'model');
    if (body === undefined && !hasModel) throw new Blocked(`runtime config agent.${name} must set options or model`);
    const model = hasModel ? assertDeclaredModel(name, entry.model, allowlist) : undefined;
    const product = isPlainObject(base[name]) ? base[name] as Record<string, unknown> : {};
    const productRequest = isPlainObject(product.request) ? product.request : {};
    const productBody = isPlainObject(productRequest.body) ? productRequest.body : {};
    const merged = body ? { ...productBody, ...body } : undefined;
    agent[name] = { ...product, ...(merged ? { request: { ...productRequest, body: merged } } : {}), ...(model !== undefined ? { model } : {}) };
    if (merged) effective[name] = merged;
    if (model !== undefined) models[name] = model;
  }
  return { agent, effective, models };
}

/** Product permissions never ask: v2 rule arrays (`effect: 'ask'`) and the legacy object form (`"ask"` values) both refuse. */
export function assertNoAsk(value: unknown): void {
  if (value === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (isPlainObject(value) && value.effect === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
}
/** Runtime fields the product opencode.json must never carry (the launcher alone injects them). */
export const PRODUCT_FORBIDDEN_KEYS = ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent'];
/** Logical stand-in for the host-injected run skill directory in `configSha256` (stable across runs). */
const RUN_SKILLS_ROOT = '<run-skills-root>';
/**
 * R2-06: digest of the effective engine config without run-specific values: `plugin`/`plugins` (control URL and token)
 * are removed and the host-injected skill directory becomes `<run-skills-root>`. Every other config change still changes it.
 */
export function configDigest(config: Record<string, unknown>): string {
  const { plugin: _plugin, plugins: _plugins, ...rest } = config;
  return sha256(JSON.stringify({ ...rest, ...(rest.skills !== undefined ? { skills: [RUN_SKILLS_ROOT] } : {}) }));
}
