// Verification and completion contracts (V17-P7): the D Verifier handoff (third interface), the verification result
// (fourth interface) and trusted completion (fifth interface), the V4 Verifier auto-prepare / verification_target /
// empirical verification.report / oracle-first eligibility chain, oracle-first completion admission without a Verifier
// result (verifier-conditional) and the H7 real plugin HTTP failure boundary. Real files, jobs and publications; SDK
// identity, judges and the local HTTP servers are synthetic test doubles. Every case owns its temporary roots and
// services through its own cleanup registry.
import {describe,expect,it,vi} from 'vitest';
import {mkdir,readFile,readdir,writeFile,symlink,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import { type ControlService, fitVerificationTarget, candidatePreview, VERIFIER_TARGET_MAX_BYTES, type VerificationTarget } from '../../apps/launcher/src/control-service.js';
import {startControlRpc} from '../../apps/launcher/src/control-rpc.js';
import {candidateMatches,reportSchema} from '../../apps/launcher/src/verification-results.js';
import {CompletionRequests,strictUtf8,type CompletionJudge,type SubmissionLimits} from '../../apps/launcher/src/completion-tools.js';
import {loadReleaseProfile} from '../../apps/cli/src/composition/releaseProfile.js';
import {createCandidatePackageFixture,createSolverDeliveryFixture,writeGateEvidence,DELIVERY_SECRET as SECRET} from './helpers/candidate-package-fixture.js';
import { schemaOf } from './helpers/pi-contract-harness.js';
import { createExtensionHarness } from './helpers/pi-extension-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';
import { bindSession } from './helpers/bound-service.js';
import { internalsOf, replaceInternal } from './helpers/control-service-internals.js';
import { buildControlService } from './helpers/control-service-harness.js';

const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- D Verifier handoff, verification result, trusted completion
// Gate evidence is written only when the D gate variable of the original interface is set (see writeGateEvidence).
const verifierEvidence=(name:string,items:Record<string,Buffer|object>)=>writeGateEvidence('D_VERIFIER_EVIDENCE_DIR',name,items);
const resultEvidence=(name:string,items:Record<string,Buffer|object>)=>writeGateEvidence('D_RESULT_EVIDENCE_DIR',name,items);
const completionEvidence=(name:string,items:Record<string,Buffer|object>)=>writeGateEvidence('D_COMPLETION_EVIDENCE_DIR',name,items);

const report=(job:string,judgment='verified')=>({judgment,mode:'recompute',rationale:'Local fixture recomputation under explicit trusted local execution premise',sourceFlow:'Inspect script and fixed input; compare stdout exact bytes to candidate',premises:[{statement:'Trusted stable local execution, no untrusted concurrent writers',status:'assumed'}],issues:[],requirements:{continuousIntegrity:false,declaredDependenciesOnly:false},evidence:[{kind:'job',job,stream:'stdout',necessary:true,context:'Whole local stdout answers fixture; stderr irrelevant'}],comparison:{evidence:0,start:0,end:9}});
async function ready(script="const b=require('node:fs').readFileSync('data/input.bin');process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),b.subarray(0,2)]))",wrongCandidate=false,judge?:any){
 const f=await createCandidatePackageFixture(temp,judge);const a=await f.publish('engineer','work/check.cjs',Buffer.from(script));const wrong=wrongCandidate?await f.publish('engineer','work/wrong.bin',Buffer.from('INCORRECT')):undefined;const p=await f.exec('engineer','package.publish',{...f.args,...(wrong?{candidate:{ref:wrong.ref,start:0,end:9}}:{}),files:[...f.args.files,{kind:'artifact',ref:a.ref,path:'check.cjs',purpose:'script'}]});await f.bind('verifier','verifier','X',p.version);const prep=await f.exec('verifier','package.prepare');const j=await f.exec('verifier','job.run',{preparation:prep.preparation,argv:[process.execPath,'check.cjs'],timeout_ms:5000});
 // 機器過載時 job 可能超過 timeout_ms 被終止而沒有輸出；在這裡就失敗，不要讓後面的位元組範圍比對只報 'comparison range'。
 expect(j.state,'fixture job must finish within its timeout').toBe('exited');
 return {...f,p,prep,j,readResult:async(r:any,version=p.version)=>{
  const chunks:Buffer[]=[];let cursor:string|undefined,page:any;let size:number|undefined,digest:string|undefined;
  do{page=await f.exec('root','verification.read',{challenge:'X',version,result:r.result,...(cursor?{cursor}:{})});expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(262144);expect(page.report.offset).toBe(chunks.reduce((n,b)=>n+b.length,0));if(size!==undefined){expect(page.report.size).toBe(size);expect(page.report.sha256).toBe(digest);}size=page.report.size;digest=page.report.sha256;chunks.push(Buffer.from(page.report.data,'base64'));cursor=page.report.nextCursor??undefined;}while(cursor);
  const bytes=Buffer.concat(chunks);expect(page.report.done).toBe(true);expect(bytes.length).toBe(size);expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);return {...JSON.parse(bytes.toString()),currentAvailability:page.currentAvailability};
 }};
}

// ---- D Verifier handoff (d-verifier-handoff)
describe('D third interface',()=>{
 it('V1/V2 binds a real execution before first read and prepares exact bytes',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);
  await f.bind('verifier','verifier','X',p.version);
  const page=await f.exec('verifier','package.read',{version:p.version,component:'candidate'});
  expect(Buffer.from(page.data,'base64')).toEqual(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]));
  const ready=await f.exec('verifier','package.prepare',{});expect(ready.ready).toBe(true);
  expect(ready.workspaceDirectory).toBe(`work/${ready.directory}`);
  expect(ready.workspaceManifestPath).toBe(`work/${ready.manifestPath}`);
  expect(ready.workspaceCandidatePath).toBe(`work/${ready.candidatePath}`);
  expect(await readFile(join(f.root,'X/work/verifier',ready.directory,'data/input.bin'))).toEqual(Buffer.from([0,255,13,10]));
  expect(await readFile(join(f.root,'X/work/verifier',ready.directory,'solve.cjs'),'utf8')).toBe("process.stdout.write('candidate')");
  const j=await f.exec('verifier','job.run',{preparation:ready.preparation,argv:[process.execPath,'solve.cjs'],timeout_ms:5000});
  expect((f.s.audit.find(a=>a.op==='verification.job.input')!.detail as any).after).toBe('pending');expect(j.exitCode).toBe(0);expect(j.inputAssociation.version).toBe(p.version);expect(j.inputAssociation.continuousIntegrity).toBe('unknown');
  const execution=f.s.executionSnapshot().find(e=>e.role==='verifier')!;
  expect(j).toMatchObject({state:'exited',exitCode:0,signal:null,reapIncomplete:false,excerpts:{
   stdout:{stream:'stdout',offset:0,encoding:'utf8',data:'candidate',capturedLength:9,previewOmitted:false,truncated:false,nextCursor:null},
   stderr:{stream:'stderr',offset:0,encoding:'utf8',data:'',capturedLength:0,previewOmitted:false,truncated:false,nextCursor:null}
  }});
  expect(j.inputAssociation).toEqual({version:p.version,preparation:ready.preparation,execution:execution.ref,argv:[process.execPath,'solve.cjs'],files:ready.files,metadata:ready.metadata,before:'matched',after:'matched',continuousIntegrity:'unknown',undeclaredDependencies:'unknown'});
  const terminalAudit=f.s.audit.find(a=>a.op==='verification.job.terminal')!.detail as any;
  expect(terminalAudit).toEqual({...j.inputAssociation,job:j.job,terminal:{job:j.job,state:'exited',exitCode:0,signal:null,reapIncomplete:false}});
  expect(Buffer.from((await f.exec('verifier','job.read',{job:j.job,stream:'stdout'})).data,'base64').toString()).toBe('candidate');
 });
 it('V1 rejects missing/wrong-role/foreign version and never inherits on resume',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);
  for(const args of [{role:'verifier',challenge:'X'},{role:'engineer',challenge:'X',version:p.version},{role:'verifier',challenge:'Y',version:p.version},{role:'verifier',challenge:'X',version:'foreign'}])await expect(f.exec('root','challenge.assign',args)).rejects.toThrow();
  await f.bind('verifier','verifier','X',p.version);
  await expect(f.exec('verifier','package.read',{version:f.source.ref,component:'candidate'})).rejects.toThrow('verification version');
  for(const tool of ['package.publish','artifact.publish','http.request'])await expect(f.exec('verifier',tool,{})).rejects.toThrow('denied');
  const e=f.s.executionSnapshot().find(e=>e.role==='verifier')!;
  await f.s.handle('root','chat.message',{agent:'coordinator',messageID:'done',parts:[{type:'text',synthetic:true,text:`<task id="verifier" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>`}]});
  await expect(f.exec('verifier','package.prepare')).rejects.toThrow('verification version');
  await expect(f.s.handle('root','tool.before',{tool:'task',callID:'resume-missing',args:{subagent_type:'verifier',task_id:'verifier',background:true}})).rejects.toThrow('verification version');
  await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:p.version});
  await expect(f.s.handle('root','tool.before',{tool:'task',callID:'foreign-task',args:{subagent_type:'verifier',task_id:'not-owned',background:true}})).rejects.toThrow('denied');
  await f.s.handle('root','tool.before',{tool:'task',callID:'resume-explicit',args:{subagent_type:'verifier',task_id:'verifier',background:true}});
  expect(f.s.executionSnapshot().filter(e=>e.role==='verifier')).toHaveLength(2);
  expect((await f.exec('verifier','package.prepare')).version).toBe(p.version);
 });
 it('V1 refuses late native child before admission and keeps the actual child/version',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);
  await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:p.version});
  await f.s.handle('root','tool.before',{tool:'task',callID:'native-v',args:{subagent_type:'verifier',background:true}});
  await f.s.handle('root','tool.after',{tool:'task',callID:'native-v',metadata:{sessionId:'verifier'},output:'running'});
  const client=internalsOf(f.s).options.client;const original=client.session.get;client.session.get=(async({sessionID}:any)=>({data:{id:sessionID,parentID:'root',agent:'verifier'}})) as never;
  await expect(f.s.handle('late','model.call',{agent:'verifier'})).rejects.toThrow('denied');
  client.session.get=original;
  await f.s.handle('verifier','model.call',{agent:'verifier'});
  expect((await f.exec('verifier','package.prepare')).version).toBe(p.version);
 });
 it('V2 handles multiple pages, immutable material/artifact dependencies and new private directories',async()=>{
  const f=await createCandidatePackageFixture(temp);const bytes=Buffer.concat([Buffer.from([0,255,13,10]),Buffer.from('旗é'.repeat(15000))]);
  const a=await f.publish('engineer','work/large.bin',bytes);
  const p=await f.exec('engineer','package.publish',{...f.args,files:[...f.args.files,{kind:'artifact',ref:a.ref,path:'data/large.bin',purpose:'input'}]});
  await f.bind('verifier','verifier','X',p.version);
  let cursor:string|undefined;const chunks:Buffer[]=[];do{const r=await f.exec('verifier','package.read',{version:p.version,component:'file',path:'data/large.bin',...(cursor?{cursor}:{})});chunks.push(Buffer.from(r.data,'base64'));cursor=r.nextCursor??undefined;}while(cursor);
  expect(Buffer.concat(chunks)).toEqual(bytes);expect(chunks.length).toBeGreaterThan(1);await verifierEvidence('multipage',{'original.bin':bytes,'received.bin':Buffer.concat(chunks),'pages.json':{sizes:chunks.map(b=>b.length)}});
  const one=await f.exec('verifier','package.prepare');const two=await f.exec('verifier','package.prepare');expect(one.directory).not.toBe(two.directory);
  expect(await readFile(join(f.root,'X/work/verifier',one.directory,'data/large.bin'))).toEqual(bytes);
  await writeFile(join(f.root,'X/published',a.ref+'.bin'),'corrupt');
  const before=await readdir(join(f.root,'X/work/verifier'));await expect(f.exec('verifier','package.prepare')).rejects.toThrow('denied');
  expect(await readdir(join(f.root,'X/work/verifier'))).toEqual(before);
 });
 it('V3 rejects forged receipts, preparation ownership, modified files and symlink replacement',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const ready=await f.exec('verifier','package.prepare');
  const command={argv:[process.execPath,'solve.cjs'],timeout_ms:5000,preparation:ready.preparation};
  await expect(f.exec('verifier','job.run',{...command,receipt:{version:p.version}})).rejects.toThrow('denied');
  await expect(f.exec('verifier','job.run',{...command,preparation:'forged'})).rejects.toThrow('denied');
  const file=join(f.root,'X/work/verifier',ready.directory,'solve.cjs');await writeFile(file,"process.stdout.write('forged')");await expect(f.exec('verifier','job.run',command)).rejects.toThrow('denied');
  await rm(file);await symlink(join(f.root,'X/work/engineer/solve.cjs'),file);await expect(f.exec('verifier','job.run',command)).rejects.toThrow('denied');
  const e=f.s.executionSnapshot().find(e=>e.role==='verifier')!;await f.s.handle('root','chat.message',{agent:'coordinator',messageID:'done',parts:[{type:'text',synthetic:true,text:`<task id="verifier" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>`}]});
  await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:p.version});await f.s.handle('root','tool.before',{tool:'task',callID:'new-execution',args:{subagent_type:'verifier',task_id:'verifier',background:true}});
  await expect(f.exec('verifier','job.run',command)).rejects.toThrow('preparation');
 });
 it('V3 proves a real mid-job change-and-restore remains unknown despite matching endpoint hashes',async()=>{
  const f=await createCandidatePackageFixture(temp);const script=Buffer.from("const f=require('node:fs');const old=f.readFileSync('data/input.bin');f.writeFileSync('data/input.bin','CHANGED');process.stdout.write(f.readFileSync('data/input.bin'));f.writeFileSync('data/input.bin',old);process.stdout.write(f.readFileSync('../unlisted','utf8'));");
  const a=await f.publish('engineer','work/change.cjs',script);const p=await f.exec('engineer','package.publish',{...f.args,files:[...f.args.files,{kind:'artifact',ref:a.ref,path:'change.cjs',purpose:'script'}]});await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','package.prepare');
  await writeFile(join(f.root,'X/work/verifier',r.directory,'../unlisted'),'UNDECLARED');
  const j=await f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'change.cjs'],timeout_ms:5000});
  expect(j.inputAssociation.before).toBe('matched');expect(j.inputAssociation.after).toBe('matched');expect(j.inputAssociation.continuousIntegrity).toBe('unknown');expect(j.inputAssociation.undeclaredDependencies).toBe('unknown');
  const output=Buffer.from((await f.exec('verifier','job.read',{job:j.job,stream:'stdout'})).data,'base64');expect(output.toString()).toBe('CHANGEDUNDECLARED');
  await verifierEvidence('mid-job-restore',{'script.cjs':script,'stdout.bin':output,'receipt.json':j,'audit.json':f.s.audit,'executions.json':f.s.executionSnapshot(),'restored-input.bin':await readFile(join(f.root,'X/work/verifier',r.directory,'data/input.bin'))});
 });
 it('V3 records permanent job mutation as changed, with raw real output retained',async()=>{
  const f=await createCandidatePackageFixture(temp);const a=await f.publish('engineer','work/change.cjs',Buffer.from("require('node:fs').writeFileSync('data/input.bin','changed');process.stdout.write('done')"));const p=await f.exec('engineer','package.publish',{...f.args,files:[...f.args.files,{kind:'artifact',ref:a.ref,path:'change.cjs',purpose:'script'}]});await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','package.prepare');
  const j=await f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'change.cjs'],timeout_ms:5000});expect(j.inputAssociation.after).toBe('changed_or_unreadable');expect(j.inputAssociation.continuousIntegrity).toBe('unknown');
  await expect(f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'change.cjs']})).rejects.toThrow('denied');
 });
 it('V4 budget denial revokes prepared input and refuses new operations',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','package.prepare');
  internalsOf(f.s).options.budget.maxModelCalls=0;await expect(f.s.handle('verifier','model.call',{agent:'verifier'})).rejects.toThrow('budget');
  await expect(f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'solve.cjs']})).rejects.toThrow('denied');
 });

 it('V3 rejects replacement of prepared candidate/manifest and an input parent directory',async()=>{
  for(const target of ['candidate','manifest','directory']){
   const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','package.prepare');const work=join(f.root,'X/work/verifier');
   if(target==='candidate')await writeFile(join(work,r.candidatePath),'forged');
   if(target==='manifest')await writeFile(join(work,r.manifestPath),'forged');
   if(target==='directory'){await rename(join(work,r.directory,'data'),join(work,r.directory,'moved'));await symlink(join(work,r.directory,'moved'),join(work,r.directory,'data'));}
   await expect(f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'solve.cjs']})).rejects.toThrow('denied');
  }
 });

 it('V1/V3 prevents a pending old-execution job from spawning after explicit rebind',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','package.prepare');
  let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r),hold=new Promise<void>(r=>release=r);
  const packages=internalsOf(f.s).packages,original=packages.checkPrepared.bind(packages);packages.checkPrepared=async(...args:any[])=>{await original(...args as Parameters<typeof original>);entered();await hold;};
  const pending=f.exec('verifier','job.run',{preparation:r.preparation,argv:[process.execPath,'solve.cjs']});const caught=pending.catch(e=>String(e));await ready;
  const e=f.s.executionSnapshot().find(e=>e.role==='verifier')!;await f.s.handle('root','chat.message',{agent:'coordinator',messageID:'done',parts:[{type:'text',synthetic:true,text:`<task id="verifier" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>`}]});
  const q=await f.exec('engineer','package.publish',f.args);await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:q.version});await f.s.handle('root','tool.before',{tool:'task',callID:'new-during-hash',args:{subagent_type:'verifier',task_id:'verifier',background:true}});
  release();expect(await caught).toContain('denied: verification execution');expect(f.s.resourceSnapshot().filter(r=>r.tool==='job.run').every(r=>!r.job)).toBe(true);
 });

});

