// Host-owned persistent process, episode and lesson storage. No model has SQL or disk access.
// 本檔保留 SQL、交易、遷移與寫入檢查並維持既有匯出面；其餘依職責放在 experience/。
import { createRequire } from 'node:module';
import type { DatabaseSync as SQLiteDatabase } from 'node:sqlite';
// Vite 5 predates node:sqlite; require the Node builtin without its module resolver.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lessonContent, list, text, type EpisodeContent, type EpisodeSource, type LessonContent } from './experience/episode-source.js';
import { evaluateReconPhase4 as phase4, planReconRead as planRead } from './experience/recon-planner.js';
import { ReconPresenter } from './experience/recon-presenter.js';
import {
  RECON_READ_REDACTION_FAILED, RECON_SELECTOR_SCHEMA, selectReconRows, type PlanReconReadOptions, type PlannedReconRead, type ReconIndexRow, type ReconSelectionEvaluation,
  type ReconStoredRow, type TrajectoryIndex
} from './experience/recon-types.js';
import { indexFingerprint, indexRow, parsedJson, row as decodeRow, workbookRelationMaps as relationMapsOf } from './experience/rows.js';
import {
  INVALIDATES_EXEC_REQUIRED, NoteRefused, WORKBOOK_INVALIDATES_MAX, WORKBOOK_MISSING_PRIMITIVES_MAX, WORKBOOK_PREMISES_MAX, WORKBOOK_SLOTS, checkWorkbookEntry,
  describeNoteIssues, isWorkbookRefutation, type WorkbookRow, type WorkbookSlot
} from './experience/workbook-entries.js';

export { describeSource, episodeContent, familyKey, lessonContent, type EpisodeContent, type EpisodeSource, type LessonContent } from './experience/episode-source.js';
export { jsonUtf8Bytes, truncateStringToJsonUtf8Bytes } from './experience/json-bytes.js';
export {
  RECON_CURSOR_RE, RECON_EXPORT_CHUNK_BYTES, RECON_EXPORT_MAX_BYTES, RECON_IN_FLIGHT_CAP, RECON_PROCESS_STORAGE_CALL_ID_MAX_JSON_BYTES,
  RECON_READ_MAX_BYTES, RECON_READ_MIN_BYTES, RECON_READ_REDACTION_FAILED, RECON_TRUNCATED_PREVIEW_MAX_JSON_BYTES, type ChunkedReconReadExport, type PlanReconReadOptions,
  type PlannedReconRead, type ProcessStorageState, type PublicPublication, type ReconIndexRow, type ReconReadCoverage, type ReconReadExport,
  type ReconReadPageBody, type ReconReadToolResult, type TrajectoryIndex, type UnavailableReconReadExport
} from './experience/recon-types.js';
export {
  NoteRefused, WORKBOOK_FILTER_MAX, WORKBOOK_INVALIDATES_MAX, WORKBOOK_MISSING_PRIMITIVES_MAX, WORKBOOK_MISSING_PRIMITIVE_CHARS, WORKBOOK_PREDICTION_MAX, WORKBOOK_PREMISES_MAX, WORKBOOK_PREMISE_STATUS,
  WORKBOOK_PREMISE_TEXT_MAX, WORKBOOK_SCOPE_MAX, WORKBOOK_SLOTS, WORKBOOK_STATUS, WORKBOOK_TEST_MAX, WORKBOOK_TEXT_MAX, checkWorkbookEntry,
  describeNoteIssues, isWorkbookRefutation, parseStoredWorkbookInvalidates, parseStoredWorkbookMissingPrimitives, workbookRelationHistory, type WorkbookPremise,
  type WorkbookPremiseStatus, type WorkbookRelationHistory, type WorkbookRow, type WorkbookSlot
} from './experience/workbook-entries.js';

/** Canonical JSON with object keys sorted (arrays keep order) for key-order-independent replay comparison. */
function canonicalJson(value:unknown):string {
  if(Array.isArray(value))return `[${value.map(canonicalJson).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value as Record<string,unknown>).sort().map(k=>`${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value)??'null';
}
export interface NoteOptions {
  /** Host-authoritative check that an evidence_ref is backed by settled/published http or job execution output of this run and challenge. */
  isExecEvidence?: (ref: string) => boolean;
}
export interface ProcessScope { run: string; challenge: string; session: string; role?: string; execution?: string; message?: string; call?: string }
export interface PreparedPayload { raw: string; meta: { sha256: string; size: number; complete: boolean; transformation: 'redacted'|'none'; redactions?: string[]; original_size?: number; storage?: 'inline'|'artifact' } }
export interface StartOptions { complete?: boolean; prepared?: PreparedPayload }
export interface FinishOptions { priority?: number; complete?: boolean; prepared?: PreparedPayload }
export interface Episode { episode_id: string; version: number; run_id: string; challenge_id: string; outcome: 'solved'|'unsolved'|'unknown'; outcome_ref: unknown; end_reason: string;
  input: any; input_hash: string; model_input?: unknown; model_input_hash?: string; omitted_ranges?: Array<{family:string;reason:string;count:number;whole_family:boolean;start_sequence?:number;end_sequence?:number;refs?:string[];start_page?:number;end_page?:number}>; content: EpisodeContent|null; episode_status: string; lesson_status: string; lesson_ids: string[]; model?: string; usage: {availability:'reported'|'unavailable';input?:number;output?:number;reasoning?:number;reservedTokens?:number;lowerBound?:boolean}; error?: string; requests: any[]; created_at: number }
