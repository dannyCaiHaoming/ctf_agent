/**
 * 證據從哪來、誰看得到（V23 §2）：workbook 與引用的稽核出處、static-analyst 可見性、引用有效性、派單引用、參考檔提示與最新 package。
 * 唯讀：不持有可變狀態、全部同步、不寫 audit；只讀狀態機、audit 與呼叫端給的快照，依賴一律在呼叫當下取值。
 */
import type { Publication } from '../artifact-tools.js';
import { workbookRelationHistory, type ExperienceStore, type WorkbookRow } from '../experience-store.js';
import { criticReviewApplies, criticReviewOf, foldWorkbookAuditState, isRefutationReviewed, workbookAuditKey, type CriticReview } from '../progress-ledger.js';
import { activeEntries, liveWorkbookEntries, buildDispatchReferences, type DispatchReferenceRole, type DispatchReferencesResult } from '../workbook.js';
import type { ContextSettings } from '../../../cli/src/composition/releaseProfile.js';
import type { AuditView } from './audit-view.js';
import type { DispatchState } from './dispatch-state.js';
import { ControlDenied } from './policy.js';
import { auditDetail } from './projections.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { AuditRecord, Binding, ControlOptions, Role } from './types.js';

export interface EvidenceFactsDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  settings(): { contextSettings(): ContextSettings };
  audit(): readonly AuditRecord[];
  auditView(): Pick<AuditView, 'latestRedirectSeq'>;
  dispatch(): Pick<DispatchState, 'turnExecution'>;
  ledger(): Pick<ResourceLedger, 'explicitPublishedView' | 'settledOutput' | 'outputSourceView' | 'challengeRefKinds'>;
  publicationSnapshot(): Publication[];
}

export class EvidenceFacts {
  constructor(private readonly deps: EvidenceFactsDeps) {}

  private get options(): ControlOptions { return this.deps.options(); }

