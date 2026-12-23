/**
 * Verifier 的投影：host 先為固定版本 prepare，再給有界且去敏的 verification_target。
 */
import { createHash } from 'node:crypto';
import type { PackageManifest } from '../../candidate-package-tools.js';
import { digest } from '../../investigation-context.js';
import type { VerifierContextHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { candidatePreview, fitVerificationTarget } from '../projections.js';
import type { Binding, Execution } from '../types.js';
import type { ContextState } from './state.js';

/** V4 §2.2: one host prepare per verifier execution; compaction reuses it only after checkPrepared, else prepares again. */
async function verifierPreparation(control:VerifierContextHost,projection:ContextState,binding:Binding,e:Execution&{version:string},compacting:boolean,active:()=>void) {
  const roots=control.roots(binding);
  const cached=projection.executionPreparations.get(e.ref);
  if(cached){
    if(!compacting)return cached;
    let reusable=true;
    try{await control.packages.checkPrepared(roots.workDir,await cached);}catch{reusable=false;}
    active();
    if(reusable)return cached;
    if(projection.executionPreparations.get(e.ref)===cached)projection.executionPreparations.delete(e.ref);
  }
  const work=(async()=>{
    await control.initializeRoots(binding);active();
    const p=await control.packages.prepare(control.options.runId??'run',binding.challengeId!,e.version,roots.workDir,active);
    active();
    control.recordPreparation(p.preparation,{...p,sessionID:binding.sessionID,execution:e.ref,version:e.version});
    control.record(binding.sessionID,'package.prepared',true,undefined,{...p,execution:e.ref,version:e.version,auto:true});
    return p;
  })();
  projection.executionPreparations.set(e.ref,work);
  work.catch(()=>{if(projection.executionPreparations.get(e.ref)===work)projection.executionPreparations.delete(e.ref);});
  return work;
}
/** V4 §2.2: the Verifier's first full projection (and compaction) carries a bounded, redacted verification_target of its bound version. */
export async function prepareVerifierContext(control:VerifierContextHost,projection:ContextState,binding:Binding,body:Record<string,unknown>,signal?:AbortSignal) {
  const placement=body.placement,compacting=placement==='compacting';
  if(signal?.aborted)throw new ControlDenied('rpc abandoned');
  control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
  // No running version-bound execution (e.g. a bare binding): nothing to prepare or project.
  if(![...control.executions.values()].some(x=>x.childID===binding.sessionID&&x.state==='running'&&x.version)){projection.projectionFailures.delete(binding.sessionID);return {};}
  const e=control.verifierExecution(binding);
  const active=()=>{
    if(signal?.aborted)throw new ControlDenied('rpc abandoned');
    control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');
    if(control.verifierExecution(binding).ref!==e.ref)throw new ControlDenied('verification execution');
  };
  const p=await verifierPreparation(control,projection,binding,e,compacting,active);active();
  const run=control.options.runId??'run',challenge=binding.challengeId!;
  const manifest:PackageManifest=await control.packages.manifest(run,challenge,e.version,active);
  const candidate=await control.packages.candidateBytes(run,challenge,e.version,active);
  const store=control.options.experienceStore;
  const clean=control.cleaner(store);
  const purposes=new Map(manifest.files.map(f=>[f.path,f.purpose]));
  const target=fitVerificationTarget({
    package_version:e.version,
    preparation:{handle:p.preparation,inputs_dir:p.workspaceDirectory,manifest_path:p.workspaceManifestPath,candidate_path:p.workspaceCandidatePath},
    candidate:{size:candidate.length,sha256:createHash('sha256').update(candidate).digest('hex'),...candidatePreview(candidate,clean)},
    extraction:clean(manifest.extraction),
    premises:manifest.premises.map(clean),
    proposed_argv:manifest.argv.map(clean),
    files:p.files.map(f=>({path:clean(f.path),purpose:purposes.get(f.path)??'input',size:f.size,sha256:f.sha256}))
  });
  const version=digest({role:'verifier',execution:e.ref,verification_target:target});
  const visible=typeof body.visibleVersion==='string'?body.visibleVersion:undefined;
  active();
  projection.projectionFailures.delete(binding.sessionID);
  if(!compacting&&visible===version)return {version,unchanged:true};
  const text='[CTF investigation context]\n'+JSON.stringify({mode:'full',version,verification_target:target});
  const detail={session:binding.sessionID,messageID:typeof body.messageID==='string'?body.messageID:null,callID:typeof body.callID==='string'?body.callID:null,challenge,version,mode:'full',placement,
    verifier_target:{package_version:e.version,preparation:p.preparation,file_count:p.files.length,candidate_size:candidate.length},
    sha256:createHash('sha256').update(text).digest('hex'),bytes:Buffer.byteLength(text,'utf8')};
  projection.deliverContext(binding,body,version,detail);
  return {text,version};
}
