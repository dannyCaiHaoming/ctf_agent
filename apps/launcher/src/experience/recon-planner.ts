// recon.read 的單一快照、分頁選取、超限摘要與匯出規劃。
import { createHash } from 'node:crypto';
import type { DatabaseSync as SQLiteDatabase } from 'node:sqlite';
import { jsonUtf8Bytes, truncateStringToJsonUtf8Bytes, wellFormedString } from './json-bytes.js';
import type { ReconPresenter } from './recon-presenter.js';
import {
  RECON_EXPORT_CHUNK_BYTES, RECON_EXPORT_FOOTER, RECON_EXPORT_HEADER, RECON_EXPORT_MAX_BYTES, RECON_IN_FLIGHT_CAP, RECON_META_FIELDS,
  RECON_PAYLOAD_FIELDS, RECON_READ_MAX_BYTES, RECON_READ_MIN_BYTES, RECON_SCALAR_FIELDS, RECON_SELECTOR_SCHEMA, RECON_TRUNCATED_FIELD_ORDER,
  RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES, WORST_CASE_CHUNKED_EXPORT, selectReconRows, type PlanReconReadOptions, type PlannedReconRead,
  type PublicPublication, type ReconFittedPage, type ReconIndexRow, type ReconReadCoverage, type ReconReadPageBody, type ReconSelectionEvaluation,
  type ReconStoredRow
} from './recon-types.js';
import { indexFingerprint, indexRow, safeJsonUtf8Bytes, workbookRelationMaps } from './rows.js';

/**
 * One immutable snapshot, deterministic page selection and export planning for recon.read.
 * `records()` keeps its historical default shape; this path applies the single presentation projection
 * (redaction before preview/measurement/export), enforces the 24,000 B tool ceiling and every export ref <= 1 MiB.
 * Cursor continuation of `after_id` changes the query basis (total/fingerprint), and in a non-monotonic seeded DB
 * only the normal store write/migration invariant (id and sequence in the same order) makes cursor continuation complete.
 */