// ---- D verification result (d-verification-result)
describe('D fourth interface',()=>{
 it('Q1 registers host-bound original report and Coordinator reads exact result with raw bytes',async()=>{
  const f=await ready();const r=await f.exec('verifier','verification.report',report(f.j.job));expect(r.result).toBeTruthy();const read=await f.readResult(r);expect(read.original.judgment).toBe('verified');expect(read.effectiveJudgment).toBe('verified');expect(read.currentAvailability.usable).toBe(true);expect(read.hostChecks.semanticAssessment).toBe('verifier_assertion_not_host_proven');expect(read.evidence[0].association.continuousIntegrity).toBe('unknown');expect(Buffer.from(read.evidence[0].data,'base64')).toEqual(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]));expect(read.execution).toBe(f.s.executionSnapshot().find(e=>e.role==='verifier')!.ref);
  await resultEvidence('valid',{'public-task.txt':Buffer.from('Nonsecret local fixture task: output UTF-8 旗{é} followed by the first two raw bytes of E input.bin. No normalization. This is a deterministic reference fixture, not model semantic acceptance.'),'report.json':read,'audit.json':f.s.audit,'stdout.bin':Buffer.from(read.evidence[0].data,'base64')});
 });
 it('Q1 rejects role, forged identity/receipt/job, foreign evidence and wrong specified version/challenge',async()=>{
  const f=await ready();for(const sid of ['root','engineer','domain-solver'])await expect(f.exec(sid,'verification.report',report(f.j.job))).rejects.toThrow();
  for(const arg of [{...report(f.j.job),version:f.p.version},{...report(f.j.job),receipt:{}},report('forged'),{...report(f.j.job),evidence:[{kind:'artifact',ref:'foreign',necessary:true,context:'foreign'}]}])await expect(f.exec('verifier','verification.report',arg)).rejects.toThrow();
  const other=await f.exec('engineer','job.run',{argv:[process.execPath,'-e',"process.stdout.write('other')"],timeout_ms:5000});await expect(f.exec('verifier','verification.report',report(other.job))).rejects.toThrow();
  const r=await f.exec('verifier','verification.report',report(f.j.job));await expect(f.readResult(r,f.source.ref)).rejects.toThrow();await expect(f.exec('root','verification.read',{challenge:'Y',version:f.p.version,result:r.result})).rejects.toThrow();await expect(f.exec('verifier','verification.read',{challenge:'X',version:f.p.version,result:r.result})).rejects.toThrow();
 });
 it('Q2 preserves rejected and missing-evidence proposals without equality-based promotion',async()=>{
  const f=await ready(undefined,true);const a={...report(f.j.job,'rejected'),comparison:{evidence:0,start:0,end:9},rationale:'Inspected local fixture calculation contradicts candidate'};const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('rejected');expect(v.hostChecks.candidateEqual).toBe(false);
  const g=await ready();const q=await g.exec('verifier','verification.report',{...report(g.j.job),evidence:[],comparison:undefined});const w=await g.readResult(q);expect(w.original.judgment).toBe('verified');expect(w.effectiveJudgment).toBe('inconclusive');expect(w.currentAvailability.usable).toBe(false);
  const h=await ready();const z=await h.exec('verifier','verification.report',report(h.j.job,'inconclusive'));expect((await h.readResult(z)).effectiveJudgment).toBe('inconclusive');await resultEvidence('judgments',{'rejected.json':v,'missing.json':w,'rejected-candidate.bin':Buffer.from((await f.read(f.p.version)).data,'base64'),'rejected-manifest.json':Buffer.from((await f.read(f.p.version,'manifest')).data,'base64'),'recomputed.bin':Buffer.from(v.evidence[0].data,'base64')});
 });
 it('Q2 records echo/wrong-input equal-output/audit-string semantic counterexamples rather than claiming a classifier',async()=>{
  const cases=[['echo',"process.stdout.write(require('node:fs').readFileSync('../candidate.bin'))"],['wrong-input',"const wrong=Buffer.from([0,255,99,99]);process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),wrong.subarray(0,2)]))"],['audit-string',"process.stdout.write('candidate present in irrelevant log')"]];
  for(const [name,script] of cases){const f=await ready(script);let a:any=report(f.j.job,'inconclusive');a.issues=['Semantic sufficiency not established: '+name];if(name==='audit-string'){a.mode='evidence_audit';delete a.comparison;}const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('inconclusive');await resultEvidence(name!,{'script.cjs':Buffer.from(script!),'report.json':v});}
  // Deliberately dishonest semantic assertion passes mechanical checks: this is the boundary, not a semantic PASS.
  const f=await ready("process.stdout.write(require('node:fs').readFileSync('../candidate.bin'))");const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.readResult(r);expect(v.hostChecks.candidateEqual).toBe(true);expect(v.hostChecks.semanticAssessment).toBe('verifier_assertion_not_host_proven');await resultEvidence('dishonest-echo-boundary',{'report.json':v});
 });
 it('Q3 keeps V3 change-restore unknown; continuity is advisory (V4) and differing bytes still block',async()=>{
  const script="const f=require('node:fs');const b=f.readFileSync('data/input.bin');f.writeFileSync('data/input.bin','CHANGED');process.stdout.write(f.readFileSync('data/input.bin'));f.writeFileSync('data/input.bin',b);";
  const f=await ready(script);const a={...report(f.j.job),requirements:{continuousIntegrity:true,declaredDependenciesOnly:true},comparison:{evidence:0,start:0,end:7}};const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.evidence[0].association.after).toBe('matched');expect(v.evidence[0].association.continuousIntegrity).toBe('unknown');expect(v.effectiveJudgment).toBe('inconclusive');expect(v.hostChecks.blockers).toContain('candidate bytes differ');expect(v.hostChecks.blockers).not.toContain('continuous integrity unknown');expect(v.hostChecks.advisories).toEqual(['continuous integrity unknown','undeclared dependencies unknown']);await resultEvidence('mid-job-restore',{'script.cjs':Buffer.from(script),'report.json':v,'stdout.bin':Buffer.from(v.evidence[0].data,'base64')});
 });
 it('Q3 retains known mutation, unknown premises, replay and necessary truncation as blockers',async()=>{
  for(const kind of ['mutation','premise','replay','truncate']){const f=await ready(kind==='mutation'?"require('node:fs').writeFileSync('data/input.bin','CHANGED');process.stdout.write('candidate')":kind==='truncate'?"process.stdout.write('x'.repeat(1048577))":undefined);const a:any=report(f.j.job);if(kind==='premise')a.premises=[{statement:'Required instance state unknown',status:'unknown'}];if(kind==='replay')a.mode='replay';const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('inconclusive');expect(v.hostChecks.blockers.length).toBeGreaterThan(0);await resultEvidence(kind,{'report.json':v});}
 });
 it('Q3 nonessential truncated stderr preserves context, does not auto-deny stdout conclusion',async()=>{
  const f=await ready("process.stderr.write('x'.repeat(1048577));process.stdout.write(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]))");const a=report(f.j.job);a.evidence.push({kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Unrelated padding diagnostic; conclusion uses complete stdout only'});const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.evidence[1].originalComplete).toBe(false);expect(v.effectiveJudgment).toBe('verified');await resultEvidence('irrelevant-truncation',{'report.json':v});
 });
 it('Q3 revision stays separate; relevant input mutation invalidates read while unrelated work does not',async()=>{
  const f=await ready();const r=await f.exec('verifier','verification.report',report(f.j.job));const q=await f.exec('engineer','package.publish',f.args);expect(q.version).not.toBe(f.p.version);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await expect(f.readResult(r,q.version)).rejects.toThrow();await f.exec('verifier','workspace.write',{path:'work/unrelated',content:'edit'});expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'changed');const v=await f.readResult(r);expect(v.original.judgment).toBe('verified');expect(v.currentAvailability.usable).toBe(false);await resultEvidence('invalidation',{'report.json':v});
 });
 it('Q4 exact duplicates retain ref; conflicts refuse without overwrite; stop/budget refuse new registration',async()=>{
  const f=await ready();const a=report(f.j.job);const r=await f.exec('verifier','verification.report',a);expect((await f.exec('verifier','verification.report',a)).result).toBe(r.result);await expect(f.exec('verifier','verification.report',{...a,rationale:'conflict'})).rejects.toThrow();expect((await f.readResult(r)).original.rationale).toBe(a.rationale);
  const g=await ready();await g.exec('root','task.stop',{task_id:'verifier'});await expect(g.exec('verifier','verification.report',report(g.j.job))).rejects.toThrow();
  const h=await ready();internalsOf(h.s).options.budget.maxModelCalls=0;await expect(h.s.handle('verifier','model.call',{agent:'verifier'})).rejects.toThrow();await expect(h.exec('verifier','verification.report',report(h.j.job))).rejects.toThrow();
 });
 it('Q1/Q3 old-execution job and pending report cannot cross explicit version rebind',async()=>{
  const f=await ready();let reached!:()=>void,release!:()=>void;const barrier=new Promise<void>(r=>reached=r),hold=new Promise<void>(r=>release=r);const packages=internalsOf(f.s).packages,read=packages.read.bind(packages);let once=true;
  packages.read=async(...args:any[])=>{const r=await read(...args as Parameters<typeof read>);if(once){once=false;reached();await hold;}return r;};
  const pending=f.exec('verifier','verification.report',report(f.j.job));const caught=pending.catch(e=>String(e));await barrier;
  const e=f.s.executionSnapshot().find(e=>e.role==='verifier')!;await f.s.handle('root','chat.message',{agent:'coordinator',messageID:'done',parts:[{type:'text',synthetic:true,text:`<task id="verifier" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>`}]});
  const q=await f.exec('engineer','package.publish',f.args);await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:q.version});await f.s.handle('root','tool.before',{tool:'task',callID:'rebind-report',args:{subagent_type:'verifier',task_id:'verifier',background:true}});release();expect(await caught).toContain('verification execution');expect(f.s.verificationResultSnapshot()).toHaveLength(0);await expect(f.exec('verifier','verification.report',report(f.j.job))).rejects.toThrow('verification job');await resultEvidence('report-rebind-race',{'audit.json':f.s.audit,'executions.json':f.s.executionSnapshot(),'records.json':f.s.verificationResultSnapshot()});
 });
 it('Q4 parallel identical/conflicting submits have a single synchronous commit and saved report survives stop',async()=>{
  const f=await ready();const a=report(f.j.job);const both=await Promise.all([f.exec('verifier','verification.report',a),f.exec('verifier','verification.report',a)]);expect(both[0].result).toBe(both[1].result);expect(f.s.verificationResultSnapshot()).toHaveLength(1);await f.exec('root','task.stop',{task_id:'verifier'});expect((await f.readResult(both[0])).original.judgment).toBe('verified');await expect(f.exec('verifier','verification.report',a)).rejects.toThrow();
  const g=await ready();const rs=await Promise.allSettled([g.exec('verifier','verification.report',report(g.j.job)),g.exec('verifier','verification.report',{...report(g.j.job),rationale:'conflict'})]);expect(rs.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(g.s.verificationResultSnapshot()).toHaveLength(1);await resultEvidence('parallel-commit',{'records.json':g.s.verificationResultSnapshot(),'audit.json':g.s.audit});
 });
 it('Q1 audit can cite trusted fixed job artifact without Verifier publish authority; damage invalidates current use',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('OBSERVED_SEQUENCE_CANDIDATE')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any={...report(f.j.job),mode:'evidence_audit',rationale:'Scripted public fixture operation audit; semantic sufficiency not model-tested',sourceFlow:'Inspect source operation and ordering under fixture assumptions; no safe replay capability',evidence:[{kind:'artifact',ref:pub.ref,necessary:true,context:'Whole trusted operation output, safety condition asserted by Verifier'}]};delete a.comparison;const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('verified');expect(v.evidence[0].source.sessionID).toBe('domain-solver');await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'corrupt');expect((await f.readResult(r)).currentAvailability.usable).toBe(false);await resultEvidence('audit-artifact',{'report.json':v});
 });

 it('review R1 bounds every read while retaining a report larger than actual native tool output limit',async()=>{
  const f=await ready("process.stderr.write('x'.repeat(1048577));const b=require('node:fs').readFileSync('data/input.bin');process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),b.subarray(0,2)]))");const a=report(f.j.job);a.evidence.push({kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Independent diagnostic padding; necessary result is complete stdout'});const r=await f.exec('verifier','verification.report',a);const raw=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});
  await resultEvidence('review-large-read-raw',{'actual-first-reply.json':raw,'stored-report.json':f.s.verificationResultSnapshot()[0]!});expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(262144);expect(raw.report.size).toBeGreaterThan(1048576);expect(Object.hasOwn(raw,'original')).toBe(false);const full=await f.readResult(r);expect(Buffer.from(full.evidence[1].data,'base64')).toEqual(Buffer.alloc(1048576,120));expect(full.evidence[1].originalComplete).toBe(false);expect(full.currentAvailability.usable).toBe(true);
 });
 it('review R2 independent nonnecessary artifact damage warns without invalidating stable necessary evidence',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('independent ancillary observation')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any=report(f.j.job);a.evidence.push({kind:'artifact',ref:pub.ref,necessary:false,context:'Independent ancillary observation, not used by the candidate computation or package'});const r=await f.exec('verifier','verification.report',a);const before=await f.readResult(r);await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);await resultEvidence('review-independent-artifact',{'before.json':before,'after.json':after,'stored-report.json':f.s.verificationResultSnapshot()[0]!});expect(after.currentAvailability.usable).toBe(true);expect(after.currentAvailability.warnings).toHaveLength(1);
 });
 it('review R2 a different nonnecessary preparation changes without invalidating the necessary preparation',async()=>{
  const f=await ready();const ancillary=await f.exec('verifier','package.prepare');const j=await f.exec('verifier','job.run',{preparation:ancillary.preparation,argv:[process.execPath,'-e',"process.stdout.write('independent diagnostic')"],timeout_ms:5000});const a=report(f.j.job);a.evidence.push({kind:'job',job:j.job,stream:'stdout',necessary:false,context:'Separate diagnostic preparation; no bytes used for candidate comparison'});const r=await f.exec('verifier','verification.report',a);const before=await f.readResult(r);await writeFile(join(f.root,'X/work/verifier',ancillary.directory,'data/input.bin'),'DAMAGED');const after=await f.readResult(r);await resultEvidence('review-independent-preparation',{'before.json':before,'after.json':after,'main-input.bin':await readFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'))});expect(after.currentAvailability.usable).toBe(true);expect(after.currentAvailability.warnings).toHaveLength(1);
 });

 it('review R2 necessary independent artifact damage still blocks; necessary flags are fixed at registration',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('necessary supplemental observation')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any=report(f.j.job);a.evidence.push({kind:'artifact',ref:pub.ref,necessary:true,context:'Supplementary operation observation required by this judgment'});const r=await f.exec('verifier','verification.report',a);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);expect(after.currentAvailability.usable).toBe(false);expect(after.evidence[1].necessary).toBe(true);await resultEvidence('review-necessary-artifact',{'after.json':after});
 });
 it('review R2 shared preparation or fixed-package dependency damage blocks despite an ancillary entry',async()=>{
  for(const kind of ['shared-preparation','package-dependency']){
   const f=await ready();const a:any=report(f.j.job);a.evidence.push(kind==='shared-preparation'?{kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Ancillary stderr sharing the necessary job preparation'}:{kind:'artifact',ref:f.source.ref,necessary:false,context:'Ancillary view of an artifact that is also a fixed package input'});const r=await f.exec('verifier','verification.report',a);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);
   if(kind==='shared-preparation')await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'DAMAGED');else await writeFile(join(f.root,'X/published',f.source.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);expect(after.currentAvailability.usable).toBe(false);await resultEvidence('review-'+kind,{'after.json':after});
  }
 });
 it('review R1 rejects invalid cursors and pages metadata too large for a single native reply',async()=>{
  const f=await ready();const a=report(f.j.job);a.premises=Array.from({length:32},()=>({statement:'前'.repeat(8192),status:'assumed'}));const r=await f.exec('verifier','verification.report',a);const one=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});expect(one.report.size).toBeGreaterThan(262144);expect(Buffer.byteLength(JSON.stringify(one))).toBeLessThan(262144);for(const cursor of ['-1','x','999999999999999'])await expect(f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result,cursor})).rejects.toThrow();const full=await f.readResult(r);expect(full.original.premises).toEqual(a.premises);await resultEvidence('review-large-metadata',{'first-page.json':one,'report.json':full});
 });

});

