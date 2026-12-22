import {ExperienceStore} from './experience-store.js';
import {learnEpisodes} from './episode-learning.js';
// Debug/release entry launcher: prepares an isolated run directory, copies product assets, starts
// `opencode serve` through startManagedOpenCode, sends one fixed start message to the coordinator,
// waits for the root session to go idle (or the deadline) and saves state + evidence. It never creates
// child sessions, forwards tool calls or writes follow-up prompts. The control service (control-service.ts) runs in
// this process: the product plugin binds sessions, admits model calls and authorizes tools through a loopback RPC.
//
// Usage: npx tsx apps/launcher/src/launch.ts [--profile <release-profile.json>]
//          [--runs-root <dir>] [--run-id <id>] [--product <dir>] [--deadline-ms <n>]
//          [--experience-db <isolated|path>]
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { applyModelReliabilityToConfig, assertV2ConfigStrict, formatModelRef, isModelAllowedByConfig, loadOpenCodeConfig, lookupDeclaredModel, ownEntry, parseModelRef,
  startManagedOpenCode, toV2ServerConfig, type EffectiveAllowedModels, type NormalizedMessage, type V2Agent, type V2Client, type V2Config, type V2Policy } from '@ctf/opencode-bridge';
import { Blocked } from './blocked.js';
import { prepareRun, type PreparedChallenge } from './run-prep.js';
import { CLEANUP_SDK_TIMEOUT_MS, ControlService, MANAGED_TOOLS, ROLES, summarizeUsage, type Message, type Role, type SessionUsage } from './control-service.js';
import { MAX_TIMER_MS, ModelReliabilityTracker, effectiveModelReliability } from './model-reliability.js';
import { DEPS_MOUNT, TOOL_INVENTORY_PATH } from './job-tools.js';
import { prefetchCrates } from './crate-prefetch.js';
import { prefetchDeps } from './dep-prefetch.js';
import { classifyRootResult, canSettleRoot, trailingContinuableTurns, trailingLengthTurns, type RootResult } from './root-result.js';
import { ProgressLedger } from './progress-ledger.js';
import { startControlRpc } from './control-rpc.js';
import { loadLocalEnv } from '../../cli/src/composition/localEnv.js';
import { loadReleaseProfile, effectiveContext, effectiveDeployment, dispatchReserveFits, type HardeningBudget, type ReleaseProfile } from '../../cli/src/composition/releaseProfile.js';

/** V15: exported v2 messages (`NormalizedMessage`) feed the root classifier unchanged; this fails to compile otherwise. */
export const ROOT_RESULT_ACCEPTS_V2_MESSAGES: NormalizedMessage[] extends Parameters<typeof classifyRootResult>[0] ? true : never = true;

export const ROOT_CONTINUATION_MESSAGE = '上一回合因單次輸出上限中斷，沒有產生可用正文。請依目前進度直接決定下一步：派單、提交，或給出最終報告；不要重複長篇分析。';
const MAX_ROOT_CONTINUATIONS = 2; // consecutive, reset once Root produces a non-length turn
/** V18: continuation of a completed root turn without text, only with an explicit `budget.maxRootContinuations`. */
export const ROOT_EMPTY_CONTINUATION_MESSAGE = '上一回合沒有產生可用正文。請依目前進度直接決定下一步：派單、提交，或給出最終報告；不要重複長篇分析。';
/**
 * V18 WP-P1: whether the root's latest turn takes a host continuation. Absent `maxRootContinuations` keeps the HEAD rule (length only, at most
 * MAX_ROOT_CONTINUATIONS in a row); a configured value counts `length` and empty `stop` turns together and 0 turns both off.
 */
export function rootContinuationTrigger(result: RootResult, messages: Parameters<typeof trailingLengthTurns>[0], maxRootContinuations: number | undefined): 'length' | 'missing_text' | undefined {
  if (!result.completed || !result.assistantMessageID || result.hasError) return undefined;
  if (maxRootContinuations === undefined) return result.finish === 'length' && trailingLengthTurns(messages) <= MAX_ROOT_CONTINUATIONS ? 'length' : undefined;
  const trigger = result.finish === 'length' ? 'length' : result.reason === 'missing_text' ? 'missing_text' : undefined;
  return trigger && maxRootContinuations > 0 && trailingContinuableTurns(messages) <= maxRootContinuations ? trigger : undefined;
}

export const START_MESSAGE = '開始運行。按產品運行約定，由 Coordinator 依據宿主提供的題目資訊組織各活躍角色推進求解。';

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
const COORDINATOR = 'coordinator';
const DEFAULT_PROFILE = fileURLToPath(new URL('../../../config/release-profile.volcano-plan.example.json', import.meta.url));


export interface LaunchOptions {
  profile?: string; runsRoot?: string; runId?: string; product?: string; deadlineMs?: number;
  /** Experience SQLite location: omit for `join(runsRoot, 'experience.sqlite')`, `'isolated'` for `join(runDir, 'state', 'experience.sqlite')`, or a custom path outside the repository and product/. */
  experienceDb?: string;
  /** Run jobs in per-session containers of this tool image (tool image design §4). Required unless `allowHostJobs` is set. */
  toolImage?: string;
  /**
   * Explicit opt-in to run managed jobs directly on the host (no container isolation) when no tool image is given.
   * Without it, a launch with no `toolImage` is refused before anything starts; remote-competition refuses host jobs regardless.
   */
  allowHostJobs?: boolean;
  /** Shared cache of checksum-verified .crate files for the tool image's crate prefetch (design §7). */
  crateCache?: string;
  /** Shared cache of checksum-verified Maven artifacts & allowlisted runtimes (design §7.2). */
  depCache?: string;
  /** Explicit dev opt-in allowing 198.18.0.0/15 TUN fake-IP DNS responses during pre-run prefetch only. */
  allowFakeIpProxy?: boolean;
  /** Explicit HTTP(S) CONNECT proxy URL used only during pre-run dependency prefetch. */
  depProxy?: string;
  /** Override per-runtime total download timeout (ms) during pre-run dependency prefetch. */
  depTimeoutMs?: number;
  /** Test seam: called once after the start message is sent, with the launcher's own SDK client. */
  /** Host-only adapters include nonsecret submission limits; absent limits refuse submission. */
  completionJudges?:Readonly<Record<string,import('./completion-tools.js').CompletionJudge>>;
  onStarted?: (context: { client: V2Client; rootId: string }) => Promise<void>;
  /** V3 §2.1.2 #4: external cancellation. Before start nothing is launched; during startup the engine start is aborted; afterwards the run stops gracefully with `user_cancelled`. */
  signal?: AbortSignal;
}

/** V18: the opt-in hardening fields of a release profile budget, copied only when present so an absent field keeps the existing behaviour. */
export function hardeningBudget(budget: ReleaseProfile['budget']): HardeningBudget {
  const out: HardeningBudget = {};
  for (const key of HARDENING_BUDGET_KEYS) if (budget[key] !== undefined) (out as Record<string, unknown>)[key] = budget[key];
  return out;
}
const HARDENING_BUDGET_KEYS = ['verificationJobReserve', 'solverTurnMaxJobs', 'stagnationMode',
  'roleMaxOutputTokens', 'maxRootContinuations', 'contextPressureWarnRatio', 'contextPressureMinMaxTokens', 'contextClosureMinOutputTokens'] as const satisfies ReadonlyArray<keyof HardeningBudget>;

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

