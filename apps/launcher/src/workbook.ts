/**
 * Challenge workbook (team-decision design §6.1): a mechanical fold of slotted decisions in the append-only
 * investigation record, never a second editable store. The host neither ranks nor selects entries by content:
 * caps choose which entries keep full text, pressure compresses before it drops, and every short row and omission is named.
 */
import {WORKBOOK_SLOTS,WORKBOOK_PREDICTION_MAX,WORKBOOK_FILTER_MAX,type WorkbookSlot,type WorkbookPremise} from './experience-store.js';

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
export interface WorkbookEntry {id:number;sequence:number;slot:WorkbookSlot;role:string;status?:string;text:string;scope?:string;test?:string;prediction?:string;filter?:string;evidence_refs:string[];related_ids:number[];premises?:WorkbookPremise[];supersedes?:number}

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
/** Active entries: slotted decisions not superseded by any later slotted decision of the same challenge. */
export function activeEntries(rows:any[]):WorkbookEntry[] {
  const notes=rows.filter(r=>r.kind==='decision'&&r.note_json&&typeof r.note_json.slot==='string'&&(WORKBOOK_SLOTS as readonly string[]).includes(r.note_json.slot));
  const superseded=new Set(notes.map(r=>r.note_json.supersedes).filter((v:unknown)=>typeof v==='number'));
  return notes.filter(r=>!superseded.has(Number(r.id))).map(r=>{const n=r.note_json,prediction=workbookPrediction(n),filter=workbookFilter(n);return {
    id:Number(r.id),sequence:Number(r.sequence),slot:n.slot,role:r.role??'recon',...(typeof n.status==='string'?{status:n.status}:{}),text:String(n.text??''),
    ...(typeof n.scope==='string'?{scope:n.scope}:{}),...(typeof n.test==='string'?{test:n.test}:{}),
    ...(prediction!==undefined?{prediction}:{}),...(filter!==undefined?{filter}:{}),evidence_refs:Array.isArray(n.evidence_refs)?n.evidence_refs:[],related_ids:Array.isArray(n.related_ids)?n.related_ids:[],
    ...(Array.isArray(n.premises)?{premises:n.premises as WorkbookPremise[]}:{}),...(typeof n.supersedes==='number'?{supersedes:n.supersedes}:{})};});
}

// Role views (Recon/Solver/Engineer) keep their established shape: revision provenance is a Recovery Critic field only.
const present=({sequence:_s,supersedes:_p,...e}:WorkbookEntry)=>e;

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
 * Shared total-cap pass: compress groups oldest first, then drop short rows in the same group order. Ids of protected
 * entries that had to be dropped (capacity shortfall) are appended to `lost`. `between` runs once after compression and
 * before any drop (the Coordinator collapses older challenges there).
 */
function relieve<T extends Pressured>(rows:()=>T[],size:()=>number,cap:number,compress:(r:T)=>void,drop:(r:T)=>void,lost:number[],between?:()=>void) {
  for(const dropping of [false,true]) {
    if(dropping)between?.();
    const ordered=rows().sort((a,b)=>a.sequence-b.sequence);
    for(const inGroup of PRESSURE_GROUPS)for(const r of ordered) {
      if(size()<=cap)return;
      if(r.short!==dropping||!inGroup(r))continue;
      // A protected id is recorded before the rebuild so the shortfall list counts toward the cap it is measured against.
      if(dropping){if(isProtectedEntry(r))lost.push(r.id);drop(r);}else compress(r);
    }
  }
}

