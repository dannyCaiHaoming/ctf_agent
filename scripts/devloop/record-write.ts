// `record` 的各個種類，以及 `gate --input` 與 `record transition` 共用的判斷（V31 §2.4）。
// 「能不能做」與「發生了什麼」分開：決定類須完全沒有問題；事實類只拒絕改寫，不利的結果照樣寫入。
import type { ZodTypeAny, z } from 'zod';
import { INPUT_LIMIT, prepareCall } from './brief.js';
import { Context, LOCAL_DIR, parseJson, recordFile, show, signalFile, structureCode, structureProblems, utcSeconds, type Result } from './context.js';
import { digestOf, readInside } from './digest.js';
import { authorsBefore, effectiveState, gate, periodOf, REWRITE_CODES, scopeSensitive, substituteProblems, unrecordedAudits, type Problem } from './gate.js';
import { DevloopError } from './git.js';
import { leakCodes } from './leak.js';
import { AuditInput, AuthorizationInput, CallInput, consume, ExposureInput, Head, LandInput, lastTime, nextTransition, ResultInput, SpecInput, TransitionInput, withEvent, type Next } from './record-input.js';
import { effectOf, Signal, WorkRecord, type State } from './record.js';
import { commit, heldLocks, holds, lock, pendingTransaction, RECORD_LOCK, recover, unlock, VERIFY_LOCK, type Lock, type Probe, type Write } from './store.js';

export const KINDS = ['base', 'spec', 'call', 'result', 'audit', 'authorization', 'land', 'exposure', 'transition'] as const;
export type Kind = (typeof KINDS)[number];

export interface Failure { code: 1 | 2; problems: Problem[] }
const fail = (code: 1 | 2, ...problems: Problem[]): Failure => ({ code, problems });
const refused = (value: object): value is Failure => 'problems' in value && 'code' in value;
/** 不同檢查可能發現同一項不成立，只列一次。 */
export const failed = ({ code, problems }: Failure): Result => ({ code, lines: [...new Set(problems.map(show))] });

// ---------- 輸入 ----------

