// Candidate-package contract: C integration with real files/jobs; SDK identity only is a deterministic fixture.
import {afterAll,describe,it,expect} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,readdir,symlink,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {ControlService} from '../../apps/launcher/src/control-service.js';
const services:ControlService[]=[];
async function evidence(name:string,items:Record<string,Buffer|object>){
 const root=process.env.D_RESULT_EVIDENCE_DIR;if(!root)return;const dir=join(root,name);await mkdir(dir,{recursive:true});
 for(const [file,value] of Object.entries(items))await writeFile(join(dir,file),Buffer.isBuffer(value)?value:JSON.stringify(value,null,2));
}

afterAll(async()=>{await Promise.all(services.map(s=>s.stopAll('test end')));});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'d-package-'));const materialsDir=join(root,'X/materials');await mkdir(materialsDir,{recursive:true});await writeFile(join(materialsDir,'input.bin'),Buffer.from([0,255,13,10]));
 const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root',agent:sessionID==='other'?'engineer':sessionID}}),children:async()=>({data:[]}),messages:async()=>({data:[]}),abort:async()=>({data:true})}};
 const s=new ControlService({runId:'D-package',client:client as never,budget:{maxModelCalls:100,maxObservableTokens:100000},expiresAt:Date.now()+60000,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),challenges:[{id:'X',title:null,target:null,reachability:null,materials:[{name:'input.bin',sha256:createHash('sha256').update(Buffer.from([0,255,13,10])).digest('hex'),bytes:4}],materialsDir},{id:'Y',title:null,target:null,reachability:null,materials:[],materialsDir:join(root,'Y/materials')}]});services.push(s);s.bindRoot('root');let n=0;
 const exec=(sid:string,tool:string,args:object={})=>s.handle(sid,'tool.execute',{tool,args,callID:'p'+(++n)}) as Promise<any>;
 async function bind(sid:string,role:string,challenge='X',version?:string){await exec('root','challenge.assign',{role,challenge,...(version?{version}:{})});const callID='t'+(++n);await s.handle('root','tool.before',{tool:'task',callID,args:{subagent_type:role,background:true}});await s.handle('root','tool.after',{tool:'task',callID,metadata:{sessionId:sid},output:'running'});await s.handle(sid,'chat.message',{agent:role});}
 await bind('domain-solver','domain-solver');await bind('engineer','engineer');
 const publish=async(sid:string,path:string,bytes:Buffer)=>{await exec(sid,'workspace.write',{path,content:bytes.toString('base64'),encoding:'base64'});return exec(sid,'artifact.publish',{source:'file',path});};
 const source=await publish('domain-solver','work/mixed.bin',Buffer.concat([Buffer.from('log\r\n旗{é}'),Buffer.from([0,255,13,10])]));
 const script=await publish('engineer','work/solve.cjs',Buffer.from("process.stdout.write('candidate')"));
 const args={candidate:{ref:source.ref,start:5,end:14},files:[{kind:'artifact',ref:script.ref,path:'solve.cjs',purpose:'script'},{kind:'material',name:'input.bin',path:'data/input.bin',purpose:'input'},{kind:'artifact',ref:source.ref,path:'evidence/raw.bin',purpose:'evidence'}],argv:[process.execPath,'solve.cjs'],extraction:'Select bytes [5,14); no normalization',premises:['External state unknown']};
 const packages=()=>s.publicationSnapshot().filter(p=>p.source.kind as string==='package');
 return {root,s,exec,bind,publish,source,script,args,packages,read:async(version:string,component='candidate',path?:string)=>exec('engineer','package.read',{version,component,...(path?{path}:{})})};
}

