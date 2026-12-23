/**
 * context 投影專屬的可變狀態（delta base、待確認送達文字、per-session 佇列）與送達登記。
 * 集中在一處，讓 facade 不必持有只有投影會用到的欄位；run 狀態與轉移仍在 ControlService。
 */
import type { CandidatePackages } from '../../candidate-package-tools.js';
import type { ExperienceStore } from '../../experience-store.js';
import type { WorkbookBase } from '../../workbook.js';
import type { ControlHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { deliveryKey, remember } from '../projections.js';
import type { Binding, StaticAnalystBase } from '../types.js';

export class ContextState {
  constructor(private readonly host: Pick<ControlHost, 'record' | 'skills'>) {}
  /** Per session: projection versions it may still have visible (delta bases) and prepared texts it may report as delivered. */
  readonly contextBases=new Map<string,Map<string,{entries:Map<number,string>;state:Record<string,string>;publications:Map<string,string>;experience:string;workbook:WorkbookBase|null;summary:string;webHash?:string;dispatchRefsHash?:string}>>();
  readonly contextPrepared=new Map<string,Map<string,Record<string,unknown>>>();
  readonly projectionFailures=new Set<string>();
  readonly lessonCache=new Map<string,{key:string;lessons:Array<ReturnType<ExperienceStore['lessonSummary']>>}>();
  /**
   * Coordinator projection: only the restricted workbook view of active challenges (no index, steps, state or experience).
   * Any change sends the whole view; text is cleaned again at presentation so later-added secrets are covered.
   */
  readonly coordinatorBases=new Map<string,Map<string,{base:WorkbookBase;intakeHash?:string;webHash?:string;criticHistoryHash?:string;hostFactsHash?:string}>>();
  /** V14, per session: versions a static-analyst may still have visible, as delta bases. */
  readonly staticAnalystBases=new Map<string,Map<string,StaticAnalystBase>>();
  readonly presentedSessions = new Set<string>();
  /** Per session queue for context.prepare so concurrent tool.execute.after projections on one session never race and double-assemble skill_references. */
  readonly sessionContextQueue = new Map<string, Promise<unknown>>();
  /** V4 §2.2: host auto-prepare per verifier execution ref; a failed attempt is evicted, never cached. */
  readonly executionPreparations = new Map<string, Promise<Awaited<ReturnType<CandidatePackages['prepare']>>>>();
  /** Shared tail of every context projection: compaction consumes the hook context at once (audit); other placements are held for the next admitted request. */
  deliverContext(binding:Binding,body:Record<string,unknown>,version:string,detail:Record<string,unknown>,skillRefsResult?:{updates:Array<{name:string;files:string[];seq:number}>}):void {
    if(body.placement==='compacting'){this.host.record(binding.sessionID,'context.presented',true,undefined,{...detail,delivery:'compaction_context'});return;}
    const key=deliveryKey({version,placement:body.placement,messageID:body.messageID,callID:body.callID});
    remember(this.contextPrepared,binding.sessionID,key,detail,64);
    if(skillRefsResult)this.host.skills.recordPendingSkillRefs(binding.sessionID,key,skillRefsResult.updates);
  }
  /** Only texts this host prepared for this session can be reported as presented; unknown claims deny the request. */
  contextDeliveries(sessionID:string,input:unknown):{details:Record<string,unknown>[];keys:string[]} {
    if(input===undefined)return {details:[],keys:[]};
    if(!Array.isArray(input)||input.length>64)throw new ControlDenied('context delivery');
    const details:Record<string,unknown>[]=[];
    const keys:string[]=[];
    for(const d of input) {
      const key=d&&typeof d==='object'?deliveryKey(d):undefined;
      const detail=key!==undefined?this.contextPrepared.get(sessionID)?.get(key):undefined;
      if(!detail||key===undefined)throw new ControlDenied('context delivery');
      details.push(detail);
      keys.push(key);
    }
    return {details,keys};
  }
}
