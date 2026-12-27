// 工作包能否進入某個狀態（V29 §4.2–§4.3、§2.1、§3.5、§3.7）。
// 純函式：檔案、Git 與帳本的讀取都由 main.ts 先完成並以 Facts 傳入，這裡只判斷，不讀檔也不改寫紀錄。
// 每次都重新計算，不沿用紀錄裡「先前已通過」的說法。一次列出全部問題，避免逐項來回。
import { canonical, digestOf, PATH_ONLY, WORK_DIR } from './digest.js';
import type { Ancestry } from './git.js';
import { classifyPattern, firstChoice, ruleForFile, type Classification, type Level, type Policy, type SubstituteRole } from './policy.js';
import { designOf, effectOf, isAudit, lastAcceptance, lockOf, openBlockers, openFindings, State, type Audit, type Authorization, type Call, type FactName, type Signal, type WorkRecord } from './record.js';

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
  /** 原地改寫且政策已提交的單一試點檔。等價性仍須主控複檢。 */
  rewriteCandidate?: string;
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

/** 改寫既有內容的問題。收錄事實時，其他問題照列但仍寫入；這些則一律拒絕。 */
export const REWRITE_CODES: readonly string[] = ['append_only', 'record_changed', 'level_lowered', 'base_changed'];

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
export type Scope = NonNullable<WorkRecord['scope']>;
const isLevelA = (scope: Scope) => LEVEL_A.some(name => scope.facts[name] === 'yes');

interface Sensitivity { sensitive: boolean; problems: Problem[]; level: Level }
function classify(policy: Policy, scope: Scope, own: readonly string[]): Sensitivity {
  const problems: Problem[] = [], found: Classification[] = [];
  scope.write.forEach((pattern, i) => { const c = classifyPattern(policy, pattern); if (c) found.push(c); else problems.push({ code: 'path_unclassified', at: `scope.write.${i}` }); });
  for (const path of own) { const c = ruleForFile(policy, path); if (c) found.push(c); else problems.push({ code: 'path_unclassified', at: path }); }
  // 產品方法資產只在 B 級以上的路徑，聲明會修改它卻列為 C 級，兩者必有一項不實。
  const atLeastB = scope.facts.productMethodAssets === 'yes' || found.some(c => c.level === 'B');
  return { problems, sensitive: found.some(c => c.sensitive), level: isLevelA(scope) ? 'A' : atLeastB ? 'B' : 'C' };
}

/** 邊界事實能否據實寫成派單聲明。每個狀態的檢查與派單共用，因為 DESIGN 期間不執行開發期檢查。 */
export function factProblems(scope: Scope): Problem[] {
  const out: Problem[] = [], entries = Object.entries(scope.facts) as Array<[FactName, Scope['facts'][FactName]]>;
  for (const [name, value] of entries) if (value === 'unknown') out.push({ code: 'boundary_unknown', at: `scope.facts.${name}` });
  for (const name of UNSUPPORTED_FACTS) if (scope.facts[name] === 'yes') out.push({ code: 'boundary_unsupported', at: `scope.facts.${name}` });
  for (const [name, value] of entries) if (scope.factDetails.filter(d => d.fact === name).length !== (value === 'yes' ? 1 : 0)) out.push({ code: 'fact_detail', at: `scope.facts.${name}` });
  return out;
}
/**
 * F6 的事實條件，派單時存成快照。輸入只有當時的政策與範圍，不看工作區：
 * 工作區會繼續改變，日後就無法重算同一個答案。
 */
export const boundaryClear = (policy: Policy, scope: Scope): boolean =>
  Object.values(scope.facts).every(value => value === 'no') && (!scopeSensitive(policy, scope) || scope.boundaryRationale !== null);
/** 寫入範圍是否含敏感路徑，派單時同樣存成快照：替代審計者的資格以當時為準。 */
export const scopeSensitive = (policy: Policy, scope: Scope): boolean => classify(policy, scope, []).sensitive;

// ---------- 現況彙整 ----------

interface View {
  record: WorkRecord; target: State; entering: boolean; facts: Facts;
  scopeDigest: string | null; designDigest: string; sensitive: boolean; locked: ReadonlyArray<readonly [id: string, signal: Signal]>;
}
/** 上鎖的訊號。自己的修補與只涵蓋自己的確認不計。 */
export const lockedSignals = (record: WorkRecord, signals: ReadonlyMap<string, Signal>): View['locked'] =>
  record.signals.flatMap(s => { const signal = signals.get(s.id); return signal && lockOf(signal, record.id).locked ? [[s.id, signal] as const] : []; });
