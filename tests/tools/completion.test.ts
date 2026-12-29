import { describe, expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CompletionRequests, strictUtf8, type CompletionJudge, type SubmissionLimits } from '../../apps/launcher/src/completion-tools.js';
import { answerFormatRefusal, extractAnswerFormat } from '../../apps/launcher/src/run-prep.js';
import { useTempCleanup } from '../helpers/temp-cleanup.js';


const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });
const judgeFor=(received:Buffer[],status='accepted',completed=true)=>({limits:{attempts:{kind:'unlimited' as const}},id:'public-nonsecret-probe',timeoutMs:1000,submit:async(i:any)=>{received.push(Buffer.from(i.bytes));return {intent:i.intent,challenge:i.challenge,status,completed,...(status==='rejected'?{rejection:'wrong_answer'}:{})};}});
describe('D5 admission, outcome and failure boundaries',()=>{
 it('string oracle adapter strictly preserves LF, NFC/NFD, BOM and rejects invalid UTF-8',()=>{
  for(const s of ['flag\n','é','e\u0301','\uFEFFflag'])expect(Buffer.from(strictUtf8(Buffer.from(s)))).toEqual(Buffer.from(s));expect(strictUtf8(Buffer.from('é'))).not.toBe(strictUtf8(Buffer.from('e\u0301')));expect(()=>strictUtf8(Buffer.from([255]))).toThrow();
 });
 it('exact bytes preserve LF and NFC distinction at the judge and timeout is unknown',async()=>{
  for(const bytes of [Buffer.from('flag\n'),Buffer.from('é'),Buffer.from('e\u0301'),Buffer.from([255])]){const dir=temp.tempDir('d5-bytes-');const c=new CompletionRequests(dir),seen:Buffer[]=[];const r=await c.request('r',{challenge:'X',version:'v',result:'q'},judgeFor(seen),async()=>bytes,()=>{});expect(r.solved).toBe(true);expect(seen).toEqual([bytes]);}
  const c=new CompletionRequests(temp.tempDir('d5-timeout-'));const r=await c.request('r',{challenge:'X',version:'v',result:'q'},{limits:{attempts:{kind:'unlimited'}},id:'timeout',timeoutMs:10,submit:async()=>new Promise(()=>{})},async()=>Buffer.from('x'),()=>{});expect(r.state).toBe('unknown');expect(r.sent).toBe(true);
 });
});

it('post-judge result persistence failure never returns solved and locks new versions',async()=>{
 const dir=temp.tempDir('d5-after-save-');const c=new CompletionRequests(dir),seen:Buffer[]=[];const save=(c as any).save.bind(c);
 (c as any).save=async(row:any)=>{if(row.state==='confirmed')throw new Error('injected final result persistence failure');await save(row);};
 const input={challenge:'X',version:'v',result:'r'};await expect(c.request('run',input,judgeFor(seen),async()=>Buffer.from('public-candidate'),()=>{})).rejects.toThrow('persistence failure');
 const memory=c.snapshot()[0]!;expect(memory.state).toBe('unknown');expect(memory.sent).toBe(true);expect(memory.solved).toBe(false);expect((memory.rawReply as any).status).toBe('accepted');
 const disk=JSON.parse(await readFile(join(dir,memory.intent+'.json'),'utf8'));expect(disk.state).toBe('sent');expect(disk.sent).toBe(false);expect(disk.solved).toBe(false);
 expect(()=>c.request('run',{...input,version:'new-version',result:'new-result'},judgeFor(seen),async()=>Buffer.from('new'),()=>{})).toThrow('unknown same challenge');expect(seen).toHaveLength(1);
 
});
describe('D three-level controlled attempts',()=>{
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
});

describe('D final admission and restoration edges',()=>{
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
});


describe('答案格式預檢', () => {
  it('從題面抽取明寫的 prefix{...} 格式；無關鍵詞或無樣式回 null', () => {
    expect(extractAnswerFormat('把 numbers.txt 內所有整數加總，答案格式為 sum=<總和>。')).toBeNull();
    const zh = extractAnswerFormat('請輸出答案，格式為 demo{...}。')!;
    expect(zh.prefix).toBe('demo');
    expect(zh.pattern.test('demo{abc}')).toBe(true);
    expect(zh.pattern.test('demo{abc def}')).toBe(false);
    expect(zh.pattern.test('other{abc}')).toBe(false);
    expect(zh.pattern.test('demo{abc}\n')).toBe(false);
    expect(extractAnswerFormat('The answer format is flag{...}.')!.prefix).toBe('flag');
    expect(extractAnswerFormat('格式說明：見附件。')).toBeNull();
    expect(extractAnswerFormat('沒有關鍵詞 demo{abc} 的句子')).toBeNull();
  });

  it('格式不符拒絕且不改寫候選；相符或無格式不擋', () => {
    const format = extractAnswerFormat('答案格式為 demo{...}。')!;
    expect(answerFormatRefusal(Buffer.from('demo{ok}'), format)).toBeUndefined();
    expect(answerFormatRefusal(Buffer.from('bad'), format)).toEqual({ refused: 'answer_format', expected: 'demo{...}', actualPrefix: 'bad' });
    expect(answerFormatRefusal(Buffer.from('bad'), null)).toBeUndefined();
  });
});
