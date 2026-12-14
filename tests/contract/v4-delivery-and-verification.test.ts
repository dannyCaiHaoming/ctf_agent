// V4 dispatch 1 (V4-P1-HOST-DELIVERY): host delivery chain and empirical verification contracts. Synthetic data only;
// fixtures and stubs prove the engineering chain, not real model behaviour.
import {afterAll,afterEach,describe,it,expect,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createCtfAgentHooks,managedToolId} from '../../apps/opencode-plugin/src/index.js';
import {ControlService,fitVerificationTarget,candidatePreview,VERIFIER_TARGET_MAX_BYTES,type VerificationTarget} from '../../apps/launcher/src/control-service.js';
import {isAsciiWhitespace,asciiTrimRange,trimAsciiWhitespace,candidateBoundaryFacts,candidateBoundaryWarnings} from '../../apps/launcher/src/candidate-package-tools.js';
import {candidateMatches,reportSchema} from '../../apps/launcher/src/verification-results.js';
import {CompletionRequests,type CompletionJudge,type SubmissionLimits} from '../../apps/launcher/src/completion-tools.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {loadReleaseProfile} from '../../apps/cli/src/composition/releaseProfile.js';

const services:ControlService[]=[];
const cleanups:Array<()=>unknown>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const c of cleanups.splice(0).reverse())await c();});
afterAll(async()=>{await Promise.all(services.map(s=>s.stopAll('test end')));});

// ---------------------------------------------------------------------------------------------------------------
// §1.2 / §2.1.3 tool description budget, including the dispatch-2 domain-solver permission preview.
const DESCRIBED_TOOLS=['recon.note','recon.read','experience.search','experience.read','progress.read','progress.note','completion.request','verification.report','verification.read','package.prepare','challenge.assign','package.publish','package.read','artifact.publish','artifact.read','workspace.list','workspace.read','workspace.view','workspace.search','workspace.diff','workspace.write','job.run','http.request','http.batch','callback.create','callback.poll','callback.close','challenge.list','challenge.read'] as const;
const TOTAL_MAX_BYTES=11_264,DOMAIN_SOLVER_MAX_BYTES=6_800;
const hooks=createCtfAgentHooks({controlUrl:'http://127.0.0.1:43210/control',controlToken:'bridge-test-token-that-is-long-enough-123',tools:[...DESCRIBED_TOOLS]});
const description=(name:string)=>(hooks.tool as Record<string,{description:string}|undefined>)[managedToolId(name)]?.description??'';
const bytes=(name:string)=>Buffer.byteLength(description(name),'utf8');
async function domainSolverAllowed(){
 const config=JSON.parse(await readFile(new URL('../../product/opencode/opencode.json',import.meta.url),'utf8')) as {agent:Record<string,{permission?:Record<string,string>}>};
 const permission=config.agent['domain-solver']?.permission??{};
 return DESCRIBED_TOOLS.filter(name=>permission[managedToolId(name)]==='allow');
}
describe('V4 tool description budget',()=>{
 it('keeps the 29-tool total and the current domain-solver set within the unchanged limits',async()=>{
  expect(DESCRIBED_TOOLS.reduce((n,t)=>n+bytes(t),0)).toBeLessThanOrEqual(TOTAL_MAX_BYTES);
  const active=await domainSolverAllowed();
  expect(active.reduce((n,t)=>n+bytes(t),0)).toBeLessThanOrEqual(DOMAIN_SOLVER_MAX_BYTES);
 });
 it('previews dispatch 2: domain-solver plus ctf_package_publish and ctf_package_read stays <= 6,800 B',async()=>{
  const preview=[...new Set([...(await domainSolverAllowed()),'package.publish','package.read'] as const)];
  expect(preview).toContain('package.publish');expect(preview).toContain('package.read');
  expect(preview.reduce((n,t)=>n+bytes(t),0)).toBeLessThanOrEqual(DOMAIN_SOLVER_MAX_BYTES);
 });
 it('describes the new delivery contract on the five changed tools',()=>{
  expect(description('package.publish')).toContain('Domain Solver');expect(description('package.publish')).toContain('omit start and end');
  expect(description('package.read')).toContain('verification_target');
  expect(description('challenge.assign')).toContain('publishes its own candidate package');
  expect(description('verification.report')).toContain('reproduce');expect(description('verification.report')).toContain('match:exact|trimmed|line');
  expect(description('completion.request')).toContain('>=2 remaining');expect(description('completion.request')).toContain('run policy requiring verification');
 });
 it('plugin strictArgs refuse one-sided ranges and mixed comparison before the host sees them',async()=>{
  const seen:unknown[]=[];
  const fetchSpy=vi.spyOn(globalThis,'fetch').mockImplementation(async(_u,init)=>{seen.push(JSON.parse(String(init!.body)));return new Response(JSON.stringify({result:{}}),{status:200});});
  const before=hooks['tool.execute.before']!;
  const call=(tool:string,args:Record<string,unknown>)=>before({tool:managedToolId(tool),sessionID:'s',callID:'c'} as never,{args} as never);
  await expect(call('package.publish',{candidate:{ref:'r',start:1},extraction:'x'})).rejects.toThrow('denied: argument');
  await expect(call('verification.report',{judgment:'verified',mode:'reproduce',rationale:'r',sourceFlow:'s',comparison:{evidence:0,start:0,end:1,match:'exact'}})).rejects.toThrow('denied: argument');
  await expect(call('verification.report',{judgment:'verified',mode:'reproduce',rationale:'r',sourceFlow:'s',comparison:{evidence:0,end:1}})).rejects.toThrow('denied: argument');
  expect(seen).toHaveLength(0);
  await call('package.publish',{candidate:{ref:'r'},extraction:'x'});
  await call('verification.report',{judgment:'verified',mode:'reproduce',rationale:'r',sourceFlow:'s',comparison:{evidence:0,match:'line'}});
  expect(seen).toHaveLength(2);fetchSpy.mockRestore();
 });
});

