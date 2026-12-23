/**
 * context 組裝的入口：持有投影狀態，讓同一 session 的 context.prepare 依序執行。
 * ControlService 只經由本類別使用投影。
 */
import type { InvestigationContextHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import type { Binding } from '../types.js';
import { prepareContext } from './investigation.js';
import { ContextState } from './state.js';

export class ContextProjector {
  readonly state: ContextState;
  constructor(private readonly host: InvestigationContextHost) { this.state = new ContextState(host); }
  contextDeliveries(sessionID:string,input:unknown):{details:Record<string,unknown>[];keys:string[]} { return this.state.contextDeliveries(sessionID,input); }
  prepareContextSerialized(binding:Binding,body:Record<string,unknown>,signal?:AbortSignal):Promise<unknown> {
    if(signal?.aborted)return Promise.reject(new ControlDenied('rpc abandoned'));
    const previous=this.state.sessionContextQueue.get(binding.sessionID)??Promise.resolve();
    const run=previous.catch(()=>undefined).then(()=>this.prepareContext(binding,body,signal));
    let tail!:Promise<void>;
    const cleanup=()=>{ if(this.state.sessionContextQueue.get(binding.sessionID)===tail)this.state.sessionContextQueue.delete(binding.sessionID); };
    tail=run.then(cleanup,cleanup);
    this.state.sessionContextQueue.set(binding.sessionID,tail);
    return run;
  }
  prepareContext(binding:Binding,body:Record<string,unknown>,signal?:AbortSignal) { return prepareContext(this.host,this.state,binding,body,signal); }
}
