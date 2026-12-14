import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { ControlService } from '../../apps/launcher/src/control-service.js';

const services: ControlService[] = [];
afterAll(async () => { await Promise.all(services.map(s => s.stopAll('test end'))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'd-handoff-'));
  const materialsDir = join(root, 'X/materials'); await mkdir(materialsDir, { recursive: true });
  const client = { session: { get: async ({sessionID}: any) => ({data: {id: sessionID, parentID: 'root', agent: sessionID === 'other' ? 'engineer' : sessionID}}),
    children: async () => ({data: []}), messages: async ({sessionID}: {sessionID:string}) => ({data: sessionID === 'root' ? [{info:{id:'intake-dispatch',sessionID:'root',role:'user'},parts:['intake','it'].map(callID=>({type:'tool',tool:'task',callID,state:{metadata:{sessionId:'intake'}}}))}] : []}), abort: async () => ({data: true}) } };
  const service = new ControlService({runId: 'D-test', client: client as never, budget: {maxModelCalls: 100, maxObservableTokens: 100000},
    expiresAt: Date.now()+60000, workdir: join(root, 'opencode'), skillRoot: join(root, 'skills'),
    challenges: [{id:'X', title:null, target:null, reachability:null, materials:[], materialsDir}, {id:'Y', title:null, target:null, reachability:null, materials:[], materialsDir:join(root,'Y/materials')}]});
  services.push(service); service.bindRoot('root'); let n=0;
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
    const root = await mkdtemp(join(tmpdir(), 'd-handoff-sync-'));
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
    services.push(c); c.bindRoot('root'); let n = 0;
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
    const f = await fixture();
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
    const g = await fixture();
    await expect(g.exec('engineer', 'workspace.diff', { a: p.path, b: p.path })).rejects.toThrow('denied');
    await writeFile(join(f.published, p.path.slice('published/'.length)), 'corrupt');
    await expect(f.exec('engineer', 'workspace.diff', { a: p.path, b: q.path })).rejects.toThrow('denied');
  });
  // Missing publish dispatch is the original failure; the expected bytes are independent fixtures.
  it('H1/H3 fixes exact binary bytes, retains old version and separates equal-content provenance',async()=>{
    const f=await fixture();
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
    const f=await fixture();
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
    const g=await fixture(); await expect(g.exec('engineer','artifact.read',{ref:p.ref})).rejects.toThrow('denied');
    await f.service.handle('root','tool.before',{tool:'task',callID:'intake',args:{subagent_type:'intake'}});
    await f.service.handle('intake','chat.message',{agent:'intake'});
    for(const sid of ['root','intake','unbound']) await expect(f.exec(sid,'artifact.publish',{source:'file',path:'work/a'})).rejects.toThrow('denied');
    await f.service.stopAll('stop'); await expect(f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'})).rejects.toThrow('denied');
    expect(JSON.stringify(f.service.publicationSnapshot())).not.toContain('PRIVATE_SENTINEL');
  });
  it('H2/H6 binds real settled job bytes, preserves truncation and original execution',async()=>{
    const f=await fixture();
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
    const f=await fixture();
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
    const f=await fixture(); await f.exec('domain-solver','workspace.write',{path:'work/a',content:'fixed'});
    const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
    await writeFile(join(f.root,'X',p.path),'corrupt');
    await expect(f.exec('engineer','artifact.read',{ref:p.ref})).rejects.toThrow('denied');
    await expect(f.exec('engineer','workspace.read',{path:p.path})).rejects.toThrow('denied');
  });
});

import * as fs from 'node:fs/promises';
import { ArtifactPublisher, snapshotFile } from '../../apps/launcher/src/artifact-tools.js';
import { MAX_SAVED_BODY } from '../../apps/launcher/src/http-tools.js';
import { JobManager } from '../../apps/launcher/src/job-tools.js';

describe('D deterministic phase-controlled races and failures (not runtime)',()=>{
  const source={kind:'file' as const,run:'r',challenge:'x',sessionID:'solver',execution:'native-exec',path:'work/a'};
  it.each(['same-length-in-place','rename-file','replace-parent','symlink-parent','symlink-leaf'] as const)('H5 %s rejects modified or out-of-root source with exact phase order',async(kind)=>{
    const root=await mkdtemp(join(tmpdir(),'d-race-'));const dir=join(root,'work'); await mkdir(join(dir,'sub'),{recursive:true});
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
    const root=await mkdtemp(join(tmpdir(),'d-version-'));await writeFile(join(root,'a'),'OLD');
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
    const root=await mkdtemp(join(tmpdir(),'d-persist-'));let live=true,commits=0;const order:string[]=[];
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
    const f=await fixture();const manager=new JobManager({jobsRoot:join(f.root,'jobs')});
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
 const f=await fixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'safe searchable'});
 const p=await f.exec('domain-solver','artifact.publish',{source:'file',path:'work/a'});
 await writeFile(join(f.published,'unregistered'),'PRIVATE_SENTINEL');
 const list=await f.exec('engineer','workspace.list',{path:'published'});expect(list.entries.map((v:any)=>v.name)).toEqual([p.ref+'.bin']);
 const search=await f.exec('engineer','workspace.search',{needle:'PRIVATE_SENTINEL'});expect(search.matches).toEqual([]);
 expect((await f.exec('engineer','workspace.search',{path:'published',needle:'searchable'})).matches).toHaveLength(1);
 await writeFile(join(f.published,p.ref+'.bin'),'PRIVATE_SENTINEL');
 await expect(f.exec('engineer','workspace.search',{path:'published',needle:'PRIVATE_SENTINEL'})).rejects.toThrow('denied');
});

it('H4 visibility-independent C precheck rejects publish by wrong roles and missing identity',async()=>{
 const f=await fixture();
 await f.service.handle('root','tool.before',{tool:'task',callID:'it',args:{subagent_type:'intake'}});
 await f.service.handle('intake','chat.message',{agent:'intake'});
 for(const sid of ['root','intake','unbound']) await expect(f.service.handle(sid,'tool.before',{tool:'ctf_artifact_publish',callID:'deny',args:{source:'file',path:'work/a'}})).rejects.toThrow('denied');
 await f.service.revoke('domain-solver');
 await expect(f.service.handle('domain-solver','tool.before',{tool:'ctf_artifact_publish',callID:'revoked',args:{source:'file',path:'work/a'}})).rejects.toThrow('denied');
});
it('H5 external writer rendezvous between reads rejects a mixed buffer with deterministic order',async()=>{
 const root=await mkdtemp(join(tmpdir(),'d-barrier-'));const filePath=join(root,'a');await writeFile(filePath,Buffer.alloc(131072,65));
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
 const f=await fixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'old producer bytes'});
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
 const f=await fixture();await f.exec('domain-solver','workspace.write',{path:'work/a',content:'A'});await f.exec('engineer','workspace.write',{path:'work/b',content:'B'});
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
