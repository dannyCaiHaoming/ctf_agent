/**
 * 固定候選 → 獨立驗證 → 可信提交的宿主判定。模型只能選版本與寫判斷；候選 bytes、驗證身分、比對與准入都在這裡重查。
 * solved 只來自裁判的權威回執，驗證通過也不等於 solved。
 */
import { join } from 'node:path';
import { ArtifactPublisher } from './artifact-tools.js';
import { candidateBoundaryWarnings, CandidatePackages, type CandidateBoundaryFacts } from './candidate-package-tools.js';
import type { CompletionJudge, CompletionRequests } from './completion-tools.js';
import type { JobManager, JobBinding } from './job-tools.js';
import { fixEvidence, VerificationResults, type Stored } from './verification-results.js';
import { WorkspaceRefused } from './workspace-tools.js';

type Prepared = Awaited<ReturnType<CandidatePackages['prepare']>>;
interface VerificationJob { association: Record<string, unknown>; terminal: { state: string; exitCode: number | null } }

/** 一次驗證委派：綁定一個版本與一個驗證會話，身分由宿主建立。 */
export interface Verification {
  readonly execution: string; readonly session: string; readonly challenge: string; readonly version: string;
  readonly workDir: string; readonly preparation: Prepared; readonly jobs: Map<string, VerificationJob>;
  /** 登記後的結果代號。 */
  result?: string;
}

const refuse = (why: string): never => { throw new WorkspaceRefused(`verification ${why}`); };

export class Candidates {
  readonly publications = new ArtifactPublisher();
  readonly packages = new CandidatePackages(this.publications);
  readonly results = new VerificationResults();
  readonly #verifications = new Map<string, Verification>();
  /** 同題各分支私有的 HTTP 擷取快取（resource → bytes）；只供提交來源查詢，不開給模型。 */
  readonly #captures = new Map<string, ReadonlyMap<string, Buffer>[]>();

  constructor(private readonly run: string, private readonly completions: CompletionRequests, private readonly judges: Readonly<Record<string, CompletionJudge>>) {}

  /** 宿主把固定版本複製到驗證者的私有目錄；驗證者不接觸求解者的 work。 */
  async open(input: { execution: string; session: string; challenge: string; version: string; workDir: string }, active: () => void): Promise<Verification> {
    const preparation = await this.packages.prepare(this.run, input.challenge, input.version, input.workDir, active);
    const verification: Verification = { ...input, preparation, jobs: new Map() };
    this.#verifications.set(input.execution, verification);
    return verification;
  }

  /** 驗證 job 在準備目錄內執行；前後各核對一次輸入，讓「重現成功」對應到這個版本的 bytes。 */
  async runVerificationJob<T extends { job: string; state: string; exitCode: number | null }>(v: Verification, binding: JobBinding, argv: unknown, start: (binding: JobBinding) => Promise<T>): Promise<T & { inputAssociation: Record<string, unknown> }> {
    await this.packages.checkPrepared(v.workDir, v.preparation);
    const association: Record<string, unknown> = { version: v.version, preparation: v.preparation.preparation, execution: v.execution, argv, files: v.preparation.files, metadata: v.preparation.metadata,
      before: 'matched', after: 'pending', continuousIntegrity: 'unknown', undeclaredDependencies: 'unknown' };
    const terminal = await start({ ...binding, workDir: join(v.workDir, v.preparation.directory) });
    association.after = await this.packages.checkPrepared(v.workDir, v.preparation).then(() => 'matched', () => 'changed_or_unreadable');
    v.jobs.set(terminal.job, { association, terminal: { state: terminal.state, exitCode: terminal.exitCode } });
    return { ...terminal, inputAssociation: association };
  }

  async report(v: Verification, args: Record<string, unknown>, jobs: JobManager, binding: JobBinding, active: () => void) {
    const registered = await this.results.register({ run: this.run, challenge: v.challenge, version: v.version, sessionID: v.session, execution: v.execution }, args, async selection => {
      if (selection.kind === 'artifact') {
        const p = await this.publications.bytes(this.run, v.challenge, selection.ref);
        // 候選包是待驗證的主張，不能拿來當自己的證據。
        if (p.source.kind === 'package') refuse('evidence');
        return fixEvidence(selection, p.bytes, { kind: 'artifact', source: { ...p.source, ref: selection.ref }, originalComplete: p.record.originalComplete });
      }
      const job = v.jobs.get(selection.job);
      if (!job) return refuse('job');
      const output = jobs.outputSnapshot(binding, selection.job, selection.stream);
      return fixEvidence(selection, output.bytes, { kind: 'job', source: { kind: 'job', run: this.run, challenge: v.challenge, sessionID: v.session, execution: v.execution, resource: selection.job, stream: selection.stream },
        originalComplete: output.complete, association: structuredClone(job.association), terminal: job.terminal, preparation: v.preparation.preparation });
    }, () => this.packages.candidateBytes(this.run, v.challenge, v.version, active), active);
    v.result = registered.result;
    return registered;
  }