const report=(job:string,judgment='verified')=>({judgment,mode:'recompute',rationale:'Local fixture recomputation under explicit trusted local execution premise',sourceFlow:'Inspect script and fixed input; compare stdout exact bytes to candidate',premises:[{statement:'Trusted stable local execution, no untrusted concurrent writers',status:'assumed'}],issues:[],requirements:{continuousIntegrity:false,declaredDependenciesOnly:false},evidence:[{kind:'job',job,stream:'stdout',necessary:true,context:'Whole local stdout answers fixture; stderr irrelevant'}],comparison:{evidence:0,start:0,end:9}});
async function ready(script="const b=require('node:fs').readFileSync('data/input.bin');process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),b.subarray(0,2)]))",wrongCandidate=false){
 const f=await fixture();const a=await f.publish('engineer','work/check.cjs',Buffer.from(script));const wrong=wrongCandidate?await f.publish('engineer','work/wrong.bin',Buffer.from('INCORRECT')):undefined;const p=await f.exec('engineer','package.publish',{...f.args,...(wrong?{candidate:{ref:wrong.ref,start:0,end:9}}:{}),files:[...f.args.files,{kind:'artifact',ref:a.ref,path:'check.cjs',purpose:'script'}]});await f.bind('verifier','verifier','X',p.version);const prep=await f.exec('verifier','package.prepare');const j=await f.exec('verifier','job.run',{preparation:prep.preparation,argv:[process.execPath,'check.cjs'],timeout_ms:5000});
 return {...f,p,prep,j,readResult:async(r:any,version=p.version)=>{
  const chunks:Buffer[]=[];let cursor:string|undefined,page:any;let size:number|undefined,digest:string|undefined;
  do{page=await f.exec('root','verification.read',{challenge:'X',version,result:r.result,...(cursor?{cursor}:{})});expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(262144);expect(page.report.offset).toBe(chunks.reduce((n,b)=>n+b.length,0));if(size!==undefined){expect(page.report.size).toBe(size);expect(page.report.sha256).toBe(digest);}size=page.report.size;digest=page.report.sha256;chunks.push(Buffer.from(page.report.data,'base64'));cursor=page.report.nextCursor??undefined;}while(cursor);
  const bytes=Buffer.concat(chunks);expect(page.report.done).toBe(true);expect(bytes.length).toBe(size);expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);return {...JSON.parse(bytes.toString()),currentAvailability:page.currentAvailability};
 }};
}
describe('D fourth interface',()=>{
 it('Q1 registers host-bound original report and Coordinator reads exact result with raw bytes',async()=>{
  const f=await ready();const r=await f.exec('verifier','verification.report',report(f.j.job));expect(r.result).toBeTruthy();const read=await f.readResult(r);expect(read.original.judgment).toBe('verified');expect(read.effectiveJudgment).toBe('verified');expect(read.currentAvailability.usable).toBe(true);expect(read.hostChecks.semanticAssessment).toBe('verifier_assertion_not_host_proven');expect(read.evidence[0].association.continuousIntegrity).toBe('unknown');expect(Buffer.from(read.evidence[0].data,'base64')).toEqual(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]));expect(read.execution).toBe(f.s.executionSnapshot().find(e=>e.role==='verifier')!.ref);
  await evidence('valid',{'public-task.txt':Buffer.from('Nonsecret local fixture task: output UTF-8 旗{é} followed by the first two raw bytes of E input.bin. No normalization. This is a deterministic reference fixture, not model semantic acceptance.'),'report.json':read,'audit.json':f.s.audit,'stdout.bin':Buffer.from(read.evidence[0].data,'base64')});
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
  const h=await ready();const z=await h.exec('verifier','verification.report',report(h.j.job,'inconclusive'));expect((await h.readResult(z)).effectiveJudgment).toBe('inconclusive');await evidence('judgments',{'rejected.json':v,'missing.json':w,'rejected-candidate.bin':Buffer.from((await f.read(f.p.version)).data,'base64'),'rejected-manifest.json':Buffer.from((await f.read(f.p.version,'manifest')).data,'base64'),'recomputed.bin':Buffer.from(v.evidence[0].data,'base64')});
 });
 it('Q2 records echo/wrong-input equal-output/audit-string semantic counterexamples rather than claiming a classifier',async()=>{
  const cases=[['echo',"process.stdout.write(require('node:fs').readFileSync('../candidate.bin'))"],['wrong-input',"const wrong=Buffer.from([0,255,99,99]);process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),wrong.subarray(0,2)]))"],['audit-string',"process.stdout.write('candidate present in irrelevant log')"]];
  for(const [name,script] of cases){const f=await ready(script);let a:any=report(f.j.job,'inconclusive');a.issues=['Semantic sufficiency not established: '+name];if(name==='audit-string'){a.mode='evidence_audit';delete a.comparison;}const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('inconclusive');await evidence(name!,{'script.cjs':Buffer.from(script!),'report.json':v});}
  // Deliberately dishonest semantic assertion passes mechanical checks: this is the boundary, not a semantic PASS.
  const f=await ready("process.stdout.write(require('node:fs').readFileSync('../candidate.bin'))");const r=await f.exec('verifier','verification.report',report(f.j.job));const v=await f.readResult(r);expect(v.hostChecks.candidateEqual).toBe(true);expect(v.hostChecks.semanticAssessment).toBe('verifier_assertion_not_host_proven');await evidence('dishonest-echo-boundary',{'report.json':v});
 });
 it('Q3 keeps V3 change-restore unknown; continuity is advisory (V4) and differing bytes still block',async()=>{
  const script="const f=require('node:fs');const b=f.readFileSync('data/input.bin');f.writeFileSync('data/input.bin','CHANGED');process.stdout.write(f.readFileSync('data/input.bin'));f.writeFileSync('data/input.bin',b);";
  const f=await ready(script);const a={...report(f.j.job),requirements:{continuousIntegrity:true,declaredDependenciesOnly:true},comparison:{evidence:0,start:0,end:7}};const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.evidence[0].association.after).toBe('matched');expect(v.evidence[0].association.continuousIntegrity).toBe('unknown');expect(v.effectiveJudgment).toBe('inconclusive');expect(v.hostChecks.blockers).toContain('candidate bytes differ');expect(v.hostChecks.blockers).not.toContain('continuous integrity unknown');expect(v.hostChecks.advisories).toEqual(['continuous integrity unknown','undeclared dependencies unknown']);await evidence('mid-job-restore',{'script.cjs':Buffer.from(script),'report.json':v,'stdout.bin':Buffer.from(v.evidence[0].data,'base64')});
 });
 it('Q3 retains known mutation, unknown premises, replay and necessary truncation as blockers',async()=>{
  for(const kind of ['mutation','premise','replay','truncate']){const f=await ready(kind==='mutation'?"require('node:fs').writeFileSync('data/input.bin','CHANGED');process.stdout.write('candidate')":kind==='truncate'?"process.stdout.write('x'.repeat(1048577))":undefined);const a:any=report(f.j.job);if(kind==='premise')a.premises=[{statement:'Required instance state unknown',status:'unknown'}];if(kind==='replay')a.mode='replay';const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('inconclusive');expect(v.hostChecks.blockers.length).toBeGreaterThan(0);await evidence(kind,{'report.json':v});}
 });
 it('Q3 nonessential truncated stderr preserves context, does not auto-deny stdout conclusion',async()=>{
  const f=await ready("process.stderr.write('x'.repeat(1048577));process.stdout.write(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]))");const a=report(f.j.job);a.evidence.push({kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Unrelated padding diagnostic; conclusion uses complete stdout only'});const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.evidence[1].originalComplete).toBe(false);expect(v.effectiveJudgment).toBe('verified');await evidence('irrelevant-truncation',{'report.json':v});
 });
 it('Q3 revision stays separate; relevant input mutation invalidates read while unrelated work does not',async()=>{
  const f=await ready();const r=await f.exec('verifier','verification.report',report(f.j.job));const q=await f.exec('engineer','package.publish',f.args);expect(q.version).not.toBe(f.p.version);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await expect(f.readResult(r,q.version)).rejects.toThrow();await f.exec('verifier','workspace.write',{path:'work/unrelated',content:'edit'});expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'changed');const v=await f.readResult(r);expect(v.original.judgment).toBe('verified');expect(v.currentAvailability.usable).toBe(false);await evidence('invalidation',{'report.json':v});
 });
 it('Q4 exact duplicates retain ref; conflicts refuse without overwrite; stop/budget refuse new registration',async()=>{
  const f=await ready();const a=report(f.j.job);const r=await f.exec('verifier','verification.report',a);expect((await f.exec('verifier','verification.report',a)).result).toBe(r.result);await expect(f.exec('verifier','verification.report',{...a,rationale:'conflict'})).rejects.toThrow();expect((await f.readResult(r)).original.rationale).toBe(a.rationale);
  const g=await ready();await g.exec('root','task.stop',{task_id:'verifier'});await expect(g.exec('verifier','verification.report',report(g.j.job))).rejects.toThrow();
  const h=await ready();(h.s as any).options.budget.maxModelCalls=0;await expect(h.s.handle('verifier','model.call',{agent:'verifier'})).rejects.toThrow();await expect(h.exec('verifier','verification.report',report(h.j.job))).rejects.toThrow();
 });
 it('Q1/Q3 old-execution job and pending report cannot cross explicit version rebind',async()=>{
  const f=await ready();let reached!:()=>void,release!:()=>void;const barrier=new Promise<void>(r=>reached=r),hold=new Promise<void>(r=>release=r);const packages=(f.s as any).packages,read=packages.read.bind(packages);let once=true;
  packages.read=async(...args:any[])=>{const r=await read(...args);if(once){once=false;reached();await hold;}return r;};
  const pending=f.exec('verifier','verification.report',report(f.j.job));const caught=pending.catch(e=>String(e));await barrier;
  const e=f.s.executionSnapshot().find(e=>e.role==='verifier')!;await f.s.handle('root','chat.message',{agent:'coordinator',messageID:'done',parts:[{type:'text',synthetic:true,text:`<task id="verifier" state="completed">\n<summary>Background task completed: [ctf:${e.ref}]</summary>`}]});
  const q=await f.exec('engineer','package.publish',f.args);await f.exec('root','challenge.assign',{role:'verifier',challenge:'X',version:q.version});await f.s.handle('root','tool.before',{tool:'task',callID:'rebind-report',args:{subagent_type:'verifier',task_id:'verifier',background:true}});release();expect(await caught).toContain('verification execution');expect(f.s.verificationResultSnapshot()).toHaveLength(0);await expect(f.exec('verifier','verification.report',report(f.j.job))).rejects.toThrow('verification job');await evidence('report-rebind-race',{'audit.json':f.s.audit,'executions.json':f.s.executionSnapshot(),'records.json':f.s.verificationResultSnapshot()});
 });
 it('Q4 parallel identical/conflicting submits have a single synchronous commit and saved report survives stop',async()=>{
  const f=await ready();const a=report(f.j.job);const both=await Promise.all([f.exec('verifier','verification.report',a),f.exec('verifier','verification.report',a)]);expect(both[0].result).toBe(both[1].result);expect(f.s.verificationResultSnapshot()).toHaveLength(1);await f.exec('root','task.stop',{task_id:'verifier'});expect((await f.readResult(both[0])).original.judgment).toBe('verified');await expect(f.exec('verifier','verification.report',a)).rejects.toThrow();
  const g=await ready();const rs=await Promise.allSettled([g.exec('verifier','verification.report',report(g.j.job)),g.exec('verifier','verification.report',{...report(g.j.job),rationale:'conflict'})]);expect(rs.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(g.s.verificationResultSnapshot()).toHaveLength(1);await evidence('parallel-commit',{'records.json':g.s.verificationResultSnapshot(),'audit.json':g.s.audit});
 });
 it('Q1 audit can cite trusted fixed job artifact without Verifier publish authority; damage invalidates current use',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('OBSERVED_SEQUENCE_CANDIDATE')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any={...report(f.j.job),mode:'evidence_audit',rationale:'Scripted public fixture operation audit; semantic sufficiency not model-tested',sourceFlow:'Inspect source operation and ordering under fixture assumptions; no safe replay capability',evidence:[{kind:'artifact',ref:pub.ref,necessary:true,context:'Whole trusted operation output, safety condition asserted by Verifier'}]};delete a.comparison;const r=await f.exec('verifier','verification.report',a);const v=await f.readResult(r);expect(v.effectiveJudgment).toBe('verified');expect(v.evidence[0].source.sessionID).toBe('domain-solver');await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'corrupt');expect((await f.readResult(r)).currentAvailability.usable).toBe(false);await evidence('audit-artifact',{'report.json':v});
 });

 it('review R1 bounds every read while retaining a report larger than actual native tool output limit',async()=>{
  const f=await ready("process.stderr.write('x'.repeat(1048577));const b=require('node:fs').readFileSync('data/input.bin');process.stdout.write(Buffer.concat([Buffer.from('旗{é}'),b.subarray(0,2)]))");const a=report(f.j.job);a.evidence.push({kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Independent diagnostic padding; necessary result is complete stdout'});const r=await f.exec('verifier','verification.report',a);const raw=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});
  await evidence('review-large-read-raw',{'actual-first-reply.json':raw,'stored-report.json':f.s.verificationResultSnapshot()[0]!});expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(262144);expect(raw.report.size).toBeGreaterThan(1048576);expect(Object.hasOwn(raw,'original')).toBe(false);const full=await f.readResult(r);expect(Buffer.from(full.evidence[1].data,'base64')).toEqual(Buffer.alloc(1048576,120));expect(full.evidence[1].originalComplete).toBe(false);expect(full.currentAvailability.usable).toBe(true);
 });
 it('review R2 independent nonnecessary artifact damage warns without invalidating stable necessary evidence',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('independent ancillary observation')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any=report(f.j.job);a.evidence.push({kind:'artifact',ref:pub.ref,necessary:false,context:'Independent ancillary observation, not used by the candidate computation or package'});const r=await f.exec('verifier','verification.report',a);const before=await f.readResult(r);await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);await evidence('review-independent-artifact',{'before.json':before,'after.json':after,'stored-report.json':f.s.verificationResultSnapshot()[0]!});expect(after.currentAvailability.usable).toBe(true);expect(after.currentAvailability.warnings).toHaveLength(1);
 });
 it('review R2 a different nonnecessary preparation changes without invalidating the necessary preparation',async()=>{
  const f=await ready();const ancillary=await f.exec('verifier','package.prepare');const j=await f.exec('verifier','job.run',{preparation:ancillary.preparation,argv:[process.execPath,'-e',"process.stdout.write('independent diagnostic')"],timeout_ms:5000});const a=report(f.j.job);a.evidence.push({kind:'job',job:j.job,stream:'stdout',necessary:false,context:'Separate diagnostic preparation; no bytes used for candidate comparison'});const r=await f.exec('verifier','verification.report',a);const before=await f.readResult(r);await writeFile(join(f.root,'X/work/verifier',ancillary.directory,'data/input.bin'),'DAMAGED');const after=await f.readResult(r);await evidence('review-independent-preparation',{'before.json':before,'after.json':after,'main-input.bin':await readFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'))});expect(after.currentAvailability.usable).toBe(true);expect(after.currentAvailability.warnings).toHaveLength(1);
 });

 it('review R2 necessary independent artifact damage still blocks; necessary flags are fixed at registration',async()=>{
  const f=await ready();const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('necessary supplemental observation')"],timeout_ms:5000});const pub=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});const a:any=report(f.j.job);a.evidence.push({kind:'artifact',ref:pub.ref,necessary:true,context:'Supplementary operation observation required by this judgment'});const r=await f.exec('verifier','verification.report',a);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);await writeFile(join(f.root,'X/published',pub.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);expect(after.currentAvailability.usable).toBe(false);expect(after.evidence[1].necessary).toBe(true);await evidence('review-necessary-artifact',{'after.json':after});
 });
 it('review R2 shared preparation or fixed-package dependency damage blocks despite an ancillary entry',async()=>{
  for(const kind of ['shared-preparation','package-dependency']){
   const f=await ready();const a:any=report(f.j.job);a.evidence.push(kind==='shared-preparation'?{kind:'job',job:f.j.job,stream:'stderr',necessary:false,context:'Ancillary stderr sharing the necessary job preparation'}:{kind:'artifact',ref:f.source.ref,necessary:false,context:'Ancillary view of an artifact that is also a fixed package input'});const r=await f.exec('verifier','verification.report',a);expect((await f.readResult(r)).currentAvailability.usable).toBe(true);
   if(kind==='shared-preparation')await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),'DAMAGED');else await writeFile(join(f.root,'X/published',f.source.ref+'.bin'),'DAMAGED');const after=await f.readResult(r);expect(after.currentAvailability.usable).toBe(false);await evidence('review-'+kind,{'after.json':after});
  }
 });
 it('review R1 rejects invalid cursors and pages metadata too large for a single native reply',async()=>{
  const f=await ready();const a=report(f.j.job);a.premises=Array.from({length:32},()=>({statement:'前'.repeat(8192),status:'assumed'}));const r=await f.exec('verifier','verification.report',a);const one=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});expect(one.report.size).toBeGreaterThan(262144);expect(Buffer.byteLength(JSON.stringify(one))).toBeLessThan(262144);for(const cursor of ['-1','x','999999999999999'])await expect(f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result,cursor})).rejects.toThrow();const full=await f.readResult(r);expect(full.original.premises).toEqual(a.premises);await evidence('review-large-metadata',{'first-page.json':one,'report.json':full});
 });

});

