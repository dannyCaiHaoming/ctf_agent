// 工作包能否進入某個狀態（V29 §4.2–§4.3、§2.1、§3.5、§3.7）。
// 純函式：檔案、Git 與帳本的讀取都由 main.ts 先完成並以 Facts 傳入，這裡只判斷，不讀檔也不改寫紀錄。
// 每次都重新計算，不沿用紀錄裡「先前已通過」的說法。一次列出全部問題，避免逐項來回。
import { canonical, digestOf, PATH_ONLY } from './digest.js';
import type { Ancestry } from './git.js';
import { classifyPattern, ruleForFile, type Classification, type Policy } from './policy.js';
import { designOf, effectOf, lastAcceptance, lockOf, openBlockers, State, type Audit, type Call, type Signal, type WorkRecord } from './record.js';

/** `at` 只放欄位路徑、條件碼或倉庫相對路徑，不放欄位內容。 */
export interface Problem { code: string; at?: string }

export interface WorkspaceFacts {
  /** 目前的驗收摘要。 */
  acceptance: string;
  /** 屬於本工作包的改動路徑。 */
  own: readonly string[];
  baselineChanged: readonly string[];
  /** C 級改動中，刪改了既有測試內容的檔案。 */
  testsReduced: readonly string[];
}
export interface Facts {
  policy: Policy;
  policyDigest: string;
  /** 目前檔案、HEAD 與 `base.commit` 三個版本的政策，以摘要查找；較早的呼叫以它當時的政策判斷。 */
  policies: ReadonlyMap<string, Policy>;
  /** 目前檔案重算的規格摘要；沒有規格或檔案不存在時為 null。 */
  specDigest: string | null;
  /** 開發期才讀取工作區；曝露期或基準不可用時為 null。 */
  workspace: WorkspaceFacts | null;
  /** `base.commit` 與 HEAD 的關係；沒有基準時為 null。 */
  baseAncestry: Ancestry | null;
  /** 某個提交是否包含 `landed.commit`；`'HEAD'` 表示目前 HEAD。 */
  containsLanded: (commit: string) => Ancestry;
  /** 由 `landed.commit` 與基準重算的驗收摘要，或無法成立的原因。沒有 `landed` 或查不到該提交時為 null。 */
  landedContent: () => { digest: string } | { problem: Problem } | null;
  /** 全部有效的帳本，不只本工作包引用的：反向檢查要找出寫錯地方的事件。 */
  signals: ReadonlyMap<string, Signal>;
  /** HEAD 上的帳本事件；尚未提交的帳本不在其中。 */
  committedEvents: ReadonlyMap<string, readonly unknown[]>;
  /** HEAD 上的同一份紀錄；尚未提交時為 null。 */
  committed: WorkRecord | null;
  /** 同一工作區內的其他紀錄。 */
  others: readonly WorkRecord[];
}

