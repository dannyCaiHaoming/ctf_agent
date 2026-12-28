/**
 * 能不能停、這回合該提醒什麼、題目處於什麼階段（V23 §2、§3）。
 * 唯讀：不持有可變狀態、全部同步、不寫 audit、不改任何狀態機；回合計數、稽核與其他寫入留在呼叫端。
 * 下層只有 EvidenceFacts 與狀態機；其他依賴是查詢函式，一律在呼叫當下取值。
 */
import type { Publication } from '../artifact-tools.js';
import { STATIC_TCP_STALL_SIGNAL_THRESHOLD, type CallbackManager } from '../callback-tools.js';
import type { CompletionRequests } from '../completion-tools.js';
import type { ExperienceStore } from '../experience-store.js';
import type { ContextPressureDecisionFact } from '../model-reliability.js';
import { PROGRESS_NOTE_CHECKS_MAX, criticReviewApplies, type StopReasonCode, type validateProgressNote } from '../progress-ledger.js';
import { DEFAULT_MIN_DISPATCH_REMAINING_MS, STOP_AND_REPORT_NOTICE, decideRound, type ChallengeClosure, type RoundChallengeView } from '../run-lifecycle.js';
import type { TargetReachability } from '../target-reachability.js';
import { activeEntries } from '../workbook.js';
import type { ContextSettings } from '../../../cli/src/composition/releaseProfile.js';
import type { AuditView } from './audit-view.js';
import type { DispatchState } from './dispatch-state.js';
import type { EvidenceFacts } from './evidence-facts.js';
import { isOpenHypothesis, isOpenQuestion, isClosedQuestion, isProposedCandidate, STOP_READINESS_IDS_MAX, STOP_READINESS_CLOSED_QUESTIONS_MAX, compactChannels, childTruncationFacts, isFirstSolverTurnPastHalfway } from './execution-facts.js';
import { CHALLENGE_ROLES, STOP_BLOCKERS } from './policy.js';
import { auditDetail, HOST_FACTS_MAX_BYTES } from './projections.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { SolverLifecycle } from './solver-lifecycle.js';
import { computeTimeReserve } from './time-reserve.js';
import type { AuditRecord, Binding, BindingChannelSnapshot, ChallengeChannelSnapshot, ChallengeDirectionCounts, ChallengePhase, ChallengeTimeReserve, ControlOptions, Execution, Role, SolverCheckpointReason, StopBlocker, StopReadiness } from './types.js';

/** V12-3: from this many whole minutes before the time reserve, a stop warning states that a Critic re-review still fits. */
const CRITIC_REREVIEW_MIN_MINUTES = 3;
/** `host_facts` 區塊；每題的其他欄位依序為 phase、stop_readiness、channels、direction。 */
type HostFactsBlock = { challenges: Array<Record<string, unknown> & { challenge: string }>; omitted?: Record<string, number> };
const hostFactsFit = (block: HostFactsBlock) => Buffer.byteLength(JSON.stringify(block), 'utf8') <= HOST_FACTS_MAX_BYTES;

export interface ControlFactsDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  settings(): { contextSettings(): ContextSettings; httpBodyPacingEnabled(): boolean; readonly disabledRoles: ReadonlySet<Role> };
  audit(): readonly AuditRecord[];
  auditView(): Pick<AuditView, 'closuresSinceReview' | 'latestCriticNote' | 'criticReviewsFor' | 'postCriticPendingEntries' | 'criticExecutionWroteNote' | 'executionStartSeq' | 'domainDispatchedSince' | 'latestCriticZeroNote' | 'latestCriticRedirectWithChecks'>;
  evidence(): Pick<EvidenceFacts, 'auditProvenance' | 'latestPackages'>;
  dispatch(): Pick<DispatchState, 'executionView'>;
  solver(): Pick<SolverLifecycle, 'handoverFacts' | 'contextPressureOf' | 'experimentsSince' | 'skipReviewUsedWithActiveChannels'>;
  ledger(): Pick<ResourceLedger, 'admittedJobs' | 'remainingHttpHops' | 'explorationJobsRemaining' | 'roleJobsRemaining'>;
  callbacks(): Pick<CallbackManager, 'availability' | 'quotaSnapshot' | 'capabilitySnapshot' | 'refreshObservations' | 'staticTcpStallCount' | 'observedReturnPath'>;
  reachability(): Pick<TargetReachability, 'fact' | 'snapshot'>;
  publicationSnapshot(): readonly Publication[];
  completionSnapshot(): ReturnType<CompletionRequests['snapshot']>;
  submissionSnapshot: CompletionRequests['submissionSnapshot'];
  admitted(): number;
  observed(): number;
}

export class ControlFacts {
  constructor(private readonly deps: ControlFactsDeps) {}

  private get options(): ControlOptions { return this.deps.options(); }

