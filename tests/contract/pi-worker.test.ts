import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import {
  managedFetchTimeouts, ManagedPiStartupError, PiEngineRuntime, PROVIDER_TIMER_MAX_MS, startManagedPi, translatePiConfig, type GateHookPort,
  type HostCompactionPort, type IncomingMessage, type ManagedPi, type ModelTransport, type NormalizedMessage, type PendingFailureSource,
  type PiHostExtensionRuntime, type PiRuntimeEvent, type StartManagedPiOptions,
} from '@ctf/pi-bridge';
import { isWorkerMessage } from '../../packages/pi-bridge/src/worker-protocol.js';
import { deferred, sleep } from './helpers/async-utils.js';
import { CONTROL_TOKEN, denied, startMockControl, writeSkillFixture, type ControlCall, type ControlHandler } from './helpers/pi-extension-test-harness.js';
import { useTempCleanup } from './helpers/temp-cleanup.js';

// WP-4C：受管 Pi Worker 子行程。全部離線：127.0.0.1 的假控制面、假供應商與假代理，不呼叫真實模型。

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EXTENSION = join(REPO, 'apps/pi-extension/src/index.ts');
const KEY = 'synthetic-loopback-key';
const HOST_CANARY = 'synthetic-host-canary';
const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
/** 每個 Worker 啟動要數秒（開發態經 tsx），高負載下更久。 */
const WORKER_TEST_MS = 120_000;

const temp = useTempCleanup();
beforeEach(() => {
  vi.stubEnv('PI_OFFLINE', '1');
  for (const name of PROXY_NAMES) { vi.stubEnv(name, ''); vi.stubEnv(name.toLowerCase(), ''); }
});
afterEach(() => { vi.unstubAllEnvs(); });

// -- 行程觀察 ------------------------------------------------------------------------------------------------------

const readProc = (pid: number, file: string): string => {
  try { return readFileSync(`/proc/${pid}/${file}`, 'utf8'); } catch { return ''; }
};
const parentOf = (pid: number): number => Number(readProc(pid, 'stat').split(') ').at(-1)?.split(' ')[1] ?? -1);
/** 由指定行程直接啟動的 Worker。 */
const workerPids = (parent: number = process.pid): number[] => readdirSync('/proc')
  .filter((name) => /^\d+$/.test(name)).map(Number)
  .filter((pid) => parentOf(pid) === parent && readProc(pid, 'cmdline').includes('worker-entry'));
/** 0 號訊號只探測；負數是整個進程組。 */
const alive = (target: number): boolean => {
  try { process.kill(target, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};
const environmentOf = (pid: number): Record<string, string> => Object.fromEntries(readProc(pid, 'environ').split('\0').filter(Boolean)
  .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));

async function until(what: string, condition: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(20);
  }
}

// -- 假供應商（openai-completions SSE） ---------------------------------------------------------------------------

type Behaviour =
  | { kind: 'text'; text?: string; headerDelayMs?: number }
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'redirect'; location: string }
  | { kind: 'stall' };
interface ProviderRequest { readonly headers: IncomingHttpHeaders; readonly body: string }

function writeSse(res: ServerResponse, behaviour: Extract<Behaviour, { kind: 'text' | 'tool' }>): void {
  const chunk = (delta: object, finish: string | null, extra: object = {}): void => {
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (behaviour.kind === 'tool') {
    chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: behaviour.name, arguments: JSON.stringify(behaviour.args) } }] }, null);
  } else {
    chunk({ role: 'assistant', content: behaviour.text ?? 'ok' }, null);
  }
  chunk({}, behaviour.kind === 'tool' ? 'tool_calls' : 'stop', { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
  res.end('data: [DONE]\n\n');
}

async function startProvider(reply: (request: ProviderRequest) => Behaviour = () => ({ kind: 'text' })) {
  const requests: ProviderRequest[] = [];
  let closedStalls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const seen = { headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(seen);
      const behaviour = reply(seen);
      if (behaviour.kind === 'stall') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        res.on('close', () => { closedStalls += 1; });
        return;
      }
      if (behaviour.kind === 'redirect') {
        res.writeHead(307, { location: behaviour.location });
        res.end();
        return;
      }
      setTimeout(() => writeSse(res, behaviour), behaviour.kind === 'text' ? behaviour.headerDelayMs ?? 0 : 0);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as AddressInfo).port;
  return { port, baseUrl: `http://127.0.0.1:${port}/v1`, requests, closedStalls: () => closedStalls };
}

