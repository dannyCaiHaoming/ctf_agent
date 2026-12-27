// 工作包紀錄與訊號帳本的結構（V29 §12）。只看得到單一檔案：需要 Git、帳本或目前工作區的檢查在 gate.ts。
// 錯誤訊息都是固定碼，不含欄位內容，因為紀錄可能誤填不該外流的文字。
import { z } from 'zod';
import { posix } from 'node:path';

// 匯出的子結構供 record-input.ts 重用：輸入檔與紀錄對同一欄位只有一種寫法。
export const text = z.string().trim().min(1).max(2000);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const commit = z.string().regex(/^[0-9a-f]{40}$/);
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);  // Git 物件編號
const at = z.string().datetime({ precision: 0 });       // UTC 到秒，例如 2026-12-25T00:00:00Z；固定長度，所以可直接比較字串
export const count = z.number().int().nonnegative();
export const wpId = z.string().regex(/^WP-\d{8}-\d{2}$/);
export const sigId = z.string().regex(/^SIG-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const key = z.string().regex(/^[A-Za-z0-9.-]+\/[a-z0-9-]+$/);  // <設計編號或工作包編號>/<短名>
// normalize('.') 與 normalize('apps/') 都等於自身，所以 '.' 與結尾斜線要另外拒絕；'./**'、'apps//**' 去掉 '/**' 後也由此擋下。
const isPath = (p: string) => p !== '' && p !== '.' && !p.startsWith('/') && !p.endsWith('/') && !/[\\*?\0]/.test(p)
  && posix.normalize(p) === p && p.split('/')[0] !== '..';
export const file = z.string().refine(isPath);
const pattern = z.string().refine(p => isPath(p.endsWith('/**') ? p.slice(0, -3) : p));  // 只收精確檔案或 dir/**
const evidence = z.object({ text, refs: z.array(text) }).strict();
// 沒有新證據只有 null 一種寫法；空的 refs 會看起來像有證據。
const newEvidence = z.object({ text, refs: z.array(text).min(1) }).strict().nullable();
const effect = z.enum(['changes_default', 'opt_in', 'adds_visibility', 'none']);
const rootClass = z.enum(['implementation_error', 'premise_expired', 'design_direction', 'external_gap', 'insufficient_evidence']);
const fact = z.enum(['no', 'yes', 'unknown']);
const factName = z.enum(['boundaryChange', 'productMethodAssets', 'network', 'targetContact', 'challengeMaterials', 'realModelCalls', 'containers', 'credentials', 'realRun']);
export type FactName = z.infer<typeof factName>;
const unique = (xs: readonly unknown[]) => new Set(xs).size === xs.length;
const norm = (name: string) => name.trim().toLowerCase();

export const State = z.enum(['SIGNAL', 'TRIAGE', 'ROOT_REVIEW', 'DESIGN', 'AUDIT', 'READY', 'IMPLEMENT', 'VERIFY', 'POST_AUDIT', 'ACCEPTED_OFFLINE',
  'AWAITING_EXPOSURE', 'EXPOSED', 'CONFIRMED', 'RECURRED', 'OBSERVE_ONLY', 'EXTERNAL_GAP', 'CLOSED_NO_CHANGE', 'BLOCKED_USER']);
export type State = z.infer<typeof State>;

export const EDGES: Readonly<Record<State, readonly State[]>> = {
  SIGNAL: ['TRIAGE'], TRIAGE: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'],
  ROOT_REVIEW: ['DESIGN', 'OBSERVE_ONLY', 'EXTERNAL_GAP', 'CLOSED_NO_CHANGE'],
  DESIGN: ['AUDIT', 'READY', 'ROOT_REVIEW'], AUDIT: ['READY', 'DESIGN'], READY: ['IMPLEMENT', 'DESIGN'],
  IMPLEMENT: ['VERIFY', 'DESIGN'], VERIFY: ['POST_AUDIT', 'ACCEPTED_OFFLINE', 'IMPLEMENT', 'DESIGN'],
  POST_AUDIT: ['ACCEPTED_OFFLINE', 'IMPLEMENT', 'DESIGN'], ACCEPTED_OFFLINE: ['AWAITING_EXPOSURE', 'VERIFY', 'IMPLEMENT', 'DESIGN'],
  AWAITING_EXPOSURE: ['EXPOSED'], EXPOSED: ['CONFIRMED', 'RECURRED', 'AWAITING_EXPOSURE'],
  OBSERVE_ONLY: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'], EXTERNAL_GAP: ['ROOT_REVIEW', 'CLOSED_NO_CHANGE'],
  CONFIRMED: [], RECURRED: [], CLOSED_NO_CHANGE: [], BLOCKED_USER: ['DESIGN', 'CLOSED_NO_CHANGE']   // 另可回到 blocked.from
};

/** 最近一次通過驗收的位置；由阻塞返回只是回到原處，不是新的驗收。沒有時為 -1。 */
export const lastAcceptance = (history: ReadonlyArray<{ from: State | null; to: State }>): number =>
  history.findLastIndex(h => h.to === 'ACCEPTED_OFFLINE' && h.from !== 'BLOCKED_USER');

const root = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('brief'), class: z.literal('implementation_error'), premise: evidence, mismatch: evidence, effect }).strict(),
  z.object({
    mode: z.literal('full'), class: rootClass,
    answers: z.object({ phenomenon: evidence, origin: evidence, rationale: evidence, premise: evidence, patchHistory: evidence, alternatives: evidence }).strict(),
    options: z.array(z.object({ id: text, kind: z.enum(['keep', 'replace', 'remove', 'other']), effect, reason: text }).strict()).min(3),
    chosen: text.nullable(), newEvidence, lockRationale: text.nullable()
  }).strict()
]);
/** 這次修補改變了什麼：簡查直接填寫，完整審查取自選定方案。尚未選定時為 undefined。 */
export const effectOf = (r: z.infer<typeof root> | null) => r === null ? undefined : r.mode === 'brief' ? r.effect : r.options.find(option => option.id === r.chosen)?.effect;

