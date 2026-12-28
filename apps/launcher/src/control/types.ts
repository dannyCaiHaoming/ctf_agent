// Shared control-service types only (no runtime code, enforced by repo-boundaries). Depends on policy.ts for type-only imports.
import type { CallOptions, EffectiveAllowedModels, EngineClient, NormalizedCompaction, NormalizedMessage } from '@ctf/pi-bridge';
import type { ArtifactSource } from '../artifact-tools.js';
import type { ContextSettings, DeploymentSettings, HardeningBudget, HardeningRole } from '../../../cli/src/composition/releaseProfile.js';
import type { WorkbookBase } from '../workbook.js';
import type { ExperienceStore } from '../experience-store.js';
import type { ChildResult, ChildSource } from '../child-result.js';
import type { CompletionJudge } from '../completion-tools.js';
import type { PreparedChallenge } from '../run-prep.js';
import type { ReachabilityProbe } from '../target-reachability.js';
import type { createHttpTools } from '../http-tools.js';
import type { CallbackBackend, CallbackHttpMode, CallbackObservedReturnPath, CallbackTcpMode } from '../callback-tools.js';
import type { Role, StopBlocker } from './policy.js';
export type { ChallengePhase, DenialCategory, Role, StopBlocker } from './policy.js';
/** `fixed` covers the parts that only a full projection repeats (method index and offline candidates). */
export interface StaticAnalystBase { fixed: string; workbook: WorkbookBase | null; publications: Map<string, string>; webHash?: string; closureHash?: string; dispatchRefsHash?: string }
/** V18 WP-P1/P5 opt-in fields (`HardeningBudget`): job reserve, per-execution job cap, stagnation mode, role output caps, root continuations. */
export interface RunBudget extends HardeningBudget {
  /** V22 §3.1: ms one request may keep streaming reasoning without text or tool output; absent means off. */
  modelReasoningTimeoutMs?: number;
  /** 按角色覆寫上一項；未列角色沿用 modelReasoningTimeoutMs。 */
  roleReasoningTimeoutMs?: Partial<Record<HardeningRole, number>>;
  /** Upper bound on admitted model calls (release profile `maxSteps`, transitional mapping). */
  maxModelCalls: number;
  /** Upper bound on observed input+output+reasoning tokens (release profile `maxObservableTokens`). */
  maxObservableTokens: number;
  /** Cumulative job.run admissions across all roles/challenges; absent means unavailable, not zero. */
  maxToolJobs?: number;
  /** G §4.6 HTTP limits; absent fields take DEFAULT_HTTP_LIMITS. Enforced per hop before its request is created. */
  httpRatePerSecond?: number;
  httpBurst?: number;
  maxHttpHops?: number;
  /** G §4.6 opt-in for the concurrent `http.batch` tool; absent/false keeps the single-request surface. */
  allowHttpBatch?: boolean;
  /** V12-1 opt-in for bounded body pacing on single `http.request` calls; effective only with an explicit `deployment.mode: local-docker`. Absent/false refuses `body_pacing`. */
  allowHttpBodyPacing?: boolean;
  /** G §5.5 opt-in for host-managed static TCP replies on callback channels; absent/false keeps receive-only. */
  allowCallbackRespond?: boolean;
  /** G §5.5 opt-in (2026-12-07) for one host-managed static HTTP response per HTTP callback channel; independent of
   * allowCallbackRespond and effective only with an explicit `deployment.mode: local-docker` and a `local-listener` callback. */
  allowCallbackHttpStatic?: boolean;
  /** G §5.5 (2026-12-07): open callback channels per session, integer 1..6; absent takes 4. */
  callbackMaxActivePerSession?: number;
  /** G §4.7: refused connections (same challenge target) before the TCP recheck; 0 turns the judgement off. Absent takes DEFAULT_TARGET_UNREACHABLE. */
  targetUnreachableRefusals?: number;
  /** G §4.7: minimum span from the first to the latest counted refusal, in milliseconds. */
  targetUnreachableSpanMs?: number;
  /**
   * Role-review design §3.2 (M5): consecutive identical (tool, outcomeFingerprint) results of http.request/job.run within one
   * domain-solver execution that switch it to closure. Safe integer >= 2; absent means OFF.
   */
  solverStagnationThreshold?: number;
  /** Role-review design §3.2 (M5): remaining binding time (ms) at or below which a running domain-solver switches to closure. Positive safe integer; absent means OFF. */
  solverClosureReserveMs?: number;
  /**
   * Role-review design §3.2 (r27): optional smaller reserve used while the execution's challenge has no active proposed workbook candidate
   * and no package published in this run. Requires solverClosureReserveMs and must not exceed it; absent keeps the single reserve.
   */
  solverClosureNoCandidateReserveMs?: number;
  /** Role-review design §3.2 (M5): admitted model calls within one domain-solver execution (compaction excluded, V27) after which it switches to closure. Safe integer >= 1; absent means OFF. */
  solverClosureAfterModelCalls?: number;
  /**
   * V6 §2.1 (turn_wall_clock): wall-clock ms since one domain-solver execution's dispatchedAt (new dispatch or task_id resume) after which it
   * switches to soft closure. Safe integer >= 1; absent means OFF. Never interrupts an in-flight model request or tool.
   */
  solverClosureAfterTurnMs?: number;
  /** V12-2: model calls still admitted to one domain-solver execution after it entered closure (1..20); the next one is refused and the child stopped. Compaction neither uses nor hits it (V27). Absent means no limit. */
  solverClosureGraceCalls?: number;
  /** V12-2: wall-clock ms since closure was entered (1000..600000) from which the next model call, compaction included, is refused and the child stopped. Absent means no limit. */
  solverClosureGraceMs?: number;
  /** V3 §2.1.1: single model request wait limit (ms, 1..2147483647); absent means no host request watchdog. */
  modelRequestTimeoutMs?: number;
  /** V3 §2.1.1: response-header wait limit (ms, 1..2147483647, <= modelRequestTimeoutMs); passed to the engine. */
  modelHeaderTimeoutMs?: number;
  /** V3 §2.1.1: stream no-progress limit (ms, 1..2147483647, <= modelRequestTimeoutMs) for the host watchdog. */
  modelStreamIdleTimeoutMs?: number;
  /** V3 §2.1.1: provider retries tolerated per request (0..10). Absent: 0 with any model timeout set, otherwise no interception. */
  maxProviderRetries?: number;
  /** V4 §2.5: non-root child reliability stops isolated before the run stops (0..10, 0 disables). Absent: 2 when any reliability limit is set. */
  maxChildReliabilityStops?: number;
  /** V4 §2.4: true refuses oracle-first completion (every trusted submission needs a Verifier result). Absent means false. */
  requireVerification?: boolean;
  /** V14: least binding time (ms, 1000..600000) a new or resumed domain-solver/recovery-critic/static-analyst dispatch may start with; exactly this much is allowed. Absent means OFF. */
  minDispatchRemainingMs?: number;
  /** V14 opt-in: `job.run` with `wait_ms` and no `completion: 'terminal'` returns a running handle. Never for a Verifier. Absent/false refuses it. */
  allowAsyncJobs?: boolean;
  /** V14 opt-in: the read-only static-analyst role, at most one per challenge, beside an active domain-solver. Absent/false disables the role. */
  allowParallelStaticAnalysis?: boolean;
  /** V14: model calls per static-analyst execution, compaction excluded (1..30, default 12); requires allowParallelStaticAnalysis true. */
  staticAnalystMaxModelCalls?: number;
  /** V14 opt-in: Recovery Critic reads of cleanly settled, unpublished http/job output. Absent/false keeps published refs only. */
  allowCriticSettledOutputRead?: boolean;
  /** V14 opt-in: host-counted inventory line in the hand-back of a locally stopped child. Absent/false keeps the existing notice and its timing. */
  allowIsolationSalvageSummary?: boolean;
}

