// D fourth interface prototype. Semantic assertions belong to the independent Verifier.
// This registry checks mechanical facts; it is scoped to one C run, not restart recovery.
import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {WorkspaceRefused} from './workspace-tools.js';
import {trimAsciiWhitespace} from './candidate-package-tools.js';
const text=z.string().min(1).max(8192).refine(s=>!s.includes('\0'));
const offset=z.number().int().safe().nonnegative();
// V4 §2.3: an exact half-open range, or a host byte match (default trimmed); never both, never one range side alone.
const comparisonSchema=z.union([
 z.object({evidence:z.number().int().nonnegative(),start:offset,end:offset}).strict(),
 z.object({evidence:z.number().int().nonnegative(),match:z.enum(['exact','trimmed','line']).optional()}).strict()
]);
export type ComparisonMatch='exact'|'trimmed'|'line';
/** V4 §2.3 match semantics. Only isAsciiWhitespace is trimmed; NUL and non-ASCII spaces always count. */
export function candidateMatches(output:Buffer,expected:Buffer,match:ComparisonMatch):boolean{
 if(match==='exact')return output.equals(expected);
 const want=trimAsciiWhitespace(expected);
 if(match==='trimmed'){const got=trimAsciiWhitespace(output);return want.length>0&&got.length>0&&got.equals(want);}
 if(!want.length||want.includes(0x0a)||want.includes(0x0d))return false;
 let from=0;
 for(let i=0;i<=output.length;i++){
  if(i<output.length&&output[i]!==0x0a&&output[i]!==0x0d)continue;
  const line=trimAsciiWhitespace(output.subarray(from,i));
  if(line.length&&line.equals(want))return true;
  if(i<output.length&&output[i]===0x0d&&output[i+1]===0x0a)i++;
  from=i+1;
 }
 return false;
}
const range={start:z.number().int().safe().nonnegative().optional(),end:z.number().int().safe().nonnegative().optional()};
const selection={...range,necessary:z.boolean(),context:text};
export const reportSchema=z.object({
 judgment:z.enum(['verified','rejected','inconclusive']),mode:z.enum(['reproduce','recompute','evidence_audit','replay','llm','unable']),rationale:text,sourceFlow:text,
 premises:z.array(z.object({statement:text,status:z.enum(['assumed','unknown'])}).strict()).max(32).optional(),issues:z.array(text).max(32).optional(),
 requirements:z.object({continuousIntegrity:z.boolean(),declaredDependenciesOnly:z.boolean()}).strict().optional(),
 evidence:z.array(z.discriminatedUnion('kind',[
  z.object({kind:z.literal('job'),job:text,stream:z.enum(['stdout','stderr']),...selection}).strict(),
  z.object({kind:z.literal('artifact'),ref:text,...selection}).strict()
 ])).max(16).default([]),comparison:comparisonSchema.optional()
}).strict().refine(r=>r.mode!=='unable'||r.judgment==='inconclusive',{message:'unable requires inconclusive'}).refine(r=>!['llm','unable'].includes(r.mode)||r.comparison===undefined,{message:'comparison is for direct recompute'});
export const resultReadSchema=z.object({challenge:text,version:text,result:text,cursor:z.string().regex(/^\d{1,15}$/).optional()}).strict();
export type Selection=z.infer<typeof reportSchema>['evidence'][number];
export interface Evidence {kind:string;source:unknown;size:number;sha256:string;encoding:'base64';data:string;start:number;end:number;originalComplete:boolean|null;rangeComplete:true;necessary:boolean;context:string;association?:Record<string,unknown>;terminal?:{state:string;exitCode:number|null};preparation?:string}
interface Context {run:string;challenge:string;version:string;sessionID:string;execution:string}
export interface Stored extends Context {result:string;original:z.infer<typeof reportSchema>;effectiveJudgment:string;evidence:Evidence[];hostChecks:{blockers:string[];advisories:string[];candidateEqual:boolean|null;comparison?:{evidence:number;match?:ComparisonMatch;start?:number;end?:number;auto:boolean};semanticAssessment:'verifier_assertion_not_host_proven'};createdAt:number}
const deny=(why:string):never=>{throw new WorkspaceRefused('verification '+why);};
export const sha256=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function fixEvidence(s:Selection,bytes:Buffer,metadata:Omit<Evidence,'size'|'sha256'|'data'|'encoding'|'start'|'end'|'rangeComplete'|'necessary'|'context'>):Evidence{
 const start=s.start??0,end=s.end??bytes.length;if(start>end||end>bytes.length)deny('range');const selected=Buffer.from(bytes.subarray(start,end));
 return {...metadata,start,end,size:selected.length,sha256:sha256(selected),encoding:'base64',data:selected.toString('base64'),rangeComplete:true,necessary:s.necessary,context:s.context};
}
export class VerificationResults {
 private records=new Map<string,Stored>();
 private executions=new Map<string,string>();
 snapshot(){return structuredClone([...this.records.values()]);}
 async register(ctx:Context,args:Record<string,unknown>,resolve:(s:Selection)=>Promise<Evidence>,candidate:()=>Promise<Buffer>,active:()=>void){
  const parsed=reportSchema.safeParse(args);if(!parsed.success)deny('arguments');const original=parsed.data!;
  const key=ctx.run+'/'+ctx.execution;
  const prior=this.executions.get(key);
  if(prior){const r=this.records.get(prior)!;active();if(JSON.stringify(r.original)!==JSON.stringify(original))deny('conflicting report');return {result:r.result,duplicate:true,effectiveJudgment:r.effectiveJudgment};}
  const expected=await candidate();active();const evidence:Evidence[]=[];
  for(const s of original.evidence){evidence.push(await resolve(s));active();}
  const blockers:string[]=[];
  const direct=!['llm','unable'].includes(original.mode);
  if(original.mode==='replay')blockers.push('replay unavailable');
  if(direct&&!evidence.some(e=>e.necessary))blockers.push('no necessary evidence');
  if(original.premises?.some(p=>p.status==='unknown'))blockers.push('required premise unknown');
  if(original.issues?.length)blockers.push('unresolved verifier issues');
  let candidateEqual:boolean|null=null;
  for(const e of evidence.filter(e=>e.necessary)){
   if(e.association?.after==='changed_or_unreadable')blockers.push('prepared inputs changed_or_unreadable');
   if(e.originalComplete!==true)blockers.push('necessary source incomplete or unknown');
   if(e.terminal&&(e.terminal.state!=='exited'||e.terminal.exitCode!==0))blockers.push('necessary job unsuccessful');
  }
  const necessary=evidence.filter(e=>e.necessary);
  // V4 §2.3: formal meta-proofs the host can never establish for a container job are advisory only; they never downgrade.
  const advisories:string[]=[];
  if(original.requirements?.continuousIntegrity&&(!necessary.length||necessary.some(e=>e.association?.continuousIntegrity!=='proven')))advisories.push('continuous integrity unknown');
  if(original.requirements?.declaredDependenciesOnly&&(!necessary.length||necessary.some(e=>e.association?.undeclaredDependencies!=='proven_absent')))advisories.push('undeclared dependencies unknown');
  // Anti false-positive: an audit must rest on at least one host-captured necessary source, never only workspace file copies.
  if(original.mode==='evidence_audit'&&!necessary.some(e=>e.kind==='job'||(e.kind==='artifact'&&['http','job'].includes(String((e.source as {kind?:unknown}|null)?.kind)))))blockers.push('evidence_audit requires host-captured source');
  let comparison:Stored['hostChecks']['comparison'];
  if(original.mode==='reproduce'||original.mode==='recompute'){
   const own=(e:Evidence|undefined)=>!!e&&e.necessary&&e.kind==='job'&&!!e.association;
   if(!evidence.some(own))blockers.push('recompute requires own version-bound job');
   // Omitted comparison: only one unambiguous own job is compared (trimmed); zero or several stay missing, never guessed.
   const ownJobs=evidence.flatMap((e,i)=>own(e)?[i]:[]);
   const c=original.comparison??(ownJobs.length===1?{evidence:ownJobs[0]!,match:'trimmed' as const}:undefined),e=c&&evidence[c.evidence];
   if(!c||!own(e))blockers.push('missing candidate comparison');
   else{
    const b=Buffer.from(e!.data,'base64');
    if('start' in c){if(c.end<c.start||c.end>b.length)deny('comparison range');candidateEqual=b.subarray(c.start,c.end).equals(expected);comparison={evidence:c.evidence,start:c.start,end:c.end,auto:false};}
    else{const match=c.match??'trimmed';candidateEqual=candidateMatches(b,expected,match);comparison={evidence:c.evidence,match,auto:original.comparison===undefined};}
    if(original.judgment==='verified'&&!candidateEqual)blockers.push('candidate bytes differ');
   }
  }
  // No promotion from equality. A dishonest semantic assertion remains a semantic gap.
  const effectiveJudgment=original.judgment==='rejected'?'rejected':blockers.length?'inconclusive':original.judgment;
  const row:Stored={...ctx,result:randomUUID(),original,effectiveJudgment,evidence,hostChecks:{blockers:[...new Set(blockers)],advisories,candidateEqual,...(comparison?{comparison}:{}),semanticAssessment:'verifier_assertion_not_host_proven'},createdAt:Date.now()};
  active(); // Atomic synchronous compare-and-set: no awaited IO between final check and commit.
  const raced=this.executions.get(key);if(raced){const r=this.records.get(raced)!;if(JSON.stringify(r.original)!==JSON.stringify(original))deny('conflicting report');return {result:r.result,duplicate:true,effectiveJudgment:r.effectiveJudgment};}
  this.records.set(row.result,row);this.executions.set(key,row.result);
  return {result:row.result,duplicate:false,effectiveJudgment};
 }
 async read(run:string,args:Record<string,unknown>,check:(r:Stored)=>Promise<{blocking:string[];warnings:{evidenceIndex:number;reason:string}[];hardBlocking?:string[]}>,active:()=>void){
  const a=resultReadSchema.safeParse(args);if(!a.success)deny('read arguments');const v=a.data!,found=this.records.get(v.result);
  if(!found||found.run!==run||found.challenge!==v.challenge||found.version!==v.version)deny('specified result');const r=found!;
  const invalid=await check(structuredClone(r));active();
  const effectiveJudgment=r.original.judgment==='rejected'?'rejected':(invalid.blocking.length||invalid.hardBlocking?.length)?'inconclusive':r.effectiveJudgment;
  const layer=effectiveJudgment==='inconclusive'?'unable':r.original.mode==='llm'?'llm':'direct';
  const hard=[...(invalid.hardBlocking??[]),...(r.original.judgment==='rejected'?['verifier rejected']:[])];
  const completionAdmission={allowed:hard.length===0,reasons:hard,layer,limitations:[...r.hostChecks.blockers,...(r.hostChecks.advisories??[]),...invalid.blocking]};
  const bytes=Buffer.from(JSON.stringify(r));const offset=Number(v.cursor??'0');if(!Number.isSafeInteger(offset)||offset>bytes.length)deny('cursor');const end=Math.min(offset+32768,bytes.length);
  return {result:r.result,challenge:r.challenge,version:r.version,effectiveJudgment,storedEffectiveJudgment:r.effectiveJudgment,completionAdmission,summary:{mode:r.original.mode,judgment:r.original.judgment,rationale:r.original.rationale.slice(0,1024),sourceFlow:r.original.sourceFlow.slice(0,1024),issues:(r.original.issues??[]).map(s=>s.slice(0,256)).slice(0,8),issueCount:r.original.issues?.length??0},semanticAssessment:r.hostChecks.semanticAssessment,evidenceCount:r.evidence.length,necessaryEvidence:r.evidence.flatMap((e,i)=>e.necessary?[i]:[]),
   currentAvailability:{usable:effectiveJudgment!=='inconclusive'&&invalid.blocking.length===0&&!invalid.hardBlocking?.length,reasons:[...r.hostChecks.blockers,...invalid.blocking,...(invalid.hardBlocking??[])],advisories:r.hostChecks.advisories??[],warnings:invalid.warnings,checkedAt:Date.now(),premises:'see fixed report; assumptions are not host proofs'},
   report:{size:bytes.length,sha256:sha256(bytes),encoding:'base64',data:bytes.subarray(offset,end).toString('base64'),offset,nextCursor:end<bytes.length?String(end):null,done:end===bytes.length,pageBytes:32768}};
 }
}