describe('D minimal review contract',()=>{
 it.each([['llm','verified'],['unable','inconclusive']])('accepts minimal %s review without invented integrity requirements',async(mode,judgment)=>{
  const f=await fixture();const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  const a={mode,judgment,rationale:'Review existing theory only; external state remains unknown',sourceFlow:'Existing fixed extraction and explanation'};
  const r=await f.exec('verifier','verification.report',a);const page=await f.exec('root','verification.read',{challenge:'X',version:p.version,result:r.result});expect(page.completionAdmission.allowed).toBe(true);expect(page.effectiveJudgment).toBe(judgment);const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.original.requirements).toBeUndefined();expect(stored.hostChecks.candidateEqual).toBeNull();
 });
 it('parse errors and foreign evidence never become an LLM report',async()=>{
  const f=await fixture();const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
  for(const a of [{mode:'unable',judgment:'verified',rationale:'invalid',sourceFlow:'existing'}, {mode:'llm',judgment:'verified',rationale:'invalid',sourceFlow:'existing',comparison:{evidence:0,start:0,end:1}}, {mode:'llm',judgment:'verified',rationale:'invalid',sourceFlow:'existing',evidence:[{kind:'artifact',ref:'foreign',necessary:true,context:'unresolved'}]}])await expect(f.exec('verifier','verification.report',a)).rejects.toThrow();expect(f.s.verificationResultSnapshot()).toHaveLength(0);
 });
});