const viewOf = (record: WorkRecord, facts: Facts, entering: boolean): View => ({
  record, target: record.state, entering, facts, scopeDigest: record.scope && digestOf(record.scope), designDigest: digestOf(designOf(record)),
  sensitive: record.scope !== null && classify(facts.policy, record.scope, facts.workspace?.own ?? []).sensitive, locked: lockedSignals(record, facts.signals)
});
/** 三個摘要是否都等於目前值。引用過期內容的呼叫、審計與驗收不能作為證據。 */
const current = (v: View, x: { specDigest: string | null; scopeDigest: string; policyDigest: string }) =>
  x.specDigest === v.facts.specDigest && x.scopeDigest === v.scopeDigest && x.policyDigest === v.facts.policyDigest;

const needsDesignAudit = (v: View) => v.record.level !== 'C' || v.locked.length > 0;
const implementCalls = (record: WorkRecord) => record.calls.filter(call => call.role === 'implement');

type Digests = Pick<Call, 'specDigest' | 'scopeDigest' | 'policyDigest'>;
const digests = ({ specDigest, scopeDigest, policyDigest }: Digests) => [specDigest, scopeDigest, policyDigest];
/** 一次派單或一筆審計所對應的全部內容。`specPath` 分開列：只改檔名時摘要不變，但審計看的是另一個檔案。 */
type Basis = Digests & { designDigest: string; specPath: string | null };
const basisOf = (call: Call): Basis => ({ ...call, specPath: call.dispatch.specPath });
const sameBasis = (a: Basis, b: Basis) => same([...digests(a), a.designDigest, a.specPath], [...digests(b), b.designDigest, b.specPath]);
const currentBasis = (v: View): Basis =>
  ({ specDigest: v.facts.specDigest, scopeDigest: v.scopeDigest!, policyDigest: v.facts.policyDigest, designDigest: v.designDigest, specPath: v.record.spec?.path ?? null });

/** 每筆呼叫的級別。紀錄只存目前值；唯一可分辨的升級歷史是「沒有規格的 C 級」升為 B 級。 */
export const levelAt = (record: WorkRecord, call: Call): Level => record.level === 'B' && call.specDigest === null ? 'C' : record.level;

// ---------- 誰可以審 ----------

export interface Author { model: string; at: string }
/**
 * 不能審第 `seq` 筆呼叫所看內容的模型：設計者、先前全部實作者，以及較早審計記下的作者。
 * 中斷的實作也可能留下程式碼；主會話手寫的規格沒有設計呼叫，作者只出現在 `authors`。
 * 設計呼叫的範圍由呼叫端決定：判斷歷史時只看當時已有的，否則之後新增的設計會使當時合規的回退失效。
 */
export function authorsBefore(record: WorkRecord, seq: number, designs: readonly Call[] = designCalls(record, seq)): Author[] {
  return [...designs, ...implementCalls(record).filter(c => c.seq < seq)].map(c => ({ model: c.actor.model, at: `calls.${c.seq - 1}` }))
    .concat(record.audits.filter(a => a.callSeq < seq).flatMap(a => a.authors.map(model => ({ model, at: `audits.${a.id - 1}` }))));
}

/** 這筆審計呼叫所依據的替代授權；使用首選審計時為 null。結構檢查已確認引用成立。 */
const grantOf = (record: WorkRecord, call: Call): Authorization | null => call.dispatch.auditAuthorization === null ? null : record.authorizations[call.dispatch.auditAuthorization - 1]!;
const substituteOf = (record: WorkRecord, call: Call): Authorization['substitute'] => grantOf(record, call)?.substitute ?? null;

/** 名單中的替代者，以及順位比它高的審計設定；不在名單時為 undefined。 */
export function rankOf(policy: Policy, actor: Call['actor']): { sensitive: boolean; higher: Array<{ role: 'audit' | SubstituteRole; actor: Call['actor'] }> } | undefined {
  const index = policy.auditSubstitutes.findIndex(entry => same(policy.roles[entry.role], actor));
  return index < 0 ? undefined : { sensitive: policy.auditSubstitutes[index]!.sensitive, higher: (['audit', ...policy.auditSubstitutes.slice(0, index).map(entry => entry.role)] as const).map(role => ({ role, actor: policy.roles[role] })) };
}
/** 替代者在某一版政策與某一份級別、敏感判斷下的資格。授權只解除「必須是首選」，不能放寬名單與範圍。 */
export function substituteProblems(record: Pick<WorkRecord, 'calls'>, policy: Policy, { actor, after }: Pick<NonNullable<Authorization['substitute']>, 'actor' | 'after'>, work: { level: Level; sensitive: boolean }): string[] {
  const rank = rankOf(policy, actor), broke = after === null ? undefined : record.calls[after - 1];
  if (!rank || (broke && isAudit(broke.role) && !rank.higher.some(h => sameModel(h.actor, broke.actor)))) return ['audit_substitute_unlisted'];
  return !rank.sensitive && (work.level !== 'B' || work.sensitive) ? ['audit_substitute_scope'] : [];
}
const dispatchedWork = ({ dispatch }: Call) => ({ level: dispatch.level, sensitive: dispatch.scopeSensitive });

