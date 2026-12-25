/**
 * 過程記錄、工作簿寫入登記與學習輸入（V23 §2、§3）：process 暫停標記、待完成的 skill 呼叫、handoff 匯出與固定 episode 的唯一擁有者。
 * 可含 await，但沒有自己的佇列：需要在 facade 序列區判斷的步驟由注入的函式完成。
 */
import type { ArtifactPublisher, Publication } from '../artifact-tools.js';
import type { CandidatePackages } from '../candidate-package-tools.js';
import type { CompletionRequests } from '../completion-tools.js';
import { NoteRefused, checkWorkbookEntry, WORKBOOK_SLOTS, describeSource, type Episode, type EpisodeSource, type ExperienceStore, type PreparedPayload, type ProcessScope } from '../experience-store.js';
import { stripExcerptsTail } from '../job-tools.js';
import { redactProgressText } from '../progress-ledger.js';
import type { VerificationResults } from '../verification-results.js';
import { activeEntries, summarizeEvidenceKinds, countTestedNonExecPremises, provenanceTier, COORDINATOR_LINE } from '../workbook.js';
import type { WorkspaceRoots } from '../workspace-tools.js';
import type { AuditLog } from './audit-log.js';
import type { DispatchState } from './dispatch-state.js';
import type { EvidenceFacts } from './evidence-facts.js';
import { ControlDenied, MANAGED_TOOLS, PROCESS_CLOSURE_TOOLS, PROCESS_RECORDING_ROLES, normalizeNativeToolArgs } from './policy.js';
import { FILE_LAUNDERING_WARNING, SUPPORTED_NON_EXEC_WARNING, OPEN_HYPOTHESIS_WITHOUT_TEST_WARNING, scrubRecordMissingPrimitives } from './projections.js';
import type { ResourceLedger } from './resource-ledger.js';
import type { SkillDelivery } from './skill-delivery.js';
import type { SolverLifecycle } from './solver-lifecycle.js';
import type { AuditRecord, Binding, ControlOptions, Execution } from './types.js';

const PROCESS_ARTIFACT_THRESHOLD=16*1024;

export interface ProcessRecorderDeps {
  /** 一律當下取值；建構時 facade 的其他成員可能尚未建立。 */
  options(): ControlOptions;
  record: AuditLog['record'];
  auditEntries(): readonly AuditRecord[];
  bindings(): ReadonlyMap<string, Binding>;
  dispatch(): Pick<DispatchState, 'runningExecutionOf' | 'turnExecution' | 'live'>;
  ledger(): Pick<ResourceLedger, 'challengeRefKinds' | 'telemetry' | 'resourceView'>;
  solver(): Pick<SolverLifecycle, 'noteWorkbookWrite' | 'resetSolverStreak'>;
  evidence(): Pick<EvidenceFacts, 'isValidEvidenceRef'>;
  skills(): Pick<SkillDelivery, 'recordCompletedSkill'>;
  publications(): Pick<ArtifactPublisher, 'publish' | 'bytes'>;
  packages(): Pick<CandidatePackages, 'candidateBytes'>;
  roots(binding: Binding): WorkspaceRoots;
  /** 工具准入檢查必須在 facade 的序列區內做（它會推進 solver closure 狀態）。 */
  checkReconInQueue(binding: Binding, name: string): Promise<void>;
  stopReason(): string | undefined;
  executionSnapshot(): Execution[];
  completionSnapshot(): ReturnType<CompletionRequests['snapshot']>;
  publicationSnapshot(): Publication[];
  verificationResultSnapshot(): ReturnType<VerificationResults['snapshot']>;
}

export class ProcessRecorder {
  private readonly processFailures = new Map<string,{at:number;callID?:string}>();
  private readonly pendingSkillCalls = new Map<string, string>();
  private readonly handoffExports=new Map<number,Promise<unknown>>();
  private readonly fixedEpisodes = new Map<string,Episode>();

  constructor(private readonly deps: ProcessRecorderDeps) {}

  private get options(): ControlOptions { return this.deps.options(); }

  /** 暫停中的題目（歷史持久化失敗）；唯讀檢視。 */
  get processFailureView(): ReadonlyMap<string, { at: number; callID?: string }> { return this.processFailures; }
  isPaused(challenge: string): boolean { return this.processFailures.has(challenge); }