const DEVELOPMENT: readonly State[] = ['AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'POST_AUDIT', 'ACCEPTED_OFFLINE'];
const AUDITED: readonly State[] = DEVELOPMENT.slice(1);
const IMPLEMENTED: readonly State[] = DEVELOPMENT.slice(3);
const HOLDING: readonly State[] = ['IMPLEMENT', 'VERIFY', 'POST_AUDIT'];
/** 由派單到驗收，基準內別人的檔案都不得落入寫入範圍；更早的狀態還可以重新擷取基準。 */
const BASELINE_FIXED: readonly State[] = [...HOLDING, 'ACCEPTED_OFFLINE'];
/** 驗收摘要涵蓋整個倉庫，這兩個狀態期間任何其他改動都會使它失效。 */
const EXCLUSIVE: readonly State[] = ['VERIFY', 'POST_AUDIT'];

const norm = (name: string) => name.trim().toLowerCase();
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** 阻塞中的工作包仍屬於阻塞前的狀態。 */
export const effectiveState = (record: WorkRecord): State => record.blocked?.from ?? record.state;
export type Period = 'development' | 'exposure' | 'none';
/**
 * `landed` 會停止全部開發期檢查，所以只有這次驗收已經提交後才能填；否則先填 `landed` 就能略過驗收與審計。
 * 阻塞狀態不重查開發期條件，因此已提交的阻塞紀錄只有原本就帶 `landed` 時才算數。
 */
function landedAfterAcceptance(record: WorkRecord, committed: WorkRecord | null): boolean {
  const accepted = lastAcceptance(record.history);
  return committed !== null && accepted >= 0 && accepted < committed.history.length && record.landed !== null && record.landed.at >= record.history[accepted]!.at
    && (committed.landed !== null || committed.state === 'ACCEPTED_OFFLINE');
}
/** 提交之後，工作區會出現別的工作包的改動，不能再用來判斷這一個，所以分成兩個時期。`committed` 是 HEAD 上的同一份紀錄。 */
export function periodOf(record: WorkRecord, committed: WorkRecord | null): Period {
  const state = effectiveState(record);
  if (record.landed && (state !== 'ACCEPTED_OFFLINE' || landedAfterAcceptance(record, committed))) return 'exposure';
  return DEVELOPMENT.includes(state) ? 'development' : 'none';
}

// ---------- 範圍與分級 ----------

const prefix = (pattern: string) => pattern.endsWith('/**') ? pattern.slice(0, -2) : undefined;
const covers = (pattern: string, path: string) => { const dir = prefix(pattern); return dir === undefined ? pattern === path : path.startsWith(dir); };
export function intersects(a: string, b: string): boolean {
  const da = prefix(a), db = prefix(b);
  if (da !== undefined && db !== undefined) return da.startsWith(db) || db.startsWith(da);
  return da !== undefined ? covers(a, b) : covers(b, a);
}

/** 工作包一律離線驗收，任何授權都不能放行這些事實；真實執行只能在落地後以 `real_run` 授權進行。 */
export const UNSUPPORTED_FACTS = ['challengeMaterials', 'credentials', 'targetContact', 'realModelCalls', 'realRun'] as const;
const LEVEL_A = ['boundaryChange', 'network', 'targetContact', 'realModelCalls', 'containers', 'realRun'] as const;
type Scope = NonNullable<WorkRecord['scope']>;
const isLevelA = (scope: Scope) => LEVEL_A.some(name => scope.facts[name] === 'yes');

interface Sensitivity { sensitive: boolean; problems: Problem[]; level: 'A' | 'B' | 'C' }
function classify(policy: Policy, scope: Scope, own: readonly string[]): Sensitivity {
  const problems: Problem[] = [], found: Classification[] = [];
  scope.write.forEach((pattern, i) => { const c = classifyPattern(policy, pattern); if (c) found.push(c); else problems.push({ code: 'path_unclassified', at: `scope.write.${i}` }); });
  for (const path of own) { const c = ruleForFile(policy, path); if (c) found.push(c); else problems.push({ code: 'path_unclassified', at: path }); }
  return { problems, sensitive: found.some(c => c.sensitive), level: isLevelA(scope) ? 'A' : found.some(c => c.level === 'B') ? 'B' : 'C' };
}

// ---------- 現況彙整 ----------

interface View {
  record: WorkRecord; target: State; entering: boolean; facts: Facts;
  scopeDigest: string | null; sensitive: boolean; locked: ReadonlyArray<readonly [id: string, signal: Signal]>;
}
/** 三個摘要是否都等於目前值。引用過期內容的呼叫、審計與驗收不能作為證據。 */
const current = (v: View, x: { specDigest: string | null; scopeDigest: string; policyDigest: string }) =>
  x.specDigest === v.facts.specDigest && x.scopeDigest === v.scopeDigest && x.policyDigest === v.facts.policyDigest;

const needsDesignAudit = (v: View) => v.record.level !== 'C' || v.locked.length > 0;
const implementCalls = (record: WorkRecord) => record.calls.filter(call => call.role === 'implement');

type Digests = Pick<Call, 'specDigest' | 'scopeDigest' | 'policyDigest'>;
const digests = ({ specDigest, scopeDigest, policyDigest }: Digests) => [specDigest, scopeDigest, policyDigest];

/**
 * 一筆審計對 `expected` 的內容是否有效；空清單表示有效。目前的審計與回退當時的審計共用這一份條件，
 * 差別只在對準哪一份內容、用哪一版政策，以及要列入作者的設計呼叫。
 */
function auditFaults(record: WorkRecord, audit: Audit, input: { expected: Digests; policy: Policy; authors: readonly string[] }): string[] {
  const call = record.calls[audit.callSeq - 1]!, role = input.policy.roles.audit, authors = new Set(audit.authors.map(norm)), out: string[] = [];
  if (input.expected.specDigest === null || !same(digests(audit), digests(input.expected))) out.push('digest');
  if (norm(audit.reviewer) !== norm(role.model) || norm(call.actor.model) !== norm(audit.reviewer)) out.push('reviewer');
  if (!same(call.actor, role)) out.push('actor');
  if (input.authors.some(model => !authors.has(norm(model)))) out.push('authors');
  if (call.outcome !== 'completed' || !same(digests(call), digests(audit))) out.push('call');
  if (audit.phase === 'design' && designCalls(record, audit.callSeq).some(c => c.endedAt === null || c.endedAt > call.startedAt)) out.push('order');
  if (openBlockers(record.audits.slice(0, audit.id), audit.phase).length > 0) out.push('blocker');
  return out;
}
const designCalls = (record: WorkRecord, before = Infinity) => record.calls.filter(c => c.role === 'design' && c.seq < before);
const lastAudit = (record: WorkRecord, phase: Audit['phase'], before = Infinity) => record.audits.filter(a => a.phase === phase && a.callSeq < before).at(-1);

/** 最近一筆該階段審計對目前內容的問題。 */
function auditProblems(v: View, phase: Audit['phase'], extraAuthors: readonly string[] = []): string[] {
  const { record, facts } = v, audit = lastAudit(record, phase);
  if (!audit) return ['missing'];
  const expected = { specDigest: facts.specDigest, scopeDigest: v.scopeDigest!, policyDigest: facts.policyDigest };
  const out = auditFaults(record, audit, { expected, policy: facts.policy, authors: [...designCalls(record).map(c => c.actor.model), ...extraAuthors] });
  if (audit.designDigest !== digestOf(designOf(record))) out.push('design');
  return out;
}

// ---------- 每一筆實作呼叫 ----------

/** 這筆回退派單時，最後一筆設計審計是否完整有效。之後補上的審計不能追認較早的回退。 */
function auditedBefore(record: WorkRecord, call: Call, policy: Policy): boolean {
  const audit = lastAudit(record, 'design', call.seq);
  if (!audit || !endedBefore(record.calls[audit.callSeq - 1]!, call)) return false;
  return auditFaults(record, audit, { expected: call, policy, authors: designCalls(record, audit.callSeq).map(c => c.actor.model) }).length === 0;
}
/** 時間只到秒，同一秒視為合法的交接。 */
const endedBefore = (earlier: Call, later: Call) => earlier.endedAt !== null && earlier.endedAt <= later.startedAt;

/**
 * 回退呼叫不符合的條件碼（F1–F11）。使用者授權只能放行 F4 與 F6 中允許的部分。
 * `policy` 是這筆呼叫當時的政策；`scopeCurrent` 為 false 時範圍已改變，紀錄只存目前的 `scope`，無法重算當時的事實。
 */
export function fallbackProblems(record: WorkRecord, call: Call, input: { policy: Policy; sensitive: boolean; designAuditValid: boolean; scopeCurrent: boolean }): string[] {
  const { policy } = input, origin = record.calls[call.fallbackOf! - 1]!, scope = record.scope!, out: string[] = [];
  // 授權須在中斷之後、派單之前取得並消耗：派單後才補的授權，派單時並不存在。
  const waived = (item: 'boundary' | 'settings') => record.authorizations.some(a => a.kind === 'fallback' && a.covers.includes(item)
    && a.binds.callSeq === call.fallbackOf && a.binds.specDigest === call.specDigest && a.binds.scopeDigest === call.scopeDigest
    && origin.endedAt !== null && origin.endedAt <= a.at && a.consumedAt !== null && a.at <= a.consumedAt && a.consumedAt <= call.startedAt);
  if (origin.role !== 'implement' || record.level === 'C' || !same(origin.actor, policy.roles[policy.fallback.from])) out.push('F1');
  if (!['service_failure', 'safety_refusal', 'unknown'].includes(origin.outcome) || origin.outcomeEvidence === null) out.push('F2');
  if ((origin.termination !== 'ended' && origin.termination !== 'cancel_confirmed') || !endedBefore(origin, call)) out.push('F3');
  const settingsKept = ['none', 'not_accepted'].includes(origin.settings.switchPrompt) && origin.settings.globalConfigChanged === 'no';
  if (!settingsKept && !waived('settings')) out.push('F4');
  if (!['clean', 'reverted'].includes(origin.workspace.residue ?? '') || origin.workspace.before !== origin.workspace.after || origin.workspace.after !== call.workspace.before) out.push('F5');
  const boundaryClear = !input.scopeCurrent || (Object.values(scope.facts).every(value => value === 'no') && (!input.sensitive || scope.boundaryRationale !== null));
  if (!input.designAuditValid || (!boundaryClear && !waived('boundary'))) out.push('F6');
  if (!same([...digests(origin), origin.bodyDigest], [...digests(call), call.bodyDigest])) out.push('F7');
  if (record.calls.some(c => c.seq !== call.seq && c.fallbackOf === call.fallbackOf)) out.push('F8');
  const target = policy.roles[policy.fallback.to];
  // 只看較早的呼叫：逐筆檢查時，較晚的拒絕不應使先前合規的回退失效。
  if (record.calls.some(c => c.seq < call.seq && c.actor.provider === target.provider && c.actor.model === target.model && c.specDigest === call.specDigest && c.scopeDigest === call.scopeDigest
    && ['safety_refusal', 'scope_violation', 'unknown'].includes(c.outcome))) out.push('F9');
  if (!same(call.actor, target)) out.push('F10');
  if (!call.priorOutcomeDisclosed) out.push('F11');
  return out;
}

/**
 * 派單是否允許，對每一筆實作呼叫檢查，包括未完成與已被取代的。
 * 派單已經發生，後面再有合規的實作也不能抵銷；只看最後一筆就會漏掉。
 */
function dispatchProblems(v: View, needsAuthorization: boolean): Problem[] {
  const { record, target, facts } = v, out: Problem[] = [], calls = implementCalls(record), last = calls.at(-1);
  for (const call of calls) {
    const at = `calls.${call.seq - 1}`, policy = facts.policies.get(call.policyDigest);
    if (!policy) out.push({ code: 'call_policy_unknown', at });
    else if (call.fallbackOf !== null) {
      const input = { policy, sensitive: v.sensitive, designAuditValid: auditedBefore(record, call, policy), scopeCurrent: call.scopeDigest === v.scopeDigest };
      for (const code of fallbackProblems(record, call, input)) out.push({ code: 'fallback_invalid', at: `${at}:${code}` });
    } else {
      const { implementAB, implementC } = policy.roles;
      // C 級升為 B 級之前的歷史呼叫沒有規格；它可以留在紀錄中，但不能當成升級後的成果。
      const beforeUpgrade = record.level === 'B' && call.specDigest === null && same(call.actor, implementC) && !(IMPLEMENTED.includes(target) && call === last);
      if (!same(call.actor, record.level === 'C' ? implementC : implementAB) && !beforeUpgrade) out.push({ code: 'implement_actor', at });
    }
    if (needsAuthorization && call.scopeDigest === v.scopeDigest && !record.authorizations.some(a => a.kind === 'boundary_change' && call.specDigest !== null
      && a.binds.specDigest === call.specDigest && a.binds.scopeDigest === call.scopeDigest && a.at <= call.startedAt)) out.push({ code: 'authorization_late', at });
  }
  return out;
}

// ---------- 開發期 ----------

function lockRootProblems(v: View): Problem[] {
  const { root } = v.record;
  if (v.locked.length === 0 || !root) return [];
  if (root.mode !== 'full') return [{ code: 'lock_full_review', at: 'root.mode' }];
  const out: Problem[] = [], refs = root.newEvidence?.refs ?? [];
  // 每個訊號各自比對：對一個訊號是新證據，對另一個可能已經用過。
  for (const [id, signal] of v.locked) {
    const used = new Set(signal.events.flatMap(e => e.type === 'review' && e.workPackage !== v.record.id ? e.newEvidence?.refs ?? [] : []));
    if (!refs.some(ref => !used.has(ref))) out.push({ code: 'lock_new_evidence', at: id });
  }
  const chosen = root.options.find(option => option.id === root.chosen);
  if (chosen && chosen.effect !== 'changes_default' && root.lockRationale === null) out.push({ code: 'lock_rationale', at: 'root.lockRationale' });
  return out;
}

function conflictProblems(v: View): Problem[] {
  const { record, target } = v;
  if (!HOLDING.includes(target) || !record.scope) return [];
  // 同一次載入的紀錄就在同一個工作區；是否同一工作區不由紀錄自行聲明。其他 worktree 的排他由主控負責。
  const holders = v.facts.others.filter(other => !other.landed && HOLDING.includes(effectiveState(other)));
  return holders.filter(other => EXCLUSIVE.includes(target) || EXCLUSIVE.includes(effectiveState(other)) || other.scope!.write.some(a => record.scope!.write.some(b => intersects(a, b))))
    .map(other => ({ code: 'scope_conflict', at: other.id }));
}

/** 只看這一輪設計之後：回到 DESIGN 就可以重新擷取基準。 */
function baseFrozen(v: View): Problem[] {
  const { committed } = v.facts, { record } = v;
  if (!committed || !AUDITED.includes(effectiveState(committed)) || same(committed.base, record.base)) return [];
  return record.history.slice(committed.history.length).some(h => h.to === 'DESIGN') ? [] : [{ code: 'base_changed', at: 'base' }];
}

function invariantProblems(v: View): Problem[] {
  const { record, target, facts } = v, scope = record.scope!, out: Problem[] = [];
  const own = facts.workspace?.own ?? [], { problems, level } = classify(facts.policy, scope, own);
  if (facts.baseAncestry === 'no') out.push({ code: 'base_invalid', at: 'base.commit' });
  if (facts.baseAncestry === 'unavailable') out.push({ code: 'history_unavailable', at: 'base.commit' });
  for (const path of facts.workspace?.baselineChanged ?? []) out.push({ code: 'baseline_changed', at: path });
  out.push(...baseFrozen(v));
  scope.write.forEach((pattern, i) => { if (scope.forbidden.some(f => intersects(f, pattern))) out.push({ code: 'scope_invalid', at: `scope.write.${i}` }); });
  // 工具不讀這個目錄的內容，無法證明其中改了什麼，所以工作包不能承接它。
  scope.write.forEach((pattern, i) => { if (intersects(PATH_ONLY, pattern)) out.push({ code: 'scope_unsupported', at: `scope.write.${i}` }); });
  out.push(...problems);
  if (record.level > level) out.push({ code: 'level_too_low', at: 'level' });
  if (record.level === 'C') for (const path of facts.workspace?.testsReduced ?? []) out.push({ code: 'test_removal_needs_b', at: path });
  for (const [name, value] of Object.entries(scope.facts)) if (value === 'unknown') out.push({ code: 'boundary_unknown', at: `scope.facts.${name}` });
  for (const name of UNSUPPORTED_FACTS) if (scope.facts[name] === 'yes') out.push({ code: 'boundary_unsupported', at: `scope.facts.${name}` });
  const needsAuthorization = record.level === 'A' || level === 'A';
  if (needsAuthorization && !record.authorizations.some(a => a.kind === 'boundary_change' && facts.specDigest !== null && a.binds.specDigest === facts.specDigest && a.binds.scopeDigest === v.scopeDigest)) {
    out.push({ code: 'authorization_missing', at: 'authorizations' });
  }
  if (v.sensitive && scope.facts.boundaryChange === 'no' && scope.boundaryRationale === null) out.push({ code: 'sensitive_rationale', at: 'scope.boundaryRationale' });
  if (record.spec && record.spec.digest !== facts.specDigest) out.push({ code: 'spec_changed', at: 'spec.digest' });
  if (AUDITED.includes(target)) {
    if (needsDesignAudit(v)) for (const at of auditProblems(v, 'design')) out.push({ code: 'design_audit_invalid', at });
    if (record.level === 'C' && v.locked.length > 0) {
      const design = record.history.map(h => h.to).lastIndexOf('DESIGN');
      if (!record.spec || record.history[design + 1]?.to !== 'AUDIT') out.push({ code: 'lock_audit_required', at: 'history' });
    }
  }
  out.push(...dispatchProblems(v, needsAuthorization), ...conflictProblems(v));
  return out;
}

/** 設計審計（或它所確認的原審計）對 root.lock 有已處置的意見。 */
function hasLockOpinion(record: WorkRecord): boolean {
  for (let audit = record.audits.filter(a => a.phase === 'design').at(-1); audit; audit = record.audits.find(a => a.id === audit!.confirms)) {
    const opinion = audit.findings.filter(f => f.ref === 'root.lock').at(-1);
    if (opinion) return opinion.disposition === 'fixed' || opinion.disposition === 'rejected';
  }
  return false;
}

function implementProblems(v: View): Problem[] {
  const { record, facts } = v, call = implementCalls(record).at(-1), out: Problem[] = [];
  if (!call || call.outcome !== 'completed') return [{ code: 'implement_incomplete', at: 'calls' }];
  const at = `calls.${call.seq - 1}`, audit = lastAudit(record, 'design');
  if (!current(v, call)) out.push({ code: 'implement_stale', at });
  // 否則可以先實作，再補一份審計來湊齊條件。
  if (needsDesignAudit(v) && !(audit && audit.callSeq < call.seq && endedBefore(record.calls[audit.callSeq - 1]!, call))) out.push({ code: 'implement_before_audit', at });
  for (const path of facts.workspace?.own ?? []) if (!record.scope!.write.some(pattern => covers(pattern, path))) out.push({ code: 'scope_changed', at: path });
  return out;
}

function verificationProblems(v: View): Problem[] {
  const { record, facts } = v, last = record.verifications.at(-1);
  if (!last) return [{ code: 'verification_invalid', at: 'missing' }];
  const out: Problem[] = [], bad = (at: string) => out.push({ code: 'verification_invalid', at });
  if (last.exitCode !== 0) bad('exitCode');
  if (last.command !== facts.policy.acceptance) bad('command');
  // 由工具執行驗收的命令還不存在，寫 runner 就是不實的證據來源。
  if (last.capture !== 'manual') bad('capture');
  if (!current(v, last)) bad('digest');
  if (last.implementSeq !== implementCalls(record).filter(c => c.outcome === 'completed').at(-1)?.seq) bad('implementSeq');
  const done = implementCalls(record).at(-1);
  if (done && (done.endedAt === null || last.startedAt < done.endedAt)) bad('order');
  if (last.digestBefore !== last.digestAfter) bad('changed_while_running');
  if (last.digestAfter !== facts.workspace?.acceptance) out.push({ code: 'acceptance_stale', at: `verifications.${last.id - 1}` });
  // 同一測試第二次偶發失敗時，必須指明由哪個工作包處理。較早的那筆不受影響，因為它不能再改寫。
  last.flakes.forEach((flake, i) => {
    const seen = facts.others.some(other => other.verifications.some(x => x.startedAt < last.startedAt && x.flakes.some(f => f.test === flake.test)));
    if (seen && flake.workPackage === null) out.push({ code: 'flake_unowned', at: `verifications.${last.id - 1}.flakes.${i}` });
  });
  return out;
}

export function needsPostAudit(record: WorkRecord, sensitive: boolean): boolean {
  return record.level === 'A' || (record.level === 'B' && (sensitive || implementCalls(record).some(c => c.outcome === 'completed' && c.fallbackOf !== null)));
}
function postAuditProblems(v: View): Problem[] {
  const { record } = v;
  if (!needsPostAudit(record, v.sensitive)) return [];
  const done = implementCalls(record).filter(c => c.outcome === 'completed'), codes = auditProblems(v, 'post_implementation', done.map(c => c.actor.model));
  const audit = lastAudit(record, 'post_implementation'), verified = record.verifications.at(-1);
  if (audit && !(audit.callSeq > (done.at(-1)?.seq ?? Infinity) && verified && verified.endedAt <= record.calls[audit.callSeq - 1]!.startedAt)) codes.push('order');
  if (audit && audit.acceptanceDigest !== verified?.digestAfter) codes.push('acceptance');
  return codes.map(at => ({ code: 'post_audit_invalid', at }));
}

function developmentProblems(v: View): Problem[] {
  const { record, target } = v, out = invariantProblems(v);
  // 訊號可能在 READY 之後才因其他工作包而上鎖，所以每個狀態都重查，不只在進入時。
  out.push(...lockRootProblems(v));
  if (AUDITED.includes(target) && v.locked.length > 0 && !hasLockOpinion(record)) out.push({ code: 'lock_audit_opinion', at: 'audits' });
  if (BASELINE_FIXED.includes(target)) for (const entry of record.base!.entries) if (record.scope!.write.some(pattern => covers(pattern, entry.path))) out.push({ code: 'baseline_overlap', at: entry.path });
  if (IMPLEMENTED.includes(target)) out.push(...implementProblems(v));
  if (target === 'POST_AUDIT' || target === 'ACCEPTED_OFFLINE') out.push(...verificationProblems(v));
  if (target === 'ACCEPTED_OFFLINE') out.push(...postAuditProblems(v));
  return out;
}

// ---------- 帳本與紀錄互相對應 ----------

/** 離開 ROOT_REVIEW 之後，完整審查的結論要在每個引用訊號的帳本留下事件；否則下一個工作包看不到已用過的證據。 */
function reviewProblems(v: View): Problem[] {
  const { root, id, signals } = v.record;
  if (v.target === 'ROOT_REVIEW' || root?.mode !== 'full') return [];
  return signals.flatMap(({ id: signalId }): Problem[] => {
    const last = (v.facts.signals.get(signalId)?.events ?? []).flatMap(e => e.type === 'review' && e.workPackage === id && ordinal(e.key, id, 'review') !== undefined ? [e] : []).at(-1);
    if (!last) return [{ code: 'review_event_missing', at: signalId }];
    return last.class === root.class && same(last.newEvidence, root.newEvidence) ? [] : [{ code: 'review_event_mismatch', at: signalId }];
  });
}

/** `<工作包>/<種類>-<n>` 的序號；格式不完全相符時為 undefined，`-0`、`-01`、`-1x` 都不接受。 */
function ordinal(key: string, id: string, kind: 'review' | 'exposure'): number | undefined {
  const head = `${id}/${kind}-`, n = key.startsWith(head) ? key.slice(head.length) : '';
  return /^[1-9]\d*$/.test(n) ? Number(n) : undefined;
}
const ownerOf = (event: Signal['events'][number]): string | undefined =>
  event.type === 'exposure' ? /^(WP-\d{8}-\d{2})\//.exec(event.key)?.[1] : event.workPackage ?? undefined;

/**
 * 帳本中找不到對應紀錄的事件。`records` 是目標狀態的紀錄，因為進入下一狀態時，曝露項目與事件可能同時加入。
 * 沒有工作包編號的歷史事件不在此列。
 */
export function orphanProblems(signals: Iterable<Signal>, records: ReadonlyMap<string, WorkRecord>, wanted: (owner: string) => boolean = () => true): Problem[] {
  return [...signals].flatMap(signal => signal.events.flatMap(event => {
    const owner = ownerOf(event);
    if (owner === undefined || !wanted(owner)) return [];
    const record = records.get(owner), cited = record?.signals.find(s => s.id === signal.id);
    const listed = event.type === 'patch' ? cited?.patchKeys.includes(event.key) : event.type === 'review' || (ordinal(event.key, owner, 'exposure') ?? Infinity) <= (record?.exposures.length ?? 0);
    return cited && listed ? [] : [{ code: 'ledger_orphan', at: `${signal.id}:${event.key}` }];
  }));
}

// ---------- 曝露期 ----------

type Exposure = Extract<Signal['events'][number], { type: 'exposure' }>;
/** 本工作包寫入的修補，以及涵蓋它們的曝露事件。只涵蓋別人修補的曝露不能證明這一個。 */
function ledgerOf(record: WorkRecord, signal: Signal | undefined): { patches: string[]; exposures: Exposure[] } {
  const patches = (signal?.events ?? []).flatMap(e => e.type === 'patch' && e.workPackage === record.id ? [e.key] : []);
  return { patches, exposures: (signal?.events ?? []).filter((e): e is Exposure => e.type === 'exposure' && e.patchKeys.some(key => patches.includes(key))) };
}

/** 每次進入 EXPOSED 各有一筆項目、一筆授權與一組事件，逐筆配對；只比對總數，會讓授權與曝露錯配。 */
function eachExposure(v: View): Problem[] {
  const { record, target, facts } = v, out: Problem[] = [], entering = target === 'EXPOSED' && v.entering;
  record.exposures.forEach((item, i) => {
    const n = i + 1, latest = n === record.exposures.length, used = record.authorizations[item.authorization - 1]!;
    // 進入的當下，這一次的授權還沒消耗；其餘任何時候都必須已消耗。綁定則每次都重查，不只在進入時。
    const bound = used.binds.specDigest === (record.spec?.digest ?? null) && used.binds.scopeDigest === v.scopeDigest;
    if (!bound || (used.consumedAt === null) !== (entering && latest)) out.push({ code: 'authorization_missing', at: `exposures.${i}` });
    const events = [...facts.signals.values()].flatMap(signal => signal.events.flatMap(e => e.type === 'exposure' && ordinal(e.key, record.id, 'exposure') === n ? [{ signal: signal.id, event: e }] : []));
    if (!(target === 'EXPOSED' && latest)) for (const { id } of record.signals) {
      const { patches } = ledgerOf(record, facts.signals.get(id));
      if (!events.some(e => e.signal === id && e.event.patchKeys.some(key => patches.includes(key)))) out.push({ code: 'exposure_event_missing', at: `${id}:${n}` });
    }
    const runs = new Set(events.flatMap(e => e.event.runs.map(run => canonical([run.date, run.productCommit, run.ordinal]))));
    if (runs.size > used.run!.maxRuns) out.push({ code: 'exposure_over_runs', at: String(n) });
  });
  return out;
}

function exposureProblems(v: View): Problem[] {
  const { record, target, facts } = v, out: Problem[] = [];
  const ancestry = (result: Ancestry, code: string, at: string) => { if (result !== 'yes') out.push({ code: result === 'no' ? code : 'history_unavailable', at }); };
  if (!record.landed) return [{ code: 'landed_missing', at: 'landed' }];
  ancestry(facts.containsLanded('HEAD'), 'landed_missing', 'landed.commit');
  // 祖先關係只證明提交存在於歷史中，不證明它就是驗收過的內容。
  const content = facts.landedContent();
  if (content && 'problem' in content) out.push(content.problem);
  else if (content && content.digest !== record.verifications[record.landed.verification - 1]?.digestAfter) out.push({ code: 'landed_content', at: 'landed.commit' });
  for (const name of ['scope', 'spec', 'level', 'root', 'expectations', 'exposure'] as const) if (facts.committed && !same(facts.committed[name], record[name])) out.push({ code: 'record_changed', at: name });
  const ledgers = record.signals.map(s => ({ ...s, ...ledgerOf(record, facts.signals.get(s.id)) }));
  for (const { id, exposures } of ledgers) for (const event of exposures) for (const run of event.runs) ancestry(facts.containsLanded(run.productCommit), 'exposure_commit', `${id}:${event.key}`);
  if (['AWAITING_EXPOSURE', 'EXPOSED', 'CONFIRMED', 'RECURRED'].includes(target)) {
    for (const { id, patches, patchKeys } of ledgers) if (!patches.some(key => patchKeys.includes(key))) out.push({ code: 'patch_event_missing', at: id });
    // effect 決定再現鎖怎麼計，commits 決定修補對應哪次落地；兩者都要與紀錄一致。
    for (const { id } of ledgers) {
      const mine = (facts.signals.get(id)?.events ?? []).flatMap(e => e.type === 'patch' && e.workPackage === record.id ? [e] : []);
      if (mine.some(e => e.effect !== effectOf(record.root) || !e.commits.includes(record.landed!.commit))) out.push({ code: 'patch_event_mismatch', at: id });
    }
  }
  out.push(...eachExposure(v));
  const recurred = ledgers.filter(l => l.exposures.some(e => e.eligible > 0 && e.recurred > 0));
  if (target === 'CONFIRMED') for (const l of ledgers) if (recurred.includes(l) || !l.exposures.some(e => e.eligible > 0)) out.push({ code: 'exposure_unconfirmed', at: l.id });
  if (target === 'RECURRED' && recurred.length === 0) out.push({ code: 'exposure_not_recurred', at: 'signals' });
  return out;
}

// ---------- 只附加 ----------

/** 已提交的 pending 呼叫只能填入結果；派單當時的內容不得改寫。 */
function filledCall(before: Call, after: Call): boolean {
  const fixed = ({ seq, role, startedAt, actor, specDigest, scopeDigest, policyDigest, bodyDigest, fallbackOf, priorOutcomeDisclosed, workspace }: Call) =>
    ({ seq, role, startedAt, actor, specDigest, scopeDigest, policyDigest, bodyDigest, fallbackOf, priorOutcomeDisclosed, before: workspace.before });
  return before.outcome === 'pending' && same(fixed(before), fixed(after));
}
function appendOnlyProblems(record: WorkRecord, facts: Facts): Problem[] {
  const { committed } = facts, out: Problem[] = [];
  const check = <T>(name: string, before: readonly T[], after: readonly T[], allowed: (a: T, b: T) => boolean = () => false) => before.forEach((item, i) => {
    const now = after[i];
    if (now === undefined || !(same(item, now) || allowed(item, now))) out.push({ code: 'append_only', at: `${name}.${i}` });
  });
  if (committed) {
    check('history', committed.history, record.history);
    check('calls', committed.calls, record.calls, filledCall);
    check('audits', committed.audits, record.audits);
    check('verifications', committed.verifications, record.verifications);
    check('authorizations', committed.authorizations, record.authorizations, (a, b) => a.consumedAt === null && same(a, { ...b, consumedAt: null }));
    check('exposures', committed.exposures, record.exposures);
    if (record.level > committed.level) out.push({ code: 'level_lowered', at: 'level' });
    // 換掉或移除訊號，就能避開它的鎖與帳本；任何狀態都不允許，包括阻塞中。
    const cited = new Map(record.signals.map(s => [s.id, s.patchKeys]));
    if (committed.signals.some(s => !cited.has(s.id) || s.patchKeys.some(key => !cited.get(s.id)!.includes(key)))) out.push({ code: 'record_changed', at: 'signals' });
    // 清空 landed 就能退回開發期，改寫它則會讓曝露對應到另一個提交，所以提交後任何狀態都不得再變。
    if (committed.landed && !same(committed.landed, record.landed)) out.push({ code: 'record_changed', at: 'landed' });
  }
  for (const { id } of record.signals) out.push(...ledgerRewrites(id, facts.committedEvents.get(id) ?? [], facts.signals.get(id)?.events ?? []));
  return out;
}
/** 帳本的 order 留有間隔，可在中間補記漏掉的事件；已提交的事件則必須原樣、依原順序保留。 */
export function ledgerRewrites(id: string, before: readonly unknown[], after: readonly unknown[]): Problem[] {
  const now = after.map(canonical);
  let next = 0;
  for (const event of before.map(canonical)) {
    const found = now.indexOf(event, next);
    if (found < 0) return [{ code: 'append_only', at: `${id}.events` }];
    next = found + 1;
  }
  return [];
}

// ---------- 入口 ----------

/**
 * `record` 是已轉移到 `target` 的紀錄（結構檢查已通過）。`entering` 為 false 表示它原本就在該狀態，只是重新檢查。
 */
export function gate(record: WorkRecord, facts: Facts, entering: boolean): Problem[] {
  const target = record.state, out = appendOnlyProblems(record, facts);
  // 阻塞也要查：若能趁阻塞填入並提交 landed，返回後就不再受開發期檢查。留空 landed 仍可隨時停下詢問。
  if (record.landed && !landedAfterAcceptance(record, facts.committed)) out.push({ code: 'landed_before_accepted', at: 'landed' });
  // 第一次填寫時須指向最後一筆驗收，而且它已隨驗收提交：填入後不再檢查驗收，後加的未檢查驗收不能用來代替。
  else if (record.landed && !facts.committed!.landed && (record.landed.verification !== record.verifications.length || record.landed.verification > facts.committed!.verifications.length)) {
    out.push({ code: 'landed_verification', at: 'landed.verification' });
  }
  // 停下來詢問使用者永遠可行；若要求不變量先成立，正是需要詢問的那些情況就無法停下。
  if (target === 'BLOCKED_USER' || target === 'SIGNAL' || target === 'TRIAGE' || (target === 'CLOSED_NO_CHANGE' && !record.root)) return out;
  for (const { id, patchKeys } of record.signals) {
    const signal = facts.signals.get(id);
    if (!signal) { out.push({ code: 'signal_missing', at: id }); continue; }
    const known = new Set(signal.events.flatMap(e => e.type === 'patch' ? [e.key] : []));
    if (patchKeys.some(key => !known.has(key))) out.push({ code: 'patch_key_missing', at: id });
  }
  const own = facts.workspace?.own ?? [];
  const v: View = {
    record, target, entering, facts, scopeDigest: record.scope && digestOf(record.scope),
    sensitive: record.scope !== null && classify(facts.policy, record.scope, own).sensitive,
    locked: record.signals.flatMap(s => { const signal = facts.signals.get(s.id); return signal && lockOf(signal, record.id).locked ? [[s.id, signal] as const] : []; })
  };
  out.push(...reviewProblems(v), ...orphanProblems(facts.signals.values(), new Map([[record.id, record]]), owner => owner === record.id));
  if (target === 'DESIGN') out.push(...lockRootProblems(v));
  const period = periodOf(record, facts.committed);
  if (period === 'development') out.push(...developmentProblems(v));
  if (period === 'exposure') out.push(...exposureProblems(v));
  return out;
}

/** 未通過的結果中，屬於「證據已失效」的碼，供 status 分類。 */
export const STALE_CODES: readonly string[] = ['design_audit_invalid', 'post_audit_invalid', 'verification_invalid', 'acceptance_stale', 'implement_stale', 'spec_changed'];