describe('D minimal review contract',()=>{
 it.each([['llm','verified'],['unable','inconclusive']])('accepts minimal %s review without invented integrity requirements',async(mode,judgment)=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  const a={mode,judgment,rationale:'Review existing theory only; external state remains unknown',sourceFlow:'Existing fixed extraction and explanation'};
  const r=await f.exec('verifier','verification.report',a);const page=await f.exec('root','verification.read',{challenge:'X',version:p.version,result:r.result});expect(page.completionAdmission.allowed).toBe(true);expect(page.effectiveJudgment).toBe(judgment);const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.original.requirements).toBeUndefined();expect(stored.hostChecks.candidateEqual).toBeNull();
 });
 it('parse errors and foreign evidence never become an LLM report',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  for(const a of [{mode:'unable',judgment:'verified',rationale:'invalid',sourceFlow:'existing'}, {mode:'llm',judgment:'verified',rationale:'invalid',sourceFlow:'existing',comparison:{evidence:0,start:0,end:1}}, {mode:'llm',judgment:'verified',rationale:'invalid',sourceFlow:'existing',evidence:[{kind:'artifact',ref:'foreign',necessary:true,context:'unresolved'}]}])await expect(f.exec('verifier','verification.report',a)).rejects.toThrow();expect(f.s.verificationResultSnapshot()).toHaveLength(0);
 });
});

it('tool schema admits minimal LLM/unable reports to the host without adding claims',async()=>{
 const schema=schemaOf('verification.report');
 for(const [mode,judgment] of [['llm','verified'],['unable','inconclusive']]){const a={mode,judgment,rationale:'Existing materials review',sourceFlow:'Fixed explanation'};expect(schema.parse(a)).toEqual(a);}
});

it('LLM citation cannot silently preserve support after a known input mutation even if restored later',async()=>{
 const f=await ready("require('node:fs').writeFileSync('data/input.bin','CHANGED');process.stdout.write('candidate')");
 await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),Buffer.from([0,255,13,10]));
 const r=await f.exec('verifier','verification.report',{mode:'llm',judgment:'verified',rationale:'Review existing execution with recorded limits',sourceFlow:'Already captured job output',evidence:[{kind:'job',job:f.j.job,stream:'stdout',necessary:true,context:'Necessary observed output'}]});
 expect(f.s.verificationResultSnapshot()[0]!.effectiveJudgment).toBe('inconclusive');const page=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});
});

it('LLM removes mandatory job proof but keeps every explicit necessary condition in effective judgment',async()=>{
 const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
 const a={mode:'llm',judgment:'verified',rationale:'Review existing material with unresolved declared conditions',sourceFlow:'Existing theory only',premises:[{statement:'Required instance state',status:'unknown'}],issues:['Necessary inference unresolved'],requirements:{continuousIntegrity:true,declaredDependenciesOnly:true}};
 const r=await f.exec('verifier','verification.report',a);const page=await f.exec('root','verification.read',{challenge:'X',version:p.version,result:r.result});
 expect(page.effectiveJudgment).toBe('inconclusive');expect(page.currentAvailability.usable).toBe(false);expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});
 for(const reason of ['required premise unknown','unresolved verifier issues'])expect(page.currentAvailability.reasons).toContain(reason);
 // V4 §2.3: formal meta-proof requirements are advisory only: listed in limitations, never blockers.
 for(const reason of ['continuous integrity unknown','undeclared dependencies unknown']){expect(page.currentAvailability.reasons).not.toContain(reason);expect(page.currentAvailability.advisories).toContain(reason);expect(page.completionAdmission.limitations).toContain(reason);}
 const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.original.premises).toEqual(a.premises);expect(stored.original.issues).toEqual(a.issues);expect(stored.original.requirements).toEqual(a.requirements);expect(stored.hostChecks.candidateEqual).toBeNull();
});

// ---- D trusted completion (d-trusted-completion)
describe('D fifth interface',()=>{
 it('only verified current fixed bytes reach trusted judge and saved result',async()=>{
  const received:Buffer[]=[];const judge={id:'nonsecret-probe',timeoutMs:1000,submit:async(i:any)=>{received.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,status:'accepted',completed:true};}};
  const f=await ready(undefined,false,judge);const r=await f.exec('verifier','verification.report',report(f.j.job));const args={challenge:'X',version:f.p.version,result:r.result};
  const v=await f.exec('root','completion.request',args);expect(v.state).toBe('confirmed');expect(v.solved).toBe(true);expect(received).toEqual([Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255])]);
  const disk=JSON.parse(await readFile(join(f.root,'state/completion',v.intent+'.json'),'utf8'));expect(disk.solved).toBe(true);
 });
});

const aRequest=(f:any,r:any)=>({challenge:'X',version:f.p.version,result:r.result});
const judgeFor=(received:Buffer[],status='accepted',completed=true)=>({limits:{attempts:{kind:'unlimited' as const}},id:'public-nonsecret-probe',timeoutMs:1000,submit:async(i:any)=>{received.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,status,completed,...(status==='rejected'?{rejection:'wrong_answer'}:{})};}});
describe('D5 admission, outcome and failure boundaries',()=>{
 it('rejects roles, extra authority/candidate, wrong binding and usable rejected before dispatch',async()=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const a=aRequest(f,r);
  for(const sid of ['engineer','verifier','domain-solver'])await expect(f.exec(sid,'completion.request',a)).rejects.toThrow();
  for(const arg of [{...a,candidate:'x'},{...a,authoritative:true},{...a,challenge:'Y'},{...a,version:'missing'},{...a,result:'missing'}])await expect(f.exec('root','completion.request',arg)).rejects.toThrow();
  for(const judgment of ['rejected']){const g=await ready(undefined,false,judgeFor(seen));const q=await g.exec('verifier','verification.report',report(g.j.job,judgment));if(judgment==='rejected')expect((await g.readResult(q)).currentAvailability.usable).toBe(true);await expect(g.exec('root','completion.request',aRequest(g,q))).rejects.toThrow('verifier rejected');}
  expect(seen).toHaveLength(0);
 });
 it('rechecks necessary changes and version race without using another version',async()=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const next=await f.exec('engineer','package.publish',f.args);await expect(f.exec('root','completion.request',{...aRequest(f,r),version:next.version})).rejects.toThrow();await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'changed');const c=await f.exec('root','completion.request',aRequest(f,r));expect(c.solved).toBe(true);const page=await f.exec('root','verification.read',aRequest(f,r));expect(page.effectiveJudgment).toBe('inconclusive');expect(page.completionAdmission.layer).toBe('unable');expect(seen).toHaveLength(1);
 });
 it('maps only correlated explicit accepted whole completion; no judge candidate_only',async()=>{
  for(const [status,completed] of [['accepted',true],['accepted',false],['rejected',false],['duplicate',true],['invalid_state',false]]){const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen,String(status),Boolean(completed)));const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.solved).toBe(status==='accepted'&&completed===true);expect(v.businessOutcome).toBe(status);expect(v.sent).toBe(true);expect(v.rawReply.intent).toBe(v.intent);const again=await f.exec('root','completion.request',aRequest(f,r));if(status==='accepted'||status==='rejected'){expect(again.intent).toBe(v.intent);expect(seen).toHaveLength(1);}else{expect(again.intent).not.toBe(v.intent);expect(again.solved).toBe(false);expect(seen).toHaveLength(2);}}
  const f=await ready();const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.state).toBe('candidate_only');expect(v.sent).toBe(false);expect(v.solved).toBe(false);
 });
 it('dishonest complete echo stays mechanical verified but wrong candidate is rejected by trusted judge',async()=>{
  const seen:Buffer[]=[];const f=await ready("process.stdout.write(require('node:fs').readFileSync('../candidate.bin'))",true,judgeFor(seen,'rejected',false));const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('verified');expect(v.currentAvailability.usable).toBe(true);const c=await f.exec('root','completion.request',aRequest(f,r));expect(c.solved).toBe(false);expect(c.businessOutcome).toBe('rejected');expect(seen).toEqual([Buffer.from('INCORRECT')]);
 });
 it('unknown locks whole challenge across new version/result while normal result reads still work',async()=>{
  let calls=0;const f=await ready(undefined,false,{id:'lost',timeoutMs:1000,submit:async()=>{calls++;throw new Error('transport lost after receive');}});const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.state).toBe('unknown');expect(v.sent).toBe(true);const n=await f.exec('engineer','package.publish',f.args);await expect(f.exec('root','completion.request',{...aRequest(f,r),version:n.version,result:'new-result'})).rejects.toThrow('unknown same challenge');expect((await f.readResult(r)).currentAvailability.usable).toBe(true);expect(calls).toBe(1);
 });
 it('rejects invalid, forged authority and wrong-correlation replies as unknown',async()=>{
  for(const reply of [{status:'accepted',completed:true,authoritative:true},{intent:'other',challenge:'X',status:'accepted',completed:true},{intent:'x',challenge:'Y',status:'accepted',completed:true}]){const f=await ready(undefined,false,{id:'probe',timeoutMs:1000,submit:async()=>reply});const r=await f.exec('verifier','verification.report',report(f.j.job));const c=await f.exec('root','completion.request',aRequest(f,r));expect(c.state).toBe('unknown');expect(c.solved).toBe(false);expect(c.rawReply).toEqual(reply);}
 });
 it('parallel requests send at most once; intent exists on disk before judge receives bytes',async()=>{
  let calls=0,release!:()=>void;const hold=new Promise<void>(r=>release=r);let f:any;const judge={id:'hold',timeoutMs:1000,submit:async(i:any)=>{calls++;const disk=JSON.parse(await readFile(join(f.root,'state/completion',i.intent+'.json'),'utf8'));expect(disk.state).toBe('sent');expect(disk.candidateSha256).toBe(createHash('sha256').update(i.bytes).digest('hex'));await hold;return {intent:i.intent,challenge:i.challenge,status:'accepted',completed:true};}};f=await ready(undefined,false,judge);const r=await f.exec('verifier','verification.report',report(f.j.job));const one=f.exec('root','completion.request',aRequest(f,r));const two=f.exec('root','completion.request',aRequest(f,r));const both=Promise.allSettled([one,two]);setTimeout(()=>release(),50);const results=await both;expect(results.filter(v=>v.status==='fulfilled')).toHaveLength(1);expect(calls).toBe(1);
 });
 it('string oracle adapter strictly preserves LF, NFC/NFD, BOM and rejects invalid UTF-8',()=>{
  for(const s of ['flag\n','é','e\u0301','\uFEFFflag'])expect(Buffer.from(strictUtf8(Buffer.from(s)))).toEqual(Buffer.from(s));expect(strictUtf8(Buffer.from('é'))).not.toBe(strictUtf8(Buffer.from('e\u0301')));expect(()=>strictUtf8(Buffer.from([255]))).toThrow();
 });
 it('exact bytes preserve LF and NFC distinction at the judge and timeout is unknown',async()=>{
  for(const bytes of [Buffer.from('flag\n'),Buffer.from('é'),Buffer.from('e\u0301'),Buffer.from([255])]){const dir=temp.tempDir('d5-bytes-');const c=new CompletionRequests(dir),seen:Buffer[]=[];const r=await c.request('r',{challenge:'X',version:'v',result:'q'},judgeFor(seen),async()=>bytes,()=>{});expect(r.solved).toBe(true);expect(seen).toEqual([bytes]);}
  const c=new CompletionRequests(temp.tempDir('d5-timeout-'));const r=await c.request('r',{challenge:'X',version:'v',result:'q'},{limits:{attempts:{kind:'unlimited'}},id:'timeout',timeoutMs:10,submit:async()=>new Promise(()=>{})},async()=>Buffer.from('x'),()=>{});expect(r.state).toBe('unknown');expect(r.sent).toBe(true);
 });
 it('pre-send storage failure, stop and expired admission make zero judge effects',async()=>{
  const dir=temp.tempDir('d5-storage-'),file=join(dir,'file');await writeFile(file,'x');let calls=0;const judge={id:'probe',timeoutMs:10,submit:async()=>{calls++;return {};}};const c=new CompletionRequests(file);await expect(async()=>c.request('r',{challenge:'X',version:'v',result:'q'},judge,async()=>Buffer.from('x'),()=>{})).rejects.toThrow();
  const f=await ready(undefined,false,judge);const r=await f.exec('verifier','verification.report',report(f.j.job));await f.s.stopAll('test stop');await expect(f.exec('root','completion.request',aRequest(f,r))).rejects.toThrow();expect(calls).toBe(0);
 });
});

