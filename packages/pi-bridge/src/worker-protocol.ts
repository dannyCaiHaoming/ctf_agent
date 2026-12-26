/**
 * 父行程（`server.ts`）與受管 Pi Worker（`worker-entry.ts`）之間的管理面協定。
 *
 * 通道是 spawn 建立的兩條私有管線：父→Worker 走 stdin，Worker→父走 fd 3，各是一行一個 JSON。只有這兩個行程
 * 持有端點、不開任何連接埠，所以不需要另外的 token；stdout 不承載協定，函式庫印出的雜訊不會混進來。
 * 兩端共用本檔，因此只匯入型別與 node 內建（Worker 的 cwd 是隔離目錄，沒有 tsconfig 路徑別名）。
 */
import type { Readable } from 'node:stream';
import type { EngineClient, GateRequestLedger, PiHostExtensionOptions } from './contracts.js';
import type { DeliverMessageInput, PiEngineRuntimeOptions, PiRuntimeEvent, SessionExtensionMeta } from './session-runtime.js';

export const PINNED_PI_VERSION = '1.11.0';
export const PROTOCOL_FD = 3;
/** Worker 收到關閉或父行程消失後，最多花這麼久收尾，之後一律 SIGKILL 整個進程組。 */
export const SHUTDOWN_DEADLINE_MS = 3_000;
const MAX_ERROR_TEXT = 400;

// -- 方法表 ------------------------------------------------------------------------------------------------------

/** 一個 `EngineClient` 方法：參數是它的第一個引數（`CallOptions` 的中止訊號另以 `cancel` 訊息傳送）。 */
type EngineCall<F extends (input: never, ...rest: never[]) => Promise<unknown>> = {
  params: NonNullable<Parameters<F>[0]>;
  result: Awaited<ReturnType<F>>;
};
type Session = EngineClient['session'];
interface Call<Params, Result> { params: Params; result: Result }
type NoParams = Record<string, never>;

export interface WorkerCalls {
  track: Call<{ sessionID: string }, void>;
  'app.agents': EngineCall<EngineClient['app']['agents']>;
  'app.skills': EngineCall<EngineClient['app']['skills']>;
  'session.create': EngineCall<Session['create']>;
  'session.get': EngineCall<Session['get']>;
  'session.children': EngineCall<Session['children']>;
  'session.status': EngineCall<Session['status']>;
  'session.promptAsync': EngineCall<Session['promptAsync']>;
  'session.abort': EngineCall<Session['abort']>;
  'session.compact': EngineCall<Session['compact']>;
  'session.messages': EngineCall<Session['messages']>;
  deliverMessage: Call<{ sessionID: string; input: DeliverMessageInput }, { id: string }>;
  prepareForDelivery: Call<{ sessionID: string }, void>;
  abortCompaction: Call<{ sessionID: string }, void>;
  stopAll: Call<NoParams, void>;
  errors: Call<NoParams, readonly string[]>;
  extensionErrors: Call<{ sessionID: string }, SessionExtensionMeta['extensionErrors']>;
  gateLedgers: Call<NoParams, Readonly<Record<string, GateRequestLedger>>>;
  close: Call<NoParams, void>;
}
export type WorkerMethod = keyof WorkerCalls;

// -- 訊息 --------------------------------------------------------------------------------------------------------

/** provider 請求的 fetch 標頭／主體時限（毫秒）；0 停用。 */
export interface FetchTimeouts { readonly headersMs: number; readonly bodyMs: number }

/** 啟動參數（第一則訊息）。只含可序列化的受管設定，不放命令列或環境變數。 */
export interface WorkerInit {
  readonly extensionModulePath: string;
  readonly extension: Omit<PiHostExtensionOptions, 'subagentPort' | 'sessionHooks'>;
  readonly runtime: Pick<PiEngineRuntimeOptions,
    'config' | 'roles' | 'rootDir' | 'skillRoot' | 'agentsFile' | 'defaultAgent' | 'retry' | 'compaction' | 'compactionRule' | 'toolOutput' | 'wakeRetry'>;
  /** 啟動自檢用的拋棄式 session 目錄。 */
  readonly probeDir: string;
  readonly fetchTimeouts: FetchTimeouts;
}