const base = z.object({
  commit, capturedAt: at,
  // listed 是只計路徑、不讀內容的檔案，所以沒有物件編號。
  entries: z.array(z.object({ path: file, tracked: z.boolean(), kind: z.enum(['file', 'listed', 'deleted']), executable: z.boolean(), oid: oid.nullable() }).strict()
    .refine(e => (e.kind === 'file') === (e.oid !== null)))
}).strict();

const scope = z.object({
  write: z.array(pattern).min(1), read: z.array(pattern), forbidden: z.array(pattern),
  taskKind: z.enum(['architecture', 'tooling', 'process_docs', 'readonly_analysis', 'data_processing', 'deploy_script']),
  facts: z.object({ boundaryChange: fact, productMethodAssets: fact, network: fact, targetContact: fact, challengeMaterials: fact,
    realModelCalls: fact, containers: fact, credentials: fact, realRun: fact }).strict(),
  // 值為 yes 的事實各有一筆實際涉及的內容。缺少或多出由 gate 檢查，讓草稿仍可計算摘要。
  factDetails: z.array(z.object({ fact: factName, detail: text }).strict()),
  boundaryRationale: text.nullable()
}).strict();

const level = z.enum(['A', 'B', 'C']);
const phase = z.enum(['design', 'post_implementation']);
export const actor = z.object({ provider: text, model: text, options: z.record(z.string(), z.string()) }).strict();
export const authorizationKind = z.enum(['boundary_change', 'fallback', 'real_run', 'audit_substitute']);
export const substituteReason = z.enum(['quota', 'unavailable', 'safety_refusal']);
/** 政策分流的理由。安全拒絕要停下回報使用者，所以不在其中；作者衝突只能由紀錄證實。 */
export const routeReason = z.enum(['quota', 'unavailable', 'author_conflict']);
/** 由誰代替首選審計。`after` 是較高順位審計者中斷的呼叫；沒有派出過則為 null。 */
const substitute = z.object({ phase, actor, reason: z.enum([...substituteReason.options, 'author_conflict']), after: count.positive().nullable() }).strict();
export const covers = z.array(z.enum(['boundary', 'settings']));
export const runGrant = z.object({ purpose: text, object: text, environment: text, provider: text, model: text, tokenBudget: count.positive(), maxRuns: count.positive() }).strict();
const authorization = z.object({
  id: count.positive(), kind: authorizationKind, at, grantedBy: z.enum(['user', 'policy']), evidence: text,
  binds: z.object({ workPackage: wpId, specDigest: digest.nullable(), scopeDigest: digest, callSeq: count.positive().nullable() }).strict(),
  covers, run: runGrant.nullable(), substitute: substitute.nullable(),
  consumedAt: at.nullable()
}).strict().superRefine((a, ctx) => {
  if ((a.kind === 'real_run') !== (a.run !== null)) ctx.addIssue({ code: 'custom', message: 'authorization_run' });
  // 分 kind 逐項檢查：把兩個條件合成一個布林值比較，會放行只錯一半的授權。
  const ok = a.kind === 'fallback' ? a.covers.length > 0 && unique(a.covers) && a.binds.callSeq !== null : a.covers.length === 0 && a.binds.callSeq === null;
  if (!ok) ctx.addIssue({ code: 'custom', message: 'authorization_fallback' });
  if (a.consumedAt !== null && a.consumedAt < a.at) ctx.addIssue({ code: 'custom', message: 'authorization_time' });
  const s = a.substitute;
  if ((a.kind === 'audit_substitute') !== (s !== null) || (s && (a.binds.specDigest === null || (s.reason === 'safety_refusal' && s.after === null)))) ctx.addIssue({ code: 'custom', message: 'authorization_substitute' });
  // 政策分流只涵蓋替代審計與自己的理由；使用者授權沿用原本的理由。
  if (a.grantedBy === 'policy' ? !s || !routeReason.safeParse(s.reason).success : s?.reason === 'author_conflict') ctx.addIssue({ code: 'custom', message: 'authorization_source' });
});
export type Authorization = z.infer<typeof authorization>;