it('proof change after intent becomes explicitly unable while fixed candidate can be sent',async()=>{
 const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const c=internalsOf(f.s).completions as unknown as {save(row:any):Promise<void>},save=c.save.bind(c);let once=true;
 c.save=async(row:any)=>{await save(row);if(once&&row.state==='intent'){once=false;await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'changed during intent save');}};
 const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.state).toBe('confirmed');expect(v.solved).toBe(true);expect(seen).toHaveLength(1);const page=await f.exec('root','verification.read',aRequest(f,r));expect(page.effectiveJudgment).toBe('inconclusive');expect(page.completionAdmission.layer).toBe('unable');
});

it('post-judge result persistence failure never returns solved and locks new versions',async()=>{
 const dir=temp.tempDir('d5-after-save-');const c=new CompletionRequests(dir),seen:Buffer[]=[];const save=(c as any).save.bind(c);
 (c as any).save=async(row:any)=>{if(row.state==='confirmed')throw new Error('injected final result persistence failure');await save(row);};
 const input={challenge:'X',version:'v',result:'r'};await expect(c.request('run',input,judgeFor(seen),async()=>Buffer.from('public-candidate'),()=>{})).rejects.toThrow('persistence failure');
 const memory=c.snapshot()[0]!;expect(memory.state).toBe('unknown');expect(memory.sent).toBe(true);expect(memory.solved).toBe(false);expect((memory.rawReply as any).status).toBe('accepted');
 const disk=JSON.parse(await readFile(join(dir,memory.intent+'.json'),'utf8'));expect(disk.state).toBe('sent');expect(disk.sent).toBe(false);expect(disk.solved).toBe(false);
 expect(()=>c.request('run',{...input,version:'new-version',result:'new-result'},judgeFor(seen),async()=>Buffer.from('new'),()=>{})).toThrow('unknown same challenge');expect(seen).toHaveLength(1);
 await completionEvidence('post-judge-persistence-failure',{'memory.json':memory,'disk.json':disk,'judge-received.bin':seen[0]!});
});

const reviewOnly=(mode='unable',judgment='inconclusive')=>({mode,judgment,rationale:'Existing theory cannot establish the instance state; stop without collecting new evidence',sourceFlow:'Review the fixed extraction and existing explanation only',premises:[{statement:'Instance state unknown',status:'unknown'}],issues:['Existing materials insufficient'],requirements:{continuousIntegrity:true,declaredDependenciesOnly:true},evidence:[]});
describe('D three-level controlled attempts',()=>{
 it.each([{mode:'llm',judgment:'verified',gaps:false},{mode:'llm',judgment:'verified',gaps:true},{mode:'unable',judgment:'inconclusive',gaps:true}])('sends $mode review without job (gaps=$gaps) and preserves the report after solved',async({mode,judgment,gaps})=>{
  const seen:Buffer[]=[];const f=await createCandidatePackageFixture(temp,judgeFor(seen));const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  const original=gaps?reviewOnly(mode,judgment):{mode,judgment,rationale:'Existing theory independently supports this fixed extraction',sourceFlow:'Review existing explanation only',evidence:[]},r=await f.exec('verifier','verification.report',original);const a={challenge:'X',version:p.version,result:r.result};
  const page=await f.exec('root','verification.read',a);expect(page.effectiveJudgment).toBe(gaps?'inconclusive':judgment);expect(page.currentAvailability.usable).toBe(!gaps);expect(page.completionAdmission).toMatchObject({allowed:true,layer:gaps?'unable':mode});expect(page.summary.rationale).toBe(original.rationale);
  const c=await f.exec('root','completion.request',a);expect(c.solved).toBe(true);expect(seen).toEqual([Buffer.from([230,151,151,123,195,169,125,0,255])]);
  const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.original).toEqual(original);expect(stored.hostChecks.candidateEqual).toBeNull();expect(stored.effectiveJudgment).toBe(gaps?'inconclusive':judgment);
 });
 it.each(['script','candidate-source','manifest'])('separates proof damage from %s integrity at read and dispatch',async(kind)=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));
  const ref=kind==='script'?f.script.ref:kind==='candidate-source'?f.source.ref:f.p.version;
  await writeFile(join(f.root,'X/published',ref+'.bin'),'corrupt');
  if(kind==='script'){expect(Buffer.from((await f.read(f.p.version)).data,'base64')).toEqual(Buffer.from([230,151,151,123,195,169,125,0,255]));const page=await f.exec('root','verification.read',aRequest(f,r));expect(page.effectiveJudgment).toBe('inconclusive');expect(page.currentAvailability.usable).toBe(false);expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});expect((await f.exec('root','completion.request',aRequest(f,r))).solved).toBe(true);}
  else{await expect(f.read(f.p.version)).rejects.toThrow();await expect(f.exec('root','completion.request',aRequest(f,r))).rejects.toThrow();}
  expect(seen).toHaveLength(kind==='script'?1:0);
 });
 it.each(['candidate-source','manifest'])('rechecks %s after awaited intent save and never sends changed candidate',async(kind)=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const c=internalsOf(f.s).completions as unknown as {save(row:any):Promise<void>},save=c.save.bind(c);let once=true;
  c.save=async(row:any)=>{await save(row);if(once&&row.state==='intent'){once=false;await writeFile(join(f.root,'X/published',(kind==='manifest'?f.p.version:f.source.ref)+'.bin'),'changed during await');}};
  const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.state).toBe('not_sent');expect(v.sent).toBe(false);expect(seen).toHaveLength(0);
 });
 it('still refuses original rejected with unknown premises instead of falling through third layer',async()=>{
  const seen:Buffer[]=[];const f=await createCandidatePackageFixture(temp,judgeFor(seen));const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','verification.report',reviewOnly('llm','rejected'));const a={challenge:'X',version:p.version,result:r.result};const page=await f.exec('root','verification.read',a);expect(page.effectiveJudgment).toBe('rejected');expect(page.completionAdmission.allowed).toBe(false);await expect(f.exec('root','completion.request',a)).rejects.toThrow('verifier rejected');expect(seen).toHaveLength(0);
 });
 it('restores wrong-answer fingerprints across versions without merging challenge or judge scopes',async()=>{
  const dir=temp.tempDir('d5-recover-'),seen:Buffer[]=[];const judge=judgeFor(seen,'rejected',false),a={challenge:'X',version:'v1',result:'r1'};
  const first=await new CompletionRequests(dir).request('run',a,judge,async()=>Buffer.from('bad\n'),()=>{});expect(first.businessOutcome).toBe('rejected');
  const c=new CompletionRequests(dir);const again=await c.request('run',{...a,version:'v2',result:'r2'},judge,async()=>Buffer.from('bad\n'),()=>{});expect(again.intent).toBe(first.intent);expect(seen).toHaveLength(1);
  await c.request('run',{...a,version:'v3',result:'r3'},judge,async()=>Buffer.from('bad'),()=>{});
  await c.request('run',{...a,challenge:'Y'},judge,async()=>Buffer.from('bad\n'),()=>{});
  await c.request('run',a,{...judge,id:'another-scope',scope:'another-scope'},async()=>Buffer.from('bad\n'),()=>{});expect(seen).toHaveLength(4);
 });
 it.each(['timeout','mismatch','intent','sent','corrupt'])('restores %s conservatively and blocks a different candidate',async(kind)=>{
  const dir=temp.tempDir('d5-unresolved-');const seen:Buffer[]=[];let c=new CompletionRequests(dir);const a={challenge:'X',version:'v',result:'q'};
  const judge={...judgeFor(seen),timeoutMs:5,submit:async(i:any)=>{seen.push(i.bytes);return kind==='timeout'?new Promise(()=>{}):{intent:'unrelated',challenge:i.challenge,status:'accepted',completed:true};}};
  if(kind==='corrupt')await writeFile(join(dir,'broken.json'),'{');
  else{const r=await c.request('run',a,judge,async()=>Buffer.from('a'),()=>{});expect(r.state).toBe('unknown');if(kind==='intent'||kind==='sent'){r.state=kind;r.sent=false;await writeFile(join(dir,r.intent+'.json'),JSON.stringify(r));}}
  c=new CompletionRequests(dir);await expect(async()=>c.request('run',{...a,version:'next'},judge,async()=>Buffer.from('b'),()=>{})).rejects.toThrow();expect(seen).toHaveLength(kind==='corrupt'?0:1);
 });
 it.each(['invalid_state','closed','unclassified','non_answer'])('does not blacklist %s as wrong_answer',async(kind)=>{
  const dir=temp.tempDir('d5-non-answer-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'};
  const judge={...judgeFor(seen),submit:async(i:any)=>{seen.push(i.bytes);return {intent:i.intent,challenge:i.challenge,status:['invalid_state','closed'].includes(kind)?kind:'rejected',completed:false,...(kind==='non_answer'?{rejection:'non_answer'}:{})};}};
  await new CompletionRequests(dir).request('run',a,judge,async()=>Buffer.from('same'),()=>{});
  await new CompletionRequests(dir).request('run',{...a,version:'v2',result:'q2'},judge,async()=>Buffer.from('same'),()=>{});expect(seen).toHaveLength(2);
 });
 it('persists last opportunity across rebuild and rejects concurrent reuse of it',async()=>{
  const dir=temp.tempDir('d5-limits-'),seen:Buffer[]=[];const c=new CompletionRequests(dir),a={challenge:'X',version:'v',result:'q'},judge={...judgeFor(seen,'rejected',false),limits:{attempts:{kind:'limited' as const,max:1}}};
  const both=await Promise.allSettled([c.request('run',a,judge,async()=>Buffer.from('a'),()=>{}),c.request('run',{...a,result:'q2'},judge,async()=>Buffer.from('b'),()=>{})]);expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(seen).toHaveLength(1);
  await expect(new CompletionRequests(dir).request('run',{...a,version:'new'},judge,async()=>Buffer.from('c'),()=>{})).rejects.toThrow('attempt limit');expect(seen).toHaveLength(1);
 });
 it.each(['unknown','cooldown','closed'])('blocks host %s limits and exposes them through existing tools',async(kind)=>{
  const seen:Buffer[]=[];const limits=kind==='unknown'?{attempts:{kind:'unknown'}}:kind==='cooldown'?{attempts:{kind:'unlimited'},notBefore:Date.now()+60000}:{attempts:{kind:'unlimited'},blockedReason:'challenge closed'};
  const f=await ready(undefined,false,{...judgeFor(seen),limits});const r=await f.exec('verifier','verification.report',report(f.j.job));await expect(f.exec('root','completion.request',aRequest(f,r))).rejects.toThrow();expect(seen).toHaveLength(0);
  const progress=await f.exec('root','progress.read');expect(progress.completion.challenges.find((c:any)=>c.challenge==='X').allowed).toBe(false);
 });
 it('checks exhausted model budget even without another model.call',async()=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));internalsOf(f.s).options.budget.maxModelCalls=0;await expect(f.exec('root','completion.request',aRequest(f,r))).rejects.toThrow();expect(seen).toHaveLength(0);
 });
});

describe('D final admission and restoration edges',()=>{
 it('rechecks candidate source after the final awaited evidence diagnostic',async()=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const service=f.s,check=internalsOf(service).checkVerification.bind(service);let checks=0;
  replaceInternal(service,'checkVerification',async(...args:any[])=>{const result=await check(...args as Parameters<typeof check>);if(++checks===4)await writeFile(join(f.root,'X/published',f.source.ref+'.bin'),'changed after last evidence check');return result;});
  const c=await f.exec('root','completion.request',aRequest(f,r));expect(c.state).toBe('not_sent');expect(seen).toHaveLength(0);
 });
 it.each(['budget','tokens','deadline','rules','stop'])('rechecks %s after persisted intent and releases a provably unsent reservation',async(kind)=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const service=internalsOf(f.s),c=service.completions as unknown as {save(row:any):Promise<void>},save=c.save.bind(c);let once=true;
  c.save=async(row:any)=>{await save(row);if(once&&row.state==='intent'){once=false;if(kind==='budget')service.options.budget.maxModelCalls=0;if(kind==='tokens')service.options.budget.maxObservableTokens=0;if(kind==='deadline')service.options.expiresAt=0;if(kind==='rules')service.options.completionJudges!.X!.limits={attempts:{kind:'unknown'}};if(kind==='stop')await f.s.stopAll('stop during intent');}};
  const v=await f.exec('root','completion.request',aRequest(f,r));expect(v.state).toBe('not_sent');expect(v.attemptReserved).toBe(false);expect(seen).toHaveLength(0);
 });
 it('accepted partial bytes deduplicate after reconstruction across version/result',async()=>{
  const dir=temp.tempDir('d5-accepted-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'},judge=judgeFor(seen,'accepted',false);
  const first=await new CompletionRequests(dir).request('run',a,judge,async()=>Buffer.from('partial'),()=>{});expect(first.solved).toBe(false);
  const next=await new CompletionRequests(dir).request('run',{...a,version:'v2',result:'q2'},judge,async()=>Buffer.from('partial'),()=>{});expect(next.intent).toBe(first.intent);expect(seen).toHaveLength(1);
 });
 it('unknown keeps the last reserved chance after reconstruction',async()=>{
  const dir=temp.tempDir('d5-unknown-limit-'),c=new CompletionRequests(dir),a={challenge:'X',version:'v',result:'q'};
  const judge={...judgeFor([]),limits:{attempts:{kind:'limited' as const,max:1}},timeoutMs:5,submit:async()=>new Promise(()=>{})};
  const r=await c.request('run',a,judge,async()=>Buffer.from('a'),()=>{});expect(r.state).toBe('unknown');const status=new CompletionRequests(dir).status('run','X',judge);expect(status.remaining).toBe(0);expect(status.reasons).toContain('unknown same challenge; no resend');
 });
 it.each(['missing','used-before','cooldown-after','penalty'])('honors %s host rules without resetting counters',async(kind)=>{
  const dir=temp.tempDir('d5-trusted-rules-'),seen:Buffer[]=[];const c=new CompletionRequests(dir),a={challenge:'X',version:'v',result:'q'};
  const limits=kind==='missing'?undefined:kind==='used-before'?{attempts:{kind:'limited' as const,max:2,usedBeforeRun:2}}:kind==='penalty'?{attempts:{kind:'unlimited' as const},blockedReason:'penalty policy forbids attempt'}:{attempts:{kind:'unlimited' as const},cooldownMs:60000};
  const judge={...judgeFor(seen,'rejected',false),limits};
  if(kind==='cooldown-after')await c.request('run',a,judge,async()=>Buffer.from('a'),()=>{});
  await expect(new CompletionRequests(dir).request('run',{...a,version:'v2'},judge,async()=>Buffer.from('b'),()=>{})).rejects.toThrow();expect(seen).toHaveLength(kind==='cooldown-after'?1:0);
 });
 it('no judge still records third layer candidate_only without clearing its issues',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const r=await f.exec('verifier','verification.report',reviewOnly());const c=await f.exec('root','completion.request',{challenge:'X',version:p.version,result:r.result});expect(c.state).toBe('candidate_only');expect(c.solved).toBe(false);expect(f.s.verificationResultSnapshot()[0]!.original.issues).toEqual(['Existing materials insufficient']);
 });
});

