import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';

export interface ContextSettings {
  index: 'summary' | 'full';
  workbook: boolean;
  methodIndex: boolean;
  priorSkills: boolean;
  skillReferences: boolean;
  /** V3 §2.2.2: advisory offline-material knowledge candidates in projections (reserved). Absent means true (see offlineKnowledgeGuidanceEnabled);
   * kept out of DEFAULT_CONTEXT so the effective context (run.json) keeps its existing shape. */
  offlineKnowledgeGuidance?: boolean;
  /** V5 §2.1.1: advisory online-Web knowledge candidates in projections. Absent means true (see webKnowledgeGuidanceEnabled);
   * kept out of DEFAULT_CONTEXT so the effective context (run.json) keeps its existing shape. */
  webKnowledgeGuidance?: boolean;
}
export const DEFAULT_CONTEXT: ContextSettings = {
  index: 'summary',
  workbook: true,
  methodIndex: true,
  priorSkills: true,
  skillReferences: true
};
/** V3 §2.2.2: offline knowledge guidance defaults to on; only an explicit false turns it off. */
export function offlineKnowledgeGuidanceEnabled(value: Partial<ContextSettings> | undefined): boolean { return value?.offlineKnowledgeGuidance !== false; }
/** V5 §2.1.1: Web knowledge guidance defaults to on; only an explicit false turns it off. */
export function webKnowledgeGuidanceEnabled(value: Partial<ContextSettings> | undefined): boolean { return value?.webKnowledgeGuidance !== false; }
/** Effective projection settings: omitted keys take the defaults. */
export function effectiveContext(value: Partial<ContextSettings> | undefined): ContextSettings { return { ...DEFAULT_CONTEXT, ...(value ?? {}) }; }

export interface CallbackDeploymentConfig {
  policy: 'disabled' | 'prohibited' | 'allowed';
  backend?: 'local-listener' | 'remote-http-oast';
  bindHost?: string;
  httpPort?: number;
  tcpPort?: number;
  advertiseHost?: string;
  endpointUrl?: string;
  tokenEnv?: string;
  returnPath?: 'verified' | 'unknown';
}

export interface DeploymentSettings {
  mode: 'local-docker' | 'remote-competition';
  route?: 'public' | 'vpn';
  sharedOriginBlocked?: boolean;
  teamQuotaEnforced?: boolean;
  callback?: CallbackDeploymentConfig;
}

export const DEFAULT_DEPLOYMENT: DeploymentSettings = { mode: 'local-docker', callback: { policy: 'disabled' } };

const BLOCKED_PUBLIC_OAST_HOSTS = [
  'oast.pro', 'oast.live', 'oast.site', 'oast.online', 'oast.fun', 'oast.me',
  'interact.sh', 'interactsh.com', 'burpcollaborator.net', 'dnslog.cn', 'ceye.io',
  'requestbin.com', 'webhook.site', 'pipedream.net'
] as const;

export function isBlockedPublicOastHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!normalized) return false;
  return BLOCKED_PUBLIC_OAST_HOSTS.some(domain => normalized === domain || normalized.endsWith(`.${domain}`));
}

/** G §5.5 (2026-12-07): allowed range of `budget.callbackMaxActivePerSession`; absent takes 4. */
export const CALLBACK_MAX_ACTIVE_PER_SESSION_RANGE = { min: 1, max: 6, default: 4 } as const;
export function isCallbackMaxActivePerSession(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= CALLBACK_MAX_ACTIVE_PER_SESSION_RANGE.min && value <= CALLBACK_MAX_ACTIVE_PER_SESSION_RANGE.max;
}

/** Effective deployment settings: omitted deployment defaults to `local-docker` with callbacks disabled. */
export function effectiveDeployment(value: Partial<DeploymentSettings> | undefined): DeploymentSettings {
  const mode = value?.mode ?? DEFAULT_DEPLOYMENT.mode;
  const route = mode === 'remote-competition' ? (value?.route ?? 'public') : undefined;
  const cb = value?.callback;
  let callback: CallbackDeploymentConfig;
  if (!cb || cb.policy !== 'allowed') {
    callback = { policy: cb?.policy ?? 'disabled' };
  } else {
    callback = {
      ...cb,
      returnPath: cb.returnPath ?? 'unknown',
      ...(cb.backend === 'local-listener' ? { bindHost: cb.bindHost ?? '127.0.0.1' } : {})
    };
  }
  return {
    mode,
    ...(route ? { route } : {}),
    ...(value?.sharedOriginBlocked !== undefined ? { sharedOriginBlocked: value.sharedOriginBlocked } : {}),
    ...(value?.teamQuotaEnforced !== undefined ? { teamQuotaEnforced: value.teamQuotaEnforced } : {}),
    callback
  };
}

