// 唯讀查詢一個 run 目錄的事件與摘要（V35 §3A）。只讀三個固定檔案，不寫任何檔案。
// 不變量：輸出的字串一律再去敏一次；錯誤只帶固定代碼、檔名與行號，不帶檔案內容。
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { projectAudit } from '../apps/launcher/src/progress/audit-projection.js';
import { redactProgressText } from '../apps/launcher/src/progress/redaction.js';
import type { ProgressEvent } from '../apps/launcher/src/progress/types.js';
import type { AuditRecord } from '../apps/launcher/src/control/types.js';
import { readRegular } from './devloop/digest.js';
import { DevloopError } from './devloop/git.js';

export type EventSource = 'auto' | 'progress' | 'audit';
export type OutputFormat = 'line' | 'jsonl';
type LoadedSource = Exclude<EventSource, 'auto'>;

export interface EventFilter {
  source?: EventSource;
  ops?: readonly string[];
  kinds?: readonly string[];
  roles?: readonly string[];
  challenges?: readonly string[];
  statuses?: readonly string[];
  session?: string;
  /** 非負整數比對 `elapsedMs`；帶時區的完整 ISO 時間字串比對 `at`。兩端皆含。 */
  since?: number | string;
  until?: number | string;
  limit?: number;
  tail?: boolean;
}

export interface RunSummary {
  runId: string;
  source: 'run.json+progress' | 'run.json+audit' | 'run.json' | 'progress' | 'audit';
  runJsonMissing: boolean;
  status: string;
  stopReason: string | null;
  endReason: string | null;
  hostRounds: number | null;
  model: string;
  admittedModelCalls: number | null;
  usage: { availability: string; observableTokens: number | null; lowerBound: boolean | null };
  eventCount: number;
  opCounts: Record<string, number>;
  deniedCount: number;
  denialsByOpReason: Array<{ op: string; reason: string; count: number }>;
  closureTriggers: Record<string, number>;
  checkpointReasons: Record<string, number>;
  childIsolations: number;
}

export interface EventQuery { source: LoadedSource; totalMatched: number; events: ProgressEvent[] }

export interface CliIo { stdout: (line: string) => void; stderr: (line: string) => void; signal?: AbortSignal }

/** `at` 是相對 run 目錄的固定檔名（可帶行號），不含任何檔案內容。 */
export class RunQueryError extends Error {
  constructor(readonly code: string, readonly at?: string) { super(at === undefined ? code : `${code}: ${at}`); }
}

class UsageError extends Error {}

const RUN_JSON = 'state/run.json';
const PROGRESS_FILE = 'progress.jsonl';
const AUDIT_FILE = 'evidence/control-audit.json';
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 5000;
const DEFAULT_POLL_MS = 500;
const POLL_RANGE = [50, 10_000] as const;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const NOT_PROJECTED = 'not_projected';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const scrub = (text: string): string => redactProgressText(text);

/** 事件可能含巢狀值與鍵名；`projectAudit` 不處理 `op`、`sessionId` 與 `safeArgs` 的巢狀值，所以整棵樹都再遮一次。 */
function redact(value: unknown): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map(redact);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), redact(item)]));
}

function asError(error: unknown): RunQueryError {
  if (error instanceof RunQueryError) return error;
  if (error instanceof DevloopError) {
    return new RunQueryError(error.code === 'file_unreadable' ? 'file_unreadable' : 'unsafe_path', error.at);
  }
  return new RunQueryError('file_unreadable');
}

/** 先 `resolve` 再檢查 run 目錄本身：否則指向別處的連結會讓後面的逐層檢查全部在目錄外通過。 */
function openRunDir(runDir: string): string {
  const root = resolve(runDir);
  let stat: Stats;
  try { stat = lstatSync(root); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new RunQueryError(code === 'ENOENT' || code === 'ENOTDIR' ? 'file_missing' : 'file_unreadable', 'run directory');
  }
  if (!stat.isDirectory()) throw new RunQueryError('unsafe_path', 'run directory');
  return root;
}

function readFixed(root: string, file: string): string | undefined {
  try { return readRegular(root, file)?.content.toString('utf8'); } catch (error) { throw asError(error); }
}

