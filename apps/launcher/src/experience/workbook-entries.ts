// 工作簿條目的欄位規則、拒絕訊息與同題關係摺疊。
import type { z } from 'zod';
import { wellFormedString } from './json-bytes.js';

/** Workbook entries (team-decision design §6.1): slotted decisions folded into the current state of one challenge. */
export const WORKBOOK_SLOTS=['facts','hypotheses','refuted','questions','candidate'] as const;
export type WorkbookSlot=typeof WORKBOOK_SLOTS[number];
export const WORKBOOK_STATUS:Partial<Record<WorkbookSlot,{values:readonly string[];default?:string}>>={hypotheses:{values:['open','supported','refuted']},questions:{values:['open','answered','dropped'],default:'open'},candidate:{values:['proposed','withdrawn'],default:'proposed'}};
export const WORKBOOK_TEXT_MAX=300,WORKBOOK_SCOPE_MAX=160,WORKBOOK_TEST_MAX=200;
/**
 * V18 WP-P4: a hypothesis may state its discriminating `prediction` (what would be observed if it held, or the pre-mortem of acting on it);
 * a fact, a refuted entry or a refuted hypothesis may state the `filter` (scan predicate) it was established under. Shape and length only.
 */
export const WORKBOOK_PREDICTION_MAX=160,WORKBOOK_FILTER_MAX=120;
/**
 * Premises behind a refuted route (unverified-premise design §2, candidate A). Every refuted entry, and every hypothesis marked status refuted, names what its
 * refutation rests on; each premise is either `tested` (backed by at least one evidence ref on the entry) or
 * `assumed` (reasoned, never observed). An `assumed` premise requires an open question that would settle it, so the
 * untested basis of a refutation is a visible, reviewable state rather than reasoning text. The host checks shape and
 * refs only; it never judges whether a premise or its evidence is true.
 */
export const WORKBOOK_PREMISE_TEXT_MAX=80,WORKBOOK_PREMISES_MAX=4;
export const WORKBOOK_PREMISE_STATUS=['tested','assumed'] as const;
export type WorkbookPremiseStatus=typeof WORKBOOK_PREMISE_STATUS[number];
export interface WorkbookPremise {statement:string;status:WorkbookPremiseStatus;refs:string[]}
/** V19 B2b: a facts entry or supported hypothesis may invalidate at most this many refuted workbook entries. */
export const WORKBOOK_INVALIDATES_MAX=4;
/** V32 §2.1：hypotheses／questions 自述還缺哪些原語。宿主只管形狀、上限與清洗，從不判斷是否真的缺，也不影響任何停止或成功判定。 */
export const WORKBOOK_MISSING_PRIMITIVES_MAX=4,WORKBOOK_MISSING_PRIMITIVE_CHARS=80;
/** Shared refutation shape test for stored workbook notes (refuted slot or hypotheses with status refuted). */
export function isWorkbookRefutation(n:{slot?:unknown;status?:unknown}):boolean {
  return n.slot==='refuted'||(n.slot==='hypotheses'&&n.status==='refuted');
}
type InvalidatesFieldError='not_array'|'empty'|'too_many'|'bad_element'|'duplicate'|'self'|'supersedes';
/** One whole-field validator shared by stored reads and write checks; any violation rejects the entire field. */
function validateInvalidatesField(value:unknown,options:{selfId?:number;supersedes?:unknown}={}):{ids?:number[];error?:InvalidatesFieldError} {
  if(!Array.isArray(value))return {error:'not_array'};
  if(value.length===0)return {error:'empty'};
  if(value.length>WORKBOOK_INVALIDATES_MAX)return {error:'too_many'};
  const ids:number[]=[];
  for(const v of value) {
    if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1)return {error:'bad_element'};
    ids.push(v);
  }
  if(new Set(ids).size!==ids.length)return {error:'duplicate'};
  if(options.selfId!==undefined&&ids.includes(options.selfId))return {error:'self'};
  if(typeof options.supersedes==='number'&&ids.includes(options.supersedes))return {error:'supersedes'};
  return {ids:ids.sort((a,b)=>a-b)};
}
/**
 * Defensive read of a stored `invalidates` field: eligible slot only, raw length 1..4, unique positive safe integers,
 * no self id and no same-write supersedes target. Any violation ignores the whole field (returns undefined).
 */