it('plugin schema admits minimal LLM/unable reports to the host without adding claims',async()=>{
 const {createCtfAgentHooks}=await import('../../apps/opencode-plugin/src/index.js');const {tool}=await import('@opencode-ai/plugin');
 const hooks=createCtfAgentHooks({controlUrl:'http://127.0.0.1:12345',controlToken:'x'.repeat(40),tools:['verification.report']});
 const schema=tool.schema.object(hooks.tool!.ctf_verification_report!.args);
 for(const [mode,judgment] of [['llm','verified'],['unable','inconclusive']]){const a={mode,judgment,rationale:'Existing materials review',sourceFlow:'Fixed explanation'};expect(schema.parse(a)).toEqual(a);}
});

it('LLM citation cannot silently preserve support after a known input mutation even if restored later',async()=>{
 const f=await ready("require('node:fs').writeFileSync('data/input.bin','CHANGED');process.stdout.write('candidate')");
 await writeFile(join(f.root,'X/work/verifier',f.prep.directory,'data/input.bin'),Buffer.from([0,255,13,10]));
 const r=await f.exec('verifier','verification.report',{mode:'llm',judgment:'verified',rationale:'Review existing execution with recorded limits',sourceFlow:'Already captured job output',evidence:[{kind:'job',job:f.j.job,stream:'stdout',necessary:true,context:'Necessary observed output'}]});
 expect(f.s.verificationResultSnapshot()[0]!.effectiveJudgment).toBe('inconclusive');const page=await f.exec('root','verification.read',{challenge:'X',version:f.p.version,result:r.result});expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});
});

