// 執行唯一的驗收命令並產生證據（V31 §2.5）。本機的 npm、package.json 腳本與測試是可信前提；這裡不另設網路隔離，也不宣稱已隔離。
// 鎖的順序固定為 verify.lock → record.lock。`record` 從不取得前者，所以沒有循環等待，驗收期間也不會有其他寫入。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { Context, recordFile, show, utcSeconds, type Result } from './context.js';
import { digestOf } from './digest.js';
import { gate, verificationProblems, type Problem } from './gate.js';
import { DevloopError } from './git.js';
import { leakCodes } from './leak.js';
import { Flakes, lastTime } from './record-input.js';
import { failed, readInput, requireSettled, withRecordLock, writesOf } from './record-write.js';
import { designOf, WorkRecord } from './record.js';
import { commit, lock, note, openLog, unlock, VERIFY_LOCK, type Lock } from './store.js';

const COMMAND = ['npm', 'run', 'check'] as const, ACCEPTANCE = COMMAND.join(' ');
const RECORD_WAIT_MS = 10_000, GRACE_MS = 10_000, VERSION_MS = 10_000, VERSION_BYTES = 4096;

export interface VerifyCommand { id: string; flakes?: string; minutes: number }
/** 內部選項：測試以較短的時間重現逾時，或指定時鐘。命令列只能設定分鐘數。 */
export interface VerifyOptions { clock?: () => Date; timeoutMs?: number; graceMs?: number; recordWaitMs?: number; versionMs?: number }

/** 版本只供事後對照環境；查不到就寫 unavailable，不影響驗收。 */
function version(file: string, pattern: RegExp, timeout: number): string {
  const { status, stdout, error } = spawnSync(file, ['--version'], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: VERSION_BYTES, stdio: ['ignore', 'pipe', 'ignore'] });
  return (error || status !== 0 ? undefined : pattern.exec(stdout.trim())?.[1]) ?? 'unavailable';
}

/** 從標準輸出取兩個總數。逐行處理，因為一行可能分段到達；每種恰好一行才採用，否則無法知道是哪一次測試的數量。 */
export function counter(): { push(chunk: string): void; result(): { files: number | null; tests: number | null } } {
  const found = { files: [] as number[], tests: [] as number[] };
  let rest = '';
  const line = (raw: string) => {
    const text = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim(), match = /^(Test Files|Tests) {2}.*\((\d+)\)$/.exec(text);
    if (match) found[match[1] === 'Tests' ? 'tests' : 'files'].push(Number(match[2]));
  };
  return {
    push: chunk => { const lines = (rest + chunk).split('\n'); rest = lines.pop()!; lines.forEach(line); },
    result: () => { if (rest) line(rest); rest = ''; const one = (values: number[]) => values.length === 1 ? values[0]! : null; return { files: one(found.files), tests: one(found.tests) }; }
  };
}

