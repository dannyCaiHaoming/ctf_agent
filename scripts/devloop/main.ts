// devloop 的命令列（V29 §5、V31 §2）。解析參數、選擇命令並決定結束碼；各命令的規則在各自的模組。
// 被匯入時不執行任何命令；進入點是 run.mjs。只有 `record` 與 `verify` 會寫入，而且只經過 store.ts。
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditorOf, prepareCall, refetchCall } from './brief.js';
import { Context, LOCAL_DIR, recordFile, show, structureCode, structureProblems, utcSeconds, WP, type Result } from './context.js';
import { digestOf, readInside, readRegular, sha256, WORK_DIR } from './digest.js';
import { gate, ledgerRewrites, orphanProblems, STALE_CODES, substituteAudits, type Problem } from './gate.js';
import { DevloopError, Git } from './git.js';
import { checkIndex } from './index-check.js';
import { challengeNames, leakScan } from './leak.js';
import { CallInput, nextTransition, prefilled, TransitionInput } from './record-input.js';
import { evaluateTransition, failed, KINDS, readInput, requireSettled, runRecord, runRecover, type Kind } from './record-write.js';
import { designOf, DesignDraft, Draft, lockOf, State, WorkRecord, type Signal } from './record.js';
import { heldLocks, orphans, pendingTransaction, type Probe } from './store.js';
import { runVerify, type VerifyCommand, type VerifyOptions } from './verify.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------- 參數 ----------

export type Command =
  | { name: 'status'; json: boolean }
  | { name: 'gate'; id: string; target: State; input?: string }
  | { name: 'digest'; id?: string; body?: string }
  | { name: 'brief'; id: string; input: string; json: boolean }
  | { name: 'brief'; id: string; call: number; body: string; json: boolean }
  | { name: 'record'; id: string; kind: Kind; input?: string }
  | { name: 'record'; recover: true }
  | ({ name: 'verify' } & VerifyCommand)
  | { name: 'leak-scan' }
  | { name: 'index' };

/** 位置參數與成對的選項。未知、重複或缺值的選項一律拒絕：看錯一個參數，就可能檢查了別的東西。 */
function split(args: readonly string[], valued: readonly string[], flags: readonly string[] = []): { rest: string[]; options: Map<string, string> } | undefined {
  const rest: string[] = [], options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) { rest.push(arg); continue; }
    const value = flags.includes(arg) ? '' : valued.includes(arg) ? args[++i] : undefined;
    if (value === undefined || options.has(arg)) return undefined;
    options.set(arg, value);
  }
  return { rest, options };
}
const WHOLE = /^[1-9]\d{0,5}$/;

export function parseArgs(argv: readonly string[]): Command {
  const [name, ...args] = argv, usage = () => new DevloopError('usage');
  const need = (valued: readonly string[], flags: readonly string[], positions: number) => {
    const found = split(args, valued, flags);
    if (!found || found.rest.length !== positions) throw usage();
    return found;
  };
  if (name === 'status') return { name, json: need([], ['--json'], 0).options.has('--json') };
  if (name === 'gate') {
    const { rest: [id, state], options } = need(['--input'], [], 2), target = State.safeParse(state), input = options.get('--input');
    if (!WP.test(id!) || !target.success) throw usage();
    return { name, id: id!, target: target.data, ...(input === undefined ? {} : { input }) };
  }
  if (name === 'digest') {
    const found = split(args, ['--body']), id = found?.rest[0], body = found?.options.get('--body');
    if (!found || found.rest.length > 1 || (id !== undefined && !WP.test(id))) throw usage();
    return { name, ...(id === undefined ? {} : { id }), ...(body === undefined ? {} : { body }) };
  }
  if (name === 'brief') {
    const { rest: [id], options } = need(['--input', '--call', '--body'], ['--json'], 1), input = options.get('--input'), call = options.get('--call'), body = options.get('--body'), json = options.has('--json');
    if (!WP.test(id!)) throw usage();
    if (input !== undefined && call === undefined && body === undefined) return { name, id: id!, input, json };
    if (input === undefined && call !== undefined && WHOLE.test(call) && body !== undefined) return { name, id: id!, call: Number(call), body, json };
    throw usage();
  }
  if (name === 'record') {
    if (args.length === 1 && args[0] === 'recover') return { name, recover: true };
    const { rest: [id, kind], options } = need(['--input'], [], 2), input = options.get('--input'), known = KINDS.find(k => k === kind);
    // 只有 `base` 沒有輸入：它的內容全部由宿主計算。
    if (!WP.test(id!) || !known || (known === 'base') !== (input === undefined)) throw usage();
    return { name, id: id!, kind: known, ...(input === undefined ? {} : { input }) };
  }
  if (name === 'verify') {
    const { rest: [id], options } = need(['--flakes', '--timeout-minutes'], [], 1), flakes = options.get('--flakes'), minutes = options.get('--timeout-minutes') ?? '30';
    if (!WP.test(id!) || !WHOLE.test(minutes) || Number(minutes) > 120) throw usage();
    return { name, id: id!, minutes: Number(minutes), ...(flakes === undefined ? {} : { flakes }) };
  }
  if (name === 'leak-scan') { need([], [], 0); return { name }; }
  if (name === 'index') { if (!need([], ['--check'], 0).options.has('--check')) throw usage(); return { name }; }
  throw usage();
}

