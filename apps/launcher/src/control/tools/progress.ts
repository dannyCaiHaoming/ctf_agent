/**
 * progress.read 與 progress.note 的序列區內處理。
 * 放在這裡是因為它們只彙整既有宿主事實並記稽核；事實來源與警告判定在 EvidenceFacts／ControlFacts，寫入仍在 facade，經 ProgressHost 呼叫。
 */
import { progressDigest, redactProgressText, validateProgressNote } from '../../progress-ledger.js';
import type { ProgressHost } from '../host.js';
import { ControlDenied } from '../policy.js';
import { STOP_REVIEW_WITHOUT_IDS_WARNING } from '../projections.js';
import type { Binding, CandidateReadiness } from '../types.js';

export function readProgress(control: ProgressHost, binding: Binding, body: Record<string, unknown>, name: string): unknown {
  control.checkProgress(binding, name);
  const args = (body.args ?? {}) as Record<string, unknown>, now = Date.now();
  // r32: per-challenge time-reserve facts keyed by validated challenge ids; booleans, a fixed enum and integer ms only.
  const timeReserve = control.options.budget.solverClosureReserveMs === undefined ? undefined : Object.fromEntries((control.options.challenges ?? []).map(c => {
    const tr = control.challengeTimeReserve(c.id, now)!;
    return [c.id, { active: tr.active, mode: tr.mode, effectiveReserveMs: tr.effectiveReserveMs, fullReserveMs: tr.fullReserveMs,
      ...(tr.noCandidateReserveMs !== undefined ? { noCandidateReserveMs: tr.noCandidateReserveMs } : {}), remainingMs: tr.remainingMs, remainingBeforeReserveMs: tr.remainingBeforeReserveMs }];
  }));
  const maxJobs = control.options.budget.maxToolJobs, prefetchedMounts = control.prefetchedMountTargets();
  const jobBudget = maxJobs === undefined ? {} : { admittedJobs: control.admittedJobs, maxToolJobs: maxJobs, remainingJobs: Math.max(0, maxJobs - control.admittedJobs) };
  const callbackCapabilities = control.callbacks.capabilitySnapshot();
  const reply = {...progressDigest(control.audit, { runId: control.options.runId ?? 'run', redactions: control.options.redactions, limit: typeof args.limit === 'number' ? args.limit : undefined,
    usage: { ...control.usageSnapshot().total } }),completion:{challenges:(control.options.challenges??[]).map(c=>control.completions.status(control.options.runId??'run',c.id,control.options.completionJudges?.[c.id])),budget:{admittedModelCalls:control.admitted,maxModelCalls:control.options.budget.maxModelCalls,observedTokens:control.observed,maxObservableTokens:control.options.budget.maxObservableTokens,deadline:control.options.expiresAt,stopped:control.stopReason??null,...jobBudget}},callback:control.callbacks.availability(),
    // V19 Batch 4b (A4): protocol capabilities only when non-null; challenge.list intentionally keeps callback: availability().
    ...(callbackCapabilities?{callbackCapabilities}:{}),
    httpBounds:control.httpBounds(),...(prefetchedMounts.length?{prefetchedMounts}:{}),callbackUsage:control.auditView.callbackUsage(),timeReserve:timeReserve??{configured:false,active:false},channels:control.progressChannels(binding),phase:Object.fromEntries((control.options.challenges??[]).map(c=>[c.id,control.challengePhase(c.id)])),...(control.options.budget.allowCriticSettledOutputRead===true?{criticSettledOutputRead:true}:{})};
  // r34: the same per-challenge hint challenge.assign carries, so a resumed Solver's undelivered references stay visible to the Coordinator.
  // Hint states are read in the serial section; only the installed-skill read happens outside it, as in challenge.assign.
  const hints = control.contextSettings().skillReferences ? (control.options.challenges ?? []).flatMap(c => { const hint = control.skillRefsHintState('domain-solver', c.id); return hint ? [[c.id, hint.deliveredFiles] as const] : []; }) : [];
  // V5 §2.1.2: non-empty Web candidates per online challenge; the key is omitted when none.
  const webEligible = control.knowledge.webGuidanceOn() && (control.options.challenges ?? []).some(c => c.target !== null);
  // V18 WP-P2: current candidate readiness of each challenge's newest package, recomputed outside the serialized section.
  const packages = control.latestPackages();
  if (!hints.length && !webEligible && !packages.length) return reply;
  return { execute: async () => {
    let out: Record<string, unknown> = reply;
    if (packages.length) {
      const readiness: Record<string, CandidateReadiness> = {};
      for (const [id, version] of packages) readiness[id] = await control.candidateReadiness(id, version);
      out = { ...out, readiness };
    }
    const undeliveredSkillRefs: Record<string, string[]> = {};
    for (const [id, delivered] of hints) { const refs = (await control.knowledge.undeliveredSkillRefs(delivered)).undelivered_skill_refs; if (refs?.length) undeliveredSkillRefs[id] = refs; }
    if (Object.keys(undeliveredSkillRefs).length) out = { ...out, undeliveredSkillRefs };
    const web = webEligible ? await control.knowledge.webCandidateMap().catch(() => undefined) : undefined;
    if (web) out = { ...out, webKnowledgeCandidates: Object.fromEntries(web) };
    return out;
  } };
}