/** 每個階段最後一筆已收錄的審計若由替代者完成，列出它與授權來源；供 status 揭露。 */
export function substituteAudits(record: WorkRecord): Array<{ phase: Audit['phase']; model: string; reason: NonNullable<Authorization['substitute']>['reason']; authorization: number; grantedBy: Authorization['grantedBy'] }> {
  return PHASES.flatMap(phase => {
    const audit = lastAudit(record, phase), grant = audit && grantOf(record, record.calls[audit.callSeq - 1]!), used = grant?.substitute;
    return used ? [{ phase, model: used.actor.model, reason: used.reason, authorization: grant.id, grantedBy: grant.grantedBy }] : [];
  });
}

/**
 * 一筆審計對 `expected` 的內容是否有效；空清單表示有效。目前的審計與回退當時的審計共用這一份條件，
 * 差別只在對準哪一份內容、用哪一版政策，以及要列入作者的設計呼叫。替代者的資格一律以派單當時的快照判斷；
 * `now` 是目前的級別與敏感判斷，只有目前的審計才需要。
 */
function auditFaults(record: WorkRecord, audit: Audit, input: { expected: Basis; policy: Policy; authors: readonly string[]; now?: { level: Level; sensitive: boolean } }): string[] {
  const call = record.calls[audit.callSeq - 1]!, substitute = substituteOf(record, call), role = substitute?.actor ?? input.policy.roles.audit, authors = new Set(audit.authors.map(norm)), out: string[] = [];
  if (input.expected.specDigest === null || !same(digests(audit), digests(input.expected))) out.push('digest');
  if (audit.designDigest !== input.expected.designDigest) out.push('design');
  if (call.dispatch.specPath !== input.expected.specPath) out.push('path');
  if (norm(audit.reviewer) !== norm(role.model) || norm(call.actor.model) !== norm(audit.reviewer)) out.push('reviewer');
  if (!same(call.actor, role)) out.push('actor');
  if (substitute) for (const code of new Set([dispatchedWork(call), ...(input.now ? [input.now] : [])].flatMap(work => substituteProblems(record, input.policy, substitute, work)))) out.push(code === 'audit_substitute_scope' ? 'substitute' : 'authorization');
  if (input.authors.some(model => !authors.has(norm(model)))) out.push('authors');
  if (call.outcome !== 'completed' || call.designDigest !== audit.designDigest || !same(digests(call), digests(audit))) out.push('call');
  if (audit.phase === 'design' && designCalls(record, audit.callSeq).some(c => c.endedAt === null || c.endedAt > call.startedAt)) out.push('order');
  if (openBlockers(record.audits.slice(0, audit.id), audit.phase).length > 0) out.push('blocker');
  return out;
}
const designCalls = (record: WorkRecord, before = Infinity) => record.calls.filter(c => c.role === 'design' && c.seq < before);
export const lastAudit = (record: WorkRecord, phase: Audit['phase'], before = Infinity) => record.audits.filter(a => a.phase === phase && a.callSeq < before).at(-1);

/**
 * 已派出但還沒有對應審計紀錄的審計類呼叫：`pending`，或 `completed` 而沒有任何 `audits[].callSeq` 指向它。
 * 只看最後一筆已收錄的審計，較早的有效審計就會蓋過結果可能不利的這一筆。
 */
export function unrecordedAudits(record: WorkRecord, roles: ReadonlyArray<'audit' | 'review'>, before = Infinity): Call[] {
  const recorded = new Set(record.audits.map(audit => audit.callSeq));
  return record.calls.filter(c => c.seq < before && roles.some(role => role === c.role) && (c.outcome === 'pending' || (c.outcome === 'completed' && !recorded.has(c.seq))));
}
/** 「已取得」的審計意見是否處理完，與審計是否「必要」無關：自願做的審計也可能指出真正的 blocker。 */
function unsettledAudits(record: WorkRecord, phases: ReadonlyArray<Audit['phase']>): Problem[] {
  return [
    ...unrecordedAudits(record, phases.map(phase => phase === 'design' ? 'audit' : 'review')).map(c => ({ code: 'audit_unrecorded', at: `calls.${c.seq - 1}` })),
    ...phases.filter(phase => openBlockers(record.audits, phase).length > 0).map(phase => ({ code: phase === 'design' ? 'design_audit_invalid' : 'post_audit_invalid', at: 'blocker' }))
  ];
}
const PHASES = ['design', 'post_implementation'] as const;