it('an invalidated execution cannot retain usable verified status or submit',async()=>{
 const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));const r=await f.exec('verifier','verification.report',report(f.j.job));const execution=f.s.verificationResultSnapshot()[0]!.execution;internalsOf(f.s).executions.get(execution)!.version='forged';
 const page=await f.exec('root','verification.read',aRequest(f,r));expect(page.currentAvailability.usable).toBe(false);expect(page.effectiveJudgment).toBe('inconclusive');expect(page.completionAdmission.allowed).toBe(false);await expect(f.exec('root','completion.request',aRequest(f,r))).rejects.toThrow('execution mismatch');expect(seen).toHaveLength(0);
});

// Independent review regressions: history ownership, pre-bind proof loss, and recoverable non-answer replies.
describe('D independent review fixes',()=>{
 it.each(['wrong_answer','accepted','quota','cooldown','unknown'])('preserves %s across run changes within the trusted challenge/judge scope',async(kind)=>{
  const dir=temp.tempDir('d5-review-scope-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'};
  const judge={...judgeFor(seen),scope:'contest-instance/task-X',limits:kind==='quota'?{attempts:{kind:'limited' as const,max:1}}:{attempts:{kind:'unlimited' as const},...(kind==='cooldown'?{cooldownMs:60000}:{})},submit:async(i:any)=>{seen.push(Buffer.from(i.bytes));return {intent:kind==='unknown'?'unrelated':i.intent,challenge:i.challenge,status:kind==='accepted'?'accepted':kind==='wrong_answer'?'rejected':'invalid_state',completed:false,...(kind==='wrong_answer'?{rejection:'wrong_answer'}:{})};}};
  const first=await new CompletionRequests(dir).request('run-one',a,judge,async()=>Buffer.from('candidate\n'),()=>{});
  const restored=new CompletionRequests(dir),next={...a,version:'v2',result:'q2'},same=kind==='wrong_answer'||kind==='accepted';
  if(same){const r=await restored.request('run-two',next,judge,async()=>Buffer.from('candidate\n'),()=>{});expect(r.intent).toBe(first.intent);}
  else{const reason=kind==='quota'?'attempt limit':kind==='cooldown'?'cooldown':'unknown same challenge';await expect(async()=>restored.request('run-two',next,judge,async()=>Buffer.from('other'),()=>{})).rejects.toThrow(reason);}
  expect(seen).toHaveLength(1);
 });
 it('uses explicit host scope across adapter ids and isolates other challenges and judge scopes',async()=>{
  const dir=temp.tempDir('d5-review-identity-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'},judge={...judgeFor(seen,'rejected',false),scope:'contest-instance/task-X'};
  const first=await new CompletionRequests(dir).request('one',a,judge,async()=>Buffer.from('bad'),()=>{});
  const restored=new CompletionRequests(dir);const again=await restored.request('two',{...a,version:'v2'},{...judge,id:'adapter-new-id'},async()=>Buffer.from('bad'),()=>{});expect(again.intent).toBe(first.intent);expect(seen).toHaveLength(1);
  await restored.request('two',{...a,challenge:'Y'},judge,async()=>Buffer.from('bad'),()=>{});
  await restored.request('two',a,{...judge,scope:'different-contest-instance/task-X'},async()=>Buffer.from('bad'),()=>{});expect(seen).toHaveLength(3);
 });
 it('keeps outside-directory consumption baseline without double-counting restored local attempts',async()=>{
  const dir=temp.tempDir('d5-review-baseline-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'};
  const judge={...judgeFor(seen,'rejected',false),scope:'stable-task',limits:{attempts:{kind:'limited' as const,max:3,usedBeforeRun:1}}};
  await new CompletionRequests(dir).request('one',a,judge,async()=>Buffer.from('a'),()=>{});
  const restored=new CompletionRequests(dir);expect(restored.status('two','X',judge).remaining).toBe(1);
  await restored.request('two',a,judge,async()=>Buffer.from('b'),()=>{});expect(new CompletionRequests(dir).status('three','X',judge).remaining).toBe(0);expect(seen).toHaveLength(2);
 });
 it('allows third-layer binding after proof loss but keeps prepare strict',async()=>{
  const seen:Buffer[]=[];const f=await createCandidatePackageFixture(temp,judgeFor(seen));const p=await f.exec('engineer','package.publish',f.args);
  await writeFile(join(f.root,'X/published',f.script.ref+'.bin'),'corrupted before assignment');
  await f.bind('verifier','verifier','X',p.version);await expect(f.exec('verifier','package.prepare')).rejects.toThrow();
  const r=await f.exec('verifier','verification.report',reviewOnly()),a={challenge:'X',version:p.version,result:r.result};const page=await f.exec('root','verification.read',a);
  expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});expect(page.currentAvailability.reasons).toContain('fixed package or dependency unavailable');
  expect((await f.exec('root','completion.request',a)).solved).toBe(true);expect(seen).toEqual([Buffer.from([230,151,151,123,195,169,125,0,255])]);
 });
 it.each(['candidate-source','manifest'])('still refuses binding a corrupt %s before any Verifier task or send',async(kind)=>{
  const seen:Buffer[]=[];const f=await createCandidatePackageFixture(temp,judgeFor(seen));const p=await f.exec('engineer','package.publish',f.args);
  await writeFile(join(f.root,'X/published',(kind==='manifest'?p.version:f.source.ref)+'.bin'),'corrupt');
  await expect(f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:p.version})).rejects.toThrow();expect(f.s.executionSnapshot().filter(e=>e.role==='verifier')).toHaveLength(0);expect(seen).toHaveLength(0);
 });
 it.each(['invalid_state','closed','non_answer'])('re-admits the same report after %s when trusted conditions recover',async(kind)=>{
  let calls=0;const seen:Buffer[]=[];const f=await ready(undefined,false,{...judgeFor(seen),limits:{attempts:{kind:'limited',max:2}},submit:async(i:any)=>{seen.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,status:calls++?'accepted':kind==='non_answer'?'rejected':kind,completed:calls===2,...(calls===1&&kind==='non_answer'?{rejection:'non_answer'}:{})};}});
  const r=await f.exec('verifier','verification.report',report(f.j.job)),a=aRequest(f,r);const first=await f.exec('root','completion.request',a);expect(first.solved).toBe(false);
  const judge=internalsOf(f.s).options.completionJudges!.X!;judge.limits!.blockedReason='temporarily unavailable';await expect(f.exec('root','completion.request',a)).rejects.toThrow('temporarily unavailable');expect(seen).toHaveLength(1);
  delete judge.limits!.blockedReason;const second=await f.exec('root','completion.request',a);expect(second.intent).not.toBe(first.intent);expect(second.solved).toBe(true);expect(seen).toHaveLength(2);expect(seen[1]).toEqual(seen[0]);
  expect(f.s.verificationResultSnapshot()).toHaveLength(1);expect(f.s.completionSnapshot()).toHaveLength(2);
 });
});

it('refuses ambiguous adapter-id changes without stable scope and requires host clarification',async()=>{
 const dir=temp.tempDir('d5-review-ambiguous-scope-'),seen:Buffer[]=[];const a={challenge:'X',version:'v',result:'q'},judge=judgeFor(seen,'rejected',false);
 const first=await new CompletionRequests(dir).request('one',a,judge,async()=>Buffer.from('bad'),()=>{});
 const restored=new CompletionRequests(dir),relabeled={...judge,id:'new-adapter-label'};
 expect(restored.status('two','X',relabeled).allowed).toBe(false);
 await expect(async()=>restored.request('two',a,relabeled,async()=>Buffer.from('bad'),()=>{})).rejects.toThrow('explicit stable judge scope required');expect(seen).toHaveLength(1);
 const clarified=await restored.request('two',a,{...relabeled,scope:judge.id},async()=>Buffer.from('bad'),()=>{});expect(clarified.intent).toBe(first.intent);expect(seen).toHaveLength(1);
 await restored.request('two',a,{...relabeled,scope:'confirmed-different-task-instance'},async()=>Buffer.from('bad'),()=>{});expect(seen).toHaveLength(2);
});

// ---------------------------------------------------------------- V4 Verifier auto-prepare, verification.report and oracle-first (v4-delivery-and-verification)

// §2.2 verifier auto-prepare and verification_target.
async function verifierReady(script:string,candidate:Buffer|string='flag{synthetic-v4}',extra:Record<string,unknown>={}){
 const f=await createSolverDeliveryFixture(temp);
 const c=await f.publish('work/answer.txt',Buffer.concat([Buffer.from(candidate),Buffer.from('\n')]));
 const sc=await f.publish('work/check.cjs',script);
 const p=await f.pkg({candidate:{ref:c.ref},files:[{kind:'artifact',ref:sc.ref,path:'check.cjs',purpose:'script'},{kind:'material',name:'input.bin',path:'data/input.bin',purpose:'input'}],
  argv:['node','check.cjs'],extraction:`decode with key ${SECRET} then print`,premises:[`assumes ${SECRET} is static`],...extra});
 await f.bind('verifier','verifier',p.version);
 return {...f,p};
}
const ECHO="process.stdout.write(require('node:fs').readFileSync('../candidate.bin'));process.stdout.write('\\n')";
describe('V4 verifier auto-prepare and verification_target',()=>{
 it('prepares once, projects a bounded redacted target, then reports unchanged for the same version',async()=>{
  const f=await verifierReady(ECHO);
  const first=await f.prepare('verifier',{placement:'chat.message',messageID:'v1'});
  const body=f.projection(first);const t=body.verification_target as VerificationTarget;
  expect(body.mode).toBe('full');expect(t.package_version).toBe(f.p.version);
  expect(t.preparation.inputs_dir).toMatch(/^work\/verify-[0-9a-f-]+\/inputs$/);expect(t.preparation.candidate_path).toMatch(/^work\/verify-.*\/candidate\.bin$/);
  expect(t.candidate).toMatchObject({size:18,encoding:'utf8'});expect(t.candidate.sha256).toBe(createHash('sha256').update('flag{synthetic-v4}').digest('hex'));
  expect(t.extraction).toContain('<redacted>');expect(t.premises[0]).toContain('<redacted>');expect(t.proposed_argv).toEqual(['node','check.cjs']);
  expect(t.files.map(x=>[x.path,x.purpose])).toEqual([['check.cjs','script'],['data/input.bin','input']]);
  expect(first.text).not.toContain(SECRET);expect(first.text).not.toContain(f.root);
  expect(Buffer.byteLength(JSON.stringify(t))).toBeLessThanOrEqual(VERIFIER_TARGET_MAX_BYTES);
  const auto=f.s.audit.filter(a=>a.op==='package.prepared'&&a.allow);expect(auto).toHaveLength(1);expect((auto[0]!.detail as any).auto).toBe(true);expect((auto[0]!.detail as any).preparation).toBe(t.preparation.handle);
  expect(await f.prepare('verifier',{placement:'chat.message',messageID:'v2',visibleVersion:first.version})).toEqual({version:first.version,unchanged:true});
  expect(f.s.audit.filter(a=>a.op==='package.prepared')).toHaveLength(1);
  // The handle works directly with job.run and a reproduce report without a comparison auto-compares the single own job.
  const j=await f.exec('verifier','job.run',{preparation:t.preparation.handle,argv:[process.execPath,'check.cjs'],timeout_ms:5000});expect(j.exitCode).toBe(0);
  const r=await f.exec('verifier','verification.report',{judgment:'verified',mode:'reproduce',rationale:'Reran the packaged check once',sourceFlow:'check.cjs prints the fixed candidate',evidence:[{kind:'job',job:j.job,stream:'stdout',necessary:true,context:'Whole stdout'}]});
  expect(r.effectiveJudgment).toBe('verified');
  const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.hostChecks.candidateEqual).toBe(true);expect(stored.hostChecks.comparison).toEqual({evidence:0,match:'trimmed',auto:true});
 });
 it('records a whitelist context.presented summary without the candidate preview',async()=>{
  const f=await verifierReady(ECHO);
  const first=await f.prepare('verifier',{placement:'chat.message',messageID:'u1'});
  await f.s.handle('verifier','model.call',{agent:'verifier',provider:'stub',model:'stub',messageID:'u1',contextDeliveries:[{version:first.version,placement:'chat.message',messageID:'u1'}]});
  const presented=f.s.audit.filter(a=>a.op==='context.presented'&&a.allow);expect(presented).toHaveLength(1);
  const d=presented[0]!.detail as any;
  expect(d.verifier_target).toEqual({package_version:f.p.version,preparation:f.projection(first).verification_target.preparation.handle,file_count:2,candidate_size:18});
  expect(JSON.stringify(d)).not.toContain('flag{synthetic-v4}');expect(d).not.toHaveProperty('verification_target');
 });
 it('compaction reuses a checked preparation, re-prepares a tampered one, and a manual prepare stays separate',async()=>{
  const f=await verifierReady(ECHO);
  const first=f.projection(await f.prepare('verifier',{placement:'chat.message',messageID:'v1'})).verification_target as VerificationTarget;
  const again=f.projection(await f.prepare('verifier',{placement:'compacting'})).verification_target as VerificationTarget;
  expect(again.preparation.handle).toBe(first.preparation.handle);expect(f.s.audit.filter(a=>a.op==='package.prepared')).toHaveLength(1);
  expect(f.s.audit.filter(a=>a.op==='context.presented'&&(a.detail as any).delivery==='compaction_context')).toHaveLength(1);
  // Manual package.prepare: a new isolated directory and record; the auto record is untouched.
  const manual=await f.exec('verifier','package.prepare');expect(manual.preparation).not.toBe(first.preparation.handle);
  expect(f.projection(await f.prepare('verifier',{placement:'compacting'})).verification_target.preparation.handle).toBe(first.preparation.handle);
  // Tampering with the auto-prepared inputs forces a fresh preparation on the next compaction.
  await writeFile(join(f.root,'X/work/verifier',first.preparation.inputs_dir.slice('work/'.length),'check.cjs'),'tampered');
  const rebuilt=f.projection(await f.prepare('verifier',{placement:'compacting'})).verification_target as VerificationTarget;
  expect(rebuilt.preparation.handle).not.toBe(first.preparation.handle);expect(rebuilt.preparation.handle).not.toBe(manual.preparation);
  expect(f.s.audit.filter(a=>a.op==='package.prepared'&&(a.detail as any).auto)).toHaveLength(2);
 });
 it('evicts a failed auto-prepare (fail closed, no poisoned cache) and succeeds on retry',async()=>{
  const f=await verifierReady(ECHO);
  const spy=vi.spyOn(internalsOf(f.s).packages,'prepare').mockRejectedValueOnce(new Error('synthetic prepare failure'));
  await expect(f.prepare('verifier',{placement:'chat.message',messageID:'v1'})).rejects.toThrow();
  await expect(f.s.handle('verifier','model.call',{agent:'verifier',provider:'stub',model:'stub',messageID:'v1'})).rejects.toThrow('context projection unavailable');
  const ok=await f.prepare('verifier',{placement:'chat.message',messageID:'v2'});expect(f.projection(ok).verification_target.package_version).toBe(f.p.version);
  expect(spy).toHaveBeenCalledTimes(2);
 });
 it('gives a binary candidate no text preview',async()=>{
  const f=await verifierReady(ECHO,Buffer.from([0x41,0,0x42]));
  const t=f.projection(await f.prepare('verifier',{placement:'chat.message',messageID:'v1'})).verification_target;
  expect(t.candidate).toMatchObject({encoding:'binary',preview:null,size:3});
 });
 it('returns no projection for a verifier without a version-bound running execution',async()=>{
  const f=await createSolverDeliveryFixture(temp);bindSession(f.s,'bare','verifier','X');
  expect(await f.prepare('bare',{placement:'chat.message',messageID:'b1'})).toEqual({});
 });
});