/** JSON.parse 的例外訊息帶原文片段，所以一律換成固定代碼。 */
function parseJson(text: string, at: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { throw new RunQueryError('json_invalid', at); }
}

function toProgressEvent(value: unknown, at: string): ProgressEvent {
  const bad = (): never => { throw new RunQueryError('event_invalid', at); };
  if (!record(value)) return bad();
  const text = ['at', 'runId', 'sessionId', 'kind', 'op', 'status', 'summary'].every(key => typeof value[key] === 'string');
  const numbers = typeof value.seq === 'number' && typeof value.elapsedMs === 'number';
  const optional = ['role', 'challenge'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.facts === undefined || record(value.facts));
  if (value.v !== 1 || !text || !numbers || !optional) return bad();
  return redact(value) as ProgressEvent;
}

function toAuditRecord(value: unknown, index: number): AuditRecord {
  const at = `${AUDIT_FILE}[${index}]`;
  if (!record(value)) throw new RunQueryError('audit_invalid', at);
  const numbers = ['seq', 't', 'at'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]));
  if (!numbers || typeof value.sessionID !== 'string' || typeof value.op !== 'string' || typeof value.allow !== 'boolean') {
    throw new RunQueryError('audit_invalid', at);
  }
  return value as unknown as AuditRecord;
}

/** 完整行才解析：執行中的 run 正在寫最後一行，沒有換行符的尾段不算損壞。 */
function parseProgress(text: string): ProgressEvent[] {
  const lines = text.split('\n');
  lines.pop();
  return lines.map((line, index) => toProgressEvent(parseJson(line, `${PROGRESS_FILE}:${index + 1}`), `${PROGRESS_FILE}:${index + 1}`));
}

/** `run.json` 不存在時回 `undefined`；存在但不是物件即為損壞。 */
function readRunJson(root: string): Record<string, unknown> | undefined {
  const text = readFixed(root, RUN_JSON);
  if (text === undefined) return undefined;
  const value = parseJson(text, RUN_JSON);
  if (!record(value)) throw new RunQueryError('run_invalid', RUN_JSON);
  return value;
}

const runIdOf = (run: Record<string, unknown> | undefined): string => typeof run?.runId === 'string' ? scrub(run.runId) : 'unknown';

function loadFromRoot(root: string, source: EventSource, run: Record<string, unknown> | undefined): { source: LoadedSource; runId: string; events: ProgressEvent[] } {
  const runId = runIdOf(run);
  if (source !== 'audit') {
    const text = readFixed(root, PROGRESS_FILE);
    if (text !== undefined) return { source: 'progress', runId, events: parseProgress(text) };
    if (source === 'progress') throw new RunQueryError('file_missing', PROGRESS_FILE);
  }
  const text = readFixed(root, AUDIT_FILE);
  if (text === undefined) throw new RunQueryError('file_missing', source === 'auto' ? `${PROGRESS_FILE}, ${AUDIT_FILE}` : AUDIT_FILE);
  const parsed = parseJson(text, AUDIT_FILE);
  if (!Array.isArray(parsed)) throw new RunQueryError('audit_invalid', AUDIT_FILE);
  const records = parsed.map(toAuditRecord);
  let events: ProgressEvent[];
  try { events = projectAudit(records, runId).map(event => redact(event) as ProgressEvent); }
  catch { throw new RunQueryError('audit_invalid', AUDIT_FILE); }
  return { source: 'audit', runId, events };
}

export function loadEvents(runDir: string, source: EventSource = 'auto'): { source: LoadedSource; runId: string; events: ProgressEvent[] } {
  const root = openRunDir(runDir);
  return loadFromRoot(root, source, readRunJson(root));
}

function timeBound(value: number | string, name: string): (event: ProgressEvent) => number {
  if (typeof value === 'number' || /^\d+$/.test(value)) {
    const bound = Number(value);
    if (!Number.isSafeInteger(bound) || bound < 0) throw new RunQueryError('invalid_argument', name);
    return event => event.elapsedMs - bound;
  }
  const bound = Date.parse(value);
  if (!ISO_WITH_ZONE.test(value) || !Number.isFinite(bound)) throw new RunQueryError('invalid_argument', name);
  return event => Date.parse(event.at) - bound;
}