export interface ReleaseProfile {
  profileId: string;
  /** @deprecated 舊設定相容讀取；沒有 runtime consumer（只保留 `m0` 拒絕與 `m1` 須帶 `solverProfile` 的驗證）。 */
  solverMode?: 'm1';
  /** @deprecated 舊設定相容讀取；沒有 runtime consumer。 */
  solverProfile?: { promptTemplateVersion: string; toolManifestVersion: string };
  /** 求解引擎（受管 Pi Worker）與題後學習共用的外部模型設定檔（pi-config 格式）。Worker 用 `process.execPath` 啟動，所以沒有 `binaryPath`。 */
  pi: { configPath: string };
  challenges?: string;
  /** @deprecated 舊設定相容讀取；沒有 runtime consumer。 */
  reference?: { enabled: boolean };
  learning?: { enabled?: boolean; maxObservableTokens: number; wallClockMs: number };
  /** Projection content (Recon redesign §4): step index as a summary (default) or in full, and the challenge workbook on (default) or off. */
  context?: Partial<ContextSettings>;
  budget: { wallClockMs: number; maxSteps: number; maxToolJobs: number; maxObservableTokens: number;
    /** G §4.6 HTTP limits per run: sustained hops/s and burst per target origin, total sent hops. Absent takes the launcher defaults (20, 50, 5000). */
    httpRatePerSecond?: number; httpBurst?: number; maxHttpHops?: number;
    /** G §4.6 opt-in: allow the `http.batch` (2-8 concurrent requests) tool. Absent/false keeps the single-request product surface. */
    allowHttpBatch?: boolean;
    /** V12-1 opt-in: bounded chunked body pacing (`body_pacing`) on single `http.request` calls. Requires an explicit `deployment.mode: local-docker`. Absent/false refuses it. */
    allowHttpBodyPacing?: boolean;
    /** G §5.5 opt-in: allow host-managed static TCP replies on callback channels. Absent/false keeps receive-only. */
    allowCallbackRespond?: boolean;
    /** G §5.5 opt-in (2026-12-07): one host-managed static HTTP response per HTTP callback channel. Independent of allowCallbackRespond; requires an explicit `deployment.mode: local-docker` with an allowed `local-listener` callback. Absent/false keeps the fixed empty 200/404. */
    allowCallbackHttpStatic?: boolean;
    /** G §5.5 (2026-12-07): open callback channels per session, integer 1..6. Absent takes 4; challenge/run and cumulative caps are unchanged. */
    callbackMaxActivePerSession?: number;
    /** G §4.7: refused connections before the TCP recheck (integer ≥0, 0 turns the judgement off; absent takes 10) and the minimum span in ms between the first and latest one (positive integer; absent takes 300000). */
    targetUnreachableRefusals?: number; targetUnreachableSpanMs?: number;
    /** Optional mechanical domain-solver closure triggers: consecutive identical outcome streak (integer ≥2), wall-clock reserve before deadline (positive integer ms) and admitted model calls per execution (integer ≥1). Absent means disabled. */
    solverStagnationThreshold?: number; solverClosureReserveMs?: number; solverClosureAfterModelCalls?: number;
    /** r27: smaller wall-clock reserve (positive integer ms, ≤ solverClosureReserveMs, which it requires) used while the challenge has no active proposed workbook candidate and no package published in this run. Absent keeps the single reserve. */
    solverClosureNoCandidateReserveMs?: number;
    /** V6 §2.1: wall-clock ms (safe integer ≥1) since one domain-solver execution was dispatched or resumed after which it enters soft closure (turn_wall_clock). Absent means disabled. */
    solverClosureAfterTurnMs?: number;
    /** V12-2: model calls (safe integer 1..20) and wall-clock ms (safe integer 1000..600000) still admitted to one domain-solver execution after it entered closure; the next model call at or beyond either limit is refused and the child is stopped. Absent means no such limit. */
    solverClosureGraceCalls?: number; solverClosureGraceMs?: number;
    /** V3 §2.1.1: per-request model limits in ms (safe integers 1..2147483647, never false). Header and stream-idle limits must not exceed the request limit.
     * Configured values override every declared provider's `timeouts` in the solving engine's Pi config (post-run learning keeps the config's own). Absent keeps the config's values, or the engine defaults. */
    modelRequestTimeoutMs?: number; modelHeaderTimeoutMs?: number; modelStreamIdleTimeoutMs?: number;
    /** V22 §3.1: ms (safe integer 10000..2147483647, at most modelRequestTimeoutMs when both are set) one request may keep streaming reasoning without any text or tool output. Absent means off. */
    modelReasoningTimeoutMs?: number;
    /** 按角色覆寫上一項（同值域、同樣不超過 modelRequestTimeoutMs，可高於或低於它）；未列角色沿用 modelReasoningTimeoutMs（未設即不限）。省略或空物件等同未設定。 */
    roleReasoningTimeoutMs?: Partial<Record<HardeningRole, number>>;
    /** V3 §2.1.1: provider retries tolerated per request (safe integer 0..10). Absent: 0 when any model timeout is set, otherwise no interception. */
    maxProviderRetries?: number;
    /** V4 §2.5: reliability stops of non-root child sessions isolated before the run stops (safe integer 0..10, 0 disables isolation). Absent: 2 when any model timeout or maxProviderRetries is set, otherwise unused. */
    maxChildReliabilityStops?: number;
    /** V4 §2.4: true makes every trusted completion require an independent Verifier result (oracle-first refused). Absent/false allows oracle-first when the host rules admit it. */
    requireVerification?: boolean;
    /** V14: least binding time (safe integer 1000..600000 ms, below wallClockMs and the launch deadline) a domain-solver or recovery-critic dispatch may start with. Absent means off. */
    minDispatchRemainingMs?: number;
    /** V14 opt-in: `job.run` with `wait_ms` and no `completion: 'terminal'` returns a running handle. Absent/false refuses it. */
    allowAsyncJobs?: boolean;
    /** V14 opt-in reserved for the read-only static-analyst role; `staticAnalystMaxModelCalls` (safe integer 1..30) requires it to be true. Absent/false keeps it off. */
    allowParallelStaticAnalysis?: boolean; staticAnalystMaxModelCalls?: number;
    /** V14 opt-in: recovery-critic reads of cleanly settled, unpublished http/job output. Absent/false keeps published refs only. */
    allowCriticSettledOutputRead?: boolean;
    /** V14 opt-in: host-counted inventory line in the hand-back of a locally stopped child. Absent/false keeps the existing notice. */
    allowIsolationSalvageSummary?: boolean } & HardeningBudget;
  /** @deprecated 舊設定相容讀取；沒有 runtime consumer，launcher 不據此選擇執行平台。 */
  os?: { platform: 'macos' | 'linux' };
  deployment?: DeploymentSettings;
}

