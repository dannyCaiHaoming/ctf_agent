// Delivery contracts (V17-P7): the immutable artifact store, D artifact handoff (trusted snapshots, races, registry-backed
// G reads), the D candidate package, and the V4 Domain Solver package.publish chain (strict ASCII whitespace, boundary
// warnings, proposed-candidate reminder wording) plus the stage-1 wrong_answer boundary facts. Real files, jobs and
// publications; SDK identity is a deterministic stub and the local HTTP servers are test doubles. Every case owns its
// temporary roots, stores and services through its own cleanup registry.
import {describe,expect,it,vi} from 'vitest';
import * as fs from 'node:fs/promises';
import {mkdir,readFile,readdir,writeFile,symlink} from 'node:fs/promises';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {ArtifactStore} from '../../packages/artifacts/src/index.js';
import {ControlService} from '../../apps/launcher/src/control-service.js';
import {ArtifactPublisher,snapshotFile} from '../../apps/launcher/src/artifact-tools.js';
import {CandidatePackages,isAsciiWhitespace,asciiTrimRange,trimAsciiWhitespace,candidateBoundaryFacts,candidateBoundaryWarnings} from '../../apps/launcher/src/candidate-package-tools.js';
import {MAX_SAVED_BODY} from '../../apps/launcher/src/http-tools.js';
import {JobManager} from '../../apps/launcher/src/job-tools.js';
import type {CompletionJudge} from '../../apps/launcher/src/completion-tools.js';
import {ExperienceStore} from '../../apps/launcher/src/experience-store.js';
import {createCandidatePackageFixture,createSolverDeliveryFixture,type SolverDeliveryFixture} from './helpers/candidate-package-fixture.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

const temp = useTempCleanup({ before: () => { vi.restoreAllMocks(); } });

// ---------------------------------------------------------------- immutable artifact store (artifacts)

describe('artifacts', () => {
  it('publishes content-addressed bytes and keeps immutable ranges stable', async () => {
    const store = new ArtifactStore(temp.tempDir('artifacts-'));
    const first = await store.publish(Buffer.from('hello'));
    const range = await store.publishRange('run', 'challenge', Buffer.from('hello'), 10, 15);
    const second = await store.publish(Buffer.from('more'));
    expect(range.hash).toBe(first.hash);
    expect(range.startCursor).toBe(10);
    expect(range.endCursor).toBe(15);
    await expect(store.verify(second)).resolves.toBe(true);
    await expect(store.verify({ ...second, size: 99 })).rejects.toThrow(/size/);
  });

  it('fails closed on corrupted artifacts', async () => {
    const store = new ArtifactStore(temp.tempDir('artifacts-'));
    const ref = await store.publish(Buffer.from('secure evidence'));
    const { writeFile } = await import('node:fs/promises');
    await writeFile(ref.path, Buffer.from('tampered-tamper'));
    await expect(store.verify(ref)).rejects.toThrow(/hash/);
  });
});

// ---------------------------------------------------------------- D artifact handoff (d-artifact-handoff)

async function handoffFixture() {
  const root = temp.tempDir('d-handoff-');
  const materialsDir = join(root, 'X/materials'); await mkdir(materialsDir, { recursive: true });
  const client = { session: { get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: sessionID === 'other' ? 'engineer' : sessionID}}),
    children: async () => ({data: []}), messages: async ({sessionID}: {sessionID:string}) => ({data: sessionID === 'root' ? [{info:{id:'intake-dispatch',sessionID:'root',role:'user'},parts:['intake','it'].map(callID=>({type:'tool',tool:'task',callID,state:{metadata:{sessionId:'intake'}}}))}] : []}), abort: async () => ({data: true}) } };
  const service = new ControlService({runId: 'D-test', client: client as never, budget: {maxModelCalls: 100, maxObservableTokens: 100000},
    expiresAt: Date.now()+60000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    challenges: [{id:'X', title:null, target:null, reachability:null, materials:[], materialsDir}, {id:'Y', title:null, target:null, reachability:null, materials:[], materialsDir:join(root,'Y/materials')}]});
  temp.register(() => service.stopAll('test end')); service.bindRoot('root'); let n=0;
  const exec = (sid: string, tool: string, args: object = {}) => service.handle(sid, 'tool.execute', {tool, args, callID: `c${++n}`}) as Promise<any>;
  async function bind(sid: string, role: string, challenge='X', version?: string) {
    await exec('root','challenge.assign',{role,challenge,...(version?{version}:{})});
    const callID=`t${++n}`;
    await service.handle('root','tool.before',{tool:'task',callID,args:{subagent_type:role,background:true}});
    await service.handle('root','tool.after',{tool:'task',callID,metadata:{sessionId:sid},output:'running'});
    await service.handle(sid,'chat.message',{agent:role});
  }
  await bind('domain-solver','domain-solver'); await bind('engineer','engineer');
  return {root,service,exec,bind,work:join(root,'X/work/domain-solver'),published:join(root,'X/published')};
}