export interface Binding {
  sessionID: string;
  role: Role;
  parentID: string | null;
  via: 'root' | 'dispatch';
  dispatchCallID?: string;
  challengeId?: string;
  workDir?: string;
  scope: 'run';
  expiresAt: number;
  state: 'active' | 'stopped' | 'revoked';
  boundAt: number;
}

export interface AuditRecord {
  seq: number;
  t: number;
  /** Epoch ms, comparable with other processes' clocks (stub provider request times). */
  at: number;
  sessionID: string;
  op: string;
  allow: boolean;
  reason?: string;
  detail?: unknown;
  role?: Role;
  challengeId?: string;
}

export interface SessionUsage {
  assistantMessages: number;
  availability: 'reported' | 'unavailable';
  input: number;
  output: number;
  reasoning: number;
  /** An assistant message was aborted or never completed, so its usage may have been replaced by zero. */
  incomplete: boolean;
}

/** V15: the slice of the engine client (`@ctf/pi-bridge` `EngineClient`) the control service uses. */
export interface ControlClient {
  /** Adds a session to the inbox check of `session.status` (woken parents). */
  track?(sessionID: string): void;
  /** V20: `compactions` and `omitted` are optional on purpose; a client that does not report them (older doubles) is read as having none. */
  session: Pick<EngineClient['session'], 'promptAsync' | 'children' | 'abort' | 'get'> & {
    messages(input: { sessionID: string }, opts?: CallOptions): Promise<{ data: NormalizedMessage[]; compactions?: readonly NormalizedCompaction[]; omitted?: NormalizedMessage[] }>;
  };
}

