// 啟動用的純設定判斷與產品／runtime 設定規則：不碰 run 目錄與引擎，集中在這裡方便單獨測試。
import { lookupDeclaredModel, ownEntry } from '@ctf/pi-bridge';
import { Blocked } from '../blocked.js';
import { ROLES, type Role } from '../control-service.js';
import type { HardeningBudget, ReleaseProfile } from '../../../cli/src/composition/releaseProfile.js';
import { sha256 } from './files.js';

/**
 * Role-compression design §2: product roles whose entry in the product role map (product/pi/pi.json `roles`) sets
 * `disabled: true` (the spelling `disable: true` is also read, so a misspelled map can never re-enable a role).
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
  'solverCheckpointAfterModelCalls', 'solverCheckpointAfterTurnMs', 'solverCheckpointOnCompactionWithoutWorkbook', 'solverCheckpointGraceCalls', 'solverCheckpointGraceMs',
  'heavyReasoningStepMs', 'heavyReasoningStepTokens', 'solverCheckpointHeavyReasoningStreak', 'solverCheckpointHeavyReasoningTotalMs'] as const satisfies ReadonlyArray<keyof HardeningBudget>;

/**
 * V19 Batch 4a: declared context windows keyed `${providerID}/${modelID}` from the external Pi config
 * (`providers.<id>.models.<id>.contextWindow`). Own-entry lookups only (reserved prototype keys ignored) and only positive
 * safe-integer values are accepted; missing or illegal values are ignored (fail-closed), and Pi's own default for an
 * undeclared window is never guessed here.
 */
export function extractModelContextLimits(config: unknown): Map<string, number> {
  const limits = new Map<string, number>();
  const providers = ownEntry<unknown>(config, 'providers');
  if (!isPlainObject(providers)) return limits;
  for (const providerID of Object.keys(providers)) {
    const models = ownEntry<unknown>(ownEntry<unknown>(providers, providerID), 'models');
    if (!providerID || !isPlainObject(models)) continue;
    for (const modelID of Object.keys(models)) {
      const context = ownEntry<unknown>(ownEntry<unknown>(models, modelID), 'contextWindow');
      if (modelID && typeof context === 'number' && Number.isSafeInteger(context) && context >= 1) limits.set(`${providerID}/${modelID}`, context);
    }
  }
  return limits;
}

/** V18 WP-P5: effective output limit at or below which a launch warns; the warning never changes the limit itself. */
export const MODEL_OUTPUT_LIMIT_LOW = 8192;
/**
 * V18 WP-P5: `model_output_limit_low` when any active role's effective output limit (declared output limit of its model, tightened by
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
/** Declared output limit of a role's model (Pi `maxTokens`); undefined when the model, the limit or its legality is unknown (never guessed). */
function declaredOutputLimit(config: unknown, model: unknown): number | undefined {
  let declared: ReturnType<typeof lookupDeclaredModel>;
  try { declared = lookupDeclaredModel(config, model); } catch { return undefined; }
  const limit = ownEntry<unknown>(declared?.model, 'maxTokens');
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

export const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Product permissions never ask: the old engine's rule-array (`effect: 'ask'`) and object (`"ask"` value) spellings stay refused anywhere. */
export function assertNoAsk(value: unknown): void {
  if (value === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (isPlainObject(value) && value.effect === 'ask') throw new Blocked('product configuration must not use permission "ask"');
  if (value && typeof value === 'object') Object.values(value).forEach(assertNoAsk);
}
/** Runtime fields a product config (product/pi/pi.json) must never carry (the launcher alone injects them). */
export const PRODUCT_FORBIDDEN_KEYS = ['provider', 'providers', 'model', 'small_model', 'plugin', 'plugins', 'default_agent'];
/**
 * R2-06: digest of the effective engine config. Callers pass only run-independent values (the external document with its
 * variable references, never the control URL, token or run directory), so every change of the effective config changes it.
 */
export function configDigest(config: Record<string, unknown>): string {
  return sha256(JSON.stringify(config));
}