function matcher(filter: EventFilter): (event: ProgressEvent) => boolean {
  const lists: Array<[readonly string[] | undefined, (event: ProgressEvent) => string | undefined]> = [
    [filter.ops, event => event.op], [filter.kinds, event => event.kind], [filter.roles, event => event.role],
    [filter.challenges, event => event.challenge], [filter.statuses, event => event.status],
  ];
  const since = filter.since === undefined ? undefined : timeBound(filter.since, '--since');
  const until = filter.until === undefined ? undefined : timeBound(filter.until, '--until');
  return event => lists.every(([wanted, read]) => !wanted?.length || wanted.includes(read(event) ?? ''))
    && (filter.session === undefined || event.sessionId === filter.session)
    && (since === undefined || since(event) >= 0) && (until === undefined || until(event) <= 0);
}

function limitOf(limit: number | undefined): number {
  const value = limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) throw new RunQueryError('invalid_argument', '--limit');
  return value;
}

export function queryEvents(runDir: string, filter: EventFilter = {}): EventQuery {
  const matches = matcher(filter), limit = limitOf(filter.limit);
  const loaded = loadEvents(runDir, filter.source);
  const matched = loaded.events.filter(matches);
  return { source: loaded.source, totalMatched: matched.length, events: filter.tail ? matched.slice(-limit) : matched.slice(0, limit) };
}

/** 只做純子字串比對（對象是該事件的 JSONL 一行，如同對 jsonl 輸出做比對）：使用者的字串不編譯成正規表示式。 */
export function findEvents(runDir: string, needle: string, options: { source?: EventSource; ignoreCase?: boolean; limit?: number } = {}): EventQuery {
  if (!needle) throw new RunQueryError('invalid_argument', '--text');
  const limit = limitOf(options.limit);
  const fold = (text: string) => options.ignoreCase ? text.toLowerCase() : text;
  const wanted = fold(needle);
  const loaded = loadEvents(runDir, options.source);
  const matched = loaded.events.filter(event => fold(JSON.stringify(event)).includes(wanted));
  return { source: loaded.source, totalMatched: matched.length, events: matched.slice(0, limit) };
}

const tally = (counts: Map<string, number>, key: unknown): void => {
  if (typeof key === 'string') counts.set(key, (counts.get(key) ?? 0) + 1);
};
const sorted = (counts: Map<string, number>): Record<string, number> => Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));

/** 拒絕原因只出現在摘要前綴；沒有這個前綴的拒絕事件歸 `not_projected`，因此這裡不提供更細的分類。 */
function denialReason(event: ProgressEvent): string {
  const prefix = `${event.op} denied: `;
  return event.summary.startsWith(prefix) ? event.summary.slice(prefix.length) : NOT_PROJECTED;
}

function statistics(events: readonly ProgressEvent[]) {
  const ops = new Map<string, number>(), closures = new Map<string, number>(), checkpoints = new Map<string, number>();
  const denials = new Map<string, { op: string; reason: string; count: number }>();
  let deniedCount = 0, childIsolations = 0;
  for (const event of events) {
    tally(ops, event.op);
    if (event.op === 'solver.closure') tally(closures, event.facts?.trigger);
    if (event.op === 'solver.checkpoint') tally(checkpoints, event.facts?.reason);
    if (event.op === 'model.child_isolated') childIsolations += 1;
    if (event.status !== 'denied') continue;
    deniedCount += 1;
    const reason = denialReason(event), key = JSON.stringify([event.op, reason]);
    const entry = denials.get(key) ?? { op: event.op, reason, count: 0 };
    entry.count += 1;
    denials.set(key, entry);
  }
  return { eventCount: events.length, opCounts: sorted(ops), deniedCount,
    denialsByOpReason: [...denials.values()].sort((a, b) => b.count - a.count || a.op.localeCompare(b.op) || a.reason.localeCompare(b.reason)),
    closureTriggers: sorted(closures), checkpointReasons: sorted(checkpoints), childIsolations };
}

const stringOrNull = (value: unknown): string | null => typeof value === 'string' ? scrub(value) : null;
const countOrNull = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** 取不到的 usage 一律 `null`，不以 0 或估算代替。 */
function usageOf(total: unknown): RunSummary['usage'] {
  const usage = record(total) ? total : {};
  const availability = typeof usage.availability === 'string' ? scrub(usage.availability) : 'unavailable';
  const parts = [usage.input_tokens, usage.output_tokens, usage.reasoning_tokens].map(countOrNull);
  const observableTokens = availability === 'reported' && parts.every((part): part is number => part !== null)
    ? parts.reduce((sum, part) => sum + part, 0) : null;
  return { availability, observableTokens, lowerBound: typeof usage.lowerBound === 'boolean' ? usage.lowerBound : null };
}

