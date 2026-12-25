/**
 * Challenge workbook (team-decision design §6.1): a mechanical fold of slotted decisions in the append-only
 * investigation record, never a second editable store. The host neither ranks nor selects entries by content:
 * caps choose which entries keep full text, pressure compresses before it drops, and every short row and omission is named.
 */
import {WORKBOOK_SLOTS,WORKBOOK_PREDICTION_MAX,WORKBOOK_FILTER_MAX,WORKBOOK_SCOPE_MAX,isWorkbookRefutation,parseStoredWorkbookInvalidates,parseStoredWorkbookMissingPrimitives,workbookRelationHistory,type WorkbookRow,type WorkbookSlot,type WorkbookPremise} from './experience-store.js';

export type EvidenceRefSourceKind='http'|'job'|'file'|'package'|'recon'|'episode'|'lesson'|'unknown';
const KNOWN_PUBLICATION_KINDS=new Set<EvidenceRefSourceKind>(['http','job','file','package','recon']);
const EXEC_REF_KINDS=new Set<EvidenceRefSourceKind>(['http','job']);
/** Mechanical classification of an evidence ref from host publication source.kind and experience prefix; never judges semantic truth. */
export function classifyEvidenceRef(ref:string,kinds?:ReadonlyMap<string,string>):EvidenceRefSourceKind {
  const k=kinds?.get(ref);
  if(k&&KNOWN_PUBLICATION_KINDS.has(k as EvidenceRefSourceKind))return k as EvidenceRefSourceKind;
  if(/^episode:[\w-]+@\d+$/.test(ref))return 'episode';
  if(/^lesson:[\w-]+@\d+$/.test(ref))return 'lesson';
  return 'unknown';
}
export function summarizeEvidenceKinds(refs:readonly string[],kinds?:ReadonlyMap<string,string>):EvidenceRefSourceKind[] {
  return [...new Set(refs.map(r=>classifyEvidenceRef(r,kinds)))].sort();
}
export function countTestedNonExecPremises(premises:readonly WorkbookPremise[]|undefined,kinds?:ReadonlyMap<string,string>):number {
  if(!premises?.length)return 0;
  return premises.filter(p=>p.status==='tested'&&!p.refs.some(r=>EXEC_REF_KINDS.has(classifyEvidenceRef(r,kinds)))).length;
}

/** V18 WP-P1: provenance tier of an entry's own evidence refs: any http/job output is `exec`, other recognised refs `static_only`, nothing `none`. `exec` never means the claim is true. */
export type ProvenanceTier='exec'|'static_only'|'none';
export function provenanceTier(refs:readonly string[],kinds?:ReadonlyMap<string,string>):ProvenanceTier {
  const classes=refs.map(r=>classifyEvidenceRef(r,kinds));
  return classes.some(k=>EXEC_REF_KINDS.has(k))?'exec':classes.some(k=>k!=='unknown')?'static_only':'none';
}
/** V18 WP-P1: Critic evidence facts per ref: source kind, whether it is a publication, and whether the Recovery Critic may read it (eligibility, not a read result). */
export interface EvidenceMeta {ref:string;kind:EvidenceRefSourceKind;published:boolean;readable:boolean}
export const EVIDENCE_META_MAX=4;

export const SLOT_CAPS:Record<WorkbookSlot,number>={facts:20,hypotheses:8,refuted:20,questions:8,candidate:3};
/** Statuses that keep an entry active (it can still be superseded) but out of the presented view. */
const CLOSED_STATUS=new Set(['answered','dropped','withdrawn']);
export type WorkbookRole='recon'|'domain-solver'|'engineer'|'static-analyst';
const VIEWS:Record<WorkbookRole,{slots:readonly WorkbookSlot[];host:readonly ('goal'|'candidate_host')[];maxChars:number}>={
  'domain-solver':{slots:WORKBOOK_SLOTS,host:['goal','candidate_host'],maxChars:12000},
  recon:{slots:['facts','hypotheses','refuted','questions'],host:['goal'],maxChars:12000},
  engineer:{slots:['candidate'],host:['candidate_host'],maxChars:4000},
  // V14: no candidate_host, whose package refs this role cannot read.
  'static-analyst':{slots:WORKBOOK_SLOTS,host:['goal'],maxChars:12000},
};
/** V14: the static-analyst neither writes entries nor has recon.read, so it is told about neither. */
const READ_ONLY_GUIDANCE='Current state of this challenge as written by the solving roles, not tool facts; read-only for you. Entries marked truncated are short rows and cannot be expanded here. Open hypotheses, open questions and proposed candidates are never omitted for space, at most shortened. Artifacts you may read are listed once, in state.publications of this context. Later context blocks carry workbook changes by entry id: upserted entries replace or add (each names its slot), removed ids leave the view, and only changed parts (goal, coverage) are repeated.';
/** The published-artifact catalog is not a workbook part: the same context block already carries it, uncapped and delta-by-ref, as `state.publications`. */
export interface WorkbookHost {
  goal:{challenge:string;materials:string[];submission:unknown};
  candidate_host:{packages:string[];completions:unknown[]};
}
export interface WorkbookEntry {id:number;sequence:number;slot:WorkbookSlot;role:string;status?:string;text:string;scope?:string;test?:string;prediction?:string;filter?:string;missing_primitives?:string[];evidence_refs:string[];related_ids:number[];premises?:WorkbookPremise[];supersedes?:number;invalidates?:number[];invalidated_by?:number[]}

/**
 * V18 WP-P4: `prediction` (hypotheses) and `filter` (facts, refuted, refuted hypotheses) as stored, defended against history written before the
 * fields existed or outside their rules: only a non-blank string on an applicable slot, clipped to its write limit.
 */
const clipChars=(text:string,max:number)=>Array.from(text).slice(0,max).join('');
export function workbookPrediction(n:{slot?:unknown;prediction?:unknown}):string|undefined {
  return n.slot==='hypotheses'&&typeof n.prediction==='string'&&n.prediction.trim()?clipChars(n.prediction,WORKBOOK_PREDICTION_MAX):undefined;
}
export function workbookFilter(n:{slot?:unknown;status?:unknown;filter?:unknown}):string|undefined {
  const applies=n.slot==='facts'||n.slot==='refuted'||(n.slot==='hypotheses'&&n.status==='refuted');
  return applies&&typeof n.filter==='string'&&n.filter.trim()?clipChars(n.filter,WORKBOOK_FILTER_MAX):undefined;
}
/** V19 B2b: whole-field defensive read of stored invalidates (delegates to the single store parser). */
export function workbookInvalidates(n:{slot?:unknown;status?:unknown;invalidates?:unknown;supersedes?:unknown},selfId?:number):number[]|undefined {
  return parseStoredWorkbookInvalidates(n,selfId);
}
/**
 * V19 B2b: all live (non-superseded) workbook entries of one challenge with valid invalidation relations folded in.
 * A source invalidates only an earlier live refutation of the same challenge; `invalidates` holds its effective
 * targets and a live refutation's `invalidated_by` lists every live source (sorted ascending).
 * V32：`clean` 只作用於 `missing_primitives`（必須先清洗再裁切）；只取計數、不輸出正文的呼叫端可省略。
 */
