/**
 * context.prepare 的角色分派，以及 recon／domain-solver／engineer 的主路徑。
 * 分派與主路徑留在同一個 async 函式，避免多出微任務而改變投影時序。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findChallenge } from '../../intake-tools.js';
import { digest, indexSummary, investigationView, repeatsOf, retrievalSignals } from '../../investigation-context.js';
import { formatMethodIndex } from '../../method-index.js';
import { summarizeOfflineCandidateAudit } from '../../offline-knowledge-guidance.js';
import { summarizeWebCandidateAudit } from '../../web-knowledge-guidance.js';
import { workbookBase, workbookDelta, workbookView, type WorkbookRole } from '../../workbook.js';
import type { InvestigationContextHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { cleanNoteMissingPrimitives, FULL_INDEX_GUIDANCE, remember, skillReferencesAudit, SUMMARY_GUIDANCE } from '../projections.js';
import type { Binding } from '../types.js';
import { prepareCoordinatorContext } from './coordinator.js';
import { prepareReferenceContext } from './reference.js';
import { contextState, stateDelta, workbookHost } from './shared.js';
import type { ContextState } from './state.js';
import { prepareStaticAnalystContext } from './static-analyst.js';
import { prepareVerifierContext } from './verifier.js';

export async function prepareContext(control:InvestigationContextHost,projection:ContextState,binding:Binding,body:Record<string,unknown>,signal?:AbortSignal) {
  if(signal?.aborted)throw new ControlDenied('rpc abandoned');
  const placement=body.placement;
  if(placement!=='chat.message'&&placement!=='tool.execute.after'&&placement!=='compacting')throw new ControlDenied('context placement');
  const store=control.options.experienceStore;
  if(binding.role==='recovery-critic'){if(!store||!control.contextSettings().workbook){projection.projectionFailures.delete(binding.sessionID);return {};}return prepareCoordinatorContext(control,projection,binding,body,store);}
  if(binding.role==='coordinator'){if(store&&control.contextSettings().workbook)return prepareCoordinatorContext(control,projection,binding,body,store);return prepareReferenceContext(control,projection,binding,body,signal);}
  if(binding.role==='reference')return prepareReferenceContext(control,projection,binding,body,signal);
  if(binding.role==='verifier'&&binding.challengeId)return prepareVerifierContext(control,projection,binding,body,signal);
  if(binding.role==='static-analyst'&&binding.challengeId)return prepareStaticAnalystContext(control,projection,binding,body,signal);
  if(!store||!binding.challengeId||!['recon','domain-solver','engineer'].includes(binding.role)){projection.projectionFailures.delete(binding.sessionID);return {};}
  const run=control.options.runId??'run',challenge=findChallenge(control.options.challenges??[],binding.challengeId);
  const rows=store.allRecords(run,binding.challengeId);
  let statement='';
  if(challenge.materials.some(m=>m.name==='statement.md'))statement=(await readFile(join(challenge.materialsDir,'statement.md'),'utf8')).slice(0,8000);
  // Awaited before the view is read, so the view and the state built from the snapshot still come from one moment.
  const snapshot=await control.contextSnapshot(binding);
  const view=investigationView(store,run,binding.challengeId,{tail:true,session:binding.sessionID}),signals=retrievalSignals(store,statement,challenge.materials.map(m=>m.name),rows);
  const revision=store.db.prepare('SELECT lesson_id,version FROM lessons ORDER BY lesson_id,version').all();
  const sourceRevisions=store.db.prepare('SELECT episode_id,version FROM episodes ORDER BY episode_id,version').all();
  const key=digest({signals,revision,sourceRevisions});
  let lessons=projection.lessonCache.get(binding.sessionID)?.key===key?projection.lessonCache.get(binding.sessionID)!.lessons:undefined;
  if(!lessons){lessons=signals.query?store.search({query:signals.query,limit:3}).results.map(r=>store.lessonSummary(r.id!,r.version)):[];projection.lessonCache.set(binding.sessionID,{key,lessons});}
  const state=contextState(control,binding,view,snapshot);
  const settings=control.contextSettings(),summaryMode=settings.index==='summary';
  const clean=control.cleaner(store);
  // V32：拒絕會連同錯誤細節落審計，清洗器的例外文字可能含敏感值，故在投影邊界換成固定拒絕。
  const safeClean=(text:string)=>{try{return clean(text);}catch{throw new ControlDenied('control error','redaction failed');}};
  const isMethodRole=binding.role==='recon'||binding.role==='domain-solver';
  const installed=isMethodRole&&(settings.methodIndex||settings.priorSkills)?await control.knowledge.getInstalledSkills():[];
  const methodIndex=isMethodRole&&settings.methodIndex?formatMethodIndex(installed):[];
  // V3 §2.2.2: advisory offline candidates, only when non-empty; versioned like method_index and sent only on full projections.
  const offline=isMethodRole?await control.knowledge.offlineCandidates(challenge,clean):undefined;
  const offlineField=offline?{offline_knowledge_candidates:offline}:{};
  // V5 §2.1.2: advisory Web candidates of an online challenge (domain-solver only), versioned by their digest and sent on full projections,
  // compaction and any delta whose base saw a different block.
  const webBlock=binding.role==='domain-solver'?await control.knowledge.webCandidates(challenge):undefined;
  const webHash=webBlock?digest(webBlock):undefined;
  const skillRefsResult=isMethodRole&&placement!=='compacting'?await control.skills.takeSkillReferences(binding):undefined;
  const skillRefs=skillRefsResult?.assembled;
  const workbook=settings.workbook?workbookView(rows,binding.role as WorkbookRole,workbookHost(control,challenge,state.publications),safeClean):null;
  // V19 B3c: read after the last await so workbook and dispatch references come from one moment; zero reads without focus ids.
  const dispatchRefs=control.resolveDispatchReferences(binding,store,binding.challengeId,clean);
  const dispatchRefsHash=dispatchRefs?digest(dispatchRefs.block):undefined;
  // Retrieval signals change with every observation; they go to the audit, not into the model-visible text.
  const experience={status:signals.query?'searched':'no_signals',source_limits:{statement_chars:8000,material_names:16,decision_rows:8,tool_rows:4},lessons,reference_only:true};
  // full: the version covers the complete store index (via its fingerprint); summary: only the mechanical summary (Recon redesign §4).
  const summary=summaryMode?indexSummary(view):null,summaryHash=summary?digest(summary):'';
  const version=digest({...(summaryMode?{summary}:{index:view.fingerprint}),state,experience,workbook:workbook?.view,...(methodIndex.length?{method_index:methodIndex}:{}),...offlineField,...(webHash?{web:webHash}:{}),...(dispatchRefsHash?{dispatch_references:dispatchRefsHash}:{})});
  // Per-field hashes: a delta carries only the state fields that changed, and the experience block only when the presented lesson set changed.
  const stateHashes=Object.fromEntries(Object.entries(state).map(([k,v])=>[k,digest(v)])),publicationHashes=new Map(state.publications.map(p=>[p.ref,digest(p)]));
  const experienceHash=digest({status:experience.status,lessons:lessons.map(l=>[l.id,l.version])}),wbBase=workbook?workbookBase(workbook.view,digest):null,workbookHash=wbBase?.hash??null;
  const entries=new Map(view.all.map(e=>[e.id,digest(e)]));
  const visible=typeof body.visibleVersion==='string'?body.visibleVersion:undefined;
  control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
  if(signal?.aborted)throw new ControlDenied('rpc abandoned');
  if(placement==='compacting')control.skills.resetSkillReferences(binding.sessionID);
  remember(projection.contextBases,binding.sessionID,version,{entries,state:stateHashes,publications:publicationHashes,experience:experienceHash,workbook:wbBase,summary:summaryHash,...(webHash?{webHash}:{}),...(dispatchRefsHash?{dispatchRefsHash}:{})},16);
  projection.projectionFailures.delete(binding.sessionID);
  // A pending one-shot skill_references block is never part of the version; it rides on the next projection even when the version is unchanged.
  if(placement!=='compacting'&&visible===version&&!skillRefs)return {version,unchanged:true};
  // Append-only: a visible base yields only what changed since it; otherwise (first, compaction, restart) the full projection.
  const visibleBase=placement==='compacting'||!visible?undefined:projection.contextBases.get(binding.sessionID)?.get(visible);
  // A Web block, dispatch_references block, checkpoint or cadence that disappeared against a base that had one cannot be expressed as a delta: full projection.
  const base=visibleBase&&!(visibleBase.webHash!==webHash&&!webBlock)&&!(visibleBase.dispatchRefsHash!==undefined&&!dispatchRefs)
    &&!(visibleBase.state.checkpoint!==undefined&&!snapshot.checkpoint)&&!(visibleBase.state.cadence!==undefined&&!snapshot.cadence)?visibleBase:undefined;
  const webDelta=!!base&&base.webHash!==webHash&&!!webBlock;
  const dispatchRefsDelta=!!base&&base.dispatchRefsHash!==dispatchRefsHash&&!!dispatchRefs;
  const isInitialFull=!base&&!visible&&placement!=='compacting'&&!projection.presentedSessions.has(binding.sessionID);
  const priorSkills=isInitialFull&&isMethodRole?control.skills.resolvePriorSkills(binding,installed):undefined;
  const changed=base?view.all.filter(e=>base.entries.get(e.id)!==entries.get(e.id)):[];
  const workbookPart=()=>{if(!workbook||!wbBase)return {};if(!base)return {workbook:workbook.view};const d=base.workbook?workbookDelta(workbook.view,wbBase,base.workbook):{mode:'full',...workbook.view};return d?{workbook:d}:{};};
  // Summary mode: same-fingerprint hints replace the index as the visible record of what was already tried.
  const repeats=summaryMode?repeatsOf(view.all,base?changed.filter(e=>e.status!=='running'):[]):[];
  const recentRepeats=summaryMode&&!base?new Map(repeatsOf(view.all,view.all.filter(e=>view.recent.some(r=>r.id===e.id))).map(r=>[r.id,r.repeat_of])):new Map();
  const current_question={source:'the native dispatch message of this session, kept unmodified in history',execution:control.runningExecutionOf(binding.sessionID)?.ref??null,role:binding.role};
  const methodFields=!base?{...(methodIndex.length?{method_index:methodIndex}:{}),...offlineField,...(webBlock?{web_knowledge_candidates:webBlock}:{}),...(priorSkills?{prior_skills:priorSkills}:{})}:{};
  // Summary and full-index projections share one shape; only the index slot, the repeat hints and the guidance text differ.
  const payload:any=base
    ?{mode:'delta',version,base_version:visible,
      ...(summaryMode?{...(base.summary!==summaryHash?{index_summary:summary}:{}),...(repeats.length?{repeats}:{})}:{index:{entries:changed,coverage:{total:view.all.length,changed_since_base:true}}}),
      ...stateDelta(state,stateHashes,publicationHashes,base),...workbookPart(),...(base.experience!==experienceHash?{experience}:{})}
    :{mode:'full',version,current_question,
      ...(summaryMode?{index_summary:summary}:{index:{entries:view.index,coverage:view.coverage}}),
      recent:view.recent.map(r=>({...r,note:cleanNoteMissingPrimitives(r.note,safeClean),...(recentRepeats.has(r.id)?{repeat_of:recentRepeats.get(r.id)}:{})})),state,...workbookPart(),experience,interpretation:view.interpretation,
      guidance:summaryMode?SUMMARY_GUIDANCE:FULL_INDEX_GUIDANCE,...methodFields};
  if(webDelta)payload.web_knowledge_candidates=webBlock;
  const dispatchRefsSent=!!dispatchRefs&&(!base||dispatchRefsDelta);
  if(dispatchRefsSent)payload.dispatch_references=dispatchRefs!.block;
  if(skillRefs)payload.skill_references=skillRefs.block;
  const text='[CTF investigation context]\n'+JSON.stringify(payload);
  // V22 §3.2: only a text that really carries the checkpoint may later count as its presentation.
  const checkpointSent=snapshot.checkpoint&&payload.state?.checkpoint?{due:true,reason:snapshot.checkpoint.view.reason,executionRef:snapshot.checkpoint.executionRef}:undefined;
  const detail={session:binding.sessionID,messageID:typeof body.messageID==='string'?body.messageID:null,callID:typeof body.callID==='string'?body.callID:null,challenge:binding.challengeId,version,
    ...(base?{base_version:visible}:{}),mode:payload.mode,placement,record_ids:summaryMode?[]:payload.index.entries.map((e:{id:number})=>e.id),recent_ids:base?[]:view.recent.map(s=>s.id),coverage:summaryMode?{total:view.all.length}:payload.index.coverage,
    sha256:createHash('sha256').update(text).digest('hex'),bytes:Buffer.byteLength(text,'utf8'),experience_refs:lessons.map(l=>`lesson:${l.id}@${l.version}`),retrieval:{query:signals.query??null,signals:signals.signals},
    ...(methodIndex.length&&!base?{method_index_count:methodIndex.length}:{}),...(offline&&!base?{offline_knowledge_candidates:summarizeOfflineCandidateAudit(offline)}:{}),...(webBlock&&(!base||webDelta)?{web_knowledge_candidates:summarizeWebCandidateAudit(webBlock)}:{}),...(dispatchRefsSent?{dispatch_references:dispatchRefs!.audit}:{}),...(priorSkills?{prior_skills_names:priorSkills.records.map(r=>r.name)}:{}),
    ...(skillRefs?{skill_references:skillReferencesAudit(skillRefs)}:{}),...(checkpointSent?{checkpoint:checkpointSent}:{}),
    ...(workbook?{workbook:{hash:workbookHash,sent:!base?'full':base.workbook?.hash!==workbookHash?'entries':false,included_ids:workbook.included_ids,omitted_ids:workbook.omitted_ids,short_ids:workbook.short_ids,...(workbook.capacity_shortfall?{capacity_shortfall:true}:{}),chars:workbook.chars}}:{}),
    index_mode:settings.index,repeat_ids:summaryMode?[...repeats.map(r=>r.id),...recentRepeats.keys()]:[]};
  // Native compaction consumes the hook context immediately; other placements are presented with the next admitted request.
  projection.deliverContext(binding,body,version,detail,skillRefsResult);
  return {text,version,...(visible===version&&skillRefs?{supplement:true}:{})};
}