/** 最近一筆該階段審計對目前內容的問題。 */
function auditProblems(v: View, phase: Audit['phase'], extraAuthors: readonly string[] = []): string[] {
  const { record, facts } = v, audit = lastAudit(record, phase);
  if (!audit) return ['missing'];
  // 目前的審計要看全部設計呼叫：審計之後的設計也會改變它所看的內容。
  return auditFaults(record, audit, { expected: currentBasis(v), policy: facts.policy, authors: [...authorsBefore(record, audit.callSeq, designCalls(record)).map(a => a.model), ...extraAuthors], now: { level: record.level, sensitive: v.sensitive } });
}

// ---------- 每一筆實作呼叫 ----------

/**
 * 這筆回退派單時，所引用的設計審計是否完整有效。之後補上的審計不能追認較早的回退。
 * 是否必須有審計也以派單當時為準：日後才上鎖或解鎖，都不改變當時的派單是否合規。
 */
function auditedBefore(record: WorkRecord, call: Call, policy: Policy): boolean {
  const { auditRequired, audit: id } = call.dispatch, audit = id === null ? undefined : record.audits[id - 1];
  if (!audit) return !auditRequired;
  if (!endedBefore(record.calls[audit.callSeq - 1]!, call)) return false;
  return auditFaults(record, audit, { expected: basisOf(call), policy, authors: authorsBefore(record, audit.callSeq).map(a => a.model) }).length === 0;
}
/** 時間只到秒，同一秒視為合法的交接。 */
const endedBefore = (earlier: Call, later: Call) => earlier.endedAt !== null && earlier.endedAt <= later.startedAt;

/** 模型身份只看 provider 與型號：改 options 或換一版政策，仍是同一個已經拒絕過的模型。 */
export const sameModel = (a: Call['actor'], b: Call['actor']) => norm(a.provider) === norm(b.provider) && norm(a.model) === norm(b.model);
/**
 * 較早的呼叫是否屬於同一工作。只有內容已不同「而且」兩次派單之間進入過 DESIGN，才算新的工作；
 * 否則改一個字或空走一次設計，就能繞過先前的拒絕。以 `history` 的位置判斷，因為同一秒內的先後無法由時間分辨。
 */
type Dispatched = Pick<Call, 'specDigest' | 'scopeDigest'> & { dispatch: Pick<Call['dispatch'], 'historyLength'> };
export function sameWork(record: WorkRecord, earlier: Dispatched, later: Dispatched): boolean {
  const unchanged = earlier.specDigest === later.specDigest && earlier.scopeDigest === later.scopeDigest;
  return unchanged || !record.history.slice(earlier.dispatch.historyLength, later.dispatch.historyLength).some(h => h.to === 'DESIGN');
}
const REFUSED: readonly Call['outcome'][] = ['safety_refusal', 'unknown'];

/** 中斷是否改變了模型設定；改變時回退需要 `settings` 授權。 */
export const settingsKept = (origin: Call): boolean => ['none', 'not_accepted'].includes(origin.settings.switchPrompt) && origin.settings.globalConfigChanged === 'no';

/**
 * 回退呼叫不符合的條件碼（F1–F11）。使用者授權只能放行 F4 與 F6 中允許的部分。
 * `policy` 是這筆呼叫當時的政策；事實條件一律採用派單時的快照，範圍日後改變也不影響判斷。
 */