export function liveWorkbookEntries(rows:readonly WorkbookRow[],clean?:(text:string)=>string):WorkbookEntry[] {
  const notes=rows.filter(r=>r.kind==='decision'&&r.note_json&&typeof r.note_json.slot==='string'&&(WORKBOOK_SLOTS as readonly string[]).includes(r.note_json.slot)) as Array<WorkbookRow&{note_json:NonNullable<WorkbookRow['note_json']>&{slot:WorkbookSlot}}>;
  const superseded=new Set(notes.map(r=>r.note_json.supersedes).filter((v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1));
  const live=notes.filter(r=>!superseded.has(Number(r.id)));
  const entries:WorkbookEntry[]=live.map(r=>{const n=r.note_json,prediction=workbookPrediction(n),filter=workbookFilter(n),missing_primitives=parseStoredWorkbookMissingPrimitives(n,clean);return {
    id:Number(r.id),sequence:Number(r.sequence),slot:n.slot,role:r.role??'recon',...(typeof n.status==='string'?{status:n.status}:{}),text:String(n.text??''),
    ...(typeof n.scope==='string'?{scope:n.scope}:{}),...(typeof n.test==='string'?{test:n.test}:{}),
    ...(prediction!==undefined?{prediction}:{}),...(filter!==undefined?{filter}:{}),...(missing_primitives?{missing_primitives}:{}),evidence_refs:Array.isArray(n.evidence_refs)?n.evidence_refs:[],related_ids:Array.isArray(n.related_ids)?n.related_ids:[],
    ...(Array.isArray(n.premises)?{premises:n.premises as WorkbookPremise[]}:{}),...(typeof n.supersedes==='number'?{supersedes:n.supersedes}:{})};});
  const byId=new Map(entries.map(e=>[e.id,e])),rowById=new Map(live.map(r=>[Number(r.id),r]));
  const earlier=(a:WorkbookRow,b:WorkbookRow)=>{const as=Number(a.sequence),ai=Number(a.id),bs=Number(b.sequence),bi=Number(b.id);return as<bs||(as===bs&&ai<bi);};
  const invalidatedBy=new Map<number,number[]>();
  for(const source of entries) {
    const sourceRow=rowById.get(source.id)!;
    const targets=workbookInvalidates(sourceRow.note_json,source.id);
    if(!targets)continue;
    const effective:number[]=[];
    for(const targetId of targets) {
      const targetRow=rowById.get(targetId);
      if(!targetRow||!byId.has(targetId)||!isWorkbookRefutation(targetRow.note_json)||!earlier(targetRow,sourceRow))continue;
      effective.push(targetId);
      const arr=invalidatedBy.get(targetId)??[];arr.push(source.id);invalidatedBy.set(targetId,arr);
    }
    if(effective.length)source.invalidates=effective.sort((a,b)=>a-b);
  }
  for(const [id,arr] of invalidatedBy)byId.get(id)!.invalidated_by=[...new Set(arr)].sort((a,b)=>a-b);
  return entries;
}
/** Active entries: live slotted decisions not superseded and not invalidated by a current live source. */
export function activeEntries(rows:readonly WorkbookRow[],clean?:(text:string)=>string):WorkbookEntry[] {
  return liveWorkbookEntries(rows,clean).filter(e=>!e.invalidated_by?.length);
}
/** Live refutations invalidated by at least one current live source (Recovery Critic block). */
export function invalidatedRefutations(rows:readonly WorkbookRow[]):Array<WorkbookEntry & {invalidated_by:number[]}> {
  return liveWorkbookEntries(rows).filter((e):e is WorkbookEntry & {invalidated_by:number[]}=>(e.invalidated_by?.length??0)>0);
}

// Role views (Recon/Solver/Engineer) keep their established shape: revision and invalidation provenance never leak through rest spread.
const present=({sequence:_s,supersedes:_p,invalidates:_inv,invalidated_by:_invBy,...e}:WorkbookEntry)=>e;

/**
 * Omission rule (team-decision design §6.1, 2026-11-19): compress to short rows before dropping anything, and never drop
 * a protected entry (proposed candidate, open hypothesis, open question) unless even short rows cannot fit. Decided by
 * slot, status, author role, sequence and serialized length only; the host never reads the text to rank entries.
 */
export const SHORT_TEXT_CHARS=80;
export function isProtectedEntry(e:{slot:WorkbookSlot;status?:string}):boolean {
  if(e.slot==='candidate')return e.status===undefined||e.status==='proposed';
  if(e.slot==='hypotheses'||e.slot==='questions')return e.status===undefined||e.status==='open';
  return false;
}
const factsOrRefuted=(slot:WorkbookSlot)=>slot==='facts'||slot==='refuted';
/** Compression groups, in order: facts/refuted, other hypotheses/questions, protected entries (candidates fall in the last). */
const PRESSURE_GROUPS:((e:{slot:WorkbookSlot;status?:string})=>boolean)[]=[
  e=>factsOrRefuted(e.slot),
  e=>(e.slot==='hypotheses'||e.slot==='questions')&&!isProtectedEntry(e),
  isProtectedEntry,
];
/** Short row of a role view: identity, status, an 80-character text prefix and counts; expand it with recon.read by id. */
function shortRow(e:WorkbookEntry) {
  return {id:e.id,slot:e.slot,role:e.role,...(e.status===undefined?{}:{status:e.status}),
    text:Array.from(e.text.replace(/[\r\n\u2028\u2029]/g,'')).slice(0,SHORT_TEXT_CHARS).join('')+'…',truncated:true as const,
    evidence_refs_count:e.evidence_refs.length,...(e.slot==='refuted'&&e.scope!==undefined?{scope_truncated:true as const}:{}),
    ...(e.slot==='hypotheses'&&e.test!==undefined?{has_test:true as const}:{}),...predictionFilterFlags(e),
    ...(e.premises?{premises_count:e.premises.length,assumed_count:e.premises.filter(p=>p.status==='assumed').length}:{})};
}
/** V18 WP-P4: short rows and Coordinator rows carry only whether a prediction or filter was written, never its text. */
const predictionFilterFlags=(e:{prediction?:string;filter?:string})=>({...(e.prediction!==undefined?{has_prediction:true as const}:{}),...(e.filter!==undefined?{has_filter:true as const}:{})});
type Omission='slot_cap'|'total_cap';
interface Pressured {short:boolean;slot:WorkbookSlot;status?:string;id:number;sequence:number}
/**
 * One total-cap pass over the pressure groups, oldest first: compress full rows, or (`dropping`) drop short ones. True as soon as the view fits.
 * Ids of protected entries that had to be dropped (capacity shortfall) are appended to `lost`.
 */
function pressurePass<T extends Pressured>(rows:readonly T[],size:()=>number,cap:number,dropping:boolean,apply:(r:T)=>void,lost:number[]=[]):boolean {
  const ordered=[...rows].sort((a,b)=>a.sequence-b.sequence);
  for(const inGroup of PRESSURE_GROUPS)for(const r of ordered) {
    if(size()<=cap)return true;
    if(r.short!==dropping||!inGroup(r))continue;
    // A protected id is recorded before the rebuild so the shortfall list counts toward the cap it is measured against.
    if(dropping&&isProtectedEntry(r))lost.push(r.id);
    apply(r);
  }
  return size()<=cap;
}
/** Compress first, drop only afterwards. `between` runs once after compression and before any drop (the Coordinator collapses older challenges there). */
function relieve<T extends Pressured>(rows:()=>T[],size:()=>number,cap:number,compress:(r:T)=>void,drop:(r:T)=>void,lost:number[],between?:()=>void) {
  if(pressurePass(rows(),size,cap,false,compress))return;
  between?.();
  pressurePass(rows(),size,cap,true,drop,lost);
}
const withoutMissingPrimitives=<E extends {missing_primitives?:string[]}>({missing_primitives:_m,...e}:E)=>e;
type PrimitiveEntry={id:number;sequence:number;slot:WorkbookSlot;status?:string;missing_primitives:string[]};
type PrimitiveField={missing_primitives:string[]}|{missing_primitives_count:number};
/** 帶新欄位的條目，以 id 為鍵。`id` 是資料庫主鍵，跨題唯一。 */
const primitiveEntries=(entries:readonly (Omit<PrimitiveEntry,'missing_primitives'>&{missing_primitives?:string[]})[])=>
  new Map(entries.flatMap(({id,sequence,slot,status,missing_primitives})=>missing_primitives?.length?[[id,{id,sequence,slot,status,missing_primitives}] as const]:[]));
type SlotRows=Readonly<Record<string,ReadonlyArray<{id:number}>>>;
/** 視圖中的所有槽位：角色視圖在頂層；Coordinator 與 Critic 在各題之下，已折疊的題目沒有槽位。 */
const presentedSlots=(view:PresentedView):SlotRows[]=>[view.slots,...(view.challenges??[]).map(c=>c.slots)].filter((s):s is SlotRows=>s!==undefined);
/** 只複製帶新欄位的列，不修改輸入；欄位加在列物件的最後。 */
function attachFields<V extends PresentedView>(view:V,fields:ReadonlyMap<number,PrimitiveField>):V {
  const attach=(slots:SlotRows)=>Object.fromEntries(Object.entries(slots).map(([slot,rows])=>[slot,rows.map(r=>{const field=fields.get(r.id);return field?{...r,...field}:r;})]));
  return {...view,...(view.slots?{slots:attach(view.slots)}:{}),...(view.challenges?{challenges:view.challenges.map(c=>c.slots?{...c,slots:attach(c.slots)}:c)}:{})};
}
/**
 * V34 §2：在已定案的視圖上附加 missing_primitives，只用剩餘空間；移除新欄位後必須與輸入逐位元組相同，因此既有列不會因它而壓短、折疊或丟失。
 * 放不下時先把完整列的正文換成筆數，再移除欄位；兩步都先非保護列、後保護列，同組由舊到新。定案視圖已超限或一個都放不下時原樣回傳。
 */
function withMissingPrimitives<V extends PresentedView>(settled:V,entries:ReadonlyMap<number,PrimitiveEntry>,shortIds:ReadonlySet<number>,cap:number):V {
  // 每個欄位在列尾的實際長度：去掉一個大括號，補一個逗號。各列互不影響，所以可直接相加，不必每次重建視圖。
  const cost=(field:PrimitiveField)=>JSON.stringify(field).length-1;
  const count=(e:PrimitiveEntry):PrimitiveField=>({missing_primitives_count:e.missing_primitives.length});
  const shown=presentedSlots(settled).flatMap(s=>Object.values(s).flat()).flatMap(r=>entries.get(r.id)??[])
    .sort((a,b)=>Number(isProtectedEntry(a))-Number(isProtectedEntry(b))||a.sequence-b.sequence||a.id-b.id);
  let room=cap-JSON.stringify(settled).length;
  if(room<=0||!shown.length)return settled;
  const placed=shown.map(e=>({e,field:shortIds.has(e.id)?count(e):{missing_primitives:e.missing_primitives} as PrimitiveField}));
  for(const {field} of placed)room-=cost(field);
  for(const p of placed) {
    if(room>=0)break;
    // 單項短原語的筆數反而較長，留給下一步直接移除。
    const saved=cost(p.field)-cost(count(p.e));
    if(saved>0){p.field=count(p.e);room+=saved;}
  }
  let removed=0;
  for(const {field} of placed){if(room>=0)break;room+=cost(field);removed++;}
  if(removed===placed.length)return settled;
  const view=attachFields(settled,new Map(placed.slice(removed).map(({e,field})=>[e.id,field])));
  return JSON.stringify(view).length<=cap?view:settled; // 仍以實際長度為準
}

/** Role view: per-slot caps choose how many newest entries keep full text; older ones and total-cap pressure become short rows. */
export function workbookView(rows:readonly WorkbookRow[],role:WorkbookRole,host:WorkbookHost,clean?:(text:string)=>string) {
  const view=VIEWS[role],active=activeEntries(rows,clean).filter(e=>view.slots.includes(e.slot)&&!(e.status&&CLOSED_STATUS.has(e.status)));
  const hostPart=Object.fromEntries(view.host.map(k=>[k,host[k]]));
  type Row=Pressured&{e:WorkbookEntry};
  const entries=active.map(withoutMissingPrimitives);
  const omitted=new Map<number,Omission>(),lost:number[]=[];
  const shown=new Map<WorkbookSlot,Row[]>();
  for(const slot of view.slots) {
    const all=entries.filter(e=>e.slot===slot).sort((a,b)=>a.sequence-b.sequence),full=all.length-SLOT_CAPS[slot];
    shown.set(slot,all.map((e,i)=>({e,short:i<full,slot:e.slot,...(e.status===undefined?{}:{status:e.status}),id:e.id,sequence:e.sequence})));
  }
  const ids=(short:boolean)=>[...shown.values()].flat().filter(r=>r.short===short).map(r=>r.id).sort((a,b)=>a-b);
  const build=()=>({
    slots:Object.fromEntries(view.slots.map(s=>[s,shown.get(s)!.map(r=>r.short?shortRow(r.e):present(r.e))])),
    ...hostPart,
    coverage:{
      per_slot:Object.fromEntries(view.slots.map(s=>[s,{active:entries.filter(e=>e.slot===s).length,presented:shown.get(s)!.length}])),
      omitted_ids:[...omitted.keys()].sort((a,b)=>a-b),omitted_reasons:Object.fromEntries([...omitted].map(([id,r])=>[id,r])),
      max_chars:view.maxChars,complete:omitted.size===0,
      full_ids:ids(false),short_ids:ids(true),
      ...(lost.length?{capacity_shortfall:true as const,protected_omitted_ids:[...lost].sort((a,b)=>a-b)}:{}),
    },
    guidance:role==='static-analyst'?READ_ONLY_GUIDANCE:'Current state of this challenge as written by Recon/Solver, not tool facts. Entries marked truncated are short rows: expand them with recon.read by id. Open hypotheses, open questions and proposed candidates are never omitted for space, at most shortened. Supersede your own role\'s entry to update it; read omitted ids with recon.read. Published artifacts are listed once, in state.publications of this context. Later context blocks carry workbook changes by entry id: upserted entries replace or add (each names its slot), removed ids leave the view, and only changed parts (goal, candidate_host, coverage) are repeated.',
  });
  let result=build();
  const size=()=>JSON.stringify(result).length;
  const rowsShown=()=>[...shown.values()].flat();
  relieve(rowsShown,size,view.maxChars,
    r=>{r.short=true;result=build();},
    r=>{shown.set(r.slot,shown.get(r.slot)!.filter(x=>x!==r));omitted.set(r.id,'total_cap');result=build();},lost);
  const included=[...shown.values()].flat().map(r=>r.id).sort((a,b)=>a-b);
  // V34：版面先定案，缺原語欄位最後才附加。
  const presented=withMissingPrimitives(result,primitiveEntries(active),new Set(result.coverage.short_ids),view.maxChars);
  return {view:presented,included_ids:included,omitted_ids:result.coverage.omitted_ids,short_ids:result.coverage.short_ids,
    ...(lost.length?{capacity_shortfall:true as const}:{}),chars:JSON.stringify(presented).length};
}

/** Coordinator view (team-decision design §6.1): restricted fields, one-line facts, no candidate text, cleaned again at presentation. */
export const COORDINATOR_MAX_CHARS=8000,COORDINATOR_LINE=120;
/**
 * Recovery Critic view (role-review design §2.2, r22): its own serialized-length budget, a full-row text/scope cap for facts and refuted
 * entries equal to the stored workbook text limit (reviewing their wording is its job), and a cap for closed-question lines.
 * The Coordinator keeps COORDINATOR_MAX_CHARS and COORDINATOR_LINE.
 */
export const CRITIC_MAX_CHARS=12000,CRITIC_LINE=300,CRITIC_CLOSED_QUESTION_LINE=200;
/** V19 B2b: Recovery Critic invalidated_refutations block bounds (newest relations, 200-code-point text, 8 shown source ids). */
export const INVALIDATED_REFUTATIONS_MAX=8,CRITIC_INVALIDATED_REFUTATION_LINE=200,CRITIC_INVALIDATED_BY_MAX=8;
/** V25 §3.2：每題只留最新幾筆被取代的方向（questions／hypotheses），正文依角色行寬裁切；空間不足時再縮到 SHORT_TEXT_CHARS。 */
export const DIRECTION_REVISIONS_MAX=8,COORDINATOR_DIRECTION_REVISION_LINE=120,CRITIC_DIRECTION_REVISION_LINE=200;
/** Recovery Critic full rows of refutations: at most this many tested premises, each a cleaned statement prefix plus its refs' mechanical kinds. */
export const TESTED_PREMISES_MAX=4,TESTED_PREMISE_CHARS=80;
/** Slots whose evidence refs the Coordinator sees next to the text: the support behind a fact, a refuted route or a hypothesis travels with it. */
const REF_SLOTS=new Set<WorkbookSlot>(['facts','refuted','hypotheses']);
export interface ChallengeProvenance {
  refKinds:ReadonlyMap<string,string>;
  refSeq?:ReadonlyMap<string,number>;
  entrySeq?:ReadonlyMap<number,number>;
  lastCriticSeq?:number|null;
  /** V18: Recovery Critic only; publication and read eligibility of a ref, from host records. */
  evidenceAccess?:(ref:string)=>{published:boolean;readable:boolean};
  /** V19 B2b: live refutations the host audit considers reviewed (missing provenance is fail-closed false). */
  reviewedRefutationIds?:ReadonlySet<number>;
}
/** r32: instantaneous host time-reserve fact of a challenge header; V21: `{configured:false,active:false}` when solverClosureReserveMs is not configured. */
export type ChallengeTimeReserveHost = {
  active:boolean;mode:'full'|'no_candidate';effective_reserve_ms:number;full_reserve_ms:number;no_candidate_reserve_ms?:number;remaining_before_reserve_min:number;
} | { configured:false;active:false };
export interface CoordinatorChallenge {
  id:string;rows:readonly WorkbookRow[];
  host:{submission:unknown;packages:string[];completions:unknown[];executions:Record<string,{total:number;running:number}>;target_unreachable?:{origin:string;first_seen_at:string;count:number;confirmed_at:string};unreviewed_refutations?:number[];time_reserve?:ChallengeTimeReserveHost;channels?:Record<string,unknown>};
  provenance?:ChallengeProvenance;
}
type TestedPremise={statement:string;ref_kinds:EvidenceRefSourceKind[]};
type InvalidatedTruncatedField='text'|'scope'|'invalidated_by';
const INVALIDATED_TRUNCATED_ORDER:readonly InvalidatedTruncatedField[]=['text','scope','invalidated_by'];
type CriticInvalidatedRefutation={id:number;slot:'refuted'|'hypotheses';status?:'refuted';text:string;scope?:string;invalidated_by:number[];invalidated_by_count:number;invalidated_by_omitted?:number;invalidated_by_ref_kinds:EvidenceRefSourceKind[];reviewed:boolean;truncated_fields?:InvalidatedTruncatedField[]};
type InvalidatedSectionItem={item:CriticInvalidatedRefutation;sort:[number,number]};
type CoordinatorEntry={id:number;sequence:number;slot:WorkbookSlot;role:string;status?:string;text?:string;scope?:string;test?:string;prediction?:string;filter?:string;missing_primitives?:string[];evidence_refs?:string[];ref_kinds?:EvidenceRefSourceKind[];evidence_meta?:EvidenceMeta[];premises?:WorkbookPremise[];tested_non_exec_count?:number;pre_critic_refs?:number;supersedes?:number;tested_premises?:TestedPremise[];invalidates_ids?:number[]};
const clip=(text:string,max:number)=>{const chars=Array.from(text);return chars.length>max?chars.slice(0,max-1).join('')+'…':text;};
/** Premise count summary: tested vs assumed counts plus mechanical provenance/chronology flags when non-zero. */
const premiseCount=(e:CoordinatorEntry)=>({
  ...(e.premises?.length?{premises_count:e.premises.length,assumed_count:e.premises.filter(p=>p.status==='assumed').length}:{}),
  ...(e.tested_non_exec_count?{tested_non_exec_count:e.tested_non_exec_count}:{}),
  ...(e.pre_critic_refs?{pre_critic_refs:e.pre_critic_refs}:{}),
});
/** Coordinator short row: id, author role and status (the slot is the list it sits in); hypotheses and candidates keep their cleaned evidence refs. */
const coordinatorShort=(e:CoordinatorEntry)=>({id:e.id,role:e.role,...(e.status===undefined?{}:{status:e.status}),
  ...(e.slot==='hypotheses'&&e.test!==undefined?{has_test:true as const}:{}),...predictionFilterFlags(e),
  ...((e.slot==='hypotheses'||e.slot==='candidate')&&e.evidence_refs!==undefined?{evidence_refs:e.evidence_refs}:{}),...premiseCount(e)});
/**
 * Recovery Critic short row (r22): the Coordinator short row plus an 80-character one-line text prefix marked truncated, and scope_truncated when the
 * entry had a scope. A candidate never carries text, in full rows, short rows or deltas.
 */
const criticShort=(e:CoordinatorEntry)=>({...coordinatorShort(e),
  ...(e.invalidates_ids?.length?{invalidates_count:e.invalidates_ids.length}:{}),
  ...(e.slot!=='candidate'&&typeof e.text==='string'?{text:clip(e.text.replace(/[\r\n\u2028\u2029]/g,''),SHORT_TEXT_CHARS),truncated:true as const,
    ...(e.scope!==undefined?{scope_truncated:true as const}:{})}:{})});
/** Recovery Critic only: the newest closed (dropped or answered) questions of a challenge, so a closing reason stays reviewable after the entry leaves the slot lists. */
const CLOSED_QUESTIONS_MAX=8;
interface ClosedQuestion {id:number;sequence:number;status:string;text:string}

/** 一筆被取代的方向條目；`superseded_by` 是直接取代它的列，不是鏈尾。`truncated` 只表示空間不足時的再縮短，初次行寬裁切不標。 */
export interface DirectionRevision {id:number;slot:'questions'|'hypotheses';role:string;status?:string;text:string;superseded_by:number;truncated?:true}
interface DirectionHistory {revisions:DirectionRevision[];omitted:number}
type SlottedRow={row:WorkbookRow;note:NonNullable<WorkbookRow['note_json']>;id:number;sequence:number};
/** 與 `workbookRelationHistory` 相同的合法列規則與「同 id 後者覆蓋」，兩者對「哪一列代表這個 id」的看法才一致。 */
function slottedRowIndex(rows:readonly WorkbookRow[]):Map<number,SlottedRow> {
  const slotted:SlottedRow[]=[];
  for(const row of rows) {
    const note=parseDispatchNote(row.note_json) as SlottedRow['note']|undefined;
    if(row.kind!=='decision'||!note||typeof note.slot!=='string'||!(WORKBOOK_SLOTS as readonly string[]).includes(note.slot))continue;
    const id=Number(row.id),sequence=Number(row.sequence);
    if(Number.isSafeInteger(id)&&id>=1&&Number.isFinite(sequence))slotted.push({row,note,id,sequence});
  }
  slotted.sort((a,b)=>a.sequence-b.sequence||a.id-b.id);
  return new Map(slotted.map(r=>[r.id,r]));
}
/**
 * 一題被取代的方向修訂，舊到新。關係只要有一處不一致（缺端、自指、指向未來、重複 id 使取代列不再指回舊列、槽位不相容）就略過該筆：
 * 這裡只補線索，寧可少列也不猜，也不動共享摺疊。清洗或組裝失敗同樣直接略過而不記入 failed_ids，免得改變既有 coverage。
 */
function directionHistory(rows:readonly WorkbookRow[],critic:boolean,clean:(text:string)=>string):DirectionHistory {
  const index=slottedRowIndex(rows),line=critic?CRITIC_DIRECTION_REVISION_LINE:COORDINATOR_DIRECTION_REVISION_LINE;
  const found:{revision:DirectionRevision;sort:[number,number,number]}[]=[];
  for(const [oldId,replacementId] of workbookRelationHistory(rows).supersededBy) {
    const old=index.get(oldId),next=index.get(replacementId);
    if(!old||!next||next.note.supersedes!==oldId||oldId>=replacementId||old.sequence>next.sequence)continue;
    const slot=old.note.slot;
    if(slot!=='questions'&&slot!=='hypotheses')continue;
    if(next.note.slot!==slot&&!(slot==='hypotheses'&&next.note.slot==='refuted'))continue;
    const status=typeof old.note.status==='string'?old.note.status:undefined;
    // Coordinator 看不到問題的結案理由；歷史正文不得成為繞過這條邊界的途徑。
    if(!critic&&(status==='answered'||status==='dropped'))continue;
    if(typeof old.note.text!=='string')continue;
    try {
      found.push({revision:{id:oldId,slot,role:old.row.role??'recon',...(status===undefined?{}:{status}),text:clip(clean(old.note.text),line),superseded_by:replacementId},
        sort:[next.sequence,old.sequence,oldId]});
    }catch{/* 見函式說明：略過，不記失敗。 */}
  }
  found.sort((a,b)=>a.sort[0]-b.sort[0]||a.sort[1]-b.sort[1]||a.sort[2]-b.sort[2]);
  const omitted=Math.max(0,found.length-DIRECTION_REVISIONS_MAX);
  return {revisions:found.slice(omitted).map(f=>f.revision),omitted};
}
/** 第一筆修訂的取代列 id 最小的那一題；全部清空時沒有。跨題只能比 id：sequence 是逐題編號。 */
function oldestHistory(histories:readonly DirectionHistory[]):DirectionHistory|undefined {
  const head=(h:DirectionHistory)=>h.revisions[0]?.superseded_by??Infinity;
  return histories.filter(h=>h.revisions.length).reduce<DirectionHistory|undefined>((oldest,h)=>oldest&&head(oldest)<=head(h)?oldest:h,undefined);
}
/**
 * V25 §3.2：在已完成降壓的基準視圖上附加方向修訂史。基準先定案，修訂史只用剩餘空間，因此不可能讓保護列、折疊或 shortfall 變差；
 * 每次變動都量實際序列化長度（標 `truncated` 可能反而變長），放不下就逐步退回，最後原樣回傳基準。
 */
function withDirectionRevisions<C extends object,V extends {challenges:C[]}>(baseline:V,histories:ReadonlyArray<DirectionHistory|undefined>,cap:number) {
  type Header=C&{direction_revisions?:DirectionRevision[];direction_revisions_omitted?:number};
  const base:V&{challenges:Header[]}=baseline;
  const build=():V&{challenges:Header[]}=>({...baseline,challenges:baseline.challenges.map((c,i)=>{const h=histories[i];return {...c,
    ...(h?.revisions.length?{direction_revisions:h.revisions}:{}),...(h&&h.omitted>0?{direction_revisions_omitted:h.omitted}:{})};})});
  const fits=(view:V)=>JSON.stringify(view).length<=cap;
  if(!fits(base)||!histories.some(h=>h&&(h.revisions.length||h.omitted)))return base;
  let result=build();
  const kept=histories.flatMap(h=>h?[h]:[]),pending=kept.map(h=>({...h,revisions:[...h.revisions]}));
  while(!fits(result)) {
    const revision=oldestHistory(pending)?.revisions.shift();
    if(!revision)break;
    const text=clip(revision.text.replace(/[\r\n\u2028\u2029]/g,''),SHORT_TEXT_CHARS);
    if(text===revision.text)continue;
    revision.text=text;revision.truncated=true;result=build();
  }
  while(!fits(result)) {
    const history=oldestHistory(kept);
    if(!history)break;
    history.revisions.shift();history.omitted++;result=build();
  }
  // 到這裡仍放不下時歷史已清空、只剩計數；去掉計數就是基準本身。
  return fits(result)?result:base;
}
export function coordinatorView(challenges:CoordinatorChallenge[],remainingMin:number|null,clean:(text:string)=>string,maxChars?:number,role:'coordinator'|'recovery-critic'='coordinator') {
  const critic=role==='recovery-critic',line=critic?CRITIC_LINE:COORDINATOR_LINE;
  // An explicit cap wins; otherwise each role has its own default budget.
  const cap=maxChars??(critic?CRITIC_MAX_CHARS:COORDINATOR_MAX_CHARS);
  const failed:Record<number,'assembly_failed'>={},truncated:number[]=[];
  type Row=Pressured&{e:CoordinatorEntry};
  // Assembled (and cleaned) exactly once: the layout and the missing_primitives fields share these entries and the failure decisions.
  const assembled=challenges.map(c=>{
    const entries:CoordinatorEntry[]=[],closed:ClosedQuestion[]=[],prov=c.provenance;
    const live=liveWorkbookEntries(c.rows);
    const active=live.filter(e=>!e.invalidated_by?.length);
    const rowById=new Map(c.rows.map(r=>[Number(r.id),r]));
    const liveById=new Map(live.map(e=>[e.id,e]));
    for(const e of active) {
      if(e.status&&CLOSED_STATUS.has(e.status)) {
        // A closed question leaves the slot lists but stays visible to the Recovery Critic as a short cleaned line (its closing reason is the text).
        if(e.slot==='questions'&&(e.status==='dropped'||e.status==='answered'))closed.push({id:e.id,sequence:e.sequence,status:e.status,text:clean(e.text)});
        continue;
      }
      try {
        const raw=rowById.get(e.id)?.note_json;
        if(typeof raw?.text!=='string')throw new Error('entry text is not a string');
        const base={id:e.id,sequence:e.sequence,slot:e.slot,role:e.role,...(e.invalidates?.length?{invalidates_ids:[...e.invalidates]}:{})};
        if(e.slot==='candidate'){entries.push({...base,status:e.status,evidence_refs:e.evidence_refs.map(clean)});continue;}
        let text=clean(raw.text);
        if((e.slot==='facts'||e.slot==='refuted')&&Array.from(text).length>line){text=clip(text,line);truncated.push(e.id);}
        let scope:string|undefined;
        if(critic&&REF_SLOTS.has(e.slot)&&typeof raw?.scope==='string'){
          scope=clean(raw.scope);
          if(Array.from(scope).length>line)scope=clip(scope,line);
        }
        const test=e.slot==='hypotheses'&&typeof raw?.test==='string'?clean(raw.test):undefined;
        const prediction=e.prediction!==undefined?clipChars(clean(e.prediction),WORKBOOK_PREDICTION_MAX):undefined,filter=e.filter!==undefined?clipChars(clean(e.filter),WORKBOOK_FILTER_MAX):undefined;
        // V32：從未裁切的原值讀取，不用摺疊時未經清洗的 e.missing_primitives；清洗失敗與其他欄位一樣只隔離這一列。
        const missing_primitives=parseStoredWorkbookMissingPrimitives(raw,clean);
        const ref_kinds=prov&&REF_SLOTS.has(e.slot)&&e.evidence_refs.length>0?summarizeEvidenceKinds(e.evidence_refs,prov.refKinds):undefined;
        const isRefutation=e.slot==='refuted'||(e.slot==='hypotheses'&&e.status==='refuted');
        const tested_non_exec_count=prov&&isRefutation&&e.premises?countTestedNonExecPremises(e.premises,prov.refKinds):0;
        // Recovery Critic: what a refutation's tested premises claim and which kinds of evidence back them (statement cleaned twice, at most 80 characters).
        const tested_premises=critic&&isRefutation&&e.premises?e.premises.filter(p=>p.status==='tested').slice(0,TESTED_PREMISES_MAX)
          .map(p=>({statement:clip(clean(clean(p.statement)),TESTED_PREMISE_CHARS),ref_kinds:summarizeEvidenceKinds(p.refs,prov?.refKinds)})):[];
        let pre_critic_refs=0;
        if(prov&&isRefutation&&prov.lastCriticSeq!=null&&prov.entrySeq&&prov.refSeq){
          const entrySeq=prov.entrySeq.get(e.id);
          if(entrySeq!==undefined&&entrySeq>prov.lastCriticSeq){
            pre_critic_refs=e.evidence_refs.filter(r=>{const rs=prov.refSeq!.get(r);return rs!==undefined&&rs<prov.lastCriticSeq!;}).length;
          }
        }
        // The entry keeps its (cleaned) premises whatever the role: short rows fall back to counts derived from them, so a refutation
        // (a refuted entry or a hypothesis marked refuted) resting on assumptions stays visible after compression. Full Coordinator rows expose counts only (its view is near the size cap);
        // Recovery Critic reads the premises themselves (plus scope, ref_kinds and hypothesis test), because reviewing them is its job.
        entries.push({...base,...(e.status?{status:e.status}:{}),text,
          ...(scope!==undefined?{scope}:{}),
          ...(test!==undefined?{test}:{}),
          ...(prediction!==undefined?{prediction}:{}),...(filter!==undefined?{filter}:{}),...(missing_primitives?{missing_primitives}:{}),
          ...(REF_SLOTS.has(e.slot)?{evidence_refs:e.evidence_refs.map(clean)}:{}),
          ...(ref_kinds?{ref_kinds}:{}),
          ...((e.slot==='refuted'||e.slot==='hypotheses')&&e.premises?{premises:e.premises.map(p=>({statement:clean(p.statement),status:p.status,refs:p.refs.map(clean)}))}:{}),
          ...(tested_non_exec_count>0?{tested_non_exec_count}:{}),
          ...(pre_critic_refs>0?{pre_critic_refs}:{}),
          ...(critic&&e.supersedes!==undefined?{supersedes:e.supersedes}:{}),
          ...(critic&&prov?.evidenceAccess&&REF_SLOTS.has(e.slot)&&e.evidence_refs.length?{evidence_meta:e.evidence_refs.slice(0,EVIDENCE_META_MAX).map(r=>({ref:clean(r),kind:classifyEvidenceRef(r,prov.refKinds),...prov.evidenceAccess!(r)}))}:{}),
          ...(tested_premises.length?{tested_premises}:{})});
      }catch{failed[e.id]='assembly_failed';}
    }
    // Recovery Critic only: live refutations invalidated by current live sources, newest 8 by (max source seq, entry seq).
    let invalidatedItems:InvalidatedSectionItem[]=[],invalidatedOmitted=0;
    if(critic) {
      const all:InvalidatedSectionItem[]=[];
      for(const e of live) {
        if(!e.invalidated_by?.length)continue;
        try {
          const raw=rowById.get(e.id)?.note_json;
          if(typeof raw?.text!=='string')throw new Error('entry text is not a string');
          const sources=e.invalidated_by;
          const shown=sources.slice(0,CRITIC_INVALIDATED_BY_MAX);
          const refs:string[]=[];
          for(const sid of sources){const source=liveById.get(sid);if(source)refs.push(...source.evidence_refs);}
          const maxSourceSeq=Math.max(0,...sources.map(sid=>liveById.get(sid)?.sequence??0));
          const item:CriticInvalidatedRefutation={
            id:e.id,slot:e.slot==='hypotheses'?'hypotheses':'refuted',...(e.slot==='hypotheses'?{status:'refuted' as const}:{}),
            text:clip(clean(raw.text),CRITIC_INVALIDATED_REFUTATION_LINE),
            ...(typeof raw.scope==='string'?{scope:clip(clean(raw.scope),WORKBOOK_SCOPE_MAX)}:{}),
            invalidated_by:[...shown],invalidated_by_count:sources.length,
            ...(sources.length>shown.length?{invalidated_by_omitted:sources.length-shown.length}:{}),
            invalidated_by_ref_kinds:summarizeEvidenceKinds(refs,prov?.refKinds),
            reviewed:prov?.reviewedRefutationIds?.has(e.id)??false,
          };
          all.push({item,sort:[maxSourceSeq,e.sequence]});
        }catch{failed[e.id]='assembly_failed';}
      }
      all.sort((a,b)=>a.sort[0]-b.sort[0]||a.sort[1]-b.sort[1]||a.item.id-b.item.id);
      invalidatedOmitted=Math.max(0,all.length-INVALIDATED_REFUTATIONS_MAX);
      invalidatedItems=all.slice(Math.max(0,all.length-INVALIDATED_REFUTATIONS_MAX));
    }
    const updated=Math.max(0,...c.rows.map(r=>Number(r.updated_at??r.created_at??0)));
    const closedQuestions=closed.sort((a,b)=>a.sequence-b.sequence).slice(-CLOSED_QUESTIONS_MAX).map(({sequence:_q,text,...q})=>({...q,text:clip(text,CRITIC_CLOSED_QUESTION_LINE)}));
    return {id:c.id,updated,entries,host:c.host,closedQuestions,invalidatedItems,invalidatedOmitted};
  });
  const omitted=new Map<number,Omission>(),lost:number[]=[];
  const sections=assembled.map(part=>{
    const shown=new Map<WorkbookSlot,Row[]>();
    for(const slot of WORKBOOK_SLOTS) {
      const all=part.entries.filter(e=>e.slot===slot).map(withoutMissingPrimitives).sort((a,b)=>a.sequence-b.sequence),full=all.length-SLOT_CAPS[slot];
      shown.set(slot,all.map((e,i)=>({e,short:i<full,slot:e.slot,...(e.status===undefined?{}:{status:e.status}),id:e.id,sequence:e.sequence})));
    }
    return {...part,shown,collapsed:false};
  });
  const ids=(short:boolean)=>sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat()).filter(r=>r.short===short).map(r=>r.id).sort((a,b)=>a-b);
  const build=()=>({
    remaining_min:remainingMin,
    challenges:sections.map(s=>s.collapsed
      ?{challenge:s.id,collapsed:true,active:Object.fromEntries(WORKBOOK_SLOTS.map(k=>[k,s.shown.get(k)!.length]))}
      :{challenge:s.id,
        ...(critic&&s.closedQuestions.length?{closed_questions:s.closedQuestions}:{}),
        ...(critic&&s.invalidatedItems.length?{invalidated_refutations:s.invalidatedItems.map(x=>x.item)}:{}),
        ...(critic&&s.invalidatedOmitted>0?{invalidated_refutations_omitted:s.invalidatedOmitted}:{}),
        slots:Object.fromEntries(WORKBOOK_SLOTS.map(k=>[k,s.shown.get(k)!.map(r=>{if(r.short)return critic?criticShort(r.e):coordinatorShort(r.e);const {sequence:_q,slot:_s,premises,scope,test,prediction,filter,ref_kinds,tested_non_exec_count:_tne,pre_critic_refs:_pcr,supersedes,tested_premises,...e}=r.e;const counts=premiseCount(r.e);
        // Coordinator: counts only (plus has_test boolean). Recovery Critic: scope, ref_kinds, hypothesis test, counts, the text of assumed premises, the
        // entry it superseded (supersedes_id, so a revised fact stays visible as a revision) and a short tested-premise summary with ref kinds.
        if(!critic)return {...e,...(test!==undefined?{has_test:true as const}:{}),...predictionFilterFlags(r.e),...counts};
        return {...e,...(supersedes!==undefined?{supersedes_id:supersedes}:{}),...(scope!==undefined?{scope}:{}),...(ref_kinds?.length?{ref_kinds}:{}),...(test!==undefined?{test}:{}),
          ...(prediction!==undefined?{prediction}:{}),...(filter!==undefined?{filter}:{}),...counts,
          ...(premises?.some(p=>p.status==='assumed')?{assumed_premises:premises.filter(p=>p.status==='assumed').map(p=>p.statement)}:{}),...(tested_premises?.length?{tested_premises}:{})};})])),...s.host}),
    coverage:{failed_ids:Object.keys(failed).map(Number).sort((a,b)=>a-b),failed_reasons:failed,truncated_ids:[...truncated].sort((a,b)=>a-b),
      omitted_ids:[...omitted.keys()].sort((a,b)=>a-b),omitted_reasons:Object.fromEntries(omitted),collapsed:sections.filter(s=>s.collapsed).map(s=>s.id),max_chars:cap,
      full_ids:ids(false),short_ids:ids(true),
      ...(lost.length?{capacity_shortfall:true as const,protected_omitted_ids:[...lost].sort((a,b)=>a-b)}:{})},
    guidance:critic
      ?'Read-only workbook view for Recovery Critic: entries written by Recon/Solver/Coordinator, cleaned and restricted; not tool facts. Short rows (truncated) carry id, author role, status and at most an 80-character text prefix; candidates never carry text; open hypotheses, open questions and proposed candidates are never omitted for space, at most shortened. You cannot write workbook entries or call recon.read; inspect active entries and host state directly, and record your judgement with progress.note. Later context blocks carry changes by entry id.'
      :'Workbook entries written by Recon/Solver/Coordinator, cleaned and restricted for coordination; not tool facts. Short rows carry only id, slot, author role and status; open hypotheses, open questions and proposed candidates are never omitted for space, at most shortened. Write or close questions with recon.note (challenge, slot=questions, supersedes). Later context blocks carry changes by entry id: upserted entries (with challenge and slot) replace or add, removed ids leave the view, changed challenge headers (host facts or collapsed state) replace the header, and remaining_min/coverage are repeated only when they change.',
  });
  let result=build();
  const size=()=>JSON.stringify(result).length;
  if(critic&&size()>cap) {
    // Pressure order: shrink invalidated source lists (1 then 0), text (80 code points), remove scope, drop oldest items;
    // only after that may relieve() compress or drop ordinary slot rows or collapse older challenges.
    const addTruncated=(item:CriticInvalidatedRefutation,field:InvalidatedTruncatedField)=>{
      const set=new Set<InvalidatedTruncatedField>(item.truncated_fields??[]);set.add(field);
      item.truncated_fields=INVALIDATED_TRUNCATED_ORDER.filter(f=>set.has(f));
    };
    const openItems=()=>sections.filter(s=>!s.collapsed).flatMap(s=>s.invalidatedItems).sort((a,b)=>a.sort[0]-b.sort[0]||a.sort[1]-b.sort[1]||a.item.id-b.item.id);
    for(const item of openItems()) {
      if(size()<=cap)break;
      if(item.item.invalidated_by.length>1) {
        item.item.invalidated_by=item.item.invalidated_by.slice(0,1);
        item.item.invalidated_by_omitted=item.item.invalidated_by_count-item.item.invalidated_by.length;
        addTruncated(item.item,'invalidated_by');result=build();
        if(size()<=cap)break;
      }
      if(item.item.invalidated_by.length>0) {
        item.item.invalidated_by=[];
        item.item.invalidated_by_omitted=item.item.invalidated_by_count;
        addTruncated(item.item,'invalidated_by');result=build();
      }
    }
    for(const item of openItems()) {
      if(size()<=cap)break;
      const next=clip(item.item.text,SHORT_TEXT_CHARS);
      if(next!==item.item.text){item.item.text=next;addTruncated(item.item,'text');result=build();}
    }
    for(const item of openItems()) {
      if(size()<=cap)break;
      if(item.item.scope!==undefined){delete item.item.scope;addTruncated(item.item,'scope');result=build();}
    }
    while(size()>cap) {
      let oldest:{s:typeof sections[number];item:InvalidatedSectionItem}|undefined;
      for(const s of sections) {
        if(s.collapsed||!s.invalidatedItems.length)continue;
        const candidate=s.invalidatedItems[0]!;
        if(!oldest||candidate.sort[0]<oldest.item.sort[0]||(candidate.sort[0]===oldest.item.sort[0]&&(candidate.sort[1]<oldest.item.sort[1]||(candidate.sort[1]===oldest.item.sort[1]&&candidate.item.id<oldest.item.item.id))))oldest={s,item:candidate};
      }
      if(!oldest)break;
      oldest.s.invalidatedItems.shift();
      oldest.s.invalidatedOmitted++;
      result=build();
    }
  }
  // Over the cap: compress every open challenge oldest first, then collapse the least recently updated challenges
  // (never the most recent one), then drop short rows of what remains open; never by content.
  const openRows=()=>sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat());
  relieve(openRows,size,cap,
    r=>{r.short=true;result=build();},
    r=>{const s=sections.find(x=>!x.collapsed&&x.shown.get(r.slot)!.includes(r))!;s.shown.set(r.slot,s.shown.get(r.slot)!.filter(x=>x!==r));omitted.set(r.id,'total_cap');result=build();},lost,
    ()=>{for(const s of [...sections].sort((a,b)=>a.updated-b.updated).slice(0,-1)){if(size()<=cap)break;s.collapsed=true;result=build();}});
  const included=sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat().map(r=>r.id)).sort((a,b)=>a-b);
  // V34：修訂史是既有內容，先於缺原語欄位附加。
  const revised=withDirectionRevisions(result,sections.map((s,i)=>s.collapsed?undefined:directionHistory(challenges[i]!.rows,critic,clean)),cap);
  const view=withMissingPrimitives(revised,primitiveEntries(assembled.flatMap(s=>s.entries)),new Set(result.coverage.short_ids),cap);
  return {view,included_ids:included,short_ids:result.coverage.short_ids,...(lost.length?{capacity_shortfall:true as const}:{}),chars:JSON.stringify(view).length};
}