describe('D artifact handoff: trusted snapshots, not candidate verification', () => {
  it('synchronous Recon -> Coordinator -> Solver hands off real refs and paged fixed bytes, retaining private-path and ref denials', async () => {
    const root = temp.tempDir('d-handoff-sync-');
    const materialsDir = join(root, 'X/materials'); await mkdir(materialsDir, { recursive: true });
    const native = new Map<string, string>(), reports = new Map<string, string>();
    const inputs = new Map<string, string>();
    // Only SDK identity/native message facts are doubled. C mints executions and the publisher mints refs.
    const client = { session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: { id: sessionID, parentID: 'root', agent: sessionID === 'other' ? 'domain-solver' : sessionID } }),
      children: async () => ({ data: [] }), abort: async () => ({ data: true }),
      messages: async ({ sessionID }: { sessionID: string }) => ({ data: sessionID === 'root'
        ? [{ info: { id: 'root-input', sessionID, role: 'user' }, parts: [...native].map(([callID, sessionId]) => ({ type: 'tool', tool: 'task', callID, state: { metadata: { sessionId } } })) }]
        : [{ info: { id: `input-${sessionID}`, sessionID, role: 'user' }, parts: [{ type: 'text', text: inputs.get(sessionID) }] },
          { info: { id: `reply-${sessionID}`, sessionID, role: 'assistant', parentID: `input-${sessionID}`, finish: 'stop', time: { completed: 1 } }, parts: [{ type: 'text', text: reports.get(sessionID) ?? 'done' }] }] })
    } };
    const c = new ControlService({ runId: 'sync-handoff', client: client as never,
      budget: { maxModelCalls: 100, maxObservableTokens: 100000 }, expiresAt: Date.now() + 60000,
      workdir: join(root, 'opencode'), skillRoot: root,
      challenges: ['X', 'Y'].map(id => ({ id, title: null, target: null, reachability: null, materials: [], materialsDir: join(root, id, 'materials') })) });
    temp.register(() => c.stopAll('test end')); c.bindRoot('root'); let n = 0;
    const exec = (sid: string, tool: string, args: object) => c.handle(sid, 'tool.execute', { tool, args, callID: `p${++n}` }) as Promise<any>;
    async function dispatch(sid: string, role: string, challenge: string, prompt: string) {
      await exec('root', 'challenge.assign', { role, challenge });
      const callID = `dispatch-${sid}`;
      await c.handle('root', 'tool.before', { tool: 'task', callID, args: { subagent_type: role, background: false, prompt } });
      native.set(callID, sid); inputs.set(sid, prompt);
      await c.handle(sid, 'chat.message', { agent: role, messageID: `input-${sid}` });
      return callID;
    }
    const callID = await dispatch('recon', 'recon', 'X', 'Publish the non-secret baseline needed by Solver.');
    const expected = Buffer.concat([Buffer.alloc(32768, 65), Buffer.from([0, 255, 13, 10, 66])]);
    await exec('recon', 'workspace.write', { path: 'work/baseline', content: expected.toString('base64'), encoding: 'base64' });
    const p = await exec('recon', 'artifact.publish', { source: 'file', path: 'work/baseline' });
    expect(p).toMatchObject({ snapshotFixed: true, rangeComplete: true, originalComplete: null });
    const execution = c.executionSnapshot().find(e => e.callID === callID)!;
    expect(execution).toMatchObject({ mode: 'sync', role: 'recon', source: { status: 'associated', userMessageID: 'input-recon' } });
    expect(c.publicationSnapshot().find(r => r.ref === p.ref)!.source).toMatchObject({ execution: execution.ref, sessionID: 'recon' });
    reports.set('recon', JSON.stringify({ ref: p.ref, path: p.path, purpose: 'baseline', originalComplete: p.originalComplete }));
    const nativeOutput = `<task id="recon" state="completed">\n<task_result>${reports.get('recon')}</task_result>\n</task>`;
    const returned = await c.handle('root', 'tool.after', { tool: 'task', callID, metadata: { parentSessionId: 'root', sessionId: 'recon' }, output: nativeOutput }) as any;
    expect(returned.syncDisplay).toMatchObject({ completeness: 'complete', source: 'associated' });
    expect(c.executionSnapshot().find(e => e.ref === execution.ref)).toMatchObject({ state: 'completed', resultFacts: { completeness: 'complete', userMessageID: 'input-recon' } });
    // Coordinator consumes the native task result text; the host stores provenance facts, not report bytes.
    const delivered = JSON.parse(nativeOutput.split('<task_result>')[1]!.split('</task_result>')[0]!);
    expect(delivered.ref).toBe(p.ref);
    await dispatch('domain-solver', 'domain-solver', 'X', JSON.stringify(delivered));
    expect(await readdir(join(root, 'X/work/domain-solver'))).toEqual([]);
    await expect(exec('domain-solver', 'workspace.read', { path: join(root, 'X/work/recon/baseline') })).rejects.toThrow('workspace path');
    await expect(exec('domain-solver', 'workspace.read', { path: 'work/../recon/baseline' })).rejects.toThrow('workspace path');
    await exec('recon', 'workspace.write', { path: 'work/baseline', content: 'changed after publication' });
    const ref = JSON.parse(inputs.get('domain-solver')!).ref;
    let cursor = '0'; const chunks: Buffer[] = [];
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(3);
      const page = await exec('domain-solver', 'artifact.read', { ref, cursor });
      chunks.push(Buffer.from(page.data, 'base64'));
      if (page.done) { expect(page.nextCursor).toBeNull(); break; }
      expect(page.nextCursor).toBe('32768'); cursor = page.nextCursor;
    }
    expect(chunks).toHaveLength(2); expect(Buffer.concat(chunks)).toEqual(expected);
    expect(c.resourceSnapshot().some(r => r.tool === 'job.run')).toBe(false);
    await expect(exec('domain-solver', 'artifact.read', { ref: 'forged' })).rejects.toThrow('artifact source');
    await dispatch('other', 'domain-solver', 'Y', JSON.stringify(delivered));
    await expect(exec('other', 'artifact.read', { ref })).rejects.toThrow('artifact source');
    await writeFile(join(root, 'X', p.path), Buffer.alloc(expected.length, 67));
    await expect(exec('domain-solver', 'artifact.read', { ref })).rejects.toThrow('artifact source');
  });
  it('workspace.diff reads registered snapshots and refuses raw, corrupt, cross-challenge and cross-run publications', async () => {
    const f = await handoffFixture();
    await f.exec('domain-solver', 'workspace.write', { path: 'work/saved', content: 'before\n' });
    const p = await f.exec('domain-solver', 'artifact.publish', { source: 'file', path: 'work/saved' });
    await f.exec('domain-solver', 'workspace.write', { path: 'work/saved', content: 'after\n' });
    const q = await f.exec('domain-solver', 'artifact.publish', { source: 'file', path: 'work/saved' });
    expect(await f.exec('engineer', 'workspace.diff', { a: p.path, b: q.path })).toMatchObject({
      differences: [{ type: 'changed', a: { line: 1, text: 'before\n' }, b: { line: 1, text: 'after\n' } }], truncated: false
    });
    await f.exec('engineer', 'workspace.write', { path: 'work/observed', content: 'after\n' });
    expect((await f.exec('engineer', 'workspace.diff', { a: q.path, b: 'work/observed' })).differences).toEqual([]);
    await writeFile(join(f.published, 'unregistered.bin'), 'PRIVATE_SENTINEL');
    for (const side of ['a', 'b']) await expect(f.exec('engineer', 'workspace.diff',
      { a: p.path, b: q.path, [side]: 'published/unregistered.bin' })).rejects.toThrow('denied');
    await f.bind('other', 'engineer', 'Y');
    await expect(f.exec('other', 'workspace.diff', { a: p.path, b: p.path })).rejects.toThrow('denied');
    const g = await handoffFixture();
    await expect(g.exec('engineer', 'workspace.diff', { a: p.path, b: p.path })).rejects.toThrow('denied');
    await writeFile(join(f.published, p.path.slice('published/'.length)), 'corrupt');
    await expect(f.exec('engineer', 'workspace.diff', { a: p.path, b: q.path })).rejects.toThrow('denied');
  });
  // Missing publish dispatch is the original failure; the expected bytes are independent fixtures.
  it('H1/H3 fixes exact binary bytes, retains old version and separates equal-content provenance',async()=>{
    const f=await handoffFixture();
    await f.exec('domain-solver','workspace.write',{path:'work/a.bin',content:'AAEC/w==',encoding:'base64'});
    const first=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a.bin'});
    expect(first.path).toMatch(/^published\/[\w-]+\.bin$/); expect(JSON.stringify(first)).not.toContain(f.root);
    expect((await f.exec('engineer','artifact.read',{ref:first.ref})).data).toBe('AAEC/w==');
    await f.exec('domain-solver','workspace.write',{path:'work/a.bin',content:'new'});
    expect((await f.exec('engineer','artifact.read',{ref:first.ref})).data).toBe('AAEC/w==');
    const second=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a.bin'});
    expect(second.ref).not.toBe(first.ref);
    await f.exec('engineer','workspace.write',{path:'work/e.bin',content:'new'});
    const third=await f.exec('engineer','artifact.publish',{source:'file',path:'work/e.bin'});
    expect(third.sha256).toBe(second.sha256); expect(third.ref).not.toBe(second.ref);
    const records=f.service.publicationSnapshot();
    expect(records.find(r=>r.ref===third.ref)?.source.sessionID).toBe('engineer');
    await expect(f.exec('engineer','workspace.read',{path:'work/../domain-solver/a.bin'})).rejects.toThrow('denied');
  });
  it('H4 denies source forgery, cross challenge/run, sibling, symlinks and direct published writes',async()=>{
    const f=await handoffFixture();
    await f.exec('domain-solver','workspace.write',{path:'work/a',content:'public'});
    const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
    for(const path of ['/tmp/private','work/../engineer/private','published/'+p.ref+'.bin','work/link']) {
      if(path==='work/link') { await writeFile(join(f.root,'sentinel'),'PRIVATE_SENTINEL'); await symlink(join(f.root,'sentinel'),join(f.work,'link')); }
      await expect(f.exec('domain-solver','artifact.publish',{source:'file',path})).rejects.toThrow('denied');
    }
    await expect(f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a',hash:p.sha256,session:'engineer'})).rejects.toThrow('denied');
    await expect(f.exec('engineer','artifact.read',{ref:'forged'})).rejects.toThrow('denied');
    await expect(f.exec('engineer','workspace.write',{path:p.path,content:'bad'})).rejects.toThrow('denied');
    await f.bind('other','engineer','Y');
    await expect(f.exec('other','artifact.read',{ref:p.ref})).rejects.toThrow('denied');
    const g=await handoffFixture(); await expect(g.exec('engineer','artifact.read',{ref:p.ref})).rejects.toThrow('denied');
    await f.service.handle('root','tool.before',{tool:'task',callID:'intake',args:{subagent_type:'intake'}});
    await f.service.handle('intake','chat.message',{agent:'intake'});
    for(const sid of ['root','intake','unbound']) await expect(f.exec(sid,'artifact.publish',{source:'file',path:'work/a'})).rejects.toThrow('denied');
    await f.service.stopAll('stop'); await expect(f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'})).rejects.toThrow('denied');
    expect(JSON.stringify(f.service.publicationSnapshot())).not.toContain('PRIVATE_SENTINEL');
  });
  it('H2/H6 binds real settled job bytes, preserves truncation and original execution',async()=>{
    const f=await handoffFixture();
    const j=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('abc'); process.stderr.write('ERR')"],timeout_ms:5000});
    const p=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout',start:1,end:3});
    expect((await f.exec('engineer','artifact.read',{ref:p.ref})).data).toBe('YmM=');
    expect(p.originalComplete).toBe(true); expect(p.rangeComplete).toBe(true);
    await expect(f.exec('engineer','artifact.publish',{source:'job',job:j.job,stream:'stdout'})).rejects.toThrow('denied');
    await expect(f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout',end:4})).rejects.toThrow('denied');
    const firstExecution=f.service.publicationSnapshot().find(r=>r.ref===p.ref)!.source.execution;
    await f.service.handle('root','chat.message',{agent:'coordinator',messageID:'notice',parts:[{type:'text',synthetic:true,text:`<task id="domain-solver" state="completed">\n<summary>Background task completed: [ctf:${firstExecution}]</summary>`}]});
    await f.service.handle('root','tool.before',{tool:'task',callID:'resume',args:{subagent_type:'domain-solver',task_id:'domain-solver',background:true}});
    expect(f.service.executionSnapshot().filter(e=>e.childID==='domain-solver')).toHaveLength(2);
    // A later publication must retain the resource's producing execution, regardless of current execution lookup.
    const again=await f.exec('domain-solver','artifact.publish',{source:'job',job:j.job,stream:'stdout'});
    expect(f.service.publicationSnapshot().find(r=>r.ref===again.ref)!.source.execution).toBe(firstExecution);
    const big=await f.exec('domain-solver','job.run',{argv:[process.execPath,'-e',"process.stdout.write('x'.repeat(1048577))"],timeout_ms:5000});
    const cut=await f.exec('domain-solver','artifact.publish',{source:'job',job:big.job,stream:'stdout'});
    expect(cut.size).toBe(1048576); expect(cut.originalComplete).toBe(false); expect(cut.rangeComplete).toBe(true);
    expect((await f.exec('engineer','artifact.read',{ref:cut.ref})).nextCursor).toBe('32768');
  });
  it('H2/H6 hands original HTTP facts through package manifest, prepared inputs and static report without upgrading copies',async()=>{
    const f=await handoffFixture();
    const server=createServer((q,r)=>{r.writeHead(q.method==='POST'?202:200,{'content-type':q.method==='POST'?'application/json':'text/plain','set-cookie':'sid=COOKIE_SECRET'});r.end(q.method==='POST'?'second-response':'HTTP-original');});
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    try {
      const origin=`http://127.0.0.1:${(server.address() as any).port}`;
      (f.service as any).options.challenges[0].target={protocol:'http',url:origin};
      const h=await f.exec('domain-solver','http.request',{url:origin+'/PATH_SECRET?QUERY_SECRET#FRAGMENT_SECRET'});
      // Publish first only AFTER the other response: a shared "last response" would bind the wrong facts.
      const second=await f.exec('domain-solver','http.request',{url:origin+'/other',method:'POST',body:'BODY_SECRET',headers:{Authorization:'AUTH_SECRET'},http:{method:'DELETE',status:999}});
      const p=await f.exec('domain-solver','artifact.publish',{source:'http',resource:h.resource});
      const later=await f.exec('domain-solver','artifact.publish',{source:'http',resource:second.resource});
      const expected={method:'GET',status:200,target:{scopeOrigin:origin,originStatus:'scope_bound',path:null,pathStatus:'omitted_unattested',omitted:{userinfo:false,query:true,fragment:true}},contentType:{value:'text/plain',status:'present'}};
      const fixed=f.service.publicationSnapshot().find(r=>r.ref===p.ref)!;
      expect((fixed.source as any).http).toEqual(expected);
      expect((f.service.publicationSnapshot().find(r=>r.ref===later.ref)!.source as any).http).toMatchObject({method:'POST',status:202,contentType:{value:'application/json'}});
      // Mutating a returned host snapshot cannot mutate the registered publication.
      (fixed.source as any).http.status=999;
      await f.exec('domain-solver','workspace.write',{path:h.bodyPath,content:'forged-work-copy'});
      expect((await f.exec('engineer','artifact.read',{ref:p.ref})).data).toBe('SFRUUC1vcmlnaW5hbA==');
      await f.exec('engineer','workspace.write',{path:'work/copy',content:'HTTP-original'});
      const copy=await f.exec('engineer','artifact.publish',{source:'file',path:'work/copy'});
      expect(copy.sha256).toBe(p.sha256); expect(copy.originalComplete).toBeNull();
      await expect(f.exec('domain-solver','artifact.publish',{source:'http',resource:h.resource,http:expected})).rejects.toThrow('denied');
      await expect(f.exec('engineer','artifact.publish',{source:'http',resource:h.resource})).rejects.toThrow('denied');
      const pkg=await f.exec('engineer','package.publish',{candidate:{ref:p.ref,start:0,end:13},files:[{kind:'artifact',ref:p.ref,path:'evidence/original.bin',purpose:'evidence'},{kind:'artifact',ref:copy.ref,path:'evidence/copy.bin',purpose:'evidence'}],extraction:'all 13 bytes; endpoint path remains unknown',premises:[]});
      await f.bind('verifier','verifier','X',pkg.version);
      const page=await f.exec('verifier','package.read',{version:pkg.version,component:'manifest'});
      expect(page.nextCursor).toBeNull();
      const manifestBytes=Buffer.from(page.data,'base64'),m=JSON.parse(manifestBytes.toString());
      expect(m.candidate.publication.source.http).toEqual(expected);
      expect(m.files[0].publication).toMatchObject({ref:p.ref,sha256:p.sha256,size:13,source:{kind:'http',resource:h.resource,callID:fixed.source.callID,http:expected},originalComplete:true});
      expect(m.files[1].publication.source.kind).toBe('file'); expect(m.files[1].publication.source.http).toBeUndefined();
      expect(m.files[1].publication.originalComplete).toBeNull();
      const ready=await f.exec('verifier','package.prepare');
      expect(await readFile(join(f.root,'X/work/verifier',ready.manifestPath))).toEqual(manifestBytes);
      expect((await readFile(join(f.root,'X/work/verifier',ready.directory,'evidence/original.bin'))).toString()).toBe('HTTP-original');
      const data=await f.exec('verifier','package.read',{version:pkg.version,component:'file',path:'evidence/original.bin'});
      expect(data.sha256).toBe(p.sha256); expect(data.data).toBe('SFRUUC1vcmlnaW5hbA==');
      // HTTP 200/full body cannot erase the existing four categories of report blockers.
      const report=await f.exec('verifier','verification.report',{judgment:'verified',mode:'evidence_audit',rationale:'Deliberately unsupported static proposal',sourceFlow:'Original HTTP observation; copy and endpoint still unknown',premises:[{statement:'Required endpoint path not established',status:'unknown'}],issues:['Endpoint identity unresolved'],requirements:{continuousIntegrity:false,declaredDependenciesOnly:true},evidence:[{kind:'artifact',ref:p.ref,necessary:true,context:'Original observation'},{kind:'artifact',ref:copy.ref,necessary:true,context:'Copy source remains unknown'}]});
      expect(report.effectiveJudgment).toBe('inconclusive');
      const saved=f.service.verificationResultSnapshot()[0]! as any;
      expect(saved.evidence[0].source.http).toEqual(expected);
      expect(saved.hostChecks.blockers).toEqual(expect.arrayContaining(['necessary source incomplete or unknown','required premise unknown','unresolved verifier issues']));
      // V4 §2.3: the formal dependency requirement is advisory; an HTTP-captured necessary artifact satisfies the evidence_audit source rule.
      expect(saved.hostChecks.blockers).not.toContain('undeclared dependencies unknown');expect(saved.hostChecks.advisories).toEqual(['undeclared dependencies unknown']);
      expect(saved.hostChecks.blockers).not.toContain('evidence_audit requires host-captured source');
      for(const secret of ['PATH_SECRET','QUERY_SECRET','FRAGMENT_SECRET','COOKIE_SECRET','BODY_SECRET','AUTH_SECRET']) expect(JSON.stringify(m)+JSON.stringify(saved.evidence.map((e:any)=>e.source))).not.toContain(secret);
    } finally { await new Promise<void>(r=>server.close(()=>r())); }
  });
  it('H7 rejects modified published content through artifact and G workspace reads',async()=>{
    const f=await handoffFixture(); await f.exec('domain-solver','workspace.write',{path:'work/a',content:'fixed'});
    const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
    await writeFile(join(f.root,'X',p.path),'corrupt');
    await expect(f.exec('engineer','artifact.read',{ref:p.ref})).rejects.toThrow('denied');
    await expect(f.exec('engineer','workspace.read',{path:p.path})).rejects.toThrow('denied');
  });
});

describe('D deterministic phase-controlled races and failures (not runtime)',()=>{
  const source={kind:'file' as const,run:'r',challenge:'x',sessionID:'solver',execution:'native-exec',path:'work/a'};
  it.each(['same-length-in-place','rename-file','replace-parent','symlink-parent','symlink-leaf'] as const)('H5 %s rejects modified or out-of-root source with exact phase order',async(kind)=>{
    const root=temp.tempDir('d-race-');const dir=join(root,'work'); await mkdir(join(dir,'sub'),{recursive:true});
    const path=join(dir,'sub/a');await writeFile(path,Buffer.alloc(131072,65));
    // Seed a pre-existing mtime so same-length in-place writes advance mtime even on coarse-tick Linux tmpfs (no sleep).
    const past=(Date.now()-2000)/1000;await fs.utimes(path,past,past);
    const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'a'),'PRIVATE_SENTINEL');
    const order:string[]=[];let mutated=false;
    const io={lstat:fs.lstat,open:async(...args:Parameters<typeof fs.open>)=>{
      order.push('ancestry-validated');
      if(kind==='symlink-leaf') {await fs.rename(path,path+'.old');await fs.symlink(join(outside,'a'),path);order.push('leaf-swapped');return fs.open(...args);}
      if(kind==='replace-parent'||kind==='symlink-parent') {
        await fs.rename(join(dir,'sub'),join(dir,'sub-old'));
        if(kind==='replace-parent') {await mkdir(join(dir,'sub'));await writeFile(path,'PRIVATE_SENTINEL');}
        else await fs.symlink(outside,join(dir,'sub'));
        order.push('parent-swapped');return fs.open(...args);
      }
      const h=await fs.open(...args);const read=h.read.bind(h);
      h.read=(async(...readArgs:any[])=>{
        if(!mutated) {mutated=true;order.push('descriptor-validated');
          if(kind==='rename-file') {await writeFile(path+'.new',Buffer.alloc(131072,66));await fs.rename(path+'.new',path);}
          else {const w=await fs.open(path,'r+');await w.write(Buffer.alloc(65536,66),0,65536,65536);await w.close();}
          order.push('source-mutated-before-read');
        }
        const r=await (read as any)(...readArgs);order.push('read-chunk');return r;
      }) as typeof h.read;
      return h;
    }};
    await expect(snapshotFile(dir,['sub','a'],io as any)).rejects.toThrow();
    expect(order[0]).toBe('ancestry-validated');expect(order.length).toBeGreaterThan(1);
    console.log(JSON.stringify({criterion:'H5',kind,order,result:'refused',timing:'explicit awaited phase, no sleep'}));
  });
  it('H5 quiescent atomic rename selects a whole version; hash does not stop same-uid writes',async()=>{
    const root=temp.tempDir('d-version-');await writeFile(join(root,'a'),'OLD');
    const before=await snapshotFile(root,['a']);await writeFile(join(root,'new'),'NEW');await fs.rename(join(root,'new'),join(root,'a'));
    const after=await snapshotFile(root,['a']);expect(before.toString()).toBe('OLD');expect(after.toString()).toBe('NEW');
    // Deterministic OS counterexample: host-authorized bytes are writable outside the managed tool interface.
    const publisher=new ArtifactPublisher();const p=await publisher.publish(root,source,before,null,{},()=>{});
    await writeFile(join(root,p.ref+'.bin'),'UID');
    expect((await readFile(join(root,p.ref+'.bin'))).toString()).toBe('UID');
    await expect(publisher.read('r','x',{ref:p.ref})).rejects.toThrow();
    console.log(JSON.stringify({criterion:'H5',osCounterexample:'same uid directly rewrote published bytes; managed read detects but cannot prevent',isolation:false}));
  });
  it.each(['write-failure','cancel-before-write','cancel-after-rename','deadline-after-rename','reply-lost'] as const)('H7 %s leaves no half ref or implicit source replay',async(kind)=>{
    const root=temp.tempDir('d-persist-');let live=true,commits=0;const order:string[]=[];
    const publisher=new ArtifactPublisher({...fs,
      writeFile:async(...args:any[])=>{order.push('write');if(kind==='write-failure')throw new Error('injected disk failure');return (fs.writeFile as any)(...args);},
      rename:async(...args:any[])=>{await (fs.rename as any)(...args);commits++;order.push('rename');if(kind==='cancel-after-rename'||kind==='deadline-after-rename')live=false;}
    } as any);
    if(kind==='cancel-before-write')live=false;
    const action=()=>{order.push('check-live');if(!live)throw new Error(kind);};
    if(kind==='reply-lost') {
      // The transport drops the result after publisher linearization. Source bytes are NOT re-produced.
      await publisher.publish(root,source,Buffer.from('fixed'),true,{},action);
      const visible=publisher.snapshot();expect(visible).toHaveLength(1);
      expect((await publisher.read('r','x',{ref:visible[0]!.ref})).data).toBe('Zml4ZWQ=');expect(commits).toBe(1);
    } else {
      await expect(publisher.publish(root,source,Buffer.from('fixed'),true,{},action)).rejects.toThrow();
      expect(publisher.snapshot()).toHaveLength(0);expect(await fs.readdir(root)).toEqual([]);
    }
    console.log(JSON.stringify({criterion:'H7',kind,order,commits,visibleRefs:publisher.snapshot().length,sourceReplay:0}));
  });
  it('H6 refuses in-flight job snapshots and reports real failed/truncated HTTP honestly',async()=>{
    const f=await handoffFixture();const manager=new JobManager({jobsRoot:join(f.root,'jobs')});
    const binding={sessionId:'solver',challengeId:'X',workDir:f.work,materialsDir:join(f.root,'X/materials'),publishedDir:f.published};
    const job=await manager.run(binding,{argv:[process.execPath,'-e','setInterval(()=>{},1000)'],wait_ms:0});
    expect(()=>manager.outputSnapshot(binding,job.job,'stdout')).toThrow('job not settled');await manager.cancelAll();
    const server=createServer((q,r)=>{if(q.url==='/failed')r.destroy();else r.end('x'.repeat(MAX_SAVED_BODY + 1));});
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    try {
      const url=`http://127.0.0.1:${(server.address() as any).port}`;(f.service as any).options.challenges[0].target={protocol:'http',url};
      const h=await f.exec('domain-solver','http.request',{url});expect(h.bodyTruncated).toBe(true);
      const p=await f.exec('domain-solver','artifact.publish',{source:'http',resource:h.resource,start:0,end:2});
      expect(p.snapshotFixed).toBe(true);expect(p.rangeComplete).toBe(true);expect(p.originalComplete).toBe(false);expect(p.size).toBe(2);
      await expect(f.exec('domain-solver','artifact.publish',{source:'http',resource:h.resource,start:2,end:MAX_SAVED_BODY + 1})).rejects.toThrow('denied');
      const before=f.service.publicationSnapshot().length;await expect(f.exec('domain-solver','http.request',{url:url+'/failed'})).rejects.toThrow('denied');
      expect(f.service.publicationSnapshot()).toHaveLength(before);
    } finally {await new Promise<void>(r=>server.close(()=>r()));}
  });
});