export const usage = z.discriminatedUnion('availability', [
  z.object({ availability: z.literal('unavailable') }).strict(),
  z.object({ availability: z.literal('reported'), input: count, output: count, reasoning: count }).strict()
]);
export const role = z.enum(['design', 'audit', 'implement', 'review']);
export type Role = z.infer<typeof role>;
export const termination = z.enum(['ended', 'cancel_confirmed', 'cancel_unconfirmed']);
export const settings = z.object({ switchPrompt: z.enum(['none', 'not_accepted', 'accepted', 'unknown']), globalConfigChanged: fact }).strict();
export const residue = z.enum(['clean', 'reverted', 'kept', 'unknown']);
export const outcome = z.enum(['pending', 'completed', 'service_failure', 'safety_refusal', 'scope_violation', 'cancelled', 'incomplete', 'unknown']);
/** 派單當時的判斷依據，之後不改寫。紀錄只存目前的範圍、審計與授權；事後才重算，會把後來的內容當成派單時看到的。 */
const dispatch = z.object({
  historyLength: count.positive(),        // 派單時 history 的筆數。時間只到秒，不能用來分辨同一秒內的先後
  specPath: file.nullable(),
  promptDigest: digest,                   // 工具產生的整段派單文字
  level,                                  // 派單當時的級別
  scopeSensitive: z.boolean(),            // 只由當時的政策與範圍計算，不含工作區改動
  boundaryClear: z.boolean(),             // 九項事實全為 no，且敏感路徑已有理由
  auditRequired: z.boolean(),             // A、B 級實作，或派單時上鎖的 C 級實作
  audit: count.positive().nullable(),     // 實作派單當時最後一筆設計審計
  confirms: count.positive().nullable(),  // 審計派單所確認的原審計
  auditAuthorization: count.positive().nullable(),  // 放行替代審計者的授權；使用首選審計，或不是審計呼叫時為 null
  boundaryAuthorization: count.positive().nullable(),
  fallbackAuthorizations: z.array(count.positive()).max(2)
}).strict();
const call = z.object({
  seq: count.positive(), role, startedAt: at, endedAt: at.nullable(), actor,
  specDigest: digest.nullable(), scopeDigest: digest, policyDigest: digest, designDigest: digest, bodyDigest: digest, dispatch,
  fallbackOf: count.positive().nullable(), priorOutcomeDisclosed: z.boolean(),
  outcome, outcomeEvidence: text.nullable(), termination: termination.nullable(), settings,
  workspace: z.object({ before: digest, after: digest.nullable(), residue: residue.nullable() }).strict(),
  usage
}).strict().superRefine((c, ctx) => {
  const pending = c.outcome === 'pending';
  if ([c.endedAt, c.termination, c.workspace.after, c.workspace.residue].some(v => (v === null) !== pending)) ctx.addIssue({ code: 'custom', message: 'call_pending' });
  if (!['pending', 'completed'].includes(c.outcome) && c.outcomeEvidence === null) ctx.addIssue({ code: 'custom', message: 'call_evidence' });
  if (c.fallbackOf !== null && (c.role !== 'implement' || c.fallbackOf >= c.seq || !c.priorOutcomeDisclosed)) ctx.addIssue({ code: 'custom', message: 'call_fallback' });
  if (c.endedAt !== null && c.endedAt < c.startedAt) ctx.addIssue({ code: 'custom', message: 'call_time' });
});

