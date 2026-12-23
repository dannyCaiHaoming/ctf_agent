/**
 * 各角色投影共用的同步組裝：狀態欄位、delta、工作簿宿主段與 intake。
 * 全部保持同步，呼叫端才能在最後一個 await 之後取得同一時點的事實。
 */
import type { investigationView } from '../../investigation-context.js';
import { MAX_BODY_PACING_CHUNKS, MAX_BODY_PACING_DURATION_MS, MAX_TIMEOUT_MS } from '../../http-tools.js';
import type { findChallenge } from '../../intake-tools.js';
import { MAX_WAIT_MS } from '../../job-tools.js';
import type { OfflineKnowledgeBlock } from '../../offline-knowledge-guidance.js';
import type { PreparedChallenge } from '../../run-prep.js';
import type { WebKnowledgeBlock } from '../../web-knowledge-guidance.js';
import type { WorkbookHost } from '../../workbook.js';
import { compactChannels } from '../execution-facts.js';
import type { CompletionView, IntakeHost, InvestigationStateHost } from '../host.js';
import { STATIC_ANALYST_DEFAULT_MAX_CALLS } from '../policy.js';
import type { Binding, ContextSnapshot } from '../types.js';

/** 只讀組裝：closure 與檢查點的轉移已在 `snapshot` 完成，這裡不刷新狀態、不寫審計。 */
export function contextState(control:InvestigationStateHost,binding:Binding,view:ReturnType<typeof investigationView>,snapshot:ContextSnapshot) {
  const run=control.options.runId??'run',challenge=binding.challengeId!,quota=control.reconTurns.get(challenge);
  const handoffs=view.all.filter(e=>e.kind==='handoff').map(e=>e.id);
  const {now,turn,closure:solver}=snapshot;
  return {
    in_flight:{record_ids:view.in_flight_ids,resources:control.resourceSnapshot().filter(r=>r.run===run&&r.challengeId===challenge&&r.state!=='settled').map(r=>({session:r.sessionID,callID:r.callID,tool:r.tool,state:r.state,job:r.job??null,deadline:r.deadline}))},
    publications:control.publicationSnapshot().filter(p=>p.source.run===run&&p.source.challenge===challenge).map(p=>({ref:p.ref,kind:p.source.kind,session:p.source.sessionID??null,sha256:p.sha256,size:p.size})),
    budget:{admitted_model_calls:control.admitted,max_model_calls:control.options.budget.maxModelCalls,observed_tokens:control.observed,max_observable_tokens:control.options.budget.maxObservableTokens,expires_at:control.options.expiresAt,
      // Display-only host facts for the child's own hand-back judgment; whole minutes keep the context version stable within a minute. Never a stop gate.
      remaining_min:Math.floor(Math.max(0,control.options.expiresAt-now)/60000),
      turn_elapsed_min:turn?.dispatchedAt===undefined?null:Math.floor(Math.max(0,now-turn.dispatchedAt)/60000),
      turn_model_calls:turn?turn.modelCalls:null,
      recon:binding.role==='recon'&&control.options.budget.reconMaxModelCalls!==undefined?{admitted_turns:quota?.admittedTurns??0,max_turns:control.options.budget.reconMaxModelCalls,closure_reserve:control.options.budget.reconClosureReserve??null}:null,
      // r34: run-wide job.run quota, only when a job limit is configured; omitted otherwise so the unlimited shape is unchanged.
      ...(control.options.budget.maxToolJobs!==undefined?{admitted_jobs:control.admittedJobs,max_tool_jobs:control.options.budget.maxToolJobs,remaining_jobs:Math.max(0,control.options.budget.maxToolJobs-control.admittedJobs)}:{})},
    // M5: only when a solver trigger is configured; otherwise the solver keeps the pre-existing closure shape.
    closure:binding.role==='domain-solver'&&control.solverClosureConfigured()?{state:solver?.state??'exploration',reason:solver?.reason??null,stop:null,run_stop:control.stopReason??null}:
      {state:binding.role==='recon'?quota?.state??'exploration':null,stop:snapshot.localStop,run_stop:control.stopReason??null},
    handoff:{recorded_ids:handoffs,snapshots:control.audit.filter(a=>a.op==='recon.snapshot'&&a.allow&&handoffs.includes(Number((a.detail as {handoff_id?:unknown}|undefined)?.handoff_id))).map(a=>({handoff_id:(a.detail as {handoff_id?:unknown}).handoff_id,ref:(a.detail as {ref?:unknown}).ref}))},
    process_storage:control.processFailures.has(challenge)?{state:'paused',...control.processFailures.get(challenge)}:{state:'available'},
    gaps:[...view.gaps,...(control.processFailures.has(challenge)?['process storage paused; history may be incomplete']:[])],
    // CAP-1: run-static callback capability for method roles; per-field hashing sends it once, not on every delta.
    ...(binding.role==='domain-solver'||binding.role==='recon'?{callback:control.callbacks.availability()}:{}),
    // V19 Batch 4b (A4): full run-static protocol capabilities beside availability; per-field hash sends it once, never on deltas; omitted when unavailable.
    ...(binding.role==='domain-solver'||binding.role==='recon'?(()=>{const capabilities=control.callbacks.capabilitySnapshot();return capabilities?{callback_capabilities:capabilities}:{};})():{}),
    // V18 WP-P1: compact channel facts of the bound challenge and this session (method roles only).
    ...(binding.role==='domain-solver'||binding.role==='recon'?(()=>{const ch=control.channelCapabilities(binding);return ch.challenge?{channels:compactChannels(ch.challenge,ch.binding)}:{};})():{}),
    // V14.1: run-static; absent when off or for any other role, so the state and its version are otherwise unchanged.
    ...(binding.role==='domain-solver'&&control.options.budget.allowAsyncJobs===true?{async_jobs:{enabled:true,max_wait_ms:MAX_WAIT_MS}}:{}),
    // V18 WP-P2: host phase of the bound challenge (Domain Solver only); a closed enum, sent again only when it changes.
    ...(binding.role==='domain-solver'?{phase:control.challengePhase(challenge)}:{}),
    // V22 §3.2: present only while a checkpoint is due and the execution is not in closure, so every other state keeps its shape and version.
    ...(snapshot.checkpoint?{checkpoint:snapshot.checkpoint.view}:{}),
  };
}
/** Delta state: only changed fields; publications as upserted items (by ref) plus removed refs, so merging rebuilds the full list. */
export function stateDelta(state:ReturnType<typeof contextState>,hashes:Record<string,string>,publications:Map<string,string>,base:{state:Record<string,string>;publications:Map<string,string>}) {
  const changed:Record<string,unknown>={};
  for(const [k,v] of Object.entries(state)){
    if(base.state[k]===hashes[k])continue;
    changed[k]=k==='publications'?{upserted:state.publications.filter(p=>base.publications.get(p.ref)!==publications.get(p.ref)),removed:[...base.publications.keys()].filter(r=>!publications.has(r))}:v;
  }
  return Object.keys(changed).length?{state:changed}:{};
}
/** Host-computed workbook parts: models cannot write them (team-decision design §6.1). */
export function workbookHost(control:CompletionView,challenge:ReturnType<typeof findChallenge>,publications:Array<{ref:string;kind:string;size:number}>):WorkbookHost {
  const run=control.options.runId??'run',judge=control.options.completionJudges?.[challenge.id],snap=control.completions.submissionSnapshot(run,challenge.id,judge);
  return {
    goal:{challenge:challenge.id,materials:challenge.materials.map(m=>m.name).slice(0,16),
      submission:{allowed:snap.allowed,remaining:snap.remaining,reasons:snap.reasons,in_flight:snap.in_flight,unknown_pending:snap.unknown_pending,oracle_first:snap.oracle_first}},
    candidate_host:{packages:publications.filter(p=>p.kind==='package').map(p=>p.ref),
      completions:control.completions.snapshot().filter(r=>r.run===run&&r.challenge===challenge.id).map(r=>({version:r.version,state:r.state,solved:r.solved,rejection:(r as {rejection?:unknown}).rejection??null}))},
  };
}
/**
 * Role-compression design §3.1: Coordinator-only, sanitized host facts of every prepared challenge, replacing the Intake subagent.
 * No statement body, host path, credential, URL query or userinfo. Lives outside the workbook (no 8K budget). Undefined for other roles.
 */