// If G search/list still walks the raw published directory, an OS-level planted file leaks through managed tools.
it('H4/H7 G list/search use the publication registry and refuse corrupted registered bytes',async()=>{
 const f=await handoffFixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'safe searchable'});
 const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
 await writeFile(join(f.published,'unregistered'),'PRIVATE_SENTINEL');
 const list=await f.exec('engineer','workspace.list',{path:'published'});expect(list.entries.map((v:any)=>v.name)).toEqual([p.ref+'.bin']);
 const search=await f.exec('engineer','workspace.search',{needle:'PRIVATE_SENTINEL'});expect(search.matches).toEqual([]);
 expect((await f.exec('engineer','workspace.search',{path:'published',needle:'searchable'})).matches).toHaveLength(1);
 await writeFile(join(f.published,p.ref+'.bin'),'PRIVATE_SENTINEL');
 await expect(f.exec('engineer','workspace.search',{path:'published',needle:'PRIVATE_SENTINEL'})).rejects.toThrow('denied');
});

it('H4 visibility-independent C precheck rejects publish by wrong roles and missing identity',async()=>{
 const f=await handoffFixture();
 await f.service.handle('root','tool.before',{tool:'task',callID:'it',args:{subagent_type:'intake'}});
 await f.service.handle('intake','chat.message',{agent:'intake'});
 for(const sid of ['root','intake','unbound']) await expect(f.service.handle(sid,'tool.before',{tool:'ctf_artifact_publish',callID:'deny',args:{source:'file',path:'work/a'}})).rejects.toThrow('denied');
 await f.service.revoke('domain-solver');
 await expect(f.service.handle('domain-solver','tool.before',{tool:'ctf_artifact_publish',callID:'revoked',args:{source:'file',path:'work/a'}})).rejects.toThrow('denied');
});
it('H5 external writer rendezvous between reads rejects a mixed buffer with deterministic order',async()=>{
 const root=temp.tempDir('d-barrier-');const filePath=join(root,'a');await writeFile(filePath,Buffer.alloc(131072,65));
 const past=(Date.now()-2000)/1000;await fs.utimes(filePath,past,past);
 let reached!:()=>void,release!:()=>void;const atBarrier=new Promise<void>(r=>reached=r),resume=new Promise<void>(r=>release=r);const order:string[]=[];
 const io={lstat:fs.lstat,open:async(...args:Parameters<typeof fs.open>)=>{
   const h=await fs.open(...args),read=h.read.bind(h);let reads=0;
   h.read=(async(...readArgs:any[])=>{reads++;if(reads===2){order.push('second-read-blocked');reached();await resume;order.push('second-read-released');}
     const r=await (read as any)(...readArgs);order.push('read-'+reads);return r;}) as typeof h.read;return h;
 }};
 const pending=snapshotFile(root,['a'],io as any);await atBarrier;
 const w=await fs.open(join(root,'a'),'r+');await w.write(Buffer.alloc(65536,66),0,65536,65536);await w.close();order.push('external-write-completed');release();
 await expect(pending).rejects.toThrow();expect(order).toEqual(['read-1','second-read-blocked','external-write-completed','second-read-released','read-2']);
 console.log(JSON.stringify({criterion:'H5',barrier:'awaited external writer between chunks',order,result:'mixed buffer refused before publication'}));
});