/** 假代理：記下每個請求目標；`upstream.invalid` 轉到指定的本機埠，其餘 CONNECT 回 502。 */
async function startProxy(upstreamPort: number) {
  const targets: string[] = [];
  const authorizations: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    targets.push(`${req.method} ${req.url}`);
    const url = new URL(req.url ?? '');
    const upstream = httpRequest({ host: '127.0.0.1', port: upstreamPort, path: url.pathname, method: req.method, headers: req.headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    req.pipe(upstream);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('connect', (req, client: Socket, head: Buffer) => {
    targets.push(`CONNECT ${req.url}`);
    authorizations.push(req.headers['proxy-authorization'] ?? '');
    client.on('error', () => undefined);
    if (!req.url?.startsWith('upstream.invalid:')) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    const upstream = connect(upstreamPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  temp.register(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, targets, authorizations };
}

// -- 受管設定、extension 模組與 Worker -----------------------------------------------------------------------------

const providerEntry = (baseUrl: string, extra: Record<string, unknown> = {}) =>
  ({ api: 'openai-completions', baseUrl, apiKey: '$SOURCE_PROVIDER_KEY', models: { m: {} }, ...extra });

const loadConfig = (providers: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  translatePiConfig({ model: 'alpha/m', providers, ...extra }, { SOURCE_PROVIDER_KEY: KEY });

const ROLES = {
  coordinator: { systemPrompt: 'Coordinator role.', allowedTools: ['subagent'] },
  'domain-solver': { systemPrompt: 'Solver role.' },
};

/** 暫存的 ESM 模組；`REAL` 是真實的 `apps/pi-extension` 入口。 */
function extensionModule(source: string): string {
  const path = join(temp.tempDir('pi-worker-ext-'), 'extension.mjs');
  writeFileSync(path, source.replaceAll('REAL', JSON.stringify(pathToFileURL(EXTENSION).href)));
  return path;
}
/** 包住真實 extension，在它的工廠之後加上測試用 hook。 */
const wrappedExtension = (hooks: string, preamble = ''): string => extensionModule(`
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPiHostExtension as real } from REAL;
${preamble}
export function createPiHostExtension(options) {
  const runtime = real(options);
  return { ...runtime, extensionFactory: async (pi) => { await runtime.extensionFactory(pi); ${hooks} } };
}
`);
/** Worker 內把 `*.invalid` 解析到迴路：不經代理的請求真的到得了假供應商，也不送出任何 DNS 查詢。 */
const loopbackNames = (): string => wrappedExtension('', `
import { createRequire } from 'node:module';
const dns = createRequire(import.meta.url)('node:dns');
const lookup = dns.lookup;
dns.lookup = (host, ...rest) => lookup(host.endsWith('.invalid') ? '127.0.0.1' : host, ...rest);
`);
/** 模組載入時在 Worker 的進程組裡起一個孫行程，並寫下兩者的 pid。 */
const grandchildModule = (file: string): string => wrappedExtension('', `
const grandchild = spawn('sleep', ['300'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(file)}, JSON.stringify({ worker: process.pid, grandchild: grandchild.pid }));
`);
const readPids = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { worker: number; grandchild: number };
/** 第一則訊息進到 Worker 時執行 `body`，之後永遠不回覆：呼叫一直在途。 */
const incomingModule = (body: string): string => extensionModule(`
import { writeSync } from 'node:fs';
import { createPiHostExtension as real } from REAL;
export function createPiHostExtension(options) {
  const runtime = real(options);
  return { ...runtime, messagePort: { onIncomingMessage: () => { ${body}; return new Promise(() => undefined); } } };
}
`);

interface StartOptions extends Partial<Omit<StartManagedPiOptions, 'extension'>> {
  handler?: ControlHandler;
  provider?: Awaited<ReturnType<typeof startProvider>>;
  extension?: Partial<StartManagedPiOptions['extension']>;
}

async function workerOptions({ handler, provider, extension, ...options }: StartOptions = {}) {
  const control = await startMockControl(temp, handler);
  const upstream = provider ?? await startProvider();
  const built: StartManagedPiOptions = {
    config: options.config ?? loadConfig({ alpha: providerEntry(upstream.baseUrl) }),
    roles: ROLES,
    extensionModulePath: EXTENSION,
    extension: {
      controlUrl: control.url, controlToken: CONTROL_TOKEN, tools: ['recon.note'],
      skillRoot: writeSkillFixture(temp.tempDir('pi-worker-skills-')), ...extension,
    },
    ...options,
  };
  return { options: built, control, provider: upstream };
}

async function start(overrides: StartOptions = {}) {
  const prepared = await workerOptions(overrides);
  const pi = await startManagedPi(prepared.options);
  temp.register(() => pi.close());
  return { ...prepared, pi };
}

async function waitIdle(pi: ManagedPi, sessionID: string): Promise<void> {
  await until(`${sessionID} idle`, async () => (await pi.client.session.status()).data[sessionID]?.type === 'idle');
}
const messagesOf = async (pi: ManagedPi, sessionID: string): Promise<NormalizedMessage[]> => (await pi.client.session.messages({ sessionID })).data;
const assistantOf = async (pi: ManagedPi, sessionID: string) => (await messagesOf(pi, sessionID)).filter((m) => m.info.role === 'assistant').at(-1);
const textOf = (message: NormalizedMessage | undefined): string =>
  (message?.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

/** 建一個 session、送一則訊息並等它收束，回傳最後一則回應。 */
async function ask(pi: ManagedPi, text: string, agent = 'coordinator') {
  const session = (await pi.client.session.create({ agent })).data;
  await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text }] });
  await waitIdle(pi, session.id);
  return { session, assistant: await assistantOf(pi, session.id) };
}

// -----------------------------------------------------------------------------------------------------------------
// 握手與 EngineClient
// -----------------------------------------------------------------------------------------------------------------

describe('受管 Pi Worker：EngineClient 端到端', { timeout: WORKER_TEST_MS }, () => {
  it('就緒回報版本 1.11.0；app／session 契約方法經子行程行為一致，close 後 client 不可再用', async () => {
    let stall = false;
    const provider = await startProvider(() => (stall ? { kind: 'stall' } : { kind: 'text', text: 'loopback answer' }));
    const { pi, control } = await start({ provider });
    expect(pi.version).toBe('1.11.0');
    expect(workerPids()).toHaveLength(1);

    expect((await pi.client.app.agents()).data.map((agent) => [agent.id, agent.mode])).toEqual([['coordinator', 'primary'], ['domain-solver', 'subagent']]);
    expect((await pi.client.app.skills()).data.map((skill) => skill.name)).toEqual(['alpha', 'beta']);

    const session = (await pi.client.session.create({ agent: 'coordinator', title: 'root run' })).data;
    expect((await pi.client.session.get({ sessionID: session.id })).data).toEqual({ id: session.id, agent: 'coordinator', title: 'root run' });
    pi.client.track(session.id);
    expect((await pi.client.session.status()).data).toEqual({ [session.id]: { type: 'idle' } });

    const accepted = await pi.client.session.promptAsync({ sessionID: session.id, messageID: 'msg_first', parts: [{ type: 'text', text: 'first question' }] });
    expect(accepted.data).toEqual({ id: 'msg_first' });
    await waitIdle(pi, session.id);
    const [question, answer] = await messagesOf(pi, session.id);
    expect(question?.info).toMatchObject({ id: 'msg_first', role: 'user', triggerKind: 'user' });
    expect(answer?.info).toMatchObject({ role: 'assistant', parentID: 'msg_first', finish: 'stop', tokens: { input: 10, output: 3 } });
    expect(textOf(answer)).toBe('loopback answer');
    expect(control.inputs('model.call')[0]).toMatchObject({ agent: 'coordinator', provider: 'alpha', model: 'm', messageID: 'msg_first' });

    // 錯誤與拒絕跨行程後仍是同一句，且不帶堆疊或其他內容。
    await expect(pi.client.session.promptAsync({ sessionID: session.id, agent: 'domain-solver', parts: [{ type: 'text', text: 'x' }] })).rejects.toThrow('agent mismatch');
    await expect(pi.client.session.get({ sessionID: 'ses_missing' })).rejects.toThrow('unknown session: ses_missing');
    await expect(pi.client.session.create({ agent: 'nobody' })).rejects.toThrow('unknown agent: nobody');
    expect((await pi.client.session.children({ sessionID: session.id })).data).toEqual([]);

    expect((await pi.client.session.compact({ sessionID: session.id, id: 'cmp_1' })).data).toEqual({ state: 'enqueued', id: 'cmp_1' });
    expect((await pi.client.session.compact({ sessionID: session.id, id: 'cmp_2' }, { signal: AbortSignal.abort() })).data)
      .toEqual({ state: 'not_sent', id: 'cmp_2', reason: 'aborted' });
    await expect(pi.client.session.status({}, { signal: AbortSignal.abort(new Error('caller gave up')) })).rejects.toThrow('caller gave up');

    await expect(pi.deliverMessage(session.id, { messageID: 'msg_notice', text: 'synthetic note', synthetic: true })).resolves.toEqual({ id: 'msg_notice' });
    await waitIdle(pi, session.id);
    expect(control.inputs('chat.message').at(-1)).toMatchObject({ messageID: 'msg_notice', parts: [{ type: 'text', text: 'synthetic note', synthetic: true }] });
    await expect(pi.prepareForDelivery(session.id)).resolves.toBeUndefined();
    await expect(pi.abortCompaction(session.id)).resolves.toBeUndefined();

    stall = true;
    await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'never answered' }] });
    expect((await pi.client.session.status()).data[session.id]).toEqual({ type: 'busy' });
    await until('the stalled request', () => provider.requests.length === 3);
    expect((await pi.client.session.abort({ sessionID: session.id })).data).toBe(true);
    await waitIdle(pi, session.id);
    expect((await assistantOf(pi, session.id))?.info.error?.name).toBe('MessageAbortedError');
    await until('the provider connection to close', () => provider.closedStalls() === 1);

    expect(await pi.errors()).toEqual([]);
    expect(await pi.extensionErrors(session.id)).toEqual([]);

    await pi.stopAll();
    await expect(pi.client.session.create({ agent: 'coordinator' })).rejects.toThrow('runtime stopped');

    const [pid] = workerPids();
    await pi.close();
    await pi.close();
    await expect(pi.exited).resolves.toBeDefined();
    expect(alive(-pid!)).toBe(false);
    await expect(pi.client.session.status()).rejects.toThrow('managed pi closed');
    await expect(pi.deliverMessage(session.id, { text: 'late' })).rejects.toThrow('managed pi closed');
    expect(() => pi.client.track(session.id)).not.toThrow();
  });

  it('呼叫中途中止會傳進 Worker：訊息不寫入，之後同一 session 照常可用', async () => {
    const held = deferred();
    const handler: ControlHandler = async (call: ControlCall) => {
      if (call.operation === 'chat.message' && call.input.messageID === 'msg_slow') await held.promise;
      return undefined;
    };
    const { pi, control } = await start({ handler });
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    const controller = new AbortController();
    const pending = pi.client.session.promptAsync({ sessionID: session.id, messageID: 'msg_slow', parts: [{ type: 'text', text: 'slow' }] }, { signal: controller.signal });
    await until('the held chat.message', () => control.ops('chat.message').length === 1);
    controller.abort(new Error('caller stopped waiting'));
    // 讓 cancel 到達 Worker，再放行控制面：以 Worker 的結果為準。
    await sleep(200);
    held.resolve();
    await expect(pending).rejects.toThrow('caller stopped waiting');
    await waitIdle(pi, session.id);
    expect(await messagesOf(pi, session.id)).toEqual([]);

    await pi.client.session.promptAsync({ sessionID: session.id, messageID: 'msg_next', parts: [{ type: 'text', text: 'next' }] });
    await waitIdle(pi, session.id);
    expect((await messagesOf(pi, session.id)).map((m) => m.info.role)).toEqual(['user', 'assistant']);
  });

  it('子代理派工與 completion_notice_failed 事件經 Worker 轉發；訂閱前的事件補送', async () => {
    const provider = await startProvider(({ body }) => {
      if (body.includes('Solver role.')) return { kind: 'text', text: 'child report' };
      return body.includes('Background subagent started') ? { kind: 'text' }
        : { kind: 'tool', name: 'subagent', args: { agent: 'domain-solver', description: 'synthetic task', prompt: 'do the synthetic task' } };
    });
    const handler: ControlHandler = (call) => (call.operation === 'chat.message' && JSON.stringify(call.input).includes('<background-result')
      ? denied('denied: duplicate completion') : undefined);
    const { pi } = await start({ provider, handler });
    const { session } = await ask(pi, 'dispatch one child');

    const children = (await pi.client.session.children({ sessionID: session.id })).data;
    expect(children).toMatchObject([{ parentID: session.id, agent: 'domain-solver', title: 'synthetic task' }]);
    await until('the rejected notice', async () => (await pi.errors()).some((error) => error.startsWith('completion_notice_failed')));
    const events: PiRuntimeEvent[] = [];
    const unsubscribe = pi.onRuntimeEvent((event) => events.push(event));
    expect(events).toMatchObject([{ type: 'completion_notice_failed', parentID: session.id, childID: children[0]!.id, reason: 'rejected', attempts: 1 }]);
    expect(events[0]?.error).toContain('denied: duplicate completion');
    unsubscribe();
    expect((await pi.client.session.messages({ sessionID: children[0]!.id })).data.at(-1)?.info.finish).toBe('stop');
  });

  it('代管中的訊息先回受理，之後被 Pi 拒收只經 delivery_failed 事件回報', async () => {
    const directory = temp.tempDir('pi-worker-settle-');
    const settling = join(directory, 'settling'), release = join(directory, 'release');
    const events: PiRuntimeEvent[] = [];
    const extensionModulePath = wrappedExtension(`
      pi.on('agent_settled', async () => {
        if (existsSync(${JSON.stringify(settling)})) return;
        writeFileSync(${JSON.stringify(settling)}, '1');
        while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 20));
      });
      pi.on('input', (event) => ({ action: event.text.includes('REFUSE-ME') ? 'handled' : 'continue' }));
    `);
    const { pi } = await start({ extensionModulePath, onRuntimeEvent: (event) => events.push(event) });
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    await pi.client.session.promptAsync({ sessionID: session.id, messageID: 'msg_a', parts: [{ type: 'text', text: 'first' }] });
    await until('the session to settle', () => existsSync(settling));

    await expect(pi.deliverMessage(session.id, { messageID: 'msg_held', text: 'REFUSE-ME' })).resolves.toEqual({ id: 'msg_held' });
    expect((await pi.client.session.status()).data[session.id]).toEqual({ type: 'busy' });
    expect(events).toEqual([]);
    writeFileSync(release, '1');
    await until('delivery_failed', () => events.length === 1);
    expect(events[0]).toMatchObject({ type: 'delivery_failed', sessionID: session.id, messageID: 'msg_held' });
    await waitIdle(pi, session.id);
    expect((await messagesOf(pi, session.id)).map((m) => m.info.id)).not.toContain('msg_held');
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 啟動 fail-closed
// -----------------------------------------------------------------------------------------------------------------

const startupFailure = async (overrides: StartOptions): Promise<ManagedPiStartupError> => {
  const { options } = await workerOptions(overrides);
  const outcome = await startManagedPi(options).then(async (pi) => { await pi.close(); return undefined; }, (error: unknown) => error);
  expect(outcome).toBeInstanceOf(ManagedPiStartupError);
  return outcome as ManagedPiStartupError;
};

describe('受管 Pi Worker：啟動失敗一律 fail-closed', { timeout: WORKER_TEST_MS }, () => {
  it('extension 載入、建立、工廠與 session_start 的錯誤，以及角色設定錯誤，都使啟動失敗', async () => {
    const stateRoot = temp.tempDir('pi-worker-state-');
    const cases: Array<[string, StartOptions]> = [
      ['import throws', { extensionModulePath: extensionModule('throw new Error("synthetic import failure");') }],
      ['no factory export', { extensionModulePath: extensionModule('export const other = 1;') }],
      ['options refused', { extension: { controlUrl: 'http://localhost:1/' } }],
      ['factory throws', { extensionModulePath: wrappedExtension('throw new Error("synthetic factory failure");') }],
      ['session_start throws', { extensionModulePath: wrappedExtension('pi.on("session_start", () => { throw new Error("synthetic start failure"); });') }],
      ['role without prompt', { roles: { coordinator: {} as never } }],
      ['role with unmanaged model', { roles: { coordinator: { systemPrompt: 'c', model: 'openai/gpt-synthetic' } } }],
    ];
    const failures = await Promise.all(cases.map(async ([name, overrides], index) =>
      [name, await startupFailure({ ...overrides, stateDir: join(stateRoot, String(index)) })] as const));
    expect(Object.fromEntries(failures.map(([name, error]) => [name, error.code]))).toEqual({
      'import throws': 'extension_failed', 'no factory export': 'extension_failed', 'options refused': 'extension_failed',
      'factory throws': 'extension_failed', 'session_start throws': 'extension_failed',
      'role without prompt': 'runtime_failed', 'role with unmanaged model': 'runtime_failed',
    });
    for (const [name, error] of failures) {
      expect(error.message, name).toMatch(/^blocked_configuration: managed Pi worker /);
      expect(error.message, name).not.toContain(CONTROL_TOKEN);
      expect(error.message, name).not.toContain(KEY);
    }
    expect(failures[0]![1].message).toContain('synthetic import failure');
    expect(workerPids()).toEqual([]);
  });

  it('啟動逾時、啟動中止與 Worker 提早退出：可預期的錯誤且不留行程或暫存目錄', async () => {
    const directory = temp.tempDir('pi-worker-exit-');
    const pidFile = join(directory, 'pids.json');
    const hanging = extensionModule('await new Promise(() => undefined);');
    // 只觀察本案自動建立的目錄。指定 stateDir 會改由呼叫端負責清理。
    vi.stubEnv('TMPDIR', directory);
    const stateDirs = () => readdirSync(directory).filter(name => name.startsWith('ctf-pi-worker-'));

    const timedOut = await startupFailure({ extensionModulePath: hanging, startupTimeoutMs: 1_000 });
    expect(timedOut.code).toBe('timeout');
    expect(timedOut.message).toBe('managed Pi worker timeout: not ready within 1000 ms');

    const controller = new AbortController();
    const { options } = await workerOptions({ extensionModulePath: hanging, signal: controller.signal });
    const aborting = startManagedPi(options);
    await until('the worker process', () => workerPids().length === 1);
    const activeDirs = stateDirs();
    controller.abort(new Error('run cancelled'));
    await expect(aborting).rejects.toThrow('run cancelled');
    expect(activeDirs).toHaveLength(1);

    const exiting = extensionModule(`
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const grandchild = spawn('sleep', ['300'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ worker: process.pid, grandchild: grandchild.pid }));
      process.exit(7);
    `);
    const exited = await startupFailure({ extensionModulePath: exiting });
    expect(exited.code).toBe('worker_exited');
    expect(exited.message).toContain('code 7');

    expect(workerPids()).toEqual([]);
    const { grandchild } = readPids(pidFile);
    await until('the grandchild to be reaped', () => !alive(grandchild));
    expect(stateDirs()).toEqual([]);
  });

  it('不支援的代理、非宿主金鑰變數與相對路徑在啟動任何行程前拒絕', async () => {
    const { options } = await workerOptions();
    for (const [name, value] of [['HTTPS_PROXY', 'socks5://127.0.0.1:1'], ['ALL_PROXY', 'socks5://user:pw@127.0.0.1:1'], ['HTTP_PROXY', '127.0.0.1:3128']] as const) {
      vi.stubEnv(name, value);
      const attempt = startManagedPi(options);
      expect(workerPids()).toEqual([]);
      await expect(attempt).rejects.toThrow(`blocked_configuration: ${name} must be an http or https proxy URL`);
      vi.stubEnv(name, '');
    }
    await expect(startManagedPi({ ...options, config: { ...options.config, environment: { SOURCE_PROVIDER_KEY: KEY } } }))
      .rejects.toThrow('blocked_configuration');
    await expect(startManagedPi({ ...options, extensionModulePath: 'apps/pi-extension/src/index.ts' })).rejects.toThrow('blocked_configuration');
    await expect(startManagedPi({ ...options, extension: { ...options.extension, skillRoot: 'skills' } })).rejects.toThrow('blocked_configuration');
    await expect(startManagedPi({ ...options, fetchTimeoutMs: -1 })).rejects.toThrow('blocked_configuration');
    await expect(startManagedPi({ ...options, signal: AbortSignal.abort(new Error('already cancelled')) })).rejects.toThrow('already cancelled');
    expect(workerPids()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 環境隔離
// -----------------------------------------------------------------------------------------------------------------

/** 宿主 HOME 與隔離目錄裡放 Pi 可能探索的檔案，每個都帶可辨識的字串。 */
function plantDiscoverableFiles(root: string): void {
  const provider = { providers: { canaryprovider: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: HOST_CANARY, models: [{ id: 'canary' }] } } };
  for (const directory of ['home/.pi/agent', 'state/agent', 'state/home/.pi/agent', 'state/cwd/.pi']) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, 'models.json'), JSON.stringify(provider));
    writeFileSync(join(root, directory, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: HOST_CANARY } }));
    for (const file of ['SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.md']) writeFileSync(join(root, directory, file), `${HOST_CANARY} in ${file}\n`);
  }
  writeFileSync(join(root, 'state/cwd/AGENTS.md'), `${HOST_CANARY} workspace instructions\n`);
}

describe('受管 Pi Worker：環境隔離', { timeout: WORKER_TEST_MS }, () => {
  it('只帶白名單變數與 CTF_PI_KEY_n；不讀宿主 HOME；未受管 provider 不可用也切換不過去', async () => {
    const root = temp.tempDir('pi-worker-home-');
    plantDiscoverableFiles(root);
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('OPENAI_API_KEY', HOST_CANARY);
    vi.stubEnv('ANTHROPIC_API_KEY', HOST_CANARY);
    vi.stubEnv('SOURCE_PROVIDER_KEY', KEY);
    vi.stubEnv('HOST_ONLY_SETTING', HOST_CANARY);
    vi.stubEnv('NODE_OPTIONS', '');
    const report = join(root, 'probe.json');
    const extensionModulePath = wrappedExtension(`
      pi.on('session_start', async (_event, context) => {
        const registry = context.modelRegistry;
        const builtin = registry.getAll().find((model) => model.provider === 'openai');
        let switched;
        try { switched = String(await pi.setModel(builtin)); } catch (error) { switched = error.message; }
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({
          builtin: builtin !== undefined, switched, available: [...new Set(registry.getAvailable().map((model) => model.provider))],
          canary: registry.getAll().some((model) => model.provider === 'canaryprovider'),
        }));
      });
    `);
    const stateDir = join(root, 'state');
    const { pi, provider } = await start({ extensionModulePath, stateDir });
    const { assistant } = await ask(pi, 'hello');
    expect(assistant?.info.finish).toBe('stop');

    const [pid] = workerPids();
    const environment = environmentOf(pid!);
    expect(Object.keys(environment).sort()).toEqual(['CTF_PI_KEY_0', 'HOME', 'LANG', 'NODE_USE_ENV_PROXY', 'NO_PROXY', 'PATH',
      'PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'TZ']);
    expect(environment).toMatchObject({ CTF_PI_KEY_0: KEY, HOME: join(stateDir, 'home'), PI_CODING_AGENT_DIR: join(stateDir, 'agent'), PI_OFFLINE: '1' });
    expect(Object.values(environment)).not.toContain(HOST_CANARY);
    expect(readProc(pid!, 'cmdline')).not.toContain(CONTROL_TOKEN);

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(provider.requests[0]!.body).toContain('Coordinator role.');
    expect(provider.requests[0]!.body).not.toContain(HOST_CANARY);

    const probe = JSON.parse(readFileSync(report, 'utf8')) as { builtin: boolean; switched: string; available: string[]; canary: boolean };
    expect(probe).toMatchObject({ builtin: true, available: ['alpha'], canary: false });
    // extension 端的 setModel 對沒有授權的 provider 回 false；上面唯一的請求也只帶受管金鑰送到 alpha。
    expect(probe.switched).toBe('false');
  });

  it('回傳的錯誤在父行程用完整秘密清單再遮蔽一次', async () => {
    const provider = await startProvider();
    // baseUrl 引用由宿主解析後直接寫進 provider 設定：它在秘密清單裡，但 Worker 不知道它是秘密。
    const config = translatePiConfig({ model: 'alpha/m', providers: { alpha: providerEntry('$SOURCE_BASE_URL') } },
      { SOURCE_PROVIDER_KEY: KEY, SOURCE_BASE_URL: provider.baseUrl });
    const extensionModulePath = wrappedExtension(`
      pi.on('agent_start', (_event, context) => { throw new Error('upstream ' + context.model.baseUrl + ' refused'); });
    `);
    const { pi } = await start({ provider, config, extensionModulePath });
    const { session, assistant } = await ask(pi, 'hello');
    expect(assistant?.info.finish).toBe('stop');
    expect(await pi.extensionErrors(session.id)).toEqual([{ event: 'agent_start', error: 'upstream [redacted] refused' }]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 代理與逾時
// -----------------------------------------------------------------------------------------------------------------

describe('受管 Pi Worker：代理與逾時', { timeout: WORKER_TEST_MS }, () => {
  it('provider 依 HTTP_PROXY／HTTPS_PROXY 經代理，控制面直連，NO_PROXY 併入迴路位址', async () => {
    const provider = await startProvider(() => ({ kind: 'text', text: 'through the proxy' }));
    const plain = await startProxy(provider.port), secure = await startProxy(provider.port);
    vi.stubEnv('HTTP_PROXY', plain.url);
    vi.stubEnv('https_proxy', secure.url);
    vi.stubEnv('NO_PROXY', 'corp.invalid');
    const config = loadConfig({
      alpha: providerEntry(`http://upstream.invalid:${provider.port}/v1`),
      beta: providerEntry('https://secure.invalid/v1'),
    }, { agents: { 'domain-solver': { model: 'beta/m' } } });
    const { pi, control } = await start({ provider, config });

    expect(textOf((await ask(pi, 'plain')).assistant)).toBe('through the proxy');
    expect((await ask(pi, 'secure', 'domain-solver')).assistant?.info.finish).toBe('error');

    // HTTP 來源也走 CONNECT tunnel（與 Node 內建 fetch 相同），不改送絕對網址。
    expect(plain.targets.length).toBeGreaterThan(0);
    expect(plain.targets.every((target) => target === `CONNECT upstream.invalid:${provider.port}`)).toBe(true);
    expect(secure.targets).toEqual(['CONNECT secure.invalid:443']);
    const controlPort = new URL(control.url).port;
    expect([...plain.targets, ...secure.targets].some((target) => target.includes(controlPort))).toBe(false);
    expect(control.ops('model.call')).toHaveLength(2);

    const environment = environmentOf(workerPids()[0]!);
    expect(environment).toMatchObject({ HTTP_PROXY: plain.url, HTTPS_PROXY: secure.url, NO_PROXY: 'corp.invalid,127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1' });
  });

  it('只有 ALL_PROXY 時映射到 HTTP(S)_PROXY 並實際經代理；代理帳密只送給代理', async () => {
    const provider = await startProvider();
    const proxy = await startProxy(provider.port);
    const address = new URL(proxy.url);
    address.username = 'synthetic-user';
    address.password = 'synthetic-proxy-pass';
    vi.stubEnv('ALL_PROXY', address.href);
    const config = loadConfig({
      alpha: providerEntry(`http://upstream.invalid:${provider.port}/v1`),
      beta: providerEntry('https://secure.invalid/v1'),
    }, { agents: { 'domain-solver': { model: 'beta/m' } } });
    const { pi } = await start({ provider, config });
    expect((await ask(pi, 'all proxy')).assistant?.info.finish).toBe('stop');
    expect((await ask(pi, 'all proxy https', 'domain-solver')).assistant?.info.finish).toBe('error');

    expect([...proxy.targets].sort()).toEqual(['CONNECT secure.invalid:443', `CONNECT upstream.invalid:${provider.port}`]);
    const credentials = `Basic ${Buffer.from('synthetic-user:synthetic-proxy-pass').toString('base64')}`;
    expect(proxy.authorizations).toEqual([credentials, credentials]);
    expect(provider.requests[0]!.headers['proxy-authorization']).toBeUndefined();
    expect(environmentOf(workerPids()[0]!)).toMatchObject({ ALL_PROXY: address.href, HTTP_PROXY: address.href, HTTPS_PROXY: address.href });
  });

  it('NO_PROXY 的網域寫法決定直連或經代理：`*.host` 含 host 本身，比對以標籤為界並核對埠', async () => {
    const provider = await startProvider();
    const proxy = await startProxy(provider.port);
    vi.stubEnv('HTTP_PROXY', proxy.url);
    vi.stubEnv('NO_PROXY', '*.wild.invalid .dot.invalid, port.invalid:1');
    const direct = ['wild.invalid', 'api.wild.invalid', 'dot.invalid', 'api.dot.invalid'];
    const proxied = ['upstream.invalid', 'notwild.invalid', 'port.invalid'];
    const hosts = [...proxied, ...direct];
    const config = loadConfig(Object.fromEntries(hosts.map((host, index) =>
      [index === 0 ? 'alpha' : `p${index}`, providerEntry(`http://${host}:${provider.port}/v1`)])));
    const roles = Object.fromEntries(hosts.map((_, index) => [`r${index}`, { systemPrompt: 'r', model: `${index === 0 ? 'alpha' : `p${index}`}/m` }]));
    const { pi } = await start({ provider, config, roles, extensionModulePath: loopbackNames() });

    const finishes = await Promise.all(hosts.map(async (host, index) => [host, (await ask(pi, host, `r${index}`)).assistant?.info.finish]));
    // 代理只放行 upstream.invalid：其他經代理的請求得到 502。直連的請求以原主機名到達假供應商。
    expect(Object.fromEntries(finishes)).toEqual({
      'upstream.invalid': 'stop', 'notwild.invalid': 'error', 'port.invalid': 'error',
      'wild.invalid': 'stop', 'api.wild.invalid': 'stop', 'dot.invalid': 'stop', 'api.dot.invalid': 'stop',
    });
    expect([...proxy.targets].sort()).toEqual(proxied.map((host) => `CONNECT ${host}:${provider.port}`).sort());
    expect(provider.requests.map((request) => request.headers.host).sort())
      .toEqual(['upstream.invalid', ...direct].map((host) => `${host}:${provider.port}`).sort());
    expect(environmentOf(workerPids()[0]!).NO_PROXY).toBe('.wild.invalid,.dot.invalid,port.invalid:1,127.0.0.1,localhost');
  });

  it('Node fetch 的時限由啟動參數決定：預設保底不早於 gate 的計時，設定短時限則由它中止', async () => {
    // undici 的計時粒度約一秒：延遲要明顯大於短時限。
    const provider = await startProvider(() => ({ kind: 'text', text: 'slow answer', headerDelayMs: 3_000 }));
    const config = loadConfig({
      alpha: providerEntry(provider.baseUrl, { timeouts: { headerMs: 60_000 } }),
      beta: providerEntry(provider.baseUrl, { timeouts: { headerMs: 500 } }),
    }, { agents: { 'domain-solver': { model: 'beta/m' } } });
    const [disabled, short] = await Promise.all([start({ provider, config }), start({ provider, config, fetchTimeoutMs: 500 })]);

    const [slow, gated, cut] = await Promise.all([
      ask(disabled.pi, 'wait for it'), ask(disabled.pi, 'gate deadline', 'domain-solver'), ask(short.pi, 'fetch deadline'),
    ]);
    expect(textOf(slow.assistant)).toBe('slow answer');
    expect(gated.assistant?.info.error?.data.message).toBe('gate_deadline');
    expect(cut.assistant?.info.finish).toBe('error');
    expect(cut.assistant?.info.error?.data.message).not.toBe('gate_deadline');
    expect(textOf(cut.assistant)).toBe('');
  });

  it('fetch 保底：未指定時取 300 秒與最長 gate 時限加餘量的較大者，只有明寫 false 才停用', () => {
    const resolve = (timeouts: object[], override?: number | false) => managedFetchTimeouts(loadConfig(Object.fromEntries(
      timeouts.map((entry, index) => [index === 0 ? 'alpha' : `extra${index}`, providerEntry('http://127.0.0.1:9/v1', { timeouts: entry })]))).providers, override);
    const both = (ms: number) => ({ headersMs: ms, bodyMs: ms });
    expect(resolve([{}])).toEqual(both(300_000));
    expect(resolve([{ requestMs: 10_000, headerMs: 500, streamIdleMs: 1_000 }])).toEqual(both(300_000));
    // 任一 provider 的任一 gate 時限超過保底時，保底跟著延後。
    expect(resolve([{}, { requestMs: 600_000 }])).toEqual(both(630_000));
    expect(resolve([{ headerMs: 400_000 }, { streamIdleMs: 500_000 }])).toEqual(both(530_000));
    expect(resolve([{ streamIdleMs: 300_000 }])).toEqual(both(330_000));
    expect(resolve([{ requestMs: PROVIDER_TIMER_MAX_MS }])).toEqual(both(PROVIDER_TIMER_MAX_MS));
    // 明寫 false 只停用對應的那一段；全程時限的 false 不影響 fetch 的分段時限。
    expect(resolve([{}, { headerMs: false }])).toEqual({ headersMs: 0, bodyMs: 300_000 });
    expect(resolve([{ streamIdleMs: false, requestMs: 600_000 }])).toEqual({ headersMs: 630_000, bodyMs: 0 });
    expect(resolve([{ requestMs: false }])).toEqual(both(300_000));
    // 啟動參數蓋過設定推導。
    expect(resolve([{ requestMs: 600_000 }], 500)).toEqual(both(500));
    expect(resolve([{}], false)).toEqual(both(0));
  });

  it('gate 的三段時限各自收束請求並中止供應商連線', async () => {
    const provider = await startProvider(({ body }) => (body.includes('header case')
      ? { kind: 'text', headerDelayMs: 4_000 } : { kind: 'stall' }));
    const config = loadConfig({
      alpha: providerEntry(provider.baseUrl, { timeouts: { requestMs: 700 } }),
      beta: providerEntry(provider.baseUrl, { timeouts: { streamIdleMs: 700 } }),
      gamma: providerEntry(provider.baseUrl, { timeouts: { headerMs: 500 } }),
    });
    const roles = {
      total: { systemPrompt: 'r', model: 'alpha/m' }, idle: { systemPrompt: 'r', model: 'beta/m' }, header: { systemPrompt: 'r', model: 'gamma/m' },
    };
    const { pi } = await start({ provider, config, roles });
    const outcomes = await Promise.all([ask(pi, 'request case', 'total'), ask(pi, 'idle case', 'idle'), ask(pi, 'header case', 'header')]);
    expect(outcomes.map(({ assistant }) => assistant?.info.error?.data.message)).toEqual(['gate_deadline', 'gate_deadline', 'gate_deadline']);
    expect(provider.requests).toHaveLength(3);
    await until('the stalled provider connections to close', () => provider.closedStalls() === 2);
  });

  it('保底時限只掛在 provider 請求上，不改 Worker 的全域 fetch；沒有任何 gate 時限時停住的串流仍會收束', async () => {
    const report = join(temp.tempDir('pi-worker-backstop-'), 'global-fetch');
    const provider = await startProvider(({ headers }) => (headers['x-probe'] === 'global'
      ? { kind: 'text', headerDelayMs: 3_000 } : { kind: 'stall' }));
    // 同一個 Worker 裡不帶 dispatcher 的 fetch：短時限若被裝成全域狀態，它也會被切斷。
    const extensionModulePath = wrappedExtension(`
      pi.on('session_start', async () => {
        if (existsSync(${JSON.stringify(report)})) return;
        writeFileSync(${JSON.stringify(report)}, 'pending');
        const outcome = await fetch(${JSON.stringify(provider.baseUrl)}, { headers: { 'x-probe': 'global' } })
          .then(async (response) => { await response.text(); return String(response.status); }, () => 'cut');
        writeFileSync(${JSON.stringify(report)}, outcome);
      });
    `);
    // 300 秒保底不能在測試裡等完：用短時限證明同一道保底會收束沒有 gate 計時的停住串流。
    const { pi } = await start({ provider, extensionModulePath, fetchTimeoutMs: 1_500 });
    expect(readFileSync(report, 'utf8')).toBe('200');

    const { assistant } = await ask(pi, 'stall mid-stream');
    expect(assistant?.info.finish).toBe('error');
    expect(assistant?.info.error?.data.message).not.toBe('gate_deadline');
    expect(provider.requests.filter((request) => !request.headers['x-probe'])).toHaveLength(1);
    await until('the provider connection to close', () => provider.closedStalls() === 1);
  });

  it('三種受管 api 的 adapter 都把請求交給同一個 dispatcher', async () => {
    const provider = await startProvider(() => ({ kind: 'stall' }));
    // 沒有 gate 計時：只有 dispatcher 的保底時限能收束；adapter 若沒用 `options.fetch`，請求會停到測試逾時。
    const config = loadConfig({
      alpha: providerEntry(provider.baseUrl),
      beta: providerEntry(provider.baseUrl, { api: 'openai-responses' }),
      gamma: providerEntry(provider.baseUrl.replace(/\/v1$/, ''), { api: 'anthropic-messages' }),
    });
    const roles = {
      completions: { systemPrompt: 'r', model: 'alpha/m' }, responses: { systemPrompt: 'r', model: 'beta/m' }, messages: { systemPrompt: 'r', model: 'gamma/m' },
    };
    const { pi } = await start({ provider, config, roles, fetchTimeoutMs: 1_500 });
    const outcomes = await Promise.all(Object.keys(roles).map((agent) => ask(pi, agent, agent)));
    expect(outcomes.map(({ assistant }) => assistant?.info.finish)).toEqual(['error', 'error', 'error']);
    expect(provider.requests).toHaveLength(3);
    await until('the stalled connections to close', () => provider.closedStalls() === 3);
  });

  it('經代理的請求同樣受標頭與主體的保底時限', async () => {
    const provider = await startProvider(({ body }) => (body.includes('slow headers')
      ? { kind: 'text', headerDelayMs: 4_000 } : { kind: 'stall' }));
    const proxy = await startProxy(provider.port);
    vi.stubEnv('HTTP_PROXY', proxy.url);
    const { pi } = await start({ provider, config: loadConfig({ alpha: providerEntry(`http://upstream.invalid:${provider.port}/v1`) }),
      fetchTimeoutMs: 1_500 });
    const outcomes = await Promise.all([ask(pi, 'slow headers'), ask(pi, 'slow body')]);
    expect(outcomes.map(({ assistant }) => [assistant?.info.finish, assistant?.info.error?.data.message === 'gate_deadline']))
      .toEqual([['error', false], ['error', false]]);
    expect(proxy.targets.every((target) => target === `CONNECT upstream.invalid:${provider.port}`)).toBe(true);
    await until('the stalled connection to close', () => provider.closedStalls() === 1);
  });

  it('不跟隨轉址：3xx 原樣當供應商錯誤，第二個來源收不到請求', async () => {
    const elsewhere = await startProvider();
    const provider = await startProvider(() => ({ kind: 'redirect', location: `${elsewhere.baseUrl}/chat/completions` }));
    const { pi } = await start({ provider });
    expect((await ask(pi, 'redirect')).assistant?.info.finish).toBe('error');
    expect(provider.requests).toHaveLength(1);
    expect(elsewhere.requests).toEqual([]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 回收
// -----------------------------------------------------------------------------------------------------------------

describe('受管 Pi Worker：進程組回收', { timeout: WORKER_TEST_MS }, () => {
  it('close() 中止進行中的請求並回收 Worker 與孫行程，不留管線、行程或暫存目錄', async () => {
    const provider = await startProvider(() => ({ kind: 'stall' }));
    const pidFile = join(temp.tempDir('pi-worker-close-'), 'pids.json');
    const { options } = await workerOptions({ provider, extensionModulePath: grandchildModule(pidFile) });
    const handles = () => process.getActiveResourcesInfo().filter((kind) => kind === 'ProcessWrap' || kind === 'PipeWrap').length;
    const before = handles();
    const pi = await startManagedPi(options);
    temp.register(() => pi.close());
    const { worker, grandchild } = readPids(pidFile);
    expect(workerPids()).toEqual([worker]);
    const stateDir = environmentOf(worker).HOME!.replace(/\/home$/, '');
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'stall' }] });
    await until('the stalled request', () => provider.requests.length === 1);

    await pi.close();
    expect(alive(-worker)).toBe(false);
    await until('the grandchild to be reaped', () => !alive(grandchild));
    await until('the provider connection to close', () => provider.closedStalls() === 1);
    await until('the pipes to close', () => handles() <= before);
    expect(existsSync(stateDir)).toBe(false);
  });

  it('啟動後的 signal 中止等同 close()', async () => {
    const pidFile = join(temp.tempDir('pi-worker-signal-'), 'pids.json');
    const controller = new AbortController();
    const { pi } = await start({ extensionModulePath: grandchildModule(pidFile), signal: controller.signal });
    const { worker, grandchild } = readPids(pidFile);
    controller.abort();
    await pi.exited;
    await until('the group to exit', () => !alive(-worker) && !alive(grandchild));
    await expect(pi.client.session.status()).rejects.toThrow('managed pi closed');
  });

  it('Worker 異常結束：進行中的呼叫 reject、同組孫行程由父行程收掉', async () => {
    const held = deferred();
    temp.register(() => held.resolve());
    const pidFile = join(temp.tempDir('pi-worker-crash-'), 'pids.json');
    const { pi, control } = await start({
      extensionModulePath: grandchildModule(pidFile),
      handler: async (call) => { if (call.operation === 'chat.message') await held.promise; return undefined; },
    });
    const { worker, grandchild } = readPids(pidFile);
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    const pending = pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'held' }] });
    const rejected = expect(pending).rejects.toThrow('managed Pi worker exited (SIGKILL)');
    await until('the held call', () => control.ops('chat.message').length === 1);
    process.kill(worker, 'SIGKILL');
    await rejected;
    await expect(pi.exited).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    await until('the grandchild to be reaped', () => !alive(grandchild) && !alive(-worker));
    await expect(pi.client.session.status()).rejects.toThrow('managed Pi worker exited');
  });

  it('Worker 就緒後因未捕捉例外結束：拒絕訊息與 exited 帶遮蔽且限長的原因', async () => {
    const provider = await startProvider();
    // baseUrl 由宿主解析後寫進設定：只有父行程知道它是秘密，Worker 遮不掉。
    const config = translatePiConfig({ model: 'alpha/m', providers: { alpha: providerEntry('$SOURCE_BASE_URL') } },
      { SOURCE_PROVIDER_KEY: KEY, SOURCE_BASE_URL: provider.baseUrl });
    const extensionModulePath = incomingModule(`
      writeSync(2, 'synthetic noise '.repeat(500));
      const secrets = [process.env.CTF_PI_KEY_0, options.controlToken, ${JSON.stringify(provider.baseUrl)}];
      setImmediate(() => { throw new Error('synthetic crash ' + secrets.join(' ')); })
    `);
    const { pi } = await start({ provider, config, extensionModulePath });
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    const failure = await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'x' }] })
      .then(() => undefined, (error: Error) => error.message);
    expect(failure).toMatch(/^managed Pi worker exited \(SIGKILL\): .*uncaughtException: synthetic crash \[redacted\] \[redacted\] \[redacted\]$/);

    const exit = await pi.exited;
    expect(exit).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(exit.detail).toContain('uncaughtException: synthetic crash');
    expect(exit.detail!.length).toBeLessThanOrEqual(600);
    for (const secret of [KEY, CONTROL_TOKEN, provider.baseUrl]) {
      expect(failure).not.toContain(secret);
      expect(exit.detail).not.toContain(secret);
    }
    await expect(pi.client.session.status()).rejects.toThrow('synthetic crash');
  });

  it('Worker 早已結束時 close() 不再對舊 pid 送任何訊號', async () => {
    const { pi } = await start();
    process.kill(workerPids()[0]!, 'SIGKILL');
    await pi.exited;
    const kill = vi.spyOn(process, 'kill');
    try {
      await pi.close();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('父行程被 SIGKILL：Worker 讀到 stdin 結束，整個進程組自行消失', async () => {
    const provider = await startProvider(() => ({ kind: 'stall' }));
    const directory = temp.tempDir('pi-worker-orphan-');
    const pidFile = join(directory, 'pids.json');
    const { options } = await workerOptions({ provider, extensionModulePath: grandchildModule(pidFile), stateDir: join(directory, 'state') });
    const script = join(directory, 'parent.mts');
    writeFileSync(script, `
      import { startManagedPi, translatePiConfig } from ${JSON.stringify(pathToFileURL(join(REPO, 'packages/pi-bridge/src/index.ts')).href)};
      const { document, key, options } = JSON.parse(process.argv[2]);
      const pi = await startManagedPi({ ...options, config: translatePiConfig(document, { SOURCE_PROVIDER_KEY: key }) });
      const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
      await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'stall' }] });
      process.stdout.write('running\\n');
      setInterval(() => undefined, 1000);
    `);
    const input = { document: { model: 'alpha/m', providers: { alpha: providerEntry(provider.baseUrl) } }, key: KEY, options };
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const parent = spawn(process.execPath, ['--import', loader, script, JSON.stringify(input)],
      { cwd: REPO, env: { PATH: process.env.PATH, PI_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    temp.register(() => { parent.kill('SIGKILL'); });
    let output = '';
    for (const stream of [parent.stdout, parent.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    await until('the parent to start a run', () => {
      if (parent.exitCode !== null) throw new Error(`parent exited: ${output}`);
      return output.includes('running') && provider.requests.length === 1;
    }, 60_000);

    const { worker, grandchild } = readPids(pidFile);
    expect(workerPids(parent.pid!)).toEqual([worker]);
    expect(alive(-worker) && alive(grandchild)).toBe(true);
    parent.kill('SIGKILL');
    await until('the worker group to disappear', () => !alive(-worker) && !alive(worker) && !alive(grandchild), 10_000);
    await until('the provider connection to close', () => provider.closedStalls() === 1);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 收尾前送完控制面事件
// -----------------------------------------------------------------------------------------------------------------

describe('受管 Pi Worker：收尾前送完控制面事件', { timeout: WORKER_TEST_MS }, () => {
  it.each(['close()', 'stopAll() 後 close()'])('%s 返回時，父與子 session 中止後的事件都已送達控制面', async (mode) => {
    // 控制面每筆觀測事件都慢一點回覆：佇列裡後面的事件要等前一筆送完，不等就會隨 Worker 一起消失。
    const handler: ControlHandler = async (call) => { if (call.operation === 'model.event') await sleep(100); return undefined; };
    const provider = await startProvider(({ body }) => {
      if (body.includes('Solver role.') || body.includes('Background subagent started')) return { kind: 'stall' };
      return { kind: 'tool', name: 'subagent', args: { agent: 'domain-solver', description: 'synthetic task', prompt: 'do the synthetic task' } };
    });
    const { pi, control } = await start({ provider, handler });
    const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
    await pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'dispatch one child' }] });
    await until('both stalled requests', () => provider.requests.length === 3);
    const childID = (await pi.client.session.children({ sessionID: session.id })).data[0]!.id;

    if (mode !== 'close()') await pi.stopAll();
    await pi.close();

    for (const sessionID of [session.id, childID]) {
      const events = control.ops('model.event').filter((call) => call.sessionID === sessionID).map((call) => call.input);
      expect(events.filter((event) => event.kind === 'session_error'), sessionID).toEqual([expect.objectContaining({ errorName: 'MessageAbortedError' })]);
      expect(events.at(-1), sessionID).toEqual({ kind: 'status', status: 'idle' });
    }
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 管理面協定錯誤
// -----------------------------------------------------------------------------------------------------------------

describe('受管 Pi Worker：gate 帳本查詢', { timeout: WORKER_TEST_MS }, () => {
  it('回傳各 session 的請求與拒絕紀錄，全部停下後仍可取；detail 不含金鑰與控制權杖', async () => {
    const provider = await startProvider(({ body }) => (body.includes('stall case') ? { kind: 'stall' } : { kind: 'text' }));
    const config = loadConfig({ alpha: providerEntry(provider.baseUrl, { timeouts: { streamIdleMs: 700 } }) });
    const handler: ControlHandler = (call) => (call.operation === 'model.call' && call.input.messageID === 'msg_deny'
      ? denied(`denied: refused ${KEY} ${CONTROL_TOKEN}`) : undefined);
    const { pi } = await start({ provider, config, handler });
    const stalled = await ask(pi, 'stall case');
    const refused = (await pi.client.session.create({ agent: 'coordinator' })).data;
    await pi.client.session.promptAsync({ sessionID: refused.id, messageID: 'msg_deny', parts: [{ type: 'text', text: 'denied case' }] });
    await waitIdle(pi, refused.id);
    await pi.stopAll();

    const ledgers = await pi.gateLedgers();
    expect(Object.keys(ledgers).sort()).toEqual([stalled.session.id, refused.id].sort());
    expect(ledgers[stalled.session.id]!.requests).toMatchObject([
      { requestKind: 'primary', status: 'failed', refusalCode: 'gate_deadline', timeoutSource: 'stream_idle_timeout', detail: 'stream_idle_timeout expired' }]);
    expect(ledgers[refused.id]!.requests).toEqual([]);
    expect(ledgers[refused.id]!.refusals).toMatchObject([{ code: 'gate_refused', requestKind: 'primary', detail: 'model.call rejected: denied: refused [redacted] [redacted]' }]);
    const serialized = JSON.stringify(ledgers);
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain(CONTROL_TOKEN);

    await pi.close();
    await expect(pi.gateLedgers()).rejects.toThrow('managed pi closed');
  });
});

describe('受管 Pi Worker：管理面協定錯誤', { timeout: WORKER_TEST_MS }, () => {
  it('父行程只收協定訊息的形狀', () => {
    const accepted: unknown[] = [
      { type: 'ready', version: '1.11.0' }, { type: 'startup_error', code: 'runtime_failed', message: 'm' }, { type: 'response', id: 1, ok: true },
      { type: 'response', id: 2, ok: false, error: { name: 'Error', message: 'm' } }, { type: 'event', event: { type: 'delivery_failed', error: 'e' } },
    ];
    const refused: unknown[] = [
      null, 1, 'ready', [], {}, { type: 'other' }, { type: 'ready' }, { type: 'startup_error', code: 'toString', message: 'm' },
      { type: 'response', ok: true }, { type: 'response', id: 1 }, { type: 'response', id: 1, ok: false },
      { type: 'response', id: 1, ok: false, error: { name: 'Error' } }, { type: 'event' }, { type: 'event', event: null },
      { type: 'event', event: { type: 'delivery_failed' } },
    ];
    expect(accepted.filter((value) => !isWorkerMessage(value))).toEqual([]);
    expect(refused.filter(isWorkerMessage)).toEqual([]);
  });

  it('管線裡出現 null、解不開的行或缺欄位的回覆：宿主不崩潰，Worker 被收掉、在途呼叫失敗', async () => {
    const cases = [
      ['null', 'unexpected message'], ['not a protocol line', 'unreadable line'], ['{"type":"response","id":1,"ok":false}', 'unexpected message'],
    ] as const;
    await Promise.all(cases.map(async ([line, reason]) => {
      const { pi } = await start({ extensionModulePath: incomingModule(`writeSync(3, ${JSON.stringify(`${line}\n`)})`) });
      const session = (await pi.client.session.create({ agent: 'coordinator' })).data;
      await expect(pi.client.session.promptAsync({ sessionID: session.id, parts: [{ type: 'text', text: 'x' }] }), line)
        .rejects.toThrow(`managed Pi worker protocol error: ${reason}`);
      await expect(pi.exited, line).resolves.toMatchObject({ signal: 'SIGKILL', detail: expect.stringContaining(`protocol error: ${reason}`) });
      await expect(pi.client.session.status(), line).rejects.toThrow(`protocol error: ${reason}`);
      await expect(pi.close(), line).resolves.toBeUndefined();
    }));
    expect(workerPids()).toEqual([]);
  });

  it('啟動途中的協定錯誤使啟動失敗', async () => {
    const extensionModulePath = extensionModule(`
      import { writeSync } from 'node:fs';
      writeSync(3, 'null\\n');
      await new Promise(() => undefined);
    `);
    const failure = await startupFailure({ extensionModulePath });
    expect(failure.code).toBe('worker_exited');
    expect(failure.message).toBe('managed Pi worker worker_exited: protocol error: unexpected message');
    expect(workerPids()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// 編譯態入口與版本檢查
// -----------------------------------------------------------------------------------------------------------------

/**
 * 把父行程端、Worker 與 extension 逐檔轉成 `.js`，放進有自己 `node_modules` 的目錄：走編譯態的入口路徑（不經 tsx）。
 * `piVersion` 給定時，以只宣告該版本號的假 `pi-coding-agent` 取代真套件。
 */
function compiledLayout(piVersion?: string): string {
  const root = temp.tempDir('pi-worker-dist-');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const source of ['packages/pi-bridge/src', 'packages/policy/src', 'apps/pi-extension/src']) {
    mkdirSync(join(root, source), { recursive: true });
    for (const name of readdirSync(join(REPO, source)).filter((file) => file.endsWith('.ts'))) {
      const { outputText } = ts.transpileModule(readFileSync(join(REPO, source, name), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 } });
      writeFileSync(join(root, source, name.replace(/\.ts$/, '.js')), outputText);
    }
  }
  const modules = join(root, 'node_modules');
  mkdirSync(join(modules, '@earendil-works'), { recursive: true });
  mkdirSync(join(modules, '@ctf/policy'), { recursive: true });
  writeFileSync(join(modules, '@ctf/policy/package.json'), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(modules, '@ctf/policy/index.js'), `export * from ${JSON.stringify(`./${relative(join(modules, '@ctf/policy'), join(root, 'packages/policy/src/index.js'))}`)};`);
  for (const name of ['typebox', 'undici']) symlinkSync(join(REPO, 'node_modules', name), join(modules, name));
  for (const name of readdirSync(join(REPO, 'node_modules/@earendil-works'))) {
    if (name === 'pi-coding-agent' && piVersion !== undefined) continue;
    symlinkSync(join(REPO, 'node_modules/@earendil-works', name), join(modules, '@earendil-works', name));
  }
  if (piVersion !== undefined) {
    const fake = join(modules, '@earendil-works/pi-coding-agent');
    mkdirSync(fake);
    writeFileSync(join(fake, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: piVersion, type: 'module', exports: './index.js' }));
    writeFileSync(join(fake, 'index.js'), `export const VERSION = ${JSON.stringify(piVersion)};`);
  }
  return root;
}

async function startCompiled(root: string) {
  const { options } = await workerOptions({ extensionModulePath: join(root, 'apps/pi-extension/src/index.js') });
  const server = await import(/* @vite-ignore */ pathToFileURL(join(root, 'packages/pi-bridge/src/server.js')).href) as
    { startManagedPi: typeof startManagedPi };
  return server.startManagedPi(options);
}

describe('受管 Pi Worker：編譯態入口與版本固定', { timeout: WORKER_TEST_MS }, () => {
  it('編譯後的 server.js 以 node 直接執行 worker-entry.js（不經 tsx）', async () => {
    const pi = await startCompiled(compiledLayout());
    temp.register(() => pi.close());
    const command = readProc(workerPids()[0]!, 'cmdline').split('\0').filter(Boolean);
    expect(command.slice(1)).toEqual([expect.stringMatching(/packages\/pi-bridge\/src\/worker-entry\.js$/)]);
    expect(pi.version).toBe('1.11.0');
    expect((await ask(pi, 'compiled')).assistant?.info.finish).toBe('stop');
  });

  it('Worker 載入的 Pi 版本不是 1.11.0 時啟動失敗', async () => {
    await expect(startCompiled(compiledLayout('1.11.1'))).rejects.toThrow('blocked_configuration: managed Pi worker version_mismatch: Pi 1.11.0 is required; found 1.11.1');
    expect(workerPids()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// WP-4B 審計 N1／N2
// -----------------------------------------------------------------------------------------------------------------

/** 只回一則文字回應的 transport。 */
const textTransport: ModelTransport = (model, _context, options = {}) => {
  const stream = createAssistantMessageEventStream();
  void (async () => {
    await options.onPayload?.({ max_tokens: model.maxTokens }, model);
    const message: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'done' }], stopReason: 'stop',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    };
    stream.push({ type: 'done', reason: 'stop', message } as AssistantMessageEvent);
    stream.end();
  })();
  return stream;
};

function inProcessRuntime(onIncoming: (sessionID: string, message: IncomingMessage) => Promise<void> = async () => undefined,
  hasPendingFailure: (sessionID: string) => boolean = () => false) {
  let admitNo = 0;
  const incoming: Array<{ sessionID: string; message: IncomingMessage }> = [];
  const events: PiRuntimeEvent[] = [];
  const pending = {
    hasPendingFailure,
    setPendingFailure: (_sessionID: string, _source: PendingFailureSource) => undefined,
    clearPendingFailure: () => undefined,
  };
  const gatePort: GateHookPort = {
    ...pending, beforeModelCall: async () => ({ admitNo: ++admitNo, maxOutputTokens: 1_000 }), retryAdmission: () => undefined,
    endAdmission: () => undefined, onStreamEvent: () => undefined, onRequestSettled: () => undefined,
  };
  const compactionPort: HostCompactionPort = { ...pending, prepareCompaction: async () => ({ instructions: 'keep' }), reportCompaction: () => undefined };
  const host: PiHostExtensionRuntime = {
    extensionFactory: () => undefined, gatePort, compactionPort,
    messagePort: {
      onIncomingMessage: async (sessionID, message) => {
        incoming.push({ sessionID, message });
        await onIncoming(sessionID, message);
        return { suffix: [] };
      },
    },
  };
  const config = loadConfig({ alpha: providerEntry('http://127.0.0.1:9/v1') });
  for (const [name, value] of Object.entries(config.environment)) vi.stubEnv(name, value);
  const runtime = new PiEngineRuntime({
    config, roles: ROLES, rootDir: temp.tempDir('pi-worker-runtime-'), hostExtension: host, transport: textTransport,
    onRuntimeEvent: (event) => events.push(event),
  });
  temp.register(() => runtime.close());
  const notices = () => incoming.filter(({ message }) => message.parts[0]?.text.includes('<background-result'));
  return { runtime, incoming, events, notices };
}

describe('PiEngineRuntime：子代理通知（WP-4B N1／N2）', () => {
  it('N1：第一次派工中止後續接同一 child，舊派工的失敗不撤銷新的通知', async () => {
    const held = deferred();
    const host = inProcessRuntime(async (_sessionID, message) => { if (message.parts[0]?.text === 'first dispatch') await held.promise; });
    const { runtime } = host;
    const root = await runtime.createSession({ agent: 'coordinator' });
    const request = { parentID: root.id, agent: 'domain-solver', description: 'retried task' };

    const first = runtime.dispatch({ ...request, callID: 'call_1', prompt: 'first dispatch' });
    const refused = expect(first).rejects.toThrow('session aborting');
    await until('the held dispatch', () => host.incoming.length === 1);
    const childID = host.incoming[0]!.sessionID;
    await runtime.session.abort({ sessionID: childID });
    // 新的派工排在舊投遞之後；舊投遞失敗時新的通知已經登記。
    const second = runtime.dispatch({ ...request, callID: 'call_2', prompt: 'second dispatch', sessionID: childID });
    held.resolve();
    await refused;
    await expect(second).resolves.toEqual({ sessionID: childID });
    await until('the completion notice', () => host.notices().length > 0, 5_000);
    expect(host.notices()).toHaveLength(1);
    expect(host.notices()[0]).toMatchObject({ sessionID: root.id });
    expect(host.notices()[0]!.message.parts[0]!.text).toContain(`sessionID="${childID}" state="completed"`);
  });

  it('N2：通知流程意外拋錯以 completion_notice_failed 事件回報，父 session 不留在忙碌', async () => {
    let rootID = '';
    const host = inProcessRuntime(undefined, (sessionID) => {
      if (sessionID === rootID) throw new Error('synthetic port failure');
      return false;
    });
    const { runtime, events } = host;
    rootID = (await runtime.createSession({ agent: 'coordinator' })).id;
    const child = await runtime.dispatch({ parentID: rootID, callID: 'call_1', agent: 'domain-solver', description: 'task', prompt: 'go' });
    await until('the runtime event', () => events.length > 0, 5_000);
    expect(events).toEqual([{
      type: 'completion_notice_failed', parentID: rootID, childID: child.sessionID, messageID: expect.stringMatching(/^msg_/),
      attempts: 0, reason: 'unexpected', error: 'synthetic port failure',
    }]);
    expect(host.notices()).toEqual([]);
    await until('the parent to be idle', async () => (await runtime.session.status()).data[rootID]?.type === 'idle', 5_000);
  });
});