  /** Display-only numbers at a hand-back boundary, all from existing host records; carries no advice. */
  decisionFacts(e: Execution): { remainingMs: number; turnMs: number; dispatches: Record<string, number>; packaged: boolean; remainingJobs?: number; criticNotesWritten?: number; closuresSinceReview?: number; unreviewedRefutations?: number; criticReviewRecommended?: boolean;
    childLengthTruncations?: number; emptyChildResult?: boolean; contextPressure?: ContextPressureDecisionFact; checkpointReason?: SolverCheckpointReason; heavyReasoningSteps?: number;
    experimentsSinceHypothesis?: number; hypothesisWritten?: boolean; firstTurnHalfElapsedNoCandidate?: true } {
    const { checkpointReason, heavyReasoningSteps, experimentsSinceHypothesis, hypothesisWritten } = this.deps.solver().handoverFacts(e.ref);
    const now = Date.now(), dispatches: Record<string, number> = {};
    for (const x of this.deps.dispatch().executionView.values()) if (x.run === e.run && x.challengeId === e.challengeId) dispatches[x.role] = (dispatches[x.role] ?? 0) + 1;
    let closuresSinceReview = 0;
    let unreviewedRefutations = 0;
    let criticReviewRecommended = false;
    let criticNotesWritten: number | undefined;
    if (e.challengeId !== undefined) {
      closuresSinceReview = this.deps.auditView().closuresSinceReview(e.challengeId);
      criticReviewRecommended = this.criticReviewRecommended(e.challengeId, now, e.run);
      if (this.options.experienceStore && this.deps.settings().contextSettings().workbook) {
        unreviewedRefutations = this.deps.evidence().auditProvenance(e.run, e.challengeId, this.options.experienceStore.allRecords(e.run, e.challengeId)).unreviewedRefutations.length;
      }
    }
    // V9-2: a Critic execution that ended without any admitted note reviewed nothing. It has no challenge binding, so the pending review signal is the
    // maximum over this run's challenges that still need one. A Critic that did write a note keeps the previous shape.
    // V14.1: notes are attributed to this execution, so an earlier note of a resumed session does not count for it.
    if (e.role === 'recovery-critic' && !this.deps.auditView().criticExecutionWroteNote(e, this.deps.auditView().executionStartSeq(e.ref))) {
      criticNotesWritten = 0;
      const pending = (this.options.challenges ?? []).filter(c => this.criticReviewRecommended(c.id, now, e.run)).map(c => this.deps.auditView().closuresSinceReview(c.id));
      if (pending.length) { closuresSinceReview = Math.max(...pending); criticReviewRecommended = true; }
    }
    return { remainingMs: Math.max(0, this.options.expiresAt - now), turnMs: Math.max(0, now - (e.dispatchedAt ?? now)), dispatches,
      packaged: e.challengeId !== undefined && this.deps.publicationSnapshot().some(p => p.source.run === e.run && p.source.challenge === e.challengeId && p.source.kind === 'package'),
      // r34: run-wide job.run quota, only when a job limit is configured.
      ...(this.options.budget.maxToolJobs !== undefined ? { remainingJobs: Math.max(0, this.options.budget.maxToolJobs - this.deps.ledger().admittedJobs) } : {}),
      ...(criticNotesWritten === 0 ? { criticNotesWritten } : {}),
      // r35: hand-back Critic-review signals, omitted when 0 so clean/no-workbook shapes are unchanged.
      ...(closuresSinceReview > 0 ? { closuresSinceReview } : {}),
      ...(unreviewedRefutations > 0 ? { unreviewedRefutations } : {}),
      // V5 §2.2.1: omitted unless the Closure-to-Critic review condition holds.
      ...(criticReviewRecommended ? { criticReviewRecommended: true } : {}),
      // V18: child truncation facts, omitted when zero so existing shapes are unchanged.
      ...childTruncationFacts(e.resultFacts),
      // V22 §3.2: hand-over facts of this execution, omitted unless its checkpoint was due (or a `post_compaction` one was satisfied by a
      // workbook write with no experiment since, outside closure) or a heavy step was confirmed while it ran.
      ...(checkpointReason ? { checkpointReason } : {}), ...(heavyReasoningSteps > 0 ? { heavyReasoningSteps } : {}),
      // V26 §2.3：handoverFacts 依 ref 查角色，這裡再查 e.role；兩者不一致時不得帶出 Solver 專屬欄位。0 與 false 是合法事實，照常輸出。
      ...(e.role === 'domain-solver' && experimentsSinceHypothesis !== undefined && hypothesisWritten !== undefined ? { experimentsSinceHypothesis, hypothesisWritten } : {}),
      // V26.2 §2.4：讀取當下的正向事實，不成立或無法確認時省略。
      ...(this.firstTurnHalfElapsedNoCandidate(e, now) ? { firstTurnHalfElapsedNoCandidate: true as const } : {}),
      // V19 Batch 4a: pure read of the cached evaluation; omitted unless this execution triggered context pressure.
      ...(() => { const contextPressure = this.deps.solver().contextPressureOf(e.ref); return contextPressure ? { contextPressure } : {}; })() };
  }
  /**
   * V5 §2.2.1: whether a Recovery Critic review is recommended before the same domain-solver route continues. Always false without an experience
   * store or with the workbook off (no candidate state and no Critic workbook view). Otherwise true only when, for this challenge, at least one
   * exploration closure happened since the latest applicable Critic note or proposed candidate, no package is published, no proposed candidate
   * is active, the time reserve is not active and the target is not marked unreachable.
   */
  criticReviewRecommended(challenge: string, now: number, run: string = this.options.runId ?? 'run'): boolean {
    const store = this.options.experienceStore;
    if (!store || !this.deps.settings().contextSettings().workbook) return false;
    if (this.deps.auditView().closuresSinceReview(challenge) < 1) return false;
    if (this.deps.publicationSnapshot().some(p => p.source.run === run && p.source.challenge === challenge && p.source.kind === 'package')) return false;
    if (activeEntries(store.allRecords(run, challenge)).some(x => x.slot === 'candidate' && (x.status ?? 'proposed') === 'proposed')) return false;
    if (this.challengeTimeReserve(challenge, now, this.options.expiresAt, run)?.active) return false;
    return !this.deps.reachability().fact(challenge);
  }
  /**
   * r27: whether the full time reserve applies to a challenge. True when this run published a package for it or the workbook
   * holds an active proposed candidate; unknown sources (no challenge, no store, workbook off) also answer true so the reserve never shrinks blindly.
   */
  hasCandidateOrPackageForChallenge(run: string, challenge: string | undefined): boolean {
    if (challenge === undefined) return true;
    if (this.deps.publicationSnapshot().some(p => p.source.run === run && p.source.challenge === challenge && p.source.kind === 'package')) return true;
    const store = this.options.experienceStore;
    if (!store || !this.deps.settings().contextSettings().workbook) return true;
    return activeEntries(store.allRecords(run, challenge)).some(isProposedCandidate);
  }
  /**
   * V26.2 §2.2：首次 Solver 派發的剩餘牆鐘已過半，且可確認本題沒有候選或 package。純讀；先判時間，多數查詢不必讀 store。
   * 候選狀態無從確認（缺題號、無 store、工作簿關閉）時沿用上面的保守語義，回 false。
   */
  firstTurnHalfElapsedNoCandidate(e: Execution, now: number, expiresAt: number = this.options.expiresAt): boolean {
    return isFirstSolverTurnPastHalfway(this.deps.dispatch().executionView.values(), e, now, expiresAt) && !this.hasCandidateOrPackageForChallenge(e.run, e.challengeId);
  }
  /** 題目當下的時間保留事實（r32）；計算見 computeTimeReserve。 */
  challengeTimeReserve(challenge: string | undefined, now: number, expiresAt: number = this.options.expiresAt, run: string = this.options.runId ?? 'run'): ChallengeTimeReserve | undefined {
    return computeTimeReserve(this.options.budget, now, expiresAt, () => this.hasCandidateOrPackageForChallenge(run, challenge));
  }
  /**
   * V18 WP-P1 (MF-08): read-only channel facts. The challenge layer needs a challenge (a run-scoped Coordinator/Critic names one; a challenge
   * binding defaults to its own); the binding layer needs a binding. Pure projection: nothing is reserved, consumed or audited.
   */
  channelCapabilities(binding?: Binding, challengeId?: string): { challenge?: ChallengeChannelSnapshot; binding?: BindingChannelSnapshot } {
    const id = challengeId ?? binding?.challengeId;
    const challenge = id !== undefined ? this.options.challenges?.find(c => c.id === id) : undefined;
    const callbackStatus = this.deps.callbacks().availability().status;
    let challengeSnapshot: ChallengeChannelSnapshot | undefined;
    if (challenge) {
      const quota = this.deps.callbacks().quotaSnapshot({ challengeId: challenge.id });
      const remainingHops = this.deps.ledger().remainingHttpHops();
      const targetUnreachable = !!this.deps.reachability().fact(challenge.id), applicable = challenge.target !== null;
      const max = this.options.budget.maxToolJobs, exploration = this.deps.ledger().explorationJobsRemaining();
      const jobsRemaining = max === undefined ? 'unavailable' as const : Math.max(0, max - this.deps.ledger().admittedJobs);
      const callbackRoom = callbackStatus === 'available' && (quota.challenge?.activeRemaining ?? 0) > 0 && (quota.challenge?.totalRemaining ?? 0) > 0 &&
        (quota.run?.activeRemaining ?? 0) > 0 && (quota.run?.totalRemaining ?? 0) > 0;
      // V19 Batch 4b (A4): mode sets only when available with a non-null capability snapshot (backend missing stays null).
      const callbackCapabilities = this.deps.callbacks().capabilitySnapshot();
      // V22 §4.4：先拉最新觀測，讓從未 poll 的通道也反映在投影裡；這一步不寫審計。
      if (callbackStatus === 'available') this.deps.callbacks().refreshObservations();
      const stalledChannels = this.deps.callbacks().staticTcpStallCount(challenge.id);
      challengeSnapshot = { challenge: challenge.id,
        http: { applicable, remainingHops, targetUnreachable, batch: this.options.budget.allowHttpBatch === true, bodyPacing: this.deps.settings().httpBodyPacingEnabled() },
        jobs: { remaining: jobsRemaining, ...(exploration !== undefined ? { explorationRemaining: exploration, reserve: this.options.budget.verificationJobReserve! } : {}) },
        callback: { status: callbackStatus, ...(callbackStatus === 'available' ? { challengeActiveRemaining: quota.challenge!.activeRemaining, challengeTotalRemaining: quota.challenge!.totalRemaining,
          runActiveRemaining: quota.run!.activeRemaining, runTotalRemaining: quota.run!.totalRemaining,
          ...(callbackCapabilities ? { tcpModes: callbackCapabilities.tcp.availableModes, httpModes: callbackCapabilities.http.availableModes } : {}),
          observedReturnPath: this.deps.callbacks().observedReturnPath(challenge.id),
          ...(stalledChannels >= STATIC_TCP_STALL_SIGNAL_THRESHOLD ? { staticTcpStallCount: stalledChannels } : {}) } : {}) },
        workspace: { roots: ['materials', 'work', 'published', ...(callbackStatus === 'available' ? ['callbacks'] : [])] },
        roles: CHALLENGE_ROLES.filter(role => !this.deps.settings().disabledRoles.has(role)),
        anyActiveObservationChannel: (applicable && !targetUnreachable && remainingHops > 0) || (jobsRemaining === 'unavailable' || (exploration ?? jobsRemaining) > 0) || callbackRoom };
    }
    let bindingSnapshot: BindingChannelSnapshot | undefined;
    if (binding) {
      const challengeRole = CHALLENGE_ROLES.includes(binding.role) && binding.challengeId !== undefined;
      const observing = challengeRole && (binding.role === 'recon' || binding.role === 'domain-solver');
      const tools = { http: observing, jobs: challengeRole && binding.role !== 'static-analyst', callback: observing && callbackStatus === 'available', workspace: challengeRole };
      const session = tools.callback ? this.deps.callbacks().quotaSnapshot({ sessionID: binding.sessionID }).session : undefined;
      const roleJobs = tools.jobs ? this.deps.ledger().roleJobsRemaining(binding) : undefined;
      bindingSnapshot = { role: binding.role, tools, ...(session ? { callbackSession: { active: session.active, activeRemaining: session.activeRemaining, totalRemaining: session.totalRemaining } } : {}),
        ...(roleJobs !== undefined ? { roleJobsRemaining: roleJobs } : {}) };
    }
    return { ...(challengeSnapshot ? { challenge: challengeSnapshot } : {}), ...(bindingSnapshot ? { binding: bindingSnapshot } : {}) };
  }
  /** Channels with remaining capacity, as the same host facts `anyActiveObservationChannel` is built from. */
  availableChannelNames(challenge: string): string[] {
    const c = this.channelCapabilities(undefined, challenge).challenge;
    if (!c) return [];
    return [...(c.http.applicable && !c.http.targetUnreachable && c.http.remainingHops > 0 ? ['http'] : []),
      ...(c.jobs.remaining === 'unavailable' || (c.jobs.explorationRemaining ?? c.jobs.remaining) > 0 ? ['jobs'] : []),
      ...(compactChannels(c).callback === 'available' ? ['callback'] : [])];
  }
  /** V18 WP-P1: `progress.read.channels`: every challenge of the run by id, plus the caller's binding layer. */
  progressChannels(binding: Binding): { challenges: Record<string, Omit<ChallengeChannelSnapshot, 'challenge'>>; binding: BindingChannelSnapshot } {
    const challenges: Record<string, Omit<ChallengeChannelSnapshot, 'challenge'>> = {};
    for (const c of this.options.challenges ?? []) { const { challenge: _id, ...rest } = this.channelCapabilities(undefined, c.id).challenge!; challenges[c.id] = rest; }
    return { challenges, binding: this.channelCapabilities(binding).binding! };
  }
  /**
   * V18 WP-P2: host phase of one challenge. `verify_ready`: a package is published or a candidate is proposed; `integrate`: at least 3 active
   * facts, a supported hypothesis, a solver closure (other than time reserve), or half of the exploration job allowance admitted; else `explore`.
   * Counts and statuses only; never reads entry text.
   */
  challengePhase(challengeId: string): ChallengePhase {
    const run = this.options.runId ?? 'run', store = this.options.experienceStore;
    const active = store && this.deps.settings().contextSettings().workbook ? activeEntries(store.workbookRecords(run, challengeId)) : [];
    if (this.deps.publicationSnapshot().some(p => p.source.run === run && p.source.challenge === challengeId && p.source.kind === 'package')
      || active.some(isProposedCandidate)) return 'verify_ready';
    const facts = active.filter(e => e.slot === 'facts').length, supported = active.some(e => e.slot === 'hypotheses' && e.status === 'supported');
    const closure = this.deps.audit().some(a => a.allow && a.op === 'solver.closure' && (a.detail as Record<string, unknown> | undefined)?.challengeId === challengeId
      && (a.detail as Record<string, unknown>).trigger !== 'time_reserve');
    const max = this.options.budget.maxToolJobs, capacity = max === undefined ? undefined : max - (this.options.budget.verificationJobReserve ?? 0);
    const halfJobs = capacity !== undefined && capacity > 0 && this.deps.ledger().admittedJobs * 2 >= capacity;
    return facts >= 3 || supported || closure || halfJobs ? 'integrate' : 'explore';
  }
  /**
   * V18 WP-P4/P5b: the `host_facts` block of the Coordinator/Critic context: per challenge (in run order) its phase, stop readiness (status and
   * non-zero blocker counts) and compact channels. Time-invariant between state changes (no remaining time). At most HOST_FACTS_MAX_BYTES:
   * deterministic trimming from the last challenge backwards, first channels, then blocker counts, then whole challenges, each counted in `omitted`.
   * V26 §2.2: the trimmed block is then final; live direction counts only use the bytes it leaves free.
   */
  hostFacts(ids: readonly string[], now: number): Record<string, unknown> | undefined {
    if (!ids.length) return undefined;
    const entries = ids.map(id => {
      const r = this.stopReadiness(id, now), channels = this.channelCapabilities(undefined, id).challenge;
      const blockers = Object.fromEntries(STOP_BLOCKERS.filter(code => r.blockers[code] > 0).map(code => [code, r.blockers[code]]));
      return { challenge: id, phase: this.challengePhase(id),
        stop_readiness: { status: r.status, ...(r.exempt ? { exempt: r.exempt } : {}), ...(Object.keys(blockers).length ? { blockers } : {}), ...(r.overflow ? { overflow: true } : {}) } as Record<string, unknown>,
        ...(channels ? { channels: compactChannels(channels) } : {}) } as HostFactsBlock['challenges'][number];
    });
    const omitted = { channels: 0, blockers: 0, challenges: 0 };
    const build = (): HostFactsBlock => ({ challenges: entries, ...(omitted.channels || omitted.blockers || omitted.challenges
      ? { omitted: Object.fromEntries(Object.entries(omitted).filter(([, n]) => n > 0)) } : {}) });
    const fits = () => hostFactsFit(build());
    for (const level of ['channels', 'blockers', 'challenges'] as const) {
      for (let i = entries.length - 1; i >= 0 && !fits(); i--) {
        const e = entries[i]!;
        if (level === 'channels' && e.channels !== undefined) { delete e.channels; omitted.channels++; }
        else if (level === 'blockers' && (e.stop_readiness as Record<string, unknown>).blockers !== undefined) { delete (e.stop_readiness as Record<string, unknown>).blockers; omitted.blockers++; }
        else if (level === 'challenges') { entries.splice(i, 1); omitted.challenges++; }
      }
      if (fits()) break;
    }
    return this.withDirectionCounts(build());
  }
  /**
   * V26 §2.2：在已裁切完的 V18 基準上附加每題 `direction`。放不下時由尾端逐題整塊略去並計入 `omitted.direction`；連計數都放不下就原樣退回基準，
   * 所以新欄位永遠不會擠掉既有事實。沒有 store 或工作簿關閉時不是略去，而是沒有這項事實，故不計數。
   */
  private withDirectionCounts(base: HostFactsBlock): HostFactsBlock {
    const store = this.options.experienceStore;
    if (!store || !this.deps.settings().contextSettings().workbook || !base.challenges.length) return base;
    const directions = base.challenges.map(c => this.directionCounts(store, c.challenge));
    for (let kept = directions.length; kept >= 0; kept--) {
      const dropped = directions.length - kept;
      const block: HostFactsBlock = { challenges: base.challenges.map((c, i) => i < kept ? { ...c, direction: directions[i] } : c),
        ...(base.omitted || dropped ? { omitted: { ...base.omitted, ...(dropped ? { direction: dropped } : {}) } } : {}) };
      if (hostFactsFit(block)) return block;
    }
    return base;
  }
  /** 與 stopReadiness、challengePhase 同一折疊口徑；只看欄位有無，不讀內容。`prediction` 已由折疊濾掉空白，`test` 只濾掉非字串。 */
  private directionCounts(store: ExperienceStore, challengeId: string): ChallengeDirectionCounts {
    const active = activeEntries(store.workbookRecords(this.options.runId ?? 'run', challengeId)), hypotheses = active.filter(isOpenHypothesis), questions = active.filter(isOpenQuestion);
    const withMissing = (entries: typeof active) => entries.filter(e => e.missing_primitives?.length).length;
    const hypothesesWithMissing = withMissing(hypotheses), questionsWithMissing = withMissing(questions);
    return { open_hypotheses: hypotheses.length, open_questions: questions.length,
      open_hypotheses_missing_test_or_prediction: hypotheses.filter(e => !e.test?.trim() || e.prediction === undefined).length,
      ...(hypothesesWithMissing > 0 ? { open_hypotheses_with_missing_primitives: hypothesesWithMissing } : {}),
      ...(questionsWithMissing > 0 ? { open_questions_with_missing_primitives: questionsWithMissing } : {}) };
  }
  /** V21 (設計 §3 第二張表): why a challenge is closed, from host facts only; `null` while it is open. First match wins, in table order. */
  challengeClosure(challenge: string): ChallengeClosure | null {
    const run = this.options.runId ?? 'run', records = this.deps.completionSnapshot().filter(r => r.run === run && r.challenge === challenge);
    if (records.some(r => r.solved)) return 'solved';
    if (this.deps.reachability().snapshot()[challenge]?.active === true) return 'target_unreachable';
    // `in_flight` is deliberately not read: a call in flight keeps the root busy, so it never reaches a round decision.
    const submission = this.deps.submissionSnapshot(run, challenge, this.options.completionJudges?.[challenge]);
    if (submission.unknown_pending) return 'submission_unknown';
    if (submission.judge_available && submission.remaining === 0) return 'submission_exhausted';
    if (!submission.judge_available && records.some(r => r.state === 'candidate_only')) return 'candidate_only';
    return null;
  }
  /** V21 (設計 §3 第 3 列、§4): open challenges holding an active proposed candidate, or a newest package version with no completion record in this run. */
  unprocessedCandidateChallenges(open: readonly string[]): string[] {
    const run = this.options.runId ?? 'run', store = this.options.experienceStore, workbook = !!store && this.deps.settings().contextSettings().workbook;
    const latest = new Map(this.deps.evidence().latestPackages()), records = this.deps.completionSnapshot().filter(r => r.run === run);
    return open.filter(id => {
      const proposed = workbook && activeEntries(store!.allRecords(run, id)).some(isProposedCandidate);
      const version = latest.get(id);
      return proposed || (version !== undefined && !records.some(r => r.challenge === id && r.version === version));
    });
  }
  roundChallengeView(challenge: string, store: ExperienceStore | undefined, clean: (text: string) => string): RoundChallengeView {
    const run = this.options.runId ?? 'run', view: RoundChallengeView = { id: challenge, channels: this.availableChannelNames(challenge), requiredChecks: [], closedQuestionIds: [], openQuestionIds: [], openHypothesisIds: [] };
    const note = this.deps.auditView().latestCriticRedirectWithChecks(challenge);
    const requiredChecks = (note?.checks ?? []).slice(0, PROGRESS_NOTE_CHECKS_MAX).map(clean);
    const withChecks = note && requiredChecks.length ? { requiredChecks, experimentsSinceCheckNote: this.deps.solver().experimentsSince(challenge, note.seq) } : {};
    if (!store || !this.deps.settings().contextSettings().workbook) return { ...view, ...withChecks };
    const rows = store.allRecords(run, challenge), active = activeEntries(rows);
    return { ...view, ...withChecks,
      closedQuestionIds: this.deps.auditView().postCriticPendingEntries(challenge, rows).filter(isClosedQuestion).map(e => e.id).sort((a, b) => a - b),
      openQuestionIds: active.filter(isOpenQuestion).map(e => e.id),
      openHypothesisIds: active.filter(isOpenHypothesis).map(e => e.id) };
  }
  /**
   * V18 WP-P1: read-only stop readiness of one challenge. Exempt when solved by a trusted result, the target is confirmed unreachable or the time
   * reserve is active. Blocker sets are computed in full first; the visible ids are trimmed afterwards (16 in all, 8 closed questions).
   */
  stopReadiness(challengeId: string, now = Date.now()): StopReadiness {
    const run = this.options.runId ?? 'run', store = this.options.experienceStore, workbook = !!store && this.deps.settings().contextSettings().workbook;
    const ids: Record<StopBlocker, number[]> = Object.fromEntries(STOP_BLOCKERS.map(code => [code, [] as number[]] as const)) as Record<StopBlocker, number[]>;
    const counts: Record<StopBlocker, number> = Object.fromEntries(STOP_BLOCKERS.map(code => [code, 0])) as Record<StopBlocker, number>;
    const reviews = this.deps.auditView().criticReviewsFor(challengeId);
    if (workbook) {
      const rows = store!.allRecords(run, challengeId), active = activeEntries(rows), { allUnreviewedRefutations } = this.deps.evidence().auditProvenance(run, challengeId, rows);
      const refutation = (e: { slot: string; status?: string }) => e.slot === 'refuted' || (e.slot === 'hypotheses' && e.status === 'refuted');
      ids.unreviewed_refutations = [...allUnreviewedRefutations];
      const pending = this.deps.auditView().postCriticPendingEntries(challengeId, rows).filter(e => e.role !== 'recovery-critic');
      ids.post_critic_closed_questions = pending.filter(isClosedQuestion).map(e => e.id);
      ids.post_critic_entries = pending.filter(e => !refutation(e) && !isClosedQuestion(e)).map(e => e.id);
      ids.open_hypotheses = active.filter(isOpenHypothesis).map(e => e.id);
      ids.open_questions = active.filter(isOpenQuestion).map(e => e.id);
      ids.proposed_candidates = active.filter(isProposedCandidate).map(e => e.id);
    }
    for (const code of STOP_BLOCKERS) counts[code] = ids[code].length;
    if (!this.deps.settings().disabledRoles.has('recovery-critic') && reviews.length === 0) counts.no_critic_review = 1;
    const latestCritic = this.deps.auditView().latestCriticNote(challengeId);
    if (latestCritic?.detail.route === 'redirect' && !this.deps.auditView().domainDispatchedSince(challengeId, latestCritic.seq)) counts.critic_redirect_unexecuted = 1;
    if (this.deps.auditView().latestCriticZeroNote(run,this.deps.dispatch().executionView)) counts.latest_critic_zero_note = 1;
    // Trim only after the full sets: closed questions first (at most 8), then the other codes in fixed order up to 16 ids in all.
    let room = STOP_READINESS_IDS_MAX, overflow = false;
    const visible: Partial<Record<StopBlocker, number[]>> = {};
    for (const code of ['post_critic_closed_questions', ...STOP_BLOCKERS.filter(c => c !== 'post_critic_closed_questions')] as StopBlocker[]) {
      const all = [...ids[code]].sort((a, b) => a - b);
      if (!all.length) continue;
      const take = Math.min(all.length, room, code === 'post_critic_closed_questions' ? STOP_READINESS_CLOSED_QUESTIONS_MAX : room);
      if (take < all.length) overflow = true;
      if (take > 0) visible[code] = all.slice(0, take);
      room -= take;
    }
    const solved = this.deps.completionSnapshot().some(r => r.run === run && r.challenge === challengeId && r.solved);
    const unreachable = this.deps.reachability().snapshot()[challengeId]?.active === true, reserve = this.challengeTimeReserve(challengeId, now)?.active === true;
    const exempt = solved ? 'solved' as const : unreachable ? 'target_unreachable' as const : reserve ? 'time_reserve' as const : undefined;
    const blocked = STOP_BLOCKERS.some(code => counts[code] > 0);
    return { challenge: challengeId, status: exempt ? 'exempt' : blocked ? 'blocked' : 'ready', ...(exempt ? { exempt } : {}), blockers: counts, ids: visible, overflow,
      remainingMs: Math.max(0, this.options.expiresAt - now), activeChannels: this.channelCapabilities(undefined, challengeId).challenge?.anyActiveObservationChannel ?? false };
  }
  /** V18 WP-P1: the run-level aggregate of every challenge's readiness (blocked if any non-exempt challenge is blocked; exempt only when all are). */
  stopReadinessSummary(now = Date.now()) {
    const all = (this.options.challenges ?? []).map(c => this.stopReadiness(c.id, now)), open = all.filter(r => r.status !== 'exempt');
    const blockers = Object.fromEntries(STOP_BLOCKERS.map(code => [code, code === 'latest_critic_zero_note' ? Math.max(0, ...open.map(r => r.blockers[code]))
      : open.reduce((sum, r) => sum + r.blockers[code], 0)])) as Record<StopBlocker, number>;
    return { status: (all.length && !open.length ? 'exempt' : open.some(r => r.status === 'blocked') ? 'blocked' : 'ready') as StopReadiness['status'],
      remainingMs: Math.max(0, this.options.expiresAt - now), activeChannels: (open.length ? open : all).some(r => r.activeChannels),
      skipReviewUsedWithActiveChannels: this.deps.solver().skipReviewUsedWithActiveChannels, blockers, overflow: open.some(r => r.overflow), challenges: all };
  }
  /**
   * V21 (設計 §5): what the host knows about a Coordinator `stop_reason_code`. Only the five checkable codes are judged; `undefined` for the rest.
   * `fact` is built from host numbers and fixed words only, never from model text.
   */
  stopReasonSupport(code: StopReasonCode, scope: readonly string[], now: number): { supported: boolean; fact: string } | undefined {
    const run = this.options.runId ?? 'run', solved = new Set(this.deps.completionSnapshot().filter(r => r.run === run && r.solved).map(r => r.challenge));
    const unsolved = scope.filter(id => !solved.has(id)), remainingMin = Math.floor(Math.max(0, this.options.expiresAt - now) / 60_000);
    const every = (test: (id: string) => boolean) => unsolved.length > 0 && unsolved.every(test);
    switch (code) {
      case 'solved': return { supported: scope.length > 0 && unsolved.length === 0, fact: `未被可信回執確認解出的題目：${unsolved.join(',') || '無'}` };
      case 'target_unreachable': {
        const reachable = unsolved.filter(id => this.deps.reachability().snapshot()[id]?.active !== true);
        return { supported: every(id => !reachable.includes(id)), fact: `reachability 未確認不可達的題目：${reachable.join(',') || '無'}` };
      }
      case 'budget_exhausted': {
        const b = this.options.budget, supported = this.deps.admitted() >= b.maxModelCalls || this.deps.observed() >= b.maxObservableTokens;
        return { supported, fact: `模型呼叫 ${this.deps.admitted()}/${b.maxModelCalls}、可觀測 token ${this.deps.observed()}/${b.maxObservableTokens}，額度未用完` };
      }
      case 'time_reserve': {
        if (this.options.budget.solverClosureReserveMs === undefined) return { supported: false, fact: `未配置 time_reserve（solverClosureReserveMs），剩餘 ${remainingMin} 分鐘` };
        const inactive = unsolved.filter(id => this.challengeTimeReserve(id, now)?.active !== true);
        return { supported: every(id => !inactive.includes(id)), fact: `time_reserve 未生效的題目：${inactive.join(',') || '無'}，剩餘 ${remainingMin} 分鐘` };
      }
      case 'channels_exhausted': {
        const open = unsolved.filter(id => this.channelCapabilities(undefined, id).challenge?.anyActiveObservationChannel !== false);
        return { supported: every(id => !open.includes(id)), fact: `仍有可用渠道的題目：${open.join(',') || '無'}` };
      }
      default: return undefined;
    }
  }
  /**
   * V21 (設計 §5): reply facts for a Coordinator `stop_and_report`. The note is always accepted and recorded; this only tells the Coordinator that the
   * record does not end the run, and, for a checkable `stop_reason_code` the host cannot support, which facts disagree. Independent of
   * `skip_review_reason` and of the workbook (so it never rides on coordinatorNoteWarnings' early return).
   */
  stopAndReportFacts(binding: Binding, note: ReturnType<typeof validateProgressNote>, now: number): { warnings: string[]; stopReasonSupported?: boolean } {
    if (binding.role !== 'coordinator' || note.route !== 'stop_and_report') return { warnings: [] };
    const warnings = [STOP_AND_REPORT_NOTICE];
    if (note.stop_reason_code === undefined) return { warnings };
    const support = this.stopReasonSupport(note.stop_reason_code, note.challenge !== undefined ? [note.challenge] : (this.options.challenges ?? []).map(c => c.id), now);
    if (!support) return { warnings };
    if (!support.supported) warnings.push(`stop_reason_code=${note.stop_reason_code} 與宿主事實不符：${support.fact}`);
    return { warnings, stopReasonSupported: support.supported };
  }
  /**
   * Role-review design §3.6 (M1/M3): non-blocking reminders on a Coordinator progress.note; the note itself is always accepted.
   * stop_and_report without skip_review_reason: unreviewed refutations, open hypotheses, open questions, post-Critic entries or (r28) working-role
   * entries with no applicable Critic note yet, (r32) a latest attributed Critic redirect with required_checks and no later domain-solver
   * dispatch.register or dispatch.resume for that challenge (all while the target is not currently unreachable), or proposed candidates.
   * redirect with required_checks: fewer new Coordinator `questions` entries (excluding `supersedes`) for that challenge since the latest applicable Critic note than `required_checks.length`.
   */
  coordinatorNoteWarnings(binding:Binding,note:ReturnType<typeof validateProgressNote>):string[] {
    const store=this.options.experienceStore;
    if(binding.role!=='coordinator'||!store||!this.deps.settings().contextSettings().workbook)return [];
    const run=this.options.runId??'run',warnings:string[]=[];
    if(note.route==='stop_and_report'&&note.skip_review_reason===undefined) {
      const reachability=this.deps.reachability().snapshot(),now=Date.now();
      // Challenges already confirmed solved by a host-bound judge do not need pre-stop Critic/open-item reminders.
      const solvedChallenges=new Set(this.deps.completionSnapshot().filter(r=>r.run===run&&r.solved).map(r=>r.challenge));
      for(const ch of note.challenge!==undefined?[note.challenge]:(this.options.challenges??[]).map(c=>c.id)) {
        if(solvedChallenges.has(ch)) continue;
        const rows=store.allRecords(run,ch);
        if(!reachability[ch]?.active) {
          const {provenance,unreviewedRefutations}=this.deps.evidence().auditProvenance(run,ch,rows);
          if(unreviewedRefutations.length)warnings.push(`${ch}: unreviewed_refutations [${unreviewedRefutations.join(',')}] — dispatch recovery-critic first, or set skip_review_reason`);
          // r21: open hypotheses and working-role progress written after the latest applicable Critic note.
          const open=activeEntries(rows).filter(isOpenHypothesis).map(e=>e.id);
          if(open.length)warnings.push(`${ch}: open hypotheses [${open.join(',')}] — test and close them first, or set skip_review_reason`);
          // r22: open questions of any author; only answering or dropping them (supersedes) clears this, a Critic review does not.
          const openQuestions=activeEntries(rows).filter(isOpenQuestion).map(e=>e.id);
          if(openQuestions.length)warnings.push(`${ch}: open questions [${openQuestions.join(',')}] — answer or drop them first, or set skip_review_reason`);
          const lastCritic=provenance.lastCriticSeq;
          if(lastCritic!=null) {
            // V18 (MF-09): per-entry coverage, the same rule as stop readiness; a later note that does not cover an entry never hides it.
            const postCritic=this.deps.auditView().postCriticPendingEntries(ch,rows).filter(e=>(e.slot==='facts'||e.slot==='hypotheses')&&(e.role==='domain-solver'||e.role==='recon')).map(e=>e.id).sort((a,b)=>a-b);
            // V12-3: while enough time is left, say so; a Critic review costs no job.
            const tr=postCritic.length?this.challengeTimeReserve(ch,now):undefined;
            const fits=tr&&tr.remainingBeforeReserveMin>=CRITIC_REREVIEW_MIN_MINUTES?` (remaining_before_reserve_min=${tr.remainingBeforeReserveMin} — enough time for a 0-job recovery-critic re-review)`:'';
            if(postCritic.length)warnings.push(`${ch}: workbook entries after the latest Critic review [${postCritic.join(',')}] — dispatch recovery-critic to review them before stopping, or set skip_review_reason${fits}`);
          } else {
            // r28: no applicable Critic note for this challenge yet; working-role facts/hypotheses have never been reviewed.
            const unreviewedWork=activeEntries(rows).filter(e=>(e.slot==='facts'||e.slot==='hypotheses')&&(e.role==='domain-solver'||e.role==='recon')).map(e=>e.id);
            if(unreviewedWork.length)warnings.push(`${ch}: no applicable recovery-critic note yet for workbook entries [${unreviewedWork.join(',')}] — dispatch recovery-critic before stopping, or set skip_review_reason`);
          }
          // V18 (MF-09): questions answered or dropped after the latest applicable Critic note and not covered by a later one (reviewed_ids clears them).
          const closures=this.deps.auditView().postCriticPendingEntries(ch,rows).filter(isClosedQuestion).map(e=>e.id).sort((a,b)=>a-b);
          if(closures.length)warnings.push(`${ch}: post_critic_question_closures [${closures.slice(0,STOP_READINESS_CLOSED_QUESTIONS_MAX).join(',')}${closures.length>STOP_READINESS_CLOSED_QUESTIONS_MAX?',…':''}] — questions closed after the latest Critic review; dispatch recovery-critic to confirm them, or set skip_review_reason`);
          // r32: the latest Critic note attributed to this challenge recommended redirect with required_checks and no domain-solver dispatch
          // (register or resume) happened for it afterwards. A Coordinator redirect note is not a dispatch.
          const latestCritic=this.deps.auditView().latestCriticNote(ch);
          const checks=latestCritic?.detail.route==='redirect'&&Array.isArray(latestCritic.detail.required_checks)?latestCritic.detail.required_checks:[];
          if(latestCritic&&checks.length>0&&!this.deps.auditView().domainDispatchedSince(ch,latestCritic.seq)) {
            const tr=this.challengeTimeReserve(ch,now);
            const reserve=tr?` (time_reserve active=${tr.active}, effective_reserve_ms=${tr.effectiveReserveMs}, remaining_before_reserve_min=${tr.remainingBeforeReserveMin})`:'';
            warnings.push(`${ch}: latest recovery-critic note (seq ${latestCritic.seq}) recommended redirect (${checks.length} required_checks) with no later domain-solver dispatch registered for this challenge${reserve} — review redirect or set skip_review_reason`);
          }
        }
        const proposed=activeEntries(rows).filter(isProposedCandidate).map(e=>e.id);
        // V4 §2.1: with engineer disabled the Domain Solver packages its own candidate.
        if(proposed.length)warnings.push(this.deps.settings().disabledRoles.has('engineer')
          ?`${ch}: proposed candidates [${proposed.join(',')}] — have domain-solver publish a candidate package or withdraw them, or set skip_review_reason`
          :`${ch}: proposed candidates [${proposed.join(',')}] — dispatch engineer, have domain-solver withdraw them, or set skip_review_reason`);
      }
    }
    if(note.route==='redirect'&&note.challenge!==undefined&&(note.required_checks?.length??0)>0) {
      let criticSeq=0;
      for(const a of this.deps.audit()) {
        if(!a.allow||a.op!=='progress.note'||a.role!=='recovery-critic')continue;
        const d=(auditDetail(a)??{});
        if(criticReviewApplies({seq:a.seq,...(typeof d.challenge==='string'?{challenge:d.challenge}:{})},note.challenge))criticSeq=a.seq;
      }
      const requiredCount=note.required_checks!.length;
      const cardedCount=this.deps.audit().filter(a=>a.seq>criticSeq&&a.allow&&a.op==='workbook.entry'&&a.role==='coordinator'
        &&(a.detail as Record<string,unknown>|undefined)?.challenge===note.challenge
        &&(a.detail as Record<string,unknown>|undefined)?.slot==='questions'
        &&(a.detail as Record<string,unknown>|undefined)?.supersedes===undefined).length;
      if(cardedCount<requiredCount)warnings.push(`${note.challenge}: found ${cardedCount}/${requiredCount} new Coordinator questions since latest Critic note (count check only) — write each required_check as ctf_recon_note({ challenge, slot: "questions", text }) and dispatch citing those ids`);
    }
    return warnings;
  }

  /** V21 (設計 §3、§4): the judgement of one settled round; the caller owns the round counters, the audit record and the message. */
  roundDecision(counters: { noProgressRounds: number; closingRoundUsed: boolean }, now: number) {
    const challenges = (this.options.challenges ?? []).map(c => c.id);
    const closures = challenges.map(id => this.challengeClosure(id)), open = challenges.filter((_, i) => closures[i] === null);
    const candidateChallenges = this.unprocessedCandidateChallenges(open), remainingMs = Math.max(0, this.options.expiresAt - now);
    const decision = decideRound({ closures, remainingMs, minDispatchRemainingMs: this.options.budget.minDispatchRemainingMs ?? DEFAULT_MIN_DISPATCH_REMAINING_MS,
      openChallengeReserveActive: open.map(id => this.challengeTimeReserve(id, now)?.active === true), modelCallsExhausted: this.deps.admitted() >= this.options.budget.maxModelCalls,
      noProgressRounds: counters.noProgressRounds, hasUnprocessedCandidate: candidateChallenges.length > 0, closingRoundUsed: counters.closingRoundUsed });
    return { decision, open, candidateChallenges, remainingMs };
  }
}