type Outcome = ({ kind: 'exit'; code: number } | { kind: 'timeout' | 'interrupted' | 'spawn' }) & { lingering?: true };
/** 整個程序群組是否已經結束。直接子程序結束後，它啟動的測試程序仍可能在寫 `dist/`。 */
const alive = (group: number): boolean => { try { process.kill(-group, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const signalGroup = (group: number, signal: NodeJS.Signals) => { try { process.kill(-group, signal); } catch { /* 已結束 */ } };
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** 回傳是否已確認整個群組結束；無法確認時由呼叫端保留鎖，不讓下一次驗收與殘留的程序同時寫 `dist/`。 */
async function stop(group: number, graceMs: number): Promise<boolean> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    signalGroup(group, signal);
    for (let waited = 0; alive(group) && waited < graceMs; waited += 50) await pause(50);
    if (!alive(group)) return true;
  }
  return false;
}

async function run(root: string, held: Lock, onData: (data: Buffer, stdout: boolean) => void, limits: { timeoutMs: number; graceMs: number }): Promise<Outcome> {
  let child: ChildProcess;
  // 獨立的程序群組，逾時才能連同它啟動的測試程序一起停止。
  try { child = spawn(COMMAND[0], COMMAND.slice(1), { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } }); } catch { return { kind: 'spawn' }; }
  const group = child.pid;
  child.stdout?.on('data', (data: Buffer) => { onData(data, true); });
  child.stderr?.on('data', (data: Buffer) => { onData(data, false); });
  if (group !== undefined) note(held, { group });
  let ended: Outcome | undefined, wake: (value: Outcome) => void = () => {};
  const interrupted = new Promise<Outcome>(resolve => { wake = resolve; });
  const onSignal = () => { wake({ kind: 'interrupted' }); };
  const timer = setTimeout(() => { wake({ kind: 'timeout' }); }, limits.timeoutMs);
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  try {
    const closed = new Promise<Outcome>(resolve => {
      child.once('error', () => { resolve({ kind: 'spawn' }); });
      child.once('close', (code, signal) => { resolve(signal !== null || code === null ? { kind: 'interrupted' } : { kind: 'exit', code }); });
    });
    ended = await Promise.race([closed, interrupted]);
    if (group !== undefined && (ended.kind !== 'exit' || alive(group)) && !await stop(group, limits.graceMs)) return { ...ended, lingering: true };
    return ended;
  } finally { clearTimeout(timer); process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); }
}

/** 紀錄鎖通常只被占用很短的時間；等不到時，結果仍留在日誌。 */
async function withRecord<T>(root: string, held: Lock, waitMs: number, action: () => T): Promise<T> {
  for (let waited = 0; ; waited += 100) {
    try { return withRecordLock(root, action, { verify: held }); } catch (error) {
      if (!(error instanceof DevloopError) || error.code !== 'lock_held' || waited >= waitMs) throw error;
    }
    await pause(100);
  }
}

interface Start { bytes: string; startedAt: string; before: string; specDigest: string | null; scopeDigest: string; policyDigest: string; designDigest: string; implementSeq: number }
function begin(root: string, id: string, clock: () => Date): Start | Result {
  const ctx = new Context(root), file = recordFile(id), broken = ctx.broken();
  if (!ctx.records.raw.has(id) && !broken.some(p => p.at === file)) return failed({ code: 2, problems: [{ code: 'file_missing', at: file }] });
  if (broken.length > 0) return failed({ code: 2, problems: broken });
  // 政策結構已限定這個值；這裡再擋一次，因為接下來就要執行它。
  if (ctx.policy.acceptance !== ACCEPTANCE) return failed({ code: 2, problems: [{ code: 'acceptance_unsupported' }] });
  const record = ctx.records.valid.get(id)!, startedAt = utcSeconds(clock());
  if (record.state !== 'VERIFY') return failed({ code: 1, problems: [{ code: 'record_state', at: 'state' }] });
  if (lastTime(record) > startedAt) return failed({ code: 1, problems: [{ code: 'clock_backwards', at: 'history' }] });
  const facts = ctx.facts(record), problems = gate(record, facts, false);
  if (problems.length > 0) return failed({ code: 1, problems });
  return { bytes: ctx.bytes.get(file)!, startedAt, before: ctx.acceptance(), specDigest: facts.specDigest, scopeDigest: digestOf(record.scope), policyDigest: ctx.policyDigest, designDigest: digestOf(designOf(record)),
    implementSeq: record.calls.filter(c => c.role === 'implement' && c.outcome === 'completed').at(-1)!.seq };
}