it('H3 preserves managed file producer execution across resume and labels untracked writes unknown',async()=>{
 const f=await handoffFixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'old producer bytes'});
 const oldExecution=f.service.executionSnapshot().find(e=>e.childID==='domain-solver')!.ref;
 await f.service.handle('root','chat.message',{agent:'coordinator',messageID:'file-notice',parts:[{type:'text',synthetic:true,text:`<task id="domain-solver" state="completed">\n<summary>Background task completed: [ctf:${oldExecution}]</summary>`}]});
 await f.service.handle('root','tool.before',{tool:'task',callID:'file-resume',args:{subagent_type:'domain-solver',task_id:'domain-solver',background:true}});
 const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
 expect(f.service.publicationSnapshot().find(r=>r.ref===p.ref)!.source.execution).toBe(oldExecution);
 await writeFile(join(f.work,'a'),'untracked bytes');
 const unknown=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
 const record=f.service.publicationSnapshot().find(r=>r.ref===unknown.ref)!;
 expect(record.source.execution).toBeNull();expect(record.source.selectedExecution).not.toBe(oldExecution);
});

it('H3 concurrent publication audit attaches each own ref rather than last registry entry',async()=>{
 const f=await handoffFixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'A'});await f.exec('engineer','workspace.write',{path:'work/b',content:'B'});
 const publisher=(f.service as any).publications as ArtifactPublisher;
 const real=publisher.publish.bind(publisher);let arrived=0,release!:()=>void;const both=new Promise<void>(r=>release=r);const order:string[]=[];
 publisher.publish=async(...args:Parameters<ArtifactPublisher['publish']>)=>{
   const p=await real(...args);order.push('committed:'+p.ref);if(++arrived===2)release();await both;order.push('reply:'+p.ref);return p;
 };
 const [a,b]=await Promise.all([f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'}),f.exec('engineer','artifact.publish',{source:'file',path:'work/b'})]);
 const audits=f.service.audit.filter(a=>a.op==='artifact.published');
 expect((audits.find(a=>a.sessionID==='domain-solver')!.detail as any).ref).toBe(a.ref);
 expect((audits.find(a=>a.sessionID==='engineer')!.detail as any).ref).toBe(b.ref);
 expect(order.slice(0,2).every(s=>s.startsWith('committed:'))).toBe(true);
 console.log(JSON.stringify({criterion:'H3',interleaving:'two real commits before either C reply resumes',order,result:'audit source matched own ref'}));
});