export function parseStoredWorkbookInvalidates(n:{slot?:unknown;status?:unknown;invalidates?:unknown;supersedes?:unknown},selfId?:number):number[]|undefined {
  const eligible=n.slot==='facts'||(n.slot==='hypotheses'&&n.status==='supported');
  if(!eligible)return undefined;
  const parsed=validateInvalidatesField(n.invalidates,{selfId,supersedes:n.supersedes});
  return parsed.error?undefined:parsed.ids;
}
/** 把任何換行串折成單一空白再去頭尾；寫入檢查與儲存值讀取用同一條規則，兩邊的去重結果才一致。 */
const oneLine=(text:string)=>text.replace(/[\r\n\u2028\u2029]+/g,' ').trim();
/**
 * V32 §2.2：工作簿投影讀取 `missing_primitives` 的唯一入口。先清洗未裁切的原值再裁切：反過來做，跨過第 80 個字元的敏感值會留下前綴。
 * 正規化若改變了字串，裁切前再清洗一次：換行折成空白可能組出原值裡並不連續的清單值。
 * 舊資料中槽位或形狀不符的內容靜默略過；`clean` 拋出的例外刻意不攔，由呼叫端隔離該列或中止投影，絕不退回未清洗原文。
 */
export function parseStoredWorkbookMissingPrimitives(n:{slot?:unknown;missing_primitives?:unknown},clean?:(text:string)=>string):string[]|undefined {
  if(n.slot!=='hypotheses'&&n.slot!=='questions')return undefined;
  if(!Array.isArray(n.missing_primitives))return undefined;
  const items=new Set<string>();
  for(const raw of n.missing_primitives as unknown[]) {
    if(typeof raw!=='string')continue;
    const cleaned=clean?clean(raw):raw,normalized=oneLine(wellFormedString(cleaned));
    const text=clean&&normalized!==cleaned?clean(normalized):normalized;
    const clipped=Array.from(text).slice(0,WORKBOOK_MISSING_PRIMITIVE_CHARS).join('').trim();
    if(clipped)items.add(clipped);
    if(items.size>=WORKBOOK_MISSING_PRIMITIVES_MAX)break;
  }
  return items.size?[...items]:undefined;
}
/** Model-actionable note refusal (workbook entries, related_ids, evidence_refs): fixed text plus record ids and slot names only, never note content. */
export class NoteRefused extends Error {}
/** `<what> exceeds <max> characters (<field>: <n> characters, limit <max>)`: field name, actual length and limit in one refusal. */
const tooLong=(what:string,field:string,length:number,max:number,advice?:string)=>new NoteRefused(`${what} exceeds ${max} characters (${field}: ${length} characters, limit ${max})${advice?`; ${advice}`:''}`);
const NOTE_FIELDS=['kind','related_ids','evidence_refs','observation','assessment','next_action','next_reason','slot','text','status','scope','test','prediction','filter','supersedes','missing_primitives','premises','invalidates'] as const;
const issuePath=(path:readonly (string|number)[])=>path.length?path.map((p,i)=>typeof p==='number'?`[${p}]`:`${i?'.':''}${p}`).join(''):'arguments';
const valueAt=(input:unknown,path:readonly (string|number)[])=>path.reduce<unknown>((v,k)=>v&&typeof v==='object'?(v as Record<string|number,unknown>)[k]:undefined,input);
const safeName=(name:string)=>name.replace(/[^\w.-]/g,'?').slice(0,40);
/**
 * Model-actionable summary of schema issues for recon.note: field path, actual length/count and the limit, so one corrected
 * call suffices. Only field names, sizes and fixed schema facts are echoed, never field content.
 */