export async function runVerify(root: string, command: VerifyCommand, options: VerifyOptions = {}): Promise<Result> {
  const clock = options.clock ?? (() => new Date()), wait = options.recordWaitMs ?? RECORD_WAIT_MS, { id } = command;
  requireSettled(root);
  const flakes = command.flakes === undefined ? [] : readInput({ root }, command.flakes, Flakes);
  let lingering = false;
  const held = lock(root, VERIFY_LOCK);
  if (!held) return failed({ code: 2, problems: [{ code: 'verify_running', at: VERIFY_LOCK }] });
  try {
    const start = await withRecord(root, held, wait, () => begin(root, id, clock));
    if ('lines' in start) return start;
    const log = openLog(root, id, start.startedAt), counts = counter(), decoder = new TextDecoder();
    let ended: Outcome;
    try {
      ended = await run(root, held, (data, stdout) => { log.write(data); if (stdout) counts.push(decoder.decode(data, { stream: true })); }, { timeoutMs: options.timeoutMs ?? command.minutes * 60_000, graceMs: options.graceMs ?? GRACE_MS });
      log.write(`\n[devloop] ${ended.kind}${ended.kind === 'exit' ? ` ${ended.code}` : ''}\n`);
    } finally { log.close(); }
    if (ended.lingering) { lingering = true; return { code: 1, lines: ['verify_interrupted', `lock_held: ${VERIFY_LOCK}`, `log: ${log.path}`] }; }
    const where = `log: ${log.path}`, unrecorded = (code: 1 | 2, problem: Problem): Result => ({ code, lines: [show(problem), where] });
    // 沒有可用的結束碼，就沒有證據可寫；列出日誌，不當成沒有發生。
    if (ended.kind !== 'exit') return unrecorded(ended.kind === 'spawn' ? 2 : 1, { code: `verify_${ended.kind}` });
    const exitCode = ended.code, versionMs = options.versionMs ?? VERSION_MS;
    const environment = { node: process.version, npm: version('npm', /^(\d+\.\d+\.\d+\S*)$/, versionMs), python: version('python3', /^Python (\d+\.\d+\.\d+\S*)$/, versionMs) };
    try { return await withRecord(root, held, wait, () => end(root, id, start, { exitCode, environment, ...counts.result(), flakes }, clock, where)); } catch (error) {
      if (!(error instanceof DevloopError)) throw error;
      return unrecorded(error.code === 'record_changed_on_disk' ? 1 : 2, { code: error.code, ...(error.at === undefined ? {} : { at: error.at }) });
    }
  } finally { if (!lingering) unlock(root, held); }
}

/** 以全新的 `Context` 重驗並寫入。驗收期間帳本、政策或其他紀錄都可能被人工改動，而它們不在驗收摘要內。 */
function end(root: string, id: string, start: Start, found: Pick<WorkRecord['verifications'][number], 'exitCode' | 'environment' | 'files' | 'tests' | 'flakes'>, clock: () => Date, where: string): Result {
  const ctx = new Context(root), file = recordFile(id);
  if (ctx.bytes.get(file) !== start.bytes) return { code: 1, lines: [`record_changed_on_disk: ${file}`, where] };
  const broken = ctx.broken();
  if (broken.length > 0) return { code: 2, lines: [...broken.map(show), where] };
  const record = ctx.records.valid.get(id)!, endedAt = utcSeconds(clock());
  if (endedAt < start.startedAt) return { code: 1, lines: ['clock_backwards: verifications', where] };
  const { startedAt, before, specDigest, scopeDigest, policyDigest, implementSeq } = start;
  const next: WorkRecord = { ...record, verifications: [...record.verifications, {
    id: record.verifications.length + 1, implementSeq, command: ACCEPTANCE, startedAt, endedAt, digestBefore: before, digestAfter: ctx.acceptance(), specDigest, scopeDigest, policyDigest, capture: 'runner', ...found
  }] };
  const parsed = WorkRecord.parse(next), facts = ctx.facts(parsed), problems = [...gate(parsed, facts, false), ...verificationProblems(parsed, facts)];
  const leaks = leakCodes(JSON.stringify(next, null, 2), ctx.names());
  if (leaks.length > 0) return { code: 1, lines: [...leaks.map(code => `record_leak: ${code}`), where] };
  commit(root, { kind: 'verification', workPackage: id, writes: writesOf(ctx, { record: next, signals: new Map() }) });
  const saved = `recorded: ${id} verification ${next.verifications.length}`;
  return problems.length > 0 ? { code: 1, lines: [saved, ...new Set(problems.map(show)), where] } : { code: 0, lines: [saved, where] };
}