export function fallbackProblems(record: WorkRecord, call: Call, input: { policy: Policy; designAuditValid: boolean }): string[] {
  const { policy } = input, origin = record.calls[call.fallbackOf! - 1]!, level = levelAt(record, call), out: string[] = [];
  // 只採用派單時選取並消耗的授權；在全部授權中尋找相符的一筆，會讓事後補上或留作他用的授權也算數。
  const waived = (item: 'boundary' | 'settings') => call.dispatch.fallbackAuthorizations.map(id => record.authorizations[id - 1]!).some(a => a.kind === 'fallback' && a.covers.includes(item)
    && a.binds.callSeq === call.fallbackOf && a.binds.specDigest === call.specDigest && a.binds.scopeDigest === call.scopeDigest
    && origin.endedAt !== null && origin.endedAt <= a.at && a.consumedAt !== null && a.at <= a.consumedAt && a.consumedAt <= call.startedAt);
  // 必須是最近一筆實作：否則可以跳過較晚的越界或拒絕，引用較早的服務故障。
  const latest = implementCalls(record).filter(c => c.seq < call.seq).at(-1);
  if (origin.role !== 'implement' || origin.seq !== latest?.seq || levelAt(record, origin) !== level || !same(origin.actor, firstChoice(policy, level))) out.push('F1');
  if (!['service_failure', 'safety_refusal', 'unknown'].includes(origin.outcome) || origin.outcomeEvidence === null) out.push('F2');
  if ((origin.termination !== 'ended' && origin.termination !== 'cancel_confirmed') || !endedBefore(origin, call)) out.push('F3');
  if (!settingsKept(origin) && !waived('settings')) out.push('F4');
  if (!['clean', 'reverted'].includes(origin.workspace.residue ?? '') || origin.workspace.before !== origin.workspace.after || origin.workspace.after !== call.workspace.before) out.push('F5');
  if (!input.designAuditValid || (!call.dispatch.boundaryClear && !waived('boundary'))) out.push('F6');
  if (!sameBasis(basisOf(origin), basisOf(call)) || origin.bodyDigest !== call.bodyDigest) out.push('F7');
  if (record.calls.some(c => c.seq !== call.seq && c.fallbackOf === call.fallbackOf)) out.push('F8');
  const target = policy.roles[policy.fallback.to];
  // 只看較早的呼叫：逐筆檢查時，較晚的拒絕不應使先前合規的回退失效。
  if (record.calls.some(c => c.seq < call.seq && sameModel(c.actor, target) && sameWork(record, c, call) && [...REFUSED, 'scope_violation'].includes(c.outcome))) out.push('F9');
  if (!same(call.actor, target)) out.push('F10');
  if (!call.priorOutcomeDisclosed) out.push('F11');
  return out;
}

/**
 * 拒絕之後停止，服務故障只以相同設定重試一次（V31 §2.1）。都只看較早的呼叫，並以工作與模型身份判斷；
 * 後續完成不清除拒絕，否則換一次回退就能再問同一個模型。
 */
function retryProblems(record: WorkRecord, call: Call, policy: Policy | undefined): string[] {
  const out: string[] = [], earlier = record.calls.filter(c => c.seq < call.seq && sameWork(record, c, call)), refused = earlier.filter(c => REFUSED.includes(c.outcome));
  const target = policy?.roles[policy.fallback.to];
  if (earlier.some(c => c.outcome === 'scope_violation')) out.push('scope_refused');
  if (refused.some(c => c.fallbackOf !== null || (target !== undefined && sameModel(c.actor, target)))) out.push('fallback_refused');
  if (call.fallbackOf === null && refused.some(c => sameModel(c.actor, call.actor))) out.push('retry_refused');
  const writers = earlier.filter(c => c.role === 'implement'), broken = writers.findLastIndex(c => c.outcome !== 'service_failure');
  // 首選與回退各算各的：回退故障不中斷首選的計數，也不用來比較首選的設定。
  const failures = writers.slice(broken + 1).filter(c => (c.fallbackOf === null) === (call.fallbackOf === null));
  if (failures.some(c => !same(c.actor, call.actor))) out.push('retry_settings');
  if (failures.length >= 2) out.push('retry_exhausted');
  return out;
}

/** 派單快照與可重算的部分是否相同。範圍已改變時，當時的事實無從重算，只採用快照。 */
function snapshotKept(v: View, call: Call, policy: Policy | undefined): boolean {
  const { record } = v, { dispatch } = call;
  if (policy && call.scopeDigest === v.scopeDigest && (dispatch.boundaryClear !== boundaryClear(policy, record.scope!) || dispatch.scopeSensitive !== scopeSensitive(policy, record.scope!))) return false;
  // 級別屬於 designDigest，不屬於 scopeDigest：範圍不變時也能升級，只看範圍會把合法的歷史呼叫判為不符。
  if (call.designDigest === v.designDigest && dispatch.level !== record.level) return false;
  return call.role !== 'implement' || (dispatch.audit === (lastAudit(record, 'design', call.seq)?.id ?? null) && (dispatch.auditRequired || levelAt(record, call) === 'C'));
}

/**
 * 政策分流只放行沒有爭議的改派：角色在審計池內、作者衝突能由紀錄證實、同一工作沒有審計被拒或結果不明，
 * 而且同一工作、階段與模型沒有用過別的授權編號。以派單當時的政策與較早的呼叫判斷，之後的事件不回頭影響。
 */
