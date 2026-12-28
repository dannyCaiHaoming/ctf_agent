/**
 * 資源狀態機（V23 §2、§3）：受管工具的資源登記與結算、job 次數、HTTP hop 額度與 adapter 快取、宿主擷取的輸出與產物來源、每個 execution 的遙測皆以此為唯一擁有者。
 * 全部同步、沒有佇列：每個方法在呼叫端目前所在的位置（佇列內或外）執行；等待清理、SDK／檔案／網路 I/O 與准入順序留在呼叫端。
 * 只往下認識派單與解題生命週期狀態機；HttpLedger 與發布物快照經建構時注入的同步函式，一律當下取值。
 * `resourceTerminalDone` 與 `Resource.done` 只是呼叫端建立、在此存放的登記值。
 */
import type { Publication } from '../artifact-tools.js';
import { CookieJar, type createHttpTools } from '../http-tools.js';
import type { HttpLedger, HttpLimits } from '../http-ledger.js';
import type { JobManager } from '../job-tools.js';
import { fingerprintJson } from '../progress-ledger.js';
import type { AuditLog } from './audit-log.js';
import type { DispatchState } from './dispatch-state.js';
import { TELEMETRY_STATUS_KEYS, TELEMETRY_EXIT_CODES, TELEMETRY_PUBLISHED_REFS } from './execution-facts.js';
import { ControlDenied, JOB_EXPLORATION_LIMIT } from './policy.js';
import type { SolverLifecycle } from './solver-lifecycle.js';
import type { Binding, ControlOptions, ExecutionTelemetry, FileSource, OutputSource, Preparation, Resource, VerificationJob } from './types.js';

/** V12-1: paced `http.request` calls not yet settled, per challenge and per run. A `cleanup_unknown` call keeps its slot (fail closed). */
export const MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE = 1;
export const MAX_ACTIVE_PACED_HTTP_PER_RUN = 2;

type HttpAdapter = ReturnType<typeof createHttpTools>;

/**
 * `http.batch` 各項結果的封閉計數，只寫進 `tool.settled` 稽核（供進度檢視）；不進 outcomeFingerprint、資源快照或實驗計數。
 * 不變式：total = ok + failed，failed = connectionReset + timeout + cancelled + other；任何非數字都算 failed，確保恆成立。
 * `failed` 不等於傳輸失敗：`other` 也包含 http rate、scope、connection refused 等。
 */
function httpBatchSummary(results: readonly unknown[]) {
  const summary = { total: results.length, ok: 0, failed: 0, connectionReset: 0, timeout: 0, cancelled: 0, other: 0 };
  for (const status of results) {
    if (typeof status === 'number') { summary.ok++; continue; }
    summary.failed++;
    if (status === 'connection reset') summary.connectionReset++;
    else if (status === 'timeout') summary.timeout++;
    else if (status === 'cancelled') summary.cancelled++;
    else summary.other++;
  }
  return summary;
}

export interface ResourceLedgerDeps {
  /** 一律當下取值；建構 ResourceLedger 時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  audit: Pick<AuditLog, 'record'>;
  dispatch(): Pick<DispatchState, 'turnExecution'>;
  solver(): Pick<SolverLifecycle, 'registerOutcomeOrder' | 'noteSettledExperiment' | 'recordStagnationOutcome'>;
  httpLedger(): Pick<HttpLedger, 'settled'>;
  publicationSnapshot(): readonly Publication[];
}

export class ResourceLedger {
  private readonly resources = new Map<string, Resource>();
  /** V14, by resource key: resolves once a `job.run` has stored its terminal result and settled (or failed to start). Kept apart from Resource, which is snapshotted. */
  private readonly resourceTerminalDone = new Map<string, Promise<void>>();
  /**
   * Host-captured outputs by resource ref (HTTP capture id or job id). r36: `settled` marks a ref citable as workbook evidence (HTTP at capture;
   * a job only at a known terminal result, never `cleanup_unknown`); `seq` is the audit seq of its `tool.settled` record once settled.
   * V14: `cleanlySettled` is stricter: the whole call ended by itself, was never aborted and never had an unknown cleanup.
   */
  private readonly outputSources = new Map<string, OutputSource>();
  /** 以 `sessionID/path` 為鍵：workspace.write 寫入時的內容 hash 與來源。 */
  private readonly fileSources = new Map<string, FileSource>();
  /** V14, by execution ref: refs this execution itself published, whoever produced the content. */
  private readonly publishedByExecution = new Map<string, Set<string>>();
  /** V14: refs of successful `artifact.publish` calls only, never packages, exports, hand-off parts or automatic history snapshots. */
  private readonly explicitPublishedRefs = new Set<string>();
  private readonly executionTelemetry = new Map<string, ExecutionTelemetry>();
  private readonly verificationJobs = new Map<string, VerificationJob>();
  private readonly preparations = new Map<string, Preparation>();
  /** run 內已准入的 job.run 次數；啟動失敗與取消不退還。 */
  admittedJobs = 0;
  /** V18: job.run admissions per domain-solver execution ref (solverTurnMaxJobs). */
  private readonly executionJobs = new Map<string, number>();
  private readonly http = new Map<string, HttpAdapter>();
  private readonly jars = new Map<string, CookieJar>();
  private readonly httpBuckets = new Map<string, { tokens: number; at: number }>();
  private httpHopsAdmitted = 0;