// ---------- 命令 ----------

export type { Result } from './context.js';

/** 沒有 `--input`：檢查紀錄目前寫好的內容。預填的下一狀態內容轉成輸入後，仍由 `nextTransition()` 產生候選。 */
function runGate(ctx: Context, id: string, target: State): Result {
  const file = recordFile(id), raw = ctx.records.raw.get(id);
  if (raw === undefined && !ctx.records.problems.some(p => p.at === file)) return { code: 2, lines: [`file_missing: ${file}`] };
  // 這一份可能正為下一個狀態填寫內容，尚不符合目前狀態的結構，所以只看轉移後的樣子；其他檔案則必須有效，否則無法判斷並行與鎖定。
  const broken = [...ctx.signals.problems, ...ctx.records.problems.filter(p => raw === undefined || p.at?.split('#')[0] !== file)];
  if (broken.length > 0) return failed({ code: 2, problems: broken });
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { history?: unknown }).history)) return { code: 2, lines: [`field_invalid_type: ${file}`] };
  const value = raw as Record<string, unknown> & { history: unknown[] }, entering = value.state !== target;
  let candidate: unknown = value;
  if (entering) {
    const taken = prefilled(value, target);
    if ('issues' in taken) return failed({ code: taken.issues.some(issue => issue.path.length > 0) ? 2 : 1, problems: structureProblems(taken, file) });
    // 沿用最後一筆 history 的時間：以目前時間檢查會使人工預填的內容因時間先後而不成立。
    const next = nextTransition(taken.source, ctx.signals.valid, { ...taken.input, reason: 'gate', at: (value.history.at(-1) as { at?: string } | null)?.at as string, prefilled: true });
    if ('misplaced' in next) return { code: 2, lines: next.misplaced.map(at => `input_invalid: ${at}`) };
    // 第二道核對：重建的內容必須就是檔案中的內容，否則檢查的是另一份紀錄。
    // 缺少的欄位沒有內容可核對，交由下面的結構檢查回報。
    if (Array.isArray(value.exposures) && digestOf(next.record.exposures) !== digestOf(value.exposures)) return { code: 1, lines: [`id_order: ${file}`] };
    if (target === 'BLOCKED_USER' && value.blocked !== undefined && digestOf(next.record.blocked ?? null) !== digestOf(value.blocked)) return { code: 1, lines: [`blocked: ${file}`] };
    candidate = next.record;
  }
  const parsed = WorkRecord.safeParse(candidate);
  if (!parsed.success) return failed({ code: structureCode(parsed.error), problems: structureProblems(parsed.error, file) });
  if (parsed.data.id !== id) return { code: 2, lines: [`id_mismatch: ${file}`] };
  const problems = gate(parsed.data, ctx.facts(parsed.data), entering);
  return problems.length > 0 ? failed({ code: 1, problems }) : { code: 0, lines: [`pass: ${id} ${target}`] };
}

