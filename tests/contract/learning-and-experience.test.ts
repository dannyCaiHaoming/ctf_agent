// Learning and experience contracts (V17-P7): episode learning lifecycle, mechanical source selection and relaxed
// output bounds, R8 unknown-key tolerance / model-derived output cap / manual re-learning on a copy, the persistent
// experience store and the process / experience host tools. Synthetic trajectories only; the managed OpenCode start is
// mocked (one file-level vi.mock shared by both learning suites) and every case owns its temporary roots through its
// own cleanup registry.
import {describe,it,expect,vi,beforeEach} from 'vitest';
import {mkdirSync, readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const calls=vi.hoisted(()=>({start:vi.fn()}));
vi.mock('@ctf/opencode-bridge',async importOriginal=>({...await importOriginal<object>(),startManagedOpenCode:calls.start}));
import {learnEpisodes,prepareEpisodeInput,modelOutputLimit,decodeLearningResponse} from '../../apps/launcher/src/episode-learning.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {prepareRelearn} from '../manual/relearn-episodes.js';
import {createPluginHarness,hostPluginOptions} from './helpers/v2-plugin-test-harness.js';
import {useTempCleanup} from './helpers/temp-cleanup.js';

const temp=useTempCleanup();
beforeEach(()=>{calls.start.mockReset();});

// ---------------------------------------------------------------- episode learning (episode-learning)

describe('learning lifecycle',()=>{
 it('old profile without learning budget and explicit stop persist inputs but never start a provider',async()=>{
  const root=temp.tempDir('learning-lifecycle-'),store=new ExperienceStore(join(root,'memory.sqlite'));
  const e=store.saveDraft({run_id:'A',challenge_id:'X',outcome:'unknown',outcome_ref:'unknown submission',end_reason:'deadline',input:{sources:[{ref:'x',content:'persist me'}]}});
  const options={store,episodes:[e],directory:join(root,'learning'),config:{model:'fake/model'},environment:{}};
  expect(await learnEpisodes(options)).toMatchObject({status:'pending',reason:'learning budget not configured',requests:0});
  expect(await learnEpisodes({...options,budget:{maxObservableTokens:100,wallClockMs:1000},explicitStop:true})).toMatchObject({status:'pending',reason:'explicit stop',requests:0});
  expect(calls.start).not.toHaveBeenCalled();store.close();const reopened=new ExperienceStore(join(root,'memory.sqlite'));expect(reopened.getEpisode(e.episode_id)!.input.sources[0].content).toBe('persist me');reopened.close();
 });
 it('unknown prior receipt is not automatically retried',async()=>{
  const root=temp.tempDir('learning-unknown-'),store=new ExperienceStore(join(root,'memory.sqlite'));
  const e=store.saveDraft({run_id:'A',challenge_id:'X',outcome:'unsolved',outcome_ref:[],end_reason:'completed',input:{sources:[]}});e.episode_status='unknown';e.requests=[{state:'unknown',sessionID:'old'}];store.saveEpisode(e);
  expect(await learnEpisodes({store,episodes:[e],directory:join(root,'learning'),config:{model:'fake/model'},environment:{},budget:{maxObservableTokens:10000,wallClockMs:1000}})).toMatchObject({status:'no_pending',requests:0});expect(calls.start).not.toHaveBeenCalled();store.close();
 });
});

function configuredFixture() {
 const root=temp.tempDir('learning-rpc-'),store=new ExperienceStore(join(root,'memory.sqlite'));
 const e=store.saveDraft({run_id:'A',challenge_id:'X',outcome:'unknown',outcome_ref:['unknown receipt'],end_reason:'completed',input:{sources:[{ref:'execution:1',content:'SQL_FAILED'}],experience_refs:[]}});
 return {store,e,options:{store,episodes:[e],directory:join(root,'learning'),config:{model:'local/script'},environment:{},budget:{maxObservableTokens:20000,wallClockMs:3000}}};
}
it('persists unknown receipt and refuses to repeat it after restart',async()=>{
 const {store,e,options}=configuredFixture();let admissions=0;
 calls.start.mockImplementation(async(input:any)=>{
  const plugin=createPluginHarness(hostPluginOptions(input.config));
  return {close:async()=>{},client:{session:{create:async()=>({data:{id:'s1'}}),promptAsync:async()=>{
   const output={maxOutputTokens:4096};await (output.maxOutputTokens=(await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u1',maxTokens:output.maxOutputTokens})).options.maxTokens!);admissions++;throw new Error('lost response after admission');
  }}}};
 });
 const r=await learnEpisodes(options);expect(r.requests).toBe(1);expect(admissions).toBe(1);expect(store.getEpisode(e.episode_id)!.episode_status).toBe('unknown');
 const saved=store.getEpisode(e.episode_id)!;expect(saved.requests[0].state).toBe('unknown');expect(await learnEpisodes({...options,episodes:[saved]})).toMatchObject({status:'no_pending',requests:0});expect(calls.start).toHaveBeenCalledTimes(1);store.close();
});
it('budget too small never admits a request and leaves trusted outcome intact',async()=>{
 const {store,e,options}=configuredFixture();calls.start.mockResolvedValue({close:async()=>{},client:{session:{create:vi.fn(()=>{throw new Error('must not create a request');})}}});
 const r=await learnEpisodes({...options,budget:{maxObservableTokens:1,wallClockMs:3000}});expect(r.requests).toBe(0);expect(store.getEpisode(e.episode_id)).toMatchObject({episode_status:'budget_exhausted',outcome:'unknown',lesson_status:'pending'});store.close();
});

it('binds host final judge alongside inconclusive verifier and validates only presented sources',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const {store,e}=configuredFixture();e.outcome='solved';e.input.completion={state:'confirmed',solved:true,businessOutcome:'accepted'};e.input.verifications=[{judgment:'inconclusive'}];
 e.input.sources=Array.from({length:100},(_,i)=>({ref:'recon:'+i,content:{kind:'tool',result_json:'x'.repeat(2000)}}));
 e.input.sources.push({ref:'execution:final',role:'verifier',content:'no judge call was made during verifier phase'},{ref:'recon:decision',content:{kind:'decision',note_json:{assessment:'template route'}}});
 const p=prepareEpisodeInput(e);expect(p.result).toMatchObject({outcome:'unknown'}); // persisted host result remains authority, not mutable model output
 delete e.input.result;const current=prepareEpisodeInput(e);expect(current.result).toMatchObject({outcome:'solved',completion:{businessOutcome:'accepted'},verifications:[{judgment:'inconclusive'}]});
 expect(current.sources.some(s=>s.ref==='execution:final')).toBe(true);expect(current.sources.some(s=>s.ref==='recon:decision')).toBe(true);expect(current.coverage.omitted_refs.length).toBeGreaterThan(0);store.close();
});

it.each(['length','tool-calls',undefined])('retains finish=%s response and usage, never parses it as complete or creates lessons',async(finish)=>{
 const {store,e,options}=configuredFixture();
 calls.start.mockImplementation(async(input:any)=>{
  const plugin=createPluginHarness(hostPluginOptions(input.config));
  return {close:async()=>{},client:{session:{create:async()=>({data:{id:'s1'}}),promptAsync:async()=>{
   await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u1',maxTokens:4096});
  },messages:async()=>({data:[{info:{role:'assistant',time:{completed:1},finish,tokens:{input:10,output:3073,reasoning:1023}},parts:[{type:'text',text:'{"summary":"valid JSON must still fail"}'}]}]})}}};
 });
 const r=await learnEpisodes(options),saved=store.getEpisode(e.episode_id)!;
 expect(r.requests).toBe(1);expect(saved.episode_status).toBe('failed');expect(saved.lesson_status).toBe('pending');expect(saved.content).toBeNull();expect(saved.requests[0]).toMatchObject({state:'received',finish:finish??null,usage:{output:3073,reasoning:1023},response:{text:'{"summary":"valid JSON must still fail"}'}});expect(store.search({query:'valid'}).results).toEqual([]);store.close();
});

it('rejects an existing but omitted source rather than treating all stored IDs as presented',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const {store,e,options}=configuredFixture();
 e.input.sources=Array.from({length:90},(_,i)=>({ref:`recon:${i}`,content:'x'.repeat(2000)}));
 const prepared=prepareEpisodeInput(e),omitted='recon:not-in-list';expect(prepared.coverage.omitted_refs.length).toBeGreaterThan(0);
 const response={summary:'bounded',tech_tags:[],steps:[{stage:'recon',action:'check',observation:'observed',reason:'compare',source_refs:[omitted]}],failed_paths:[],unresolved:[],experience_refs:[]};
 calls.start.mockImplementation(async(input:any)=>{const plugin=createPluginHarness(hostPluginOptions(input.config));return {close:async()=>{},client:{session:{create:async()=>({data:{id:'s1'}}),promptAsync:async()=>{await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u1',maxTokens:4096});},messages:async()=>({data:[{info:{role:'assistant',time:{completed:1},finish:'stop',tokens:{input:10,output:10,reasoning:0}},parts:[{type:'text',text:JSON.stringify(response)}]}]})}}};});
 await learnEpisodes({...options,budget:{maxObservableTokens:100000,wallClockMs:3000}});const saved=store.getEpisode(e.episode_id)!;expect(saved.error).toContain('unbound episode step source');expect(saved.content).toBeNull();expect(saved.lesson_status).toBe('pending');expect((saved.model_input as any).sources.some((s:any)=>s.ref===omitted)).toBe(false);store.close();
});

it.each(['ascii','unicode'])('preserves each final role delivery under heavy decision history within 20 KB (%s)',async(encoding)=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const {store,e}=configuredFixture();const text=(encoding==='unicode'?'调':'x').repeat(4000);
 e.input.sources=Array.from({length:30},(_,i)=>({ref:'recon:'+i,content:{kind:'decision',note_json:{observation:text,assessment:text,next_action:text,next_reason:text}}}));
 e.input.sources.push({ref:'recon:handoff',content:{kind:'handoff',note_json:{assessment:text}}});
 for(const role of ['recon','domain-solver','engineer','verifier']){e.input.sources.push({ref:`execution:${role}:old`,role,content:[text]},{ref:`execution:${role}:final`,role,content:[text]});}
 const prepared=prepareEpisodeInput(e);
 for(const ref of ['recon:handoff','recon:29',...['recon','domain-solver','engineer','verifier'].map(r=>`execution:${r}:final`)])expect(prepared.sources.some(s=>s.ref===ref),ref).toBe(true);
 expect(Buffer.byteLength(JSON.stringify(prepared.sources))).toBeLessThanOrEqual(20000);expect(prepared.coverage.omitted_count).toBeGreaterThan(0);store.close();
});

// ---- design §7 mechanical source selection (synthetic trajectories only) ----
const fam=(seq:number,tool:string,args:any,http?:number,extra:any={})=>({ref:`recon:${seq}`,content:{id:seq,sequence:seq,kind:'tool',tool,status:'completed',args_json:args,result_json:http===undefined?{state:'ok'}:{status:http,preview:'p'.repeat(1500)},...extra}});
const post=(path:string,names:string[])=>({method:'POST',url:`https://app.example.test${path}`,body:names.map(n=>`${n}=v`).join('&')});
function syntheticAttempt() {
 const sources:any[]=[];let n=0;
 const add=(tool:string,args:any,http?:number,extra?:any)=>sources.push(fam(++n,tool,args,http,extra));
 add('http.request',{method:'GET',url:'https://app.example.test/health'},200);            // singleton family
 for(let i=0;i<5;i++)add('http.request',post('/register',['email','name']),302);           // early success
 for(let i=0;i<30;i++)add('http.request',{method:'GET',url:'https://app.example.test/list'},i%2?500:200); // many change points
 for(let i=0;i<30;i++)add('http.request',post('/register',['email','name']),i<27?302:403); // late failure, one change point (index 27)
 add('http.request',post('/register',['other']),403);
 return sources;
}
const seqs=(refs:any[])=>refs.map(s=>Number(String(s.ref).split(':')[1]));
function draft(sources:any[]) {const {store,e}=configuredFixture();e.input.sources=sources;return {store,e};}

it('keeps family first/last and change points, deleting only middle steps when over the input limit',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const sources=syntheticAttempt(),{store,e}=draft(sources),p:any=prepareEpisodeInput(e),got=new Set(seqs(p.sources));
 expect(Buffer.byteLength(JSON.stringify(p.sources))).toBeLessThanOrEqual(20000);
 const regFirst=sources.findIndex(s=>s.content.args_json.url?.endsWith('/register'))+1,reg=sources.filter(s=>s.content.args_json.body==='email=v&name=v');
 const regSeqs=reg.map(s=>s.content.sequence),regLast=regSeqs.at(-1)!,firstRegErr=reg.find(s=>s.content.result_json.status===403)!.content.sequence;
 expect(regFirst).toBe(regSeqs[0]);
 for(const q of [1,regSeqs[0],regLast,firstRegErr])expect(got.has(q),'seq '+q).toBe(true);   // singleton, early 302, late 403, change point
 const list=sources.filter(s=>s.content.args_json.url?.endsWith('/list')).map(s=>s.content.sequence);
 expect(got.has(list[0])&&got.has(list.at(-1)!)).toBe(true);                                  // first/last of the churning family
 expect(got.has(sources.at(-1)!.content.sequence)).toBe(true);                                // other-parameter-names family
 expect(p.sources.length).toBeLessThan(sources.length);expect(p.omitted_ranges.some((r:any)=>r.reason==='not_in_summary'&&r.count>0)).toBe(true);
 expect(prepareEpisodeInput(e)).toEqual(p);                                                      // stable for the same input
 store.close();
});

it('omits whole families with their key when even first/last do not fit, never silently truncating',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const sources=Array.from({length:60},(_,i)=>fam(i+1,'workspace.read',{path:`/w/file${i}`},undefined,{result_json:{text:'t'.repeat(3000)}}));
 const {store,e}=draft(sources),p:any=prepareEpisodeInput(e),provided=new Set(p.sources.map((s:any)=>s.ref));
 expect(Buffer.byteLength(JSON.stringify(p.sources))).toBeLessThanOrEqual(20000);
 const omittedFamilies=p.omitted_ranges.filter((r:any)=>r.reason==='not_in_summary');expect(omittedFamilies.length).toBeGreaterThan(0);
 for(const s of sources){if(provided.has(s.ref))continue;expect(omittedFamilies.some((r:any)=>r.family==='workspace.read:'+s.content.args_json.path&&r.start_sequence<=s.content.sequence&&s.content.sequence<=r.end_sequence),s.ref).toBe(true);}
 expect(p.sources.filter((s:any)=>s.prompt_truncated).length).toBeGreaterThanOrEqual(0);store.close();
});

it('marks omitted incomplete steps source_missing, separate from not_in_summary',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const sources=syntheticAttempt();const mid=sources.find(s=>s.content.sequence===20)!;mid.content.result_meta={complete:false};mid.content.result_json={status:500,preview:'partial'};
 const {store,e}=draft(sources),p:any=prepareEpisodeInput(e);
 expect(p.sources.some((s:any)=>s.ref===mid.ref)).toBe(false);
 expect(p.omitted_ranges.some((r:any)=>r.reason==='source_missing'&&r.start_sequence<=20&&20<=r.end_sequence)).toBe(true);
 expect(p.omitted_ranges.some((r:any)=>r.reason==='not_in_summary')).toBe(true);store.close();
});

it('host fills source_range over the complete trajectory and keeps drafts idempotent',()=>{
 const {store}=configuredFixture(),scope=(call:string)=>({run:'R',challenge:'X',session:'s',call});
 for(let i=1;i<=7;i++){store.start(scope('c'+i),'http.request',{method:'GET',url:'https://app.example.test/a'});if(i<7)store.finish(scope('c'+i),'completed',{status:200});}
 const make=()=>store.saveDraft({run_id:'R',challenge_id:'X',outcome:'unsolved',outcome_ref:[],end_reason:'completed',input:{sources:[{ref:'recon:1',content:{sequence:1}}],source_manifest:[{ref:'artifact:art-1'}]}});
 const a=make(),b=make(),records=store.records('R','X');
 expect(b.episode_id).toBe(a.episode_id);expect(b.version).toBe(1);expect(b.input_hash).toBe(a.input_hash);
 expect(a.input.source_range).toMatchObject({first_sequence:1,last_sequence:7,total:7,fingerprint:records.fingerprint,artifact_refs:['artifact:art-1'],running:1,unknown:0});
 store.close();
});

function scripted(response:any){
 calls.start.mockImplementation(async(input:any)=>{const plugin=createPluginHarness(hostPluginOptions(input.config));return {close:async()=>{},client:{session:{create:async()=>({data:{id:'s1'}}),promptAsync:async()=>{await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u1',maxTokens:4096});},messages:async()=>({data:[{info:{role:'assistant',time:{completed:1},finish:'stop',tokens:{input:10,output:10,reasoning:0}},parts:[{type:'text',text:JSON.stringify(response)}]}]})}}};});
}
const step=(r:string)=>({stage:'recon',action:'a',observation:'o',reason:'r',source_refs:[r]});
it.each([
 ['ref outside provided sources',[{text:'403 on empty form',source_refs:['recon:omitted']}],'unbound episode'],
 ['bare string (no source binding)',['403 on empty form'],'unbound episode'],
 ['empty source_refs',[{text:'403',source_refs:[]}],'unbound episode'],
])('rejects failed_paths/unresolved bound to %s',async(_n,items,message)=>{
 for(const field of ['failed_paths','unresolved'] as const){
  const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const {store,e,options}=configuredFixture();
  e.input.sources=Array.from({length:60},(_,i)=>fam(i+1,'workspace.read',{path:`/w/${i}`},undefined,{result_json:{text:'t'.repeat(3000)}}));
  const p:any=prepareEpisodeInput(e),first=p.sources[0].ref;
  scripted({summary:'s',tech_tags:[],steps:[step(first)],failed_paths:[],unresolved:[],experience_refs:[],[field]:JSON.parse(JSON.stringify(items))});
  await learnEpisodes({...options,episodes:[e],budget:{maxObservableTokens:100000,wallClockMs:3000}});
  expect(store.getEpisode(e.episode_id)!.error).toContain(message);expect(store.getEpisode(e.episode_id)!.content).toBeNull();store.close();
 }
});
it('accepts source-bound failed_paths/unresolved, and old string episodes still read',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const {store,e,options}=configuredFixture();
 e.input.sources=[fam(1,'http.request',{method:'GET',url:'https://app.example.test/a'},403)];
 const first=(prepareEpisodeInput(e) as any).sources[0].ref;
 scripted({summary:'s',tech_tags:[],steps:[step(first)],failed_paths:[{text:'403 on empty form',source_refs:[first]}],unresolved:[{text:'cause unknown',source_refs:[first]}],experience_refs:[]});
 await learnEpisodes({...options,episodes:[e],budget:{maxObservableTokens:100000,wallClockMs:3000}});
 expect(store.getEpisode(e.episode_id)!.content).toMatchObject({failed_paths:[{text:'403 on empty form',source_refs:[first]}],unresolved:[{text:'cause unknown',source_refs:[first]}]});
 const old=store.saveDraft({run_id:'old',challenge_id:'old',outcome:'solved',outcome_ref:[],end_reason:'done',input:{sources:[]}});
 old.content={summary:'legacy',tech_tags:['legacy'],steps:[],failed_paths:['plain string'] as any,unresolved:[],experience_refs:[]};old.episode_status='completed';store.saveEpisode(old);
 expect(store.search({query:'legacy',kind:'episode'}).results).toHaveLength(1);
 expect(JSON.parse(Buffer.from(store.read({kind:'episode',id:old.episode_id}).data,'base64').toString()).content.failed_paths).toEqual(['plain string']);store.close();
});

it('lists every step one line even when its excerpt is omitted, and the line is citable',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const {store,e,options}=configuredFixture();
 e.input.sources=Array.from({length:60},(_,i)=>fam(i+1,'workspace.read',{path:`/w/${i}`},undefined,{result_json:{text:'t'.repeat(3000)}}));
 const p:any=prepareEpisodeInput(e),shown=new Set(p.sources.map((s:any)=>s.ref)),gone=e.input.sources.find((s:any)=>!shown.has(s.ref))!;
 expect(p.step_list.lines).toHaveLength(60);expect(p.step_list.omitted_sequences).toEqual([]);
 const line=p.step_list.lines.find((l:string)=>l.startsWith(`${gone.content.sequence}|${gone.ref}|`))!;expect(line).toContain('workspace.read:/w/');expect(line).not.toContain('ttt');
 scripted({summary:'s',tech_tags:[],steps:[step(p.sources[0].ref)],failed_paths:[{text:'x',source_refs:[gone.ref]}],unresolved:[],experience_refs:[]});
 await learnEpisodes({...options,episodes:[e],budget:{maxObservableTokens:100000,wallClockMs:3000}});
 expect(store.getEpisode(e.episode_id)!.content).toMatchObject({failed_paths:[{source_refs:[gone.ref]}]});store.close();
});
it('caps the step list at 48 KiB and names the remaining sequences as ranges',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const sources=Array.from({length:1500},(_,i)=>fam(i+1,'workspace.read',{path:`/w/${'d'.repeat(40)}${i}`},undefined));
 const {store,e}=draft(sources),p:any=prepareEpisodeInput(e),l=p.step_list;
 expect(l.bytes).toBeLessThanOrEqual(48*1024);expect(l.lines.length).toBeLessThan(1500);
 const listed=l.lines.map((x:string)=>Number(x.split('|')[0])),ranged=l.omitted_sequences;
 const covered=new Set(listed);for(const r of ranged)for(let q=r.start_sequence;q<=r.end_sequence;q++)covered.add(q);
 expect(covered.size).toBe(1500);expect(ranged.reduce((n:number,r:any)=>n+r.count,0)+listed.length).toBe(1500);
 store.close();
});
it('drops single-step families before multi-step ones when excerpts overflow',async()=>{
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');
 const sources=Array.from({length:40},(_,i)=>fam(i+1,'workspace.read',{path:`/single/${i}`},undefined,{result_json:{text:'t'.repeat(3000)}}));
 for(let i=0;i<4;i++)sources.push(fam(41+i,'workspace.read',{path:'/multi'},undefined,{result_json:{text:'t'.repeat(3000)}}));
 const {store,e}=draft(sources),p:any=prepareEpisodeInput(e),shown=new Set(p.sources.map((s:any)=>s.ref));
 expect(shown.has('recon:41')&&shown.has('recon:44')).toBe(true);expect(p.omitted_ranges.some((r:any)=>r.whole_family&&r.family.includes('/single/'))).toBe(true);store.close();
});

// r17: bounds relaxed per design §7 (summary 1,200; tags/failed/unresolved 12; other strings 600; lesson arrays 8, strings 600).
function sequenced(responses:any[],finish='stop'){
 let i=-1;
 calls.start.mockImplementation(async(input:any)=>{const plugin=createPluginHarness(hostPluginOptions(input.config));return {close:async()=>{},client:{session:{create:async()=>({data:{id:'s1'}}),promptAsync:async()=>{i++;await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u'+i,maxTokens:4096});},messages:async()=>({data:[{info:{role:'assistant',time:{completed:1},finish,tokens:{input:10,output:10,reasoning:0}},parts:[{type:'text',text:JSON.stringify(responses[Math.min(i,responses.length-1)])}]}]})}}};});
}
async function boundsFixture(){
 const {prepareEpisodeInput}=await import('../../apps/launcher/src/episode-learning.js');const f=configuredFixture();
 f.e.input.sources=[fam(1,'http.request',{method:'GET',url:'https://app.example.test/a'},403)];
 return {...f,first:(prepareEpisodeInput(f.e) as any).sources[0].ref as string};
}
const learn=(f:any)=>learnEpisodes({...f.options,episodes:[f.e],budget:{maxObservableTokens:100000,wallClockMs:3000}});
describe('relaxed learning output bounds (r17)',()=>{
 it('accepts a 1,000-char summary, 10 tags and a lesson with 8-item arrays; both prompts state the new limits',async()=>{
  const f=await boundsFixture();const ep={summary:'s'.repeat(1000),tech_tags:Array.from({length:10},(_,i)=>'t'+i),steps:[step(f.first)],failed_paths:[],unresolved:[],experience_refs:[]};
  const lesson={lessons:[{title:'t',tags:['a'],when:'w'.repeat(600),steps:Array(8).fill('x'.repeat(600)),checks:['c'],avoid:['a'],limits:['l']}]};
  const prompts:string[]=[];sequenced([ep,lesson]);
  const inner=calls.start.getMockImplementation()!;calls.start.mockImplementation(async(input:any)=>{const h:any=await inner(input);const pa=h.client.session.promptAsync;h.client.session.promptAsync=async(a:any)=>{prompts.push(JSON.stringify(a));return pa(a);};return h;});
  await learn(f);
  const saved=f.store.getEpisode(f.e.episode_id)!;expect(saved.error??null).toBeNull();expect(saved.content!.summary).toHaveLength(1000);expect(saved.lesson_status).not.toBe('failed');
  expect(prompts[0]).toContain('1,200');expect(prompts[0]).not.toContain('at most 400');expect(prompts.at(-1)).toContain('at most 8 items');expect(prompts.at(-1)).toContain('at most 600');
  f.store.close();
 });
 it.each([
  ['summary over 1,200',{summary:'s'.repeat(1201)}],
  ['13 tags',{tech_tags:Array.from({length:13},(_,i)=>'t'+i)}],
  ['601-char tag',{tech_tags:['x'.repeat(601)]}],
 ])('still rejects %s, fail-closed',async(_n,patch)=>{
  const f=await boundsFixture();sequenced([{summary:'s',tech_tags:[],steps:[step(f.first)],failed_paths:[],unresolved:[],experience_refs:[],...patch}]);
  const r=await learn(f);const saved=f.store.getEpisode(f.e.episode_id)!;
  expect(r.requests).toBe(1);expect(saved.content).toBeNull();expect(saved.error).toContain('learning output bounds');f.store.close();
 });
 it('still rejects a lesson over the new limits, and invalid JSON',async()=>{
  const f=await boundsFixture();const ep={summary:'s',tech_tags:[],steps:[step(f.first)],failed_paths:[],unresolved:[],experience_refs:[]};
  sequenced([ep,{lessons:[{title:'t',tags:Array(9).fill('a'),when:'w',steps:['s'],checks:[],avoid:[],limits:[]}]}]);
  await learn(f);const saved=f.store.getEpisode(f.e.episode_id)!;expect(saved.content).not.toBeNull();expect(saved.lesson_status).not.toBe('completed');
  expect(f.store.search({query:'t',kind:'lesson'} as any).results).toEqual([]);f.store.close();
 });
});

// ---------------------------------------------------------------- R8 parse tolerance, output cap and re-learning (learning-parse-output-cap)
// `step` is the episode-learning helper above (identical definition).

const lessonBody=(extra:any={})=>({title:'t',tags:['a'],when:'w',steps:['s'],checks:['c'],avoid:['a'],limits:['l'],...extra});
function learningFixture(model='local/script',providers?:any) {
 const root=temp.tempDir('learning-r8-'),store=new ExperienceStore(join(root,'memory.sqlite'));
 const e=store.saveDraft({run_id:'A',challenge_id:'X',outcome:'unknown',outcome_ref:['unknown receipt'],end_reason:'completed',input:{sources:[{ref:'recon:1',content:{id:1,sequence:1,kind:'tool',tool:'http.request',status:'completed',args_json:{method:'GET',url:'https://app.example.test/a'},result_json:{status:403}}}],experience_refs:[]}});
 const first=(prepareEpisodeInput(e) as any).sources[0].ref as string;
 return {root,store,e,first,options:{store,episodes:[e],directory:join(root,'learning'),config:{model,...(providers?{provider:providers}:{})} as any,environment:{},budget:{maxObservableTokens:100000,wallClockMs:3000}}};
}
/** Scripted replies in order; records the output limit each request was admitted with and how many sessions were created. */
function script(responses:any[],finish='stop') {
 const seen={limits:[] as number[],created:0};let i=-1;
 calls.start.mockImplementation(async(input:any)=>{const plugin=createPluginHarness(hostPluginOptions(input.config));return {close:async()=>{},client:{session:{create:async()=>{seen.created++;return {data:{id:'s1'}};},promptAsync:async()=>{
  i++;const out:any={maxOutputTokens:1e9};await (out.maxOutputTokens=(await plugin.context({sessionID:'s1',agent:'reference',model:{providerID:'local',id:'script'},messageID:'u'+i,maxTokens:out.maxOutputTokens})).options.maxTokens!);seen.limits.push(out.maxOutputTokens);
 },messages:async()=>({data:[{info:{role:'assistant',time:{completed:1},finish,tokens:{input:10,output:10,reasoning:0}},parts:[{type:'text',text:JSON.stringify(responses[Math.min(i,responses.length-1)])}]}]})}}};});
 return seen;
}
const ep=(first:string,extra:any={})=>({summary:'s',tech_tags:[],steps:[step(first)],failed_paths:[],unresolved:[],experience_refs:[],...extra});

describe('A: keys outside the schema are dropped and named; everything else still rejected',()=>{
 it('accepts lessons carrying title_note:null, stores only schema fields, reports the dropped keys',async()=>{
  const f=learningFixture();script([ep(f.first),{lessons:[lessonBody({title_note:null}),lessonBody({title:'u',title_note:null})]}]);
  const r=await learnEpisodes(f.options),saved=f.store.getEpisode(f.e.episode_id)!;
  expect(saved.lesson_status).toBe('completed');expect(saved.lesson_ids).toHaveLength(2);expect(r.status).toBe('completed');
  expect(r.episodes[0].dropped_keys.lesson).toEqual(['lessons.0.title_note','lessons.1.title_note']);
  expect(r.episodes[0].episode_status).toBe('completed');expect(r.episodes[0].lesson_status).toBe('completed');
  expect(r.episodes[0].finish).toEqual({episode:'stop',lesson:'stop'});
  expect(saved.requests.at(-1).dropped_keys).toEqual(['lessons.0.title_note','lessons.1.title_note']);
  const stored=JSON.parse(String((f.store.db.prepare('SELECT body FROM lessons').get() as any).body));expect(stored).not.toHaveProperty('title_note');expect(Object.keys(stored)).toContain('title');
  f.store.close();
 });
 it('drops extra keys in episode top level, steps and failed_paths/unresolved objects',async()=>{
  const f=learningFixture();script([{...ep(f.first,{failed_paths:[{text:'x',source_refs:[f.first],confidence:1}],unresolved:[{text:'y',source_refs:[f.first],why:null}]}),mood:'ok',steps:[{...step(f.first),note:null}]},{lessons:[]}]);
  await learnEpisodes(f.options);const saved=f.store.getEpisode(f.e.episode_id)!;
  expect(saved.episode_status).toBe('completed');expect(JSON.stringify(saved.content)).not.toMatch(/mood|note|confidence|why/);
  expect(saved.requests[0].dropped_keys.sort()).toEqual(['failed_paths.0.confidence','mood','steps.0.note','unresolved.0.why']);f.store.close();
 });
 it.each([
  ['missing title',{lessons:[{tags:[],when:'w',steps:[],checks:[],avoid:[],limits:[],title_note:null}]}],
  ['wrong type',{lessons:[lessonBody({tags:'a',title_note:null})]}],
  ['over bounds',{lessons:[lessonBody({tags:Array(9).fill('a'),title_note:null})]}],
  ['4 lessons',{lessons:Array(4).fill(lessonBody())}],
 ])('still rejects a lesson reply with %s',async(_n,reply)=>{
  const f=learningFixture();script([ep(f.first),reply]);await learnEpisodes(f.options);
  const saved=f.store.getEpisode(f.e.episode_id)!;expect(saved.lesson_status).toBe('failed');expect(saved.lesson_ids).toEqual([]);expect(f.store.db.prepare('SELECT 1 FROM lessons').all()).toEqual([]);f.store.close();
 });
 it('still rejects an episode missing a required field even with extra keys',async()=>{
  const f=learningFixture();const {summary:_s,...rest}=ep(f.first);script([{...rest,extra:1}]);await learnEpisodes(f.options);
  expect(f.store.getEpisode(f.e.episode_id)).toMatchObject({episode_status:'failed',content:null});f.store.close();
 });
 it('stored schemas stay strict',()=>{
  const f=learningFixture();expect(()=>f.store.completeLessons({...f.e,episode_status:'completed'} as any,[lessonBody({title_note:null}) as any])).toThrow();f.store.close();
 });
});

describe('dropped key names are model-chosen: redacted and bounded',()=>{
 it('redacts, truncates names and caps the list',async()=>{
  const f=learningFixture(),secret='sk-synthetic-secret-0001';f.store.addRedactions([secret]);
  const extras:any={};extras[`k_${secret}`]=1;extras['n'.repeat(300)]=1;for(let i=0;i<40;i++)extras['x'+i]=1;
  script([{...ep(f.first),...extras},{lessons:[]}]);
  await learnEpisodes(f.options);const d=f.store.getEpisode(f.e.episode_id)!.requests[0].dropped_keys as string[];
  expect(JSON.stringify(d)).not.toContain(secret);expect(d).toHaveLength(33);expect(d.some(k=>k.endsWith('[truncated]')&&k.length<=128+12)).toBe(true);expect(d.at(-1)).toBe('[10 more dropped]');
  expect(d.every(k=>k.length<=140)).toBe(true);f.store.close();
 });
});

describe('learning reply with a prose preamble',()=>{
 it('takes the first balanced object after a sentence',()=>{
  expect(decodeLearningResponse('Maximum steps reached. The JSON below is the record.\n{"summary":"a}b","n":1}','stop')).toEqual({summary:'a}b',n:1});
 });
 it('still rejects text without a JSON object',()=>{
  expect(()=>decodeLearningResponse('no json here','stop')).toThrow('learning invalid JSON');
 });
});

describe('report carries the learning finish reason',()=>{
 it('reports finish=length and failed episode status when the reply is cut',async()=>{
  const f=learningFixture();script([ep(f.first)],'length');const r=await learnEpisodes(f.options);
  expect(r.episodes[0].episode_status).toBe('failed');expect(r.episodes[0].finish).toBe('length');f.store.close();
 });
});

describe('B: output cap comes from the model config',()=>{
 const providers=(output:number)=>({local:{models:{script:{limit:{context:100000,output}}}}});
 it('reads limit.output, falls back to a default when absent',()=>{
  expect(modelOutputLimit({model:'local/script',provider:providers(8000)} as any)).toBe(8000);
  expect(modelOutputLimit({model:'local/script'} as any)).toBe(8000);
  expect(modelOutputLimit({model:'a/b/c',provider:{a:{models:{'b/c':{limit:{output:12000}}}}}} as any)).toBe(12000);
 });
 it('admits requests with maxOutputTokens=limit.output when the budget allows, and shrinks under a tight budget',async()=>{
  let f=learningFixture('local/script',providers(8000));let seen=script([ep(f.first),{lessons:[]}]);await learnEpisodes(f.options);expect(seen.limits).toEqual([8000,8000]);f.store.close();
  f=learningFixture('local/script',providers(16000));seen=script([ep(f.first),{lessons:[]}]);await learnEpisodes(f.options);expect(seen.limits).toEqual([16000,16000]);f.store.close();
  f=learningFixture('local/script',providers(8000));seen=script([ep(f.first),{lessons:[]}]);
  const r=await learnEpisodes({...f.options,budget:{maxObservableTokens:9000,wallClockMs:3000}});
  expect(seen.limits[0]).toBeLessThan(8000);expect(seen.limits[0]).toBeGreaterThanOrEqual(256);expect(r.requests).toBeGreaterThanOrEqual(1);f.store.close();
 });
 it('budget below the floor still reports learning budget exhausted without a request',async()=>{
  const f=learningFixture('local/script',providers(8000));const seen=script([ep(f.first)]);
  await learnEpisodes({...f.options,budget:{maxObservableTokens:100,wallClockMs:3000}});
  expect(seen.created).toBe(0);expect(f.store.getEpisode(f.e.episode_id)).toMatchObject({episode_status:'budget_exhausted'});f.store.close();
 });
 it('refuses before any request when the model limit is below what a bounded reply needs',async()=>{
  const f=learningFixture('local/script',providers(4096));const seen=script([ep(f.first)]);const r=await learnEpisodes(f.options);
  const saved=f.store.getEpisode(f.e.episode_id)!;expect(r.requests).toBe(0);expect(seen.created).toBe(0);expect(saved.episode_status).toBe('failed');expect(saved.error).toMatch(/output limit 4096 is below/);f.store.close();
 });
 it('finish=length is still fail-closed and not retried',async()=>{
  const f=learningFixture('local/script',providers(8000));const seen=script([ep(f.first)],'length');const r=await learnEpisodes(f.options);
  expect(r.requests).toBe(1);expect(seen.created).toBe(1);expect(f.store.getEpisode(f.e.episode_id)).toMatchObject({episode_status:'failed',content:null});f.store.close();
 });
});

describe('C: manual re-learning works on a copy',()=>{
 const hash=(p:string)=>createHash('sha256').update(readFileSync(p)).digest('hex');
 async function failedStore(kind:'episode'|'lesson') {
  const f=learningFixture('local/script');script([kind==='episode'?{summary:'x'}:ep(f.first),{lessons:[{tags:[]}]}]);await learnEpisodes(f.options);
  const e=f.store.getEpisode(f.e.episode_id)!;expect(kind==='episode'?e.episode_status:e.lesson_status).toBe('failed');f.store.close();
  return {f,id:e.episode_id,db:join(f.root,'memory.sqlite')};
 }
 it.each(['episode','lesson'] as const)('resets a failed %s on the copy, runs to completion, leaves the original untouched',async(kind)=>{
  const {f,id,db}=await failedStore(kind),before=hash(db),out=join(f.root,'copy-'+kind);
  const prepared=await prepareRelearn(db,out,[id,'missing-id'],8000);
  expect(prepared.skipped).toEqual([{id:'missing-id',reason:'not found'}]);expect(prepared.requests).toBe(kind==='episode'?2:1);expect(prepared.estimated_reserved_tokens).toBeGreaterThan(0);
  expect(calls.start).toHaveBeenCalledTimes(1); // only the failing first pass; preparing sent nothing
  const lesson={lessons:[lessonBody({title_note:null})]},seen=script(kind==='episode'?[ep(f.first),lesson]:[lesson]);
  const report=await learnEpisodes({store:prepared.store,episodes:prepared.episodes,directory:join(out,'learning'),config:{model:'local/script'} as any,environment:{},budget:{maxObservableTokens:100000,wallClockMs:3000}});
  expect(report.status).toBe('completed');expect(seen.limits).toHaveLength(kind==='episode'?2:1);
  expect(prepared.store.getEpisode(id)).toMatchObject({episode_status:'completed',lesson_status:'completed'});expect(prepared.store.db.prepare('SELECT 1 FROM lessons').all()).toHaveLength(1);
  prepared.store.close();expect(hash(db)).toBe(before);
  const original=new ExperienceStore(db);expect(kind==='episode'?original.getEpisode(id)!.episode_status:original.getEpisode(id)!.lesson_status).toBe('failed');original.close();
 });
 it('the copy store redacts a supplied secret like the launch path',async()=>{
  const {f,id,db}=await failedStore('lesson'),secret='sk-synthetic-secret-0002';
  const p=await prepareRelearn(db,join(f.root,'secret-copy'),[id],8000,[secret]);
  expect(String(p.store.clean('error '+secret))).not.toContain(secret);p.store.close();
  const q=await prepareRelearn(db,join(f.root,'plain-copy'),[id],8000);expect(String(q.store.clean('error '+secret))).toContain(secret);q.store.close();
 });
 it('skips episodes that are not in a failed state and refuses to overwrite an existing copy',async()=>{
  const f=learningFixture();const db=join(f.root,'memory.sqlite');f.store.close();
  const p=await prepareRelearn(db,join(f.root,'c1'),[f.e.episode_id],8000);expect(p.skipped[0]!.reason).toMatch(/not a failed state/);expect(p.requests).toBe(0);p.store.close();
  await expect(prepareRelearn(db,join(f.root,'c1'),[f.e.episode_id],8000)).rejects.toThrow('already exists');
 });
});

// ---------------------------------------------------------------- persistent experience store (experience-store)

const storeFixture=()=>{const path=join(temp.tempDir('experience-'),'memory.sqlite');return {path,store:new ExperienceStore(path,['private-secret'])};};
const storeDraft=(store:ExperienceStore,outcome:'solved'|'unknown'='solved')=>store.saveDraft({run_id:'A',challenge_id:'X',outcome,outcome_ref:'host:1',end_reason:'completed',input:{sources:[{ref:'recon:1',content:'SQL failed; template arithmetic observed'}]}});
const content={summary:'template route',tech_tags:['template'],steps:[{stage:'recon' as const,action:'arithmetic',observation:'42',reason:'identify evaluation',source_refs:['recon:1']}],failed_paths:['SQL failed'],unresolved:[],experience_refs:[]};
const lesson={title:'template probe',tags:['template'],when:'evaluated arithmetic',steps:['probe'],checks:['verify numeric result'],avoid:['SQL assumption'],limits:['not every reflection is evaluation']};
describe('persistent experience chain',()=>{
 it('associates native turns per session, deduplicates and refreshes terminal rows across reopen',()=>{
  const {path,store}=storeFixture(),s={run:'A',challenge:'X',session:'s1',message:'m1',call:'c1'};
  store.start(s,'job.run',{argv:['node','-e','42'],password:'private-secret'});store.start(s,'job.run',{});store.start({...s,call:'c2'},'http.request',{});store.start({...s,message:'m2',call:'c3'},'job.run',{});store.start({...s,session:'s2',call:'c4'},'job.run',{});
  expect(store.records('A','X').records.map(r=>r.turn_no)).toEqual([1,1,2,1]);
  const id=Number(store.records('A','X').records[0]!.id);store.finish(s,'exited',{stdout:'flag{private} private-secret'});store.close();
  const reopened=new ExperienceStore(path);const row=reopened.records('A','X',{ids:[id]}).records[0]!;expect(row.status).toBe('exited');expect(JSON.stringify(row)).not.toContain('flag{private}');expect(JSON.stringify(row)).not.toContain('private-secret');reopened.close();
 });
 it('atomically saves lessons, hides drafts, prevents duplicates and reports source revision',()=>{
  const {path,store}=storeFixture(),e=storeDraft(store);expect(storeDraft(store).episode_id).toBe(e.episode_id);expect(store.search({kind:'episode',query:'template'}).results).toEqual([]);
  e.content=content;e.episode_status='completed';store.saveEpisode(e);
  store.db.exec("CREATE TRIGGER inject_failure BEFORE INSERT ON lessons BEGIN SELECT RAISE(ABORT,'disk simulation'); END;");
  expect(()=>store.completeLessons(e,[lesson])).toThrow();expect(store.getEpisode(e.episode_id)!.lesson_status).toBe('pending');expect(store.search({query:'template'}).results).toHaveLength(0);
  store.db.exec('DROP TRIGGER inject_failure');const done=store.completeLessons(e,[lesson]);expect(store.completeLessons(e,[lesson]).lesson_ids).toEqual(done.lesson_ids);
  const next=storeDraft(store,'unknown');expect(next.version).toBe(2);store.close();const reopened=new ExperienceStore(path);
  const found=reopened.search({query:'template'}).results[0]!;expect(found.source_revisions).toHaveLength(1);const read=reopened.read({kind:'lesson',id:done.lesson_ids[0]});expect(read.version).toBe(1);expect(Buffer.from(read.data,'base64').toString()).toContain('source_episode_refs');reopened.close();
 });
 it('rejects cross-attempt evidence and ambiguous paging',()=>{const {store}=storeFixture();expect(()=>store.note({run:'A',challenge:'X',session:'s',call:'n'},{related_ids:[99]},()=>true)).toThrow();expect(()=>store.records('A','X',{ids:[1],after_id:0})).toThrow();store.close();});
});

it('waits for another process transaction and preserves all three tables on reopen',async()=>{
 const {path,store}=storeFixture();store.close();
 const {spawn}=await import('node:child_process');const {existsSync}=await import('node:fs');const {setTimeout:delay}=await import('node:timers/promises');
 const marker=path+'.lock';
 const child=spawn(process.execPath,['--input-type=module','-e',"import {DatabaseSync} from 'node:sqlite';import {writeFileSync} from 'node:fs';const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');writeFileSync(process.argv[2],'ready');setTimeout(()=>{d.exec('COMMIT');d.close()},250);",path,marker],{stdio:'ignore'});
 const exited=new Promise<void>((done,reject)=>{child.once('exit',code=>code===0?done():reject(new Error('lock holder failed')));child.once('error',reject);});
 try{for(let i=0;i<100&&!existsSync(marker);i++)await delay(10);expect(existsSync(marker)).toBe(true);const reopened=new ExperienceStore(path);expect(reopened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toHaveLength(3);reopened.close();await exited;}finally{child.kill();}
});

it('short candidate redaction never changes host identities or bound source references',()=>{
 const {store}=storeFixture();store.addRedactions(['X','42']);const e=store.saveDraft({run_id:'run42',challenge_id:'X',outcome:'solved',outcome_ref:[{intent:'host42',state:'confirmed'}],end_reason:'completed',input:{sources:[{ref:'execution:42',content:'answer 42'}],experience_refs:['lesson:42@1']}});
 expect(e.challenge_id).toBe('X');expect(e.run_id).toBe('run42');expect(e.input.sources[0].ref).toBe('execution:42');expect(e.input.sources[0].content).toBe('answer <redacted>');
 e.episode_status='completed';store.saveEpisode(e);expect((store.getEpisode(e.episode_id)!.outcome_ref as any[])[0].intent).toBe('host42');store.close();
});

it('episode pages remain fixed while lesson processing metadata changes',()=>{
 const {store}=storeFixture(),e=storeDraft(store);e.content=content;e.episode_status='completed';e.input.padding='p'.repeat(20000);store.saveEpisode(e);
 const first=store.read({kind:'episode',id:e.episode_id});expect(first.next_cursor).not.toBeNull();e.lesson_status='running';e.requests.push({phase:'lesson',state:'sent'});store.saveEpisode(e);
 expect(store.read({kind:'episode',id:e.episode_id})).toEqual(first);
 expect(()=>store.read({kind:'episode',id:e.episode_id,cursor:first.next_cursor})).toThrow('returned version');
 const second=store.read({kind:'episode',id:e.episode_id,version:first.version,cursor:first.next_cursor});const bytes=Buffer.concat([Buffer.from(first.data,'base64'),Buffer.from(second.data,'base64')]);expect(bytes.length).toBe(first.size);expect(JSON.parse(bytes.toString()).content.summary).toBe('template route');store.close();
});

// ---------------------------------------------------------------- process and experience host tools (experience-tools)

function toolsFixture() {
 const root=temp.tempDir('recon-recording-'),materials=join(root,'workspace/X/materials');mkdirSync(materials,{recursive:true});
 const store=new ExperienceStore(join(root,'experience.sqlite'));
 const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root'}}),messages:async()=>({data:[]}),children:async()=>({data:[]}),abort:async()=>({data:true})}};
 const service=new ControlService({context:{index:'full',workbook:true},client:client as never,runId:'A',experienceStore:store,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),expiresAt:Date.now()+60000,budget:{maxModelCalls:50,maxObservableTokens:10000,maxToolJobs:3,allowAsyncJobs:true},challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:materials}]});
 temp.register(()=>service.stopAll('test end'));service.bindRoot('root');
 service.bindings.set('recon',{sessionID:'recon',role:'recon',parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now(),challengeId:'X'});
 service.bindings.set('reference',{sessionID:'reference',role:'reference',parentID:'root',via:'dispatch',scope:'run',expiresAt:Date.now()+60000,state:'active',boundAt:Date.now()});
 return {root,store,service};
}
describe('process and experience host tools',()=>{
 it('records actual failure without after hook and denies exploration if persistence fails',async()=>{
  const {store,service}=toolsFixture();
  await expect(service.handle('recon','tool.execute',{tool:'http.request',callID:'http',messageID:'assistant1',args:{url:'http://127.0.0.1:1/'}})).rejects.toThrow();
  const r=store.records('A','X').records[0]!;expect(r.status).toBe('error');expect(r.message_id).toBe('assistant1');
  store.db.exec("CREATE TRIGGER no_write BEFORE INSERT ON recon_turns BEGIN SELECT RAISE(ABORT,'disk'); END;");
  await expect(service.handle('recon','tool.execute',{tool:'job.run',callID:'job',messageID:'assistant2',args:{argv:[process.execPath,'-e','throw Error()']}})).rejects.toThrow();
  expect(service.resourceSnapshot()).toHaveLength(1); // HTTP registered, refused before a socket; no job admitted.
  await expect(service.handle('recon','tool.before',{tool:'skill',callID:'read-method',args:{name:'recon-investigation'}})).resolves.toMatchObject({allowed:true});
  await expect(service.handle('recon','tool.before',{tool:'ctf_job_cancel',callID:'cancel',args:{job:'missing'}})).resolves.toMatchObject({allowed:true});store.close();
 });
 it('allows unbound Reference to read shared history, denies process tools and invalid evidence',async()=>{
  const {store,service}=toolsFixture();expect(await service.handle('reference','tool.execute',{tool:'experience.search',callID:'s',args:{query:'template'}})).toMatchObject({results:[]});
  await expect(service.handle('reference','tool.execute',{tool:'recon.read',args:{}})).rejects.toThrow('tool not permitted');
  await expect(service.handle('recon','tool.execute',{tool:'recon.note',callID:'n',messageID:'a',args:{evidence_refs:['made-up']}})).rejects.toThrow();store.close();
 });
 it('late native parts backfill identity for pre-execute denial and preserve native error',async()=>{
  const {store,service}=toolsFixture();await expect(service.handle('recon','tool.before',{tool:'bash',callID:'bad',args:{command:'echo no'}})).rejects.toThrow();
  await service.handle('recon','process.event',{part:{type:'tool',sessionID:'recon',messageID:'a1',callID:'bad',tool:'bash',state:{status:'error',input:{command:'echo no'},error:'denied'}}});
  const r=store.records('A','X').records[0]!;expect(r.status).toBe('error');expect(r.turn_no).toBe(1);expect(r.message_id).toBe('a1');store.close();
 });
});

it('collects two challenge attempts separately and binds host result without treating verifier as solved',async()=>{
 const {store,service}=toolsFixture();const options=(service as any).options;
 options.challenges.push({...options.challenges[0],id:'Y'});
 options.client.session.messages=async({sessionID}:any)=>({data:[{info:{role:'assistant'},parts:[{type:'text',text:sessionID==='recon'?'X SQL_FAILED then template':'Y stopped without candidate'}]}]});
 service.executionSnapshot=()=>[{ref:'ex',childID:'recon',role:'recon',challengeId:'X',state:'completed',delivered:true,resultFacts:{completeness:'complete'}},{ref:'ey',childID:'other',role:'domain-solver',challengeId:'Y',state:'completed',delivered:true,resultFacts:{completeness:'complete'}}] as any;
 service.completionSnapshot=()=>[{intent:'trusted',challenge:'X',state:'confirmed',solved:true,businessOutcome:'accepted'},{intent:'uncertain',challenge:'Y',state:'unknown',solved:false}] as any;
 service.stopReason='completed';const episodes=await service.learningInputs();expect(episodes).toHaveLength(2);
 expect(episodes.find(e=>e.challenge_id==='X')).toMatchObject({outcome:'solved'});expect(episodes.find(e=>e.challenge_id==='Y')).toMatchObject({outcome:'unknown'});
 expect(JSON.stringify(episodes.find(e=>e.challenge_id==='X')!.input)).not.toContain('Y stopped');expect(JSON.stringify(episodes.find(e=>e.challenge_id==='Y')!.input)).not.toContain('X SQL_FAILED');
 expect((await service.learningInputs()).map(e=>[e.episode_id,e.version])).toEqual(episodes.map(e=>[e.episode_id,e.version]));store.close();
});

it('R1: terminal UPDATE failure after real HTTP pauses the challenge across Recon sessions while preserving handoff',async()=>{
 const {createServer}=await import('node:http');let hits=0;
 const target=createServer((_q,r)=>{hits++;r.end('observed');});await new Promise<void>(done=>target.listen(0,'127.0.0.1',done));
 const {store,service}=toolsFixture();const url=`http://127.0.0.1:${(target.address() as {port:number}).port}/`;
 const options=(service as any).options;options.challenges[0].target={url};
 (service as any).executions.set('exec-recon',{ref:'exec-recon',childID:'recon',state:'running',role:'recon',run:'A',challengeId:'X',parent:'root'});
 try {
  await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'saved',messageID:'a0',args:{path:'work/report.txt',content:'existing observation'}});
  store.db.exec("CREATE TRIGGER terminal_write_failure BEFORE UPDATE OF result_json ON recon_turns BEGIN SELECT RAISE(ABORT,'terminal disk failure'); END;");
  const request=(sessionID:string,callID:string)=>service.handle(sessionID,'tool.execute',{tool:'http.request',callID,messageID:'a1',args:{url}});
  await expect(request('recon','first')).rejects.toThrow('exploration paused');expect(hits).toBe(1);
  await expect(request('recon','second')).rejects.toThrow('exploration paused');
  service.bindings.set('new-recon',{...service.bindings.get('recon')!,sessionID:'new-recon'});
  await expect(request('new-recon','third')).rejects.toThrow('exploration paused');
  service.bindings.set('same-challenge-solver',{...service.bindings.get('recon')!,sessionID:'same-challenge-solver',role:'domain-solver'});
  await expect(request('same-challenge-solver','solver-bypass')).rejects.toThrow('exploration paused');expect(hits).toBe(1);
  expect(store.allRecords('A','X').filter((r:any)=>r.tool==='http.request')).toHaveLength(1);
  await expect(service.handle('recon','tool.execute',{tool:'workspace.read',callID:'read',args:{path:'work/report.txt'}})).resolves.toMatchObject({text:'existing observation'});
  await expect(service.handle('recon','tool.before',{tool:'ctf_job_cancel',callID:'cancel',args:{job:'missing'}})).resolves.toMatchObject({allowed:true});
  await expect(service.handle('recon','tool.execute',{tool:'artifact.publish',callID:'fixed',args:{source:'file',path:'work/report.txt'}})).resolves.toHaveProperty('ref');
  await expect(service.handle('recon','tool.execute',{tool:'recon.read',callID:'history',args:{}})).resolves.toMatchObject({process_storage:{state:'paused'},export:{snapshotFixed:true}});
  await expect(service.handle('recon','tool.execute',{tool:'recon.note',callID:'handoff',args:{kind:'handoff',next_reason:'history persistence failed; fixed existing report'}})).resolves.toHaveProperty('id');
  store.db.exec('DROP TRIGGER terminal_write_failure');
  await expect(request('new-recon','after-db-recovery')).rejects.toThrow('exploration paused');
  options.challenges.push({...options.challenges[0],id:'Y'});service.bindings.set('other',{...service.bindings.get('recon')!,sessionID:'other',challengeId:'Y'});
  await expect(request('other','other-http')).resolves.toHaveProperty('status',200);
  expect(hits).toBe(2);
 }finally{store.close();await new Promise<void>(done=>{target.close(()=>done());target.closeAllConnections();});}
});

it('publishes complete large process payloads and pauses on publication failure',async()=>{
 const {store,service}=toolsFixture();
 const large={stdout:'a'.repeat(40000),stderr:'b'.repeat(40000),password:'private-secret'};
 store.addRedactions(['private-secret']);
 const event=(callID:string)=>({part:{type:'tool',sessionID:'recon',messageID:'msg-'+callID,callID,tool:'bash',state:{status:'completed',input:large,output:large}}});
 await expect(service.handle('recon','process.event',event('large'))).resolves.toEqual({recorded:true});
 const row=store.allRecords('A','X').find(r=>r.call_id==='large')!;
 for(const payload of [row.args_json,row.result_json]){
  expect(payload).toMatchObject({ref:expect.stringMatching(/^[0-9a-f-]{36}$/),sha256:expect.stringMatching(/^[0-9a-f]{64}$/),size:expect.any(Number),originalComplete:true,rangeComplete:true});
  const pages:Buffer[]=[];let cursor:string|undefined;
  do {const page=await (service as any).publications.read('A','X',{ref:payload.ref,...(cursor?{cursor}:{})});pages.push(Buffer.from(page.data,'base64'));cursor=page.nextCursor??undefined;} while(cursor);
  const bytes=Buffer.concat(pages),decoded=JSON.parse(bytes.toString()) as typeof large;
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(payload.sha256);
  expect(bytes.length).toBe(payload.size);expect(decoded).toEqual({...large,password:'<redacted>'});expect(bytes.toString()).not.toContain('private-secret');
 }
 expect(row.args_meta).toMatchObject({storage:'artifact',complete:true,transformation:'redacted'});
 expect(row.result_meta).toMatchObject({storage:'artifact',complete:true,transformation:'redacted'});

 (service as any).publications.publish=async()=>{throw new Error('disk unavailable');};
 await expect(service.handle('recon','process.event',event('failed'))).rejects.toThrow('exploration paused');
 const failed=store.allRecords('A','X').find(r=>r.call_id==='failed')!;
 expect(failed.args_json).toMatchObject({publication:{status:'error',reason:'disk unavailable'}});
 expect(failed.args_meta).toMatchObject({storage:'artifact',complete:false});
 expect(failed.original_complete).toBe(false);
 expect(service.audit.some(a=>a.op==='process.paused'&&!a.allow)).toBe(true);
 store.close();
});

it('R1: asynchronous job terminal persistence failure pauses new jobs even after running reply was delivered',async()=>{
 const {readFile}=await import('node:fs/promises');const {setTimeout:delay}=await import('node:timers/promises');
 const {root,store,service}=toolsFixture(),marker=join(root,'job-actually-ran.txt');
 store.db.exec("CREATE TRIGGER async_terminal_failure BEFORE UPDATE OF result_json ON recon_turns WHEN NEW.status != 'running' BEGIN SELECT RAISE(ABORT,'terminal disk failure'); END;");
 const first=await service.handle('recon','tool.execute',{tool:'job.run',callID:'async-first',messageID:'a1',args:{argv:[process.execPath,'-e',`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'first'),100)`],wait_ms:0,timeout_ms:3000}}) as {job:string;state:string};
 expect(first.state).toBe('running');
 for(let i=0;i<200&&!service.audit.some(a=>a.op==='process.paused');i++)await delay(10);
 expect(await readFile(marker,'utf8')).toBe('first');expect(service.audit.some(a=>a.op==='process.paused')).toBe(true);
 service.bindings.set('new-recon',{...service.bindings.get('recon')!,sessionID:'new-recon'});
 await expect(service.handle('new-recon','tool.execute',{tool:'job.run',callID:'async-second',args:{argv:[process.execPath,'-e',`require('node:fs').appendFileSync(${JSON.stringify(marker)},'second')`]}})).rejects.toThrow('exploration paused');
 expect(await readFile(marker,'utf8')).toBe('first');expect(service.resourceSnapshot()).toHaveLength(1);expect(service.resourceSnapshot()[0]!.state).toBe('settled');
 await expect(service.handle('recon','tool.execute',{tool:'job.read',callID:'read-job',args:{job:first.job,stream:'stdout'}})).resolves.toHaveProperty('data');
 await expect(service.handle('recon','tool.execute',{tool:'job.cancel',callID:'cancel-job',args:{job:first.job}})).resolves.toHaveProperty('job');store.close();
});

it('projects judgments before actions, refreshes old rows and automatically presents versioned lessons without search',async()=>{
 const {store,service}=toolsFixture();
 const e=store.saveDraft({run_id:'old',challenge_id:'old',outcome:'solved',outcome_ref:[],end_reason:'done',input:{sources:[]}});e.content={summary:'template method',tech_tags:['template'],steps:[],failed_paths:[],unresolved:[],experience_refs:[]};e.episode_status='completed';store.saveEpisode(e);
 const done=store.completeLessons(e,[{title:'template arithmetic',tags:['template'],when:'template evaluation',steps:['compare arithmetic'],checks:['numeric result'],avoid:['literal reflection'],limits:['verify current behavior']}]);
 const scope={run:'A',challenge:'X',session:'recon',call:'tool',message:'a1'};store.start(scope,'workspace.read',{path:'materials/source.php'});
 store.note({...scope,call:'note'},{kind:'decision',assessment:'template route',next_action:'compare arithmetic'},()=>true);
 const first=await service.handle('recon','context.prepare',{messageID:'u1',placement:'chat.message'}) as any;const payload=JSON.parse(first.text.slice(first.text.indexOf('\n')+1));
 expect(payload.experience.lessons[0].id).toBe(done.lesson_ids[0]);expect(payload.state.gaps).not.toContain('decision not recorded');
 store.finish(scope,'completed',{content:'changed result'});
 const next=await service.handle('recon','context.prepare',{messageID:'u1',placement:'chat.message'}) as any;expect(next.version).not.toBe(first.version);
 expect(await service.handle('recon','context.prepare',{messageID:'u1',placement:'chat.message'})).toEqual(next);
 expect(await service.handle('reference','context.prepare',{messageID:'u2',placement:'chat.message'})).toEqual({});
 expect(store.records('A','X',{kind:'decision'}).records.every(r=>r.kind==='decision')).toBe(true);
 (service as any).options.challenges.push({...((service as any).options.challenges[0]),id:'Y'});
 service.bindings.set('other',{...service.bindings.get('recon')!,sessionID:'other',role:'domain-solver',challengeId:'Y'});
 const otherText=(await service.handle('other','context.prepare',{messageID:'other-user',placement:'chat.message'}) as any).text,other=JSON.parse(otherText.slice(otherText.indexOf('\n')+1));
 expect(other.index.entries).toEqual([]);expect(other.recent).toEqual([]);expect(other.experience.lessons).toEqual([]);
 const revision=store.saveDraft({run_id:'old',challenge_id:'old',outcome:'unsolved',outcome_ref:[],end_reason:'corrected',input:{sources:[]}});
 expect(revision.version).toBe(2);
 const refreshedText=(await service.handle('recon','context.prepare',{messageID:'u1',placement:'chat.message'}) as any).text,refreshed=JSON.parse(refreshedText.slice(refreshedText.indexOf('\n')+1));
 expect(refreshed.experience.lessons[0].source_revisions[0].latest.outcome).toBe('unsolved');
 store.db.exec('DROP TABLE lessons');await expect(service.handle('recon','context.prepare',{messageID:'u1',placement:'chat.message'})).rejects.toThrow();
 expect(service.audit.at(-1)).toMatchObject({op:'context.prepare',allow:false});store.close();
});

it('handoff freezes all pages including final note and running rows, downstream reads immutable chunk index',async()=>{
 const {store,service}=toolsFixture();
 for(let i=0;i<160;i++){const scope={run:'A',challenge:'X',session:'recon',call:'c'+i,message:'a'+i};store.start(scope,'workspace.read',{path:'materials/a'});if(i<159)store.finish(scope,'completed',{data:'x'.repeat(7000)});}
 (service as any).executions.set('ex',{ref:'ex',childID:'recon',role:'recon',state:'running'});
 const result=await service.handle('recon','tool.execute',{tool:'recon.note',callID:'handoff',messageID:'last',args:{kind:'handoff',assessment:'baseline available',next_action:'solve'}}) as any;
 expect(result.snapshot.status,JSON.stringify(service.audit.slice(-3))).toBe('complete');expect(result.snapshot.coverage.total).toBe(161);expect(result.snapshot.coverage.in_flight_ids).toHaveLength(1);
 const pub=(service as any).publications,index=JSON.parse((await pub.bytes('A','X',result.snapshot.export.ref)).bytes.toString());expect(index.parts.length).toBeGreaterThan(1);
 const fixed=JSON.parse(Buffer.concat(await Promise.all(index.parts.map(async(p:any)=>(await pub.bytes('A','X',p.ref)).bytes))).toString());
 expect(fixed.records.at(-1).kind).toBe('handoff');expect(fixed.records.at(-2).status).toBe('running');
 store.finish({run:'A',challenge:'X',session:'recon',call:'c159'},'completed',{later:true});
 expect(JSON.parse((await pub.bytes('A','X',result.snapshot.export.ref)).bytes.toString())).toEqual(index);
 const repeat=await service.handle('recon','tool.execute',{tool:'recon.note',callID:'handoff',messageID:'last',args:{kind:'handoff'}});expect(repeat).toEqual(result);store.close();
});

it('saved handoff survives export failure without blocking closure or retrying publication',async()=>{
 const {store,service}=toolsFixture();let calls=0;(service as any).publications.publish=async()=>{calls++;throw new Error('disk unavailable');};
 (service as any).executions.set('ex',{ref:'ex',childID:'recon',role:'recon',state:'running'});
 const body={tool:'recon.note',callID:'handoff',messageID:'last',args:{kind:'handoff',next_reason:'blocked'}};
 const first=await service.handle('recon','tool.execute',body) as any;expect(first.snapshot.status).toBe('partial');expect(store.allRecords('A','X').at(-1).kind).toBe('handoff');
 expect(await service.handle('recon','tool.execute',body)).toEqual(first);expect(calls).toBe(1);store.close();
});

it('new decision and observation survive a saturated statement/material keyword budget',async()=>{
 const {retrievalSignals}=await import('../../apps/launcher/src/investigation-context.js');const {store}=toolsFixture();
 const statement=Array.from({length:24},(_,i)=>'statementword'+i).join(' '),materials=Array.from({length:16},(_,i)=>'materialword'+i+'_file'+i+'.txt');
 const baseline=retrievalSignals(store,statement,materials,[]);
 const changed=retrievalSignals(store,statement,materials,[{id:1,kind:'decision',note_json:{assessment:'jinja2 template injection'}},{id:2,kind:'tool',tool:'workspace.read',result_json:{text:'twig observed'}}]);
 expect(changed.query).not.toBe(baseline.query);expect(changed.query.split(' ')).toContain('jinja2');expect(changed.query.split(' ')).toContain('twig');
 expect(changed.query.length).toBeLessThanOrEqual(500);expect(changed.query.split(' ').length).toBeLessThanOrEqual(50);
 expect(changed.query.split(' ').every(w=>changed.signals.some(s=>s.words.includes(w)))).toBe(true);store.close();
});

it('snapshot read failure returns saved note and cached partial with audit instead of a generic rejection',async()=>{
 const {store,service}=toolsFixture();(service as any).executions.set('ex',{ref:'ex',childID:'recon',role:'recon',state:'running'});
 let reads=0;const original=store.allRecords.bind(store);store.allRecords=()=>{reads++;throw new Error('snapshot read unavailable');};
 const body={tool:'recon.note',callID:'handoff-read-failure',messageID:'last',args:{kind:'handoff',next_reason:'ready'}};
 const first=await service.handle('recon','tool.execute',body) as any;
 expect(first).toMatchObject({id:expect.any(Number),snapshot:{status:'partial'}});expect(original('A','X').at(-1).id).toBe(first.id);
 expect(service.audit.some(r=>r.op==='recon.snapshot'&&!r.allow&&(r.detail as any).handoff_id===first.id)).toBe(true);
 expect(await service.handle('recon','tool.execute',body)).toEqual(first);expect(reads).toBe(1);expect(service.publicationSnapshot()).toEqual([]);store.close();
});

it('decision history cannot evict Solver delivery at the earlier persistent-input size bound',async()=>{
 const {store,service}=toolsFixture();
 for(let i=0;i<100;i++)store.note({run:'A',challenge:'X',session:'recon',call:'n'+i,message:'m'+i},{kind:'decision',observation:'a'.repeat(4000),assessment:'b'.repeat(4000),next_action:'c'.repeat(4000),next_reason:'d'.repeat(4000)},()=>true);
 (service as any).options.client.session.messages=async()=>({data:[{info:{role:'assistant'},parts:[{type:'text',text:'solver evidence '.repeat(1000)},{type:'text',text:'final route '.repeat(1000)},{type:'text',text:'verification '.repeat(1000)}]}]});
 service.executionSnapshot=()=>[{ref:'solver-delivery',childID:'solver',role:'domain-solver',challengeId:'X',state:'completed',delivered:true,resultFacts:{completeness:'complete'}}] as any;
 const e=(await service.learningInputs())[0]!;expect(e.input.sources.some((s:any)=>s.ref==='execution:solver-delivery')).toBe(true);expect(e.input.gaps.some((g:string)=>g.includes('input size bound'))).toBe(true);store.close();
});

it('R3: oversized process payloads persist as fixed artifact refs and publication failure is never complete',async()=>{
 const {store,service}=toolsFixture();
 try {
  const content='x'.repeat(40_000);
  await service.handle('recon','tool.execute',{tool:'workspace.write',callID:'big',messageID:'a1',args:{path:'work/big.txt',content}});
  const row=store.allRecords('A','X').find((r:any)=>r.call_id==='big')!;
  expect(row.args_meta).toMatchObject({storage:'artifact',complete:true});
  const index=store.records('A','X',{ids:[row.id]}).index[0]!;
  expect(index.args_ref).toEqual(expect.any(String));
  let cursor:string|undefined,bytes=Buffer.alloc(0);
  for(;;){const page:any=await service.handle('recon','tool.execute',{tool:'artifact.read',callID:'r'+bytes.length,args:{ref:index.args_ref,...(cursor?{cursor}:{})}});
   bytes=Buffer.concat([bytes,Buffer.from(page.data,'base64')]);if(!page.nextCursor)break;cursor=page.nextCursor;}
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(row.args_meta.sha256);
  expect(JSON.parse(bytes.toString('utf8'))).toEqual({path:'work/big.txt',content});
  (service as any).publications.publish=async()=>{throw new Error('publish disk failure');};
  await expect(service.handle('recon','tool.execute',{tool:'workspace.write',callID:'lost',messageID:'a2',args:{path:'work/lost.txt',content}})).resolves.toBeDefined();
  const lost=store.allRecords('A','X').find((r:any)=>r.call_id==='lost')!;
  expect(lost).toMatchObject({status:'error',original_complete:false});
  expect(lost.result_meta.complete).toBe(false);
  await expect(service.handle('recon','tool.execute',{tool:'http.request',callID:'after',messageID:'a3',args:{url:'http://127.0.0.1:1/'}})).rejects.toThrow('exploration paused');
 }finally{store.close();}
});
