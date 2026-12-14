// D interface two: immutable candidate and solution package. One existing ArtifactPublisher commit fixes the whole package.
import {mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {ArtifactPublisher,snapshotFile,type ArtifactSource,type Publication} from './artifact-tools.js';
import type {PreparedChallenge} from './run-prep.js';
import {WorkspaceRefused} from './workspace-tools.js';
const deny=():never=>{throw new WorkspaceRefused('candidate package');};
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const text=z.string().min(1).max(8192).refine(s=>!s.includes('\0'));
const entry={path:text,purpose:z.enum(['script','input','evidence'])};
// V4 §2.1: start/end are both given (exact half-open range) or both omitted (host trims ASCII whitespace); one side alone is refused.
const offset=z.number().int().safe().nonnegative();
const input=z.object({candidate:z.object({ref:text,start:offset.optional(),end:offset.optional()}).strict().refine(c=>(c.start===undefined)===(c.end===undefined)),files:z.array(z.discriminatedUnion('kind',[
 z.object({kind:z.literal('artifact'),ref:text,...entry}).strict(),z.object({kind:z.literal('material'),name:text,...entry}).strict()
])).max(32).default([]),argv:z.array(text).max(32).default([]),extraction:text,premises:z.array(text).max(32).default([])}).strict();
/** Strict ASCII whitespace: space, tab, LF, CR only. Never NUL, other control bytes or non-ASCII spaces (e.g. UTF-8 U+00A0). */
export const isAsciiWhitespace=(byte:number)=>byte===0x20||byte===0x09||byte===0x0a||byte===0x0d;
/** Half-open [lo, hi) of `bytes` without leading/trailing isAsciiWhitespace; lo === hi when nothing remains. */
export function asciiTrimRange(bytes:Uint8Array):[number,number]{
 let lo=0,hi=bytes.length;
 while(lo<hi&&isAsciiWhitespace(bytes[lo]!))lo++;
 while(hi>lo&&isAsciiWhitespace(bytes[hi-1]!))hi--;
 return [lo,hi];
}
export function trimAsciiWhitespace(bytes:Buffer):Buffer{const [lo,hi]=asciiTrimRange(bytes);return bytes.subarray(lo,hi);}
/** Candidates with an interior line break longer than this get a non-blocking whole-report warning. */
export const CANDIDATE_NEWLINE_WARN_BYTES=64;
const readInput=z.object({version:text,component:z.enum(['manifest','candidate','file']),path:text.optional(),cursor:z.string().regex(/^\d{1,15}$/).optional()}).strict();
interface Context {source:ArtifactSource;dir:string;challenge:PreparedChallenge}
type FixedPublication=Publication;
type FileEntry={path:string;purpose:'script'|'input'|'evidence'}&({kind:'artifact';publication:FixedPublication}|{kind:'material';name:string;sha256:string;size:number;data:string;encoding:'base64'});
export type PackageManifest=Manifest;
interface Manifest {schema:1;run:string;challenge:string;engineer:{sessionID:string;execution:string|null};candidate:{publication:FixedPublication;start:number;end:number;size:number;sha256:string;data:string;encoding:'base64'};files:FileEntry[];argv:string[];argvStatus:'proposed';extraction:string;premises:string[]}
function relative(path:string){
 if(path.length>512||path.includes('\\')||path.includes(':')||path.split('/').some(s=>!s||s==='.'||s==='..'||/[\x00-\x1f\x7f]/.test(s)))deny();
 return path.normalize('NFC').toLowerCase();
}
export interface CandidateBoundaryFacts {
  candidateSize: number;
  sourceRef: string;
  sourceRange: [number, number];
  sourceSize: number;
  sourceKind: ArtifactSource['kind'];
  fullSourceRange: boolean;
  leadingOrTrailingWhitespace: boolean;
  looksStructuredWrapper: boolean;
  /** Present (true) only when the trimmed candidate contains LF or CR. */
  containsNewline?: true;
}
/** Non-secret structural checks on exact candidate bytes (never exposes candidate content). */
export function candidateBoundaryFacts(bytes: Buffer, source: { ref: string; start: number; end: number; size: number; kind: ArtifactSource['kind'] }): CandidateBoundaryFacts {
  const leadingOrTrailingWhitespace = bytes.length > 0 && (isAsciiWhitespace(bytes[0]!) || isAsciiWhitespace(bytes[bytes.length - 1]!));
  const [lo, end] = asciiTrimRange(bytes), hi = end - 1;
  const first = lo <= hi ? bytes[lo] : -1, last = lo <= hi ? bytes[hi] : -1;
  const looksStructuredWrapper = hi - lo >= 1 && (
    (first === 0x7b && last === 0x7d) || // { ... }
    (first === 0x5b && last === 0x5d) || // [ ... ]
    (first === 0x3c && last === 0x3e)    // < ... >
  );
  const inner = bytes.subarray(lo, end);
  const containsNewline = inner.includes(0x0a) || inner.includes(0x0d);
  return {
    candidateSize: bytes.length,
    sourceRef: source.ref,
    sourceRange: [source.start, source.end],
    sourceSize: source.size,
    sourceKind: source.kind,
    fullSourceRange: source.start === 0 && source.end === source.size,
    leadingOrTrailingWhitespace,
    looksStructuredWrapper,
    ...(containsNewline ? { containsNewline: true as const } : {}),
  };
}
export function candidateBoundaryWarnings(facts: CandidateBoundaryFacts): string[] {
  const warnings: string[] = [];
  if (facts.looksStructuredWrapper) warnings.push(`candidate bytes (${facts.candidateSize}B, range [${facts.sourceRange[0]},${facts.sourceRange[1]}) of ${facts.sourceSize}B ${facts.sourceKind} ref ${facts.sourceRef}) look like a structured wrapper (JSON/HTML/XML) — verify start/end selects only exact submission bytes`);
  if (facts.leadingOrTrailingWhitespace) warnings.push(`candidate bytes (${facts.candidateSize}B) have leading or trailing whitespace/newline — verify start/end excludes surrounding whitespace`);
  if (facts.containsNewline && facts.candidateSize > CANDIDATE_NEWLINE_WARN_BYTES) warnings.push(`candidate bytes (${facts.candidateSize}B) span multiple lines — verify this is the exact submission, not a whole report`);
  return warnings;
}
export class CandidatePackages {
 constructor(private readonly artifacts:ArtifactPublisher){}
 private async publication(run:string,challenge:string,ref:unknown){
  const fixed=await this.artifacts.bytes(run,challenge,ref);if(fixed.source.kind==='package')deny();
  return {bytes:fixed.bytes,record:{...fixed.record,source:fixed.source}};
 }
 async publish(ctx:Context,args:Record<string,unknown>,active:()=>void){
  const parsed=input.safeParse(args);if(!parsed.success)deny();const a=parsed.data!;
  const paths=a.files.map(f=>relative(f.path));for(let i=0;i<paths.length;i++)for(let j=0;j<i;j++)if(paths[i]===paths[j]||paths[i]!.startsWith(paths[j]+'/')||paths[j]!.startsWith(paths[i]+'/'))deny();
  const run=ctx.source.run,challenge=ctx.source.challenge;
  const fixed=await this.publication(run,challenge,a.candidate.ref);active();
  // Both omitted: the host trims only isAsciiWhitespace from the published bytes; an empty remainder is refused.
  const [start,end]=a.candidate.start===undefined?asciiTrimRange(fixed.bytes):[a.candidate.start,a.candidate.end!];
  if(end<=start||end>fixed.bytes.length)deny();const bytes=Buffer.from(fixed.bytes.subarray(start,end));
  const files:FileEntry[]=[];
  for(const f of a.files){
   if(f.kind==='artifact'){const p=await this.publication(run,challenge,f.ref);files.push({kind:f.kind,path:f.path,purpose:f.purpose,publication:p.record});}
   else{
    const material=ctx.challenge.materials.find(m=>m.name===f.name);if(!material)deny();
    const data=await snapshotFile(ctx.challenge.materialsDir,[material!.name]);if(data.length!==material!.bytes||hash(data)!==material!.sha256)deny();
    files.push({kind:'material',name:material!.name,path:f.path,purpose:f.purpose,size:data.length,sha256:hash(data),encoding:'base64',data:data.toString('base64')});
   }active();
  }
  const manifest:Manifest={schema:1,run,challenge,engineer:{sessionID:ctx.source.sessionID,execution:ctx.source.execution},candidate:{publication:fixed.record,start,end,size:bytes.length,sha256:hash(bytes),encoding:'base64',data:bytes.toString('base64')},files,argv:a.argv,argvStatus:'proposed',extraction:a.extraction,premises:a.premises};
  const serialized=Buffer.from(JSON.stringify(manifest));if(serialized.length>1048576)deny();active();
  const p=await this.artifacts.publish(ctx.dir,ctx.source,serialized,true,{},active);
  const facts=candidateBoundaryFacts(bytes,{ref:fixed.record.ref,start,end,size:fixed.bytes.length,kind:fixed.record.source.kind});
  const warnings=candidateBoundaryWarnings(facts);
  return {version:p.ref,manifestSha256:p.sha256,manifestSize:p.size,snapshotFixed:true,candidateSize:bytes.length,candidateSha256:hash(bytes),...(warnings.length?{warnings}:{})};
 }
 async prepare(run:string,challenge:string,version:string,work:string,active:()=>void){
  const all=async(component:string,path?:string)=>{
   let cursor:string|undefined;const chunks:Buffer[]=[];
   do{const p=await this.read(run,challenge,{version,component,...(path?{path}:{}),...(cursor?{cursor}:{})});chunks.push(Buffer.from(p.data,'base64'));cursor=p.nextCursor??undefined;active();}while(cursor);
   return Buffer.concat(chunks);
  };
  const manifest=await all('manifest');const m=JSON.parse(manifest.toString()) as Manifest;
  const id=randomUUID(),directory='verify-'+id+'/inputs',staging=join(work,'.prepare-'+id),final=join(work,'verify-'+id);
  const files:{path:string;sha256:string;size:number}[]=[];
  try{
   await mkdir(join(staging,'inputs'),{recursive:true});
   await writeFile(join(staging,'manifest.json'),manifest,{flag:'wx'});
   const candidate=await all('candidate');await writeFile(join(staging,'candidate.bin'),candidate,{flag:'wx'});
   for(const f of m.files){relative(f.path);const bytes=await all('file',f.path);active();const dest=join(staging,'inputs',f.path);await mkdir(join(dest,'..'),{recursive:true});await writeFile(dest,bytes,{flag:'wx'});files.push({path:f.path,sha256:hash(bytes),size:bytes.length});}
   active();await rename(staging,final);active();
   const manifestPath='verify-'+id+'/manifest.json',candidatePath='verify-'+id+'/candidate.bin';
   const p={ready:true,preparation:id,directory,workspaceDirectory:'work/'+directory,manifestPath,workspaceManifestPath:'work/'+manifestPath,candidatePath,workspaceCandidatePath:'work/'+candidatePath,manifestSha256:hash(manifest),metadata:[{path:manifestPath,sha256:hash(manifest),size:manifest.length},{path:candidatePath,sha256:hash(candidate),size:candidate.length}],files};
   await this.checkPrepared(work,p);active();return p;
  }catch(error){await rm(staging,{recursive:true,force:true});await rm(final,{recursive:true,force:true});throw error;}
 }
 async checkPrepared(work:string,p:{directory:string;metadata:{path:string;sha256:string;size:number}[];files:{path:string;sha256:string;size:number}[]}){
  for(const f of [...p.metadata,...p.files.map(f=>({...f,path:p.directory+'/'+f.path}))]){const bytes=await snapshotFile(work,f.path.split('/'));if(bytes.length!==f.size||hash(bytes)!==f.sha256)deny();}
 }
 /** Whole manifest of one explicit version, read through the same identity/range rechecks as package.read. */
 async manifest(run:string,challenge:string,version:string,active:()=>void):Promise<PackageManifest>{
  const chunks:Buffer[]=[];let cursor:string|undefined;
  do{const p=await this.read(run,challenge,{version,component:'manifest',...(cursor?{cursor}:{})});chunks.push(Buffer.from(p.data,'base64'));cursor=p.nextCursor??undefined;active();}while(cursor);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as PackageManifest;
 }
 async candidateBytes(run:string,challenge:string,version:string,active:()=>void){
  const chunks:Buffer[]=[];let cursor:string|undefined;
  do{const p=await this.read(run,challenge,{version,component:'candidate',...(cursor?{cursor}:{})});chunks.push(Buffer.from(p.data,'base64'));cursor=p.nextCursor??undefined;active();}while(cursor);
  return Buffer.concat(chunks);
 }
 async candidateBoundary(run:string,challenge:string,version:string,active:()=>void):Promise<CandidateBoundaryFacts>{
  const fixed=await this.artifacts.bytes(run,challenge,version);if(fixed.source.kind!=='package')deny();
  const m=JSON.parse(fixed.bytes.toString('utf8')) as Manifest;
  if(m.schema!==1||m.run!==run||m.challenge!==challenge||m.engineer.sessionID!==fixed.source.sessionID||m.engineer.execution!==fixed.source.execution)deny();
  const original=await this.publication(run,challenge,m.candidate.publication.ref);active();
  const bytes=Buffer.from(m.candidate.data,'base64');
  if(!Number.isSafeInteger(m.candidate.start)||!Number.isSafeInteger(m.candidate.end)||m.candidate.start<0||m.candidate.end<=m.candidate.start||m.candidate.end>original.bytes.length||original.record.size!==m.candidate.publication.size||original.record.sha256!==m.candidate.publication.sha256||!bytes.equals(original.bytes.subarray(m.candidate.start,m.candidate.end))||bytes.length!==m.candidate.size||hash(bytes)!==m.candidate.sha256)deny();
  return candidateBoundaryFacts(bytes,{ref:m.candidate.publication.ref,start:m.candidate.start,end:m.candidate.end,size:m.candidate.publication.size,kind:m.candidate.publication.source.kind});
 }
 async read(run:string,challenge:string,args:Record<string,unknown>){
  const parsed=readInput.safeParse(args);if(!parsed.success)deny();const a=parsed.data!;
  if((a.component==='file')!==!!a.path)deny();
  const fixed=await this.artifacts.bytes(run,challenge,a.version);if(fixed.source.kind!=='package')deny();
  const m=JSON.parse(fixed.bytes.toString('utf8')) as Manifest;
  if(m.schema!==1||m.run!==run||m.challenge!==challenge||m.engineer.sessionID!==fixed.source.sessionID||m.engineer.execution!==fixed.source.execution)deny();
  const original=await this.publication(run,challenge,m.candidate.publication.ref);
  const candidate=Buffer.from(m.candidate.data,'base64');
  if(!Number.isSafeInteger(m.candidate.start)||!Number.isSafeInteger(m.candidate.end)||m.candidate.start<0||m.candidate.end<=m.candidate.start||m.candidate.end>original.bytes.length||original.record.size!==m.candidate.publication.size||original.record.sha256!==m.candidate.publication.sha256||!candidate.equals(original.bytes.subarray(m.candidate.start,m.candidate.end))||candidate.length!==m.candidate.size||hash(candidate)!==m.candidate.sha256)deny();
  let selected:Buffer|undefined=a.component==='manifest'?fixed.bytes:a.component==='candidate'?candidate:undefined;
  for(const f of a.component==='candidate'?[]:m.files){
   let bytes:Buffer;
   if(f.kind==='artifact'){const p=await this.publication(run,challenge,f.publication.ref);if(p.record.sha256!==f.publication.sha256||p.record.size!==f.publication.size)deny();bytes=p.bytes;}
   else{bytes=Buffer.from(f.data,'base64');if(bytes.length!==f.size||hash(bytes)!==f.sha256)deny();}
   if(a.component==='file'&&a.path===f.path)selected=bytes;
  }
  if(!selected)deny();const bytes=selected!;const offset=Number(a.cursor??'0');if(!Number.isSafeInteger(offset)||offset>bytes.length)deny();const end=Math.min(offset+32768,bytes.length);
  return {version:a.version,manifestSha256:fixed.record.sha256,component:a.component,...(a.path?{path:a.path}:{}),size:bytes.length,sha256:hash(bytes),encoding:'base64',data:bytes.subarray(offset,end).toString('base64'),offset,nextCursor:end<bytes.length?String(end):null,done:end===bytes.length,snapshotFixed:true};
 }
}