/** 有 `--input`：正式轉移的一致性預演，與 `record transition` 使用同一個函式，只差鎖與寫入。 */
function rehearse(ctx: Context, id: string, target: State, path: string, now: Date): Result {
  const input = readInput(ctx, path, TransitionInput);
  if (input.to !== target) return { code: 2, lines: ['input_invalid: to'] };
  const next = evaluateTransition(ctx, id, input, now);
  return 'problems' in next ? failed(next) : { code: 0, lines: [`pass: ${id} ${target}`] };
}

function runBrief(ctx: Context, command: Extract<Command, { name: 'brief' }>, now: Date): Result {
  const input = 'input' in command ? readInput(ctx, command.input, CallInput) : undefined, file = recordFile(command.id), broken = ctx.broken(), record = ctx.records.valid.get(command.id);
  if (broken.length > 0) return failed({ code: 2, problems: broken });
  if (!record) return { code: 2, lines: [`file_missing: ${file}`] };
  const prepared = input ? prepareCall(ctx, record, input, now) : refetchCall(ctx, record, (command as { call: number }).call, (command as { body: string }).body);
  if ('problems' in prepared) return failed(prepared);
  const { call, text } = prepared;
  if (!command.json) return { code: 0, lines: [text] };
  const { specDigest, scopeDigest, policyDigest, designDigest, bodyDigest, dispatch: { promptDigest } } = call;
  return { code: 0, lines: [JSON.stringify({ target: call.actor, auditor: auditorOf(ctx.policy, record, call), digests: { spec: specDigest, scope: scopeDigest, policy: policyDigest, design: designDigest, body: bodyDigest, prompt: promptDigest }, text }, null, 2)] };
}

function runLeakScan(root: string): Result {
  const { problems, history, binary, unread } = leakScan(root, new Git(root), challengeNames(root));
  const notes = [`歷史文件含題名的檔案 ${history}`, ...(binary > 0 ? [`含 NUL、只檢查檔名的檔案 ${binary}`] : []), ...(unread > 0 ? [`強制範圍以外無法讀取的檔案 ${unread}`] : [])];
  return { code: problems.length > 0 ? 1 : 0, report: true, lines: [...problems.map(show), ...notes] };
}

function runDigest(ctx: Context, command: Extract<Command, { name: 'digest' }>, now: Date): Result {
  const out: Record<string, unknown> = {
    acceptance: ctx.acceptance(), policy: ctx.policyDigest,
    base: { commit: ctx.head, capturedAt: utcSeconds(now), entries: ctx.changesFrom(ctx.head).changes }
  };
  if (command.id !== undefined) {
    const file = recordFile(command.id), raw = ctx.records.raw.get(command.id);
    if (raw === undefined) throw new DevloopError('file_missing', file);
    const draft = Draft.safeParse(raw);
    if (!draft.success) return { code: 2, lines: structureProblems(draft.error, file).map(show) };
    out.spec = draft.data.spec ? ctx.spec(draft.data.spec.path) : null;
    out.scope = draft.data.scope ? digestOf(draft.data.scope) : null;
    const design = DesignDraft.safeParse(raw);
    out.design = design.success ? digestOf(designOf(design.data)) : null;
  }
  if (command.body !== undefined) {
    // 檔名由使用者給定，讀取失敗時不回顯。
    try { out.body = sha256(readInside(ctx.root, LOCAL_DIR, command.body)); } catch (error) { throw new DevloopError(error instanceof DevloopError ? error.code : 'file_unreadable', LOCAL_DIR); }
  }
  return { code: 0, lines: [JSON.stringify(out, null, 2)] };
}

const count = <T>(items: readonly T[], test: (item: T) => boolean) => items.filter(test).length;
/** 分母為 0 時沒有比率可言；寫 0 會被誤讀成沒有再現或審計全部不成立。 */
const ratio = (part: number, whole: number) => whole === 0 ? null : { part, whole };

