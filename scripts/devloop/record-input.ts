// 輸入檔的結構，以及把輸入轉成下一份紀錄與帳本的純函式（V31 §2.4）。不讀檔、不寫檔。
// 全部 strict：由宿主計算的欄位（摘要、時間、編號）出現在輸入中就是結構錯誤，不會悄悄採用或忽略。
import { z } from 'zod';
import { actor, authorizationKind, blocked, commit, count, covers, exposureEntry, file, findings, flakes, isAudit, notChecked, observation, outcome, residue, role, routeReason, runGrant, runRef, settings,
  sigId, State, substituteReason, termination, text, usage, wpId, type Signal, type WorkRecord } from './record.js';

const seq = count.positive(), devloopPath = z.string().regex(/^\.devloop\/./), substituteRole = z.enum(['auditSubstitute', 'auditLastResort']);

export const CallInput = z.object({
  role, body: devloopPath, fallbackOf: seq.nullable(), fallbackAuthorizations: z.array(seq).max(2), confirms: seq.nullable(), actor: actor.optional(),
  auditAuthorization: seq.nullable().default(null),
  // 依政策分流到替代審計者：不必先寫授權，授權由宿主隨派單建立。
  auditRoute: z.object({ role: substituteRole, reason: routeReason, evidence: text }).strict().optional()
}).strict().refine(v => v.fallbackOf === null || v.role === 'implement', { path: ['fallbackOf'] })
  .refine(v => v.auditAuthorization === null || isAudit(v.role), { path: ['auditAuthorization'] })
  .refine(v => v.auditRoute === undefined || (isAudit(v.role) && v.auditAuthorization === null), { path: ['auditRoute'] });
export type CallInput = z.infer<typeof CallInput>;
export const ResultInput = z.object({
  seq, outcome: outcome.exclude(['pending']), outcomeEvidence: text.nullable(), termination, settings, residue, usage: usage.optional()
}).strict();
export const AuditInput = z.object({ callSeq: seq, authors: z.array(text), findings, notChecked }).strict();
// 替代審計只說明用名單中的哪一個、為什麼，以及接在哪次中斷之後；階段、完整設定與摘要由宿主填寫。
export const AuthorizationInput = z.discriminatedUnion('kind', [
  z.object({ kind: authorizationKind.exclude(['audit_substitute']), evidence: text, covers, callSeq: seq.nullable(), run: runGrant.nullable() }).strict(),
  z.object({ kind: z.literal('audit_substitute'), evidence: text, role: substituteRole, reason: substituteReason, after: seq.nullable() }).strict()
]);
export const LandInput = z.object({ commit, patch: z.object({ name: z.string().regex(/^[a-z0-9-]+$/), summary: text }).strict().nullable() }).strict();
export const ExposureInput = z.object({ results: z.array(z.object({ signal: sigId, eligible: count, recurred: count, runs: z.array(runRef) }).strict()) }).strict();
export const SpecInput = z.object({ path: file }).strict();
export const TransitionInput = z.object({
  to: State, reason: text, blocked: blocked.omit({ from: true }).strict().optional(), observation: observation.optional(), authorization: seq.optional()
}).strict();
export type TransitionInput = z.infer<typeof TransitionInput>;
export const Flakes = flakes;

/** `base` 與 `spec` 可用在還不完整的紀錄，只核對這幾個欄位；其餘鍵值原樣保留。 */
export const Head = z.object({
  id: wpId, state: State, blocked: blocked.nullable(), history: z.array(z.object({ to: State }).passthrough()).min(1)
}).passthrough().refine(r => r.state === r.history.at(-1)!.to && (r.state === 'BLOCKED_USER') === (r.blocked !== null), 'state_history');