export function querySummary(runDir: string, source: EventSource = 'auto'): RunSummary {
  const root = openRunDir(runDir), run = readRunJson(root);
  let loaded: ReturnType<typeof loadFromRoot> | undefined;
  try { loaded = loadFromRoot(root, source, run); }
  catch (error) {
    // 被取消的 run 只有 run.json；未指定來源時仍給得出狀態。其他情況照實回報缺檔或損壞。
    if (!(run && source === 'auto' && error instanceof RunQueryError && error.code === 'file_missing')) throw error;
  }
  const from = loaded === undefined ? 'run.json' as const : run === undefined ? loaded.source : `run.json+${loaded.source}` as const;
  return {
    runId: runIdOf(run), source: from, runJsonMissing: run === undefined,
    status: stringOrNull(run?.status) ?? 'unavailable', stopReason: stringOrNull(run?.stopReason), endReason: stringOrNull(run?.endReason),
    hostRounds: countOrNull(run?.hostRounds), model: stringOrNull(run?.model) ?? 'unavailable',
    admittedModelCalls: countOrNull(run?.admittedModelCalls), usage: usageOf(run?.usageTotal),
    ...statistics(loaded?.events ?? []),
  };
}

const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const escapeControl = (text: string): string => text.replace(UNPRINTABLE, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** 一個事件一行。刻意不輸出 `facts`：其中有角色寫的自由文字。 */
export function formatEventLine(event: ProgressEvent): string {
  const who = [event.role, event.challenge].filter(Boolean).join('/') || '-';
  return escapeControl(`${String(event.seq).padStart(5)} ${event.at} +${event.elapsedMs}ms ${event.status.padEnd(9)} ${event.kind}:${event.op} ${who} ${event.sessionId} | ${event.summary}`);
}

/**
 * 跟隨 `progress.jsonl`：先給既有的符合事件，之後給新增的完整行，直到 `signal` 中止。
 * `readRegular()` 一次讀完整檔且不回傳 inode，不能增量讀取，所以這裡自行以 `O_NOFOLLOW` 開檔。
 */
export async function followProgress(runDir: string, filter: Omit<EventFilter, 'source' | 'tail' | 'limit'>, onEvent: (event: ProgressEvent) => void,
  options: { pollMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  if (!Number.isSafeInteger(pollMs) || pollMs < POLL_RANGE[0] || pollMs > POLL_RANGE[1]) throw new RunQueryError('invalid_argument', '--poll-ms');
  const matches = matcher(filter), root = openRunDir(runDir), path = join(root, PROGRESS_FILE);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new RunQueryError(code === 'ENOENT' ? 'file_missing' : code === 'ELOOP' ? 'unsafe_path' : 'file_unreadable', PROGRESS_FILE);
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new RunQueryError('unsafe_path', PROGRESS_FILE);
    const decoder = new StringDecoder('utf8'), chunk = Buffer.alloc(64 * 1024);
    let offset = 0, pending = '', line = 0;
    for (;;) {
      let current: Stats;
      try { current = lstatSync(path); } catch { throw new RunQueryError('file_replaced', PROGRESS_FILE); }
      if (current.ino !== opened.ino || current.dev !== opened.dev) throw new RunQueryError('file_replaced', PROGRESS_FILE);
      const size = fstatSync(fd).size;
      if (size < offset) throw new RunQueryError('file_truncated', PROGRESS_FILE);
      while (offset < size) {
        const read = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
        if (read <= 0) break;
        offset += read;
        const parts = (pending + decoder.write(chunk.subarray(0, read))).split('\n');
        pending = parts.pop() ?? '';
        for (const part of parts) {
          line += 1;
          const at = `${PROGRESS_FILE}:${line}`;
          const event = toProgressEvent(parseJson(part, at), at);
          if (matches(event)) onEvent(event);
        }
      }
      if (options.signal?.aborted) return;
      try { await delay(pollMs, undefined, options.signal ? { signal: options.signal } : {}); }
      catch (error) { if (!options.signal?.aborted) throw error; }
      // 中止後仍回到迴圈頂端讀完最後一段，之後才結束。
    }
  } finally { closeSync(fd); }
}

const COMMON = { source: { type: 'string' } } as const;
const PAGED = { limit: { type: 'string' }, format: { type: 'string' } } as const;
const LISTS = ['op', 'kind', 'role', 'challenge', 'status'] as const;

export const USAGE = [
  '用法：npx --no-install tsx scripts/run-query.ts <summary|events|find> <runDir> [選項]',
  '  summary <runDir> [--source auto|progress|audit] [--json]',
  '  events  <runDir> [--source …] [--op a,b] [--kind …] [--role …] [--challenge …] [--status …] [--session id]',
  '          [--since ms|iso] [--until ms|iso] [--limit 1..5000] [--tail] [--follow [--poll-ms 50..10000]] [--format line|jsonl]',
  '  find    <runDir> --text <子字串> [--source …] [--ignore-case] [--limit 1..5000] [--format line|jsonl]',
  '退出碼：0 成功（含 0 筆）；1 缺檔、路徑不安全或檔案損壞；2 參數錯誤。',
].join('\n');

function chosen<const T extends string>(value: string | undefined, choices: readonly T[], fallback: T, flag: string): T {
  if (value === undefined) return fallback;
  const found = choices.find(choice => choice === value);
  if (found === undefined) throw new UsageError(`${flag} 只接受 ${choices.join('|')}`);
  return found;
}

function integer(value: string | undefined, range: readonly [number, number], flag: string): number | undefined {
  if (value === undefined) return undefined;
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(number >= range[0] && number <= range[1])) throw new UsageError(`${flag} 只接受 ${range[0]}..${range[1]} 的整數`);
  return number;
}

