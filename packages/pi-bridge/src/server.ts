/**
 * 父行程端：啟動受管 Pi Worker，並以 `EngineClient` 契約操作它（定稿 §3.1、§8.5、§14.4）。
 *
 * - Worker 是獨立進程組，環境從零組成：不帶宿主的 HOME、agent 目錄、來源金鑰變數或其他變數。
 * - 代理只收 http(s)，迴路位址一律直連；憑證只以 `CTF_PI_KEY_n` 進 Worker。
 * - stdin 管線保持開啟：本行程結束（含 SIGKILL）時 Worker 讀到 EOF，自行結束整個進程組。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeEnvironment } from '@ctf/policy';
import type { CallOptions, CompactOutcome, EngineClient, GateRequestLedger, PiHostExtensionOptions, Result } from './contracts.js';
import { createMessageID } from './identity-map.js';
import { blocked, HOST_KEY_PREFIX, PROVIDER_TIMER_MAX_MS, type LoadedPiConfig } from './pi-config.js';
import type { DeliverMessageInput, DeliverMessageOptions, PiEngineRuntimeOptions, PiRuntimeEvent, SessionExtensionMeta } from './session-runtime.js';
import {
  createRedactor, encodeMessage, errorText, isWorkerMessage, mapLedgerDetails, PINNED_PI_VERSION, PROTOCOL_FD, proxySecrets, readMessages, SHUTDOWN_DEADLINE_MS,
  type FetchTimeouts, type ParentMessage, type StartupErrorCode, type WorkerCalls, type WorkerInit, type WorkerMessage, type WorkerMethod,
} from './worker-protocol.js';

const STARTUP_TIMEOUT_MS = 60_000;
/** 大於 Worker 自己的收尾期限，讓它先自行結束。 */
const CLOSE_TIMEOUT_MS = SHUTDOWN_DEADLINE_MS + 2_000;
/** 呼叫端中止後等 Worker 回覆的時間；逾期就放棄等待，結果視為不明。 */
const CANCEL_GRACE_MS = 5_000;
const KILL_WAIT_MS = 5_000;
const DRAIN_MS = 500;
const MAX_EVENT_BACKLOG = 100;
const OUTPUT_TAIL = 4_000;
/** 結束原因只取尾段；要裝得下 Worker 一整行診斷（標籤加上遮蔽後限長的訊息）。 */
const EXIT_DETAIL_CHARS = 600;
/** 與 Node fetch 預設相同的保底時限。 */
const FETCH_TIMEOUT_FLOOR_MS = 300_000;
/** fetch 時限晚於 gate 時限的餘量（undici 計時粒度約一秒）。 */
const FETCH_TIMEOUT_MARGIN_MS = 30_000;
const HOST_KEY = new RegExp(`^${HOST_KEY_PREFIX}\\d+$`);
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const;

export type HostExtensionSettings = Omit<PiHostExtensionOptions, 'subagentPort' | 'sessionHooks'>;

export interface StartManagedPiOptions extends Pick<PiEngineRuntimeOptions, 'agentsFile' | 'defaultAgent' | 'retry' | 'compaction' | 'compactionRule' | 'toolOutput' | 'wakeRetry'> {
  /** `loadPiConfig()`／`translatePiConfig()` 的結果。 */
  readonly config: LoadedPiConfig;
  readonly roles: NonNullable<PiEngineRuntimeOptions['roles']>;
  /** 宿主 extension 模組（`apps/pi-extension` 的公開入口）的絕對路徑，由 Worker 動態載入。 */
  readonly extensionModulePath: string;
  readonly extension: HostExtensionSettings;
  /** 必須接上，事件是「已回報受理之後才失敗」的唯一通道。也可之後以 `onRuntimeEvent()` 訂閱。 */
  readonly onRuntimeEvent?: (event: PiRuntimeEvent) => void;
  /** 本次 run 的 Worker 狀態目錄；省略時用一次性暫存目錄，`close()` 時刪除。 */
  readonly stateDir?: string;
  /** 中止啟動；啟動完成後中止等同 `close()`。 */
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  /** provider 請求的 fetch 標頭／主體時限（毫秒）；`false` 停用。省略時依 gate 設定決定，見 `managedFetchTimeouts()`。 */
  readonly fetchTimeoutMs?: number | false;
}