const TIMES = ['at', 'startedAt', 'endedAt', 'consumedAt', 'capturedAt'], STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/** 紀錄內最後一個時間。逐一走訪而不列舉欄位，所以日後新增的時間欄位不會漏掉；只有日期的帳本欄位不計。 */
export function lastTime(value: unknown): string {
  if (typeof value !== 'object' || value === null) return '';
  return Object.entries(value).reduce((last, [key, item]) => {
    const found = typeof item === 'string' ? (TIMES.includes(key) && STAMP.test(item) ? item : '') : lastTime(item);
    return found > last ? found : last;
  }, '');
}

// ---------- 帳本 ----------

type Event = Signal['events'][number];
type NewEvent = Event extends infer E ? E extends Event ? Omit<E, 'order' | 'at'> : never : never;
/** 附加一筆事件。順序留間隔，讓日後能在中間補記漏掉的歷史。 */
export const withEvent = (signal: Signal, event: NewEvent, now: string): Signal =>
  ({ ...signal, events: [...signal.events, { ...event, order: (signal.events.at(-1)?.order ?? 0) + 10, at: now.slice(0, 10) } as Event] });

// ---------- 轉移 ----------

/** `prefilled` 表示內容取自紀錄中的預填欄位：缺少或放錯時原樣保留，由結構檢查回報，不當成輸入錯誤。 */
export interface Step extends TransitionInput { at: string; prefilled?: true }
export interface Next { record: WorkRecord; signals: Map<string, Signal> }