it('LLM removes mandatory job proof but keeps every explicit necessary condition in effective judgment',async()=>{
 const f=await fixture();const p=await f.exec('engineer','package.publish',f.args);await f.bind('verifier','verifier','X',p.version);
 const a={mode:'llm',judgment:'verified',rationale:'Review existing material with unresolved declared conditions',sourceFlow:'Existing theory only',premises:[{statement:'Required instance state',status:'unknown'}],issues:['Necessary inference unresolved'],requirements:{continuousIntegrity:true,declaredDependenciesOnly:true}};
 const r=await f.exec('verifier','verification.report',a);const page=await f.exec('root','verification.read',{challenge:'X',version:p.version,result:r.result});
 expect(page.effectiveJudgment).toBe('inconclusive');expect(page.currentAvailability.usable).toBe(false);expect(page.completionAdmission).toMatchObject({allowed:true,layer:'unable'});
 for(const reason of ['required premise unknown','unresolved verifier issues'])expect(page.currentAvailability.reasons).toContain(reason);
 // V4 §2.3: formal meta-proof requirements are advisory only: listed in limitations, never blockers.
 for(const reason of ['continuous integrity unknown','undeclared dependencies unknown']){expect(page.currentAvailability.reasons).not.toContain(reason);expect(page.currentAvailability.advisories).toContain(reason);expect(page.completionAdmission.limitations).toContain(reason);}
 const stored=f.s.verificationResultSnapshot()[0]!;expect(stored.original.premises).toEqual(a.premises);expect(stored.original.issues).toEqual(a.issues);expect(stored.original.requirements).toEqual(a.requirements);expect(stored.hostChecks.candidateEqual).toBeNull();
});