export async function loadReleaseProfile(path: string): Promise<ReleaseProfile> {
  const raw = await readFile(path, 'utf8');
  if (/(?:api[_-]?key|secret|password|credential)\s*:/i.test(raw)) throw new Error('release profile must not contain secrets');
  const value = JSON.parse(raw);
  assertReleaseProfile(value);
  const profileDir = dirname(resolve(path));
  value.pi.configPath = resolve(profileDir, value.pi.configPath);
  if (value.challenges !== undefined) value.challenges = resolve(profileDir, value.challenges);
  return value;
}

function assertReleaseProfile(value: unknown): asserts value is ReleaseProfile {
  if (!value || typeof value !== 'object') throw new Error('invalid release profile');
  const profile = value as Record<string, unknown>;
  const allowed = new Set(['profileId', 'solverMode', 'solverProfile', 'pi', 'challenges', 'reference', 'budget', 'os', 'learning', 'context', 'deployment']);
  if (Object.keys(profile).some(key => !allowed.has(key) && key !== 'model')) throw new Error('release profile contains unknown fields');
  if (profile.model !== undefined || profile.solverMode === 'm0') throw new Error('direct-provider profiles are retired; use a release profile whose pi.configPath names the Pi provider config');
  if (profile.pi === undefined) throw new Error('Pi pi.configPath is required');
  assertPiSettings(profile.pi);
  if (Object.keys(profile).some(key => !allowed.has(key))) throw new Error('release profile contains unknown fields');
  for (const key of ['profileId', 'budget']) if (!(key in profile)) throw new Error(`missing ${key}`);
  if (profile.challenges !== undefined && (typeof profile.challenges !== 'string' || !profile.challenges)) throw new Error('invalid challenges path');
  if (profile.solverMode !== undefined && profile.solverMode !== 'm1') throw new Error('invalid solverMode');
  if (profile.solverMode === 'm1') {
    if (typeof profile.solverProfile !== 'object' || profile.solverProfile === null) throw new Error('M1 solverProfile is required');
    const solverProfile = profile.solverProfile as Record<string, unknown>;
    if (Object.keys(solverProfile).some(key => !['promptTemplateVersion', 'toolManifestVersion'].includes(key)) ||
      typeof solverProfile.promptTemplateVersion !== 'string' || !solverProfile.promptTemplateVersion ||
      typeof solverProfile.toolManifestVersion !== 'string' || !solverProfile.toolManifestVersion) throw new Error('invalid M1 solverProfile versions');
  }
  if(profile.learning!==undefined) {
    const learning=profile.learning as Record<string,unknown>;
    if(!learning||typeof learning!=='object'||Object.keys(learning).some(k=>!['enabled','maxObservableTokens','wallClockMs'].includes(k))||
      learning.enabled!==undefined&&typeof learning.enabled!=='boolean'||
      !Number.isSafeInteger(learning.maxObservableTokens)||Number(learning.maxObservableTokens)<=0||!Number.isSafeInteger(learning.wallClockMs)||Number(learning.wallClockMs)<=0)throw new Error('invalid learning budget');
  }
  if (profile.context !== undefined) {
    const context = profile.context as Record<string, unknown>;
    if (!context || typeof context !== 'object' || Array.isArray(context) || Object.keys(context).some(k => !['index', 'workbook', 'methodIndex', 'priorSkills', 'skillReferences', 'offlineKnowledgeGuidance', 'webKnowledgeGuidance'].includes(k)) ||
      (context.index !== undefined && context.index !== 'summary' && context.index !== 'full') ||
      (context.workbook !== undefined && typeof context.workbook !== 'boolean') ||
      (context.methodIndex !== undefined && typeof context.methodIndex !== 'boolean') ||
      (context.priorSkills !== undefined && typeof context.priorSkills !== 'boolean') ||
      (context.skillReferences !== undefined && typeof context.skillReferences !== 'boolean') ||
      (context.offlineKnowledgeGuidance !== undefined && typeof context.offlineKnowledgeGuidance !== 'boolean') ||
      (context.webKnowledgeGuidance !== undefined && typeof context.webKnowledgeGuidance !== 'boolean')) throw new Error('invalid context settings');
  }
  const budget = profile.budget as Record<string, unknown>;
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) throw new Error('invalid budget');
  const requiredBudgetKeys = ['wallClockMs', 'maxSteps', 'maxToolJobs', 'maxObservableTokens'];
  const httpBudgetKeys = ['httpRatePerSecond', 'httpBurst', 'maxHttpHops'];
  const allowedBudgetKeys = new Set([...requiredBudgetKeys, ...httpBudgetKeys, 'allowHttpBatch', 'allowHttpBodyPacing', 'allowCallbackRespond', 'allowCallbackHttpStatic', 'callbackMaxActivePerSession', 'targetUnreachableRefusals', 'targetUnreachableSpanMs', 'solverStagnationThreshold', 'solverClosureReserveMs', 'solverClosureAfterModelCalls', 'solverClosureNoCandidateReserveMs', 'solverClosureAfterTurnMs', 'solverClosureGraceCalls', 'solverClosureGraceMs',
    'modelRequestTimeoutMs', 'modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs', 'modelReasoningTimeoutMs', 'roleReasoningTimeoutMs', 'maxProviderRetries', 'maxChildReliabilityStops', 'requireVerification',
    'minDispatchRemainingMs', 'allowAsyncJobs', 'allowParallelStaticAnalysis', 'staticAnalystMaxModelCalls', 'allowCriticSettledOutputRead', 'allowIsolationSalvageSummary',
    'verificationJobReserve', 'solverTurnMaxJobs', 'stagnationMode', 'roleMaxOutputTokens', 'maxRootContinuations',
    'contextPressureWarnRatio', 'contextPressureMinMaxTokens', 'contextClosureMinOutputTokens', ...CHECKPOINT_AND_REASONING_BUDGET_KEYS]);
  for (const key of Object.keys(budget)) {
    if (!allowedBudgetKeys.has(key)) throw new Error(`unknown budget field ${key}`);
  }
  for (const key of requiredBudgetKeys) {
    if (typeof budget[key] !== 'number' || budget[key] <= 0) throw new Error(`invalid budget.${key}`);
  }
  for (const key of httpBudgetKeys) {
    const v = budget[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || (key !== 'httpRatePerSecond' && !Number.isSafeInteger(v)))) throw new Error(`invalid budget.${key}`);
  }
  if (budget.allowHttpBatch !== undefined && typeof budget.allowHttpBatch !== 'boolean') throw new Error('invalid budget.allowHttpBatch');
  if (budget.allowHttpBodyPacing !== undefined && typeof budget.allowHttpBodyPacing !== 'boolean') throw new Error('invalid budget.allowHttpBodyPacing');
  if (budget.requireVerification !== undefined && typeof budget.requireVerification !== 'boolean') throw new Error('invalid budget.requireVerification');
  if (budget.allowCallbackRespond !== undefined && typeof budget.allowCallbackRespond !== 'boolean') throw new Error('invalid budget.allowCallbackRespond');
  if (budget.allowCallbackHttpStatic !== undefined && typeof budget.allowCallbackHttpStatic !== 'boolean') throw new Error('invalid budget.allowCallbackHttpStatic');
  if (budget.callbackMaxActivePerSession !== undefined && !isCallbackMaxActivePerSession(budget.callbackMaxActivePerSession)) throw new Error('invalid budget.callbackMaxActivePerSession');
  const refusals = budget.targetUnreachableRefusals, span = budget.targetUnreachableSpanMs;
  if (refusals !== undefined && (typeof refusals !== 'number' || !Number.isSafeInteger(refusals) || refusals < 0)) throw new Error('invalid budget.targetUnreachableRefusals');
  if (span !== undefined && (typeof span !== 'number' || !Number.isSafeInteger(span) || span <= 0)) throw new Error('invalid budget.targetUnreachableSpanMs');
  const solverStagnation = budget.solverStagnationThreshold, solverReserve = budget.solverClosureReserveMs;
  if (solverStagnation !== undefined && (typeof solverStagnation !== 'number' || !Number.isSafeInteger(solverStagnation) || solverStagnation < 2)) {
    throw new Error('invalid budget.solverStagnationThreshold');
  }
  if (solverReserve !== undefined && (typeof solverReserve !== 'number' || !Number.isSafeInteger(solverReserve) || solverReserve <= 0)) {
    throw new Error('invalid budget.solverClosureReserveMs');
  }
  const solverAfterCalls = budget.solverClosureAfterModelCalls;
  if (solverAfterCalls !== undefined && (typeof solverAfterCalls !== 'number' || !Number.isSafeInteger(solverAfterCalls) || solverAfterCalls < 1)) {
    throw new Error('invalid budget.solverClosureAfterModelCalls');
  }
  const solverAfterTurnMs = budget.solverClosureAfterTurnMs;
  if (solverAfterTurnMs !== undefined && (typeof solverAfterTurnMs !== 'number' || !Number.isSafeInteger(solverAfterTurnMs) || solverAfterTurnMs < 1)) {
    throw new Error('invalid budget.solverClosureAfterTurnMs');
  }
  const solverNoCandidateReserve = budget.solverClosureNoCandidateReserveMs;
  if (solverNoCandidateReserve !== undefined && (typeof solverNoCandidateReserve !== 'number' || !Number.isSafeInteger(solverNoCandidateReserve) || solverNoCandidateReserve <= 0
    || typeof solverReserve !== 'number' || solverNoCandidateReserve > solverReserve)) {
    throw new Error('invalid budget.solverClosureNoCandidateReserveMs');
  }
  const closureGrace = solverClosureGraceBudgetError(budget);
  if (closureGrace) throw new Error(`invalid ${closureGrace}`);
  const concurrency = concurrencyBudgetError(budget);
  if (concurrency) throw new Error(`invalid ${concurrency}`);
  if (budget.minDispatchRemainingMs !== undefined && !dispatchReserveFits(budget.minDispatchRemainingMs as number, budget.wallClockMs)) throw new Error('invalid budget.minDispatchRemainingMs');
  const modelReliability = modelReliabilityBudgetError(budget);
  if (modelReliability) throw new Error(`invalid ${modelReliability}`);
  const hardening = hardeningBudgetError(budget);
  if (hardening) throw new Error(`invalid ${hardening}`);
  const checkpoint = checkpointAndReasoningBudgetError(budget);
  if (checkpoint) throw new Error(`invalid ${checkpoint}`);
  if (profile.deployment !== undefined) assertDeploymentSettings(profile.deployment);
}

