/**
 * verification.read 與 completion.request 的准入與佇列外執行段。
 * 放在這裡是因為它們只串接驗證紀錄、固定候選與可信回執；驗證重查與完成狀態仍在 facade 及其協作者。
 */
import { candidateBoundaryWarnings, type CandidateBoundaryFacts } from '../../candidate-package-tools.js';
import type { CompletionHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import type { Binding } from '../types.js';

export function readVerification(control: CompletionHost, binding: Binding, body: Record<string, unknown>, signal?: AbortSignal): unknown {
  if(binding.role!=='coordinator')throw new ControlDenied('tool not permitted');
  return {execute:()=>control.verificationResults.read(control.options.runId??'run',(body.args??{}) as Record<string,unknown>,r=>control.checkVerification(r),()=>{if(signal?.aborted)throw new ControlDenied('rpc abandoned');control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');})};
}

export function requestCompletion(control: CompletionHost, binding: Binding, body: Record<string, unknown>, signal?: AbortSignal): unknown {
  if(binding.role!=='coordinator')throw new ControlDenied('tool not permitted');
  const args=(body.args??{}) as Record<string,unknown>,run=control.options.runId??'run';
  const active=()=>{if(signal?.aborted)throw new ControlDenied('rpc abandoned');control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');if(Date.now()>=control.options.expiresAt)throw new ControlDenied('deadline');if(control.admitted>=control.options.budget.maxModelCalls||control.observed>=control.options.budget.maxObservableTokens)throw new ControlDenied('budget');};
  return {execute:async()=>{
    let boundaryFacts:CandidateBoundaryFacts|undefined;
    const result=await control.completions.request(run,args,control.options.completionJudges?.[String(args.challenge)],async()=>{
      const oracleFirst=args.result===undefined;
      if(!oracleFirst){const page=await control.verificationResults.read(run,args,r=>control.checkVerification(r),active);
      if(!page.completionAdmission.allowed)throw new ControlDenied(page.completionAdmission.reasons.join('; '));}
      const bytes=await control.packages.candidateBytes(run,String(args.challenge),String(args.version),active);
      // Recheck after bytes are loaded; do not mix results/versions across awaited reads.
      if(!oracleFirst){const check=await control.verificationResults.read(run,args,r=>control.checkVerification(r),active);if(!check.completionAdmission.allowed)throw new ControlDenied(check.completionAdmission.reasons.join('; '));}
      const finalBytes=await control.packages.candidateBytes(run,String(args.challenge),String(args.version),active);if(!bytes.equals(finalBytes))throw new ControlDenied('fixed candidate changed');
      boundaryFacts=await control.packages.candidateBoundary(run,String(args.challenge),String(args.version),active);
      return finalBytes;
    },active,signal,candidate=>{
      // Only this run/challenge's host HTTP captures count; job output and workspace files are model-controlled. Memory-only: empty after restart (fail-closed).
      const challenge=String(args.challenge);
      return [...control.outputSources.entries()].filter(([,o])=>o.source.kind==='http'&&o.source.run===run&&o.source.challenge===challenge&&o.bytes!==undefined&&o.bytes.includes(candidate)).map(([resource])=>resource);
    });
    control.record(binding.sessionID,'completion.saved',true,undefined,result);
    if(result.state==='confirmed'&&result.rejection==='wrong_answer'&&boundaryFacts) {
      const warnings=candidateBoundaryWarnings(boundaryFacts);
      if(boundaryFacts.fullSourceRange&&boundaryFacts.sourceKind==='http'&&!warnings.length) {
        warnings.push(`rejected candidate used full ${boundaryFacts.sourceSize}B HTTP capture (range [0,${boundaryFacts.sourceSize})) — verify whether an inner field/slice should be extracted instead`);
      }
      return {...result,candidateFacts:boundaryFacts,...(warnings.length?{warnings}:{})};
    }
    return result;
  }};
}
