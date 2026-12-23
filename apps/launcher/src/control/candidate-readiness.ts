/**
 * 一個固定 package 版本的驗證複查與可提交性判斷（V23 §2）。兩者共用同一套複查，completion 與狀態查詢才不會分歧；
 * 不改任何准入。含檔案 I/O，呼叫端在序列區外使用。
 */
import type { ArtifactPublisher } from '../artifact-tools.js';
import type { CandidatePackages } from '../candidate-package-tools.js';
import type { CompletionRequests } from '../completion-tools.js';
import type { Stored, VerificationResults } from '../verification-results.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { DispatchState } from './dispatch-state.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { Binding, CandidateReadiness, ControlOptions } from './types.js';

export interface CandidateChecksDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): Pick<ControlOptions, 'runId' | 'completionJudges'>;
  dispatch(): Pick<DispatchState, 'executionView' | 'bindings'>;
  ledger(): Pick<ResourceLedger, 'preparationView'>;
  packages(): Pick<CandidatePackages, 'candidateBytes' | 'read' | 'checkPrepared'>;
  publications(): Pick<ArtifactPublisher, 'bytes'>;
  verificationResults(): Pick<VerificationResults, 'snapshot' | 'read'>;
  completions(): Pick<CompletionRequests, 'submissionSnapshot'>;
  roots(binding: Binding): WorkspaceRoots;
}

export class CandidateChecks {
  constructor(private readonly deps: CandidateChecksDeps) {}

  private get options() { return this.deps.options(); }
  private get dispatch() { return this.deps.dispatch(); }
  private get bindings() { return this.deps.dispatch().bindings; }
  private get ledger() { return this.deps.ledger(); }
  private get packages() { return this.deps.packages(); }
  private get publications() { return this.deps.publications(); }
  private get verificationResults() { return this.deps.verificationResults(); }
  private get completions() { return this.deps.completions(); }

  async checkVerification(r:Stored){
    const reasons:string[]=[],hardBlocking:string[]=[],warnings:{evidenceIndex:number;reason:string}[]=[];
    try{await this.packages.candidateBytes(r.run,r.challenge,r.version,()=>{});}catch{hardBlocking.push('fixed candidate or original reference unavailable');}
    const execution=this.dispatch.executionView.get(r.execution);if(!execution||execution.run!==r.run||execution.role!=='verifier'||execution.challengeId!==r.challenge||execution.version!==r.version||execution.childID!==r.sessionID)hardBlocking.push('verification execution mismatch');
    try{await this.packages.read(r.run,r.challenge,{version:r.version,component:'manifest'});}catch{reasons.push('fixed package or dependency unavailable');}
    for(const [evidenceIndex,e] of r.evidence.entries()){
      const changed=(reason:string)=>{if(e.necessary)reasons.push(reason);else warnings.push({evidenceIndex,reason});};
      if(e.kind==='artifact'){try{const src=e.source as {ref:string};await this.publications.bytes(r.run,r.challenge,src.ref);}catch{changed('fixed evidence unavailable');}}
      if(e.preparation){const p=this.ledger.preparationView.get(e.preparation),b=this.bindings.get(r.sessionID);try{if(!p||!b)throw new Error();await this.packages.checkPrepared(this.deps.roots(b).workDir,p);}catch{changed('relevant prepared dependency changed_or_unreadable');}}
    }return {blocking:reasons,warnings,hardBlocking};
  }
  /**
   * V18 WP-P2 (MF-16): candidate readiness of one package version. Reuses the completion admission (verification re-read through checkVerification,
   * submissionSnapshot rules) and changes no admission. Async I/O: call it outside the serialized section; every failure folds into `unavailable`.
   */
  async candidateReadiness(challenge: string, version: string): Promise<CandidateReadiness> {
    const run = this.options.runId ?? 'run';
    try {
      const judge = this.options.completionJudges?.[challenge];
      let verified = false, admitted = false;
      const results = this.verificationResults.snapshot().filter(r => r.run === run && r.challenge === challenge && r.version === version && r.effectiveJudgment === 'verified').reverse();
      for (const r of results) {
        const page = await this.verificationResults.read(run, { challenge, version, result: r.result }, x => this.checkVerification(x), () => {});
        if (page.effectiveJudgment !== 'verified') continue;
        verified = true;
        if (page.completionAdmission.allowed) { admitted = true; break; }
      }
      // Read after the last await, so the submission facts are of one moment.
      const snap = this.completions.submissionSnapshot(run, challenge, judge);
      const submissionEligible = !snap.in_flight && (verified ? admitted && snap.allowed : snap.oracle_first.eligible_now);
      return { version, status: 'available', verified, submissionEligible, unknownPending: snap.unknown_pending };
    } catch { return { version, status: 'unavailable' }; }
  }
}