export type ParentMessage =
  | { readonly type: 'init'; readonly init: WorkerInit }
  | { readonly type: 'request'; readonly id: number; readonly method: WorkerMethod; readonly params: unknown }
  | { readonly type: 'cancel'; readonly id: number };

export type StartupErrorCode = 'version_mismatch' | 'extension_failed' | 'runtime_failed';
export interface WireError { readonly name: string; readonly message: string }

export type WorkerMessage =
  | { readonly type: 'ready'; readonly version: string }
  | { readonly type: 'startup_error'; readonly code: StartupErrorCode; readonly message: string }
  | { readonly type: 'response'; readonly id: number; readonly ok: true; readonly result?: unknown }
  | { readonly type: 'response'; readonly id: number; readonly ok: false; readonly error: WireError }
  | { readonly type: 'event'; readonly event: PiRuntimeEvent };

// -- 框架與遮蔽 --------------------------------------------------------------------------------------------------

export const encodeMessage = (message: ParentMessage | WorkerMessage): string => `${JSON.stringify(message)}\n`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const STARTUP_ERROR_CODES: Readonly<Record<StartupErrorCode, true>> = { version_mismatch: true, extension_failed: true, runtime_failed: true };

/** 父行程收到的值要先過這裡：Worker 裡的 extension 寫得到同一條管線，合法 JSON 不代表是協定訊息。 */
export function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'ready':
      return isText(value.version);
    case 'startup_error':
      return isText(value.code) && Object.hasOwn(STARTUP_ERROR_CODES, value.code) && isText(value.message);
    case 'response':
      if (!Number.isSafeInteger(value.id)) return false;
      return value.ok === true || (value.ok === false && isRecord(value.error) && isText(value.error.name) && isText(value.error.message));
    case 'event':
      return isRecord(value.event) && isText(value.event.type) && isText(value.event.error);
    default:
      return false;
  }
}

/** 逐行解析；`JSON.stringify` 不會輸出裸換行。解不開的行交給 `onUnreadable`：靜默丟棄會讓等回覆的一方永遠等下去。 */
export function readMessages(stream: Readable, onMessage: (message: unknown) => void, onUnreadable: () => void): void {
  let pending: string[] = [];
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      pending.push(chunk.slice(start, end));
      const line = pending.join('');
      pending = [];
      start = end + 1;
      let message: unknown;
      try { message = JSON.parse(line); } catch { onUnreadable(); continue; }
      onMessage(message);
    }
    if (start < chunk.length) pending.push(chunk.slice(start));
  });
}

/** 錯誤文字離開行程前一律經過：遮蔽已知秘密、壓掉控制字元、限制長度。長的秘密先換，避免留下片段。 */
export function createRedactor(secrets: readonly string[]): (text: string, limit?: number) => string {
  const ordered = [...new Set(secrets.filter((secret) => secret.length >= 4))].sort((a, b) => b.length - a.length);
  return (text, limit = MAX_ERROR_TEXT) => {
    let clean = String(text);
    for (const secret of ordered) clean = clean.replaceAll(secret, '[redacted]');
    clean = clean.replace(/[\u0000-\u001f\u007f]+/g, ' ');
    return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
  };
}

/** 帳本裡唯一的自由文字是紀錄的 `detail`：離開行程前與落盤前都要遮蔽。 */
export function mapLedgerDetails(ledgers: Readonly<Record<string, GateRequestLedger>>, detail: (text: string) => string): Record<string, GateRequestLedger> {
  const clean = <T extends { readonly detail?: string }>(record: T): T => (record.detail === undefined ? record : { ...record, detail: detail(record.detail) });
  return Object.fromEntries(Object.entries(ledgers).map(([sessionID, ledger]) =>
    [sessionID, { ...ledger, requests: ledger.requests.map(clean), refusals: ledger.refusals.map(clean) }]));
}

/** 代理網址可能帶帳密。 */
export function proxySecrets(env: Readonly<Record<string, string | undefined>>): string[] {
  return ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap((name) => {
    const value = env[name];
    if (!value || !URL.canParse(value)) return [];
    const { username, password } = new URL(value);
    return username || password ? [value, username, password] : [];
  });
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