export interface WorkerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** 結束原因的線索（遮蔽、限長）：協定錯誤或 stderr 尾段。外部訊號、OOM killer 這類沒有輸出的結束不帶。 */
  readonly detail?: string;
}

export interface ManagedPi {
  readonly client: EngineClient;
  readonly version: string;
  /** Worker 行程結束（含異常退出）時完成。 */
  readonly exited: Promise<WorkerExit>;
  deliverMessage: (sessionID: string, input: DeliverMessageInput, options?: DeliverMessageOptions) => Promise<{ id: string }>;
  prepareForDelivery: (sessionID: string) => Promise<void>;
  abortCompaction: (sessionID: string) => Promise<void>;
  /** 停掉全部 session；之後這個 runtime 不可再用，每個 run 啟動新的 Worker。 */
  stopAll: () => Promise<void>;
  /** 訂閱 runtime 事件；沒有訂閱者時保留最近的事件，補送給下一個訂閱者。回傳取消訂閱。 */
  onRuntimeEvent: (listener: (event: PiRuntimeEvent) => void) => () => void;
  errors: () => Promise<readonly string[]>;
  extensionErrors: (sessionID: string) => Promise<SessionExtensionMeta['extensionErrors']>;
  /** 各 session（含子代理）gate 帳本的唯讀快照，以 sessionID 為鍵；須在 `close()` 之前取，Worker 結束即不可得。 */
  gateLedgers: () => Promise<Readonly<Record<string, GateRequestLedger>>>;
  /** 請 Worker 收尾，逾期 SIGKILL 整個進程組；之後任何呼叫都 reject。可重複呼叫。 */
  close: () => Promise<void>;
}

export type ManagedPiStartupCode = StartupErrorCode | 'timeout' | 'worker_exited';

export class ManagedPiStartupError extends Error {
  constructor(readonly code: ManagedPiStartupCode, detail: string) {
    const misconfigured = code !== 'timeout' && code !== 'worker_exited';
    super(`${misconfigured ? 'blocked_configuration: ' : ''}managed Pi worker ${code}: ${detail}`);
    this.name = 'ManagedPiStartupError';
  }
}

// -- 環境與啟動命令 ----------------------------------------------------------------------------------------------

/** 代理只收 http(s)：Node 不支援的代理放行會靜默直連。錯誤訊息不回顯網址（可能含帳密）。 */
function proxyEnvironment(host: NodeJS.ProcessEnv): Record<string, string> {
  // 小寫優先，與 undici 的環境代理一致。
  const read = (name: string): string | undefined => host[name.toLowerCase()] || host[name] || undefined;
  const env: Record<string, string> = {};
  for (const name of PROXY_VARIABLES) {
    const value = read(name);
    if (value === undefined) continue;
    if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) throw blocked(`${name} must be an http or https proxy URL`);
    env[name] = value;
  }
  // Node 的環境代理不讀 ALL_PROXY：補到沒設定的兩個。
  if (env.ALL_PROXY !== undefined) {
    env.HTTP_PROXY ??= env.ALL_PROXY;
    env.HTTPS_PROXY ??= env.ALL_PROXY;
  }
  // undici 8 把 `*.host` 讀成只含子網域；Node 內建 fetch 連 `host` 本身一起直連，改寫成兩邊同義的 `.host`。
  const bypass = (read('NO_PROXY') ?? '').split(/[\s,]+/).filter(Boolean).map((item) => item.replace(/^\*\./, '.'));
  env.NO_PROXY = [...new Set([...bypass, '127.0.0.1', 'localhost'])].join(',');
  return env;
}