// ---------------------------------------------------------------------------------------------------------------
// §2.1.2 strict ASCII whitespace and boundary facts.
describe('V4 strict ASCII whitespace',()=>{
 it('accepts only space, tab, LF and CR',()=>{
  for(let b=0;b<256;b++)expect(isAsciiWhitespace(b),String(b)).toBe([0x20,0x09,0x0a,0x0d].includes(b));
 });
 it('never trims NUL, vertical tab, form feed or UTF-8 U+00A0',()=>{
  expect(asciiTrimRange(Buffer.from([0x20,0,0x41,0,0x0a]))).toEqual([1,4]);
  expect(trimAsciiWhitespace(Buffer.from(' x '))).toEqual(Buffer.from(' x '));
  expect(trimAsciiWhitespace(Buffer.from([0x0b,0x41,0x0c]))).toEqual(Buffer.from([0x0b,0x41,0x0c]));
  expect(asciiTrimRange(Buffer.from(' \r\n\t'))).toEqual([4,4]);
 });
 it('flags interior newlines only on long candidates and keeps NUL edges out of the whitespace warning',()=>{
  const src={ref:'r',start:0,end:0,size:0,kind:'file' as const};
  const long=Buffer.from('line one of a long report\n'.repeat(4)),short=Buffer.from('a\nb');
  expect(candidateBoundaryFacts(long.subarray(0,long.length-1),src).containsNewline).toBe(true);
  expect(candidateBoundaryWarnings(candidateBoundaryFacts(long.subarray(0,long.length-1),src)).join('\n')).toContain('span multiple lines');
  expect(candidateBoundaryWarnings(candidateBoundaryFacts(short,src))).toEqual([]);
  const nul=candidateBoundaryFacts(Buffer.from([0,0x41,0]),src);expect(nul.leadingOrTrailingWhitespace).toBe(false);expect(nul).not.toHaveProperty('containsNewline');
 });
});