/** V18 WP-P1/P5: role names accepted by `budget.roleMaxOutputTokens` (the control service's ROLES, kept in step by a contract test). */
export const HARDENING_ROLES = ['coordinator', 'intake', 'recon', 'reference', 'strategy', 'domain-solver', 'engineer', 'verifier', 'recovery-critic', 'static-analyst'] as const;
export type HardeningRole = typeof HARDENING_ROLES[number];
/** V18 WP-P1/P5 opt-in budget fields; every one absent keeps the existing behaviour. */
export interface HardeningBudget {
  /** Job admissions kept for the Verifier (fixed reserve level, 0 <= r < maxToolJobs; requires maxToolJobs). Non-verifier job.run is admitted only below maxToolJobs - r. Never refunded. */
  verificationJobReserve?: number;
  /** job.run admissions per domain-solver execution (1..maxToolJobs); only later job.run calls are refused, HTTP/callback/workspace stay available. */
  solverTurnMaxJobs?: number;
  /** Stagnation streak key: `outcome_only` (default) or `family_and_outcome` (host-bounded call-family fingerprint plus outcome). */
  stagnationMode?: 'outcome_only' | 'family_and_outcome';
  /** Per-role output-token caps (256..131072); they only tighten the admission cap, never raise it. */
  roleMaxOutputTokens?: Partial<Record<HardeningRole, number>>;
  /** Root continuations (0..5). Absent keeps length-only continuation up to 2; configured counts length and empty stop together, 0 turns both off. */
  maxRootContinuations?: number;
  /** V19 Batch 4a: opt-in promptTokens/contextLimit warning threshold in (0.5, 0.99]; absent disables ratio warnings. */
  contextPressureWarnRatio?: number;
  /** V19 Batch 4a: opt-in engine maxTokens floor (256..16384) paired with repeated length (>=2) in one execution; absent disables low-cap warnings. */
  contextPressureMinMaxTokens?: number;
  /**
   * V20 §4.4: opt-in engine `maxTokens` floor (1024..16384). A domain-solver primary request whose engine limit is at or below it enters closure
   * (`context_pressure`), resuming such a session by task_id is refused, and a declared model output limit at or below it blocks the launch. Absent keeps all behaviour.
   */
  contextClosureMinOutputTokens?: number;
  /** V22 §3.1: primary model calls (2..200) of one domain-solver execution after which its hand-off checkpoint is due. */
  solverCheckpointAfterModelCalls?: number;
  /** V22 §3.1: wall-clock ms (10000..3600000) since the execution was dispatched after which its checkpoint is due. */
  solverCheckpointAfterTurnMs?: number;
  /** V22 §3.1: true makes a confirmed compaction raise the checkpoint while the execution has no workbook write covering its experiments; needs `context.workbook`. */
  solverCheckpointOnCompactionWithoutWorkbook?: boolean;
  /**
   * V22 §3.1: primary calls (1..20) still admitted after the checkpoint was presented; the next one enters closure (`checkpoint_grace_exhausted`).
   * Requires a call, wall-clock or compaction (=== true) trigger. Absent keeps the checkpoint a reminder only.
   */
  solverCheckpointGraceCalls?: number;
  /**
   * Wall-clock ms (10000..3600000) since the checkpoint was presented after which the execution enters closure (`checkpoint_grace_exhausted`), however few primary
   * calls it used. Same trigger requirement as solverCheckpointGraceCalls; when both are set the first reached wins. Absent means off.
   */
  solverCheckpointGraceMs?: number;
  /** V22 §3.1: reasoning ms (10000..600000) at which one primary call counts as a heavy reasoning step. */
  heavyReasoningStepMs?: number;
  /** V22 §3.1: reported reasoning tokens (1000..131072) at which one primary call counts as a heavy reasoning step. */
  heavyReasoningStepTokens?: number;
  /** V22 §3.1: consecutive heavy reasoning steps (1..20) that raise the checkpoint; requires a heavy step threshold. */
  solverCheckpointHeavyReasoningStreak?: number;
  /** V22 §3.1: summed duration in ms (30000..3600000) of an execution's heavy reasoning steps that raises the checkpoint; requires a heavy step threshold. */
  solverCheckpointHeavyReasoningTotalMs?: number;
}
export const ROLE_MAX_OUTPUT_TOKENS = { min: 256, max: 131_072 } as const;
export const MAX_ROOT_CONTINUATIONS_LIMIT = 5;
/** V19 Batch 4a: allowed range of `budget.contextPressureWarnRatio` (exclusiveMin, max]; absent disables ratio warnings. */
export const CONTEXT_PRESSURE_WARN_RATIO = { exclusiveMin: 0.5, max: 0.99 } as const;
/** V19 Batch 4a: allowed range of `budget.contextPressureMinMaxTokens`; absent disables low-output-cap warnings. */
export const CONTEXT_PRESSURE_MIN_MAX_TOKENS = { min: 256, max: 16_384 } as const;
/** V20 §4.4: allowed range of `budget.contextClosureMinOutputTokens`; absent disables the admission-time context gate. */
export const CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS = { min: 1_024, max: 16_384 } as const;
/** V18 checks of the optional hardening budget, shared by the loader and the control service; returns the offending field. */
export function hardeningBudgetError(budget: Readonly<Partial<Record<'maxToolJobs'|'verificationJobReserve'|'solverTurnMaxJobs'|'stagnationMode'|'maxRootContinuations'|'contextPressureWarnRatio'|'contextPressureMinMaxTokens'|'contextClosureMinOutputTokens'|'roleMaxOutputTokens', unknown>>>): string | undefined {
  const int = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
  const maxJobs = budget.maxToolJobs;
  const jobsKnown = typeof maxJobs === 'number' && Number.isSafeInteger(maxJobs) && maxJobs >= 1;
  if (budget.verificationJobReserve !== undefined && !(jobsKnown && int(budget.verificationJobReserve, 0, (maxJobs as number) - 1))) return 'budget.verificationJobReserve';
  if (budget.solverTurnMaxJobs !== undefined && !(jobsKnown && int(budget.solverTurnMaxJobs, 1, maxJobs as number))) return 'budget.solverTurnMaxJobs';
  if (budget.stagnationMode !== undefined && budget.stagnationMode !== 'outcome_only' && budget.stagnationMode !== 'family_and_outcome') return 'budget.stagnationMode';
  if (budget.maxRootContinuations !== undefined && !int(budget.maxRootContinuations, 0, MAX_ROOT_CONTINUATIONS_LIMIT)) return 'budget.maxRootContinuations';
  const ratio = budget.contextPressureWarnRatio;
  if (ratio !== undefined && !(typeof ratio === 'number' && Number.isFinite(ratio)
    && ratio > CONTEXT_PRESSURE_WARN_RATIO.exclusiveMin && ratio <= CONTEXT_PRESSURE_WARN_RATIO.max)) return 'budget.contextPressureWarnRatio';
  if (budget.contextPressureMinMaxTokens !== undefined
    && !int(budget.contextPressureMinMaxTokens, CONTEXT_PRESSURE_MIN_MAX_TOKENS.min, CONTEXT_PRESSURE_MIN_MAX_TOKENS.max)) return 'budget.contextPressureMinMaxTokens';
  if (budget.contextClosureMinOutputTokens !== undefined
    && !int(budget.contextClosureMinOutputTokens, CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS.min, CONTEXT_CLOSURE_MIN_OUTPUT_TOKENS.max)) return 'budget.contextClosureMinOutputTokens';
  const caps = budget.roleMaxOutputTokens;
  if (caps !== undefined) {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return 'budget.roleMaxOutputTokens';
    for (const [role, value] of Object.entries(caps)) {
      if (!(HARDENING_ROLES as readonly string[]).includes(role) || !int(value, ROLE_MAX_OUTPUT_TOKENS.min, ROLE_MAX_OUTPUT_TOKENS.max)) return `budget.roleMaxOutputTokens.${(HARDENING_ROLES as readonly string[]).includes(role) ? role : 'unknown'}`;
    }
  }
  return undefined;
}