  /** 讀結果時重查：候選、身分、證據與準備目錄任一對不上就不放行。 */
  async #recheck(r: Stored) {
    const blocking: string[] = [], hardBlocking: string[] = [], warnings: { evidenceIndex: number; reason: string }[] = [];
    const v = this.#verifications.get(r.execution);
    try { await this.packages.candidateBytes(r.run, r.challenge, r.version, () => {}); } catch { hardBlocking.push('fixed candidate or original reference unavailable'); }
    if (!v || r.run !== this.run || v.challenge !== r.challenge || v.version !== r.version || v.session !== r.sessionID) hardBlocking.push('verification execution mismatch');
    try { await this.packages.read(r.run, r.challenge, { version: r.version, component: 'manifest' }); } catch { blocking.push('fixed package or dependency unavailable'); }
    for (const [evidenceIndex, e] of r.evidence.entries()) {
      const changed = (reason: string) => { if (e.necessary) blocking.push(reason); else warnings.push({ evidenceIndex, reason }); };
      if (e.kind === 'artifact') { try { await this.publications.bytes(r.run, r.challenge, (e.source as { ref: string }).ref); } catch { changed('fixed evidence unavailable'); } }
      if (e.preparation) { try { await this.packages.checkPrepared(v!.workDir, v!.preparation); } catch { changed('relevant prepared dependency changed_or_unreadable'); } }
    }
    return { blocking, warnings, hardBlocking };
  }

  /** 給求解者看的權威摘要；報告全文留在紀錄與 state。 */
  async summary(challenge: string, version: string, result: string, active: () => void = () => {}) {
    const page = await this.results.read(this.run, { challenge, version, result }, r => this.#recheck(r), active);
    const { report: _report, currentAvailability, ...summary } = page;
    return { ...summary, currentAvailability };
  }

  /** 分支各自擷取 HTTP；登記後一起納入同題提交的來源查詢，之後新增的回應也算。 */
  captureSource(challenge: string, bodies: ReadonlyMap<string, Buffer>): void {
    this.#captures.set(challenge, [...this.#captures.get(challenge) ?? [], bodies]);
  }

  /**
   * 向宿主綁定的裁判提交固定候選。`active` 在每次 await 後重查 run 是否仍可提交；`httpBodies`（提交者的）與已登記的分支擷取用來標記候選是否出現在宿主擷取的回應裡。
   */
  async complete(args: { challenge: string; version: string; result?: string }, active: () => void, signal: AbortSignal, httpBodies: ReadonlyMap<string, Buffer>) {
    let facts: CandidateBoundaryFacts | undefined;
    const admitted = async () => {
      if (args.result === undefined) return;
      const { completionAdmission } = await this.summary(args.challenge, args.version, args.result, active);
      if (!completionAdmission.allowed) throw new WorkspaceRefused(completionAdmission.reasons.join('; '));
    };
    const record = await this.completions.request(this.run, args, this.judges[args.challenge], async () => {
      await admitted();
      const bytes = await this.packages.candidateBytes(this.run, args.challenge, args.version, active);
      await admitted();
      const again = await this.packages.candidateBytes(this.run, args.challenge, args.version, active);
      if (!bytes.equals(again)) throw new WorkspaceRefused('fixed candidate changed');
      facts = await this.packages.candidateBoundary(this.run, args.challenge, args.version, active);
      return again;
    }, active, signal, candidate => [httpBodies, ...this.#captures.get(args.challenge) ?? []]
      .flatMap(bodies => [...bodies].filter(([, body]) => body.includes(candidate)).map(([resource]) => resource)));
    if (record.state !== 'confirmed' || record.rejection !== 'wrong_answer' || !facts) return record;
    const warnings = candidateBoundaryWarnings(facts);
    if (facts.fullSourceRange && facts.sourceKind === 'http' && !warnings.length) warnings.push(`rejected candidate used the full ${facts.sourceSize}B HTTP capture — check whether an inner slice should be extracted instead`);
    return { ...record, candidateFacts: facts, ...(warnings.length ? { warnings } : {}) };
  }

  submission(challenge: string) { return this.completions.submissionSnapshot(this.run, challenge, this.judges[challenge]); }
  records() { return this.completions.snapshot(); }
}