export interface Message { info: { id?: string; sessionID?: string; role: string; tokens?: { input: number; output: number; reasoning: number }; error?: { name?: string }; time?: { completed?: number } } }

export interface Resource { run: string; sessionID: string; /** Undefined only for the run-scoped Recovery Critic `artifact.read`. */ challengeId?: string; callID: string; tool: string; httpSlots?: number; /** V12-1: an `http.request` with `body_pacing`. */ paced?: boolean; state: 'active' | 'settled' | 'unknown'; result?: string; job?: string;
  /** r36: `outputSources` keys (HTTP captures) created by this call; their `seq` moves to the `tool.settled` record when the call settles. */
  outputKeys?: string[]; controller: AbortController; deadline: number; execution?: string; timer?: ReturnType<typeof setTimeout>; done?: Promise<unknown>; detachRpc?: () => void;
  /** Hashed/structured facts of the captured result (status, body sha256, sizes) feeding outcomeFingerprint; never raw bytes. */
  outcome?: Record<string, unknown>;
  /** V14: registration order of a domain-solver http.request/job.run within its execution, and whether the stagnation bookkeeping took its outcome. */
  outcomeOrder?: number; outcomeRecorded?: boolean;
  /** V18: bounded call-family hash (stagnationMode family_and_outcome only); never raw arguments. */
  familyFingerprint?: string;
  /** V14: the call was once settled as `cleanup_unknown`, even if a late confirmation followed. */
  hadCleanupUnknown?: boolean;
  /** V14: an opt-in async `job.run`, whose RPC returns while the job may still run. */
  background?: boolean }
export interface TaskStopResult { state: 'stopped' | 'unknown' | 'completed' | 'failed'; resources: 'settled' | 'unknown'; sessionAbort: 'confirmed' | 'unknown' | 'not_required'; executionRef?: string }
export interface ReconStop { reason: string; refs: string[]; result?: TaskStopResult }
/** Role-review design §3.2 (M5): mechanical phase of one domain-solver execution; a new execution (new ref) starts in exploration. */
export interface SolverClosure { state: 'exploration' | 'closure'; reason?: string;
  /** V12-2: when closure was entered, and the model calls admitted since. */
  enteredAt?: number; closureCalls: number; lastOutcomeKey?: string; streak: number; seenArtifactHashes: Set<string>;
  /** V14: outcomes are judged in registration order, so concurrent calls give the same streak whatever order they settle in. Orders up to `evaluatedUpTo` are done; orders up to `resetFloor` no longer count. */
  nextOutcomeOrder: number; evaluatedUpTo: number; resetFloor: number; settledOutcomes: Map<number, SettledOutcome> }