// ---------------------------------------------------------------------------------------------------------------
// Shared C-integration fixture (real files/jobs; SDK identity is a deterministic stub).
const SECRET='SECRET-TOKEN-V4';
async function fixture(opts:{judge?:CompletionJudge;requireVerification?:boolean}={}){
 const root=await mkdtemp(join(tmpdir(),'v4-delivery-'));const materialsDir=join(root,'X/materials');await mkdir(materialsDir,{recursive:true});await writeFile(join(materialsDir,'input.bin'),Buffer.from([0,255,13,10]));
 const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root',agent:sessionID.replace(/-\d+$/,'')}}),children:async()=>({data:[]}),messages:async()=>({data:[]}),abort:async()=>({data:true})}};
 const s=new ControlService({runId:'V4',client:client as never,redactions:[SECRET],...(opts.judge?{completionJudges:{X:opts.judge}}:{}),
  budget:{maxModelCalls:100,maxObservableTokens:100000,...(opts.requireVerification!==undefined?{requireVerification:opts.requireVerification}:{})},expiresAt:Date.now()+60000,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),
  challenges:[{id:'X',title:null,target:null,reachability:null,materials:[{name:'input.bin',sha256:createHash('sha256').update(Buffer.from([0,255,13,10])).digest('hex'),bytes:4}],materialsDir}]});
 services.push(s);s.bindRoot('root');let n=0;
 const exec=(sid:string,tool:string,args:object={})=>s.handle(sid,'tool.execute',{tool,args,callID:'p'+(++n)}) as Promise<any>;
 async function bind(sid:string,role:string,version?:string){await exec('root','challenge.assign',{role,challenge:'X',...(version?{version}:{})});const callID='t'+(++n);await s.handle('root','tool.before',{tool:'task',callID,args:{subagent_type:role,background:true}});await s.handle('root','tool.after',{tool:'task',callID,metadata:{sessionId:sid},output:'running'});await s.handle(sid,'chat.message',{agent:role});}
 await bind('domain-solver','domain-solver');
 const publish=async(path:string,data:Buffer|string)=>{const b=Buffer.from(data);await exec('domain-solver','workspace.write',{path,content:b.toString('base64'),encoding:'base64'});return exec('domain-solver','artifact.publish',{source:'file',path});};
 const pkg=async(args:Record<string,unknown>)=>exec('domain-solver','package.publish',args);
 const prepare=(sid:string,body:Record<string,unknown>)=>s.handle(sid,'context.prepare',body) as Promise<any>;
 const projection=(r:any)=>JSON.parse(String(r.text).slice(String(r.text).indexOf('\n')+1));
 return {root,s,exec,bind,publish,pkg,prepare,projection};
}
type F=Awaited<ReturnType<typeof fixture>>;
const manifestOf=async(f:F,version:string)=>JSON.parse(Buffer.from((await f.exec('domain-solver','package.read',{version,component:'manifest'})).data,'base64').toString());
const candidateOf=async(f:F,version:string)=>Buffer.from((await f.exec('domain-solver','package.read',{version,component:'candidate'})).data,'base64');

describe('V4 package.publish by the Domain Solver',()=>{
 it('omitted start/end trims only ASCII whitespace; files and premises default to []',async()=>{
  const f=await fixture();const a=await f.publish('work/c.txt',' \t flag{synthetic-abc}\r\n');
  const p=await f.pkg({candidate:{ref:a.ref},extraction:'whole line minus whitespace'});
  expect(await candidateOf(f,p.version)).toEqual(Buffer.from('flag{synthetic-abc}'));
  const m=await manifestOf(f,p.version);expect([m.candidate.start,m.candidate.end]).toEqual([3,22]);expect(m.files).toEqual([]);expect(m.premises).toEqual([]);expect(m.argv).toEqual([]);
  expect(p.warnings).toBeUndefined();
 });
 it('keeps NUL and non-ASCII spaces at the edges',async()=>{
  const f=await fixture();
  const nul=await f.publish('work/nul.bin',Buffer.from([0x0a,0,0x41,0,0x20]));
  expect(await candidateOf(f,(await f.pkg({candidate:{ref:nul.ref},extraction:'x'})).version)).toEqual(Buffer.from([0,0x41,0]));
  const nb=await f.publish('work/nb.txt',' A \n');
  expect(await candidateOf(f,(await f.pkg({candidate:{ref:nb.ref},extraction:'x'})).version)).toEqual(Buffer.from(' A '));
 });
 it('refuses whitespace-only sources and one-sided ranges without a partial package',async()=>{
  const f=await fixture();const ws=await f.publish('work/ws.txt',' \r\n\t ');const ok=await f.publish('work/ok.txt','abc');
  await expect(f.pkg({candidate:{ref:ws.ref},extraction:'x'})).rejects.toThrow('candidate package');
  await expect(f.pkg({candidate:{ref:ok.ref,start:0},extraction:'x'})).rejects.toThrow('candidate package');
  await expect(f.pkg({candidate:{ref:ok.ref,end:2},extraction:'x'})).rejects.toThrow('candidate package');
  expect(f.s.publicationSnapshot().filter(p=>p.source.kind==='package')).toHaveLength(0);
  const exact=await f.pkg({candidate:{ref:ok.ref,start:1,end:3},files:[],extraction:'x',premises:[]});expect(await candidateOf(f,exact.version)).toEqual(Buffer.from('bc'));
 });
 it('warns (non-blocking) when a long candidate spans lines',async()=>{
  const f=await fixture();const report=await f.publish('work/report.md','# Report\nThe answer was derived from the decoded table below.\nflag{x}\n');
  const p=await f.pkg({candidate:{ref:report.ref},extraction:'oops: whole report'});
  expect(p.version).toBeTypeOf('string');expect((p.warnings as string[]).join('\n')).toContain('span multiple lines');
 });
});