export function metrics(records: readonly WorkRecord[], signals: readonly Signal[], now: Date) {
  const exposures = signals.flatMap(s => s.events).flatMap(e => e.type === 'exposure' && e.eligible > 0 ? [e] : []);
  const waiting = records.filter(r => r.state === 'AWAITING_EXPOSURE').map(r => {
    const since = r.history.at(-1)!.at;
    return { id: r.id, since, days: Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / 86_400_000)) };
  });
  // 同一編號在後續審計再次出現，是同一個 blocker 的進展，不是新的一筆。
  const blockers = records.flatMap(r => (['design', 'post_implementation'] as const).flatMap(phase => {
    const findings = r.audits.filter(a => a.phase === phase).flatMap(a => a.findings), ids = new Set(findings.filter(f => f.severity === 'blocker').map(f => f.id));
    return [...ids].map(id => findings.filter(f => f.id === id).at(-1)!.disposition);
  }));
  const calls = records.flatMap(r => r.calls), outcomes: Record<string, number> = {};
  for (const call of calls) outcomes[call.outcome] = (outcomes[call.outcome] ?? 0) + 1;
  const history = records.flatMap(r => r.history);
  return {
    recurrence: ratio(count(exposures, e => e.recurred > 0), exposures.length), awaitingExposure: waiting,
    pendingPatches: Object.fromEntries(signals.map(s => [s.id, lockOf(s).pendingPatches.length])),
    auditFixed: ratio(count(blockers, d => d === 'fixed'), blockers.length), outcomes, fallbacks: count(calls, c => c.fallbackOf !== null),
    rework: count(history, h => (h.from === 'VERIFY' || h.from === 'POST_AUDIT' || h.from === 'ACCEPTED_OFFLINE') && (h.to === 'IMPLEMENT' || h.to === 'DESIGN'))
  };
}

function runStatus(ctx: Context, json: boolean, now: Date): Result {
  const errors: Problem[] = [...ctx.signals.problems, ...ctx.records.problems], pending = pendingTransaction(ctx.root);
  // 未完成的交易期間，磁碟上的紀錄與帳本可能彼此不一致，所以是錯誤；殘留的暫存目錄與鎖只需提醒。
  if (pending.state === 'incomplete') errors.push(...pending.journal.targets.map(target => ({ code: 'transaction_incomplete', at: target.path })));
  if (pending.state === 'invalid') errors.push({ code: 'transaction_invalid', at: '.devloop/transaction.json' });
  const notices: Problem[] = [...orphans(ctx.root).map(at => ({ code: 'transaction_orphan', at })), ...heldLocks(ctx.root).map(at => ({ code: 'lock_held', at }))];
  // 刪除已提交的紀錄或帳本，也是改寫歷史。
  for (const file of ctx.tree().keys()) if (file.startsWith(`${WORK_DIR}/`) && !readRegular(ctx.root, file, { content: false })) errors.push({ code: 'append_only', at: file });
  const signals = [...ctx.signals.valid.values()], records = [...ctx.records.valid.values()];
  /** 一份紀錄或帳本無法判斷時記為錯誤，其餘照常列出；多個工作包引用同一份損壞的帳本時只報一次。 */
  const attempt = (id: string, run: () => Problem[]): Problem[] => {
    try { return run(); } catch (error) {
      if (!(error instanceof DevloopError)) throw error;
      const { code, at = id } = error;
      if (!errors.some(known => known.code === code && known.at === at)) errors.push({ code, at });
      return [];
    }
  };
  const ledgers = signals.flatMap(s => attempt(s.id, () => ledgerRewrites(s.id, ctx.committedEvents(s.id), s.events)));
  const rows = records.map(record => {
    const problems = attempt(record.id, () => gate(record, ctx.facts(record), false));
    return { id: record.id, state: record.state, level: record.level, blockedFrom: record.blocked?.from ?? null, substituteAudits: substituteAudits(record), stale: [...new Set(problems.map(p => p.code).filter(code => STALE_CODES.includes(code)))], problems };
  });
  // 本身有錯誤的紀錄已在上面列出，不再把它的事件當成找不到主人；紀錄自己報過的也不重複。
  const seen = new Set(rows.flatMap(row => row.problems.map(show)));
  ledgers.push(...orphanProblems(signals, ctx.records.valid, owner => !ctx.records.problems.some(p => p.at?.split('#')[0] === recordFile(owner))).filter(problem => !seen.has(show(problem))));
  const locks = signals.map(s => ({ id: s.id, ...lockOf(s) })), measured = metrics(records, signals, now);
  const code = errors.length > 0 ? 2 : ledgers.length > 0 || rows.some(row => row.problems.length > 0) ? 1 : 0;
  if (json) return { code, report: true, lines: [JSON.stringify({ errors, notices, ledgers, records: rows, signals: locks, metrics: measured }, null, 2)] };
  const rate = (value: { part: number; whole: number } | null) => value ? `${value.part}/${value.whole}` : '無樣本';
  const waiting = measured.awaitingExposure;
  return { code, report: true, lines: [
    `工作包 ${records.length}，訊號 ${signals.length}`,
    ...[...errors, ...ledgers].map(problem => `錯誤 ${show(problem)}`), ...notices.map(notice => `提醒 ${show(notice)}`),
    ...rows.flatMap(row => [`${row.id} ${row.state}${row.blockedFrom ? `（自 ${row.blockedFrom}）` : ''} ${row.level}${row.stale.length ? ` 證據失效：${row.stale.join('、')}` : ''}`,
      ...row.substituteAudits.map(used => `  替代審計（${used.phase === 'design' ? '實作前' : '實作後'}）：${used.model}，理由 ${used.reason}，${used.grantedBy === 'policy' ? '政策分流' : '授權'} #${used.authorization}`), ...row.problems.map(problem => `  ${show(problem)}`)]),
    ...locks.map(lock => `${lock.id} ${lock.locked ? '上鎖' : '未上鎖'}，未確認修補 ${lock.pendingPatches.length}`),
    ...waiting.map(item => `未曝露 ${item.id}：${item.days} 天`),
    `已曝露再現率 ${rate(measured.recurrence)}；未曝露存量 ${waiting.length}${waiting.length ? `，最長 ${Math.max(...waiting.map(item => item.days))} 天` : ''}；審計成立率 ${rate(measured.auditFixed)}`,
    `中斷與結果 ${Object.entries(measured.outcomes).sort().map(([name, n]) => `${name}=${n}`).join('、') || '無樣本'}；回退 ${measured.fallbacks}；返工 ${measured.rework}`
  ] };
}