  /** G §4.6: limits on sent hops; token buckets per target origin, one total per run. Memory-only, like the ledger. 兩者與 HttpLedger 共用。 */
  constructor(private readonly deps: ResourceLedgerDeps, private readonly httpLimits: HttpLimits, private readonly httpMonotonicNow: () => number) {}

  private get options(): ControlOptions { return this.deps.options(); }

  // ---- 查詢 ----

  get resourceView(): ReadonlyMap<string, Resource> { return this.resources; }
  get outputSourceView(): ReadonlyMap<string, OutputSource> { return this.outputSources; }
  get fileSourceView(): ReadonlyMap<string, FileSource> { return this.fileSources; }
  get verificationJobView(): ReadonlyMap<string, VerificationJob> { return this.verificationJobs; }
  get preparationView(): ReadonlyMap<string, Preparation> { return this.preparations; }
  get explicitPublishedView(): ReadonlySet<string> { return this.explicitPublishedRefs; }
  publishedBy(execution: string): ReadonlySet<string> | undefined { return this.publishedByExecution.get(execution); }
  /** 尚未結算的資源（含 `cleanup_unknown`，fail closed）；給 sessionID 時只看該會話。 */
  unsettled(sessionID?: string): Resource[] { return [...this.resources.values()].filter(r => (!sessionID || r.sessionID === sessionID) && r.state !== 'settled'); }
  hasUnsettled(): boolean { return [...this.resources.values()].some(r => r.state !== 'settled'); }
  /** 本 execution 結束時仍在跑的背景資源。 */
  backgroundLeftBy(execution: string): Resource[] { return [...this.resources.values()].filter(r => r.background === true && r.execution === execution && r.state === 'active'); }
  resourceSnapshot() {
    return [...this.resources.values()].map(({ controller: _c, timer: _t, done: _d, detachRpc: _detach, outcomeOrder: _order, outcomeRecorded: _recorded, familyFingerprint: _family, hadCleanupUnknown: _unknown, background: _background, ...record }) => record);
  }
  /** Settled host-captured `http`/`job` output of this run and challenge (r36: citable directly as workbook evidence). */
  settledOutput(ref:string,run:string,challenge:string) {
    const out=this.outputSources.get(ref);
    return out&&out.settled&&out.source.run===run&&out.source.challenge===challenge&&(out.source.kind==='http'||out.source.kind==='job')?out:undefined;
  }
  /** 本 run、本題可引用為證據的 ref 與其種類：已結算的 http／job 輸出加上發布物。 */
  challengeRefKinds(run:string,challenge:string):Map<string,string> {
    const kinds=new Map<string,string>();
    for(const [ref] of this.outputSources){const out=this.settledOutput(ref,run,challenge);if(out)kinds.set(ref,out.source.kind);}
    for(const p of this.deps.publicationSnapshot())if(p.source.run===run&&p.source.challenge===challenge)kinds.set(p.ref,p.source.kind);
    return kinds;
  }

  // ---- 准入的小步驟（順序由 facade 的 prepareSolver 決定） ----