export const findings = z.array(z.object({ id: text, severity: z.enum(['blocker', 'major', 'note']), ref: text, claim: text,
  disposition: z.enum(['open', 'fixed', 'rejected', 'deferred']), reason: text.nullable() }).strict());
export const notChecked = z.array(text).min(1);
const audit = z.object({
  id: count.positive(), callSeq: count.positive(), phase, confirms: count.positive().nullable(),
  specDigest: digest, scopeDigest: digest, policyDigest: digest, designDigest: digest, acceptanceDigest: digest.nullable(),
  authors: z.array(text).min(1), reviewer: text, findings, notChecked
}).strict().superRefine((a, ctx) => {
  if (a.authors.some(name => norm(name) === norm(a.reviewer))) ctx.addIssue({ code: 'custom', message: 'audit_self' });
  if ((a.phase === 'post_implementation') !== (a.acceptanceDigest !== null)) ctx.addIssue({ code: 'custom', message: 'audit_phase' });
  if (a.findings.some(f => ['rejected', 'deferred'].includes(f.disposition) && f.reason === null)) ctx.addIssue({ code: 'custom', message: 'audit_reason' });
  // 否則同一份審計可以先列 open，再以同編號 fixed 清除自己的 blocker。
  if (!unique(a.findings.map(f => f.id))) ctx.addIssue({ code: 'custom', message: 'audit_finding_duplicate' });
});
export type Audit = z.infer<typeof audit>;
/**
 * 同一階段到目前為止仍未解決的意見，以及最先提出它的審計者。後一筆審計漏列、或只調低嚴重度，都不算解決。
 * 任何審計者都能在核對後標 `fixed`；`rejected` 只有提出者本人有效，重列同一編號也不會取得這個權利，否則換一個審計者就能否決不利的意見。
 */
export function openFindings(audits: readonly Audit[], phase: Audit['phase'], counted: (f: Audit['findings'][number]) => boolean = f => f.severity === 'blocker'): Map<string, string> {
  const open = new Map<string, string>();
  for (const a of audits.filter(x => x.phase === phase)) for (const f of a.findings) {
    const by = norm(a.reviewer);
    if (f.disposition === 'fixed' || (f.disposition === 'rejected' && open.get(f.id) === by)) open.delete(f.id);
    else if (f.disposition !== 'rejected' && counted(f) && !open.has(f.id)) open.set(f.id, by);
  }
  return open;
}
export const openBlockers = (audits: readonly Audit[], phase: Audit['phase']): string[] => [...openFindings(audits, phase).keys()];

type AuditCall = Pick<z.infer<typeof call>, 'seq' | 'role' | 'startedAt' | 'actor' | 'specDigest' | 'scopeDigest'> & { dispatch: Pick<z.infer<typeof dispatch>, 'auditAuthorization' | 'confirms'> };
interface AuditTrail { id: string; authorizations: readonly Authorization[]; audits: readonly Audit[]; calls: ReadonlyArray<z.infer<typeof call>> }
export const PHASE_OF = { audit: 'design', review: 'post_implementation' } as const;
export const isAudit = (role: Role): role is keyof typeof PHASE_OF => role === 'audit' || role === 'review';
/**
 * 審計呼叫引用的授權是否成立。只看紀錄，派單前與落盤後共用；名單與適用範圍要讀政策，由 gate.ts 核對。
 * 「授權先於派單」不在這裡重查：`consumedAt` 不早於授權時間，又必須等於第一次派單的時間。
 * 確認審計可以對應改過的規格，但必須與原審計用同一筆授權，否則舊授權能借別人的審計略過規格摘要。首選審計兩端都是 null，走同一條規則。
 */
export function auditAuthorized(r: AuditTrail, c: AuditCall): boolean {
  const { auditAuthorization: id, confirms } = c.dispatch, a = id === null ? null : r.authorizations[id - 1], origin = confirms === null ? null : r.audits[confirms - 1];
  if (origin && r.calls[origin.callSeq - 1]?.dispatch.auditAuthorization !== id) return false;
  if (a === null) return true;
  return a?.kind === 'audit_substitute' && a.substitute !== null && isAudit(c.role) && a.substitute.phase === PHASE_OF[c.role] && sameActor(a.substitute.actor, c.actor)
    && a.binds.workPackage === r.id && a.binds.scopeDigest === c.scopeDigest && (origin ? true : a.binds.specDigest === c.specDigest);
}
const sameActor = (a: AuditCall['actor'], b: AuditCall['actor']) => a.provider === b.provider && a.model === b.model
  && JSON.stringify(Object.entries(a.options).sort()) === JSON.stringify(Object.entries(b.options).sort());