export function routeProblems(record: WorkRecord, call: Call, policy: Policy, reason: NonNullable<Authorization['substitute']>['reason']): string[] {
  const out: string[] = [], earlier = record.calls.filter(c => c.seq < call.seq && isAudit(c.role) && sameWork(record, c, call));
  const role = policy.auditSubstitutes.find(entry => same(policy.roles[entry.role], call.actor))?.role;
  if (!role || !policy.quotaRouting?.auditPool.includes(role)) out.push('audit_route_pool');
  if (reason === 'author_conflict' && !authorsBefore(record, call.seq).some(a => norm(a.model) === norm(policy.roles.audit.model))) out.push('audit_route_author');
  if (earlier.some(c => REFUSED.includes(c.outcome))) out.push('audit_route_refused');
  if (earlier.some(c => c.role === call.role && sameModel(c.actor, call.actor) && c.dispatch.auditAuthorization !== call.dispatch.auditAuthorization)) out.push('audit_route_duplicate');
  return out;
}

/** 每一筆審計呼叫派單時是否允許，包括未收錄、未完成與失敗的；`auditFaults()` 只看最後一筆已收錄的。 */
function auditCallProblems(record: WorkRecord, call: Call, policy: Policy | undefined): string[] {
  const out: string[] = [], grant = grantOf(record, call), substitute = grant?.substitute;
  if (!policy) out.push('call_policy_unknown');
  if (authorsBefore(record, call.seq).some(a => norm(a.model) === norm(call.actor.model))) out.push('audit_self');
  if (policy && substitute) out.push(...substituteProblems(record, policy, substitute, dispatchedWork(call)));
  if (policy && substitute && grant?.grantedBy === 'policy') out.push(...routeProblems(record, call, policy, substitute.reason));
  if (policy && !substitute && !same(call.actor, policy.roles.audit)) out.push('authorization_missing');
  return out;
}

/**
 * 派單是否允許，對每一筆呼叫檢查，包括未完成與已被取代的。
 * 派單已經發生，後面再有合規的實作也不能抵銷；只看最後一筆就會漏掉。
 */