function parsed<O extends NonNullable<ParseArgsConfig['options']>>(args: readonly string[], options: O) {
  try {
    const { values, positionals } = parseArgs({ args: [...args], options, strict: true, allowPositionals: true });
    return { values, positionals };
  } catch (error) {
    // 訊息只含旗標名稱與用法，不含任何檔案內容。
    throw new UsageError((error as Error).message);
  }
}

function runDirOf(positionals: readonly string[]): string {
  const [runDir] = positionals;
  if (positionals.length !== 1 || !runDir) throw new UsageError('需要恰好一個 <runDir>');
  return runDir;
}

const sourceOf = (value: unknown): EventSource => chosen(value as string | undefined, ['auto', 'progress', 'audit'], 'auto', '--source');
const formatOf = (value: unknown): OutputFormat => chosen(value as string | undefined, ['line', 'jsonl'], 'line', '--format');
const emit = (format: OutputFormat, io: CliIo) => (event: ProgressEvent): void => io.stdout(format === 'jsonl' ? JSON.stringify(event) : formatEventLine(event));

function printSummary(summary: RunSummary, io: CliIo): void {
  const counts = (value: Record<string, number>) => Object.entries(value).map(([key, count]) => `${key}=${count}`).join(' ') || '-';
  const lines = [
    `runId: ${summary.runId}（來源 ${summary.source}）`,
    `status: ${summary.status}  stopReason: ${summary.stopReason ?? '-'}  endReason: ${summary.endReason ?? '-'}  hostRounds: ${summary.hostRounds ?? 'unavailable'}`,
    `model: ${summary.model}  admittedModelCalls: ${summary.admittedModelCalls ?? 'unavailable'}`,
    `usage: ${summary.usage.availability}  observableTokens: ${summary.usage.observableTokens ?? 'unavailable'}  lowerBound: ${summary.usage.lowerBound ?? 'unavailable'}`,
    `events: ${summary.eventCount}  denied: ${summary.deniedCount}  childIsolations: ${summary.childIsolations}`,
    `ops: ${counts(summary.opCounts)}`,
    `closureTriggers: ${counts(summary.closureTriggers)}`,
    `checkpointReasons: ${counts(summary.checkpointReasons)}`,
    ...summary.denialsByOpReason.map(item => `denied ${item.count}x ${item.op}: ${item.reason}`),
  ];
  for (const line of lines) io.stdout(escapeControl(line));
}