/** Role view: per-slot caps choose how many newest entries keep full text; older ones and total-cap pressure become short rows. */
export function workbookView(rows:any[],role:WorkbookRole,host:WorkbookHost) {
  const view=VIEWS[role],active=activeEntries(rows).filter(e=>view.slots.includes(e.slot)&&!(e.status&&CLOSED_STATUS.has(e.status)));
  const omitted=new Map<number,Omission>(),lost:number[]=[];
  type Row=Pressured&{e:WorkbookEntry};
  const shown=new Map<WorkbookSlot,Row[]>();
  for(const slot of view.slots) {
    const all=active.filter(e=>e.slot===slot).sort((a,b)=>a.sequence-b.sequence),full=all.length-SLOT_CAPS[slot];
    shown.set(slot,all.map((e,i)=>({e,short:i<full,slot:e.slot,...(e.status===undefined?{}:{status:e.status}),id:e.id,sequence:e.sequence})));
  }
  const hostPart=Object.fromEntries(view.host.map(k=>[k,host[k]]));
  const ids=(short:boolean)=>[...shown.values()].flat().filter(r=>r.short===short).map(r=>r.id).sort((a,b)=>a-b);
  const build=()=>({
    slots:Object.fromEntries(view.slots.map(s=>[s,shown.get(s)!.map(r=>r.short?shortRow(r.e):present(r.e))])),
    ...hostPart,
    coverage:{
      per_slot:Object.fromEntries(view.slots.map(s=>[s,{active:active.filter(e=>e.slot===s).length,presented:shown.get(s)!.length}])),
      omitted_ids:[...omitted.keys()].sort((a,b)=>a-b),omitted_reasons:Object.fromEntries([...omitted].map(([id,r])=>[id,r])),
      max_chars:view.maxChars,complete:omitted.size===0,
      full_ids:ids(false),short_ids:ids(true),
      ...(lost.length?{capacity_shortfall:true as const,protected_omitted_ids:[...lost].sort((a,b)=>a-b)}:{}),
    },
    guidance:role==='static-analyst'?READ_ONLY_GUIDANCE:'Current state of this challenge as written by Recon/Solver, not tool facts. Entries marked truncated are short rows: expand them with recon.read by id. Open hypotheses, open questions and proposed candidates are never omitted for space, at most shortened. Supersede your own role\'s entry to update it; read omitted ids with recon.read. Published artifacts are listed once, in state.publications of this context. Later context blocks carry workbook changes by entry id: upserted entries replace or add (each names its slot), removed ids leave the view, and only changed parts (goal, candidate_host, coverage) are repeated.',
  });
  let result=build();
  const size=()=>JSON.stringify(result).length;
  relieve(()=>[...shown.values()].flat(),size,view.maxChars,
    r=>{r.short=true;result=build();},
    r=>{shown.set(r.slot,shown.get(r.slot)!.filter(x=>x!==r));omitted.set(r.id,'total_cap');result=build();},lost);
  const included=[...shown.values()].flat().map(r=>r.id).sort((a,b)=>a-b);
  return {view:result,included_ids:included,omitted_ids:result.coverage.omitted_ids,short_ids:result.coverage.short_ids,
    ...(lost.length?{capacity_shortfall:true as const}:{}),chars:JSON.stringify(result).length};
}

/** Coordinator view (team-decision design §6.1): restricted fields, one-line facts, no candidate text, cleaned again at presentation. */
export const COORDINATOR_MAX_CHARS=8000,COORDINATOR_LINE=120;
/**
 * Recovery Critic view (role-review design §2.2, r22): its own serialized-length budget, a full-row text/scope cap for facts and refuted
 * entries equal to the stored workbook text limit (reviewing their wording is its job), and a cap for closed-question lines.
 * The Coordinator keeps COORDINATOR_MAX_CHARS and COORDINATOR_LINE.
 */
export const CRITIC_MAX_CHARS=12000,CRITIC_LINE=300,CRITIC_CLOSED_QUESTION_LINE=200;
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
}
/** r32: instantaneous host time-reserve fact of a challenge header; present only when solverClosureReserveMs is configured. */
export interface ChallengeTimeReserveHost {
  active:boolean;mode:'full'|'no_candidate';effective_reserve_ms:number;full_reserve_ms:number;no_candidate_reserve_ms?:number;remaining_before_reserve_min:number;
}
export interface CoordinatorChallenge {
  id:string;rows:any[];
  host:{submission:unknown;packages:string[];completions:unknown[];executions:Record<string,{total:number;running:number}>;target_unreachable?:{origin:string;first_seen_at:string;count:number;confirmed_at:string};unreviewed_refutations?:number[];time_reserve?:ChallengeTimeReserveHost;channels?:Record<string,unknown>};
  provenance?:ChallengeProvenance;
}
type TestedPremise={statement:string;ref_kinds:EvidenceRefSourceKind[]};
type CoordinatorEntry={id:number;sequence:number;slot:WorkbookSlot;role:string;status?:string;text?:string;scope?:string;test?:string;prediction?:string;filter?:string;evidence_refs?:string[];ref_kinds?:EvidenceRefSourceKind[];evidence_meta?:EvidenceMeta[];premises?:WorkbookPremise[];tested_non_exec_count?:number;pre_critic_refs?:number;supersedes?:number;tested_premises?:TestedPremise[]};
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
  ...(e.slot!=='candidate'&&typeof e.text==='string'?{text:clip(e.text.replace(/[\r\n\u2028\u2029]/g,''),SHORT_TEXT_CHARS),truncated:true as const,
    ...(e.scope!==undefined?{scope_truncated:true as const}:{})}:{})});