describe('V4 verification_target bounds',()=>{
 const base=():VerificationTarget=>({package_version:'v'.repeat(36),preparation:{handle:'h'.repeat(36),inputs_dir:'work/verify-x/inputs',manifest_path:'work/verify-x/manifest.json',candidate_path:'work/verify-x/candidate.bin'},
  candidate:{size:600,sha256:'0'.repeat(64),encoding:'utf8',preview:'p'.repeat(512),preview_truncated:true},extraction:'e'.repeat(2000),premises:Array.from({length:32},(_,i)=>`premise ${i} `.padEnd(600,'x')),
  proposed_argv:Array.from({length:32},(_,i)=>`arg${i}`.padEnd(8000,'a')),files:Array.from({length:32},(_,i)=>({path:`dir/f${i}`.padEnd(512,'f'),purpose:'input',size:1,sha256:'1'.repeat(64)}))});
 it('fits any extreme argv/files within 4,096 B in the fixed order',()=>{
  const t=fitVerificationTarget(base());
  expect(Buffer.byteLength(JSON.stringify(t))).toBeLessThanOrEqual(VERIFIER_TARGET_MAX_BYTES);
  expect(t.premises).toEqual([]);expect(t.extraction).toBeNull();expect(t.candidate.preview).toBeNull();expect(t.candidate.preview_truncated).toBe(true);
  expect(t.proposed_argv).toEqual([]);expect(t.argv_omitted).toBe(32);expect(t.files_omitted).toBeGreaterThan(0);expect(t.files.length+t.files_omitted!).toBe(32);
 });
 it('stops at the earliest step that fits',()=>{
  const premisesOnly={...base(),proposed_argv:['node','x.cjs'],files:[],extraction:'short'};
  const t=fitVerificationTarget(premisesOnly);
  expect(Buffer.byteLength(JSON.stringify(t))).toBeLessThanOrEqual(VERIFIER_TARGET_MAX_BYTES);
  expect(t.extraction).toBe('short');expect(t.candidate.preview).toBe('p'.repeat(512));expect(t.proposed_argv).toEqual(['node','x.cjs']);
  expect(t.premises.length).toBeGreaterThan(0);expect(t.premises.every(p=>Array.from(p).length<=256)).toBe(true);
  const small={...premisesOnly,premises:['a','b']};expect(fitVerificationTarget(small)).toEqual(small);
 });
 it('previews only NUL-free strict UTF-8 within 512 bytes at a code point boundary',()=>{
  const id=(s:string)=>s;
  expect(candidatePreview(Buffer.from('ok'),id)).toEqual({encoding:'utf8',preview:'ok'});
  expect(candidatePreview(Buffer.from([0x61,0]),id)).toEqual({encoding:'binary',preview:null});
  expect(candidatePreview(Buffer.from([0xc3,0x28]),id)).toEqual({encoding:'binary',preview:null});
  const long=candidatePreview(Buffer.from('a'+'旗'.repeat(300)),id);
  expect(long.preview_truncated).toBe(true);expect(Buffer.byteLength(long.preview!)).toBeLessThanOrEqual(512);expect(long.preview).toBe('a'+'旗'.repeat(170));
 });
});

// ---------------------------------------------------------------------------------------------------------------
// §2.3 empirical verification.report.
describe('V4 comparison match semantics',()=>{
 const m=(out:string|Buffer,exp:string|Buffer,mode:'exact'|'trimmed'|'line')=>candidateMatches(Buffer.from(out),Buffer.from(exp),mode);
 it('exact is byte equality',()=>{expect(m('flag','flag','exact')).toBe(true);expect(m('flag\n','flag','exact')).toBe(false);});
 it('trimmed strips only ASCII whitespace and needs nonempty sides',()=>{
  expect(m(' \tflag\r\n','flag','trimmed')).toBe(true);
  expect(m(Buffer.from([0x66,0]),'f','trimmed')).toBe(false);
  expect(m(' flag','flag','trimmed')).toBe(false);
  expect(m(' \n','  ','trimmed')).toBe(false);expect(m('','','trimmed')).toBe(false);
 });
 it('line matches one trimmed line; blank lines and multi-line candidates never match',()=>{
  expect(m('log line\r\n  flag{x}  \r\nmore','flag{x}','line')).toBe(true);
  expect(m('a\rflag{x}\rb','flag{x}','line')).toBe(true);
  expect(m('xflag{x}\n','flag{x}','line')).toBe(false);
  expect(m('\n \n\t\n','   ','line')).toBe(false);
  expect(m('a\nb\n','a\nb','line')).toBe(false);
  expect(m('flag{x}\0\n','flag{x}','line')).toBe(false);
 });
 it('schema: reproduce mode, comparison is a range or a match, never mixed or one-sided',()=>{
  const r={judgment:'verified',mode:'reproduce',rationale:'r',sourceFlow:'s'};
  expect(reportSchema.safeParse({...r,comparison:{evidence:0}}).success).toBe(true);
  expect(reportSchema.safeParse({...r,comparison:{evidence:0,match:'line'}}).success).toBe(true);
  expect(reportSchema.safeParse({...r,comparison:{evidence:0,start:0,end:1}}).success).toBe(true);
  for(const comparison of [{evidence:0,start:0},{evidence:0,end:1},{evidence:0,start:0,end:1,match:'exact'},{evidence:0,match:'fuzzy'}])expect(reportSchema.safeParse({...r,comparison}).success).toBe(false);
  expect(reportSchema.safeParse({...r,mode:'unable'}).success).toBe(false);
  expect(reportSchema.safeParse({...r,mode:'llm',comparison:{evidence:0}}).success).toBe(false);
 });
});

describe('V4 verification.report integration',()=>{
 const LOG="process.stdout.write('step 1 ok\\n'+require('node:fs').readFileSync('../candidate.bin')+'\\n')";
 const job=(j:any)=>({kind:'job',job:j.job,stream:'stdout',necessary:true,context:'Whole stdout'});
 const run=async(f:any)=>{const t=f.projection(await f.prepare('verifier',{placement:'chat.message',messageID:'v1'})).verification_target;return f.exec('verifier','job.run',{preparation:t.preparation.handle,argv:[process.execPath,'check.cjs'],timeout_ms:5000});};
 const base={judgment:'verified',rationale:'Reran the packaged check',sourceFlow:'check.cjs output'};
 it('two own jobs without comparison stay missing; line match picks the candidate line',async()=>{
  const f=await verifierReady(LOG);const a=await run(f),b=await f.exec('verifier','job.run',{preparation:f.projection(await f.prepare('verifier',{placement:'compacting'})).verification_target.preparation.handle,argv:[process.execPath,'check.cjs'],timeout_ms:5000});
  const r=await f.exec('verifier','verification.report',{...base,mode:'reproduce',evidence:[job(a),job(b)]});
  expect(r.effectiveJudgment).toBe('inconclusive');expect(f.s.verificationResultSnapshot()[0]!.hostChecks.blockers).toContain('missing candidate comparison');
  const g=await verifierReady(LOG);const c=await run(g);
  expect((await g.exec('verifier','verification.report',{...base,mode:'reproduce',evidence:[job(c)]})).effectiveJudgment).toBe('inconclusive');
  const h=await verifierReady(LOG);const d=await run(h);
  const ok=await h.exec('verifier','verification.report',{...base,mode:'reproduce',evidence:[job(d)],comparison:{evidence:0,match:'line'}});
  expect(ok.effectiveJudgment).toBe('verified');expect(h.s.verificationResultSnapshot()[0]!.hostChecks.comparison).toEqual({evidence:0,match:'line',auto:false});
 });
 it('refuses one-sided and mixed comparison as verification arguments',async()=>{
  const f=await verifierReady(ECHO);const a=await run(f);
  for(const comparison of [{evidence:0,start:0},{evidence:0,start:0,end:3,match:'exact'}])
   await expect(f.exec('verifier','verification.report',{...base,mode:'reproduce',evidence:[job(a)],comparison})).rejects.toThrow('verification arguments');
  expect(f.s.verificationResultSnapshot()).toHaveLength(0);
 });
 it('formal requirements are advisory: verified stays verified and usable, limitations list them',async()=>{
  const f=await verifierReady(ECHO);const a=await run(f);
  const r=await f.exec('verifier','verification.report',{...base,mode:'recompute',requirements:{continuousIntegrity:true,declaredDependenciesOnly:true},evidence:[job(a)]});
  expect(r.effectiveJudgment).toBe('verified');
  const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.hostChecks.blockers).toEqual([]);expect(stored.hostChecks.advisories).toEqual(['continuous integrity unknown','undeclared dependencies unknown']);
  const page=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});
  expect(page.effectiveJudgment).toBe('verified');expect(page.currentAvailability.usable).toBe(true);expect(page.currentAvailability.reasons).toEqual([]);
  expect(page.completionAdmission.limitations).toEqual(['continuous integrity unknown','undeclared dependencies unknown']);
 });
 it('evidence_audit needs a host-captured necessary source, never only workspace file copies',async()=>{
  const f=await verifierReady(ECHO);const copy=await f.publish('work/copy.txt','flag{synthetic-v4}');
  const audit={...base,mode:'evidence_audit',evidence:[{kind:'artifact',ref:copy.ref,necessary:true,context:'Solver copy'}]};
  expect((await f.exec('verifier','verification.report',audit)).effectiveJudgment).toBe('inconclusive');
  expect(f.s.verificationResultSnapshot()[0]!.hostChecks.blockers).toContain('evidence_audit requires host-captured source');
  const g=await verifierReady(ECHO);const a=await run(g);
  await g.exec('verifier','verification.report',{...base,mode:'evidence_audit',evidence:[job(a)]});
  expect(g.s.verificationResultSnapshot()[0]!.hostChecks.blockers).not.toContain('evidence_audit requires host-captured source');
 });
});