/** 替代授權的使用次數以（授權、確認對象）分組：每組一筆，只有第一筆是服務故障時才能以相同內容重試一次。 */
export function auditReused(calls: AuditTrail['calls'], c: AuditCall): boolean {
  const { auditAuthorization, confirms } = c.dispatch;
  if (auditAuthorization === null) return false;
  const [first, ...more] = calls.filter(x => x.seq < c.seq && x.dispatch.auditAuthorization === auditAuthorization && x.dispatch.confirms === confirms);
  if (!first) return false;
  return more.length > 0 || first.outcome !== 'service_failure' || first.endedAt === null || first.endedAt > c.startedAt || first.specDigest !== c.specDigest || first.scopeDigest !== c.scopeDigest
    || calls.some(x => x.seq > first.seq && x.seq < c.seq && x.role === c.role && x.outcome !== 'service_failure');
}

export const flakes = z.array(z.object({ test: text, failures: count.positive(), reruns: count.positive(), workPackage: wpId.nullable() }).strict());
const verification = z.object({
  id: count.positive(), implementSeq: count.positive(), command: text, exitCode: z.number().int(), startedAt: at, endedAt: at,
  digestBefore: digest, digestAfter: digest, specDigest: digest.nullable(), scopeDigest: digest, policyDigest: digest,
  // 只由 verify 產生；取不到數量時為 null，不以 0 代替。
  capture: z.literal('runner'), environment: z.object({ node: text, npm: text, python: text }).strict(), files: count.nullable(), tests: count.nullable(), flakes
}).strict().refine(v => v.endedAt >= v.startedAt, 'verification_time');

const signals = z.array(z.object({ id: sigId, patchKeys: z.array(key) }).strict()).min(1);
const expectations = z.array(z.object({ signal: sigId, denominator: text, expectedChange: text, noRegression: text, falsifier: text }).strict());
const exposure = z.discriminatedUnion('mode', [z.object({ mode: z.literal('signals') }).strict(), z.object({ mode: z.literal('not_applicable'), reason: text }).strict()]);

export const observation = z.object({ question: text, metric: text, reopenWhen: text }).strict();
export const blocked = z.object({ from: State, code: text, needs: text }).strict();
// 第 n 筆對應 history 中第 n 次進入 EXPOSED，各自引用一筆授權。
export const exposureEntry = z.object({ id: count.positive(), authorization: count.positive() }).strict();