  isRegistered(key: string): boolean { return this.resources.has(key); }
  remainingHttpHops(): number { return Math.max(0, this.httpLimits.maxHopsPerRun - this.httpHopsAdmitted); }
  httpRunTotalExhausted(): boolean { return this.httpHopsAdmitted >= this.httpLimits.maxHopsPerRun; }
  /** 同題進行中的 HTTP 名額再加上本次筆數是否超過 8。 */
  httpSlotsExceeded(challengeId: string | undefined, adding: number): boolean {
    const activeHttp = this.unsettled()
      .filter(r => (r.tool === 'http.request' || r.tool === 'http.batch') && r.challengeId === challengeId)
      .reduce((sum, r) => sum + (r.httpSlots ?? 1), 0);
    return activeHttp + adding > 8;
  }
  pacedHttpSaturated(challengeId: string | undefined): boolean {
    const activePaced = this.unsettled().filter(r => r.tool === 'http.request' && r.paced === true);
    return activePaced.length >= MAX_ACTIVE_PACED_HTTP_PER_RUN || activePaced.filter(r => r.challengeId === challengeId).length >= MAX_ACTIVE_PACED_HTTP_PER_CHALLENGE;
  }
  /** 檢查後立即扣減 job 次數；呼叫端須在同一段佇列內、任何非同步準備之前呼叫。 */
  admitJob(binding: Binding): void {
    this.checkToolJobs(binding);
    this.admittedJobs++;
    // V18: counted per host execution ref (never per session); failed starts and cancellation never refund it.
    const turn = binding.role === 'domain-solver' && this.options.budget.solverTurnMaxJobs !== undefined ? this.deps.dispatch().turnExecution(binding) : undefined;
    if (turn) this.executionJobs.set(turn.ref, (this.executionJobs.get(turn.ref) ?? 0) + 1);
  }
  checkToolJobs(binding?: Binding): number | 'unavailable' {
    const max = this.options.budget.maxToolJobs;
    if (max === undefined) return 'unavailable';
    const remainingJobs = Math.max(0, max - this.admittedJobs);
    // Keep the reason in the message: the existing RPC transports denial messages only.
    if (remainingJobs === 0) throw new ControlDenied('job limit; remainingJobs=0');
    // V18 WP-P1: fixed reserve level for the Verifier; the same check at precheck and execute, never consumed or refunded here.
    if (binding && binding.role !== 'verifier' && this.explorationJobsRemaining() === 0) throw new ControlDenied(JOB_EXPLORATION_LIMIT, 'verification reserve');
    const turnCap = this.options.budget.solverTurnMaxJobs;
    if (binding?.role === 'domain-solver' && turnCap !== undefined) {
      const turn = this.deps.dispatch().turnExecution(binding);
      if (!turn) throw new ControlDenied('job execution');
      if ((this.executionJobs.get(turn.ref) ?? 0) >= turnCap) throw new ControlDenied(JOB_EXPLORATION_LIMIT, 'solver turn jobs');
    }
    return remainingJobs;
  }
  /** V18: job.run admissions left below the Verifier reserve level; undefined without a reserve. */
  explorationJobsRemaining(): number | undefined {
    const max = this.options.budget.maxToolJobs, reserve = this.options.budget.verificationJobReserve;
    return max === undefined || reserve === undefined ? undefined : Math.max(0, max - reserve - this.admittedJobs);
  }
  /** V18: job.run admissions left to this binding's execution under solverTurnMaxJobs; undefined when not limited or not attributable. */
  roleJobsRemaining(binding: Binding): number | undefined {
    const cap = this.options.budget.solverTurnMaxJobs;
    if (cap === undefined || binding.role !== 'domain-solver') return undefined;
    const turn = this.deps.dispatch().turnExecution(binding);
    return turn ? Math.max(0, cap - (this.executionJobs.get(turn.ref) ?? 0)) : undefined;
  }

  // ---- 登記與結算 ----

