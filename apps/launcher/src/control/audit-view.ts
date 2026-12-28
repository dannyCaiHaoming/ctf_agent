/** 控制層的稽核唯讀查詢：只讀 ControlService 的同一個 audit 陣列，不持有可變狀態。 */
import { activeEntries } from '../workbook.js';
import { criticReviewApplies, criticReviewOf, isPostCriticPending, type CriticReview } from '../progress-ledger.js';
import { auditDetail } from './projections.js';
import type { AuditRecord, Binding, ControlOptions, Execution } from './types.js';

export class AuditView {
  constructor(private readonly audit: readonly AuditRecord[], private readonly options: Pick<ControlOptions, 'challenges'>) {}
  /** V14.1: audit seq of the dispatch that created this execution; 0 when no such record exists, so every note of its session counts. */
  executionStartSeq(ref: string): number {
    return this.audit.find(a => a.op === 'task.execution' && (a.detail as { ref?: unknown } | undefined)?.ref === ref)?.seq ?? 0;
  }
  /** V14.1: whether the Critic session of this execution wrote an admitted note after the execution was dispatched. */
  criticExecutionWroteNote(e: Execution, startSeq: number): boolean {
    return e.childID !== undefined && this.audit.some(a => a.seq > startSeq && a.allow === true && a.op === 'progress.note' && a.role === 'recovery-critic' && a.sessionID === e.childID);
  }
  /**
   * V14.1: whether the most recently dispatched recovery-critic execution of this run that has ended wrote no note. Dispatch order, not completion
   * order, decides which one is the latest; a note of a Critic dispatched after it, even one still running, already answers the reminder.
   */
  latestCriticZeroNote(run: string, executions: ReadonlyMap<string, Execution>): boolean {
    const critics: Array<{ e: Execution; seq: number }> = [];
    for (const a of this.audit) {
      if (a.op !== 'task.execution') continue;
      const d = a.detail as { role?: unknown; ref?: unknown } | undefined;
      const e = d?.role === 'recovery-critic' && typeof d.ref === 'string' ? executions.get(d.ref) : undefined;
      if (e?.run === run) critics.push({ e, seq: a.seq });
    }
    const latest = critics.filter(c => c.e.state === 'completed' || c.e.state === 'failed' || c.e.state === 'cancelled').at(-1);
    return latest !== undefined && !critics.some(c => c.seq >= latest.seq && this.criticExecutionWroteNote(c.e, c.seq));
  }
  /** r35: mirror progress-ledger.ts closuresSinceReview (non-time_reserve closures since latest applicable Critic note or proposed candidate). */
  closuresSinceReview(challenge: string): number {
    let closures = 0;
    for (const a of this.audit) {
      if (!a.allow) continue;
      const d = auditDetail(a);
      if (a.op === 'progress.note' && a.role === 'recovery-critic') {
        const noteCh = typeof d?.challenge === 'string' && d.challenge.trim() ? d.challenge.trim() : undefined;
        if (noteCh === undefined || noteCh === challenge) closures = 0;
      } else if (a.op === 'workbook.entry' && d?.challenge === challenge && d.slot === 'candidate' && (d.status === undefined || d.status === 'proposed')) {
        closures = 0;
      } else if (a.op === 'solver.closure' && d?.challengeId === challenge && d.trigger !== 'time_reserve') {
        closures++;
      }
    }
    return closures;
  }
  /** Audit `seq` of the latest admitted Coordinator `progress.note(route="redirect")` that applies to the challenge, or null. */
  latestRedirectSeq(challenge:string):number|null {
    let last:number|null=null;
    for(const a of this.audit) {
      if(!a.allow||a.op!=='progress.note'||a.role!=='coordinator')continue;
      const d=auditDetail(a);
      if(d&&d.route==='redirect'&&this.challengeNoteAttributed(d,challenge)&&(last===null||a.seq>last))last=a.seq;
    }
    return last;
  }
  /**
   * r36: `skill/ref.md` keys of admitted `context.presented` records. `peerRole`: other sessions of the same challenge and role after the
   * latest applicable redirect (the dedup set for unnamed peer relays). `own`: this session at any time (a post-compaction re-send is never deduped).
   */
  presentedSkillFiles(binding:Binding,lastRedirectSeq:number|null):{peerRole:Set<string>;own:Set<string>} {
    const peerRole=new Set<string>(),own=new Set<string>();
    for(const a of this.audit) {
      if(!a.allow||a.op!=='context.presented')continue;
      const d=auditDetail(a);
      const sr=d?.skill_references as Record<string,unknown>|undefined;
      if(!sr||!Array.isArray(sr.files))continue;
      const keys=sr.files.filter((f):f is string=>typeof f==='string');
      if(a.sessionID===binding.sessionID){for(const f of keys)own.add(f);continue;}
      if(a.role!==binding.role||(d!.challenge??a.challengeId)!==binding.challengeId)continue;
      if(lastRedirectSeq!==null&&a.seq<=lastRedirectSeq)continue;
      for(const f of keys)peerRole.add(f);
    }
    return {peerRole,own};
  }
  /**
   * Strict challenge attribution of a progress note (M2, r24, r32): a named note belongs to that challenge only; an unnamed note belongs to the
   * only challenge of a single-challenge run and stays unattributed in a multi-challenge run; null never matches.
   * One rule for whether a Coordinator `redirect` note applies to a challenge (M2 and r24).
   */
  private challengeNoteAttributed(detail:Record<string,unknown>,challenge:string):boolean {
    if(detail.challenge===undefined)return (this.options.challenges?.length??0)<=1;
    return typeof detail.challenge==='string'&&detail.challenge===challenge;
  }
  /** V12-3: successful `callback.create` calls per challenge, from the host-bound challenge of each audit record only. */
  callbackUsage(): { registeredByChallenge: Record<string, number>; totalRegistered: number } {
    const counts = new Map<string, number>();
    for (const a of this.audit) {
      if (a.allow !== true || a.op !== 'tool.execute' || (a.detail as Record<string, unknown> | undefined)?.tool !== 'callback.create') continue;
      if (typeof a.challengeId !== 'string' || a.challengeId.length === 0) continue;
      counts.set(a.challengeId, (counts.get(a.challengeId) ?? 0) + 1);
    }
    return { registeredByChallenge: Object.fromEntries(counts), totalRegistered: [...counts.values()].reduce((sum, n) => sum + n, 0) };
  }
  /** `skill/ref.md` keys presented for a challenge after its latest applicable Coordinator redirect. */
  deliveredFilesSinceRedirect(challenge:string):Set<string> {
    const lastRedirectSeq=this.latestRedirectSeq(challenge),out=new Set<string>();
    for(const a of this.audit) {
      if(!a.allow||a.op!=='context.presented'||(lastRedirectSeq!==null&&a.seq<=lastRedirectSeq))continue;
      const d=auditDetail(a);
      const sr=d?.skill_references as Record<string,unknown>|undefined;
      // V14: what a static-analyst was shown never counts as delivered to the solving roles.
      if(!d||a.role==='static-analyst'||d.challenge!==challenge||!sr||!Array.isArray(sr.files))continue;
      for(const f of sr.files)if(typeof f==='string')out.add(f);
    }
    return out;
  }
  /** Admitted Recovery Critic notes of the run in audit order, with their audit seq; the two attribution rules below differ on unnamed notes. */
  private criticNotes(): Array<{ seq: number; detail: Record<string, unknown> }> {
    return this.audit.filter(a => a.allow && a.op === 'progress.note' && a.role === 'recovery-critic').map(a => ({ seq: a.seq, detail: auditDetail(a) ?? {} }));
  }
  /** V18: applicable Critic reviews of a challenge, in audit order (admitted Recovery Critic progress.note records only). */
  criticReviewsFor(challenge: string): CriticReview[] {
    return this.criticNotes().map(n => criticReviewOf(n.seq, n.detail)).filter(review => criticReviewApplies(review, challenge));
  }
  /** V18: active terminal workbook entries written after an applicable Critic note and not covered by a later one (MF-09), with their audit seq. */
  postCriticPendingEntries(challenge: string, rows: Parameters<typeof activeEntries>[0]): Array<ReturnType<typeof activeEntries>[number] & { seq: number }> {
    const reviews = this.criticReviewsFor(challenge), entrySeq = new Map<number, number>();
    for (const a of this.audit) {
      const d = auditDetail(a);
      if (a.allow && a.op === 'workbook.entry' && a.role !== 'recovery-critic' && d && d.challenge === challenge && typeof d.id === 'number') entrySeq.set(d.id, a.seq);
    }
    return activeEntries(rows).flatMap(e => {
      const seq = entrySeq.get(e.id);
      return seq !== undefined && isPostCriticPending({ id: e.id, challenge, seq }, reviews) ? [{ ...e, seq }] : [];
    });
  }
  /** Admitted Recovery Critic notes attributed to a challenge (strict attribution, not criticReviewApplies), in audit order, with their audit seq. */
  private attributedCriticNotes(challenge: string): Array<{ seq: number; detail: Record<string, unknown> }> {
    return this.criticNotes().filter(n => this.challengeNoteAttributed(n.detail, challenge));
  }
  /** The latest Critic note attributed to a challenge (any route), with its audit seq; the stop warnings judge this one (their rule is unchanged). */
  latestCriticNote(challenge: string): { seq: number; detail: Record<string, unknown> } | undefined {
    return this.attributedCriticNotes(challenge).at(-1);
  }
  /** V21 (設計 §4): the latest attributed Critic `redirect` that carries required_checks; later non-redirect notes do not hide it, only a newer redirect replaces it. */
  latestCriticRedirectWithChecks(challenge: string): { seq: number; checks: string[] } | undefined {
    let latest: { seq: number; checks: string[] } | undefined;
    for (const { seq, detail } of this.attributedCriticNotes(challenge)) {
      if (detail.route !== 'redirect' || !Array.isArray(detail.required_checks)) continue;
      const checks = detail.required_checks.filter((c): c is string => typeof c === 'string' && c.length > 0);
      if (checks.length) latest = { seq, checks };
    }
    return latest;
  }
  /**
   * Whether a domain-solver was dispatched for the challenge after audit `seq`: an admitted `dispatch.register` or `dispatch.resume`, since either
   * one lets the Solver run again. A Coordinator redirect note is not a dispatch, and a refused one records neither op. The warning text still
   * says "dispatch registered" and is meant to cover a resume too.
   * Known limit: a resume that only wraps up also counts, so "Critic redirect → resume → Coordinator redirect → stop" no longer warns.
   */
  domainDispatchedSince(challenge: string, seq: number): boolean {
    return this.audit.some(a => a.seq > seq && a.allow && (a.op === 'dispatch.register' || a.op === 'dispatch.resume')
      && (a.detail as Record<string, unknown> | undefined)?.role === 'domain-solver' && (a.detail as Record<string, unknown> | undefined)?.challengeId === challenge);
  }
  /**
   * Role-review design §3.6 (M2): a domain-solver session created before the latest Coordinator `redirect` for its challenge is not resumed.
   * Pure audit sequence: legacy redirects without a challenge apply only in single-challenge runs; a child with no creation record is never blocked.
   */
  solverPredatesRedirect(child: Binding): boolean {
    let redirectSeq: number | null = null, registerSeq: number | null = null, bindSeq: number | null = null;
    for (const a of this.audit) {
      if (!a.allow) continue;
      const d = (auditDetail(a) ?? {});
      if (a.op === 'progress.note' && a.role === 'coordinator' && d.route === 'redirect'
        && child.challengeId !== undefined && this.challengeNoteAttributed(d, child.challengeId)) redirectSeq = a.seq;
      if (a.op === 'dispatch.register' && child.dispatchCallID !== undefined && d.callID === child.dispatchCallID && registerSeq === null) registerSeq = a.seq;
      if (a.op === 'bind' && a.sessionID === child.sessionID && bindSeq === null) bindSeq = a.seq;
    }
    const createdSeq = registerSeq ?? bindSeq;
    return redirectSeq !== null && createdSeq !== null && redirectSeq > createdSeq;
  }
}