  /** V14: the one rule for what a static-analyst may see of `published/`, shared by its projection and every read tool. */
  private isStaticAnalystVisiblePublication(run: string, challenge: string, p: Publication): boolean {
    return this.deps.ledger().explicitPublishedView.has(p.ref) && p.source.run === run && p.source.challenge === challenge && p.source.kind !== 'recon' && p.source.kind !== 'package';
  }
  /** Publications of the bound challenge this binding may list, search or be shown. */
  visiblePublications(binding: Binding, run: string): Publication[] {
    return this.deps.publicationSnapshot().filter(p => p.source.run === run && p.source.challenge === binding.challengeId &&
      (binding.role !== 'static-analyst' || this.isStaticAnalystVisiblePublication(run, binding.challengeId!, p)));
  }
  /** Refuses a ref outside that set; an internal publication is answered exactly like an unknown one. Other roles keep the publisher's own checks. */
  checkVisibleRef(binding: Binding, run: string, ref: unknown): void {
    if (binding.role === 'static-analyst' && !this.visiblePublications(binding, run).some(p => p.ref === ref)) throw new ControlDenied('artifact source');
  }
  /**
   * V19 B3c M4: turnExecution is shared and stays unchanged; role agreement is checked here by the caller.
   * Undefined (with zero workbook reads) whenever this session has no own running execution with focus ids.
   */
  resolveDispatchReferences(binding: Binding, store: ExperienceStore, challengeId: string, clean: (text: string) => string,
    wbRows?: ReadonlyArray<WorkbookRow>): DispatchReferencesResult | undefined {
    if (!this.deps.settings().contextSettings().workbook) return undefined;
    const turn = this.deps.dispatch().turnExecution(binding);
    if (!turn || turn.role !== binding.role || !turn.focusIds?.length) return undefined;
    const run = this.options.runId ?? 'run';
    const rows = wbRows ?? store.workbookRecords(run, challengeId);
    const refKinds = this.deps.ledger().challengeRefKinds(run, challengeId);
    return buildDispatchReferences({ role: binding.role as DispatchReferenceRole, challenge: challengeId, focusIds: turn.focusIds, rows, refKinds, clean });
  }
  /** One rule for workbook `evidence_refs`: a publication of this run/challenge, a settled http/job resource of it, or a stored episode/lesson version. */
  isValidEvidenceRef(run:string,challenge:string,store:ExperienceStore,ref:string):boolean {
    if(this.deps.publicationSnapshot().some(p=>p.ref===ref&&p.source.run===run&&p.source.challenge===challenge))return true;
    if(store.hasRef(ref))return true;
    return this.deps.ledger().settledOutput(ref,run,challenge)!==undefined;
  }
  /** Mechanical provenance & audit-sequence facts for Coordinator/Critic workbook views; never judges truth. */
  auditProvenance(run:string,challenge:string,rows:readonly WorkbookRow[]) {
    // Only Critic notes that apply to this challenge (naming it, or legacy notes naming none) count: a review of challenge A never clears B.
    let lastCriticSeq:number|null=null;
    const reviews:CriticReview[]=[];
    const refSeq=new Map<string,number>(),workbookEvents:Array<{seq:number;challenge:string|null;id:number;slot:string;status?:string;supersedes?:number;invalidates?:unknown}>= [];
    // Trusted audit workbook.entry events by id for mapping SQLite restoration rows to their audit seq; abnormal recovery-critic entries never count.
    const trustedWorkbookById=new Map<number,Array<{seq:number;supersedes?:number}>>();
    for(const a of this.deps.audit()) {
      if(!a.allow)continue;
      const d=auditDetail(a);
      if(a.op==='progress.note'&&a.role==='recovery-critic') {
        const review:CriticReview=criticReviewOf(a.seq,d??{});
        if(criticReviewApplies(review,challenge)){reviews.push(review);lastCriticSeq=a.seq;}
      }
      if((a.op==='artifact.published'||a.op==='package.published'||a.op==='recon.snapshot')&&d&&typeof d.ref==='string') {
        const ch=a.challengeId??((d.source as Record<string,unknown>|undefined)?.challenge as string|undefined);
        if(!ch||ch===challenge)refSeq.set(d.ref,a.seq);
      }
      if(a.op==='workbook.entry'&&a.role!=='recovery-critic'&&d&&d.challenge===challenge&&typeof d.id==='number') {
        const supersedes=typeof d.supersedes==='number'?d.supersedes:undefined;
        workbookEvents.push({
          seq:a.seq,challenge,id:d.id,slot:typeof d.slot==='string'?d.slot:'',
          ...(typeof d.status==='string'?{status:d.status}:{}),...(supersedes!==undefined?{supersedes}:{}),invalidates:d.invalidates,
        });
        const trusted=trustedWorkbookById.get(d.id)??[];trusted.push({seq:a.seq,...(supersedes!==undefined?{supersedes}:{})});trustedWorkbookById.set(d.id,trusted);
      }
    }
    const fold=foldWorkbookAuditState(workbookEvents);
    const sqliteRelations=workbookRelationHistory(rows);
    const entrySeq=new Map<number,number>(),prefix=`${challenge}\0`;
    for(const [key,seq] of fold.entrySeq){if(key.startsWith(prefix)){const id=Number(key.slice(prefix.length));if(Number.isSafeInteger(id)&&id>=1)entrySeq.set(id,seq);}}
    for(const [ref] of this.deps.ledger().outputSourceView){const out=this.deps.ledger().settledOutput(ref,run,challenge);if(out&&!refSeq.has(ref))refSeq.set(ref,out.seq);}
    // V19 B2b: every live SQLite refutation with an audit event is checked against the shared audit fold; a SQLite/audit relation
    // mismatch fails closed (activeInvalidators with no seq), so a matching source id alone can never clear the blocker.
    const reviewedRefutationIds=new Set<number>(),allUnreviewed:Array<{id:number;effectiveSeq:number}>= [];
    for(const e of liveWorkbookEntries(rows)) {
      if(!(e.slot==='refuted'||(e.slot==='hypotheses'&&e.status==='refuted')))continue;
      if(!entrySeq.has(e.id))continue;
      const key=workbookAuditKey(challenge,e.id);
      const sqliteInv=e.invalidated_by??[],auditInv=fold.invalidators.get(key)??[];
      const sqliteRestore=sqliteRelations.restoredBy.get(e.id);
      let mappedRestoreSeq:number|undefined,restoreUnmapped=false;
      if(sqliteRestore) {
        const matches=(trustedWorkbookById.get(sqliteRestore.rowId)??[]).filter(ev=>ev.supersedes===sqliteRestore.retiredId);
        if(matches.length)mappedRestoreSeq=Math.max(...matches.map(ev=>ev.seq));
        else if(sqliteInv.length===0)restoreUnmapped=true;
      }
      const effectiveSeq=Math.max(entrySeq.get(e.id)!,fold.restoredSeq.get(key)??0,mappedRestoreSeq??0);
      let activeInvalidators:Array<{id:number;seq?:number}>= [];
      if(restoreUnmapped) activeInvalidators=[{id:e.id,seq:undefined}];
      else if(sqliteInv.length>0||auditInv.length>0) {
        const sqliteSet=new Set(sqliteInv),auditSet=new Set(auditInv.map(inv=>inv.id));
        const same=sqliteSet.size===auditSet.size&&[...sqliteSet].every(id=>auditSet.has(id));
        activeInvalidators=sqliteInv.length>0&&same&&auditInv.every(inv=>typeof inv.seq==='number')
          ? auditInv.map(inv=>({id:inv.id,seq:inv.seq}))
          : [{id:sqliteInv[0]??auditInv[0]?.id??e.id,seq:undefined}];
      }
      if(isRefutationReviewed({id:e.id,challenge,seq:effectiveSeq,...(activeInvalidators.length?{activeInvalidators}:{})},reviews))reviewedRefutationIds.add(e.id);
      else allUnreviewed.push({id:e.id,effectiveSeq});
    }
    const unreviewedRefutations=allUnreviewed.sort((a,b)=>a.effectiveSeq-b.effectiveSeq||a.id-b.id).slice(-16).map(x=>x.id).sort((a,b)=>a-b);
    const allUnreviewedRefutations=allUnreviewed.map(x=>x.id).sort((a,b)=>a-b);
    // V18: publication and Recovery Critic read eligibility of a ref (published refs; cleanly settled http/job output only with the settled-read opt-in).
    const evidenceAccess=(ref:string)=>{
      const published=this.deps.publicationSnapshot().some(p=>p.ref===ref&&p.source.run===run&&p.source.challenge===challenge);
      const out=published?undefined:this.deps.ledger().outputSourceView.get(ref);
      return {published,readable:published||(this.options.budget.allowCriticSettledOutputRead===true&&!!out&&out.cleanlySettled&&out.source.run===run&&out.source.challenge===challenge&&(out.source.kind==='http'||out.source.kind==='job'))};
    };
    return {provenance:{refKinds:this.deps.ledger().challengeRefKinds(run,challenge),refSeq,entrySeq,lastCriticSeq,evidenceAccess,reviewedRefutationIds},unreviewedRefutations,allUnreviewedRefutations};
  }
  /**
   * Role-review design §3.6 (r21) / §3.7 (r24) / audit-fixes §2.2.4: a domain-solver assign is a decision point. When the challenge has active
   * workbook entries and (a) no presented projection of it has newly carried a reference file, (b) every such delivery predates its first visible
   * workbook entry, or (c) none happened since the latest applicable Critic note or Coordinator redirect, the assign reply lists the installed
   * reference files not yet presented for that challenge. After an applicable Coordinator redirect, `deliveredFiles` resets to count only
   * `context.presented` records after `lastRedirectSeq`. Pure audit sequence; returns the delivered file keys (`skill/ref.md`) or null when no hint applies.
   */
  skillRefsHintState(role:Role,challenge:string):{deliveredFiles:Set<string>}|null {
    const settings=this.deps.settings().contextSettings(),store=this.options.experienceStore;
    if(role!=='domain-solver'||!settings.methodIndex||!settings.skillReferences||!store||!settings.workbook)return null;
    if(!activeEntries(store.allRecords(this.options.runId??'run',challenge)).length)return null;
    const ordered=[...this.deps.audit()].sort((x,y)=>x.seq-y.seq);
    const lastRedirectSeq=this.deps.auditView().latestRedirectSeq(challenge);
    let firstWorkbookSeq:number|null=null,lastNewFileSeq:number|null=null,lastUnknownBlockSeq:number|null=null,lastReviewOrRedirectSeq:number|null=lastRedirectSeq;
    const deliveredFiles=new Set<string>();
    for(const a of ordered) {
      if(!a.allow)continue;
      const d=auditDetail(a);
      if(!d)continue;
      if(a.op==='workbook.entry'&&d.challenge===challenge&&firstWorkbookSeq===null)firstWorkbookSeq=a.seq;
      if(a.op==='context.presented'&&d.challenge===challenge&&d.skill_references&&typeof d.skill_references==='object'&&(lastRedirectSeq===null||a.seq>lastRedirectSeq)) {
        const sr=d.skill_references as Record<string,unknown>;
        if(Array.isArray(sr.files)) {
          let addedNew=false;
          for(const f of sr.files)if(typeof f==='string'&&!deliveredFiles.has(f)){deliveredFiles.add(f);addedNew=true;}
          if(addedNew)lastNewFileSeq=a.seq;
        } else lastUnknownBlockSeq=a.seq;
      }
      if(a.op==='progress.note'&&a.role==='recovery-critic'&&(d.challenge===undefined||typeof d.challenge==='string')
        &&criticReviewApplies({seq:a.seq,...(typeof d.challenge==='string'?{challenge:d.challenge}:{})},challenge)) {
        lastReviewOrRedirectSeq=lastReviewOrRedirectSeq===null?a.seq:Math.max(lastReviewOrRedirectSeq,a.seq);
      }
    }
    const effectiveDeliverySeq=lastNewFileSeq===null&&lastUnknownBlockSeq===null?null:Math.max(lastNewFileSeq??-1,lastUnknownBlockSeq??-1);
    if(effectiveDeliverySeq===null)return {deliveredFiles};
    if(firstWorkbookSeq!==null&&effectiveDeliverySeq<firstWorkbookSeq)return {deliveredFiles};
    if(lastReviewOrRedirectSeq!==null&&effectiveDeliverySeq<lastReviewOrRedirectSeq)return {deliveredFiles};
    return null;
  }
  /** V18 WP-P2: the newest package version of each challenge of the run that has one (the readiness targets of progress.read). */
  latestPackages(): Array<[string, string]> {
    const run = this.options.runId ?? 'run', latest = new Map<string, string>();
    for (const p of this.deps.publicationSnapshot()) if (p.source.run === run && p.source.kind === 'package' && p.source.challenge) latest.set(p.source.challenge, p.ref);
    return (this.options.challenges ?? []).flatMap(c => latest.has(c.id) ? [[c.id, latest.get(c.id)!] as [string, string]] : []);
  }
}
