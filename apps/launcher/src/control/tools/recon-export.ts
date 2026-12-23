/**
 * Recon 紀錄匯出的兩段佇列外 I/O：recon.read 的分頁匯出與 handoff note 的快照凍結。
 * 放在這裡是因為它們只讀紀錄並發佈成品；匯出登記在 ProcessRecorder，額度與狀態在 facade 與其狀態機，經 HandoffHost 取用。
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactPublisher } from '../../artifact-tools.js';
import { RECON_READ_MAX_BYTES, RECON_EXPORT_MAX_BYTES, RECON_EXPORT_CHUNK_BYTES, jsonUtf8Bytes, type ExperienceStore, type ProcessScope, type ProcessStorageState, type PublicPublication, type ReconReadExport, type ReconReadToolResult, type UnavailableReconReadExport } from '../../experience-store.js';
import { digest } from '../../investigation-context.js';
import { redactProgressText } from '../../progress-ledger.js';
import type { HandoffHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import type { Binding } from '../types.js';

export function freezeHandoff(control: HandoffHost, binding:Binding,note:{id:number},scope:ProcessScope) {
  const prior=control.handoffExportOf(Number(note.id));if(prior)return prior;
  const operation=(async()=>{
    const parts:Array<Awaited<ReturnType<ArtifactPublisher['publish']>>>=[];
    try {
      // Freeze row contents before asynchronous publication; later terminal updates cannot alter this snapshot.
      const rows=control.options.experienceStore!.allRecords(scope.run,scope.challenge);
      const fixed={schema:'recon-handoff-v1',run:scope.run,challenge:scope.challenge,handoff_id:Number(note.id),records:rows,
        coverage:{total:rows.length,last_id:rows.at(-1)?.id??null,version:digest(rows),frozen_at:Date.now(),in_flight_ids:rows.filter(r=>r.status==='running').map(r=>r.id)},
        gaps:[...(!rows.some(r=>r.kind==='decision')?['decision not recorded']:[]),...(control.processFailures.has(scope.challenge)?['process storage paused; history may be incomplete']:[])]};
      const dir=control.roots(binding).publishedDir,path=join(dir,`.recon-handoff-${note.id}.json`);
      await mkdir(dir,{recursive:true});
      // This durable intent prevents ambiguous publication from being silently retried.
      try{await writeFile(path,JSON.stringify({state:'publishing',fixed}),{flag:'wx',mode:0o600});}
      catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')return {...note,snapshot:{status:'unknown',reason:'existing export intent; reconcile before retry'}};throw e;}
      const bytes=Buffer.from(JSON.stringify(fixed)),chunk=256*1024;
      for(let start=0;start<bytes.length;start+=chunk){const data=bytes.subarray(start,start+chunk);parts.push(await control.publications.publish(dir,control.source(binding,'file','recon-handoff-part',scope.execution),data,true,{},()=>control.live(binding)));}
      const manifest={schema:'recon-handoff-index-v1',handoff_id:Number(note.id),coverage:fixed.coverage,gaps:fixed.gaps,encoding:'utf8-json',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),parts};
      const manifestBytes=Buffer.from(JSON.stringify(manifest));if(manifestBytes.length>1048576)throw new Error('snapshot index exceeds artifact limit');
      const index=await control.publications.publish(dir,control.source(binding,'file','recon-handoff-index',scope.execution),manifestBytes,true,{},()=>control.live(binding));
      const result={...note,snapshot:{status:'complete',export:index,coverage:fixed.coverage,gaps:fixed.gaps}};
      await writeFile(path,JSON.stringify({state:'complete',fixed,result}),{mode:0o600});
      control.record(binding.sessionID,'recon.snapshot',true,undefined,{handoff_id:note.id,ref:index.ref,coverage:fixed.coverage});return result;
    }catch(error){control.record(binding.sessionID,'recon.snapshot',false,'export incomplete',{handoff_id:note.id,error:control.options.experienceStore!.clean(String(error)),parts:parts.map(p=>p.ref)});return {...note,snapshot:{status:'partial',reason:'note saved; snapshot export incomplete; do not repeat exploration or blindly republish',parts:parts.map(p=>p.ref)}};}
  })();control.registerHandoffExport(Number(note.id),operation);return operation;
}

/** V19 A2: one frozen snapshot, bounded page, single immutable export publication (single, chunked or unavailable). */
export async function executeReconRead(control: HandoffHost, binding: Binding, store: ExperienceStore, scope: ProcessScope, args: unknown): Promise<ReconReadToolResult> {
  const failure = control.processFailures.get(scope.challenge);
  const processStorage: ProcessStorageState = failure
    ? { state: 'paused', at: failure.at, ...(typeof failure.callID === 'string' ? { callID: redactProgressText(String(store.clean(failure.callID)), control.options.redactions) } : {}) }
    : { state: 'available' };
  const planned = store.planReconRead(scope.run, scope.challenge, args, { maxBytes: RECON_READ_MAX_BYTES, maxExportBytes: RECON_EXPORT_MAX_BYTES, processStorage });
  const dir = control.roots(binding).publishedDir;
  let exportPub: ReconReadExport;
  if (planned.exportMode === 'unavailable') {
    control.live(binding);
    control.source(binding, 'file', 'recon-export', scope.execution);
    const unavailable: UnavailableReconReadExport = {
      status: 'unavailable', reason: 'export_exceeds_artifact_limit',
      originalBytes: planned.exportOriginalBytes === undefined ? planned.exportBytes.length : planned.exportOriginalBytes,
      limitBytes: RECON_EXPORT_MAX_BYTES, snapshotFixed: false,
    };
    exportPub = unavailable;
  } else if (planned.exportMode === 'single') {
    exportPub = await control.publications.publish(dir, control.source(binding, 'file', 'recon-export', scope.execution), planned.exportBytes, true, {}, () => control.live(binding));
  } else {
    const chunkBytes = planned.exportChunkBytes ?? Math.min(RECON_EXPORT_CHUNK_BYTES, RECON_EXPORT_MAX_BYTES);
    const parts: PublicPublication[] = [];
    for (let start = 0; start < planned.exportBytes.length; start += chunkBytes) {
      const data = planned.exportBytes.subarray(start, start + chunkBytes);
      parts.push(await control.publications.publish(dir, control.source(binding, 'file', 'recon-export-part', scope.execution), data, true, {}, () => control.live(binding)));
    }
    const manifest = { schema: 'recon-export-index-v1', encoding: 'utf8-markdown-json', included_ids: [...planned.includedIds], size: planned.exportBytes.length, sha256: planned.exportSha256, parts };
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    if (manifestBytes.length > RECON_EXPORT_MAX_BYTES) throw new ControlDenied('control error', 'recon.read export index exceeded byte bound');
    const indexPub = await control.publications.publish(dir, control.source(binding, 'file', 'recon-export-index', scope.execution), manifestBytes, true, {}, () => control.live(binding));
    exportPub = { ...indexPub, chunked: true, part_count: parts.length, total_bytes: planned.exportBytes.length, total_sha256: planned.exportSha256 };
  }
  const finalResult: ReconReadToolResult = { ...planned.pageWithoutExport, export: exportPub };
  if (jsonUtf8Bytes(finalResult) > RECON_READ_MAX_BYTES) throw new ControlDenied('control error', 'recon.read exceeded byte bound');
  return finalResult;
}