export const WorkRecord = z.object({
  schema: z.literal(1), id: wpId, title: text, state: State, level, signals,
  root: root.nullable(), observation: observation.nullable(),
  base: base.nullable(), scope: scope.nullable(), spec: z.object({ path: file, digest }).strict().nullable(),
  expectations, exposure: exposure.nullable(),
  authorizations: z.array(authorization), calls: z.array(call), audits: z.array(audit), verifications: z.array(verification),
  blocked: blocked.nullable(),
  landed: z.object({ commit, at, verification: count.positive() }).strict().nullable(),
  exposures: z.array(exposureEntry),
  history: z.array(z.object({ at, from: State.nullable(), to: State, reason: text }).strict()).min(1)
}).strict().superRefine((r, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  r.history.forEach((h, i) => {
    const prev = i === 0 ? null : r.history[i - 1]!;
    if (h.from !== (prev?.to ?? null) || (prev && h.at < prev.at)) return fail('history_gap');
    if (prev === null) { if (h.to !== 'SIGNAL') fail('history_start'); return; }
    const back = prev.to === 'BLOCKED_USER' && h.to === prev.from;
    const block = h.to === 'BLOCKED_USER' && prev.to !== 'BLOCKED_USER' && EDGES[prev.to].length > 0;
    if (!back && !block && !EDGES[prev.to].includes(h.to)) fail('history_edge');
  });
  const last = r.history.at(-1)!;
  if (r.state !== last.to) fail('state_history');
  if ((r.state === 'BLOCKED_USER') !== (r.blocked !== null) || (r.blocked && r.blocked.from !== last.from)) fail('blocked');
  const now = r.blocked?.from ?? r.state, order = State.options.indexOf(now), upTo = (s: State) => order >= State.options.indexOf(s) && order <= State.options.indexOf('RECURRED');
  if (upTo('DESIGN') && !r.root) fail('need_root');
  if (['OBSERVE_ONLY', 'EXTERNAL_GAP'].includes(now) && r.root?.mode !== 'full') fail('need_full_root');
  if ((now === 'OBSERVE_ONLY') !== (r.observation !== null)) fail('observation');
  if (upTo('AUDIT') && (!r.scope || !r.base || !r.exposure || ((r.level !== 'C' || now === 'AUDIT') && !r.spec))) fail('need_scope');
  if (upTo('AUDIT') && r.exposure?.mode === 'signals' && r.signals.some(s => !r.expectations.some(e => e.signal === s.id))) fail('need_expectation');
  if (upTo('READY') && r.level !== 'C' && !r.audits.some(a => a.phase === 'design')) fail('need_design_audit');
  if (upTo('VERIFY') && !r.calls.some(c => c.role === 'implement' && c.outcome === 'completed')) fail('need_implement');
  if (upTo('POST_AUDIT') && r.verifications.length === 0) fail('need_verification');
  // DESIGN→READY 只給 C 級。只看最近一次離開 DESIGN，因為升級後會重新經過 DESIGN。上鎖的 C 級由 gate 拒絕，這裡看不到帳本。
  const design = r.history.map(h => h.to).lastIndexOf('DESIGN');
  if (design >= 0 && r.history[design + 1]?.to === 'READY' && r.level !== 'C') fail('audit_skipped');
  // 只看目前狀態不夠：OBSERVE_ONLY、CLOSED_NO_CHANGE 排在後面，卻可能從未驗收。從未驗收時由 SIGNAL 起算，因此必定不成立。
  const accepted = lastAcceptance(r.history), early = State.options.indexOf('ACCEPTED_OFFLINE');
  if (r.landed && r.history.slice(Math.max(accepted, 0)).some(h => State.options.indexOf(h.to) < early)) fail('landed_state');
  // 填寫時間早於這次驗收的 landed，指的是更早的內容。是否已先提交驗收，要讀 HEAD，由 gate 檢查。
  if (r.landed && accepted >= 0 && r.landed.at < r.history[accepted]!.at) fail('landed_before_accepted');
  if (upTo('AWAITING_EXPOSURE') && (!r.landed || r.exposure?.mode !== 'signals')) fail('need_landed');
  if (r.landed && !r.verifications[r.landed.verification - 1]) fail('ref_verification');
  // 沒有改變行為，就沒有可曝露的修補。
  if (r.exposure?.mode === 'signals' && effectOf(r.root) === 'none') fail('exposure_effect');
  const entered = r.history.filter(h => h.to === 'EXPOSED');
  if (r.exposures.length !== entered.length) fail('exposure_entry');
  if (!unique(r.exposures.map(e => e.authorization)) || r.exposures.some((e, i) => {
    const used = r.authorizations[e.authorization - 1], entry = entered[i];
    return used?.kind !== 'real_run' || (used.consumedAt !== null && entry !== undefined && used.consumedAt > entry.at);
  })) fail('exposure_authorization');
  if (r.root?.mode === 'full') {
    const { options, chosen, class: cls } = r.root;
    if (!unique(options.map(o => o.id)) || !(['keep', 'replace', 'remove'] as const).every(k => options.some(o => o.kind === k))) fail('root_options');
    if (chosen !== null && !options.some(o => o.id === chosen)) fail('root_chosen');
    if (chosen !== null && (cls === 'external_gap' || cls === 'insufficient_evidence')) fail('root_no_design');
    if (upTo('DESIGN') && chosen === null) fail('root_chosen');
  }
  if (!unique(r.signals.map(s => s.id)) || !unique(r.expectations.map(e => e.signal))) fail('duplicate');
  r.calls.forEach((c, i) => { if (c.seq !== i + 1) fail('call_seq'); });
  if (r.calls.some((c, i) => i > 0 && c.startedAt < r.calls[i - 1]!.startedAt)) fail('call_order');
  // 同一工作包同時只能有一個寫入者；前一筆未確認停止時，後一筆的 workspace.before 與殘留都無法歸屬。
  const writers = r.calls.filter(c => c.role === 'implement');
  if (writers.some((c, i) => writers.slice(0, i).some(p => p.endedAt === null || p.endedAt > c.startedAt || p.termination === 'cancel_unconfirmed'))) fail('call_overlap');
  if (r.audits.some((a, i) => i > 0 && a.callSeq <= r.audits[i - 1]!.callSeq)) fail('audit_call_order');
  if ([r.audits, r.verifications, r.authorizations, r.exposures].some(list => list.some((x, i) => x.id !== i + 1))) fail('id_order');
  const roleOf = (seq: number) => r.calls[seq - 1]?.role;
  if (r.calls.some(c => c.fallbackOf !== null && roleOf(c.fallbackOf) !== 'implement')) fail('ref_call');
  if (r.audits.some(a => roleOf(a.callSeq) !== (a.phase === 'design' ? 'audit' : 'review'))) fail('ref_call');
  if (r.verifications.some(v => roleOf(v.implementSeq) !== 'implement')) fail('ref_call');
  if (r.authorizations.some(a => a.binds.callSeq !== null && roleOf(a.binds.callSeq) !== 'implement')) fail('ref_call');
  for (const { at: when, substitute: s } of r.authorizations) {
    if (!s || s.after === null) continue;
    const broke = r.calls[s.after - 1], wanted = s.reason === 'safety_refusal' ? ['safety_refusal'] : ['service_failure', 'unknown', 'cancelled'];
    if (!broke || !isAudit(broke.role) || PHASE_OF[broke.role] !== s.phase) fail('ref_call');
    else if (broke.endedAt === null || broke.endedAt > when || !wanted.includes(broke.outcome) || norm(broke.actor.model) === norm(s.actor.model)) fail('authorization_substitute');
  }
  // 只核對這筆呼叫自身的一致性。與目前的規格、範圍或政策是否相同，由 gate 依「歷史」與「目前證據」分別判斷。
  if (r.calls.some((c, i) => {
    const d = c.dispatch, earlier = (id: number | null, phase: Audit['phase']) => { const a = id === null ? undefined : r.audits[id - 1]; return id === null || (a?.phase === phase && a.callSeq < c.seq); };
    const boundary = d.boundaryAuthorization === null ? null : r.authorizations[d.boundaryAuthorization - 1], next = r.history[d.historyLength];
    return (d.specPath === null) !== (c.specDigest === null)
      || d.historyLength > r.history.length || (i > 0 && d.historyLength < r.calls[i - 1]!.dispatch.historyLength)
      || r.history[d.historyLength - 1]!.at > c.startedAt || (next !== undefined && next.at < c.startedAt)
      || (c.role !== 'implement' && (d.audit !== null || d.auditRequired)) || !earlier(d.audit, 'design')
      || !auditAuthorized(r, c)
      || (!isAudit(c.role) && d.confirms !== null) || !earlier(d.confirms, c.role === 'audit' ? 'design' : 'post_implementation')
      || (boundary !== null && (c.role === 'design' || boundary?.kind !== 'boundary_change' || c.specDigest === null || boundary.binds.specDigest !== c.specDigest || boundary.binds.scopeDigest !== c.scopeDigest || boundary.at > c.startedAt))
      || (c.fallbackOf === null && d.fallbackAuthorizations.length > 0) || !unique(d.fallbackAuthorizations) || d.fallbackAuthorizations.some(id => r.authorizations[id - 1]?.kind !== 'fallback');
  })) fail('ref_dispatch');
  // 授權在第一次派單時消耗，之後不改寫；重試與確認審計沿用同一筆。
  if (r.authorizations.some(a => { const first = r.calls.find(c => c.dispatch.auditAuthorization === a.id); return first !== undefined && a.consumedAt !== first.startedAt; })) fail('ref_dispatch');
  // 政策分流的紀錄只隨派單建立：建立時間就是第一次派單的時間，沒有呼叫引用的就是孤立紀錄。
  if (r.authorizations.some(a => a.grantedBy === 'policy' && r.calls.find(c => c.dispatch.auditAuthorization === a.id)?.startedAt !== a.at)) fail('ref_dispatch');
  if (r.calls.some(c => auditReused(r.calls, c))) fail('authorization_reused');
  // 一筆授權只放行一次回退。
  if (!unique(r.calls.flatMap(c => [...new Set(c.dispatch.fallbackAuthorizations)]))) fail('authorization_reused');
  r.audits.forEach((a, i) => {
    // 確認對象在派單時就決定；收錄時才改，等於替審計者宣稱看過另一筆審計。
    if (a.confirms !== (r.calls[a.callSeq - 1]?.dispatch.confirms ?? null)) return fail('audit_confirms');
    if (a.confirms === null) return;
    const origin = r.audits.slice(0, i).find(o => o.id === a.confirms);
    if (!origin || origin.phase !== a.phase || norm(origin.reviewer) !== norm(a.reviewer)) return fail('audit_confirms');
    if (openBlockers(r.audits.slice(0, i), a.phase).some(id => !a.findings.some(f => f.id === id))) fail('audit_confirm_cover');
  });
  if (r.authorizations.some(a => a.binds.workPackage !== r.id)) fail('authorization_target');
});
export type WorkRecord = z.infer<typeof WorkRecord>;
export type Call = WorkRecord['calls'][number];
export type BaseEntry = NonNullable<WorkRecord['base']>['entries'][number];
/** 編輯到一半的紀錄還不能通過整份結構檢查時，digest 只需要這兩個欄位。 */
export const Draft = z.object({ scope: scope.nullable().optional(), spec: z.object({ path: file }).nullable().optional() });