export class ExperienceStore {
  readonly db: SQLiteDatabase;
  constructor(readonly path: string, private secrets: readonly string[] = []) {
    mkdirSync(dirname(path), { recursive:true, mode:0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if(version > 3) { this.db.close(); throw new Error('experience schema newer than supported'); }
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS recon_turns (
        id INTEGER PRIMARY KEY, step_id TEXT, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'recon',
        execution_ref TEXT, message_id TEXT, turn_no INTEGER, call_id TEXT, sequence INTEGER, kind TEXT NOT NULL,
        tool TEXT, visible_intent TEXT, args_json TEXT, args_meta_json TEXT, args_shape_json TEXT,
        status TEXT, result_json TEXT, result_meta_json TEXT, result_sha256 TEXT, result_size INTEGER,
        original_complete INTEGER, visible_observation TEXT, terminal_priority INTEGER NOT NULL DEFAULT 0, note_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
        UNIQUE(run_id,session_id,call_id,kind));
      CREATE INDEX IF NOT EXISTS recon_scope ON recon_turns(run_id,challenge_id,sequence,id);
      CREATE TABLE IF NOT EXISTS episodes (episode_id TEXT NOT NULL, version INTEGER NOT NULL, run_id TEXT NOT NULL, challenge_id TEXT NOT NULL,
        input_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(episode_id,version), UNIQUE(run_id,challenge_id,input_hash));
      CREATE TABLE IF NOT EXISTS lessons (lesson_id TEXT NOT NULL, version INTEGER NOT NULL, episode_id TEXT NOT NULL, episode_version INTEGER NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(lesson_id,version), FOREIGN KEY(episode_id,episode_version) REFERENCES episodes(episode_id,version));
      COMMIT;`);
    if(version < 2) this.migrateReconV2();
    if(version < 3) this.migrateRoleV3();
  }
  close() { this.db.close(); }
  private migrateReconV2() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns=new Set((this.db.prepare('PRAGMA table_info(recon_turns)').all() as Array<{name:string}>).map(r=>r.name));
      const additions:Array<[string,string]>=[['step_id','TEXT'],['sequence','INTEGER'],['visible_intent','TEXT'],['args_meta_json','TEXT'],['args_shape_json','TEXT'],['result_meta_json','TEXT'],['result_sha256','TEXT'],['result_size','INTEGER'],['original_complete','INTEGER'],['visible_observation','TEXT'],['terminal_priority','INTEGER NOT NULL DEFAULT 0']];
      for(const [name,type] of additions)if(!columns.has(name))this.db.exec(`ALTER TABLE recon_turns ADD COLUMN ${name} ${type}`);
      this.db.exec('DROP INDEX IF EXISTS recon_scope; CREATE INDEX recon_scope ON recon_turns(run_id,challenge_id,sequence,id);');
      const rows=this.db.prepare('SELECT id,run_id,challenge_id FROM recon_turns ORDER BY run_id,challenge_id,id').all() as Array<{id:number;run_id:string;challenge_id:string}>;
      const sequences=new Map<string,number>();
      for(const row of rows) {
        const key=row.run_id+'\0'+row.challenge_id;
        const sequence=(sequences.get(key)??0)+1;sequences.set(key,sequence);
        this.db.prepare('UPDATE recon_turns SET step_id=COALESCE(step_id,?),sequence=COALESCE(sequence,?),original_complete=COALESCE(original_complete,0) WHERE id=?').run(randomUUID(),sequence,row.id);
      }
      this.db.exec('PRAGMA user_version=2; COMMIT;');
    } catch(error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }
  /** v3: rows written before role existed were all Recon's. */
  private migrateRoleV3() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns=new Set((this.db.prepare('PRAGMA table_info(recon_turns)').all() as Array<{name:string}>).map(r=>r.name));
      if(!columns.has('role'))this.db.exec("ALTER TABLE recon_turns ADD COLUMN role TEXT NOT NULL DEFAULT 'recon'");
      this.db.exec('PRAGMA user_version=3; COMMIT;');
    } catch(error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
  }
  addRedactions(values:string[]) {this.secrets=[...this.secrets,...values.filter(Boolean)];}
  clean(value: unknown): any {return this.cleanTracked(value).value;}
  private cleanTracked(value: unknown): {value:unknown;redactions:string[]} {
    const redactions:string[]=[],seen=new Set<string>();
    const mark=(path:string)=>{if(!seen.has(path)){seen.add(path);redactions.push(path);}};
    const child=(path:string,key:string)=>path?`${path}.${key}`:key;
    const walk=(v:unknown,path=''):unknown=> {
      if(/^(?:authorization|cookie|set-cookie|password|secret|api[-_]?key|.*token|candidate|rawReply|reasoning|thinking)$/i.test(path.split('.').at(-1)??'')) {mark(path);return '<redacted>';}
      if(typeof v==='string') {
        let s=v; for(const secret of this.secrets) if(secret)s=s.split(secret).join('<redacted>');
        s=s.replace(/(?:flag|ctf)\{[^}\r\n]*\}/gi,'<redacted-flag>')
          .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]+/gi,'<redacted-auth>')
          .replace(/((?:cookie|password|secret|api[_-]?key|access[_-]?token)\s*[=:]\s*)[^\s,;"']+/gi,'$1<redacted>');
        if(s!==v)mark(path||'$');
        return s;
      }
      if(Array.isArray(v))return v.map((x,i)=>walk(x,`${path}[${i}]`));
      if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).flatMap(([k,x])=>{
        if(k==='reasoning_content'){mark(child(path,k));return [];}
        return [[k,walk(x,child(path,k))]];
      }));
      return v;
    };
    const decoded=(v:unknown):unknown=> {
      if(Array.isArray(v))return v.map(decoded);
      if(v&&typeof v==='object') {
        const o:Record<string,unknown>={...v};
        if(o.encoding==='base64') {for(const k of ['data','content'])if(typeof o[k]==='string')o[k]=Buffer.from(o[k],'base64').toString('utf8');o.encoding='utf8';}
        return Object.fromEntries(Object.entries(o).map(([k,x])=>[k,decoded(x)]));
      }return v;
    };
    return {value:walk(decoded(value)),redactions};
  }
  private json(v:unknown) { return JSON.stringify(this.clean(v)); }
  preparePayload(v:unknown):PreparedPayload {
    const original=JSON.stringify(v)??'null',cleaned=this.cleanTracked(v),raw=JSON.stringify(cleaned.value)??'null';
    return {raw,meta:{sha256:createHash('sha256').update(raw).digest('hex'),size:Buffer.byteLength(raw),complete:true,transformation:cleaned.redactions.length?'redacted' as const:'none' as const,storage:'inline',...(cleaned.redactions.length?{redactions:cleaned.redactions,original_size:Buffer.byteLength(original)}:{})}};
  }
  transaction<T>(fn:()=>T):T { this.db.exec('BEGIN IMMEDIATE');try {const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;} }
  private turn(s:ProcessScope) {
    if(!s.message)return null;
    const previous=this.db.prepare('SELECT turn_no FROM recon_turns WHERE run_id=? AND session_id=? AND message_id=? AND turn_no IS NOT NULL LIMIT 1').get(s.run,s.session,s.message);
    return previous?Number(previous.turn_no):Number(this.db.prepare('SELECT COALESCE(MAX(turn_no),0)+1 AS n FROM recon_turns WHERE run_id=? AND session_id=?').get(s.run,s.session)!.n);
  }
  private sequence(s:ProcessScope) {return Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM recon_turns WHERE run_id=? AND challenge_id=?').get(s.run,s.challenge)!.n);}
  start(s:ProcessScope,tool:string,args:unknown,options:StartOptions={}) {
    return this.transaction(()=> {
      const now=Date.now(),payload=options.prepared??this.preparePayload(args),complete=options.complete??true;
      const inserted=this.db.prepare(`INSERT OR IGNORE INTO recon_turns(step_id,run_id,challenge_id,session_id,role,execution_ref,message_id,turn_no,call_id,sequence,kind,tool,args_json,args_meta_json,status,original_complete,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'tool',?,?,?,'running',?,?,?)`).run(randomUUID(),s.run,s.challenge,s.session,s.role??'recon',s.execution??null,s.message??null,this.turn(s),s.call??null,this.sequence(s),tool,payload.raw,JSON.stringify({...payload.meta,complete}),complete?1:0,now,now);
      // A placeholder row (event arrived before the call, or args were unavailable) is incomplete; real args may upgrade it once, never the reverse.
      if(!inserted.changes&&complete&&s.call) {
        const existing=this.db.prepare("SELECT args_meta_json,result_meta_json FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'").get(s.run,s.session,s.call) as {args_meta_json?:string;result_meta_json?:string}|undefined;
        const argsMeta=parsedJson(existing?.args_meta_json),resultMeta=parsedJson(existing?.result_meta_json);
        if(existing&&argsMeta&&argsMeta.complete===false)
          this.db.prepare("UPDATE recon_turns SET args_json=?,args_meta_json=?,original_complete=?,updated_at=? WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'")
            .run(payload.raw,JSON.stringify({...payload.meta,complete:true}),!resultMeta||resultMeta.complete===true?1:0,now,s.run,s.session,s.call);
      }
      if(s.message)this.db.prepare('UPDATE recon_turns SET message_id=?,turn_no=? WHERE run_id=? AND session_id=? AND call_id=? AND message_id IS NULL').run(s.message,this.turn(s),s.run,s.session,s.call??null);
    });
  }
  finish(s:ProcessScope,status:string,result:unknown,options:FinishOptions={}) {
    this.transaction(()=>{
      const existing=this.db.prepare("SELECT terminal_priority,args_meta_json FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'").get(s.run,s.session,s.call??null) as {terminal_priority?:number;args_meta_json?:string}|undefined;
      if(!existing)return;
      const priority=options.priority??20;
      if(priority<=(existing.terminal_priority??0))return;
      const payload=options.prepared??this.preparePayload(result),complete=options.complete??true,argsComplete=parsedJson(existing.args_meta_json)?.complete!==false;
      this.db.prepare(`UPDATE recon_turns SET status=?,result_json=?,result_meta_json=?,result_sha256=?,result_size=?,original_complete=?,terminal_priority=?,updated_at=?,finished_at=?
        WHERE run_id=? AND session_id=? AND call_id=? AND kind='tool'`).run(status,payload.raw,JSON.stringify({...payload.meta,complete}),payload.meta.sha256,payload.meta.size,complete&&argsComplete?1:0,priority,Date.now(),status==='running'?null:Date.now(),s.run,s.session,s.call??null);
    });
  }
  note(s:ProcessScope,input:unknown,validEvidence:(r:string)=>boolean,options?:NoteOptions) {
    const parsed=z.object({kind:z.enum(['decision','handoff']).default('decision'),related_ids:z.array(z.number().int().positive()).max(40).default([]),evidence_refs:z.array(z.string().min(1).max(160)).max(32).default([]),observation:text.optional(),assessment:text.optional(),next_action:text.optional(),next_reason:text.optional(),
      slot:z.enum(WORKBOOK_SLOTS).optional(),text:text.optional(),status:z.string().max(40).optional(),scope:text.optional(),test:text.optional(),prediction:text.optional(),filter:text.optional(),supersedes:z.number().int().positive().optional(),
      missing_primitives:z.array(z.string().max(4000)).max(WORKBOOK_MISSING_PRIMITIVES_MAX).optional(),
      premises:z.array(z.object({statement:z.string().max(4000),status:z.string().max(40),refs:z.array(z.string().max(4000))}).strict()).max(WORKBOOK_PREMISES_MAX).optional(),
      invalidates:z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).max(WORKBOOK_INVALIDATES_MAX).optional()}).strict().safeParse(input);
    if(!parsed.success)throw new NoteRefused(describeNoteIssues(parsed.error.issues,input));
    const args=parsed.data;
    const entry=checkWorkbookEntry(args);
    for(const id of args.related_ids)if(!this.db.prepare('SELECT id FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=?').get(id,s.run,s.challenge))throw new NoteRefused(`related_ids ${id} is not a record of this challenge`);
    if(args.evidence_refs.some(r=>!validEvidence(r)))throw new NoteRefused('evidence_refs must be complete refs returned by a publish call, settled http/job resource of this challenge, or episode:id@version / lesson:id@version; shortened or copied-looking refs are not accepted');
    if(entry?.invalidates?.length) {
      // Fail closed without a host classification capability: a direct store call cannot launder file-only or unbacked refs.
      if(typeof options?.isExecEvidence!=='function')throw new NoteRefused(INVALIDATES_EXEC_REQUIRED);
      if(args.evidence_refs.length===0||!args.evidence_refs.some(r=>options.isExecEvidence!(r)))throw new NoteRefused(INVALIDATES_EXEC_REQUIRED);
    }
    const call=typeof s.call==='string'&&s.call.trim()?s.call:undefined;
    if(entry?.invalidates?.length&&!call)throw new NoteRefused('invalidates writes require a non-empty call_id');
    const normalized:Record<string,unknown>=entry?{...args,status:entry.status,...(entry.premises?{premises:entry.premises}:{})}:{...args};
    if(entry?.invalidates)normalized.invalidates=entry.invalidates; else delete normalized.invalidates;
    if(entry?.missing_primitives)normalized.missing_primitives=entry.missing_primitives; else delete normalized.missing_primitives;
    const payloadJson=this.json(normalized);
    // Check-and-insert in one transaction: only a still-active entry can be superseded, so concurrent writers cannot fork it.
    return this.transaction(()=>{
      // A repeated call_id is either an idempotent replay of the same normalized note or a refused conflict; it never re-audits.
      if(call!==undefined) {
        const existingRows=this.db.prepare("SELECT id,step_id,sequence,turn_no,kind,note_json,challenge_id FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind IN ('decision','handoff') ORDER BY id").all(s.run,s.session,call) as Array<{id:number;step_id:string|null;sequence:number;turn_no:number|null;kind:string;note_json:string|null;challenge_id:string}>;
        if(existingRows.length) {
          // A call_id is bound to the challenge it first wrote to: cross-challenge reuse is a conflict, never a replay.
          if(existingRows.some(row=>String(row.challenge_id)!==s.challenge))throw new NoteRefused('recon.note call_id was already used in a different challenge');
          // Legacy rows may hold both a decision and a handoff for one call_id; replay selects the matching kind.
          const existing=existingRows.find(row=>row.kind===args.kind);
          if(existing) {
            if(canonicalJson(parsedJson(existing.note_json))===canonicalJson(JSON.parse(payloadJson)))
              return {id:Number(existing.id),step_id:existing.step_id,sequence:Number(existing.sequence),turn_no:existing.turn_no,replayed:true};
            if(entry?.invalidates?.includes(Number(existing.id)))throw new NoteRefused('invalidates cannot target itself');
            // Handoff call_id replay stays idempotent across argument shape changes (legacy freeze contract); workbook writes conflict.
            if(args.kind==='handoff')return {id:Number(existing.id),step_id:existing.step_id,sequence:Number(existing.sequence),turn_no:existing.turn_no,replayed:true};
          }
          throw new NoteRefused('recon.note call_id was already used with different arguments');
        }
      }
      if(entry&&args.supersedes!==undefined)this.checkSupersede(s,entry.slot,args.supersedes);
      if(entry?.invalidates?.length)this.checkInvalidatesTargets(s,entry.invalidates);
      // A refutation resting on an assumption must leave the assumption answerable: an open question on this challenge is required,
      // on this entry (related_ids) or already present. The host checks presence only, never whether the question matches the premise.
      if(entry?.premises?.some(p=>p.status==='assumed')&&!this.hasOpenQuestion(s,args.related_ids))throw new NoteRefused('a refuted entry or refuted hypothesis with an assumed premise requires an open question that would settle it: add slot=questions (status open), or name an existing one in related_ids; otherwise test the premise first and cite its evidence');
      const now=Date.now(),turn=this.turn(s);
      const inserted=this.db.prepare(`INSERT INTO recon_turns(step_id,run_id,challenge_id,session_id,role,execution_ref,message_id,turn_no,call_id,sequence,kind,note_json,status,original_complete,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'completed',1,?,?,?)`).run(randomUUID(),s.run,s.challenge,s.session,s.role??'recon',s.execution??null,s.message??null,turn,call??null,this.sequence(s),args.kind,payloadJson,now,now,now);
      return this.db.prepare('SELECT id,step_id,sequence,turn_no FROM recon_turns WHERE id=?').get(Number(inserted.lastInsertRowid));
    });
  }
  /** In-transaction target validation for `invalidates`: same run/challenge live refutation, never self, after checkSupersede and before INSERT. */
  private checkInvalidatesTargets(s:ProcessScope,targetIds:number[]) {
    if(typeof s.call==='string'&&s.call.trim()) {
      const own=this.db.prepare("SELECT id FROM recon_turns WHERE run_id=? AND session_id=? AND call_id=? AND kind='decision'").get(s.run,s.session,s.call) as {id:number}|undefined;
      if(own&&targetIds.includes(Number(own.id)))throw new NoteRefused('invalidates cannot target itself');
    }
    for(const targetId of targetIds) {
      const target=this.db.prepare("SELECT id,role,note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(targetId,s.run,s.challenge) as {id:number;role:string;note_json?:string}|undefined;
      const note=target?parsedJson(target.note_json):null;
      if(!target||!note||typeof note.slot!=='string')throw new NoteRefused(`invalidates target ${targetId} is not a workbook entry of this challenge`);
      if(!isWorkbookRefutation(note))throw new NoteRefused(`invalidates target ${targetId} is not a refutation; only refuted entries and hypotheses with status refuted can be invalidated`);
      const active=this.activeEntryId(s.run,s.challenge,targetId);
      if(active!==targetId)throw new NoteRefused(`invalidates target ${targetId} is already superseded; active entry is ${active}`);
    }
  }
  /** Whether this challenge has an open question the writer can rely on: one named in `related`, or any still-active open question of the challenge. */
  private hasOpenQuestion(s:ProcessScope,related:number[]) {
    const noteOf=(id:number)=>parsedJson((this.db.prepare("SELECT note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(id,s.run,s.challenge) as {note_json:unknown}|undefined)?.note_json) as {slot?:string;status?:string;supersedes?:number}|undefined;
    // note_json is stored as JSON text: it must be parsed before its fields are read.
    const isOpen=(id:number)=>{const n=noteOf(id);return n?.slot==='questions'&&(n.status??'open')==='open';};
    // Design §4: a question closed (answered/dropped) or superseded does not count. Only the row itself is judged: a superseded row
    // fails even when its successor reopened the question; that successor is active and open, so the fallback scan still finds it.
    // Named ids and the fallback scan share one condition, so naming an old id never revives a question that has been closed.
    const decisions=this.db.prepare("SELECT id,note_json FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision'").all(s.run,s.challenge) as {id:number;note_json:unknown}[];
    const superseded=new Set(decisions.map(r=>noteOf(Number(r.id))?.supersedes).filter((v):v is number=>typeof v==='number'));
    const activeOpen=(id:number)=>!superseded.has(id)&&isOpen(id);
    return related.some(activeOpen)||decisions.map(r=>Number(r.id)).some(activeOpen);
  }
  /** Same run and challenge, a still-active workbook entry, the writer's own role (any of its sessions; Coordinator on questions and Domain Solver on Recon hypotheses cross roles), same slot except hypotheses/facts -> refuted. */
  private checkSupersede(s:ProcessScope,slot:WorkbookSlot,id:number) {
    const target=this.db.prepare("SELECT id,role,note_json FROM recon_turns WHERE id=? AND run_id=? AND challenge_id=? AND kind='decision'").get(id,s.run,s.challenge) as {id:number;role:string;note_json?:string}|undefined;
    const note=target?parsedJson(target.note_json):null;
    if(!target||!note||typeof note.slot!=='string')throw new NoteRefused('supersedes must name a workbook entry of this challenge');
    const active=this.activeEntryId(s.run,s.challenge,id);
    if(active!==id)throw new NoteRefused(`entry ${id} is already superseded; active entry is ${active}`);
    // Question ordering is the Coordinator's: it may supersede any role's question. The Domain Solver tests what Recon proposed,
    // so it may close a Recon hypothesis (new hypotheses status, or refuted); every other cross-role supersede is refused.
    const coordinatorQuestion=s.role==='coordinator'&&slot==='questions'&&note.slot==='questions';
    const solverReconHypothesis=(s.role??'recon')==='domain-solver'&&target.role==='recon'&&note.slot==='hypotheses'&&(slot==='hypotheses'||slot==='refuted');
    if(!coordinatorQuestion&&!solverReconHypothesis&&target.role!==(s.role??'recon'))throw new NoteRefused(`an entry can only be superseded by its own role; to contradict entry ${id}, write your own entry with related_ids [${id}]`);
    // A refuted entry may retire a hypothesis or a fact that turned out wrong (team-decision design §6.1); every other slot change is refused.
    if(note.slot!==slot&&!((note.slot==='hypotheses'||note.slot==='facts')&&slot==='refuted'))throw new NoteRefused(`cannot supersede a ${note.slot} entry with a ${slot} entry; only hypotheses and facts may be superseded by a refuted entry`);
  }
  /** Follows the supersede chain from an entry to the entry that is currently active. */
  private activeEntryId(run:string,challenge:string,id:number):number {
    let current=id;
    for(let i=0;i<10000;i++) {
      const next=this.db.prepare("SELECT id FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision' AND json_extract(note_json,'$.supersedes')=? ORDER BY id LIMIT 1").get(run,challenge,current) as {id:number}|undefined;
      if(!next)return current;current=Number(next.id);
    }
    throw new NoteRefused('supersede chain too long');
  }
  private workbookRelationMaps(allRows:readonly ReconStoredRow[]) {return relationMapsOf(allRows);}
  records(run:string,challenge:string,args:unknown={}) {
    const a=RECON_SELECTOR_SCHEMA.parse(args);
    const allRows=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
    const relationMaps=this.workbookRelationMaps(allRows);
    const {basis,all}=selectReconRows(allRows,a);
    const index=basis.map(r=>indexRow(r));
    const fingerprint=indexFingerprint(index);
    const rows:ReconStoredRow[]=[];let size=0;
    for(const r of all) {
      const n=Buffer.byteLength(JSON.stringify(r));
      if(rows.length&&(size+n>24000||rows.length>=a.limit))break;
      rows.push(r);size+=n;
    }
    const lastRow=rows.at(-1) as ReconStoredRow,lastPosition=lastRow?basis.indexOf(lastRow):-1,hasMore=lastPosition>=0&&lastPosition<basis.length-1;
    const next_cursor=hasMore?`${lastRow.sequence}:${lastRow.id}`:null;
    const consumed=lastPosition+1;
    // Read-time annotation only: the stored row and the index fingerprint stay unchanged.
    const annotate=(r:ReconStoredRow)=>{const row=decodeRow(r),n=r.kind==='decision'?parsedJson(r.note_json):null;if(!(n&&typeof n.slot==='string'))return row;const id=Number(r.id),inv=relationMaps.invalidatedBy.get(id);return {...row,superseded_by:relationMaps.supersededBy.get(id)??null,...(inv?.length?{invalidated_by:[...inv]}:{})};};
    return {
      records:rows.map(annotate),index,next_cursor,done:!hasMore,fingerprint,
      coverage:{total:basis.length,returned:rows.length,remaining:Math.max(0,basis.length-consumed),complete:!hasMore,next_cursor,included_ids:rows.map(r=>Number(r.id))},
      in_flight_ids:basis.filter(r=>r.status==='running').map(r=>r.id),
    };
  }
  /** Full persisted trajectory index and fingerprint, independent of recon.read paging bounds. */
  trajectoryIndex(run:string,challenge:string):TrajectoryIndex {
    const rows=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge) as unknown as ReconStoredRow[];
    const index=rows.map(r=>indexRow(r)) as ReconIndexRow[];
    const fingerprint=indexFingerprint(index);
    return {index,fingerprint,in_flight_ids:rows.filter(r=>r.status==='running').map(r=>Number(r.id))};
  }
  /** One stored row for investigationView recent steps, without loading or paging the whole trace. */
  recordById(run:string,challenge:string,id:number):Record<string,unknown>|undefined {
    const row=this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? AND id=? LIMIT 1').get(run,challenge,id) as unknown as ReconStoredRow|undefined;
    return row?decodeRow(row) as Record<string,unknown>:undefined;
  }
  /** `extraClean` 是呼叫端（run）的附加去敏清單；清洗器拋出的例外文字可能含敏感值，一律換成固定訊息。 */
  private presenter(extraClean?:(text:string)=>string) {
    return new ReconPresenter(value=>{
      try {
        const cleaned:unknown=this.clean(value);
        return extraClean&&typeof cleaned==='string'?extraClean(cleaned):cleaned;
      }catch{throw new Error(RECON_READ_REDACTION_FAILED);}
    });
  }
  /** 見 experience/recon-planner.ts。 */
  planReconRead(run:string,challenge:string,args:unknown={},options:PlanReconReadOptions={}):PlannedReconRead {
    return planRead(this.db,this.presenter(options.extraClean),run,challenge,args,options);
  }
  // 以下兩個 protected 委派只供契約測試直接驗證呈現與 Phase 4 分層；產品路徑走 recon-planner。
  protected presentReconRecord(r:ReconStoredRow,supersededBy:Map<number,number>,invalidatedBy?:Map<number,number[]>):Record<string,unknown> {
    return this.presenter().presentReconRecord(r,supersededBy,invalidatedBy);
  }
  protected evaluateReconPhase4(...args:Parameters<typeof phase4>):ReconSelectionEvaluation|null {return phase4(...args);}
  allRecords(run:string,challenge:string):any[] {return this.db.prepare('SELECT * FROM recon_turns WHERE run_id=? AND challenge_id=? ORDER BY sequence,id').all(run,challenge).map(r=>decodeRow(r));}
  /** V14: workbook entries only. Never selects tool arguments, results or their metadata, so nothing of another session's calls is even loaded. */
  workbookRecords(run:string,challenge:string):Array<WorkbookRow&{role:string|null;note_json:NonNullable<WorkbookRow['note_json']>}> {
    return this.db.prepare("SELECT id,sequence,kind,role,note_json FROM recon_turns WHERE run_id=? AND challenge_id=? AND kind='decision' AND json_extract(note_json,'$.slot') IS NOT NULL ORDER BY sequence,id").all(run,challenge)
      .map((r)=>({id:Number(r.id),sequence:Number(r.sequence),kind:r.kind as string,role:r.role as string|null,note_json:JSON.parse(String(r.note_json))}));
  }
  saveDraft(input:Omit<Episode,'episode_id'|'version'|'input_hash'|'content'|'episode_status'|'lesson_status'|'lesson_ids'|'usage'|'requests'|'created_at'>):Episode {
    const cleaned=this.clean(input.input);
    if(input.input.sources)cleaned.sources=input.input.sources.map((s:EpisodeSource)=>({...this.clean(s),ref:s.ref}));
    if(input.input.experience_refs)cleaned.experience_refs=[...input.input.experience_refs];
    // Host-owned range over the complete persisted trajectory; the model can neither write nor narrow it.
    const trajectory=this.trajectoryIndex(input.run_id,input.challenge_id),index=trajectory.index;
    cleaned.source_range={first_sequence:index[0]?.sequence??null,last_sequence:index.at(-1)?.sequence??null,total:index.length,fingerprint:trajectory.fingerprint,
      artifact_refs:[...new Set(((cleaned.source_manifest??cleaned.sources??[]) as EpisodeSource[]).map(s=>String(s.ref)).filter(r=>r.startsWith('artifact:')))],
      running:index.filter(r=>r.status==='running').length,unknown:index.filter(r=>r.status==null||r.status==='unknown').length};
    cleaned.result={outcome:input.outcome,end_reason:input.end_reason,completion:cleaned.completion??null,judge:input.outcome_ref,verifications:cleaned.verifications??[]};
    cleaned.skeleton=(cleaned.source_manifest??cleaned.sources??[]).map((s:{ref?:string;role?:string;gaps?:string[];content?:Exclude<EpisodeSource['content'],string|string[]|undefined>})=>({ref:s.ref,role:s.role??s.content?.role??(s.ref?.startsWith('recon:')?'recon':null),kind:s.content?.kind??null,status:s.content?.status??null,
      related_ids:s.content?.note_json?.related_ids??[],gaps:s.gaps??[],provided:!!cleaned.sources?.some((x:{ref?:string})=>x.ref===s.ref)}));
    const fixed={...input,input:cleaned},hash=createHash('sha256').update(JSON.stringify(fixed)).digest('hex');
    return this.transaction(()=>{
      const old=this.db.prepare('SELECT body FROM episodes WHERE run_id=? AND challenge_id=? AND input_hash=?').get(input.run_id,input.challenge_id,hash);if(old)return JSON.parse(String(old.body));
      const prior=this.db.prepare('SELECT episode_id,version FROM episodes WHERE run_id=? AND challenge_id=? ORDER BY version DESC LIMIT 1').get(input.run_id,input.challenge_id);
      const e:Episode={...fixed,episode_id:prior?String(prior.episode_id):randomUUID(),version:prior?Number(prior.version)+1:1,input_hash:hash,content:null,episode_status:'pending',lesson_status:'pending',lesson_ids:[],usage:{availability:'unavailable'},requests:[],created_at:Date.now()};
      this.db.prepare('INSERT INTO episodes VALUES(?,?,?,?,?,?)').run(e.episode_id,e.version,e.run_id,e.challenge_id,hash,JSON.stringify(e));return e;
    });
  }
  saveEpisode(e:Episode) {this.db.prepare('UPDATE episodes SET body=? WHERE episode_id=? AND version=?').run(JSON.stringify(e),e.episode_id,e.version);}
  getEpisode(id:string,version?:number):Episode|undefined {const r=version===undefined?this.db.prepare('SELECT body FROM episodes WHERE episode_id=? ORDER BY version DESC LIMIT 1').get(id):this.db.prepare('SELECT body FROM episodes WHERE episode_id=? AND version=?').get(id,version);return r?JSON.parse(String(r.body)):undefined;}
  completeLessons(e:Episode,contents:LessonContent[]) {
    return this.transaction(()=>{
      const current=this.getEpisode(e.episode_id,e.version);if(current?.lesson_status==='completed')return current;
      if(!current||current.episode_status!=='completed')throw new Error('episode not complete');
      const ids:string[]=[];
      for(const content of contents) {const id=randomUUID();ids.push(id);const body={...this.clean(lessonContent.parse(content)),lesson_id:id,version:1,source_episode_refs:[{id:e.episode_id,version:e.version}],created_at:Date.now()};
        this.db.prepare('INSERT INTO lessons VALUES(?,?,?,?,?)').run(id,1,e.episode_id,e.version,JSON.stringify(body));}
      const next={...e,lesson_status:'completed',lesson_ids:ids};this.saveEpisode(next);return next;
    });
  }
  private revisions(refs:{id:string;version:number}[]) {return refs.flatMap(r=>{const latest=this.getEpisode(r.id);return latest&&latest.version>r.version?[{source:r,latest:{id:r.id,version:latest.version,outcome:latest.outcome},message:'source episode revised'}]:[];});}
  hasRef(ref:string) {const m=/^(episode|lesson):([\w-]+)@(\d+)$/.exec(ref);if(!m)return false;return m[1]==='episode'?this.getEpisode(m[2]!,Number(m[3]))?.episode_status==='completed':!!this.db.prepare('SELECT lesson_id FROM lessons WHERE lesson_id=? AND version=?').get(m[2]!,Number(m[3]));}
  search(input:unknown) {
    const a=z.object({query:z.string().min(1).max(500),tags:list.optional(),kind:z.enum(['lesson','episode']).default('lesson'),limit:z.number().int().min(1).max(8).default(6)}).strict().parse(input);
    const rows=this.db.prepare(`SELECT body FROM ${a.kind==='lesson'?'lessons':'episodes'}`).all().map(r=>JSON.parse(String(r.body))).filter(b=>a.kind==='lesson'||b.episode_status==='completed');
    const words=[...a.query.toLowerCase().split(/\s+/),...(a.tags??[]).map(s=>s.toLowerCase())];
    const results=rows.map(b=>({b,score:words.reduce((n,w)=>n+(w&&JSON.stringify(b).toLowerCase().includes(w)?1:0),0)})).filter(x=>x.score>0).sort((x,y)=>y.score-x.score).slice(0,a.limit).map(({b})=>a.kind==='lesson'?{kind:'lesson',id:b.lesson_id,version:b.version,title:b.title,when:b.when,tags:b.tags,source_episode_refs:b.source_episode_refs,source_revisions:this.revisions(b.source_episode_refs)}:{kind:'episode',id:b.episode_id,version:b.version,summary:b.content.summary,outcome:b.outcome,source_revisions:this.revisions([{id:b.episode_id,version:b.version}])});
    return {results,reference_only:true};
  }
  lessonSummary(id:string,version:number) {
    const row=this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? AND version=?').get(id,version);
    if(!row)throw new Error('experience version not found');
    const b=JSON.parse(String(row.body));
    const fields=['title','when','steps','checks','avoid','limits'] as const;
    const summary:{id:string;version:number;kind:'lesson';source_episode_refs:unknown;source_revisions:unknown[];reference_only:true;truncated_fields:string[]}&Partial<Record<typeof fields[number],string>>={id,version,kind:'lesson',source_episode_refs:b.source_episode_refs,source_revisions:this.revisions(b.source_episode_refs),reference_only:true,truncated_fields:[]};
    for(const key of fields){const raw=typeof b[key]==='string'?b[key]:JSON.stringify(b[key]);summary[key]=raw.slice(0,600);if(raw.length>600)summary.truncated_fields.push(key);}
    return summary;
  }
  read(input:unknown) {
    const a=z.object({kind:z.enum(['lesson','episode']),id:z.string().min(1).max(128),version:z.number().int().positive().optional(),cursor:z.string().regex(/^\d{1,10}$/).optional()}).strict().parse(input);
    if(a.cursor!==undefined&&a.version===undefined)throw new Error('continuation requires returned version');
    let b:any;if(a.kind==='episode') {b=this.getEpisode(a.id,a.version);if(b?.episode_status!=='completed')b=undefined;
      else {const {episode_status,lesson_status,lesson_ids,usage,error,requests,...history}=b;b=history;}
    }
    else {const r=a.version===undefined?this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? ORDER BY version DESC LIMIT 1').get(a.id):this.db.prepare('SELECT body FROM lessons WHERE lesson_id=? AND version=?').get(a.id,a.version);b=r?JSON.parse(String(r.body)):undefined;}
    if(!b)throw new Error('experience version not found');
    const bytes=Buffer.from(JSON.stringify(b)),offset=Number(a.cursor??0);if(offset>bytes.length)throw new Error('invalid experience cursor');const end=Math.min(offset+16000,bytes.length);
    return {kind:a.kind,id:a.id,version:b.version,encoding:'base64',data:bytes.subarray(offset,end).toString('base64'),size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),next_cursor:end<bytes.length?String(end):null,source_revisions:this.revisions(a.kind==='lesson'?b.source_episode_refs:[{id:b.episode_id,version:b.version}]),reference_only:true};
  }
}