export function noteProgress(control: ProgressHost, binding: Binding, body: Record<string, unknown>, name: string): unknown {
  control.checkProgress(binding, name);
  let note: ReturnType<typeof validateProgressNote>;
  try { note = validateProgressNote(body.args); } catch (error) { throw new ControlDenied(error instanceof Error ? error.message : 'progress note'); }
  if (note.challenge !== undefined && control.options.challenges?.length && !control.options.challenges.some(c => c.id === note.challenge)) throw new ControlDenied('challenge outside run');
  // V18 WP-P2/P4: role-bound fields, judged against the host binding (never the model's claim of its role).
  if (note.stop_reason_code !== undefined && binding.role !== 'coordinator') throw new ControlDenied('progress stop_reason_code is only accepted from the Coordinator');
  if (note.review_mode !== undefined && binding.role !== 'recovery-critic') throw new ControlDenied('progress review_mode is only accepted from the Recovery Critic');
  if (note.unverified_risks) { const store = control.options.experienceStore; note = { ...note, unverified_risks: note.unverified_risks.map(r => redactProgressText(store ? String(store.clean(r)) : r, control.options.redactions)) }; }
  // Required checks are cleaned before they reach the audit, the digest or progress.md.
  if (note.required_checks) note = { ...note, required_checks: note.required_checks.map(c => redactProgressText(c, control.options.redactions)) };
  if (note.skip_review_reason !== undefined) note = { ...note, skip_review_reason: redactProgressText(note.skip_review_reason, control.options.redactions) };
  // Warnings are computed before the record so the audit keeps the same reminders the Coordinator receives.
  // V21: the stop_and_report facts are independent of the workbook, of skip_review_reason and of the warnings above.
  const stopFacts = control.stopAndReportFacts(binding, note, Date.now());
  const warnings = [...control.coordinatorNoteWarnings(binding, note),
    // R2-MF-03: with a review mode only listed ids count, so a stop review that lists none clears nothing.
    ...(note.review_mode === 'stop_review' && note.reviewed_ids === undefined ? [STOP_REVIEW_WITHOUT_IDS_WARNING] : []), ...stopFacts.warnings].map(w => redactProgressText(w, control.options.redactions));
  // V18 WP-P1: whether a skipped review happened while an observation channel was still open, fixed at the time of the note.
  if (binding.role === 'coordinator' && note.route === 'stop_and_report' && note.skip_review_reason !== undefined &&
    (note.challenge !== undefined ? [note.challenge] : (control.options.challenges ?? []).map(c => c.id)).some(id => control.channelCapabilities(undefined, id).challenge?.anyActiveObservationChannel))
    control.markSkipReviewWithActiveChannels();
  if (binding.role === 'coordinator' && note.stop_reason_code !== undefined) control.setLastStopReasonCode(note.stop_reason_code);
  control.record(binding.sessionID, 'progress.note', true, undefined, { ...note, ...(warnings.length ? { warnings } : {}), ...(stopFacts.stopReasonSupported !== undefined ? { stopReasonSupported: stopFacts.stopReasonSupported } : {}) });
  return { source: binding.role, ...note, ...(warnings.length ? { warnings } : {}) };
}
