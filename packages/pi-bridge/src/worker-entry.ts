/**
 * 受管 Pi Worker 子行程入口（定稿 §3.1、§8.5、§9、§14.4），只由 `startManagedPi()` 啟動。
 * 啟動參數從 stdin 第一行讀入，回覆與事件寫到 fd 3。stdin 結束代表父行程結束（含被 SIGKILL）：先停掉 runtime，
 * 逾期也一律 SIGKILL 自己的整個進程組。
 *
 * 本檔的靜態匯入不帶入任何 Pi 套件：版本核對要先於其他 Pi 模組，版本不符時它們可能連結失敗。
 */
import { writeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { Dispatcher1Wrapper, EnvHttpProxyAgent } from 'undici';
import type { HostExtensionLoader, PiHostExtensionModule } from './contracts.js';
import type { ModelTransport } from './gate-send.js';
import type { PiEngineRuntime, PiRuntimeEvent } from './session-runtime.js';
import {
  createRedactor, encodeMessage, errorText, mapLedgerDetails, PINNED_PI_VERSION, PROTOCOL_FD, proxySecrets, readMessages, SHUTDOWN_DEADLINE_MS,
  type FetchTimeouts, type ParentMessage, type StartupErrorCode, type WorkerCalls, type WorkerInit, type WorkerMessage, type WorkerMethod,
} from './worker-protocol.js';

type RequestMethod = Exclude<WorkerMethod, 'close'>;
type Handlers = {
  [M in RequestMethod]: (params: WorkerCalls[M]['params'], signal: AbortSignal) => WorkerCalls[M]['result'] | Promise<WorkerCalls[M]['result']>;
};

class StartupFailure extends Error {
  constructor(readonly code: StartupErrorCode, message: string) { super(message); }
}

const output = new Socket({ fd: PROTOCOL_FD, readable: false, writable: true });
const inFlight = new Map<number, AbortController>();
let redact = createRedactor([]);
let engine: PiEngineRuntime | undefined;
let handlers: Handlers | undefined;
let initialized = false;
let stopping = false;

const send = (message: WorkerMessage, flushed?: () => void): void => {
  output.write(encodeMessage(message), () => flushed?.());
};

// -- 結束 --------------------------------------------------------------------------------------------------------

/** 本行程是進程組組長（父行程以 detached 啟動）；不是組長時這個群組不存在，只結束自己。 */
function killOwnGroup(): void {
  try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); }
}

/** 診斷只寫 stderr，同步寫出以免被隨後的 SIGKILL 截掉。 */
function diagnose(label: string, error: unknown): void {
  try { writeSync(2, `${label}: ${redact(errorText(error))}\n`); } catch { /* 父行程已不在 */ }
}

async function shutdown(reply?: () => Promise<void>): Promise<void> {
  if (stopping) return;
  stopping = true;
  // abort 沒有自身時限：固定期限到了就整組強制結束。
  const deadline = setTimeout(killOwnGroup, SHUTDOWN_DEADLINE_MS);
  try {
    // close() 一開始就同步設下 runtime 的關閉旗標，再中止全部 session、丟掉 extension 狀態。
    await engine?.close();
    await reply?.();
  } catch (error) {
    diagnose('shutdown', error);
  } finally {
    clearTimeout(deadline);
    killOwnGroup();
  }
}

// -- 啟動 --------------------------------------------------------------------------------------------------------

/**
 * provider 請求的標頭／主體時限與環境代理掛在每個請求上，不改任何全域狀態。Node fetch 預設約 300 秒的時限到期是 Pi 判為
 * 可重試的網路錯誤，會搶在 gate 較長的時限之前，所以由啟動參數決定。接在 gate 包好的 `options.fetch` 之下，
 * 一次嘗試只准一次 HTTP、不跟隨轉址的保護照舊。
 * - `Dispatcher1Wrapper`：Node 24 內建 fetch 用舊版 handler 介面，undici 8 的 dispatcher 只收新版。
 * - `proxyTunnel`：undici 8.7 起 HTTP 來源預設改送絕對網址；維持 Node 內建 fetch 的 CONNECT tunnel。
 */