/** V22 §3.2: closed trigger reasons of the soft hand-off checkpoint, in priority order. */
export type SolverCheckpointReason = 'turn_wall_clock' | 'turn_model_calls' | 'post_compaction' | 'heavy_reasoning_streak' | 'heavy_reasoning_total_ms';
/**
 * V22 §3.2: checkpoint state of one domain-solver execution, keyed by its ref. `due` keeps the first reason; `presented` means the host attached the
 * projection to an admitted primary request (not that the model read it), and only from then on are grace calls counted.
 * 唯一可逆的原因是 `post_compaction`：成功寫入工作簿即解除，並留下 `satisfied` 供交回事實使用；其餘原因不可逆。
 */
export interface SolverCheckpoint {
  due?: { reason: SolverCheckpointReason; triggeredAt: number }; presented?: { admitNo: number; at: number; reason: SolverCheckpointReason };
  graceCallsUsed: number;
  /** Confirmed compactions already judged for `post_compaction`; each one is judged once. */
  lastEvaluatedCompactions: number;
  /** 已解除的 `post_compaction`；之後有已結算實驗或新的 `due` 即清除，舊事實不會復活。 */
  satisfied?: { reason: 'post_compaction'; at: number };
}
/**
 * V25 §3.1、V26 §2.1：一個 domain-solver execution 的工作簿與假設節奏計數，不論是否配置檢查點都維護。
 * `hasWorkbookWrite` 不進審計或投影；假設兩欄只進 `state.cadence` 與交回事實，不進檢查點或審計。
 */
export interface SolverCadence { hasWorkbookWrite: boolean; experimentsSinceWorkbook: number; hasHypothesisWrite: boolean; experimentsSinceHypothesis: number }
/** `state.cadence`：純事實，不帶停損語義。 */
export interface SolverCadenceView {
  experiments_since_workbook: number; compactions: number; calls_since_compaction: number;
  /** 首次寫入 hypothesis 前也累加，由 `hypothesis_written` 區分「沒寫過」與「剛寫過」。 */
  experiments_since_hypothesis: number; hypothesis_written: boolean;
  /** V26.2：讀取當下為本題首次 Solver 派發、剩餘牆鐘已過半，且可確認沒有候選或 package；其餘情形（含無法確認）一律省略。 */
  first_turn_half_elapsed_no_candidate?: true;
}
/** V26 §2.2：`host_facts` 每題的 live 方向計數，一律在任何裁切前計算。 */
export interface ChallengeDirectionCounts {
  open_hypotheses: number; open_questions: number; open_hypotheses_missing_test_or_prediction: number;
  /** V32：含有效 `missing_primitives` 的 open 條目數；為 0 時省略，否則三題的常態大小就會超過 host_facts 的 1,024 B。 */
  open_hypotheses_with_missing_primitives?: number; open_questions_with_missing_primitives?: number;
}
/** V22 §3.3: what is known about the reasoning of one primary call; `heavy` stays undefined while a configured threshold lacks evidence. */
export interface ReasoningStepFact {
  settled: boolean; durationMs?: number; reasoningDurationMs?: number; reasoningTokens?: number; heavy: boolean | undefined;
  /** The step was confirmed heavy while its execution was running; later evidence about an ended execution never counts. */
  eventRecorded: boolean;
}
/** `state.checkpoint` of the investigation projection. */
export interface SolverCheckpointView {
  due: true; reason: SolverCheckpointReason; primary_calls: number; calls_since_compaction: number; compactions: number; experiments_since_workbook: number;
  grace_calls_remaining?: number; grace_remaining_min?: number; heavy_reasoning_steps: number; heavy_reasoning_total_ms: number;
}
/** V22 §3.2: facts of one session taken inside the state queue, so building a projection neither changes state nor writes an audit record. */
export interface ContextSnapshot {
  readonly now: number;
  readonly localStop: string | null;
  readonly turn: { readonly dispatchedAt?: number; readonly modelCalls: number } | null;
  readonly closure: { readonly state: SolverClosure['state']; readonly reason: string | null } | null;
  readonly checkpoint?: { readonly executionRef: string; readonly view: Readonly<SolverCheckpointView> };
  /** V25 §3.1：只有唯一且角色相符的 running domain-solver execution 才有；closure 期間仍保留。 */
  readonly cadence?: Readonly<SolverCadenceView>;
}
/** `break`: the call's outcome is unknown, so it neither extends a streak nor blocks the ones behind it. */
export type SettledOutcome = { kind: 'fingerprint'; tool: string; fingerprint: string; family?: string } | { kind: 'break' };
/** r32: instantaneous per-challenge time-reserve fact (see challengeTimeReserve). */
export interface ChallengeTimeReserve {
  active: boolean; mode: 'full' | 'no_candidate'; effectiveReserveMs: number; fullReserveMs: number; noCandidateReserveMs?: number;
  remainingMs: number; remainingBeforeReserveMs: number; remainingBeforeReserveMin: number;
}
export interface Execution { mode: 'sync' | 'background'; source: ChildSource; resultFacts: ChildResult | null;
  /** V4 §2.5: local stop of this child after an isolated model reliability failure; handed back like a recon stop. */
  reliabilityStop?: ReconStop;
  /** V12-2: local stop after the post-closure admissions were used up; never a model reliability failure. */
  closureCapStop?: ReconStop;
  /** V14: local stop after the model calls of one static-analyst execution were used up; never a model reliability failure. */
  staticAnalystCapStop?: ReconStop; version?: string;
  /** V19 B3c: host-validated workbook entry ids bound to this single execution (omitted when none). */
  focusIds?: number[]; ref: string; run: string; parent: string; callID: string; role: Role; challengeId?: string; dispatchedAt?: number; modelCalls?: number; childID?: string; state: 'starting' | 'running' | 'completed' | 'failed' | 'cancelled'; delivered: boolean; noticeMessageID?: string; delivery?: 'queued' | 'consumed' | 'suppressed' | 'stop_reply'; lateResult?: string; initialOutput?: string; result?: string;
  /** V6.1 §1.1: wake state of the idle parent after a background reliability isolation; absent for every other execution. */
  isolationNotice?: 'pending' | 'sent' | 'delivered' | 'failed'; isolationNoticeSentAt?: number; isolationNoticeQueuedAt?: number;
  /** V15: id of the host's own wake synthetic message and at most one paired native abort companion notice. */
  isolationWakeMessageID?: string; isolationCompanionMessageID?: string;
  /** V14: final inventory of a locally stopped execution, plain data only (this record is structuredClone'd). */
  salvageSealed?: ExecutionSalvageSummary }