/** 狀態專屬內容只能隨所屬的轉移出現；提前填寫或事後清空都會使檔案無效。回傳有問題的輸入欄位。 */
function misplaced(source: WorkRecord, step: TransitionInput): string[] {
  const resumed = source.state === 'BLOCKED_USER' && source.blocked?.from === 'OBSERVE_ONLY';
  const wanted = { observation: step.to === 'OBSERVE_ONLY' && !resumed, blocked: step.to === 'BLOCKED_USER', authorization: step.to === 'EXPOSED' };
  return (Object.keys(wanted) as Array<keyof typeof wanted>).filter(name => wanted[name] !== (step[name] !== undefined));
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** 完整審查離開 ROOT_REVIEW 時，把結論寫進每個引用的帳本；最後一筆已是相同結論就不重複。 */
function reviewed(record: WorkRecord, signals: ReadonlyMap<string, Signal>, now: string): Map<string, Signal> {
  const out = new Map<string, Signal>(), { root } = record;
  if (root?.mode !== 'full') return out;
  for (const { id } of record.signals) {
    const signal = signals.get(id), head = `${record.id}/review-`;
    if (!signal) continue;
    const mine = signal.events.flatMap(e => e.type === 'review' && e.workPackage === record.id && /^[1-9]\d*$/.test(e.key.startsWith(head) ? e.key.slice(head.length) : '') ? [e] : []), last = mine.at(-1);
    if (last && last.class === root.class && sameJson(last.newEvidence, root.newEvidence)) continue;
    const n = Math.max(0, ...mine.map(e => Number(e.key.slice(head.length)))) + 1;
    out.set(id, withEvent(signal, { type: 'review', key: `${head}${n}`, workPackage: record.id, class: root.class, newEvidence: root.newEvidence }, now));
  }
  return out;
}

/**
 * 轉移後的紀錄與有改動的帳本。兩種 `gate` 與 `record transition` 都由這裡產生候選內容，所以不會各自解讀。
 * 只產生內容，不判斷轉移是否合法：那由結構檢查與 `gate` 決定。
 */
export function nextTransition(source: WorkRecord, signals: ReadonlyMap<string, Signal>, step: Step): Next | { misplaced: string[] } {
  const wrong = step.prefilled ? [] : misplaced(source, step);
  if (wrong.length > 0) return { misplaced: wrong };
  const { to } = step, from = source.state, effective = source.blocked?.from ?? from, record: WorkRecord = {
    ...source, state: to, history: [...source.history, { at: step.at, from, to, reason: step.reason }],
    blocked: step.blocked ? { from, ...step.blocked } : from === 'BLOCKED_USER' ? null : source.blocked,
    observation: step.observation ?? (effective === 'OBSERVE_ONLY' && to !== 'BLOCKED_USER' && to !== 'OBSERVE_ONLY' ? null : source.observation),
    exposures: step.authorization === undefined ? source.exposures : [...source.exposures, { id: source.exposures.length + 1, authorization: step.authorization }]
  };
  const leaves = effective === 'ROOT_REVIEW' && to !== 'ROOT_REVIEW' && to !== 'BLOCKED_USER';
  return { record, signals: !step.prefilled && leaves ? reviewed(source, signals, step.at) : new Map() };
}

/** 消耗所選的授權。只寫一次：替代審計的重試與確認會再次引用同一筆，改寫已提交的時間就是改寫歷史。 */
export const consume = (record: WorkRecord, ids: readonly number[], now: string): WorkRecord =>
  ({ ...record, authorizations: record.authorizations.map(a => ids.includes(a.id) && a.consumedAt === null ? { ...a, consumedAt: now } : a) });

// ---------- 預填 ----------

export interface Prefill { source: WorkRecord; input: Omit<TransitionInput, 'reason'> }
type Issues = { issues: z.ZodIssue[] };
const at = (path: Array<string | number>, issues: z.ZodIssue[]) => issues.map(issue => ({ ...issue, path: [...path, ...issue.path] }));
const custom = (message: string): z.ZodIssue => ({ code: 'custom', message, path: [] });

/**
 * 把人工預先填好的狀態專屬內容取出為輸入，再由 `nextTransition()` 加入一次。
 * 宿主會重新填寫編號與 `from`，所以要先核對原始值：否則寫錯的內容會在重建時被悄悄改正，`gate` 通過而檔案仍是錯的。
 */
export function prefilled(raw: Record<string, unknown>, to: State): Prefill | Issues {
  const source = { ...raw } as unknown as WorkRecord, input: Prefill['input'] = { to }, state = raw.state, issues: z.ZodIssue[] = [];
  const entered = Array.isArray(raw.history) ? raw.history.filter(h => (h as { to?: unknown } | null)?.to === 'EXPOSED').length : 0;
  if (Array.isArray(raw.exposures)) {
    raw.exposures.forEach((item, i) => {
      const parsed = exposureEntry.safeParse(item);
      if (!parsed.success) issues.push(...at(['exposures', i], parsed.error.issues));
      else if (parsed.data.id !== i + 1) issues.push(custom('id_order'));
    });
  }
  if (to === 'BLOCKED_USER' && raw.blocked !== null && raw.blocked !== undefined) {
    const parsed = blocked.safeParse(raw.blocked);
    if (!parsed.success) issues.push(...at(['blocked'], parsed.error.issues));
    else if (parsed.data.from !== state) issues.push(custom('blocked'));
  }
  if (issues.length > 0) return { issues };
  if (to === 'BLOCKED_USER' && raw.blocked) {
    const { code, needs } = blocked.parse(raw.blocked);
    input.blocked = { code, needs };
    source.blocked = null;
  }
  const resumed = state === 'BLOCKED_USER' && (raw.blocked as { from?: unknown } | null)?.from === 'OBSERVE_ONLY';
  if (to === 'OBSERVE_ONLY' && !resumed && raw.observation) { input.observation = raw.observation as TransitionInput['observation'] & object; source.observation = null; }
  // 筆數恰比已進入次數多一筆，才是為這次進入預填；其他情形原樣保留，由結構層回 exposure_entry。
  if (to === 'EXPOSED' && Array.isArray(raw.exposures) && raw.exposures.length === entered + 1) {
    input.authorization = exposureEntry.parse(raw.exposures.at(-1)).authorization;
    source.exposures = raw.exposures.slice(0, -1) as WorkRecord['exposures'];
  }
  return { source, input };
}