function managedTransport(send: ModelTransport, { headersMs, bodyMs }: FetchTimeouts): ModelTransport {
  const dispatcher = new Dispatcher1Wrapper(new EnvHttpProxyAgent({ allowH2: false, proxyTunnel: true, headersTimeout: headersMs, bodyTimeout: bodyMs }));
  return (model, context, options) => {
    const guarded = options.fetch ?? globalThis.fetch;
    const fetch: typeof guarded = (input, init) => {
      // `dispatcher` 是 Node fetch 讀取的擴充欄位，DOM 的 `RequestInit` 型別沒有它。
      const extended: RequestInit & { dispatcher: Dispatcher1Wrapper } = { ...init, dispatcher };
      return guarded(input, extended);
    };
    return send(model, context, { ...options, fetch });
  };
}

const loadExtension: HostExtensionLoader = async (modulePath) => {
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  if (typeof (loaded as Partial<PiHostExtensionModule> | null)?.createPiHostExtension !== 'function') {
    throw new Error('the extension module does not export createPiHostExtension');
  }
  return loaded as PiHostExtensionModule;
};

/** 每個角色先建一次 session 再丟掉：extension 工廠、session_start 與角色模型的錯誤在啟動時就失敗。 */
async function assertSessionsStart(probe: PiEngineRuntime, agents: readonly string[], probeDir: string): Promise<void> {
  try {
    for (const agent of agents) await probe.createSession({ agent });
  } catch (error) {
    const code = /^extension (load|start) errors/.test(errorText(error)) ? 'extension_failed' : 'runtime_failed';
    throw new StartupFailure(code, errorText(error));
  } finally {
    await probe.close();
    await rm(probeDir, { recursive: true, force: true });
  }
}

const redactEvent = (event: PiRuntimeEvent): PiRuntimeEvent => ({ ...event, error: redact(event.error) });

async function createEngine(init: WorkerInit): Promise<PiEngineRuntime> {
  const { VERSION } = await import('@earendil-works/pi-coding-agent');
  if (VERSION !== PINNED_PI_VERSION) throw new StartupFailure('version_mismatch', `Pi ${PINNED_PI_VERSION} is required; found ${VERSION}`);
  const { HOST_KEY_PREFIX } = await import('./pi-config.js');
  redact = createRedactor([
    init.extension.controlToken, ...proxySecrets(process.env),
    ...Object.entries(process.env).flatMap(([name, value]) => (name.startsWith(HOST_KEY_PREFIX) && value ? [value] : [])),
  ]);
  const extension = await loadExtension(init.extensionModulePath).catch((error: unknown) => {
    throw new StartupFailure('extension_failed', errorText(error));
  });
  const { PiEngineRuntime } = await import('./session-runtime.js');
  const { builtinTransport } = await import('./gate-send.js');
  const transport = managedTransport(builtinTransport, init.fetchTimeouts);
  const build = (rootDir: string): PiEngineRuntime => {
    // extension 只在 session 內呼叫 dispatch，那時 runtime 已建好。
    let runtime!: PiEngineRuntime;
    runtime = new PiEngineRuntime({
      ...init.runtime,
      rootDir,
      transport,
      createHostExtension: (sessionHooks) => {
        try {
          return extension.createPiHostExtension({
            ...init.extension, sessionHooks,
            subagentPort: { dispatch: (request, signal) => runtime.dispatch(request, signal) },
          });
        } catch (error) {
          throw new StartupFailure('extension_failed', errorText(error));
        }
      },
      onRuntimeEvent: (event) => send({ type: 'event', event: redactEvent(event) }),
    });
    return runtime;
  };
  await assertSessionsStart(build(init.probeDir), Object.keys(init.runtime.roles ?? {}), init.probeDir);
  return build(init.runtime.rootDir);
}