/** V14: host counters of one execution. Integers, HTTP status codes and publication refs only; never text, paths, URLs or arguments. */
export interface ExecutionTelemetry {
  published: number; publishedRefs: string[]; workbookEntries: number;
  http: { ok: number; failed: number; statusCodes: Record<string, number> };
  job: { exited: number; timedOut: number; other: number; exitCodes: number[] };
  cleanupUnknown: number;
}
export interface ExecutionSalvageSummary extends ExecutionTelemetry { execution: string;
  /** The child stop had not finished when this view was taken. */
  stopPending?: true;
  /** The child stop itself failed; the counts are what the host had recorded by then. */
  stopFailed?: true }
/** Audit op of the parent wake after a stopped background child. */
export type ParentWakeOp = 'model.child_isolated.wake' | 'solver.closure.cap.wake' | 'static_analyst.cap.wake';
/** Result-delivery view of a synchronous dispatch. Identity, source and facts live only on its Execution (the accessors below), so the two cannot disagree. */
/** C design section 3.1: one declaration record per (parent, role); challenge, version and focus ids stay atomically consistent. */
export interface DeclarationRecord { challenge: string; version?: string; focusIds?: number[] }
export interface ConsumedDeclaration { challengeId?: string; version?: string; focusIds?: number[] }
export interface SyncCall {parent:string;callID:string;role:Role;execution:string;childID?:string;source:ChildSource;state: 'active' | 'reading' | 'done'; fingerprint:string;displayed:boolean;facts?:ChildResult|null}
export interface Preparation {sessionID:string;execution:string;version:string;directory:string;metadata:{path:string;sha256:string;size:number}[];files:{path:string;sha256:string;size:number}[]}
export interface Outside { execute: () => Promise<unknown> }