export function planReconRead(db:SQLiteDatabase,presenter:ReconPresenter,run:string,challenge:string,args:unknown={},options:PlanReconReadOptions={}):PlannedReconRead {
  const maxBytes=options.maxBytes??RECON_READ_MAX_BYTES;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<RECON_READ_MIN_BYTES||maxBytes>RECON_READ_MAX_BYTES)throw new Error('invalid recon.read maxBytes');
  const maxExportBytes=options.maxExportBytes??RECON_EXPORT_MAX_BYTES;
  if(!Number.isSafeInteger(maxExportBytes)||maxExportBytes<=0||maxExportBytes>RECON_EXPORT_MAX_BYTES)throw new Error('invalid recon.read maxExportBytes');
  const selector=RECON_SELECTOR_SCHEMA.parse(args);
  const processStorage=presenter.freezeReconProcessStorage(options.processStorage);
  const rows=db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
  const relationMaps=workbookRelationMaps(rows);
  const {basis,all}=selectReconRows(rows,selector);
  const fullRawIndex=basis.map(r=>indexRow(r)) as ReconIndexRow[];
  const fingerprint=indexFingerprint(fullRawIndex);
  const fullPresentIndex=fullRawIndex.map((row,i)=>presenter.presentReconIndexRow(row,basis[i]));
  const presentIndexById=new Map<number,ReconIndexRow>();
  for(let i=0;i<basis.length;i++)presentIndexById.set(Number(basis[i]!.id),fullPresentIndex[i]!);
  const allInFlightIds=basis.filter(r=>r.status==='running').map(r=>Number(r.id));
  const idsMode=selector.ids!==undefined;
  const limit=selector.limit;
  const presentedById=new Map<number,Record<string,unknown>>();
  const presentFor=(r:ReconStoredRow):Record<string,unknown>=>{
    const id=Number(r.id);let p=presentedById.get(id);
    if(!p){p=presenter.presentReconRecord(r,relationMaps.supersededBy,relationMaps.invalidatedBy);presentedById.set(id,p);}
    return p;
  };
  const includedIdsOf=(selected:ReconStoredRow[])=>selected.map(r=>Number(r.id));
  const buildCoverage=(selected:ReconStoredRow[],indexShown:ReconIndexRow[],inFlightShown:number[],truncatedIds:number[]|undefined):ReconReadCoverage=>{
    const returned=selected.length,hasMore=returned<all.length;
    const remainingIds=idsMode&&hasMore?basis.slice(returned).map(r=>Number(r.id)):undefined;
    const remaining=idsMode?remainingIds?.length??0:all.length-returned;
    const last=selected.at(-1);
    const next_cursor=hasMore&&!idsMode&&last?`${last.sequence}:${last.id}`:null;
    const coverage:ReconReadCoverage={total:basis.length,returned,remaining,complete:!hasMore,next_cursor,included_ids:includedIdsOf(selected)};
    if(indexShown.length<fullPresentIndex.length) {
      coverage.index_truncated=true;coverage.index_total=fullPresentIndex.length;coverage.index_returned=indexShown.length;coverage.index_omitted=fullPresentIndex.length-indexShown.length;
    }
    if(inFlightShown.length<allInFlightIds.length) {
      coverage.in_flight_total=allInFlightIds.length;coverage.in_flight_omitted=allInFlightIds.length-inFlightShown.length;
    }
    if(truncatedIds&&truncatedIds.length)coverage.truncated_record_ids=truncatedIds;
    return coverage;
  };
  const buildPage=(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],inFlightShown:number[],truncatedIds?:number[]):ReconReadPageBody=>{
    const coverage=buildCoverage(selected,indexShown,inFlightShown,truncatedIds);
    const hasMore=selected.length<all.length,last=selected.at(-1);
    const next_cursor=hasMore&&!idsMode&&last?`${last.sequence}:${last.id}`:null;
    const remainingIds=idsMode&&hasMore?basis.slice(selected.length).map(r=>Number(r.id)):undefined;
    return {
      records:pageRecords,index:indexShown,next_cursor,done:!hasMore,fingerprint,coverage,in_flight_ids:inFlightShown,process_storage:processStorage,
      ...(remainingIds?{remaining_ids:remainingIds}:{}),
    };
  };
  const candidateBytes=(page:ReconReadPageBody)=>{
    try{return jsonUtf8Bytes({...page,export:WORST_CASE_CHUNKED_EXPORT});}
    catch{return Number.POSITIVE_INFINITY;}
  };
  const fitInFlight=(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],truncatedIds?:number[]):ReconFittedPage|null=>{
    const fullPage=buildPage(selected,pageRecords,indexShown,allInFlightIds,truncatedIds);
    if(candidateBytes(fullPage)<=maxBytes)return {inFlight:allInFlightIds,page:fullPage};
    const total=allInFlightIds.length;
    if(total===0)return null;
    const maxPrefix=Math.min(total-1,RECON_IN_FLIGHT_CAP);
    const buildPrefix=(k:number)=>buildPage(selected,pageRecords,indexShown,allInFlightIds.slice(0,k),truncatedIds);
    const zero=buildPrefix(0);
    if(candidateBytes(zero)>maxBytes)return null;
    let bestK=0,bestPage=zero;
    let lo=0,hi=maxPrefix;
    while(lo<hi) {
      const mid=Math.ceil((lo+hi)/2);
      const page=buildPrefix(mid);
      if(candidateBytes(page)<=maxBytes){bestK=mid;bestPage=page;lo=mid;}else hi=mid-1;
    }
    return {inFlight:allInFlightIds.slice(0,bestK),page:bestPage};
  };
  const buildExport=(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],inFlightShown:number[],coverage:ReconReadCoverage,nextCursor:string|null,done:boolean,remainingIds:number[]|undefined):{bytes:Buffer;sha256:string}=>{
    const exportIndex=selected.map(r=>presentIndexById.get(Number(r.id))!);
    const doc:Record<string,unknown>={
      schema:'recon-read-export-v1',records:fullRecords,index:exportIndex,next_cursor:nextCursor,done,fingerprint,coverage,
      in_flight_ids:inFlightShown,process_storage:processStorage,
      ...(remainingIds?{remaining_ids:remainingIds}:{}),
      ...(coverage.in_flight_total!==undefined?{in_flight_total:coverage.in_flight_total,in_flight_omitted:coverage.in_flight_omitted}:{}),
    };
    const serialized=JSON.stringify(doc);
    const bytes=Buffer.from(RECON_EXPORT_HEADER+serialized+RECON_EXPORT_FOOTER,'utf8');
    return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  // Mathematical capacity check only: it says whether a manifest of this part count fits maxExportBytes;
  // it makes no claim that arbitrarily large rows are serializable within Node's MAX_STRING_LENGTH.
  const chunkedManifestUpperBound=(partCount:number,includedIds:number[],exportSize:number):number=>{
    const partPlaceholder:PublicPublication={
      ref:'f'.repeat(36),path:`published/${'f'.repeat(36)}.bin`,sha256:'f'.repeat(64),size:maxExportBytes,start:exportSize,end:exportSize,
      originalBytes:exportSize,originalComplete:false,rangeComplete:true,snapshotFixed:true,
    };
    const base=jsonUtf8Bytes({schema:'recon-export-index-v1',encoding:'utf8-markdown-json',included_ids:includedIds,size:exportSize,sha256:'f'.repeat(64),parts:[] as PublicPublication[]});
    const partBytes=jsonUtf8Bytes(partPlaceholder);
    return base+partCount*(partBytes+1)-1;
  };
  const classifyExport=(bytes:Buffer,includedIds:number[]):{mode:'single'|'chunked'|'unavailable';originalBytes:number;chunkBytes?:number}=>{
    const originalBytes=bytes.length;
    if(bytes.length<=maxExportBytes)return {mode:'single',originalBytes};
    const chunkBytes=Math.min(RECON_EXPORT_CHUNK_BYTES,maxExportBytes);
    if(chunkBytes<=0)return {mode:'unavailable',originalBytes};
    const partCount=Math.ceil(bytes.length/chunkBytes);
    if(chunkedManifestUpperBound(partCount,includedIds,bytes.length)<=maxExportBytes)return {mode:'chunked',originalBytes,chunkBytes};
    return {mode:'unavailable',originalBytes};
  };
  const finishEvaluation=(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],fitted:ReconFittedPage):ReconSelectionEvaluation|null=>{
    const includedIds=includedIdsOf(selected);
    let built:{bytes:Buffer;sha256:string}|null=null;
    try{built=buildExport(selected,fullRecords,fitted.inFlight,fitted.page.coverage,fitted.page.next_cursor,fitted.page.done,fitted.page.remaining_ids);}catch{built=null;}
    if(!built)return {pageWithoutExport:fitted.page,exportMode:'unavailable',exportBytes:Buffer.alloc(0),exportSha256:'',includedIds,exportOriginalBytes:null};
    if(selected.length>=2&&built.bytes.length>maxExportBytes)return null;
    const classified=classifyExport(built.bytes,includedIds);
    return {pageWithoutExport:fitted.page,exportMode:classified.mode,exportBytes:built.bytes,exportSha256:built.sha256,includedIds,exportOriginalBytes:classified.originalBytes,
      ...(classified.chunkBytes!==undefined?{exportChunkBytes:classified.chunkBytes}:{})};
  };
  const evaluateUntruncated=(indexMode:'full'|'page'|'empty',selected:ReconStoredRow[],fixedInFlight?:number[]):ReconSelectionEvaluation|null=>{
    const pageRecords=selected.map(presentFor);
    const indexShown=indexMode==='full'?fullPresentIndex:indexMode==='page'?selected.map(r=>presentIndexById.get(Number(r.id))!):[];
    let fitted:ReconFittedPage|null;
    if(fixedInFlight) {
      const page=buildPage(selected,pageRecords,indexShown,fixedInFlight);
      fitted=candidateBytes(page)<=maxBytes?{inFlight:fixedInFlight,page}:null;
    } else fitted=fitInFlight(selected,pageRecords,indexShown);
    if(!fitted)return null;
    return finishEvaluation(selected,pageRecords,fitted);
  };
  const greedy=(indexMode:'full'|'page'|'empty',fixInFlightAfterFirst=false):ReconSelectionEvaluation|null=>{
    if(all.length===0)return null;
    let best=evaluateUntruncated(indexMode,[all[0]!]);
    if(!best)return null;
    // Phase 1 keeps the first candidate's in-flight set fixed: adding a record must not shrink it to fit.
    const fixedInFlight=fixInFlightAfterFirst?best.pageWithoutExport.in_flight_ids:undefined;
    const maxCount=Math.min(all.length,limit);
    for(let count=2;count<=maxCount;count++) {
      const candidate=evaluateUntruncated(indexMode,all.slice(0,count),fixedInFlight);
      if(!candidate)break;
      best=candidate;
    }
    return best;
  };
  const toPlanned=(evaluation:ReconSelectionEvaluation):PlannedReconRead=>({
    pageWithoutExport:evaluation.pageWithoutExport,exportMode:evaluation.exportMode,exportBytes:evaluation.exportBytes,exportSha256:evaluation.exportSha256,
    includedIds:evaluation.includedIds,exportOriginalBytes:evaluation.exportOriginalBytes,
    ...(evaluation.exportChunkBytes!==undefined?{exportChunkBytes:evaluation.exportChunkBytes}:{}),
  });
  if(all.length===0) {
    const fullFit=fitInFlight([],[],fullPresentIndex);
    if(fullFit){const done=finishEvaluation([],[],fullFit);if(done)return toPlanned(done);}
    const emptyFit=fitInFlight([],[],[]);
    if(emptyFit){const done=finishEvaluation([],[],emptyFit);if(done)return toPlanned(done);}
    throw new Error('recon.read empty page exceeds byte bound');
  }
  const phase1=greedy('full',true);if(phase1)return toPlanned(phase1);
  const phase2=greedy('page');if(phase2)return toPlanned(phase2);
  const phase3=greedy('empty');if(phase3)return toPlanned(phase3);
  const phase4=evaluateReconPhase4(all[0]!,presentFor,fitInFlight,finishEvaluation,maxBytes);
  if(!phase4)throw new Error('recon.read page exceeds byte bound');
  return toPlanned(phase4);
}
export function evaluateReconPhase4(
  firstRow:ReconStoredRow,
  presentFor:(r:ReconStoredRow)=>Record<string,unknown>,
  fitInFlight:(selected:ReconStoredRow[],pageRecords:Record<string,unknown>[],indexShown:ReconIndexRow[],truncatedIds?:number[])=>ReconFittedPage|null,
  finishEvaluation:(selected:ReconStoredRow[],fullRecords:Record<string,unknown>[],fitted:ReconFittedPage)=>ReconSelectionEvaluation|null,
  maxBytes:number,
):ReconSelectionEvaluation|null {
  const fullRecord=presentFor(firstRow);
  const selected=[firstRow];
  const truncatedRecordIds=[Number(firstRow.id)];
  const emptyIndex:ReconIndexRow[]=[];
  const scalar:Record<string,unknown>={};
  const scalarTruncated=new Set<string>();
  const addScalar=(name:string,cap?:number)=>{
    if(!(name in fullRecord))return;
    const value=fullRecord[name];
    if(cap!==undefined&&typeof value==='string') {
      const cut=truncateStringToJsonUtf8Bytes(value,cap);
      if(cut!==value)scalarTruncated.add(name);
      scalar[name]=cut;
    } else if(typeof value==='string') {
      const wf=wellFormedString(value);
      if(wf!==value)scalarTruncated.add(name);
      scalar[name]=wf;
    } else scalar[name]=value;
  };
  addScalar('step_id',130);addScalar('role',66);addScalar('session_id',130);addScalar('execution_ref',130);addScalar('message_id',130);
  addScalar('turn_no');addScalar('call_id',130);addScalar('tool',130);addScalar('result_sha256',130);addScalar('result_size');
  addScalar('original_complete');addScalar('association');addScalar('created_at');addScalar('updated_at');addScalar('finished_at');addScalar('superseded_by');
  const rawKind=typeof fullRecord.kind==='string'?fullRecord.kind:String(fullRecord.kind??'');
  const kindOut=['tool','decision','handoff'].includes(rawKind)?rawKind:truncateStringToJsonUtf8Bytes(rawKind,32);
  const kindTruncated=kindOut!==rawKind;
  const rawStatus=fullRecord.status===null||fullRecord.status===undefined?null:typeof fullRecord.status==='string'?fullRecord.status:String(fullRecord.status);
  const statusOut=typeof rawStatus==='string'?truncateStringToJsonUtf8Bytes(rawStatus,32):null;
  const statusTruncated=rawStatus!==statusOut;
  const coreBase={id:Number(fullRecord.id),sequence:Number(fullRecord.sequence),kind:kindOut,status:statusOut,record_truncated:true as const};
  const baseTruncated=new Set<string>([...scalarTruncated,...(kindTruncated?['kind']:[]),...(statusTruncated?['status']:[])]);
  const meta:Record<string,unknown>={};
  const metaTruncated=new Set<string>();
  const summarizeMeta=(name:'args_meta'|'result_meta',value:unknown):unknown=>{
    if(value===null||value===undefined)return null;
    if(safeJsonUtf8Bytes(value)<=512)return value;
    metaTruncated.add(name);
    const src=value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
    const summary:Record<string,unknown>={};
    for(const key of ['sha256','size','complete','storage','transformation'] as const) {
      if(!(key in src))continue;
      const field=src[key];
      if(typeof field==='string')summary[key]=truncateStringToJsonUtf8Bytes(field,130);
      else summary[key]=field;
    }
    if(Array.isArray(src.redactions))summary.redactions_count=src.redactions.length;
    return summary;
  };
  const invalidatedByValue=fullRecord.invalidated_by;
  if(invalidatedByValue!==undefined) {
    if(safeJsonUtf8Bytes(invalidatedByValue)<=512)meta.invalidated_by=invalidatedByValue;
    else {meta.invalidated_by={truncated:true,count:Array.isArray(invalidatedByValue)?invalidatedByValue.length:0};metaTruncated.add('invalidated_by');}
  }
  for(const name of ['args_meta','result_meta'] as const) {
    const value=fullRecord[name];
    if(value===null||value===undefined){meta[name]=null;continue;}
    if(safeJsonUtf8Bytes(value)<=512)meta[name]=value;
    else meta[name]=summarizeMeta(name,value);
  }
  const shapeValue=fullRecord.args_shape;
  if(shapeValue===null||shapeValue===undefined)meta.args_shape=null;
  else if(safeJsonUtf8Bytes(shapeValue)<=512)meta.args_shape=shapeValue;
  else {meta.args_shape=null;metaTruncated.add('args_shape');}
  type ReconPayloadInfo={name:typeof RECON_PAYLOAD_FIELDS[number];value:unknown;rawSerialized:string;originalBytes:number|null;jsonBytes:number};
  const payloadInfos:ReconPayloadInfo[]=RECON_PAYLOAD_FIELDS.flatMap((name):ReconPayloadInfo[]=>{
    const value=fullRecord[name];
    if(value===null||value===undefined)return [];
    try {
      const rawSerialized=typeof value==='string'?value:JSON.stringify(value)??'null';
      return [{name,value,rawSerialized,originalBytes:Buffer.byteLength(rawSerialized,'utf8'),jsonBytes:safeJsonUtf8Bytes(value)}];
    } catch {
      return [{name,value,rawSerialized:'',originalBytes:null,jsonBytes:Number.MAX_SAFE_INTEGER}];
    }
  }).sort((a,b)=>a.jsonBytes-b.jsonBytes||RECON_PAYLOAD_FIELDS.indexOf(a.name)-RECON_PAYLOAD_FIELDS.indexOf(b.name));
  const truncatedOrder:readonly string[]=RECON_TRUNCATED_FIELD_ORDER;
  const buildTruncatedFields=(extra:Iterable<string>)=>[...new Set<string>(extra)].filter(name=>truncatedOrder.includes(name)).sort((a,b)=>truncatedOrder.indexOf(a)-truncatedOrder.indexOf(b));
  const presentMetaNames=new Set(RECON_META_FIELDS.filter(name=>fullRecord[name]!==null&&fullRecord[name]!==undefined));
  const presentPayloadNames=new Set(payloadInfos.map(i=>i.name));
  const presentScalarNames=new Set(RECON_SCALAR_FIELDS.filter(name=>name in fullRecord&&fullRecord[name]!==null&&fullRecord[name]!==undefined));
  const makeSummaryRecord=(body:Record<string,unknown>,truncated:Iterable<string>)=>({...coreBase,...body,truncated_fields:buildTruncatedFields(truncated)});
  const tryFitSummary=(summary:Record<string,unknown>):ReconFittedPage|null=>fitInFlight(selected,[summary],emptyIndex,truncatedRecordIds);
  const evaluatePayloadTier=(tier:'4A'|'4B'):ReconSelectionEvaluation|null=>{
    const shellOf=(info:typeof payloadInfos[number])=>tier==='4A'?{truncated:true,original_bytes:info.originalBytes,preview:''}:{truncated:true,original_bytes:info.originalBytes};
    const buildPayloadRecord=(kept:Set<string>,previews?:Map<string,string>)=>{
      const body:Record<string,unknown>={...scalar,...meta};
      for(const name of RECON_PAYLOAD_FIELDS) {
        const value=fullRecord[name];
        if(value===null||value===undefined){body[name]=null;continue;}
        const info=payloadInfos.find(i=>i.name===name)!;
        if(kept.has(name))body[name]=value;
        else if(previews&&previews.has(name))body[name]={truncated:true,original_bytes:info.originalBytes,preview:previews.get(name)!};
        else body[name]=shellOf(info);
      }
      const truncated=new Set<string>([...baseTruncated,...metaTruncated]);
      for(const info of payloadInfos)if(!kept.has(info.name))truncated.add(info.name);
      return makeSummaryRecord(body,truncated);
    };
    const initial=buildPayloadRecord(new Set());
    let fitted=tryFitSummary(initial);
    if(!fitted)return null;
    const kept=new Set<string>();
    for(const info of payloadInfos) {
      const trial=new Set(kept);trial.add(info.name);
      const trialFitted=tryFitSummary(buildPayloadRecord(trial));
      if(!trialFitted)break;
      kept.add(info.name);fitted=trialFitted;
    }
    if(tier==='4B') {
      return finishEvaluation(selected,[fullRecord],fitted);
    }
    const emptyRecord=buildPayloadRecord(kept);
    const emptyPage=fitInFlight(selected,[emptyRecord],emptyIndex,truncatedRecordIds)??fitted;
    const remaining=Math.max(0,maxBytes-safeJsonUtf8Bytes({...emptyPage.page,export:WORST_CASE_CHUNKED_EXPORT}));
    const truncatedInfos=payloadInfos.filter(i=>!kept.has(i.name));
    const perFieldBudget=truncatedInfos.length?Math.floor(remaining/truncatedInfos.length):0;
    const previews=new Map<string,string>();
    for(const info of truncatedInfos)previews.set(info.name,truncateStringToJsonUtf8Bytes(info.rawSerialized,Math.min(RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES,perFieldBudget+2)));
    const record=buildPayloadRecord(kept,previews);
    const withPreviews=fitInFlight(selected,[record],emptyIndex,truncatedRecordIds);
    if(!withPreviews) {
      const fallback=buildPayloadRecord(kept);
      const fallbackFit=fitInFlight(selected,[fallback],emptyIndex,truncatedRecordIds);
      return fallbackFit?finishEvaluation(selected,[fullRecord],fallbackFit):null;
    }
    return finishEvaluation(selected,[fullRecord],withPreviews);
  };
  const tier4A=evaluatePayloadTier('4A');if(tier4A)return tier4A;
  const tier4B=evaluatePayloadTier('4B');if(tier4B)return tier4B;
  const omitted4C=new Set<string>([...baseTruncated,...presentMetaNames,...presentPayloadNames]);
  const summary4C=makeSummaryRecord({...scalar},omitted4C);
  const fitted4C=tryFitSummary(summary4C);
  if(fitted4C)return finishEvaluation(selected,[fullRecord],fitted4C);
  const omitted4D=new Set<string>([...omitted4C,...presentScalarNames]);
  const summary4D=makeSummaryRecord({},omitted4D);
  const fitted4D=tryFitSummary(summary4D);
  if(fitted4D)return finishEvaluation(selected,[fullRecord],fitted4D);
  const fallbackPage=fitInFlight(selected,[summary4D],emptyIndex,truncatedRecordIds)??null;
  if(!fallbackPage)throw new Error('recon.read Tier 4D exceeds byte bound');
  return finishEvaluation(selected,[fullRecord],fallbackPage);
}
