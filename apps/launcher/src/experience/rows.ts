// 不碰 db 的 recon_turns 列轉換與指紋。
import { createHash } from 'node:crypto';
import { jsonUtf8Bytes, truncateStringToJsonUtf8Bytes } from './json-bytes.js';
import type { ReconIndexRow, ReconStoredRow } from './recon-types.js';
import { workbookRelationHistory } from './workbook-entries.js';

export function parsedJson(value:unknown) {if(typeof value!=='string'||!value)return null;try{return JSON.parse(value);}catch{return null;}}
export function publicationRef(value:unknown) {const parsed=parsedJson(value);return parsed&&typeof parsed==='object'&&typeof (parsed as {ref?:unknown}).ref==='string'?(parsed as {ref:string}).ref:null;}
export function indexRow(r:ReconStoredRow) {
  const argsMeta=parsedJson(r.args_meta_json),resultMeta=parsedJson(r.result_meta_json);
  const fingerprint=typeof argsMeta?.sha256==='string'?argsMeta.sha256:createHash('sha256').update(String(r.args_json??r.note_json??r.tool??'')).digest('hex');
  return {
    id:Number(r.id),step_id:r.step_id,sequence:Number(r.sequence),cursor:`${r.sequence}:${r.id}`,role:r.role??'recon',
    turn_no:r.turn_no,message_id:r.message_id,session_id:r.session_id,execution_ref:r.execution_ref,
    kind:r.kind,tool:r.tool,status:r.status,fingerprint,
    args_ref:publicationRef(r.args_json),args_shape:parsedJson(r.args_shape_json),
    result_ref:publicationRef(r.result_json),result_sha256:r.result_sha256??null,result_size:r.result_size??null,
    result_complete:!!resultMeta&&resultMeta.complete===true,original_complete:r.original_complete===1,
  };
}
export function row(r:any) {return {...r,args_json:r.args_json?JSON.parse(String(r.args_json)):null,args_meta:r.args_meta_json?JSON.parse(String(r.args_meta_json)):null,args_shape:r.args_shape_json?JSON.parse(String(r.args_shape_json)):null,result_json:r.result_json?JSON.parse(String(r.result_json)):null,result_meta:r.result_meta_json?JSON.parse(String(r.result_meta_json)):null,note_json:r.note_json?JSON.parse(String(r.note_json)):null,original_complete:r.original_complete===1,association:r.message_id?'native_assistant':'unknown'};}
export function indexFingerprint(index:ReconIndexRow[]):string {
  // Incremental serialization matches JSON.stringify(index) byte-for-byte without allocating one huge array string.
  const hash=createHash('sha256');hash.update('[');
  for(let i=0;i<index.length;i++) {
    if(i)hash.update(',');
    let text:string;
    try{text=JSON.stringify(index[i])??'null';}catch{
      const safe:Record<string,unknown>={};
      for(const [k,v] of Object.entries(index[i]!)) {
        safe[k]=k==='args_shape'?null:typeof v==='string'?truncateStringToJsonUtf8Bytes(v,4096):v;
      }
      try{text=JSON.stringify(safe)??'null';}catch{text='null';}
    }
    hash.update(text);
  }
  hash.update(']');
  return hash.digest('hex');
}
/**
 * Single folding of same-challenge workbook relations from the complete ordered row set: supersedes targets, live
 * refutation targets and each live source's effective invalidates targets (whole-field validated, target before
 * source only, target live refutation). Read-time projection only; never mutates stored rows.
 */
export function workbookRelationMaps(allRows:readonly ReconStoredRow[]) {
  const {supersededBy,invalidatedBy,invalidates}=workbookRelationHistory(allRows);
  return {supersededBy,invalidatedBy,invalidates};
}
export function safeJsonUtf8Bytes(value:unknown):number {
  try{return jsonUtf8Bytes(value);}catch{return Number.POSITIVE_INFINITY;}
}
export function uniqueReconKey(base:string,used:Set<string>):string {
  let key=base,n=2;
  while(used.has(key))key=`${base}#${n++}`;
  used.add(key);
  return key;
}