/** V3 §2.1.2 #4: the single stopReason -> run status mapping. */
export function statusForStopReason(reason: string): 'completed' | 'deadline_exceeded' | 'budget_exceeded' | 'cancelled' | 'failed' {
  switch (reason) {
    case 'completed': return 'completed';
    case 'deadline': return 'deadline_exceeded';
    case 'budget': return 'budget_exceeded';
    case 'user_cancelled': return 'cancelled';
    default: return 'failed'; // model_request_timeout, model_stream_stalled, provider_error, error and anything unknown
  }
}
interface Copy { path: string; sha256: string; source: string }

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + sep);

/** realpath of the deepest existing ancestor plus the not-yet-existing tail. */
async function resolveReal(path: string): Promise<string> {
  const absolute = resolve(path);
  const tail: string[] = [];
  let current = absolute;
  while (!existsSync(current)) { tail.unshift(basename(current)); current = dirname(current); }
  return join(await realpath(current), ...tail);
}

function git(cwd: string, ...args: string[]): string | undefined {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; }
}

function parseFrontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

async function listFiles(directory: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Blocked(`product asset contains a symbolic link: ${path}`);
    if (entry.isDirectory()) out.push(...await listFiles(path)); else out.push(path);
  }
  return out;
}

/** Whitelisted assets of one layer: AGENTS.md, agents/*.md and skills/<name>/**. Targets are relative to the config directory. */
export async function collectLayer(layer: string): Promise<Array<{ source: string; target: string }>> {
  const items: Array<{ source: string; target: string }> = [];
  for (const forbidden of ['plugin', 'plugins', 'tool', 'tools', 'command', 'commands']) {
    if (existsSync(join(layer, forbidden))) throw new Blocked(`product layer must not contain ${forbidden}/`);
  }
  if (existsSync(join(layer, 'AGENTS.md'))) items.push({ source: join(layer, 'AGENTS.md'), target: 'AGENTS.md' });
  const agents = join(layer, 'agents');
  if (existsSync(agents)) {
    for (const name of (await readdir(agents)).filter(n => n.endsWith('.md')).sort()) {
      const fields = parseFrontmatter(await readFile(join(agents, name), 'utf8'));
      if (!fields?.description || !fields.mode) throw new Blocked(`agent ${name} needs description and mode frontmatter`);
      items.push({ source: join(agents, name), target: `agents/${name}` });
    }
  }
  const skills = join(layer, 'skills');
  if (existsSync(skills)) {
    for (const entry of (await readdir(skills, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const skillFile = join(skills, entry.name, 'SKILL.md');
      const fields = existsSync(skillFile) ? parseFrontmatter(await readFile(skillFile, 'utf8')) : undefined;
      if (!fields?.name || !fields.description) throw new Blocked(`skill ${entry.name} lacks name/description frontmatter`);
      if (fields.name !== entry.name) throw new Blocked(`skill ${entry.name} frontmatter name "${fields.name}" does not match its directory`);
      for (const file of await listFiles(join(skills, entry.name))) {
        items.push({ source: file, target: join('skills', entry.name, file.slice(join(skills, entry.name).length + 1)) });
      }
    }
  }
  return items;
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

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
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
function assertNoAsk(value: unknown): void {
  if (value === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (isPlainObject(value) && value.effect === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
}
/** Runtime fields the product opencode.json must never carry (the launcher alone injects them). */
const PRODUCT_FORBIDDEN_KEYS = ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent'];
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

export async function launch(options: LaunchOptions): Promise<{ code: number; status: string; runDir?: string }> {
  // Pre-start cancellation: nothing is created or started.
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  // The profile and the effective deadline are checked before the RPC, any directory or any container exists.
  const profile = await loadReleaseProfile(options.profile ?? DEFAULT_PROFILE);
  const deadlineMs = options.deadlineMs ?? profile.budget.wallClockMs;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new Blocked('run deadline must be a positive integer of milliseconds');
  const dispatchReserve = profile.budget.minDispatchRemainingMs;
  if (dispatchReserve !== undefined && !dispatchReserveFits(dispatchReserve, deadlineMs)) throw new Blocked('budget.minDispatchRemainingMs must be below the run deadline');
  // Control service RPC: the handler is attached once the SDK client exists; until then every request is denied.
  let control: ControlService | undefined;
  const rpc = await startControlRpc(async (sessionID, operation, input, signal) => {
    if (!control) throw new Error('control service not ready');
    return control.handle(sessionID, operation, input, signal);
  });
  let closed = false;
  const closeRpc = async () => { if (!closed) { closed = true; await rpc.close(); } };
  try { return await runLaunch(options, profile, deadlineMs, { ...rpc, close: closeRpc }, service => { control = service; }); }
  catch (error) {
    try { await closeRpc(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'launch and RPC cleanup failed'); }
    throw error;
  } finally { await closeRpc(); }
}

async function runLaunch(options: LaunchOptions, profile: ReleaseProfile, deadlineMs: number, rpc: { url: string; token: string; close: () => Promise<void> }, attach: (service: ControlService) => void): Promise<{ code: number; status: string; runDir?: string }> {
  // Cancelled while the profile was loading: still nothing created beyond the RPC, which launch() closes.
  if (options.signal?.aborted) return { code: 1, status: 'cancelled' };
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const productDir = await realpath(resolve(options.product ?? join(repoRoot, 'product')));
  const repoReal = await realpath(repoRoot);
  const mainRepo = git(repoRoot, 'rev-parse', '--git-common-dir');
  const forbiddenRoots = [repoReal, productDir, ...(mainRepo ? [dirname(await realpath(resolve(repoRoot, mainRepo)))] : [])];

  const loaded = await loadOpenCodeConfig(profile.opencode.configPath);

  // 1. Run data location: outside the repository / product, never inside any git work tree; realpath before use.
  const requestedRoot = await resolveReal(options.runsRoot ?? join(homedir(), '.ctf-agent', 'runs'));
  if (forbiddenRoots.some(root => inside(requestedRoot, root)) || git(await nearest(requestedRoot), 'rev-parse', '--show-toplevel')) {
    throw new Blocked('run data root must be outside the repository and product/');
  }
  await mkdir(requestedRoot, { recursive: true });
  const runsRoot = await realpath(requestedRoot);
  const runId = options.runId ?? `run_${randomUUID()}`;
  if (!/^[\w.-]+$/.test(runId)) throw new Blocked('invalid run id');
  const runDir = join(runsRoot, runId);
  const paths = { opencode: join(runDir, 'opencode'), workspace: join(runDir, 'workspace'), state: join(runDir, 'state'), evidence: join(runDir, 'evidence') };

  // 2. OpenCode working directory must be empty or absent, with no .opencode/ at its root.
  if (existsSync(join(paths.opencode, '.opencode'))) throw new Blocked('OpenCode working directory contains .opencode/');
  if (existsSync(paths.opencode) && (await readdir(paths.opencode)).length > 0) throw new Blocked('OpenCode working directory is not empty');
  for (const path of Object.values(paths)) await mkdir(path, { recursive: true });
  const real = Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([k, v]) => [k, await realpath(v)]))) as typeof paths;

  let experienceDbPath: string;
  let experienceDbMode: 'shared' | 'isolated' | 'custom';
  if (options.experienceDb === undefined) {
    experienceDbPath = join(runsRoot, 'experience.sqlite');
    experienceDbMode = 'shared';
  } else {
    const rawExp = options.experienceDb.trim();
    if (!rawExp) throw new Blocked('invalid experience database path');
    if (rawExp === 'isolated') {
      experienceDbPath = join(real.state, 'experience.sqlite');
      experienceDbMode = 'isolated';
    } else {
      const resolvedExp = await resolveReal(rawExp);
      if (forbiddenRoots.some(root => inside(resolvedExp, root)) || git(await nearest(resolvedExp), 'rev-parse', '--show-toplevel')) {
        throw new Blocked('experience database path must be outside the repository and product/');
      }
      await mkdir(dirname(resolvedExp), { recursive: true });
      experienceDbPath = resolvedExp;
      experienceDbMode = 'custom';
    }
  }

  const secrets = [...loaded.secrets, rpc.token];
  const deployment = effectiveDeployment(profile.deployment);
  let callbackToken: string | undefined;

  // 2b. Challenges & deployment guardrails: check before anything is started. A rejection is recorded in evidence/ and rethrown.
  let prepared: PreparedChallenge[];
  try {
    // G §5.5 static HTTP responses: only with an explicit (not defaulted) local-docker mode and an allowed local listener.
    if (profile.budget.allowCallbackHttpStatic === true && (profile.deployment?.mode !== 'local-docker' ||
      deployment.callback?.policy !== 'allowed' || deployment.callback.backend !== 'local-listener')) {
      throw new Blocked('budget.allowCallbackHttpStatic requires an explicit deployment.mode local-docker with an allowed local-listener callback');
    }
    // V12-1 body pacing: same explicit (not defaulted) local-docker requirement.
    if (profile.budget.allowHttpBodyPacing === true && profile.deployment?.mode !== 'local-docker') {
      throw new Blocked('budget.allowHttpBodyPacing requires an explicit deployment.mode local-docker');
    }
    if (deployment.sharedOriginBlocked === true) {
      throw new Blocked('remote-competition blocked: shared platform origin cannot separate management operations');
    }
    if (deployment.teamQuotaEnforced === false) {
      throw new Blocked('remote-competition blocked: competition team hard quota cannot be enforced by in-memory ledger');
    }
    if (deployment.mode === 'remote-competition' && !options.toolImage) {
      throw new Blocked('remote-competition requires an isolated tool-image runner (--tool-image)');
    }
    // Fail closed: model-chosen jobs never fall back to host processes silently.
    if (!options.toolImage && options.allowHostJobs !== true) {
      throw new Blocked('job isolation requires a tool image (--tool-image); pass --allow-host-jobs to run jobs on the host explicitly');
    }
    if (deployment.callback?.policy === 'allowed' && deployment.callback.backend === 'remote-http-oast' && deployment.callback.tokenEnv) {
      const tokenValue = process.env[deployment.callback.tokenEnv];
      if (!tokenValue) throw new Blocked(`missing callback token environment variable: ${deployment.callback.tokenEnv}`);
      callbackToken = tokenValue;
      secrets.push(tokenValue);
    }
    prepared = await prepareRun({ challengesPath: profile.challenges, workspace: real.workspace, evidence: real.evidence, secrets });
  } catch (cause) {
    const reason = String(cause instanceof Error ? cause.message : cause);
    const scrubbed = secrets.reduce((acc, s) => (s ? acc.split(s).join('<redacted>') : acc), reason);
    await writeFile(join(real.evidence, 'run-prep-rejection.json'), JSON.stringify({ reason: scrubbed, at: new Date().toISOString() }, null, 2), { flag: 'wx' });
    throw cause instanceof Blocked ? new Blocked(scrubbed.replace(/^blocked_configuration: /, '')) : cause;
  }

  // 3. Whitelist copy of product assets into <opencode>/config/opencode.
  const configDirectory = join(real.opencode, 'config', 'opencode');
  const targets = new Map<string, string>();
  for (const layer of [productDir, join(productDir, 'opencode')]) {
    for (const item of await collectLayer(layer)) {
      const existing = targets.get(item.target);
      if (existing) throw new Blocked(`shared and specific layers both provide ${item.target}`);
      targets.set(item.target, item.source);
    }
  }
  const baseConfig = JSON.parse(await readFile(join(productDir, 'opencode', 'opencode.json'), 'utf8')) as Record<string, unknown>;
  if (!isPlainObject(baseConfig)) throw new Blocked('product opencode.json must be an object');
  for (const key of PRODUCT_FORBIDDEN_KEYS) {
    if (Object.hasOwn(baseConfig, key)) throw new Blocked(`product opencode.json must not contain runtime field ${key}`);
  }
  // Host-owned v2 sections assembled below; a product copy would be silently replaced, so it refuses instead.
  for (const key of ['skills', 'policies']) {
    if (Object.hasOwn(baseConfig, key)) throw new Blocked(`product opencode.json must not contain host-owned field ${key}`);
  }
  assertNoAsk(baseConfig);
  if (baseConfig.agents !== undefined) baseConfig.agents = applyStaticAnalystOptIn(baseConfig.agents, profile.budget);
  const copies: Copy[] = [];
  for (const [target, source] of [...targets].sort()) {
    const bytes = await readFile(source);
    if (secrets.some(secret => secret && bytes.includes(Buffer.from(secret)))) throw new Blocked(`control credential found in product asset ${target}`);
    const destination = join(configDirectory, target);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
    copies.push({ path: destination, sha256: sha256(bytes), source });
  }
  const productRevision = {
    commit: git(repoRoot, 'rev-parse', 'HEAD') ?? 'unavailable',
    productDirty: (git(repoRoot, 'status', '--porcelain', '--', productDir) ?? '?') !== ''
  };

  // 4. Merge runtime fields and start OpenCode through the managed launcher.
  const productAgents = new Set([...targets.keys()].filter(t => /^agents\/[^/]+\.md$/.test(t)).map(t => basename(t, '.md')));
  const productSkills = [...new Set([...targets.keys()].map(t => /^skills\/([^/]+)\//.exec(t)?.[1]).filter((n): n is string => !!n))].sort();
  // The loader merged `agent`/`agents` (synonym conflicts already refused); only model and request body may be overridden.
  const runtimeAgents = loaded.config.agents !== undefined || loaded.config.agent !== undefined ? loaded.v2.agents : undefined;
  const merged = mergeAgentOptions(runtimeAgents, baseConfig.agents, productAgents, { config: loaded.config, effectiveAllowedModels: loaded.effectiveAllowedModels });
  const pluginPackage = join(repoRoot, 'apps', 'opencode-plugin');
  const toolImage = options.toolImage ? await inspectToolImage(options.toolImage) : undefined;
  if (toolImage) await writeFile(join(real.evidence, 'tool-image.json'), JSON.stringify(toolImage, null, 2), { flag: 'wx' });
  // Design §7: crates & offline web/Java deps prefetched before the run clock starts; failure only skips the mounts.
  const crates = toolImage ? await prefetchCrates({ image: toolImage.id, materials: prepared.map(c => ({ challenge: c.id, dir: c.materialsDir })),
    cacheDir: options.crateCache ?? join(homedir(), '.ctf-agent', 'crate-cache'), stateDir: real.state }) : undefined;
  if (crates) await writeFile(join(real.evidence, 'crate-prefetch.json'), JSON.stringify(crates, null, 2), { flag: 'wx' });
  const deps = toolImage ? await prefetchDeps({ image: toolImage.id, materials: prepared.map(c => ({ challenge: c.id, dir: c.materialsDir })),
    cacheDir: options.depCache ?? join(homedir(), '.ctf-agent', 'dep-cache'), stateDir: real.state,
    ...(options.allowFakeIpProxy ? { allowFakeIpProxy: true } : {}),
    ...(options.depProxy ? { proxyUrl: options.depProxy } : {}),
    ...(options.depTimeoutMs !== undefined ? { runtimeTimeoutMs: options.depTimeoutMs } : {}) }) : undefined;
  const toolMounts = [...(crates?.mounts ?? []), ...(deps?.mounts ?? [])];
  const hasDepsMount = deps?.mounts.some(m => m.target === DEPS_MOUNT || m.target.startsWith(`${DEPS_MOUNT}/`)) ?? false;
  if (deps) {
    await writeFile(join(real.evidence, 'dep-prefetch.json'), JSON.stringify({
      crates: crates ? { result: crates.result, reason: crates.reason, crates: crates.crates, downloaded: crates.downloaded, cacheHits: crates.cacheHits, bytes: crates.bytes, mounts: crates.mounts } : undefined,
      maven: deps.maven,
      runtimes: deps.runtimes,
      mounts: toolMounts,
      errors: deps.errors,
      allowFakeIpProxy: Boolean(options.allowFakeIpProxy),
      depProxyConfigured: Boolean(options.depProxy),
      durationMs: deps.durationMs
    }, null, 2), { flag: 'wx' });
  }
  const toolSummary = toolImage ? formatToolSummary(toolImage.inventory, toolMounts) : undefined;
  // V15: strict v2.5.1 server config. External sections are translated by the loader; plugins, skills and skill policies
  // are host-owned: every skill is denied, then each product CTF skill is allowed (last match wins, as in v2-config).
  const skillPolicies: V2Policy[] = [{ action: 'skill.use', resource: '*', effect: 'deny' },
    ...productSkills.map(name => ({ action: 'skill.use', resource: name, effect: 'allow' as const }))];
  const { agents: _productAgentMap, ...productBase } = baseConfig;
  const built = toV2ServerConfig({ external: loaded.v2, base: productBase,
    agents: (merged.agent ?? baseConfig.agents ?? {}) as Record<string, V2Agent>,
    plugins: [{ package: pluginPackage, options: { controlUrl: rpc.url, controlToken: rpc.token, tools: MANAGED_TOOLS, ...(toolImage ? { toolInventory: TOOL_INVENTORY_PATH, ...(toolSummary ? { toolSummary } : {}) } : {}) } }],
    skills: [join(configDirectory, 'skills')], policies: skillPolicies, defaultAgent: COORDINATOR });
  const config: V2Config = applyModelReliabilityToConfig(built.config, profile.budget);
  assertV2ConfigStrict(config);
  const effectiveAllowedModels = built.effectiveAllowedModels;
  const runModel = loaded.v2.model;
  assertOutputLimitAboveClosureFloor({ config, defaultModel: runModel, agentModels: merged.models, minOutputTokens: profile.budget.contextClosureMinOutputTokens,
    roles: ROLES.filter(role => productAgents.has(role) && !extractDisabledRoles(baseConfig.agents).includes(role) && (role !== 'static-analyst' || profile.budget.allowParallelStaticAnalysis === true)) });
  const timeline: Array<{ t: number; event: string; detail?: unknown }> = [];
  const t0 = Date.now();
  const mark = (event: string, detail?: unknown) => timeline.push({ t: Date.now() - t0, event, ...(detail === undefined ? {} : { detail }) });
  const scrub = (text: string) => secrets.reduce((acc, s) => (s ? acc.split(s).join('<redacted>') : acc), text);
  const progress = new ProgressLedger({ directory: runDir, runId, redactions: secrets, startedAt: t0 });
  await progress.initialize();
  const experience = new ExperienceStore(experienceDbPath,secrets);
  // Cancelled after preparation but before (or during) engine startup: a minimal cancelled record, no OpenCode left running.
  const cancelledBeforeStart = async (phase: 'before_start' | 'startup') => {
    experience.close();
    mark('user_cancelled', { phase });
    const reliability = new ModelReliabilityTracker(effectiveModelReliability(profile.budget));
    await writeFile(join(real.evidence, 'model-calls.json'), '[]', { flag: 'wx' }).catch(() => undefined);
    await writeFile(join(real.state, 'run.json'), scrub(JSON.stringify({ runId, status: 'cancelled', stopReason: 'user_cancelled', opencodeStarted: false, deadlineMs,
      model: runModel, budget: profile.budget, modelReliability: reliability.summary('cancelled', 'user_cancelled'), paths: real, timeline }, null, 2)), { flag: 'wx' });
    return { code: 1, status: 'cancelled', runDir };
  };
  if (options.signal?.aborted) return cancelledBeforeStart('before_start');
  const controller = new AbortController();
  // Startup only: an external cancel kills the starting engine. Detached once started, so a later cancel stops gracefully instead.
  const forwardStartupAbort = () => controller.abort();
  options.signal?.addEventListener('abort', forwardStartupAbort, { once: true });
  mark('start', { runId, deadlineMs });
  let engine: Awaited<ReturnType<typeof startManagedOpenCode>>;
  try {
    engine = await startManagedOpenCode({ directory: real.opencode, config, environment: loaded.environment,
      binaryPath: profile.opencode.binaryPath, signal: controller.signal, expectedPluginPaths: [pluginPackage] });
  } catch (error) {
    options.signal?.removeEventListener('abort', forwardStartupAbort);
    if (options.signal?.aborted) return cancelledBeforeStart('startup');
    experience.close(); throw error;
  }
  options.signal?.removeEventListener('abort', forwardStartupAbort);
  if (controller.signal.aborted) { try { await engine.close(); } catch { /* already stopped by the startup abort */ } return cancelledBeforeStart('startup'); }
  mark('opencode_started', { version: engine.version });
  const client = engine.client;
  let rootId = '';
  let status = 'completed';
  let rootResult: RootResult = classifyRootResult([]);
  let frozenRootResult = false;
  let preStopRootError = false;
  let rootContinuations = 0;
  let lastContinuedAssistant = '';
  const observeRoot = (messages: Parameters<typeof classifyRootResult>[0]) => {
    preStopRootError ||= messages.some(m => m.info.role === 'assistant' && !!m.info.error);
    return classifyRootResult(messages);
  };
  const sessionIds = new Set<string>();
  const deadlineAt = Date.now() + deadlineMs; // one deadline for the launcher loop and for every binding's expiry
  const context = effectiveContext(profile.context);
  const disabledRoles = extractDisabledRoles(baseConfig.agents);
  const modelContextLimits = extractModelContextLimits(config);
  const control = new ControlService({ context, disabledRoles, experienceStore:experience, completionJudges:options.completionJudges, client, runId, effectiveAllowedModels, budget: { maxModelCalls: profile.budget.maxSteps, maxObservableTokens: profile.budget.maxObservableTokens, maxToolJobs: profile.budget.maxToolJobs,
    reconMaxModelCalls: profile.budget.reconMaxModelCalls, reconClosureReserve: profile.budget.reconClosureReserve,
    httpRatePerSecond: profile.budget.httpRatePerSecond, httpBurst: profile.budget.httpBurst, maxHttpHops: profile.budget.maxHttpHops, allowHttpBatch: profile.budget.allowHttpBatch, allowHttpBodyPacing: profile.budget.allowHttpBodyPacing, allowCallbackRespond: profile.budget.allowCallbackRespond,
    allowCallbackHttpStatic: profile.budget.allowCallbackHttpStatic, callbackMaxActivePerSession: profile.budget.callbackMaxActivePerSession,
    targetUnreachableRefusals: profile.budget.targetUnreachableRefusals, targetUnreachableSpanMs: profile.budget.targetUnreachableSpanMs,
    solverStagnationThreshold: profile.budget.solverStagnationThreshold, solverClosureReserveMs: profile.budget.solverClosureReserveMs,
    solverClosureAfterModelCalls: profile.budget.solverClosureAfterModelCalls, solverClosureNoCandidateReserveMs: profile.budget.solverClosureNoCandidateReserveMs,
    solverClosureAfterTurnMs: profile.budget.solverClosureAfterTurnMs,
    solverClosureGraceCalls: profile.budget.solverClosureGraceCalls, solverClosureGraceMs: profile.budget.solverClosureGraceMs,
    modelRequestTimeoutMs: profile.budget.modelRequestTimeoutMs, modelHeaderTimeoutMs: profile.budget.modelHeaderTimeoutMs,
    modelStreamIdleTimeoutMs: profile.budget.modelStreamIdleTimeoutMs, maxProviderRetries: profile.budget.maxProviderRetries,
    ...(profile.budget.maxChildReliabilityStops !== undefined ? { maxChildReliabilityStops: profile.budget.maxChildReliabilityStops } : {}),
    ...(profile.budget.requireVerification !== undefined ? { requireVerification: profile.budget.requireVerification } : {}),
    minDispatchRemainingMs: profile.budget.minDispatchRemainingMs, allowAsyncJobs: profile.budget.allowAsyncJobs,
    allowParallelStaticAnalysis: profile.budget.allowParallelStaticAnalysis, staticAnalystMaxModelCalls: profile.budget.staticAnalystMaxModelCalls,
    allowCriticSettledOutputRead: profile.budget.allowCriticSettledOutputRead, allowIsolationSalvageSummary: profile.budget.allowIsolationSalvageSummary,
    ...hardeningBudget(profile.budget) },
    expiresAt: deadlineAt, workdir: real.opencode, skillRoot: join(configDirectory, 'skills'), challenges: prepared, redactions: secrets, onAudit: record => progress.append(record),
    // Raw profile deployment: ControlService keeps an omitted `mode` apart from its defaulted value.
    deployment: profile.deployment, ...(callbackToken ? { callbackToken } : {}),
    ...(modelContextLimits.size ? { modelContextLimits } : {}),
    ...(toolImage ? {
      toolImage: toolImage.id,
      ...(toolMounts.length ? { toolMounts } : {}),
      ...(hasDepsMount ? { toolEnv: { CTF_DEPS: DEPS_MOUNT } } : {})
    } : {}) });
  attach(control);
  const outputWarnings = outputLimitWarnings({ config, defaultModel: runModel, agentModels: merged.models, roleMaxOutputTokens: profile.budget.roleMaxOutputTokens,
    roles: ROLES.filter(role => productAgents.has(role) && !disabledRoles.includes(role) && (role !== 'static-analyst' || profile.budget.allowParallelStaticAnalysis === true)) });
  const startupWarnings = [...control.callbackSnapshot().warnings, ...outputWarnings];
  if (startupWarnings.length) mark('startup_warning', { warnings: startupWarnings });
  const fail = (event: string, cause: unknown) => { status = 'failed'; mark(event, scrub(String(cause))); };
  const save = async (path: string, value: unknown) => {
    try { await writeFile(path, scrub(JSON.stringify(value, null, 2)), { flag: 'wx' }); }
    catch (cause) { fail('evidence_write_error', `${path}: ${String(cause)}`); }
  };
  const learningInputErrors:Array<{phase:string;at:number;status:'pending';error:string}>=[];
  let learningSummary:{status:string;inputErrors:typeof learningInputErrors}={status:'pending',inputErrors:learningInputErrors};
  const learningFailure=(phase:string,cause:unknown)=>{
    const detail={phase,at:Date.now(),status:'pending' as const,error:scrub(String(cause))};learningInputErrors.push(detail);mark('learning_input_error',detail);
  };
  const saveLearning=async(path:string,value:unknown)=>{
    try{await writeFile(path,scrub(JSON.stringify(value,null,2)),{flag:'wx'});}
    catch(cause){learningFailure('evidence:'+basename(path),cause);learningSummary.status='pending';}
  };
  let eagerLearningFailed=false;
  const enumerated = new Set<string>();
  const descendants = async (id: string): Promise<void> => {
    if (enumerated.has(id)) return;
    enumerated.add(id);
    try {
      const children = (await client.session.children({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
      if (!children) throw new Error('children unavailable');
      for (const child of children) sessionIds.add(child.id);
      for (const child of children) await descendants(child.id);
    } catch (cause) { fail('session_enumeration_error', `${id}: ${String(cause)}`); }
  };
  // Main-flow SDK calls and waits follow loopController: an external cancel or the deadline interrupts any blocked call,
  // which then goes through the graceful stop below. Cleanup/export calls use their own bounded timeouts instead.
  const loopController = new AbortController();
  const signal = loopController.signal;
  const abortLoop = () => { if (!signal.aborted) loopController.abort(); };
  options.signal?.addEventListener('abort', abortLoop, { once: true });
  if (options.signal?.aborted) abortLoop();
  const deadlineDelay = deadlineAt - Date.now();
  const deadlineTimer = deadlineDelay <= MAX_TIMER_MS ? setTimeout(abortLoop, Math.max(0, deadlineDelay)) : undefined;
  deadlineTimer?.unref?.();
  // Locked reason first, then user_cancelled -> deadline; budget and model reliability are checked in the loop in that order.
  const runStopReason = (): string | undefined => control.stopReason ?? (options.signal?.aborted ? 'user_cancelled' : Date.now() >= deadlineAt ? 'deadline' : undefined);
  const stopFor = async (reason: string) => {
    status = statusForStopReason(reason);
    mark(reason === 'deadline' ? 'deadline' : reason === 'budget' ? 'budget_stop' : reason);
    if (!frozenRootResult) {
      // checkBudget may already have started aborting sessions. Only a prior observation is trustworthy then.
      if (!control.stopReason) {
        try { rootResult = observeRoot((await client.session.messages({ sessionID: rootId }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data ?? []); rootResult.observedAt = Date.now(); }
        catch { rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' }; }
      } else if (rootResult.observedAt === null) rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' };
      frozenRootResult = true;
    }
    await control.stopAll(reason); // marks every session first, then aborts them all
    status = statusForStopReason(control.stopReason ?? reason);
    await delay(500);
  };
  // V4 §2.5: one reliability decision for both checkpoints. Child failures within the allowance are isolated (child stopped, run
  // continues) and checking goes on; only a root failure, a failure beyond the allowance or an earlier lock returns a run stop reason.
  // V6.1 §1.2: set when a poll isolated a child, so the main loop restarts its root-idle count from scratch.
  let isolatedChild = false;
  const pollReliability = async (statuses: Parameters<typeof control.checkModelReliabilityDetailed>[0], now = Date.now()): Promise<string | undefined> => {
    while (true) {
      const hit = control.checkModelReliabilityDetailed(statuses, now, rootId ? { rootSessionId: rootId } : {});
      if (!hit) return undefined;
      if (hit.action === 'stop_run') return hit.reason;
      mark('child_reliability_isolated', { sessionID: hit.sessionID, reason: hit.reason, admitNo: hit.admitNo });
      isolatedChild = true;
      await control.isolateChildReliabilityStop(hit.sessionID, hit.reason, signal);
    }
  };
  try {
    const agents = (await client.app.agents({}, { throwOnError: true, signal })).data ?? [];
    const skills = (await client.app.skills({}, { throwOnError: true, signal })).data ?? [];
    // Configured intent (configuredAgentModels) and engine-listed agents[].model stay separate; agents are kept as returned.
    mark('inventory', { agents: agents.map(a => ({ name: a.name, mode: a.mode, ...(a.model ? { model: a.model } : {}) })), skills: skills.map(s => ({ name: s.name, location: s.location })),
      configuredAgentModels: merged.models });
    await writeFile(join(real.evidence, 'inventory.json'), scrub(JSON.stringify({ agents, skills, configuredAgentModels: merged.models }, null, 2)), { flag: 'wx' });
    const session = await client.session.create({ title: 'CTF Agent run', agent: COORDINATOR }, { throwOnError: true, signal });
    rootId = session.data!.id; sessionIds.add(rootId);
    client.track(rootId); // session.status also checks the root inbox, so queued input is never settled as an idle root
    control.bindRoot(rootId); // bound as coordinator before the first message, hence before the first model request
    mark('root_bound', { rootId });
    await client.session.promptAsync({ sessionID: rootId, agent: COORDINATOR, parts: [{ type: 'text', text: START_MESSAGE }] }, { throwOnError: true, signal });
    mark('start_message_sent', { rootId });
    await options.onStarted?.({ client, rootId });
    let idleSeen = 0;
    let idleSource = '';
    while (true) {
      if (!runStopReason()) await control.checkBudget(signal);
      if(!eagerLearningFailed&&control.completionSnapshot().some(r=>r.solved)) {
        try{await control.learningInputs(true);}
        catch(cause){eagerLearningFailed=true;learningFailure('settled_input',cause);}
      }
      let reason = runStopReason();
      let statuses: Awaited<ReturnType<typeof client.session.status>>['data'];
      if (!reason) {
        statuses = (await client.session.status({}, { throwOnError: true, signal })).data;
        if (!statuses) throw new Error('session status unavailable');
        isolatedChild = false;
        reason = runStopReason() ?? await pollReliability(statuses);
        // An idle count from before the isolation must not settle the run one round later (V6.1 §1.2 item 3).
        if (isolatedChild) { idleSeen = 0; idleSource = ''; }
      }
      if (reason) { await stopFor(reason); break; }
      const current = statuses![rootId];
      if (!current || current.type === 'idle') {
        const messages = (await client.session.messages({ sessionID: rootId }, { throwOnError: true, signal })).data ?? [];
        rootResult = observeRoot(messages);
        if (rootResult.hasError) {
          // A provider failure of the root request is attributed by the reliability tracker before the generic error path.
          control.observeModelMessages(rootId, messages as unknown as Array<{ info: Record<string, unknown> }>);
          const reliability = await pollReliability(statuses!);
          if (reliability) { await stopFor(reliability); break; }
          throw new Error('root assistant error');
        }
        const continuation = rootContinuationTrigger(rootResult, messages, profile.budget.maxRootContinuations);
        if (continuation && rootResult.assistantMessageID && !control.hasOutstandingWork(statuses!)) {
          // Truncated by the per-turn output cap: continue instead of settling, unless budget or deadline already ended the run.
          idleSeen = 0; idleSource = '';
          if (rootResult.assistantMessageID !== lastContinuedAssistant) {
            await control.checkBudget(signal);
            if (runStopReason()) continue;
            lastContinuedAssistant = rootResult.assistantMessageID;
            rootContinuations++;
            const at = Date.now();
            progress.append({ seq: control.audit.at(-1)?.seq ?? 0, t: at - t0, at, sessionID: rootId, op: 'root.continuation', allow: true,
              detail: { sequence: rootContinuations, assistantMessageID: lastContinuedAssistant, ...(profile.budget.maxRootContinuations !== undefined ? { trigger: continuation } : {}) } });
            await client.session.promptAsync({ sessionID: rootId, agent: COORDINATOR, parts: [{ type: 'text', text: continuation === 'length' ? ROOT_CONTINUATION_MESSAGE : ROOT_EMPTY_CONTINUATION_MESSAGE }] }, { throwOnError: true, signal });
          }
          await delay(500, undefined, { signal });
          continue;
        }
        const source = JSON.stringify(rootResult);
        idleSeen = canSettleRoot(rootResult) && !control.hasOutstandingWork(statuses!) ? (source === idleSource ? idleSeen + 1 : 1) : 0;
        idleSource = source;
        rootResult.observedAt = Date.now();
        if (idleSeen >= 2) {
          // V21: two stable idles end the round, not the run. Budget, deadline and stop reason are rechecked right before the host evaluates the
          // round, so no round is recorded for a prompt that a stop reason has already pre-empted.
          await control.checkBudget(signal);
          if (runStopReason()) continue;
          const round = control.hostRoundEnd();
          if (round.action === 'open_round') {
            idleSeen = 0; idleSource = '';
            mark('host_round', { mode: round.mode, assistantMessageID: rootResult.assistantMessageID });
            await client.session.promptAsync({ sessionID: rootId, agent: COORDINATOR, parts: [{ type: 'text', text: round.text }] }, { throwOnError: true, signal });
            await delay(500, undefined, { signal });
            continue;
          }
          control.recordStopReadiness();
          control.recordRunEnd(round.endReason);
          rootResult.observedAt = Date.now(); frozenRootResult = true; mark('root_idle', { rootResult, endReason: round.endReason }); await control.stopAll('completed'); break;
        }
      } else idleSeen = 0;
      await delay(500, undefined, { signal });
    }
  } catch (cause) {
    // An interrupted call after cancel/deadline is the graceful stop path, not a local error.
    const interrupted = signal.aborted ? runStopReason() : undefined;
    if (interrupted && (!control.stopReason || control.stopReason === interrupted)) await stopFor(interrupted);
    else {
      fail('error', cause);
      if (!frozenRootResult) {
        try { rootResult = observeRoot((await client.session.messages({ sessionID: rootId }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data ?? []); }
        catch { rootResult = { ...classifyRootResult([]), reason: 'snapshot_unavailable' }; }
        rootResult.observedAt = Date.now(); frozenRootResult = true;
      }
      await control.stopAll('error');
    }
  } finally {
    options.signal?.removeEventListener('abort', abortLoop);
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
  // V21: every path leaves the loop here (stop reasons, error, or a round-based end that already recorded its own reason); the first record wins,
  // so exactly one `run.end` exists and its reason equals the final stop reason on the non-round paths. Before progress.finalize reads the audit.
  control.recordRunEnd(control.stopReason ?? 'error');
  await save(join(real.evidence, 'task-executions.json'), control.executionSnapshot());
  try { await control.closeCallbacks(); } catch (cause) { fail('callback_cleanup_error', cause); }
  try { await control.releaseToolContainers(); } catch (cause) { fail('tool_container_cleanup_error', cause); }
  // 5. Common best-effort finalization while the SDK remains available. Each query/write is independent.
  for (const id of control.bindings.keys()) sessionIds.add(id);
  if (rootId) await descendants(rootId);
  let finalStatus: Record<string, { type: string }> = {};
  try {
    const data = (await client.session.status({}, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
    if (!data) throw new Error('session status unavailable');
    finalStatus = data;
  } catch (cause) { fail('session_status_error', cause); }
  const sessions: unknown[] = [];
  const unboundUsage: SessionUsage[] = [];
  for (const id of sessionIds) {
    let info: { parentID?: string; title?: string } | undefined;
    let messages: Message[] | undefined;
    const errors: string[] = [];
    try {
      info = (await client.session.get({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) })).data;
      if (!info) throw new Error('session info unavailable');
    } catch (cause) { errors.push(String(cause)); fail('session_info_error', `${id}: ${String(cause)}`); }
    try {
      const exportedMessages = await client.session.messages({ sessionID: id }, { throwOnError: true, signal: AbortSignal.timeout(CLEANUP_SDK_TIMEOUT_MS) });
      messages = exportedMessages.data as Message[] | undefined;
      if (!messages) throw new Error('messages unavailable');
      if (control.bindings.has(id)) { control.observeUsage(id, messages, exportedMessages.compactions ?? []); control.observeModelMessages(id, messages as unknown as Array<{ info: Record<string, unknown> }>); }
      await save(join(real.evidence, `messages-${id}.json`), messages);
      if (id === rootId) {
        const exported = classifyRootResult(messages);
        rootResult.exportedSourceMatches = ['userMessageID', 'assistantMessageID', 'userCreated', 'assistantCreated', 'assistantCompleted', 'finish', 'completed', 'textChars', 'hasError'].every(key => exported[key as keyof RootResult] === rootResult[key as keyof RootResult]);
        if (existsSync(join(real.evidence, `messages-${id}.json`))) rootResult.evidence = `evidence/messages-${id}.json`;
        else rootResult = { ...rootResult, completeness: 'unknown', reason: 'export_unavailable' };
      }
    } catch (cause) {
      if (control.bindings.has(id)) control.markUsageIncomplete(id);
      if (id === rootId) rootResult = { ...rootResult, completeness: 'unknown', reason: 'export_unavailable', evidence: null };
      errors.push(String(cause)); fail('session_messages_error', `${id}: ${String(cause)}`);
    }
    const usage = control.usageSnapshot().sessions[id] ?? summarizeUsage(messages ?? []);
    // SDK descendants can exist without a role binding. Count their exported usage without granting authority.
    if (!control.bindings.has(id)) unboundUsage.push(usage);
    const erroredMessage = messages?.findLast(m => m.info.role === 'assistant' && m.info.error);
    const messageError = erroredMessage?.info.error;
    if (messageError && status === 'completed' && id === rootId &&
      !(frozenRootResult && messageError.name === 'MessageAbortedError' && !preStopRootError && !rootResult.hasError && erroredMessage?.info.id === rootResult.assistantMessageID)) status = 'failed';
    if (id === rootId && (rootResult.hasError || preStopRootError) && status === 'completed') status = 'failed';
    sessions.push({ id, parentID: info?.parentID ?? control.bindings.get(id)?.parentID ?? null,
      title: info?.title ?? null, status: finalStatus[id]?.type ?? 'unavailable',
      agents: messages ? [...new Set(messages.map(m => (m.info as { agent?: string }).agent).filter(Boolean))] : null,
      assistantMessages: usage.assistantMessages,
      usage: { availability: usage.availability, input_tokens: usage.input, output_tokens: usage.output,
        reasoning_tokens: usage.reasoning, complete: !usage.incomplete },
      error: messageError ?? null, ...(errors.length ? { exportErrors: errors } : {}) });
  }
  // Abort failures are evidence of unsuccessful cleanup, never a successful completed run.
  if (control.audit.some(r => !r.allow && ['aborted', 'stop_enumerated'].includes(r.op))) status = 'failed';
  // Persist fixed sanitized inputs while publications and native sessions are still available.
  let episodes:import('./experience-store.js').Episode[]=[];
  try { episodes=await control.learningInputs(); await saveLearning(join(real.evidence,'episode-inputs.json'),episodes.map(e=>({id:e.episode_id,version:e.version,input_hash:e.input_hash,outcome:e.outcome}))); }
  catch(cause){learningFailure('final_input',cause);}
  // V18 WP-P3: the fixed knowledge funnel aggregate, once, after the final message observation and before OpenCode closes (so it stays inside the
  // service window) and before the ledger is finalized; a failed lookup writes nothing and never blocks the stop.
  await control.recordKnowledgeFunnel().catch(() => false);
  try { await engine.close(); mark('opencode_closed'); } catch (cause) { fail('opencode_close_error', cause); }
  try { await rpc.close(); } catch (cause) { fail('rpc_close_error', cause); }
  try {
    const learning=await learnEpisodes({store:experience,episodes,directory:join(runDir,'learning'),config:loaded.config,environment:loaded.environment,binaryPath:profile.opencode.binaryPath,
      budget:profile.learning?.enabled===false?undefined:profile.learning,explicitStop:!['completed','deadline','budget','error'].includes(control.stopReason??'')});
    learningSummary.status=learningInputErrors.length?(learning.status==='completed'?'partial':'pending'):learning.status;
    await saveLearning(join(real.evidence,'learning.json'),{...learning,status:learningSummary.status,input_capture:{status:learningInputErrors.length?'pending':'completed',errors:learningInputErrors}});
  }catch(cause){learningFailure('learning',cause);learningSummary.status='pending';}
  finally{experience.close();}
  const total = control.usageSnapshot().total;
  for (const usage of unboundUsage) {
    total.input += usage.input; total.output += usage.output; total.reasoning += usage.reasoning;
    total.incomplete ||= usage.incomplete;
    if (usage.availability === 'reported') total.availability = 'reported';
  }
  // A failed enumeration leaves an unknown number of sessions outside the exported total.
  total.incomplete ||= timeline.some(item => item.event === 'session_enumeration_error') ||
    control.audit.some(r => r.op === 'stop_enumerated' && !r.allow);
  const usageTotal = { availability: total.availability, input_tokens: total.input, output_tokens: total.output,
    reasoning_tokens: total.reasoning, lowerBound: total.incomplete || (!!control.stopReason && control.stopReason !== 'completed') };
  // V18 WP-P1: final per-call usage facts, after the last message observation and the RPC shutdown, before the ledger is finalized.
  control.recordModelUsage();
  try { await progress.finalize({ status, rootResult, trustedResults: { publications: control.publicationSnapshot().length, verifications: control.verificationResultSnapshot().length, completions: control.completionSnapshot().length }, model: runModel ?? 'unavailable',
    budget: { maxModelCalls: profile.budget.maxSteps, maxObservableTokens: profile.budget.maxObservableTokens },
    usage: { availability: usageTotal.availability, observableTokens: total.input + total.output + total.reasoning, lowerBound: usageTotal.lowerBound } }); }
  catch (cause) { fail('progress_write_error', cause); }
  await save(join(real.evidence, 'sessions.json'), sessions);
  await save(join(real.evidence, 'bindings.json'), [...control.bindings.values()]);
  await save(join(real.evidence, 'admissions.json'), control.audit.filter(r => r.op === 'model.call'));
  await save(join(real.evidence, 'model-calls.json'), control.modelCallSnapshot());
  await save(join(real.evidence, 'control-audit.json'), control.audit);
  await save(join(real.evidence, 'tool-resources.json'), control.resourceSnapshot());
  await save(join(real.evidence, 'http-ledger.json'), control.httpLedgerSnapshot());
  const callbackSnapshot = control.callbackSnapshot();
  await save(join(real.evidence, 'callbacks.json'), callbackSnapshot);
  await save(join(real.evidence, 'publications.json'), control.publicationSnapshot());
  await save(join(real.evidence, 'completion-results.json'), control.completionSnapshot());
  await save(join(real.evidence, 'verification-results.json'), control.verificationResultSnapshot());
  await save(join(real.evidence, 'assets.json'), { productRevision, copies });
  await save(join(real.state, 'run.json'), { runId, status, rootResult, rootSessionId: rootId || null, sessions: [...sessionIds], rootContinuations,
    deadlineMs, agentOptions: merged.effective, configuredAgentModels: merged.models, opencodeVersion: engine.version, model: runModel, configSha256: configDigest(config), productRevision,
    learning:learningSummary,context,experienceDbMode,deployment:control.deploymentSnapshot(),jobRunner:toolImage?'container':'host',budget: profile.budget, admittedModelCalls: control.admitted, stopReason: control.stopReason ?? null, ...control.lifecycleSnapshot(), usageTotal,
    modelReliability: control.modelReliabilitySummary(status, control.stopReason ?? null), targetUnreachable: control.targetUnreachableSnapshot(),
    warnings: [...callbackSnapshot.warnings, ...outputWarnings], paths: real, timeline });
  return { code: status === 'completed' ? 0 : 1, status, runDir };
}

async function nearest(path: string): Promise<string> {
  let current = path;
  while (!existsSync(current)) current = dirname(current);
  return current;
}

/** Image id and inventory hash recorded as run evidence; the containers run the image by id, not by a movable tag. */
export async function inspectToolImage(image: string) {
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 });
  let id: string, inventory: string;
  try {
    id = docker('image', 'inspect', '--format', '{{.Id}}', image).trim();
    inventory = docker('run', '--rm', '--network', 'none', id, 'cat', TOOL_INVENTORY_PATH);
  } catch { throw new Blocked(`tool image unavailable: ${image}`); }
  return { image, id, inventoryPath: TOOL_INVENTORY_PATH, inventorySha256: sha256(inventory), inventory: JSON.parse(inventory) as unknown };
}

/** Builds a concise tool environment summary for job.run description without leaking host paths. */
export function formatToolSummary(inventory: unknown, mounts?: ReadonlyArray<{ source: string; target: string }>): string | undefined {
  let base: string | undefined;
  if (inventory && typeof inventory === 'object') {
    const rec = inventory as Record<string, unknown>;
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      base = rec.summary.trim();
    } else if (Array.isArray(rec.tools)) {
      const counts = new Map<string, number>();
      for (const entry of rec.tools) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as Record<string, unknown>;
        if (item.status !== 'installed' || typeof item.capability !== 'string' || !item.capability) continue;
        counts.set(item.capability, (counts.get(item.capability) ?? 0) + 1);
      }
      const cats = [...counts.entries()].map(([cap, n]) => `${cap}(${n})`);
      if (cats.length) base = `Tool image ready: ${cats.join(', ')}`;
    }
  }
  const mountTargets = mounts?.map(m => m.target).filter((t, i, arr) => t && arr.indexOf(t) === i) ?? [];
  const depsNote = mountTargets.length ? `Mounted deps: ${mountTargets.join(', ')}` : undefined;
  if (!base && !depsNote) return undefined;
  return [base, depsNote].filter(Boolean).join('\n');
}

export function parseLaunchArgs(argv: string[]): LaunchOptions {
  const values: Record<string, string> = {};
  let allowFakeIpProxy: boolean | undefined;
  let allowHostJobs: boolean | undefined;
  for (let i = 0; i < argv.length; ) {
    const key = argv[i]!;
    if (!key.startsWith('--')) throw new Error(`invalid argument ${key}`);
    if (key === '--allow-host-jobs') {
      allowHostJobs = true;
      i += 1;
      continue;
    }
    if (key === '--allow-fake-ip-proxy') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') {
        allowFakeIpProxy = next === 'true';
        i += 2;
      } else {
        allowFakeIpProxy = true;
        i += 1;
      }
      continue;
    }
    if (argv[i + 1] === undefined) throw new Error(`invalid argument ${key}`);
    values[key.slice(2)] = argv[i + 1]!;
    i += 2;
  }
  return { profile: values.profile ?? DEFAULT_PROFILE, runsRoot: values['runs-root'], runId: values['run-id'], product: values.product,
    deadlineMs: values['deadline-ms'] ? Number(values['deadline-ms']) : undefined, toolImage: values['tool-image'], crateCache: values['crate-cache'], depCache: values['dep-cache'],
    ...(values['experience-db'] !== undefined ? { experienceDb: values['experience-db'] } : {}),
    ...(values['dep-proxy'] ? { depProxy: values['dep-proxy'] } : {}),
    ...(values['dep-timeout-ms'] !== undefined ? { depTimeoutMs: Number(values['dep-timeout-ms']) } : {}),
    ...(allowFakeIpProxy !== undefined ? { allowFakeIpProxy } : {}),
    ...(allowHostJobs ? { allowHostJobs } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await loadLocalEnv();
    const result = await launch(parseLaunchArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result));
    process.exitCode = result.code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ status: message.startsWith('blocked_configuration') ? 'blocked_configuration' : 'error', reason: message }));
    process.exitCode = message.startsWith('blocked_configuration') ? 2 : 1;
  }
}