/** 設計審計看過、但不在規格檔與範圍內的內容。`patchKeys` 落地時才填，納入會使審計必然失效。 */
export const DesignDraft = z.object({ level, signals, root, expectations, exposure });
export const designOf = (r: Pick<WorkRecord, 'level' | 'signals' | 'root' | 'expectations' | 'exposure'>) =>
  ({ level: r.level, signals: r.signals.map(s => s.id).sort(), root: r.root, expectations: r.expectations, exposure: r.exposure });

// ---------- 訊號帳本 ----------
export const runRef = z.object({ date: z.string().date(), productCommit: commit, ordinal: count.positive(), configDigest: digest.nullable(),
  source: z.enum(['metadata.json', 'progress.jsonl', 'control-audit.json']), fields: z.array(text).min(1) }).strict();
const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('patch'), key, order: count.positive(), at: z.string().date(), workPackage: wpId.nullable(), commits: z.array(commit), effect, summary: text }).strict(),
  z.object({ type: z.literal('review'), key, order: count.positive(), at: z.string().date(), workPackage: wpId, class: rootClass, newEvidence }).strict(),
  z.object({ type: z.literal('exposure'), key, order: count.positive(), at: z.string().date(), patchKeys: z.array(key).min(1), eligible: count, recurred: count, runs: z.array(runRef) }).strict()
]);
export const Signal = z.object({
  schema: z.literal(1), id: sigId, title: text, definition: z.object({ signal: text, denominator: text }).strict(), events: z.array(event)
}).strict().superRefine((s, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!unique(s.events.map(e => `${e.type}:${e.key}`))) fail('event_duplicate');
  s.events.forEach((e, i) => {
    if (i > 0 && e.order <= s.events[i - 1]!.order) fail('event_order');
    if (e.type !== 'exposure') return;
    if (e.patchKeys.some(k => !s.events.slice(0, i).some(p => p.type === 'patch' && p.key === k))) fail('exposure_patch');
    if (e.recurred > e.eligible || (e.eligible > 0 && e.runs.length === 0)) fail('exposure_count');
  });
});
export type Signal = z.infer<typeof Signal>;

