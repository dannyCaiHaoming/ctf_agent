/** 知識候選：擁有 installed Skill 清單、offline／Web 候選快取與 HTTP 觀察到的原因碼；options 保留參考、延後讀取。 */
import { effectiveContext, offlineKnowledgeGuidanceEnabled, webKnowledgeGuidanceEnabled } from '../../../cli/src/composition/releaseProfile.js';
import { loadInstalledSkills, type InstalledSkill } from '../method-index.js';
import { detectOfflineKnowledgeCandidates, presentOfflineKnowledgeBlock, type OfflineKnowledgeBlock } from '../offline-knowledge-guidance.js';
import type { PreparedChallenge } from '../run-prep.js';
import { buildWebKnowledgeBlock, detectWebHttpHeaderReasons, detectWebMaterialSignals, webCandidateFiles, WEB_CONNECTION_RESET_THRESHOLD, type WebKnowledgeBlock, type WebReasonCode } from '../web-knowledge-guidance.js';
import type { Binding, ControlOptions } from './types.js';

export class KnowledgeCandidates {
  constructor(private readonly options: ControlOptions) {}
  private knowledgeFunnelRecorded = false;
  /** V18 WP-P3：固定知識漏斗每個 run 只寫一次；第一次呼叫取得寫入權。 */
  claimKnowledgeFunnel(): boolean {
    if (this.knowledgeFunnelRecorded) return false;
    this.knowledgeFunnelRecorded = true;
    return true;
  }
  private installedSkillsPromise?: Promise<InstalledSkill[]>;
  getInstalledSkills(): Promise<InstalledSkill[]> {
    if (!this.installedSkillsPromise) {
      this.installedSkillsPromise = loadInstalledSkills(this.options.skillRoot).catch(error => {
        this.installedSkillsPromise = undefined;
        throw error;
      });
    }
    return this.installedSkillsPromise;
  }
  /** V3 §2.2: per-challenge offline candidates (materials are pinned read-only, so the detection is cached per run); a failed read yields none. */
  private readonly offlineCandidateCache=new Map<string,Promise<OfflineKnowledgeBlock|undefined>>();
  offlineGuidanceOn():boolean{return effectiveContext(this.options.context).methodIndex&&offlineKnowledgeGuidanceEnabled(this.options.context);}
  async offlineCandidates(challenge:PreparedChallenge,clean:(text:string)=>string):Promise<OfflineKnowledgeBlock|undefined> {
    if(!this.offlineGuidanceOn())return undefined;
    let pending=this.offlineCandidateCache.get(challenge.id);
    if(!pending){
      pending=this.getInstalledSkills().then(installed=>detectOfflineKnowledgeCandidates(challenge,installed));
      this.offlineCandidateCache.set(challenge.id,pending);
      pending.catch(()=>{if(this.offlineCandidateCache.get(challenge.id)===pending)this.offlineCandidateCache.delete(challenge.id);});
    }
    return presentOfflineKnowledgeBlock(await pending.catch(()=>undefined),clean);
  }
  /** Coordinator intake: non-empty candidates per challenge id. */
  async offlineCandidateMap(binding:Binding,clean:(text:string)=>string):Promise<Map<string,OfflineKnowledgeBlock>|undefined> {
    if(binding.role!=='coordinator'||!this.offlineGuidanceOn())return undefined;
    const out=new Map<string,OfflineKnowledgeBlock>();
    for(const c of this.options.challenges??[]){const block=await this.offlineCandidates(c,clean);if(block)out.set(c.id,block);}
    return out.size?out:undefined;
  }
  /**
   * V5 §2.1: per-challenge closed material reasons (pinned read-only materials, cached per run; a failed probe is evicted and yields none) and
   * dynamic closed reasons from managed HTTP final response headers and transport resets. Only reason codes are kept, never header text.
   */
  private readonly webMaterialSignalCache=new Map<string,Promise<WebReasonCode[]>>();
  private readonly webHttpSignals=new Map<string,{reasons:Set<WebReasonCode>;connectionResets:number}>();
  webGuidanceOn():boolean{return effectiveContext(this.options.context).methodIndex&&webKnowledgeGuidanceEnabled(this.options.context);}
  private webHttpState(challengeId:string){let state=this.webHttpSignals.get(challengeId);if(!state){state={reasons:new Set(),connectionResets:0};this.webHttpSignals.set(challengeId,state);}return state;}
  /** Observation only: never throws into the HTTP tool path. */
  observeWebHttpHeaders(challengeId:string,headers:unknown):void {
    try {
      if(!this.webGuidanceOn())return;
      const reasons=detectWebHttpHeaderReasons(headers);
      if(!reasons.length)return;
      const state=this.webHttpState(challengeId);
      for(const r of reasons)state.reasons.add(r);
    } catch { /* observation only */ }
  }
  /** A managed HTTP `connection reset` refusal (never an abort, timeout, cancellation or cleanup error); two or more raise http_connection_reset. */
  noteWebConnectionReset(challengeId:string):void {
    if(!this.webGuidanceOn())return;
    const state=this.webHttpState(challengeId);
    state.connectionResets++;
    if(state.connectionResets>=WEB_CONNECTION_RESET_THRESHOLD)state.reasons.add('http_connection_reset');
  }
  private webMaterialSignals(challenge:PreparedChallenge):Promise<WebReasonCode[]> {
    let pending=this.webMaterialSignalCache.get(challenge.id);
    if(!pending){
      pending=detectWebMaterialSignals(challenge);
      this.webMaterialSignalCache.set(challenge.id,pending);
      pending.catch(()=>{if(this.webMaterialSignalCache.get(challenge.id)===pending)this.webMaterialSignalCache.delete(challenge.id);});
    }
    return pending.catch(()=>[] as WebReasonCode[]);
  }
  /** Advisory Web candidates of one online challenge (`target !== null`), only when non-empty; a failed installed-skill read yields none. */
  async webCandidates(challenge:PreparedChallenge):Promise<WebKnowledgeBlock|undefined> {
    if(!this.webGuidanceOn()||challenge.target===null)return undefined;
    const installed=await this.getInstalledSkills().catch(()=>undefined);
    if(!installed)return undefined;
    const material=await this.webMaterialSignals(challenge);
    const http=this.webHttpSignals.get(challenge.id)?.reasons??new Set<WebReasonCode>();
    return buildWebKnowledgeBlock([...material,...http],installed);
  }
  /** Non-empty Web candidates per challenge id (run order), or undefined. */
  async webCandidateMap(ids?:ReadonlySet<string>):Promise<Map<string,WebKnowledgeBlock>|undefined> {
    if(!this.webGuidanceOn())return undefined;
    const out=new Map<string,WebKnowledgeBlock>();
    for(const c of this.options.challenges??[]){if(ids&&!ids.has(c.id))continue;const block=await this.webCandidates(c);if(block)out.set(c.id,block);}
    return out.size?out:undefined;
  }
  /** V5 §2.1.2: undelivered candidate reference files for a domain-solver assign (at most 8), only with skill references and Web guidance on. */
  async recommendedSkillRefs(challengeId:string,delivered:ReadonlySet<string>):Promise<{recommended_skill_refs?:string[]}> {
    const challenge=this.options.challenges?.find(c=>c.id===challengeId);
    if(!challenge||!effectiveContext(this.options.context).skillReferences||!this.webGuidanceOn())return {};
    const refs=webCandidateFiles(await this.webCandidates(challenge).catch(()=>undefined)).filter(f=>!delivered.has(f)).slice(0,8);
    return refs.length?{recommended_skill_refs:refs}:{};
  }
  /** Installed reference files whose `skill/ref.md` key is not yet presented for the challenge; a failed installed-skill read folds into no hint. */
  async undeliveredSkillRefs(deliveredFiles:ReadonlySet<string>):Promise<{undelivered_skill_refs?:string[]}> {
    const installed=await this.getInstalledSkills().catch(()=>[] as InstalledSkill[]);
    const refs=installed.flatMap(s=>s.references.filter(r=>!deliveredFiles.has(`${s.name}/${r}.md`)).map(r=>s.referenceNotes[r]?`${r} — ${s.referenceNotes[r]}`:r));
    return refs.length?{undelivered_skill_refs:refs}:{};
  }
}