  /** 登記資源後立即記下停滯判斷用的登記順序。 */
  register(key: string, operation: Resource, args: Record<string, unknown>): void {
    this.resources.set(key, operation);
    this.deps.solver().registerOutcomeOrder(operation, args);
  }
  trackTerminalDone(key: string, done: Promise<void>): void { this.resourceTerminalDone.set(key, done); }
  /** 掛上 RPC 中止監聽與截止計時器；RPC 已中止時立即放棄。 */
  watch(operation: Resource, rpcSignal: AbortSignal | undefined, abandon: () => void): void {
    rpcSignal?.addEventListener('abort', abandon, { once: true });
    operation.detachRpc = () => rpcSignal?.removeEventListener('abort', abandon);
    operation.timer = setTimeout(() => operation.controller.abort('deadline'), Math.max(0, operation.deadline - Date.now()));
    if (rpcSignal?.aborted) abandon();
  }
  setJob(operation: Resource, job: string): void { operation.job = job; }
  setOutcome(operation: Resource, outcome: Record<string, unknown>): void { operation.outcome = outcome; }
  addOutputKey(operation: Resource, key: string): void { (operation.outputKeys ??= []).push(key); }
  /** `batchHopStarted`（V27 §3.3.5）只轉交實驗判定；不寫入 Resource，因此不進 outcome、指紋、審計或資源快照。 */
  settleResource(resource: Resource, result: string, exitCode?: number | null, streams?: ReturnType<JobManager['terminalStreams']>, outcome?: Record<string, unknown>, jobTerminalConfirmed = false,
    batchHopStarted?: readonly boolean[]): void {
    if (resource.state === 'settled') return;
    resource.state = result === 'cleanup_unknown' ? 'unknown' : 'settled';
    resource.result = result;
    // The one settle that is counted: a late cleanup confirmation after `cleanup_unknown` has hadCleanupUnknown set and counts nowhere (V21 experiments included).
    const counted = !resource.hadCleanupUnknown;
    if (counted) this.countSettled(resource, result, exitCode, jobTerminalConfirmed);
    if (resource.state === 'unknown') resource.hadCleanupUnknown = true;
    if ((resource.tool === 'http.request' || resource.tool === 'http.batch') && resource.state === 'settled' && resource.challengeId) this.deps.httpLedger().settled(resource.challengeId, result);
    clearTimeout(resource.timer);
    resource.detachRpc?.();
    // Role-review design §3.1 (C4): a short hash of structured result facts only (result/error class, status, exit, sizes, content sha256), never raw output.
    // The call's arguments are deliberately excluded, so a renamed script or changed argv with the same result keeps the same fingerprint.
    const outcomeFingerprint = fingerprintJson({ tool: resource.tool, result, ...(exitCode !== undefined ? { exitCode } : {}),
      ...(streams ? { streams } : {}), ...(resource.outcome ?? {}), ...(outcome ?? {}) }).slice(0, 16);
    const batchResults = resource.tool === 'http.batch' && Array.isArray(resource.outcome?.results) ? resource.outcome.results as unknown[] : undefined;
    const settledSeq = this.deps.audit.record(resource.sessionID, 'tool.settled', resource.state === 'settled', undefined, {
      callID: resource.callID, tool: resource.tool, job: resource.job, result,
      ...(exitCode !== undefined ? { exitCode } : {}), ...(streams ? { streams } : {}),
      ...(batchResults ? { httpBatch: httpBatchSummary(batchResults) } : {}), outcomeFingerprint
    });
    if (counted && result !== 'cleanup_unknown') this.deps.solver().noteSettledExperiment(resource, result, jobTerminalConfirmed, settledSeq, outcomeFingerprint, batchHopStarted);
    // r36: captured outputs take the exact seq returned by `tool.settled` (immune to synchronous onAudit re-entry);
    // a job ref becomes citable only when `jobs.waitSettled` confirms a known terminal result (never on outer catch or cleanup_unknown).
    // V14: readable unpublished by a Recovery Critic (opt-in) only when the whole call ended by itself with a known cleanup.
    const clean = resource.state === 'settled' && !resource.hadCleanupUnknown && !resource.controller.signal.aborted;
    for (const key of resource.outputKeys ?? []) { const out = this.outputSources.get(key); if (out) { out.seq = settledSeq; if (clean && result === 'completed') out.cleanlySettled = true; } }
    const jobOut = resource.job !== undefined ? this.outputSources.get(resource.job) : undefined;
    if (jobOut) {
      jobOut.terminalResult = result;
      jobOut.seq = settledSeq;
      if (jobTerminalConfirmed && result !== 'cleanup_unknown') jobOut.settled = true;
      if (jobTerminalConfirmed && clean) jobOut.cleanlySettled = true;
    }
    this.deps.solver().recordStagnationOutcome(resource, resource.state === 'settled' ? { kind: 'fingerprint', tool: resource.tool, fingerprint: outcomeFingerprint,
      ...(resource.familyFingerprint !== undefined ? { family: resource.familyFingerprint } : {}) } : { kind: 'break' });
  }
  /** When a call is really over: a job once its terminal result is stored and settled, any other call when its RPC work ends. */
  resourceDone(resource: Resource): Promise<unknown> | undefined { return this.resourceTerminalDone.get(`${resource.sessionID}/${resource.callID}`) ?? resource.done; }

  // ---- HTTP ----

