/**
 * Static Analyst 的唯讀投影；可見範圍比工作角色窄，獨立成檔便於核對不外洩其他 session 的內容。
 */
import { createHash } from 'node:crypto';
import { digest } from '../../investigation-context.js';
import { findChallenge } from '../../intake-tools.js';
import { formatMethodIndex } from '../../method-index.js';
import { summarizeOfflineCandidateAudit } from '../../offline-knowledge-guidance.js';
import { summarizeWebCandidateAudit } from '../../web-knowledge-guidance.js';
import { workbookBase, workbookDelta, workbookView } from '../../workbook.js';
import type { StaticAnalystContextHost } from '../host.js';
import { ControlDenied, STATIC_ANALYST_DEFAULT_MAX_CALLS } from '../policy.js';
import { cleanWorkbookNote, remember, skillReferencesAudit, STATIC_ANALYST_LAST_CALL } from '../projections.js';
import type { Binding, StaticAnalystBase } from '../types.js';
import { workbookHost } from './shared.js';
import type { ContextState } from './state.js';

/**
 * V14: the read-only projection of a static-analyst. Holds workbook entries, explicitly published refs, the method index, advisory candidates
 * and dispatch-named Skill references; never the step index, raw arguments or results, other sessions' work or internal publications.
 */
export async function prepareStaticAnalystContext(control:StaticAnalystContextHost,projection:ContextState,binding:Binding,body:Record<string,unknown>,signal?:AbortSignal) {
  const run=control.options.runId??'run',challenge=findChallenge(control.options.challenges??[],binding.challengeId),placement=body.placement,compacting=placement==='compacting';
  const store=control.options.experienceStore,settings=control.contextSettings();
  const clean=control.cleaner(store);
  // V32：與 investigation.ts 相同，清洗器的例外文字不得進入拒絕審計。
  const safeClean=(text:string)=>{try{return clean(text);}catch{throw new ControlDenied('control error','redaction failed');}};
  const methodIndex=settings.methodIndex?formatMethodIndex(await control.knowledge.getInstalledSkills()):[];
  const offline=await control.knowledge.offlineCandidates(challenge,clean),web=await control.knowledge.webCandidates(challenge);
  const skillRefsResult=compacting?undefined:await control.skills.takeSkillReferences(binding),skillRefs=skillRefsResult?.assembled;
  control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
  if(signal?.aborted)throw new ControlDenied('rpc abandoned');
  // Read after the last await, so the workbook and the publications are of one moment.
  const publications=control.visiblePublications(binding,run).map(p=>({ref:p.ref,kind:p.source.kind,sha256:p.sha256,size:p.size}));
  const host=workbookHost(control,challenge,publications);
  // V19 B3c: one workbookRecords query feeds both views; never allRecords or other sessions' tool payloads.
  const wbRows=store&&settings.workbook?store.workbookRecords(run,challenge.id):[];
  const workbook=store&&settings.workbook?workbookView(wbRows.map(r=>({...r,note_json:cleanWorkbookNote(r.note_json,safeClean)})),
    'static-analyst',{...host,goal:{...host.goal,materials:host.goal.materials.map(clean)}}):null;
  const dispatchRefs=store&&settings.workbook?control.resolveDispatchReferences(binding,store,challenge.id,clean,wbRows):undefined;
  const dispatchRefsHash=dispatchRefs?digest(dispatchRefs.block):undefined;
  // V18 (MF-15): when exactly one admitted call is left to this execution, the next one is the last; best effort (no new prepare, no reminder), never consumes a call.
  const turn=control.turnExecution(binding),maxCalls=control.options.budget.staticAnalystMaxModelCalls??STATIC_ANALYST_DEFAULT_MAX_CALLS;
  const closure=turn&&maxCalls-(turn.modelCalls??0)===1?{state:'last_allowed_call' as const,remaining_calls:1 as const,message:STATIC_ANALYST_LAST_CALL}:undefined;
  const closureHash=closure?digest(closure):undefined;
  const fixed={...(methodIndex.length?{method_index:methodIndex}:{}),...(offline?{offline_knowledge_candidates:offline}:{})};
  const webField=web?{web_knowledge_candidates:web}:{},webHash=web?digest(web):undefined,fixedHash=digest(fixed);
  const version=digest({role:binding.role,workbook:workbook?.view??null,publications,...fixed,...webField,...(closure?{closure}:{}),...(dispatchRefsHash?{dispatch_references:dispatchRefsHash}:{})});
  const base:StaticAnalystBase={fixed:fixedHash,workbook:workbook?workbookBase(workbook.view,digest):null,publications:new Map(publications.map(p=>[p.ref,digest(p)])),...(webHash?{webHash}:{}),...(closureHash?{closureHash}:{}),...(dispatchRefsHash?{dispatchRefsHash}:{})};
  if(compacting)control.skills.resetSkillReferences(binding.sessionID);
  remember(projection.staticAnalystBases,binding.sessionID,version,base,16);
  projection.projectionFailures.delete(binding.sessionID);
  const visible=typeof body.visibleVersion==='string'?body.visibleVersion:undefined;
  if(!compacting&&visible===version&&!skillRefs)return {version,unchanged:true};
  const known=compacting||!visible?undefined:projection.staticAnalystBases.get(binding.sessionID)?.get(visible);
  // A changed fixed part, a Web/closure/dispatch block that disappeared, cannot be expressed as a delta: full projection.
  const prior=known&&known.fixed===fixedHash&&!!known.workbook===!!workbook&&(known.webHash===webHash||web)&&(known.closureHash===closureHash||closure)&&(known.dispatchRefsHash===dispatchRefsHash||dispatchRefs)?known:undefined;
  const workbookPart=workbook&&prior?workbookDelta(workbook.view,base.workbook!,prior.workbook!):null;
  const changedPublications=prior?{upserted:publications.filter(p=>prior.publications.get(p.ref)!==base.publications.get(p.ref)),removed:[...prior.publications.keys()].filter(ref=>!base.publications.has(ref))}:undefined;
  const closureChanged=!!prior&&prior.closureHash!==closureHash&&!!closure,publicationsChanged=!!changedPublications&&(changedPublications.upserted.length>0||changedPublications.removed.length>0);
  const dispatchRefsDelta=!!prior&&prior.dispatchRefsHash!==dispatchRefsHash&&!!dispatchRefs;
  const payload=prior
    ?{mode:'delta',version,base_version:visible,...(publicationsChanged||closureChanged?{state:{...(publicationsChanged?{publications:changedPublications}:{}),...(closureChanged?{closure}:{})}}:{}),
      ...(workbookPart?{workbook:workbookPart}:{}),...(prior.webHash!==webHash?webField:{}),...(dispatchRefsDelta?{dispatch_references:dispatchRefs!.block}:{}),...(skillRefs?{skill_references:skillRefs.block}:{})}
    :{mode:'full',version,state:{publications,...(closure?{closure}:{})},...(workbook?{workbook:workbook.view}:{}),...fixed,...webField,...(dispatchRefs?{dispatch_references:dispatchRefs.block}:{}),...(skillRefs?{skill_references:skillRefs.block}:{})};
  const text='[CTF investigation context]\n'+JSON.stringify(payload),sendsWeb=!!web&&(!prior||prior.webHash!==webHash);
  const dispatchRefsSent=!!dispatchRefs&&(!prior||dispatchRefsDelta);
  const detail={session:binding.sessionID,messageID:typeof body.messageID==='string'?body.messageID:null,callID:typeof body.callID==='string'?body.callID:null,challenge:challenge.id,version,
    ...(prior?{base_version:visible}:{}),mode:payload.mode,placement,publication_count:publications.length,...(closure&&(!prior||closureChanged)?{closure:closure.state}:{}),
    ...(methodIndex.length&&!prior?{method_index_count:methodIndex.length}:{}),...(offline&&!prior?{offline_knowledge_candidates:summarizeOfflineCandidateAudit(offline)}:{}),...(sendsWeb?{web_knowledge_candidates:summarizeWebCandidateAudit(web!)}:{}),...(dispatchRefsSent?{dispatch_references:dispatchRefs!.audit}:{}),
    ...(skillRefs?{skill_references:skillReferencesAudit(skillRefs)}:{}),
    ...(workbook?{workbook:{sent:prior?workbookPart?'entries':false:'full',included_ids:workbook.included_ids,omitted_ids:workbook.omitted_ids,short_ids:workbook.short_ids,...(workbook.capacity_shortfall?{capacity_shortfall:true}:{}),chars:workbook.chars}}:{}),
    sha256:createHash('sha256').update(text).digest('hex'),bytes:Buffer.byteLength(text,'utf8')};
  projection.deliverContext(binding,body,version,detail,skillRefsResult);
  return {text,version,...(visible===version&&skillRefs?{supplement:true}:{})};
}