/** Per-entry and per-part hashes of a presented role view: the base for entry-level deltas. */
type PresentedView=Readonly<Record<string,unknown>>&{slots?:Readonly<Record<string,ReadonlyArray<{id:number}>>>;challenges?:ReadonlyArray<{challenge:string;slots?:Readonly<Record<string,ReadonlyArray<{id:number}>>>;closed_questions?:ReadonlyArray<{text:string}>}>};
export interface WorkbookBase {hash:string;entries:Map<number,string>;parts:Record<string,string>}
export function workbookBase(view:PresentedView,hash:(v:unknown)=>string):WorkbookBase {
  const entries=new Map<number,string>();
  for(const list of Object.values(view.slots??{}))for(const e of list)entries.set(Number(e.id),hash(e));
  const parts=Object.fromEntries(Object.keys(view).filter(k=>k!=='slots'&&k!=='guidance').map(k=>[k,hash(view[k])]));
  return {hash:hash(view),entries,parts};
}
/**
 * Entry-level delta against a visible base: changed or new entries (each carries its slot), ids no longer presented,
 * and only the host parts that changed. Applying it to the base view rebuilds the current view.
 */
export function workbookDelta(view:PresentedView,current:WorkbookBase,base:WorkbookBase) {
  if(current.hash===base.hash)return null;
  const upserted=Object.values(view.slots??{}).flat().filter(e=>base.entries.get(Number(e.id))!==current.entries.get(Number(e.id)));
  const removed=[...base.entries.keys()].filter(id=>!current.entries.has(id)).sort((a,b)=>a-b);
  const parts=Object.fromEntries(Object.keys(current.parts).filter(k=>base.parts[k]!==current.parts[k]).map(k=>[k,view[k]]));
  return {mode:'entries',upserted,removed,...parts};
}