  httpAdapterOf(sessionID: string): HttpAdapter | undefined { return this.http.get(sessionID); }
  rememberHttpAdapter(sessionID: string, adapter: HttpAdapter): void { this.http.set(sessionID, adapter); }
  /** 每題一份 cookie jar，同題的會話共用。 */
  cookieJar(challengeId: string): CookieJar {
    const jar = this.jars.get(challengeId) ?? new CookieJar(); this.jars.set(challengeId, jar);
    return jar;
  }
  /** Reserves one hop or returns a refusal code. The adapter can undo the reservation before request creation. */
  admitHttpHop(target: string): string | (() => void) {
    if (this.httpHopsAdmitted >= this.httpLimits.maxHopsPerRun) return 'http run total';
    let origin: string; try { origin = new URL(target).origin; } catch { origin = target; }
    const now = this.httpMonotonicNow(), limits = this.httpLimits;
    const bucket = this.httpBuckets.get(origin) ?? { tokens: limits.burst, at: now };
    bucket.tokens = Math.min(limits.burst, bucket.tokens + (now - bucket.at) / 1000 * limits.perSecond); bucket.at = now;
    this.httpBuckets.set(origin, bucket);
    if (bucket.tokens < 1) return 'http rate';
    bucket.tokens -= 1;
    this.httpHopsAdmitted++;
    return () => {
      bucket.tokens += 1;
      this.httpHopsAdmitted--;
    };
  }

  // ---- 輸出與產物來源 ----

  recordOutput(ref: string, output: OutputSource): void { this.outputSources.set(ref, output); }
  recordFileSource(key: string, file: FileSource): void { this.fileSources.set(key, file); }
  recordVerificationJob(job: string, verification: VerificationJob): void { this.verificationJobs.set(job, verification); }
  recordPreparation(handle: string, preparation: Preparation): void { this.preparations.set(handle, preparation); }
  markExplicitPublished(ref: string): void { this.explicitPublishedRefs.add(ref); }

  // ---- 遙測 ----

  /** Called right after an explicit artifact.publish or package.publish linearized; automatic `recon` snapshots never come here. */
  notePublished(execution: string, ref: string): void {
    const refs = this.publishedByExecution.get(execution) ?? new Set<string>();
    refs.add(ref); this.publishedByExecution.set(execution, refs);
    const telemetry = this.telemetry(execution);
    telemetry.published++;
    if (telemetry.publishedRefs.length < TELEMETRY_PUBLISHED_REFS && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ref)) telemetry.publishedRefs.push(ref);
  }
  /** 本 execution 的宿主計數；第一次取用時建立。 */
  telemetry(execution: string): ExecutionTelemetry {
    let telemetry = this.executionTelemetry.get(execution);
    if (!telemetry) {
      telemetry = { published: 0, publishedRefs: [], workbookEntries: 0, http: { ok: 0, failed: 0, statusCodes: {} }, job: { exited: 0, timedOut: 0, other: 0, exitCodes: [] }, cleanupUnknown: 0 };
      this.executionTelemetry.set(execution, telemetry);
    }
    return telemetry;
  }
  /** One call lands in one bucket: an unknown cleanup stays counted as unknown even if it is confirmed later. */
  private countSettled(resource: Resource, result: string, exitCode: number | null | undefined, jobTerminalConfirmed: boolean): void {
    const http = resource.tool === 'http.request' || resource.tool === 'http.batch';
    if (!resource.execution || (!http && resource.tool !== 'job.run')) return;
    const telemetry = this.telemetry(resource.execution);
    if (result === 'cleanup_unknown') { telemetry.cleanupUnknown++; return; }
    if (http) {
      const items = resource.tool === 'http.batch' && Array.isArray(resource.outcome?.results) ? resource.outcome.results as unknown[]
        : Array.from({ length: resource.httpSlots ?? 1 }, () => result === 'completed' ? resource.outcome?.status : undefined);
      for (const status of items) {
        if (typeof status !== 'number') { telemetry.http.failed++; continue; }
        telemetry.http.ok++;
        if (!Number.isInteger(status) || status < 100 || status > 599) continue;
        const codes = telemetry.http.statusCodes, key = String(status);
        if (codes[key] === undefined && Object.keys(codes).length >= TELEMETRY_STATUS_KEYS) {
          // The first overflow folds the rarest code into `other`, so the table never exceeds its key limit.
          if (codes.other === undefined) {
            const rarest = Object.keys(codes).reduce((a, b) => codes[b]! < codes[a]! ? b : a);
            codes.other = codes[rarest]!; delete codes[rarest];
          }
          codes.other++;
        } else codes[key] = (codes[key] ?? 0) + 1;
      }
      return;
    }
    const state = jobTerminalConfirmed ? result : 'other';
    if (state === 'exited') telemetry.job.exited++; else if (state === 'timed_out') telemetry.job.timedOut++; else telemetry.job.other++;
    if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && telemetry.job.exitCodes.length < TELEMETRY_EXIT_CODES) telemetry.job.exitCodes.push(exitCode);
  }
}