/** 內部選項：`probe` 供中斷測試在寫入步驟之間結束程序。 */
export interface Options { root?: string; now?: Date; probe?: Probe }
/** 重讀時發現檔案已被別人改動，是可以重試的不通過，不是環境錯誤。 */
const SOFT = ['record_changed_on_disk'];
const caught = (error: unknown): Result => {
  // 其他例外的訊息可能含檔案內容或本機路徑，不輸出。
  if (!(error instanceof DevloopError)) return { code: 2, lines: ['internal_error'] };
  return { code: SOFT.includes(error.code) ? 1 : 2, lines: [error.message] };
};

/** `verify` 以外的全部命令。`verify` 需要等待子程序，只能由非同步的 `main()` 執行。 */
export function execute(argv: readonly string[], options: Options = {}): Result {
  const now = options.now ?? new Date(), root = options.root ?? REPO;
  try {
    const command = parseArgs(argv);
    switch (command.name) {
      case 'verify': throw new DevloopError('usage');
      case 'record': return 'recover' in command ? runRecover(root, options.probe) : runRecord(root, command, now, options.probe);
      case 'leak-scan': return runLeakScan(root);
      case 'index': return checkIndex(root);
      case 'digest': return runDigest(new Context(root), command, now);
      case 'status': return runStatus(new Context(root), command.json, now);
      case 'brief': requireSettled(root); return runBrief(new Context(root), command, now);
      case 'gate': requireSettled(root); return command.input === undefined ? runGate(new Context(root), command.id, command.target) : rehearse(new Context(root), command.id, command.target, command.input, now);
    }
  } catch (error) { return caught(error); }
}
export async function executeVerify(argv: readonly string[], options: { root?: string } & VerifyOptions = {}): Promise<Result> {
  try {
    const command = parseArgs(argv);
    if (command.name !== 'verify') throw new DevloopError('usage');
    return await runVerify(options.root ?? REPO, command, options);
  } catch (error) { return caught(error); }
}

export async function main(argv: readonly string[]): Promise<number> {
  const { code, lines, report } = argv[0] === 'verify' ? await executeVerify(argv) : execute(argv);
  (code === 2 && !report ? process.stderr : process.stdout).write(`${lines.join('\n')}\n`);
  return code;
}