export interface ControlOptions {
  /** Projection content (Recon redesign §4 / Web knowledge §3); omitted fields take defaults. */
  context?: Partial<ContextSettings>;
  experienceStore?: ExperienceStore;
  completionJudges?:Readonly<Record<string,CompletionJudge>>;
  runId?: string;
  client: ControlClient;
  budget: RunBudget;
  /**
   * V15: host-computed model admission of the effective engine config (the Pi config's `effectiveAllowedModels`). When present every
   * `model.call` must name an admitted provider/model; absent keeps the previous behavior (no host-side model filter).
   */
  effectiveAllowedModels?: EffectiveAllowedModels;
  /** Monotonic milliseconds for HTTP refill and peak windows. Defaults to performance.now(). */
  httpMonotonicNow?: () => number;
  /** Absolute time (epoch ms) after which every binding lapses. */
  expiresAt: number;
  /** Engine working directory; relative `read` paths resolve against it. */
  workdir: string;
  /** Skill copy directory of this run; the only tree `read` may reach in this version. */
  skillRoot: string;
  /** Challenges pinned by run preparation; the scope of the intake tools. Absent means none. */
  challenges?: PreparedChallenge[];
  /** Known credentials and other exact strings that must never reach the progress ledger. */
  redactions?: readonly string[];
  /** Incremental human-review projection callback; the full audit remains authoritative. */
  onAudit?: (record: AuditRecord) => void;
  /** 宿主把喚醒訊息交給引擎前呼叫：受理之後的失敗只經引擎事件回報，呼叫端以同一 messageID 認出它。 */
  onHostMessageSent?: (messageID: string) => void;
  /** Run jobs in per-session containers of this tool image (tool image design §4); absent means host-side jobs. */
  toolImage?: string;
  /** Read-only mounts added to every tool container (prefetched crates, design §7); ignored without toolImage. */
  toolMounts?: ReadonlyArray<{ source: string; target: string }>;
  /** Whitelisted environment variables forwarded to tool containers (e.g. CTF_DEPS); ignored without toolImage. */
  toolEnv?: Readonly<Record<string, string>>;
  /** G §4.7 injection points: epoch clock and TCP recheck for the target-unreachable judgement. Default Date.now and run preparation's check. */
  targetClock?: () => number;
  targetProbe?: ReachabilityProbe;
  /** G §4.2 / §5.5: dual-mode deployment profile and passive callback configuration. */
  deployment?: Partial<DeploymentSettings>;
  /** Host-resolved Bearer token for `remote-http-oast`; never forwarded to models or evidence. */
  callbackToken?: string;
  /** Test seam for injecting a deterministic callback backend. */
  callbackBackend?: CallbackBackend;
  /** 僅供測試注入；launch 與 release profile 都不設定，缺省即產品實作。授權目標與額度仍由宿主綁定。 */
  createHttpTools?: typeof createHttpTools;
  /** Role-compression design §2: roles the product config disables; refused at declaration, dispatch (new and resume), binding and tool execution. Absent means none. */
  disabledRoles?: readonly Role[];
  /** Role-compression design §3.2: active domain-solver executions per challenge (pending, starting, running). Default 1; 0 or non-finite turns the limit off. */
  maxConcurrentSolversPerChallenge?: number;
  /** V6.1 §1.1: bounded keep-alive (ms) of a background isolation notice while `sent` or `queued` awaits consumption. Default 5000. */
  isolationNoticeAckMs?: number;
  /** V6.1 §1.1: independent race limit (ms) of the one `promptAsync` wake call after a background isolation. Default 30000:
   * the engine accepts the message only after any pre-delivery compaction of the parent, so a slow summary must not read as a lost wake. */
  isolationWakeTimeoutMs?: number;
  /** V19 Batch 4a: declared model context limits keyed `${provider}/${model}`; normalized in the constructor (invalid entries ignored). */
  modelContextLimits?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
}

