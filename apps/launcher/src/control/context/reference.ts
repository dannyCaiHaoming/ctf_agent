/**
 * Reference 角色，以及工作簿關閉時的 Coordinator：只含 method index、prior Skills、Skill reference 與 intake。
 */
import { createHash } from 'node:crypto';
import { digest } from '../../investigation-context.js';
import { formatMethodIndex } from '../../method-index.js';
import { summarizeOfflineCandidateAudit } from '../../offline-knowledge-guidance.js';
import { summarizeWebCandidateAudit } from '../../web-knowledge-guidance.js';
import type { ReferenceContextHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { skillReferencesAudit } from '../projections.js';
import type { Binding } from '../types.js';
import { intakeProjection } from './shared.js';
import type { ContextState } from './state.js';

export async function prepareReferenceContext(control:ReferenceContextHost,projection:ContextState,binding:Binding,body:Record<string,unknown>,signal?:AbortSignal) {
  const installed=await control.knowledge.getInstalledSkills();
  const methodIndex=control.contextSettings().methodIndex?formatMethodIndex(installed):[];
  const visible=typeof body.visibleVersion==='string'?body.visibleVersion:undefined;
  const placement=body.placement;
  const isInitialFull=!visible&&placement!=='compacting'&&!projection.presentedSessions.has(binding.sessionID);
  const priorSkills=isInitialFull&&binding.role==='reference'?control.skills.resolvePriorSkills(binding,installed):undefined;
  const skillRefsResult=placement==='compacting'?undefined:await control.skills.takeSkillReferences(binding);
  const skillRefs=skillRefsResult?.assembled;
  // Workbook off: the Coordinator still receives the intake block (role-compression design §3.1), versioned by its digest.
  const store=control.options.experienceStore;
  const cleanText=control.cleaner(store);
  const offline=await control.knowledge.offlineCandidateMap(binding,cleanText);
  const web=binding.role==='coordinator'?await control.knowledge.webCandidateMap():undefined;
  const intake=intakeProjection(control,binding,cleanText,offline,web);
  control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
  if(signal?.aborted)throw new ControlDenied('rpc abandoned');
  if(placement==='compacting')control.skills.resetSkillReferences(binding.sessionID);
  if(methodIndex.length===0&&!priorSkills&&!skillRefs&&!intake){projection.projectionFailures.delete(binding.sessionID);return {};}
  const version=digest({role:binding.role,method_index:methodIndex,...(intake?{intake:digest(intake)}:{})});
  projection.projectionFailures.delete(binding.sessionID);
  if(placement!=='compacting'&&visible===version&&!skillRefs)return {version,unchanged:true};
  // Same version with a pending one-shot block: send only the block (the visible projection is otherwise current).
  const supplement=placement!=='compacting'&&visible===version&&!!skillRefs;
  const payload=supplement
    ?{mode:'delta',version,base_version:visible,skill_references:skillRefs!.block}
    :{mode:'full',version,...(methodIndex.length?{method_index:methodIndex}:{}),...(priorSkills?{prior_skills:priorSkills}:{}),...(skillRefs?{skill_references:skillRefs.block}:{}),...(intake?{intake}:{})};
  const text='[CTF investigation context]\n'+JSON.stringify(payload);
  const detail={session:binding.sessionID,messageID:typeof body.messageID==='string'?body.messageID:null,callID:typeof body.callID==='string'?body.callID:null,challenge:binding.challengeId??null,version,mode:payload.mode,placement,
    method_index_count:methodIndex.length,...(priorSkills?{prior_skills_names:priorSkills.records.map(r=>r.name)}:{}),...(intake&&!supplement?{intake:{challenges:intake.challenges.length}}:{}),...(intake&&!supplement&&offline?{offline_knowledge_candidates:summarizeOfflineCandidateAudit([...offline.values()])}:{}),...(intake&&!supplement&&web?{web_knowledge_candidates:summarizeWebCandidateAudit([...web.values()])}:{}),
    ...(skillRefs?{skill_references:skillReferencesAudit(skillRefs)}:{}),
    sha256:createHash('sha256').update(text).digest('hex'),bytes:Buffer.byteLength(text,'utf8')};
  projection.deliverContext(binding,body,version,detail,skillRefsResult);
  return {text,version,...(supplement?{supplement:true}:{})};
}