/** 檔名與內容都由使用者給定：讀取失敗只報目錄，結構錯誤只報欄位路徑。 */
export function readInput<T extends ZodTypeAny>(ctx: { root: string }, path: string, schema: T): z.infer<T> {
  let raw: unknown;
  try { raw = parseJson(readInside(ctx.root, LOCAL_DIR, path, INPUT_LIMIT), LOCAL_DIR); } catch (error) { throw new DevloopError(error instanceof DevloopError ? error.code : 'file_unreadable', LOCAL_DIR); }
  const parsed = schema.safeParse(raw);
  // 只報第一項；欄位名若不是既定的，issue 的路徑是它的上層，不會帶出內容。
  if (!parsed.success) throw new DevloopError('input_invalid', structureProblems(parsed.error, '')[0]!.at!.replace(/^#/, '') || '.');
  return parsed.data;
}

/** 未完成的交易期間，磁碟上的紀錄與帳本可能互相不一致，任何判斷都不可靠。 */
export function requireSettled(root: string): void {
  const { state } = pendingTransaction(root);
  if (state !== 'none') throw new DevloopError(`transaction_${state}`, '.devloop/transaction.json');
}

function sourceOf(ctx: Context, id: string): WorkRecord | Failure {
  const file = recordFile(id), broken = ctx.broken();
  if (!ctx.records.raw.has(id) && !broken.some(p => p.at === file)) return fail(2, { code: 'file_missing', at: file });
  return broken.length > 0 ? fail(2, ...broken) : ctx.records.valid.get(id)!;
}
const clock = (record: unknown, now: Date): Problem[] => lastTime(record) > utcSeconds(now) ? [{ code: 'clock_backwards', at: 'history' }] : [];

// ---------- 候選內容 ----------

/** 候選紀錄與有改動的帳本是否有效；`facts` 使用候選帳本，因為轉移與它寫入的事件要一起判斷。 */
function judge(ctx: Context, next: Next, entering: boolean): Failure | { record: WorkRecord } {
  const file = recordFile(next.record.id), parsed = WorkRecord.safeParse(next.record);
  if (!parsed.success) return fail(structureCode(parsed.error), ...structureProblems(parsed.error, file));
  for (const [id, signal] of next.signals) {
    const ledger = Signal.safeParse(signal);
    if (!ledger.success) return fail(structureCode(ledger.error), ...structureProblems(ledger.error, signalFile(id)));
  }
  const problems = gate(parsed.data, ctx.facts(parsed.data, new Map([...ctx.signals.valid, ...next.signals])), entering);
  return problems.length > 0 ? fail(1, ...problems) : { record: parsed.data };
}
const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
/** 對實際將寫入的整份內容檢查，不只檢查這次的輸入：人工編輯的欄位也會在這時入庫。 */
const leaksOf = (ctx: Context, next: Next): Problem[] => [...new Set([next.record, ...next.signals.values()].flatMap(value => leakCodes(serialize(value), ctx.names())))].map(at => ({ code: 'record_leak', at }));

/**
 * 轉移的全部檢查。`gate --input` 與 `record transition` 呼叫同一個函式，所以輸入、時間與工作區相同時結果必定相同；
 * 只有鎖與寫入本身的失敗例外。
 */
export function evaluateTransition(ctx: Context, id: string, input: TransitionInput, now: Date): Failure | Next {
  const source = sourceOf(ctx, id);
  if (refused(source)) return source;
  const late = clock(source, now);
  if (late.length > 0) return fail(1, ...late);
  const at = utcSeconds(now), next = nextTransition(source, ctx.signals.valid, { ...input, at });
  if ('misplaced' in next) return fail(2, ...next.misplaced.map(name => ({ code: 'input_invalid', at: name })));
  // 進入 EXPOSED：授權在進入時必須未消耗，進入後必須已消耗，所以前後各檢查一次。
  let checked = judge(ctx, next, true), final = next;
  if (!refused(checked) && input.to === 'EXPOSED') { final = { ...next, record: consume(next.record, [input.authorization!], at) }; checked = judge(ctx, final, false); }
  if (refused(checked)) return checked;
  const leaks = leaksOf(ctx, final);
  return leaks.length > 0 ? fail(1, ...leaks) : final;
}

// ---------- 各種類 ----------

interface Built { next: Next; decision: boolean; lines?: string[] }
type Handler = (ctx: Context, record: WorkRecord, input: unknown, now: Date) => Built | Failure;
const state = (at = 'state'): Failure => fail(1, { code: 'record_state', at });
const invalid = (at: string): Failure => fail(2, { code: 'input_invalid', at });
const only = (record: WorkRecord): Next => ({ record, signals: new Map() });
const replaceCall = (record: WorkRecord, seq: number, over: Partial<WorkRecord['calls'][number]>): WorkRecord => ({ ...record, calls: record.calls.map(c => c.seq === seq ? { ...c, ...over } : c) });

const call: Handler = (ctx, record, input, now) => {
  const prepared = prepareCall(ctx, record, input as CallInput, now);
  return refused(prepared) ? prepared : { next: only(prepared.next), decision: true, lines: [prepared.text] };
};

const result: Handler = (ctx, record, input, now) => {
  const { seq, residue, usage, ...rest } = input as z.infer<typeof ResultInput>, found = record.calls[seq - 1];
  if (!found) return invalid('seq');
  if (found.outcome !== 'pending') return fail(1, { code: 'call_filled', at: `calls.${seq - 1}` });
  return { decision: false, next: only(replaceCall(record, seq, { ...rest, endedAt: utcSeconds(now), workspace: { before: found.workspace.before, after: ctx.acceptance(), residue }, usage: usage ?? { availability: 'unavailable' } })) };
};

const norm = (name: string) => name.trim().toLowerCase();
const audit: Handler = (_ctx, record, input) => {
  const { callSeq, authors, findings, notChecked } = input as z.infer<typeof AuditInput>, found = record.calls[callSeq - 1];
  if (!found || (found.role !== 'audit' && found.role !== 'review')) return invalid('callSeq');
  if (found.outcome !== 'completed' || !unrecordedAudits(record, [found.role]).includes(found)) return state(`calls.${callSeq - 1}`);
  const post = found.role === 'review', known = authorsBefore(record, callSeq).map(a => a.model);
  const names = [...authors, ...known].filter((name, i, all) => all.findIndex(other => norm(other) === norm(name)) === i);
  // 摘要一律取自呼叫：派單之後內容若已改變，紀錄會如實顯示審計過期，而不是宣稱審計者看過新的內容。
  const { specDigest, scopeDigest, policyDigest, designDigest } = found;
  return { decision: false, next: only({ ...record, audits: [...record.audits, {
    id: record.audits.length + 1, callSeq, phase: post ? 'post_implementation' : 'design', confirms: found.dispatch.confirms, specDigest: specDigest!, scopeDigest, policyDigest, designDigest,
    acceptanceDigest: post ? found.workspace.before : null, authors: names, reviewer: found.actor.model, findings, notChecked
  }] }) };
};

/** 替代審計的授權。資格不符時在寫入前拒絕：使用者同意一個必然不能用的人選沒有意義。 */
const substituteAudit = (ctx: Context, record: WorkRecord, input: Extract<z.infer<typeof AuthorizationInput>, { kind: 'audit_substitute' }>, now: Date): Built | Failure => {
  const from = effectiveState(record), { scope, spec } = record, { role, reason, after, evidence } = input, actor = ctx.policy.roles[role];
  if (from !== 'AUDIT' && from !== 'POST_AUDIT') return state();
  if (!scope) return state('scope');
  if (!spec || ctx.spec(spec.path) !== spec.digest) return state('spec');
  const problems = [
    ...authorsBefore(record, record.calls.length + 1).filter(a => norm(a.model) === norm(actor.model)).map(a => ({ code: 'audit_self', at: a.at })),
    ...substituteProblems(record, ctx.policy, { actor, after }, { level: record.level, sensitive: scopeSensitive(ctx.policy, scope) }).map(code => ({ code, at: 'role' }))
  ];
  if (problems.length > 0) return fail(1, ...problems);
  return { decision: false, next: only({ ...record, authorizations: [...record.authorizations, {
    id: record.authorizations.length + 1, kind: 'audit_substitute', at: utcSeconds(now), grantedBy: 'user', evidence, covers: [], run: null, consumedAt: null,
    substitute: { phase: from === 'AUDIT' ? 'design' : 'post_implementation', actor, reason, after },
    binds: { workPackage: record.id, specDigest: spec.digest, scopeDigest: digestOf(scope), callSeq: null }
  }] }) };
};

const authorization: Handler = (ctx, record, raw, now) => {
  const input = raw as z.infer<typeof AuthorizationInput>;
  if (input.kind === 'audit_substitute') return substituteAudit(ctx, record, input, now);
  const { kind, evidence, covers, callSeq, run } = input, from = effectiveState(record), { scope, spec } = record;
  const allowed: Record<typeof kind, () => boolean> = {
    boundary_change: () => ['DESIGN', 'AUDIT', 'READY', 'IMPLEMENT'].includes(from),
    fallback: () => from === 'IMPLEMENT',
    // 執行中不能追加；中斷之後才為下一次取得新的授權。
    real_run: () => from === 'AWAITING_EXPOSURE' || (from === 'EXPOSED' && record.state === 'BLOCKED_USER') || (from === 'ACCEPTED_OFFLINE' && periodOf(record, ctx.committedRecord(record.id)) === 'exposure')
  };
  if (!allowed[kind]()) return state();
  if (!scope) return state('scope');
  if (kind === 'boundary_change' && (!spec || ctx.spec(spec.path) !== spec.digest)) return state('spec');
  if (kind === 'fallback') { const last = record.calls.filter(c => c.role === 'implement').at(-1); if (!last || last.seq !== callSeq || last.endedAt === null) return state('callSeq'); }
  return { decision: false, next: only({ ...record, authorizations: [...record.authorizations, {
    id: record.authorizations.length + 1, kind, at: utcSeconds(now), grantedBy: 'user', evidence, covers, run, substitute: null, consumedAt: null,
    binds: { workPackage: record.id, specDigest: spec?.digest ?? null, scopeDigest: digestOf(scope), callSeq }
  }] }) };
};

const land: Handler = (ctx, record, input, now) => {
  const { commit: landed, patch } = input as z.infer<typeof LandInput>, effect = effectOf(record.root);
  if (record.state !== 'ACCEPTED_OFFLINE' || record.landed) return state();
  if ((record.exposure?.mode === 'signals') !== (patch !== null)) return invalid('patch');
  const signals = new Map<string, Signal>(), next: WorkRecord = { ...record, landed: { commit: landed, at: utcSeconds(now), verification: record.verifications.length } };
  if (patch) {
    const key = `${record.id}/${patch.name}`;
    next.signals = record.signals.map(s => ({ ...s, patchKeys: [...s.patchKeys, key] }));
    for (const { id } of record.signals) {
      const ledger = ctx.signals.valid.get(id);
      if (!ledger) return fail(1, { code: 'signal_missing', at: id });
      signals.set(id, withEvent(ledger, { type: 'patch', key, workPackage: record.id, commits: [landed], effect: effect!, summary: patch.summary }, utcSeconds(now)));
    }
  }
  return { decision: true, next: { record: next, signals } };
};

const exposure: Handler = (ctx, record, input, now) => {
  const { results } = input as z.infer<typeof ExposureInput>, n = record.exposures.length, key = `${record.id}/exposure-${n}`, signals = new Map<string, Signal>();
  if (effectiveState(record) !== 'EXPOSED') return state();
  // 每個引用的訊號都要有一筆，分母為 0 也要：缺少的那一個看起來會像還沒執行。
  if (results.map(r => r.signal).sort().join() !== record.signals.map(s => s.id).sort().join()) return invalid('results');
  for (const { signal: id, ...counts } of results) {
    const ledger = ctx.signals.valid.get(id);
    if (!ledger) return fail(1, { code: 'signal_missing', at: id });
    if (ledger.events.some(e => e.type === 'exposure' && e.key === key)) return state(`${id}:${n}`);
    const patchKeys = ledger.events.flatMap(e => e.type === 'patch' && e.workPackage === record.id ? [e.key] : []);
    signals.set(id, withEvent(ledger, { type: 'exposure', key, patchKeys, ...counts }, utcSeconds(now)));
  }
  return { decision: false, next: { record, signals } };
};

const HANDLERS: Readonly<Record<Exclude<Kind, 'base' | 'spec' | 'transition'>, readonly [schema: ZodTypeAny, run: Handler]>> = {
  call: [CallInput, call], result: [ResultInput, result], audit: [AuditInput, audit], authorization: [AuthorizationInput, authorization], land: [LandInput, land], exposure: [ExposureInput, exposure]
};

const EARLY: readonly State[] = ['SIGNAL', 'TRIAGE', 'ROOT_REVIEW', 'DESIGN'];
/** 只替換指定欄位，其餘鍵值原樣保留：這時的紀錄多半還沒寫完，序列化解析結果會丟失其他內容。 */
function capture(ctx: Context, id: string, kind: 'base' | 'spec', input: unknown, now: Date): Next | Failure {
  const file = recordFile(id), raw = ctx.records.raw.get(id), broken = ctx.broken(file);
  if (broken.length > 0) return fail(2, ...broken);
  if (raw === undefined) return fail(2, ...(ctx.records.problems.length > 0 ? ctx.records.problems : [{ code: 'file_missing', at: file }]));
  const head = Head.safeParse(raw);
  if (!head.success) return fail(2, ...structureProblems(head.error, file));
  if (head.data.id !== id) return fail(2, { code: 'id_mismatch', at: file });
  if (!EARLY.includes(head.data.state)) return state();
  const late = clock(raw, now);
  if (late.length > 0) return fail(1, ...late);
  const value = kind === 'base' ? { commit: ctx.head, capturedAt: utcSeconds(now), entries: ctx.changesFrom(ctx.head).changes }
    : { path: (input as z.infer<typeof SpecInput>).path, digest: ctx.spec((input as z.infer<typeof SpecInput>).path) };
  const next = only({ ...raw as WorkRecord, [kind]: value });
  if (ctx.records.valid.has(id)) {
    const parsed = WorkRecord.safeParse(next.record);
    if (!parsed.success) return fail(structureCode(parsed.error), ...structureProblems(parsed.error, file));
    const rewrites = gate(parsed.data, ctx.facts(parsed.data), false).filter(p => REWRITE_CODES.includes(p.code));
    if (rewrites.length > 0) return fail(1, ...rewrites);
  }
  return next;
}

function build(ctx: Context, id: string, kind: Kind, input: unknown, now: Date): Failure | { next: Next; lines: string[] } {
  const done = `recorded: ${id} ${kind}`;
  if (kind === 'transition') { const next = evaluateTransition(ctx, id, input as TransitionInput, now); return refused(next) ? next : { next, lines: [`${done} ${(input as TransitionInput).to}`] }; }
  if (kind === 'base' || kind === 'spec') { const next = capture(ctx, id, kind, input, now); return refused(next) ? next : { next, lines: [done] }; }
  const source = sourceOf(ctx, id);
  if (refused(source)) return source;
  const late = clock(source, now);
  if (late.length > 0) return fail(1, ...late);
  const built = HANDLERS[kind][1](ctx, source, input, now);
  if (refused(built)) return built;
  const checked = judge(ctx, built.next, false);
  if (!refused(checked)) return { next: built.next, lines: built.lines ?? [done] };
  // 事實照實寫入：不利的結果若寫不進去，紀錄就會失真。結構無效或改寫既有內容時仍拒絕。
  const facts = !built.decision && checked.code === 1 && WorkRecord.safeParse(built.next.record).success && !checked.problems.some(p => REWRITE_CODES.includes(p.code)) && [...built.next.signals.values()].every(s => Signal.safeParse(s).success);
  return facts ? { next: built.next, lines: [done, ...checked.problems.map(show)] } : checked;
}

// ---------- 寫入 ----------

/** 有改動的檔案；原摘要取自這個 `Context` 載入時的位元組，寫入前會再比對一次。 */
export function writesOf(ctx: Context, next: Next): Write[] {
  const file = recordFile(next.record.id), write = (path: string, value: unknown): Write => ({ path, before: ctx.bytes.get(path) ?? null, content: serialize(value) });
  // 收錄曝露只改帳本，紀錄沒有改動就不列入，避免交易包含沒有意義的目標。
  const kept = digestOf(next.record) === digestOf(ctx.records.valid.get(next.record.id) ?? null);
  return [...[...next.signals].map(([id, signal]) => write(signalFile(id), signal)), ...(kept ? [] : [write(file, next.record)])];
}

/** 取得 `record.lock` 後執行。驗收進行中一律拒絕；`verify` 寫入自己的結果時，以它持有的鎖證明身分。 */
export function withRecordLock<T>(root: string, run: () => T, options: { verify?: Lock; recovering?: true } = {}): T {
  const held = lock(root, RECORD_LOCK);
  if (!held) throw new DevloopError('lock_held', RECORD_LOCK);
  try {
    if (!options.recovering) requireSettled(root);
    if (options.verify ? !holds(root, options.verify) : heldLocks(root).includes(VERIFY_LOCK)) throw new DevloopError('verify_running', VERIFY_LOCK);
    return run();
  } finally { unlock(root, held); }
}

export function runRecord(root: string, command: { id: string; kind: Kind; input?: string }, now: Date, probe?: Probe): Result {
  return withRecordLock(root, () => {
    const { id, kind } = command, schemas = { ...Object.fromEntries(Object.entries(HANDLERS).map(([name, [schema]]) => [name, schema])), spec: SpecInput, transition: TransitionInput } as Record<string, ZodTypeAny>;
    const input = command.input === undefined ? undefined : readInput({ root }, command.input, schemas[kind]!), ctx = new Context(root), built = build(ctx, id, kind, input, now);
    if (refused(built)) return failed(built);
    const leaks = leaksOf(ctx, built.next);
    if (leaks.length > 0) return failed(fail(1, ...leaks));
    // 重複擷取相同內容時沒有檔案需要改寫；結果已經成立，不是失敗，也不必留下一筆空的交易。
    const writes = writesOf(ctx, built.next);
    if (writes.length > 0) commit(root, { kind, workPackage: id, writes }, probe);
    return { code: 0, lines: built.lines };
  });
}
export const runRecover = (root: string, probe?: Probe): Result => withRecordLock(root, () => ({ code: 0, lines: recover(root, probe) }), { recovering: true });