// ---------------------------------------------------------------- D candidate package (d-candidate-package)

describe('D interface two minimal package',()=>{
 // Missing dispatch or text normalization loses CRLF/UTF-8/binary candidate bytes.
 it('P1 publishes exact selected bytes and whole manifest binding',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);expect(p.version).toBeTypeOf('string');expect(p.snapshotFixed).toBe(true);
  const bytes=Buffer.from((await f.read(p.version)).data,'base64');expect(bytes).toEqual(Buffer.from([0xe6,0x97,0x97,0x7b,0xc3,0xa9,0x7d,0,255]));
  const m=JSON.parse(Buffer.from((await f.read(p.version,'manifest')).data,'base64').toString());expect(m.candidate.start).toBe(5);expect(m.candidate.end).toBe(14);expect(m.candidate.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));expect(m.argvStatus).toBe('proposed');expect(m.files[0].publication.source.sessionID).toBe('engineer');expect(m.candidate.publication.originalComplete).toBeNull();
  expect(Buffer.from((await f.read(p.version,'file','data/input.bin')).data,'base64')).toEqual(Buffer.from([0,255,13,10]));expect(f.packages()).toHaveLength(1);expect(JSON.stringify(p)).not.toContain(f.root);
 });
 it.each([{start:0,end:5,want:[108,111,103,13,10]},{start:6,end:7,want:[0x97]}])('P1 treats CRLF and a split UTF-8 byte as exact bytes $start:$end',async({start,end,want})=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',{...f.args,candidate:{ref:f.source.ref,start,end}});expect(Buffer.from((await f.read(p.version)).data,'base64')).toEqual(Buffer.from(want));
 });
 it('P1 rejects empty, reversed, fractional, missing and out-of-bounds ranges without partial package',async()=>{
  const f=await createCandidatePackageFixture(temp);for(const candidate of [{ref:f.source.ref,start:0,end:0},{ref:f.source.ref,start:3,end:2},{ref:f.source.ref,start:0.5,end:3},{ref:f.source.ref,start:-1,end:2},{ref:f.source.ref,start:0,end:999},{ref:f.source.ref,start:0},{ref:f.source.ref,start:0,end:2,sha256:'forged'}])await expect(f.exec('engineer','package.publish',{...f.args,candidate})).rejects.toThrow('denied');expect(f.packages()).toHaveLength(0);
 });
 it('P2 refuses forged, wrong run/challenge/role refs and material tampering',async()=>{
  // V4 §2.1: domain-solver may publish; a role outside domain-solver/engineer is refused.
  const f=await createCandidatePackageFixture(temp);await f.bind('recon','recon');await expect(f.exec('recon','package.publish',f.args)).rejects.toThrow('denied');await expect(f.s.handle('recon','tool.before',{tool:'ctf_package_publish',args:f.args,callID:'role'})).rejects.toThrow('denied');
  await expect(f.exec('engineer','package.publish',{...f.args,candidate:{ref:'forged',start:0,end:1}})).rejects.toThrow('denied');
  await f.bind('other','engineer','Y');await expect(f.exec('other','package.publish',f.args)).rejects.toThrow('denied');const g=await createCandidatePackageFixture(temp);await expect(g.exec('engineer','package.publish',f.args)).rejects.toThrow('denied');
  await writeFile(join(f.root,'X/materials/input.bin'),'tampered');await expect(f.exec('engineer','package.publish',f.args)).rejects.toThrow('denied');expect(f.packages()).toHaveLength(0);
 });
 it('P2 rejects ambiguous paths and forged metadata',async()=>{
  const f=await createCandidatePackageFixture(temp);for(const path of ['../escape','/abs','a/../b','a\\b','./a','a//b','a/',''])await expect(f.exec('engineer','package.publish',{...f.args,files:[{kind:'artifact',ref:f.script.ref,path,purpose:'script'}]})).rejects.toThrow('denied');
  for(const path of ['SOLVE.CJS','solve.cjs/child'])await expect(f.exec('engineer','package.publish',{...f.args,files:[f.args.files[0],{kind:'artifact',ref:f.source.ref,path,purpose:'input'}]})).rejects.toThrow('denied');
  await expect(f.exec('engineer','package.publish',{...f.args,run:'forged'})).rejects.toThrow('denied');await expect(f.exec('engineer','package.publish',{...f.args,files:[{kind:'material',name:'../../private',path:'x',purpose:'input'}]})).rejects.toThrow('denied');expect(f.packages()).toHaveLength(0);
 });
 it('P2 retains truncated and unknown provenance without upgrading it',async()=>{
  const f=await createCandidatePackageFixture(temp);const j=await f.exec('engineer','job.run',{argv:[process.execPath,'-e',"process.stdout.write('x'.repeat(1048577))"],timeout_ms:5000});const a=await f.exec('engineer','artifact.publish',{source:'job',job:j.job,stream:'stdout',end:2});
  const p=await f.exec('engineer','package.publish',{...f.args,candidate:{ref:a.ref,start:0,end:1}});const m=JSON.parse(Buffer.from((await f.read(p.version,'manifest')).data,'base64').toString());expect(m.candidate.publication.originalComplete).toBe(false);expect(m.candidate.publication.source.kind).toBe('job');expect(m.candidate.publication.source.http).toBeUndefined();expect(m.candidate.publication.snapshotFixed).toBe(true);expect(m.candidate.publication.rangeComplete).toBe(true);
  await writeFile(join(f.root,'X/work/engineer/unknown'),'unknown');const u=await f.exec('engineer','artifact.publish',{source:'file',path:'work/unknown'});const q=await f.exec('engineer','package.publish',{candidate:{ref:u.ref,start:0,end:1},files:[],extraction:'one byte',premises:[]});const n=JSON.parse(Buffer.from((await f.read(q.version,'manifest')).data,'base64').toString());expect(n.candidate.publication.source.execution).toBeNull();expect(n.argv).toEqual([]);
 });
 // Older host HTTP publications legitimately lack facts; package assembly must not invent them.
 it('P2 preserves legacy HTTP sources without filling facts from equal-content file sources',async()=>{
  const dir=temp.tempDir('d-legacy-http-');
  const artifacts=new ArtifactPublisher(),packages=new CandidatePackages(artifacts);
  const legacy={kind:'http' as const,run:'legacy',challenge:'X',sessionID:'solver',execution:'old',resource:'old-resource',callID:'old-call'};
  const original=await artifacts.publish(dir,legacy,Buffer.from('fixed'),true,{},()=>{});
  const copy=await artifacts.publish(dir,{...legacy,kind:'file',sessionID:'engineer',execution:null},Buffer.from('fixed'),null,{},()=>{});
  const p=await packages.publish({dir,source:{kind:'package',run:'legacy',challenge:'X',sessionID:'engineer',execution:'new'},challenge:{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:dir}}, {candidate:{ref:original.ref,start:0,end:5},files:[{kind:'artifact',ref:copy.ref,path:'copy',purpose:'evidence'}],extraction:'all bytes',premises:[]},()=>{});
  const page=await packages.read('legacy','X',{version:p.version,component:'manifest'});
  const m=JSON.parse(Buffer.from(page.data,'base64').toString());
  expect(m.candidate.publication.source).toEqual(legacy);
  expect(m.candidate.publication.source.http).toBeUndefined();
  expect(m.files[0].publication.source.kind).toBe('file');expect(m.files[0].publication.source.http).toBeUndefined();
  expect(m.files[0].publication.sha256).toBe(original.sha256);expect(m.files[0].publication.originalComplete).toBeNull();
 });
 it('P3 old versions survive unrelated/work/material changes and concurrent new versions',async()=>{
  const f=await createCandidatePackageFixture(temp);const old=await f.exec('engineer','package.publish',f.args);const original=await f.read(old.version);await f.exec('engineer','workspace.write',{path:'work/tmp',content:'irrelevant'});await f.exec('engineer','workspace.write',{path:'work/solve.cjs',content:'changed unpublished'});await writeFile(join(f.root,'X/materials/input.bin'),'changed after fixed');
  expect((await f.read(old.version)).data).toBe(original.data);expect(Buffer.from((await f.read(old.version,'file','solve.cjs')).data,'base64').toString()).toBe("process.stdout.write('candidate')");expect(Buffer.from((await f.read(old.version,'file','data/input.bin')).data,'base64')).toEqual(Buffer.from([0,255,13,10]));
  const revised=await f.publish('engineer','work/revised',Buffer.from('NEW'));const [newer,readOld]=await Promise.all([f.exec('engineer','package.publish',{candidate:{ref:revised.ref,start:0,end:3},files:[{kind:'artifact',ref:revised.ref,path:'new.cjs',purpose:'script'}],extraction:'all bytes',premises:[]}),f.read(old.version)]);expect(newer.version).not.toBe(old.version);expect(readOld.data).toBe(original.data);expect(Buffer.from((await f.read(newer.version)).data,'base64').toString()).toBe('NEW');
  const newScript=await f.publish('engineer','work/solve.cjs',Buffer.from('NEW_SCRIPT'));const scriptRevision=await f.exec('engineer','package.publish',{...f.args,files:[{kind:'artifact',ref:newScript.ref,path:'solve.cjs',purpose:'script'}]});expect(scriptRevision.version).not.toBe(old.version);expect((await f.read(scriptRevision.version)).data).toBe(original.data);expect(Buffer.from((await f.read(scriptRevision.version,'file','solve.cjs')).data,'base64').toString()).toBe('NEW_SCRIPT');
  await expect(f.read('latest')).rejects.toThrow('denied');await expect(f.read(f.source.ref)).rejects.toThrow('denied');
 });
 it('P3 rejects manifest/candidate corruption and checks required script separately',async()=>{
  for(const target of ['manifest','candidate','script']){const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);const ref=target==='manifest'?p.version:target==='candidate'?f.source.ref:f.script.ref;await writeFile(join(f.root,'X/published',ref+'.bin'),'bad');if(target==='script'){expect(Buffer.from((await f.read(p.version)).data,'base64')).toEqual(Buffer.from([230,151,151,123,195,169,125,0,255]));await expect(f.read(p.version,'file','solve.cjs')).rejects.toThrow('denied');await expect(f.read(p.version,'manifest')).rejects.toThrow('denied');}else await expect(f.read(p.version)).rejects.toThrow('denied');}
 });
 it('P4 a failed dependency publishes no whole or half package',async()=>{
  const f=await createCandidatePackageFixture(temp);const before=await readdir(join(f.root,'X/published'));await expect(f.exec('engineer','package.publish',{...f.args,files:[...f.args.files,{kind:'artifact',ref:'missing-last',path:'last',purpose:'input'}]})).rejects.toThrow('denied');expect(await readdir(join(f.root,'X/published'))).toEqual(before);expect(f.packages()).toHaveLength(0);expect(f.s.resourceSnapshot().at(-1)?.result).not.toBe('completed');
 });
 // A page offset bug or text decoding would lose bytes across the 32 KiB boundary.
 it('P1 reconstructs multi-page manifest, candidate and file with exact bytes and hashes',async()=>{
  const f=await createCandidatePackageFixture(temp);const bytes=Buffer.alloc(100003);for(let i=0;i<bytes.length;i++)bytes[i]=i%256;
  const a=await f.publish('engineer','work/large.bin',bytes);
  const p=await f.exec('engineer','package.publish',{candidate:{ref:a.ref,start:0,end:bytes.length},files:[{kind:'artifact',ref:a.ref,path:'large.bin',purpose:'input'}],extraction:'all bytes',premises:[]});
  async function pages(component:string,path?:string){let cursor: string|undefined;const chunks:Buffer[]=[];let total=0;let last:any;
   do{const r=await f.exec('engineer','package.read',{version:p.version,component,...(path?{path}:{}),...(cursor?{cursor}:{})});const chunk=Buffer.from(r.data,'base64');expect(r.offset).toBe(total);expect(chunk.length).toBeLessThanOrEqual(32768);expect(r.manifestSha256).toBe(p.manifestSha256);chunks.push(chunk);total+=chunk.length;expect(r.done).toBe(r.nextCursor===null);if(r.nextCursor!==null)expect(Number(r.nextCursor)).toBe(total);cursor=r.nextCursor??undefined;last=r;}while(cursor!==undefined);
   expect(chunks.length).toBeGreaterThan(1);const all=Buffer.concat(chunks);expect(all.length).toBe(last.size);expect(createHash('sha256').update(all).digest('hex')).toBe(last.sha256);return all;}
  expect(await pages('candidate')).toEqual(bytes);expect(await pages('file','large.bin')).toEqual(bytes);
  const manifestBytes=await pages('manifest');expect(manifestBytes.length).toBe(p.manifestSize);expect(createHash('sha256').update(manifestBytes).digest('hex')).toBe(p.manifestSha256);const m=JSON.parse(manifestBytes.toString());expect(Buffer.from(m.candidate.data,'base64')).toEqual(bytes);
 });
 // Envelope base64 overhead must count, and neither rejected input may create a half package.
 it('P2 rejects over-1-MiB serialized envelope and file 33 without new publication',async()=>{
  const f=await createCandidatePackageFixture(temp);const a=await f.publish('engineer','work/oversize.bin',Buffer.alloc(800000,255));const before=await readdir(join(f.root,'X/published'));
  await expect(f.exec('engineer','package.publish',{candidate:{ref:a.ref,start:0,end:800000},files:[],extraction:'all',premises:[]})).rejects.toThrow('denied');
  await expect(f.exec('engineer','package.publish',{...f.args,files:Array.from({length:33},(_,i)=>({kind:'artifact',ref:f.script.ref,path:`file-${i}`,purpose:'script'}))})).rejects.toThrow('denied');
  expect(await readdir(join(f.root,'X/published'))).toEqual(before);expect(f.packages()).toHaveLength(0);
 });
 it('P2 refuses NFC aliases and parent-child paths in either order',async()=>{
  const f=await createCandidatePackageFixture(temp);for(const paths of [['café','cafe\u0301'],['a','a/b'],['a/b','a']]){
   await expect(f.exec('engineer','package.publish',{...f.args,files:paths.map(path=>({kind:'artifact',ref:f.script.ref,path,purpose:'script'}))})).rejects.toThrow('denied');
  }expect(f.packages()).toHaveLength(0);
 });
 // The C admission boundary must match the role whitelist even for direct managed calls.
 it('P2 limits publication to Domain Solver/Engineer and allows only their and bound Verifier reads',async()=>{
  const f=await createCandidatePackageFixture(temp);const p=await f.exec('engineer','package.publish',f.args);
  await f.bind('recon','recon');await f.bind('verifier','verifier','X',p.version);
  for(const role of ['recon','verifier'])for(const [tool,args] of [['publish',f.args],['read',{version:p.version,component:'manifest'}]] as const){
   if(role==='verifier'&&tool==='read'){expect(await f.exec(role,'package.read',args)).toHaveProperty('data');continue;}
   await expect(f.exec(role,`package.${tool}`,args)).rejects.toThrow('denied');
   await expect(f.s.handle(role,'tool.before',{tool:`ctf_package_${tool}`,args,callID:`role-${role}-${tool}`})).rejects.toThrow('denied');
  }expect(f.packages()).toHaveLength(1);
  // V4 §2.1: the Domain Solver publishes and reads its own package; still no completion, report or prepare.
  const own=await f.exec('domain-solver','package.publish',f.args);expect(own.version).toBeTypeOf('string');
  expect(await f.exec('domain-solver','package.read',{version:own.version,component:'manifest'})).toHaveProperty('data');expect(f.packages()).toHaveLength(2);
  for(const tool of ['package.prepare','verification.report'])await expect(f.exec('domain-solver',tool,{})).rejects.toThrow('denied');
  await expect(f.exec('domain-solver','completion.request',{challenge:'X',version:own.version})).rejects.toThrow('denied');
 });
});