// ---------------------------------------------------------------------------------------------------------------
// §2.2 verifier auto-prepare and verification_target.
async function verifierReady(script:string,candidate:Buffer|string='flag{synthetic-v4}',extra:Record<string,unknown>={}){
 const f=await fixture();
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
  const spy=vi.spyOn((f.s as any).packages,'prepare').mockRejectedValueOnce(new Error('synthetic prepare failure'));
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
  const f=await fixture();f.s.bindings.set('bare',{sessionID:'bare',role:'verifier',parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now(),challengeId:'X'});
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
 const requests=(policy={})=>new CompletionRequests(mkdtempSync(join(tmpdir(),'v4-oracle-')),policy);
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
   const f=await fixture({judge:j,requireVerification});const c=await f.publish('work/c.txt','flag{synthetic-rv}');const p=await f.pkg({candidate:{ref:c.ref},extraction:'x'});
   if(requireVerification){await expect(f.exec('root','completion.request',{challenge:'X',version:p.version})).rejects.toThrow('verification required by run policy');expect(seen).toHaveLength(0);}
   else{expect((await f.exec('root','completion.request',{challenge:'X',version:p.version})).solved).toBe(true);expect(seen).toEqual([Buffer.from('flag{synthetic-rv}')]);}
  }
 });
 it('release profile accepts boolean requireVerification only and the schema documents it',async()=>{
  const base=JSON.parse(await readFile('config/release-profile.m1-opencode.example.json','utf8'));
  const path=join(await mkdtemp(join(tmpdir(),'v4-profile-')),'profile.json');
  const load=async(budget:Record<string,unknown>)=>{await writeFile(path,JSON.stringify({...base,budget:{...base.budget,...budget}}));return loadReleaseProfile(path);};
  await expect(load({requireVerification:true})).resolves.toMatchObject({budget:{requireVerification:true}});
  await expect(load({requireVerification:false})).resolves.toMatchObject({budget:{requireVerification:false}});
  await expect(load({requireVerification:'yes'})).rejects.toThrow('invalid budget.requireVerification');
  const schema=JSON.parse(await readFile('config/release-profile.schema.json','utf8'));
  expect(schema.properties.budget.properties.requireVerification.type).toBe('boolean');
 });
});

// ---------------------------------------------------------------------------------------------------------------
// §2.1.1 proposed-candidate reminder wording follows the disabled engineer role.
describe('V4 coordinator proposed-candidate reminder',()=>{
 function setup(disabledRoles?:readonly ('engineer')[]){
  const root=mkdtempSync(join(tmpdir(),'v4-warn-')),materials=join(root,'workspace/X/materials');mkdirSync(materials,{recursive:true});cleanups.push(()=>rmSync(root,{recursive:true,force:true}));
  const store=new ExperienceStore(join(root,'experience.sqlite'));cleanups.push(()=>store.close());
  const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root'}}),messages:async()=>({data:[]}),children:async()=>({data:[]}),abort:async()=>({data:true})}};
  const service=new ControlService({client:client as never,runId:'A',experienceStore:store,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),expiresAt:Date.now()+30*60000,
   budget:{maxModelCalls:50,maxObservableTokens:10000},...(disabledRoles?{disabledRoles}:{}),challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:materials}]});
  cleanups.push(()=>service.stopAll('test'));service.bindRoot('root');
  service.bindings.set('solver',{sessionID:'solver',role:'domain-solver',parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now(),challengeId:'X'});
  (service as any).executions.set('ex-solver',{ref:'ex-solver',childID:'solver',role:'domain-solver',state:'running',run:'A',parent:'root',challengeId:'X',delivered:true,source:{status:'conflict'}});
  let n=0;const call=(s:string,tool:string,args:Record<string,unknown>)=>service.handle(s,'tool.execute',{tool,callID:`c${++n}`,messageID:`m${n}`,args}) as Promise<any>;
  return {call};
 }
 const stop=(call:any)=>call('root','progress.note',{stage:'finalize',route:'stop_and_report',summary:'synthetic stop',challenge:'X'});
 it('asks the domain-solver to publish when engineer is disabled, keeps the engineer wording otherwise',async()=>{
  const off=setup(['engineer']);const c=await off.call('solver','recon.note',{slot:'candidate',text:'synthetic candidate'});
  const warned=(await stop(off.call)).warnings as string[];
  expect(warned).toContain(`X: proposed candidates [${c.id}] — have domain-solver publish a candidate package or withdraw them, or set skip_review_reason`);
  expect(warned.join('\n')).not.toContain('dispatch engineer');
  const on=setup();const d=await on.call('solver','recon.note',{slot:'candidate',text:'synthetic candidate'});
  expect((await stop(on.call)).warnings).toContain(`X: proposed candidates [${d.id}] — dispatch engineer, have domain-solver withdraw them, or set skip_review_reason`);
 });
});
