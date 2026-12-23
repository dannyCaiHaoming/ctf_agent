/**
 * Coordinator 與 Recovery Critic 的投影：受限工作簿視圖加 intake／host facts。
 * 與單題角色分開，因為它跨題彙整且沒有步驟索引。
 */
import { createHash } from 'node:crypto';
import type { ExperienceStore } from '../../experience-store.js';
import { digest } from '../../investigation-context.js';
import { formatMethodIndex } from '../../method-index.js';
import { summarizeOfflineCandidateAudit } from '../../offline-knowledge-guidance.js';
import { fitCriticWebKnowledgeBlock, summarizeWebCandidateAudit, type CriticWebKnowledgeBlock } from '../../web-knowledge-guidance.js';
import { activeEntries, coordinatorBase, coordinatorDelta, coordinatorView } from '../../workbook.js';
import { channelsHeader } from '../execution-facts.js';
import type { CoordinatorContextHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { buildCriticHistory, remember } from '../projections.js';
import type { Binding } from '../types.js';
import { intakeProjection, workbookHost } from './shared.js';
import type { ContextState } from './state.js';

export async function prepareCoordinatorContext(control:CoordinatorContextHost,projection:ContextState,binding:Binding,body:Record<string,unknown>,store:ExperienceStore) {
  const run=control.options.runId??'run',placement=body.placement,executions=control.executionSnapshot(),now=Date.now();
  const clean=control.cleaner(store);
  const challenges=(control.options.challenges??[]).map(c=>{
    const rows=store.allRecords(run,c.id),mine=executions.filter(e=>e.challengeId===c.id),host=workbookHost(control,c,control.publicationSnapshot().filter(p=>p.source.run===run&&p.source.challenge===c.id).map(p=>({ref:p.ref,kind:p.source.kind,size:p.size})));
    const byRole:Record<string,{total:number;running:number}>={};
    for(const e of mine){const r=byRole[e.role]??={total:0,running:0};r.total++;if(e.state==='running')r.running++;}
    const unreachable=control.reachability.fact(c.id);
    const {provenance,unreviewedRefutations}=control.auditProvenance(run,c.id,rows);
    const tr=control.challengeTimeReserve(c.id,now);
    return {id:c.id,rows,active:mine.length>0||activeEntries(rows).length>0,
      host:{submission:host.goal.submission,packages:host.candidate_host.packages,completions:host.candidate_host.completions,executions:byRole,
        ...(unreviewedRefutations.length?{unreviewed_refutations:unreviewedRefutations}:{}),
        ...(unreachable?{target_unreachable:{origin:unreachable.origin,first_seen_at:new Date(unreachable.firstSeenAt).toISOString(),count:unreachable.count,confirmed_at:new Date(unreachable.confirmedAt).toISOString()}}:{}),
        ...(tr?{time_reserve:{active:tr.active,mode:tr.mode,effective_reserve_ms:tr.effectiveReserveMs,full_reserve_ms:tr.fullReserveMs,
          ...(tr.noCandidateReserveMs!==undefined?{no_candidate_reserve_ms:tr.noCandidateReserveMs}:{}),remaining_before_reserve_min:tr.remainingBeforeReserveMin}}
          // V21 (設計 §5): an unconfigured reserve is stated, never omitted, so a role cannot invent one; it triggers nothing.
          :{time_reserve:{configured:false as const,active:false as const}}),
        // V18 WP-P1: per-challenge channel facts for the run-scoped Coordinator/Critic header (compact; never paths, tokens or URLs).
        ...channelsHeader(control.channelCapabilities(undefined,c.id).challenge)},
      provenance};
  }).filter(c=>c.active).map(({active:_a,...c})=>c);
  const workbook=coordinatorView(challenges,Math.floor(Math.max(0,control.options.expiresAt-now)/60000),clean,undefined,binding.role==='recovery-critic'?'recovery-critic':'coordinator');
  const settings=control.contextSettings();
  // The Recovery Critic gets the same method_index as the Coordinator, to check a skill/reference capabilityGap against what this run installed.
  const installed=(binding.role==='coordinator'||binding.role==='recovery-critic')&&settings.methodIndex?await control.knowledge.getInstalledSkills():[];
  const methodIndex=formatMethodIndex(installed);
  // The intake digest is part of the version: a changed submission snapshot or challenge environment never leaves a stale `unchanged`.
  const offline=await control.knowledge.offlineCandidateMap(binding,clean);
  // V5 §2.1.2: Coordinator Web candidates ride per challenge in the intake; the Recovery Critic gets one bounded block of its active challenges.
  const web=binding.role==='coordinator'?await control.knowledge.webCandidateMap():undefined;
  const criticWebMap=binding.role==='recovery-critic'?await control.knowledge.webCandidateMap(new Set(challenges.map(c=>c.id))):undefined;
  const criticWeb:CriticWebKnowledgeBlock|undefined=criticWebMap?fitCriticWebKnowledgeBlock([...criticWebMap].map(([challenge,block])=>({challenge,candidates:block.candidates}))):undefined;
  const webHash=criticWeb?digest(criticWeb):undefined;
  // V8 §2.3.1: the Critic's own earlier notes, beside (not inside) the workbook; same version/delta rules as the Web block.
  const criticHistory=binding.role==='recovery-critic'?buildCriticHistory(control.audit,challenges.map(c=>c.id),clean):undefined;
  const criticHistoryHash=criticHistory?digest(criticHistory):undefined;
  const intake=intakeProjection(control,binding,clean,offline,web),intakeHash=intake?digest(intake):undefined;
  // V18 WP-P4/P5b: bounded host facts of the projected challenges, read after the last await (same moment as the version).
  const hostFacts=control.hostFacts(challenges.map(c=>c.id),Date.now()),hostFactsHash=hostFacts?digest(hostFacts):undefined;
  const current=coordinatorBase(workbook.view,digest),version=intakeHash||webHash||criticHistoryHash||hostFactsHash?digest({workbook:current.hash,...(intakeHash?{intake:intakeHash}:{}),...(webHash?{web:webHash}:{}),...(criticHistoryHash?{critic_history:criticHistoryHash}:{}),...(hostFactsHash?{host_facts:hostFactsHash}:{})}):current.hash,visible=typeof body.visibleVersion==='string'?body.visibleVersion:undefined;
  control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
  remember(projection.coordinatorBases,binding.sessionID,version,{base:current,...(intakeHash?{intakeHash}:{}),...(webHash?{webHash}:{}),...(criticHistoryHash?{criticHistoryHash}:{}),...(hostFactsHash?{hostFactsHash}:{})},16);
  projection.projectionFailures.delete(binding.sessionID);
  if(placement!=='compacting'&&visible===version)return {version,unchanged:true};
  // Append-only: against a visible base only the changed entries/headers (and a changed intake) are sent; first, compaction and unknown bases get the full view.
  const base=placement==='compacting'||!visible?undefined:projection.coordinatorBases.get(binding.sessionID)?.get(visible);
  const workbookChanged=!!base&&base.base.hash!==current.hash,intakeChanged=!!base&&base.intakeHash!==intakeHash,webChanged=!!base&&base.webHash!==webHash,criticHistoryChanged=!!base&&base.criticHistoryHash!==criticHistoryHash,hostFactsChanged=!!base&&base.hostFactsHash!==hostFactsHash;
  const delta=workbookChanged?coordinatorDelta(workbook.view,current,base!.base):null;
  // A Web block, Critic history or host facts block that disappeared against a base that had one cannot be expressed as a delta: full projection.
  const isDelta=!!base&&!(webChanged&&!criticWeb)&&!(criticHistoryChanged&&!criticHistory)&&!(hostFactsChanged&&!hostFacts)&&(workbookChanged?!!delta:(intakeChanged||webChanged||criticHistoryChanged||hostFactsChanged));
  const mode=isDelta?'delta':'full';
  const text='[CTF investigation context]\n'+JSON.stringify(isDelta?{mode,version,base_version:visible,...(delta?{workbook:delta}:{}),...(intakeChanged&&intake?{intake}:{}),...(webChanged&&criticWeb?{web_knowledge_candidates:criticWeb}:{}),...(criticHistoryChanged&&criticHistory?{critic_history:criticHistory}:{}),...(hostFactsChanged&&hostFacts?{host_facts:hostFacts}:{})}
    :{mode,version,workbook:workbook.view,...(methodIndex.length?{method_index:methodIndex}:{}),...(intake?{intake}:{}),...(criticWeb?{web_knowledge_candidates:criticWeb}:{}),...(criticHistory?{critic_history:criticHistory}:{}),...(hostFacts?{host_facts:hostFacts}:{})});
  const hostFactsSent=!!hostFacts&&(!isDelta||hostFactsChanged);
  const intakeSent=!!intake&&(!isDelta||intakeChanged);
  const criticWebSent=!!criticWeb&&(!isDelta||webChanged);
  const detail={session:binding.sessionID,messageID:typeof body.messageID==='string'?body.messageID:null,callID:typeof body.callID==='string'?body.callID:null,challenge:null,version,mode,...(isDelta?{base_version:visible}:{}),placement,
    ...(methodIndex.length&&!isDelta?{method_index_count:methodIndex.length}:{}),
    ...(intakeSent?{intake:{challenges:intake!.challenges.length}}:{}),
    ...(intakeSent&&offline?{offline_knowledge_candidates:summarizeOfflineCandidateAudit([...offline.values()])}:{}),
    ...(intakeSent&&web?{web_knowledge_candidates:summarizeWebCandidateAudit([...web.values()])}:{}),
    ...(criticWebSent?{web_knowledge_candidates:summarizeWebCandidateAudit(criticWeb!)}:{}),
    ...(criticHistory&&(!isDelta||criticHistoryChanged)?{critic_history_count:criticHistory.length}:{}),
    ...(hostFactsSent?{host_facts:{challenges:(hostFacts!.challenges as unknown[]).length,bytes:Buffer.byteLength(JSON.stringify(hostFacts),'utf8'),...(hostFacts!.omitted?{omitted:hostFacts!.omitted}:{})}}:{}),
    workbook:{sent:isDelta?(delta?'entries':'none'):'full',challenges:challenges.map(c=>c.id),included_ids:workbook.included_ids,omitted_ids:workbook.view.coverage.omitted_ids,short_ids:workbook.short_ids,...(workbook.capacity_shortfall?{capacity_shortfall:true}:{}),failed_ids:workbook.view.coverage.failed_ids,truncated_ids:workbook.view.coverage.truncated_ids,collapsed:workbook.view.coverage.collapsed,chars:workbook.chars},
    sha256:createHash('sha256').update(text).digest('hex'),bytes:Buffer.byteLength(text,'utf8')};
  projection.deliverContext(binding,body,version,detail);
  return {text,version};
}