/** Coordinator view base: entries keyed by id (with challenge and slot), each challenge header, and the top-level parts. */
export function coordinatorBase(view:PresentedView,hash:(v:unknown)=>string):WorkbookBase {
  const entries=new Map<number,string>(),parts:Record<string,string>={};
  for(const c of view.challenges??[]) {
    const {slots,...header}=c;parts[`challenge:${c.challenge}`]=hash(header);
    for(const [slot,list] of Object.entries(slots??{}))for(const e of list)entries.set(Number(e.id),hash({challenge:c.challenge,slot,...e}));
  }
  for(const k of ['remaining_min','coverage'])parts[k]=hash(view[k]);
  return {hash:hash(view),entries,parts};
}
/**
 * Coordinator delta: upserted entries (each names challenge and slot), removed ids, changed challenge headers
 * (host facts or collapsed state), removed challenges, and remaining_min/coverage when they changed.
 */
export function coordinatorDelta(view:PresentedView,current:WorkbookBase,base:WorkbookBase) {
  if(current.hash===base.hash)return null;
  const upserted:Array<{id:number;challenge:string;slot:string}>=[];
  for(const c of view.challenges??[])for(const [slot,list] of Object.entries(c.slots??{}))
    for(const e of list)if(base.entries.get(Number(e.id))!==current.entries.get(Number(e.id)))upserted.push({challenge:c.challenge,slot,...e});
  const removed=[...base.entries.keys()].filter(id=>!current.entries.has(id)).sort((a,b)=>a-b);
  const headers=(view.challenges??[]).filter((c)=>base.parts[`challenge:${c.challenge}`]!==current.parts[`challenge:${c.challenge}`]).map(({slots:_s,...h})=>h);
  const removedChallenges=Object.keys(base.parts).filter(k=>k.startsWith('challenge:')&&!(k in current.parts)).map(k=>k.slice('challenge:'.length));
  const top=Object.fromEntries(['remaining_min','coverage'].filter(k=>base.parts[k]!==current.parts[k]).map(k=>[k,view[k]]));
  return {mode:'entries',upserted,removed,...(headers.length?{challenges:headers}:{}),...(removedChallenges.length?{removed_challenges:removedChallenges}:{}),...top};
}