function handlersFor(runtime: PiEngineRuntime): Handlers {
  const { app, session } = runtime;
  return {
    track: ({ sessionID }) => runtime.track(sessionID),
    'app.agents': (input, signal) => app.agents(input, { signal }),
    'app.skills': (input, signal) => app.skills(input, { signal }),
    'session.create': (input, signal) => session.create(input, { signal }),
    'session.get': (input, signal) => session.get(input, { signal }),
    'session.children': (input, signal) => session.children(input, { signal }),
    'session.status': (input, signal) => session.status(input, { signal }),
    'session.promptAsync': (input, signal) => session.promptAsync(input, { signal }),
    'session.abort': (input, signal) => session.abort(input, { signal }),
    'session.compact': (input, signal) => session.compact(input, { signal }),
    'session.messages': (input, signal) => session.messages(input, { signal }),
    deliverMessage: ({ sessionID, input }, signal) => runtime.deliverMessage(sessionID, input, { signal }),
    prepareForDelivery: ({ sessionID }) => runtime.prepareForDelivery(sessionID),
    abortCompaction: ({ sessionID }) => runtime.abortCompaction(sessionID),
    stopAll: () => runtime.stopAll(),
    errors: () => runtime.errors.map((error) => redact(error)),
    extensionErrors: ({ sessionID }) => runtime.sessionMeta(sessionID).extensionErrors
      .map(({ event, error }) => ({ event, error: redact(error) })),
    gateLedgers: () => mapLedgerDetails(runtime.gateLedgers(), (text) => redact(text)),
  };
}

async function start(init: WorkerInit): Promise<void> {
  redact = createRedactor([init.extension.controlToken]);
  try {
    engine = await createEngine(init);
    handlers = handlersFor(engine);
    send({ type: 'ready', version: PINNED_PI_VERSION });
  } catch (error) {
    const code = error instanceof StartupFailure ? error.code : 'runtime_failed';
    send({ type: 'startup_error', code, message: redact(errorText(error)) }, killOwnGroup);
  }
}

// -- 請求 --------------------------------------------------------------------------------------------------------

async function handle(id: number, method: WorkerMethod, params: unknown): Promise<void> {
  if (method === 'close') {
    await shutdown(() => new Promise((flushed) => send({ type: 'response', id, ok: true }, flushed)));
    return;
  }
  const controller = new AbortController();
  inFlight.set(id, controller);
  try {
    if (!handlers || stopping) throw new Error('managed pi is not accepting requests');
    // 父行程與 Worker 是同一版原始碼、同一張方法表：params 的形狀只在這個邊界信任並轉型。
    const run = handlers[method] as (params: unknown, signal: AbortSignal) => unknown;
    send({ type: 'response', id, ok: true, result: await run(params, controller.signal) });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    send({ type: 'response', id, ok: false, error: { name, message: redact(errorText(error)) } });
  } finally {
    inFlight.delete(id);
  }
}

function receive(message: ParentMessage): void {
  if (message.type === 'cancel') inFlight.get(message.id)?.abort();
  else if (message.type === 'request') void handle(message.id, message.method, message.params);
  else if (!initialized) {
    initialized = true;
    void start(message.init);
  }
}

process.on('uncaughtException', (error) => {
  diagnose('uncaughtException', error);
  killOwnGroup();
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void shutdown());
output.on('error', () => void shutdown());
process.stdin.on('end', () => void shutdown());
process.stdin.on('error', () => void shutdown());
// 只有父行程寫 stdin：形狀在這個邊界信任。解不開的行代表管線壞了，漏掉的請求會讓父行程一直等。
readMessages(process.stdin, (message) => receive(message as ParentMessage), () => {
  diagnose('protocol', 'unreadable line on stdin');
  killOwnGroup();
});