function dispatchProblems(v: View, needsAuthorization: boolean): Problem[] {
  const { record, target, facts } = v, out: Problem[] = [], last = implementCalls(record).at(-1);
  for (const call of record.calls) {
    const at = `calls.${call.seq - 1}`, policy = facts.policies.get(call.policyDigest);
    if (!snapshotKept(v, call, policy)) out.push({ code: 'dispatch_mismatch', at });
    if (isAudit(call.role)) for (const code of auditCallProblems(record, call, policy)) out.push({ code, at });
    if (call.role !== 'implement') continue;
    if (!policy) out.push({ code: 'call_policy_unknown', at });
    else if (call.fallbackOf !== null) {
      for (const code of fallbackProblems(record, call, { policy, designAuditValid: auditedBefore(record, call, policy) })) out.push({ code: 'fallback_invalid', at: `${at}:${code}` });
    }
    // 升級之前的歷史呼叫可以留在紀錄中，但不論是首選或回退，都不能當成升級後的成果。
    const outdated = IMPLEMENTED.includes(target) && call === last && levelAt(record, call) !== record.level;
    if (outdated || (policy && call.fallbackOf === null && !same(call.actor, firstChoice(policy, levelAt(record, call))))) out.push({ code: 'implement_actor', at });
    for (const code of retryProblems(record, call, policy)) out.push({ code, at });
    // 引用錯誤的授權由結構層拒絕，這裡只看有沒有引用。
    if (needsAuthorization && call.scopeDigest === v.scopeDigest && call.dispatch.boundaryAuthorization === null) out.push({ code: 'authorization_late', at });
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
  // 前者不讀內容，無法證明其中改了什麼；後者不在驗收摘要內，實作者就能改寫自己的紀錄而不被發現。
  scope.write.forEach((pattern, i) => { if (intersects(PATH_ONLY, pattern) || intersects(`${WORK_DIR}/**`, pattern)) out.push({ code: 'scope_unsupported', at: `scope.write.${i}` }); });
  out.push(...problems);
  if (record.level > level) out.push({ code: 'level_too_low', at: 'level' });
  if (record.level === 'C') for (const path of facts.workspace?.testsReduced ?? []) {
    if (path === facts.workspace?.rewriteCandidate && scope.write.length === 1 && scope.write[0] === path) continue;
    out.push({ code: 'test_removal_needs_b', at: path });
  }
  out.push(...factProblems(scope));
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

/**
 * 設計審計（或它所確認的原審計）對 root.lock 有已處置的意見。其他審計者提出而仍未解決的意見，不能由這一位否決。
 * 未解決的意見要看全部設計審計：`confirms` 可以指向更早的審計，只看到那一筆為止會漏掉中間別人提出的意見。
 */
function hasLockOpinion(record: WorkRecord): boolean {
  for (let audit = record.audits.filter(a => a.phase === 'design').at(-1); audit; audit = record.audits.find(a => a.id === audit!.confirms)) {
    const opinion = audit.findings.filter(f => f.ref === 'root.lock').at(-1);
    if (opinion) return (opinion.disposition === 'fixed' || opinion.disposition === 'rejected')
      && [...openFindings(record.audits, 'design', f => f.ref === 'root.lock').values()].every(by => by === norm(audit!.reviewer));
  }
  return false;
}

function implementProblems(v: View): Problem[] {
  const { record, facts } = v, call = implementCalls(record).at(-1), out: Problem[] = [];
  if (!call || call.outcome !== 'completed') return [{ code: 'implement_incomplete', at: 'calls' }];
  const at = `calls.${call.seq - 1}`, audit = lastAudit(record, 'design');
  // 未上鎖的 C 級沒有審計可以失效，所以根源結論與規格檔也在這裡核對。
  if (!sameBasis(basisOf(call), currentBasis(v))) out.push({ code: 'implement_stale', at });
  // 否則可以先實作，再補一份審計來湊齊條件。
  if (needsDesignAudit(v) && !(audit && audit.callSeq < call.seq && endedBefore(record.calls[audit.callSeq - 1]!, call))) out.push({ code: 'implement_before_audit', at });
  for (const path of facts.workspace?.own ?? []) if (!record.scope!.write.some(pattern => covers(pattern, path))) out.push({ code: 'scope_changed', at: path });
  return out;
}

/** 最後一筆驗收能否作為目前內容的證據。`verify` 寫入結果時也用這一份，因為 gate 在 VERIFY 還不執行它。 */
export function verificationProblems(record: WorkRecord, facts: Facts): Problem[] {
  const v = viewOf(record, facts, false), last = record.verifications.at(-1);
  if (!last) return [{ code: 'verification_invalid', at: 'missing' }];
  const out: Problem[] = [], bad = (at: string) => out.push({ code: 'verification_invalid', at });
  if (last.exitCode !== 0) bad('exitCode');
  if (last.command !== facts.policy.acceptance) bad('command');
  if (!current(v, last)) bad('digest');
  if (last.implementSeq !== implementCalls(record).filter(c => c.outcome === 'completed').at(-1)?.seq) bad('implementSeq');
  const done = implementCalls(record).at(-1);
  if (done && (done.endedAt === null || last.startedAt < done.endedAt)) bad('order');
  if (last.digestBefore !== last.digestAfter) bad('changed_while_running');
  if (last.digestAfter !== facts.workspace?.acceptance) out.push({ code: 'acceptance_stale', at: `verifications.${last.id - 1}` });
  // 相同內容先失敗後通過，原因就不在內容。沒有說明時，後一筆會蓋過失敗。失敗那次若執行中內容已變，不能這樣推論。
  const unexplained = record.verifications.slice(0, -1).some(x => x.exitCode !== 0 && x.digestBefore === x.digestAfter && x.digestAfter === last.digestBefore && x.digestAfter === last.digestAfter && same(digests(x), digests(last)));
  if (last.exitCode === 0 && last.flakes.length === 0 && unexplained) out.push({ code: 'flake_missing', at: `verifications.${last.id - 1}` });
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

/**
 * 審計者不符而沒有授權時，若同一筆呼叫已由「目前的審計」或引用它的回退（F6）回報，就不再重複。
 * 其餘呼叫沒有別的檢查會看到，必須保留。
 */
function withoutRepeats(record: WorkRecord, found: readonly Problem[]): Problem[] {
  const has = (code: string, ...at: string[]) => found.some(p => p.code === code && at.includes(p.at ?? ''));
  const told = new Set([
    ...PHASES.filter(phase => has(phase === 'design' ? 'design_audit_invalid' : 'post_audit_invalid', 'reviewer', 'actor')).map(phase => lastAudit(record, phase)?.callSeq),
    ...record.calls.filter(c => c.dispatch.audit !== null && has('fallback_invalid', `calls.${c.seq - 1}:F6`)).map(c => record.audits[c.dispatch.audit! - 1]!.callSeq)
  ].map(seq => `calls.${(seq ?? 0) - 1}`));
  return found.filter(p => p.code !== 'authorization_missing' || !told.has(p.at ?? ''));
}

function developmentProblems(v: View): Problem[] {
  const { record, target } = v, out = invariantProblems(v);
  // 訊號可能在 READY 之後才因其他工作包而上鎖，所以每個狀態都重查，不只在進入時。
  out.push(...lockRootProblems(v));
  if (AUDITED.includes(target) && v.locked.length > 0 && !hasLockOpinion(record)) out.push({ code: 'lock_audit_opinion', at: 'audits' });
  if (BASELINE_FIXED.includes(target)) for (const entry of record.base!.entries) if (record.scope!.write.some(pattern => covers(pattern, entry.path))) out.push({ code: 'baseline_overlap', at: entry.path });
  if (IMPLEMENTED.includes(target)) out.push(...implementProblems(v));
  if (AUDITED.includes(target)) out.push(...unsettledAudits(record, target === 'ACCEPTED_OFFLINE' ? PHASES : ['design']));
  if (target === 'POST_AUDIT' || target === 'ACCEPTED_OFFLINE') out.push(...verificationProblems(record, v.facts));
  if (target === 'ACCEPTED_OFFLINE') out.push(...postAuditProblems(v));
  return withoutRepeats(record, out);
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
  const fixed = ({ seq, role, startedAt, actor, specDigest, scopeDigest, policyDigest, designDigest, bodyDigest, dispatch, fallbackOf, priorOutcomeDisclosed, workspace }: Call) =>
    ({ seq, role, startedAt, actor, specDigest, scopeDigest, policyDigest, designDigest, bodyDigest, dispatch, fallbackOf, priorOutcomeDisclosed, before: workspace.before });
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
  // 同一項不成立可能由兩個檢查發現（例如必要審計的完整有效性與未解決 blocker），只報一次。
  const seen = new Set<string>();
  return check(record, facts, entering).filter(({ code, at }) => { const id = `${code}:${at ?? ''}`; return !seen.has(id) && seen.add(id); });
}
function check(record: WorkRecord, facts: Facts, entering: boolean): Problem[] {
  const target = record.state, out = appendOnlyProblems(record, facts);
  // 阻塞也要查：若能趁阻塞填入並提交 landed，返回後就不再受開發期檢查。留空 landed 仍可隨時停下詢問。
  if (record.landed && !landedAfterAcceptance(record, facts.committed)) out.push({ code: 'landed_before_accepted', at: 'landed' });
  // 第一次填寫時須指向最後一筆驗收，而且它已隨驗收提交：填入後不再檢查驗收，後加的未檢查驗收不能用來代替。
  else if (record.landed && !facts.committed!.landed && (record.landed.verification !== record.verifications.length || record.landed.verification > facts.committed!.verifications.length)) {
    out.push({ code: 'landed_verification', at: 'landed.verification' });
  }
  // 填入 landed 之後不再執行開發期檢查，所以第一次填入時，已派出或已收錄的審計都要處理完。
  if (record.landed && !facts.committed?.landed) out.push(...unsettledAudits(record, PHASES));
  // 停下來詢問使用者永遠可行；若要求不變量先成立，正是需要詢問的那些情況就無法停下。
  if (target === 'BLOCKED_USER' || target === 'SIGNAL' || target === 'TRIAGE' || (target === 'CLOSED_NO_CHANGE' && !record.root)) return out;
  for (const { id, patchKeys } of record.signals) {
    const signal = facts.signals.get(id);
    if (!signal) { out.push({ code: 'signal_missing', at: id }); continue; }
    const known = new Set(signal.events.flatMap(e => e.type === 'patch' ? [e.key] : []));
    if (patchKeys.some(key => !known.has(key))) out.push({ code: 'patch_key_missing', at: id });
  }
  const v = viewOf(record, facts, entering);
  out.push(...reviewProblems(v), ...orphanProblems(facts.signals.values(), new Map([[record.id, record]]), owner => owner === record.id));
  if (target === 'DESIGN') out.push(...lockRootProblems(v));
  const period = periodOf(record, facts.committed);
  if (period === 'development') out.push(...developmentProblems(v));
  if (period === 'exposure') out.push(...exposureProblems(v));
  return out;
}

/** 未通過的結果中，屬於「證據已失效」的碼，供 status 分類。 */
export const STALE_CODES: readonly string[] = ['design_audit_invalid', 'post_audit_invalid', 'verification_invalid', 'acceptance_stale', 'implement_stale', 'spec_changed'];
