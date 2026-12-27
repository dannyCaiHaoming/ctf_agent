/**
 * challenge.assign／unassign 的序列區內處理與其佇列外的 Skill 參照讀取。
 * 放在這裡是因為它只編排宣告的驗證與回覆；宣告紀錄與序列佇列仍在 facade，經 AssignmentHost 呼叫。
 */
import { redactProgressText } from '../../progress-ledger.js';
import type { AssignmentHost } from '../host.js';
import type { Binding } from '../types.js';

export function declareChallenge(control: AssignmentHost, binding: Binding, body: Record<string, unknown>, name: 'challenge.assign' | 'challenge.unassign'): unknown {
  const { role, challenge, version } = control.checkDeclaration(binding, body.args, name === 'challenge.assign');
  control.live(binding);
  if (name === 'challenge.unassign') {
    const cleared = control.deleteDeclaration(binding.sessionID, role);
    control.record(binding.sessionID, 'assign.clear', true, undefined, { role, cleared });
    return { cleared };
  }
  const commit=()=>{
    // V19 B3c N3: the commit uses its own second verification's normalized ids.
    const verified=control.checkDeclaration(binding,body.args,true);control.live(binding);
    const vRole=verified.role,vChallenge=verified.challenge!,vVersion=verified.version,vFocusIds=verified.focusIds;
    control.setDeclaration(binding.sessionID,vRole,{challenge:vChallenge,...(vVersion!==undefined?{version:vVersion}:{}),...(vFocusIds?{focusIds:[...vFocusIds]}:{})});
    // V5 §2.2.1: non-blocking Closure-to-Critic reminder; omitted (and absent from the audit) unless the review condition holds.
    const now=Date.now();
    const warnings=vRole==='domain-solver'&&control.criticReviewRecommended(vChallenge,now)
      ?[redactProgressText(`${vChallenge}: closures_since_review=${control.closuresSinceReview(vChallenge)} with no candidate and no recovery-critic review since closure — dispatch recovery-critic (0 jobs, read-only) before continuing the same domain-solver route`,control.options.redactions)]:[];
    // V14.1: non-blocking too, and independent of the closure signal; silent once the time reserve is active.
    if(vRole==='domain-solver'&&control.auditView.latestCriticZeroNote(control.options.runId??'run',control.executions)&&!control.challengeTimeReserve(vChallenge,now)?.active)
      warnings.push(redactProgressText(`${vChallenge}: latest recovery-critic execution ended with 0 progress.note (critic_notes_written=0) — dispatch a new recovery-critic session before continuing domain-solver`,control.options.redactions));
    control.record(binding.sessionID,'assign',true,undefined,{role:vRole,challenge:vChallenge,version:vVersion,...(vFocusIds?{focus_ids:[...vFocusIds]}:{}),...(warnings.length?{warnings}:{})});
    return {challenge:vChallenge,version:vVersion,...(vFocusIds?{focus_ids:[...vFocusIds]}:{}),...(warnings.length?{warnings}:{})};
  };
  // V5 §2.1.2: delivered files are read in the serial section; the candidate and installed-skill reads happen outside it.
  const webRefs=role==='domain-solver'&&control.contextSettings().skillReferences&&control.knowledge.webGuidanceOn()&&control.options.challenges?.find(c=>c.id===challenge)?.target;
  const extras=async(hint:{deliveredFiles:Set<string>}|null,delivered:Set<string>|null)=>{
    const undelivered=hint?await control.knowledge.undeliveredSkillRefs(hint.deliveredFiles):{};
    const recommended:{recommended_skill_refs?:string[]}=delivered?await control.knowledge.recommendedSkillRefs(challenge!,delivered):{};
    // Written before the reply so the knowledge funnel sees what was recommended; the committed `assign` record stays as it was.
    // `undelivered_skill_refs` carries prose and stays out of the audit.
    if(recommended.recommended_skill_refs)control.record(binding.sessionID,'assign.recommended',true,undefined,{role,challenge,recommended_skill_refs:recommended.recommended_skill_refs});
    return {...undelivered,...recommended};
  };
  if(version)return {execute:async()=>{await control.packages.candidateBytes(control.options.runId??'run',challenge!,version,()=>control.live(binding));
    const committed=await control.serial(commit);const hint=control.skillRefsHintState(role,challenge!),delivered=webRefs?control.auditView.deliveredFilesSinceRedirect(challenge!):null;
    return hint||delivered?{...committed,...await extras(hint,delivered)}:committed;}};
  const committed=commit();
  // r21: the committed declaration is unchanged; only the installed-skill read happens outside the queue.
  const hint=control.skillRefsHintState(role,challenge!),delivered=webRefs?control.auditView.deliveredFilesSinceRedirect(challenge!):null;
  return hint||delivered?{execute:async()=>({...committed,...await extras(hint,delivered)})}:committed;
}