/** V19 B3c: host-authoritative dispatch reference block bounds and fixed guidance (honest authorship vs. truth boundary). */
export const DISPATCH_FOCUS_IDS_MAX=12;
export const DISPATCH_REFERENCES_MAX_BYTES=3_072;
export const DISPATCH_REFERENCES_GUIDANCE='Host-authoritative workbook records cited by dispatch (records show stored authorship, status and evidence provenance, not verified truth); if dispatch prompt wording conflicts with these records, follow these records and verify with tools.';
export type DispatchReferenceRole=WorkbookRole|'coordinator'|'recovery-critic'|'verifier';
export type DispatchReferenceTruncatedField='text'|'scope'|'evidence_refs'|'invalidated_by';
const DISPATCH_TRUNCATED_ORDER:readonly DispatchReferenceTruncatedField[]=['text','scope','evidence_refs','invalidated_by'];
export interface DispatchReferenceEntry {
  id:number;challenge:string;slot:WorkbookSlot;role:string;status?:string;active:boolean;superseded_by:number|null;active_id:number|null;invalidated_by?:number[];
  text?:string;scope?:string;evidence_refs:string[];ref_kinds:EvidenceRefSourceKind[];provenance_tier:ProvenanceTier;truncated?:true;truncated_fields?:DispatchReferenceTruncatedField[];
}
export interface DispatchReferencesBlock {guidance:string;entries:DispatchReferenceEntry[];truncated?:true;omitted_ids?:number[]}
export interface DispatchReferencesAuditSummary {requested_ids:number[];resolved_ids:number[];stale_ids:number[];omitted_ids?:number[];bytes:number}
export interface DispatchReferencesInput {
  role:DispatchReferenceRole;challenge:string;focusIds:readonly number[];
  rows:ReadonlyArray<unknown>;refKinds?:ReadonlyMap<string,string>;clean:(text:string)=>string;
}
export interface DispatchReferencesResult {block:DispatchReferencesBlock;audit:DispatchReferencesAuditSummary}
/**
 * V19 B3c M2: complete seven-role visibility table. `verifier` sees no slot; `coordinator`/`recovery-critic` see all five slots'
 * metadata (candidate body isolation is applied in buildDispatchReferences); `recon` never sees candidate; `engineer` sees only candidate.
 */