export function intakeProjection(control:IntakeHost,binding:Binding,clean:(text:string)=>string,offline?:ReadonlyMap<string,OfflineKnowledgeBlock>,web?:ReadonlyMap<string,WebKnowledgeBlock>) {
  const challenges=control.options.challenges??[];
  if(binding.role!=='coordinator'||challenges.length===0)return undefined;
  const run=control.options.runId??'run';
  const endpoint=(t:NonNullable<PreparedChallenge['target']>)=>{
    if(t.protocol==='tcp')return clean(`${t.host}:${t.port}`);
    try{return clean(new URL(String(t.url)).origin);}catch{return null;}
  };
  const mounts=control.prefetchedMountTargets();
  const callbackCapabilities=control.callbacks.capabilitySnapshot();
  return {
    deployment:{mode:control.deployment.mode,...(control.deployment.route?{route:control.deployment.route}:{})},
    callback:control.callbacks.availability(),
    // V19 Batch 4b (A4): run-level protocol capabilities once when non-null; omitted otherwise so the intake digest is unchanged.
    ...(callbackCapabilities?{callback_capabilities:callbackCapabilities}:{}),
    // V12-3: run-static tool facts; each key is absent when off or empty, so the block and its digest are otherwise unchanged.
    ...(control.httpBodyPacingEnabled()?{http_body_pacing:{enabled:true,max_duration_ms:MAX_BODY_PACING_DURATION_MS,max_chunks:MAX_BODY_PACING_CHUNKS,max_timeout_ms:MAX_TIMEOUT_MS}}:{}),
    ...(mounts.length?{prefetched_mounts:mounts}:{}),
    // V14.1: same rule; also absent when a launch still disables the role.
    ...(control.options.budget.allowParallelStaticAnalysis===true&&!control.disabledRoles.has('static-analyst')
      ?{parallel_static_analysis:{enabled:true,max_model_calls:control.options.budget.staticAnalystMaxModelCalls??STATIC_ANALYST_DEFAULT_MAX_CALLS}}:{}),
    challenges:challenges.map(c=>{
      const title=c.title===null?null:Array.from(clean(c.title)).slice(0,120).join('');
      return {id:c.id,title,target:c.target?{protocol:c.target.protocol,endpoint:endpoint(c.target)}:null,
        ...(c.extraTargets?.length?{extra_target_count:c.extraTargets.length}:{}),
        reachability_checked_at:c.reachability?.checkedAt??null,
        materials:{count:c.materials.length,names:c.materials.slice(0,16).map(m=>clean(m.name))},
        // V3 §2.2.2: advisory offline candidates only when non-empty; the key is absent otherwise (part of the intake digest either way).
        ...(offline?.has(c.id)?{offline_knowledge_candidates:offline.get(c.id)!}:{}),
        // V5 §2.1.2: advisory Web candidates of an online challenge only when non-empty; part of the intake digest.
        ...(web?.has(c.id)?{web_knowledge_candidates:web.get(c.id)!}:{}),
        submission_snapshot:control.completions.submissionSnapshot(run,c.id,control.options.completionJudges?.[c.id])};
    }),
  };
}