export interface Lock { locked: boolean; recurredAt: number | null; pendingPatches: string[] }
/** 再現鎖：純函式，只看單一訊號的帳本。eligible = 0 的曝露不改變任何狀態。self 是正在判斷的工作包：它自己的修補與只涵蓋自己的確認，不能鎖住或解開自己。 */
export function lockOf(signal: Signal, self?: string): Lock {
  let recurredAt: number | null = null, pending: { key: string; order: number }[] = [];
  const orderOf = new Map<string, number>(), own = new Set<string>();
  for (const e of signal.events) {
    if (e.type === 'patch') {
      orderOf.set(e.key, e.order);
      if (self !== undefined && e.workPackage === self) { own.add(e.key); continue; }
      if (e.effect === 'changes_default') pending = [];
      else if (e.effect !== 'none') pending = [...pending, { key: e.key, order: e.order }];
    }
    if (e.type !== 'exposure' || e.eligible === 0) continue;
    // 再現不分涵蓋誰的修補：訊號再次出現就是事實。
    if (e.recurred > 0) { recurredAt = e.order; continue; }
    // 確認只清除它涵蓋的最後一個修補及更早的項目；再現之後，須涵蓋再現後才加入的修補才算確認。
    const covered = e.patchKeys.filter(k => !own.has(k));
    if (covered.length === 0) continue;
    const newest = Math.max(...covered.map(k => orderOf.get(k)!));
    pending = pending.filter(p => p.order > newest);
    if (recurredAt !== null && newest > recurredAt) recurredAt = null;
  }
  return { locked: recurredAt !== null || pending.length >= 2, recurredAt, pendingPatches: pending.map(p => p.key) };
}