// ---------------------------------------------------------------------------------------------------------------
// §2.4 oracle-first and requireVerification.
describe('V4 oracle-first eligibility',()=>{
 const judge=(limits:SubmissionLimits|undefined,status='rejected',rejection='non_answer'):CompletionJudge=>({id:'judge',scope:'scope-1',timeoutMs:5000,limits,
  submit:async({intent,challenge})=>({intent,challenge,status,completed:status==='accepted',...(status==='rejected'?{rejection}:{})})});
 const requests=(policy={})=>new CompletionRequests(temp.tempDir('v4-oracle-'),policy);
 const bytes=(s:string)=>async()=>Buffer.from(s);const noop=()=>undefined;
 it('deducts usedBeforeRun and run history live: eligible at >=2 remaining, refused at 1',async()=>{
  const r=requests(),j=judge({attempts:{kind:'limited',max:4,usedBeforeRun:1}});
  expect(r.submissionSnapshot('R','X',j)).toMatchObject({remaining:3,oracle_first:{eligible_now:true}});
  await expect(r.request('R',{challenge:'X',version:'v1'},j,bytes('a'),noop)).resolves.toMatchObject({rejection:'non_answer',admission:'oracle_first'});
  expect(r.submissionSnapshot('R','X',j)).toMatchObject({remaining:2,oracle_first:{eligible_now:true}});
  await r.request('R',{challenge:'X',version:'v2'},j,bytes('b'),noop);
  expect(r.submissionSnapshot('R','X',j)).toMatchObject({remaining:1,oracle_first:{eligible_now:false,verification_required_reasons:['fewer than 2 submission attempts remaining']}});
  await expect(r.request('R',{challenge:'X',version:'v3'},j,bytes('c'),noop)).rejects.toThrow('verification required: fewer than 2 submission attempts remaining');
  // The Verifier path keeps using the last attempt.
  await expect(r.request('R',{challenge:'X',version:'v3',result:'res'},j,bytes('c'),noop)).resolves.toMatchObject({admission:'verification'});
 });
 it('counts an in-flight reserved attempt from another request',async()=>{
  const r=requests();let release!:()=>void;const hold=new Promise<void>(res=>release=res);
  const slow:CompletionJudge={id:'judge',scope:'scope-1',timeoutMs:5000,limits:{attempts:{kind:'limited',max:2}},submit:async({intent,challenge})=>{await hold;return {intent,challenge,status:'rejected',completed:false,rejection:'non_answer'};}};
  const first=r.request('R',{challenge:'X',version:'v1',result:'res'},slow,bytes('a'),noop);await new Promise(res=>setTimeout(res,20));
  const during=r.submissionSnapshot('R','X',slow);expect(during.remaining).toBe(1);expect(during.oracle_first.verification_required_reasons).toEqual(expect.arrayContaining(['fewer than 2 submission attempts remaining','pending same challenge']));
  release();await first;
 });
 it('unknown limits, no judge, cooldown and prior wrong_answer refuse; requireVerification refuses every oracle-first call',async()=>{
  const r=requests();
  expect(r.submissionSnapshot('R','X',judge({attempts:{kind:'unknown'}})).oracle_first.verification_required_reasons).toContain('submission limits unknown');
  expect(r.submissionSnapshot('R','X',undefined).oracle_first.verification_required_reasons).toContain('no judge');
  expect(r.submissionSnapshot('R','X',judge({attempts:{kind:'limited',max:5},notBefore:1})).oracle_first.verification_required_reasons).toEqual(['submission cooldown or block']);
  const wrong=judge({attempts:{kind:'limited',max:5}},'rejected','wrong_answer');await r.request('R',{challenge:'W',version:'v1'},wrong,bytes('w'),noop);
  expect(r.submissionSnapshot('R','W',wrong).oracle_first.verification_required_reasons).toEqual(['prior wrong_answer']);
  const strict=requests({requireVerification:true}),open=judge({attempts:{kind:'unlimited'}},'accepted');
  expect(strict.submissionSnapshot('R','X',open).oracle_first).toEqual({eligible_now:false,verification_required_reasons:['verification required by run policy']});
  await expect(strict.request('R',{challenge:'X',version:'v1'},open,bytes('x'),noop)).rejects.toThrow('verification required: verification required by run policy');
  await expect(strict.request('R',{challenge:'X',version:'v1',result:'res'},open,bytes('x'),noop)).resolves.toMatchObject({admission:'verification',solved:true});
 });
 it('ControlService passes budget.requireVerification to completion.request',async()=>{
  for(const requireVerification of [true,false]){
   const seen:Buffer[]=[];const j:CompletionJudge={id:'judge',scope:'s',timeoutMs:5000,limits:{attempts:{kind:'unlimited'}},submit:async(i)=>{seen.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,status:'accepted',completed:true};}};
   const f=await createSolverDeliveryFixture(temp,{judge:j,requireVerification});const c=await f.publish('work/c.txt','flag{synthetic-rv}');const p=await f.pkg({candidate:{ref:c.ref},extraction:'x'});
   if(requireVerification){await expect(f.exec('root','completion.request',{challenge:'X',version:p.version})).rejects.toThrow('verification required by run policy');expect(seen).toHaveLength(0);}
   else{expect((await f.exec('root','completion.request',{challenge:'X',version:p.version})).solved).toBe(true);expect(seen).toEqual([Buffer.from('flag{synthetic-rv}')]);}
  }
 });
 it('release profile accepts boolean requireVerification only and the schema documents it',async()=>{
  const base=JSON.parse(await readFile('config/release-profile.m1.example.json','utf8'));
  const path=join(temp.tempDir('v4-profile-'),'profile.json');
  const load=async(budget:Record<string,unknown>)=>{await writeFile(path,JSON.stringify({...base,budget:{...base.budget,...budget}}));return loadReleaseProfile(path);};
  await expect(load({requireVerification:true})).resolves.toMatchObject({budget:{requireVerification:true}});
  await expect(load({requireVerification:false})).resolves.toMatchObject({budget:{requireVerification:false}});
  await expect(load({requireVerification:'yes'})).rejects.toThrow('invalid budget.requireVerification');
  const schema=JSON.parse(await readFile('config/release-profile.schema.json','utf8'));
  expect(schema.properties.budget.properties.requireVerification.type).toBe('boolean');
 });
});

// ---------------------------------------------------------------- oracle-first completion admission (verifier-conditional)

const FLAG='flag{synthetic}',FLAG2='flag{synthetic-2}';
async function oracleFixture(judge?:any){
 const root=temp.tempDir('vc-');const materialsDir=join(root,'X/materials');await mkdir(materialsDir,{recursive:true});
 const server=createServer((q,r)=>{r.writeHead(200,{'content-type':'text/plain'});r.end('page '+(q.url==='/two'?FLAG2:FLAG)+' end');});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));temp.register(()=>new Promise<void>(r=>server.close(()=>r())));const origin=`http://127.0.0.1:${(server.address() as any).port}`;
 const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root',agent:sessionID}}),children:async()=>({data:[]}),messages:async()=>({data:[]}),abort:async()=>({data:true})}};
 const s=buildControlService({...({completionJudges:judge?{X:judge}:undefined} as any),runId:'vc',client:client as never,budget:{maxModelCalls:100,maxObservableTokens:100000},expiresAt:Date.now()+60000,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),challenges:[{id:'X',title:null,target:{protocol:'http',url:origin},reachability:null,materials:[],materialsDir}]} as any);
 temp.register(()=>s.stopAll('test end'));s.bindRoot('root');let n=0;
 const exec=(sid:string,tool:string,args:object={})=>s.handle(sid,'tool.execute',{tool,args,callID:'p'+(++n)}) as Promise<any>;
 async function bind(sid:string,role:string){await exec('root','challenge.assign',{role,challenge:'X'});const callID='t'+(++n);await s.handle('root','tool.before',{tool:'task',callID,args:{subagent_type:role,background:true}});await s.handle('root','tool.after',{tool:'task',callID,metadata:{sessionId:sid},output:'running'});await s.handle(sid,'chat.message',{agent:role});}
 await bind('domain-solver','domain-solver');await bind('engineer','engineer');
 const publishFile=async(sid:string,path:string,text:string)=>{await exec(sid,'workspace.write',{path,content:text});return exec(sid,'artifact.publish',{source:'file',path});};
 let k=0;
 // Candidate fixed from a file publication (as Engineers do); provenance is decided by host captures, not by the file.
 const candidate=async(text:string)=>{const c=await publishFile('engineer','work/cand'+(++k)+'.bin',text);const sc=await publishFile('engineer','work/s'+k+'.cjs',"process.stdout.write('x')");
  const p=await exec('engineer','package.publish',{candidate:{ref:c.ref,start:0,end:Buffer.byteLength(text)},files:[{kind:'artifact',ref:sc.ref,path:'solve.cjs',purpose:'script'}],argv:[process.execPath,'solve.cjs'],extraction:'whole file',premises:['synthetic']});return p.version as string;};
 const http=async(path='/')=>exec('domain-solver','http.request',{url:origin+path});
 const ask=(version:string,extra:object={})=>exec('root','completion.request',{challenge:'X',version,...extra});
 return {root,s,exec,candidate,http,ask,origin};
}
const okJudge=(seen:Buffer[]=[],reply:any={status:'accepted',completed:true})=>({id:'probe.example.test',timeoutMs:1000,limits:{attempts:{kind:'unlimited' as const}},submit:async(i:any)=>{seen.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,...reply};}});
describe('oracle-first completion admission',()=>{
 it('admits a candidate found in a host HTTP capture without a result; audit has resource, not bytes',async()=>{
  const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen));const h=await f.http();const v=await f.candidate(FLAG);
  const r=await f.ask(v);expect(r.state).toBe('confirmed');expect(r.solved).toBe(true);expect(r.admission).toBe('oracle_first');expect(r.result).toBeUndefined();expect(r.captureResources).toEqual([h.resource]);expect(seen).toEqual([Buffer.from(FLAG)]);
  const disk=JSON.parse(await readFile(join(f.root,'state/completion',r.intent+'.json'),'utf8'));expect(disk.admission).toBe('oracle_first');expect(JSON.stringify(disk.captureResources)).not.toContain('flag{');
 });
 const refuse=async(f:any,version:string,why:string)=>{await expect(f.ask(version)).rejects.toThrow(/^(?:.*)verification required: .*/);await expect(f.ask(version)).rejects.toThrow(why);};
 it('refuses without a judge',async()=>{const f=await oracleFixture();await f.http();await refuse(f,await f.candidate(FLAG),'no judge');});
 // V4 §2.4: limited attempts admit oracle-first only while at least 2 remain (usedBeforeRun and history deducted).
 it('refuses limited attempts with fewer than 2 remaining',async()=>{for(const limits of [{attempts:{kind:'limited',max:1}},{attempts:{kind:'limited',max:5,usedBeforeRun:4}}]){const seen:Buffer[]=[];const f=await oracleFixture({...okJudge(seen),limits});await f.http();await refuse(f,await f.candidate(FLAG),'fewer than 2 submission attempts remaining');expect(seen).toHaveLength(0);}});
 it('admits limited attempts with at least 2 remaining',async()=>{const seen:Buffer[]=[];const f=await oracleFixture({...okJudge(seen),limits:{attempts:{kind:'limited',max:5,usedBeforeRun:3}}});const r=await f.ask(await f.candidate(FLAG));expect(r.admission).toBe('oracle_first');expect(r.solved).toBe(true);expect(seen).toEqual([Buffer.from(FLAG)]);});
 it('refuses unknown limits',async()=>{const f=await oracleFixture({...okJudge(),limits:{attempts:{kind:'unknown'}}});await f.http();await refuse(f,await f.candidate(FLAG),'submission limits unknown');});
 it('refuses missing limits',async()=>{const f=await oracleFixture({...okJudge(),limits:undefined});await f.http();await refuse(f,await f.candidate(FLAG),'submission limits unknown');});
 it('refuses cooldown, notBefore and blockedReason',async()=>{for(const extra of [{cooldownMs:1000},{notBefore:1},{blockedReason:'closed'}]){const f=await oracleFixture({...okJudge(),limits:{attempts:{kind:'unlimited'},...extra}});await f.http();await refuse(f,await f.candidate(FLAG),'cooldown or block');}});
 it('refuses after a confirmed wrong_answer, including for a new candidate',async()=>{
  const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen,{status:'rejected',completed:false,rejection:'wrong_answer'}));await f.http();await f.http('/two');
  const first=await f.ask(await f.candidate(FLAG));expect(first.rejection).toBe('wrong_answer');expect(first.admission).toBe('oracle_first');
  await refuse(f,await f.candidate(FLAG2),'prior wrong_answer');expect(seen).toHaveLength(1);
 });
 it('admits without a result when the candidate only exists in a workspace file (no host capture)',async()=>{const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen));await f.http('/two'); const r=await f.ask(await f.candidate(FLAG));expect(seen).toEqual([Buffer.from(FLAG)]);expect(r.admission).toBe('oracle_first');expect(r.captureResources).toEqual([]);expect(r.state).toBe('confirmed');expect(r.solved).toBe(true);});
 it('admits without a result when the candidate only exists in job output',async()=>{const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen));await f.http('/two');const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',`process.stdout.write('${FLAG}')`],timeout_ms:5000});expect(j.job).toBeTruthy(); const r=await f.ask(await f.candidate(FLAG));expect(seen).toEqual([Buffer.from(FLAG)]);expect(r.admission).toBe('oracle_first');expect(r.captureResources).toEqual([]);expect(r.state).toBe('confirmed');expect(r.solved).toBe(true);});
 it('admits without a result when there is no capture at all',async()=>{const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen)); const r=await f.ask(await f.candidate(FLAG));expect(seen).toEqual([Buffer.from(FLAG)]);expect(r.admission).toBe('oracle_first');expect(r.captureResources).toEqual([]);expect(r.state).toBe('confirmed');expect(r.solved).toBe(true);});
 it('lists every failing condition in one reason',async()=>{const j:any=okJudge([],{status:'rejected',completed:false,rejection:'wrong_answer'});const f=await oracleFixture(j);const first=await f.ask(await f.candidate(FLAG));expect(first.rejection).toBe('wrong_answer');j.limits={attempts:{kind:'limited',max:2}};await expect(f.ask(await f.candidate(FLAG2))).rejects.toThrow(/verification required: .*fewer than 2 submission attempts remaining.*prior wrong_answer/);});
 it('refused oracle-first never reaches the judge and leaves no record',async()=>{const seen:Buffer[]=[];const f=await oracleFixture({...okJudge(seen),limits:{attempts:{kind:'limited',max:1}}});await expect(f.ask(await f.candidate(FLAG))).rejects.toThrow('verification required');expect(seen).toHaveLength(0);expect(f.s.completionSnapshot()).toHaveLength(0);});
 it('a request with result still takes the verification path (unknown result refused, no oracle-first fallback)',async()=>{
  const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen));await f.http();const v=await f.candidate(FLAG);
  await expect(f.ask(v,{result:'missing'})).rejects.toThrow();expect(seen).toHaveLength(0);
 });
 it('unknown pause and pending still apply on the oracle-first path',async()=>{
  let release!:()=>void;const hold=new Promise<void>(r=>release=r);let calls=0;
  const f=await oracleFixture({...okJudge(),submit:async()=>{calls++;await hold;throw new Error('lost');}});await f.http();await f.http('/two');const a=await f.candidate(FLAG),b=await f.candidate(FLAG2);
  const one=f.ask(a);await new Promise(r=>setTimeout(r,20));await expect(f.ask(b)).rejects.toThrow('pending same challenge');release();expect((await one).state).toBe('unknown');
  await expect(f.ask(b)).rejects.toThrow('unknown same challenge');expect(calls).toBe(1);
 });
 it('dedups an already accepted candidate on the oracle-first path',async()=>{const seen:Buffer[]=[];const f=await oracleFixture(okJudge(seen));await f.http();const v=await f.candidate(FLAG);const r1=await f.ask(v);const r2=await f.ask(v);expect(r2.intent).toBe(r1.intent);expect(seen).toHaveLength(1);});
});

// ---------------------------------------------------------------- H7 real plugin HTTP failure boundary (d-h7-rpc-stop)