/** V22 §3.1: allowed safe-integer ranges of the checkpoint and heavy reasoning budget; every absent key keeps the existing behaviour. */
export const CHECKPOINT_AND_REASONING_LIMITS = {
  solverCheckpointAfterModelCalls: { min: 2, max: 200 },
  solverCheckpointAfterTurnMs: { min: 10_000, max: 3_600_000 },
  solverCheckpointGraceCalls: { min: 1, max: 20 },
  solverCheckpointGraceMs: { min: 10_000, max: 3_600_000 },
  heavyReasoningStepMs: { min: 10_000, max: 600_000 },
  heavyReasoningStepTokens: { min: 1_000, max: 131_072 },
  solverCheckpointHeavyReasoningStreak: { min: 1, max: 20 },
  solverCheckpointHeavyReasoningTotalMs: { min: 30_000, max: 3_600_000 }
} as const satisfies Partial<Record<keyof HardeningBudget, { min: number; max: number }>>;
const CHECKPOINT_AND_REASONING_BUDGET_KEYS = [...Object.keys(CHECKPOINT_AND_REASONING_LIMITS) as Array<keyof typeof CHECKPOINT_AND_REASONING_LIMITS>,
  'solverCheckpointOnCompactionWithoutWorkbook'] as const;
/** V22 §3.1 checks shared by the loader and the control service; returns the offending field. */
export function checkpointAndReasoningBudgetError(budget: Readonly<Partial<Record<typeof CHECKPOINT_AND_REASONING_BUDGET_KEYS[number], unknown>>>): string | undefined {
  for (const [key, { min, max }] of Object.entries(CHECKPOINT_AND_REASONING_LIMITS) as Array<[keyof typeof CHECKPOINT_AND_REASONING_LIMITS, { min: number; max: number }]>) {
    const v = budget[key];
    if (v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max)) return `budget.${key}`;
  }
  const onCompaction = budget.solverCheckpointOnCompactionWithoutWorkbook;
  if (onCompaction !== undefined && typeof onCompaction !== 'boolean') return 'budget.solverCheckpointOnCompactionWithoutWorkbook';
  // A grace without a trigger that can fire would be a limit that never applies; an explicit `false` is no trigger.
  for (const key of ['solverCheckpointGraceCalls', 'solverCheckpointGraceMs'] as const) {
    if (budget[key] !== undefined && budget.solverCheckpointAfterModelCalls === undefined
      && budget.solverCheckpointAfterTurnMs === undefined && onCompaction !== true) return `budget.${key}`;
  }
  if (budget.heavyReasoningStepMs === undefined && budget.heavyReasoningStepTokens === undefined) {
    for (const key of ['solverCheckpointHeavyReasoningStreak', 'solverCheckpointHeavyReasoningTotalMs'] as const) if (budget[key] !== undefined) return `budget.${key}`;
  }
  return undefined;
}