function providerKeyEnvironment(config: LoadedPiConfig): Record<string, string> {
  if (Object.keys(config.environment).some((name) => !HOST_KEY.test(name))) {
    throw blocked('the Pi config environment may only carry host-owned key variables');
  }
  return { ...config.environment };
}

/** 從 .ts 原始碼執行（開發與測試）時以 tsx 載入器啟動同目錄的 `worker-entry.ts`；編譯後直接執行 `.js`。 */
function workerArguments(): string[] {
  const self = fileURLToPath(import.meta.url);
  if (!self.endsWith('.ts')) return [join(dirname(self), 'worker-entry.js')];
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  return [`--import=${loader}`, join(dirname(self), 'worker-entry.ts')];
}

/**
 * fetch 的時限是 gate 三段計時之外的保底：gate 的計時全是選填，沒有保底時停住的串流永遠不結束。
 * 保底不早於任何受管 provider 的 gate 時限。dispatcher 整個 Worker 共用，任一 provider 對某段計時明寫 `false`
 * （`headerMs` 對標頭、`streamIdleMs` 對主體）就停用那一段；`requestMs` 是全程時限，fetch 沒有對應項目。
 */
export function managedFetchTimeouts(providers: LoadedPiConfig['providers'], override?: number | false): FetchTimeouts {
  if (override !== undefined) {
    const ms = override === false ? 0 : override;
    return { headersMs: ms, bodyMs: ms };
  }
  const timeouts = Object.values(providers).map((provider) => provider.timeouts);
  const limits = timeouts.flatMap(({ requestMs, headerMs, streamIdleMs }) => [requestMs, headerMs, streamIdleMs]);
  const longest = Math.max(0, ...limits.filter((limit) => typeof limit === 'number'));
  const backstop = Math.min(PROVIDER_TIMER_MAX_MS, Math.max(FETCH_TIMEOUT_FLOOR_MS, longest + FETCH_TIMEOUT_MARGIN_MS));
  return {
    headersMs: timeouts.some((entry) => entry.headerMs === false) ? 0 : backstop,
    bodyMs: timeouts.some((entry) => entry.streamIdleMs === false) ? 0 : backstop,
  };
}

/** Worker 只收受管登記與它用得到的選項：原設定文件、來源變數名與憑證值不送過去。 */
function workerInit(options: StartManagedPiOptions, stateDir: string): WorkerInit {
  const { controlUrl, controlToken, tools, skillRoot, requestTimeoutMs, toolInventory, toolSummary } = options.extension;
  const { model, providers, agents, effectiveAllowedModels } = options.config;
  const { roles, agentsFile, defaultAgent, retry, compaction, compactionRule, toolOutput, wakeRetry } = options;
  return {
    extensionModulePath: options.extensionModulePath,
    extension: { controlUrl, controlToken, tools, skillRoot, requestTimeoutMs, toolInventory, toolSummary },
    runtime: {
      config: { model, providers, agents, effectiveAllowedModels, config: {}, environment: {}, keySources: {}, secrets: [] },
      roles, rootDir: join(stateDir, 'sessions'), skillRoot, agentsFile, defaultAgent, retry, compaction, compactionRule, toolOutput, wakeRetry,
    },
    probeDir: join(stateDir, 'probe'),
    fetchTimeouts: managedFetchTimeouts(providers, options.fetchTimeoutMs),
  };
}

// -- 行程與管理面 ------------------------------------------------------------------------------------------------