function summaryCommand(args: readonly string[], io: CliIo): void {
  const { values, positionals } = parsed(args, { ...COMMON, json: { type: 'boolean' } });
  const summary = querySummary(runDirOf(positionals), sourceOf(values.source));
  if (values.json) io.stdout(JSON.stringify(summary));
  else printSummary(summary, io);
}

async function eventsCommand(args: readonly string[], io: CliIo): Promise<void> {
  const { values, positionals } = parsed(args, { ...COMMON, ...PAGED, session: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' },
    op: { type: 'string' }, kind: { type: 'string' }, role: { type: 'string' }, challenge: { type: 'string' }, status: { type: 'string' },
    tail: { type: 'boolean' }, follow: { type: 'boolean' }, 'poll-ms': { type: 'string' } });
  const runDir = runDirOf(positionals);
  const [ops, kinds, roles, challenges, statuses] = LISTS.map(name => values[name]?.split(',').filter(Boolean));
  const filter: EventFilter = { source: sourceOf(values.source), ...(ops ? { ops } : {}), ...(kinds ? { kinds } : {}), ...(roles ? { roles } : {}),
    ...(challenges ? { challenges } : {}), ...(statuses ? { statuses } : {}), ...(values.session === undefined ? {} : { session: values.session }),
    ...(values.since === undefined ? {} : { since: values.since }), ...(values.until === undefined ? {} : { until: values.until }) };
  const format = formatOf(values.format);
  const limit = integer(values.limit, [1, MAX_LIMIT], '--limit');
  const pollMs = integer(values['poll-ms'], POLL_RANGE, '--poll-ms');
  if (values.follow) {
    if (filter.source === 'audit') throw new UsageError('--follow 只讀 progress.jsonl，不可搭配 --source audit');
    if (limit !== undefined || values.tail) throw new UsageError('--follow 不可搭配 --limit 或 --tail');
    const { source: _source, ...watched } = filter;
    await followProgress(runDir, watched, emit(format, io), { ...(pollMs === undefined ? {} : { pollMs }), ...(io.signal ? { signal: io.signal } : {}) });
    return;
  }
  if (pollMs !== undefined) throw new UsageError('--poll-ms 只搭配 --follow');
  const result = queryEvents(runDir, { ...filter, ...(limit === undefined ? {} : { limit }), tail: values.tail ?? false });
  result.events.forEach(emit(format, io));
  if (result.totalMatched > result.events.length) io.stderr(`符合 ${result.totalMatched} 筆，只輸出 ${result.events.length} 筆；用 --limit 或 --tail 調整。`);
}

function findCommand(args: readonly string[], io: CliIo): void {
  const { values, positionals } = parsed(args, { ...COMMON, ...PAGED, text: { type: 'string' }, 'ignore-case': { type: 'boolean' } });
  const runDir = runDirOf(positionals);
  if (!values.text) throw new UsageError('find 需要 --text <子字串>');
  const limit = integer(values.limit, [1, MAX_LIMIT], '--limit');
  const format = formatOf(values.format);
  const result = findEvents(runDir, values.text, { source: sourceOf(values.source), ignoreCase: values['ignore-case'] ?? false, ...(limit === undefined ? {} : { limit }) });
  result.events.forEach(emit(format, io));
  if (result.totalMatched > result.events.length) io.stderr(`符合 ${result.totalMatched} 筆，只輸出 ${result.events.length} 筆；用 --limit 調整。`);
}

const COMMANDS: Record<string, (args: readonly string[], io: CliIo) => void | Promise<void>> = {
  summary: summaryCommand, events: eventsCommand, find: findCommand,
};

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [name = '', ...rest] = argv;
  if (name === '--help' || name === '-h' || rest.includes('--help') || rest.includes('-h')) { io.stdout(USAGE); return 0; }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) { io.stderr(USAGE); return 2; }
  try {
    await command(rest, io);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) { io.stderr(`參數錯誤：${error.message}\n${USAGE}`); return 2; }
    // `invalid_argument` 由查詢函式丟出（例如時間格式），同屬旗標錯誤。
    if (error instanceof RunQueryError) { io.stderr(`run-query: ${error.message}`); return error.code === 'invalid_argument' ? 2 : 1; }
    throw error;
  }
}
