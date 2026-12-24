/**
 * Solver 工具的執行段：facade 的 prepareSolver 在序列區內完成准入與登記後，真正的 I/O 在佇列外由這裡跑。
 * 放在這裡是因為它只做派發與收尾；准入與流程仍在 facade，資源登記與結算在 ResourceLedger，一律經 ToolExecutionHost 呼叫。
 */
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HttpResponseFacts, ArtifactSource } from '../../artifact-tools.js';
import { snapshotWork } from '../../artifact-tools.js';
import { CallbackRefused } from '../../callback-tools.js';
import type { ProcessScope } from '../../experience-store.js';
import { filePage } from '../../file-page.js';
import { HttpRefused, type HttpTransportDiagnostics } from '../../http-tools.js';
import { JobRefused, stripExcerptsTail } from '../../job-tools.js';
import { redactProgressText } from '../../progress-ledger.js';
import { fixEvidence } from '../../verification-results.js';
import { diffWorkspace, listWorkspace, readWorkspace, searchWorkspace, splitWorkspacePath, viewWorkspace, workspaceRootNames, writeWorkspace, WorkspaceRefused, type WorkspaceViewResult } from '../../workspace-tools.js';
import type { QueueAccess, ToolExecutionHost } from '../host.js';
import { PROCESS_RECORDING_ROLES, HTTP_BATCH_MAX, callbackArgHint, callbackSessionActiveHint, transportHint, ControlDenied } from '../policy.js';
import type { Binding, Preparation, Resource } from '../types.js';
import { readCriticArtifact } from './critic-reader.js';

/** prepareSolver 在序列區內定下、執行段需要的區域值。 */
export interface SolverToolCall {
  binding: Binding;
  name: string;
  args: Record<string, unknown>;
  /** 未經預設值處理的 args；只給 callback.create 的解析器，才能分辨省略與明確的 null／陣列。 */
  rawArgs: unknown;
  call: string;
  operation: Resource;
  duration: number;
  pinnedScope: ProcessScope | undefined;
  terminalDone: () => void;
}