export function isWorkbookSlotVisibleToRole(role:DispatchReferenceRole,slot:WorkbookSlot):boolean {
  if(role==='verifier')return false;
  if(role==='coordinator'||role==='recovery-critic')return (WORKBOOK_SLOTS as readonly WorkbookSlot[]).includes(slot);
  return VIEWS[role]?.slots.includes(slot)??false;
}
const parseDispatchNote=(raw:unknown):Record<string,unknown>|undefined=>{
  if(typeof raw==='string'){try{const parsed=JSON.parse(raw);return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed as Record<string,unknown>:undefined;}catch{return undefined;}}
  return raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:undefined;
};
/**
 * V19 B3c: pure host-authoritative projection of explicitly cited workbook entries, bounded to 3,072 UTF-8 bytes after both
 * cleaning passes. Defensive filtering drops unknown or role-invisible ids from entries and omitted_ids alike; candidate text
 * and scope are never emitted to coordinator/recovery-critic. Truncation is deterministic: tail-to-head field cuts first,
 * then tail entries move to sorted omitted_ids; every mutation stops as soon as the serialized block fits.
 */
export function buildDispatchReferences(input:DispatchReferencesInput):DispatchReferencesResult|undefined {
  const {role,challenge,rows,refKinds,clean}=input;
  // Verifier gets no workbook capability at all (double defense with checkDeclaration).
  if(role==='verifier')return undefined;
  const requestedIds=[...new Set(input.focusIds.filter(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=1))].sort((a,b)=>a-b).slice(0,DISPATCH_FOCUS_IDS_MAX);
  if(!requestedIds.length)return undefined;
  type IndexedRow={id:number;sequence:number;role:string|null;note:Record<string,unknown>;slot:WorkbookSlot};
  const indexed:IndexedRow[]=[];
  for(const raw of rows) {
    if(!raw||typeof raw!=='object'||(raw as {kind?:unknown}).kind!=='decision')continue;
    const note=parseDispatchNote((raw as {note_json?:unknown}).note_json);
    if(!note||typeof note.slot!=='string'||!(WORKBOOK_SLOTS as readonly string[]).includes(note.slot))continue;
    const id=Number((raw as {id?:unknown}).id),sequence=Number((raw as {sequence?:unknown}).sequence);
    if(!Number.isSafeInteger(id)||id<1||!Number.isFinite(sequence))continue;
    const rawRole=(raw as {role?:unknown}).role;
    indexed.push({id,sequence,role:rawRole==null?null:String(rawRole),note,slot:note.slot as WorkbookSlot});
  }
  indexed.sort((a,b)=>a.sequence-b.sequence||a.id-b.id);
  const rowById=new Map<number,IndexedRow>();
  for(const row of indexed)rowById.set(row.id,row);
  const history=workbookRelationHistory(rows);
  const isCurrentActive=(id:number):boolean=>{
    const row=rowById.get(id);
    if(!row)return false;
    if(history.supersededBy.has(id))return false;
    if((history.invalidatedBy.get(id)?.length??0)>0)return false;
    const status=row.note.status;
    // V19 B3c D2: closed entries (questions answered/dropped, candidate withdrawn) are active:false / active_id:null here.
    // This deliberately diverges from activeEntries(), which keeps closed entries active for Engineer/stopReadiness checks.
    return !(typeof status==='string'&&CLOSED_STATUS.has(status));
  };
  const activeIdFor=(id:number):number|null=>{
    if(isCurrentActive(id))return id;
    if(!history.supersededBy.has(id))return null;
    const visited=new Set<number>([id]);
    let current=id;
    while(history.supersededBy.has(current)) {
      const next=history.supersededBy.get(current);
      if(next===undefined||visited.has(next))return null;
      visited.add(next);current=next;
    }
    const terminal=rowById.get(current);
    if(!terminal||!isCurrentActive(current)||!isWorkbookSlotVisibleToRole(role,terminal.slot))return null;
    return current;
  };
  const hidesCandidateBody=(slot:WorkbookSlot)=>slot==='candidate'&&(role==='coordinator'||role==='recovery-critic');
  const entries:DispatchReferenceEntry[]=[];
  for(const id of requestedIds) {
    const row=rowById.get(id);
    if(!row||!isWorkbookSlotVisibleToRole(role,row.slot))continue;
    const hideBody=hidesCandidateBody(row.slot);
    const rawRefs=Array.isArray(row.note.evidence_refs)?row.note.evidence_refs.filter((r):r is string=>typeof r==='string'):[];
    const status=typeof row.note.status==='string'?clean(row.note.status):undefined;
    const scope=!hideBody&&typeof row.note.scope==='string'?clean(row.note.scope):undefined;
    const invalidated=history.invalidatedBy.get(id);
    entries.push({
      id,challenge:clean(challenge),slot:row.slot,role:clean(row.role??'recon'),
      ...(status!==undefined?{status}:{}),active:isCurrentActive(id),superseded_by:history.supersededBy.get(id)??null,active_id:activeIdFor(id),
      ...(invalidated?.length?{invalidated_by:[...invalidated].sort((a,b)=>a-b)}:{}),
      ...(hideBody?{}:{text:clean(typeof row.note.text==='string'?row.note.text:'')}),
      ...(scope!==undefined&&scope!==''?{scope}:{}),
      evidence_refs:rawRefs.map(clean),ref_kinds:summarizeEvidenceKinds(rawRefs,refKinds),provenance_tier:provenanceTier(rawRefs,refKinds),
    });
  }
  if(!entries.length)return undefined;
  const block:DispatchReferencesBlock={guidance:DISPATCH_REFERENCES_GUIDANCE,entries};
  const blockBytes=()=>Buffer.byteLength(JSON.stringify(block),'utf8');
  const result=():DispatchReferencesResult=>({
    block,
    audit:{
      requested_ids:[...requestedIds],
      resolved_ids:block.entries.map(e=>e.id).sort((a,b)=>a-b),
      stale_ids:block.entries.filter(e=>!e.active).map(e=>e.id).sort((a,b)=>a-b),
      ...(block.omitted_ids?.length?{omitted_ids:[...block.omitted_ids]}:{}),
      bytes:blockBytes(),
    },
  });
  const fits=()=>blockBytes()<=DISPATCH_REFERENCES_MAX_BYTES;
  const markField=(entry:DispatchReferenceEntry,field:DispatchReferenceTruncatedField)=>{
    entry.truncated=true;
    const set=new Set<DispatchReferenceTruncatedField>(entry.truncated_fields??[]);set.add(field);
    entry.truncated_fields=DISPATCH_TRUNCATED_ORDER.filter(f=>set.has(f));
    block.truncated=true;
  };
  if(!fits()) {
    // Stage 1: evidence_refs >2 -> first 2, then [] (ref_kinds and provenance_tier always stay).
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if(e.evidence_refs.length>2){e.evidence_refs=e.evidence_refs.slice(0,2);markField(e,'evidence_refs');if(fits())return result();}}
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if(e.evidence_refs.length>0){e.evidence_refs=[];markField(e,'evidence_refs');if(fits())return result();}}
    // Stage 2: invalidated_by >4 -> first 4, then first 1, then omitted key (truncated_fields stays; active stays false).
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if((e.invalidated_by?.length??0)>4){e.invalidated_by=e.invalidated_by!.slice(0,4);markField(e,'invalidated_by');if(fits())return result();}}
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if((e.invalidated_by?.length??0)>1){e.invalidated_by=e.invalidated_by!.slice(0,1);markField(e,'invalidated_by');if(fits())return result();}}
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if((e.invalidated_by?.length??0)>0){delete e.invalidated_by;markField(e,'invalidated_by');if(fits())return result();}}
    // Stage 3: remove scope.
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if(e.scope!==undefined){delete e.scope;markField(e,'scope');if(fits())return result();}}
    // Stage 4: flatten line separators then clip text to 80 code points.
    for(let i=entries.length-1;i>=0;i--){const e=entries[i]!;if(typeof e.text==='string'&&Array.from(e.text).length>SHORT_TEXT_CHARS){e.text=clip(e.text.replace(/[\r\n\u2028\u2029]/g,''),SHORT_TEXT_CHARS);markField(e,'text');if(fits())return result();}}
    // Stage 5: tail-to-head entry omission into sorted omitted_ids; omitted_ids itself counts toward the 3,072 B cap.
    const omitted:number[]=[];
    while(entries.length>0&&!fits()){
      const removed=entries.pop()!;omitted.push(removed.id);omitted.sort((a,b)=>a-b);
      block.truncated=true;block.omitted_ids=[...omitted];
    }
  }
  return result();
}