// ---------------------------------------------------------------- V4 strict ASCII whitespace and package.publish (v4-delivery-and-verification)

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

const manifestOf=async(f:SolverDeliveryFixture,version:string)=>JSON.parse(Buffer.from((await f.exec('domain-solver','package.read',{version,component:'manifest'})).data,'base64').toString());
const candidateOf=async(f:SolverDeliveryFixture,version:string)=>Buffer.from((await f.exec('domain-solver','package.read',{version,component:'candidate'})).data,'base64');

describe('V4 package.publish by the Domain Solver',()=>{
 it('omitted start/end trims only ASCII whitespace; files and premises default to []',async()=>{
  const f=await createSolverDeliveryFixture(temp);const a=await f.publish('work/c.txt',' \t flag{synthetic-abc}\r\n');
  const p=await f.pkg({candidate:{ref:a.ref},extraction:'whole line minus whitespace'});
  expect(await candidateOf(f,p.version)).toEqual(Buffer.from('flag{synthetic-abc}'));
  const m=await manifestOf(f,p.version);expect([m.candidate.start,m.candidate.end]).toEqual([3,22]);expect(m.files).toEqual([]);expect(m.premises).toEqual([]);expect(m.argv).toEqual([]);
  expect(p.warnings).toBeUndefined();
 });
 it('keeps NUL and non-ASCII spaces at the edges',async()=>{
  const f=await createSolverDeliveryFixture(temp);
  const nul=await f.publish('work/nul.bin',Buffer.from([0x0a,0,0x41,0,0x20]));
  expect(await candidateOf(f,(await f.pkg({candidate:{ref:nul.ref},extraction:'x'})).version)).toEqual(Buffer.from([0,0x41,0]));
  const nb=await f.publish('work/nb.txt',' A \n');
  expect(await candidateOf(f,(await f.pkg({candidate:{ref:nb.ref},extraction:'x'})).version)).toEqual(Buffer.from(' A '));
 });
 it('refuses whitespace-only sources and one-sided ranges without a partial package',async()=>{
  const f=await createSolverDeliveryFixture(temp);const ws=await f.publish('work/ws.txt',' \r\n\t ');const ok=await f.publish('work/ok.txt','abc');
  await expect(f.pkg({candidate:{ref:ws.ref},extraction:'x'})).rejects.toThrow('candidate package');
  await expect(f.pkg({candidate:{ref:ok.ref,start:0},extraction:'x'})).rejects.toThrow('candidate package');
  await expect(f.pkg({candidate:{ref:ok.ref,end:2},extraction:'x'})).rejects.toThrow('candidate package');
  expect(f.s.publicationSnapshot().filter(p=>p.source.kind==='package')).toHaveLength(0);
  const exact=await f.pkg({candidate:{ref:ok.ref,start:1,end:3},files:[],extraction:'x',premises:[]});expect(await candidateOf(f,exact.version)).toEqual(Buffer.from('bc'));
 });
 it('warns (non-blocking) when a long candidate spans lines',async()=>{
  const f=await createSolverDeliveryFixture(temp);const report=await f.publish('work/report.md','# Report\nThe answer was derived from the decoded table below.\nflag{x}\n');
  const p=await f.pkg({candidate:{ref:report.ref},extraction:'oops: whole report'});
  expect(p.version).toBeTypeOf('string');expect((p.warnings as string[]).join('\n')).toContain('span multiple lines');
 });
});