function barrier(){let release!:()=>void;const promise=new Promise<void>(r=>release=r);return {promise,release};}
async function rpcStopFixture(mode:'drop'|'before'|'after'){
 const root=temp.tempDir('d-h7-contract-');const materialsDir=join(root,'X/materials');await mkdir(materialsDir,{recursive:true});
 const service=buildControlService({runId:'h7',client:{session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root',agent:'domain-solver'}}),children:async()=>({data:[]}),messages:async()=>({data:[]}),abort:async()=>({data:true})}} as never,budget:{maxModelCalls:50,maxObservableTokens:100000},expiresAt:Date.now()+20000,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir}]});
 service.bindRoot('root');await service.handle('root','tool.execute',{tool:'challenge.assign',args:{role:'domain-solver',challenge:'X'},callID:'assign'});await service.handle('root','tool.before',{tool:'task',callID:'task',args:{subagent_type:'domain-solver',background:true}});await service.handle('root','tool.after',{tool:'task',callID:'task',metadata:{sessionId:'solver'},output:'running'});await service.handle('solver','chat.message',{agent:'domain-solver'});
 const entered=barrier(),resume=barrier();let publishRequests=0;let publicationReply:any;
 const rpc=await startControlRpc((sid,op,input,signal)=>service.handle(sid,op,input,signal));
 const proxy=createServer((q,r)=>{void(async()=>{const chunks:Buffer[]=[];for await(const c of q)chunks.push(Buffer.from(c));const raw=Buffer.concat(chunks);const body=JSON.parse(raw.toString());const publish=body.operation==='tool.execute'&&body.input.tool==='artifact.publish';if(publish){publishRequests++;if(mode==='before'){entered.release();await resume.promise;}}
  const response=await fetch(rpc.url,{method:'POST',headers:{authorization:`Bearer ${rpc.token}`,'content-type':'application/json'},body:raw});const payload=await response.text();
  if(publish&&mode!=='before'){publicationReply=JSON.parse(payload);entered.release();if(mode==='after')await resume.promise;if(mode==='drop'){r.destroy();return;}}
  r.writeHead(response.status,{'content-type':'application/json'}).end(payload);
 })().catch(()=>{r.destroy();});});await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 const h=await createExtensionHarness(temp,{controlUrl:`http://127.0.0.1:${(proxy.address() as any).port}/control`,controlToken:rpc.token,tools:['workspace.write','artifact.publish','task.stop']});
 await h.start('solver','domain-solver');await h.start('root','coordinator');
 h.assistant('solver','msg_solver');h.assistant('root','msg_root');
 let seq=0;
 async function call(sid:string,name:string,args:any){
  const tool=`ctf_${name.replaceAll('.','_')}`,callID=`c${++seq}`;
  const verdict=await h.approve(sid,tool,callID,args);
  if(verdict?.block)throw new Error(String(verdict.reason));
  const result=await h.execute(sid,tool,callID,args);
  const text=(result.content as Array<{type:string;text?:string}>).filter(part=>part.type==='text').map(part=>part.text??'').join('\n');
  return {content:result.content,output:text,text};
 }
 await call('solver','workspace.write',{path:'work/a',content:'fixed-h7-bytes'});
 return {root,service,entered,resume,call,get publishRequests(){return publishRequests;},get publicationReply(){return publicationReply;},close:async()=>{resume.release();await service.stopAll('test end');await new Promise<void>(r=>{proxy.close(()=>r());proxy.closeAllConnections();});await rpc.close();}};
}

describe('H7 real HTTP failure boundary (component regression)',()=>{
 it('R1 committed bytes survive actual socket loss; plugin reports failure and never retries',async()=>{
  const f=await rpcStopFixture('drop');try{await expect(f.call('solver','artifact.publish',{source:'file',path:'work/a'})).rejects.toThrow('denied: control unavailable');expect(f.publishRequests).toBe(1);const pubs=f.service.publicationSnapshot();expect(pubs).toHaveLength(1);expect(f.publicationReply.result.ref).toBe(pubs[0]!.ref);expect(await readFile(join(f.root,'X',pubs[0]!.path),'utf8')).toBe('fixed-h7-bytes');expect(f.service.resourceSnapshot().every(r=>r.state==='settled')).toBe(true);}finally{await f.close();}
 });
 it('R2 task.stop before request dispatch denies pending publish and yields no usable reference',async()=>{
  const f=await rpcStopFixture('before');try{const pending=f.call('solver','artifact.publish',{source:'file',path:'work/a'});const rejected=expect(pending).rejects.toThrow('denied: session revoked');await f.entered.promise;const stopped=await f.call('root','task.stop',{task_id:'solver'}) as any;expect(JSON.parse(stopped.text).state).toBe('stopped');f.resume.release();await rejected;expect(f.service.publicationSnapshot()).toHaveLength(0);expect(f.publishRequests).toBe(1);expect(f.service.executionSnapshot()[0]!.delivery).toBe('stop_reply');}finally{await f.close();}
 });
 it('R3 committed reply delayed past task.stop retains fact; execution cannot deliver it',async()=>{
  const f=await rpcStopFixture('after');try{const pending=f.call('solver','artifact.publish',{source:'file',path:'work/a'});await f.entered.promise;expect(f.service.publicationSnapshot()).toHaveLength(1);const stopped=await f.call('root','task.stop',{task_id:'solver'}) as any;expect(JSON.parse(stopped.text).state).toBe('stopped');f.resume.release();const late=await pending as any;expect(JSON.parse(late.text).ref).toBe(f.service.publicationSnapshot()[0]!.ref);expect(f.service.executionSnapshot()[0]).toMatchObject({state:'cancelled',delivery:'stop_reply',delivered:true});await expect(f.service.handle('solver','tool.before',{tool:'ctf_artifact_publish',callID:'late',args:{}})).rejects.toThrow('session revoked');expect(f.publishRequests).toBe(1);}finally{await f.close();}
 });
});

// ---- V18 WP-P2 (MF-16): candidate readiness is a non-authoritative read of the existing admission, bound to one package version.
describe('V18 candidate readiness',()=>{
 const keys=['status','submissionEligible','unknownPending','verified','version'];
 it('package.publish carries unverified readiness; a verified report flips verified and eligibility; progress.read shows the newest version',async()=>{
  const seen:Buffer[]=[];const f=await ready(undefined,false,judgeFor(seen));
  expect(Object.keys(f.p.readiness).sort()).toEqual(keys);expect(f.p.readiness).toMatchObject({version:f.p.version,status:'available',verified:false,unknownPending:false});
  const r=await f.exec('verifier','verification.report',report(f.j.job));
  expect(await f.s.candidateReadiness('X',f.p.version)).toEqual({version:f.p.version,status:'available',verified:true,submissionEligible:true,unknownPending:false});
  // Another version of the same challenge is not verified by this result, and the newest package is what progress.read reports.
  const next=await f.exec('engineer','package.publish',f.args);expect(next.readiness).toMatchObject({version:next.version,status:'available',verified:false});
  expect((await f.exec('root','progress.read',{})).readiness).toEqual({X:{version:next.version,status:'available',verified:false,submissionEligible:next.readiness.submissionEligible,unknownPending:false}});
  expect(await f.s.candidateReadiness('X',f.p.version)).toMatchObject({verified:true,submissionEligible:true});
  // Readiness is a read: no judge call, and the admission still decides.
  expect(seen).toHaveLength(0);const c=await f.exec('root','completion.request',aRequest(f,r));expect(c.solved).toBe(true);expect(seen).toHaveLength(1);
  // Readiness mirrors the existing admission and adds no rule: unlimited attempts stay allowed after acceptance, and a repeat request replays
  // the saved result without a second judge call.
  expect(await f.s.candidateReadiness('X',f.p.version)).toMatchObject({status:'available',verified:true,submissionEligible:true,unknownPending:false});
  expect((await f.exec('root','completion.request',aRequest(f,r))).intent).toBe(c.intent);expect(seen).toHaveLength(1);
 });
 it('without a completion judge a verified version is not submission eligible',async()=>{
  const f=await ready();await f.exec('verifier','verification.report',report(f.j.job));
  expect(await f.s.candidateReadiness('X',f.p.version)).toEqual({version:f.p.version,status:'available',verified:true,submissionEligible:false,unknownPending:false});
 });
 it('an unknown earlier external result is unknownPending and blocks eligibility',async()=>{
  const f=await ready(undefined,false,{id:'lost',timeoutMs:1000,submit:async()=>{throw new Error('transport lost after receive');}});const r=await f.exec('verifier','verification.report',report(f.j.job));
  expect((await f.exec('root','completion.request',aRequest(f,r))).state).toBe('unknown');
  expect(await f.s.candidateReadiness('X',f.p.version)).toEqual({version:f.p.version,status:'available',verified:true,submissionEligible:false,unknownPending:true});
  const n=await f.exec('engineer','package.publish',f.args);expect(n.readiness).toMatchObject({status:'available',verified:false,submissionEligible:false,unknownPending:true});
 });
 it('a failed lookup is unavailable and never fails package.publish or progress.read',async()=>{
  const f=await ready(undefined,false,judgeFor([]));
  vi.spyOn(internalsOf(f.s).completions,'submissionSnapshot').mockImplementation(()=>{throw new Error('synthetic snapshot failure');});
  expect(await f.s.candidateReadiness('X',f.p.version)).toEqual({version:f.p.version,status:'unavailable'});
  const n=await f.exec('engineer','package.publish',f.args);expect(n.version).toEqual(expect.any(String));expect(n.readiness).toEqual({version:n.version,status:'unavailable'});
  const p=await f.exec('root','progress.read',{});expect(p.readiness).toEqual({X:{version:n.version,status:'unavailable'}});expect(p.phase.X).toBe('verify_ready');
 });
 it('progress.read keeps its digest and package version while readiness waits outside the queue',async()=>{
  const marker='coordinator note while readiness waits';
  const f=await createCandidatePackageFixture(temp);
  const v1=await f.exec('engineer','package.publish',f.args);
  const originalReadiness=f.s.candidateReadiness.bind(f.s);
  const entered=barrier(),resume=barrier();
  const spy=vi.spyOn(f.s,'candidateReadiness').mockImplementationOnce(async (challenge:string,version:string)=>{
   entered.release();await resume.promise;return originalReadiness(challenge,version);
  });
  try {
   let firstSettled=false;
   const firstRead=f.s.handle('root','tool.execute',{tool:'progress.read',args:{},callID:'read-first'}).then(result=>{firstSettled=true;return result;},error=>{firstSettled=true;throw error;});
   await entered.promise;
   expect(spy).toHaveBeenCalledTimes(1);expect(spy).toHaveBeenCalledWith('X',v1.version);
   await f.exec('root','progress.note',{stage:'solve',route:'continue',summary:marker,challenge:'X'});
   const v2=await f.exec('engineer','package.publish',f.args);
   expect(v2.version).not.toBe(v1.version);
   expect(firstSettled).toBe(false);
   const readExecuted=(cid:string)=>f.s.audit.filter(a=>a.op==='tool.execute'&&a.allow&&(a.detail as Record<string,unknown>|undefined)?.tool==='progress.read'&&(a.detail as Record<string,unknown>|undefined)?.callID===cid);
   expect(readExecuted('read-first')).toHaveLength(0);
   resume.release();
   const first=await firstRead as any;
   expect(first.readiness).toEqual({X:{version:v1.version,status:'available',verified:false,submissionEligible:v1.readiness.submissionEligible,unknownPending:false}});
   expect(first.latestDecision).toBeNull();
   const second=await f.s.handle('root','tool.execute',{tool:'progress.read',args:{},callID:'read-second'}) as any;
   expect(second.readiness.X.version).toBe(v2.version);
   expect(second.latestDecision).toMatchObject({role:'coordinator',op:'progress.note',facts:{stage:'solve',route:'continue',summary:marker}});
   const noteAudit=f.s.audit.find(a=>a.op==='progress.note'&&a.allow)!;
   const noteExecuted=f.s.audit.find(a=>a.op==='tool.execute'&&a.allow&&(a.detail as Record<string,unknown>|undefined)?.tool==='progress.note')!;
   const firstExecuted=readExecuted('read-first')[0]!;
   expect(firstExecuted.detail).toMatchObject({tool:'progress.read',result:'returned'});
   expect(noteAudit.seq).toBeLessThan(firstExecuted.seq);
   expect(noteExecuted.seq).toBeLessThan(firstExecuted.seq);
  } finally {resume.release();spy.mockRestore();}
 });
});

// ---------------------------------------------------------------- job 輸出完整性：脫離行程組的子行程仍持有管線
// 脫離的子行程把主行程的某個輸出 fd 多持有 30 秒，主行程照常 exit 0：該串流在收尾寬限內讀不到 EOF，
// 位元組數沒超過上限也不代表宿主拿到了完整輸出。
const HOLDER_PID_FILE='holder.pid';
const HELD_OUTPUT=Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]);
const holderScript=(fd:1|2)=>`process.stdout.write(Buffer.from([${[...HELD_OUTPUT]}]));`+
 `const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>process.stdout.write("LATE"),30000)'],{detached:true,stdio:${fd===1?"['ignore',1,'ignore']":"['ignore','ignore',2]"}});`+
 `require('node:fs').writeFileSync('${HOLDER_PID_FILE}',String(c.pid));c.unref();`;
// PID 檔由 job 自己寫出，清理時才讀；要在啟動 job 之前登記，斷言中途失敗也不留下子行程。
function killHolderOnCleanup(pidFile:string){temp.register(async()=>{
 try{const pid=Number(await readFile(pidFile,'utf8'));
  // 空檔會讓 Number 得 0，而 kill(0) 會打到整個行程組，必須先擋掉。
  if(Number.isSafeInteger(pid)&&pid>1)process.kill(pid,'SIGKILL');}
 catch(error){const code=(error as NodeJS.ErrnoException).code;if(code!=='ENOENT'&&code!=='ESRCH')throw error;}
});}
async function verifierHolderJob(fd:1|2){
 const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);const prep=await f.exec('verifier','package.prepare');
 killHolderOnCleanup(join(f.root,'X/work/verifier',prep.directory,HOLDER_PID_FILE));
 const j=await f.exec('verifier','job.run',{preparation:prep.preparation,argv:[process.execPath,'-e',holderScript(fd)],timeout_ms:5000});
 expect(j).toMatchObject({state:'exited',exitCode:0,reapIncomplete:false});
 const snapshot=(stream:'stdout'|'stderr')=>internalsOf(f.s).jobs.outputSnapshot({sessionId:'verifier',challengeId:'X'},j.job,stream);
 return {...f,j,snapshot};
}
describe('job output completeness with a detached holder',()=>{
 it('a necessary stdout that never reached EOF cannot verify',async()=>{
  const f=await verifierHolderJob(1);
  expect(f.snapshot('stdout').bytes).toEqual(HELD_OUTPUT);
  expect.soft(f.snapshot('stdout').complete).toBe(false);expect.soft(f.snapshot('stderr').complete).toBe(true);
  await f.exec('verifier','verification.report',report(f.j.job));
  const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.hostChecks.candidateEqual).toBe(true);
  expect.soft(stored.evidence[0]!.originalComplete).toBe(false);
  expect.soft(stored.hostChecks.blockers).toContain('necessary source incomplete or unknown');
  expect.soft(stored.effectiveJudgment).toBe('inconclusive');
 });
 it('a fixed artifact of such a stdout stays incomplete and cannot carry an audit',async()=>{
  const f=await createCandidatePackageFixture(temp);
  killHolderOnCleanup(join(f.root,'X/work/domain-solver',HOLDER_PID_FILE));
  const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',holderScript(1)],timeout_ms:5000});
  expect(j).toMatchObject({state:'exited',exitCode:0,reapIncomplete:false});
  const publication=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});
  expect.soft(publication.originalComplete).toBe(false);
  const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  await f.exec('verifier','verification.report',{judgment:'verified',mode:'evidence_audit',rationale:'Audit the fixed output of the Solver job',sourceFlow:'Inspect the published job stdout',
   evidence:[{kind:'artifact',ref:publication.ref,necessary:true,context:'Whole fixed stdout of the Solver job'}]});
  const stored=f.s.verificationResultSnapshot()[0]!;
  expect.soft(stored.evidence[0]!.originalComplete).toBe(false);
  expect.soft(stored.hostChecks.blockers).toContain('necessary source incomplete or unknown');
  expect.soft(stored.effectiveJudgment).toBe('inconclusive');
 });
 it('a holder on a nonnecessary stderr leaves the complete stdout conclusion verified',async()=>{
  const f=await verifierHolderJob(2);const a=report(f.j.job);
  a.evidence.push({kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Diagnostic stream; the conclusion uses stdout only'});
  await f.exec('verifier','verification.report',a);
  const stored=f.s.verificationResultSnapshot()[0]!;
  expect(stored.evidence.map(e=>e.originalComplete)).toEqual([true,false]);
  expect(stored.effectiveJudgment).toBe('verified');
 });
});
