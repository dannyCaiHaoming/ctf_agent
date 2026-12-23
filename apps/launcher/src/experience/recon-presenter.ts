// Recon 記錄與索引列的去敏呈現。
import { truncateStringToJsonUtf8Bytes, wellFormedString } from './json-bytes.js';
import {
  RECON_HASH_RE, RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES, SENSITIVE_RECON_KEY, isPublicationMeta, isTrustedEvidenceRef, isTrustedHostRef,
  isTrustedPublicationObject, type ProcessStorageState, type ReconIndexRow, type ReconStoredRow
} from './recon-types.js';
import { parsedJson, row as decodeRow, uniqueReconKey } from './rows.js';

/** recon.read／記錄呈現的唯一去敏投影；clean 由 ExperienceStore 注入，呼叫當下才取最新的密鑰清單。 */
export class ReconPresenter {
  constructor(private readonly clean:(value:unknown)=>unknown) {}
  private cleanReconString(value:string):string {
    const cleaned:unknown=this.clean(value);
    return wellFormedString(typeof cleaned==='string'?cleaned:String(cleaned));
  }
  private cleanReconTextOrValue(value:unknown):unknown {
    return typeof value==='string'?this.cleanReconString(value):this.cleanReconValue(value);
  }
  private cleanReconHostIdentifier(value:unknown):string|null {
    if(value===null||value===undefined)return null;
    const text=typeof value==='string'?value:String(value);
    return isTrustedHostRef(text)?wellFormedString(text):this.cleanReconString(text);
  }
  private cleanReconHash(value:unknown):string|null {
    if(value===null||value===undefined)return null;
    const text=typeof value==='string'?value:String(value);
    return RECON_HASH_RE.test(text)?wellFormedString(text):this.cleanReconString(text);
  }
  private cleanReconValue(value:unknown):unknown {
    type CleanTask={value:unknown;set:(v:unknown)=>void};
    let result:unknown=undefined;
    const stack:CleanTask[]=[{value,set:v=>{result=v;}}];
    while(stack.length) {
      const task=stack.pop()!;
      const current=task.value;
      if(typeof current==='string'){task.set(this.cleanReconString(current));continue;}
      if(Array.isArray(current)) {
        const arr:unknown[]=new Array(current.length);
        task.set(arr);
        for(let i=0;i<current.length;i++){const idx=i;stack.push({value:current[i],set:v=>{arr[idx]=v;}});}
        continue;
      }
      if(current&&typeof current==='object') {
        const obj=current as Record<string,unknown>;
        const sourceEntries:[string,unknown][]=[];
        if(obj.encoding==='base64') {
          for(const [k,v] of Object.entries(obj)) {
            if((k==='data'||k==='content')&&typeof v==='string')sourceEntries.push([k,Buffer.from(v,'base64').toString('utf8')]);
            else if(k==='encoding')sourceEntries.push([k,'utf8']);
            else sourceEntries.push([k,v]);
          }
        } else for(const [k,v] of Object.entries(obj))sourceEntries.push([k,v]);
        const used=new Set<string>(),entries:[string,unknown][]=[],pending:{key:string;value:unknown}[]=[];
        for(const [k,v] of sourceEntries) {
          if(k==='reasoning_content')continue;
          const outKey=uniqueReconKey(this.cleanReconString(k),used);
          const lastKey=k.split('.').at(-1)??k;
          if(SENSITIVE_RECON_KEY.test(lastKey)){entries.push([outKey,'<redacted>']);}
          else {entries.push([outKey,undefined]);pending.push({key:outKey,value:v});}
        }
        const out=Object.fromEntries(entries);
        task.set(out);
        for(const item of pending)stack.push({value:item.value,set:v=>{out[item.key]=v;}});
        continue;
      }
      task.set(current);
    }
    return result;
  }
  private cleanReconMeta(value:unknown):unknown {
    if(value===null||value===undefined)return null;
    if(typeof value!=='object'||Array.isArray(value))return this.cleanReconValue(value);
    const entries:[string,unknown][]=[],used=new Set<string>();
    for(const [k,v] of Object.entries(value as Record<string,unknown>)) {
      if(k==='reasoning_content')continue;
      const outKey=uniqueReconKey(this.cleanReconString(k),used);
      if(SENSITIVE_RECON_KEY.test(k)) {entries.push([outKey,'<redacted>']);continue;}
      if(k==='sha256'&&typeof v==='string'&&RECON_HASH_RE.test(v)) {entries.push([outKey,wellFormedString(v)]);continue;}
      if((k==='size'||k==='original_size')&&(typeof v==='number'||v===null)) {entries.push([outKey,v]);continue;}
      if(k==='complete'&&(typeof v==='boolean'||v===null)) {entries.push([outKey,v]);continue;}
      if(k==='storage'&&(v===null||v==='inline'||v==='artifact')) {entries.push([outKey,v]);continue;}
      if(k==='transformation'&&(v===null||v==='redacted'||v==='none')) {entries.push([outKey,v]);continue;}
      if(k==='redactions'&&Array.isArray(v)) {entries.push([outKey,v.map(x=>typeof x==='string'?this.cleanReconString(x):this.cleanReconValue(x))]);continue;}
      entries.push([outKey,this.cleanReconValue(v)]);
    }
    return Object.fromEntries(entries);
  }
  private cleanReconPublication(value:unknown):unknown {
    if(!isTrustedPublicationObject(value))return this.cleanReconValue(value);
    const obj=value as Record<string,unknown>;
    const entries:[string,unknown][]=[],used=new Set<string>();
    const known:[string,unknown][]=[
      ['ref',wellFormedString(String(obj.ref))],['path',wellFormedString(String(obj.path))],['sha256',wellFormedString(String(obj.sha256))],
      ['size',obj.size],['start',obj.start],['end',obj.end],['originalBytes',obj.originalBytes],
      ['originalComplete',obj.originalComplete],['rangeComplete',true],['snapshotFixed',true],
    ];
    for(const [k,v] of known){used.add(k);entries.push([k,v]);}
    for(const [k,v] of Object.entries(obj)) {
      if(known.some(([name])=>name===k)||k==='reasoning_content')continue;
      const outKey=uniqueReconKey(this.cleanReconString(k),used);
      const lastKey=k.split('.').at(-1)??k;
      entries.push([outKey,SENSITIVE_RECON_KEY.test(lastKey)?'<redacted>':this.cleanReconValue(v)]);
    }
    return Object.fromEntries(entries);
  }
  private cleanReconNote(value:unknown):unknown {
    const cleaned=this.cleanReconValue(value);
    if(!value||typeof value!=='object'||Array.isArray(value))return cleaned;
    if(!cleaned||typeof cleaned!=='object'||Array.isArray(cleaned))return cleaned;
    const original=value as Record<string,unknown>,out=cleaned as Record<string,unknown>;
    const trustedEvidence=new Set<string>();
    if(Array.isArray(original.evidence_refs)) {
      out.evidence_refs=original.evidence_refs.map(v=>{
        if(typeof v==='string'&&isTrustedEvidenceRef(v)){trustedEvidence.add(v);return wellFormedString(v);}
        return this.cleanReconValue(v);
      });
    }
    // Premise refs are host-validated only when they belong to this workbook entry's trusted evidence_refs.
    if(typeof original.slot==='string'&&Array.isArray(original.premises)&&Array.isArray(out.premises)) {
      const origPremises=original.premises,outPremises=out.premises;
      for(let i=0;i<origPremises.length&&i<outPremises.length;i++) {
        const op=origPremises[i],np=outPremises[i];
        if(!op||typeof op!=='object'||Array.isArray(op)||!np||typeof np!=='object'||Array.isArray(np))continue;
        const refs=(op as Record<string,unknown>).refs;
        if(!Array.isArray(refs))continue;
        (np as Record<string,unknown>).refs=refs.map(v=>typeof v==='string'&&trustedEvidence.has(v)&&isTrustedEvidenceRef(v)?wellFormedString(v):this.cleanReconValue(v));
      }
    }
    return out;
  }
  private trustedPublicationRef(raw:ReconStoredRow,which:'args'|'result'):string|null {
    const payload=parsedJson(which==='args'?raw.args_json:raw.result_json);
    const meta=parsedJson(which==='args'?raw.args_meta_json:raw.result_meta_json);
    return isPublicationMeta(meta)&&isTrustedPublicationObject(payload)?wellFormedString(String(payload.ref)):null;
  }
  presentReconIndexRow(row:ReconIndexRow,raw?:ReconStoredRow):ReconIndexRow {
    const role=typeof row.role==='string'?wellFormedString(row.role):String(row.role??'');
    const kind=typeof row.kind==='string'?wellFormedString(row.kind):String(row.kind??'');
    const session=typeof row.session_id==='string'?row.session_id:String(row.session_id??'');
    const fingerprint=typeof row.fingerprint==='string'?row.fingerprint:String(row.fingerprint??'');
    return {
      ...row,
      step_id:this.cleanReconHostIdentifier(row.step_id),
      role,kind,
      tool:row.tool===null||row.tool===undefined?null:this.cleanReconString(String(row.tool)),
      message_id:row.message_id===null||row.message_id===undefined?null:this.cleanReconString(String(row.message_id)),
      session_id:this.cleanReconString(session),
      execution_ref:this.cleanReconHostIdentifier(row.execution_ref),
      status:row.status===null||row.status===undefined?null:this.cleanReconString(String(row.status)),
      fingerprint:RECON_HASH_RE.test(fingerprint)?wellFormedString(fingerprint):this.cleanReconString(fingerprint),
      args_ref:raw?this.trustedPublicationRef(raw,'args'):null,
      args_shape:this.cleanReconValue(row.args_shape),
      result_ref:raw?this.trustedPublicationRef(raw,'result'):null,
      result_sha256:this.cleanReconHash(row.result_sha256),
    };
  }
  presentReconRecord(r:ReconStoredRow,supersededBy:Map<number,number>,invalidatedBy?:Map<number,number[]>):Record<string,unknown> {
    const base=decodeRow(r) as Record<string,unknown>;
    const presented:Record<string,unknown>={...base};
    delete presented.args_meta_json;delete presented.result_meta_json;delete presented.args_shape_json;
    const noteObj=base.note_json&&typeof base.note_json==='object'&&!Array.isArray(base.note_json)?base.note_json as Record<string,unknown>:null;
    const isWorkbookDecision=r.kind==='decision'&&!!noteObj&&typeof noteObj.slot==='string';
    presented.run_id=wellFormedString(String(r.run_id??''));
    presented.challenge_id=wellFormedString(String(r.challenge_id??''));
    presented.id=Number(r.id);
    presented.step_id=this.cleanReconHostIdentifier(r.step_id);
    presented.sequence=Number(r.sequence);
    presented.role=typeof r.role==='string'?wellFormedString(r.role):r.role;
    presented.kind=wellFormedString(String(r.kind??''));
    presented.tool=r.tool===null||r.tool===undefined?null:this.cleanReconString(String(r.tool));
    presented.session_id=this.cleanReconString(String(r.session_id??''));
    presented.message_id=r.message_id===null||r.message_id===undefined?null:this.cleanReconString(String(r.message_id));
    presented.call_id=r.call_id===null||r.call_id===undefined?null:this.cleanReconString(String(r.call_id));
    presented.status=r.status===null||r.status===undefined?null:this.cleanReconString(String(r.status));
    presented.execution_ref=this.cleanReconHostIdentifier(r.execution_ref);
    presented.visible_intent=r.visible_intent===null||r.visible_intent===undefined?null:this.cleanReconTextOrValue(r.visible_intent);
    presented.visible_observation=r.visible_observation===null||r.visible_observation===undefined?null:this.cleanReconTextOrValue(r.visible_observation);
    presented.args_json=isPublicationMeta(base.args_meta)&&isTrustedPublicationObject(base.args_json)?this.cleanReconPublication(base.args_json):this.cleanReconValue(base.args_json);
    presented.result_json=isPublicationMeta(base.result_meta)&&isTrustedPublicationObject(base.result_json)?this.cleanReconPublication(base.result_json):this.cleanReconValue(base.result_json);
    presented.note_json=this.cleanReconNote(base.note_json);
    presented.args_shape=this.cleanReconValue(base.args_shape);
    presented.args_meta=this.cleanReconMeta(base.args_meta);
    presented.result_meta=this.cleanReconMeta(base.result_meta);
    presented.result_sha256=this.cleanReconHash(r.result_sha256);
    presented.original_complete=r.original_complete===1;
    presented.association=r.message_id?'native_assistant':'unknown';
    if(isWorkbookDecision) {
      presented.superseded_by=supersededBy.get(Number(r.id))??null;
      const inv=invalidatedBy?.get(Number(r.id));
      if(inv?.length)presented.invalidated_by=[...inv];
    }
    return presented;
  }
  freezeReconProcessStorage(input:ProcessStorageState|undefined):ProcessStorageState {
    if(!input||input.state!=='paused')return {state:'available'};
    if(typeof input.callID!=='string')return {state:'paused',at:input.at};
    const raw:unknown=this.clean(input.callID);
    const cleaned=wellFormedString(typeof raw==='string'?raw:String(raw));
    return {state:'paused',at:input.at,callID:truncateStringToJsonUtf8Bytes(cleaned,RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES)};
  }
}