/** V14 checks of the optional concurrency budget, shared by the loader and the control service; returns the offending field. */
export function concurrencyBudgetError(budget: Readonly<Partial<Record<'allowAsyncJobs'|'allowParallelStaticAnalysis'|'allowCriticSettledOutputRead'|'allowIsolationSalvageSummary'|'minDispatchRemainingMs'|'staticAnalystMaxModelCalls', unknown>>>): string | undefined {
  for (const key of ['allowAsyncJobs', 'allowParallelStaticAnalysis', 'allowCriticSettledOutputRead', 'allowIsolationSalvageSummary'] as const) {
    if (budget[key] !== undefined && typeof budget[key] !== 'boolean') return `budget.${key}`;
  }
  for (const [key, min, max] of [['minDispatchRemainingMs', 1_000, 600_000], ['staticAnalystMaxModelCalls', 1, 30]] as const) {
    const v = budget[key];
    if (v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max)) return `budget.${key}`;
  }
  if (budget.staticAnalystMaxModelCalls !== undefined && budget.allowParallelStaticAnalysis !== true) return 'budget.staticAnalystMaxModelCalls';
  return undefined;
}

/** V14: the dispatch reserve only makes sense strictly inside a time limit given as a positive safe integer of ms. */
export function dispatchReserveFits(minDispatchRemainingMs: number, limitMs: unknown): boolean {
  return typeof limitMs === 'number' && Number.isSafeInteger(limitMs) && limitMs > 0 && minDispatchRemainingMs < limitMs;
}

/** V12-2 checks of the optional post-closure admission limits; returns the offending field. */
export function solverClosureGraceBudgetError(budget: Readonly<Partial<Record<'solverClosureGraceCalls'|'solverClosureGraceMs', unknown>>>): string | undefined {
  for (const [key, min, max] of [['solverClosureGraceCalls', 1, 20], ['solverClosureGraceMs', 1_000, 600_000]] as const) {
    const v = budget[key];
    if (v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max)) return `budget.${key}`;
  }
  return undefined;
}