export interface VerificationTarget {
  package_version: string;
  preparation: { handle: string; inputs_dir: string; manifest_path: string; candidate_path: string };
  candidate: { size: number; sha256: string; encoding: 'utf8' | 'binary'; preview: string | null; preview_truncated?: true };
  extraction: string | null;
  premises: string[];
  proposed_argv: string[];
  argv_omitted?: number;
  files: { path: string; purpose: string; size: number; sha256: string }[];
  files_omitted?: number;
}
export interface CriticHistoryProjectionEntry { seq: number; challenge?: string; stage: string; route: string; summary: string; reviewed_ids?: number[]; required_checks?: string[]; review_mode?: 'triage' | 'stop_review' }
/** V18 WP-P1 (MF-08): run/challenge resources and the roles able to use them. Host-computed counts and closed enums; workspace roots by logical name only. */
export interface ChallengeChannelSnapshot {
  challenge: string;
  http: { applicable: boolean; remainingHops: number; targetUnreachable: boolean; batch: boolean; bodyPacing: boolean };
  jobs: { remaining: number | 'unavailable'; explorationRemaining?: number; reserve?: number };
  callback: { status: 'unconfigured' | 'prohibited' | 'available'; challengeActiveRemaining?: number; challengeTotalRemaining?: number; runActiveRemaining?: number; runTotalRemaining?: number;
    /** V19 Batch 4b (A4): admitted TCP modes; present only when available with a non-null capability snapshot. */
    tcpModes?: readonly CallbackTcpMode[];
    /** V19 Batch 4b (A4): admitted HTTP modes; present only when available with a non-null capability snapshot. */
    httpModes?: readonly CallbackHttpMode[];
    /** V22 §4.4：本題是否曾有任一通道收到連線或事件；只在 available 時存在，與部署設定的靜態 returnPath 無關。 */
    observedReturnPath?: CallbackObservedReturnPath;
    /** V22 §4.6：停滯的不同靜態 TCP 通道數；只在達到提示門檻（>=2）時存在，僅供提示。 */
    staticTcpStallCount?: number };
  workspace: { roots: string[] };
  roles: Role[];
  /** Hint only, never the sole reason to stop: some observation channel (http, job or callback) still has capacity. */
  anyActiveObservationChannel: boolean;
}
/** V18 WP-P1 (MF-08): what the current session may use: its role's tool families, its callback slots and its execution's job allowance. */
export interface BindingChannelSnapshot {
  role: Role;
  tools: { http: boolean; jobs: boolean; callback: boolean; workspace: boolean };
  callbackSession?: { active: number; activeRemaining: number; totalRemaining: number };
  roleJobsRemaining?: number;
}

export interface StopReadiness {
  challenge: string;
  status: 'ready' | 'blocked' | 'exempt';
  exempt?: 'solved' | 'target_unreachable' | 'time_reserve';
  /** Full counts per code, computed before any trimming. */
  blockers: Record<StopBlocker, number>;
  /** Visible workbook ids per code, trimmed after the full sets were computed. */
  ids: Partial<Record<StopBlocker, number[]>>;
  overflow: boolean;
  remainingMs: number;
  activeChannels: boolean;
}
/**
 * V18 WP-P2: non-authoritative candidate readiness of one immutable package version, recomputed from host records: `verified` (a trusted
 * verification result of this run/challenge/version that still reads verified), `submissionEligible` (the existing completion rules would
 * admit a request now) and `unknownPending` (an earlier external result is still unknown). A failed lookup is `unavailable`, never an error.
 */
export type CandidateReadiness = { version: string; status: 'available'; verified: boolean; submissionEligible: boolean; unknownPending: boolean } | { version: string; status: 'unavailable' };
/** workspace.write 寫入當下的內容 hash 與來源。 */
export interface FileSource { sha256: string; source: ArtifactSource }
/** Verifier job 的固定輸入關聯與終局，供 verification.report 引用。 */
export interface VerificationJob { sessionID: string; execution: string; version: string; association: Record<string, unknown>; terminal: { state: string; exitCode: number | null } }
/** 宿主擷取到的一份輸出；欄位語意見 `ResourceLedger` 的 `outputSources`。 */
export interface OutputSource { source: ArtifactSource; bytes?: Buffer; complete?: boolean; settled: boolean; cleanlySettled: boolean; seq: number; terminalResult?: string }