export function describeNoteIssues(issues:readonly z.ZodIssue[],input:unknown):string {
  const parts=issues.slice(0,3).map(issue=>{
    const field=issuePath(issue.path),value=valueAt(input,issue.path);
    const size=typeof value==='string'?`${value.length} characters`:Array.isArray(value)?`${value.length} items`:undefined;
    switch(issue.code) {
      case 'too_big':return `${field} too long (${field}: ${size??'value'}, limit ${String(issue.maximum)})`;
      case 'too_small':return `${field} too short (${field}: ${size??'value'}, minimum ${String(issue.minimum)})`;
      case 'unrecognized_keys':return `unknown field(s) ${issue.keys.map(safeName).join(', ')}${issue.path.length?` in ${field}`:`; accepted fields: ${NOTE_FIELDS.join(', ')}`}`;
      case 'invalid_type':return `${field} must be ${issue.expected}, received ${issue.received}`;
      case 'invalid_enum_value':return `${field} must be one of ${issue.options.map(String).join('|')}`;
      default:return `${field} is invalid (${issue.code})`;
    }
  });
  return `recon.note arguments rejected: ${parts.join('; ')}${issues.length>3?` (+${issues.length-3} more)`:''}`;
}
const PREDICTION_SLOT='prediction is only accepted on hypotheses entries';
const FILTER_SLOT='filter is only accepted on facts, refuted entries and hypotheses with status refuted';
const INVALIDATES_SLOT='invalidates is only accepted on facts entries and hypotheses with status supported';
const MISSING_PRIMITIVES_SLOT='missing_primitives is only accepted on hypotheses and questions entries';
export const INVALIDATES_EXEC_REQUIRED='invalidates requires at least one execution-backed evidence_ref (http or job capture), not file-only, episode/lesson, or unbacked claims';
const REFUTATION_SCOPE_REQUIRED='refuted entries and refuted hypotheses require scope: state the exact tested scope, layer, or filter criteria';
/** V19 B2a: a refutation states its own non-blank scope; supersedes never inherits the replaced entry's scope. */
function checkRefutationScope(scope:unknown):void {
  if(typeof scope!=='string'||!scope.trim())throw new NoteRefused(REFUTATION_SCOPE_REQUIRED);
}
/** V32 §2.1：原始筆數與長度都在去重、trim 之前檢查，拒絕訊息才對得上模型實際送出的內容；訊息只含欄位、索引與數量。 */
function checkMissingPrimitives(value:unknown):string[] {
  if(!Array.isArray(value))throw new NoteRefused(`missing_primitives must be an array of 1 to ${WORKBOOK_MISSING_PRIMITIVES_MAX} non-empty strings`);
  if(value.length===0)throw new NoteRefused(`missing_primitives cannot be empty; omit it or list 1 to ${WORKBOOK_MISSING_PRIMITIVES_MAX} missing primitives`);
  if(value.length>WORKBOOK_MISSING_PRIMITIVES_MAX)throw new NoteRefused(`missing_primitives accepts at most ${WORKBOOK_MISSING_PRIMITIVES_MAX} items (missing_primitives: ${value.length} items, limit ${WORKBOOK_MISSING_PRIMITIVES_MAX})`);
  const items=new Set<string>();
  for(let index=0;index<value.length;index++) {
    const raw:unknown=value[index];
    if(typeof raw!=='string')throw new NoteRefused(`missing_primitives[${index}] must be a string`);
    if(raw.length>WORKBOOK_MISSING_PRIMITIVE_CHARS)throw tooLong('missing_primitives item',`missing_primitives[${index}]`,raw.length,WORKBOOK_MISSING_PRIMITIVE_CHARS);
    const item=oneLine(raw);
    if(!item)throw new NoteRefused(`missing_primitives[${index}] cannot be empty; omit it or state the missing primitive`);
    items.add(item);
  }
  return [...items];
}
/** Validates the workbook fields of a note; returns the slot, effective status and normalized premises, or null for a plain decision/handoff. */
export function checkWorkbookEntry(a:{kind:string;slot?:WorkbookSlot;text?:string;status?:string;scope?:string;test?:string;prediction?:string;filter?:string;supersedes?:number;premises?:unknown;invalidates?:unknown;missing_primitives?:unknown;evidence_refs?:string[]}):{slot:WorkbookSlot;status?:string;premises?:WorkbookPremise[];invalidates?:number[];missing_primitives?:string[]}|null {
  if(a.slot===undefined) {
    if(a.text!==undefined||a.status!==undefined||a.scope!==undefined||a.supersedes!==undefined)throw new NoteRefused('text, status, scope and supersedes require slot');
    if(a.premises!==undefined)throw new NoteRefused('premises require slot refuted, or slot hypotheses with status refuted');
    if(a.test!==undefined)throw new NoteRefused('test is only accepted on hypotheses entries');
    if(a.prediction!==undefined)throw new NoteRefused(PREDICTION_SLOT);
    if(a.filter!==undefined)throw new NoteRefused(FILTER_SLOT);
    if(a.invalidates!==undefined)throw new NoteRefused(INVALIDATES_SLOT);
    if(a.missing_primitives!==undefined)throw new NoteRefused(MISSING_PRIMITIVES_SLOT);
    return null;
  }
  if(a.kind!=='decision')throw new NoteRefused('a workbook entry must be a decision, not a handoff');
  if(!a.text?.trim())throw new NoteRefused('a workbook entry requires text');
  if(a.text.length>WORKBOOK_TEXT_MAX)throw tooLong('workbook text','text',a.text.length,WORKBOOK_TEXT_MAX,'split or shorten it');
  if(a.scope!==undefined) {
    if(typeof a.scope!=='string')throw new NoteRefused('scope must be a string');
    if(a.scope.length>WORKBOOK_SCOPE_MAX)throw tooLong('workbook scope','scope',a.scope.length,WORKBOOK_SCOPE_MAX);
  }
  if(a.test!==undefined) {
    if(a.slot!=='hypotheses')throw new NoteRefused('test is only accepted on hypotheses entries');
    if(typeof a.test!=='string'||!a.test.trim())throw new NoteRefused('test cannot be empty; omit it or state the discriminating observation');
    if(a.test.length>WORKBOOK_TEST_MAX)throw tooLong('workbook test','test',a.test.length,WORKBOOK_TEST_MAX);
  }
  if(a.prediction!==undefined) {
    if(a.slot!=='hypotheses')throw new NoteRefused(PREDICTION_SLOT);
    if(typeof a.prediction!=='string'||!a.prediction.trim())throw new NoteRefused('prediction cannot be empty; omit it or state what would be observed if the hypothesis held');
    if(a.prediction.length>WORKBOOK_PREDICTION_MAX)throw tooLong('workbook prediction','prediction',a.prediction.length,WORKBOOK_PREDICTION_MAX);
  }
  if(a.filter!==undefined) {
    if(a.slot!=='facts'&&a.slot!=='refuted'&&!(a.slot==='hypotheses'&&a.status==='refuted'))throw new NoteRefused(FILTER_SLOT);
    if(typeof a.filter!=='string'||!a.filter.trim())throw new NoteRefused('filter cannot be empty; omit it or state the scan predicate the entry was established under');
    if(a.filter.length>WORKBOOK_FILTER_MAX)throw tooLong('workbook filter','filter',a.filter.length,WORKBOOK_FILTER_MAX);
  }
  let missing_primitives:string[]|undefined;
  if(a.missing_primitives!==undefined) {
    if(a.slot!=='hypotheses'&&a.slot!=='questions')throw new NoteRefused(MISSING_PRIMITIVES_SLOT);
    missing_primitives=checkMissingPrimitives(a.missing_primitives);
  }
  const rule=WORKBOOK_STATUS[a.slot];
  // Premises belong to refutations only: a refuted entry, or a hypothesis marked status refuted (a hypothesis refuted is the same claim
  // as a refuted entry). `facts` shares the no-status branch and must not carry them past an early return.
  const refutedHypothesis=a.slot==='hypotheses'&&a.status==='refuted';
  if(a.slot!=='refuted'&&!refutedHypothesis&&a.premises!==undefined)throw new NoteRefused('premises are only accepted on refuted entries and on hypotheses with status refuted');
  let status:string|undefined;
  if(!rule) {
    if(a.status!==undefined)throw new NoteRefused(`${a.slot} entries take no status; omit it`);
  } else {
    status=a.status??rule.default;
    if(status===undefined)throw new NoteRefused(`${a.slot} entries require status (${rule.values.join('|')})`);
    if(!rule.values.includes(status))throw new NoteRefused(`${a.slot} status must be one of ${rule.values.join('|')}`);
  }
  let invalidates:number[]|undefined;
  if(a.invalidates!==undefined) {
    if(!(a.slot==='facts'||(a.slot==='hypotheses'&&status==='supported')))throw new NoteRefused(INVALIDATES_SLOT);
    const parsed=validateInvalidatesField(a.invalidates,{supersedes:a.supersedes});
    if(parsed.error==='not_array')throw new NoteRefused('invalidates must be an array of 1 to 4 positive workbook entry ids');
    if(parsed.error==='empty')throw new NoteRefused('invalidates cannot be empty; omit it or list 1 to 4 refuted entry ids');
    if(parsed.error==='too_many')throw new NoteRefused(`invalidates accepts at most ${WORKBOOK_INVALIDATES_MAX} entry ids (invalidates: ${(a.invalidates as unknown[]).length} items, limit ${WORKBOOK_INVALIDATES_MAX})`);
    if(parsed.error==='bad_element')throw new NoteRefused('invalidates must contain positive safe integer entry ids');
    if(parsed.error==='duplicate')throw new NoteRefused('invalidates must not contain duplicate entry ids');
    if(parsed.error==='supersedes')throw new NoteRefused(`invalidates cannot target entry ${a.supersedes} which is already being superseded by this write`);
    invalidates=parsed.ids;
  }
  // Both refutation shapes share one gate: premises are checked first so a missing premise keeps its own refusal, then the scope is mandatory.
  const isRefutation=a.slot==='refuted'||(a.slot==='hypotheses'&&status==='refuted');
  if(!isRefutation)return {slot:a.slot,...(status===undefined?{}:{status}),...(invalidates!==undefined?{invalidates}:{}),...(missing_primitives!==undefined?{missing_primitives}:{})};
  const premises=checkPremises(a.premises,a.evidence_refs??[]);
  checkRefutationScope(a.scope);
  return {slot:a.slot,...(status===undefined?{}:{status}),premises,...(missing_primitives!==undefined?{missing_primitives}:{})};
}
/** Shape of the premises behind a refuted route; `tested` premises must cite at least one of the entry's own evidence refs. */
function checkPremises(value:unknown,evidenceRefs:string[]):WorkbookPremise[] {
  if(!Array.isArray(value)||value.length===0)throw new NoteRefused(`refuted entries and refuted hypotheses require premises: what the refutation rests on, each {statement, status: ${WORKBOOK_PREMISE_STATUS.join('|')}, refs}; a route refuted on reasoning alone states its assumption as status assumed`);
  if(value.length>WORKBOOK_PREMISES_MAX)throw new NoteRefused(`refuted entries and refuted hypotheses accept at most ${WORKBOOK_PREMISES_MAX} premises (premises: ${value.length} items, limit ${WORKBOOK_PREMISES_MAX}); merge or split the entry`);
  const known=new Set(evidenceRefs);
  return value.map((p:unknown,index:number)=>{
    if(!p||typeof p!=='object'||Array.isArray(p))throw new NoteRefused('each premise is an object {statement, status, refs}');
    const keys=Object.keys(p).sort().join(','),q=p as Record<string,unknown>;
    const refs=q.refs;
    if(keys!=='refs,statement,status')throw new NoteRefused('each premise has exactly the fields statement, status and refs');
    if(typeof q.statement!=='string'||!q.statement.trim())throw new NoteRefused('a premise requires a statement');
    if(q.statement.length>WORKBOOK_PREMISE_TEXT_MAX)throw tooLong('a premise statement',`premises[${index}].statement`,q.statement.length,WORKBOOK_PREMISE_TEXT_MAX);
    if(q.status!=='tested'&&q.status!=='assumed')throw new NoteRefused(`a premise status is one of ${WORKBOOK_PREMISE_STATUS.join('|')}`);
    if(refs===undefined||!Array.isArray(refs)||refs.some(r=>typeof r!=='string'))throw new NoteRefused('a premise carries refs as an array of the entry\'s evidence refs (empty for assumed)');
    if(q.status==='tested'&&refs.length===0)throw new NoteRefused('a tested premise cites at least one of the entry\'s evidence refs; otherwise its status is assumed');
    for(const r of refs as string[])if(!known.has(r))throw new NoteRefused('a premise ref must be one of the entry\'s own evidence_refs');
    return {statement:q.statement,status:q.status,refs:[...refs as string[]]};
  });
}
/** A decision or step row as the folds read it: id, order and the stored note, plus the columns some views look at. */
export type WorkbookRow={id:number;sequence:number;kind:string;role?:string|null;updated_at?:number;created_at?:number;tool?:string|null;result_json?:unknown;note_json?:{slot?:string;status?:string;text?:string;scope?:string;test?:string;prediction?:unknown;filter?:unknown;supersedes?:number;missing_primitives?:unknown;invalidates?:unknown;evidence_refs?:string[];related_ids?:number[];premises?:WorkbookPremise[];assessment?:unknown;next_action?:unknown;next_reason?:unknown;observation?:unknown}|null};
export interface WorkbookRelationHistory {
  supersededBy: Map<number, number>;
  invalidatedBy: Map<number, number[]>;
  invalidates: Map<number, number[]>;
  restoredBy: Map<number, { rowId: number; sequence: number; retiredId: number }>;
}
/**
 * V19 B2b: one folding of same-challenge workbook relations from complete ordered rows (raw DB rows with string note_json
 * or allRecords rows with object note_json). Superseded ids stay permanently dead, duplicate ids overwrite, and a refutation
 * whose last live source is superseded records the restoring row in restoredBy only when no replacement source remains.
 */