// §2.1.1 proposed-candidate reminder wording follows the disabled engineer role.
describe('V4 coordinator proposed-candidate reminder',()=>{
 function setup(disabledRoles?:readonly ('engineer')[]){
  const root=temp.tempDir('v4-warn-'),materials=join(root,'workspace/X/materials');mkdirSync(materials,{recursive:true});
  const store=new ExperienceStore(join(root,'experience.sqlite'));temp.register(()=>store.close());
  const client={session:{get:async({sessionID}:any)=>({data:{id:sessionID,parentID:'root'}}),messages:async()=>({data:[]}),children:async()=>({data:[]}),abort:async()=>({data:true})}};
  const service=new ControlService({client:client as never,runId:'A',experienceStore:store,workdir:join(root,'opencode'),skillRoot:join(root,'skills'),expiresAt:Date.now()+30*60000,
   budget:{maxModelCalls:50,maxObservableTokens:10000},...(disabledRoles?{disabledRoles}:{}),challenges:[{id:'X',title:null,target:null,reachability:null,materials:[],materialsDir:materials}]});
  temp.register(()=>service.stopAll('test'));service.bindRoot('root');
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

// ---------------------------------------------------------------- stage-1 wrong_answer boundary facts (stage1-phase-optimizations)

async function wrongAnswerFixture(oracleText: string, extraChallenge = false) {
  const dir = temp.tempDir('stage1-opt-');
  const mat1 = join(dir, 'c1/materials');
  const mat2 = join(dir, 'c2/materials');
  await mkdir(mat1, { recursive: true });
  if (extraChallenge) await mkdir(mat2, { recursive: true });
  const store = new ExperienceStore(join(dir, 'experience.sqlite'));
  temp.register(async () => store.close());
  const oracle = Buffer.from(oracleText, 'utf8');
  const judge: CompletionJudge = {
    id: 'synthetic-exact',
    scope: 'synthetic/c1',
    timeoutMs: 5000,
    limits: { attempts: { kind: 'unlimited' } },
    submit: async ({ intent, challenge, bytes }) => {
      const ok = bytes.equals(oracle);
      return { intent, challenge, status: ok ? 'accepted' : 'rejected', completed: ok, ...(ok ? {} : { rejection: 'wrong_answer' }) };
    },
  };
  const identities: Record<string, { parentID: string; agent: string }> = {
    solver: { parentID: 'root', agent: 'domain-solver' },
    eng: { parentID: 'root', agent: 'engineer' },
  };
  const challenges = [
    { id: 'c1', title: 'C1', target: null, materialsDir: mat1, materials: [], reachability: null },
    ...(extraChallenge ? [{ id: 'c2', title: 'C2', target: null, materialsDir: mat2, materials: [], reachability: null }] : []),
  ];
  const service = new ControlService({
    client: {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ data: identities[sessionID] }),
        messages: async () => ({
          data: [{
            info: { id: 'u-root', role: 'user' },
            parts: [
              { type: 'tool', tool: 'task', callID: 'd-solver', state: { metadata: { sessionId: 'solver' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng', state: { metadata: { sessionId: 'eng' } } },
              { type: 'tool', tool: 'task', callID: 'd-eng-wrap', state: { metadata: { sessionId: 'eng' } } },
            ],
          }],
        }),
        children: async () => ({ data: [] }),
        abort: async () => ({ data: true }),
      },
    } as never,
    runId: 'run-stage1',
    budget: { maxModelCalls: 40, maxObservableTokens: 500000 },
    expiresAt: Date.now() + 600000,
    workdir: join(dir, 'opencode'),
    skillRoot: dir,
    experienceStore: store,
    challenges,
    completionJudges: { c1: judge },
  });
  service.bindRoot('root');
  temp.register(() => service.stopAll('cleanup'));

  await service.handle('root', 'tool.execute', { tool: 'challenge.assign', args: { role: 'domain-solver', challenge: 'c1' } });
  await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-solver', args: { subagent_type: 'domain-solver', background: true } });
  await service.handle('solver', 'chat.message', { agent: 'domain-solver', messageID: 'u-solver' });

  const exec = (sid: string, tool: string, args: Record<string, unknown>, callID = `${tool}-${Math.random()}`) =>
    service.handle(sid, 'tool.execute', { tool, callID, args }) as Promise<Record<string, unknown>>;

  return { service, exec };
}

describe('stage-1 optimizations: solved stop_and_report silencing and wrong_answer boundary facts', () => {
  it('flags JSON-wrapped and trailing-newline candidates on package.publish and completion.request wrong_answer without leaking bytes', async () => {
    const oracle = 'SYNTHETIC_SECRET_VALUE_43B_EXAMPLE_01234567';
    const wrapped = `{"name":"${oracle}","id":1}`;
    const { service, exec } = await wrongAnswerFixture(oracle, false);

    await exec('solver', 'workspace.write', { path: 'work/resp.json', content: wrapped });
    const pub = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/resp.json' });
    await exec('solver', 'recon.note', { slot: 'candidate', status: 'proposed', text: 'candidate in resp.json', evidence_refs: [pub.ref] });

    await exec('root', 'challenge.assign', { role: 'engineer', challenge: 'c1' });
    await service.handle('root', 'tool.before', { tool: 'task', callID: 'd-eng-wrap', args: { subagent_type: 'engineer', background: true } });
    await service.handle('eng', 'chat.message', { agent: 'engineer', messageID: 'u-eng-wrap' });

    // 1. Whole JSON wrapper published as candidate triggers non-blocking warning.
    const pkgWrapped = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 0, end: wrapped.length },
      files: [{ kind: 'artifact', ref: pub.ref, path: 'evidence/resp.json', purpose: 'evidence' }],
      extraction: 'raw json mistakenly kept whole',
      premises: [],
    });
    expect(Array.isArray(pkgWrapped.warnings)).toBe(true);
    expect((pkgWrapped.warnings as string[]).join('\n')).toContain('structured wrapper');
    expect(JSON.stringify(pkgWrapped)).not.toContain(oracle);

    // 2. Submitting wrapped candidate receives wrong_answer plus non-secret candidateFacts & warnings; persisted record stays strict.
    const rejected = await exec('root', 'completion.request', { challenge: 'c1', version: pkgWrapped.version });
    expect(rejected.rejection).toBe('wrong_answer');
    expect(rejected.candidateFacts).toEqual({
      candidateSize: wrapped.length,
      sourceRef: pub.ref,
      sourceRange: [0, wrapped.length],
      sourceSize: wrapped.length,
      sourceKind: 'file',
      fullSourceRange: true,
      leadingOrTrailingWhitespace: false,
      looksStructuredWrapper: true,
    });
    expect((rejected.warnings as string[]).join('\n')).toContain('structured wrapper');
    expect(JSON.stringify(rejected)).not.toContain(oracle);
    expect((service.completionSnapshot()[0] as unknown as Record<string, unknown>).candidateFacts).toBeUndefined();

    // 3. Trailing newline candidate triggers whitespace warning.
    await exec('solver', 'workspace.write', { path: 'work/nl.txt', content: `${oracle}\n` });
    const pubNl = await exec('solver', 'artifact.publish', { source: 'file', path: 'work/nl.txt' });
    const pkgNl = await exec('eng', 'package.publish', {
      candidate: { ref: pubNl.ref, start: 0, end: oracle.length + 1 },
      files: [],
      extraction: 'with trailing newline',
      premises: [],
    });
    expect((pkgNl.warnings as string[]).join('\n')).toContain('whitespace/newline');

    // 4. Exact inner slice [9, 9 + oracle.length) produces zero warnings.
    const pkgExact = await exec('eng', 'package.publish', {
      candidate: { ref: pub.ref, start: 9, end: 9 + oracle.length },
      files: [],
      extraction: 'exact inner slice',
      premises: [],
    });
    expect(pkgExact.warnings).toBeUndefined();
    expect(pkgExact.candidateSize).toBe(oracle.length);
  });
});

// V18 WP-P2 (MF-16): package.publish returns the readiness of the version it fixed; oracle-first eligibility follows the existing rule set.
describe('V18 package.publish readiness',()=>{
 const judge={id:'synthetic-oracle',timeoutMs:1000,limits:{attempts:{kind:'unlimited' as const}},submit:async(i:any)=>({intent:i.intent,challenge:i.challenge,status:'accepted' as const,completed:true})};
 for(const [label,opts,eligible] of [['no judge',{},false],['oracle-first judge',{judge},true],['verification required by policy',{judge,requireVerification:true},false]] as const)
  it(`${label}: unverified readiness of the published version, eligible ${eligible}`,async()=>{
   const f=await createSolverDeliveryFixture(temp,opts as any);const a=await f.publish('work/c.txt','flag{synthetic-readiness}');
   const p=await f.pkg({candidate:{ref:a.ref},extraction:'whole file'});
   expect(p.readiness).toEqual({version:p.version,status:'available',verified:false,submissionEligible:eligible,unknownPending:false});
   // Readiness is reply-only: never written into the immutable manifest.
   expect(JSON.stringify(await manifestOf(f,p.version))).not.toContain('readiness');
  });
});