/** Recovery Critic only: the newest closed (dropped or answered) questions of a challenge, so a closing reason stays reviewable after the entry leaves the slot lists. */
const CLOSED_QUESTIONS_MAX=8;
interface ClosedQuestion {id:number;sequence:number;status:string;text:string}
export function coordinatorView(challenges:CoordinatorChallenge[],remainingMin:number|null,clean:(text:string)=>string,maxChars?:number,role:'coordinator'|'recovery-critic'='coordinator') {
  const critic=role==='recovery-critic',line=critic?CRITIC_LINE:COORDINATOR_LINE;
  // An explicit cap wins; otherwise each role has its own default budget.
  const cap=maxChars??(critic?CRITIC_MAX_CHARS:COORDINATOR_MAX_CHARS);
  const failed:Record<number,'assembly_failed'>={},truncated:number[]=[],omitted=new Map<number,Omission>(),lost:number[]=[];
  type Row=Pressured&{e:CoordinatorEntry};
  const sections=challenges.map(c=>{
    const entries:CoordinatorEntry[]=[],closed:ClosedQuestion[]=[],prov=c.provenance;
    for(const e of activeEntries(c.rows)) {
      if(e.status&&CLOSED_STATUS.has(e.status)) {
        // A closed question leaves the slot lists but stays visible to the Recovery Critic as a short cleaned line (its closing reason is the text).
        if(e.slot==='questions'&&(e.status==='dropped'||e.status==='answered'))closed.push({id:e.id,sequence:e.sequence,status:e.status,text:clean(e.text)});
        continue;
      }
      try {
        const raw=c.rows.find(r=>Number(r.id)===e.id)?.note_json;
        if(typeof raw?.text!=='string')throw new Error('entry text is not a string');
        const base={id:e.id,sequence:e.sequence,slot:e.slot,role:e.role};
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
          ...(prediction!==undefined?{prediction}:{}),...(filter!==undefined?{filter}:{}),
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
    const shown=new Map<WorkbookSlot,Row[]>();
    for(const slot of WORKBOOK_SLOTS) {
      const all=entries.filter(e=>e.slot===slot).sort((a,b)=>a.sequence-b.sequence),full=all.length-SLOT_CAPS[slot];
      shown.set(slot,all.map((e,i)=>({e,short:i<full,slot:e.slot,...(e.status===undefined?{}:{status:e.status}),id:e.id,sequence:e.sequence})));
    }
    const updated=Math.max(0,...c.rows.map(r=>Number(r.updated_at??r.created_at??0)));
    const closedQuestions=closed.sort((a,b)=>a.sequence-b.sequence).slice(-CLOSED_QUESTIONS_MAX).map(({sequence:_q,text,...q})=>({...q,text:clip(text,CRITIC_CLOSED_QUESTION_LINE)}));
    return {id:c.id,updated,shown,host:c.host,collapsed:false,closedQuestions};
  });
  const ids=(short:boolean)=>sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat()).filter(r=>r.short===short).map(r=>r.id).sort((a,b)=>a-b);
  const build=()=>({
    remaining_min:remainingMin,
    challenges:sections.map(s=>s.collapsed
      ?{challenge:s.id,collapsed:true,active:Object.fromEntries(WORKBOOK_SLOTS.map(k=>[k,s.shown.get(k)!.length]))}
      :{challenge:s.id,...(critic&&s.closedQuestions.length?{closed_questions:s.closedQuestions}:{}),slots:Object.fromEntries(WORKBOOK_SLOTS.map(k=>[k,s.shown.get(k)!.map(r=>{if(r.short)return critic?criticShort(r.e):coordinatorShort(r.e);const {sequence:_q,slot:_s,premises,scope,test,prediction,filter,ref_kinds,tested_non_exec_count:_tne,pre_critic_refs:_pcr,supersedes,tested_premises,...e}=r.e;const counts=premiseCount(r.e);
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
  // Over the cap: compress every open challenge oldest first, then collapse the least recently updated challenges
  // (never the most recent one), then drop short rows of what remains open; never by content.
  relieve(()=>sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat()),size,cap,
    r=>{r.short=true;result=build();},
    r=>{const s=sections.find(x=>!x.collapsed&&x.shown.get(r.slot)!.includes(r))!;s.shown.set(r.slot,s.shown.get(r.slot)!.filter(x=>x!==r));omitted.set(r.id,'total_cap');result=build();},lost,
    ()=>{for(const s of [...sections].sort((a,b)=>a.updated-b.updated).slice(0,-1)){if(size()<=cap)break;s.collapsed=true;result=build();}});
  const included=sections.filter(s=>!s.collapsed).flatMap(s=>[...s.shown.values()].flat().map(r=>r.id)).sort((a,b)=>a-b);
  return {view:result,included_ids:included,short_ids:result.coverage.short_ids,...(lost.length?{capacity_shortfall:true as const}:{}),chars:JSON.stringify(result).length};
}

/** Per-entry and per-part hashes of a presented role view: the base for entry-level deltas. */
export interface WorkbookBase {hash:string;entries:Map<number,string>;parts:Record<string,string>}
export function workbookBase(view:Record<string,any>,hash:(v:unknown)=>string):WorkbookBase {
  const entries=new Map<number,string>();
  for(const list of Object.values(view.slots??{}) as any[][])for(const e of list)entries.set(Number(e.id),hash(e));
  const parts=Object.fromEntries(Object.keys(view).filter(k=>k!=='slots'&&k!=='guidance').map(k=>[k,hash(view[k])]));
  return {hash:hash(view),entries,parts};
}
/**
 * Entry-level delta against a visible base: changed or new entries (each carries its slot), ids no longer presented,
 * and only the host parts that changed. Applying it to the base view rebuilds the current view.
 */
export function workbookDelta(view:Record<string,any>,current:WorkbookBase,base:WorkbookBase) {
  if(current.hash===base.hash)return null;
  const upserted=(Object.values(view.slots??{}) as any[][]).flat().filter(e=>base.entries.get(Number(e.id))!==current.entries.get(Number(e.id)));
  const removed=[...base.entries.keys()].filter(id=>!current.entries.has(id)).sort((a,b)=>a-b);
  const parts=Object.fromEntries(Object.keys(current.parts).filter(k=>base.parts[k]!==current.parts[k]).map(k=>[k,view[k]]));
  return {mode:'entries',upserted,removed,...parts};
}

/** Coordinator view base: entries keyed by id (with challenge and slot), each challenge header, and the top-level parts. */
export function coordinatorBase(view:Record<string,any>,hash:(v:unknown)=>string):WorkbookBase {
  const entries=new Map<number,string>(),parts:Record<string,string>={};
  for(const c of view.challenges??[]) {
    const {slots,...header}=c;parts[`challenge:${c.challenge}`]=hash(header);
    for(const [slot,list] of Object.entries(slots??{}) as [string,any[]][])for(const e of list)entries.set(Number(e.id),hash({challenge:c.challenge,slot,...e}));
  }
  for(const k of ['remaining_min','coverage'])parts[k]=hash(view[k]);
  return {hash:hash(view),entries,parts};
}
/**
 * Coordinator delta: upserted entries (each names challenge and slot), removed ids, changed challenge headers
 * (host facts or collapsed state), removed challenges, and remaining_min/coverage when they changed.
 */
export function coordinatorDelta(view:Record<string,any>,current:WorkbookBase,base:WorkbookBase) {
  if(current.hash===base.hash)return null;
  const upserted:any[]=[];
  for(const c of view.challenges??[])for(const [slot,list] of Object.entries(c.slots??{}) as [string,any[]][])
    for(const e of list)if(base.entries.get(Number(e.id))!==current.entries.get(Number(e.id)))upserted.push({challenge:c.challenge,slot,...e});
  const removed=[...base.entries.keys()].filter(id=>!current.entries.has(id)).sort((a,b)=>a-b);
  const headers=(view.challenges??[]).filter((c:any)=>base.parts[`challenge:${c.challenge}`]!==current.parts[`challenge:${c.challenge}`]).map(({slots:_s,...h}:any)=>h);
  const removedChallenges=Object.keys(base.parts).filter(k=>k.startsWith('challenge:')&&!(k in current.parts)).map(k=>k.slice('challenge:'.length));
  const top=Object.fromEntries(['remaining_min','coverage'].filter(k=>base.parts[k]!==current.parts[k]).map(k=>[k,view[k]]));
  return {mode:'entries',upserted,removed,...(headers.length?{challenges:headers}:{}),...(removedChallenges.length?{removed_challenges:removedChallenges}:{}),...top};
}