/** `signal` 0 只探測。進程組裡沒有任何行程時回 false。 */
function signalGroup(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function groupExited(pid: number | undefined, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (signalGroup(pid, 0)) {
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
  return true;
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  const cancel = new AbortController();
  try {
    return await Promise.race([promise.then(() => true), delay(timeoutMs, false, { signal: cancel.signal })]);
  } finally {
    cancel.abort();
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

class WorkerProcess {
  /** 行程結束、管線裡的回覆處理完、在途呼叫收場之後完成。 */
  readonly exited: Promise<WorkerExit>;
  /** 行程結束當下整組 SIGKILL 的結果：進程組是否消失。 */
  readonly #reaped: Promise<boolean>;
  /** Worker 回報的 Pi 版本；啟動失敗或提早退出時 reject。 */
  readonly ready: Promise<string>;
  readonly #child: ChildProcess;
  readonly #redact: (text: string, limit?: number) => string;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(event: PiRuntimeEvent) => void>();
  readonly #backlog: PiRuntimeEvent[] = [];
  #settleReady!: { readonly resolve: (version: string) => void; readonly reject: (error: unknown) => void };
  #sequence = 0;
  /** 設定後不再接受呼叫。 */
  #refusal: Error | undefined;
  #closing: Promise<void> | undefined;
  /** stdout／stderr 的尾段，只用來說明啟動失敗。 */
  #output = '';
  /** stderr 的尾段，用來說明啟動後的異常結束。 */
  #stderr = '';
  #protocolFailure: string | undefined;

  constructor(child: ChildProcess, redact: (text: string, limit?: number) => string) {
    this.#child = child;
    this.#redact = redact;
    this.ready = new Promise((resolve, reject) => { this.#settleReady = { resolve, reject }; });
    this.ready.catch(() => undefined);
    // spawn 失敗時沒有任何管線。
    const channel = child.stdio?.[PROTOCOL_FD] as Readable | undefined;
    const closed = (stream: Readable | null | undefined): Promise<void> =>
      new Promise((done) => { if (stream) stream.once('close', () => done()); else done(); });
    const drained = Promise.all([closed(channel), closed(child.stderr)]);
    if (channel) {
      channel.on('error', () => undefined);
      readMessages(channel, (message) => this.#receive(message), () => this.#protocolError('unreadable line'));
    }
    child.stdin?.on('error', () => undefined);
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        this.#output = (this.#output + text).slice(-OUTPUT_TAIL);
        if (stream === child.stderr) this.#stderr = (this.#stderr + text).slice(-OUTPUT_TAIL);
      });
    }
    const killWithParent = (): void => { signalGroup(child.pid, 'SIGKILL'); };
    process.on('exit', killWithParent);
    const ended = new Promise<WorkerExit>((done) => {
      child.once('exit', (code, signal) => done({ code, signal }));
      child.on('error', () => { if (child.pid === undefined) done({ code: null, signal: null }); });
    });
    this.#reaped = ended.then(() => {
      // Worker 不論怎麼結束，同組的孫行程都不能留下。組號只在這時確定還是自己的，之後不再對它送訊號。
      signalGroup(child.pid, 'SIGKILL');
      process.off('exit', killWithParent);
      return groupExited(child.pid, KILL_WAIT_MS);
    });
    this.exited = ended.then(async (status) => {
      // 先讓管線裡最後的回覆與診斷處理完。
      await settlesWithin(drained, DRAIN_MS);
      const detail = this.#exitDetail();
      const exit: WorkerExit = detail ? { ...status, detail } : status;
      this.#gone(exit);
      for (const stream of [channel, child.stdin, child.stdout, child.stderr]) stream?.destroy();
      return exit;
    });
  }

  send(message: ParentMessage): void {
    const input = this.#child.stdin;
    if (input?.writable) input.write(encodeMessage(message));
  }

  /**
   * 一次遠端呼叫。中止時通知 Worker，仍以它的回覆為準（斷開等待不等於撤銷）；逾寬限沒有回覆才放棄：
   * 有 `abandoned` 就回傳它的值，否則以中止原因 reject。
   */
  request<M extends WorkerMethod>(method: M, params: WorkerCalls[M]['params'], signal?: AbortSignal,
    abandoned?: () => WorkerCalls[M]['result']): Promise<WorkerCalls[M]['result']> {
    if (this.#refusal) return Promise.reject(this.#refusal);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      let grace: NodeJS.Timeout | undefined;
      const settle = (): void => {
        clearTimeout(grace);
        signal?.removeEventListener('abort', cancel);
        this.#pending.delete(id);
      };
      const cancel = (): void => {
        this.send({ type: 'cancel', id });
        grace = setTimeout(() => {
          settle();
          if (abandoned) resolve(abandoned());
          else reject(signal?.reason);
        }, CANCEL_GRACE_MS);
      };
      this.#pending.set(id, {
        resolve: (value) => { settle(); resolve(value as WorkerCalls[M]['result']); },
        reject: (error) => { settle(); reject(signal?.aborted ? signal.reason : error); },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      this.send({ type: 'request', id, method, params });
    });
  }

  onRuntimeEvent(listener: (event: PiRuntimeEvent) => void): () => void {
    this.#listeners.add(listener);
    for (const event of this.#backlog.splice(0)) this.#notify(listener, event);
    return () => { this.#listeners.delete(listener); };
  }

  close(timeoutMs: number): Promise<void> {
    this.#closing ??= this.#shutdown(timeoutMs);
    return this.#closing;
  }

  async kill(): Promise<void> {
    this.#refusal ??= new Error('managed pi closed');
    this.#killRunningGroup();
    if (!(await settlesWithin(this.#reaped, KILL_WAIT_MS)) || !(await this.#reaped)) throw new Error('managed Pi worker process group did not exit');
    await this.exited;
  }

  /** Worker 只遮得掉它自己拿到的秘密；本行程有完整清單（例如 baseUrl 引用的值），離開前再遮一次。 */
  scrub(text: string): string {
    return this.#redact(text, Infinity);
  }

  async #shutdown(timeoutMs: number): Promise<void> {
    this.#refusal ??= new Error('managed pi closed');
    this.send({ type: 'request', id: ++this.#sequence, method: 'close', params: {} });
    await settlesWithin(this.exited, timeoutMs);
    await this.kill();
    if (this.#backlog.length > 0) process.emitWarning(`${this.#backlog.length} runtime events were never observed`, 'ManagedPi');
  }

  /** 行程已結束時什麼都不做：整組已在結束當下清過，舊 pid 之後可能被別的行程重用。 */
  #killRunningGroup(): void {
    if (this.#child.exitCode === null && this.#child.signalCode === null) signalGroup(this.#child.pid, 'SIGKILL');
  }

  /** 管線內容不能信了（例如 extension 直接寫 fd 3）：不再解讀，啟動與在途呼叫一併失敗並收掉 Worker。 */
  #protocolError(what: string): void {
    if (this.#protocolFailure !== undefined) return;
    this.#protocolFailure = `protocol error: ${what}`;
    this.#refusal ??= new Error(`managed Pi worker ${this.#protocolFailure}`);
    this.#settleReady.reject(new ManagedPiStartupError('worker_exited', this.#protocolFailure));
    for (const pending of [...this.#pending.values()]) pending.reject(this.#refusal);
    this.#killRunningGroup();
  }

  #exitDetail(): string {
    const stderr = this.#redact(this.#stderr, Infinity).trim().slice(-EXIT_DETAIL_CHARS);
    return [this.#protocolFailure, stderr].filter(Boolean).join('; ').slice(0, EXIT_DETAIL_CHARS);
  }

  #receive(message: unknown): void {
    if (this.#protocolFailure !== undefined) return;
    if (!isWorkerMessage(message)) {
      this.#protocolError('unexpected message');
      return;
    }
    switch (message.type) {
      case 'ready':
        this.#settleReady.resolve(message.version);
        return;
      case 'startup_error':
        this.#settleReady.reject(new ManagedPiStartupError(message.code, this.#redact(message.message)));
        return;
      case 'response': {
        const pending = this.#pending.get(message.id);
        if (message.ok) pending?.resolve(message.result);
        else pending?.reject(Object.assign(new Error(this.scrub(message.error.message)), { name: message.error.name }));
        return;
      }
      case 'event': {
        const event = { ...message.event, error: this.scrub(message.event.error) };
        if (this.#listeners.size === 0) {
          this.#backlog.push(event);
          if (this.#backlog.length > MAX_EVENT_BACKLOG) this.#backlog.shift();
        }
        for (const listener of this.#listeners) this.#notify(listener, event);
      }
    }
  }

  #notify(listener: (event: PiRuntimeEvent) => void, event: PiRuntimeEvent): void {
    try {
      listener(event);
    } catch (error) {
      process.emitWarning(`onRuntimeEvent listener failed: ${this.#redact(errorText(error))}`, 'ManagedPi');
    }
  }

  #gone({ code, signal, detail }: WorkerExit): void {
    const how = signal ?? `code ${code}`;
    this.#refusal ??= new Error(`managed Pi worker exited (${how})${detail ? `: ${detail}` : ''}`);
    this.#settleReady.reject(new ManagedPiStartupError('worker_exited', `${how} ${this.#redact(this.#output, Infinity).slice(-400)}`));
    for (const pending of [...this.#pending.values()]) pending.reject(this.#refusal);
  }
}

// -- EngineClient -------------------------------------------------------------------------------------------------

/** `compact` 以值回報中止（不 reject）；id 在本端決定，Worker 沒有回覆時仍能回報同一個。 */
function compact(worker: WorkerProcess, input: { sessionID: string; id?: string }, opts?: CallOptions): Promise<Result<CompactOutcome>> {
  const id = input.id ?? createMessageID();
  if (opts?.signal?.aborted) return Promise.resolve({ data: { state: 'not_sent', id, reason: 'aborted' } });
  return worker.request('session.compact', { ...input, id }, opts?.signal, () => ({ data: { state: 'unknown', id, reason: 'aborted' } }));
}

function engineClient(worker: WorkerProcess): EngineClient {
  return {
    track: (sessionID) => { worker.request('track', { sessionID }).catch(() => undefined); },
    app: {
      agents: (input = {}, opts) => worker.request('app.agents', input, opts?.signal),
      skills: (input = {}, opts) => worker.request('app.skills', input, opts?.signal),
    },
    session: {
      create: (input, opts) => worker.request('session.create', input, opts?.signal),
      get: (input, opts) => worker.request('session.get', input, opts?.signal),
      children: (input, opts) => worker.request('session.children', input, opts?.signal),
      status: (input = {}, opts) => worker.request('session.status', input, opts?.signal),
      promptAsync: (input, opts) => worker.request('session.promptAsync', input, opts?.signal),
      abort: (input, opts) => worker.request('session.abort', input, opts?.signal),
      compact: (input, opts) => compact(worker, input, opts),
      messages: (input, opts) => worker.request('session.messages', input, opts?.signal),
    },
  };
}

// -- 啟動 --------------------------------------------------------------------------------------------------------

async function awaitReady(worker: WorkerProcess, timeoutMs: number, signal: AbortSignal | undefined): Promise<string> {
  const settled = new AbortController();
  const timeout = delay(timeoutMs, undefined, { signal: settled.signal }).then(() => {
    throw new ManagedPiStartupError('timeout', `not ready within ${timeoutMs} ms`);
  });
  const aborted = new Promise<never>((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true, signal: settled.signal });
  });
  try {
    const version = await Promise.race([worker.ready, timeout, aborted]);
    if (version !== PINNED_PI_VERSION) throw new ManagedPiStartupError('version_mismatch', `Pi ${PINNED_PI_VERSION} is required`);
    return version;
  } finally {
    settled.abort();
  }
}

async function spawnWorker(options: StartManagedPiOptions, stateDir: string, proxy: Record<string, string>,
  keys: Record<string, string>): Promise<WorkerProcess> {
  const directory = (name: string): string => join(stateDir, name);
  await Promise.all(['home', 'agent', 'cwd', 'sessions'].map((name) => mkdir(directory(name), { recursive: true })));
  const env = {
    ...safeEnvironment(),
    HOME: directory('home'), PI_CODING_AGENT_DIR: directory('agent'), PI_OFFLINE: '1', NODE_USE_ENV_PROXY: '1',
    ...proxy, ...keys,
  };
  options.signal?.throwIfAborted();
  const child = spawn(process.execPath, workerArguments(), { cwd: directory('cwd'), env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const worker = new WorkerProcess(child, createRedactor([
    ...options.config.secrets, ...Object.values(keys), options.extension.controlToken, ...proxySecrets(proxy),
  ]));
  if (options.onRuntimeEvent) worker.onRuntimeEvent(options.onRuntimeEvent);
  worker.send({ type: 'init', init: workerInit(options, stateDir) });
  return worker;
}

/** 啟動受管 Worker 並等它就緒。任何啟動失敗都先收掉整個進程組再 reject。 */
export async function startManagedPi(options: StartManagedPiOptions): Promise<ManagedPi> {
  options.signal?.throwIfAborted();
  const { extensionModulePath, extension, fetchTimeoutMs } = options;
  // Worker 的 cwd 是隔離目錄，相對路徑會指到別處。
  if (!isAbsolute(extensionModulePath) || !isAbsolute(extension.skillRoot)) throw blocked('extensionModulePath and skillRoot must be absolute paths');
  if (typeof fetchTimeoutMs === 'number' && !(Number.isSafeInteger(fetchTimeoutMs) && fetchTimeoutMs >= 1 && fetchTimeoutMs <= PROVIDER_TIMER_MAX_MS)) {
    throw blocked(`fetchTimeoutMs must be false or an integer 1..${PROVIDER_TIMER_MAX_MS}`);
  }
  // 代理與金鑰名稱在建立任何目錄或行程之前檢查。
  const proxy = proxyEnvironment(process.env);
  const keys = providerKeyEnvironment(options.config);
  const temporary = options.stateDir === undefined;
  const stateDir = options.stateDir === undefined ? await mkdtemp(join(tmpdir(), 'ctf-pi-worker-')) : resolve(options.stateDir);
  const removeState = async (): Promise<void> => { if (temporary) await rm(stateDir, { recursive: true, force: true }); };

  let worker: WorkerProcess | undefined;
  let version: string;
  try {
    worker = await spawnWorker(options, stateDir, proxy, keys);
    version = await awaitReady(worker, options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS, options.signal);
  } catch (error) {
    // 收尾本身的失敗不能蓋掉啟動失敗的原因。
    await worker?.kill().catch((failure: unknown) => process.emitWarning(errorText(failure), 'ManagedPi'));
    await removeState();
    throw error;
  }

  const running = worker;
  const close = async (): Promise<void> => {
    options.signal?.removeEventListener('abort', onAbort);
    await running.close(options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS);
    await removeState();
  };
  const onAbort = (): void => { close().catch((error: unknown) => process.emitWarning(errorText(error), 'ManagedPi')); };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    client: engineClient(running),
    version,
    exited: running.exited,
    deliverMessage: (sessionID, input, opts) => running.request('deliverMessage', { sessionID, input }, opts?.signal),
    prepareForDelivery: (sessionID) => running.request('prepareForDelivery', { sessionID }),
    abortCompaction: (sessionID) => running.request('abortCompaction', { sessionID }),
    stopAll: () => running.request('stopAll', {}),
    onRuntimeEvent: (listener) => running.onRuntimeEvent(listener),
    errors: async () => (await running.request('errors', {})).map((error) => running.scrub(error)),
    extensionErrors: async (sessionID) => (await running.request('extensionErrors', { sessionID }))
      .map(({ event, error }) => ({ event, error: running.scrub(error) })),
    gateLedgers: async () => mapLedgerDetails(await running.request('gateLedgers', {}), (text) => running.scrub(text)),
    close,
  };
}