export function workbookRelationHistory(rows:readonly unknown[]):WorkbookRelationHistory {
  type Slotted={id:number;sequence:number;note:Record<string,unknown>;invalidates:number[]};
  const slotted:Slotted[]=[];
  for(const r of rows) {
    if(!r||typeof r!=='object'||(r as {kind?:unknown}).kind!=='decision')continue;
    const raw=(r as {note_json?:unknown}).note_json;
    let note:Record<string,unknown>|null=null;
    if(typeof raw==='string'){try{note=JSON.parse(raw);}catch{note=null;}}
    else if(raw&&typeof raw==='object'&&!Array.isArray(raw))note=raw as Record<string,unknown>;
    if(!note||typeof note.slot!=='string'||!(WORKBOOK_SLOTS as readonly string[]).includes(note.slot))continue;
    const id=Number((r as {id?:unknown}).id),sequence=Number((r as {sequence?:unknown}).sequence);
    if(!Number.isSafeInteger(id)||id<1||!Number.isFinite(sequence))continue;
    slotted.push({id,sequence,note,invalidates:parseStoredWorkbookInvalidates(note,id)??[]});
  }
  const ordered=[...slotted].sort((a,b)=>a.sequence-b.sequence||a.id-b.id);
  const supersededBy=new Map<number,number>(),restoredBy=new Map<number,{rowId:number;sequence:number;retiredId:number}>();
  const live=new Map<number,Slotted>(),invalidators=new Map<number,Map<number,number>>(),dead=new Set<number>();
  const before=(a:Slotted,b:Slotted)=>a.sequence<b.sequence||(a.sequence===b.sequence&&a.id<b.id);
  const removeLive=(id:number,affected:Map<number,number>)=>{
    const old=live.get(id);
    if(!old)return;
    live.delete(id);
    for(const targetId of old.invalidates) {
      const sources=invalidators.get(targetId);
      if(sources&&sources.has(old.id)){sources.delete(old.id);affected.set(targetId,old.id);}
    }
    invalidators.delete(id);
    restoredBy.delete(id);
  };
  for(const x of ordered) {
    const rawSupersedes=x.note.supersedes;
    const supersedes=typeof rawSupersedes==='number'&&Number.isSafeInteger(rawSupersedes)&&rawSupersedes>=1?rawSupersedes:undefined;
    const affected=new Map<number,number>();
    if(supersedes!==undefined) {
      if(!supersededBy.has(supersedes))supersededBy.set(supersedes,x.id);
      dead.add(supersedes);
      if(live.has(supersedes))removeLive(supersedes,affected);
    }
    const settle=()=>{
      for(const [targetId,retiredId] of affected) {
        if(!live.has(targetId))continue;
        if((invalidators.get(targetId)?.size??0)===0)restoredBy.set(targetId,{rowId:x.id,sequence:x.sequence,retiredId});
      }
    };
    if(dead.has(x.id)){settle();continue;}
    if(live.has(x.id))removeLive(x.id,affected);
    live.set(x.id,x);
    for(const targetId of x.invalidates) {
      const target=live.get(targetId);
      if(!target||!isWorkbookRefutation(target.note)||!before(target,x))continue;
      let sources=invalidators.get(targetId);
      if(!sources){sources=new Map();invalidators.set(targetId,sources);}
      sources.set(x.id,x.sequence);
    }
    settle();
  }
  const invalidatedBy=new Map<number,number[]>(),invalidates=new Map<number,number[]>();
  for(const [targetId,sources] of invalidators) {
    const target=live.get(targetId);
    if(!target||!isWorkbookRefutation(target.note)||sources.size===0)continue;
    const sourceIds=[...sources.keys()].sort((a,b)=>a-b);
    invalidatedBy.set(targetId,sourceIds);
    for(const sourceId of sourceIds) {
      const targets=invalidates.get(sourceId)??[];
      targets.push(targetId);invalidates.set(sourceId,targets);
    }
  }
  for(const [sourceId,targets] of invalidates)invalidates.set(sourceId,[...new Set(targets)].sort((a,b)=>a-b));
  return {supersededBy,invalidatedBy,invalidates,restoredBy};
}
