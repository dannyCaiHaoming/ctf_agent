/** Skill 送達：擁有 dispatch 文字、各 session 的 Skill 載入紀錄與 reference 檔的 pending／committed 送達狀態。 */
import { effectiveContext } from '../../../cli/src/composition/releaseProfile.js';
import { assembleSkillReferences, loadSkillReferenceFiles, matchDispatchReferenceNames, PRIOR_SKILL_NOTE, SKILL_REFERENCES_MAX_BYTES, type AssembledSkillReferences, type InstalledSkill, type PriorSkillsPayload, type SkillReferenceFile, type SkillReferenceGroup } from '../method-index.js';
import { knowledgeSkillSignalName } from '../offline-knowledge-guidance.js';
import type { AuditView } from './audit-view.js';
import type { KnowledgeCandidates } from './knowledge-candidates.js';
import { deliveryKey, remember } from './projections.js';
import type { Binding, ControlOptions, Role } from './types.js';

export class SkillDelivery {
  constructor(private readonly options: ControlOptions, private readonly knowledge: KnowledgeCandidates, private readonly auditView: AuditView,
    private readonly record: (sessionID: string, op: string, allow: boolean, reason?: string, detail?: unknown) => number, private readonly currentSeq: () => number) {}
  /** Call keys (`sessionID/callID`) whose `skill` completion has already been recorded, so duplicate `tool.after` + `process.event` notifications never refresh `auditSeq` across a redirect. */
  private readonly completedSkillCalls = new Set<string>();
  /** Successful working-role `skill` loads per session; each Skill keeps its load order and the audit `seq` current when it was recorded. */
  private readonly sessionSkillLoads = new Map<string, { sessionID: string; challengeId: string; role: Role; skills: Array<{ name: string; order: number; auditSeq: number }>; order: number }>();
  private skillLoadOrder = 0;
  /** Reference bodies of loaded Skills: read once per run from the fixed copy under skillRoot, never re-read. */
  private readonly skillReferenceCache = new Map<string, Promise<SkillReferenceFile[]>>();
  /** Per session and Skill: reference files confirmed delivered by an admitted model.call (cleared on compaction). */
  private readonly skillReferencesDelivered = new Map<string, Map<string, { files: Set<string>; seq: number }>>();
  /** Per session and deliveryKey: assembled reference files awaiting model.call admission (suppresses duplicate assembly until admitted or cleared). */
  private readonly skillReferencesPending = new Map<string, Map<string, { order: number; updates: Array<{ name: string; files: string[]; seq: number }> }>>();
  /** Per session and deliveryKey: prepared reference updates retained alongside contextPrepared so retried model.call admissions still promote them. */
  private readonly contextPreparedSkillRefs = new Map<string, Map<string, Array<{ name: string; files: string[]; seq: number }>>>();
  private skillPendingSeq = 0;
  /** model.call 准入用的 cutoff：同步讀取當下的 pending 序號。 */
  pendingCutoff(): number { return this.skillPendingSeq; }
  /** Per child session: the dispatch texts (description and prompt of the creating task call and of every resume) that may name reference files. Bounded; never shared across sessions. */
  readonly dispatchTexts = new Map<string, Array<{ seq: number; text: string }>>();
  private dispatchSeq = 0;
  static dispatchText(args: Record<string, unknown>): string {
    return [args.description, args.prompt].filter((v): v is string => typeof v === 'string').join('\n').slice(0, 16_000);
  }
  recordDispatchText(childID: string, text: string | undefined): void {
    if (!text) return;
    const texts = this.dispatchTexts.get(childID) ?? [];
    texts.push({ seq: ++this.dispatchSeq, text });
    if (texts.length > 64) texts.splice(0, texts.length - 64);
    this.dispatchTexts.set(childID, texts);
  }
  /**
   * A completed `skill` load. Working roles (recon/domain-solver/reference) record it for reference delivery, prior_skills and peer
   * relays. V14: coordinator and static-analyst loads are only observed (`knowledge.signal`): no load record, no prior_skills, no
   * relay from or to them; widening the relay is deferred until its context cost is assessed. Other roles record nothing.
   */
  recordCompletedSkill(binding: Binding | undefined, skillName: unknown, callID?: unknown): void {
    if (!binding) return;
    const observedOnly = binding.role === 'coordinator' || binding.role === 'static-analyst';
    // The challenge a load is recorded under; undefined for observed-only roles.
    const loadChallenge = ['recon', 'domain-solver', 'reference'].includes(binding.role) ? binding.challengeId : undefined;
    if (!observedOnly && !loadChallenge) return;
    if (typeof skillName !== 'string') return;
    const name = skillName.trim();
    if (!name) return;
    if (typeof callID === 'string' && callID) {
      const key = `${binding.sessionID}/${callID}`;
      if (this.completedSkillCalls.has(key)) return;
      this.completedSkillCalls.add(key);
    }
    if (!loadChallenge) { this.recordSkillSignal(binding.sessionID, name); return; }
    const existing = this.sessionSkillLoads.get(binding.sessionID);
    if (!existing) {
      const order = ++this.skillLoadOrder;
      this.sessionSkillLoads.set(binding.sessionID, { sessionID: binding.sessionID, challengeId: loadChallenge, role: binding.role, skills: [{ name, order, auditSeq: this.currentSeq() }], order });
    } else {
      const known = existing.skills.find(s => s.name === name);
      // A repeated load keeps its order but moves its audit position, so a reload after a redirect counts as a fresh peer load.
      if (known) known.auditSeq = this.currentSeq();
      else {
        existing.order = ++this.skillLoadOrder;
        existing.skills.push({ name, order: existing.order, auditSeq: this.currentSeq() });
      }
    }
    this.recordSkillSignal(binding.sessionID, name);
    if (effectiveContext(this.options.context).skillReferences) void this.skillReferenceFiles(name);
  }
  /** V3 §2.2.3 usedSignals: a successful native skill call (name-shaped only); not proof the model used it in reasoning. */
  private recordSkillSignal(sessionID: string, name: string): void {
    const signalName = knowledgeSkillSignalName(name);
    if (signalName) this.record(sessionID, 'knowledge.signal', true, undefined, { tool: 'skill', name: signalName });
  }
  /** Loads (once) the reference bodies of an installed Skill; unknown names yield nothing and are never cached or read from disk. */
  private async skillReferenceFiles(name: string): Promise<SkillReferenceFile[]> {
    const cached = this.skillReferenceCache.get(name);
    if (cached) return cached;
    const skill = (await this.knowledge.getInstalledSkills().catch(() => [] as InstalledSkill[])).find(s => s.name === name);
    if (!skill) return [];
    const raced = this.skillReferenceCache.get(name);
    if (raced) return raced;
    const loading = loadSkillReferenceFiles(this.options.skillRoot, skill).catch(() => [] as SkillReferenceFile[]);
    this.skillReferenceCache.set(name, loading);
    return loading;
  }
  private static applySkillRefUpdates(target: Map<string, { files: Set<string>; seq: number }>, updates: ReadonlyArray<{ name: string; files: string[]; seq: number }>): void {
    for (const u of updates) {
      const existing = target.get(u.name);
      if (!existing) target.set(u.name, { files: new Set(u.files), seq: u.seq });
      else {
        for (const f of u.files) existing.files.add(f);
        existing.seq = Math.max(existing.seq, u.seq);
      }
    }
  }
  private effectiveSkillReferences(sessionID: string): Map<string, { files: Set<string>; seq: number }> {
    const merged = new Map<string, { files: Set<string>; seq: number }>();
    for (const [name, entry] of this.skillReferencesDelivered.get(sessionID) ?? []) merged.set(name, { files: new Set(entry.files), seq: entry.seq });
    for (const entry of this.skillReferencesPending.get(sessionID)?.values() ?? []) SkillDelivery.applySkillRefUpdates(merged, entry.updates);
    return merged;
  }
  recordPendingSkillRefs(sessionID: string, key: string, updates: Array<{ name: string; files: string[]; seq: number }>): void {
    remember(this.contextPreparedSkillRefs, sessionID, key, updates, 64);
    remember(this.skillReferencesPending, sessionID, key, { order: ++this.skillPendingSeq, updates }, 64);
  }
  commitPendingSkillRefs(sessionID: string, keys: readonly string[], cutoffOrder: number): void {
    const prepared = this.contextPreparedSkillRefs.get(sessionID);
    if (prepared && keys.length) {
      let committed = this.skillReferencesDelivered.get(sessionID);
      for (const key of keys) {
        const updates = prepared.get(key);
        if (!updates) continue;
        if (!committed) { committed = new Map(); this.skillReferencesDelivered.set(sessionID, committed); }
        SkillDelivery.applySkillRefUpdates(committed, updates);
      }
    }
    const pending = this.skillReferencesPending.get(sessionID);
    if (!pending) return;
    for (const key of keys) pending.delete(key);
    for (const [key, entry] of pending) if (entry.order <= cutoffOrder) pending.delete(key);
    if (pending.size === 0) this.skillReferencesPending.delete(sessionID);
  }
  clearAttemptedPendingSkillRefs(sessionID: string, input: unknown): void {
    if (!Array.isArray(input) || !input.length) return;
    const pending = this.skillReferencesPending.get(sessionID);
    if (!pending) return;
    for (const d of input) {
      if (d && typeof d === 'object') pending.delete(deliveryKey(d));
    }
    if (pending.size === 0) this.skillReferencesPending.delete(sessionID);
  }
  /**
   * One-shot `skill_references` block for the next projection of a session, with three triggers:
   * (load) Skills this session has loaded — a reference file closed-set named by a dispatch text of this session is
   * delivered whole (up to the cap) and the rest only listed; without any naming the first delivery is the
   * alphabetical whole-file prefix; a later naming of an undelivered file (including one in `remaining`) supplements
   * exactly that file once. (dispatch) installed Skills no working-role session of this challenge has loaded — only
   * dispatch-named files are delivered (trigger `dispatch`, fixed preamble, the unnamed rest only listed, never the
   * alphabetical fallback), so a coordinator naming a reference reaches the role even when the model never calls
   * `skill`. (peer) a successful `skill` load by a same-challenge working-role session (recon/domain-solver/reference)
   * carries the same delivery force for this session as its own load (trigger `peer`, same per-skill rules: naming
   * targeted, otherwise the alphabetical prefix) — r12 showed the coordinator may route knowledge through a reference
   * session whose distillation is the only lossy carrier between the load and the consuming solver. Dispatch and peer
   * deliveries are never recorded in `sessionSkillLoads`/`prior_skills` (a self-load keeps precedence as `load`).
   * Pure read against `committed ∪ pending`: never mutates delivery state directly; callers record pending state only
   * after the prepared projection succeeds, and `model.call` admission promotes pending to committed.
   * Deliberately outside every version digest (presence must not flip dedup).
   * V14: a static-analyst gets the dispatch trigger only; it neither records loads nor receives or feeds peer relays.
   */
  async takeSkillReferences(binding: Binding): Promise<{ assembled: AssembledSkillReferences; updates: Array<{ name: string; files: string[]; seq: number }> } | undefined> {
    if (!effectiveContext(this.options.context).skillReferences || !['recon', 'domain-solver', 'reference', 'static-analyst'].includes(binding.role)) return undefined;
    const ownLoads = (this.sessionSkillLoads.get(binding.sessionID)?.skills ?? []).map(s => s.name);
    // r36: a same-challenge Coordinator redirect cuts peer force: only peer loads recorded after it still relay to this session.
    const lastRedirectSeq = binding.challengeId ? this.auditView.latestRedirectSeq(binding.challengeId) : null;
    const peerLoads = binding.challengeId && binding.role !== 'static-analyst'
      ? [...this.sessionSkillLoads.values()]
          .filter(e => e.sessionID !== binding.sessionID && e.challengeId === binding.challengeId && ['recon', 'domain-solver', 'reference'].includes(e.role))
          .flatMap(e => e.skills.filter(s => lastRedirectSeq === null || s.auditSeq > lastRedirectSeq).map(s => ({ name: s.name, order: e.order })))
          .sort((a, b) => a.order - b.order)
          .map(e => e.name)
      : [];
    const effective = new Map<string, 'load' | 'peer'>();
    for (const name of peerLoads) if (!ownLoads.includes(name)) effective.set(name, 'peer');
    for (const name of ownLoads) effective.set(name, 'load');
    const loadedSkills = [...effective.keys()];
    const texts = this.dispatchTexts.get(binding.sessionID) ?? [];
    const lastSeq = texts.at(-1)?.seq ?? 0;
    const state = this.effectiveSkillReferences(binding.sessionID);
    // First delivery (or after compaction) reads every dispatch text of the session; a later one only texts newer than the last take,
    // so a file that fell into `remaining` is sent again only when a new dispatch names it.
    const namedBy = <F extends { file: string }>(files: F[], done: { seq: number } | undefined): F[] => {
      const text = texts.filter(t => !done || t.seq > done.seq).map(t => t.text).join('\n');
      return matchDispatchReferenceNames(text, files.map(f => f.file.replace(/\.md$/, ''))).map(b => files.find(f => f.file === `${b}.md`)!);
    };
    const groups: SkillReferenceGroup[] = [];
    let presented: { peerRole: Set<string>; own: Set<string> } | undefined;
    for (const name of loadedSkills) {
      const files = await this.skillReferenceFiles(name);
      const done = state.get(name);
      const named = namedBy(files, done);
      if (!done) {
        if (named.length) {
          groups.push({ name, files: named, listed: files.filter(f => !named.includes(f)), targeted: true, trigger: effective.get(name) });
        } else if (files.reduce((sum, f) => sum + f.bytes, 0) > SKILL_REFERENCES_MAX_BYTES) {
          // r36: an unnamed Skill over the cap is never blind-filled by alphabetical prefix; every file is listed and a later naming supplements it.
          groups.push({ name, files: [], listed: files, targeted: false, trigger: effective.get(name) });
        } else {
          // r36: an unnamed peer relay is skipped when another same-role session of this challenge was already presented every file of it
          // since the latest redirect; cross-role relays, namings and post-compaction re-sends are unaffected.
          if (effective.get(name) === 'peer' && files.length) {
            presented ??= this.auditView.presentedSkillFiles(binding, lastRedirectSeq);
            const resend = files.some(f => presented!.own.has(`${name}/${f.file}`));
            if (!resend && files.every(f => presented!.peerRole.has(`${name}/${f.file}`))) continue;
          }
          groups.push({ name, files, trigger: effective.get(name) });
        }
      } else {
        const fresh = named.filter(f => !done.files.has(f.file));
        if (fresh.length) groups.push({ name, files: fresh, targeted: true, trigger: effective.get(name) });
      }
    }
    // Dispatch trigger: installed Skills no working-role session of this challenge has loaded; named files only, no fallback,
    // so the model's discretionary `skill` call is no longer the gate between a coordinator naming and the reference body.
    if (texts.length) {
      const installed = await this.knowledge.getInstalledSkills().catch(() => [] as InstalledSkill[]);
      for (const skill of installed) {
        if (loadedSkills.includes(skill.name)) continue;
        const files = await this.skillReferenceFiles(skill.name);
        if (!files.length) continue;
        const done = state.get(skill.name);
        const named = namedBy(files, done);
        if (!done && !named.length) continue;
        const fresh = named.filter(f => !(done?.files.has(f.file) ?? false));
        if (fresh.length) {
          groups.push(done
            ? { name: skill.name, files: fresh, targeted: true, trigger: 'dispatch' }
            : { name: skill.name, files: fresh, listed: files.filter(f => !named.includes(f)), targeted: true, trigger: 'dispatch' });
        }
      }
    }
    if (!groups.length) return undefined;
    const assembled = assembleSkillReferences(groups);
    if (!assembled) return undefined;
    // One entry per offered Skill, also when nothing of it fitted: `seq` marks its dispatch texts as read either way.
    const updates = groups.map(g => ({ name: g.name, files: assembled.delivered.filter(d => d.name === g.name).map(d => d.file), seq: lastSeq }));
    return { assembled, updates };
  }
  /** Compaction replaced the visible history: forget committed and pending deliveries so the next projection carries the block again (dispatch namings are kept). */
  resetSkillReferences(sessionID: string): void {
    this.skillReferencesDelivered.delete(sessionID);
    this.skillReferencesPending.delete(sessionID);
    this.contextPreparedSkillRefs.delete(sessionID);
  }
  resolvePriorSkills(binding: Binding, installed: readonly InstalledSkill[]): PriorSkillsPayload | undefined {
    if (!effectiveContext(this.options.context).priorSkills || !binding.challengeId || !['recon', 'domain-solver', 'reference'].includes(binding.role)) return undefined;
    const byName = new Map(installed.map(s => [s.name, s]));
    const prior = [...this.sessionSkillLoads.values()]
      .filter(e => e.sessionID !== binding.sessionID && e.challengeId === binding.challengeId && e.role === binding.role)
      .sort((a, b) => b.order - a.order);
    for (const entry of prior) {
      const matched = entry.skills.map(s => byName.get(s.name)).filter((s): s is InstalledSkill => !!s);
      if (matched.length > 0) {
        return { note: PRIOR_SKILL_NOTE, records: matched.map(s => ({ name: s.name, version: `sha256:${s.sha256.slice(0, 12)}`, source: 'product' as const })) };
      }
    }
    return undefined;
  }
}