export async function runSolverTool(control: ToolExecutionHost & QueueAccess, solverCall: SolverToolCall): Promise<unknown> {
  const { binding, name, args, rawArgs, call, operation, duration, pinnedScope, terminalDone } = solverCall;
  let keep = false;
  /** http.batch 每項是否已啟動 HTTP 嘗試；只留在本次呼叫，結算時交給實驗判定（V27 §3.3.5）。 */
  let batchHopStarted: boolean[] | undefined;
  try {
    if (control.criticArtifactRead(binding, name)) {
      operation.controller.signal.throwIfAborted(); control.live(binding);
      const page = await readCriticArtifact(control, operation.run, args);
      operation.controller.signal.throwIfAborted(); control.live(binding);
      control.settleResource(operation, 'completed');
      return page;
    }
    const roots = control.roots(binding);
    await control.createRoots(binding, roots);
    operation.controller.signal.throwIfAborted(); control.live(binding);
    // Preparation can await while another model admission crosses the boundary. No exploration has started yet.
    // The check may enter closure or raise a checkpoint, so it runs inside the state queue; nothing starts if the call was stopped meanwhile.
    await control.serial(() => { operation.controller.signal.throwIfAborted(); control.live(binding); control.checkReconTool(binding, name); });
    operation.controller.signal.throwIfAborted(); control.live(binding);
    let result: unknown;
    if (name === 'http.request') {
      const { adapter, target } = control.httpAdapter(binding, roots);
      const resource=randomUUID(); let captured: {bytes:Buffer;complete:boolean;http:HttpResponseFacts}|undefined;
      const challengeId=binding.challengeId!;
      const response=await adapter.request(args, { ...operation, signal: operation.controller.signal, capture:(bytes,complete,http)=>{captured={bytes,complete,http};},
        ...control.httpHopHooks(binding, target) });
      if(!captured) throw new ControlDenied('http capture');
      // V5 §2.1.2: closed reasons of the final response headers only (redirect hops are not observed).
      control.knowledge.observeWebHttpHeaders(challengeId,(response as {headers?:unknown}).headers);
      control.setOutcome(operation,{status:captured.http.status,bodySha256:createHash('sha256').update(captured.bytes).digest('hex'),bodyBytes:captured.bytes.length,complete:captured.complete});
      if(operation.execution) {control.recordOutput(resource,{source:{...control.source(binding,'http',resource,operation.execution),callID:call,http:captured.http},bytes:captured.bytes,complete:captured.complete,settled:true,cleanlySettled:false,seq:control.seq});control.addOutputKey(operation,resource);}
      result=operation.execution?{...response,resource}:response;
    } else if (name === 'http.batch') {
      const items = args.requests as Array<Record<string, unknown>>;
      if (!Array.isArray(items) || items.length < 2 || items.length > HTTP_BATCH_MAX) throw new ControlDenied('http batch');
      const { adapter, target } = control.httpAdapter(binding, roots);
      const challengeId = binding.challengeId!;
      const startedAt = Date.now();
      const hopStarted = items.map(() => false);
      batchHopStarted = hopStarted;
      type BatchResult = { ok: true; status: number; [key: string]: unknown } | { ok: false; error: string; transport?: HttpTransportDiagnostics };
      const results: BatchResult[] = await Promise.all(items.map(async (item, index): Promise<BatchResult> => {
        const itemResource = randomUUID();
        let captured: {bytes:Buffer;complete:boolean;http:HttpResponseFacts}|undefined;
        const hooks = control.httpHopHooks(binding, target);
        try {
          const response = await adapter.request({ ...item, timeout_ms: duration }, { ...operation, callID: `${call}:${index + 1}`, signal: operation.controller.signal,
            capture: (bytes, complete, http) => { captured = {bytes, complete, http}; },
            ...hooks, onHop: (event, detail, origin) => { if (event === 'started') hopStarted[index] = true; hooks.onHop?.(event, detail, origin); } });
          if (!captured) throw new ControlDenied('http capture');
          control.knowledge.observeWebHttpHeaders(challengeId, (response as { headers?: unknown }).headers);
          if (operation.execution) {
            control.recordOutput(itemResource, {source:{...control.source(binding,'http',itemResource,operation.execution),callID:`${call}:${index + 1}`,http:captured.http},bytes:captured.bytes,complete:captured.complete,settled:true,cleanlySettled:false,seq:control.seq});
            control.addOutputKey(operation, itemResource);
          }
          return { ok: true, ...response, ...(operation.execution ? { resource: itemResource } : {}) };
        } catch (error) {
          if (operation.controller.signal.aborted) return { ok: false, error: operation.controller.signal.reason === 'deadline' ? 'timeout' : 'cancelled' };
          if (error instanceof HttpRefused && error.code === 'connection reset') control.knowledge.noteWebConnectionReset(challengeId);
          return { ok: false, error: error instanceof HttpRefused ? error.code : 'error',
            ...(error instanceof HttpRefused && error.diagnostics ? { transport: error.diagnostics } : {}) };
        }
      }));
      // 每個 item 與整批 operation.timer 共用同一截止時刻、由兩個計時器各自觸發；item 先到時整批尚未中止，不能結算為 completed。
      if (!operation.controller.signal.aborted && Date.now() >= operation.deadline && results.some(r => !r.ok && r.error === 'timeout')) operation.controller.abort('deadline');
      control.setOutcome(operation, { status: 'batch', results: results.map(r => r.ok ? r.status : r.error) });
      result = { durationMs: Date.now() - startedAt, results };
    } else if (name === 'job.run') {
      const jobBinding = control.jobBinding(binding, roots);
      let association:Record<string,unknown>|undefined;
      let preparation:Preparation|undefined;
      if(binding.role==='verifier') {
        const e=control.verifierExecution(binding);
        if(Object.keys(args).some(k=>!['argv','timeout_ms','wait_ms','completion','preparation'].includes(k)))throw new ControlDenied('job arguments');
        preparation=typeof args.preparation==='string'?control.preparations.get(args.preparation):undefined;
        if(!preparation||preparation.sessionID!==binding.sessionID||preparation.execution!==e.ref||preparation.version!==e.version)throw new ControlDenied('preparation');
        await control.packages.checkPrepared(roots.workDir,preparation);
        operation.controller.signal.throwIfAborted();control.live(binding);
        if(control.verifierExecution(binding).ref!==operation.execution)throw new ControlDenied('verification execution');
        jobBinding.workDir=join(roots.workDir,preparation.directory);
        association={version:e.version,preparation:args.preparation,execution:e.ref,argv:args.argv,files:preparation.files,metadata:preparation.metadata,before:'matched',after:'pending',continuousIntegrity:'unknown',undeclaredDependencies:'unknown'};
        control.record(binding.sessionID,'verification.job.input',true,undefined,structuredClone(association));
      }
      result = await control.jobs.run(jobBinding, args, { signal: operation.controller.signal, deadline: operation.deadline, onRegistered: job => { control.setJob(operation, job); if(operation.execution) control.recordOutput(job,{source:{...control.source(binding,'job',job,operation.execution),callID:call},settled:false,cleanlySettled:false,seq:control.seq}); } });
      const done = control.jobs.waitSettled(jobBinding, operation.job!).then(async terminal=>{
        // Keep the existing verification record/evidence shape; excerpts are reply-only diagnostics.
        const {excerpts,...snapshot}=terminal;
        if(association&&preparation){try{await control.packages.checkPrepared(roots.workDir,preparation);association.after='matched';}catch{association.after='changed_or_unreadable';}
          control.recordVerificationJob(operation.job!,{sessionID:binding.sessionID,execution:operation.execution!,version:String(association.version),association:structuredClone(association),terminal:{state:snapshot.state,exitCode:snapshot.exitCode}});
          control.record(binding.sessionID,'verification.job.terminal',true,undefined,{...association,job:operation.job,terminal:snapshot});
          return {...snapshot,excerpts,inputAssociation:association};}
        return {...snapshot,excerpts};
      });
      keep = true;
      void done.then(snapshot => {
        try {if(control.options.experienceStore && PROCESS_RECORDING_ROLES.includes(binding.role))control.options.experienceStore.finish(pinnedScope!,snapshot.reapIncomplete?'unknown':snapshot.state,stripExcerptsTail(snapshot));}
        catch(error){control.pauseProcess(binding,call);throw error;}
        finally {
          control.settleResource(operation, snapshot.reapIncomplete ? 'cleanup_unknown' : snapshot.state, snapshot.exitCode,
            control.jobs.terminalStreams(jobBinding, snapshot.job), { state: snapshot.state, signal: snapshot.signal, digests: control.jobs.streamDigests(jobBinding, snapshot.job) }, !snapshot.reapIncomplete);
        }
      }, error => {
        // The terminal result itself could not be read: the job's cleanup stays unknown instead of leaving the call active forever.
        control.settleResource(operation, 'cleanup_unknown');
        throw error;
      }).catch(error=>control.record(binding.sessionID,'process.terminal',false,'storage failure',String(error))).catch(()=>undefined).finally(terminalDone);
      // Decision prototype: retain the same RPC/call until terminal cleanup, without a model polling loop.
      if (args.completion === 'terminal' || args.wait_ms === undefined) result = await done;
    } else if (name === 'artifact.publish') {
      if(!operation.execution) throw new ControlDenied('artifact execution');
      const allowed=['source','path','job','stream','resource','start','end'];
      if(Object.keys(args).some(k=>!allowed.includes(k))) throw new ControlDenied('artifact arguments');
      let bytes:Buffer,complete:boolean|null,source:ArtifactSource;
      if(args.source==='file') {
        if(Object.keys(args).some(k=>!['source','path','start','end'].includes(k))) throw new ControlDenied('artifact arguments');
        bytes=await snapshotWork(roots,args.path); complete=null;
        const selected=control.source(binding,'file',call,operation.execution);
        const known=control.fileSources.get(`${binding.sessionID}/${String(args.path)}`);
        const matches=known?.sha256===createHash('sha256').update(bytes).digest('hex');
        source=matches?{...known!.source,selectedExecution:selected.execution!}:{...selected,execution:null,selectedExecution:selected.execution!,path:String(args.path)};
      } else {
        const keys=args.source==='job'?['source','job','stream','start','end']:['source','resource','start','end'];
        if(Object.keys(args).some(k=>!keys.includes(k))) throw new ControlDenied('artifact arguments');
        const key=args.source==='job'?args.job:args.source==='http'?args.resource:undefined;
        const original=typeof key==='string'?control.outputSources.get(key):undefined;
        if(!original || original.source.kind!==args.source || original.source.run!==operation.run || original.source.challenge!==binding.challengeId || original.source.sessionID!==binding.sessionID) throw new ControlDenied('artifact source');
        source=original.source;
        if(args.source==='job') { const output=control.jobs.outputSnapshot(control.jobBinding(binding,roots),args.job,args.stream); bytes=output.bytes; complete=output.complete; source={...source,stream:String(args.stream)}; }
        else { bytes=original.bytes!; complete=original.complete!; }
      }
      const publication=await control.publications.publish(roots.publishedDir,source,bytes,complete,args,()=>{ operation.controller.signal.throwIfAborted(); control.live(binding); });
      result=publication;
      control.record(binding.sessionID,'artifact.published',true,undefined,control.publicationSnapshot().find(p=>p.ref===publication.ref));
      control.markExplicitPublished(publication.ref);
      control.notePublished(operation.execution,publication.ref);
      control.resetSolverStreak(binding.sessionID,publication.sha256);
    } else if(name==='package.publish') {
      if(!operation.execution) throw new ControlDenied('package execution');
      result=await control.packages.publish({source:control.source(binding,'package',call,operation.execution),dir:roots.publishedDir,challenge:control.options.challenges!.find(c=>c.id===binding.challengeId)!},args,()=>{operation.controller.signal.throwIfAborted();control.live(binding);});
      control.notePublished(operation.execution,(result as {version:string}).version);
      control.record(binding.sessionID,'package.published',true,undefined,control.publicationSnapshot().find(p=>p.ref===(result as {version:string}).version));
      // V18 WP-P2 (MF-16): non-blocking readiness of the version just fixed; the existing output fields stay as they are and a failed lookup is `unavailable`.
      result={...(result as Record<string,unknown>),readiness:await control.candidateReadiness(binding.challengeId!,(result as {version:string}).version)};
    } else if(name==='package.read') result=await control.packages.read(operation.run,binding.challengeId!,args);
    else if(name==='verification.report') {
      const e=control.verifierExecution(binding);
      if(e.ref!==operation.execution)throw new ControlDenied('verification execution');
      const active=()=>{operation.controller.signal.throwIfAborted();control.live(binding);if(control.stopReason)throw new ControlDenied('run stopped');if(control.verifierExecution(binding).ref!==e.ref)throw new ControlDenied('verification execution');};
      result=await control.verificationResults.register({run:operation.run,challenge:binding.challengeId!,version:e.version,sessionID:binding.sessionID,execution:e.ref},args,async selection=>{
        if(selection.kind==='artifact'){
          const p=await control.publications.bytes(operation.run,binding.challengeId!,selection.ref);
          if(p.source.kind==='package')throw new ControlDenied('verification evidence');
          return fixEvidence(selection,p.bytes,{kind:'artifact',source:{...p.source,ref:selection.ref},originalComplete:p.record.originalComplete});
        }
        const j=control.verificationJobs.get(selection.job);
        if(!j||j.sessionID!==binding.sessionID||j.execution!==e.ref||j.version!==e.version)throw new ControlDenied('verification job');
        const output=control.jobs.outputSnapshot(control.jobBinding(binding,roots),selection.job,selection.stream);
        return fixEvidence(selection,output.bytes,{kind:'job',source:{...control.outputSources.get(selection.job)!.source,stream:selection.stream},originalComplete:output.complete,association:structuredClone(j.association),terminal:j.terminal,preparation:String(j.association.preparation)});
      },async()=>{
        return control.packages.candidateBytes(operation.run,binding.challengeId!,e.version,active);
      },active);
      control.record(binding.sessionID,'verification.registered',true,undefined,control.verificationResultSnapshot().find(r=>r.result===(result as {result:string}).result));
    }
    else if(name==='package.prepare') {
      if(Object.keys(args).length)throw new ControlDenied('prepare arguments');
      const e=control.verifierExecution(binding);
      const p=await control.packages.prepare(operation.run,binding.challengeId!,e.version,roots.workDir,()=>{operation.controller.signal.throwIfAborted();control.live(binding);if(control.verifierExecution(binding).ref!==e.ref)throw new ControlDenied('verification execution');});
      control.recordPreparation(p.preparation,{...p,sessionID:binding.sessionID,execution:e.ref,version:e.version});
      control.record(binding.sessionID,'package.prepared',true,undefined,{...p,execution:e.ref,version:e.version});
      result={...p,execution:e.ref,version:e.version};
    }
    else if(name==='artifact.read') { control.checkVisibleRef(binding,operation.run,args.ref); result=await control.publications.read(operation.run,binding.challengeId!,args); }
    else if (name === 'job.read') result = control.jobs.read(control.jobBinding(binding, roots), args);
    else if (name === 'job.cancel') result = await control.jobs.cancel(control.jobBinding(binding, roots), args.job);
    else if (name === 'workspace.list') {
      if(args.path==='published') {
        const records=control.visiblePublications(binding,operation.run);
        for(const r of records) await control.publications.bytes(operation.run,binding.challengeId!,r.ref);
        result={path:'published',entries:records.map(r=>({name:`${r.ref}.bin`,type:'file',size:r.size})).sort((a,b)=>a.name.localeCompare(b.name)),truncated:false};
      } else if(typeof args.path==='string'&&args.path.startsWith('published/')) throw new ControlDenied('workspace path');
      // The root listing checks that every root exists; a static-analyst does not create `published/`, so it gets the same fixed names.
      else if(binding.role==='static-analyst'&&(args.path===undefined||args.path===null)) result={path:'',entries:workspaceRootNames(roots).sort().map(name=>({name,type:'dir'})),truncated:false};
      else result=await listWorkspace(roots,args);
    }
    else if (name === 'workspace.read') {
      if(typeof args.path==='string' && args.path.startsWith('published/')) {
        const fixed=await control.publishedBytes(binding,operation.run,args.path);
        result={path:args.path,size:fixed.bytes.length,sha256:fixed.record.sha256,...filePage(fixed.bytes,args.cursor,()=>{throw new ControlDenied('cursor');})};
      } else result=await readWorkspace(roots,args);
    }
    else if (name === 'workspace.view') {
      const segments = splitWorkspacePath(args.path);
      const published = [];
      if (segments[0] === 'published') {
        const fixed = await control.publishedBytes(binding, operation.run, args.path as string);
        published.push({ path: args.path as string, bytes: fixed.bytes });
      }
      const image = await viewWorkspace(roots, args, published);
      operation.controller.signal.throwIfAborted(); control.live(binding);
      if (control.stopReason) throw new ControlDenied('run stopped');
      // <=4*ceil(1 MiB/3) base64 characters plus bounded metadata; never put image bytes in output.
      result = {
        output: JSON.stringify({ path: redactProgressText(segments.join('/'), control.options.redactions).slice(0, 500), mime: image.mime, sha256: image.sha256, size: image.size }),
        attachments: [{ mime: image.mime, url: `data:${image.mime};base64,${image.bytes.toString('base64')}` }]
      } satisfies WorkspaceViewResult;
    }
    else if (name === 'workspace.diff') {
      const published = [];
      for (const path of new Set([args.a, args.b])) {
        const segments = splitWorkspacePath(path);
        if (segments[0] !== 'published') continue;
        const fixed = await control.publishedBytes(binding, operation.run, path as string);
        published.push({ path: path as string, bytes: fixed.bytes });
      }
      result = await diffWorkspace(roots, args, published);
    }
    else if (name === 'workspace.search') {
      const published=[];
      if(args.path===undefined || args.path===null || typeof args.path==='string'&&args.path.startsWith('published')) {
        for(const r of control.visiblePublications(binding,operation.run)) {
          const fixed=await control.publications.bytes(operation.run,binding.challengeId!,r.ref);published.push({path:r.path,bytes:fixed.bytes});
        }
      }
      result=await searchWorkspace(roots,args,published);
    }
    else if (name === 'callback.create') {
      if ((args.responses !== undefined || args.tcp_framing !== undefined) && control.options.budget.allowCallbackRespond !== true) throw new ControlDenied('callback respond disabled');
      if ((args.http_response !== undefined || args.http_routes !== undefined) && !(control.options.budget.allowCallbackHttpStatic === true && control.explicitDeploymentMode === 'local-docker' &&
        control.deployment.callback?.policy === 'allowed' && control.deployment.callback.backend === 'local-listener')) throw new ControlDenied('callback http static disabled');
      result = await control.callbacks.create({ run: operation.run, challengeId: binding.challengeId!, sessionID: binding.sessionID, callbacksDir: roots.callbacksDir ?? '' }, rawArgs, operation.controller.signal);
    }
    else if (name === 'callback.poll') {
      result = await control.callbacks.poll({ run: operation.run, challengeId: binding.challengeId!, sessionID: binding.sessionID }, args, operation.controller.signal);
    }
    else if (name === 'callback.close') {
      result = await control.callbacks.close({ run: operation.run, challengeId: binding.challengeId!, sessionID: binding.sessionID }, args);
    }
    else {
      const written=await writeWorkspace(roots,args);result=written;
      if(operation.execution) control.recordFileSource(`${binding.sessionID}/${written.path}`,{sha256:written.sha256,source:{...control.source(binding,'file',call,operation.execution),path:written.path,callID:call}});
    }
    // V14: an aborted batch still returns its per-item results, but the call as a whole did not complete.
    if (!keep) control.settleResource(operation, name === 'http.batch' && operation.controller.signal.aborted
      ? operation.controller.signal.reason === 'deadline' ? 'timeout' : 'cancelled' : 'completed', undefined, undefined, undefined, undefined, batchHopStarted);
    return result;
  } catch (error) {
    const reason = error instanceof HttpRefused || error instanceof JobRefused || error instanceof WorkspaceRefused || error instanceof CallbackRefused ? error.code :
      error instanceof ControlDenied && error.auditMessage === 'denied: artifact source' && control.criticArtifactRead(binding, name) ? 'artifact source' :
      operation.controller.signal.aborted ? operation.controller.signal.reason === 'deadline' ? 'timeout' : 'cancelled' : 'failed';
    control.settleResource(operation, reason);
    // V5 §2.1.2: only a managed single-request `connection reset` refusal counts; aborts, timeouts and cancellations never do.
    if (name === 'http.request' && !operation.controller.signal.aborted && error instanceof HttpRefused && error.code === 'connection reset') control.knowledge.noteWebConnectionReset(binding.challengeId!);
    // G §4.7: once the target is established as unreachable, a refused connection carries the fixed hand-back hint.
    const unreachable = reason === 'connection refused' ? control.reachability.fact(binding.challengeId!) : undefined;
    // V22 §4.5：callback.create 的參數拒絕只帶封閉短碼，不帶任何原始參數值。
    const argCode = error instanceof CallbackRefused ? error.argCode : undefined;
    // Callback quota refusals keep their counters (scope, kind, count, limit) in the audit detail.
    // A managed connection reset that was not caused by a stop keeps its transport phase and counters there too.
    const transport = name === 'http.request' && !operation.controller.signal.aborted && error instanceof HttpRefused && reason === 'connection reset' ? error.diagnostics : undefined;
    const detail = argCode ? `callback_arg=${argCode}` : error instanceof CallbackRefused && error.detail ? JSON.stringify(error.detail) : transport ? JSON.stringify(transport) : undefined;
    throw error instanceof ControlDenied ? error : new ControlDenied(reason, detail, unreachable
      ? `the target port has refused connections since ${new Date(unreachable.firstSeenAt).toISOString()}; hand back to the Coordinator.`
      : transport ? transportHint(transport)
      : argCode ? callbackArgHint(argCode)
      : reason === 'callback session active limit' ? callbackSessionActiveHint(control.callbacks.limits().active.session)
      : error instanceof WorkspaceRefused && error.hint ? error.hint : undefined);
  } finally { if (!keep) { operation.detachRpc?.(); terminalDone(); } }
}
