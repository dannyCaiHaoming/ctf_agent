// episode／lesson 內容 schema 與來源描述工具。
import { z } from 'zod';

export const text = z.string().max(4000), list = z.array(text).max(32);
const claim = z.union([text, z.object({ text, source_refs: list }).strict()]);
export const episodeContent = z.object({ summary: text, tech_tags: list,
  steps: z.array(z.object({ stage: z.enum(['recon','solve','engineering']), action: text, observation: text, reason: text, source_refs: list }).strict()).max(80),
  // Old rows stored plain strings; new output binds each claim to provided sources.
  failed_paths: z.array(claim).max(32), unresolved: z.array(claim).max(32), experience_refs: list }).strict();
export const lessonContent = z.object({ title: text, tags: list, when: text, steps: list, checks: list, avoid: list, limits: list }).strict();
export type EpisodeContent = z.infer<typeof episodeContent>;
export type LessonContent = z.infer<typeof lessonContent>;
const sortedNames=(names:Iterable<string>)=>[...new Set(names)].sort();
const bodyNames=(body:unknown):string[]=> {
  if(body&&typeof body==='object')return Object.keys(body);
  if(typeof body!=='string'||!body)return [];
  try{const parsed=JSON.parse(body);if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))return Object.keys(parsed);}catch{/* not JSON: form body */}
  return [...new URLSearchParams(body).keys()];
};
export type EpisodeSource={ref:string;role?:string;gaps?:string[];actor?:string|null;family?:string;sequence?:number|null;cls?:string;incomplete?:boolean;originalComplete?:boolean|null;content?:string|string[]|{kind:string;id?:number;sequence?:number;role?:string;tool?:string|null;status?:string|null;args_json?:{url?:unknown;method?:unknown;body?:unknown;body_base64?:unknown;body_path?:unknown;argv?:unknown;path?:unknown}|string|null;result_json?:{status?:unknown}|string|null;note_json?:{related_ids?:number[]}|null;args_meta?:{complete?:unknown}|null;result_meta?:{complete?:unknown}|null}};
/** Family key from saved, sanitized arguments only: tool plus target shape, never parameter values or task semantics. */
export function familyKey(row:{tool?:string|null;kind?:string;args_json?:Exclude<EpisodeSource['content'],string|string[]|undefined>['args_json']}|null|undefined):string {
  const tool=typeof row?.tool==='string'&&row.tool?row.tool:String(row?.kind??'other'),args=row?.args_json&&typeof row.args_json==='object'?row.args_json:{};
  if(tool==='http.request'&&typeof args.url==='string') {
    let path=args.url,query:string[]=[];
    try{const u=new URL(args.url);path=u.pathname;query=[...u.searchParams.keys()];}catch{path=args.url.split(/[?#]/)[0]!;}
    const body=args.body_base64!==undefined?['<base64>']:args.body_path!==undefined?['<file>']:bodyNames(args.body);
    return `${tool}:${String(args.method??'GET').toUpperCase()} ${path}?q=${sortedNames(query).join(',')}&b=${sortedNames(body).join(',')}`;
  }
  if(tool==='job.run'&&Array.isArray(args.argv)&&typeof args.argv[0]==='string')return `${tool}:${args.argv[0].split('/').at(-1)}`;
  if((tool.startsWith('workspace.')||tool.startsWith('artifact.'))&&typeof args.path==='string')return `${tool}:${args.path}`;
  return tool;
}

/** Mechanical source descriptor: family from saved sanitized arguments, outcome class from status/HTTP code, incompleteness from gaps and meta. */
export function describeSource(s:EpisodeSource,index:number) {
  const c=s.content&&typeof s.content==='object'&&!Array.isArray(s.content)?s.content:null,recon=!!c&&['tool','decision','handoff'].includes(c.kind);
  const ref=String(s.ref),http=c?.result_json&&typeof c.result_json==='object'&&typeof c.result_json.status==='number'?c.result_json.status:'-';
  return {
    actor:s.role?null:recon?String(c.role??'recon'):null,
    family:s.role?`execution:${s.role}`:ref.startsWith('artifact:')?'artifact':ref.startsWith('execution:')?'execution':recon?(c.kind==='tool'?familyKey(c):c.kind):'other',
    sequence:s.role||/^(?:artifact|execution):/.test(ref)?null:typeof c?.sequence==='number'?c.sequence:index+1,
    cls:recon&&c.kind==='tool'?`${c.status??'unknown'}/${http}`:(s.gaps??[]).length?'gap':'ok',
    incomplete:(s.gaps??[]).length>0||s.content===undefined||c?.result_meta?.complete===false||c?.args_meta?.complete===false||c?.status==='running',
  };
}