  /** tool.before 准入的 skill 名稱，等對應的結束事件取用。 */
  noteSkillCall(sessionID: string, callID: string, name: string): void { this.pendingSkillCalls.set(`${sessionID}/${callID}`, name); }
  takeSkillCall(sessionID: string, callID: string): string | undefined {
    const key = `${sessionID}/${callID}`, name = this.pendingSkillCalls.get(key);
    this.pendingSkillCalls.delete(key);
    return name;
  }

  /** handoff note 快照匯出，按 note id 保留同一個 Promise，重播不重跑匯出。 */
  handoffExportOf(noteId: number): Promise<unknown> | undefined { return this.handoffExports.get(noteId); }
  registerHandoffExport(noteId: number, operation: Promise<unknown>): void { this.handoffExports.set(noteId, operation); }

  processScope(binding:Binding,body:Record<string,unknown>):ProcessScope {
    return {run:this.options.runId??'run',challenge:binding.challengeId!,session:binding.sessionID,role:binding.role,
      execution:this.deps.dispatch().runningExecutionOf(binding.sessionID)?.ref,
      message:typeof body.messageID==='string'?body.messageID:undefined,call:typeof body.callID==='string'?body.callID:undefined};
  }
  pauseProcess(binding:Binding,callID?:string) {
    if(!binding.challengeId||this.processFailures.has(binding.challengeId))return;
    const failure={at:Date.now(),callID};this.processFailures.set(binding.challengeId,failure);
    this.deps.record(binding.sessionID,'process.paused',false,'history persistence failed; new exploration paused for challenge',failure);
  }
  private async prepareProcessPayload(binding:Binding,store:ExperienceStore,scope:ProcessScope,value:unknown,resource:'args'|'result') {
    const prepared=store.preparePayload(value);
    if(Buffer.byteLength(prepared.raw)<=PROCESS_ARTIFACT_THRESHOLD)return prepared;
    const publication=await this.deps.publications().publish(this.deps.roots(binding).publishedDir,{
      kind:'recon',run:scope.run,challenge:scope.challenge,sessionID:scope.session,execution:scope.execution??null,resource,callID:scope.call,
    },Buffer.from(prepared.raw),true,{},()=>this.deps.dispatch().live(binding));
    return {raw:JSON.stringify(publication),meta:{...prepared.meta,storage:'artifact' as const}};
  }
  private failedProcessPayload(store:ExperienceStore,error:unknown):PreparedPayload {
    const reason=error instanceof Error?error.message:String(error),prepared=store.preparePayload({publication:{status:'error',reason}});
    return {raw:prepared.raw,meta:{...prepared.meta,storage:'artifact',complete:false}};
  }
  // Every observed step keeps a row: a failed persistence attempt is recorded as an incomplete error, never dropped.
  private recordProcessFailure(binding:Binding,store:ExperienceStore,scope:ProcessScope,tool:string,error:unknown) {
    this.pauseProcess(binding,scope.call);
    const failure=this.failedProcessPayload(store,error);
    try {
      store.start(scope,tool,failure,{prepared:failure,complete:false});
      store.finish(scope,'error',failure,{priority:30,complete:false,prepared:failure});
    }catch { /* Preserve the original persistence/publication failure and the pause. */ }
  }
  private async failProcess(binding:Binding,store:ExperienceStore,scope:ProcessScope,tool:string,error:unknown):Promise<never> {
    this.recordProcessFailure(binding,store,scope,tool,error);
    throw new ControlDenied('history persistence failed; exploration paused for challenge');
  }
  async recordProcess(binding:Binding|undefined,op:string,body:Record<string,unknown>,status:string,result?:unknown) {
    const store=this.options.experienceStore;if(!store||!binding||!PROCESS_RECORDING_ROLES.includes(binding.role)||!binding.challengeId)return;
    const raw=String(body.tool??''),name=raw.startsWith('ctf_')?MANAGED_TOOLS.find(n=>`ctf_${n.replaceAll('.','_')}`===raw)??raw:raw;
    if(!['tool.before','tool.execute'].includes(op)||name.startsWith('recon.')||name.startsWith('experience.'))return;
    if(status==='running')await this.deps.checkReconInQueue(binding,name);
    const scope=this.processScope(binding,body);
    const closure=PROCESS_CLOSURE_TOOLS.includes(name);
    try {
      if(status==='running') {
        const payload=await this.prepareProcessPayload(binding,store,scope,body.args??{},'args');
        store.start(scope,name,body.args??{},{prepared:payload});
      }
      else if(op==='tool.execute'||status==='error') {
        const state=name==='job.run'&&result&&typeof result==='object'?(result as {state?:string}).state:status;
        // V14: tails are for the calling session's reply only and never enter the shared history.
        if(name==='job.run')result=stripExcerptsTail(result);
        const payload=await this.prepareProcessPayload(binding,store,scope,result,'result');
        store.finish(scope,state??status,result,{...(state==='running'?{priority:10}:{}),prepared:payload});
      }
    }catch(error){if(!closure)await this.failProcess(binding,store,scope,name,error);this.recordProcessFailure(binding,store,scope,name,error);this.deps.record(binding.sessionID,'process.storage',false,'storage failure',String(error));}
  }
  async processEvent(sessionID:string,body:Record<string,unknown>) {
    const binding=this.deps.bindings().get(sessionID),part=body.part as {sessionID?:string;type?:string;callID?:string;messageID?:string;tool:string;state?:{status:string;input?:unknown;output?:unknown;error?:unknown}}|undefined;
    if(!binding||part?.sessionID!==sessionID||part.type!=='tool'||!part.callID)return;
    if(part.tool==='skill') {
      const pendingKey=`${sessionID}/${part.callID}`;
      if(part.state?.status==='error'){this.pendingSkillCalls.delete(pendingKey);}
      else if(part.state?.status==='completed') {
        // V15: the same normalized name as tool.before (v2 `id`, v1 `name`); conflicting spellings fall back to the admitted name.
        let inputName: unknown; try { inputName = normalizeNativeToolArgs('skill', part.state?.input).name; } catch { inputName = undefined; }
        const rawName=typeof inputName==='string'&&inputName.trim()?inputName.trim():this.pendingSkillCalls.get(pendingKey);
        this.pendingSkillCalls.delete(pendingKey);
        this.deps.skills().recordCompletedSkill(binding,rawName,part.callID);
      }
    }
    if(!PROCESS_RECORDING_ROLES.includes(binding.role)||!binding.challengeId)return;
    if(String(part.tool).startsWith('ctf_recon_')||String(part.tool).startsWith('ctf_experience_'))return;
    const scope=this.processScope(binding,{callID:part.callID,messageID:part.messageID}),store=this.options.experienceStore;
    if(!store)return;
    const name=MANAGED_TOOLS.find(n=>`ctf_${n.replaceAll('.','_')}`===part.tool)??part.tool;
    try {
      // An event without input is only a placeholder: its (empty) args are incomplete until the real call supplies them.
      const hasInput=part.state?.input!==undefined&&['running','completed','error'].includes(part.state?.status),args=await this.prepareProcessPayload(binding,store,scope,part.state?.input??{},'args');
      store.start(scope,name,part.state?.input??{},{prepared:args,complete:hasInput});
      // Native error updates cover failures before execute/after, cancellation and denial.
      if(part.state?.status==='error') {
        const value={error:part.state.error},payload=await this.prepareProcessPayload(binding,store,scope,value,'result');
        store.finish(scope,'error',value,{prepared:payload});
      } else if(part.state?.status==='completed'&&!String(part.tool).startsWith('ctf_')) {
        const value=part.state.output,payload=await this.prepareProcessPayload(binding,store,scope,value,'result');
        store.finish(scope,'completed',value,{prepared:payload});
      }
    }catch(error){this.deps.record(sessionID,'process.event',false,'storage failure',String(error));await this.failProcess(binding,store,scope,name,error);}
  }
  /** Coordinator workbook write: questions only, for a challenge of this run named in the args (its binding has none). */
  coordinatorNote(binding:Binding,body:Record<string,unknown>) {
    const store=this.options.experienceStore!,raw=body.args;
    if(!raw||typeof raw!=='object')throw new ControlDenied('the Coordinator can only write questions entries');
    const {challenge,...args}=raw as Record<string,unknown>;
    if(typeof challenge!=='string'||!(this.options.challenges??[]).some(c=>c.id===challenge))throw new ControlDenied('the Coordinator must name a challenge of this run');
    if(args.slot!=='questions'||(args.kind!==undefined&&args.kind!=='decision'))throw new ControlDenied('the Coordinator can only write questions entries');
    const scope:ProcessScope={run:this.options.runId??'run',challenge,session:binding.sessionID,role:'coordinator',
      message:typeof body.messageID==='string'?body.messageID:undefined,call:typeof body.callID==='string'?body.callID:undefined};
    let note:{id:number;sequence:number;replayed?:boolean;[key:string]:unknown};
    try{note=store.note(scope,args,ref=>this.deps.evidence().isValidEvidenceRef(scope.run,challenge,store,ref)) as {id:number;sequence:number;replayed?:boolean;[key:string]:unknown};}
    catch(error){if(error instanceof NoteRefused)throw new ControlDenied(error.message);throw error;}
    const {replayed,...cleanNote}=note;
    if(replayed)return cleanNote;
    this.recordWorkbookEntry(binding.sessionID,store,scope.challenge,args,cleanNote as {id:number;sequence:number});
    return cleanNote;
  }
  /**
   * Mechanical audit of a successful workbook write (unverified-premise design §2, candidate B): slot, id, sequence, status, supersedes, premise counts and a
   * cleaned reason of at most one Coordinator line. Handoffs and decisions without a slot are not workbook entries; refused writes are already audited as denied tool calls.
   */
  recordWorkbookEntry(sessionID:string,store:ExperienceStore,challenge:string,args:unknown,note:{id:number;sequence:number}):{warnings:string[]}|undefined {
    const a=args as Record<string,unknown>|null;
    if(!a||typeof a!=='object'||typeof a.slot!=='string'||!(WORKBOOK_SLOTS as readonly string[]).includes(a.slot))return undefined;
    const entry=checkWorkbookEntry({...a,kind:a.kind??'decision'} as Parameters<typeof checkWorkbookEntry>[0]);
    if(!entry)return undefined;
    const run=this.options.runId??'run',refKinds=this.deps.ledger().challengeRefKinds(run,challenge);
    const rawRefs=Array.isArray(a.evidence_refs)?a.evidence_refs.filter((r):r is string=>typeof r==='string'):[];
    const evidence_kinds=rawRefs.length?summarizeEvidenceKinds(rawRefs,refKinds):undefined;
    const tested_non_exec=entry.premises?countTestedNonExecPremises(entry.premises,refKinds):undefined;
    const has_test=entry.slot==='hypotheses'&&typeof a.test==='string'&&a.test.trim()?true:undefined;
    const has_prediction=entry.slot==='hypotheses'&&typeof a.prediction==='string'&&a.prediction.trim()?true:undefined;
    const has_filter=typeof a.filter==='string'&&a.filter.trim()?true:undefined;
    // V18 WP-P1: provenance tier of facts and supported hypotheses, from host ref kinds only.
    const tiered=entry.slot==='facts'||(entry.slot==='hypotheses'&&entry.status==='supported');
    const provenance_tier=tiered?provenanceTier(rawRefs,refKinds):undefined;
    const cleaned=redactProgressText(String(store.clean(String(a.text??''))),this.options.redactions),chars=Array.from(cleaned);
    const text=chars.length>COORDINATOR_LINE?chars.slice(0,COORDINATOR_LINE-1).join('')+'…':cleaned;
    const binding=this.deps.bindings().get(sessionID),execution=binding?this.deps.dispatch().turnExecution(binding)?.ref??null:null;
    this.deps.record(sessionID,'workbook.entry',true,undefined,{challenge,slot:entry.slot,id:Number(note.id),sequence:Number(note.sequence),
      ...(entry.status===undefined?{}:{status:entry.status}),...(typeof a.supersedes==='number'?{supersedes:a.supersedes}:{}),
      ...(entry.invalidates?.length?{invalidates:entry.invalidates}:{}),
      // V32：只記去敏前的去重筆數，原語正文不進審計。
      ...(entry.missing_primitives?.length?{missing_primitives_count:entry.missing_primitives.length}:{}),
      ...(entry.premises?{premises_tested:entry.premises.filter(p=>p.status==='tested').length,premises_assumed:entry.premises.filter(p=>p.status==='assumed').length,tested_non_exec}:{}),
      ...(evidence_kinds?{evidence_kinds}:{}),...(has_test?{has_test}:{}),...(has_prediction?{has_prediction}:{}),...(has_filter?{has_filter}:{}),text,execution,
      scope_present:typeof a.scope==='string'&&a.scope.trim()!=='',evidence_ref_count:rawRefs.length,...(provenance_tier?{provenance_tier}:{})});
    if(execution)this.deps.ledger().telemetry(execution).workbookEntries++;
    if(execution)this.deps.solver().noteWorkbookWrite(execution,entry.slot);
    this.deps.solver().resetSolverStreak(sessionID);
    // Role-compression design §3.4: non-blocking; artifact.publish stays the only content-evidence contract.
    const refutation=entry.slot==='refuted'||(entry.slot==='hypotheses'&&entry.status==='refuted'),warnings:string[]=[];
    if(refutation&&(tested_non_exec??0)>0)warnings.push(FILE_LAUNDERING_WARNING);
    if(entry.slot==='hypotheses'&&entry.status==='supported'&&provenance_tier!=='exec')warnings.push(SUPPORTED_NON_EXEC_WARNING);
    if(entry.slot==='hypotheses'&&entry.status==='open'&&!has_test&&activeEntries(store.workbookRecords(run,challenge)).some(e=>e.slot==='facts'))warnings.push(OPEN_HYPOTHESIS_WITHOUT_TEST_WARNING);
    return {warnings};
  }
  async learningInputs(onlySettledSolved=false) {
    const store=this.options.experienceStore;if(!store)return [];
    const inputs=[];
    for(const challenge of this.options.challenges??[]) {
      const executions=this.deps.executionSnapshot().filter(e=>e.challengeId===challenge.id);
      if(!executions.length)continue;
      const completions=this.deps.completionSnapshot().filter(r=>r.challenge===challenge.id),last=completions.at(-1);
      const outcome=completions.some(r=>r.solved)?'solved' as const:completions.some(r=>['intent','sent','unknown'].includes(r.state))?'unknown' as const:'unsolved' as const;
      if(onlySettledSolved&&(outcome!=='solved'||executions.some(e=>e.state==='starting'||e.state==='running'||!e.delivered)||[...this.deps.ledger().resourceView.values()].some(r=>r.challengeId===challenge.id&&r.state!=='settled')))continue;
      const fixed=this.fixedEpisodes.get(challenge.id);
      if(fixed&&JSON.stringify(fixed.outcome_ref)===JSON.stringify(completions.map(r=>({intent:r.intent,state:r.state,solved:r.solved,businessOutcome:r.businessOutcome})))){inputs.push(fixed);continue;}
      // Exact host-known candidate values are removed from the historical view as well as common flag forms.
      for(const publication of this.deps.publicationSnapshot().filter(p=>p.source.challenge===challenge.id&&p.source.kind==='package')) {
        try {const candidate=await this.deps.packages().candidateBytes(this.options.runId??'run',challenge.id,publication.ref,()=>{});store.addRedactions([candidate.toString('utf8'),candidate.toString('base64')]);}catch{/* missing candidate is already visible in source gaps */}
      }
      const sources:EpisodeSource[]=[];
      // V32：saveDraft 只套用 store 清單，故 run 清單要在這裡、1 MiB 選取與 input_hash 之前套用；清洗失敗即中止本次草稿。
      const clean=(text:string)=>redactProgressText(String(store.clean(text)),this.options.redactions);
      const rows=store.allRecords(this.options.runId??'run',challenge.id).map(r=>scrubRecordMissingPrimitives(r,clean,'learning input redaction failed',value=>store.clean(value)));
      for(const row of rows)sources.push({ref:`recon:${row.id}`,content:row});
      for(const e of executions) {
        if(!e.childID)continue;
        try {
          const messages=(await this.options.client.session.messages({sessionID:e.childID},{throwOnError:true})).data??[];
          const texts=messages.flatMap(m=>m.info.role==='assistant'?m.parts.filter(p=>p.type==='text').map(p=>(p as {text:string}).text):[]);
          sources.push({ref:`execution:${e.ref}`,role:e.role,content:texts,gaps:!texts.length?['missing native return']:[]});
        }catch{sources.push({ref:`execution:${e.ref}`,gaps:['native return unavailable']});}
      }
      for(const p of this.deps.publicationSnapshot().filter(p=>p.source.challenge===challenge.id&&p.source.kind!=='package')) {
        try {const fixed=await this.deps.publications().bytes(this.options.runId??'run',challenge.id,p.ref);sources.push({ref:`artifact:${p.ref}`,content:fixed.bytes.toString('utf8'),originalComplete:p.originalComplete});}
        catch{sources.push({ref:`artifact:${p.ref}`,gaps:['publication unavailable']});}
      }
      const inputGaps:string[]=[];
      let inputBytes=0;
      const recent=[...sources].reverse();
      const protectedRefs=new Set([
        ...['recon','domain-solver','engineer','verifier'].map(role=>recent.find(s=>s.role===role)?.ref),
        ...['handoff','decision'].map(kind=>recent.find(s=>(s.content as {kind?:string}|undefined)?.kind===kind)?.ref)
      ].filter(Boolean));
      const priority=(s:EpisodeSource)=>protectedRefs.has(s.ref)?3:s.role?2:['handoff','decision'].includes((s.content as {kind:string}|undefined)?.kind as string)?1:0;
      const selected=new Set<string>();
      for(const source of [...sources].sort((a,b)=>priority(b)-priority(a))){
        const bytes=Buffer.byteLength(JSON.stringify(store.clean(source)));
        if(inputBytes+bytes>1048576){inputGaps.push(`source ${source.ref} omitted: input size bound`);continue;}
        inputBytes+=bytes;selected.add(source.ref);
      }
      // Keep original chronology after allocation so downstream "latest role" still means latest.
      const boundedSources=sources.filter(s=>selected.has(s.ref));
      const verifications=this.deps.verificationResultSnapshot().filter(r=>r.challenge===challenge.id).map(r=>({result:r.result,judgment:r.effectiveJudgment,original:r.original}));
      const experienceRefs=this.deps.auditEntries().filter(r=>r.challengeId===challenge.id&&['experience.returned','context.presented'].includes(r.op)&&r.allow).flatMap(r=>{
        const d=r.detail as {experience_refs?:string[];results?:Array<{kind:string;id:string;version:number}>;kind?:string;id?:string;version?:number};return d.experience_refs??(d.results?d.results.map((v)=>`${v.kind}:${v.id}@${v.version}`):d.kind?[`${d.kind}:${d.id}@${d.version}`]:[]);
      });
      const episode=store.saveDraft({run_id:this.options.runId??'run',challenge_id:challenge.id,outcome,outcome_ref:completions.map(r=>({intent:r.intent,state:r.state,solved:r.solved,businessOutcome:r.businessOutcome})),end_reason:outcome==='solved'?'trusted_completed':this.deps.stopReason()??'unknown',
        input:{title:challenge.title,sources:boundedSources,source_manifest:sources.map((s,i)=>({ref:s.ref,role:s.role,...describeSource(s,i),content:s.content&&typeof s.content==='object'&&!Array.isArray(s.content)?{kind:s.content.kind,status:s.content.status,note_json:s.content.note_json?{related_ids:s.content.note_json.related_ids}:undefined}:undefined,gaps:s.gaps??[]})),verifications,experience_refs:[...new Set(experienceRefs)],completion:last?{intent:last.intent,state:last.state,solved:last.solved,businessOutcome:last.businessOutcome}:null,gaps:[...inputGaps,...(executions.some(e=>!e.resultFacts||e.resultFacts.completeness!=='complete')?['some task deliveries incomplete']:[])]}});this.fixedEpisodes.set(challenge.id,episode);inputs.push(episode);
    }return inputs;
  }
}