/** Node.js setTimeout safe upper bound (32-bit); larger values degrade to 1 ms. */
export const MODEL_TIMER_MAX_MS = 2_147_483_647;
/** V22 §3.1: least `budget.modelReasoningTimeoutMs`; a shorter limit would stop ordinary reasoning. */
export const MODEL_REASONING_TIMEOUT_MIN_MS = 10_000;
/** V3 §2.1.1 checks of the optional model reliability budget; returns the offending field. */
export function modelReliabilityBudgetError(budget: Readonly<Partial<Record<'modelRequestTimeoutMs'|'modelHeaderTimeoutMs'|'modelStreamIdleTimeoutMs'|'modelReasoningTimeoutMs'|'roleReasoningTimeoutMs'|'maxProviderRetries'|'maxChildReliabilityStops', unknown>>>): string | undefined {
  const timer = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= MODEL_TIMER_MAX_MS;
  for (const key of ['modelRequestTimeoutMs', 'modelHeaderTimeoutMs', 'modelStreamIdleTimeoutMs'] as const) if (budget[key] !== undefined && !timer(budget[key])) return `budget.${key}`;
  const reasoning = budget.modelReasoningTimeoutMs;
  if (reasoning !== undefined && !(timer(reasoning) && (reasoning as number) >= MODEL_REASONING_TIMEOUT_MIN_MS)) return 'budget.modelReasoningTimeoutMs';
  const retries = budget.maxProviderRetries;
  if (retries !== undefined && (typeof retries !== 'number' || !Number.isSafeInteger(retries) || retries < 0 || retries > 10)) return 'budget.maxProviderRetries';
  const childStops = budget.maxChildReliabilityStops;
  if (childStops !== undefined && (typeof childStops !== 'number' || !Number.isSafeInteger(childStops) || childStops < 0 || childStops > 10)) return 'budget.maxChildReliabilityStops';
  const request = budget.modelRequestTimeoutMs as number | undefined;
  if (request !== undefined && budget.modelHeaderTimeoutMs !== undefined && (budget.modelHeaderTimeoutMs as number) > request) return 'budget.modelHeaderTimeoutMs';
  if (request !== undefined && budget.modelStreamIdleTimeoutMs !== undefined && (budget.modelStreamIdleTimeoutMs as number) > request) return 'budget.modelStreamIdleTimeoutMs';
  if (request !== undefined && reasoning !== undefined && (reasoning as number) > request) return 'budget.modelReasoningTimeoutMs';
  const roleReasoning = budget.roleReasoningTimeoutMs;
  if (roleReasoning !== undefined) {
    if (!roleReasoning || typeof roleReasoning !== 'object' || Array.isArray(roleReasoning)) return 'budget.roleReasoningTimeoutMs';
    for (const [role, value] of Object.entries(roleReasoning)) {
      if (!(HARDENING_ROLES as readonly string[]).includes(role)) return 'budget.roleReasoningTimeoutMs.unknown';
      if (!timer(value) || (value as number) < MODEL_REASONING_TIMEOUT_MIN_MS || (request !== undefined && (value as number) > request)) return `budget.roleReasoningTimeoutMs.${role}`;
    }
  }
  return undefined;
}

/** How a configured callback advertise host is classified: wildcard, loopback, or any other address/name. */
export type CallbackAdvertiseScope = 'loopback' | 'wildcard' | 'address';

/** Trimmed, bracket-stripped, lower-cased host text. */
function normalizeHostText(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').trim().toLowerCase();
}

/** Parses dotted IPv4 text into four octets; null when not a valid IPv4 literal. */
function parseIPv4(text: string): [number, number, number, number] | null {
  if (isIP(text) !== 4) return null;
  const parts = text.split('.').map(Number);
  return parts.length === 4 ? [parts[0]!, parts[1]!, parts[2]!, parts[3]!] : null;
}

/**
 * Expands IPv6 text (any compression, embedded IPv4 tail, optional zone) into eight 16-bit hextets;
 * null when the text is not a valid IPv6 literal.
 */
export function expandIPv6(host: string): number[] | null {
  const text = normalizeHostText(host).replace(/%.*$/, '');
  if (isIP(text) !== 6) return null;
  let body = text;
  let tail: number[] = [];
  const lastColon = body.lastIndexOf(':');
  const last = body.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    body = body.slice(0, lastColon + 1);
    if (body.endsWith(':') && !body.endsWith('::')) body = body.slice(0, -1);
  }
  const toHextets = (part: string) => (part ? part.split(':').filter(x => x !== '').map(x => parseInt(x, 16)) : []);
  let hextets: number[];
  const gap = body.indexOf('::');
  if (gap >= 0) {
    const head = toHextets(body.slice(0, gap));
    const rest = toHextets(body.slice(gap + 2));
    const fill = 8 - head.length - rest.length - tail.length;
    if (fill < 0) return null;
    hextets = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  } else {
    hextets = [...toHextets(body), ...tail];
  }
  if (hextets.length !== 8 || hextets.some(h => !Number.isInteger(h) || h < 0 || h > 0xffff)) return null;
  return hextets;
}

/** True for wildcard bind addresses (all interfaces): `0.0.0.0` and every IPv6 spelling of the all-zero address. */
export function isWildcardBind(host: string): boolean {
  const text = normalizeHostText(host);
  if (text === '0.0.0.0') return true;
  const v6 = expandIPv6(text);
  return v6 !== null && v6.every(h => h === 0);
}

/**
 * True for loopback hosts: `localhost` and `*.localhost` (case-insensitive, optional trailing dot), IPv4 `127.0.0.0/8`,
 * every IPv6 spelling of `::1`, and IPv4-mapped loopback `::ffff:127.0.0.0/104`.
 */
export function isLoopbackHost(host: string): boolean {
  const text = normalizeHostText(host);
  const name = text.replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const v4 = parseIPv4(text);
  if (v4) return v4[0] === 127;
  const v6 = expandIPv6(text);
  if (!v6) return false;
  if (v6.slice(0, 7).every(h => h === 0) && v6[7] === 1) return true;
  return v6.slice(0, 5).every(h => h === 0) && v6[5] === 0xffff && (v6[6]! >> 8) === 127;
}

/** Classifies a configured advertise host: wildcard first, then loopback, otherwise a concrete address or name. */
export function classifyAdvertiseScope(host: string): CallbackAdvertiseScope {
  if (isWildcardBind(host)) return 'wildcard';
  if (isLoopbackHost(host)) return 'loopback';
  return 'address';
}

/** 只收 `configPath`：多出的鍵（尤其 `binaryPath`）一律拒絕，避免看似生效、實際沒人讀。 */
function assertPiSettings(raw: unknown): void {
  const pi = raw as Record<string, unknown> | null;
  if (!pi || typeof pi !== 'object' || typeof pi.configPath !== 'string' || !pi.configPath ||
    Object.keys(pi).some(key => key !== 'configPath')) throw new Error('invalid pi configuration');
}

function assertDeploymentSettings(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid deployment');
  const deployment = raw as Record<string, unknown>;
  const allowedKeys = new Set(['mode', 'route', 'sharedOriginBlocked', 'teamQuotaEnforced', 'callback']);
  for (const key of Object.keys(deployment)) {
    if (!allowedKeys.has(key)) throw new Error(`unknown deployment field ${key}`);
  }
  if (deployment.mode !== 'local-docker' && deployment.mode !== 'remote-competition') {
    throw new Error('invalid deployment.mode');
  }
  if (deployment.route !== undefined) {
    if (deployment.route !== 'public' && deployment.route !== 'vpn') throw new Error('invalid deployment.route');
    if (deployment.mode === 'local-docker') throw new Error('invalid deployment.route for local-docker');
  }
  if (deployment.sharedOriginBlocked !== undefined && typeof deployment.sharedOriginBlocked !== 'boolean') {
    throw new Error('invalid deployment.sharedOriginBlocked');
  }
  if (deployment.teamQuotaEnforced !== undefined && typeof deployment.teamQuotaEnforced !== 'boolean') {
    throw new Error('invalid deployment.teamQuotaEnforced');
  }
  if (deployment.callback !== undefined) assertCallbackConfig(deployment.callback, deployment.mode);
}

function assertCallbackConfig(raw: unknown, mode: 'local-docker' | 'remote-competition'): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid deployment.callback');
  const cb = raw as Record<string, unknown>;
  const allowedKeys = new Set(['policy', 'backend', 'bindHost', 'httpPort', 'tcpPort', 'advertiseHost', 'endpointUrl', 'tokenEnv', 'returnPath']);
  for (const key of Object.keys(cb)) {
    if (!allowedKeys.has(key)) throw new Error(`unknown deployment.callback field ${key}`);
  }
  if (cb.policy !== 'disabled' && cb.policy !== 'prohibited' && cb.policy !== 'allowed') {
    throw new Error('invalid deployment.callback.policy');
  }
  const allowedOnlyKeys = ['backend', 'bindHost', 'httpPort', 'tcpPort', 'advertiseHost', 'endpointUrl', 'tokenEnv', 'returnPath'];
  if (cb.policy !== 'allowed') {
    for (const key of allowedOnlyKeys) {
      if (cb[key] !== undefined) throw new Error(`invalid deployment.callback.${key} when policy is ${cb.policy}`);
    }
    return;
  }
  if (cb.backend !== 'local-listener' && cb.backend !== 'remote-http-oast') {
    throw new Error('invalid deployment.callback.backend');
  }
  if (cb.returnPath !== undefined && cb.returnPath !== 'verified' && cb.returnPath !== 'unknown') {
    throw new Error('invalid deployment.callback.returnPath');
  }
  if (cb.backend === 'local-listener') {
    if (cb.endpointUrl !== undefined || cb.tokenEnv !== undefined) {
      throw new Error('invalid deployment.callback remote fields for local-listener');
    }
    if (cb.bindHost !== undefined && (typeof cb.bindHost !== 'string' || !cb.bindHost.trim())) {
      throw new Error('invalid deployment.callback.bindHost');
    }
    if (cb.advertiseHost !== undefined && (typeof cb.advertiseHost !== 'string' || !cb.advertiseHost.trim() || isWildcardBind(cb.advertiseHost))) {
      throw new Error('invalid deployment.callback.advertiseHost');
    }
    const wildcard = typeof cb.bindHost === 'string' && isWildcardBind(cb.bindHost);
    if ((wildcard || mode === 'remote-competition') && (typeof cb.advertiseHost !== 'string' || !cb.advertiseHost.trim())) {
      throw new Error('invalid deployment.callback.advertiseHost: explicit non-wildcard advertiseHost is required');
    }
    for (const key of ['httpPort', 'tcpPort'] as const) {
      const p = cb[key];
      if (p !== undefined && (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0 || p > 65535)) {
        throw new Error(`invalid deployment.callback.${key}`);
      }
    }
    return;
  }
  for (const key of ['bindHost', 'httpPort', 'tcpPort', 'advertiseHost'] as const) {
    if (cb[key] !== undefined) throw new Error(`invalid deployment.callback.${key} for remote-http-oast`);
  }
  if (typeof cb.endpointUrl !== 'string' || !cb.endpointUrl) throw new Error('invalid deployment.callback.endpointUrl');
  let url: URL;
  try { url = new URL(cb.endpointUrl); } catch { throw new Error('invalid deployment.callback.endpointUrl'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) {
    throw new Error('invalid deployment.callback.endpointUrl');
  }
  if (isBlockedPublicOastHost(url.hostname)) {
    throw new Error('invalid deployment.callback.endpointUrl: third-party public OAST services are blocked');
  }
  if (cb.tokenEnv !== undefined && (typeof cb.tokenEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(cb.tokenEnv))) {
    throw new Error('invalid deployment.callback.tokenEnv');
  }
}
